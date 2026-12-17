'use strict';
// tools/page-record.js: the server's page record (cat "page", live-crossings ticket 03) back into the Mac recorder's files.
const { convert } = require('../tools/page-record');
let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
console.log('\npage-record\n');
const L = o => JSON.stringify(o);
const lines = [
  L({ ts: '2026-12-17T23:59:59.500Z', cat: 'page', crossing: 'yapton', ev: 'state', data: { state: 'OPEN', nextClose: '2026-12-18T00:05:00.000Z', nextOpen: null } }),
  L({ ts: '2026-12-17T23:59:59.600Z', cat: 'page', crossing: 'yapton', ev: 'snapshot', data: { t: 1, age: 0, closures: [] } }),
  L({ ts: '2026-12-18T00:00:01.000Z', cat: 'page', crossing: 'yapton', ev: 'change', data: { t: 2, age: 5, n: 1 } }),
  L({ ts: '2026-12-18T00:00:02.000Z', cat: 'page', crossing: 'other', ev: 'change', data: { t: 3 } }),
  L({ ts: '2026-12-18T00:00:03.000Z', cat: 'closures', crossing: 'yapton', role: 'serving' }),
  '{"broken',
  ''
];
const r = convert(lines, 'yapton');
check('stream lines by UTC day, in the Mac recorder\'s shape', r.stream, {
  '2026-12-17': [L({ rx: '2026-12-17T23:59:59.600Z', ev: 'snapshot', data: { t: 1, age: 0, closures: [] } })],
  '2026-12-18': [L({ rx: '2026-12-18T00:00:01.000Z', ev: 'change', data: { t: 2, age: 5, n: 1 } })] });
check('state lines: { rx, state, nextClose, nextOpen }', r.state, {
  '2026-12-17': [L({ rx: '2026-12-17T23:59:59.500Z', state: 'OPEN', nextClose: '2026-12-18T00:05:00.000Z', nextOpen: null })] });
check('other crossings, other kinds of line and broken lines are left out', Object.values(r.stream).flat().length, 2);
console.log();
if (fail) { console.error(`${fail} FAILED, ${pass} passed`); process.exit(1); }
console.log(`All ${pass} tests passed.`);
