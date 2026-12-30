'use strict';

// Server push to the crossing page. Rich, 3 Dec 2026: "we'd want the server to tell the page of any change on the page
// e.g. a change in timing, a new berth strike, a change of barrier status, etc" and "consider the scenario when we have
// 1000s of crossings". Agreed 4 Dec after replaying Yapton 11-24 Nov (~/rc-data/yapton/yrep-push3.js).
//
// GET /crossing/:id/stream is a Server-Sent Events stream. The work is per CROSSING, not per viewer: each check builds
// one message and the same bytes go to every page watching that crossing.
//   snapshot  on connect, and every REFRESH_MS: everything the page reads (pageView), and nothing else;
//   change    the moment any of that changes: only what changed (a closure's changed fields, or the whole closure
//             when its trains changed; the trains that moved berth; the count; the outage; the forecast trains, whole);
//   hb        after HEARTBEAT_MS with nothing else sent, so the page knows the line is alive.
// A check runs after every recompute of the crossing's engine (onChange, where the engine has it) and once a second.
//
// Times that move on with the clock. A minimum (startMin / closeMin / openMin: "not before now + X") and a held bound
// (closePending / holdingOpen) are worked out again against the clock on every recompute (api.computedAt). The page
// moves them on with the clock itself (shared/stream.js), so the server keeps the pages' copy exactly as the page does
// — each such time moved on to the latest recompute (bringUp), then the change applied (mirror) — and compares the
// new view with that: a minimum is sent only when X changes. Every message carries `age`: how long before it was sent
// its times were computed, so the page can place them.

const STREAM_LIMIT = 6;            // closures in the stream: what the page lists without Show More (api.js default)
const HEARTBEAT_MS = 10e3;
const REFRESH_MS = 60e3;
const CHECK_MS = 1000;
const MAX_BUFFERED = 256 * 1024;   // a page this far behind is dropped; it reconnects and starts from a snapshot
const MAX_PAGES = 20000;           // open streams per process; past it a page is refused (503) and polls instead
const RECORD_TICK_MS = 1000;       // the page record (PageRecorder, below): one check a second per recorded crossing
const RECORD_SNAPSHOT_MS = 15 * 60e3;

// What the page reads of a closure and of its trains (shared/predict.js buildClosures / parseTrains, closure-card.js).
const CLOSURE_FIELDS = ['start', 'predictedStart', 'end', 'closeConfirmed', 'closePending', 'holdingOpen', 'barrier',
  'openUnknown', 'startMin', 'closeMin', 'openMin',
  // Why a close is held and since when, present only while it is: the page says "Waiting for the train ahead" (queued) or
  // "Train slower than expected", and since when (live-crossings tickets 06 + 11, 07).
  // closeBehind: held at the barrier-up of the train ahead, a fixed time (same-way.js).
  'closePendingReason', 'closePendingSince', 'closeBehind'];
const TRAIN_FIELDS = ['headcode', 'direction', 'origin', 'destination', 'operator', 'trainType', 'bestTime',
  'scheduledTime', 'delayMins', 'isUncertain', 'etaText', 'source', 'tdBerth', 'runsAsRequired', 'recentRunRate',
  'recentRunSeen', 'recentRunApplicable', 'tdSeen', 'tdSeenAt', 'dedupKey'];
// Train fields no page element shows, so not a reason to send: a train's own time (the page shows the closure's) and
// when it was last seen. They go along whenever their closure is sent, and with every snapshot.
const TRAIN_UNSHOWN = new Set(['bestTime', 'tdSeenAt']);
// What the page reads of a forecast train (Yapton ticket 25, part 6; design §6): one the signalling has not seen yet,
// listed on its own with "around" its barrier-down time (expectedClose), or as "Not yet seen" (state). closeMin: that
// time is a minimum, moved on with the clock like a closure's. standing, runSecs, ahead, behind: where its train is, on a row
// whose time is near or past (engine.js _markStanding); headcode with them, as other rows name it. The earliest STREAM_LIMIT, with how many there are.
const FORECAST_FIELDS = ['direction', 'origin', 'destination', 'trainType', 'runsAsRequired', 'recentRunRate',
  'expectedClose', 'state', 'closeMin', 'standing', 'runSecs', 'ahead', 'behind'];
const STANDING_FIELDS = ['headcode', ...FORECAST_FIELDS];

// Absent, null and false are the same to the page (it reads !!x, x || 0, x ? .. : null): leave them out.
function pick(o, fields) {
  const out = {};
  for (const f of fields) { const v = o[f]; if (v !== undefined && v !== null && v !== false) out[f] = v; }
  return out;
}

// Everything the page reads of a crossing's state, trimmed to that.
function pageView(api, limit = STREAM_LIMIT) {
  const closures = (api.upcomingClosures || []).slice(0, limit).map(c => ({
    ...pick(c, CLOSURE_FIELDS), trains: (c.trains || []).map(t => pick(t, TRAIN_FIELDS)) }));
  const positions = ((api.berthFirst && api.berthFirst.trains) || []).map(t => pick(t, ['id', 'label', 'direction', 'berth', 'state']));
  const un = api.unavailable ? pick(api.unavailable, ['reason', 'since', 'until', 'message']) : null;
  const fc = ((api.berthFirst && api.berthFirst.forecast) || []).filter(f => f && f.expectedClose)
    .sort((x, y) => Date.parse(x.expectedClose) - Date.parse(y.expectedClose));
  return { closures, closureCount: typeof api.closureCount === 'number' ? api.closureCount : closures.length,
    positions, unavailable: un, forecast: fc.slice(0, limit).map(f => pick(f, f.standing ? STANDING_FIELDS : FORECAST_FIELDS)),
    forecastCount: api.berthFirst && Number.isFinite(api.berthFirst.forecastCount) ? api.berthFirst.forecastCount : fc.length,
    ref: Number.isFinite(api.computedAt) ? api.computedAt : null };
}

// Does closure c have a confirmed start / a close / an open that moves on with the clock?
const slidesStart = c => !!c.startMin && !!c.start;
const slidesClose = c => !!(c.closeMin || (c.closePending && !c.closeBehind)) && !!c.predictedStart;   // = shared/stream.js
const slidesOpen = c => !!(c.openMin || c.holdingOpen) && !c.openUnknown && !!c.end;
const later = (iso, ms) => new Date(Date.parse(iso) + ms).toISOString();
const slidesForecast = f => !!f.closeMin && !!f.expectedClose;

// A view as of `ref`: each time that moves on with the clock moved on from the view's own ref (shared/stream.js does
// the same on the page with every message).
function bringUp(view, ref) {
  const d = ref - view.ref;
  if (!d) return view;
  return { ...view, ref, forecast: view.forecast.map(f => (slidesForecast(f) ? { ...f, expectedClose: later(f.expectedClose, d) } : f)),
    closures: view.closures.map(c => {
    if (!slidesStart(c) && !slidesClose(c) && !slidesOpen(c)) return c;
    const o = { ...c };
    if (slidesStart(c)) o.start = later(c.start, d);
    if (slidesClose(c)) o.predictedStart = later(c.predictedStart, d);
    if (slidesOpen(c)) o.end = later(c.end, d);
    return o;
  }) };
}

// How one field of a closure compares: times to the second.
function fieldKey(c, f) {
  const v = c[f];
  if (v === undefined) return '';
  if (f === 'start' || f === 'predictedStart' || f === 'end') {
    if (f === 'end' && c.openUnknown) return 'U';                       // no open time: the page shows none
    return String(Math.round(Date.parse(v) / 1000));
  }
  return JSON.stringify(v);
}
const trainsKey = c => JSON.stringify(c.trains.map(t => TRAIN_FIELDS.filter(f => !TRAIN_UNSHOWN.has(f)).map(f => t[f])));
const closureKey = c => CLOSURE_FIELDS.map(f => fieldKey(c, f)).join('|') + '|' + trainsKey(c);
const posKey = p => `${p.berth}|${p.state}|${p.label}|${p.direction}`;
const forecastKey = list => JSON.stringify(list.map(f => FORECAST_FIELDS.map(k => (k === 'expectedClose'
  ? Math.round(Date.parse(f[k]) / 1000) : f[k]))));

// The change message from `a` (what the pages have, brought up to b's ref) to `b`, or null when nothing the page reads
// has changed. Closures go by position in the list: a changed one is sent whole when its trains changed, else as its
// changed fields (null for a field it no longer has).
function diff(a, b) {
  const msg = {};
  if (JSON.stringify(a.unavailable) !== JSON.stringify(b.unavailable)) msg.unavailable = b.unavailable;
  if (a.closureCount !== b.closureCount) msg.count = b.closureCount;
  if (a.closures.length !== b.closures.length) msg.n = b.closures.length;
  const ch = [];
  for (let i = 0; i < b.closures.length; i++) {
    const x = a.closures[i], y = b.closures[i];
    if (x && closureKey(x) === closureKey(y)) continue;
    if (!x || trainsKey(x) !== trainsKey(y)) { ch.push({ i, ...y }); continue; }
    const d = { i };
    for (const f of CLOSURE_FIELDS) {
      if (fieldKey(x, f) === fieldKey(y, f)) continue;
      d[f] = y[f] === undefined ? null : y[f];
    }
    ch.push(d);
  }
  if (ch.length) msg.c = ch;
  const before = new Map(a.positions.map(p => [p.id, p])), moved = [], gone = [];
  for (const p of b.positions) { const q = before.get(p.id); if (!q || posKey(q) !== posKey(p)) moved.push(p); }
  const now2 = new Set(b.positions.map(p => p.id));
  for (const id of before.keys()) if (!now2.has(id)) gone.push(id);
  if (moved.length) msg.p = moved;
  if (gone.length) msg.gone = gone;
  // the forecast trains: the whole list (a few rows) whenever any of it changed
  if (forecastKey(a.forecast) !== forecastKey(b.forecast)) msg.forecast = b.forecast;
  if (a.forecastCount !== b.forecastCount) msg.fcount = b.forecastCount;
  return Object.keys(msg).length ? msg : null;
}

// What the pages hold once `msg` (diff(a, b)) has been applied to `a`: what it sent, b's; the rest, a's.
function mirror(a, b, msg) {
  const byI = new Map((msg.c || []).map(e => [e.i, e]));
  const closures = b.closures.map((y, i) => {
    const e = byI.get(i), x = a.closures[i];
    if (!e) return x;
    if (e.trains) return y;
    const o = { ...x };
    for (const f of Object.keys(e)) { if (f === 'i') continue; if (e[f] === null) delete o[f]; else o[f] = y[f]; }
    return o;
  });
  return { ...b, closures, forecast: msg.forecast ? b.forecast : a.forecast };
}

function sse(event, data) { return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; }

// A snapshot message: everything the page reads, as of `now`.
function snapshotMsg(view, now) {
  return { t: now, age: now - view.ref, closures: view.closures,
    count: view.closureCount, positions: view.positions, unavailable: view.unavailable,
    forecast: view.forecast, fcount: view.forecastCount };
}

// One crossing's stream: its pages, and what they were last sent.
class CrossingStream {
  constructor(id, engine, hub) {
    this.id = id; this.engine = engine; this.hub = hub;
    this.clients = new Set();
    this.last = null;          // the view the pages hold
    this.lastSentAt = 0;
    this.lastSnapshotAt = 0;
    this.stats = { snapshots: 0, changes: 0, heartbeats: 0, bytes: 0, dropped: 0 };
    this._off = null;
  }

  // The engine's view now; an engine without computedAt (classic) counts as computed now.
  _view(now) { const v = pageView(this.engine.getApiState(STREAM_LIMIT)); if (v.ref == null) v.ref = now; return v; }

  _write(text) {
    this.stats.bytes += text.length * this.clients.size;
    for (const res of this.clients) {
      if (res.writableLength > MAX_BUFFERED) { this.stats.dropped++; this.remove(res); try { res.end(); } catch (e) { /* gone */ } continue; }
      try { res.write(text); } catch (e) { this.remove(res); }
    }
  }

  _snapshotMsg(view, now) { return snapshotMsg(view, now); }

  add(res, now = Date.now()) {
    const first = !this.clients.size;
    if (first) {
      this.last = null;
      if (typeof this.engine.onChange === 'function') this._off = this.engine.onChange(() => this.check());
    }
    const view = this._view(now);
    // The pages already watching catch up first, so that afterwards everyone holds the same view; then the newcomer
    // gets it whole.
    if (!first) this.check(now, view);
    this.clients.add(res);
    res.write('retry: 5000\n\n' + sse('snapshot', this._snapshotMsg(view, now)));
    if (first) { this.last = view; this.lastSentAt = now; this.lastSnapshotAt = now; }
    this.stats.snapshots++;
  }

  remove(res) {
    this.clients.delete(res);
    if (!this.clients.size) { if (this._off) this._off(); this._off = null; this.last = null; }
  }

  // Tell the pages if anything they read has changed. `view` may be passed in when already built.
  check(now = Date.now(), view) {
    if (!this.clients.size) return;
    let v;
    try { v = view || this._view(now); } catch (e) { console.error(`[${this.id}] push view failed: ${e && e.message}`); return; }
    if (!this.last || now - this.lastSnapshotAt >= REFRESH_MS) {
      this._write(sse('snapshot', this._snapshotMsg(v, now)));
      this.last = v; this.lastSentAt = now; this.lastSnapshotAt = now; this.stats.snapshots++;
      return;
    }
    const a = bringUp(this.last, v.ref);
    const msg = diff(a, v);
    this.last = msg ? mirror(a, v, msg) : a;
    if (msg) {
      msg.t = now; msg.age = now - v.ref;
      this._write(sse('change', msg));
      this.lastSentAt = now; this.stats.changes++;
    } else if (now - this.lastSentAt >= HEARTBEAT_MS) {
      this._write(sse('hb', { t: now }));
      this.lastSentAt = now; this.stats.heartbeats++;
    }
  }
}

// ---- The server's own record of what a page is told (live-crossings ticket 03, 17 Dec 2026) ------------------------------
// Rich, 17 Dec: "We should be keeping a record of what the Yapton page says just like the Portslade record." Portslade's
// classic engine is recorded by its `closures` lines (engines.js, only for a crossing with a shadow); a crossing SERVED
// by berth-first (Yapton) was recorded by nothing, so its day-1 audit had to use a recorder on Rich's Mac, which lost
// 09:13-11:27 on 17 Dec when the lid closed. Rich, 17 Dec, on crossings still to come: "It should" (be recorded), and
// one record each ("agreed"): so every served crossing NOT already recorded is (index.js, engines.pageLogged): every
// berth-first crossing (Portslade too, since its switch), and a classic one without a shadow (a definition with no
// `engine`), which would otherwise be recorded by nothing. A classic crossing with a shadow (Portslade until its
// switch) is recorded by its `closures` lines. For a page that polls instead of streaming,
// the record is the same answer the poll reads (getApiState(6)), as changes, checked every second.
//
// The record is the page's own messages: the same view (pageView), brought up and compared the same way (bringUp, diff,
// mirror), so a `change` line is byte for byte what a page watching then was sent. Written to the daily app log as
// { ts, cat: "page", crossing, ev, data }:
//   ev "snapshot"  data = a snapshot message: at the start, and every RECORD_SNAPSHOT_MS (the page's own come every 60 s;
//                  the record needs one only to start reading from, and each change applies exactly as on the page);
//   ev "change"    data = a change message, whenever anything the page reads has changed;
//   ev "state"     data = { state, nextClose, nextOpen, why }: the API's state (UNAVAILABLE while the engine can't
//                  predict), on every change of it, as the Mac recorder logged it (~/rc-data/yapton/live/record.mjs).
// No heartbeats. Checked once a second (RECORD_TICK_MS), not on every recompute: bounded work per crossing, times to the
// second. Differences from Portslade's `closures` lines, named: changes not whole lists, the page's fields (pageView)
// not closureSummary's, and positions + forecast trains included. tools/page-record.js turns a day's lines back into
// the Mac recorder's two files (stream-<date>.jsonl, state-<date>.jsonl), so the audit scripts read either.
class PageRecorder {
  constructor(id, engine, write) {
    this.id = id; this.engine = engine; this.write = write;
    this.last = null; this.lastSnapshotAt = 0; this.state = null;
    this.stats = { snapshots: 0, changes: 0, states: 0 };
  }

  check(now = Date.now()) {
    const engine = typeof this.engine === 'function' ? this.engine() : this.engine;   // the hub's: looked up each time
    const api = engine.getApiState(STREAM_LIMIT);
    const v = pageView(api);
    if (v.ref == null) v.ref = now;
    const st = api.unavailable ? 'UNAVAILABLE' : api.state;
    if (!this.state || this.state !== st) {
      this.write('state', { state: st, nextClose: api.nextCloseTime || null, nextOpen: api.nextOpenTime || null,
        ...(api.unavailable ? { why: api.unavailable.reason } : {}) });
      this.state = st; this.stats.states++;
    }
    if (!this.last || now - this.lastSnapshotAt >= RECORD_SNAPSHOT_MS) {
      this.write('snapshot', snapshotMsg(v, now));
      this.last = v; this.lastSnapshotAt = now; this.stats.snapshots++;
      return;
    }
    const a = bringUp(this.last, v.ref);
    const msg = diff(a, v);
    this.last = msg ? mirror(a, v, msg) : a;
    if (msg) {
      msg.t = now; msg.age = now - v.ref;
      this.write('change', msg); this.stats.changes++;
    }
  }
}

// Every crossing's stream, and the one timer that checks them.
class PushHub {
  constructor(engines, opts = {}) {
    this.engines = engines;          // { id: serving engine } (api.js crossingStates)
    this.streams = new Map();
    this._timer = null;
    this.checkMs = opts.checkMs || CHECK_MS;
    this.maxPages = opts.maxPages || MAX_PAGES;
    this.recorders = new Map();      // id -> PageRecorder (record())
    this._recordTimer = null;
  }

  // Keep the page record (PageRecorder) for the served crossings `which(engine, id)` picks: by default every one, whatever
  // its engine; index.js leaves out a crossing whose page is already logged (engines.pageLogged).
  // write(id, ev, data): index.js -> logger.log('page', { crossing: id, ev, data }). A recorder's fault is logged and
  // costs only that second's line: it never reaches the pages.
  record(write, which = eng => !!eng) {
    for (const [id, engine] of Object.entries(this.engines)) {
      if (which(engine, id)) this.recorders.set(id, new PageRecorder(id, () => this.engines[id], (ev, data) => write(id, ev, data)));
    }
    if (!this.recorders.size || this._recordTimer) return [...this.recorders.keys()];
    this._recordTimer = setInterval(() => this.recordTick(), RECORD_TICK_MS);
    if (typeof this._recordTimer.unref === 'function') this._recordTimer.unref();
    return [...this.recorders.keys()];
  }

  recordTick(now = Date.now()) {
    for (const r of this.recorders.values()) {
      try { r.check(now); } catch (e) {
        if (!r.failedAt || now - r.failedAt > 600e3) console.error(`[${r.id}] page record failed: ${e && e.message}`);
        r.failedAt = now;
      }
    }
  }

  // An SSE request for crossing `id`. Returns false if there is no such crossing.
  attach(id, req, res) {
    const engine = Object.prototype.hasOwnProperty.call(this.engines, id) ? this.engines[id] : null;
    if (!engine) return false;
    let open = 0;
    for (const x of this.streams.values()) open += x.clients.size;
    if (open >= this.maxPages) {
      res.writeHead(503, { 'Retry-After': '60' });
      res.end(JSON.stringify({ error: 'Too many open streams: poll instead' }));
      return true;
    }
    let s = this.streams.get(id);
    if (!s) { s = new CrossingStream(id, engine, this); this.streams.set(id, s); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    s.add(res);
    const bye = () => s.remove(res);
    req.on('close', bye); res.on('error', bye);
    this._start();
    return true;
  }

  _start() {
    if (this._timer) return;
    this._timer = setInterval(() => this.tick(), this.checkMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  tick(now = Date.now()) {
    let watched = 0;
    for (const s of this.streams.values()) {
      if (!s.clients.size) continue;
      watched++;
      try { s.check(now); } catch (e) { console.error(`[${s.id}] push check failed: ${e && e.message}`); }
    }
    if (!watched && this._timer) { clearInterval(this._timer); this._timer = null; }
  }

  // For GET /health.
  status() {
    const out = {};
    for (const [id, s] of this.streams) if (s.clients.size || s.stats.snapshots) out[id] = { pages: s.clients.size, ...s.stats };
    for (const [id, r] of this.recorders) out[id] = { ...(out[id] || {}), record: { ...r.stats } };
    return out;
  }
}

module.exports = { PushHub, CrossingStream, PageRecorder, pageView, diff, bringUp, mirror, snapshotMsg, STREAM_LIMIT,
  HEARTBEAT_MS, REFRESH_MS, RECORD_SNAPSHOT_MS };
