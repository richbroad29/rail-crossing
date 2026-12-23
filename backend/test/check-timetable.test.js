'use strict';
// tools/check-timetable.js: the booked trains a definition's timing points lose (Wallsend, 23 Dec 2026).
// usage: node test/check-timetable.test.js
const { readDay } = require('../tools/check-timetable');
let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
// 3S93's own timetable that week (G25658): out through Pevensey & Westham and Bexhill, and back.
const at = (tiploc_code, pass) => ({ location_type: 'LI', tiploc_code, pass, arrival: null, departure: null });
const entry = (signalling_id, locs, days = '1111100') => JSON.stringify({ JsonScheduleV1: { CIF_train_uid: 'X', schedule_start_date: '2026-05-18', schedule_end_date: '2026-12-11', schedule_days_runs: days,
  schedule_segment: { signalling_id, schedule_location: locs.map(([t, p]) => at(t, p)) } } });
const rhtt = entry('3S93', [['WILDJN', '0922'], ['PVNSYAW', '0926H'], ['BEXHILL', '0937H'], ['HASTING', '1002'], ['BEXHILL', '1012H'], ['PVNSYAW', '1023H'], ['WILDJN', '1029']]);
const once = entry('1F08', [['WILDJN', '0920'], ['PVNSYAW', '0924'], ['BEXHILL', '0936']]);
const sched = to => ({ tiplocsBefore: { down: ['WILDJN', 'PVNSYAW'], up: ['BEXHILL', 'CODNBCH'] }, interpolation: { down: { from: 'PVNSYAW', to, fraction: 0.2 }, up: { from: to, to: 'PVNSYAW', fraction: 0.8 } } });
const run = (to, day = '2026-11-24') => { const r = readDay([rhtt, once, ''], day, sched(to)); return [r.kept, r.twice, [...r.lost]]; };
check('a pair the out-and-back train is not timed at: thrown away, its points named', run('CODNBCH'), [1, 0, [['3S93 PVNSYAW>BEXHILL BEXHILL>PVNSYAW', 1]]]);
check('the pair it is timed at: read, as passing twice', run('BEXHILL'), [2, 1, []]);
check('a day neither runs: nothing', run('CODNBCH', '2026-11-29'), [0, 0, []]);
console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nAll ${pass} checks passed.`);
process.exitCode = fail ? 1 : 0;
