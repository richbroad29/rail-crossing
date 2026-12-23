'use strict';
// The real barrier (berth-first/live-barrier.js; rules agreed by Rich 2 Dec 2026), at Yapton (BM byte 09):
//   A. LiveBarrier: which way a moving barrier is going, trust only after "fully down", the up bit's history.
//   B. Rule 2: down with the close countdown far off -> Barriers down at once; under 10 s left -> the countdown finishes.
//   C. Rule 3: the close countdown has run out and the barrier is still up -> the closure only awaits it.
//   D. Rule 4: up -> clear at once, however little the open countdown had left (its 7 s finish removed 11 Dec 2026,
//      Rich, Yapton ticket 07: with barrier-up timed to the raise start, the finish held the page DOWN after it).
//   E. Rule 5: its last train past the crossing, or past its barrier-up estimate still down -> held for a train due within
//      the crossing's overdue hold, else open time passed; S2: before it, a later closure due within its beforeUp hold
//      stays (the definition's holds).
//   F. Rule 6: down with no train expected -> open time unknown, until a train is due.
//   G. Rule 7: a gap in the barrier's area, or a train past the crossing with the up bit long on -> estimates only, until
//      the barrier is next reported fully down; the other area's late second report of the step is not a train.
//   H. Without a liveBarrier block nothing changes: no barrier, no flags, no bfId on served trains.
//   I. A liveBarrier block without its two holds is refused: they are measured per crossing, never a default.
// The estimates' closures are set by hand here (timing.closurePeriods); the replay (~/rc-data/yapton/yrep-live.js) runs
// the whole engine against the real barrier.
// usage: node test/live-barrier.test.js
const fs = require('fs');
const path = require('path');

const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };

require('../src/logger').logHeld = function () {};
const { LiveBarrier } = require('../src/berth-first/live-barrier');
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const draft = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.draft.json'), 'utf8'));
const routes = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.routes.json'), 'utf8'));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const at = s => RealDate.parse(`2026-11-11T${s}Z`);
const iso = ms => new RealDate(ms).toISOString();
const hms = x => (x == null ? null : new RealDate(typeof x === 'number' ? x : Date.parse(x)).toISOString().slice(11, 19));
// Byte 09 as the decoder reports it: raised (bit 7), lowered (bit 6).
const UP = { crossing: 'YN', area: 'BM', raised: true, lowered: false };
const MID = { crossing: 'YN', area: 'BM', raised: false, lowered: false };
const DN = { crossing: 'YN', area: 'BM', raised: false, lowered: true };

console.log('A. LiveBarrier');
{
  const b = new LiveBarrier({ area: 'BM', crossing: 'YN' });
  check('nothing heard: no state, not trusted', [b.state, b.trusted], [null, false]);
  b.event(UP, at('10:00:00'));
  check('up: up, still not trusted (only "fully down" proves the signal)', [b.state, b.phase, b.trusted], ['up', 'up', false]);
  const r1 = b.event(MID, at('10:01:00'));
  check('up bit off: lowering, which is DOWN (rule 1)', [b.phase, b.state, r1.changed, hms(b.since)], ['lowering', 'down', true, '10:01:00']);
  b.event(DN, at('10:01:18'));
  check('down bit on: down, and now trusted', [b.phase, b.state, b.trusted, hms(b.trustedSince)], ['down', 'down', true, '10:01:18']);
  const r2 = b.event(MID, at('10:03:00'));
  check('down bit off: raising, which is UP (rule 1, a feed with a down bit)', [b.phase, b.state, r2.changed, hms(b.since)], ['raising', 'up', true, '10:03:00']);
  b.event(DN, at('10:03:18'));
  check('raise cut short, down again: down', [b.phase, b.state], ['down', 'down']);
  b.event(MID, at('10:04:00')); b.event(UP, at('10:04:06'));
  check('up bit on after raising: up, no change of state', [b.phase, b.state, hms(b.since)], ['up', 'up', '10:04:00']);
  check('up bit held 30 s at 10:04:36', b.upBitHeldAt(at('10:04:36'), 2000), true);
  check('...but not 2 s at 10:04:07', b.upBitHeldAt(at('10:04:07'), 2000), false);
  check('...nor during the closure', b.upBitHeldAt(at('10:02:00'), 2000), false);
  check('another crossing\'s event is not ours', b.event({ ...DN, crossing: 'XX' }, at('10:05:00')), null);
  check('distrust: untrusted until fully down again', [b.distrust('test', at('10:05:00')), b.trusted], [true, false]);
  b.event(MID, at('10:06:00'));
  check('lowering does not restore trust', b.trusted, false);
  b.event(DN, at('10:06:18'));
  check('fully down does', b.trusted, true);
  const nb = new LiveBarrier({ area: 'XX', crossing: 'ZZ', downBit: false });
  nb.event({ crossing: 'ZZ', raised: true }, at('10:00:00')); nb.event({ crossing: 'ZZ', raised: false }, at('10:01:00'));
  check('no down bit in the feed: up bit off is down', nb.state, 'down');
  nb.event({ crossing: 'ZZ', raised: false }, at('10:02:00'));
  check('...and stays down until the up bit is back (no "raising")', nb.state, 'down');
}

// An engine with the estimates' closures set by hand. bfIds name the trains.
const T = (hc, id, dir = 'up') => ({ direction: dir, headcode: hc, bfId: id, bestTime: iso(at('10:00:00')), trainType: 'passenger', source: 'cif', trains: undefined });
const P = (start, end, trains, extra = {}) => ({ start: iso(at(start)), predictedStart: iso(at(start)), end: iso(at(end)), closeConfirmed: false,
  closePending: false, holdingOpen: false, trains, ...extra });
function engine(periods, { live = true, holds = null } = {}) {
  NOW = at('09:00:00');
  const def = JSON.parse(JSON.stringify(draft));
  // The definition has the block (4 Dec; its holds 6 Dec); without `live`, the engine is built as at a crossing with no
  // barrier feed; `holds` replaces the definition's, to show what another value would do.
  if (!live) delete def.liveBarrier;
  else if (holds) def.liveBarrier.holdForNextSecs = holds;
  const e = quiet(() => new BerthFirstEngine('yapton', def, routes));
  e.timing._recompute = () => {};
  e._recompute = () => {};
  e.timing.closurePeriods = periods;
  e.availability = () => null;      // started and the feed healthy (berth-outage.test.js covers that part)
  return e;
}
const feed = (e, ev, s) => { NOW = at(s); return e.recordBarrierEvent(ev); };
// The barrier trusted and up at 09:59:00 (a closure before, fully down at 09:57).
function trustedUp(e) { feed(e, UP, '09:55:00'); feed(e, MID, '09:56:40'); feed(e, DN, '09:57:00'); feed(e, MID, '09:58:00'); feed(e, UP, '09:58:06'); e.real = null; }
const served = (e, s) => { NOW = at(s); return e._served(NOW); };
const cd = (e, s) => { NOW = at(s); const c = e._countdowns(NOW); return { close: hms(c.close), open: hms(c.open) }; };

console.log('B. Rule 2: the barrier comes down');
{
  const e = engine([P('10:00:30', '10:02:30', [T('1N19', 7)])]);
  trustedUp(e);
  check('before: the page counts to the estimate, which awaits the barrier', [cd(e, '10:00:00').close, served(e, '10:00:00')[0].barrier], ['10:00:30', 'awaiting']);
  feed(e, MID, '10:00:00');
  const sv = served(e, '10:00:01');
  check('30 s left: Barriers down at once, for 1N19, open at its estimate', [sv[0].barrier, hms(sv[0].start), hms(sv[0].end), sv[0].trains.map(t => t.headcode), sv.length],
    ['down', '10:00:00', '10:02:30', ['1N19'], 1]);
  const api = (() => { NOW = at('10:00:01'); return e.getApiState(); })();
  check('api: current = the real closure, state CLOSED, liveBarrier trusted down', [hms(api.currentClosure && api.currentClosure.start), api.state, api.liveBarrier.state, api.liveBarrier.trusted],
    ['10:00:00', 'CLOSED', 'down', true]);
}
{
  const e = engine([P('10:00:08', '10:02:30', [T('1N19', 7)])]);
  trustedUp(e);
  feed(e, MID, '10:00:00');
  const sv = served(e, '10:00:01');
  check('8 s left: the countdown finishes, Barriers down at 10:00:08', [sv[0].barrier, hms(sv[0].start)], ['down', '10:00:08']);
}
{
  const e = engine([P('10:00:00', '10:02:30', [T('1N19', 7)])]);
  trustedUp(e);
  feed(e, MID, '10:00:00');
  check('0 s left (estimate just reached): at once', hms(served(e, '10:00:01')[0].start), '10:00:00');
}

console.log('C. Rule 3: the estimate passes, the barrier is still up');
{
  const e = engine([P('10:00:00', '10:02:30', [T('1N19', 7)]), P('10:10:00', '10:12:00', [T('2Y20', 9, 'down')])]);
  trustedUp(e);
  const sv = served(e, '10:00:40');
  check('both closures await the barrier; nothing is current', [sv.map(p => p.barrier), cd(e, '10:00:40')], [['awaiting', 'awaiting'], { close: '10:00:00', open: null }]);
  NOW = at('10:00:40');
  const api = e.getApiState();
  check('api: no current closure, state CLOSING_SOON', [api.currentClosure, api.state], [null, 'CLOSING_SOON']);
}

console.log('D. Rule 4: the barrier starts up');
{
  const e = engine([P('10:00:00', '10:02:30', [T('1N19', 7)])]);
  trustedUp(e);
  feed(e, MID, '10:00:00'); feed(e, DN, '10:00:18');
  check('down: open countdown to 10:02:30', cd(e, '10:01:00').open, '10:02:30');
  feed(e, MID, '10:01:00');
  const sv = served(e, '10:01:01');
  check('40 s+ left: clear at once (no real closure served; the estimate left awaits)', [sv.filter(p => p.barrier !== 'awaiting').length, e.ending], [0, null]);
}
{
  const e = engine([P('10:00:00', '10:02:30', [T('1N19', 7)])]);
  trustedUp(e);
  feed(e, MID, '10:00:00'); feed(e, DN, '10:00:18');
  feed(e, MID, '10:02:25');
  const sv = served(e, '10:02:26');
  check('5 s left: clear at once too (no closure served as current; the countdown does not finish)', sv.filter(p => p.barrier !== 'awaiting').length, 0);
  const api = (() => { NOW = at('10:02:26'); return e.getApiState(); })();
  check('api at 10:02:26: no current closure, not CLOSED', [api.currentClosure, api.state === 'CLOSED'], [null, false]);
}

console.log('E. Rule 5: past its barrier-up estimate, still down');
{
  const e = engine([P('10:00:00', '10:02:30', [T('1N19', 7)]), P('10:03:40', '10:05:30', [T('1C16', 8, 'down')])]);
  trustedUp(e);
  feed(e, MID, '10:00:00'); feed(e, DN, '10:00:18');
  check('at 10:01:00: 1N19 only (1C16 not yet due)', served(e, '10:01:00')[0].trains.map(t => t.headcode), ['1N19']);
  e.timing.closurePeriods = [P('10:03:40', '10:05:30', [T('1C16', 8, 'down')])];   // 1N19 cleared: its closure is gone
  const sv = served(e, '10:02:40');
  check('1N19 done, 1C16 due in 60 s: held for it, open at its barrier-up', [sv[0].trains.map(t => t.headcode), hms(sv[0].end), sv.length], [['1N19', '1C16'], '10:05:30', 1]);
}
{
  const e = engine([P('10:00:00', '10:02:30', [T('1N19', 7)]), P('10:06:00', '10:08:00', [T('1C16', 8, 'down')])]);
  trustedUp(e);
  feed(e, MID, '10:00:00'); feed(e, DN, '10:00:18');
  served(e, '10:01:00');
  e.timing.closurePeriods = [P('10:06:00', '10:08:00', [T('1C16', 8, 'down')])];
  const sv = served(e, '10:02:40');
  check('next due in 3 min 20 s: not held for it; open time passed (the page says "Any moment")', [sv[0].trains.map(t => t.headcode), hms(sv[0].end), sv[1].barrier],
    [['1N19'], '10:02:30', 'awaiting']);
  const api = (() => { NOW = at('10:02:40'); return e.getApiState(); })();
  check('api: still CLOSED', api.state, 'CLOSED');
}

console.log('E2. A train the estimates move into a later closure is let go (ticket 17, 23 Nov 09:41-09:44)');
{
  // 2Y21 and 1B12 bring the barrier down; 2Y16 is timed into the same closure from A029, then turns into Littlehampton.
  const e = engine([P('09:41:27', '09:47:05', [T('2Y21', 1), T('1B12', 2, 'down'), T('2Y16', 3, 'down')])]);
  feed(e, UP, '09:00:00'); feed(e, MID, '09:30:00'); feed(e, DN, '09:30:18'); feed(e, MID, '09:31:00'); feed(e, UP, '09:31:06');
  feed(e, MID, '09:41:36'); feed(e, DN, '09:41:54');
  check('09:42: all three in the real closure, up at 09:47:05', (() => { const sv = served(e, '09:42:00'); return [sv[0].trains.map(t => t.headcode), hms(sv[0].end)]; })(),
    [['2Y21', '1B12', '2Y16'], '09:47:05']);
  e.timing.closurePeriods = [P('09:41:27', '09:44:33', [T('2Y21', 1), T('1B12', 2, 'down')]), P('09:49:40', '09:52:19', [T('1N18', 4, 'down')]),
    P('10:00:22', '10:08:11', [T('2Y16', 3, 'down'), T('1H10', 5, 'down'), T('1S18', 6, 'down')])];
  const sv = served(e, '09:43:24');
  check('09:43:24: 2Y16 now due 10:00: let go, the real closure is up at 09:44:33', [sv[0].trains.map(t => t.headcode), hms(sv[0].end)], [['2Y21', '1B12'], '09:44:33']);
  check('...and 2Y16\'s closure is served as one to come', sv.map(p => [p.barrier, p.trains.map(t => t.headcode).join(',')]),
    [['down', '2Y21,1B12'], ['awaiting', '1N18'], ['awaiting', '2Y16,1H10,1S18']]);
  e.timing.closurePeriods = [P('09:43:00', '09:45:30', [T('1B12', 2, 'down')]), P('09:45:10', '09:47:00', [T('2Y21', 1)])];
  const sv2 = served(e, '09:43:30');
  check('a closure of its own trains that overlaps (e.g. a held train) stays in it', [sv2[0].trains.map(t => t.headcode).sort(), hms(sv2[0].end)], [['1B12', '2Y21'], '09:47:00']);
}

console.log('E3. Before the barrier-up estimate, a closure due beyond the beforeUp hold is let go; rule 5 can take it back (ticket 17, 23 Nov 19:33)');
{
  // 23 Nov: down 19:32:07 for 1S59u; 1C52 and 1B61 crossed 19:35:55 and 19:37:48; up 19:38:07. At 19:33:30 the estimates
  // put 1S59u's up at 19:34:06 and the next closure (1C52, 1B61, 1J93) at 19:35:19, 73 s later: beyond Yapton's 60 s, so
  // the page shows up 19:34:06, four minutes early. One of the periods 60 s gets wrong, taken by Rich (6 Dec) for the
  // closer barrier-up times in the last two minutes (the definition's comment). Once 19:34:06 has passed with the
  // barrier still down, rule 5 holds it for that closure.
  const e = engine([P('19:32:07', '19:39:38', [T('1S59', 1), T('1C52', 2, 'down'), T('1B61', 3), T('1J93', 4, 'down')])]);
  feed(e, UP, '19:00:00'); feed(e, MID, '19:20:00'); feed(e, DN, '19:20:18'); feed(e, MID, '19:21:00'); feed(e, UP, '19:21:06');
  feed(e, MID, '19:32:07'); feed(e, DN, '19:32:25');
  e.timing.closurePeriods = [P('19:32:07', '19:34:06', [T('1S59', 1)]), P('19:35:19', '19:40:08', [T('1C52', 2, 'down'), T('1B61', 3), T('1J93', 4, 'down')])];
  const sv = served(e, '19:33:30');
  check('19:33:30: the closure due 73 s after 1S59u\'s up is let go, up 19:34:06', [sv[0].trains.map(t => t.headcode), hms(sv[0].end)], [['1S59'], '19:34:06']);
  const sv2 = served(e, '19:34:20');
  check('19:34:20, still down past 19:34:06: rule 5 holds it for that closure, up 19:40:08', [sv2[0].trains.map(t => t.headcode), hms(sv2[0].end), sv2.length],
    [['1S59', '1C52', '1B61', '1J93'], '19:40:08', 1]);
}

console.log('E3b. A booked train not under way yet (timing.countUnseen) leaves the closure in progress with the estimates (Hampden Park, 21 Nov 17:34)');
{
  // down 17:31:51 for 2U48, 1U47 and 1F51, booked to leave the terminus and cross at 17:37:00. At 17:34 1F51 is seen leaving, for 17:38:32: a closure of its own.
  const early = [P('17:31:21', '17:37:14', [T('2U48', 1, 'down'), T('1U47', 2), T('1F51', null)])];
  const start = () => { const e = engine(early); feed(e, UP, '17:00:00'); feed(e, MID, '17:20:00'); feed(e, DN, '17:20:18'); feed(e, MID, '17:21:00'); feed(e, UP, '17:21:06'); feed(e, MID, '17:31:51'); feed(e, DN, '17:32:09'); return e; };
  const names = sv => sv.map(p => p.trains.map(t => t.headcode));
  let e = start();
  check('17:33:00: in it, as the estimates have it', names(served(e, '17:33:00')), [['2U48', '1U47', '1F51']]);
  e.timing.closurePeriods = [P('17:31:21', '17:36:21', [T('2U48', 1, 'down'), T('1U47', 2)]), P('17:37:25', '17:41:01', [T('1F51', 5), T('2U49', 6, 'down')])];
  check('17:34:06, seen under way for the next closure: listed there only', names(served(e, '17:34:06')), [['2U48', '1U47'], ['1F51', '2U49']]);
  e = start(); served(e, '17:33:00');
  e.timing.closurePeriods = [P('17:37:25', '17:41:01', [T('1F51', 5), T('2U49', 6, 'down')])];
  check('...also once the closure\'s own trains have crossed and left the estimates; they stay listed', names(served(e, '17:35:40')), [['2U48', '1U47'], ['1F51', '2U49']]);
  e = start(); served(e, '17:33:00');
  const later = P('17:31:21', '17:39:14', [T('2U48', 1, 'down'), T('1U47', 2), { ...T('1F51', null), bestTime: iso(at('17:39:00')) }]);
  e.timing.closurePeriods = [later];
  check('its booked time moves: listed once', names(served(e, '17:34:06')), [['2U48', '1U47', '1F51']]);
}

console.log('E4. Either side of the crossing\'s two holds (the definition\'s liveBarrier.holdForNextSecs)');
{
  const { beforeUp, overdue } = draft.liveBarrier.holdForNextSecs;
  check('Yapton\'s holds as chosen 6 Dec: 60 s before the barrier-up estimate, 90 s once its last train has passed or the estimate has', [beforeUp, overdue], [60, 90]);
  const plus = (s, secs) => hms(at(s) + secs * 1e3);
  for (const d of [-5, 5]) {
    const e = engine([P('10:00:00', '10:08:00', [T('1N19', 7), T('1C16', 8, 'down')])]);
    trustedUp(e);
    feed(e, MID, '10:00:00'); feed(e, DN, '10:00:18');
    served(e, '10:00:30');
    e.timing.closurePeriods = [P('10:00:00', '10:02:30', [T('1N19', 7)]), P(plus('10:02:30', beforeUp + d), '10:08:00', [T('1C16', 8, 'down')])];
    const sv = served(e, '10:01:00');
    check(`10:01:00, barrier-up estimate 10:02:30: the next closure, due ${beforeUp + d} s after it, ${d < 0 ? 'stays' : 'is let go'}`,
      [sv[0].trains.map(t => t.headcode), hms(sv[0].end)], d < 0 ? [['1N19', '1C16'], '10:08:00'] : [['1N19'], '10:02:30']);
  }
  for (const d of [-5, 5]) {
    const e = engine([P('10:00:00', '10:02:30', [T('1N19', 7)])]);
    trustedUp(e);
    feed(e, MID, '10:00:00'); feed(e, DN, '10:00:18');
    served(e, '10:01:00');
    e.timing.closurePeriods = [P(plus('10:02:40', overdue + d), '10:09:00', [T('1C16', 8, 'down')])];
    const sv = served(e, '10:02:40');
    check(`10:02:40, estimate passed, still down: the next closure, due ${overdue + d} s later, ${d < 0 ? 'is held for' : 'is not'}`,
      [sv[0].trains.map(t => t.headcode), hms(sv[0].end)], d < 0 ? [['1N19', '1C16'], '10:09:00'] : [['1N19'], '10:02:30']);
  }
}

console.log('E5. Rule 5 acts when the last train has passed the crossing, before its barrier-up estimate (ticket 17, 21 Nov)');
{
  // 21 Nov 08:02: down for 2Y10d, its up estimated 08:03:02; 1B15u's closure 08:04:01-08:05:31. 2Y10d passes the crossing
  // at about 08:02:37 and its closure leaves the estimates: 1B15u is due 84 s later, within Yapton's 90 s, so the page
  // shows up 08:05:31 at once (the barrier went up 08:06:49). With 60 s it showed 08:03:02 for 24 s.
  const e = engine([P('08:00:17', '08:03:02', [T('2Y10', 1, 'down')]), P('08:04:01', '08:05:31', [T('1B15', 2)])]);
  feed(e, UP, '07:00:00'); feed(e, MID, '07:20:00'); feed(e, DN, '07:20:18'); feed(e, MID, '07:21:00'); feed(e, UP, '07:21:06');
  feed(e, MID, '08:00:17'); feed(e, DN, '08:00:35');
  const sv = served(e, '08:02:30');
  check('08:02:30, 2Y10d still to pass: up 08:03:02, 1B15u a closure to come', [sv[0].trains.map(t => t.headcode), hms(sv[0].end), sv[1] && sv[1].barrier],
    [['2Y10'], '08:03:02', 'awaiting']);
  e.timing.closurePeriods = [P('08:04:01', '08:05:31', [T('1B15', 2)])];
  const sv2 = served(e, '08:02:37');
  check('08:02:37, 2Y10d passed, 1B15u due in 84 s: held for it at once, up 08:05:31', [sv2[0].trains.map(t => t.headcode), hms(sv2[0].end), sv2.length],
    [['2Y10', '1B15'], '08:05:31', 1]);
}
for (const overdue of [90, 120]) {
  // 21 Nov 05:57: down for 1N02d, its up estimated 05:58:00; 2S02d's closure 05:59:26-06:01:59. 1N02d passes at about
  // 05:57:36: 2S02d is due 110 s later. Yapton's 90 s lets it go (up 05:58:00; the barrier went up 05:57:48); 120 s,
  // the value before 6 Dec, held for it (up 06:01:59).
  const e = engine([P('05:55:30', '05:58:00', [T('1N02', 1, 'down')]), P('05:59:26', '06:01:59', [T('2S02', 2, 'down')])],
    overdue === 90 ? {} : { holds: { beforeUp: 60, overdue } });
  feed(e, UP, '05:00:00'); feed(e, MID, '05:20:00'); feed(e, DN, '05:20:18'); feed(e, MID, '05:21:00'); feed(e, UP, '05:21:06');
  feed(e, MID, '05:55:30'); feed(e, DN, '05:55:48');
  served(e, '05:57:00');
  e.timing.closurePeriods = [P('05:59:26', '06:01:59', [T('2S02', 2, 'down')])];
  const sv = served(e, '05:57:36');
  check(`05:57:36, 1N02d passed, 2S02d due in 110 s, overdue ${overdue} s${overdue === 90 ? ' (Yapton\'s)' : ''}: ${overdue === 90 ? 'let go, up 05:58:00' : 'held for it, up 06:01:59'}`,
    [sv[0].trains.map(t => t.headcode), hms(sv[0].end), sv.length], overdue === 90 ? [['1N02'], '05:58:00', 2] : [['1N02', '2S02'], '06:01:59', 1]);
}

console.log('F. Rule 6: down with no train expected');
{
  const e = engine([P('10:20:00', '10:22:00', [T('1N21', 11)])]);
  trustedUp(e);
  feed(e, MID, '10:00:00');
  const sv = served(e, '10:00:05');
  check('the next estimate is 20 min off: open time unknown', [sv[0].barrier, sv[0].openUnknown, sv[0].trains.length, cd(e, '10:00:05').open], ['down', true, 0, null]);
  check('api: no next open time', (() => { NOW = at('10:00:05'); return e.getApiState().nextOpenTime; })(), null);
  const sv2 = served(e, '10:15:30');
  check('once it is due within 5 min: the closure is its', [sv2[0].openUnknown, sv2[0].trains.map(t => t.headcode), hms(sv2[0].end)], [undefined, ['1N21'], '10:22:00']);
}

console.log('G. Rule 7: trust');
{
  const e = engine([P('10:00:00', '10:02:30', [T('1N19', 7)])]);
  trustedUp(e);
  check('trusted: served from the barrier', served(e, '09:59:30') !== null, true);
  e.health.areas.get('BM').blind = { area: 'BM', fromFeed: at('09:59:00'), fromWall: at('09:59:00'), toFeed: at('09:59:40'), toWall: at('09:59:40') };
  check('a gap in BM after the signal was proven: estimates only', served(e, '09:59:50'), null);
  check('...and it says why', e.barrier.status().distrusted.reason, 'feed gap');
  feed(e, MID, '10:00:00');
  check('lowering seen: still estimates (messages in the gap may be lost)', served(e, '10:00:05'), null);
  feed(e, DN, '10:00:18');
  const sv = served(e, '10:00:20');
  check('fully down: trusted again, Barriers down', [sv && sv[0].barrier, e.barrier.trusted], ['down', true]);
}
{
  // 1N19 up through Yapton, as on 11 Nov 10:53-10:54, the signal stuck on "up" since 10:49:07.
  const e = engine([P('10:53:30', '10:55:00', [T('1N19', 7)])]);
  feed(e, UP, '10:40:00'); feed(e, MID, '10:46:30'); feed(e, DN, '10:46:48'); feed(e, MID, '10:49:01'); feed(e, UP, '10:49:07');
  check('trusted, up', [e.barrier.trusted, e.barrier.state], [true, 'up']);
  const step = (area, from, to, s, hc = '1N19') => { NOW = at(s) + 500; quiet(() => e.recordTdEvent({ headcode: hc, desc: hc, ts: iso(at(s)), area, event: 'CA', from, to })); };
  step('BM', 'BH80', 'BH78', '10:49:01'); step('BM', 'BH78', 'BH76', '10:52:30'); step('BM', 'BH76', 'BH74', '10:53:13'); step('BM', 'BH74', 'BH72', '10:53:54');
  check('approaching with the signal up: still trusted', e.barrier.trusted, true);
  step('BM', 'BH72', 'AR12', '10:54:39');
  check('1N19 past the crossing, up bit on for 5 min: distrusted', [e.barrier.trusted, e.barrier.status().distrusted.reason, (e.barrierDistrusts || []).length], [false, 'crossed while up', 1]);
}
{
  // 2E05 11 Nov 05:15: BM's clear step during the closure, LA's report of it 32 s later with the barrier rightly up.
  const e = engine([]);
  feed(e, UP, '05:00:00'); feed(e, MID, '05:12:45'); feed(e, DN, '05:13:02');
  const step = (area, from, to, s) => { NOW = at(s) + 500; quiet(() => e.recordTdEvent({ headcode: '2E05', desc: '2E05', ts: iso(at(s)), area, event: 'CA', from, to })); };
  step('BM', 'BH78', 'BH76', '05:13:20'); step('BM', 'BH76', 'BH74', '05:14:00'); step('BM', 'BH74', 'BH72', '05:14:42'); step('BM', 'BH72', 'AR12', '05:15:26');
  feed(e, MID, '05:15:43'); feed(e, UP, '05:15:49');
  step('LA', 'BH72', 'A012', '05:15:58');
  check('LA\'s late second report of the clear step: not a train, still trusted', [e.barrier.trusted, (e.barrierDistrusts || []).length], [true, 0]);
}

console.log('H. No liveBarrier block: nothing changes');
{
  const e = engine([P('10:00:30', '10:02:30', [T('1N19', 7)])], { live: false });
  check('no barrier, nothing served by it', [e.barrier, e.recordBarrierEvent(DN)], [null, false]);
  NOW = at('10:00:00');
  const api = e.getApiState();
  check('the api has no liveBarrier and no flags', [api.liveBarrier, (api.upcomingClosures || []).some(p => 'barrier' in p)], [undefined, false]);
}

console.log('I. A liveBarrier block without its two holds is refused');
{
  const { liveBarrierProblems } = require('../src/crossing-definitions');
  const os = require('os');
  const bare = { ...JSON.parse(JSON.stringify(draft)), liveBarrier: { area: 'BM', crossing: 'YN' } };
  check('the engine will not start without them', (() => { try { quiet(() => new BerthFirstEngine('yapton', bare, routes)); return 'started'; } catch (e) { return /holdForNextSecs/.test(e.message); } })(), true);
  check('the loader names what is missing or wrong', [liveBarrierProblems(bare).length, liveBarrierProblems({ liveBarrier: { holdForNextSecs: { beforeUp: 60, overdue: '2m' } } }),
    liveBarrierProblems(draft), liveBarrierProblems({})],
    [1, ['liveBarrier.holdForNextSecs.overdue must be seconds, 0-600, is "2m"'], [], []]);
  const { loadCrossings } = require('../src/crossing-definitions');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-barrier-'));
  for (const f of ['portslade.json', 'portslade.routes.json', 'yapton.routes.json']) fs.copyFileSync(path.join(cfgDir, f), path.join(dir, f));
  const { groups, ...noGroups } = bare;
  fs.writeFileSync(path.join(dir, 'yapton.json'), JSON.stringify({ ...noGroups, shadowEngine: 'berth-first' }));
  const logged = [], refused = {};
  const loaded = loadCrossings(dir, { log: m => logged.push(m), refused });
  check('loading: that crossing alone refused, one log line; Portslade loads', [Object.keys(loaded), Object.keys(refused), logged.length, /yapton\.json: REFUSED, not loaded: liveBarrier/.test(logged[0])],
    [['portslade'], ['yapton'], 1, true]);
}

console.log(`\n${pass} passed, ${fail} failed`);
global.Date = RealDate;
process.exit(fail ? 1 : 0);
