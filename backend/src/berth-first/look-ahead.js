'use strict';

// How far ahead a crossing works its trains out (Rich, 30 Dec 2026: "the crossing would only look at trains 30 mins away";
// live-crossings ticket 02). Every recompute used to work out the whole rest of the day, 113 trains on average for about
// eight due within the hour, though the page is sent six closures and six forecast rows (push.js STREAM_LIMIT). With this
// on (definition engineFixes: lookAhead), a timetable train the berths have not seen is left out while it is booked
// beyond `to`, and `to` is moved on until what is left fills those rows with room to spare. So the page's rows are the
// ones the whole day would give; only the two totals (closureCount, forecastCount) count what was worked out, and the
// page asks of those only whether there are more rows than it shows.
//
// A caller that asks for more than the page's rows (Show more: ?limit= above ROWS; /closures; no limit) gets the whole
// day, worked out as before, and so does every recompute for WIDE_MS after it: never more work than without this.
//
// Never left out, however late they are booked (timing.js _mergeTrains): a train the berths have, one whose number has
// been seen today (its place, its strikes and the train-ahead rules read the entries of its number), and one whose run has
// already crossed here (it may come back up to two hours before its booked time: own-order.js).

const ROWS = 6;                   // = push.js STREAM_LIMIT, what a page is sent
const MIN_AHEAD_MS = 30 * 60e3;   // never less than this
// A row counts as settled only this far before `to`: more than a train beyond `to` can be shown before its booked time (a
// lead of minutes), or than its closure can reach back to join an earlier one.
const MARGIN_MS = 30 * 60e3;
const STEP_MS = 60 * 60e3;        // how much further it looks each time that isn't enough
const SOON_MS = 5 * 60e3;         // closures due this soon may be served as part of the real one (engine.js LINK_MS), so aren't counted
const WIDE_MS = 15e3;             // longer than the page's 10 s poll: somebody looking further ahead stays on the whole day

class LookAhead {
  constructor(engine) {
    this.engine = engine;
    this.to = -Infinity;          // trains booked after this moment are left out; Infinity: the whole day
    this.wideUntil = -Infinity;
    this.leftOut = 0;             // how many the last pass left out
    this.dirs = new Set();        // and which ways they go
  }

  // A recompute begins.
  begin(nowMs) {
    if (nowMs < this.wideUntil) { this.to = Infinity; return; }
    const least = nowMs + MIN_AHEAD_MS + MARGIN_MS;
    if (!(this.to >= least) || this.to === Infinity) this.to = least;
  }
  pass() { this.leftOut = 0; this.dirs.clear(); }

  // Is this entry, booked to cross at bookedMs, beyond where we look? (Asked only of one with no reason to be kept.)
  beyond(entry, bookedMs) {
    if (!(bookedMs > this.to)) return false;
    this.leftOut++; this.dirs.add(entry.direction);
    return true;
  }

  // Are the rows of the pass just made the page's rows whatever the trains left out do? If not, look further.
  enough(nowMs) {
    if (!this.leftOut) return true;
    const T = this.engine.timing, unseen = T.timing && T.timing.countUnseen, by = this.to - MARGIN_MS;
    // A train left out would be a closure where its direction counts booked trains down (countUnseen), else a forecast row.
    let closures = false, rows = false;
    for (const d of this.dirs) if (unseen && unseen[d] != null) closures = true; else rows = true;
    if (closures && count(T.closurePeriods, p => Date.parse(p.start) > nowMs + SOON_MS && Date.parse(p.end) < by) < ROWS) return this._further();
    if (rows && count(this.engine.forecast, f => f.expectedClose && Date.parse(f.expectedCrossing) > nowMs && Date.parse(f.expectedCrossing) < by) < ROWS) return this._further();
    return true;
  }
  _further() { this.to += STEP_MS; return false; }

  // Somebody asks for `limit` rows (none given: all of them). Past the page's own, the whole day is worked out now.
  asked(limit, nowMs) {
    if (Number.isFinite(limit) && limit <= ROWS) return;
    this.wideUntil = nowMs + WIDE_MS;
    if (this.leftOut) this.engine._recompute();
  }
}

function count(list, ok) { let n = 0; for (const x of list) if (ok(x)) n++; return n; }

module.exports = { LookAhead, ROWS, MIN_AHEAD_MS, MARGIN_MS, STEP_MS, SOON_MS, WIDE_MS };
