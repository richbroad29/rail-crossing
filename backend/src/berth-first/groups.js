'use strict';
// Each tracked train's group, barrier down and barrier up, read live (.scratch/yapton-logic ticket 11).
//
// A crossing's groups are the splits Rich kept in the logic tool, written into its definition (src/groups/logic.js
// checks and compiles them). This reads them for one train at a time, with the facts and the matching rule of
// src/groups/facts.js — the one definition the tool uses too:
//   1. Its type, from its timetable entry (or its headcode when none is linked), as the tool types trains.
//   2. Its barrier-down group by the type's barrier-down split, and its barrier-up group by the barrier-up split.
//   3. Each fact a split uses is read for the moment the train strikes the split's berth: a FACT once the thing it
//      measures has happened, an ESTIMATE before (from the berth it is in now: the expected seconds still to go, the
//      share of trains that go on through a berth, the usual closure length, ...), as agreed with Rich on 3 Dec:
//      "make sure your re-estimates take into account variables that have gone from estimates to facts because the
//      action has happened". Context read at the split's berth (the train ahead, the train the other way, time since
//      the barrier went up) is kept as it was read then.
//   4. Read again at each of its berth steps, when its timetable link changes, when the barrier goes up or down and when
//      a train crosses; and once more when an estimate that grows while it waits crosses a split's bin edge. Between
//      those the answer is kept: one train's reading costs its own conditions (groups x conditions look-ups), and nothing
//      here looks at another crossing.
//   5. The timing then uses the group's trigger, offset and lead (barrier down) and the barrier-up group's lag; a train
//      of a type without a split uses the type's own. Likewise its timings (ticket 17): the barrier-down group's from each
//      berth to its trigger, the barrier-up group's to the clear step's berth (the engine's projection, project() below).

//
// A train that skips its last stop (definition skippedStops: the directions it is on for; live-crossings ticket 22, Rich agreed
// 31 Dec 2026) is read as what it does, not what it was booked to do (_stopsMade below).

const F = require('../groups/facts');
const { londonMinsToDate } = require('../time-utils');

const OPPOSITE_WITHIN_MS = 15 * 60e3;
const FORECAST_CACHE_MAX = 5000;        // forecast readings kept (a day's timetable for a crossing is a few hundred)   // as the tool's data builder: the other way only counts within 15 min
const BOUND_STATES = new Set(['approaching', 'stalled', 'possible']);   // trains on a route in, towards the crossing (the tool's data counts every train that went on to cross)

// Minutes on an entry's day (fractional: half-minutes) -> ms.
const minsToMs = (mins, day) => {
  if (mins == null) return null;
  const whole = Math.floor(mins), d = londonMinsToDate(whole, day);
  return d ? d.getTime() + Math.round((mins - whole) * 60e3) : null;
};
// A timetable entry's facts as the facts read them (facts.js LIVE CONTEXT `tt`), or null without them.
const ttFacts = cif => (cif && cif.tt ? {
  stationMs: minsToMs(cif.tt.stationMins, cif.serviceDate), dwellSecs: cif.tt.dwellSecs, line: cif.tt.line,
  platform: cif.tt.platform, origin: cif.tt.origin, dest: cif.tt.dest, calls: cif.tt.calls || [],
  crossMs: minsToMs(cif.tt.crossMins, cif.serviceDate)
} : null);

class TrainGroups {
  /**
   * @param logic   src/groups/logic.js compileLogic(...).logic
   * @param routes  the crossing's compiled routes (berth-first/routes.js)
   * @param routesFile  the parsed routes file (its routes, for the route fact)
   * @param opts    { aheadGone }: the definition's engineFixes the facts read; { skipped }: null, or { dirs (Set), stationOf(dir),
   *                cancelled(cif, tiploc) } where a train that skips its last stop is timed as a passing one
   */
  constructor(logic, routes, routesFile, opts = {}) {
    this.aheadGone = opts.aheadGone === true;
    this.skipped = opts.skipped || null;
    this.stopping = new Map();        // `id|dir` -> id, of trains the barrier has shown to be stopping after all (_stopsMade)
    this.logic = logic;
    this.routes = routes;
    this.cache = new Map();   // tracked train id -> { key, until, result, snaps: { down, up } }
    this.seq = 0;             // moves on when an estimate may have become a fact for every train (barrier, a crossing)
    this.routesFile = routesFile;
    this.routeSets = null;    // made the first time a split reads the route fact
    this.reads = 0;           // readings done (for the scale measurement and the log)
    this.forecastCache = new Map();   // timetable entry key -> { key, result } (forecastGroupOf)
  }

  // Something every train's estimates may hang on has happened (the barrier went up or down, a train crossed).
  changed() { this.seq++; }

  // Forget trains no longer in view.
  keepOnly(ids) {
    for (const id of [...this.cache.keys()]) if (!ids.has(id)) this.cache.delete(id);
    for (const [k, id] of [...this.stopping]) if (!ids.has(id)) this.stopping.delete(k);
  }

  /**
   * The timetable entry of train v with the stop it skips taken out: it then has the group of a train that passes. The
   * signalling wins (Rich, 31 Dec 2026): seen running through (routes.js ranThrough: its time in the station's berth, or in the
   * earlier one that tells) it skips the stop, seen standing it makes it, and only while neither is seen do the station boards
   * decide. Where the station is beyond the crossing only the boards can say. And in the station's berth with the barrier up it is
   * stopping: the signaller has the barrier down before a train that runs through gets there (Pevensey 33 of 33, and 0 of the
   * 13 that were picked and stopped); once seen, that stands.
   * The place it comes in by (fact `line`) is then the last before the station that it doesn't skip as well.
   */
  _stopsMade(v, cif, ctx) {
    const K = this.skipped, d = v.dir, R = this.routes, path = v.entry.path, own = K.stationOf(d), key = `${v.id}|${d}`;
    if (cif.callsAtStation !== true || !cif.tt || !own) return cif;
    const ran = R.ranThrough(d, path), skips = s => ran.has(s) || K.cancelled(cif, s);
    if (!ran.has(own) && (!K.cancelled(cif, own) || R.stoodAt(d, path, ctx.now).has(own))) return cif;
    const B = ctx.barrier;
    if (B && B.trusted && B.state === 'up' && v.state !== 'crossed' && R.inStationBerth(d, v.entry.key, own)) this.stopping.set(key, v.id);
    if (this.stopping.has(key)) return cif;
    const calls = cif.tt.calls || [], line = (cif.tt.cameBy || []).find(s => !(calls.includes(s) && skips(s)));
    return { ...cif, callsAtStation: false, tt: { ...cif.tt, line: line || cif.tt.line } };
  }

  /**
   * The group of one classified train (engine._classify row v), now.
   * @param v     { id, entry, headcode, dir, state, berth }
   * @param cif   its linked timetable entry (schedule-parser shape, with .tt and .serviceDate), or null
   * @param ctx   { now (ms), view (every classified row), barrier (LiveBarrier or null) }
   * @returns { dir, type, down: {group, how}|null, up: {group, how}|null, close: {berth, offsetSecs, leadSecs}, lagSecs,
   *            timings: { down, up } (logic.js compiled timings, or null) }
   *          or null when the crossing's groups don't cover this train
   */
  groupOf(v, cif, ctx) {
    const e = v && v.entry, D = v && v.dir && this.logic.dirs[v.dir];
    if (!e || !D) return null;
    if (this.skipped && cif && this.skipped.dirs.has(v.dir)) cif = this._stopsMade(v, cif, ctx);
    const type = F.typeOf(v.headcode || '', !!cif, cif ? cif.category : null, !!(cif && cif.callsAtStation === true));
    const T = D.types[type];
    if (!T) return null;
    const now = ctx.now;
    const key = `${type}|${e.path.length}|${e.key}|${e.enteredAt}|${cif ? `${cif.uid}|${cif.estimatedCrossingMins}|${cif.serviceDate || ''}` : ''}|${this.seq}|${v.state}${this.skipped && cif && cif.tt ? `|${cif.tt.line}` : ''}`;
    let c = this.cache.get(v.id);
    if (c && c.key === key && now < c.until) return c.result;
    if (!c) { c = { snaps: {} }; this.cache.set(v.id, c); }
    if (c.type !== type) { c.snaps = {}; c.type = type; }
    this.reads++;
    let until = Infinity;
    // calls: the stations its timetable entry calls at near the crossing (null: no entry), which say which way it goes at
    // a junction ahead (its berth timings, project())
    const res = { dir: v.dir, type, down: null, up: null, close: T.close, lagSecs: T.lagSecs, timings: { down: T.timings.down, up: T.timings.up },
      calls: cif && cif.tt ? (cif.tt.calls || []) : null };
    for (const mode of ['down', 'up']) {
      const S = T[mode]; if (!S) continue;
      const L = this._context(v, cif, ctx, S, c, mode);
      const r = F.groupOfLive(S.cs, L);
      res[mode] = { group: r.group, how: r.how, read: r.read };
      until = Math.min(until, r.until);
      const g = S.groups[r.group];
      if (g && mode === 'down' && g.close) { res.close = g.close; res.timings.down = g.timings || null; }
      if (g && mode === 'up' && g.lagSecs != null) { res.lagSecs = g.lagSecs; res.timings.up = g.timings || null; }
    }
    c.key = key; c.until = until; c.result = res;
    return res;
  }

  /**
   * The barrier-down group of a FORECAST train: a timetable entry the berths have not seen (Yapton ticket 25, part 3).
   * Rich's rule of 3 Dec (ticket 11), as for any train: the first group whose every condition holds; else, of the groups
   * whose conditions on KNOWN facts hold, the one with the most trains. A forecast train has its type and its timetable's
   * facts; facts that need a berth or the trains around it are unknown; the clock (hour, day type) is read for timeMs,
   * its expected time; the type's typical times stand where a tracked train far out would use them too (the time in the
   * berth before the split's). Barrier down only: a forecast never makes a closure (berth-first D14).
   * @param cif     the timetable entry (schedule-parser shape, with .tt and .serviceDate)
   * @param dir     its direction
   * @param timeMs  its expected time (the clock facts)
   * @returns { dir, type, down: {group, how}|null, close, timings (the group's barrier-down timings), forecast: true } or
   *          null when the crossing's groups don't cover it
   */
  forecastGroupOf(cif, dir, timeMs) {
    const D = dir && this.logic.dirs[dir];
    if (!cif || !D) return null;
    const type = F.typeOf(cif.headcode || '', true, cif.category || null, cif.callsAtStation === true);
    const T = D.types[type];
    if (!T) return null;
    const S = T.down;
    const hourKey = S && S.cs.facts.some(f => f === 'hour' || f === 'dayType') ? Math.floor(timeMs / 3600e3) : 0;
    const key = `${cif.uid || cif.headcode}|${cif.serviceDate || ''}|${cif.legIndex || 0}|${dir}`, ck = `${type}|${hourKey}`;
    const c = this.forecastCache.get(key);
    if (c && c.key === ck) return c.result;
    const res = { dir, type, down: null, close: T.close, timings: T.timings.down, forecast: true };
    if (S) {
      const L = { now: timeMs, hc: cif.headcode || '', tt: ttFacts(cif), first: new Map(), path: [], cur: null, curMs: null,
        reach: () => null, next: () => false, est: S.est, atA: null, holidays: this.logic.holidays,
        others: null, barrier: null, closure: { ms: timeMs, fact: false }, route: null };
      const r = F.groupOfLive(S.cs, L);
      res.down = { group: r.group, how: r.how };
      const g = S.groups[r.group];
      if (g && g.close) { res.close = g.close; res.timings = g.timings || null; }
    }
    if (this.forecastCache.size >= FORECAST_CACHE_MAX) this.forecastCache.clear();
    this.forecastCache.set(key, { key: ck, result: res });
    return res;
  }

  // What the app knows about train v, for one split (facts.js LIVE CONTEXT). Lazy: a fact no condition uses is never
  // worked out.
  _context(v, cif, ctx, S, c, mode) {
    const e = v.entry, d = v.dir, R = this.routes, A = S.cs.atBerth, now = ctx.now, self = this;
    const first = new Map(); for (const [k, t] of e.path) if (!first.has(k)) first.set(k, t);
    const cur = e.key, curMs = e.enteredAt, onRoutes = R.onRoute(cur)[d] !== undefined;
    const reach = X => { const r = S.reach.get(X); if (!r) return null; if (cur === X) return true; if (!onRoutes) return null; return r.from.has(cur); };
    const next = X => { const r = S.reach.get(X); return !!r && r.prev.has(cur); };
    const tt = ttFacts(cif);
    const est = S.est;
    // Context read at the split's berth: once, at the reading after the train steps into it (kept until it leaves view).
    const sA = first.has(A) ? first.get(A) : null;
    if (sA != null && !c.snaps[mode] && cur === A) {
      const B = ctx.barrier ? barrierAt(ctx.barrier, sA) : null;
      const o = this._others(v, ctx), own = ownClosure(o, B, ctx.view, v.id);
      // Time since the barrier went up, at the strike: -1 if it was down for an earlier closure; down for its own (it
      // came down before this train reached A, as for many westbound trains at BH71), from the up before that.
      c.snaps[mode] = { opposite: o ? o.opposite : undefined, ahead: o ? o.ahead : undefined,
        sinceUp: B == null ? undefined : (B.downSinceMs != null && !own ? -1 : (B.lastUpMs != null ? Math.round((sA - B.lastUpMs) / 1000) : undefined)) };
    }
    const memo = {};
    const lazy = (k, fn) => (k in memo ? memo[k] : (memo[k] = fn()));
    return {
      now, hc: v.headcode || '', tt, first, path: e.path, cur, curMs, reach, next, est,
      atA: c.snaps[mode] || null,
      holidays: this.logic.holidays,
      get others() { return lazy('others', () => self._others(v, ctx)); },
      get barrier() { return lazy('barrier', () => { const B = ctx.barrier ? barrierAt(ctx.barrier, now) : null; return B && B.downSinceMs != null ? { ...B, own: ownClosure(this.others, B, ctx.view, v.id) } : B; }); },
      // Its closure's start: predicted (the type's typical time from here to the barrier coming down) until the barrier is
      // down while it has still to cross — then the moment it came down, a fact.
      get closure() { return lazy('closure', () => {
        const B = this.barrier;
        if (B && B.downSinceMs != null && B.own && v.state !== 'crossed') return { ms: B.downSinceMs, fact: true };
        const td = est.toDown ? est.toDown[cur] : undefined; return { ms: Math.max(now, td != null ? curMs + td * 1000 : now), fact: false }; }); },
      get route() { return lazy('route', () => self._route(v, d)); }
    };
  }

  // The train the other way and the train ahead, from every train's position now (as the tool's data builder reads
  // them at each strike): expected seconds to cross = the median from entering the berth to the clear step, less the
  // time already spent in it.
  _others(v, ctx) {
    const D = this.logic.dirs[v.dir], now = ctx.now;
    const rem = row => {
      const D2 = this.logic.dirs[row.dir]; if (!D2) return null;
      const ms = D2.toClearMs.get(this.routes.canon(row.berth)); if (ms == null) return null;
      return Math.max(0, ms - (now - row.entry.enteredAt));
    };
    let opp = null, gap = null;
    const mine = rem(v);
    for (const row of ctx.view) {
      if (row.id === v.id || !row.dir || !row.entry || !BOUND_STATES.has(row.state)) continue;
      const r = rem(row); if (r == null) continue;
      if (row.dir !== v.dir) { if (r <= OPPOSITE_WITHIN_MS && (opp == null || r < opp)) opp = r; }
      else if (mine != null && r < mine && (gap == null || mine - r < gap)) gap = mine - r;
    }
    if (!D) return null;
    return { opposite: opp == null ? -1 : Math.round(opp / 1000), ahead: gap == null ? -1 : Math.round(gap / 1000), mine: mine == null ? null : Math.round(mine / 1000), aheadGone: this.aheadGone };
  }

  // The learned route the train's berths so far match best (ties: the first listed); a fact once it has crossed.
  _route(v, d) {
    if (!this.routeSets) {
      this.routeSets = {};
      for (const [dd, x] of Object.entries((this.routesFile && this.routesFile.directions) || {})) {
        this.routeSets[dd] = (x.routes || []).map(r => ({ key: r.berths.join(' '), set: new Set(r.berths.map(b => this.routes.canon(b))) }));
      }
    }
    const sets = this.routeSets[d] || []; let best = null, n = 0;
    const keys = v.entry.path.map(p => p[0]);
    for (const r of sets) { let k = 0; for (const x of keys) if (r.set.has(x)) k++; if (k > n) { n = k; best = r; } }
    return best ? { key: best.key, fact: v.state === 'crossed' } : null;
  }
}

// Is the barrier, down now, down for this train's own closure? Nothing else is to cross before it: no train ahead in its
// direction, and none the other way due before it (o: the train ahead / the other way, and its own seconds to cross).
// No train has crossed since it came down either (else it is down for that one's closure, on its way up).
const ownClosure = (o, B, view, id) => !!o && !!B && B.downSinceMs != null && o.ahead === -1 && (o.opposite === -1 || (o.mine != null && o.opposite >= o.mine))
  && !(view || []).some(r => r.id !== id && r.state === 'crossed' && r.expectedMs >= B.downSinceMs);

// The barrier as it was at moment ms, from the live barrier's record of its up bit: { lastUpMs, downSinceMs } — the
// time it last came fully up and, if it was down then, since when. null before anything was heard.
function barrierAt(B, ms) {
  const h = B.history || [];
  let i = -1; for (let k = 0; k < h.length; k++) { if (h[k].ms <= ms) i = k; else break; }
  if (i < 0) return null;
  if (h[i].up) return { lastUpMs: h[i].ms, downSinceMs: null };
  let up = null; for (let k = i - 1; k >= 0; k--) if (h[k].up) { up = h[k].ms; break; }
  return { lastUpMs: up, downSinceMs: h[i].ms };
}

// Where a tracked train's timings put it: when it will strike berth `to` (its barrier-down group's trigger, or the clear
// step's berth for barrier up), from the berth it is in now (ticket 17; map standing decisions of 2 Dec). That berth's
// timing straight to `to`, from the moment it entered; and while it stays longer than trains usually do there, "now +
// the rest of the way" (the timing less the usual stay), so the time moves later and never into the past. One look-up.
// Where the berth has a timing for each way trains go at a junction ahead (ticket 17, Rich 5 Dec), the way the train's
// timetable says (does it call at that station); a train with no timetable entry (calls null) takes the berth's own
// timing (the way most trains go) until it has turned and the berths it is in say which way it went.
//   tm     the group's compiled timings (logic.js), measured to `to`
//   entry  the tracker's entry: { key (berth now, in the routes' names), enteredAt (ms), path [[key, ms], ...] }
//   calls  the stations its timetable entry calls at near the crossing, or null (no entry)
//   downMs barrier up only: when the crossing's real barrier started down, if it is down now (null otherwise). A train
//          that was already in its berth then goes when the barrier is down, not when it has "stayed its usual time"
//          (the signal before the crossing clears only once it is down): not before downMs + the berth's measured
//          seconds from the barrier starting down to the clear step (Rich, 5 Dec; Yapton BH73 60 s, BH74 83 s).
// Returns { ts, overdue, from, secs, way, afterDown } or null: no timings, a berth they don't cover, or the train already
// at or past `to`. way: 'yes' / 'no' where a junction's timing was used; afterDown: the barrier's time set it.
function project(tm, entry, nowMs, calls = null, downMs = null) {
  if (!tm || !entry) return null;
  if (entry.key === tm.to || entry.path.some(p => p[0] === tm.to)) return null;
  const row = tm.berths.get(entry.key);
  if (!row) return null;
  const ex = row[2] || null;
  const way = ex && ex.tiploc && Array.isArray(calls) ? (calls.includes(ex.tiploc) ? 'yes' : 'no') : null;
  const [secs, stay] = way ? ex[way] : row;
  const byEntry = entry.enteredAt + secs * 1000, byNow = nowMs + Math.max(0, secs - stay) * 1000;
  const byDown = ex && ex.down != null && downMs != null && entry.enteredAt <= downMs ? downMs + ex.down * 1000 : -Infinity;
  const ts = Math.max(byEntry, byNow, byDown, nowMs);
  return { ts, overdue: byNow > byEntry && byNow >= byDown, from: entry.key, secs, ...(way ? { way } : {}), ...(byDown >= ts ? { afterDown: true } : {}) };
}

module.exports = { TrainGroups, barrierAt, minsToMs, ttFacts, ownClosure, project };
