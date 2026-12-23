'use strict';

// The time between closures (timing.afterBarrierUp: { waitSecs, shortestSecs }; Portslade, 22 Dec 2026, Rich agreed).
//
// The signaller does not bring the barrier down again the moment it is up, and no closure is shorter than one train takes.
// Measured per crossing from its real barrier record; a crossing without the block keeps same-way.js's holdBehindLeader.
//   waitSecs      a closure's barrier-down is shown no sooner than this after the barrier-up of any closure before it: the
//                 listed ones, and those of trains that have crossed and left the list (their recorded clear step + lag).
//                 Not after a train the other way that the sharing rule would have joined (within mergeOppositeMaxGapSecs):
//                 that barrier-up never happens.
//   shortestSecs  a closure's barrier-up is shown no sooner than this after its own barrier-down.
// The closures were put together before any of this moved. So a train the other way that the sharing rule joins to a closure
// this has moved or lengthened is put in it (it was listed inside it as a closure of its own), and the list is left in the
// order of the barrier-down the page shows: it counts down to the first (replays 1-16 Nov 2026: not the soonest for 6.7 min a day).
// Trains going the same way can't pass each other: one behind is never shown clearing the crossing before the one in front.
// A train that has crossed keeps the time it crossed: nothing here moves a fact.
//
// Works on the timing's annotated trains, after the grouping: { train, predClose, confClose, openPred }, and marks them as
// holdBehindLeader does (closeHeld, closeBehind, behindSlides, heldReason; behindUp / behindUpSlides, read by endBehind).

const problem = b => (b === undefined ? null
  : (b && Number.isFinite(b.waitSecs) && b.waitSecs >= 0 && Number.isFinite(b.shortestSecs) && b.shortestSecs >= 0 ? null
    : `timing.afterBarrierUp must be { waitSecs, shortestSecs } in seconds (measured per crossing), is ${JSON.stringify(b)}`));

// How far on each train is, to order trains going the same way: crossed, then by its place on the approach chain from where
// every train is on the one line (td.<dir>.oneLineFrom), then (on the berths further out) by its expected time. null: not on
// the berths, so nothing is known of its place.
function placeOf(timing, a, now, ttlMs) {
  if (timing._freshClearStep(a.train, now)) return 99;
  const i = timing._chainIndex(a.train, ttlMs, now);
  if (i !== null && i >= timing._oneLineIndex(a.train.direction)) return i;
  return a.train.bfId != null ? -1 - Math.max(0, (a.train.bestTime.getTime() - now.getTime()) / 1000) / 1e5 : null;
}

const first = (g, k) => Math.min(...g.map(a => a[k].getTime())), startOf = o => first(o.g, 'predClose');

function waitAfterUp(timing, groups, now, ttlMs) {
  const t0 = now.getTime(), waitMs = timing.timing.afterBarrierUp.waitSecs * 1000, shortestMs = timing.timing.afterBarrierUp.shortestSecs * 1000;
  const shareMs = timing.timing.mergeOppositeMaxGapSecs * 1000;
  const all = groups.flat();

  // Each train's own barrier-up, put in order along the line.
  const upOf = new Map(all.map(a => [a, timing._periodEndInfo(a.openPred, [a.train], now).at.getTime()]));
  for (const dir of timing.slots) {
    const line = all.filter(a => a.train.direction === dir).map(a => ({ a, place: placeOf(timing, a, now, ttlMs) }))
      .filter(x => x.place !== null).sort((x, y) => y.place - x.place);
    line.forEach((behind, i) => {
      for (const front of line.slice(0, i)) {
        if (front.place > behind.place && upOf.get(behind.a) <= upOf.get(front.a)) { upOf.set(behind.a, upOf.get(front.a) + 1000); behind.a.movedBack = true; }
      }
    });
  }

  // The barrier-ups a closure has to wait for: first those of trains gone from the list, then each closure's as it is settled.
  // Still listed: by the clear step itself, not by number. Another run of its number can be on the list (tomorrow's first
  // trains, or a later run today), and that one has made no crossing (7 Dec 2026: tomorrow's run hid today's barrier-up).
  const listed = new Set(all.map(a => timing._freshClearStep(a.train, now)).filter(Boolean)), ups = [];
  for (const s of timing.clearStepSeen.values()) {
    if (s.ts <= t0 && !listed.has(s)) ups.push({ at: s.ts + (timing._getOpenLagSecs(s.direction, 'passenger') || 0) * 1000, dirs: new Set([s.direction]), slides: false, gone: true });
  }
  const order = groups.map(g => {
    const end = timing._periodEndInfo(new Date(Math.max(...g.map(a => a.openPred.getTime()))), g.map(a => a.train), now);
    return { g, end: Math.max(end.at.getTime(), ...g.map(a => upOf.get(a))), slides: !!end.holdingOpen };
  }).sort((x, y) => x.end - y.end);

  for (const o of order) {
    for (const a of o.g) {
      const own = a.predClose.getTime(), up = upOf.get(a), dir = a.train.direction;
      let at = own, by = null;
      for (const u of ups) {
        if (u.at > up) continue;                                       // up after this train has gone: not before its closure
        if (!u.dirs.has(dir) && own - u.at <= shareMs) {               // it shares that closure
          if (u.o && u.o.g.some(b => b.closeHeld || b.behindUp) && own >= startOf(u.o) - shareMs) o.shares = u.o;
          continue;
        }
        if (u.at + waitMs > at) { at = u.at + waitMs; by = u; }
      }
      if (!by) continue;
      a.predClose = new Date(at);
      if (a.confClose.getTime() < at) a.confClose = new Date(at);
      if (up < at + shortestMs) { a.behindUp = at + shortestMs; a.behindUpSlides = by.slides; o.end = Math.max(o.end, a.behindUp); }
      // Waiting for a train ahead of it that is still listed: said so on the page. Otherwise it is simply its time.
      const queued = by.dirs.has(dir) && !by.gone;
      Object.assign(a, { closeHeld: queued, closeBehind: queued, behindSlides: queued && by.slides, heldAnyway: false, heldReason: queued ? 'queued' : null });
    }
    for (const a of o.g) {
      const crossed = timing._freshClearStep(a.train, now);
      if (crossed && crossed.ts <= t0) {
        if (a.predClose.getTime() > crossed.ts) a.predClose = new Date(crossed.ts);
        if (a.confClose.getTime() > crossed.ts) a.confClose = new Date(crossed.ts);
        a.behindUp = 0;
        continue;
      }
      const up = upOf.get(a), least = a.predClose.getTime() + shortestMs;
      if (a.movedBack && !(a.behindUp >= up)) { a.behindUp = up; a.behindUpSlides = false; }
      if (up < least && !(a.behindUp >= least)) { a.behindUp = least; a.behindUpSlides = (!!a.closeHeld && !a.closeBehind) || !!a.behindSlides; o.end = Math.max(o.end, least); }
    }
    if (o.shares) {
      let into = o.shares;
      while (into.joined) into = into.joined;
      into.g.push(...o.g);
      into.end = Math.max(into.end, o.end);
      o.joined = into;
    }
    ups.push({ at: o.end, dirs: new Set(o.g.map(a => a.train.direction)), slides: o.slides, gone: false, o });
  }
  const joined = new Set(order.filter(o => o.joined).map(o => o.g)), kept = groups.filter(g => !joined.has(g));
  kept.sort((x, y) => first(x, 'predClose') - first(y, 'predClose') || first(x, 'confClose') - first(y, 'confClose'));
  groups.splice(0, groups.length, ...kept);
}

module.exports = { waitAfterUp, afterUpProblem: problem };
