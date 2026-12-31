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
// Kept KEEP_DAYS (retention.js, one policy for every log), pruned daily. Stops writing (pauses the feed) when the disk
// has less than 8 GB free, resumes above 9 GB.
//
// Credentials: DARWIN_KAFKA_USER, DARWIN_KAFKA_PASS, DARWIN_KAFKA_GROUP in backend/.env (never in git). Broker and topic:
// config/darwin-log.json. The consumer group remembers where it got to, so a restart resumes without a gap (messages
// in the last flush window before a crash can be lost).
//
// Since Yapton ticket 25 (part 1) it also keeps the TABLE (src/darwin-table.js): every station's latest forecast and
// actual departure per train, rebuilt from these files when it starts, and answered to the app on a unix socket
// (config/darwin-log.json `socket`). Each line also carries the envelope's PushPortSequence ("s"): a break in it means
// Darwin messages were lost, counted in the hourly log line. The feed going silent for 10 minutes reconnects the
// consumer within the process (the table is kept; the process used to exit and be restarted, 59 times in 2 days of
// upstream silence, which would now cost a rebuild each time).
//
// Usage: node src/darwin-logger.js [--out <dir>] [--no-commit] [--secs <n>] [--socket <path>] [--stale-secs <n>]
//        (the flags are for trying it out)

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { KEEP_DAYS } = require('./retention');
const { DarwinTable, rebuild, serve } = require('./darwin-table');

const DEFAULT_ROOT = path.join(__dirname, '..', 'data', 'logs', 'darwin');
const CONFIG_FILE = path.join(__dirname, '..', 'config', 'darwin-log.json');
const FLUSH_MS = 60 * 1000;
const QUALITY = 9;
const DISK_PAUSE_BYTES = 8 * 1024 ** 3, DISK_RESUME_BYTES = 9 * 1024 ** 3;
const STALE_MS = 10 * 60 * 1000;   // the feed is never quiet (~20 messages a second): 10 minutes of silence = reconnect
const SEQ_WRAP = 10000000;          // PushPortSequence runs 0 to 9,999,999 and wraps (Darwin Push Port spec, WA063A01624 4.2)

// The envelope's PushPortSequence (RDM's envelope, not the Push Port JSON): a property or a top-level field, a plain
// value or one wrapped as { string: ... } / { int: ... }. null if the envelope has none.
function seqOf(env) {
  if (!env || typeof env !== 'object') return null;
  let v = env.PushPortSequence;
  if (v === undefined && env.properties && typeof env.properties === 'object') v = env.properties.PushPortSequence;
  if (v && typeof v === 'object') v = v.string ?? v.int ?? v.long ?? Object.values(v)[0];
  return v === undefined || v === null || v === '' ? null : String(v);
}
// Messages missing between two sequence numbers (0: none; the sequence wraps).
function seqGap(prev, cur) {
  if (prev == null || cur == null) return 0;
  const p = Number(prev), c = Number(cur);
  if (!Number.isFinite(p) || !Number.isFinite(c)) return 0;
  return (c - (p + 1) % SEQ_WRAP + SEQ_WRAP) % SEQ_WRAP;
}

// One line for one message: the envelope's Push Port JSON spliced in as sent (it is JSON), or kept raw if it isn't; and
// the Push Port JSON parsed, for the table (null when raw).
function lineAndPayload(value, rx, offset) {
  let head = `{"rx":${JSON.stringify(rx)},"o":${JSON.stringify(String(offset))}`;
  let env;
  try { env = JSON.parse(value); } catch (e) { return { line: `${head},"raw":${JSON.stringify(String(value))}}\n`, d: null, seq: null }; }
  const seq = seqOf(env);
  if (seq != null) head += `,"s":${JSON.stringify(seq)}`;
  const d = env && env.bytes;
  if (typeof d === 'string') {
    try { const obj = JSON.parse(d); return { line: `${head},"d":${d}}\n`, d: obj, seq }; } catch (e) { return { line: `${head},"raw":${JSON.stringify(d)}}\n`, d: null, seq }; }
  }
  return { line: `${head},"raw":${JSON.stringify(String(value))}}\n`, d: null, seq };
}
const lineFor = (value, rx, offset) => lineAndPayload(value, rx, offset).line;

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
// Where the table is answered: the config's `socket`, relative to backend/ (default data/darwin-board.sock).
const socketPathOf = (c) => path.join(__dirname, '..', (c && c.socket) || 'data/darwin-board.sock');

async function main(argv = process.argv.slice(2)) {
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  const root = opt('--out') || DEFAULT_ROOT, commit = !argv.includes('--no-commit'), secs = Number(opt('--secs')) || 0;
  const staleMs = (Number(opt('--stale-secs')) || STALE_MS / 1000) * 1000;
  const { DARWIN_KAFKA_USER: user, DARWIN_KAFKA_PASS: pass, DARWIN_KAFKA_GROUP: group } = process.env;
  if (!user || !pass || !group) { console.error('Darwin log: DARWIN_KAFKA_USER / _PASS / _GROUP not set; off'); process.exit(1); }
  const cfg = loadConfig();
  const { Kafka, logLevel } = require('kafkajs');
  const kafka = new Kafka({ clientId: 'rail-crossing-darwin-log', brokers: cfg.brokers, ssl: true,
    sasl: { mechanism: 'plain', username: user, password: pass }, logLevel: logLevel.WARN, connectionTimeout: 20000 });
  const w = new HourlyWriter(root);
  const table = new DarwinTable();
  const counts = { seq: null, seqGaps: 0, seqBreaks: 0, tableErrors: 0, reconnects: 0 };
  let consumer = null, lastMsg = Date.now(), paused = false, stopping = false, quietSince = null;
  const topics = [{ topic: cfg.topic }];

  const stop = async (why, code = 0) => {
    if (stopping) return; stopping = true;
    console.log(`Darwin log: stopping (${why}); ${w.stats.lines} lines this run`);
    try { if (consumer) await consumer.disconnect(); } catch (e) { /* closing anyway */ }
    await w.close(); process.exit(code);
  };
  process.on('SIGTERM', () => stop('SIGTERM')); process.on('SIGINT', () => stop('SIGINT'));

  // The app's answer first (it says "rebuilding" until the table is back), then the table from the files written so far,
  // then the feed: Kafka resumes from the group's place, so nothing is lost while the files are read (the topic keeps
  // about an hour).
  const sock = opt('--socket') || socketPathOf(cfg);
  await serve(table, sock, () => ({ logger: { lines: w.stats.lines, files: w.stats.files, paused, lastSeq: counts.seq, seqGaps: counts.seqGaps,
    seqBreaks: counts.seqBreaks, tableErrors: counts.tableErrors, reconnects: counts.reconnects, quietSince } }));
  console.log(`Darwin log: answering on ${sock}`);
  const rb = await rebuild(table, root, Date.now());
  console.log(`Darwin log: table rebuilt from ${rb.files} files, ${rb.lines} messages in ${rb.secs.toFixed(1)} s: ${table.rows} rows, ${table.trains.size} trains, ${table.stations.size} stations`);

  const onMessage = async ({ message }) => {
    const now = Date.now(); lastMsg = now;
    const { line, d, seq } = lineAndPayload(message.value ? message.value.toString('utf8') : '', new Date(now).toISOString(), message.offset);
    w.write(line, now);
    if (seq != null) { const g = seqGap(counts.seq, seq); if (g) { counts.seqGaps += g; counts.seqBreaks++; } counts.seq = seq; }
    if (d) { try { table.apply(d, now); } catch (e) { counts.tableErrors++; } }
  };
  // One consumer; made again (same group, same place) when the feed has been silent for 10 minutes.
  const start = async () => {
    const c = kafka.consumer({ groupId: group });
    c.on(c.events.CRASH, (e) => { if (!(e.payload && e.payload.restart)) stop(`consumer crashed: ${e.payload && e.payload.error && e.payload.error.message}`, 1); });
    await c.connect();
    await c.subscribe({ topic: cfg.topic, fromBeginning: false });
    await c.run({ autoCommit: commit, eachMessage: onMessage });
    if (paused) c.pause(topics);
    consumer = c;
  };
  await start();
  console.log(`Darwin log: ${cfg.topic} -> ${root} (brotli ${QUALITY}, hourly UTC files, ${commit ? 'resuming from the group\'s place' : 'NOT committing'})`);

  setInterval(() => w.flush(), FLUSH_MS).unref();
  let reconnecting = false;
  setInterval(async () => {                               // disk guard + liveness
    if (Date.now() - lastMsg > staleMs && !reconnecting) {
      reconnecting = true; counts.reconnects++;
      console.log(`Darwin log: no message for ${staleMs >= 60e3 ? `${Math.round(staleMs / 60e3)} minutes` : `${staleMs / 1000} s`}: reconnecting (the table is kept)`);
      try { await consumer.disconnect(); } catch (e) { /* making a new one anyway */ }
      try { await start(); lastMsg = Date.now(); } catch (e) { stop(`reconnect failed: ${e.message}`, 1); }
      reconnecting = false;
    }
    const d = diskDecision(freeBytes(root), paused);
    if (d === 'pause') { paused = true; consumer.pause(topics); console.error(`Darwin log: under 8 GB free on disk — paused`); }
    if (d === 'resume') { paused = false; consumer.resume(topics); console.log('Darwin log: disk has room again — resumed'); }
  }, Math.min(60e3, staleMs / 3)).unref();
  setInterval(() => {                                     // "quiet" comes and goes: one line each way
    const h = table.health(Date.now());
    if (h.quiet && quietSince == null) { quietSince = new Date().toISOString(); console.log(`Darwin log: feed quiet (${h.quietWhy})`); }
    else if (!h.quiet && quietSince != null) { console.log(`Darwin log: feed back after ${Math.round((Date.now() - Date.parse(quietSince)) / 1000)} s quiet`); quietSince = null; }
  }, 5 * 1000).unref();
  setInterval(() => {                                     // hourly: what came in; the table; daily: prune the files
    const gone = table.prune(Date.now());
    console.log(`Darwin log: ${w.stats.lines} lines, ${(w.stats.bytesIn / 1e6).toFixed(0)} MB before compression, ${w.stats.files} files this run; ` +
      `table ${table.rows} rows, ${table.trains.size} trains (${gone} finished trains dropped); sequence ${counts.seq == null ? 'not in the envelope' : `breaks ${counts.seqBreaks}, ${counts.seqGaps} messages missing`}` +
      `${counts.tableErrors ? `; ${counts.tableErrors} messages the table could not read` : ''}; heap ${(process.memoryUsage().heapUsed / 1e6).toFixed(0)} MB, rss ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
    const pruned = prune(root); if (pruned.length) console.log(`Darwin log: pruned ${pruned.length} files older than ${KEEP_DAYS} days`);
  }, 3600 * 1000).unref();
  if (secs) setTimeout(() => stop(`--secs ${secs}`), secs * 1000);
}

module.exports = { lineFor, lineAndPayload, seqOf, seqGap, socketPathOf, hourKey, fileFor, HourlyWriter, prune, diskDecision, loadConfig, main };
if (require.main === module) main().catch((e) => { console.error('Darwin log: failed:', e.message); process.exit(1); });
