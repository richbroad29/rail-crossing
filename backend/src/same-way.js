'use strict';

// Do two trains going the SAME way share a closure? (live-crossings ticket 07; Rich agreed 21 Dec 2026.)
//
// Measured on the page against the real barrier (20 Dec): two same-way trains shown as ONE closure, the barrier stayed
// down for both only 3% of the time at Yapton (453 pairs) and 5% at Portslade (138). They were joined because the
// second's PREDICTED barrier-down fell before the first's PREDICTED barrier-up, and both are estimates. So, per crossing,
// timing.sameDirectionShare, picked from its real barrier record by tools/closure-sharing.js (crossing-launch
// CLOSURE-SHARING.md), required beside mergeOppositeMaxGapSecs and never a default:
//   "never"    never on predicted times. The second is shown no sooner than the first's barrier-up, as a HELD close
//              (reason "queued": "Waiting for the train ahead ... or more"). Its CONFIRMED close still joins: once it has
//              struck its trigger berth, or its gated close has come, the barrier is down for both. So BARRIERS DOWN
//              is as before; only what is said about the future changes.
//   "overlap"  joined whenever the two predictions overlap (the rule before 21 Dec).
// Trains going opposite ways are not touched. Both engines call this (crossing-state.js, berth-first/timing.js), with
// their own annotated trains: { train, predClose, confClose, openPred, closeHeld, heldReason, struck }.

const SHARES = ['never', 'overlap'];

// What is wrong with a timing block's setting, or null. Needed only where closures are grouped by direction.
function sameWayProblem(timing) {
  if (!timing || typeof timing.mergeOppositeMaxGapSecs !== 'number') return null;
  return SHARES.includes(timing.sameDirectionShare) ? null
    : `timing.sameDirectionShare must be one of ${SHARES.join('/')} (measured per crossing: crossing-launch CLOSURE-SHARING.md), is ${JSON.stringify(timing.sameDirectionShare)}`;
}

const never = engine => engine.timing.sameDirectionShare === 'never';
const confirmed = (a, now) => !!a.struck || a.confClose.getTime() <= now.getTime();
const closeOf = a => Math.min(a.predClose.getTime(), a.confClose.getTime());
const endOf = (engine, a, now) => engine._periodEndInfo(a.openPred, [a.train], now).at.getTime();

// The base pass: does train `a` share the closure of the same-way train before it? gapSecs = its barrier-down less that
// train's barrier-up. A held close never joins (register #20).
function sharesSameWay(engine, a, gapSecs, now) {
  return gapSecs < 0 && !a.closeHeld && (!never(engine) || confirmed(a, now));
}

// The overlap re-check (register #15): of the trains whose close lands inside the previous closure, does any join it?
// Under "never" a train that overlaps only trains going its own way does so only once its close is confirmed.
function joinsPrevious(engine, prev, inside, now) {
  if (!never(engine)) return inside.length > 0;
  return inside.some(a => {
    const same = b => b.train.direction === a.train.direction;
    return !prev.some(same) || confirmed(a, now) || prev.some(b => !same(b) && endOf(engine, b, now) >= closeOf(a));
  });
}

// Under "never", after the grouping: a train in a later closure is shown no sooner than the barrier-up of every same-way
// train in the closures before it. Changes predClose only: the gated close, which drives BARRIERS DOWN, is left alone.
function holdBehindLeader(engine, groups, now, addReason) {
  if (!never(engine)) return;
  const upAt = new Map();             // direction -> the latest barrier-up so far
  for (const g of groups) {
    for (const a of g) {
      const up = upAt.get(a.train.direction);
      if (up === undefined || confirmed(a, now) || a.predClose.getTime() >= up) continue;
      a.predClose = new Date(up);
      a.closeHeld = true;
      a.heldReason = addReason({ heldReason: a.heldReason }, 'queued');
    }
    for (const a of g) {
      const end = endOf(engine, a, now), d = a.train.direction;
      if (!(upAt.get(d) >= end)) upAt.set(d, end);
    }
  }
}

module.exports = { SHARES, sameWayProblem, sharesSameWay, joinsPrevious, holdBehindLeader, closeOf };
