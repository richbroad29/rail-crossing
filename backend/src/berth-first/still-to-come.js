'use strict';

// The closures still to come, at a crossing whose real barrier the feed reports (live-barrier.js): two rules for the times
// the page is given while the real barrier is up (Yapton, 23 Dec 2026, Rich agreed). Each reads its own numbers from the
// definition's liveBarrier block, measured per crossing from its real barrier record, and is off where they are absent:
//
//   whenTimePasses: { addSecs, afterStepSecs: { <direction>: { <berth>: secs } } }
//     The barrier-down time shown has run out and the barrier is still up. The page then said "Overdue" until it moved. Now:
//       - once, that time + addSecs (the usual wait still to come at that moment);
//       - when one of the closure's trains then steps into one of these berths, that step + the usual wait from there.
//     Only after the time shown has run out, only a time still ahead, never at or past the closure's own barrier-up. A time
//     given is fixed: it is not moved on with the clock, and once it has run out too the page says "Overdue" as before. A
//     new time of the estimates' own (over 1 s different) takes its place.
//   shortestAheadSecs
//     A closure still to come is never shown shorter than this: its barrier-up is moved later, not past the next closure's
//     barrier-down. Only until one of its trains is past its trigger; from then on the times follow the real train.
//
// The real barrier overrules both: neither touches the closure it is down for, and a time that runs out while it is down gets
// no new one. With the signal not trusted (live-barrier.js rule 7) nothing says the barrier is still up, so there are no new
// times; the shortest closure needs no signal and goes on, for the closures that have not begun (signalOff). Only what the page
// is given changes: which trains share a closure, and which closure the barrier is down for, are worked out from the estimates as before.
//
// Held closes (behind the train ahead, or waiting for a strike) are bounds, not times, and are left alone, unless one opens
// before it closes: no closure is ever given to the page like that.

const SAME_MS = 1000;                  // an estimate this close to the one the new time replaced is still that estimate
const KEEP_MS = 30 * 60e3;             // a closure or a step not seen for this long is forgotten

const secsOk = x => Number.isFinite(x) && x > 0 && x <= 600;
// The block's problems ([] = fine, or absent). `chains`: { <direction>: [berth, ...] }, the definition's approach chains.
function stillToComeProblems(block, chains) {
  const out = [], w = block && block.whenTimePasses, m = block && block.shortestAheadSecs;
  if (m !== undefined && !secsOk(m)) out.push(`liveBarrier.shortestAheadSecs must be seconds, 1-600, is ${JSON.stringify(m)}`);
  if (w === undefined) return out;
  if (!w || typeof w !== 'object' || !secsOk(w.addSecs)) return out.concat(`liveBarrier.whenTimePasses.addSecs must be seconds, 1-600 (measured per crossing), is ${JSON.stringify(w && w.addSecs)}`);
  const steps = w.afterStepSecs;
  if (!steps || typeof steps !== 'object') return out.concat('liveBarrier.whenTimePasses.afterStepSecs { <direction>: { <berth>: secs } } is missing');
  for (const [d, berths] of Object.entries(steps)) {
    if (!chains[d]) { out.push(`liveBarrier.whenTimePasses.afterStepSecs: no direction "${d}"`); continue; }
    for (const [b, s] of Object.entries(berths || {})) {
      if (!chains[d].includes(b)) out.push(`liveBarrier.whenTimePasses.afterStepSecs.${d}: ${b} is not on its approach`);
      if (!secsOk(s)) out.push(`liveBarrier.whenTimePasses.afterStepSecs.${d}.${b} must be seconds, 1-600, is ${JSON.stringify(s)}`);
    }
  }
  return out;
}

const keyOf = p => p.trains.map(t => (t.bfId != null ? `b${t.bfId}` : `${t.headcode}|${t.direction}`)).join(',');
const closeOf = p => Date.parse(p.predictedStart || p.start);
const iso = ms => new Date(ms).toISOString();

class StillToCome {
  constructor(block) {
    this.wait = block.whenTimePasses || null;
    this.shortestMs = (block.shortestAheadSecs || 0) * 1000;
    this.berths = new Set(Object.values((this.wait && this.wait.afterStepSecs) || {}).flatMap(b => Object.keys(b)));
    this.given = new Map();            // closure (its trains) -> { old, neu, added, stepAt, seen }
    this.steps = new Map();            // tracked train id -> { berth, at }, its last step into one of the berths, barrier up
  }

  // Tracked train `id` has stepped into `berth`, heard at `now`. `up`: the barrier was up (and trusted) then.
  step(id, berth, now, up) {
    if (up && this.berths.has(berth)) this.steps.set(id, { berth, at: now }); else this.steps.delete(id);
  }

  // The closures as the page is given them. `list`: soonest first, the ones to come marked barrier 'awaiting'; `up`: the
  // real barrier is up. Copies: the estimates' own closures are never changed.
  apply(list, now, up) {
    let out = this.shortestMs ? list.map((p, i) => this._lengthen(p, list.slice(i + 1))) : list;
    if (this.wait) out = out.map(p => this._again(p, now, up));
    return out;
  }

  // The same with the signal not trusted. `list`: the estimates' own closures (none marked 'awaiting'); one that has begun is left alone.
  signalOff(list, now) {
    if (!this.shortestMs) return list;
    return list.map(p => (Date.parse(p.start) > now ? this._lengthen(p, list, true) : p));
  }

  _lengthen(p, later, off = false) {
    if (p.barrier !== 'awaiting' && !off) return p;
    const s = closeOf(p), e = Date.parse(p.end);
    // A held one's times are bounds: left alone, unless it opens before it closes. (An estimate that ran backwards is moved
    // on whole behind the train ahead, same-way.js, and is then held and still runs backwards.)
    if ((p.closePending || p.holdingOpen) && e > s) return p;
    if (e - s >= this.shortestMs) return p;
    // A barrier-down that moves on with the clock takes its barrier-up with it: the page moves it on itself until the next
    // update (up to 25 s, Yapton), so a barrier-up that stood still, at the next closure's barrier-down, was passed by it.
    const withClose = x => (p.closeMin && !x.openMin ? { ...x, openMin: true } : x);
    if (p.closeConfirmed && e > s) return withClose(p);
    // up to the next closure's barrier-down, if that comes first
    let to = s + this.shortestMs, cap = null;
    for (const q of later) { const c = closeOf(q); if (c > s && c < to) { to = c; cap = q; } }
    if (to <= e) return withClose(p);
    const q = { ...p, end: iso(to), durationMins: Math.round((to - s) / 60000) };
    delete q.openMin;
    if (cap && cap.closeMin) q.openMin = true;
    return withClose(q);
  }

  // The real closure's start as the barrier comes down (engine.js rule 2 lets a countdown with a few seconds left finish).
  // `end`: its barrier-up by the estimates. The time shown can lie past that; the barrier is down, so then it is down now.
  downFrom(start, end, now) { return start > now && end != null && end <= start ? now : start; }

  _again(p, now, up) {
    if (p.barrier !== 'awaiting' || p.closePending || p.closeMin) return p;
    const s = closeOf(p), e = Date.parse(p.end), key = keyOf(p);
    let g = this.given.get(key);
    if (g && Math.abs(g.old - s) > SAME_MS) { this.given.delete(key); g = null; }
    if (s > now) return p;
    if (up) {
      if (!g) { g = { old: s, neu: s, added: false, stepAt: s }; this.given.set(key, g); }
      for (const t of p.trains) {
        const st = t.bfId != null ? this.steps.get(t.bfId) : null;
        if (!st || st.at <= g.stepAt) continue;
        const secs = (this.wait.afterStepSecs[t.direction] || {})[st.berth];
        g.stepAt = st.at;
        // a step made while a time was still being counted down to doesn't change it
        if (secs && g.neu <= st.at && st.at + secs * 1000 > now && st.at + secs * 1000 < e) g.neu = st.at + secs * 1000;
      }
      if (g.neu <= now && !g.added) {
        g.added = true;
        const n = s + this.wait.addSecs * 1000;
        if (n > now && n < e) g.neu = n;
      }
    }
    if (!g) return p;
    g.seen = now;
    return g.neu > s && g.neu < e ? { ...p, predictedStart: iso(g.neu) } : p;
  }

  // Forget the closures and steps long gone.
  prune(now) {
    for (const [k, g] of this.given) if (now - (g.seen || g.old) > KEEP_MS) this.given.delete(k);
    for (const [k, s] of this.steps) if (now - s.at > KEEP_MS) this.steps.delete(k);
  }
}

module.exports = { StillToCome, stillToComeProblems };
