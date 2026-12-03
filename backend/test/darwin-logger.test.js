'use strict';
// darwin-logger.js: Darwin messages kept as one line each (the Push Port JSON only), in hourly Brotli files named by
// UTC hour, readable after a crash up to the last flush, pruned after 120 days, paused when the disk is nearly full.
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const L = require('../src/darwin-logger');
const { catFile } = require('../tools/darwin-cat');

let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`); }
}
console.log('\ndarwin-logger\n');

// A message as the JSON topic sends it: a delivery envelope with the Push Port JSON in `bytes`.
const pp = { ts: '2026-12-03T22:09:16.31+00:00', version: '18.0', uR: { updateOrigin: 'TD', TS: { rid: '202612036738079', Location: [{ tpl: 'BRHM', dep: { et: '22:10' } }] } } };
const envelope = JSON.stringify({ destination: { name: 'Consumer.rdmportal.VirtualTopic.PushPort-v18' }, messageID: 'ID:x', bytes: JSON.stringify(pp), properties: {} });
{
  const line = L.lineFor(envelope, '2026-12-03T22:09:17.000Z', '15740747');
  check('one line: receive time, offset, and the Push Port JSON only (no envelope)', JSON.parse(line), { rx: '2026-12-03T22:09:17.000Z', o: '15740747', d: pp });
  check('  ...ends with a newline', line.endsWith('\n'), true);
  check('an envelope that is not JSON is kept raw', JSON.parse(L.lineFor('oops{', 'R', 1)).raw, 'oops{');
  check('a payload that is not JSON is kept raw', JSON.parse(L.lineFor(JSON.stringify({ bytes: '<xml/>' }), 'R', 1)).raw, '<xml/>');
}
check('files are named by UTC hour (no repeat when the clocks go back)', [L.hourKey(Date.parse('2026-10-25T00:30:00Z')), L.hourKey(Date.parse('2026-10-25T01:30:00Z'))], ['2026-10-25T00Z', '2026-10-25T01Z']);

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'darwinlog-'));
  // Across an hour boundary: two files, each decoding to its own lines.
  const w = new L.HourlyWriter(dir);
  const t0 = Date.parse('2026-12-03T22:59:58Z');
  for (let i = 0; i < 5; i++) w.write(L.lineFor(envelope, 'R', i), t0 + i * 1000);
  await w.close();
  const files = fs.readdirSync(dir).sort();
  check('an hour boundary makes a second file', files, ['darwin-2026-12-03T22Z.jsonl.br', 'darwin-2026-12-03T23Z.jsonl.br']);
  const lines = f => zlib.brotliDecompressSync(fs.readFileSync(path.join(dir, f))).toString().trim().split('\n').map(l => JSON.parse(l).o);
  check('  ...each file holds its own lines, in order', [lines(files[0]), lines(files[1])], [['0', '1'], ['2', '3', '4']]);
  { const w2 = new L.HourlyWriter(path.join(dir, 'sz')); for (let i = 0; i < 500; i++) w2.write(L.lineFor(envelope, 'R', i), t0); await w2.close();
    const sz = fs.statSync(path.join(dir, 'sz', fs.readdirSync(path.join(dir, 'sz'))[0])).size;
    check('Brotli: 500 similar lines come to under a tenth of their size', sz < w2.stats.bytesIn / 10, true); }

  // A restart in the same hour: a new file beside the first, never appended to it (two streams in one file can't be read).
  const w3 = new L.HourlyWriter(dir); w3.write(L.lineFor(envelope, 'R', 9), t0); await w3.close();
  check('a second run in the same hour gets -2', fs.readdirSync(dir).filter(f => f.startsWith('darwin-2026-12-03T22Z')).sort(), ['darwin-2026-12-03T22Z-2.jsonl.br', 'darwin-2026-12-03T22Z.jsonl.br']);

  // A crash: the file is never finished, but everything up to the last flush reads back.
  const cdir = path.join(dir, 'crash'); const w4 = new L.HourlyWriter(cdir);
  for (let i = 0; i < 3; i++) w4.write(L.lineFor(envelope, 'R', i), t0);
  w4.flush(); await new Promise(r => setTimeout(r, 300));
  w4.write(L.lineFor(envelope, 'R', 3), t0);              // written after the flush, never flushed: lost in a crash
  const cf = path.join(cdir, fs.readdirSync(cdir)[0]);
  const chunks = []; const sink = new (require('stream').Writable)({ write(c, e, cb) { chunks.push(c); cb(); } });
  const err = process.stderr.write.bind(process.stderr); let warned = ''; process.stderr.write = m => { warned += m; return true; };
  const complete = await catFile(cf, sink);
  process.stderr.write = err;
  check('a file cut short reads back up to its last flush', Buffer.concat(chunks).toString().trim().split('\n').map(l => JSON.parse(l).o), ['0', '1', '2']);
  check('  ...and says it ended early', [complete, /ended early/.test(warned)], [false, true]);

  // Pruning: by the date in the name, 120 days; other files untouched.
  const pdir = path.join(dir, 'prune'); fs.mkdirSync(pdir);
  for (const f of ['darwin-2026-08-01T10Z.jsonl.br', 'darwin-2026-08-05T10Z-2.jsonl.br', 'darwin-2026-12-03T22Z.jsonl.br', 'notes.txt']) fs.writeFileSync(path.join(pdir, f), '');
  const gone = L.prune(pdir, new Date('2026-12-03T12:00:00Z'));
  check('files older than 120 days pruned, by the date in the name', gone.sort(), ['darwin-2026-08-01T10Z.jsonl.br']);
  check('  ...the rest kept', fs.readdirSync(pdir).sort(), ['darwin-2026-08-05T10Z-2.jsonl.br', 'darwin-2026-12-03T22Z.jsonl.br', 'notes.txt']);

  // Disk guard: pause under 8 GB free, resume over 9 GB, no flapping in between.
  const G = 1024 ** 3;
  check('disk guard', [L.diskDecision(20 * G, false), L.diskDecision(7.9 * G, false), L.diskDecision(8.5 * G, true), L.diskDecision(9.1 * G, true)], ['run', 'pause', 'stay-paused', 'resume']);
  check('config: the broker and the JSON topic', (({ brokers, topic }) => [brokers.length, topic])(L.loadConfig()), [1, 'prod-1010-Darwin-Train-Information-Push-Port-IIII2_0-JSON']);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
