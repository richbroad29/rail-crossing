'use strict';
// The closures still to come (src/berth-first/still-to-come.js; Yapton, Rich agreed 23 Dec 2026), on the real engine with Yapton's
// real definition; the estimates' closures are set by hand (as live-barrier.test.js), the barrier and the trains' steps are fed in.
//   A. The time shown runs out, barrier up: once + 25 s, fixed, then "Overdue" (a passed time) again.
//   B. A later step of its train: that step + the usual wait there; only after the time shown has run out, only its own train.
//   C. The real barrier overrules both: down -> DOWN at once with the estimates' barrier-up; up -> clear; not trusted -> off.
//   D. Never at or past the closure's barrier-up; the estimates' own new time wins; held and moving closes left alone.
//   E. The shortest closure: before the trigger only, not past the next closure; barrier-down untouched.
//   F. Uneven made-up days: what must always hold. Which closure the barrier is down for never depends on the rules.
//   H. The signal not trusted (a barrier message lost, then a train crosses): no new times, but no closure to come opens before it closes.
//   I. Between two updates the page moves some times on with the clock itself, and the barrier can drop on any second: still never
//      a closure opening before it closes.
//   G. Off without the numbers; bad numbers refused; Portslade has none; the settings tools carry them.
// usage: node test/still-to-come.test.js
const fs = require('fs'), path = require('path');
const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
require('../src/logger').logHeld = function () {};
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { liveBarrierProblems } = require('../src/crossing-definitions');
const cfg = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'crossings', f), 'utf8'));
const DEF = cfg('yapton.json'), ROUTES = cfg('yapton.routes.json'), clone = o => JSON.parse(JSON.stringify(o));

// mulberry32. (The usual 1103515245 generator loses its low bits in JavaScript's numbers and repeats itself after ~14,000 draws.)
const random = seed => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const at = s => RealDate.parse(`2026-11-26T${s}Z`), iso = ms => new RealDate(ms).toISOString();
const hms = x => (x == null ? null : new RealDate(typeof x === 'number' ? x : RealDate.parse(x)).toISOString().slice(11, 19));
const UP = { crossing: 'YN', area: 'BM', raised: true, lowered: false }, MID = { crossing: 'YN', area: 'BM', raised: false, lowered: false }, DN = { crossing: 'YN', area: 'BM', raised: false, lowered: true };
const T = (hc, id, dir = 'up') => ({ direction: dir, headcode: hc, bfId: id, bestTime: iso(at('10:02:00')), trainType: 'passenger', source: 'cif' });
const P = (start, end, trains, extra = {}) => ({ start: iso(at(start)), predictedStart: iso(at(start)), end: iso(at(end)), closeConfirmed: true, closePending: false, holdingOpen: false, trains, ...extra });
function engine(periods, change = d => d) {
  NOW = at('09:00:00');
  const e = quiet(() => new BerthFirstEngine('yapton', change(clone(DEF)), ROUTES));
  e.timing._recompute = () => {}; e._recompute = () => {}; e.timing._markDirty = () => {};
  e.timing.closurePeriods = periods; e.availability = () => null;
  return e;
}
const feed = (e, ev, s) => { NOW = at(s); return e.recordBarrierEvent(ev); };
const trustedUp = e => { feed(e, UP, '09:55:00'); feed(e, MID, '09:56:40'); feed(e, DN, '09:57:00'); feed(e, MID, '09:58:00'); feed(e, UP, '09:58:06'); e.real = null; };
const served = (e, s) => { NOW = at(s); return e._served(NOW); };
const close = (e, s, i = 0) => { const v = served(e, s); return v && v[i] ? hms(v[i].predictedStart) : null; };
// A step in BM through the engine's own way in; the tracker gives the train its id, which its closure's train then carries.
const step = (e, hc, from, to, s) => { NOW = at(s); e.recordTdEvent({ headcode: hc, ts: iso(NOW), area: 'BM', event: 'CA', from, to }); const l = e.tracker.lastStep; return l && l.entry ? l.entry.id : null; };
const off = d => { delete d.liveBarrier.whenTimePasses; delete d.liveBarrier.shortestAheadSecs; return d; };

console.log('A. The time shown runs out and the barrier is still up');
{
  const e = engine([P('10:00:00', '10:03:00', [T('1N38', 7)])]); trustedUp(e);
  check('before it runs out: the estimate', close(e, '09:59:59'), '10:00:00');
  check('runs out: 25 s more', close(e, '10:00:00'), '10:00:25');
  check('fixed: not moved on with the clock', [close(e, '10:00:10'), close(e, '10:00:24')], ['10:00:25', '10:00:25']);
  check('once: run out too, it stays passed (the page says "Overdue")', [close(e, '10:00:25'), close(e, '10:01:30')], ['10:00:25', '10:00:25']);
  check('the API and the page are given the same time', (() => { NOW = at('10:00:10'); const a = e.getApiState(6); return [hms(a.nextCloseTime), hms(a.upcomingClosures[0].predictedStart), a.state]; })(), ['10:00:25', '10:00:25', 'CLOSING_SOON']);
  check('its barrier-up and the estimates\' own closure are untouched', [hms(served(e, '10:00:10')[0].end), hms(e.timing.closurePeriods[0].predictedStart)], ['10:03:00', '10:00:00']);
  const o = engine([P('10:00:00', '10:03:00', [T('1N38', 7)])], off); trustedUp(o);
  check('without the numbers: as before (this is what fails on the old code)', [close(o, '10:00:10'), o.stillToCome], ['10:00:00', null]);
  const l = engine([P('10:00:00', '10:03:00', [T('1N38', 7)])]); trustedUp(l);
  check('first looked at 40 s after it ran out: no time already gone is given', close(l, '10:00:40'), '10:00:00');
}

console.log('B. Its train steps on');
{
  const e = engine([]); trustedUp(e);
  step(e, '1N38', 'BH78', 'BH76', '09:59:00');
  const id = e.tracker.lastStep.entry.id;
  e.timing.closurePeriods = [P('10:00:00', '10:03:00', [T('1N38', id)])];
  close(e, '10:00:00'); close(e, '10:00:25');
  step(e, '1N38', 'BH76', 'BH74', '10:00:40');
  check('into BH74 after both times ran out: + 15 s', close(e, '10:00:40'), '10:00:55');
  step(e, '1N38', 'BH74', 'BH72', '10:01:10');
  check('...and into BH72: + 14 s', close(e, '10:01:10'), '10:01:24');
  check('...then it stays passed', close(e, '10:02:00'), '10:01:24');
}
{
  const e = engine([]); trustedUp(e);
  const id = (step(e, '1N38', 'BH78', 'BH76', '09:59:00'), e.tracker.lastStep.entry.id);
  e.timing.closurePeriods = [P('10:00:00', '10:03:00', [T('1N38', id)])];
  close(e, '10:00:00');
  step(e, '1N38', 'BH76', 'BH74', '10:00:10');
  check('a step while the new time is still being counted down to: no change', [close(e, '10:00:10'), close(e, '10:00:30')], ['10:00:25', '10:00:25']);
}
{
  const e = engine([]); trustedUp(e);
  const id = (step(e, '1N38', 'BH78', 'BH76', '09:59:00'), e.tracker.lastStep.entry.id);
  step(e, '2C40', 'BH78', 'BH76', '10:00:20');
  e.timing.closurePeriods = [P('10:00:00', '10:03:00', [T('1N38', id)])];
  close(e, '10:00:00'); close(e, '10:00:25');
  step(e, '2C40', 'BH76', 'BH74', '10:00:40');
  check('another train\'s step: no change', close(e, '10:00:40'), '10:00:25');
}
{
  const e = engine([]); trustedUp(e);
  const id = (step(e, '1C15', 'A007', 'BH71', '09:59:00'), e.tracker.lastStep.entry.id);
  e.timing.closurePeriods = [P('10:00:00', '10:03:00', [T('1C15', id, 'down')])];
  close(e, '10:00:00'); close(e, '10:00:25');
  step(e, '1C15', 'BH71', 'BH73', '10:00:40');
  check('the down line has its own waits (BH73: 24 s)', close(e, '10:00:40'), '10:01:04');
}

console.log('C. A confirmed barrier move overrules both rules');
{
  const e = engine([P('10:00:00', '10:03:00', [T('1N38', 7)])]); trustedUp(e);
  close(e, '10:00:00'); feed(e, MID, '10:00:05');
  const v = served(e, '10:00:05');
  check('down with 20 s of the new time left: DOWN at once', [v[0].barrier, hms(v[0].start), hms(v[0].end)], ['down', '10:00:05', '10:03:00']);
}
{
  const e = engine([P('10:00:00', '10:03:00', [T('1N38', 7)])]); trustedUp(e);
  close(e, '10:00:00'); feed(e, MID, '10:00:18');
  check('down with under 10 s left: that countdown finishes first, as live', [served(e, '10:00:18')[0].barrier, hms(served(e, '10:00:18')[0].start)], ['down', '10:00:25']);
}
{
  // a short closure, train not at its trigger: shown 85 s until the barrier is really down, then the estimate's own
  const e = engine([P('10:01:00', '10:01:50', [T('1N38', 7)], { closeConfirmed: false })]); trustedUp(e);
  check('still to come: 85 s', hms(served(e, '10:00:00')[0].end), '10:02:25');
  feed(e, MID, '10:00:30');
  check('really down: the estimates\' barrier-up, not stretched', [served(e, '10:00:31')[0].barrier, hms(served(e, '10:00:31')[0].end)], ['down', '10:01:50']);
  feed(e, DN, '10:00:48'); feed(e, MID, '10:01:20');
  check('really up, 30 s of the countdown left: nothing is shown as down', served(e, '10:01:20').some(p => p.barrier === 'down'), false);
}
{
  // the barrier is down for another train when this one's time runs out
  const e = engine([P('09:59:30', '10:00:40', [T('2C40', 5, 'down')]), P('10:03:00', '10:05:00', [T('1N38', 7)])]); trustedUp(e);
  feed(e, MID, '09:59:30');
  e.timing.closurePeriods = [P('09:59:30', '10:09:00', [T('2C40', 5, 'down')]), P('10:03:00', '10:12:00', [T('1N38', 7)])];
  check('down for another train as it runs out: no new time', close(e, '10:03:05', 1), '10:03:00');
}
{
  const e = engine([P('10:00:00', '10:03:00', [T('1N38', 7)])]); trustedUp(e);
  NOW = at('09:59:30'); e._barrierDistrust('test', NOW);
  check('signal not trusted: the engine gives the estimates alone (null)', served(e, '10:00:05'), null);
}
{
  const e = engine([]); trustedUp(e);
  const id = (step(e, '1N38', 'BH78', 'BH76', '09:59:00'), e.tracker.lastStep.entry.id);
  e.timing.closurePeriods = [P('10:00:00', '10:09:00', [T('1N38', id)])];
  close(e, '10:00:00'); close(e, '10:00:25');
  feed(e, MID, '10:00:30');
  step(e, '1N38', 'BH76', 'BH74', '10:00:40');
  check('a step made while the barrier is down is not kept', e.stillToCome.steps.size, 0);
}

console.log('D. Limits');
{
  const e = engine([P('10:00:00', '10:00:20', [T('1N38', 7)])]); trustedUp(e);
  check('+ 25 s would pass its own barrier-up: not given', close(e, '10:00:00'), '10:00:00');
}
{
  const e = engine([P('10:00:00', '10:03:00', [T('1N38', 7)])]); trustedUp(e);
  close(e, '10:00:05');
  e.timing.closurePeriods = [P('10:01:30', '10:04:00', [T('1N38', 7)])];
  check('the estimates give a new time: that stands', close(e, '10:00:10'), '10:01:30');
  check('...and gets its own + 25 s when it runs out', close(e, '10:01:30'), '10:01:55');
}
{
  const e = engine([P('10:00:00', '10:03:00', [T('1N38', 7)], { closePending: true, closeBehind: true })]); trustedUp(e);
  check('held behind the train ahead: left alone', close(e, '10:00:05'), '10:00:00');
  e.timing.closurePeriods = [P('10:00:00', '10:03:00', [T('1N38', 7)], { closeMin: true })];
  check('a minimum that moves on with the clock: left alone', close(e, '10:00:05'), '10:00:00');
}

console.log('E. The shortest closure');
{
  const F = { closeConfirmed: false }, len = (list, s = '10:00:00') => { const e = engine(list); trustedUp(e); return served(e, s).map(p => [hms(p.predictedStart), hms(p.end)]); };
  check('a 50 s closure is shown 85 s; its barrier-down untouched', len([P('10:10:00', '10:10:50', [T('1N38', 7)], F)]), [['10:10:00', '10:11:25']]);
  check('85 s or more: untouched', len([P('10:10:00', '10:11:25', [T('1N38', 7)], F)]), [['10:10:00', '10:11:25']]);
  check('its train past the trigger: untouched', len([P('10:10:00', '10:10:50', [T('1N38', 7)])]), [['10:10:00', '10:10:50']]);
  check('...unless it opens before it closes', len([P('10:10:00', '10:09:50', [T('1N38', 7)])]), [['10:10:00', '10:11:25']]);
  check('not past the next closure\'s barrier-down', len([P('10:10:00', '10:10:50', [T('1N38', 7)], F), P('10:11:05', '10:13:05', [T('2C40', 9, 'down')], F)]), [['10:10:00', '10:11:05'], ['10:11:05', '10:13:05']]);
  check('held behind the train ahead: untouched', len([P('10:10:00', '10:10:50', [T('1N38', 7)], { ...F, closePending: true })]), [['10:10:00', '10:10:50']]);
  const e = engine([P('10:10:00', '10:10:50', [T('1N38', 7)], { ...F, closeMin: true })]); trustedUp(e);
  check('a barrier-down that moves with the clock takes its barrier-up along', served(e, '10:00:00')[0].openMin, true);
}

console.log('F. Made-up days');
{
  // uneven closures, trains in and out, the barrier moving when it likes; the same day with and without the numbers
  const r = random(7), rnd = n => Math.floor(r() * n);
  let late = 0, order = 0, estim = 0, realDiff = 0, early = 0, moved = 0, looks = 0, given = 0;
  for (let day = 0; day < 40; day++) {
    const mk = () => { let t = at('10:00:00') + rnd(60) * 1000; const l = [];
      for (let i = 0; i < 9; i++) { const n = (30 + rnd(200)) * 1000; l.push({ s: t, e: t + n, id: i + 1, k: rnd(2) === 0, dir: rnd(2) ? 'up' : 'down' }); t += n + rnd(150) * 1000; } return l; };
    const plan = mk(), list = () => plan.filter(c => c.e > NOW).map(c => ({ ...P('10:00:00', '10:00:00', [T(`1N${10 + c.id}`, c.id, c.dir)], { closeConfirmed: c.k }), start: iso(c.s), predictedStart: iso(c.s), end: iso(c.e) }));
    const a = engine([]), b = engine([], off); trustedUp(a); trustedUp(b);
    let down = false, flip = at('10:00:30') + rnd(90) * 1000; const seen = new Map();
    for (let t = at('10:00:00'); t < at('10:40:00'); t += 1000 + 1000 * rnd(3)) {
      NOW = t; a.timing.closurePeriods = list(); b.timing.closurePeriods = list();
      if (t >= flip) { down = !down; for (const e of [a, b]) { e.recordBarrierEvent(MID); e.recordBarrierEvent(down ? DN : UP); } flip = t + (20 + rnd(200)) * 1000; }
      const x = a._served(t), y = b._served(t), raw = JSON.stringify(list()); looks++;
      if (JSON.stringify(a.timing.closurePeriods) !== raw) estim++;
      const rx = x.filter(p => p.barrier === 'down'), ry = y.filter(p => p.barrier === 'down');
      if (JSON.stringify(rx.map(p => [p.end, p.trains.map(q => q.bfId)])) !== JSON.stringify(ry.map(p => [p.end, p.trains.map(q => q.bfId)])) || x.length !== y.length) realDiff++;
      const aw = x.filter(p => p.barrier === 'awaiting');
      aw.forEach((p, i) => { const s = RealDate.parse(p.predictedStart), e = RealDate.parse(p.end), o = y.filter(q => q.barrier === 'awaiting')[i], os = RealDate.parse(o.predictedStart);
        if (e <= s) late++; if (i && s < RealDate.parse(aw[i - 1].predictedStart)) order++; if (s < os) early++;
        if (s !== os) { given++; if (os > t) moved++; const k = `${p.trains[0].bfId}|${os}`; if (seen.has(k) && seen.get(k) !== s) moved++; seen.set(k, s); } });
    }
  }
  check(`the days do show new times (${looks} looks)`, given > 200, true);
  check('never opens before it closes', late, 0);
  check('always in the order of barrier-down', order, 0);
  check('never earlier than the estimate, never before it has run out, never two new times without a step', [early, moved], [0, 0]);
  check('the estimates\' closures are never changed', estim, 0);
  check('the closure the barrier is down for, and its barrier-up, are the same with and without the rules', realDiff, 0);
}

console.log('H. The signal not trusted');
{
  const F = { closeConfirmed: false }, page = (e, s) => { NOW = at(s); const a = e.getApiState(6); return a; };
  const rows = a => a.upcomingClosures.map(p => [hms(p.predictedStart), hms(p.end)]);
  const lost = (ps, ch) => { const e = engine(ps, ch); trustedUp(e); e.barrier.distrust('crossed while up', at('09:59:00')); return e; };
  const R = [P('10:10:00', '10:09:50', [T('1N38', 7)]), P('10:14:00', '10:16:30', [T('2C40', 9, 'down')], F)];
  check('a closure opening before it closes is shown 85 s (this is what fails on the first build)', rows(page(lost(R), '10:00:00')), [['10:10:00', '10:11:25'], ['10:14:00', '10:16:30']]);
  check('the page\'s next closure and its barrier-up time say the same', (a => [hms(a.nextClosure.end), hms(a.nextOpenTime), hms(a.nextCloseTime)])(page(lost(R), '10:00:00')), ['10:11:25', '10:11:25', '10:10:00']);
  check('too short before the trigger: 85 s; past the trigger: untouched', [rows(page(lost([P('10:10:00', '10:10:50', [T('1N38', 7)], F)]), '10:00:00')), rows(page(lost([P('10:10:00', '10:10:50', [T('1N38', 7)])]), '10:00:00'))], [[['10:10:00', '10:11:25']], [['10:10:00', '10:10:50']]]);
  check('one that has begun is left alone, and so is the barrier-up being counted to', (a => [rows(a), hms(a.nextOpenTime), a.state])(page(lost([P('10:00:00', '10:00:50', [T('1N38', 7)], F)]), '10:00:20')), [[['10:00:00', '10:00:50']], '10:00:50', 'CLOSED']);
  check('no new time when the one shown runs out: nothing says the barrier is up', rows(page(lost([P('10:00:00', '10:03:00', [T('1N38', 7)])]), '10:00:10')), [['10:00:00', '10:03:00']]);
  check('not past the next closure, also one beyond those the page asks for', (() => { NOW = at('10:00:00'); const e = lost([P('10:10:00', '10:10:50', [T('1N38', 7)], F), P('10:11:05', '10:13:05', [T('2C40', 9, 'down')], F)]); NOW = at('10:00:00'); return rows(e.getApiState(1)); })(), [['10:10:00', '10:11:05']]);
  check('the estimates\' own closures are never changed', (() => { const e = lost(R), raw = JSON.stringify(e.timing.closurePeriods); page(e, '10:00:00'); return JSON.stringify(e.timing.closurePeriods) === raw; })(), true);
  check('without the numbers: as before', rows(page(lost(R, off), '10:00:00')), [['10:10:00', '10:09:50'], ['10:14:00', '10:16:30']]);
}

console.log('I. Between two updates, and as the barrier drops');
{
  const F = { closeConfirmed: false }, M = { ...F, closeMin: true };
  // the page `age` seconds after an update (shared/predict.js slideMinimums): a time marked as moving on has moved with the clock
  // (a close held on its own account moves on with its open; one behind the train ahead only where it is marked)
  const after = (p, age) => { const h = p.closePending && !p.closeBehind; return [RealDate.parse(p.predictedStart) + (p.closeMin || h ? age * 1000 : 0), RealDate.parse(p.end) + (p.openMin || p.holdingOpen || h ? age * 1000 : 0)]; };
  const row = (list, age, i = 0) => { const e = engine(list); trustedUp(e); return after(served(e, '10:00:00')[i], age).map(hms); };
  check('its barrier-down moves on, the next closure\'s doesn\'t, 12 s apart: 25 s later it still opens after it closes', row([P('10:10:00', '10:09:50', [T('1N38', 7)], M), P('10:10:12', '10:13:00', [T('2C40', 9, 'down')], F)], 25), ['10:10:25', '10:10:37']);
  check('the same where the estimate already ends past the next closure\'s barrier-down', row([P('10:10:00', '10:10:20', [T('1N38', 7)], M), P('10:10:12', '10:13:00', [T('2C40', 9, 'down')], F)], 25), ['10:10:25', '10:10:45']);
  check('85 s or more, and one whose barrier-down stands still: not marked', [[P('10:10:00', '10:12:00', [T('1N38', 7)], M)], [P('10:10:00', '10:10:50', [T('1N38', 7)], F)]].map(l => { const e = engine(l); trustedUp(e); return !!served(e, '10:00:00')[0].openMin; }), [false, false]);
  const W = { ...F, closePending: true, closeBehind: true };
  check('waiting behind the train ahead and opening before it closes (the estimate ran backwards, and was moved on whole): 85 s', row([P('10:10:00', '10:09:37', [T('1N38', 7)], W)], 0), ['10:10:00', '10:11:25']);
  check('...the same held for a strike, and one held open', [row([P('10:10:00', '10:09:37', [T('1N38', 7)], { ...F, closePending: true })], 0), row([P('10:10:00', '10:09:37', [T('1N38', 7)], { ...F, holdingOpen: true })], 0)], [['10:10:00', '10:11:25'], ['10:10:00', '10:11:25']]);
  check('waiting, short but the right way round: still left alone', row([P('10:10:00', '10:10:20', [T('1N38', 7)], W)], 0), ['10:10:00', '10:10:20']);
  const drop = (list, s, looks = []) => { const e = engine(list); trustedUp(e); for (const l of looks) served(e, l); feed(e, MID, s); return served(e, s).filter(p => p.barrier === 'down').map(p => [hms(p.predictedStart), hms(p.end)])[0]; };
  check('drops with 7 s of a new time left that lies past the estimate\'s own barrier-up: DOWN at once', drop([P('10:00:00', '10:00:20', [T('1N38', 7)], F)], '10:00:18', ['09:59:50', '10:00:00']), ['10:00:18', '10:00:20']);
  check('drops with 8 s left of an estimate that opens before it closes: DOWN at once', drop([P('10:00:10', '10:00:05', [T('1N38', 7)], F)], '10:00:02'), ['10:00:02', '10:00:05']);
  check('any other countdown under 10 s still finishes first', drop([P('10:00:10', '10:02:30', [T('1N38', 7)], F)], '10:00:02'), ['10:00:10', '10:02:30']);

  // uneven lists of closures to come, some held, up to 30 s between updates, looked at every second; then the barrier drops
  const r = random(23), ri = (a, b) => Math.floor(a + r() * (b - a + 1)), T0 = at('10:00:00');
  let bad = 0, badDrop = 0, capped = 0, fin = 0, fixedNext = 0;
  const e = engine([]); trustedUp(e);
  for (let n = 0; n < 20000; n++) {
    let s = T0 + ri(-40, 200) * 1000; const l = [];
    for (let k = ri(1, 4); k--;) { const struck = r() < 0.3, moves = !struck && r() < 0.4, held = !struck && !moves && r() < 0.3, behind = held && r() < 0.6; l.push({ ...P('10:00:00', '10:00:00', [T(`1N${10 + k}`, n * 4 + k)], { closeConfirmed: struck, ...(moves ? { closeMin: true } : {}), ...(r() < 0.2 ? { openMin: true } : {}), ...(held ? { closePending: true } : {}), ...(behind ? { closeBehind: true } : {}), ...(r() < 0.05 ? { holdingOpen: true } : {}) }), start: iso(s), predictedStart: iso(s), end: iso(s + ri(-60, 200) * 1000) }); s += r() < 0.25 ? 0 : ri(1, 200) * 1000; }
    // the end of one held open is always ahead of now (timing.js _trainEndInfo)
    for (const p of l) if (p.holdingOpen) p.end = iso(Math.max(RealDate.parse(p.end), T0 + 60e3));
    NOW = T0; e.barrier.state = 'up'; e.real = null; e.timing.closurePeriods = l;
    const v = e._served(NOW), gap = ri(1, 30);
    v.forEach((p, i) => { if (p.closeMin && v[i + 1] && !v[i + 1].closeMin && RealDate.parse(v[i + 1].predictedStart) - RealDate.parse(p.predictedStart) < 30e3) fixedNext++;
      for (let a = 0; a <= gap; a++) { const [c, o] = after(p, a); if (o <= c) { bad++; break; } } });
    NOW = T0 + ri(0, 30) * 1000; for (let t = T0; t < NOW; t += 1000) e._served(t);
    const before = e._countdowns(NOW); e.barrier.state = 'down'; e._barrierDown(NOW, before); if (e.real.start > NOW) fin++;
    for (let a = 0; a < 15; a++) { const p = e._served(NOW + a * 1000).find(q => q.barrier === 'down'); if (p && !p.openUnknown && RealDate.parse(p.end) <= RealDate.parse(p.predictedStart)) { badDrop++; break; } }
  }
  check(`the lists do hold the hard cases (${fixedNext} moving up to a fixed one, ${fin} countdowns finishing)`, [fixedNext > 500, fin > 500], [true, true]);
  check('20,000 made-up lists, up to 30 s between updates: never opens before it closes', bad, 0);
  check('...nor when the barrier drops on any second', badDrop, 0);
}

console.log('G. The numbers');
{
  const bad = f => { const d = clone(DEF); f(d.liveBarrier); return liveBarrierProblems(d); };
  check('Yapton\'s own are fine', liveBarrierProblems(DEF), []);
  check('absent is fine: both rules off', [liveBarrierProblems(off(clone(DEF))), engine([], off).stillToCome], [[], null]);
  check('no addSecs: refused', bad(b => { delete b.whenTimePasses.addSecs; }).length, 1);
  check('a berth not on the approach: refused', bad(b => { b.whenTimePasses.afterStepSecs.up.ZZ99 = 10; }).length, 1);
  check('another crossing\'s direction: refused', bad(b => { b.whenTimePasses.afterStepSecs.east = { '0008': 10 }; }).length, 1);
  check('a wait of 0 s, a length of -1: refused', [bad(b => { b.whenTimePasses.afterStepSecs.up.BH74 = 0; }).length, bad(b => { b.shortestAheadSecs = -1; }).length], [1, 1]);
  const pld = cfg('portslade.json');
  check('Portslade has no real barrier in the feed, so none of it', [pld.liveBarrier, quiet(() => new BerthFirstEngine('portslade', clone(pld), cfg('portslade.routes.json'))).stillToCome], [undefined, null].map(x => x));
  const { holdsFile } = require('../tools/closure-sharing'), H = cfg('yapton.holds.json');
  const s = { n: 1, best: 0, chosen: 0, kept: 0, share: {} }, w = holdsFile({ opposite: s, same: s, beforeUp: s, overdue: s, days: 1 }, { opposite: 0, same: 'never', beforeUp: 0, overdue: 114 }, 'test', true, H);
  check('choosing which trains share again keeps them', [w.whenTimePasses, w.shortestAheadSecs], [H.whenTimePasses, H.shortestAheadSecs]);
  check('the definition carries what the holds file says', [DEF.liveBarrier.whenTimePasses, DEF.liveBarrier.shortestAheadSecs], [H.whenTimePasses, H.shortestAheadSecs]);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
