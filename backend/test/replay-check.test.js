'use strict';
// The replay check's own logic (Yapton ticket 10), without replaying a day (tools/replay/replay-day.js is proved on real
// days against ticket 07's harness instead; see the ticket):
//   A. Which days can be replayed: whole in the log copy's manifest for every source the replay reads, else refused with
//      why; a day whose logs stop early only with --allow-partial, cut where they stop; the day before must have berths.
//   B. Scoring a made-up day: barrier down / up shares from the per-second records and timelines, as the page shows them
//      (a time already past = "any moment now"); the launch checks against a reference: not worse -> PASS, worse by more
//      than one closure a day -> STOP.
// usage: node test/replay-check.test.js
const fs = require('fs'), os = require('os'), path = require('path');
const { checkDays } = require('../tools/replay-check');
const { barrierDown, barrierUp, launchChecks, page } = require('../tools/replay/score');

const { check, done } = require('./check');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-check-'));

console.log('A. Days');
{
  const M = path.join(tmp, 'logs', 'manifest'); fs.mkdirSync(M, { recursive: true });
  const ok = { status: 'complete', why: null };
  const man = (d, src, tt = ok) => fs.writeFileSync(path.join(M, `${d}.json`), JSON.stringify({ day: d, sources: src, timetable: tt }));
  const whole = { 'td-all': ok, barrier: ok, vstp: ok };
  man('2026-12-01', whole); man('2026-12-02', whole);
  man('2026-12-03', { ...whole, 'td-all': { status: 'partial', why: 'covers 00:00-22:03 London', last: Date.parse('2026-12-03T22:03:57Z') } });
  man('2026-12-04', { ...whole, barrier: { status: 'missing' } });
  man('2026-12-05', { barrier: ok, vstp: ok });                        // no national berth log
  man('2026-12-06', whole);                                            // the day before has none
  const r = checkDays(path.join(tmp, 'logs'), ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-06', '2026-12-09'], false);
  check('whole days kept', r.ok, ['2026-12-02']);
  check('the rest refused, each with why', r.refused.map(x => x.replace(/:.*/, '')), ['2026-12-03', '2026-12-04', '2026-12-06', '2026-12-09']);
  check('why: partial / missing / no warm-up / no manifest', [/covers 00:00-22:03/.test(r.refused[0]), /barrier missing/.test(r.refused[1]), /the day before/.test(r.refused[2]), /no manifest/.test(r.refused[3])], [true, true, true, true]);
  const p = checkDays(path.join(tmp, 'logs'), ['2026-12-03', '2026-12-04'], true);
  check('--allow-partial: a day whose logs stop early is cut where they stop; a missing source is still refused', [p.ok, p.stops, p.refused.length], [['2026-12-03'], { '2026-12-03': '22:03:57' }, 1]);
}

console.log('B. Scoring a made-up day');
{
  const day = '2026-12-01', s0 = Date.parse(day + 'T10:00:00Z') / 1000;   // GMT: London = UTC
  const arm = path.join(tmp, 'arm'); fs.mkdirSync(arm);
  const real = s => new Date(s * 1000).toISOString().slice(11, 19);
  // Two real closures: A down at s0+100 (page shows 40 s late, i.e. the barrier came down 40 s BEFORE the time shown,
  // for its last 60 s; earlier 0 s), B down at s0+400 (shown right). Rows [sec, band, closureErr, shownErr, realDown, ...].
  const d3 = [];
  for (let t = s0 + 100 - 120; t < s0 + 100; t++) { const ahead = s0 + 100 - t; d3.push([t, ahead < 60 ? '0-1m' : '1-2m', null, ahead < 60 ? 40 : 0, real(s0 + 100), 'A', null, null]); }
  for (let t = s0 + 400 - 120; t < s0 + 400; t++) { const ahead = s0 + 400 - t; d3.push([t, ahead < 60 ? '0-1m' : '1-2m', null, 0, real(s0 + 400), 'B', null, null]); }
  // A shown time already past: 5 s before B's barrier, the page shows a close 20 s ago (frozen) -> "any moment now" = 0
  d3.push([s0 + 395, '0-1m', null, -25, real(s0 + 400), 'B', null, null]);
  fs.writeFileSync(path.join(arm, `${day}.d3.json`), JSON.stringify(d3));
  // Barrier up: A up at s0+200, shown s0+215 throughout (still down? no: up 15 s BEFORE the time shown); B up at s0+500,
  // shown s0+500. Timeline rows [sec, status, nextClose, nextOpen, [[close, open, flags, trains]]].
  const tl = []; for (let t = s0; t < s0 + 600; t++) { const c = t < s0 + 200 ? [s0 + 100, s0 + 215, 0, '1A00u/cif'] : [s0 + 400, s0 + 500, 0, '1B00u/cif']; tl.push([t, 'OP', c[0], c[1], [c]]); }
  const day0 = { day, episodes: 2, eps: [[s0 + 100, s0 + 200, '1A00u@' + (s0 + 150)], [s0 + 400, s0 + 500, '1B00u@' + (s0 + 450)]], timeline: tl,
    missedTrains: [], missedEps: [], downWhileUpSecs: { early: 0, late: 0 }, notShownSecs: { start: 0, end: 0, notSoonEither: 0 }, soon: { n: 2, s90: 1 }, ship: { mismatch: 0 }, invTicks: 0, unavailMin: 0 };
  fs.writeFileSync(path.join(arm, `${day}.json`), JSON.stringify(day0));
  const A = [{ name: 'x', dir: arm }];
  const down = barrierDown(A, [day]);
  check('barrier down 0-1 min: early >30 s = A\'s last minute of 121 page-seconds; the past time read as now (-5 s, not -25)', down.bands['0-1m'].x.map(v => Math.round(v * 10) / 10), [49.6, 19.9, 0]);
  check('... 1-2 min: none early', down.bands['1-2m'].x, [0, 0, 0]);
  check('... scored on what the server carries (--no-clamp): the frozen past time counts -25', barrierDown(A, [day], { clamp: false }).bands['0-1m'].x.map(v => Math.round(v * 10) / 10), [49.6, 20, 0]);
  const up = barrierUp(A, [day]);
  check('barrier up 0-1 min: up >10 s early in A\'s 60 s (at its last second the page already shows B\'s), none still down', up.bands['0-1m'].x.map(v => Math.round(v * 10) / 10), [0, 9.9, 50]);
  const pg = { x: page(A[0], [day]) };
  check('full 90 s warning 1 of 2', pg.x.per.full90, 50);
  const ref = { crossing: 'ref', down: { early30: [50, 0] }, up: { down10: [0, 0] } };
  const G = launchChecks({ arm: A[0], down, up, pg, fw: { x: { soonTrains: 0, soonSecs: 0 } }, reference: ref });
  check('launch checks: integrity, every closure, false warnings measured, barrier down not worse, barrier up not worse',
    G.map(g => g.verdict), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
  check('one closure a day here is 50 points: 9.6 worse than a reference of 40 is within it', launchChecks({ arm: A[0], down, up, pg, fw: { x: { soonTrains: 0, soonSecs: 0 } }, reference: { ...ref, down: { early30: [40, 0] } } })[3].verdict, 'PASS');
  // 14: trains cancelled on the day. Its bar needs the days' cancellations; a day replayed without them is a FAIL, not a pass.
  const T0 = s0 * 1000, off = (o = {}) => ({ headcode: '2U53', uid: 'U1', direction: 'x', booked: T0 + 3600e3, cancelled: T0, reinstated: null, listedSecs: 0, crossed: null, ...o });
  const g14 = cancelled => { const dir = fs.mkdtempSync(path.join(tmp, 'c')); fs.writeFileSync(path.join(dir, `${day}.json`), JSON.stringify({ ...day0, cancelled }));
    const g = launchChecks({ arm: { name: 'x', dir }, days: [day], down, up, pg, fw: { x: { soonTrains: 0, soonSecs: 0 } }, reference: ref }).find(x => x.name.startsWith('14')); return [g.verdict, g.result]; };
  const logs = trains => ({ days: 3, messages: 9, trains });
  check('14: a cancelled train gone from the page: PASS', g14(logs([off()])), ['PASS', '1 cancelled before due, 0 still listed, 0 ran all the same']);
  check('14: one still listed for 30 min: FAIL, named', g14(logs([off({ listedSecs: 1800 })])), ['FAIL', '1 cancelled before due, 1 still listed (2026-12-01 2U53 due 11:00, 1800 s), 0 ran all the same']);
  check('14: gone within 5 s of the message: PASS', g14(logs([off({ listedSecs: 5 })]))[0], 'PASS');
  check('14: one that ran all the same is named', g14(logs([off({ crossed: T0 + 3700e3 })])), ['PASS', '1 cancelled before due, 0 still listed, 1 ran all the same (2026-12-01 2U53 due 11:00)']);
  check('14: trains changed to start beyond the crossing counted with them; one still listed: FAIL', [g14(logs([off(), off({ starts: true })])), g14(logs([off({ starts: true, listedSecs: 1800 })]))],
    [['PASS', '2 cancelled or starting beyond the crossing (1) before due, 0 still listed, 0 ran all the same'], ['FAIL', '1 cancelled or starting beyond the crossing (1) before due, 1 still listed (2026-12-01 2U53 due 11:00, 1800 s), 0 ran all the same']]);
  check('14: reinstated, or cancelled only once it was due: not counted', g14(logs([off({ reinstated: T0 + 60e3, listedSecs: 900 }), off({ cancelled: T0 + 3601e3, listedSecs: 900 })]))[1], '0 cancelled before due, 0 still listed, 0 ran all the same');
  check('14: no cancellations in the logs, or a day short of them: FAIL', [g14(null), g14({ days: 2, messages: 9, trains: [] }), g14({ days: 3, messages: 0, trains: [] })].map(x => x[0]), ['FAIL', 'FAIL', 'FAIL']);
  // The count behind it: a row is the cancelled train's only if it is that day's (Pevensey, 24 Nov 2026: 1U10, and the next day's from 18:08).
  const { stillListed } = require('../tools/replay/cancelled-rows');
  const c = { uid: 'G27028', direction: 'down', booked: Date.parse('2026-11-24T07:17:12Z') }, row = o => [{ uid: 'G27028', direction: 'down', ...o }];
  check('14: its own row counts, on a closure or in the forecast, late too', [row({ scheduledTime: '2026-11-24T07:17:00Z' }), row({ expectedCrossing: '2026-11-24T07:17:00Z', expectedClose: '2026-11-24T07:14:00Z' }), row({ scheduledTime: '2026-11-24T07:17:00Z', bestTime: '2026-11-24T09:40:00Z' })].map(x => stillListed(c, x)), [true, true, true]);
  check('14: the next day\'s train of the same timetable entry does not', [row({ scheduledTime: '2026-11-25T07:17:00Z' }), row({ expectedCrossing: '2026-11-25T07:17:00Z' })].map(x => stillListed(c, x)), [false, false]);
  check('14: both listed: counts; no time on the row: counts', [[...row({ scheduledTime: '2026-11-25T07:17:00Z' }), ...row({ scheduledTime: '2026-11-24T07:17:00Z' })], row({})].map(x => stillListed(c, x)), [true, true]);
  check('14: another train, or the same one the other way: does not', [[{ uid: 'G27030', direction: 'down', scheduledTime: '2026-11-24T07:17:00Z' }], row({ direction: 'up', scheduledTime: '2026-11-24T08:40:00Z' }), []].map(x => stillListed(c, x)), [false, false, false]);
  // 15: trains standing still on their way in. A page that still calls one "Not yet seen" fails; "Delayed" wrong too often goes to Rich.
  const g15 = standing => { const dir = fs.mkdtempSync(path.join(tmp, 's')); fs.writeFileSync(path.join(dir, `${day}.json`), JSON.stringify({ ...day0, standing }));
    const g = launchChecks({ arm: { name: 'x', dir }, days: [day], down, up, pg, fw: { x: { soonTrains: 0, soonSecs: 0 } }, reference: ref }).find(x => x.name.startsWith('15')); return [g.verdict, g.result]; };
  const st = o => ({ delayed: 0, kept: 0, notSeen: 0, delayedScored: 0, delayedRight: 0, keptScored: 0, keptRight: 0, ...o });
  check('15: "Delayed" right 92% of 10 min: PASS', g15(st({ delayed: 660, delayedScored: 600, delayedRight: 552, kept: 120, keptScored: 120, keptRight: 90 })),
    ['PASS', '"Not yet seen" 0 s; "Delayed" 11.0 min, the barrier 1 min or more late for 92.0% of it; kept their time 2.0 min, within 2 min for 75.0%']);
  check('15: right 60% of 10 min: to Rich', g15(st({ delayed: 600, delayedScored: 600, delayedRight: 360 }))[0], 'STOP: bring it to Rich');
  check('15: right 60% of 2 min: too little to judge', g15(st({ delayed: 120, delayedScored: 120, delayedRight: 72 })), ['PASS', '"Not yet seen" 0 s; "Delayed" 2.0 min, the barrier 1 min or more late for 60.0% of it (too little to judge); kept their time 0.0 min']);
  check('15: one second of "Not yet seen": FAIL; none standing: PASS; not recorded: FAIL', [g15(st({ notSeen: 1 })), g15(st()), g15(undefined)].map(x => x[0]), ['FAIL', 'PASS', 'FAIL']);
  check('14: no days given (an arm against an arm): not asked', G.some(x => x.name.startsWith('14')), false);
  // both closures early in their last minute: 100% vs a reference of 0
  const arm2 = path.join(tmp, 'arm2'); fs.mkdirSync(arm2); fs.copyFileSync(path.join(arm, `${day}.json`), path.join(arm2, `${day}.json`));
  fs.writeFileSync(path.join(arm2, `${day}.d3.json`), JSON.stringify(d3.map(r => r[1] === '0-1m' ? [...r.slice(0, 3), 40, ...r.slice(4)] : r)));
  const B2 = [{ name: 'x', dir: arm2 }], down2 = barrierDown(B2, [day]);
  const G2 = launchChecks({ arm: B2[0], down: down2, up, pg, fw: { x: { soonTrains: 0, soonSecs: 0 } }, reference: { ...ref, down: { early30: [0, 0] } } });
  check('worse than the reference by more than a closure a day: STOP, bring it to Rich', [down2.bands['0-1m'].x[0], G2[3].verdict], [100, 'STOP: bring it to Rich']);
}

fs.rmSync(tmp, { recursive: true, force: true });
done();
