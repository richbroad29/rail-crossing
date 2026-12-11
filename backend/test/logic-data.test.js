'use strict';
// tools/logic-data.js: closures from a decoded barrier log ("up" bit off .. "up" bit on), train types, current settings.
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const { closuresFromBarrier, closuresFromFile, barrierRise, typeOf, stationOf, currentLogic } = require('../tools/logic-data');
let pass = 0, fail = 0;
const check = (label, got, want) => { const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${g}\n          expected: ${w}`); fail++; } };

// A barrier log: one full closure, a phase from another crossing in between, then a closure cut off by the day's end.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logic-data-'));
const ev = (feedTime, phase, crossing = 'YN') => JSON.stringify({ feedTime, phase, crossing });
fs.writeFileSync(path.join(dir, 'barrier-2026-11-18.jsonl.gz'), zlib.gzipSync([
  ev('2026-11-18T10:00:00.000Z', 'LOWER_START'), ev('2026-11-18T10:00:17.000Z', 'CLOSED'),
  ev('2026-11-18T10:01:00.000Z', 'LOWER_START', 'XX'),
  ev('2026-11-18T10:02:00.000Z', 'RAISE_START'), ev('2026-11-18T10:02:06.000Z', 'OPEN'),
  ev('2026-11-18T23:59:50.000Z', 'LOWER_START')].join('\n')));
const cl = closuresFromBarrier(dir, 'YN', ['2026-11-18']);
check('one closure: lights on (up off) to fully up (up on); another crossing ignored; an unfinished one dropped',
  cl.map(c => [new Date(c.start).toISOString(), new Date(c.end).toISOString()]), [['2026-11-18T10:00:00.000Z', '2026-11-18T10:02:06.000Z']]);
check('...it keeps when the barrier started rising (RAISE_START): 6 s before fully up', cl.map(c => new Date(c.raise).toISOString()), ['2026-11-18T10:02:00.000Z']);
// The barrier's rise (Yapton ticket 07): the page says clear when the barrier STARTS rising (Rich, 4 Dec), the tool's
// barrier-up lags are measured to fully up, so the lags are written minus the crossing's measured rise.
const rc = s => ({ start: 0, end: s * 1000 + 100e3, raise: 100e3 });
check('rise: the median of fully up - starts rising, with p05 / p95 and how many; closures after the fit date and without a raise left out',
  barrierRise([rc(5), rc(6), rc(6), rc(7), rc(6), { start: 0, end: 200e3 }, { start: 5e12, end: 5e12 + 120e3, raise: 5e12 }], 4e12), { secs: 6, p05: 5, p95: 7, n: 5 });
check('rise: none known (a closures file without raise times): null, and nothing is converted', barrierRise([{ start: 0, end: 100e3 }]), null);
fs.writeFileSync(path.join(dir, 'c.jsonl'), [JSON.stringify({ start: '2026-11-18T10:00:00Z', end: '2026-11-18T10:02:06Z', raise: '2026-11-18T10:02:00Z' }), JSON.stringify({ start: '2026-11-18T11:00:00Z', end: '2026-11-18T11:02:06Z' })].join('\n'));
check('a closures file may carry the raise start too', closuresFromFile(path.join(dir, 'c.jsonl')).map(c => c.raise == null ? null : new Date(c.raise).toISOString()), ['2026-11-18T10:02:00.000Z', null]);
fs.rmSync(dir, { recursive: true, force: true });

const lk = (category, locs) => ({ sched: { category }, locs });
check('test train by headcode, linked or not', [typeOf('1Q64', lk('OO', []), 'BRHM'), typeOf('3S93', null, 'BRHM')], ['test', 'test']);
check('unlinked: empty stock and freight by headcode, passenger = none', [typeOf('5S94', null, 'BRHM'), typeOf('6O68', null, 'BRHM'), typeOf('2Z71', null, 'BRHM')], ['ecs', 'freight', 'none']);
check('linked passenger: stops at the station = stopping, passes = passing',
  [typeOf('1N05', lk('OO', [{ tiploc: 'BRHM', stop: true }]), 'BRHM'), typeOf('1C04', lk('OO', [{ tiploc: 'BRHM', stop: false }]), 'BRHM')], ['stopping', 'passing']);
check('linked empty stock by category', typeOf('2Y99', lk('EE', []), 'BRHM'), 'ecs');
check('station per direction: map, single, seed', [stationOf({ schedule: { tiploc_station: { up: 'BRHM', down: 'FORD' } } }, 'down'),
  stationOf({ schedule: { tiploc_station: 'PSLDAWH' } }, 'east'), stationOf({ schedule: { before: { up: ['BRHM'] } } }, 'up')], ['FORD', 'PSLDAWH', 'BRHM']);
const cur = currentLogic({ directions: { up: {}, down: {} }, td: { area: 'BM' }, timing: {
  closeTrigger: { up: { classes: { stopping: { berth: 'BH76', offsetSecs: 151 }, fast: { berth: 'BH76', offsetSecs: 43 } }, crossingLeadSecs: 102 } },
  openLagSecs: { up: { passenger: 22, freight: 36 } } } });
check('current settings: engine class fast shows as passing, berths area-qualified',
  cur.up, { close: { stopping: { berth: 'BM:BH76', offset: 151 }, passing: { berth: 'BM:BH76', offset: 43 } }, leadSecs: 102, openLagSecs: { passenger: 22, freight: 36 } });

// Content hash (ticket 20): the same tables and closures give the same hash; the same berths in another order don't.
const { contentHash } = require('../tools/logic-data');
const dd = { types: ['stopping'], dirs: [], berths: ['BM:BH76', 'BM:BH74'], headcodes: ['1N05'], tiplocs: ['BRHM'], codes: [], closures: [[1, 2, 1, [0, 0, 0, 5, 1, 0, -60, 1, -20], 0, 0, 0]] };
const swapped = { ...dd, berths: ['BM:BH74', 'BM:BH76'], closures: [[1, 2, 1, [0, 0, 0, 5, 1, 1, -60, 0, -20], 0, 0, 0]] };
check('content hash: stable for the same data, different when positions mean other berths',
  [contentHash(dd) === contentHash(JSON.parse(JSON.stringify(dd))), contentHash(dd) === contentHash(swapped), /^[0-9a-f]{64}$/.test(contentHash(dd))], [true, false, true]);

// The crossing's own berths (ticket 21). Up: a main route and a rare bay route (BH38); XX:0038 is the bay as the
// neighbouring area names it, so it is named BM:BH38 as the engine does. Down: one route, and trains first seen
// part-way in at BM:A034. The data file lists these first; each direction's onRoute is what the app times trains in.
const { routeBerths, onRouteOf } = require('../tools/logic-data');
const rr = { areas: ['BM', 'XX'], sameBerths: { list: [['BM:BH38', ['XX:0038']]] }, directions: {
  up: { clear: { area: 'BM', from: 'BH74', to: 'BH76' }, routes: [
    { berths: ['BM:H394', 'BM:BH20', 'BM:BH72', 'BM:BH74', 'BM:BH76'] }, { berths: ['XX:0038', 'BM:BH72', 'BM:BH74', 'BM:BH76'] }] },
  down: { clear: { area: 'BM', from: 'BH73', to: 'BH75' }, routes: [{ berths: ['BM:A036', 'BM:A034', 'BM:BH71', 'BM:BH73', 'BM:BH75'] }],
    startsPartWayIn: [{ berth: 'BM:A034' }] } } };
check('route berths: every route of every direction, as the engine names them, each once',
  routeBerths(rr), ['BM:H394', 'BM:BH20', 'BM:BH72', 'BM:BH74', 'BM:BH76', 'BM:BH38', 'BM:A036', 'BM:A034', 'BM:BH71', 'BM:BH73', 'BM:BH75']);
const tbl = ['BM:BH76', 'BM:BH38', 'BM:RL32', 'BM:BH20', 'BM:H394', 'BM:BH74', 'BM:A034'];
check('on the routes, berths from the clear step: the bay yes, a berth off every route no, the crossing itself no',
  [onRouteOf(rr, 'up', tbl), onRouteOf(rr, 'down', tbl)], [{ 'BM:BH38': 2, 'BM:BH20': 2, 'BM:H394': 3, 'BM:BH74': 0 }, { 'BM:A034': 2 }]);

// tools/logic-splits.js: the suggestion rule inside a group, and the score of a prediction.
const { suggest, score } = require('../tools/logic-splits');
const rowsS = Array.from({ length: 40 }, (_, i) => ({ x: new Map([[7, 100 + (i % 10)], [9, 30 + (i % 5)]]) }));
check('suggest: the berth struck >= 60 s before in 95% (7), at its median; a late berth (9) is not eligible', suggest(rowsS), { b: 7, offset: 105, iqr: 5 });
check('score: misses, early share, full 90 s warning, cover', score([{ x: new Map([[7, 100]]) }, { x: new Map([[7, 120]]) }, { x: new Map([[9, 50]]) }], () => ({ b: 7, offset: 110 })),
  { n: 3, covered: 2 / 3, meanAbs: 10, full: 1 / 3, early: 0.5 });

// Ticket 16: the last station called at before the crossing, and the timing points either side (Barnham | crossing |
// Ford, with a passing point booked before Barnham and a call after Ford).
{ const { timetablePoints } = require('../tools/logic-data');
  const S = Date.parse('2026-11-18T10:00:00Z'), at = (secs, tiploc, stop) => ({ tiploc, ms: S + secs * 1000, stop });
  const lk = { xMs: S + 135e3, locs: [at(-600, 'ANGMRNG', true), at(-60, 'JUNCTN', false), at(0, 'BRHM', true), { tiploc: 'NOTIME', ms: null, stop: false }, at(270, 'FORD', true), at(600, 'ARUNDEL', true)] };
  check('timetable points: last call Barnham (not the passing point), Barnham before the crossing, Ford after', timetablePoints(lk, S),
    { lastCall: 'BRHM', lastCallSecs: 0, before: 'BRHM', beforeSecs: 0, after: 'FORD', afterSecs: 270 });
  const pass_ = { xMs: S + 135e3, locs: [at(-600, 'ANGMRNG', true), at(0, 'BRHM', false), at(270, 'FORD', false)] };
  check('...a train passing both: last call earlier (Angmering), timing points still Barnham and Ford', timetablePoints(pass_, S),
    { lastCall: 'ANGMRNG', lastCallSecs: -600, before: 'BRHM', beforeSecs: 0, after: 'FORD', afterSecs: 270 });
  check('...nothing booked before the crossing: all null', timetablePoints({ xMs: S, locs: [at(60, 'FORD', true)] }, S),
    { lastCall: null, lastCallSecs: null, before: null, beforeSecs: null, after: 'FORD', afterSecs: 60 }); }

console.log();
if (fail) { console.error(`${fail} FAILED, ${pass} passed`); process.exit(1); } else console.log(`All ${pass} tests passed.`);
