'use strict';
// The homepage map's live dots (src/map-push.js; Rich 4 Dec 2026): what the map is sent, and when.
//   A. mapView: the crossing page's view (push.js pageView) of the first 2 closures, without trains.
//   B. urgent: a correction goes at once only when it could move a dot within 20 s.
//   C. nextDue: a crossing is read again when a time it sent comes due (sliding times never do).
//   D. MapHub: a snapshot on connect; urgent corrections at once, the rest bundled (at most one every 20 s); a heartbeat
//      after 60 s of nothing; reads per crossing (onChange, due times, once a second for the classic engine); a second
//      map gets what every map holds; the last map leaving stops the engines telling it; GET /map cached 10 s; refused
//      past the limit.
// The map's side (stream.js + predict.js on the page) against the crossing page over replayed days: ~/rc-data/yapton.
// usage: node test/map-push.test.js
const { MapHub, mapView, urgent, nextDue } = require('../src/map-push');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const T0 = Date.parse('2026-12-04T10:00:00Z');
const iso = ms => new Date(ms).toISOString();
const train = hc => ({ headcode: hc, direction: 'up', origin: 'Barnham', destination: 'Brighton', trainType: 'passenger',
  bestTime: iso(T0 + 120e3), source: 'cif', etaText: 'Live (berths)', tdSeen: true });
// A closure from s to e seconds after T0.
const closure = (s, e, extra) => ({ start: iso(T0 + s * 1000), predictedStart: iso(T0 + s * 1000), end: iso(T0 + e * 1000),
  closeConfirmed: false, closePending: false, holdingOpen: false, durationMins: 2, reason: 'x', trains: [train('1N19')], ...extra });
const api = (closures, computedAt) => ({ crossingId: 'x', upcomingClosures: closures, closureCount: closures.length,
  ...(computedAt != null ? { computedAt } : {}), berthFirst: { trains: [{ id: 3, label: '1N19', berth: 'BH76', state: 'approaching' }] } });
const view = (closures, ref = T0) => mapView(api(closures, ref));

console.log('A. mapView');
{
  const v = view([closure(60, 180, { barrier: 'awaiting' }), closure(400, 520), closure(900, 1000)]);
  check('the first 2 closures only', v.closures.length, 2);
  check('the crossing page\'s fields, no trains', Object.keys(v.closures[0]), ['start', 'predictedStart', 'end', 'barrier', 'trains']);
  check('trains, positions and the outage left out', [v.closures[0].trains, v.positions, v.unavailable], [[], [], null]);
  check('computedAt kept (times that move on with the clock are placed from it)', v.ref, T0);
  // A berth-first crossing with forecast trains (Yapton ticket 25): the map gets none of them, and a forecast that
  // changes sends the map nothing (push.js's diff and bringUp read the list: it must be there, empty).
  const fc = (hc, s) => ({ headcode: hc, direction: 'up', origin: 'Barnham', destination: 'Brighton', trainType: 'passenger',
    expectedClose: iso(T0 + s * 1000), source: 'board' });
  const withFc = (closures, list) => { const a = api(closures, T0); a.berthFirst.forecast = list; a.berthFirst.forecastCount = list.length; return mapView(a); };
  const f1 = withFc([closure(60, 180)], [fc('1A01', 900)]), f2 = withFc([closure(60, 180)], [fc('1A01', 960), fc('1B02', 1500)]);
  check('forecast trains left out', [f1.forecast, f1.forecastCount], [[], 0]);
  const { diff, bringUp } = require('../src/push');
  check('a forecast that changes: nothing for the map', diff(bringUp(f1, T0 + 5000), { ...f2, ref: T0 + 5000 }), null);
}

console.log('B. urgent');
{
  const now = T0;
  const u = (a, b) => urgent(view(a), view(b), now);
  check('a closure 3 min away moves 10 s: waits', u([closure(180, 300)], [closure(190, 310)]), false);
  check('a closure 15 s away moves 5 s: at once', u([closure(15, 140)], [closure(20, 140)]), true);
  check('a closure moves from 40 s to 18 s away: at once', u([closure(40, 160)], [closure(18, 160)]), true);
  check('the closure on now: its end 2 min away moves 10 s: waits', u([closure(-30, 120)], [closure(-30, 130)]), false);
  check('the closure on now: its end 10 s away moves: at once', u([closure(-30, 10)], [closure(-30, 25)]), true);
  check('the closure on now becomes held (no end by the clock): at once', u([closure(-30, 120)], [closure(-30, 120, { holdingOpen: true })]), true);
  check('the real barrier comes down, its close estimate just passed: at once', u([closure(-5, 115, { barrier: 'awaiting' })], [closure(-5, 115, { barrier: 'down' })]), true);
  check('a flag changes on a closure 5 min away: waits', u([closure(300, 420)], [closure(300, 420, { closePending: true })]), false);
  check('a new closure starting in 10 s: at once', u([closure(300, 420)], [closure(10, 130), closure(300, 420)]), true);
  check('the closure on now ends early and leaves the list: at once', u([closure(-60, 30), closure(300, 420)], [closure(300, 420)]), true);
  check('a second closure is added 10 min away: waits', u([closure(300, 420)], [closure(300, 420), closure(600, 720)]), false);
}

console.log('C. nextDue');
{
  check('the closure on now: its end', nextDue(view([closure(-30, 90), closure(300, 400)]), T0), T0 + 90e3);
  check('the next closure: its start', nextDue(view([closure(60, 180)]), T0), T0 + 60e3);
  check('a start held at now + offset never comes due by the clock', nextDue(view([closure(60, 180, { startMin: true })]), T0), T0 + 180e3);
  check('nor does an end held until the train clears', nextDue(view([closure(-30, 20, { holdingOpen: true }), closure(300, 400)]), T0), T0 + 300e3);
  check('nothing ahead', nextDue(view([]), T0), Infinity);
}

console.log('D. MapHub');
{
  // An engine with onChange (berth-first) and one without (classic).
  const mkEngine = (closures, withOnChange) => {
    const e = { closures, reads: 0, listeners: new Set(), computedAt: withOnChange ? T0 : null,
      getApiState(limit) { e.reads++; return api(e.closures.slice(), e.computedAt); } };
    if (withOnChange) e.onChange = fn => { e.listeners.add(fn); return () => e.listeners.delete(fn); };
    e.change = (cl, at) => { e.closures = cl; if (withOnChange) { e.computedAt = at; for (const f of e.listeners) f(); } };
    return e;
  };
  const mkRes = () => ({ out: '', writableLength: 0, on() {}, write(t) { this.out += t; }, writeHead(c) { this.code = c; }, end(b) { this.body = b; } });
  const events = res => res.out.split('\n\n').filter(b => b.startsWith('event:')).map(b => {
    const [ev, data] = b.split('\n'); return { type: ev.slice(7), msg: JSON.parse(data.slice(6)) }; });

  const bf = mkEngine([closure(300, 420)], true);
  const cl = mkEngine([closure(600, 720)], false);
  const hub = new MapHub({ yapton: bf, portslade: cl });
  const r1 = mkRes();
  hub.add(r1, T0);
  let ev = events(r1);
  check('connect: one snapshot with every crossing', [ev.length, ev[0].type, Object.keys(ev[0].msg.x)], [1, 'snapshot', ['yapton', 'portslade']]);
  check('snapshot: closures without trains, and their age', [ev[0].msg.x.yapton.closures[0].trains, ev[0].msg.x.yapton.age, ev[0].msg.x.portslade.age], [[], 0, 0]);

  // 1 s later nothing changed: no read of the berth-first engine (it says when it changes), the classic one is read.
  const bfReads = bf.reads, clReads = cl.reads;
  hub.tick(T0 + 1000);
  check('nothing changed: nothing sent', events(r1).length, 1);
  check('reads: berth-first only on change, classic every second', [bf.reads - bfReads, cl.reads - clReads], [0, 1]);

  // A closure 5 min away moves 10 s: not urgent, so it waits for the bundle.
  bf.change([closure(310, 430)], T0 + 2000);
  hub.tick(T0 + 2000);
  check('a correction 5 min out: not sent at once', events(r1).length, 1);
  hub.tick(T0 + 19000);
  check('...still waiting at 19 s', events(r1).length, 1);
  hub.tick(T0 + 20000);
  ev = events(r1);
  check('...sent with the bundle, 20 s after the last send', [ev.length, ev[1] && ev[1].type, ev[1] && Object.keys(ev[1].msg.x)], [2, 'change', ['yapton']]);
  check('...as the crossing page would be sent it (changed fields)', ev[1].msg.x.yapton.c, [{ i: 0, start: iso(T0 + 310e3), predictedStart: iso(T0 + 310e3), end: iso(T0 + 430e3) }]);

  // A new closure 10 s away on the classic engine: urgent, at once; the other crossing's waiting change rides along.
  bf.change([closure(320, 440)], T0 + 21000);
  hub.tick(T0 + 21000);
  check('a correction 5 min out right after a send: waits', events(r1).length, 2);
  cl.change([closure(32, 150), closure(600, 720)]);
  hub.tick(T0 + 22000);
  ev = events(r1);
  check('a closure due in 10 s: sent at the next second, with what was waiting', [ev.length, Object.keys(ev[2].msg.x).sort()], [3, ['portslade', 'yapton']]);

  // Heartbeat after 60 s of nothing.
  hub.tick(T0 + 81000);
  check('no heartbeat before 60 s', events(r1).length, 3);
  hub.tick(T0 + 82000);
  ev = events(r1);
  check('heartbeat after 60 s of nothing', ev[3] && ev[3].type, 'hb');

  // 20 s after the last bundle a correction goes at once; one right after it waits.
  bf.change([closure(330, 450)], T0 + 83000);
  hub.tick(T0 + 83000);
  check('a correction 5 min out, more than 20 s after the last bundle: at once', events(r1).slice(-1)[0].msg.x && events(r1).slice(-1)[0].msg.x.yapton.c[0].start, iso(T0 + 330e3));
  bf.change([closure(340, 460)], T0 + 84000);
  hub.tick(T0 + 84000);
  // A second map: it gets what every map holds; the waiting change reaches both together.
  const r2 = mkRes();
  hub.add(r2, T0 + 85000);
  ev = events(r2);
  check('a second map: a snapshot of what every map holds (not what is still waiting)', ev[0].msg.x.yapton.closures[0].start, iso(T0 + 330e3));
  hub.tick(T0 + 102000);
  check('...nothing more before 20 s', events(r2).length, 1);
  hub.tick(T0 + 103000);
  check('...then the waiting change reaches both maps together', [events(r1).slice(-1)[0].msg.x.yapton.c[0].start, events(r2).slice(-1)[0].msg.x.yapton.c[0].start], [iso(T0 + 340e3), iso(T0 + 340e3)]);

  // A time it sent comes due: read again, though the engine said nothing (the next closure follows).
  const b2 = mkEngine([closure(-30, 20), closure(300, 400)], true);
  const hub2 = new MapHub({ y: b2 });
  const r3 = mkRes();
  hub2.add(r3, T0);
  b2.closures = [closure(300, 400), closure(900, 1000)];     // the engine moved on without telling (no onChange)
  const before = b2.reads;
  hub2.tick(T0 + 20000);
  check('before the sent end comes due: not read', b2.reads - before, 0);
  hub2.tick(T0 + 21000);
  check('a second after it: read again', b2.reads - before, 1);
  check('...and the next closure sent at once (the list moved up)', events(r3).slice(-1)[0].msg.x.y.c.map(c => c.start), [iso(T0 + 300e3), iso(T0 + 900e3)]);
  hub2.tick(T0 + 51000);
  check('read again after 30 s regardless (safety)', b2.reads - before, 2);

  // The last map leaving stops the engines telling it.
  hub2.remove(r3);
  check('last map gone: the engine is no longer listened to', b2.listeners.size, 0);

  // GET /map: cached 10 s, refused streams past the limit.
  const hub3 = new MapHub({ y: mkEngine([closure(60, 180)], true) }, { maxMaps: 1 });
  const p1 = hub3.poll(T0), p2 = hub3.poll(T0 + 9000), p3 = hub3.poll(T0 + 10000);
  check('GET /map: built once per 10 s however many ask', [p1 === p2, JSON.parse(p3).t, hub3.stats.polls], [true, T0 + 10000, 2]);
  check('GET /map: every crossing\'s closures', Object.keys(JSON.parse(p1).x), ['y']);
  const req = { on() {} };
  const s1 = mkRes(), s2 = mkRes();
  hub3.attach(req, s1, T0); hub3.attach(req, s2, T0);
  check('past the limit: refused with 503 (the map polls instead)', [s1.code, s2.code], [200, 503]);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
