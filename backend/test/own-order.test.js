'use strict';
// A train the crossing sees more than once follows its own timetable in order (engine fix inOrder; src/berth-first/own-order.js).
// Made-up runs, worked by hand; real trains: test/own-order-real.test.js.
// usage: node test/own-order.test.js
const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
const Timing = quiet(() => require('../src/berth-first/timing'));
const { OwnOrder } = require('../src/berth-first/own-order');
const { linkEntries, entryKey } = require('../src/berth-first/link');
const def = JSON.parse(JSON.stringify(require('../config/crossings/yapton.json')));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const DAY = '2026-11-24', at = hm => { const [h, m] = hm.split(':').map(Number); return RealDate.parse(`${DAY}T00:00:00Z`) + (h * 60 + m) * 60e3; };
const hm = ms => (ms == null ? null : new RealDate(ms).toISOString().slice(11, 16));
const leg = (hc, uid, dir, t, day = DAY) => ({ headcode: hc, uid, direction: dir, estimatedCrossingMins: (at(t) - at('00:00')) / 60e3, serviceDate: day, trainType: 'ecs' });
// A timing with this timetable; cross(entry or null, hc, dir, time): the train crossed, linked to that entry (or to none)
function world(list) {
  const T = quiet(() => new Timing('yapton', def)); T._recompute = () => {};
  T.scheduleTrains = list;
  const O = new OwnOrder(T); let id = 0;
  const cross = (e, hc, dir, t) => { id++; O.tick(new Map(e ? [[e, { id, kind: 'cif' }]] : []), id, dir, hc, at(t)); T._noteCrossingMade(hc, dir, at(t)); };
  // which entry a train coming in on `dir`, expected to cross at `t`, is matched to at `now`
  const match = (hc, dir, t, now, extra = {}) => {
    NOW = at(now); const d = new Date(NOW);
    const L = linkEntries([{ id: 99, headcode: hc, headcodes: [hc], dir, state: 'approaching', expectedMs: at(t), ...extra }], [], T.scheduleTrains,
      { order: { rule: (e, w) => O.rule(e, w, d), twin: () => null } });
    const [e] = [...L.keys()]; return e ? `${e.uid} ${hm(at('00:00') + e.estimatedCrossingMins * 60e3)}` : null;
  };
  const left = (hc, dir, now) => { NOW = at(now); return O.nothingLeft({ headcode: hc, dir }, new Date(NOW)); };
  const next = (e, now) => { NOW = at(now); const r = O.rule(e, e.direction, new Date(NOW)); return r === null ? 'no' : r ? hm(r.at) : 'usual'; };
  return { T, O, cross, match, left, next };
}

// 3S93 as booked: down 13:32, back up 16:00. It runs early: down 12:18.
{
  const list = [leg('3S93', 'G1', 'down', '13:32'), leg('3S93', 'G1', 'up', '16:00')], w = world(list);
  check('before it has crossed, its first crossing goes by the usual rules', [w.next(list[0], '12:00'), w.next(list[1], '12:00')], ['usual', 'usual']);
  w.cross(list[0], '3S93', 'down', '12:18');
  check('down 74 min early: that one is used, and the way back is expected 74 min early too', [w.next(list[0], '12:20'), w.next(list[1], '12:20')], ['no', '14:46']);
  check('seen on the down approach again at 12:51: not matched to the crossing it has made', w.match('3S93', 'down', '13:04', '12:51'), null);
  check('...and with nothing left that way it is not counted down', w.left('3S93', 'down', '12:51'), true);
  check('coming back up 95 min before its booked time: matched to its way back', w.match('3S93', 'up', '14:25', '14:10'), 'G1 16:00');
  w.cross(list[1], '3S93', 'up', '14:25');
  check('both made: nothing left either way', [w.left('3S93', 'up', '15:30'), w.left('3S93', 'down', '15:30'), w.match('3S93', 'up', '15:58', '15:45')], [true, true, null]);
}
// A shuttle, four crossings 20 min apart, running 40 min late: nearest in time is the wrong one every time.
{
  const L = [['down', '10:00'], ['up', '10:20'], ['down', '10:40'], ['up', '11:00']].map(([d, t]) => leg('2Q53', 'Q1', d, t)), w = world(L);
  w.cross(L[0], '2Q53', 'down', '10:40');
  check('late shuttle: its next up crossing is the first one on the list, not the nearest in time', w.match('2Q53', 'up', '11:00', '10:50'), 'Q1 10:20');
  w.cross(L[1], '2Q53', 'up', '11:00');
  check('...then the second down', w.match('2Q53', 'down', '11:20', '11:05'), 'Q1 10:40');
  w.cross(L[2], '2Q53', 'down', '11:20');
  check('...then the last up, still not "nothing left"', [w.match('2Q53', 'up', '11:40', '11:30'), w.left('2Q53', 'up', '11:30')], ['Q1 11:00', false]);
  w.cross(L[3], '2Q53', 'up', '11:40');
  check('...and then nothing', [w.match('2Q53', 'down', '11:55', '11:50'), w.left('2Q53', 'down', '11:50')], [null, true]);
}
// A crossing the feed lost: down made, the up one never recorded, and it is coming down again.
{
  const L = [['down', '10:00'], ['up', '10:20'], ['down', '10:40'], ['up', '11:00']].map(([d, t]) => leg('2Q53', 'Q1', d, t)), w = world(L);
  w.cross(L[0], '2Q53', 'down', '10:00');
  check('a lost crossing does not block the list: the next one that way is matched by the usual rules', w.match('2Q53', 'down', '10:41', '10:35'), 'Q1 10:40');
  w.cross(L[2], '2Q53', 'down', '10:41');
  check('...and the missed one is passed over for good', [w.next(L[1], '10:45'), w.next(L[3], '10:45')], ['no', '11:00']);
}
// Running late: the time is made up while it stands, but it can't be back before it has turned round.
{
  const L = [leg('3S93', 'G1', 'down', '10:00'), leg('3S93', 'G1', 'up', '14:00')], w = world(L); w.cross(L[0], '3S93', 'down', '10:30');
  check('30 min late with 4 hours in hand: back at its booked time', w.next(L[1], '10:35'), '14:00');
  const M = [leg('2Q53', 'Q1', 'down', '10:00'), leg('2Q53', 'Q1', 'up', '10:20')], x = world(M); x.cross(M[0], '2Q53', 'down', '10:40');
  check('40 min late with 20 in hand: 15 min after it crossed', x.next(M[1], '10:45'), '10:55');
}
// Two different trains with one number: 1S70 at 01:00 and another at 07:56.
{
  const a = leg('1S70', 'A1', 'down', '01:00'), b = leg('1S70', 'B1', 'down', '07:56'), w = world([a, b]);
  w.cross(a, '1S70', 'down', '01:02');
  check('another train of the same number keeps its own entry', [w.next(b, '07:30'), w.match('1S70', 'down', '08:17', '07:50'), w.left('1S70', 'down', '07:50')], ['usual', 'B1 07:56', false]);
}
// The night of 21 Nov: one train, two timetables a few minutes apart (3S97: G25585, and 35538 at short notice).
{
  const L = [leg('3S97', 'G2', 'down', '21:47'), leg('3S97', 'V2', 'down', '21:59'), leg('3S97', 'G2', 'up', '22:10'), leg('3S97', 'V2', 'up', '22:18'), leg('3S97', 'V2', 'down', '23:00')], w = world(L);
  w.cross(L[0], '3S97', 'down', '21:47'); w.cross(L[2], '3S97', 'up', '22:10');
  check('the crossing only the second timetable has is still matched', w.match('3S97', 'down', '22:58', '22:40'), 'V2 23:00');
  w.cross(L[4], '3S97', 'down', '22:58');
  check('...and once made, the second timetable\'s earlier ones are over', [w.match('3S97', 'down', '23:20', '23:10'), w.left('3S97', 'down', '23:10')], [null, true]);
}
// A train that crossed without being matched to anything: paired in booked order, as without the fix.
{
  const L = [leg('3S93', 'G1', 'down', '13:32'), leg('3S93', 'G1', 'up', '16:00')], w = world(L);
  w.cross(null, '3S93', 'down', '12:18');
  check('an unmatched crossing takes the first entry in booked order', [w.next(L[0], '12:20'), w.next(L[1], '12:20')], ['no', '14:46']);
}
// Yesterday's train of the number, its timetable no longer loaded, never uses up today's.
{
  const y = leg('6V01', 'F1', 'down', '01:30', '2026-11-23'), t = leg('6V01', 'F1', 'down', '01:30'), w = world([y, t]);
  w.cross(y, '6V01', 'down', '00:10');                         // yesterday's, 22 h 40 min late
  w.T.scheduleTrains = [t];
  check("yesterday's late train does not use up today's entry", [w.next(t, '01:00'), w.match('6V01', 'down', '01:31', '01:10')], ['usual', 'F1 01:30']);
  const never = world([leg('9Z99', 'N1', 'down', '05:00')]);
  check('a number that has not crossed is never "nothing left"', never.left('9Z99', 'up', '05:00'), false);
}
// A train with nothing left on its list says nothing about trains the timetable doesn't know (unlinked.js, type share).
{
  const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine')), routes = require('../config/crossings/yapton.routes.json');
  const rec = done => { const e = quiet(() => new BerthFirstEngine('yapton', { ...def, engineFixes: ['inOrder'] }, routes)), out = []; e.runLog = r => out.push(r);
    e.view = [{ id: 7, dir: 'up', state: 'possible', berth: 'BM:H392', headcode: '2Y13', label: '2Y13', entry: { enteredAt: at('09:05') }, ...(done ? { done } : {}) }];
    e._noteRuns(at('09:05')); e.view = []; e.flushRuns(at('10:05'), true); return [out[0].off, e.history.share.size]; };
  check('its run is left out of the share; any other unmatched train counts', [rec(true), rec(false)], [[true, 0], [false, 2]]);
}
// On other work hours before its next crossing: not on its way yet.
{
  const L = [leg('3S93', 'G1', 'up', '07:31'), leg('3S93', 'G1', 'down', '13:20')], w = world(L); w.cross(L[0], '3S93', 'up', '07:50');
  check('in a far-out berth 4 h before its next crossing: not matched to it; an hour before: matched', [w.match('3S93', 'down', '09:18', '08:33'), w.match('3S93', 'down', '12:18', '11:44')], [null, 'G1 13:20']);
}
// The engine: a train that has crossed one way and comes that way again under the number it kept.
{
  const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine')), routes = require('../config/crossings/yapton.routes.json');
  const eng = fixes => quiet(() => new BerthFirstEngine('yapton', { ...def, engineFixes: fixes }, routes));
  const same = { headcode: '2Q53', labels: ['2Q53'], labelAt: [1000], crossedAt: { down: 5000 }, path: [] }, renamed = { ...same, headcode: '2S81', labels: ['1S62', '2S81'], labelAt: [1000, 9000] };
  check('with the fix it can be matched by the number it kept, and a renamed one only by its new number', [eng(['inOrder'])._linkNames(same, 'down'), eng(['inOrder'])._linkNames(renamed, 'down')], [['2Q53'], ['2S81']]);
  check('...without it, not by the number it crossed under, as before', [eng(undefined)._linkNames(same, 'down'), eng(undefined)._linkNames(renamed, 'down')], [[], ['2S81']]);
}
// Off unless asked for.
{
  const L = [leg('3S93', 'G1', 'down', '13:32'), leg('3S93', 'G1', 'up', '16:00')], T = quiet(() => new Timing('yapton', def)); T.scheduleTrains = L;
  T._noteCrossingMade('3S93', 'down', at('12:18')); NOW = at('12:51');
  const got = linkEntries([{ id: 1, headcode: '3S93', headcodes: ['3S93'], dir: 'down', state: 'approaching', expectedMs: at('13:04') }], [], L, {});
  check('without the fix the engine is as it was: matched to the crossing it has made', got.has(L[0]), true);
  const { loadCrossings } = require('../src/crossing-definitions'), live = loadCrossings();
  check('no crossing has it yet', Object.keys(live).filter(id => (live[id].engineFixes || []).includes('inOrder')), []);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
