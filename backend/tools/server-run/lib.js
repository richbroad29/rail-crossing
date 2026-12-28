'use strict';
// The pieces of tools/server-run.js that can be tested without running a server (test/server-run.test.js).

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];

// Refuse every network connection that leaves this machine: net.Socket.prototype.connect is patched, which every
// outbound path goes through (http, https, tls, the STOMP library, fetch). A connection to this machine or to a local
// socket file is let through. Returns { blocked: { 'host:port': count } }, filled as connections are refused; each
// refused socket is destroyed with an ECONNREFUSED error, as a host that refused would.
function guardNetwork(net, onBlock = () => {}) {
  const blocked = {};
  const real = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    let o = args[0];
    if (Array.isArray(o)) o = o[0];                                  // net.connect's normalised arguments
    if (typeof o !== 'object' || o === null) o = (typeof o === 'string' && !/^\d+$/.test(o)) ? { path: o } : { port: o, host: args[1] };
    const host = o.host || 'localhost';
    if (o.path || LOCAL_HOSTS.includes(host)) return real.apply(this, args);
    const k = `${host}:${o.port}`;
    blocked[k] = (blocked[k] || 0) + 1;
    if (blocked[k] === 1) onBlock(k);
    process.nextTick(() => this.destroy(Object.assign(new Error(`server-run: outbound connection to ${k} blocked`), { code: 'ECONNREFUSED' })));
    return this;
  };
  return { blocked, restore() { net.Socket.prototype.connect = real; } };
}

// A Date that reads `target` at the moment it is made and then moves at real speed. Dates the runtime makes itself
// (v8.deserialize, JSON revivers using the original Date) still pass `instanceof`.
function shiftedDate(RealDate, target, realNow = RealDate.now()) {
  const offset = realNow - target;
  return class ShiftedDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(RealDate.now() - offset); else super(...a); }
    static now() { return RealDate.now() - offset; }
    static [Symbol.hasInstance](x) { return RealDate.prototype.isPrototypeOf(x); }
  };
}

// The berth feed as the live feed delivered it: the national berth log's lines (td-all: { rx, type, ...msg }) of
// `areas`, and the raw barrier log's lines (sclass: { ts, feedTime, area, msgType, address, data }) of `barrierAreas`,
// from `from` to `to` (ms, receive time), grouped into one frame per receive time, in order.
// Returns [{ ms, body }] (body = the frame's JSON text, an array of { <TYPE>_MSG: msg }) and counts.
function framesFrom(tdAllLines, sclassLines, areas, barrierAreas, from, to) {
  const A = new Set(areas), S = new Set(barrierAreas);
  const byRx = new Map(), add = (rx, w) => { if (!byRx.has(rx)) byRx.set(rx, []); byRx.get(rx).push(w); };
  let berth = 0, barrier = 0;
  for (const l of tdAllLines) {
    const i = l.indexOf('"area_id":"'); if (i < 0 || !A.has(l.substr(i + 11, 2))) continue;
    let r; try { r = JSON.parse(l); } catch (e) { continue; }
    const ms = Date.parse(r.rx); if (!(ms >= from && ms < to)) continue;
    const { rx, type, ...msg } = r; add(rx, { [type]: msg }); berth++;
  }
  for (const l of sclassLines) {
    let r; try { r = JSON.parse(l); } catch (e) { continue; }
    if (!r || !S.has(r.area) || !r.msgType) continue;
    const ms = Date.parse(r.ts); if (!(ms >= from && ms < to)) continue;
    add(r.ts, { [`${r.msgType}_MSG`]: { time: String(Date.parse(r.feedTime || r.ts)), area_id: r.area, address: r.address, data: r.data, msg_type: r.msgType } });
    barrier++;
  }
  const frames = [...byRx.entries()].map(([rx, w]) => ({ ms: Date.parse(rx), body: JSON.stringify(w) })).sort((a, b) => a.ms - b.ms);
  return { frames, berth, barrier };
}

// The real barrier's closures (down = the up bit going off, up = the raise starting: the live barrier's own reading,
// src/berth-first/live-barrier.js) from the decoded barrier log's lines of one crossing code: [{ down, up }] (ms).
// since: when the server began listening. It trusts the signal only once it has heard the barrier fully down (live-barrier.js
// rule 7), so the closure it first hears that in is not one the page can be held to: only those starting after it count.
function barrierClosures(lines, code, since = null) {
  const out = []; let cur = null;
  const xs = lines.map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(x => x && x.crossing === code)
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  // The decoder's four phases per closure: LOWER_START (up bit off), CLOSED (down bit on), RAISE_START (down bit off),
  // OPEN (up bit on).
  let trusted = since == null ? -Infinity : Infinity;
  for (const x of xs) {
    const t = Date.parse(x.ts);
    if (x.phase === 'CLOSED' && t >= since && trusted === Infinity) trusted = t;
    if (!cur && x.phase === 'LOWER_START') cur = { down: t };
    else if (cur && (x.phase === 'RAISE_START' || x.phase === 'OPEN')) { cur.up = t; if (cur.down > trusted) out.push(cur); cur = null; }
  }
  return out;
}

// Server log lines that mean something went wrong in the code, as against the run's own expected noise (the outside
// connections it refuses, the Darwin logger that is not running on this machine).
const FAULT_RE = /API error|TypeError|ReferenceError|RangeError|SyntaxError|uncaught|Unhandled|Fatal error|fault in|failed: .*(is not|cannot|undefined)/i;
const EXPECTED_RE = /server-run: outbound connection|logger not answering|LDB poll failed|CIF update failed/;
function logFaults(lines) {
  const faults = [], expected = {};
  for (const l of lines) {
    if (EXPECTED_RE.test(l)) { const k = (l.match(EXPECTED_RE) || [''])[0]; expected[k] = (expected[k] || 0) + 1; continue; }
    if (FAULT_RE.test(l)) faults.push(l.trim());
  }
  return { faults, expected };
}

// The verdict. `r` = what was measured (tools/server-run.js), `defs` = { id: definition }. Each gate: { name, ok, why }.
//   start     the server answered /health and stayed up to the end
//   pages     every crossing's page data answered 200 every time; none "unavailable" after the start-up allowance
//   errors    no 5xx and no failed request on any endpoint; /live and /triggers either 200 or 404 "Not offered"
//   streams   each crossing with push: a snapshot within 2 s of connecting, never silent > 30 s, never dropped; the
//             map's stream: a snapshot within 2 s, never silent > 90 s (the map shows "no live data" after 90 s)
//   log       no fault line in the server log
//   barrier   where the definition reads the real barrier: the page CLOSED in every poll while it was down, and at least
//             one such closure after start-up (else the gate checked nothing)
const LIMITS = { snapshotMs: 2000, crossingSilenceMs: 30e3, mapSilenceMs: 90e3 };
function verdict(r, defs) {
  const g = [];
  const gate = (name, problems) => g.push({ name, ok: !problems.length, why: problems.slice(0, 8) });
  gate('start', [...(r.up ? [] : ['the server never answered /health']), ...(r.exitedEarly ? [`the server stopped by itself: ${r.exitedEarly}`] : [])]);
  const pages = [];
  for (const id of Object.keys(defs)) {
    const p = r.pages[id] || { codes: {}, unavailableAfterStart: 0, polls: 0 };
    if (!p.polls) pages.push(`${id}: never polled`);
    for (const [c, n] of Object.entries(p.codes)) if (c !== '200') pages.push(`${id}: ${n} answer(s) ${c}`);
    if (p.unavailableAfterStart) pages.push(`${id}: "unavailable" in ${p.unavailableAfterStart} poll(s) after start-up`);
  }
  gate('pages', pages);
  const errs = [];
  for (const [k, n] of Object.entries(r.codes)) {
    const [p, c] = k.split(' ');
    if (!/^\d+$/.test(c) || +c >= 500) errs.push(`${p}: ${n} x ${c}`);
    else if (/\/(live|triggers)$/.test(p) && c !== '200' && !(c === '404' && r.notOffered[p])) errs.push(`${p}: ${n} x ${c} without "Not offered"`);
  }
  gate('errors', errs);
  const st = [];
  for (const [p, s] of Object.entries(r.streams)) {
    const map = p === '/map/stream', silence = map ? LIMITS.mapSilenceMs : LIMITS.crossingSilenceMs;
    if (s.code !== 200) { st.push(`${p}: answered ${s.code}`); continue; }
    if (!/text\/event-stream/.test(s.type || '')) st.push(`${p}: content-type ${s.type}`);
    if (s.firstSnapshotMs == null || s.firstSnapshotMs > LIMITS.snapshotMs) st.push(`${p}: first snapshot ${s.firstSnapshotMs == null ? 'never' : s.firstSnapshotMs + ' ms'}`);
    if (s.longestSilenceMs > silence) st.push(`${p}: silent ${Math.round(s.longestSilenceMs / 1000)} s`);
    if (s.drops) st.push(`${p}: dropped ${s.drops} time(s)`);
  }
  gate('streams', st);
  gate('log', r.log.faults.map(l => l.slice(0, 200)));
  const bar = [];
  for (const [id, b] of Object.entries(r.barrier || {})) {
    // a gate that saw nothing has not passed: a stretch with no real closure after start-up checks nothing
    if (!b.closures.some(c => c.polls)) bar.push(`${id}: no real barrier closure after start-up to check: a busier stretch or a longer run`);
    for (const c of b.closures) if (c.polls && c.closedPolls < c.polls) bar.push(`${id}: barrier down ${c.at}: page CLOSED in ${c.closedPolls}/${c.polls} polls`);
  }
  gate('barrier', bar);
  return { pass: g.every(x => x.ok), gates: g };
}

module.exports = { guardNetwork, shiftedDate, framesFrom, barrierClosures, logFaults, verdict, LIMITS, LOCAL_HOSTS };
