'use strict';
// Trains standing still on their way in (live-crossings ticket 20, Rich agreed 30 Dec 2026).
//
// A train stalled before its trigger berth is not timed, so its booked entry is a forecast row, and near its time the page called
// it "Not yet seen", though the berths had seen it. The rows now say where such a train is: standing; runSecs, the soonest the
// barrier could come down for it, from now; the listed trains ahead of it and behind it on its own line (engine.js _markStanding).
// The page turns that into "Delayed" or its time, and into its place in the list (shared/predict.js; forecast-test.js, part E).
//
// Real case: Portslade, 30 Dec 2026, 19:25-20:31, fed from its first step as the server had it: signalling, station board,
// timetable (test/fixtures/berth-first/standing-portslade-2026-12-30.json.gz). Rich's two screenshots: 20:13:30, "Not yet seen" on
// 1S27, seen since 19:39 and standing in 0010 since 20:05; 20:30:13, the same on 2E61 (0012 since 20:16) and 1N55 (0016 since 20:17).
// usage: node test/standing-trains.test.js
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
const logger = require('../src/logger'); for (const k of Object.keys(logger)) if (typeof logger[k] === 'function') logger[k] = () => {};
const td = quiet(() => require('../src/td-listener'));
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { compileRoutes } = require('../src/berth-first/routes');
const { pageView } = require('../src/push');
const { trainTypeOf } = require('../src/train-type');
const cfg = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'crossings', f), 'utf8'));
const FX = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'berth-first', 'standing-portslade-2026-12-30.json.gz'))).toString());

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const at = s => RealDate.parse(`2026-12-30T${s}Z`);
const row = (e, hc) => e.getApiState(6).berthFirst.forecast.find(f => f.headcode === hc) || null;
const marks = f => f && { state: f.state, standing: f.standing, runSecs: f.runSecs, ahead: f.ahead, behind: f.behind };

console.log('A. Portslade, 30 Dec: 1S27, 2E61 and 1N55');
const def = cfg('portslade.json'), routesFile = cfg('portslade.routes.json');
td._setCrossingAreasForTest(routesFile.areas);
NOW = at('19:25:00');
const e = quiet(() => new BerthFirstEngine('portslade', def, routesFile));
quiet(() => e.restoreFromLog([]));
for (const ch of ['sighting', 'berth']) td.on(ch, s => e.recordTdEvent(s));
td.on('heartbeat', h => e.recordTdHeartbeat(h));
quiet(() => e.updateScheduleTrains(FX.tt));
const uid = t => { const u = new Set(FX.tt.filter(x => x.headcode === t.headcode && x.direction === t.dir).map(x => x.uid)); return u.size === 1 ? [...u][0] : null; };
const feed = [...FX.td.map(([rx, type, area_id, from, to, descr, time]) => [RealDate.parse(rx), () => td._processMessageForTest(JSON.stringify([{ [`${type}_MSG`]: type === 'CT' ? { msg_type: type, area_id, report_time: from, time } : { msg_type: type, area_id, from, to, descr, time } }]))]),
  ...FX.polls.map(p => [RealDate.parse(p.ts), () => e.updateLdbTrains(p.trains.map(t => ({ origin: t.origin, destination: t.dest, operator: '?', scheduledTime: t.sch, bestTime: t.best, direction: t.dir, delayMins: t.delay || 0,
    isUncertain: false, timeSource: t.src || 'forecast', etaText: '', headcode: t.headcode, uid: uid(t), trainType: trainTypeOf(t.headcode), source: 'ldbsv', schedArr: '', schedDep: '', liveArr: '', liveDep: '', dedupKey: `${t.sch}|${t.dest}` })))])]
  .sort((a, b) => a[0] - b[0]);
let i = 0;
const to = s => { while (i < feed.length && feed[i][0] <= at(s)) { NOW = feed[i][0]; quiet(feed[i][1]); i++; } NOW = at(s); quiet(() => e.timing._recompute()); };

to('20:00:00');
check('20:00, 1S27 on the move: a closure, not a row of its own', row(e, '1S27'), null);
to('20:13:30');
const s27 = marks(row(e, '1S27'));
check('20:13:30, 1S27 has stood in 0010 since 20:05: standing, its barrier 144 s away at the soonest (285 s from there to the road - its 141 s lead); 2E61 behind it',
  [s27.state, s27.standing, s27.runSecs, s27.ahead, (s27.behind || []).includes('2E61')], ['notYetSeen', true, 144, undefined, true]);
check('  ...2E61, standing too, its time 3 min off: standing, and no more', marks(row(e, '2E61')), { state: 'forecast', standing: true });
to('20:30:13');
const e61 = marks(row(e, '2E61')), n55 = marks(row(e, '1N55'));
check('20:30:13: 2E61 behind 1S27 (moved on, a closure again), 1N55 behind both', [row(e, '1S27'), e61.standing, e61.ahead, n55.standing, n55.ahead], [null, true, ['1S27'], true, ['1S27', '2E61']]);
check('  ...2T59, counted down where it stands behind them (West Worthing), is behind both', [(e61.behind || []).includes('2T59'), (n55.behind || []).includes('2T59')], [true, true]);
check('  ...1N55 is behind 2E61, 2E61 not behind 1N55', [(e61.behind || []).includes('1N55'), (n55.behind || []).includes('2E61')], [true, false]);
check('  ...how soon each could come, though 2E61\'s time has passed and moves on with the clock', [e61.runSecs, n55.runSecs], [326, 401]);

console.log('B. What the page is sent (push.js)');
{
  const view = pageView(e.getApiState(6)), f = view.forecast;
  check('a standing train\'s row: its number and where it is', f.filter(x => x.standing).map(x => [x.headcode, x.runSecs, x.ahead]), [['2E61', 326, ['1S27']], ['1N55', 401, ['1S27', '2E61']]]);
  check('...no other row has its number', f.filter(x => !x.standing && 'headcode' in x).length, 0);
  NOW = at('20:30:18'); quiet(() => e.timing._recompute());
  check('...5 s later, still standing: where they are is the same, nothing in it moves with the clock', [marks(row(e, '2E61')), marks(row(e, '1N55'))], [e61, n55]);
}

console.log('C. Which train a row is');
{
  const m = { headcode: '1X01', direction: 'east', source: 'cif', entry: { headcode: '1X01', direction: 'east', uid: 'A1', estimatedCrossingMins: 1210, serviceDate: '2026-12-30' } };
  const { entryKey } = require('../src/berth-first/link');
  const v = (extra) => ({ id: 1, dir: 'east', state: 'stalled', headcode: '1X01', headcodes: ['1X01'], berth: 'LA:0010', expectedMs: at('20:14:00'), ...extra });
  const find = (view, linked) => { const t = Object.create(e); t.view = view; t.linkedKeys = new Map(linked || []); const x = t._standingTrain(m, at('20:10:00')); return x && x.id; };
  check('the entry it was linked to while it moved', find([v()], [[1, new Set([entryKey(m.entry, 'cif')])]]), 1);
  check('linked to another entry of that number (a later run): not this row', find([v()], [[1, new Set([entryKey({ ...m.entry, uid: 'B2' }, 'cif')])]]), null);
  check('never linked, standing since it appeared: by its number, if its time fits', find([v()]), 1);
  check('...3 h late: not this row', find([v({ expectedMs: at('23:14:00') })]), null);
  check('...the nearest of two', find([v({ expectedMs: at('21:10:00') }), v({ id: 2 })]), 2);
  check('the other way: not this row', find([v({ dir: 'west' })]), null);
  check('on the move: not standing', find([v({ state: 'approaching' })]), null);
  check('another number: not this row', find([v({ headcode: '1X02', headcodes: ['1X02'] })]), null);
}

console.log('D. Which trains are on one line (routes.js passes)');
{
  const r = compileRoutes(routesFile);
  check('Portslade east: from 0012 every train goes through 0010, not the other way', [r.passes('east', 'LA:0012', 'LA:0010'), r.passes('east', 'LA:0010', 'LA:0012')], [true, false]);
  check('a berth is not ahead of itself; one off the routes is on no line', [r.passes('east', 'LA:0010', 'LA:0010'), r.passes('east', 'LA:0010', 'ZZ:0001'), r.passes('east', 'ZZ:0001', 'LA:0010')], [false, false, false]);
  check('a direction it does not have', r.passes('north', 'LA:0010', 'LA:0008'), false);
  // Every crossing: no two berths each ahead of the other, or a list could not be put in order.
  const ids = fs.readdirSync(path.join(__dirname, '..', 'config', 'crossings')).filter(f => f.endsWith('.routes.json')).map(f => f.slice(0, -12)), both = [];
  for (const id of ids) {
    const f = cfg(`${id}.routes.json`), x = compileRoutes(f);
    for (const d of Object.keys(f.directions)) { const ks = [...new Set((f.directions[d].routes || []).flatMap(q => q.berths))]; for (const a of ks) for (const b of ks) if (a < b && x.passes(d, a, b) && x.passes(d, b, a)) both.push(`${id} ${d} ${a} ${b}`); }
  }
  const unknown = [];
  for (const id of ids) { const f = cfg(`${id}.routes.json`), x = compileRoutes(f); for (const d of Object.keys(f.directions)) for (const q of f.directions[d].routes || []) for (const b of q.berths.slice(0, -1)) { const n = x.secsToClear(d, b, Infinity); if (!(n >= 0)) unknown.push(`${id} ${d} ${b}`); } }
  check('how long the rest of the way takes is known from every berth on a route, at every crossing', [...new Set(unknown)], []);
  check(`no two berths each ahead of the other, at every crossing with routes (${ids.length})`, both, []);
}

console.log(`\nAll ${pass + fail} checks: ${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
