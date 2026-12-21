'use strict';
// tools/closure-sharing.js (crossing-launch CLOSURE-SHARING.md, Rich 13 Dec 2026): pairs of trains crossing one after
// the other, the gap the logic plans between the first's barrier-up and the next's barrier-down, kept or raised, and
// the x the fewest pairs a day disagree with. Planted on Yapton's draft definition and learned routes with a small
// groups block (no splits) and a hand-made tool data file whose answers are known.
// usage: node test/closure-sharing.test.js
const fs = require('fs');
const path = require('path');
const CS = require('../tools/closure-sharing');

const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const draft = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.draft.json'), 'utf8'));
const routes = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.routes.json'), 'utf8'));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}

// The logic: up stopping closes at its BH76 strike + 100 s and is up 20 s after its clear step into AR12; down "none"
// closes at BH71 + 40 s and is up 10 s after its step into BH75.
const tm = to => ({ to, berths: {} });
const groups = { format: 2, closureSecs: 150, holidays: [], dirs: {
  up: { toClearMs: { 'BM:BH76': 150000 }, types: {
    stopping: { close: { berth: 'BM:BH76', offset: 100 }, lead: 100, open: { berth: 'BM:AR12', lag: 20 }, trains: 100, timings: { down: tm('BM:BH76'), up: tm('BM:AR12') } } } },
  down: { toClearMs: { 'BM:BH71': 90000 }, types: {
    none: { close: { berth: 'BM:BH71', offset: 40 }, lead: 100, open: { berth: 'BM:BH75', lag: 10 }, trains: 100, timings: { down: tm('BM:BH71'), up: tm('BM:BH75') } } } } } };
const def = { ...JSON.parse(JSON.stringify(draft)), groups };

// The tool's data file: berths by position; a train = [dir, type, headcode, clear step (s from the closure's start), link,
// berth, s, berth, s ...]; a closure = [start, duration, trains, first, last, firstFeatures, lastFeatures, since up, flags].
const B = { BH76: 0, AR12: 1, BH71: 2, BH75: 3 };
const T0 = Date.parse('2026-11-11T10:00:00Z') / 1000;
const up = (hc, s76, sClear) => [0, 0, hc, sClear, 0, B.BH76, s76, B.AR12, sClear];
const dn = (hc, s71, sClear) => [1, 1, hc, sClear, 0, B.BH71, s71, B.BH75, sClear];
const D = { crossing: { id: 'test', name: 'Test crossing' }, berths: ['BM:BH76', 'BM:AR12', 'BM:BH71', 'BM:BH75'],
  dirs: [{ key: 'up', clear: { to: 'BM:AR12' } }, { key: 'down', clear: { to: 'BM:BH75' } }], types: ['stopping', 'none'],
  headcodes: ['1A01', '2B02', '1A03', '1A05', '1A07', '2B08', '1A09', '2B10', '1A11'], generated: { barrierRise: { secs: 6 } },
  closures: [
    // 1: 1A01 up (planned up 60 + 20 = 80) then 2B02 down (planned down 50 + 40 = 90): gap +10, KEPT.
    [T0, 170, 2, up(0, -100, 60), dn(1, 50, 150), null, null, null, 0],
    // 2: 60 s later, 1A03 up (planned down T0+230-100+100 = T0+230; 2B02's planned up T0+150+10 = T0+160): gap +70, RAISED.
    [T0 + 230, 170, 1, up(2, -100, 60), null, null, null, 60, 0],
    // 3: 1A05 up, same direction (planned down T0+400+(-155)+100 = T0+345; 1A03's up T0+230+80 = T0+310): gap +35 -> make
    //    it overlap: strike at -195 -> T0+305, gap -5, RAISED (the barrier went up between: a same-direction overlap).
    [T0 + 400, 170, 1, up(3, -195, 60), null, null, null, 0, 0],
    // 4: flagged (a signalling-data gap): left out, and it breaks the chain (no pair with 3 or 5).
    [T0 + 700, 100, 1, up(4, -100, 60), null, null, null, 130, 4],
    // 5: three trains: the two pairs inside are left out; its first (2B08) has no pair before it (chain broken by 4).
    [T0 + 900, 300, 3, dn(5, 20, 100), up(6, -50, 250), null, null, 100, 0],
    // 6: 2B10 down after 1A09 up (planned up T0+900+250+20 = T0+1170; planned down T0+1300+(-100)+40 = T0+1240): +70 RAISED.
    [T0 + 1300, 120, 1, dn(7, -100, 60), null, null, null, 100, 0],
    // 7: 1A11 up with no strike into its trigger: no planned barrier-down, left out (the pair 2B10 -> 1A11).
    [T0 + 1500, 120, 1, [0, 0, 8, 60, 0, B.AR12, 60], null, null, null, 80, 0],
  ] };

console.log('A. The pairs');
const { out, pairs } = CS.analyse(def, routes, D, {});
check('five pairs: kept +10 (opposite), raised +70 (opposite), raised -5 (same), raised +70 (opposite) ... and what was left out',
  pairs.map(p => [p.a, p.b, p.kind, p.gap, p.kept]),
  [['1A01u', '2B02d', 'opposite', 10, true], ['2B02d', '1A03u', 'opposite', 70, false], ['1A03u', '1A05u', 'same', -5, false], ['1A09u', '2B10d', 'opposite', 70, false]]);
check('left out: 2 pairs inside the 3-train closure, 1 with no planned barrier-down, 1 flagged closure', out.left, { flagged: 1, inside3: 2, noPlan: 1 });
check('one day; the real barrier-up between closures 1 and 2: 60 s since fully up + 6 s rise', [out.days, pairs[1].upSecs], [1, 66]);

console.log('B. x, every second from 0 s (Rich, 13 Dec 2026)');
check('opposite: 0-9 s call the kept pair two (1 wrong); 10-69 s call all three right; 70 s calls both raised pairs one: the scan stops there (more than 10% worse than the best); best and chosen 10 s',
  [out.opposite.scan.map(r => r.x).join(','), out.opposite.scan.map(r => r.wrong).join(','), out.opposite.best, out.opposite.chosen].map(String),
  [Array.from({ length: 71 }, (_, i) => i).join(','), [...Array(10).fill(1), ...Array(60).fill(0), 2].join(','), '10', '10']);
const row = (s, x) => s.scan.find(r => r.x === x);
check('...at 0 s the kept pair is called two (1 a day, its 10 s gap); at 70 s both raised pairs are called one (2 a day, 66 + 106 s up)',
  [row(out.opposite, 0).openKeptPerDay, row(out.opposite, 0).openKeptMinPerDay, row(out.opposite, 70).closedUpPerDay, row(out.opposite, 70).closedUpMinPerDay],
  [1, 0.17, 2, 2.87]);
check('today\'s 20 s (the draft\'s) counted as today', [out.opposite.today.x, out.opposite.today.wrong], [draft.timing.mergeOppositeMaxGapSecs, draft.timing.mergeOppositeMaxGapSecs < 70 && draft.timing.mergeOppositeMaxGapSecs >= 10 ? 0 : -1]);
check('same direction: the overlap was raised: "never" calls it right (for information); from 0 s (the engine\'s overlap rule) it is called one, so best and chosen 0 s',
  [out.same.info[0].x, out.same.info[0].wrong, out.same.scan[0].closedUpPerDay, out.same.best, out.same.chosen], ['never', 0, 1, 0, 0]);
{ // The 5% rule. 100 kept pairs always called two (gap 1000 s); kept at 25 s (6), 35 s (3), 40 s (1); raised at 45 s (100).
  // Wrong: under 25 s 110, 25-34 s 104, 35-39 s 101, 40-44 s 100 (best), 45 s 200 (stop). Within 5% of 100: from 25 s.
  const P = [];
  const add = (gap, kept, n) => { for (let i = 0; i < n; i++) P.push({ gap, kept, upSecs: 0 }); };
  add(1000, true, 100); add(25, true, 6); add(35, true, 3); add(40, true, 1); add(45, false, 100);
  const s = CS.score(P, 1);
  check('the 5% rule: fewest wrong at 40 s (100); the lowest within 5% is 25 s (104); 20 s is not (110); the scan stopped at 45 s',
    [s.best, s.chosen, row(s, 20).wrong, row(s, 25).wrong, row(s, 40).wrong, s.scannedTo], [40, 25, 110, 104, 100, 45]);
}
check('today\'s settings read from the definition', out.today.mergeOppositeMaxGapSecs, draft.timing.mergeOppositeMaxGapSecs);
check('the barrier in the feed (the draft has liveBarrier): beforeUp over every pair; overdue over the kept pair and the two whose barrier rose more than 10 s after the first train\'s planned barrier-up (closures 2 and 5)',
  [!!draft.liveBarrier, out.beforeUp.n, out.overdue.n], [true, 4, 3]);

console.log('D. A separate x per combination of the two trains (step 7)');
{ // Two combinations that need different x: "up s > down t" is kept at 30 s and raised at 60 s (any x 30-59 is right);
  // "up n > down t" is kept at 5 s and raised at 15 s (5-14). One x gets 30 pairs a day wrong; one each gets none.
  const P = [], T0 = Date.parse('2026-11-02T12:00:00Z');
  for (let d = 0; d < 10; d++) for (let i = 0; i < 30; i++) {
    const at = T0 + d * 864e5 + i * 6e4, base = { aDir: 'up', bDir: 'down', bType: 't', aGroup: null, downGroup: null, upSecs: 60 };
    P.push({ ...base, at, aType: 's', gap: 30, kept: true }, { ...base, at, aType: 's', gap: 60, kept: false },
      { ...base, at, aType: 'n', gap: 5, kept: true }, { ...base, at, aType: 'n', gap: 15, kept: false });
  }
  const c = CS.combinations(P, { resamples: 200 });
  const tt = c.rows.filter(r => r.split === 'type > type');
  check('every day tested with x chosen from the other 9: one x 30 wrong a day; by type > type none, at every minimum', [c.days, c.folds, tt.map(r => [r.min, r.oneX, r.splitX])],
    [10, 10, [[20, 30, 0], [50, 30, 0], [100, 30, 0]]]);
  check('...worth showing Rich, with its values from all the days (30 s and 5 s; one x 5 s otherwise)',
    [c.worth.includes('type > type'), c.single, c.values['type > type'].map(v => [v.k, v.x]).sort()], [true, 5, [['up n > down t', 5], ['up s > down t', 30]]]);
}

console.log('E. Same direction is a yes/no (Rich, 21 Dec 2026)');
check('both totals, the fewer wrong chosen; the draft\'s "overlap" counted as today', [out.same.share, out.same.today.x], [{ never: 0, overlap: 1, chosen: 'never' }, 'overlap']);
{ const kept = JSON.parse(JSON.stringify(D)); // the same overlap, but the barrier stayed down for both
  kept.closures[2] = [T0 + 230, 340, 2, up(2, -100, 60), up(3, -25, 230), null, null, 60, 0];   // planned down T0+305, up T0+310: gap -5
  kept.closures.splice(1, 1);
  const o2 = CS.analyse(def, routes, kept, {}).out;
  check('an overlap the barrier stayed down for: "overlap" chosen', [o2.same.share], [{ never: 1, overlap: 0, chosen: 'overlap' }]); }
check('the report prints the setting', /SAME DIRECTION, the setting: "never" 0 wrong a day, "overlap" 1: CHOSEN "never"/.test(CS.report(out)), true);

console.log('C. The holds file');
const h = CS.holdsFile(out, { opposite: 10, same: 'never', beforeUp: 10, overdue: 120 }, 'test', true);
check('Rich\'s pick written where write-definition.js reads it, with the counts as provenance',
  [h.mergeOppositeMaxGapSecs, h.sameDirectionShare, h.holdForNextSecs, /4 pairs over 1 days/.test(h._provenance), /picked 10/.test(h._provenance)], [10, 'never', { beforeUp: 10, overdue: 120 }, true, true]);
check('...no barrier in the feed: no holdForNextSecs', 'holdForNextSecs' in CS.holdsFile(out, { opposite: 30 }, 'test', false), false);
check('...rewriting a file keeps what it replaces as _previous', CS.holdsFile(out, { opposite: 0, beforeUp: 0, overdue: 114 }, 'test', true, { holdForNextSecs: { beforeUp: 60, overdue: 90 }, mergeOppositeMaxGapSecs: 20, sameDirectionShare: 'overlap', _provenance: 'old' })._previous,
  { holdForNextSecs: { beforeUp: 60, overdue: 90 }, mergeOppositeMaxGapSecs: 20, sameDirectionShare: 'overlap', _provenance: 'old' });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
