'use strict';
// tools/write-definition.js (Yapton ticket 10): a crossing's whole definition from its desk facts (seed), learned routes,
// the logic tool's groups block and Rich's holds, with every fallback setting worked out the same way for every crossing.
//   A. Yapton's seed + routes + a small groups block: written, and the loader's own checks pass; the fallbacks come from
//      the tool's types (classes, lead, lags), the approach berth and chain from the routes (a type trigger off the
//      busiest route brings its branch in before the join), the desk facts through unchanged.
//   B. A made-up second crossing: other direction names, no barrier in the feed, its own facts: written and loadable;
//      no liveBarrier; no hold settings needed but the merge gap.
//   C. Refused, every reason listed, never a default: a barrier without its holds; no merge gap; a desk fact missing; a
//      busiest route that never reaches the clear step.
//   D. --compare lists the settings that differ, comments and written stamps aside.
// usage: node test/write-definition.test.js
const fs = require('fs');
const path = require('path');
const { composeDefinition, validate, differences, lastPassing, busiestRoute, approachChain, oneLineFrom } = require('../tools/write-definition');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const clone = o => JSON.parse(JSON.stringify(o));
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const SEED = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.seed.json'), 'utf8'));
const ROUTES = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.routes.json'), 'utf8'));
const HOLDS = { holdForNextSecs: { beforeUp: 60, overdue: 90 }, mergeOppositeMaxGapSecs: 20, sameDirectionShare: 'never' };

// A small groups block (a real one is written from the logic tool by tools/write-logic.js): every type its own
// trigger, offset, lead and barrier-up lag, no splits; the westbound empty trains triggered on the Littlehampton branch.
const tm = to => ({ to, berths: {} });
const type = (trig, offset, lead, upBerth, lag, trains) => ({ close: { berth: trig, offset }, lead, open: { berth: upBerth, lag }, trains,
  timings: { down: tm(trig), up: tm(upBerth) } });
const GROUPS = {
  format: 2, closureSecs: 150, holidays: [],
  dirs: {
    up: { toClearMs: { 'BM:BH76': 150000 }, types: {
      stopping: type('BM:BH76', 151, 102, 'BM:AR12', 21, 12000),
      passing: type('BM:BH76', 43, 102, 'BM:AR12', 16, 0),
      ecs: type('BM:BH76', 106, 100, 'BM:AR12', 20, 700),
      none: type('BM:BH76', 43, 102, 'BM:AR12', 20, 1100) } },
    down: { toClearMs: { 'BM:BH71': 90000 }, types: {
      stopping: type('BM:BH71', 78, 123, 'BM:BH75', 18, 8500),
      passing: type('BM:BH71', 38, 113, 'BM:BH75', 18, 3400),
      ecs: type('BM:A034', 58, 113, 'BM:BH75', 15, 900),
      freight: type('BM:A007', 72, 124, 'BM:BH75', 24, 54) } }
  }
};

// ---- E. The approach chain starts where the order of two trains is settled
console.log('E. The approach chain starts after the last place trains pass each other');
{
  const P = JSON.parse(fs.readFileSync(path.join(cfgDir, 'polegate.routes.json'), 'utf8')), notes = [];
  check('Polegate up: from the Eastbourne platforms\' exit, not back through the station', approachChain(P, 'up', 'X7', '1370', [], notes).chain,
    ['0106', '0104', '0102', '1382', '1378', '1376', '1374', '1370']);
  check('said so, with how many trains passed', /starts at X7:0106: \d+ trains passed another after X7:0105/.test(notes.join()), true);
  check('kept whole where the seed says so (Yapton, live as it is)', approachChain(P, 'up', 'X7', '1370', [], [], true).chain.length > 20, true);
  const one = clone(P); one.directions.up.overtaking.differentTracks.where = [{ split: 'X7:0105 | overtaker via X7:R108 | overtaken via X7:R110', n: 2 }];
  check('a passing seen twice does not cut it', lastPassing(one, 'up', busiestRoute(one, 'up').berths, []), 0);
  const none = clone(P); delete none.directions.up.overtaking;
  check('no passing measured: the whole route', lastPassing(none, 'up', busiestRoute(none, 'up').berths, []), 0);
  const trig = approachChain(P, 'up', 'X7', '1370', ['X7:R112'], []).chain;
  // Hampden Park's own: two lines joining at the crossing, and Eastbourne's platforms
  const H = JSON.parse(fs.readFileSync(path.join(cfgDir, 'hampden-park.routes.json'), 'utf8')), ch = (d, clear, trigs) => approachChain(H, d, 'X7', clear, trigs, []).chain;
  const down = ch('down', '1385', ['X7:1416', 'X7:1377', 'X7:1379']), up = ch('up', '1378', ['X7:0102', 'X7:0106', 'X7:0101']);
  check('Hampden Park: one line only from where Hastings and Polegate join, and from the platforms\' exit', [down.includes('1377') && down.includes('1416'), oneLineFrom(H, 'down', 'X7', down), oneLineFrom(H, 'up', 'X7', up)], [true, '1385', '0106']);
  check('Polegate: one line all along, nothing written', oneLineFrom(P, 'up', 'X7', ['0106', '0104', '0102', '1382', '1378', '1376', '1374', '1370']), null);
  check('a trigger further out than the cut still comes in with its branch', trig.includes('R112') && trig.indexOf('R112') < trig.indexOf('1370'), true);
}

// ---- A. Yapton
console.log('A. Yapton: seed + routes + groups + holds');
{
  const { def, problems, notes } = composeDefinition({ id: 'yapton', seed: SEED, routes: ROUTES, groups: clone(GROUPS), holds: HOLDS });
  check('written, nothing refused', problems, []);
  check('the loader\'s checks pass (berth-first may not serve yet: the server\'s call)', validate(def, ROUTES), []);
  check('desk facts through unchanged', [def.name, def.road, def.crossingNumber, def.crossingType, def.engine],
    ['Yapton Level Crossing', 'Yapton Lane', 1939, 'MCB-CCTV', 'berth-first']);
  check('directions from the seed', def.directions.up.line + '/' + def.directions.up.boardTime + '/' + def.directions.down.placesBeyond[0], 'up/departure/Barnham');
  check('engine classes from the tool\'s types (fast <- passing)', Object.fromEntries(Object.entries(def.timing.closeTrigger.up.classes).map(([c, v]) => [c, [v.berth, v.offsetSecs]])),
    { stopping: ['BH76', 151], fast: ['BH76', 43], ecs: ['BH76', 106] });
  check('no up freight type: no freight class, said so', notes.some(n => /up: no tool type "freight"/.test(n)), true);
  check('lead + safety net = the busiest type\'s lead', [def.timing.closeTrigger.up.crossingLeadSecs, def.timing.closeTrigger.down.safetyNetSecs], [102, 123]);
  check('barrier-up lags: busiest passenger type, freight its own or the passenger one', [def.timing.openLagSecs.up, def.timing.openLagSecs.down],
    [{ passenger: 21, freight: 21 }, { passenger: 18, freight: 24 }]);
  check('minutes fallbacks', [def.timing.closeBefore, def.timing.openAfter], [{ up: 1.7, down: 2.1 }, { up: 0.4, down: 0.3 }]);
  check('approach = busiest type\'s trigger + the berth after it', [def.td.up.approach, def.td.down.approach], [{ from: 'BH76', to: 'BH74' }, { from: 'BH71', to: 'BH73' }]);
  check('down chain: the busiest route + the Littlehampton branch (ECS trigger A034) before the join',
    def.td.down.approachChain, ['H987', 'H989', 'A001', 'A003', 'A005', 'A036', 'A034', 'A009', 'A007', 'BH71', 'BH73']);
  check('up chain ends at the clear step\'s berth', def.td.up.approachChain.slice(-3), ['BH76', 'BH74', 'BH72']);
  check('timetable: station + points before + the seed\'s GUESS fraction each way', [def.schedule.tiploc_station, def.schedule.interpolation.down],
    [{ up: 'BRHM', down: 'FORD' }, { from: 'FORD', to: 'BRHM', fraction: 0.5 }]);
  const two = clone(SEED); two.schedule.between = { up: ['FORD', 'BARNHAM'], down: ['BARNHAM', 'YAPTONX'] }; two.schedule.fraction = { up: 0.4, down: 0.7 };
  const pair = s => { const r = composeDefinition({ id: 'yapton', seed: s, routes: ROUTES, groups: clone(GROUPS), holds: HOLDS }); return r.problems.length ? r.problems : ['up', 'down'].map(d => r.def.schedule.interpolation[d]); };
  check('timing points of its own each way', pair(two), [{ from: 'FORD', to: 'BARNHAM', fraction: 0.4 }, { from: 'BARNHAM', to: 'YAPTONX', fraction: 0.7 }]);
  delete two.schedule.fraction.down;
  check('  ...a fraction missing: refused', pair(two), ['seed: schedule.between.down must be [from, to] with schedule.fraction.down']);
  check('live barrier + Rich\'s holds', def.liveBarrier, { area: 'BM', crossing: 'YN', holdForNextSecs: { beforeUp: 60, overdue: 90 } });
  const HB = { ...HOLDS, afterBarrierUp: { waitSecs: 53, shortestSecs: 97 }, countUnseen: { up: 440 } }, tb = composeDefinition({ id: 'yapton', seed: SEED, routes: ROUTES, groups: clone(GROUPS), holds: HB }).def.timing;
  check('the measured waits from the holds, and none where they have none', [tb.afterBarrierUp, tb.countUnseen, 'downGuardSecs' in tb, 'afterBarrierUp' in def.timing], [{ waitSecs: 53, shortestSecs: 97 }, { up: 440 }, false, false]);
  check('merge gap and same-way sharing from the holds', [def.timing.mergeOppositeMaxGapSecs, def.timing.sameDirectionShare], [20, 'never']);
  check('push, live, presentation from the seed', [def.push, def.live, def.presentation.listed], [true, { ttlSecs: 240 }, SEED.presentation.listed]);
  // Main's page builder refuses a crossing without these two (Rich agreed shared values, 15 Dec 2026).
  const PD = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'page-defaults.json'), 'utf8'));
  const PLD = JSON.parse(fs.readFileSync(path.join(cfgDir, 'portslade.json'), 'utf8'));
  check('no feedback address in the seed: the shared Sheet (Portslade\'s)', [def.feedbackUrl, PD.feedbackUrl], [PLD.feedbackUrl, PLD.feedbackUrl]);
  check('no confidence windows in the seed: the shared ones (= Portslade\'s = the page\'s defaults)', def.presentation.confidenceWindows, PLD.presentation.confidenceWindows);
  check('both said in the notes', notes.filter(n => /page-defaults/.test(n)).length, 2);
  const own = clone(SEED); own.feedbackUrl = 'https://example.invalid/own'; own.presentation.listed = !SEED.presentation.listed; own.presentation.confidenceWindows = { schedule_secs: 99 };
  const o = composeDefinition({ id: 'yapton', seed: own, routes: ROUTES, groups: clone(GROUPS), holds: HOLDS }).def;
  check('a seed\'s own values win (listed or not, too)', [o.feedbackUrl, o.presentation.confidenceWindows, o.presentation.listed], ['https://example.invalid/own', { schedule_secs: 99 }, !SEED.presentation.listed]);
  check('the seed itself is not changed', SEED.presentation.confidenceWindows, undefined);
}

// ---- B. A made-up second crossing
console.log('B. Another crossing: east/west, no barrier feed, its own facts');
{
  const ren = o => { const r = {}; for (const [k, v] of Object.entries(o)) r[k === 'up' ? 'east' : k === 'down' ? 'west' : k] = v; return r; };
  const seed = clone(SEED);
  seed.facts = { name: 'Testmoor Level Crossing', road: 'Moor Lane', crossingNumber: 99999, crossingType: 'AHB' };
  seed.directions = ren(seed.directions); seed.schedule.before = ren(seed.schedule.before);
  delete seed.barrier;
  seed.directions.east.classRule = 'stopping';
  seed.presentation = { listed: false, appName: 'Testmoor Crossing', appShortName: 'Crossing', stationName: 'Testmoor', directions: ren(seed.presentation.directions) };
  const routes = clone(ROUTES); routes.directions = ren(routes.directions);
  const groups = clone(GROUPS); groups.dirs = ren(groups.dirs);
  const { def, problems } = composeDefinition({ id: 'testmoor', seed, routes, groups, holds: { mergeOppositeMaxGapSecs: 30, sameDirectionShare: 'overlap' } });
  check('written, nothing refused', problems, []);
  check('loadable', validate(def, routes), []);
  check('slots are the seed\'s', [Object.keys(def.directions), Object.keys(def.timing.closeTrigger).filter(k => !k.startsWith('_'))], [['east', 'west'], ['east', 'west']]);
  check('no barrier: no liveBarrier block, no holds asked for', [def.liveBarrier, def.timing.mergeOppositeMaxGapSecs], [undefined, 30]);
  check('its own facts, not Yapton\'s', [def.name, def.crossingNumber, def.presentation.stationName], ['Testmoor Level Crossing', 99999, 'Testmoor']);
}

// ---- C. Refused
console.log('C. Refused, every reason, never a default');
{
  const r1 = composeDefinition({ id: 'yapton', seed: SEED, routes: ROUTES, groups: clone(GROUPS), holds: { mergeOppositeMaxGapSecs: 20, sameDirectionShare: 'never' } });
  check('barrier in the feed, no holds: refused (both named)', [r1.def, r1.problems.filter(p => /holdForNextSecs/.test(p)).length], [null, 2]);
  const r2 = composeDefinition({ id: 'yapton', seed: SEED, routes: ROUTES, groups: clone(GROUPS), holds: { holdForNextSecs: { beforeUp: 60, overdue: 90 } } });
  check('no merge gap: refused', r2.problems.some(p => /mergeOppositeMaxGapSecs is missing/.test(p)), true);
  const r2b = composeDefinition({ id: 'yapton', seed: SEED, routes: ROUTES, groups: clone(GROUPS), holds: { ...HOLDS, sameDirectionShare: undefined } });
  check('no same-way sharing: refused', [r2b.def, r2b.problems.length, /sameDirectionShare must be never\/overlap/.test(r2b.problems[0])], [null, 1, true]);
  const s3 = clone(SEED); delete s3.facts.crossingNumber; delete s3.directions.down.boardTime;
  const r3 = composeDefinition({ id: 'yapton', seed: s3, routes: ROUTES, groups: clone(GROUPS), holds: HOLDS });
  check('a missing desk fact: refused', r3.problems.some(p => /facts.crossingNumber/.test(p)), true);
  const r3b = composeDefinition({ id: 'yapton', seed: Object.assign(clone(SEED), { facts: SEED.facts }), routes: ROUTES, groups: clone(GROUPS), holds: HOLDS });
  const s4 = clone(SEED); s4.directions.down.boardTime = undefined;
  const r4 = composeDefinition({ id: 'yapton', seed: s4, routes: ROUTES, groups: clone(GROUPS), holds: HOLDS });
  check('a missing board time: refused', [r3b.problems.length, r4.problems.some(p => /directions.down.boardTime/.test(p))], [0, true]);
  const rt = clone(ROUTES); for (const r of rt.directions.up.routes) r.berths = r.berths.filter(b => b !== 'BM:BH72');
  const r5 = composeDefinition({ id: 'yapton', seed: SEED, routes: rt, groups: clone(GROUPS), holds: HOLDS });
  check('routes that never reach the clear step: refused', r5.problems.some(p => /does not reach the clear step/.test(p)), true);
}

// ---- C2. a crossing at the end of its own station's platform (23 Dec 2026)
{
  const seed = clone(SEED), rt = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'crossings', 'yapton.routes.json'), 'utf8'));
  seed.schedule.station = 'FORD';
  const r = composeDefinition({ id: 'yapton', seed, routes: rt, groups: clone(GROUPS), holds: HOLDS });
  check('schedule.station: the one station, both ways', [r.problems, r.def && r.def.schedule.tiploc_station], [[], 'FORD']);
  seed.schedule.station = 'NOWHERE';
  check('a station on neither side: refused', composeDefinition({ id: 'yapton', seed, routes: rt, groups: clone(GROUPS), holds: HOLDS }).problems.some(p => /neither schedule.before/.test(p)), true);
}

// ---- D. --compare
console.log('D. Differences');
check('changed leaves only; comments and written stamps aside',
  differences({ _comment: 'a', timing: { x: 1, y: [1, 2] }, groups: { written: { at: 1 }, a: 1 } }, { _comment: 'b', timing: { x: 2, y: [1, 2] }, groups: { written: { at: 2 }, a: 1 }, engine: 'berth-first' }),
  [['timing.x', 1, 2], ['engine', undefined, 'berth-first']]);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
