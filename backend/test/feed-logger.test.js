'use strict';
// feed-logger.js: VSTP + TRUST are logged one message per line, by London date, and rotated.
const fs = require('fs'), os = require('os'), path = require('path');
const F = require('../src/feed-logger');

let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`); }
}

console.log('\nfeed-logger\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feedlog-'));
F._setLogRootForTest(dir);

// TRUST frames are arrays of messages: one line each, each keeping the receive time.
{
  const lines = F._linesFor('trust', JSON.stringify([{ header: { msg_type: '0001' } }, { header: { msg_type: '0003' } }]), 'RX');
  check('a TRUST frame of two messages is two lines', lines.length, 2);
  check('  ...each { rx, msg } with the message untouched', JSON.parse(lines[1]), { rx: 'RX', msg: { header: { msg_type: '0003' } } });
  const v = F._linesFor('vstp', JSON.stringify({ VSTPCIFMsgV1: { schedule: {} } }), 'RX');
  check('a VSTP frame is one line', v.length, 1);
  check('an unparseable frame is kept raw, not dropped', JSON.parse(F._linesFor('vstp', '{oops', 'RX')[0]).raw, '{oops');
}

// Written to the London date's file: 23:30 UTC on 1 Jul is already 2 Jul in London (BST).
{
  F._initStateForTest('trust');
  F._recordForTest('trust', JSON.stringify([{ a: 1 }]), new Date('2026-07-01T23:30:00Z'));
  check('summer: a message at 23:30 UTC goes in the next London day\'s file',
    fs.existsSync(path.join(dir, 'trust', 'trust-2026-07-02.jsonl')), true);
}

// Rotation: earlier days gzipped, today left plain, very old pruned.
(async () => {
  const t = path.join(dir, 'trust');
  fs.writeFileSync(path.join(t, 'trust-2026-11-18.jsonl'), '{}\n');
  fs.writeFileSync(path.join(t, 'trust-2026-11-19.jsonl'), '{}\n');
  fs.writeFileSync(path.join(t, 'trust-2026-01-01.jsonl.gz'), '');
  fs.writeFileSync(path.join(t, 'unrelated.txt'), '');
  await F.rotate(new Date('2026-11-19T12:00:00Z'));
  const files = fs.readdirSync(t).sort();
  // trust is kept F.KEEP_DAYS.trust (120) days: 1 Jan and the 2 Jul file written above are both older.
  check('rotation: yesterday gzipped, today plain, older than the keep period pruned, other files left alone', files,
    ['trust-2026-11-18.jsonl.gz', 'trust-2026-11-19.jsonl', 'unrelated.txt']);
  fs.mkdirSync(path.join(dir, 'td-all'));
  fs.writeFileSync(path.join(dir, 'td-all', 'td-all-2026-11-18.jsonl'), '{}\n');
  await F.rotate(new Date('2026-11-19T12:00:00Z'));
  check('rotation also gzips the national C-Class log', fs.readdirSync(path.join(dir, 'td-all')), ['td-all-2026-11-18.jsonl.gz']);

  // One policy: every feed kept 120 days (retention.js).
  check('every feed kept 120 days (and the berth-first run log, ticket 26; the cancellations, ticket 16)', JSON.stringify(F.KEEP_DAYS), JSON.stringify({ vstp: 120, trust: 120, 'td-all': 120, runs: 120, cancellations: 120 }));

  // The daily app log (<date>.jsonl in the log root): gzipped once its day is over, pruned past 120 days.
  fs.writeFileSync(path.join(dir, '2026-07-22.jsonl'), '{}\n');      // 120 days before 19 Nov: kept (gzipped)
  fs.writeFileSync(path.join(dir, '2026-07-21.jsonl'), '{}\n');      // 121 days: pruned
  fs.writeFileSync(path.join(dir, '2026-07-20.jsonl.gz'), '');       // already gzipped and too old: pruned
  fs.writeFileSync(path.join(dir, '2026-11-18.jsonl'), '{"a":1}\n'); // yesterday: gzipped
  fs.writeFileSync(path.join(dir, '2026-11-17.jsonl.gz'), 'x');      // already gzipped: left as is
  fs.writeFileSync(path.join(dir, '2026-11-19.jsonl'), '{}\n');      // today: left plain (still being written)
  fs.writeFileSync(path.join(dir, 'notes-2026-01-01.jsonl'), '');    // not a daily log: left alone
  await F.rotate(new Date('2026-11-19T12:00:00Z'));
  const root = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl') || f.endsWith('.gz')).sort();
  check('daily app log: earlier days gzipped, today plain, older than 120 days pruned, other files alone', root,
    ['2026-07-22.jsonl.gz', '2026-11-17.jsonl.gz', '2026-11-18.jsonl.gz', '2026-11-19.jsonl', 'notes-2026-01-01.jsonl']);
  check('  ...the gzipped day reads back unchanged', require('zlib').gunzipSync(fs.readFileSync(path.join(dir, '2026-11-18.jsonl.gz'))).toString(), '{"a":1}\n');
  check('  ...a file already gzipped is not touched', fs.readFileSync(path.join(dir, '2026-11-17.jsonl.gz'), 'utf8'), 'x');

  // Summer: at 00:30 UTC on 2 Jul it is already 2 Jul in London, so 1 Jul's app log is over and is gzipped.
  fs.writeFileSync(path.join(dir, '2026-07-01.jsonl'), '{}\n');
  fs.writeFileSync(path.join(dir, '2026-07-02.jsonl'), '{}\n');
  await F.rotate(new Date('2026-07-01T23:30:00Z'));
  const summer = fs.readdirSync(dir).filter(f => f.startsWith('2026-07-0')).sort();
  check('summer: the London day decides — 1 Jul gzipped at 23:30 UTC, 2 Jul (London today) plain', summer,
    ['2026-07-01.jsonl.gz', '2026-07-02.jsonl']);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log();
  if (fail > 0) { console.error(`${fail} FAILED, ${pass} passed`); process.exit(1); }
  else { console.log(`All ${pass} tests passed.`); process.exit(0); }
})();
