'use strict';
// The app's side of the Darwin logger's table (Yapton ticket 25, part 2; agreed by Rich 6 Dec): every 10 s, ask the
// logger (same machine, its unix socket: src/darwin-table.js serve) for the stations this app's crossings use — the
// stations their groups have board steps for — and keep each station's rows. Only the stations whose rows changed since
// the last answer come back; a station asked from 0 (first ask, or a restarted logger) that has no rows is emptied.
//
// Rich, 6 Dec: when Darwin is quiet, each train's last forecast is kept, whatever its age. So nothing here ever drops
// rows for lack of an answer: the logger not answering, still rebuilding its table after a restart, or reporting the feed
// quiet all leave the last rows as they were, and say so (status(): /health; one log line each way). A fault here can
// cost the crossings their board times (they fall back to the timetable), never the page itself: every call is caught.
//
// get(path) is the transport (a test seam; the replay gives it the table itself): resolves with the parsed JSON answer.

const http = require('http');

const ASK_TIMEOUT_MS = 3000;

function socketGet(socketPath, timeoutMs = ASK_TIMEOUT_MS) {
  return p => new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path: p, timeout: timeoutMs }, res => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', c => { b += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`logger answered ${res.statusCode}`));
        try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('logger answer is not JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`no answer in ${timeoutMs / 1000} s`)));
    req.on('error', reject);
  });
}

class DarwinBoard {
  /**
   * @param opts.socketPath  the logger's socket (config/darwin-log.json socket), or
   * @param opts.get         path -> Promise(answer) (tests, replay)
   * @param opts.log         one line per change of state (default console.log)
   */
  constructor(opts = {}) {
    this.get = opts.get || socketGet(opts.socketPath, opts.timeoutMs);
    this.log = opts.log || (m => console.log(m));
    this.tpls = [];
    this.rows = new Map();       // TIPLOC -> rows as the logger gave them
    this.canTpls = [];           // the stations whose cancelled stops are asked for (live-crossings ticket 22)
    this.cancelled = new Map();  // TIPLOC -> [[uid, ssd], ...]
    this.givesCancelled = null;  // does the logger answer them (one started before ticket 22 doesn't)
    this.run = null; this.seq = 0;
    this.lastAsked = null; this.lastAnswer = null;
    this.error = null; this.rebuilding = false; this.quiet = null; this.quietWhy = null;
    this.asks = 0; this.failures = 0;
  }

  setStations(tpls, canTpls = []) { this.tpls = [...new Set(tpls)].sort(); this.canTpls = [...new Set(canTpls)].sort(); }

  // Ask once. Resolves { changed: [TIPLOCs whose rows were replaced], cancelled: [TIPLOCs whose cancelled stops were] };
  // never rejects.
  async poll(nowMs = Date.now()) {
    if (!this.tpls.length && !this.canTpls.length) return { changed: [], cancelled: [] };
    this.lastAsked = nowMs; this.asks++;
    let a;
    try {
      a = await this._ask(this.run == null ? 0 : this.seq);
      if (a && this.run != null && a.run !== this.run) a = await this._ask(0, a.run);   // a restarted logger: everything again
    } catch (e) {
      this.failures++;
      if (!this.error) this.log(`Darwin board: logger not answering (${e.message}): keeping the last times`);
      this.error = e.message;
      return { changed: [], cancelled: [] };
    }
    if (this.error) { this.log('Darwin board: logger answering again'); this.error = null; }
    if (a.rebuilding) {
      if (!this.rebuilding) this.log('Darwin board: logger rebuilding its table: keeping the last times');
      this.rebuilding = true;
      return { changed: [], cancelled: [] };
    }
    if (this.rebuilding) { this.log('Darwin board: logger table rebuilt'); this.rebuilding = false; }
    const fresh = this.run !== a.run;
    const changed = [];
    for (const tpl of this.tpls) {
      const got = a.stations && a.stations[tpl];
      if (got) { this.rows.set(tpl, got); changed.push(tpl); } else if (fresh && this.rows.has(tpl)) { this.rows.delete(tpl); changed.push(tpl); }
    }
    const cancelled = [], can = a.cancelled;
    if (this.canTpls.length && this.givesCancelled !== !!can) { if (!can) this.log('Darwin board: the logger does not say which stops are cancelled (restart rail-darwin-log): trains are timed by their booked stops until the signalling shows otherwise'); this.givesCancelled = !!can; }
    for (const tpl of can ? this.canTpls : []) {
      if (can[tpl]) { this.cancelled.set(tpl, can[tpl]); cancelled.push(tpl); } else if (fresh && this.cancelled.has(tpl)) { this.cancelled.delete(tpl); cancelled.push(tpl); }
    }
    this.run = a.run; this.seq = a.seq; this.lastAnswer = nowMs;
    const q = !!a.quiet;
    if (q !== this.quiet) {
      if (q) this.log(`Darwin board: feed quiet (${a.quietWhy || 'the logger says so'}): keeping each train's last forecast`);
      else if (this.quiet != null) this.log('Darwin board: feed back');
      this.quiet = q;
    }
    this.quietWhy = a.quietWhy || null;
    return { changed, cancelled };
  }

  async _ask(since, expectRun) {
    const a = await this.get(`/board?tpl=${this.tpls.join(',')}&since=${since}${this.canTpls.length ? `&can=${this.canTpls.join(',')}` : ''}`);
    if (!a || typeof a !== 'object' || typeof a.run !== 'string' || typeof a.seq !== 'number') throw new Error('logger answer has no run/seq');
    if (expectRun && a.run !== expectRun) throw new Error('logger restarted twice in one ask');
    return a;
  }

  // The rows of the given stations, as last answered ({ TIPLOC: rows }; stations with none left out).
  rowsFor(tpls) {
    const out = {};
    for (const t of tpls) if (this.rows.has(t)) out[t] = this.rows.get(t);
    return out;
  }

  // The trains whose stop is cancelled at the given stations, as last answered.
  cancelledFor(tpls) {
    const out = {};
    for (const t of tpls) if (this.cancelled.has(t)) out[t] = this.cancelled.get(t);
    return out;
  }

  status(nowMs = Date.now()) {
    let n = 0; for (const r of this.rows.values()) n += r.length;
    return {
      stations: this.tpls.length, rows: n, run: this.run,
      lastAnswer: this.lastAnswer == null ? null : new Date(this.lastAnswer).toISOString(),
      answerAgeSecs: this.lastAnswer == null ? null : Math.round((nowMs - this.lastAnswer) / 1000),
      error: this.error, rebuilding: this.rebuilding, quiet: !!this.quiet, quietWhy: this.quietWhy,
      asks: this.asks, failures: this.failures,
      ...(this.canTpls.length ? { cancelledStops: this.givesCancelled ? [...this.cancelled.values()].reduce((a, l) => a + l.length, 0) : null } : {})
    };
  }
}

module.exports = { DarwinBoard, socketGet, ASK_TIMEOUT_MS };
