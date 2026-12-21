/* shared/stream.js — the page's side of server push (backend src/push.js; Rich, 3 Dec 2026: "we'd want the server to
 * tell the page of any change on the page"). Pure: messages in, the data a poll would have returned out, no DOM, so the
 * replay harness runs this exact code.
 *
 * The server sends, on one connection per page:
 *   snapshot  everything the page reads: { t, age, closures, count, positions, unavailable, forecast, fcount }
 *   change    only what changed: { t, age, c: [{ i, ...fields }], n, count, p: [moved trains], gone: [ids], unavailable,
 *             forecast, fcount }
 *             a closure entry with `trains` is the whole closure; without, only its changed fields (null = removed);
 *             `forecast` is the whole list of forecast trains (Yapton ticket 25, part 6), `fcount` how many there are
 *   hb        nothing changed: { t }
 *
 * Times that move on with the clock: a minimum (startMin / closeMin / openMin) and a held bound (closePending / holdingOpen) are
 * "now + X" on the server, worked out again on every recompute, and the server sends one only when X changes. So the
 * page moves them on itself: everything it holds is brought up to the moment of each message (shift; a forecast train's
 * barrier-down time likewise when it is a minimum, closeMin), and a value in
 * a message is placed `age` ms on from when it was computed. Between messages, predict.js slideMinimums moves the
 * minimums on by the payload's age, and a held bound stays pinned at the payload's time, as with a poll.
 */
(function (root) {
  'use strict';

  function slidesStart(c) { return !!c.startMin; }
  // closeBehind: held at the barrier-up of the train ahead, a fixed time (closeMin too when that moves on with the clock).
  function slidesClose(c) { return !!(c.closeMin || (c.closePending && !c.closeBehind)); }
  function slidesOpen(c) { return !!(c.openMin || c.holdingOpen) && !c.openUnknown; }
  function later(iso, ms) { return new Date(Date.parse(iso) + ms).toISOString(); }

  // Move closure c's clock-bound times on by ms (only the fields named in `only`, when given).
  function shift(c, ms, only) {
    if (!ms) return c;
    if (slidesStart(c) && c.start && (!only || 'start' in only)) c.start = later(c.start, ms);
    if (slidesClose(c) && c.predictedStart && (!only || 'predictedStart' in only)) c.predictedStart = later(c.predictedStart, ms);
    if (slidesOpen(c) && c.end && (!only || 'end' in only)) c.end = later(c.end, ms);
    return c;
  }

  // A forecast train's barrier-down time that is a minimum (a passed Darwin departure with no actual) moves on likewise.
  function shiftForecast(list, ms) {
    if (ms) list.forEach(function (f) { if (f.closeMin && f.expectedClose) f.expectedClose = later(f.expectedClose, ms); });
    return list;
  }
  function copyRows(rows) { return (rows || []).map(function (f) { var o = {}; for (var k in f) o[k] = f[k]; return o; }); }

  function create() { return { closures: [], count: 0, positions: {}, unavailable: null, forecast: [], fcount: 0, at: null, ready: false }; }

  // Apply one message of `type` received at page time nowMs. Returns false when there is nothing to show yet (a change
  // or heartbeat before the first snapshot).
  function apply(st, type, msg, nowMs) {
    if (type === 'snapshot') {
      st.closures = (msg.closures || []).map(function (c) { return shift(c, msg.age || 0); });
      st.count = typeof msg.count === 'number' ? msg.count : st.closures.length;
      st.positions = {};
      (msg.positions || []).forEach(function (p) { st.positions[p.id] = p; });
      st.unavailable = msg.unavailable || null;
      st.forecast = shiftForecast(copyRows(msg.forecast), msg.age || 0);
      st.fcount = typeof msg.fcount === 'number' ? msg.fcount : st.forecast.length;
      st.at = nowMs; st.ready = true;
      return true;
    }
    if (!st.ready) return false;
    // Bring everything held up to now: the server's values have moved on by as much.
    var d = nowMs - st.at;
    st.closures.forEach(function (c) { shift(c, d); });
    shiftForecast(st.forecast, d);
    st.at = nowMs;
    if (type !== 'change') return true;
    var age = msg.age || 0;
    if ('unavailable' in msg) st.unavailable = msg.unavailable || null;
    if (typeof msg.count === 'number') st.count = msg.count;
    if (msg.forecast) st.forecast = shiftForecast(copyRows(msg.forecast), age);
    if (typeof msg.fcount === 'number') st.fcount = msg.fcount;
    (msg.c || []).forEach(function (x) {
      var f = {};
      for (var k in x) if (k !== 'i') f[k] = x[k];
      if (x.trains) { st.closures[x.i] = shift(f, age); return; }
      var c = st.closures[x.i] || (st.closures[x.i] = { trains: [] });
      for (var k2 in f) { if (f[k2] === null) delete c[k2]; else c[k2] = f[k2]; }
      shift(c, age, f);
    });
    if (typeof msg.n === 'number') st.closures.length = msg.n;
    (msg.p || []).forEach(function (p) { st.positions[p.id] = p; });
    (msg.gone || []).forEach(function (id) { delete st.positions[id]; });
    return true;
  }

  // What the page's poll would have returned (crossing.js reads upcomingClosures, closureCount, berthFirst.forecast and
  // berthFirst.forecastCount).
  function data(st) {
    return { upcomingClosures: st.closures, closureCount: st.count, unavailable: st.unavailable,
      positions: Object.keys(st.positions).map(function (k) { return st.positions[k]; }),
      berthFirst: { forecast: st.forecast, forecastCount: st.fcount } };
  }

  root.STREAM = { create: create, apply: apply, data: data, shift: shift };
})(typeof globalThis !== 'undefined' ? globalThis : this);
