'use strict';

// The crossing's REAL barrier, where the signalling feed reports it (S-Class: Yapton, BM byte 09), and whether to trust
// that report. Rich, 2 Dec 2026: "Where barrier up/down data exists, we should be using it. Not just using it to calculate
// estimates." The rules the page follows (engine.js applies them to the closures it serves):
//   1. DOWN from the moment the barrier starts lowering (its up bit goes off). UP from the moment it starts raising (its
//      down bit goes off) where the feed has a down bit; where it has none, from the up bit coming back on.
//   2. Counting down to a close and the barrier comes down: Barriers down at once, unless the countdown had under 10 s
//      left, which is then allowed to finish.
//   3. The close countdown runs out and the barrier has not come down: the page stays on Closing soon.
//   4. Counting down to an open and the barrier starts raising: Crossing clear at once. A train in that closure that
//      has not crossed becomes the next closure. (Until 11 Dec 2026 a countdown with under 7 s left was allowed to
//      finish: removed with barrier-up timed to the raise start, Rich agreed, Yapton ticket 07.)
//   5. The open countdown runs out and the barrier is still down: the page stays on Barriers down, counting to the next
//      train's barrier-up if one is due (the signaller is holding the barrier for it), else "Any moment".
//   6. The barrier comes down with no train expected: Barriers down, open time unknown until a train appears.
//   7. Trusted only while proven working: not after a gap in the feed, nor after a train has passed the crossing while
//      the signal said the barrier was up — until the signal next reports the barrier fully down.
//
// Why rule 7 (measured 2 Dec, 23 Jun-24 Nov, 150 days, 39,929 trains): the feed sends a barrier message only when a bit
// changes — no refresh, and 2-3 min of quiet is normal on a weekday — so a lost message leaves the last state standing
// and silence cannot reveal it. 8 trains crossed while the signal said "up", in 6 incidents (signal "up" for 2.5-14 min);
// on 11 Nov 10:49-10:55 byte 09's messages were lost while BM's other bytes and berths kept coming.
//
// This module only keeps the state. Times are wall ms (the moment we heard it: what the page can know).

const KEEP_HISTORY_MS = 30 * 60e3;

class LiveBarrier {
  /**
   * @param {object} def  the crossing definition's liveBarrier block: { area, crossing, downBit (default true) }
   */
  constructor(def) {
    this.area = def.area;
    this.crossing = def.crossing;
    this.downBit = def.downBit !== false;
    this.phase = null;          // 'up' | 'lowering' | 'down' | 'raising' | null (not heard since the start)
    this.state = null;          // what the page shows: 'up' | 'down' | null
    this.since = null;          // when `state` took its value
    this.bits = null;           // { up, down } as last reported
    this.trusted = false;
    this.trustedSince = null;
    this.distrusted = { reason: 'start', at: null };
    this.history = [];          // [{ ms, up }] each change of the up bit, for "was it up at that moment?"
  }

  // A decoded S-Class event (td-listener 'barrier'): { crossing, raised, lowered, ... }. Returns
  // { changed, from, to } for the page state, or null if the event is not this crossing's.
  event(ev, ms) {
    if (!ev || ev.crossing !== this.crossing || (ev.area && ev.area !== this.area)) return null;
    const up = !!ev.raised, down = !!ev.lowered;
    let phase;
    if (up) phase = 'up';
    else if (down) phase = 'down';
    // Neither bit: moving. Which way depends on where it came from; with no down bit in the feed, any time the up
    // bit is off counts as down (rule 1).
    else if (!this.downBit) phase = 'lowering';
    else phase = this.phase === 'down' || this.phase === 'raising' ? 'raising' : 'lowering';
    const prevUpBit = this.bits ? this.bits.up : null;
    this.bits = { up, down };
    this.phase = phase;
    if (prevUpBit !== up) this._remember(ms, up);
    // Rule 7: the signal is trusted again once it reports the barrier fully down.
    if (down && !this.trusted) { this.trusted = true; this.trustedSince = ms; this.distrusted = null; }
    const state = phase === 'up' || phase === 'raising' ? 'up' : 'down';
    const from = this.state;
    if (state !== from) { this.state = state; this.since = ms; return { changed: true, from, to: state }; }
    return { changed: false, from, to: state };
  }

  distrust(reason, ms) {
    if (!this.trusted) return false;
    this.trusted = false; this.trustedSince = null;
    this.distrusted = { reason, at: ms };
    return true;
  }

  // Was the up bit on, and had it been on for at least `forMs`, at time ms? (rule 7: a train passing the crossing then)
  upBitHeldAt(ms, forMs = 0) {
    let on = null, since = null;
    for (const h of this.history) { if (h.ms > ms) break; on = h.up; since = h.ms; }
    return on === true && ms - since >= forMs;
  }

  _remember(ms, up) {
    this.history.push({ ms, up });
    while (this.history.length > 2 && this.history[1].ms < ms - KEEP_HISTORY_MS) this.history.shift();
  }

  // For the API and the log.
  status() {
    return { state: this.state, phase: this.phase, since: this.since != null ? new Date(this.since).toISOString() : null,
      trusted: this.trusted, ...(this.distrusted ? { distrusted: { reason: this.distrusted.reason,
        at: this.distrusted.at != null ? new Date(this.distrusted.at).toISOString() : null } } : {}) };
  }
}

module.exports = { LiveBarrier };
