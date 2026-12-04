'use strict';
// src/groups/timings.js (logic tool ticket 16): berth timings calculated by code, with the check that stands in for a
// person. Planted railway, one direction, one train type, berths 0 FAR, 1 MID, 2 TRIG (the trigger), 3 PLAT (a
// station's platform), 4 X (past the crossing), 5 OFF (off the routes). Every train: PLAT -> FAR -> MID -> TRIG -> X;
// leaves PLAT 300 s before TRIG, FAR->TRIG 300 s, the barrier starts down 50 s after the TRIG strike (offset 50), the
// train crosses 100 s after the strike (lead 50 s), fully up 70 s after crossing. MID->TRIG depends on the group:
//   A  40 trains before the last 30 days, 20 in them: 100 s
//   B  12 before, 12 in them: 160 s (steady: keeps its own timing)
//   C  12 before at 160 s, 12 in them at 100 s (changed: its own older timing predicts the recent closures 60 s off,
//      the type's 0 s: the check switches it to the type's)
//   E  12 before, 4 in them: 160 s (too few recently: this group on all days)
// Timing points: booked T0 300 s before the crossing, T1 300 s after; trains cross 60 s late: share 0.6.
const T = require('../src/groups/timings');
let pass = 0, fail = 0;
const check = (label, got, want) => { const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${g}\n          expected: ${w}`); fail++; } };

const DAY = 86400, T0 = 1780000000;
const D = { berths: ['BM:FAR', 'BM:MID', 'BM:TRIG', 'BM:PLAT', 'BM:X', 'BM:OFF'], tiplocs: ['STN', 'T0', 'T1'], types: ['stopping'], headcodes: ['1A00'],
  dirs: [{ key: 'up', clear: { from: 'BM:TRIG', to: 'BM:X' }, onRoute: { 'BM:FAR': 3, 'BM:MID': 2, 'BM:TRIG': 1, 'BM:PLAT': 4 }, platforms: [{ station: 'STN', berth: 'BM:PLAT' }] }], closures: [] };
const group = [];
function add(day, g, mid) {
  const sT = -50, cross = 100;
  const t = [0, 0, 0, sT + cross, 1, 3, sT - 400, 0, sT - 300, 5, sT - 250, 1, sT - mid, 2, sT, 4, sT + cross];
  const f = [0, 60, -1, -1, -1, -1, [], -1, -1, null, null, 0, sT - 400, 1, sT + cross - 60 - 300, 2, sT + cross - 60 + 300];
  D.closures.push([T0 + day * DAY + group.length * 60, 120, 1, t, 0, f, 0, 0, 0]); group.push(g);
}
for (let i = 0; i < 40; i++) add(i % 20, 'A', 100);
for (let i = 0; i < 20; i++) add(75 + (i % 20), 'A', 100);
for (let i = 0; i < 12; i++) { add(30 + i, 'B', 160); add(76 + i, 'B', 160); }
for (let i = 0; i < 12; i++) { add(42 + i, 'C', 160); add(77 + i, 'C', 100); }
for (let i = 0; i < 12; i++) add(55 + i, 'E', 160);
for (let i = 0; i < 4; i++) add(80 + i, 'E', 160);
add(100, 'A', 100);            // the last day: the last 30 days start on day 70
const canTime = b => b in { 0: 1, 1: 1, 2: 1, 3: 1 };
const pops = (g, mode = 'close') => T.populations(D, { dirIdx: 0, typeIdx: 0, mode, inGroup: (c, ci) => group[ci] === g });
const ladder = (g, mode = 'close') => T.berthLadder(D, pops(g, mode), mode === 'close' ? { mode, target: 2, add: 50, canTime } : { mode, target: 4, add: 70, canTime });
const row = (L, b) => L.rows.find(r => r.b === b) || {};

console.log('populations');
const PA = pops('A');
check('A: 21 closures in the last 30 days, 61 on all days; the type 49 recent of 125', [PA.group.length, PA.groupAll.length, PA.type.length, PA.typeAll.length], [21, 61, 49, 125]);

console.log('ladder');
const LA = ladder('A');
check('A: FAR 300 s, MID 100 s, PLAT 400 s, from its own trains; OFF (off the routes) not listed', [row(LA, 0).secs, row(LA, 1).secs, row(LA, 3).secs, row(LA, 1).source, LA.rows.some(r => r.b === 5)], [300, 100, 400, 'group', false]);
check('time usually spent in each berth (ticket 17), from the same trains: PLAT 100 s, FAR 50 s, MID 100 s', [row(LA, 3).stay, row(LA, 0).stay, row(LA, 1).stay], [100, 50, 100]);
check('...farthest first; predicting from MID and at the trigger is exact', [LA.rows.map(r => r.b), row(LA, 1).meas.gap, LA.atTarget.gap, LA.nReached], [[3, 0, 1], 0, 0, 21]);

console.log('the check');
const LB = ladder('B'), LC = ladder('C'), LE = ladder('E');
check('B (steady 160 s): keeps its own timing; its older timing 0 s off, the type\'s 60 s', [row(LB, 1).source, row(LB, 1).secs, row(LB, 1).check.harms, Math.round(row(LB, 1).check.own), Math.round(row(LB, 1).check.type)], ['group', 160, false, 0, 60]);
check('C (changed to 100 s): its older timing would be 60 s off, the type\'s 0 s: switched to the type\'s', [row(LC, 1).check.harms, Math.round(row(LC, 1).check.own), Math.round(row(LC, 1).check.type), row(LC, 1).source, row(LC, 1).secs, LC.switched], [true, 60, 0, 'type', 100, 1]);
check('...its time in MID comes with it, from the type\'s trains (33 of 49 at 100 s, 16 at 160 s): 100 s; B\'s own 160 s', [row(LC, 1).stay, row(LB, 1).stay], [100, 160]);
check('...FAR, where C was never different, keeps its own', [row(LC, 0).source, row(LC, 0).check.harms], ['group', false]);
check('E (4 trains recently): this group on all days, 160 s; too few recent closures to judge (under 10): not checked', [row(LE, 1).source, row(LE, 1).n, row(LE, 1).secs, row(LE, 1).check], ['group, all days', 16, 160, null]);
check('a whole type (no group): no check against itself', T.berthLadder(D, T.populations(D, { dirIdx: 0, typeIdx: 0, mode: 'close' }), { mode: 'close', target: 2, add: 50, canTime }).switched, 0);

console.log('barrier up');
const LU = ladder('A', 'open');
check('A: to X + lag 70 s: TRIG 100 s, exact', [row(LU, 2).secs, row(LU, 2).meas.gap, row(LU, 2).meas.late10], [100, 0, 0]);

console.log('board step');
const plats = T.platformMap(D, 0);
check('platforms from the data file', [...plats].map(([s, b]) => [s, [...b]]), [[0, [3]]]);
check('departure: the strike after its last platform strike', T.departureOf(D.closures[0], plats), { dep: -350, station: 0 });
const BS = T.boardStep(D, PA, { target: 2, add: 50, platforms: plats });
check('leaving STN 300 s before the trigger, from its own trains; a board knowing the departure is exact', [BS.rows[0].station, BS.rows[0].secs, BS.rows[0].source, BS.rows[0].meas.gap, BS.nWithDeparture], [0, 300, 'group', 0, 21]);
check('a station with no platform known: its trains listed as unseen', T.boardStep(D, PA, { target: 2, add: 50, platforms: new Map() }).unseen, [[0, 21]]);

console.log('crossing point');
const X = T.crossingPoint(D, PA, { lead: 50 });
check('median share 0.6 (60 s late on a 600 s run), timing points T0 > T1', [Math.round(X.share * 100) / 100, X.tpBefore, X.tpAfter, X.runSecs, X.source], [0.6, 1, 2, 600, 'group']);
check('...exact at the median with the 50 s lead; halfway 60 s off', [X.meas.gap, Math.round(X.halfway.gap)], [0, 60]);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
