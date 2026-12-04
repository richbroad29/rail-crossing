'use strict';

// tools/learn-routes.js platformsOf (logic tool, ticket 16): the berths trains stand in at the last station they call at
// before the crossing, voted per station and booked platform. Made-up trains with a planted answer:
//   STN platform 1 -> berth P1 (40 trains on 8 days; 12 of them matched to the berth before, AA:0010, because their
//                      lateness changed on the way: a minority, so P1 wins the vote);
//   STN platform 2 -> berth P2 (6 trains on 3 days: kept, recurring);
//   STN platform 3 -> berth P3 (3 trains on 1 day: dropped, fewer than MIN_ROUTE_DAYS days);
//   FAR (an earlier call of every train): never a LAST call, so never voted for;
//   NO platform booked at OTH -> berth Q1 (5 trains on 5 days), listed with bookedPlatforms [null].
// Freight and unlinked trains don't vote.

const { platformsOf, MIN_ROUTE_DAYS } = require('../tools/learn-routes');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}

const T0 = Date.parse('2026-07-01T08:00:00Z');
// A train: approach berth 0010 for 60 s, then the platform berth for `stand` s, then 0004 for 30 s, then crosses.
// Booked departure from the station = when it really left + `skew` s (0 = on time; a large skew lands the match on
// the berth before).
function train(day, n, station, platform, berth, { stand = 120, skew = 0, cls = 'passenger', linked = true } = {}) {
  const t0 = T0 + day * 864e5 + n * 600e3;
  const seg = [['AA:0010', t0], [berth, t0 + 60e3], ['AA:0004', t0 + (60 + stand) * 1e3]];
  const t = t0 + (90 + stand) * 1e3, dep = t0 + (60 + stand) * 1e3;
  const xMs = t;   // on time at the crossing: lateness 0
  const locs = [{ tiploc: 'FAR', ms: dep - 900e3, stop: true, platform: null },
    { tiploc: station, ms: dep + skew * 1e3, stop: true, platform },
    { tiploc: 'END', ms: xMs + 300e3, stop: true, platform: null }];
  return { cls, seg, t, day: `2026-07-${String(day + 1).padStart(2, '0')}`, link: linked ? { lateSecs: 0, xMs, locs } : null };
}

const runs = [];
for (let d = 0; d < 8; d++) for (let i = 0; i < 5; i++) runs.push(train(d, i, 'STN', '1', 'AA:P001', { skew: d * 5 + i < 12 ? -150 : 0 }));
for (let d = 0; d < 3; d++) for (let i = 0; i < 2; i++) runs.push(train(d, 10 + i, 'STN', '2', 'AA:P002'));
for (let i = 0; i < 3; i++) runs.push(train(0, 20 + i, 'STN', '3', 'AA:P003'));
for (let d = 0; d < 5; d++) runs.push(train(d, 30, 'OTH', null, 'AA:Q001'));
runs.push(train(0, 40, 'STN', '1', 'AA:F999', { cls: 'freight' }));
runs.push(train(1, 40, 'STN', '1', 'AA:U999', { linked: false }));

console.log('platformsOf');
const out = platformsOf(runs), list = out.list;
check('stations and berths found: STN P1, STN P2, OTH Q1 (P3 on one day dropped; FAR never a last call)',
  list.map(p => [p.station, p.berth]), [['OTH', 'AA:Q001'], ['STN', 'AA:P001'], ['STN', 'AA:P002']]);
check('P1 won its platform\'s vote with 28 of 40 last calls (the 12 skewed went to the berth before)',
  [list[1].bookedPlatforms, list[1].lastCalls, list[1].votedFor], [['1'], 28, 0.7]);
check('P2 kept: on 3 days (MIN_ROUTE_DAYS)', [MIN_ROUTE_DAYS, list[2].lastCalls, list[2].from, list[2].to], [3, 6, '2026-07-01', '2026-07-03']);
check('no booked platform is a platform of its own', list[0].bookedPlatforms, [null]);
check('time stood in the platform berth', list[1].standSecs.p50, 120);
check('last calls counted per station (freight and unlinked trains left out)', [...out.lastCalls].sort(), [['OTH', 5], ['STN', 49]]);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
