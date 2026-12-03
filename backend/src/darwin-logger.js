'use strict';

// Records Darwin's push feed — every forecast and actual time for every train at every station, nationally — LOG ONLY
// (Rich, 2026-12-03). Its own process (systemd rail-darwin-log.service), not part of the app: a fault here can cost
// data, never touch the live site. What departure boards showed at any station at any moment can be rebuilt from it,
// for any crossing, launched or not (Yapton ticket 15; the scale requirement: 1000s of crossings).
//
// Source: Rail Data Marketplace "Darwin Real Time Train Information", the JSON topic, over Kafka (Confluent). Each
// message is a delivery envelope whose `bytes` holds the Push Port JSON; only that is kept (a third smaller), as
//   {"rx":"<receive time>","o":"<offset>","d":<the Push Port JSON, as sent>}
// one per line. Darwin's own times inside are UK local.
//
// Files: data/logs/darwin/darwin-<YYYY-MM-DD>T<HH>Z.jsonl.br — one per UTC hour (UTC so no hour repeats when the clocks
// go back), Brotli-compressed as written (quality 9: ~95 MB a day against ~170 with gzip, measured on a sample 3 Dec;
// no uncompressed file on disk). Flushed every minute, so a file cut short by a crash still reads up to the last flush
// (tools/darwin-cat.js reads them, tolerating that). A second file in the same hour (after a restart) gets -2, -3...
// Kept 120 days (retention.js, one policy for every log), pruned daily. Stops writing (pauses the feed) when the disk
// has less than 8 GB free, resumes above 9 GB.
//
// Credentials: DARWIN_KAFKA_USER, DARWIN_KAFKA_PASS, DARWIN_KAFKA_GROUP in backend/.env (never in git). Broker and topic:
// config/darwin-log.json. The consumer group remembers where it got to, so a restart resumes without a gap (messages
// in the last flush window before a crash can be lost).
//
// Usage: node src/darwin-logger.js [--out <dir>] [--no-commit] [--secs <n>]   (the flags are for trying it out)

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { KEEP_DAYS } = require('./retention');

const DEFAULT_ROOT = path.join(__dirname, '..', 'data', 'logs', 'darwin');
const CONFIG_FILE = path.join(__dirname, '..', 'config', 'darwin-log.json');
const FLUSH_MS = 60 * 1000;
const QUALITY = 9;
const DISK_PAUSE_BYTES = 8 * 1024 ** 3, DISK_RESUME_BYTES = 9 * 1024 ** 3;
const STALE_MS = 10 * 60 * 1000;   // the feed is never quiet (~20 messages a second): 10 minutes of silence = restart

// One line for one message: the envelope's Push Port JSON spliced in as sent (it is JSON), or kept raw if it isn't.
function lineFor(value, rx, offset) {
  const head = `{"rx":${JSON.stringify(rx)},"o":${JSON.stringify(String(offset))}`;
  let env;
  try { env = JSON.parse(value); } catch (e) { return `${head},"raw":${JSON.stringify(String(value))}}\n`; }
  const d = env && env.bytes;
  if (typeof d === 'string') { try { JSON.parse(d); return `${head},"d":${d}}\n`; } catch (e) { return `${head},"raw":${JSON.stringify(d)}}\n`; } }
  return `${head},"raw":${JSON.stringify(String(value))}}\n`;
}

const hourKey = (ms) => new Date(ms).toISOString().slice(0, 13) + 'Z';            // 2026-12-03T22Z
function fileFor(root, key) {
  const base = path.join(root, `darwin-${key}`);
  if (!fs.existsSync(`${base}.jsonl.br`)) return `${base}.jsonl.br`;
  for (let i = 2; ; i++) if (!fs.existsSync(`${base}-${i}.jsonl.br`)) return `${base}-${i}.jsonl.br`;
}

// Hourly Brotli files: a new stream (and file) when the UTC hour changes; close() finishes them all.
class HourlyWriter {
  constructor(root, now = Date.now) {
    this.root = root; this.now = now; this.key = null; this.z = null; this.file = null; this.done = [];
    this.stats = { lines: 0, bytesIn: 0, files: 0 };
    fs.mkdirSync(root, { recursive: true });
  }
  _open(key) {
    this.key = key; this.file = fileFor(this.root, key);
    this.z = zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: QUALITY, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT } });
    const out = fs.createWriteStream(this.file), file = this.file;
    this.done.push(new Promise((resolve) => { out.on('close', resolve); out.on('error', (e) => { console.error(`Darwin log: write ${file}: ${e.message}`); resolve(); }); }));
    this.z.pipe(out); this.stats.files++;
  }
  write(line, ms = this.now()) {
    const key = hourKey(ms);
    if (key !== this.key) { if (this.z) this.z.end(); this._open(key); }
    this.z.write(line); this.stats.lines++; this.stats.bytesIn += Buffer.byteLength(line);
  }
  flush() { if (this.z) this.z.flush(zlib.constants.BROTLI_OPERATION_FLUSH); }
  async close() { if (this.z) { this.z.end(); this.z = null; this.key = null; } await Promise.all(this.done); this.done = []; }
}

// Delete files older than `keepDays` (by the date in the name); anything else in the folder is left alone.
function prune(root, now = new Date(), keepDays = KEEP_DAYS) {
  if (!fs.existsSync(root)) return [];
  const cutoff = new Date(now.getTime() - keepDays * 864e5).toISOString().slice(0, 10), gone = [];
  for (const f of fs.readdirSync(root)) {
    const m = /^darwin-(\d{4}-\d{2}-\d{2})T\d{2}Z(-\d+)?\.jsonl\.br$/.exec(f);
    if (m && m[1] < cutoff) { fs.unlinkSync(path.join(root, f)); gone.push(f); }
  }
  return gone;
}

// Pause below 8 GB free, resume above 9 GB (the gap stops it flapping).
function diskDecision(freeBytes, paused) {
  if (!paused && freeBytes < DISK_PAUSE_BYTES) return 'pause';
  if (paused && freeBytes > DISK_RESUME_BYTES) return 'resume';
  return paused ? 'stay-paused' : 'run';
}
function freeBytes(dir) { const s = fs.statfsSync(dir); return s.bavail * s.bsize; }

function loadConfig(file = CONFIG_FILE) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(c.brokers) || !c.brokers.length || !c.topic) throw new Error('darwin-log.json needs brokers and topic');
  return c;
}

async function main(argv = process.argv.slice(2)) {
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  const root = opt('--out') || DEFAULT_ROOT, commit = !argv.includes('--no-commit'), secs = Number(opt('--secs')) || 0;
  const { DARWIN_KAFKA_USER: user, DARWIN_KAFKA_PASS: pass, DARWIN_KAFKA_GROUP: group } = process.env;
  if (!user || !pass || !group) { console.error('Darwin log: DARWIN_KAFKA_USER / _PASS / _GROUP not set; off'); process.exit(1); }
  const cfg = loadConfig();
  const { Kafka, logLevel } = require('kafkajs');
  const kafka = new Kafka({ clientId: 'rail-crossing-darwin-log', brokers: cfg.brokers, ssl: true,
    sasl: { mechanism: 'plain', username: user, password: pass }, logLevel: logLevel.WARN, connectionTimeout: 20000 });
  const consumer = kafka.consumer({ groupId: group });
  const w = new HourlyWriter(root);
  let lastMsg = Date.now(), paused = false, stopping = false;
  const topics = [{ topic: cfg.topic }];

  const stop = async (why, code = 0) => {
    if (stopping) return; stopping = true;
    console.log(`Darwin log: stopping (${why}); ${w.stats.lines} lines this run`);
    try { await consumer.disconnect(); } catch (e) { /* closing anyway */ }
    await w.close(); process.exit(code);
  };
  process.on('SIGTERM', () => stop('SIGTERM')); process.on('SIGINT', () => stop('SIGINT'));

  consumer.on(consumer.events.CRASH, (e) => { if (!(e.payload && e.payload.restart)) stop(`consumer crashed: ${e.payload && e.payload.error && e.payload.error.message}`, 1); });
  await consumer.connect();
  await consumer.subscribe({ topic: cfg.topic, fromBeginning: false });
  console.log(`Darwin log: ${cfg.topic} -> ${root} (brotli ${QUALITY}, hourly UTC files, ${commit ? 'resuming from the group\'s place' : 'NOT committing'})`);
  await consumer.run({ autoCommit: commit, eachMessage: async ({ message }) => {
    const now = Date.now(); lastMsg = now;
    w.write(lineFor(message.value ? message.value.toString('utf8') : '', new Date(now).toISOString(), message.offset), now);
  } });

  setInterval(() => w.flush(), FLUSH_MS).unref();
  setInterval(() => {                                     // disk guard + liveness
    if (Date.now() - lastMsg > STALE_MS) stop('no message for 10 minutes: restart', 1);
    const d = diskDecision(freeBytes(root), paused);
    if (d === 'pause') { paused = true; consumer.pause(topics); console.error(`Darwin log: under 8 GB free on disk — paused`); }
    if (d === 'resume') { paused = false; consumer.resume(topics); console.log('Darwin log: disk has room again — resumed'); }
  }, 60 * 1000).unref();
  setInterval(() => {                                     // hourly: what came in; daily: prune
    console.log(`Darwin log: ${w.stats.lines} lines, ${(w.stats.bytesIn / 1e6).toFixed(0)} MB before compression, ${w.stats.files} files this run`);
    const gone = prune(root); if (gone.length) console.log(`Darwin log: pruned ${gone.length} files older than ${KEEP_DAYS} days`);
  }, 3600 * 1000).unref();
  if (secs) setTimeout(() => stop(`--secs ${secs}`), secs * 1000);
}

module.exports = { lineFor, hourKey, fileFor, HourlyWriter, prune, diskDecision, loadConfig, main };
if (require.main === module) main().catch((e) => { console.error('Darwin log: failed:', e.message); process.exit(1); });
