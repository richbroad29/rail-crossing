'use strict';
// Unlinked trains (Yapton ticket 26; Rich's answer to ticket 06, 4 Dec): a train the timetable doesn't say crosses here
// (no entry linked, any type) is decided at each berth, in order:
//   1. its timetable on the day (every day it has been running on) has an entry for its headcode that visits the
//      crossing's area and doesn't cross here,
//      and none that crosses here its way -> OFF: not timed, not listed (goesElsewhere, here). At every berth, inside the
//      last junction too (6U88, 22 Nov: past it into Ford's platform, then reversed);
//   2. else its own PAST RUNS from this berth (same direction and headcode, earlier days, within PAST_WINDOW_MINS of the
//      time of day; the last RECENT_DAYS if PAST_MIN_RUNS+, else every day kept if PAST_MIN_RUNS+): timed if at least
//      CUT of them crossed - a run counts as crossed only if it crossed still carrying the headcode it had at this berth
//      (1C52 runs to Bognor and comes back an hour later as 1C67: counted under any name, 104 of 109 trains the 7 Dec
//      simulation timed that never crossed were that);
//   3. else its TYPE'S SHARE at this berth (unlinked runs not taken off by step 1, from days linked against their own
//      timetable): SHARE_MIN+ of its type, else SHARE_MIN+ of all unlinked; timed if at least CUT crossed;
//   4. else "possible" until the last junction, as before.
// Thresholds: Rich's 50% (rule 3, 4 Dec); 3 runs, an hour, 30 days, 10 trains set by Claude and not objected to.
// One implementation for every crossing. The facts are the day's parse (schedule-parser timetableDays); the history is
// the engine's own run records (RunHistory), one per train and direction, written when the run ends.

const LONDON_HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false });
const LONDON_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
const EARLY_HOUR = 4;   // first seen before 04:00 London: a late run of the day before's working may be what it is

const F = require('../groups/facts');
const { PackedLists } = require('./packed-lists');

const PAST_WINDOW_MINS = 60, PAST_MIN_RUNS = 3, RECENT_DAYS = 30, SHARE_MIN = 10, CUT = 0.5;
const { KEEP_DAYS } = require('../retention');   // every log's retention: the history read at startup, and kept while running

// London day number and minute of day of a moment. The offset from UTC is looked up once per UTC hour.
const offsetCache = new Map();
const LONDON_PARTS = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
function londonOffsetMs(ms) {
  const h = Math.floor(ms / 3600e3);
  let off = offsetCache.get(h);
  if (off === undefined) {
    const p = Object.fromEntries(LONDON_PARTS.formatToParts(new Date(h * 3600e3)).map(x => [x.type, x.value]));
    off = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - h * 3600e3;
    if (offsetCache.size > 5000) offsetCache.clear();
    offsetCache.set(h, off);
  }
  return off;
}
function londonDayMin(ms) {
  const local = ms + londonOffsetMs(ms);
  const n = Math.floor(local / 864e5);
  return { n, mod: Math.floor((local - n * 864e5) / 60e3) };
}
const circ = (a, b) => { const d = Math.abs(a - b); return Math.min(d, 1440 - d); };
const typeOf = label => F.typeOf(label || '', false);

// A crossing's history of unlinked-train decisions' evidence, from run records:
//   { crossing, day, dir, id, berths: [[berth, ms, label], ...] (outside the last junction, first time in each),
//     crossedAt (ms of its clear step) | null, crossedAs (its label then), linked, off, linkKnown (false: the day was
//     linked against another day's timetable - left out of the type share) }
// past:  dir|berth|label -> visits, each one number ((day * 1440 + minute) * 4 + crossed as this label (1) + crossed at all (2))
// share: dir|berth|type and dir|berth|* -> day, runs, crossed as this label, again and again; unlinked runs only
// Both are held packed (packed-lists.js); the runs added since the last packing are held loose beside them, in the same
// shape, and every question is asked of both. Packed at startup, once a day (prune), and whenever LOOSE_MAX visits are loose.
// A decision reads one key's visits (a train's own, <= ~2 a day for KEEP_DAYS) and two keys' day totals: bounded.
const LOOSE_MAX = 50000;
class RunHistory {
  constructor() { this.records = 0; this.visits = 0; this.past = PackedLists.EMPTY; this.share = PackedLists.EMPTY; this._loosen(); }

  _loosen() { this.newPast = new Map(); this.newShare = new Map(); this.loose = 0; }

  add(rec) {
    if (!rec || !Array.isArray(rec.berths) || !rec.dir) return;
    this.records++;
    const forShare = !rec.linked && !rec.off && rec.linkKnown !== false;
    for (const [b, ms, label] of rec.berths) {
      if (!b || !Number.isFinite(ms)) continue;
      const { n, mod } = londonDayMin(ms);
      const xAny = rec.crossedAt != null && rec.crossedAt > ms, xSame = xAny && rec.crossedAs === label;
      const k = `${rec.dir}|${b}|${label}`;
      let a = this.newPast.get(k); if (!a) this.newPast.set(k, (a = []));
      a.push((n * 1440 + mod) * 4 + (xSame ? 1 : 0) + (xAny ? 2 : 0));
      this.visits++; this.loose++;
      if (!forShare) continue;
      for (const t of [typeOf(label), '*']) {
        const sk = `${rec.dir}|${b}|${t}`;
        let m = this.newShare.get(sk); if (!m) this.newShare.set(sk, (m = []));
        let i = 0; while (i < m.length && m[i] !== n) i += 3;
        if (i === m.length) m.push(n, 0, 0);
        m[i + 1]++; if (xSame) m[i + 2]++;
      }
    }
    if (this.loose >= LOOSE_MAX) this.pack();
  }
  addAll(recs) { for (const r of recs || []) this.add(r); return this.pack(); }

  // Everything loose into the packed store; with `lo`, forgetting the days before it.
  pack(lo = -Infinity) {
    const visitsFrom = l => { let i = 0; while (i < l.length && l[i] >= lo * 5760) i++; return i === l.length ? l : l.filter(v => v >= lo * 5760); };
    const daysFrom = l => { const out = []; for (let i = 0; i < l.length; i += 3) if (l[i] >= lo) out.push(l[i], l[i + 1], l[i + 2]); return out; };
    const all = lo === -Infinity;
    this.past = this.past.merged(this.newPast, all ? null : visitsFrom);
    this.share = this.share.merged(this.newShare, all ? null : daysFrom);
    this._loosen();
    return this;
  }

  // Forget evidence older than KEEP_DAYS (run once a day).
  prune(nowMs) { this.pack(londonDayMin(nowMs).n - KEEP_DAYS); }

  // A key's lists: the packed one, then the loose one.
  _of(packed, loose, key) { return [packed.get(key), loose.get(key)].filter(Boolean); }

  /**
   * Steps 2 and 3 for an unlinked train carrying `label`, in `berth`, direction `dir`, at nowMs.
   * @returns { timed, by: 'past runs' | 'type share' | 'all unlinked' | 'no data', runs, crossed }
   * opts.anyName: count a past run as crossed under any name (the rule NOT built; for comparison).
   */
  decide(dir, berth, label, nowMs, opts = {}) {
    const { n, mod } = londonDayMin(nowMs);
    const res = (by, runs, crossed) => ({ timed: runs > 0 && crossed / runs >= CUT, by, runs, crossed });
    let all = 0, allX = 0, rec = 0, recX = 0;
    for (const visits of this._of(this.past, this.newPast, `${dir}|${berth}|${label}`)) for (const v of visits) {
      const vn = Math.floor(v / 5760), vm = Math.floor(v / 4) % 1440;
      if (vn >= n || vn < n - KEEP_DAYS || circ(vm, mod) > PAST_WINDOW_MINS) continue;
      const x = opts.anyName ? (v & 2) : (v & 1);
      all++; if (x) allX++;
      if (vn >= n - RECENT_DAYS) { rec++; if (x) recX++; }
    }
    if (rec >= PAST_MIN_RUNS) return res('past runs', rec, recX);
    if (all >= PAST_MIN_RUNS) return res('past runs', all, allX);
    const sum = key => {
      let t = 0, x = 0;
      for (const m of this._of(this.share, this.newShare, key)) for (let i = 0; i < m.length; i += 3) if (m[i] < n && m[i] >= n - KEEP_DAYS) { t += m[i + 1]; x += m[i + 2]; }
      return [t, x];
    };
    const [tt, tx] = sum(`${dir}|${berth}|${typeOf(label)}`);
    if (tt >= SHARE_MIN) return res('type share', tt, tx);
    const [at, ax] = sum(`${dir}|${berth}|*`);
    if (at >= SHARE_MIN) return res('all unlinked', at, ax);
    return { timed: false, by: 'no data', runs: 0, crossed: 0 };
  }
}

const dayBefore = d => new Date(Date.parse(`${d}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
const dayAfter = d => new Date(Date.parse(`${d}T12:00:00Z`) + 864e5).toISOString().slice(0, 10);

/**
 * Step 1. `facts` = the crossing's step 1 facts ({ days: { [London date]: { cross: { hc: [dirs] }, else: { hc: n } } } }),
 * `names` = every headcode the train has carried, `dir` its direction here, `firstMs` when it first appeared on a route
 * that way, `nowMs` now. "On the day" = every London date it has been running on, from firstMs to now; the day before
 * firstMs's too only if that was before 04:00 (a Saturday entry must not speak for a Sunday train: 1C13, 29 Nov). Every
 * date, not only the first: a train first seen the evening before (standing overnight, or taken by the tracker for one
 * that was: 6U88 ran into 2S93's platform at Littlehampton 00:57 on 22 Nov and kept its 21 Nov 23:25 first sighting)
 * runs on the timetable of the day it moves on. Any date's entry crossing here its way keeps it; a date the facts don't
 * hold says nothing (they hold the parse day, the day before and the day after: at most MAX_DAYS dates are read).
 */
const MAX_DAYS = 4;
function goesElsewhere(facts, names, dir, firstMs, nowMs = firstMs) {
  if (!facts || !facts.days || !Array.isArray(names) || !names.length || !Number.isFinite(firstMs)) return false;
  const first = LONDON_DAY.format(new Date(firstMs));
  const last = Number.isFinite(nowMs) && nowMs > firstMs ? LONDON_DAY.format(new Date(nowMs)) : first;
  const days = Number(LONDON_HOUR.format(new Date(firstMs))) % 24 < EARLY_HOUR ? [dayBefore(first), first] : [first];
  while (days[days.length - 1] < last && days.length < MAX_DAYS) days.push(dayAfter(days[days.length - 1]));
  if (days[days.length - 1] < last) days.push(last);
  let elsewhere = false;
  for (const d of days) {
    const f = facts.days[d];
    if (!f) continue;
    for (const h of names) {
      const c = f.cross && f.cross[h];
      if (c && c.includes(dir)) return false;
      if (f.else && f.else[h]) elsewhere = true;
    }
  }
  return elsewhere;
}

module.exports = { goesElsewhere, EARLY_HOUR, RunHistory, londonDayMin, KEEP_DAYS, PAST_WINDOW_MINS, PAST_MIN_RUNS, RECENT_DAYS, SHARE_MIN, CUT };
