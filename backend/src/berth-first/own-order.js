'use strict';
// A train the crossing sees more than once: its own timetable, followed in order (engine fix `inOrder`; Rich, 26 Dec 2026:
// a train that comes back should be treated as it would be if it went just one way).
//
// A timetable run (one uid on one date) lists every crossing it makes, both ways, in order. link.js picks the entry NEAREST
// IN TIME, which is right for a train that crosses once and wrong for one that comes back: rail cleaning (3S93, 3S97) and
// shuttles (2Q53) run up to hours early, so the nearest entry is often one they have already used, or none. Then the page
// counts down to a crossing that never comes, or knows nothing of the one that does. Yapton, 20 Nov - 2 Dec 2026: 63 real
// returns, all 63 the next one on the train's own list; 42 of the 45 false countdowns after a crossing had nothing left on it.
//
// So: each crossing is ticked off as the train makes it, against the entry it was linked to (`tick`). Once a run has
// started,
//   - an entry ticked off, or booked before the last one ticked off, is never used again;
//   - the next entry on the run's list is its train's however late it comes, and up to two hours early (link.js), and is expected at the last crossing
//     + the booked gap between the two while it runs early (`next`, `_expect`);
//   - one further on is not, unless the next is the other way (then a crossing was missed, and the usual rules apply);
//   - with nothing left to come, a train seen on an approach again is not counted down to until it has passed the last place
//     it could turn off (`nothingLeft`; engine.js _relink).
// A run that hasn't started keeps link.js's own rules: a different train of the same number (1S70 at 23:00 and at 07:56) is
// another run. Ticks are not kept over a restart: the crossings the log gives back are paired in booked order, as without this.

const { entryKey, LATE_MS } = require('./link');

const RETURN_MS = 12 * 3600e3;       // a run's next crossing comes within this of its last; a number seen again later is another day's
const EARLIEST_MS = 8 * 3600e3;      // the furthest ahead of its time an entry can be a train's (timing.js CROSSED_EARLY_MS)
const KEEP_MS = 24 * 3600e3;         // as timing.js CROSSINGS_MADE_KEEP_MS
const TURN_MS = 15 * 60e3;           // a train that is late turns round in this, or in its booked gap if shorter
const NONE = { made: new Map(), next: new Map(), over: new Set(), after: new Map() };

const runOf = e => (e.uid ? `${e.uid}|${e.serviceDate || ''}` : null);

class OwnOrder {
  constructor(timing) {
    this.timing = timing;
    this.ticks = new Map();                  // entryKey -> { ms, name: `${headcode}|${direction}` the crossing was made under }
    timing.ownTicks = this.ticks;            // read by timing.js _crossedAtByEntry
    this.version = 0;
  }

  // The tracked train linked to `links`' entry has made its clear step on `dir` at `ms`, as `headcode`.
  tick(links, id, dir, headcode, ms) {
    let entry = null;
    for (const [rec, l] of links) {
      if (l.id !== id) continue;
      const e = l.kind === 'cif' ? rec : this.timing._boardTwin(rec, dir);
      if (e && e.direction === dir && (!entry || l.kind === 'cif')) entry = e;
    }
    for (const [k, t] of this.ticks) if (ms - t.ms > KEEP_MS) this.ticks.delete(k);
    if (!entry || this.ticks.has(entryKey(entry, 'cif'))) return;
    this.ticks.set(entryKey(entry, 'cif'), { ms, name: `${headcode}|${dir}` });
    this.version++;
  }

  // Every started run's place on its list. made: entry -> when it was crossed; next: entry -> when it should cross;
  // over: entries that can't be made any more; after: entry further on -> the direction of the run's next one.
  // Worked out again only when a crossing or the timetable has changed.
  read(now) {
    const T = this.timing, c = this.cache;
    if (c && c.list === T.scheduleTrains && c.crossings === T.crossingsNoted && c.version === this.version) return c.out;
    const made = T._crossedAtByEntry(now), out = made.size ? { made, next: new Map(), over: new Set(), after: new Map() } : NONE;
    if (made.size) {
      const runs = new Map();
      for (const e of made.keys()) { const r = runOf(e); if (r) runs.set(r, []); }
      for (const e of T.scheduleTrains) { const r = runOf(e); if (r && runs.has(r)) runs.get(r).push(e); }
      for (const legs of runs.values()) {
        if (legs.length < 2) continue;
        legs.sort((a, b) => a.estimatedCrossingMins - b.estimatedCrossingMins);
        const last = legs.reduce((a, e) => (made.has(e) && (!a || made.get(e) >= made.get(a)) ? e : a), null), i = legs.indexOf(last);
        let next = null;
        legs.forEach((e, k) => {
          if (made.has(e)) return;
          if (k < i) { out.over.add(e); return; }
          const gap = (e.estimatedCrossingMins - last.estimatedCrossingMins) * 60e3;
          if (!next) { next = e; if (gap <= RETURN_MS) out.next.set(e, this._expect(last, made.get(last), e, gap)); return; }
          out.after.set(e, next.direction);
        });
      }
    }
    // a crossing stamped a second or two ahead of the clock counts once the clock reaches it: don't hold on to this answer
    const t = now.getTime(), ahead = [...T.crossingsMade.values()].some(l => l[l.length - 1] > t);
    this.cache = ahead ? null : { list: T.scheduleTrains, crossings: T.crossingsNoted, version: this.version, out };
    return out;
  }

  // When the crossing after `last` (made at `ms`, booked `gap` before `e`) should come. Ahead of its times a train stays ahead:
  // the last one + the booked gap. Behind them it makes the time up while it stands: its booked time, or TURN_MS after the
  // last one (or the gap, if shorter) where that has gone. Real next crossings, 20 Nov - 2 Dec 2026, half of them no
  // further out than: Yapton (61) booked time 52 min, this 8; Polegate, Pevensey, Wallsend, Newhaven Town (96) 52 and 14.
  _expect(last, ms, e, gap) {
    const T = this.timing, was = T._scheduleTimeToDate(last.estimatedCrossingMins, last), at = T._scheduleTimeToDate(e.estimatedCrossingMins, e);
    return !was || !at || ms <= was.getTime() ? ms + gap : Math.max(at.getTime(), ms + Math.min(gap, TURN_MS));
  }

  // For link.js: may a train coming to the crossing on `dir` be this entry's? null = no; { at } = yes, whatever its booked
  // time says: it should cross at `at`; undefined = by the usual rules.
  rule(entry, dir, now) {
    const o = this.read(now);
    if (o.made.has(entry) || o.over.has(entry)) return null;
    if (o.next.has(entry)) return { at: o.next.get(entry) };
    if (o.after.has(entry) && o.after.get(entry) === dir) return null;
    return undefined;
  }

  // Has the number a train carries crossed here lately, with no entry left this way that it could be on its way for?
  nothingLeft(v, now) {
    const T = this.timing, h = v.headcode, t = now.getTime();
    if (!h || !T.slots.some(d => (T.crossingsMade.get(`${h}|${d}`) || []).some(ms => ms <= t && t - ms <= RETURN_MS))) return false;
    return !T.scheduleTrains.some(e => {
      if (e.headcode !== h || e.direction !== v.dir || this.rule(e, v.dir, now) === null) return false;
      const at = T._scheduleTimeToDate(e.estimatedCrossingMins, e);
      return !!at && at.getTime() - t <= EARLIEST_MS && t - at.getTime() <= LATE_MS;
    });
  }

  // How far a run's next crossing is moved from its booked time by the last one it made (ms), or null: not a next crossing.
  shift(entry, now) {
    const o = this.read(now);
    if (!o.next.has(entry)) return null;
    const at = this.timing._scheduleTimeToDate(entry.estimatedCrossingMins, entry);
    return at ? o.next.get(entry) - at.getTime() : null;
  }
}

module.exports = { OwnOrder, RETURN_MS };
