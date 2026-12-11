'use strict';
// A forecast train's group from its timetable alone (Yapton ticket 25, part 3; Rich's rule of 3 Dec, ticket 11): a train
// the berths have not seen has its type and its timetable's facts, no berth facts; with no group matching every
// condition, the group with the most trains among those whose conditions on known facts hold.
// Real cases: Yapton's groups as written on 7 Dec (a slice: test/fixtures/berth-first/yapton-groups-2026-12-07.json) and
// four real timetable entries of Fri 4 Dec (test/fixtures/berth-first/yapton-tt-2026-12-04.json).
const fs = require('fs');
const path = require('path');

const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
require('../src/logger').logHeld = function () {};
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
console.log('\nforecast-group\n');

const cfg = path.join(__dirname, '..', 'config', 'crossings'), fx = path.join(__dirname, 'fixtures', 'berth-first');
const draft = JSON.parse(fs.readFileSync(path.join(cfg, 'yapton.draft.json'), 'utf8'));
const routes = JSON.parse(fs.readFileSync(path.join(cfg, 'yapton.routes.json'), 'utf8'));
const GROUPS = JSON.parse(fs.readFileSync(path.join(fx, 'yapton-groups-2026-12-07.json'), 'utf8')); delete GROUPS._comment;
const TT = JSON.parse(fs.readFileSync(path.join(fx, 'yapton-tt-2026-12-04.json'), 'utf8')).entries.map(e => ({ ...e, serviceDate: '2026-12-04' }));
const tt = hc => TT.find(e => e.headcode === hc);
const engine = (g = GROUPS) => quiet(() => new BerthFirstEngine('yapton', { ...JSON.parse(JSON.stringify(draft)), groups: JSON.parse(JSON.stringify(g)) }, routes));
const at = s => RealDate.parse(`2026-12-04T${s}Z`);   // GMT: London = UTC
const read = (e, hc, s) => { const g = e.groups.forecastGroupOf(tt(hc), tt(hc).direction, at(s)); return g && [g.type, g.down && g.down.group, g.down && g.down.how, g.close.berth, g.close.offsetSecs, g.close.leadSecs]; };

console.log('A. Yapton\'s splits as written: no fact a forecast can know');
{
  const e = engine();
  check('1N16 (westbound, stops at Ford): stopping; "passes BH71" unknown reads as none, which A covers (as on record) -> A (BH71 + 78 s, lead 123)',
    read(e, '1N16', '09:23:00'), ['stopping', 'A', 'match', 'BH71', 78, 123]);
  check('1C16 (westbound passing, from Horsham: the Arundel line): passing G (A007 + 44 s, lead 122), the most trains',
    read(e, '1C16', '10:27:00'), ['passing', 'G', 'likely', 'A007', 44, 122]);
  check('1S18 (westbound passing via Angmering): also G — the split\'s facts (train ahead, time since the barrier went up, time in the berth before, passes A007) are all berth or context facts',
    read(e, '1S18', '10:16:00'), ['passing', 'G', 'likely', 'A007', 44, 122]);
  check('1N17 (eastbound, stops at Barnham): stopping; "time to booked departure" needs the strike at BH76: none, which A covers -> A (BH76 + 146 s, lead 103)',
    read(e, '1N17', '10:25:00'), ['stopping', 'A', 'match', 'BH76', 146, 103]);
  check('the group\'s own timings come with it (board steps, crossing point)',
    (({ timings: t }) => [[...t.board.entries()].sort(), t.crossing])(e.groups.forecastGroupOf(tt('1N16'), 'down', at('09:23:00'))),
    [[['ANGMRNG', 315], ['FORD', -143], ['LTLHMPT', 171]], { share: 0.46, before: 'FORD', after: 'BRHM' }]);
  check('a direction or type the groups don\'t cover: null', [e.groups.forecastGroupOf(tt('1N16'), 'east', at('09:23:00')), e.groups.forecastGroupOf({ ...tt('1N16'), category: 'EE', headcode: '5N16' }, 'down', at('09:23:00'))], [null, null]);
}

console.log('B. A split on a timetable fact, or the clock, decides a forecast outright');
{
  const g = JSON.parse(JSON.stringify(GROUPS)), S = g.dirs.up.types.stopping.down.split;
  S.kind = 'rules'; S.groups = ['A', 'B'];
  S.conds = { A: [{ fact: 'stand', keys: ['b0', 'none'], bins: [120] }], B: [{ fact: 'stand', keys: ['b1'], bins: [120] }] };
  g.dirs.up.types.stopping.down.groups = { A: g.dirs.up.types.stopping.down.groups.A, B: g.dirs.up.types.stopping.down.groups.B };
  const e = engine(g);
  check('booked stand at Barnham 90 s (under 120): A by a match', read(e, '1N17', '10:25:00').slice(0, 3), ['stopping', 'A', 'match']);
  const long = { ...tt('1N17'), uid: 'X1', tt: { ...tt('1N17').tt, dwellSecs: 330 } };
  check('booked stand 330 s: B by a match (BH76 + 200 s, lead 108)', (gg => [gg.down.group, gg.down.how, gg.close.offsetSecs, gg.close.leadSecs])(e.groups.forecastGroupOf(long, 'up', at('10:25:00'))), ['B', 'match', 200, 108]);
  S.conds = { A: [{ fact: 'hour', keys: ['b0'], bins: [10] }], B: [{ fact: 'hour', keys: ['b1', 'none'], bins: [10] }] };
  const e2 = engine(g);
  check('the clock: due 09:59 -> A; the same train due 10:25 -> B (read for its expected time)',
    [e2.groups.forecastGroupOf(tt('1N17'), 'up', at('09:59:00')).down.group, e2.groups.forecastGroupOf(tt('1N17'), 'up', at('10:25:00')).down.group], ['A', 'B']);
}

console.log('C. The engine\'s forecast rows say the group, and the route and type the page shows');
{
  const e = engine();
  NOW = at('08:30:00');
  quiet(() => e.updateScheduleTrains(TT));
  quiet(() => e.timing._recompute());
  const rows = Object.fromEntries(e.forecast.map(f => [f.headcode, [f.group, f.groupHow]]));
  check('each of the four, before the berths have seen any: its group and how it was read', rows,
    { '1N16': ['stopping A', 'match'], '1S18': ['passing G', 'likely'], '1N17': ['stopping A', 'match'], '1C16': ['passing G', 'likely'] });
  const plain = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(draft)), routes));
  quiet(() => plain.updateScheduleTrains(TT)); quiet(() => plain.timing._recompute());
  check('a crossing without groups: no group on its forecast rows', plain.forecast.filter(f => 'group' in f).length, 0);
  // what the page's row says of the train (ticket 25, part 6): its route and type, and a freight's "may not run"
  const f16 = e.forecast.find(f => f.headcode === '1N16');
  check('a row says its route and type', [f16.origin, f16.destination, f16.trainType, 'runsAsRequired' in f16, 'recentRunRate' in f16],
    ['BRGHTN', 'SOTON', 'passenger', false, false]);
  const q = engine();
  const frt = { ...tt('1N17'), headcode: '6Y84', uid: 'Q6Y84', trainType: 'freight', runsAsRequired: true, recentRunRate: 0.5 };
  quiet(() => q.updateScheduleTrains([...TT, frt])); quiet(() => q.timing._recompute());
  const r84 = q.forecast.find(f => f.headcode === '6Y84');
  check('a freight that runs as required: the row says so, with how often it has run', r84 && [r84.trainType, r84.runsAsRequired, r84.recentRunRate],
    ['freight', true, 0.5]);
  // The API: as many as asked for, the earliest by barrier-down time (the page's poll asks ?limit=); all without a limit.
  e.availability = () => null;
  const all = quiet(() => e.getApiState()).berthFirst, two = quiet(() => e.getApiState(2)).berthFirst;
  const byClose = all.forecast.filter(f => f.expectedClose).sort((a, b) => Date.parse(a.expectedClose) - Date.parse(b.expectedClose));
  check('getApiState(2): the 2 earliest by barrier-down time, and how many there are', [two.forecast.map(f => f.headcode), two.forecastCount],
    [byClose.slice(0, 2).map(f => f.headcode), byClose.length]);
  check('getApiState(): every row', all.forecast.length, e.forecast.length);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
