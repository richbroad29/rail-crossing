'use strict';
// The Darwin logger's table (Yapton ticket 25, part 1; agreed by Rich 6 Dec): for every station in the country, each
// train's latest forecast and actual departure, as Darwin's push feed last gave them. Kept by the logger
// (src/darwin-logger.js) because it is the account's only reader of the feed, and the feed sends a forecast only when it
// changes by a minute or more: a reader that starts fresh has no forecast for most trains (60-92% of departures due in
// the next 3 h had their latest forecast published over an hour earlier; ticket 25 research). So the table is rebuilt
// from the logger's own hourly files when it restarts (rebuild), and the app asks it, on the same machine, for only the
// stations its crossings use (serve: a unix socket; answer: only stations whose rows changed since the app last asked).
//
// One row per train per calling location with a departure (Darwin TS Location with wtd or ptd and a dep): booked
// departure (working time, else public), public time, latest forecast `et`, actual `at`, and "delayed" (Darwin's unknown
// delay). Times are kept exactly as Darwin wrote them (London wall clock, HH:MM): the app dates them against its own
// timetable entry (a message about a train can come a day ahead, so the logger can't always tell which day a time is).
// Today's and the next service day's trains are kept; a train of an earlier service day goes once it has not been
// heard of for 2 h (prune). Measured on 4 Dec's real logs (Mac): 300,566 rows, 36,516 trains, 3,763 locations, 25 MB.
// Rows are packed into one number each (plain objects took 85 MB, against the logger's 200 MB cap).
//
// Cancelled stops (live-crossings ticket 22, Rich agreed 31 Dec 2026): a train told to skip a stop comes as a new `schedule`
// message with that location marked can="true"; the forecasts (TS) never say so. Kept apart from the rows, as station -> the
// trains whose every call there is cancelled in the latest schedule message (that is how a stop is put back too), and answered
// apart (`can=`), so that a crossing that doesn't ask for them gets the answer it always had.
//
// "Quiet" (Rich, 6 Dec): no message for 30 s, or the newest message over 60 s behind Darwin's clock — for /health and
// the log only; the app keeps each train's last forecast whatever its age.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const http = require('http');
const { londonDateStamp } = require('./time-utils');

const QUIET_SILENT_MS = 30e3, QUIET_BEHIND_MS = 60e3;
const PRUNE_IDLE_MS = 2 * 3600e3;    // an earlier service day's train not heard of for this long has finished
const REBUILD_HOURS = 30;            // the hourly files read at a restart: today's trains' messages, some sent the day before

const isCancelled = L => L.can === true || String(L.can || '').toLowerCase() === 'true';
const CALLS = ['OR', 'OPOR', 'IP', 'OPIP', 'DT', 'OPDT'];   // a schedule message's calls (PP: a place it passes)
const arr = x => (x == null ? [] : Array.isArray(x) ? x : [x]);

// ---- one row as one number: booked half-minutes+1 (12 bits), public minutes+1, et minutes+1, at minutes+1 (11 bits
// each), delayed (1 bit): 46 bits, exact in a double. 0 = none.
const B11 = 2048;
function halfOf(s) {                          // "HH:MM" or "HH:MM:SS" -> half-minutes of the day + 1, else 0
  if (typeof s !== 'string' || s.length < 5) return 0;
  const h = Number(s.slice(0, 2)), m = Number(s.slice(3, 5)), sec = s.length >= 8 ? Number(s.slice(6, 8)) : 0;
  if (!(h >= 0 && h < 24 && m >= 0 && m < 60)) return 0;
  return (h * 60 + m) * 2 + (sec >= 30 ? 1 : 0) + 1;
}
const minOf = s => { const x = halfOf(s); return x ? ((x - 1) >> 1) + 1 : 0; };   // minutes of the day + 1, else 0
const pack = (w, p, e, a, dl) => (((w * B11 + p) * B11 + e) * B11 + a) * 2 + (dl ? 1 : 0);
function unpack(v) {
  const dl = v % 2; let x = (v - dl) / 2;
  const a = x % B11; x = (x - a) / B11;
  const e = x % B11; x = (x - e) / B11;
  const p = x % B11; const w = (x - p) / B11;
  return { w, p, e, a, dl: dl === 1 };
}
const pad = n => String(n).padStart(2, '0');
const hhmm = m => (m ? `${pad(Math.floor((m - 1) / 60))}:${pad((m - 1) % 60)}` : null);
const hhmmHalf = w => { if (!w) return null; const h = w - 1, mins = h >> 1; return `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}${h & 1 ? ':30' : ''}`; };

class DarwinTable {
  constructor() {
    this.trains = new Map();     // rid -> { rid, uid, ssd, last (receive ms of its latest message) }
    this.stations = new Map();   // TIPLOC -> Map rid -> packed row
    this.changed = new Map();    // TIPLOC -> seq of its last change
    this.cancelled = new Map();  // TIPLOC -> Set of rids whose stop there is cancelled
    this.cancelledChanged = new Map();   // TIPLOC -> seq of its last change
    this.seq = 0;                // one per message applied (and per prune that changed anything)
    this.run = new Date().toISOString();   // a new table (a restarted logger): the app asks from 0 again
    this.rebuilding = false;
    this.lastRx = null; this.lastTs = null;   // the latest message: when it arrived, and Darwin's own time on it
    this.rows = 0;
  }

  // One Push Port message (the `d` of a log line), received at rxMs. Returns the rows it changed.
  apply(d, rxMs) {
    if (!d || typeof d !== 'object') return 0;
    this.seq++;
    this.lastRx = rxMs;
    const ts = Date.parse(d.ts);
    this.lastTs = Number.isFinite(ts) ? ts : this.lastTs;
    let n = 0;
    for (const part of [d.uR, d.sR]) {
      if (!part) continue;
      for (const s of arr(part.schedule)) n += this._schedule(s, rxMs);
      for (const ts of arr(part.TS)) {
        if (!ts || !ts.rid) continue;
        let T = this.trains.get(ts.rid);
        if (!T) { T = { rid: ts.rid, uid: ts.uid || null, ssd: ts.ssd || null, last: rxMs }; this.trains.set(ts.rid, T); }
        T.last = rxMs;
        for (const L of arr(ts.Location)) {
          const dep = L && L.dep, w = halfOf(L && (L.wtd || L.ptd));
          if (!dep || !w || !L.tpl) continue;
          let S = this.stations.get(L.tpl);
          if (!S) { S = new Map(); this.stations.set(L.tpl, S); }
          const had = S.get(T.rid), o = had == null ? null : unpack(had);
          const e = dep.et ? minOf(dep.et) : (o ? o.e : 0);
          const a = dep.at ? minOf(dep.at) : (dep.atRemoved === 'true' || !o ? 0 : o.a);
          const v = pack(w, minOf(L.ptd), e, a, dep.delayed === 'true');
          if (v === had) continue;
          if (had == null) this.rows++;
          S.set(T.rid, v);
          this.changed.set(L.tpl, this.seq);
          n++;
        }
      }
    }
    return n;
  }

  // One schedule message: the whole journey as it now stands. Returns how many stations' cancelled stops it changed.
  _schedule(s, rxMs) {
    if (!s || !s.rid) return 0;
    const at = new Map();                       // station -> is every call there cancelled?
    for (const k of CALLS) for (const L of arr(s[k])) if (L && L.tpl) at.set(L.tpl, isCancelled(L) && at.get(L.tpl) !== false);
    let n = 0;
    for (const [tpl, can] of at) {
      let S = this.cancelled.get(tpl);
      if (can === !!(S && S.has(s.rid))) continue;
      if (can) {
        if (!S) { S = new Set(); this.cancelled.set(tpl, S); }
        if (!this.trains.has(s.rid)) this.trains.set(s.rid, { rid: s.rid, uid: s.uid || null, ssd: s.ssd || null, last: rxMs });
        S.add(s.rid);
      } else { S.delete(s.rid); if (!S.size) this.cancelled.delete(tpl); }
      this.cancelledChanged.set(tpl, this.seq);
      n++;
    }
    const T = this.trains.get(s.rid); if (T) T.last = rxMs;
    return n;
  }

  // Drop the trains of an earlier service day (London) not heard of for 2 h. Returns how many went.
  prune(nowMs = Date.now()) {
    const today = londonDateStamp(new Date(nowMs)), gone = new Set();
    for (const [rid, T] of this.trains) if (T.ssd && T.ssd < today && nowMs - T.last > PRUNE_IDLE_MS) gone.add(rid);
    if (!gone.size) return 0;
    this.seq++;
    for (const [tpl, S] of this.stations) {
      let k = 0;
      for (const rid of S.keys()) if (gone.has(rid)) { S.delete(rid); k++; }
      if (!k) continue;
      this.rows -= k;
      this.changed.set(tpl, this.seq);
      if (!S.size) this.stations.delete(tpl);
    }
    for (const [tpl, S] of this.cancelled) {
      let k = 0;
      for (const rid of S) if (gone.has(rid)) { S.delete(rid); k++; }
      if (k) this.cancelledChanged.set(tpl, this.seq);
      if (!S.size) this.cancelled.delete(tpl);
    }
    for (const rid of gone) this.trains.delete(rid);
    return gone.size;
  }

  tpls() { return [...this.stations.keys()]; }

  // The rows of each asked station whose rows changed after `since` (the `seq` of the app's last answer; 0: all), and,
  // given the time, whether the feed is quiet (the app logs it and shows it on /health). canTpls: the stations whose cancelled
  // stops are asked for, answered the same way: { TIPLOC: [[uid, ssd], ...] }, only those that changed after `since`.
  answer(tpls, since = 0, nowMs = null, canTpls = null) {
    const stations = {};
    for (const tpl of tpls) {
      const c = this.changed.get(tpl);
      if (c == null || c <= since) continue;
      const S = this.stations.get(tpl), rows = [];
      if (S) for (const [rid, v] of S) {
        const T = this.trains.get(rid), u = unpack(v);
        rows.push({ rid, uid: T ? T.uid : null, ssd: T ? T.ssd : null, booked: hhmmHalf(u.w), ptd: hhmm(u.p), et: hhmm(u.e), at: hhmm(u.a), delayed: u.dl });
      }
      stations[tpl] = rows;
    }
    let cancelled = null;
    if (canTpls && canTpls.length) {
      cancelled = {};
      for (const tpl of canTpls) {
        const c = this.cancelledChanged.get(tpl);
        if (c == null || c <= since) continue;
        cancelled[tpl] = [...(this.cancelled.get(tpl) || [])].map(rid => this.trains.get(rid)).filter(T => T && T.uid && T.ssd).map(T => [T.uid, T.ssd]);
      }
    }
    const q = nowMs == null ? null : this.health(nowMs);
    return { run: this.run, seq: this.seq, rebuilding: this.rebuilding, ...(q ? { quiet: q.quiet, quietWhy: q.quietWhy } : {}), stations, ...(cancelled ? { cancelled } : {}) };
  }

  health(nowMs = Date.now()) {
    let quietWhy = null;
    if (this.lastRx == null) quietWhy = 'nothing heard yet';
    else if (nowMs - this.lastRx > QUIET_SILENT_MS) quietWhy = `no message for ${Math.round((nowMs - this.lastRx) / 1000)} s`;
    else if (this.lastTs != null && this.lastRx - this.lastTs > QUIET_BEHIND_MS) quietWhy = `newest message ${Math.round((this.lastRx - this.lastTs) / 1000)} s behind Darwin`;
    return {
      run: this.run, rebuilding: this.rebuilding, rows: this.rows, trains: this.trains.size, stations: this.stations.size, seq: this.seq,
      cancelledStops: [...this.cancelled.values()].reduce((a, S) => a + S.size, 0),
      lastRx: this.lastRx == null ? null : new Date(this.lastRx).toISOString(), lastTs: this.lastTs == null ? null : new Date(this.lastTs).toISOString(),
      quiet: quietWhy != null, quietWhy
    };
  }
}

// The logger's hourly files (darwin-<YYYY-MM-DD>T<HH>Z[-n].jsonl.br) whose hour ends after fromMs and starts no later
// than toMs (live there are none later; a replay or a measurement has them), in the order they were written: hour by
// hour, the hour's first file before its -2, -3 (a restart within the hour).
function logFiles(dir, fromMs, toMs = Infinity) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    const m = /^darwin-(\d{4}-\d{2}-\d{2}T\d{2})Z(?:-(\d+))?\.jsonl\.br$/.exec(f);
    if (!m) continue;
    const hourMs = Date.parse(`${m[1]}:00:00Z`);
    if (hourMs + 3600e3 <= fromMs || hourMs > toMs) continue;
    out.push({ f: path.join(dir, f), hourMs, n: m[2] ? Number(m[2]) : 1 });
  }
  return out.sort((a, b) => a.hourMs - b.hourMs || a.n - b.n).map(x => x.f);
}

// Each line of one hourly file, as it is decompressed (no more than a chunk held at once). A file cut short (the logger
// stopped while writing it) is read up to its last flush. Small (16 KB) chunks in and out: most of a rebuild's memory is
// decompression buffers outside the JS heap, not the table (measure a restart's peak on the server, not on the Mac).
function readLines(file, onLine) {
  return new Promise(resolve => {
    const z = zlib.createBrotliDecompress({ chunkSize: 16384 });
    let rest = '', done = false;
    const end = () => { if (done) return; done = true; if (rest) { try { onLine(rest); } catch (e) { /* a broken last line */ } } resolve(); };
    z.on('data', buf => {
      const parts = (rest + buf.toString('utf8')).split('\n');
      rest = parts.pop();
      for (const l of parts) if (l) { try { onLine(l); } catch (e) { /* one bad line */ } }
    });
    z.on('error', () => { rest = ''; end(); });
    z.on('end', end);
    const rs = fs.createReadStream(file, { highWaterMark: 16384 });
    rs.on('error', () => end());
    rs.pipe(z);
  });
}

// A restarted logger's table: its own hourly files of the last `hours`, each message at its receive time (none after
// nowMs), then pruned.
async function rebuild(table, dir, nowMs = Date.now(), hours = REBUILD_HOURS) {
  const t0 = Date.now(), files = logFiles(dir, nowMs - hours * 3600e3, nowMs);
  let lines = 0;
  table.rebuilding = true;
  try {
    for (const f of files) {
      await readLines(f, l => {
        const j = JSON.parse(l);
        if (!j || !j.d) return;
        const rx = Date.parse(j.rx);
        if (rx > nowMs) return;
        lines++;
        table.apply(j.d, rx);
      });
    }
    table.prune(nowMs);
  } finally { table.rebuilding = false; }
  return { files: files.length, lines, secs: (Date.now() - t0) / 1000 };
}

const tplList = (u, name) => (u.searchParams.get(name) || '').split(',').filter(t => /^[A-Z0-9]{1,8}$/.test(t)).slice(0, 5000);

// The answer to the app, on a unix socket (this machine only; nothing outside it can reach a socket file):
//   GET /board?tpl=FORD,BRHM&since=<seq>   answer(): the stations whose rows changed since the app's last answer
//        &can=PVNSYAW                      and the trains whose stop there is cancelled, where that changed
//   GET /health                            health() + extra() (the logger's own counts)
// Resolves with the listening server.
function serve(table, socketPath, extra = () => ({})) {
  return new Promise((resolve, reject) => {
    try { fs.unlinkSync(socketPath); } catch (e) { /* none left from a previous run */ }
    const srv = http.createServer((req, res) => {
      let body, status = 200;
      try {
        const u = new URL(req.url, 'http://local');
        if (req.method === 'GET' && u.pathname === '/board') {
          body = table.answer(tplList(u, 'tpl'), Number(u.searchParams.get('since')) || 0, Date.now(), tplList(u, 'can'));
        } else if (req.method === 'GET' && u.pathname === '/health') {
          body = { ...table.health(Date.now()), ...extra() };
        } else { status = 404; body = { error: 'not found' }; }
      } catch (e) { status = 500; body = { error: e.message }; }
      const out = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
      res.end(out);
    });
    srv.on('error', reject);
    srv.listen(socketPath, () => {
      try { fs.chmodSync(socketPath, 0o600); } catch (e) { /* left as made */ }
      resolve(srv);
    });
  });
}

module.exports = { DarwinTable, tplList, logFiles, readLines, rebuild, serve, halfOf, minOf, pack, unpack, REBUILD_HOURS };
