'use strict';
// crossing-figures.js: the page's About figures from a record of closures (Rich, 13 Dec 2026).
const { measure, readBarrierCsv } = require('../scripts/crossing-figures');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${JSON.stringify(actual)}\n          expected: ${JSON.stringify(expected)}`); fail++; }
}

// Three November days (GMT = UTC). Day 1 and 3: a closure every hour 06:00-21:59 lasting 120 s, plus
// two more at 12:xx (180 s) on day 1 and at 17:xx (180 s) on day 3. Day 2: one closure (line closed).
const at = (d, h, m) => Date.parse(`2026-11-0${d}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
const cl = [];
for (const d of [1, 3]) for (let h = 6; h < 22; h++) cl.push({ start: at(d, h, 5), end: at(d, h, 7) });
cl.push({ start: at(1, 12, 30), end: at(1, 12, 33) }, { start: at(1, 12, 45), end: at(1, 12, 48) });
cl.push({ start: at(3, 17, 30), end: at(3, 17, 33) }, { start: at(3, 17, 45), end: at(3, 17, 48) });
cl.push({ start: at(2, 10, 0), end: at(2, 10, 2) });

const f = measure(cl, { from: '2026-11-01', to: '2026-11-03' });
check('the near-empty day is left out as line closed', [f.days, f.daysLineClosed, f._lineClosed], [2, 1, ['2026-11-02']]);
check('closures counted only on the days counted', f.closures, 36);
check('mean closures a day', f.perDay, 18);
check('mean time closed a day: 16 x 120 s + 2 x 180 s', f.closedSecsPerDay, 2280);
check('middle half of lengths', [f.downP25Secs, f.downP75Secs], [120, 120]);
check('busiest hour = most closures on average, the earliest on a tie', [f.busiestHour, f.busiestHourPerHour], [12, 2]);
check('busy run: only hours at least 85% as busy as the top one', [f.busyFrom, f.busyTo, f.busyPerHour], [12, 13, 2]);

// A flat day: every hour 07-19 the same, so the run is 07:00-20:00 and the busiest hour the first.
const flat = [];
for (let h = 7; h < 20; h++) for (const m of [0, 15, 30, 45]) flat.push({ start: at(4, h, m), end: at(4, h, m + 2) });
const g = measure(flat, { from: '2026-11-04', to: '2026-11-04' });
check('flat day: busy 7am-8pm, 4 an hour', [g.busyFrom, g.busyTo, g.busyPerHour, g.busiestHour], [7, 20, 4, 7]);

// UK time, not UTC: in summer 07:30 UTC is 08:30 BST.
const s = measure([{ start: Date.parse('2026-07-01T07:30:00Z'), end: Date.parse('2026-07-01T07:32:00Z') }], { from: '2026-07-01', to: '2026-07-01' });
check('hours are UK clock hours', s.busiestHour, 8);

// --no-data days are left out and counted separately.
const n = measure(cl, { from: '2026-11-01', to: '2026-11-03', noData: ['2026-11-02'] });
check('a no-data day is left out, not called line closed', [n.days, n.daysNoData, n.daysLineClosed, n.closures], [2, 1, 0, 36]);

// Network Rail's EIR log (CRLF as it arrives).
const csv = 'Site,Channel,Date (UTC),Time,Up/Dn,Level crossing\r\nPortslade,PE DN KR,01/11/2026,00:00:31,DN to UP,Road closed\r\n' +
  'Portslade,PE DN KR,01/11/2026,00:02:03,UP to DN,Road Open\r\nPortslade,PE DN KR,01/11/2026,00:09:21,DN to UP,Road closed\r\n';
check('barrier log: road closed to road open; an unfinished one is dropped', readBarrierCsv(csv),
  [{ start: Date.parse('2026-11-01T00:00:31Z'), end: Date.parse('2026-11-01T00:02:03Z') }]);

// S-Class barrier log: CLOSED to RAISE_START for one crossing, a doubled line counted once, a CLOSED with no
// RAISE_START dropped, another crossing ignored.
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figs-sclass-'));
const L = (c, phase, ft) => JSON.stringify({ ts: ft.replace('.000Z', '.400Z'), feedTime: ft, area: 'BM', crossing: c, phase });
const lines = [L('YN', 'LOWER_START', '2026-12-06T00:06:06.000Z'), L('YN', 'CLOSED', '2026-12-06T00:06:23.000Z'),
  L('YN', 'CLOSED', '2026-12-06T00:06:23.000Z'), L('XX', 'CLOSED', '2026-12-06T00:07:00.000Z'),
  L('YN', 'RAISE_START', '2026-12-06T00:09:30.000Z'), L('YN', 'RAISE_START', '2026-12-06T00:09:30.000Z'),
  L('YN', 'OPEN', '2026-12-06T00:09:36.000Z'), L('YN', 'CLOSED', '2026-12-06T00:20:00.000Z'),
  L('YN', 'CLOSED', '2026-12-06T00:30:00.000Z'), L('YN', 'RAISE_START', '2026-12-06T00:32:00.000Z')];
fs.writeFileSync(path.join(dir, 'barrier-2026-12-06.jsonl.gz'), zlib.gzipSync(lines.join('\n') + '\n'));
const { readSclassDir } = require('../scripts/crossing-figures');
check('S-Class: CLOSED to RAISE_START, doubles once, a lost RAISE_START dropped', readSclassDir(dir, 'YN', '2026-12-06', '2026-12-06'),
  [{ start: Date.parse('2026-12-06T00:06:23Z'), end: Date.parse('2026-12-06T00:09:30Z') },
   { start: Date.parse('2026-12-06T00:30:00Z'), end: Date.parse('2026-12-06T00:32:00Z') }]);
fs.rmSync(dir, { recursive: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
