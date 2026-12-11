'use strict';
// A crossing's groups in the berth-first engine (ticket 11), on Yapton's definition and learned routes with a small
// groups block made for the test (a real one is written from the logic tool by tools/write-logic.js):
//   A. Load: a good block compiles; a bad one refuses THAT crossing only, with every reason; the others load.
//   B. A train from Barnham's bay platform: counted with the trains that pass BH76 (the likelier outcome) until it is
//      in BH20, when "doesn't pass BH76" is a fact: its own group, its own trigger BH20 (off the approach chain: the
//      strike is still recorded) and offset.
//   C. Time to the booked departure, from the timetable entry: an estimate further out, a fact at BH76; the group's
//      offset and lead are the ones the timing uses.
//   D. Barrier up: the barrier-up group's lag, from the clear step.
//   E. Time since the barrier went up: read at the strike into the split's berth and kept.
//   F. Bounded: a train is read again only when something it depends on has changed.
//   G. No groups block: nothing changes (no reader, every hook inert).
//   H. Timings (ticket 17): a train timed from each berth by its group's timings straight to its trigger and to the clear
//      step; staying longer than usual in a berth moves the times later (minimums), never into the past; a berth the
//      timings don't cover is timed as before.
// usage: node test/groups.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };

require('../src/logger').logHeld = function () {};
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { compileLogic } = require('../src/groups/logic');
const { loadCrossings } = require('../src/crossing-definitions');
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const draft = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.draft.json'), 'utf8'));
const routes = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.routes.json'), 'utf8'));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const at = s => RealDate.parse(`2026-11-11T${s}Z`);   // GMT: London wall clock = UTC
const iso = ms => new RealDate(ms).toISOString();

const close = (berth, offset) => ({ berth, offset });
const open = lag => ({ berth: 'BM:AR12', lag });
const tm = (to, berths = {}) => ({ to, berths });   // a group's timings (ticket 17); none from any berth here: section H has them
const GROUPS = {
  format: 2, closureSecs: 150, holidays: ['2026-12-25'],
  dirs: {
    up: {
      toClearMs: { 'BM:BH76': 150000, 'BM:BH78': 200000, 'BM:BH80': 240000, 'BM:BH20': 180000, 'BM:BH74': 60000 },
      types: {
        none: { close: close('BM:BH76', 43), lead: 102, open: open(26), trains: 1000,
          down: { split: { kind: 'rules', atBerth: 'BM:BH76', groups: ['A', 'A2'],
            conds: { A: [{ fact: 'passes:BM:BH76', keys: ['1', 'none'] }], A2: [{ fact: 'passes:BM:BH76', keys: ['0'] }] } },
          groups: { A: { close: close('BM:BH76', 114), lead: 112, trains: 900, timings: tm('BM:BH76') }, A2: { close: close('BM:BH20', 283), lead: 113, trains: 30, timings: tm('BM:BH20') } },
          est: { tau: { 'BM:BH40': 60, 'BM:BH78': 70 }, prevT: 64, reach: { 'BM:BH40': { 'BM:BH76': 0.9 }, 'BM:R014': { 'BM:BH76': 0.9 } }, toDown: {} } },
          up: { split: { kind: 'rules', atBerth: 'BM:BH76', groups: ['N', 'S'], conds: { N: [{ fact: 'service', keys: ['1N'] }], S: [{ fact: 'service', keys: ['1S'] }] } },
            groups: { N: { open: open(40), trains: 10, timings: tm('BM:AR12') }, S: { open: open(20), trains: 20, timings: tm('BM:AR12') } }, est: {} } },
        stopping: { close: close('BM:BH76', 151), lead: 102, open: open(27), trains: 10000, timings: { up: tm('BM:AR12') },
          down: { split: { kind: 'rules', atBerth: 'BM:BH76', groups: ['A', 'B'],
            conds: { A: [{ fact: 'toBookedDep', keys: ['b0', 'none'], bins: [184] }], B: [{ fact: 'toBookedDep', keys: ['b1'], bins: [184] }] } },
          groups: { A: { close: close('BM:BH76', 146), lead: 103, trains: 9000, timings: tm('BM:BH76') }, B: { close: close('BM:BH76', 200), lead: 108, trains: 1300, timings: tm('BM:BH76') } },
          est: { tau: { 'BM:BH80': 100, 'BM:BH78': 60 }, prevT: 72, reach: {}, toDown: {} } } }
      }
    },
    down: {
      toClearMs: { 'BM:BH71': 90000, 'BM:A007': 150000 },
      types: {
        none: { close: close('BM:BH71', 38), lead: 113, open: { berth: 'BM:BH75', lag: 25 }, trains: 1500, timings: { up: tm('BM:BH75') },
          down: { split: { kind: 'rules', atBerth: 'BM:BH71', groups: ['R', 'L'],
            conds: { R: [{ fact: 'sinceUp', keys: ['b0'], bins: [120] }], L: [{ fact: 'sinceUp', keys: ['b1', 'none'], bins: [120] }] } },
          groups: { R: { close: close('BM:BH71', 100), lead: 83, trains: 700, timings: tm('BM:BH71') }, L: { close: close('BM:BH71', 51), lead: 131, trains: 800, timings: tm('BM:BH71') } },
          est: { tau: { 'BM:A007': 50 }, prevT: 57, reach: {}, toDown: {} } } }
      }
    }
  }
};
const withGroups = g => ({ ...JSON.parse(JSON.stringify(draft)), groups: JSON.parse(JSON.stringify(g)) });

console.log('A. Load');
check('a good block compiles; the triggers it names, BH20 among them', (() => { const r = compileLogic(withGroups(GROUPS), routes); return [r.problems, [...r.logic.triggers.keys()].sort()]; })(),
  [[], ['BH20', 'BH71', 'BH76']]);
{
  const g = JSON.parse(JSON.stringify(GROUPS));
  g.dirs.up.types.none.down.split.conds.A[0].fact = 'passes:7';                         // a position, not an id
  g.dirs.up.types.none.down.groups.A2.close.berth = 'BM:BH99';                           // on no route
  g.dirs.up.types.none.up.split.conds.N = [{ fact: 'ahead', keys: ['b0'], bins: [60] }];  // context fact in barrier up
  g.dirs.down.types.none.down.groups.L.close.berth = 'LA:A012';                          // another area
  const def = withGroups(g); delete def.liveBarrier;                                       // sinceUp without the barrier feed
  const p = compileLogic(def, routes).problems;
  check('a bad block: every reason given (and the two moved triggers no longer match the timings measured to them)', [p.length, p.some(x => /unknown fact "passes:7"/.test(x)), p.some(x => /BH99 is not on the up learned routes/.test(x)),
    p.some(x => /ahead is a barrier-down fact/.test(x)), p.some(x => /outside the crossing's signalling area BM/.test(x)), p.some(x => /sinceUp needs the crossing's barrier feed/.test(x)),
    p.filter(x => /timings measured to "BM:BH(20|71)", not to (BM:BH99|LA:A012)/.test(x)).length],
  [7, true, true, true, true, true, 2]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'groups-'));
  fs.copyFileSync(path.join(cfgDir, 'portslade.json'), path.join(dir, 'portslade.json'));
  fs.copyFileSync(path.join(cfgDir, 'portslade.routes.json'), path.join(dir, 'portslade.routes.json'));
  fs.writeFileSync(path.join(dir, 'yapton.json'), JSON.stringify({ ...def, shadowEngine: 'berth-first' }));
  fs.copyFileSync(path.join(cfgDir, 'yapton.routes.json'), path.join(dir, 'yapton.routes.json'));
  const logged = [], refused = {};
  const loaded = loadCrossings(dir, { log: m => logged.push(m), refused });
  check('loading: that crossing refused, with one log line naming it; Portslade loads', [Object.keys(loaded), Object.keys(refused), logged.length, /yapton\.json: REFUSED/.test(logged[0])],
    [['portslade'], ['yapton'], 1, true]);
  fs.writeFileSync(path.join(dir, 'yapton.json'), JSON.stringify({ ...withGroups(GROUPS), shadowEngine: 'berth-first' }));
  check('...and with a good block both load', Object.keys(loadCrossings(dir, { log: () => {} })), ['portslade', 'yapton']);
}

{
  const g = JSON.parse(JSON.stringify(GROUPS));
  g.dirs.up.types.stopping.down.groups.A.timings.berths = { 'BM:BH80': [100, 40], 'BM:BH73': [900, 60], 'BM:BH78': ['x', 3] };   // off the routes; not numbers
  delete g.dirs.up.types.stopping.down.groups.B.timings;                                                                        // a group with trains, no timings
  g.dirs.up.types.stopping.timings.up.to = 'BM:BH72';                                                                          // measured to the wrong berth
  g.dirs.up.types.none.down.groups.A2.trains = 0; delete g.dirs.up.types.none.down.groups.A2.timings;                          // no trains, no timings: fine
  const p = compileLogic(withGroups(g), routes).problems;
  check('timings (ticket 17): a berth off the routes, a non-number, a group with trains and none, the wrong berth measured to: each refused; a group with no trains needs none',
    [p.length, p.some(x => /timing from BM:BH73, which is not on the up learned routes/.test(x)), p.some(x => /"BM:BH78" is not \[seconds/.test(x)),
      p.some(x => /group B timings: no timings \(1300 trains/.test(x)), p.some(x => /barrier-up timings: timings measured to "BM:BH72", not to BM:AR12/.test(x))], [4, true, true, true, true]);
  g.dirs.up.types.stopping.down.groups.A.timings.berths = { 'BM:BH80': [100, 40] };
  g.dirs.up.types.stopping.down.groups.B.timings = tm('BM:BH76', { 'BM:BH80': [120, 40] }); g.dirs.up.types.stopping.timings.up.to = 'BM:AR12';
  const L = compileLogic(withGroups(g), routes);
  check('...corrected: compiled to look-ups by berth, in the routes\' own names', [L.problems, L.logic.dirs.up.types.stopping.down.groups.A.timings.berths.get('BM:BH80'), L.logic.dirs.up.types.stopping.down.groups.A.timings.berth],
    [[], [100, 40], 'BH76']);
}
const engine = (g = GROUPS) => quiet(() => new BerthFirstEngine('yapton', withGroups(g), routes));
const stepper = e => (from, to, s, hc) => { NOW = at(s) + 500; quiet(() => e.recordTdEvent({ headcode: hc, desc: hc, ts: iso(at(s)), area: 'BM', event: 'CA', from, to })); quiet(() => e.timing._recompute()); };
const groupOf = (e, hc) => { for (const v of e.view) if (v.headcode === hc) return e.groupOfId.get(v.id) || null; return null; };
const rowOf = (e, hc) => (e.timing._bfMerged || []).find(m => m.headcode === hc) || null;

console.log('B. A train from Barnham\'s bay platform');
{
  const e = engine(), step = stepper(e);
  step('R013', 'R014', '10:00:00', '1A99');
  const g1 = groupOf(e, '1A99');
  check('at R014: type none, group A (most trains from here pass BH76: an estimate), BH76 + 114', [g1.type, g1.down.group, g1.down.read['passes:BM:BH76'], g1.close.berth, g1.close.offsetSecs],
    ['none', 'A', { v: 1, known: 'estimate' }, 'BH76', 114]);
  step('R014', 'BH40', '10:01:00', '1A99');
  step('BH40', 'BH20', '10:02:00', '1A99');
  const g2 = groupOf(e, '1A99');
  check('in BH20: it can\'t reach BH76 (a fact): group A2, BH20 + 283, lead 113', [g2.down.group, g2.down.read['passes:BM:BH76'], g2.close.berth, g2.close.offsetSecs, g2.close.leadSecs],
    ['A2', { v: 0, known: 'fact' }, 'BH20', 283, 113]);
  // With no timetable entry it is only "possible" here (outside the last junction: design §5.1, ticket 06), so the
  // timing has no row for it yet; ask it about the train as it will once it does.
  const v = e.view.find(x => x.headcode === '1A99');
  const row = { bfId: v.id, headcode: '1A99', direction: 'up', trainType: 'passenger', source: 'berth', bestTime: new Date(at('10:10:00')) };
  check('the timing anchors on its BH20 strike (recorded although BH20 is off the approach chain): close = strike + 283 s',
    [v.state, new RealDate(e.timing._closeTimeInfo(row, new Date()).at.getTime()).toISOString().slice(11, 19)], ['possible', '10:06:43']);
}

console.log('B2. A group\'s own offset, under the crossing\'s 10 s guard (Yapton ticket 07, Rich\'s 2 Dec design: strike + offset)');
{
  // Real shapes: up test B (BH74 - 31 s) and up stopping A4 (BH74 + 1 s) are trains that never reach their parent's
  // trigger; the barrier usually comes down before (or as) they reach their own. The guard minAfterStrikeSecs (10 s,
  // Portslade's, for an offset derived from transit - lead) must not move a group's offset later.
  const g = JSON.parse(JSON.stringify(GROUPS));
  g.dirs.up.types.none.down.groups.A2.close = close('BM:BH20', -31);
  const e = engine(g), step = stepper(e);
  step('R013', 'R014', '10:00:00', '1A98');
  step('R014', 'BH40', '10:01:00', '1A98');
  step('BH40', 'BH20', '10:02:00', '1A98');
  const v = e.view.find(x => x.headcode === '1A98');
  const row = { bfId: v.id, headcode: '1A98', direction: 'up', trainType: 'passenger', source: 'berth', bestTime: new Date(at('10:10:00')) };
  check('group A2 at BH20 - 31 s: close = the strike - 31 s (10:01:29), not the guard\'s strike + 10 s (10:02:10)',
    [groupOf(e, '1A98').close.offsetSecs, new RealDate(e.timing._closeTimeInfo(row, new Date()).at.getTime()).toISOString().slice(11, 19)], [-31, '10:01:29']);
  g.dirs.up.types.none.down.groups.A2.close = close('BM:BH20', 1);
  const e2 = engine(g), step2 = stepper(e2);
  step2('R013', 'R014', '10:00:00', '1A97'); step2('R014', 'BH40', '10:01:00', '1A97'); step2('BH40', 'BH20', '10:02:00', '1A97');
  const v2 = e2.view.find(x => x.headcode === '1A97');
  const row2 = { ...row, bfId: v2.id, headcode: '1A97' };
  check('...and + 1 s is + 1 s (10:02:01), not + 10 s', new RealDate(e2.timing._closeTimeInfo(row2, new Date()).at.getTime()).toISOString().slice(11, 19), '10:02:01');
  check('the draft (no groups) keeps the guard for its own classes', draft.timing.closeTrigger.up.minAfterStrikeSecs, 10);
}

console.log('C. Time to the booked departure (a timetable fact)');
{
  const e = engine(), step = stepper(e);
  const entry = { uid: 'Y00001', headcode: '1N10', direction: 'up', category: 'OO', trainType: 'passenger', callsAtStation: true, operator: 'SN', stp: 'P',
    origin: 'Portsmouth Harbour', destination: 'London Victoria', estimatedCrossingMins: 10 * 60 + 16, estimatedCrossingTime: '10:16', serviceDate: '2026-11-11',
    tt: { stationMins: 10 * 60 + 14.5, dwellSecs: 60, line: 'FSHBORN', platform: '2', origin: 'PORTSMH', dest: 'VICTRIC', calls: [], crossMins: 10 * 60 + 16 } };
  quiet(() => e.updateScheduleTrains([entry]));
  step('BH82', 'BH80', '10:08:00', '1N10');
  const g1 = groupOf(e, '1N10');
  check('linked: type stopping; booked away 10:14:30, ~100 s to BH76: 290 s before the departure at BH76 (an estimate) -> B, BH76 + 200',
    g1 && [g1.type, g1.down.read.toBookedDep, g1.down.group, g1.close.offsetSecs], ['stopping', { v: 290, known: 'estimate' }, 'B', 200]);
  step('BH80', 'BH78', '10:10:00', '1N10');
  step('BH78', 'BH76', '10:12:00', '1N10');
  const g2 = groupOf(e, '1N10');
  check('it reached BH76 late: 150 s before its departure, now a fact -> A, BH76 + 146, lead 103', [g2.down.read.toBookedDep, g2.down.group, g2.close.offsetSecs, g2.close.leadSecs],
    [{ v: 150, known: 'fact' }, 'A', 146, 103]);
}

console.log('D. Barrier up: the barrier-up group\'s lag');
{
  const e = engine(), step = stepper(e);
  const lag = hc => { const v = e.view.find(x => x.headcode === hc); const g = v && e.groupOfId.get(v.id); return g ? [v.state, g.up.group, g.lagSecs, e.timing._getOpenLagSecs('up', 'passenger', { bfId: v.id })] : null; };
  const run = (hc, h) => { step('BH78', 'BH76', `${h}:20:00`, hc); step('BH76', 'BH74', `${h}:22:00`, hc); step('BH74', 'BH72', `${h}:23:00`, hc); step('BH72', 'AR12', `${h}:23:30`, hc); return lag(hc); };
  check('1N33 -> N (40 s), 1S44 -> S (20 s), 2H55 -> no group holds: the larger, S', [run('1N33', '10'), run('1S44', '11'), run('2H55', '12')],
    [['crossed', 'N', 40, 40], ['crossed', 'S', 20, 20], ['crossed', 'S', 20, 20]]);
  check('a train the engine doesn\'t track keeps the crossing\'s own lag', e.timing._getOpenLagSecs('up', 'passenger', { headcode: 'X' }), draft.timing.openLagSecs.up.passenger);
}

console.log('E. Time since the barrier went up');
{
  const e = engine(), step = stepper(e);
  const UP = { crossing: 'YN', area: 'BM', raised: true, lowered: false }, MID = { crossing: 'YN', area: 'BM', raised: false, lowered: false }, DN = { crossing: 'YN', area: 'BM', raised: false, lowered: true };
  const bar = (ev, s) => { NOW = at(s); quiet(() => e.recordBarrierEvent(ev)); };
  bar(MID, '11:00:00'); bar(DN, '11:00:15'); bar(MID, '11:02:00'); bar(UP, '11:02:06');
  step('A009', 'A007', '11:03:00', '1H77');
  const g1 = groupOf(e, '1H77');
  check('at A007: up since 11:02:06, ~50 s to BH71: 104 s at BH71 (an estimate) -> R', [g1.down.read.sinceUp, g1.down.group], [{ v: 104, known: 'estimate' }, 'R']);
  step('BH76', 'BH74', '11:03:10', '2X11');   // a train the other way, about to cross
  bar(MID, '11:03:20');
  const g2 = groupOf(e, '1H77') && (quiet(() => e.timing._recompute()), groupOf(e, '1H77'));
  check('the barrier goes down for the train the other way (due first): re-read, BH71 expected while it is down -> -1 -> R', [g2.down.read.sinceUp, g2.down.group], [{ v: -1, known: 'estimate' }, 'R']);
  bar(DN, '11:03:35'); step('BH74', 'BH72', '11:04:00', '2X11'); step('BH72', 'AR12', '11:04:30', '2X11'); bar(MID, '11:05:00'); bar(UP, '11:05:06');
  step('A007', 'BH71', '11:08:00', '1H77');
  const g3 = groupOf(e, '1H77');
  check('in BH71: up since 11:05:06, 174 s -> a fact -> L', [g3.down.read.sinceUp, g3.down.group], [{ v: 174, known: 'fact' }, 'L']);
  bar(MID, '11:08:30');
  quiet(() => e.timing._recompute());
  check('...kept as read at BH71 when the barrier comes down after', groupOf(e, '1H77').down.read.sinceUp, { v: 174, known: 'fact' });
  const e2 = engine(), step2 = stepper(e2), bar2 = (ev, s) => { NOW = at(s); quiet(() => e2.recordBarrierEvent(ev)); };
  bar2(MID, '11:00:00'); bar2(DN, '11:00:15'); bar2(MID, '11:02:00'); bar2(UP, '11:02:06');
  step2('A009', 'A007', '11:03:00', '1H77'); bar2(MID, '11:03:20');
  step2('A007', 'BH71', '11:04:00', '1H77');
  check('nothing else about: the barrier came down for 1H77 itself before BH71 -> counted from the up before it (114 s), as the tool counts it',
    groupOf(e2, '1H77').down.read.sinceUp, { v: 114, known: 'fact' });
}

console.log('F. Bounded');
{
  const e = engine(), step = stepper(e);
  step('BH82', 'BH80', '12:00:00', '1A01'); step('R013', 'R014', '12:00:05', '1A02');
  const r0 = e.groups.reads;
  for (let i = 0; i < 20; i++) { NOW = at('12:00:10') + i * 1000; quiet(() => e.timing._recompute()); }
  check('20 recomputes with nothing new: no train read again', e.groups.reads - r0, 0);
  step('BH80', 'BH78', '12:01:00', '1A01');
  check('one train\'s step: that train read again, once (the others at their own steps, or when one crosses)', e.groups.reads - r0, 1);
}

console.log('G. No groups block');
{
  const e = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(draft)), routes)), step = stepper(e);
  step('BH40', 'BH20', '13:00:00', '1A99');
  const row = rowOf(e, '1A99') || { bfId: 1, direction: 'up', trainType: 'passenger', headcode: '1A99' };
  check('no reader, no groups, no extra trigger berths; the timing reads the definition as before',
    [e.groups, e.groupOfId.size, e.timing.groupTriggers === undefined, e.timing._groupFor(row), e.timing._closeAnchor({ ...row, forceClass: 'stopping' }).berth], [null, 0, true, null, 'BH76']);
}

console.log('H. Timings (ticket 17): from every berth, straight to the trigger (barrier up: to the clear step), by group');
{
  // Stopping trains booked away from Barnham soon after reaching BH76: group A (BH76 + 146 s, lead 103 s). From BH80 they
  // usually take 100 s to BH76 and spend 40 s in BH80; to the clear step (AR12) 350 s. Barrier up: the type's lag, 27 s.
  const g = JSON.parse(JSON.stringify(GROUPS)), S = g.dirs.up.types.stopping;
  S.down.groups.A.timings = tm('BM:BH76', { 'BM:BH80': [100, 40], 'BM:BH78': [60, 30] });
  S.timings.up = tm('BM:AR12', { 'BM:BH80': [350, 40], 'BM:BH78': [310, 30], 'BM:BH76': [250, 60], 'BM:BH74': [60, 20] });
  const entry = hc => ({ uid: `Y${hc}`, headcode: hc, direction: 'up', category: 'OO', trainType: 'passenger', callsAtStation: true, operator: 'SN', stp: 'P',
    origin: 'Portsmouth Harbour', destination: 'London Victoria', estimatedCrossingMins: 10 * 60 + 13, estimatedCrossingTime: '10:13', serviceDate: '2026-11-11',
    tt: { stationMins: 10 * 60 + 11, dwellSecs: 60, line: 'FSHBORN', platform: '2', origin: 'PORTSMH', dest: 'VICTRIC', calls: [], crossMins: 10 * 60 + 13 } });
  const e = engine(g), step = stepper(e), hhmmss = ms => new RealDate(ms).toISOString().slice(11, 19);
  quiet(() => e.updateScheduleTrains([entry('1N10'), entry('1N12')]));
  const times = hc => { const r = rowOf(e, hc), now = new Date(), P = e.timing._computeClosuresDirectional([r], now)[0];
    return [hhmmss(r.bestTime.getTime()), hhmmss(e.timing._closeTimeInfo(r, now).at.getTime()), hhmmss(e.timing._openPred(r, now).getTime()), !!P.closeMin, !!P.openMin]; };
  step('BH82', 'BH80', '10:08:00', '1N10');
  check('into BH80 at 10:08:00, group A: crossing 10:08:00 + 350 = 10:13:50; barrier down 10:08:00 + 100 + 146 = 10:12:06; up 10:13:50 + 27',
    [groupOf(e, '1N10').down.group, ...times('1N10')], ['A', '10:13:50', '10:12:06', '10:14:17', false, false]);
  NOW = at('10:09:30'); quiet(() => e.timing._recompute());
  check('still in BH80 at 10:09:30 (90 s, usually 40): "now + the rest" — down 10:09:30 + 60 + 146, crossing 10:09:30 + 310; both minimums the page slides',
    times('1N10'), ['10:14:40', '10:12:56', '10:15:07', true, true]);
  step('BH80', 'BH78', '10:10:00', '1N10');
  check('into BH78 at 10:10:00: down 10:10:00 + 60 + 146, crossing 10:10:00 + 310', times('1N10'), ['10:15:10', '10:13:26', '10:15:37', false, false]);
  step('BH78', 'BH76', '10:11:00', '1N10');
  check('the trigger BH76 at 10:11:00: down = the strike + 146 (the same time: every estimate aims at the trigger + offset); crossing 10:11:00 + 250',
    times('1N10'), ['10:15:10', '10:13:26', '10:15:37', false, false]);
  const plain = engine(), ps = stepper(plain);
  quiet(() => plain.updateScheduleTrains([entry('1N12')]));
  step('BH84', 'BH82', '10:20:00', '1N12'); ps('BH84', 'BH82', '10:20:00', '1N12');
  const a = rowOf(e, '1N12'), b = rowOf(plain, '1N12');
  check('BH82, a berth the group\'s timings don\'t cover: timed exactly as without timings (the routes\' typical times, less the lead)',
    [a.bestTime.getTime() === b.bestTime.getTime(), e.timing._closeTimeInfo(a, new Date()).at.getTime() === plain.timing._closeTimeInfo(b, new Date()).at.getTime(), !!a.bestFromBerths], [true, true, false]);
}

console.log('I. A junction ahead (ticket 17, Rich 5 Dec): the way the timetable says');
{
  // 23 Nov: 2Y16 (calls at Littlehampton) and a straight-on train both enter A029, where westbound stoppers' timings
  // to Ford's platform BH71 are 1,071 s round via Littlehampton and 208 s straight on (the berth's own: 212 s).
  const g = JSON.parse(JSON.stringify(GROUPS));
  g.dirs.down.types.stopping = { close: close('BM:BH71', 78), lead: 100, open: { berth: 'BM:BH75', lag: 24 }, trains: 3000,
    timings: { down: tm('BM:BH71', { 'BM:A029': [212, 45, { fact: 'calls:LTLHMPT', yes: [1071, 45], no: [208, 45] }] }), up: tm('BM:BH75') } };
  const entry = (hc, calls) => ({ uid: `Y${hc}`, headcode: hc, direction: 'down', category: 'OO', trainType: 'passenger', callsAtStation: true, operator: 'SN', stp: 'P',
    origin: 'Brighton', destination: 'Bognor Regis', estimatedCrossingMins: 10 * 60, estimatedCrossingTime: '10:00', serviceDate: '2026-11-11',
    tt: { stationMins: 9 * 60 + 59, dwellSecs: 40, line: 'ARUNDLJ', platform: '1', origin: 'BRGHTN', dest: 'BOGNORR', calls, crossMins: 10 * 60 } });
  const hhmmss = ms => new RealDate(ms).toISOString().slice(11, 19);
  const downAt = (hc, calls, s) => { const e = engine(g); quiet(() => e.updateScheduleTrains([entry(hc, calls)])); stepper(e)('A027', 'A029', s, hc);
    return [groupOf(e, hc).type, hhmmss(e.timing._closeTimeInfo(rowOf(e, hc), new Date()).at.getTime())]; };
  check('2Y16 in A029 at 09:39:39, its timetable calls at Littlehampton: down 09:39:39 + 1,071 + 78 = 09:58:48', downAt('2Y16', ['ANGMRNG', 'LTLHMPT'], '09:39:39'), ['stopping', '09:58:48']);
  check('1N18 in A029 at 09:39:40, it doesn\'t: straight on, 09:39:40 + 208 + 78 = 09:44:26', downAt('1N18', ['ANGMRNG'], '09:39:40'), ['stopping', '09:44:26']);
  const { project } = require('../src/berth-first/groups');
  const T = { to: 'BM:BH71', berths: new Map([['BM:A029', [212, 45, { tiploc: 'LTLHMPT', yes: [1071, 45], no: [208, 45] }]]]) };
  const en = { key: 'BM:A029', enteredAt: at('09:39:39'), path: [['BM:A029', at('09:39:39')]] };
  check('no timetable entry: the berth\'s own timing (the way most go), until the berths show which way it went',
    [project(T, en, at('09:39:40'), null).secs, project(T, en, at('09:39:40'), ['LTLHMPT']).way, project(T, en, at('09:39:40'), []).way], [212, 'yes', 'no']);
  const bad = JSON.parse(JSON.stringify(g)); bad.dirs.down.types.stopping.timings.down.berths['BM:A029'][2] = { fact: 'passes:BM:A033', yes: [1071, 45] };
  const r = compileLogic(withGroups(bad), routes);
  check('a third item that is not { fact: "calls:<TIPLOC>", yes, no } refuses the crossing, saying why',
    !!(r.problems || []).find(x => /A029.*calls:<TIPLOC>/.test(x)), true);
}

console.log('J. Waiting at the last signal for the barrier (ticket 17, Rich 5 Dec)');
{
  // 23 Nov, 2Y10 westbound: BH73 08:32:05, barrier starts down 08:33:12, crosses 08:33:56, up 08:34:21. From BH73 trains
  // usually reach BH75 in 55 s and spend 55 s there; a train that was in BH73 when the barrier started down crosses a
  // median 60 s later. Lag 24 s.
  const g = JSON.parse(JSON.stringify(GROUPS));
  g.dirs.down.types.stopping = { close: close('BM:BH71', 78), lead: 100, open: { berth: 'BM:BH75', lag: 24 }, trains: 3000,
    timings: { down: tm('BM:BH71'), up: tm('BM:BH75', { 'BM:BH73': [55, 55, { down: 60 }] }) } };
  const entry = hc => ({ uid: `Y${hc}`, headcode: hc, direction: 'down', category: 'OO', trainType: 'passenger', callsAtStation: true, operator: 'SN', stp: 'P',
    origin: 'Brighton', destination: 'Portsmouth', estimatedCrossingMins: 8 * 60 + 34, estimatedCrossingTime: '08:34', serviceDate: '2026-11-11',
    tt: { stationMins: 8 * 60 + 32, dwellSecs: 40, line: 'ARUNDLJ', platform: '1', origin: 'BRGHTN', dest: 'PMTH', calls: [], crossMins: 8 * 60 + 34 } });
  const B = (raised, lowered) => ({ crossing: 'YN', area: 'BM', raised, lowered });
  const hhmmss = ms => new RealDate(ms).toISOString().slice(11, 19);
  const e = engine(g), step = stepper(e);
  const bar = (ev, s) => { NOW = at(s); quiet(() => e.recordBarrierEvent(ev)); };
  bar(B(true, false), '08:00:00'); bar(B(false, false), '08:10:00'); bar(B(false, true), '08:10:18'); bar(B(false, false), '08:12:00'); bar(B(true, false), '08:12:06');
  quiet(() => e.updateScheduleTrains([entry('2Y10')]));
  step('BH71', 'BH73', '08:32:05', '2Y10');
  const up = s => { NOW = at(s); quiet(() => e.timing._recompute()); const r = rowOf(e, '2Y10'); return hhmmss(e.timing._openPred(r, new Date()).getTime()); };
  check('08:33:10, waiting, barrier still up: "now + the rest" as before (it could go any moment): 08:33:10 + 0 + 24', up('08:33:10'), '08:33:34');
  bar(B(false, false), '08:33:12');
  check('08:33:22, barrier down since 08:33:12: 08:33:12 + 60 + 24 (it was in BH73 when it came down)', up('08:33:22'), '08:34:36');
  check('...the same a few seconds later: a time, not a slide', up('08:33:40'), '08:34:36');
  check('08:34:20, still in BH73 past that: "now + the rest" again, never in the past', up('08:34:20'), '08:34:44');
  const e2 = engine(g), step2 = stepper(e2);
  const bar2 = (ev, s) => { NOW = at(s); quiet(() => e2.recordBarrierEvent(ev)); };
  bar2(B(true, false), '08:00:00'); bar2(B(false, false), '08:10:00'); bar2(B(false, true), '08:10:18'); bar2(B(false, false), '08:12:00'); bar2(B(true, false), '08:12:06');
  quiet(() => e2.updateScheduleTrains([entry('2Y10')]));
  bar2(B(false, false), '08:33:12');
  step2('BH71', 'BH73', '08:33:20', '2Y10');
  NOW = at('08:33:30'); quiet(() => e2.timing._recompute());
  check('entering BH73 after the barrier is down: its berth timing, 08:33:20 + 55 + 24', hhmmss(e2.timing._openPred(rowOf(e2, '2Y10'), new Date()).getTime()), '08:34:39');
}

console.log('K. Past the trigger (the guard, Portslade 11 Dec): a train that leaves its trigger berth sooner than usual');
{
  // Group A2 closes at its BH20 strike + 283 s (the usual long stand in Barnham's bay). Its timings say the barrier
  // comes down 20 s after a train enters BH74, the next berth in.
  const g = JSON.parse(JSON.stringify(GROUPS));
  g.dirs.up.types.none.down.groups.A2.timings.after = { 'BM:BH74': 20 };
  const closeOf = (e, hc) => { const v = e.view.find(x => x.headcode === hc);
    const row = { bfId: v.id, headcode: hc, direction: 'up', trainType: 'passenger', source: 'berth', bestTime: new Date(at('10:10:00')) };
    return new RealDate(e.timing._closeTimeInfo(row, new Date()).at.getTime()).toISOString().slice(11, 19); };
  const runIn = (e, hc, outAt) => { const step = stepper(e); step('R013', 'R014', '10:00:00', hc); step('R014', 'BH40', '10:01:00', hc); step('BH40', 'BH20', '10:02:00', hc);
    const before = closeOf(e, hc); if (outAt) step('BH20', 'BH74', outAt, hc); return [before, closeOf(e, hc)]; };
  check('in BH20: strike + 283 s (10:06:43); leaves for BH74 at 10:03:00, after 60 s: the close comes forward to 10:03:20',
    runIn(engine(g), '1A96', '10:03:00'), ['10:06:43', '10:03:20']);
  check('...leaving at 10:06:30 (BH74 says 10:06:50, later): the close stays 10:06:43', runIn(engine(g), '1A95', '10:06:30'), ['10:06:43', '10:06:43']);
  check('...a block written before the guard (no past-trigger timings): unchanged, 10:06:43', runIn(engine(GROUPS), '1A94', '10:03:00'), ['10:06:43', '10:06:43']);
  {
    const e = engine(g), step = stepper(e);
    step('R013', 'R014', '10:00:00', '1A93'); step('R014', 'BH40', '10:01:00', '1A93');
    const v = e.view.find(x => x.headcode === '1A93');
    const row = { bfId: v.id, headcode: '1A93', direction: 'up', trainType: 'passenger', source: 'berth', bestTime: new Date(at('10:10:00')) };
    const info = e.timing._closeTimeInfo(row, new Date());
    check('...not yet at its trigger (projected, or the timetable lead): no cap', !!info.pastTrigger, false);
  }
  const bad = JSON.parse(JSON.stringify(g)); bad.dirs.up.types.none.down.groups.A2.timings.after = { 'BM:BH73': 20, 'BM:BH74': 'x' };
  const p = compileLogic(withGroups(bad), routes).problems;
  check('the loader: a past-trigger berth off the routes, a non-number: each refused', [p.length, p.some(x => /past-trigger timing from BM:BH73, which is not on the up learned routes/.test(x)), p.some(x => /past-trigger timing "BM:BH74": "x"/.test(x))], [2, true, true]);
  check('...compiled to a look-up by berth', compileLogic(withGroups(g), routes).logic.dirs.up.types.none.down.groups.A2.timings.after.get('BM:BH74'), 20);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
