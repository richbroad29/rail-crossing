'use strict';
// The national logs' lines are gathered and written once a second (src/log-gather.js; Rich, 30 Dec 2026): the same files, line
// for line and in order, and nothing lost when the process ends.
// usage: node test/log-gather.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const G = require('../src/log-gather');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-gather-'));
const read = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);

(async () => {
  const a = path.join(dir, 'new', 'folder', 'a.jsonl'), b = path.join(dir, 'b.jsonl');
  fs.writeFileSync(b, 'before\n');
  const nums = [...Array(200)].map((_, i) => String(i));
  for (const n of nums) { G.append(a, n); if (n % 50 === 0) G.append(b, `b${n}`); }
  check('nothing written yet', [read(a), read(b)], [null, 'before\n']);
  await wait(G.EVERY_MS + 300);
  check('a second later: every line, in order, in a folder made for it', read(a), nums.join('\n') + '\n');
  check('...the other file added to, not replaced', read(b), 'before\nb0\nb50\nb100\nb150\n');
  G.append(a, 'later'); G.flushNow();
  check('written at once when told to', read(a).endsWith('\n199\nlater\n'), true);
  await wait(G.EVERY_MS + 300);
  check('...and only once', read(a).split('later').length, 2);
  // The end of the process, by exit (what a restart does: index.js) and by an error nobody caught.
  for (const [how, code] of [['exit', 'process.exit(0)'], ['crash', 'throw new Error("x")'], ['end', '']]) {
    const f = path.join(dir, `${how}.jsonl`);
    spawnSync(process.execPath, ['-e', `const G=require(${JSON.stringify(require.resolve('../src/log-gather'))});G.append(${JSON.stringify(f)},'one');G.append(${JSON.stringify(f)},'two');${code}`]);
    check(`the last second is written when the process ends (${how})`, read(f), 'one\ntwo\n');
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
