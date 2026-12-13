'use strict';

// The homepage map's live dots (Rich, 4 Dec 2026): each live crossing red while closed and green while open, close to
// live, light on a phone's data and battery, never at odds with the crossing page, and built for 1000s of crossings.
//
// GET /map/stream is ONE Server-Sent Events stream for every map. For each crossing it carries the first MAP_LIMIT
// closures exactly as push.js sends them to that crossing's page (pageView: the same fields, the same times, the same
// "moves on with the clock" rules), without the trains. The map runs the crossing page's own rule on them
// (shared/stream.js, then shared/predict.js buildClosures / slideMinimums / derive), so the map and the crossing page
// cannot disagree, and the phone turns a dot red or green ITSELF at the second a closure starts or ends: no message
// is needed for that. Messages are only corrections (a train late or early, a new train, a closure confirmed, held or
// ended), so:
//   snapshot  on connect, and every REFRESH_MS: { t, x: { <id>: { age, closures } } }
//   change    { t, x: { <id>: { age, c, n } } }: for each crossing that changed, what push.js would send its pages
//   hb        { t } after HEARTBEAT_MS with nothing else sent, so the map knows the line is alive (the map shows
//             "no live data" after 90 s of silence, as the crossing page stops trusting a held closure then)
// A correction that could move a dot within URGENT_MS goes at once. The rest wait and go together, at most one message
// every BUNDLE_MS, so a phone's radio can sleep between them.
//
// The work is per CROSSING, never per map: every map gets the same bytes. A crossing is read again when its engine says
// it changed (onChange), when a time it last sent has passed (so the next closure follows the one that ended), once a
// second when its engine cannot say (the classic engine), and every SAFETY_READ_MS regardless.
//
// GET /map is the same snapshot as plain JSON, for a map that cannot hold a stream (refused past MAX_MAPS, or no
// EventSource). It is built at most once every POLL_CACHE_MS, however many ask.

const { pageView, diff, bringUp, mirror } = require('./push');

const MAP_LIMIT = 2;              // the closure on now (or next) and the one after: enough to flip a dot both ways
const URGENT_MS = 20e3;
const BUNDLE_MS = 20e3;
const HEARTBEAT_MS = 60e3;
const REFRESH_MS = 10 * 60e3;     // a full snapshot now and then, so a map can never drift for long
const SAFETY_READ_MS = 30e3;
const TICK_MS = 1000;
const POLL_CACHE_MS = 10e3;
const MAX_BUFFERED = 256 * 1024;
const MAX_MAPS = 20000;

// What the map is sent of one crossing: the crossing page's view, first MAP_LIMIT closures, no trains. No forecast
// trains either (a train the signalling has not seen is not a closure, so it never turns a dot red): push.js's diff and
// bringUp read the forecast list, so it is there, empty.
function mapView(api) {
  const v = pageView(api, MAP_LIMIT);
  return { closures: v.closures.map(c => ({ ...c, trains: [] })), closureCount: v.closures.length, positions: [],
    unavailable: null, forecast: [], forecastCount: 0, ref: v.ref };
}

const ms = (c, f) => (c && c[f] ? Date.parse(c[f]) : null);
const sec = v => (v == null ? null : Math.round(v / 1000));
// Times that move on with the clock never come due by the clock (push.js / stream.js): leave them out of "when".
const startSlides = c => !!c.startMin;
const endSlides = c => !!(c.openMin || c.holdingOpen);
const FLAGS = ['barrier', 'holdingOpen', 'closePending', 'startMin', 'openMin', 'openUnknown'];

// Could the change from `a` (what the maps hold, brought up) to `b` move a dot before now + URGENT_MS? Yes when a start
// or end that changed was, or now is, due before then; or when a flag that decides whether a closure is on now changed
// on a closure that has started or starts before then. Errs towards "yes": an early message costs a few bytes.
function urgent(a, b, now) {
  const soon = now + URGENT_MS;
  const due = v => v != null && v <= soon;
  const n = Math.max(a.closures.length, b.closures.length);
  for (let i = 0; i < n; i++) {
    const x = a.closures[i], y = b.closures[i];
    const xs = ms(x, 'start'), ys = ms(y, 'start'), xe = ms(x, 'end'), ye = ms(y, 'end');
    if (sec(xs) !== sec(ys) && (due(xs) || due(ys))) return true;
    if (sec(xe) !== sec(ye) && (due(xe) || due(ye))) return true;
    if ((due(xs) || due(ys)) && FLAGS.some(f => ((x && x[f]) || null) !== ((y && y[f]) || null))) return true;
  }
  return false;
}

// When the maps' copy of a crossing next needs reading again because one of its times comes due: the earliest start or
// end still to come (closures move up the list as they end, and the next one must follow).
function nextDue(view, now) {
  let t = Infinity;
  for (const c of view.closures) {
    const s = startSlides(c) ? null : ms(c, 'start'), e = endSlides(c) ? null : ms(c, 'end');
    if (s != null && s > now) t = Math.min(t, s);
    if (e != null && e > now) t = Math.min(t, e);
  }
  return t;
}

function sse(event, data) { return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; }

// One crossing as the maps hold it.
class MapCrossing {
  constructor(id, engine, hub) {
    this.id = id; this.engine = engine; this.hub = hub;
    this.held = null;          // the view every map holds
    this.cur = null;           // the engine's view at the last read
    this.dirty = true;         // read at the next tick
    this.readAt = 0;
    this.due = Infinity;
    this._off = null;
  }
  listen() {
    if (!this._off && typeof this.engine.onChange === 'function') this._off = this.engine.onChange(() => { this.dirty = true; });
  }
  stop() { if (this._off) this._off(); this._off = null; this.held = this.cur = null; this.dirty = true; }
  needsRead(now) {
    return this.dirty || typeof this.engine.onChange !== 'function' || now >= this.due || now - this.readAt >= SAFETY_READ_MS;
  }
  read(now) {
    const v = mapView(this.engine.getApiState(MAP_LIMIT));
    if (v.ref == null) v.ref = now;                       // the classic engine: computed now
    this.cur = v; this.dirty = false; this.readAt = now;
    this.due = nextDue(v, now) + 1000;
    if (!this.held) this.held = v;
    return v;
  }
  // The maps' copy brought up to the latest read, and what to send them, or null.
  pending() {
    if (!this.held || !this.cur) return null;
    const a = bringUp(this.held, this.cur.ref);
    const msg = diff(a, this.cur);
    return msg ? { a, msg } : null;
  }
  // The crossing as a snapshot gives it: what every map holds, and how long ago it was computed.
  snapshot(now) { return this.held ? { age: now - this.held.ref, closures: this.held.closures } : null; }
}

class MapHub {
  constructor(engines, opts = {}) {
    this.engines = engines;          // { id: serving engine } (api.js crossingStates)
    this.crossings = new Map();
    this.clients = new Set();
    this.tickMs = opts.tickMs || TICK_MS;
    this.maxMaps = opts.maxMaps || MAX_MAPS;
    this._timer = null;
    this.lastSentAt = 0; this.lastBundleAt = 0; this.lastSnapshotAt = 0;
    this._poll = null;               // { at, body }
    this.stats = { snapshots: 0, changes: 0, urgent: 0, heartbeats: 0, bytes: 0, dropped: 0, reads: 0, polls: 0 };
  }

  _all() {
    for (const id of Object.keys(this.engines)) {
      if (!this.crossings.has(id)) this.crossings.set(id, new MapCrossing(id, this.engines[id], this));
    }
    return this.crossings.values();
  }

  _readDue(now) {
    for (const c of this._all()) {
      if (!c.needsRead(now)) continue;
      try { c.read(now); this.stats.reads++; } catch (e) { console.error(`[${c.id}] map read failed: ${e && e.message}`); }
    }
  }

  _write(text) {
    this.stats.bytes += text.length * this.clients.size;
    for (const res of this.clients) {
      if (res.writableLength > MAX_BUFFERED) { this.stats.dropped++; this.remove(res); try { res.end(); } catch (e) { /* gone */ } continue; }
      try { res.write(text); } catch (e) { this.remove(res); }
    }
  }

  _snapshotMsg(now) {
    const x = {};
    for (const c of this.crossings.values()) { const s = c.snapshot(now); if (s) x[c.id] = s; }
    return { t: now, x };
  }

  // A map connecting: GET /map/stream.
  attach(req, res, now = Date.now()) {
    if (this.clients.size >= this.maxMaps) {
      res.writeHead(503, { 'Retry-After': '60' });
      res.end(JSON.stringify({ error: 'Too many open maps: poll /map instead' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    this.add(res, now);
    const bye = () => this.remove(res);
    req.on('close', bye); res.on('error', bye);
  }

  add(res, now = Date.now()) {
    const first = !this.clients.size;
    if (first) {
      for (const c of this._all()) { c.stop(); c.listen(); }
      this._readDue(now);
      this.lastSentAt = now; this.lastBundleAt = now; this.lastSnapshotAt = now;
    }
    // The newcomer gets what every map holds; anything not yet sent reaches everyone together at the next send.
    this.clients.add(res);
    res.write('retry: 5000\n\n' + sse('snapshot', this._snapshotMsg(now)));
    this.stats.snapshots++;
    this._start();
  }

  remove(res) {
    this.clients.delete(res);
    if (!this.clients.size) for (const c of this.crossings.values()) c.stop();
  }

  _start() {
    if (this._timer) return;
    this._timer = setInterval(() => this.tick(), this.tickMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  tick(now = Date.now()) {
    if (!this.clients.size) { if (this._timer) { clearInterval(this._timer); this._timer = null; } return; }
    this._readDue(now);
    if (now - this.lastSnapshotAt >= REFRESH_MS) {
      for (const c of this.crossings.values()) if (c.cur) c.held = c.cur;
      this._write(sse('snapshot', this._snapshotMsg(now)));
      this.lastSentAt = now; this.lastSnapshotAt = now; this.lastBundleAt = now; this.stats.snapshots++;
      return;
    }
    const out = [];
    let hurry = false;
    for (const c of this.crossings.values()) {
      const p = c.pending();
      if (!p) continue;
      out.push([c, p]);
      if (!hurry && urgent(p.a, c.cur, now)) hurry = true;
    }
    if (out.length && (hurry || now - this.lastBundleAt >= BUNDLE_MS)) {
      const x = {};
      for (const [c, p] of out) {
        x[c.id] = { age: now - c.cur.ref, ...p.msg };
        c.held = mirror(p.a, c.cur, p.msg);
      }
      this._write(sse('change', { t: now, x }));
      this.lastSentAt = now; this.lastBundleAt = now; this.stats.changes++;
      if (hurry) this.stats.urgent++;
    } else if (now - this.lastSentAt >= HEARTBEAT_MS) {
      this._write(sse('hb', { t: now }));
      this.lastSentAt = now; this.stats.heartbeats++;
    }
  }

  // GET /map: every crossing's latest view, for a map polling instead of streaming. Read at most once per
  // POLL_CACHE_MS, so the cost does not grow with the number of maps asking.
  poll(now = Date.now()) {
    if (this._poll && now - this._poll.at < POLL_CACHE_MS) return this._poll.body;
    const x = {};
    for (const c of this._all()) {
      try {
        const v = (this.clients.size && c.cur) ? c.cur : c.read(now);
        x[c.id] = { age: now - v.ref, closures: v.closures };
      } catch (e) { console.error(`[${c.id}] map poll read failed: ${e && e.message}`); }
    }
    this.stats.polls++;
    this._poll = { at: now, body: JSON.stringify({ t: now, x }) };
    return this._poll.body;
  }

  // For GET /health.
  status() { return { maps: this.clients.size, ...this.stats }; }
}

module.exports = { MapHub, MapCrossing, mapView, urgent, nextDue, MAP_LIMIT, URGENT_MS, BUNDLE_MS, HEARTBEAT_MS, REFRESH_MS };
