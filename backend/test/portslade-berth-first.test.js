'use strict';
// Portslade served by berth-first (22 Dec 2026): what its switch added, on the definition as shipped.
//   1 the definition; 2 the wait after a barrier-up and the shortest closure (after-up.js); 3 a train the departure board does
//   not list runs through, only while the board can say so; 4 BARRIERS DOWN only at the trigger; 5 the board poll's direction
//   lookup; 6 the tool's second data file and `timedAs`; 7 a booked train not under way yet; 8 Yapton uses none of it.
// usage: node test/portslade-berth-first.test.js
const fs = require('fs'), path = require('path');
const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { waitAfterUp, afterUpProblem } = require('../src/berth-first/after-up');
const defs = require('../src/crossing-definitions');
const { makeDirectionResolver } = require('../src/direction');
const { fillBerths, applyTimedAs } = require('../tools/write-logic');
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const read = f => JSON.parse(fs.readFileSync(path.join(cfgDir, f), 'utf8'));
const def = read('portslade.json'), routes = read('portslade.routes.json');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const at = s => RealDate.parse(`2026-12-02T${s}Z`), hms = d => (d ? new RealDate(d).toISOString().slice(11, 19) : null);

console.log('1. The definition');
{
  const refused = {}, all = defs.loadCrossings(undefined, { refused });
  check('it loads, served by berth-first with its board', [defs.engineOf(all.portslade), all.portslade.ldb.station, refused], ['berth-first', 'PLD', {}]);
  const st = def.groups.dirs.east.types.stopping.down.groups;
  check('eastbound stopping trains: three groups, all from 0006, later the more stations they call at after it',
    ['P', 'S', 'F'].map(g => [st[g].close.berth, st[g].close.offset]), [['LA:0006', 0], ['LA:0006', 70], ['LA:0006', 179]]);
  const w = def.groups.dirs.west.types.stopping.down.groups;
  check('westbound: a train standing at Aldrington (0001) is timed as one not calling there', w.A.timings.berths['LA:0001'], w.B.timings.berths['LA:0001']);
  check('  ...and says so', w.A.timedAs, { group: 'B', berths: ['LA:0001'] });
  check('the second signalling area\'s berths have timings', ['TB:0669', 'TB:0673'].map(b => w.B.timings.berths[b].length >= 2), [true, true]);
}

// The timing engine's few methods after-up.js reads, with trains given as { hc, dir, close, up, place, crossed } (times 'HH:MM:SS').
function wait(groups, { gone = [], share = 20, block = { waitSecs: 65, shortestSecs: 95 }, now = '12:00:00', line = 0 } = {}) {
  NOW = at(now);
  const mk = t => ({ train: { headcode: t.hc, direction: t.dir, bestTime: new RealDate(at(t.up)), bfId: t.hc, _t: t }, predClose: new RealDate(at(t.close)), confClose: new RealDate(at(t.sure || t.close)), openPred: new RealDate(at(t.up)) });
  const gs = groups.map(g => g.map(mk));
  const timing = { timing: { afterBarrierUp: block, mergeOppositeMaxGapSecs: share }, slots: ['east', 'west'],
    clearStepSeen: new Map(gone.map(g => [g.hc, { headcode: g.hc, direction: g.dir, ts: at(g.cleared) }])), _getOpenLagSecs: d => (d === 'east' ? 40 : 18),
    _periodEndInfo: end => ({ at: end, holdingOpen: false }), _chainIndex: t => (t._t.place != null ? t._t.place : null), _oneLineIndex: () => line,
    _freshClearStep: t => (t._t.crossed ? timing.clearStepSeen.get(t._t.hc) || { ts: at(t._t.crossed) } : null) };
  waitAfterUp(timing, gs, new RealDate(NOW), 6e5);
  wait.list = gs.map(g => g.map(x => x.train.headcode).join('+'));          // the closures left, in the order the page is given them
  return Object.fromEntries(gs.flat().map(a => [a.train.headcode, { close: hms(a.predClose), up: a.behindUp ? hms(a.behindUp) : null, queued: !!a.closeHeld }]));
}
console.log('2. The wait after a barrier-up');
{
  let r = wait([[{ hc: '1A', dir: 'east', close: '12:01:00', up: '12:03:00' }], [{ hc: '2B', dir: 'west', close: '12:03:30', up: '12:06:00' }]]);
  check('down again 30 s after the last barrier-up: shown 65 s after it instead', [r['1A'].close, r['2B'].close, r['2B'].up, r['2B'].queued], ['12:01:00', '12:04:05', null, false]);
  r = wait([[{ hc: '1A', dir: 'east', close: '12:01:00', up: '12:03:00' }], [{ hc: '2B', dir: 'west', close: '12:05:00', up: '12:07:30' }]]);
  check('already 2 min after it: unchanged', r['2B'], { close: '12:05:00', up: null, queued: false });
  r = wait([[{ hc: '1A', dir: 'east', close: '12:01:00', up: '12:03:00' }], [{ hc: '2B', dir: 'west', close: '12:03:10', up: '12:04:30' }]]);
  check('the other way within the sharing gap (10 s): that barrier-up never happens, so no wait', r['2B'].close, '12:03:10');
  r = wait([[{ hc: '1A', dir: 'east', close: '12:01:00', up: '12:03:00' }], [{ hc: '2B', dir: 'west', close: '12:03:30', up: '12:04:20' }]]);
  check('moved to 12:04:05, it lasts at least 95 s', [r['2B'].close, r['2B'].up], ['12:04:05', '12:05:40']);
  r = wait([[{ hc: '2B', dir: 'west', close: '12:00:10', up: '12:03:00' }]], { gone: [{ hc: '1A', dir: 'east', cleared: '11:59:00' }] });
  check('the train before has crossed and left the list: its barrier-up (11:59:00 + 40 s) still counts', r['2B'].close, '12:00:45');
  r = wait([[{ hc: '2B', dir: 'west', close: '12:00:10', up: '12:03:00' }], [{ hc: '1A', dir: 'east', close: '17:01:00', up: '17:03:00' }]], { gone: [{ hc: '1A', dir: 'east', cleared: '11:59:00' }] });
  check('  ...also with another run of its number listed (tomorrow\'s, or a later one today)', r['2B'].close, '12:00:45');
  r = wait([[{ hc: '1A', dir: 'east', close: '11:57:00', up: '11:59:40', crossed: '11:59:00', place: 9 }], [{ hc: '1C', dir: 'east', close: '12:00:10', up: '12:03:00', place: 1 }]], { gone: [{ hc: '1A', dir: 'east', cleared: '11:59:00' }] });
  check('  ...and one that has crossed but is still listed is not counted as gone', [r['1C'].close, r['1C'].queued], ['12:00:45', true]);
  r = wait([[{ hc: '1A', dir: 'east', close: '12:01:00', up: '12:03:00', place: 3 }], [{ hc: '1C', dir: 'east', close: '12:02:30', up: '12:02:50', place: 1 }]]);
  check('same way: the one behind clears after the one in front, waits for it, and is marked queued', [r['1C'].close, r['1C'].queued, r['1C'].up >= '12:05:40'], ['12:04:05', true, true]);
  // Hampden Park, 24 Nov 2026 05:15: 5F96 (Hastings line) crosses at 05:27, 1F05 (Polegate line, further along the chain) at 05:33
  const two = [[{ hc: '5F', dir: 'east', close: '12:04:00', up: '12:07:30', place: 1 }], [{ hc: '1F', dir: 'east', close: '12:11:00', up: '12:14:00', place: 3 }]];
  check('a place on the chain before the lines join (oneLineFrom) says nothing: the later train on the other line holds nobody back', [wait(two, { line: 4 })['5F'].up, wait(two)['5F'].up], [null, '12:16:40']);
  r = wait([[{ hc: '5F', dir: 'east', close: '12:01:30', up: '12:01:50', place: 1 }], [{ hc: '1F', dir: 'east', close: '12:01:00', up: '12:03:00', place: 4 }]], { line: 4 });
  check('...but one past the join is in front of one that is not', [r['5F'].close, r['5F'].queued], ['12:04:05', true]);
  r = wait([[{ hc: '1A', dir: 'east', close: '11:57:00', up: '11:59:50', place: 3 }], [{ hc: '2B', dir: 'west', close: '11:58:00', up: '12:00:30', crossed: '11:59:58' }]]);
  check('a train that has crossed keeps its time: never closing after it crossed', r['2B'].close <= '11:59:58', true);
  // three in a row the other way each time, uneven lengths, each more than the sharing gap after the one before
  r = wait([[{ hc: 'a', dir: 'east', close: '12:01:00', up: '12:02:40' }], [{ hc: 'b', dir: 'west', close: '12:03:10', up: '12:04:00' }], [{ hc: 'c', dir: 'east', close: '12:05:45', up: '12:09:00' }]]);
  const own = { a: '12:02:40', b: '12:04:00', c: '12:09:00' }, secs = t => at(t) / 1000, ends = Object.fromEntries(Object.keys(own).map(x => [x, r[x].up && r[x].up > own[x] ? r[x].up : own[x]]));
  check('three in a row: 65 s between them, 95 s each', [secs(r.b.close) - secs(ends.a), secs(r.c.close) - secs(ends.b), ['a', 'b', 'c'].every(x => secs(ends[x]) - secs(r[x].close) >= 95)], [65, 65, true]);
  // a short closure lengthened to 95 s (to 12:02:35), and trains the other way whose own closures start inside it
  wait([[{ hc: 'a', dir: 'west', close: '12:01:00', up: '12:01:40' }], [{ hc: 'b', dir: 'east', close: '12:01:50', up: '12:04:40' }]]);
  check('a train the other way inside a closure this lengthened shares it: one closure', wait.list, ['a+b']);
  wait([[{ hc: 'a', dir: 'west', close: '12:01:00', up: '12:03:00' }], [{ hc: 'b', dir: 'east', close: '12:02:50', up: '12:05:00' }]]);
  check('...but closures it did not touch keep the grouping they came with', wait.list, ['a', 'b']);
  wait([[{ hc: 'a', dir: 'west', close: '12:01:00', up: '12:01:40' }], [{ hc: 'b', dir: 'east', close: '12:01:50', up: '12:02:10' }], [{ hc: 'c', dir: 'west', close: '12:02:20', up: '12:05:30' }]]);
  check('...and no train is lost when several share', wait.list.join('+').split('+').sort(), ['a', 'b', 'c']);
  // the same way: 1C, listed first, is moved behind 1A's barrier-up, past 2B's closure
  r = wait([[{ hc: '1C', dir: 'east', close: '12:01:30', up: '12:01:50', place: 1 }], [{ hc: '1A', dir: 'east', close: '12:00:30', up: '12:03:00', place: 3 }]]);
  check('the closures are listed in the order they come', [wait.list, r['1A'].close < r['1C'].close], [['1A', '1C'], true]);
  wait([[{ hc: 'a', dir: 'west', close: '12:03:30', up: '12:05:20' }], [{ hc: 'b', dir: 'east', close: '12:00:50', sure: '12:06:00', up: '12:09:00' }]]);
  check('...by the time the page shows, not the later one BARRIERS DOWN waits for', wait.list[0], 'b');
  check('a wait must be two numbers', [afterUpProblem(undefined), afterUpProblem({ waitSecs: 65, shortestSecs: 95 }), !!afterUpProblem({ waitSecs: -1, shortestSecs: 95 }), !!afterUpProblem(65)], [null, null, true, true]);
}

// One eastbound train, booked to call at Southwick and Portslade, on the real engine.
const TT = { uid: 'G88658', headcode: '1N43', direction: 'east', estimatedCrossingMins: 17 * 60 + 28.4, callsAtStation: true, callsAtApproach: true, origin: 'SOTON', destination: 'BRGHTN',
  category: 'XX', operator: 'SN', trainType: 'passenger', source: 'cif', legIndex: 0, legCount: 1, runsAsRequired: false, daysPattern: '1111100',
  tt: { calls: ['SHRMBYS', 'STHWICK', 'HOVE'], platform: null, origin: 'SOTON', dest: 'BRGHTN' } };
function engine(start, tt = [TT]) {
  NOW = at(start) - 60e3;
  const e = quiet(() => new BerthFirstEngine('portslade', JSON.parse(JSON.stringify(def)), routes));
  quiet(() => e.restoreFromLog([]));
  let last = NOW - 30e3;
  const beat = () => { const end = NOW; while (last + 30e3 <= end) { last += 30e3; NOW = last; for (const a of routes.areas) e.recordTdHeartbeat({ area: a, ts: new RealDate(last).toISOString() }); } NOW = end; };
  beat(); quiet(() => e.updateScheduleTrains(tt));
  const step = (from, to, t, hc = '1N43') => { NOW = at(t); beat(); quiet(() => { e.recordTdEvent({ headcode: hc, ts: new RealDate(NOW).toISOString(), area: 'LA', event: 'CA', from, to }); e._recompute(); }); };
  const move = t => { NOW = at(t); beat(); quiet(() => e._recompute()); };
  const row = (hc = '1N43') => (e.timing._bfMerged || []).find(x => x.headcode === hc);
  return { e, step, move, row };
}
const boardRow = (hc, uid, t, dir = 'east') => ({ origin: 'X', destination: 'Y', operator: 'SN', scheduledTime: new RealDate(at(t)).toISOString(), bestTime: new RealDate(at(t)).toISOString(), direction: dir,
  delayMins: 0, isUncertain: false, timeSource: 'forecast', etaText: '', headcode: hc, uid, trainType: 'passenger', source: 'ldbsv', dedupKey: uid });
console.log('3. A train the departure board does not list');
{
  const run = (board, pollAt) => {
    const x = engine('17:26:13'); x.step('0020', '0018', '17:26:13'); x.step('0018', '0016', '17:27:05');
    if (board) { NOW = at(pollAt); quiet(() => x.e.updateLdbTrains(board)); }
    x.step('0016', '0014', '17:27:41'); const r = x.row();
    return r ? [x.e.timing._classOf(r), !!x.e.timing._groupFor(r)] : null;
  };
  check('no board yet: its own group', run(null)[1], true);
  check('an empty board: its own group', run([], '17:27:30')[1], true);
  check('a fresh board that reaches past it and lacks it: runs through, no stopping group', run([boardRow('1H99', 'Z1', '18:10:00')], '17:27:30'), ['fast', false]);
  const rows = (n, t) => Array.from({ length: n }, (_, i) => boardRow(`1H${10 + i}`, `Z${i}`, t));
  check('a full board (10 trains) that ends before its time cannot say: its own group', run(rows(10, '17:27:00'), '17:27:30')[1], true);
  check('  ...one that is not full is complete: runs through', run(rows(9, '17:27:00'), '17:27:30'), ['fast', false]);
  check('a board last answered over 3 min ago cannot say: its own group', run([boardRow('1H99', 'Z1', '18:10:00')], '17:24:00')[1], true);
}
console.log('4. BARRIERS DOWN only at the trigger');
{
  const x = engine('17:26:13'); const seen = [];
  for (const [f, t, s] of [['0020', '0018', '17:26:13'], ['0018', '0016', '17:27:05'], ['0016', '0014', '17:27:41'], ['0014', '0012', '17:28:29'], ['0012', '0010', '17:29:03'], ['0010', '0008', '17:31:20']]) x.step(f, t, s);
  for (const s of ['17:32:20', '17:33:20', '17:34:20', '17:36:20']) { x.move(s); seen.push(x.e.getApiState(6).state); }
  check('standing in 0008, one berth before its trigger, for 5 min: never DOWN', seen.includes('CLOSED'), false);
  x.step('0008', '0006', '17:36:40'); x.move('17:38:10');
  check('in 0006, past its group\'s 70 s: DOWN', x.e.getApiState(6).state, 'CLOSED');
}
console.log('4b. Which train is in front, before two lines join (td.<dir>.oneLineFrom)');
{
  const two = { ...TT, uid: 'G88659', headcode: '1N45' };
  const blocked = from => { const x = engine('17:26:13', [TT, two]); if (from) x.e.timing.config.td.east.oneLineFrom = from;
    x.step('0014', '0012', '17:28:29'); x.step('0018', '0016', '17:29:00', '1N45');
    const b = x.e.timing._blockedByAhead({ headcode: '1N45', direction: 'east' }, new RealDate(NOW)); return b && b.headcode; };
  check('one line (no setting): the train two berths on is in front', blocked(), '1N43');
  check('it stands before the join: not in front', blocked('0010'), null);
  check('it is past the join: in front', blocked('0012'), '1N43');
  const bad = JSON.parse(JSON.stringify(def)); bad.td.east.oneLineFrom = '9999';
  check('a berth that is not on the chain is refused', defs.definitionProblems(bad), ['td.east.oneLineFrom must be a berth of its approachChain, is "9999"']);
}
console.log('5. The board poll\'s direction lookup');
{
  const x = engine('17:20:00');
  check('the engine answers it: by train id, and null for a train it does not know',
    [x.e.timetableDirection({ uid: 'G88658', headcode: '1N43', at: new RealDate(at('17:28:00')) }), x.e.timetableDirection({ uid: 'NONE', headcode: '9Z99', at: new RealDate(at('17:28:00')) })], ['east', null]);
  check('the resolver the poll builds accepts it', typeof makeDirectionResolver(def.directions, q => x.e.timetableDirection(q)), 'function');
}
console.log('6. The tool: a second data file, and timedAs');
{
  const tm = { to: 'LA:0003', from: {}, berths: { 'LA:T677': [170, 127], 'LA:T682': [173, 0] } };
  const n = fillBerths(tm, { from: { closures: 900 }, berths: { 'LA:T677': [999, 9], 'LA:T682': [999, 9], 'TB:0673': [195, 26, { down: 12 }], 'LA:0003': [0, 5], 'LA:A030': [1039, 85], 'TB:0195': [2160, 60] } }, new Set(['LA:T677', 'LA:T682', 'LA:A030']), 1200);
  check('only berths the first file never saw are filled, no further out than it reaches; nothing measured against the barrier comes with them', [n, tm.berths], [1, { 'LA:T677': [170, 127], 'LA:T682': [173, 0], 'TB:0673': [195, 26] }]);
  const mk = () => ({ A: { close: { berth: 'LA:0003' }, timings: { berths: { 'LA:0001': [123, 123] } } }, B: { close: { berth: 'LA:0003' }, timings: { berths: { 'LA:0001': [42, 42] } } }, C: { close: { berth: 'LA:0006' }, timings: { berths: { 'LA:0001': [1, 1] } } } });
  const bad = [], g = mk(); applyTimedAs(g, { A: { timedAs: { group: 'B', berths: ['LA:0001'] } } }, m => bad.push(m));
  check('timedAs takes the other group\'s timing', [g.A.timings.berths['LA:0001'], bad], [[42, 42], []]);
  applyTimedAs(mk(), { A: { timedAs: { group: 'C', berths: ['LA:0001'] } } }, m => bad.push(m)); applyTimedAs(mk(), { A: { timedAs: { group: 'B', berths: ['LA:0009'] } } }, m => bad.push(m));
  check('...another trigger, or a berth that group has no timing for, is refused', bad.length, 2);
}
console.log('7. A booked train not under way yet');
{
  const with_ = (until, start = '17:10:00') => { const x = engine(start); if (until) x.e.timing.timing.countUnseen = until; else delete x.e.timing.timing.countUnseen; return x; };
  const look = (x, t) => { x.move(t); const a = x.e.getApiState(6); return { listed: a.upcomingClosures.some(c => c.trains.some(y => y.headcode === '1N43')), expected: a.berthFirst.forecast.some(f => f.headcode === '1N43'), state: a.state }; };
  let x = with_({ east: 300 });
  check('13 min before it crosses: a closure with a countdown, and not also an "Expected around" row', look(x, '17:15:00'), { listed: true, expected: false, state: 'OPEN' });
  check('...with the barrier-down of a train of its kind, before it crosses', (() => { const c = x.e.getApiState(6).upcomingClosures[0], g = (Date.parse(c.trains[0].bestTime) - Date.parse(c.start)) / 1000; return g > 30 && g < 300; })(), true);
  check('4 min before, still not moving: "Expected around" again, no countdown', look(x, '17:24:30'), { listed: false, expected: true, state: 'OPEN' });
  x = with_({ east: 60 }); const states = [];
  for (let m = 15; m <= 40; m++) states.push(look(x, `17:${m}:00`).state);
  check('it never brings BARRIERS DOWN, whatever the clock says', states.includes('CLOSED'), false);
  x = with_({ east: 60 }); x.e.timing.liveTrains.set('1N43', { berth: '0006', lastSeen: at('16:20:00') });
  const after = []; for (let m = 15; m <= 40; m++) after.push(look(x, `17:${m}:00`));
  check('...nor when an earlier train ran with its number (last seen in 0006, an hour before)', [after[0].listed, after.some(l => l.state === 'CLOSED')], [true, false]);
  x = with_(null);
  check('a crossing without the setting: "Expected around" only', look(x, '17:15:00'), { listed: false, expected: true, state: 'OPEN' });
  x = with_({ east: 300 }); x.step('0020', '0018', '17:16:00'); x.move('17:16:10');
  check('once it is moving it is listed once, timed from the berths', x.e.getApiState(6).upcomingClosures.flatMap(c => c.trains).filter(t => t.headcode === '1N43').map(t => /^Live \(berth/.test(t.etaText)), [true]);
  const m = { headcode: '1N43', direction: 'east', bestTime: new RealDate(at('17:28:24')) }, now = new RealDate(at('17:15:00'));
  check('its number is under way this way at about its time (the other day\'s entry): not listed twice', [[at('17:30:00'), 'east'], [at('18:30:00'), 'east'], [at('17:30:00'), 'west']].map(([t, d]) =>
    x.e._countsDown({ ...m }, { state: 'forecast' }, [{ headcode: '1N43', direction: d, bestTime: new RealDate(t) }], now)), [false, true, true]);
  // a late train past midnight: its board entry has no train id, so the timing keeps the timetable's entry beside it (1H96, 2S95, 6 Dec)
  const late = { ...boardRow('1N43', null, '17:28:00'), bestTime: new RealDate(at('17:50:00')).toISOString() };
  const count = x => { const a = x.e.getApiState(6); return [a.upcomingClosures.flatMap(c => c.trains).filter(t => t.headcode === '1N43').map(t => t.source), a.berthFirst.forecast.filter(f => f.headcode === '1N43').length]; };
  x = with_({ east: 300 }, '17:16:00'); NOW = at('17:17:00'); quiet(() => x.e.updateLdbTrains([late])); x.move('17:17:10');
  check('22 min late on the board, not moving yet: listed once, the board\'s', count(x), [['ldbsv'], 0]);
  x.step('0020', '0018', '17:36:13'); quiet(() => x.e.updateLdbTrains([late])); x.move('17:36:20');
  check('...and once when it is moving', count(x), [['ldbsv'], 0]);
  const bad = u => { const d = JSON.parse(JSON.stringify(def)); d.timing.countUnseen = u; return defs.betweenClosuresProblems(d).length; };
  check('the setting is seconds per direction', [bad({ east: 312, west: 300 }), bad({ up: 300 }), bad({ east: 5 }), bad(300)], [0, 1, 1, 1]);
}
console.log('8. Yapton');
{
  const y = read('yapton.json');
  check('uses none of it: no wait, no guard, no board, no timedAs', [y.timing.afterBarrierUp, y.timing.downGuardSecs, y.ldb, /timedAs/.test(JSON.stringify(y.groups))], [undefined, undefined, undefined, false].map(v => v === undefined ? null : v));
}
console.log('9. Tomorrow\'s run of a number is not today\'s (1H13, 13 Nov 2026, real records)');
{
  // From 08:06:59 to 08:10:40 today's 1H13 stood in 0016. Tomorrow's entry of the number read its place and its sighting, was timed
  // for today, and stood on the page in its stead.
  const { entries, steps } = read('../../test/fixtures/berth-first/same-number-2026-11-13.json'), on = s => RealDate.parse(`2026-11-13T${s}Z`);
  NOW = on('07:35:00');
  const e = quiet(() => new BerthFirstEngine('portslade', JSON.parse(JSON.stringify(def)), routes)); quiet(() => { e.restoreFromLog([]); e.updateScheduleTrains(entries); });
  const wrong = new Set(), listed = []; let rows = [];
  e.timing.bf.select = (f => (m, now) => { rows = m.map(x => ({ uid: x.uid, best: +x.bestTime, booked: +x.scheduledTime, seen: x.tdSeen })); return f(m, now); })(e.timing.bf.select);
  for (let t = on('07:35:00'), i = 0; t <= on('08:24:30'); t += 10e3) {
    while (i < steps.length && on(steps[i][0]) <= t) { const [h, area, event, from, to] = steps[i++]; NOW = on(h); quiet(() => e.recordTdEvent({ headcode: '1H13', ts: new RealDate(NOW).toISOString(), area, event, from, to })); }
    NOW = t; quiet(() => { for (const a of routes.areas) e.recordTdHeartbeat({ area: a, ts: new RealDate(t).toISOString() }); e._recompute(); });
    for (const r of rows) if (r.uid === 'G26388' && (Math.abs(r.best - r.booked) > 60e3 || r.seen)) wrong.add(hms(t));
    const api = e.getApiState(20), soon = x => Date.parse(x) - t < 2 * 3600e3;
    listed.push(api.berthFirst.forecast.filter(f => f.headcode === '1H13' && f.expectedCrossing && soon(f.expectedCrossing)).length + api.upcomingClosures.flatMap(c => c.trains).filter(x => x.headcode === '1H13' && soon(x.bestTime)).length);
  }
  check('the entry booked for the 14th keeps its own time and is never "seen"', [...wrong].slice(0, 3), []);
  // ...but a train booked today that the berths have not been linked to yet is still timed by the place under its number (7 Dec, 2Y29: without it the page flickered)
  NOW = on('08:07:10'); quiet(() => e.recordTdEvent({ headcode: '1H13', ts: new RealDate(NOW).toISOString(), area: 'LA', event: 'CA', from: '0018', to: '0016' }));
  const placed = mark => { const t = { headcode: '1H13', direction: 'east', trainType: 'passenger', callsAtStation: true, callsAtApproach: false, bestTime: new RealDate(on('08:18:00')) };
    for (const k of mark) Object.defineProperty(t, k, { value: true }); return !!e.timing._projectBerth(t, 'XING', new RealDate(NOW)); };
  check('a place under its number times today\'s train, not tomorrow\'s', [placed(['unseen']), placed(['unseen', 'laterDay'])], [true, false]);
  check('the page has 1H13 at most once', Math.max(...listed), 1);
  check('today\'s is on it from the start until it has crossed', [listed[0], listed[listed.length - 1]], [1, 0]);
}
console.log();
if (fail) { console.error(`${fail} FAILED, ${pass} passed`); process.exit(1); }
console.log(`All ${pass} checks passed.`);
