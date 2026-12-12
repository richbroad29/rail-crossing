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

console.log('a junction ahead (ticket 17, Rich 5 Dec)');
{
  // Berths 0 J (before a junction), 1 S (the straight line), 2 L (a branch through a station LST), 3 TRIG, 4 X. From J:
  // straight on 100 s to TRIG; round the branch 600 s (those trains' timetable calls at LST); trains that only stop at
  // CPS on the straight line 160 s (a calling pattern, same berths: not a route). Old days 0-40, recent 75-100.
  const R = { berths: ['BM:J', 'BM:S', 'BM:L', 'BM:TRIG', 'BM:X'], tiplocs: ['LST', 'CPS', 'ORG'], types: ['stopping'], headcodes: ['2Y00'],
    dirs: [{ key: 'down', clear: { from: 'BM:TRIG', to: 'BM:X' }, onRoute: { 'BM:J': 3, 'BM:S': 2, 'BM:L': 2, 'BM:TRIG': 1 }, platforms: [] }], closures: [] };
  const radd = (day, j, via, calls) => { const sT = -50;
    const t = [0, 0, 0, sT + 100, 1, 0, sT - j, via ? 2 : 1, sT - j + (via ? 100 : 40), 3, sT, 4, sT + 100];
    R.closures.push([T0 + day * DAY + R.closures.length * 60, 120, 1, t, 0, [0, 60, 2, 2, -1, -1, calls, -1, -1, null, null, -1], 0, 0, 0]); };
  for (let i = 0; i < 15; i++) { radd(i, 600, true, [0]); radd(75 + i, 600, true, [0]); radd(20 + i, 100, false, []); radd(80 + i, 100, false, []); }
  for (let i = 0; i < 12; i++) { radd(i, 160, false, [1]); radd(76 + i, 160, false, [1]); }
  radd(100, 100, false, []);
  const L = T.berthLadder(R, T.populations(R, { dirIdx: 0, typeIdx: 0, mode: 'close' }), { mode: 'close', target: 3, add: 50, canTime: b => b < 3 }), at = b => L.rows.find(r => r.b === b);
  const j = at(0).route;
  check('J: the timetable says which way (calls at LST: round the branch, 600 s; not: straight on, 100 s), checked on the recent days',
    [j && j.fact, j && j.yes.secs, j && j.no.secs, !!(j && j.check && j.check.helps)], ['calls:LST', 600, 100, true]);
  const line = JSON.parse(JSON.stringify(R)); line.closures = line.closures.filter(c => c[3][7] !== 2);   // no branch trains
  check('no branch: trains that stop at CPS take 160 s from J, the others 100 s, through the same berths: a calling pattern, not a way at a junction, no split',
    T.berthLadder(line, T.populations(line, { dirIdx: 0, typeIdx: 0, mode: 'close' }), { mode: 'close', target: 3, add: 50, canTime: b => b < 3 }).rows.find(r => r.b === 0).route, null);
  const unl = JSON.parse(JSON.stringify(R)); for (const c of unl.closures) c[5][2] = -1;
  check('no timetable entries: nothing to say which way, no split', T.berthLadder(unl, T.populations(unl, { dirIdx: 0, typeIdx: 0, mode: 'close' }), { mode: 'close', target: 3, add: 50, canTime: b => b < 3 }).rows.find(r => r.b === 0).route, null);
}

console.log('past the trigger (the guard, Portslade 11 Dec)');
{
  // Berths 0 TRIG, 1 PROT (the last berth before the crossing), 2 X (past it), 3 OFF (off the routes). Group P: the
  // barrier comes down 30 s after the TRIG strike, the train enters PROT 70 s after it (40 s after the barrier), OFF on
  // its way in, crosses at +100. Group Q: only 4 trains of its own (under MIN_TRAINS), which enter PROT 10 s after TRIG
  // (barrier down 60 s after TRIG): too few, so the type's (P and Q together) is used. One train never reaches TRIG.
  const P = { berths: ['BM:TRIG', 'BM:PROT', 'BM:X', 'BM:OFF'], tiplocs: [], types: ['stopping'], headcodes: ['1A00'],
    dirs: [{ key: 'up', clear: { from: 'BM:PROT', to: 'BM:X' }, onRoute: { 'BM:TRIG': 2, 'BM:PROT': 1 } }], closures: [] };
  const grp = [];
  const padd = (i, g, trig, prot) => { const t = trig == null ? [0, 0, 0, 100, 1, 1, prot, 2, 100] : [0, 0, 0, 100, 1, 0, trig, 3, prot - 5, 1, prot, 2, 100];
    P.closures.push([T0 + i * 600, 200, 1, t, 0, null, 0, 0, 0]); grp.push(g); };
  for (let i = 0; i < 20; i++) padd(i, 'P', -30, 40);
  for (let i = 0; i < 4; i++) padd(20 + i, 'Q', -60, -50);
  padd(30, 'P', null, 40);
  const rows = g => T.pastTrigger(P, T.populations(P, { dirIdx: 0, typeIdx: 0, mode: 'close', inGroup: (c, ci) => grp[ci] === g }), { target: 0, canTime: b => b < 2 });
  const rp = rows('P');
  check('P: PROT, entered after the trigger, 40 s after the barrier came down: -40 s, from the group\'s 20 trains (the one that missed TRIG not counted)',
    rp.map(r => [r.b, r.secs, r.n, r.source]), [[1, -40, 20, 'group']]);
  check('...X (the clear step\'s berth) and OFF (off the routes) are not listed', rp.some(r => r.b === 2 || r.b === 3), false);
  const rq = rows('Q');
  check('Q (4 trains): the type\'s, 24 trains; the time 90% of them beat, so Q\'s own +50 s (median -40 s)', rq.map(r => [r.b, r.secs, r.n, r.source]), [[1, 50, 24, 'type']]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
