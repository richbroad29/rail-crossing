'use strict';
// Server push (src/push.js; Rich 3-4 Dec 2026): what the page is sent, and when.
//   A. pageView: only what the page reads (no fields it never reads), absent = null = false; the forecast trains (Yapton
//      ticket 25, part 6): the earliest 6 by barrier-down time, only what the page reads, and how many there are.
//   B. diff: nothing the page reads changed -> nothing sent; a time that moves on with the clock (a minimum, a held
//      bound) is a change only when its distance from "now" changes; a changed closure goes as its changed fields, or
//      whole when its trains changed; trains that moved berth; the count; the outage; the forecast trains, whole, when
//      any of them changed (a passed forecast moving on with the clock is not a change).
//   C. CrossingStream: a snapshot on connect, a change the moment it happens (the engine's onChange), a heartbeat
//      after 10 s of nothing, a snapshot every 60 s; the pages already watching catch up before a newcomer's snapshot;
//      the last page leaving stops the engine telling it; a page too far behind is dropped.
//   E. PageRecorder (live-crossings ticket 03): the record writes exactly the page's change messages, a snapshot at the
//      start and every 15 min, the API state on change; the hub records berth-first crossings, with no page watching.
// The page's side (shared/stream.js) is tested on main (crossing-audit/scripts/stream-test.js), and the two together
// over replayed days by ~/rc-data/yapton/yrep-push4.js.
// usage: node test/push.test.js
const { pageView, diff: rawDiff, bringUp, CrossingStream, PushHub } = require('../src/push');
// As CrossingStream.check does: what the pages hold (a) brought up to b's recompute, then compared. A view without
// computedAt (the classic engine) counts as computed at `now`.
const diff = (a, b, now) => { if (a.ref == null) a.ref = now; if (b.ref == null) b.ref = now; return rawDiff(bringUp(a, b.ref), b); };

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const T0 = Date.parse('2026-11-12T10:00:00Z');
const iso = ms => new Date(ms).toISOString();
const train = (hc, extra) => ({ headcode: hc, direction: 'up', origin: 'Barnham', destination: 'Brighton', trainType: 'passenger',
  bestTime: iso(T0 + 120e3), source: 'cif', etaText: 'Live (berths)', tdSeen: true, isUncertain: false, bfId: 7, confidence: 'medium', ...extra });
const closure = (s, e, extra, trains) => ({ start: iso(T0 + s * 1000), predictedStart: iso(T0 + s * 1000), end: iso(T0 + e * 1000),
  closeConfirmed: false, closePending: false, holdingOpen: false, durationMins: 2, reason: 'x', trains: trains || [train('1N19')], ...extra });
const api = (closures, extra) => ({ crossingId: 'yapton', name: 'Yapton', state: 'OPEN', upcomingClosures: closures, closureCount: closures.length,
  computedAt: T0, lastRefresh: iso(T0), berthFirst: { forecast: [{ big: 'x'.repeat(500) }], trains: [{ id: 3, label: '1N19', headcode: '1N19', direction: 'up', state: 'approaching', berth: 'BH76', expected: iso(T0 + 99e3), linked: true }] }, ...extra });
// The same crossing `secs` later, as the engine would serve it: each time that moves on with the clock moved on.
const later = (a, secs, f) => { const b = JSON.parse(JSON.stringify(a)); b.computedAt = a.computedAt + secs * 1000; (f || (() => {}))(b); return b; };
const mv = (x, secs) => iso(Date.parse(x) + secs * 1000);

console.log('A. pageView');
{
  const v = pageView(api([closure(60, 180, { barrier: 'awaiting', closeMin: true })]));
  check('closure: only what the page reads; false and null left out', Object.keys(v.closures[0]), ['start', 'predictedStart', 'end', 'barrier', 'closeMin', 'trains']);
  check('train: only what the page reads', Object.keys(v.closures[0].trains[0]), ['headcode', 'direction', 'origin', 'destination', 'trainType', 'bestTime', 'etaText', 'source', 'tdSeen']);
  check('positions: id, label, direction, berth, state', v.positions, [{ id: 3, label: '1N19', direction: 'up', berth: 'BH76', state: 'approaching' }]);
  check('a forecast row with no barrier-down time left out, the count, computedAt', [JSON.stringify(v).includes('xxxx'), v.forecast, v.forecastCount, v.closureCount, v.ref], [false, [], 0, 1, T0]);
  check('at most 6 closures', pageView(api(Array.from({ length: 9 }, (_, i) => closure(60 + i * 300, 180 + i * 300)))).closures.length, 6);
}

// The forecast trains, as the engine lists them (engine.js _forecastRow): 4 Dec, 1N16 off Darwin's board at Ford (booked
// 09:21, Darwin 09:31 at 09:05; real barrier down 09:30:54), 1C13 off the timetable.
const fc = (hc, close, extra) => ({ headcode: hc, uid: 'C' + hc, direction: 'down', source: 'cif', expectedCrossing: close ? iso(Date.parse(close) + 60e3) : null,
  expectedClose: close, state: 'forecast', origin: 'London Victoria', destination: 'Bognor Regis', trainType: 'passenger', group: 'stopping B',
  groupHow: 'most', timeFrom: 'board', boardStation: 'FORD', boardDeparture: '2026-12-04T09:31:00.000Z', boardKind: 'forecast', ...extra });
const F0 = Date.parse('2026-12-04T09:05:00Z');
const fapi = (rows, extra) => api([], { computedAt: F0, closureCount: 0, berthFirst: { forecast: rows, trains: [] }, ...extra });
{
  const v = pageView(fapi([fc('1C13', '2026-12-04T09:48:10.000Z', { direction: 'up', timeFrom: 'timetable', origin: 'Bognor Regis', destination: 'London Victoria' }),
    fc('1N16', '2026-12-04T09:30:40.000Z'), fc('6Y84', null), fc('2Y81', '2026-12-04T09:41:00.000Z', { state: 'notYetSeen', closeMin: true, trainType: 'freight', runsAsRequired: true, recentRunRate: 0.4 })]));
  check('forecast trains: earliest first, no time left out, only what the page reads', v.forecast, [
    { direction: 'down', origin: 'London Victoria', destination: 'Bognor Regis', trainType: 'passenger', expectedClose: '2026-12-04T09:30:40.000Z', state: 'forecast' },
    { direction: 'down', origin: 'London Victoria', destination: 'Bognor Regis', trainType: 'freight', runsAsRequired: true, recentRunRate: 0.4,
      expectedClose: '2026-12-04T09:41:00.000Z', state: 'notYetSeen', closeMin: true },
    { direction: 'up', origin: 'Bognor Regis', destination: 'London Victoria', trainType: 'passenger', expectedClose: '2026-12-04T09:48:10.000Z', state: 'forecast' }]);
  check('...and how many there are', v.forecastCount, 3);
  const many = pageView(fapi(Array.from({ length: 9 }, (_, i) => fc('1N' + (20 + i), iso(F0 + (9 - i) * 300e3)))));
  check('at most 6 forecast trains, the earliest, with the count', [many.forecast.length, many.forecast[0].expectedClose, many.forecastCount], [6, iso(F0 + 300e3), 9]);
  const capped = fapi([fc('1N16', '2026-12-04T09:30:40.000Z')]); capped.berthFirst.forecastCount = 270;
  check('...the engine\'s count when it sent fewer than it has (getApiState(6))', pageView(capped).forecastCount, 270);
}

console.log('B. diff');
{
  const a = pageView(api([closure(60, 180)]));
  check('nothing changed: nothing sent', diff(a, pageView(api([closure(60, 180)])), T0 + 1000), null);
  // Recomputed 5 s later: a minimum close and open are "now + X" with the same X.
  const mins = api([closure(60, 180, { closeMin: true, openMin: true })]);
  check('a minimum that moved on with the clock: nothing sent', diff(pageView(mins), pageView(later(mins, 5, b => {
    const c = b.upcomingClosures[0]; c.predictedStart = mv(c.predictedStart, 5); c.end = mv(c.end, 5); })), T0 + 5000), null);
  check('...but it moved on 3 s more than the clock: its close is sent', diff(pageView(mins), pageView(later(mins, 5, b => {
    const c = b.upcomingClosures[0]; c.predictedStart = mv(c.predictedStart, 8); c.end = mv(c.end, 5); })), T0 + 5000),
    { c: [{ i: 0, predictedStart: mv(mins.upcomingClosures[0].predictedStart, 8) }] });
  // The gate held at now + offset (an unstruck trigger berth): the confirmed start moves on with the clock.
  const gate = api([closure(60, 180, { startMin: true })]);
  check('a confirmed start held at now + offset, moved on with the clock: nothing sent', diff(pageView(gate), pageView(later(gate, 7, b => {
    b.upcomingClosures[0].start = mv(b.upcomingClosures[0].start, 7); })), T0 + 7000), null);
  check('...an ordinary confirmed start moving the same: sent', diff(a, pageView(later(api([closure(60, 180)]), 7, b => {
    b.upcomingClosures[0].start = mv(b.upcomingClosures[0].start, 7); })), T0 + 7000), { c: [{ i: 0, start: iso(T0 + 67e3) }] });
  const held = api([closure(60, 180, { closePending: true }), closure(400, 500, { holdingOpen: true, closeConfirmed: true })]);
  check('held bounds that moved on with the clock: nothing sent', diff(pageView(held), pageView(later(held, 4, b => {
    b.upcomingClosures[0].predictedStart = mv(b.upcomingClosures[0].predictedStart, 4); b.upcomingClosures[1].end = mv(b.upcomingClosures[1].end, 4); })), T0 + 4000), null);
  // Why it is held and since when (tickets 06 + 11, 07): the page's words for a held close.
  const why = api([closure(60, 180, { closePending: true, closePendingReason: 'queued', closePendingSince: iso(T0 - 5000) })]);
  check('a close becomes held behind the train ahead: the flag, why and since', diff(a, pageView(why), T0), { c: [{ i: 0, closePending: true, closePendingReason: 'queued', closePendingSince: iso(T0 - 5000) }] });
  check('...released: all three cleared', diff(pageView(why), a, T0), { c: [{ i: 0, closePending: null, closePendingReason: null, closePendingSince: null }] });
  check('an estimate (not a minimum) moved 1 s: only that time', diff(a, pageView(api([closure(61, 180)].map(c => ({ ...c, start: iso(T0 + 60e3) })))), T0 + 1000),
    { c: [{ i: 0, predictedStart: iso(T0 + 61e3) }] });
  check('a flag set: only the flag', diff(a, pageView(api([closure(60, 180, { closeConfirmed: true })])), T0), { c: [{ i: 0, closeConfirmed: true }] });
  check('a flag cleared: null', diff(pageView(api([closure(60, 180, { barrier: 'awaiting' })])), a, T0), { c: [{ i: 0, barrier: null }] });
  const two = pageView(api([closure(60, 180, {}, [train('1N19'), train('1C16', { direction: 'down' })])]));
  check('a train joined: the whole closure', diff(a, two, T0), { c: [{ i: 0, ...two.closures[0] }] });
  check('only a train\'s own time moved (the page shows none): nothing sent', diff(a, pageView(api([closure(60, 180, {}, [train('1N19', { bestTime: iso(T0 + 140e3) })])])), T0), null);
  const b2 = pageView(api([closure(60, 180), closure(600, 700)]));
  check('a closure added: n and the closure, and the count', diff(a, b2, T0), { count: 2, n: 2, c: [{ i: 1, ...b2.closures[1] }] });
  check('a closure gone: n and the count', diff(b2, a, T0), { count: 1, n: 1 });
  const unknown = api([closure(0, 30, { barrier: 'down', openUnknown: true })], { computedAt: undefined });
  check('down with no open time: its end moving is not a change', diff(pageView(unknown), pageView(later(unknown, 1, b => { b.upcomingClosures[0].end = mv(b.upcomingClosures[0].end, 1); })), T0 + 1000), null);
  const moved = api([closure(60, 180)]); moved.berthFirst.trains[0].berth = 'BH74';
  check('a train moved berth: that train', diff(a, pageView(moved), T0), { p: [{ id: 3, label: '1N19', direction: 'up', berth: 'BH74', state: 'approaching' }] });
  const gone = api([closure(60, 180)]); gone.berthFirst.trains = [];
  check('a train gone from the area: its id', diff(a, pageView(gone), T0), { gone: [3] });
  const out = pageView(api([], { unavailable: { reason: 'feed', since: iso(T0), message: 'm', areas: ['BM'] }, closureCount: 0 }));
  check('the feed out: the outage, the count, n', diff(a, out, T0), { unavailable: { reason: 'feed', since: iso(T0), message: 'm' }, count: 0, n: 0 });
  // forecast trains
  const f1 = fapi([fc('1N16', '2026-12-04T09:30:40.000Z'), fc('1C13', '2026-12-04T09:48:10.000Z', { direction: 'up' })]);
  check('forecast trains unchanged: nothing sent', diff(pageView(f1), pageView(later(f1, 5)), F0 + 5000), null);
  check('...a field the page doesn\'t read changed (Darwin\'s departure, its group): nothing sent', diff(pageView(f1), pageView(later(f1, 5, b => {
    b.berthFirst.forecast[0].boardDeparture = '2026-12-04T09:31:30.000Z'; b.berthFirst.forecast[0].group = 'stopping A'; })), F0 + 5000), null);
  // a train standing on its way in (live-crossings ticket 20): its number and where it is, only on its own row; sent when that changes
  const s1 = fapi([fc('1N16', '2026-12-04T09:06:00.000Z', { state: 'notYetSeen', standing: true, runSecs: 300, ahead: ['1C13'] }), fc('2Y81', '2026-12-04T09:06:30.000Z', { state: 'notYetSeen', runSecs: 90 })]);
  check('a standing train: its number and where it is; a train not seen: how soon it could come, no number', pageView(s1).forecast.map(f => [f.headcode, f.standing, f.runSecs, f.ahead]), [['1N16', true, 300, ['1C13']], [undefined, undefined, 90, undefined]]);
  check('...unchanged: nothing sent', diff(pageView(s1), pageView(later(s1, 5)), F0 + 5000), null);
  for (const [what, m] of [['it moves up', f => { f.runSecs = 200; }], ['the train ahead goes', f => { f.ahead = undefined; }], ['it moves on', f => { f.standing = undefined; }]]) {
    const d = diff(pageView(s1), pageView(later(s1, 5, b => m(b.berthFirst.forecast[0]))), F0 + 5000);
    check(`...${what}: the rows sent`, !!(d && d.forecast), true);
  }
  const f2 = later(f1, 10, b => { b.berthFirst.forecast[0].expectedClose = '2026-12-04T09:31:10.000Z'; });
  check('Darwin moved 1N16 on 30 s: the forecast trains, whole', diff(pageView(f1), pageView(f2), F0 + 10000), { forecast: pageView(f2).forecast });
  const f3 = later(f1, 10, b => { b.berthFirst.forecast.push(fc('1B33', '2026-12-04T10:02:00.000Z')); });
  check('a forecast train added: the list and the count', diff(pageView(f1), pageView(f3), F0 + 10000), { forecast: pageView(f3).forecast, fcount: 3 });
  // A passed forecast departure with no actual moves on with the clock (forecast.js: closeMin): a minimum, as a closure's.
  const fm = fapi([fc('1N16', '2026-12-04T09:32:20.000Z', { closeMin: true, state: 'notYetSeen' })], { computedAt: Date.parse('2026-12-04T09:31:00Z') });
  check('a passed forecast moved on with the clock: nothing sent', diff(pageView(fm), pageView(later(fm, 6, b => {
    b.berthFirst.forecast[0].expectedClose = '2026-12-04T09:32:26.000Z'; })), Date.parse('2026-12-04T09:31:06Z')), null);
  check('...the same time with the clock 6 s on (it stopped moving): sent', diff(pageView(fm), pageView(later(fm, 6, b => {
    b.berthFirst.forecast[0].closeMin = undefined; })), Date.parse('2026-12-04T09:31:06Z')),
    { forecast: [{ direction: 'down', origin: 'London Victoria', destination: 'Bognor Regis', trainType: 'passenger', expectedClose: '2026-12-04T09:32:20.000Z', state: 'notYetSeen' }] });
}

console.log('C. CrossingStream');
{
  const res = () => ({ out: [], writableLength: 0, write(t) { this.out.push(t); return true; }, end() { this.ended = true; } });
  const events = r => r.out.join('').split('\n\n').filter(x => x.startsWith('event:')).map(x => x.split('\n')[0].slice(7));
  const data = (r, k) => JSON.parse(r.out.join('').split('\n\n').filter(x => x.startsWith('event:'))[k].split('\n')[1].slice(6));
  const eng = { a: api([closure(60, 180)]), getApiState() { return this.a; }, onChange(fn) { this.fn = fn; this.offs = 0; return () => { this.offs++; this.fn = null; }; } };
  const s = new CrossingStream('yapton', eng);
  const r1 = res();
  s.add(r1, T0);
  check('connect: retry, then a snapshot of everything', [r1.out[0].startsWith('retry: 5000'), events(r1)], [true, ['snapshot']]);
  check('the snapshot: closures, count, positions, age since computed', [data(r1, 0).closures.length, data(r1, 0).count, data(r1, 0).positions.length, data(r1, 0).age], [1, 1, 1, 0]);
  check('...and the forecast trains, with their count', [data(r1, 0).forecast, data(r1, 0).fcount], [[], 0]);
  check('the engine tells the stream when it recomputes', typeof eng.fn, 'function');
  s.check(T0 + 1000);
  check('nothing changed: nothing sent', events(r1), ['snapshot']);
  eng.a = api([closure(60, 180, { closeConfirmed: true })], { computedAt: T0 + 1500 });
  s.check(T0 + 2000);
  check('a change: sent at once, with its age', [events(r1), data(r1, 1).c, data(r1, 1).age], [['snapshot', 'change'], [{ i: 0, closeConfirmed: true }], 500]);
  s.check(T0 + 11000);
  check('under 10 s since the last message: no heartbeat yet', events(r1).length, 2);
  s.check(T0 + 12000);
  check('10 s with nothing: a heartbeat', events(r1), ['snapshot', 'change', 'hb']);
  // A newcomer while the others hold an older view: they get the change first; the newcomer only its snapshot.
  eng.a = api([closure(60, 190, { closeConfirmed: true })], { computedAt: T0 + 13000 });
  const r2 = res();
  s.add(r2, T0 + 13000);
  check('the page already watching gets the change', events(r1), ['snapshot', 'change', 'hb', 'change']);
  check('the newcomer gets one snapshot, of the new view', [events(r2), data(r2, 0).closures[0].end], [['snapshot'], iso(T0 + 190e3)]);
  s.check(T0 + 61000);
  check('60 s after the last snapshot: a snapshot to every page', [events(r1).slice(-1)[0], events(r2).slice(-1)[0]], ['snapshot', 'snapshot']);
  const before = r1.out.length;
  r1.writableLength = 300 * 1024;
  eng.a = api([closure(60, 200, { closeConfirmed: true })], { computedAt: T0 + 62000 });
  s.check(T0 + 62000);
  check('a page 300 KB behind is dropped, the other still told', [r1.ended, r1.out.length === before, s.clients.size, events(r2).slice(-1)[0]], [true, true, 1, 'change']);
  s.remove(r2);
  check('the last page gone: the engine stops telling the stream', [eng.offs, eng.fn, s.clients.size], [1, null, 0]);
}

console.log('C2. The pages\' copy, kept exactly');
{
  // A minimum whose X creeps 0.4 s each recompute: the pages' copy moves on with the clock only, so it is sent the
  // moment the two are a rounded second apart (the 2nd recompute), not left to drift.
  const r = { out: [], writableLength: 0, write(t) { this.out.push(t); return true; } };
  const mk = (k, x) => api([closure(60, 180, { closeMin: true }), closure(600, 700, { openMin: true })], { computedAt: T0 + k * 1000 });
  const eng = { a: mk(0), getApiState() { return this.a; } };
  const s = new CrossingStream('yapton', eng);
  s.add(r, T0);
  const sent = () => r.out.join('').split('\n\n').filter(x => x.startsWith('event: change')).length;
  eng.a = mk(1); eng.a.upcomingClosures[0].predictedStart = iso(T0 + 61400); eng.a.upcomingClosures[1].end = iso(T0 + 701e3);
  s.check(T0 + 1000);
  check('X up 0.4 s: not yet sent', sent(), 0);
  eng.a = mk(2); eng.a.upcomingClosures[0].predictedStart = iso(T0 + 62800); eng.a.upcomingClosures[1].end = iso(T0 + 702e3);
  s.check(T0 + 2000);
  check('X up 0.8 s: sent, that close only', [sent(), JSON.parse(r.out.slice(-1)[0].split('\n')[1].slice(6)).c], [1, [{ i: 0, predictedStart: iso(T0 + 62800) }]]);
  check('the copy of the closure not sent: its open moved on with the clock (as on the page)', s.last.closures[1].end, iso(T0 + 702e3));
  // The same for a forecast train's minimum (1N16 past Darwin's 09:31 with no actual), and a forecast not sent stays as sent.
  const r3 = { out: [], writableLength: 0, write(t) { this.out.push(t); return true; } };
  const M0 = Date.parse('2026-12-04T09:31:00Z');
  const mf = (k, close) => fapi([fc('1N16', iso(close), { closeMin: true }), fc('1C13', '2026-12-04T09:48:10.000Z', { direction: 'up' })], { computedAt: M0 + k * 1000 });
  const e3 = { a: mf(0, M0 + 80e3), getApiState() { return this.a; } };
  const s3 = new CrossingStream('yapton', e3);
  s3.add(r3, M0);
  const sent3 = () => r3.out.join('').split('\n\n').filter(x => x.startsWith('event: change')).length;
  e3.a = mf(1, M0 + 81400); s3.check(M0 + 1000);
  check('a forecast minimum 0.4 s ahead of the clock: not yet sent', [sent3(), s3.last.forecast[0].expectedClose], [0, iso(M0 + 81e3)]);
  e3.a = mf(2, M0 + 82800); s3.check(M0 + 2000);
  check('0.8 s ahead: the forecast trains sent; the copy is what was sent', [sent3(), s3.last.forecast[0].expectedClose, s3.last.forecast[1].expectedClose],
    [1, iso(M0 + 82800), '2026-12-04T09:48:10.000Z']);
}

console.log('D. PushHub');
{
  const eng = { getApiState() { return api([closure(60, 180)]); } };
  const hub = new PushHub({ yapton: eng }, { checkMs: 60e3 });
  const req = { on() {} }, head = [];
  const r = { writeHead(c, h) { head.push(c, h['Content-Type']); }, write() { return true; }, on() {}, writableLength: 0 };
  check('an unknown crossing: refused', hub.attach('nowhere', req, r), false);
  check('a known one: an event stream', [hub.attach('yapton', req, r), head], [true, [200, 'text/event-stream']]);
  check('health: pages watching, messages sent', hub.status().yapton.pages, 1);
  clearInterval(hub._timer);
  const full = new PushHub({ yapton: eng }, { checkMs: 60e3, maxPages: 1 }), h2 = [];
  full.attach('yapton', req, r);
  check('past the cap: 503, the page polls instead', [full.attach('yapton', req, { writeHead(c) { h2.push(c); }, end() {} }), h2], [true, [503]]);
  clearInterval(full._timer);
}

console.log('E. PageRecorder: the server\'s own record of what the page is told (live-crossings ticket 03)');
{
  const { PageRecorder, RECORD_SNAPSHOT_MS } = require('../src/push');
  // The same sequence of engine states through a page's stream and through the record, side by side: each change the
  // record writes must be exactly the change the page was sent.
  const page = { out: [], writableLength: 0, write(t) { this.out.push(t); return true; } };
  const sentChanges = () => page.out.join('').split('\n\n').filter(x => x.startsWith('event: change')).map(x => JSON.parse(x.split('\n')[1].slice(6)));
  const eng = { engine: 'berth-first', a: api([closure(60, 180)]), getApiState() { return this.a; } };
  const lines = [];
  const rec = new PageRecorder('yapton', eng, (ev, data) => lines.push({ ev, data }));
  const s = new CrossingStream('yapton', eng);
  s.add(page, T0);
  rec.check(T0);
  check('first check: the state, then a snapshot of the view', lines.map(l => l.ev), ['state', 'snapshot']);
  check('...the state as the Mac recorder logged it', lines[0].data, { state: 'OPEN', nextClose: null, nextOpen: null });
  check('...the snapshot is the page\'s snapshot', lines[1].data, s._snapshotMsg(pageView(eng.a), T0));
  const steps = [
    [1000, a => a],                                                                              // nothing changed
    [2000, a => later(a, 2, b => { b.upcomingClosures[0].closeConfirmed = true; })],             // a field
    [5000, a => later(a, 3, b => { b.upcomingClosures[0].trains = [train('1N19'), train('6O68')]; })],   // its trains
    [9000, a => later(a, 4, b => { b.berthFirst.trains[0].berth = 'BH74'; })],                  // a train moved berth
    [15000, a => later(a, 6, b => { b.upcomingClosures.push(closure(400, 500)); b.closureCount = 2; })],
    [21000, a => later(a, 6, b => { b.upcomingClosures[1].closeMin = true; })],                  // a minimum from here on
    [22000, a => later(a, 1, b => { b.upcomingClosures[1].predictedStart = mv(b.upcomingClosures[1].predictedStart, 1); })],
    [40000, a => later(a, 18, b => { b.unavailable = { reason: 'feed', since: iso(T0 + 39e3), message: 'x' }; b.upcomingClosures = []; b.closureCount = 0; })]
  ];
  for (const [ms, f] of steps) { eng.a = f(eng.a); s.check(T0 + ms); rec.check(T0 + ms); }
  const recChanges = lines.filter(l => l.ev === 'change').map(l => l.data);
  check('the record\'s changes are the page\'s changes, message for message', recChanges, sentChanges());
  check('...6 of them: not on the step with nothing new, nor on the minimum moving on with the clock', recChanges.length, 6);
  check('an outage: a state line, UNAVAILABLE and why', lines.filter(l => l.ev === 'state').slice(-1)[0].data,
    { state: 'UNAVAILABLE', nextClose: null, nextOpen: null, why: 'feed' });
  const n = lines.length;
  rec.check(T0 + 41000);
  check('nothing new a second later: nothing written (no heartbeats)', lines.length, n);
  rec.check(T0 + RECORD_SNAPSHOT_MS);
  check('a snapshot again 15 minutes after the first', lines.slice(-1)[0].ev, 'snapshot');
  check('...the record\'s stats', rec.stats, { snapshots: 2, changes: 6, states: 2 });
}
{
  // The hub records EVERY served crossing, whatever its engine (Rich, 17 Dec, on crossings still to come: "It should"),
  // checks them once a second without any page watching, and a recorder's fault stays its own.
  const bf = { engine: 'berth-first', getApiState() { return api([closure(60, 180)]); } };
  const classic = { getApiState() { return api([closure(60, 180)]); } };
  const broken = { engine: 'berth-first', getApiState() { throw new Error('boom'); } };
  const hub = new PushHub({ yapton: bf, portslade: classic, other: broken });
  const got = [];
  const ids = hub.record((id, ev) => got.push(`${id}:${ev}`));
  clearInterval(hub._recordTimer);
  check('which crossings are recorded: every served one, classic too', ids, ['yapton', 'portslade', 'other']);
  const err = console.error; let said = 0; console.error = () => { said++; };
  hub.recordTick(T0); hub.recordTick(T0 + 1000);
  console.error = err;
  check('no page watching: still recorded', got, ['yapton:state', 'yapton:snapshot', 'portslade:state', 'portslade:snapshot']);
  check('a broken engine: said once, the others unaffected', said, 1);
  check('health shows the record', hub.status().yapton.record, { snapshots: 1, changes: 0, states: 1 });
  check('...for the classic crossing too', hub.status().portslade.record, { snapshots: 1, changes: 0, states: 1 });
  // index.js leaves out a crossing whose page is already logged (engines.pageLogged): `which` is given the id.
  const hub2 = new PushHub({ yapton: bf, portslade: classic, other: broken });
  const ids2 = hub2.record(() => {}, (eng, id) => !!eng && id !== 'portslade');
  clearInterval(hub2._recordTimer);
  check('a crossing already logged can be left out (which gets the id)', ids2, ['yapton', 'other']);
}
{
  // A classic crossing's record (no computedAt: each answer counts as computed when it is read, as push.js _view does):
  // a change is recorded, a held close that only moves on with the clock is not a change, and the state is logged.
  const lines = []; let now = T0, end = 180, state = 'OPEN';
  const held = () => ({ ...closure(60, 240), predictedStart: iso(now + 45e3), closePending: true });
  const classicApi = () => ({ crossingId: 'portslade', state, upcomingClosures: [closure(20, end), held()], closureCount: 2 });
  const { PageRecorder } = require('../src/push');
  const rec = new PageRecorder('portslade', { getApiState: classicApi }, (ev, data) => lines.push({ ev, data }));
  rec.check(now);
  check('classic: starts with its state and a snapshot', lines.map(l => l.ev), ['state', 'snapshot']);
  check('...no forecast or positions (the classic engine has none)', [lines[1].data.forecast, lines[1].data.positions], [[], []]);
  now = T0 + 1000; rec.check(now); now = T0 + 2000; rec.check(now);
  check('classic: a held close moving on with the clock is not a change', lines.length, 2);
  { // Held behind the train ahead (closeBehind, same-way.js): a fixed time, so standing still is not a change and moving is.
    const out = []; let close = 90, t = T0; const api = () => ({ crossingId: 'portslade', state: 'OPEN', closureCount: 1,
      upcomingClosures: [{ ...closure(60, 240), predictedStart: iso(T0 + close * 1000), closePending: true, closeBehind: true, closePendingReason: 'queued' }] });
    const r = new PageRecorder('portslade', { getApiState: api }, (ev, data) => out.push({ ev, data })); r.check(t);
    check('the page is told it is held behind the train ahead, and why', ['closeBehind', 'closePendingReason'].map(k => out[1].data.closures[0][k]), [true, 'queued']);
    t += 5000; r.check(t); check('...standing still: nothing sent', out.length, 2);
    close = 100; t += 1000; r.check(t); check('...the train ahead later: one change', [out.length, out[2].ev], [3, 'change']);
  }
  end = 210; now = T0 + 3000; rec.check(now);
  check('classic: a changed open is one change line', lines.slice(2).map(l => [l.ev, l.data.c]), [['change', [{ i: 0, end: iso(T0 + 210e3) }]]]);
  state = 'CLOSING_SOON'; now = T0 + 4000; rec.check(now);
  check('classic: a change of state is logged', lines.slice(-1)[0], { ev: 'state', data: { state: 'CLOSING_SOON', nextClose: null, nextOpen: null } });
}

console.log(`\nAll ${pass + fail} checks: ${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
