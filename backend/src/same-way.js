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
//              struck its trigger berth, or its gated close has come, the barrier is down for both. So the page is
//              DOWN whenever any one train's own closure says so. What it no longer says is DOWN in the time BETWEEN the
//              first's barrier-up and the second's gated close, which one closure used to cover. (Where the barrier is in
//              the feed, liveBarrier, DOWN follows the barrier itself and this decides only what is said about the future.)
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
const ms = d => d.getTime();
const closeOf = a => Math.min(ms(a.predClose), ms(a.confClose));
const endInfo = (engine, a, now) => engine._periodEndInfo(a.openPred, [a.train], now);
const endOf = (engine, a, now) => ms(endInfo(engine, a, now).at);
const sameWay = (a, b) => a.train.direction === b.train.direction;
// A close that is a fact, not a prediction: its gated close has come, or it has struck its trigger berth and is not held.
const confirmed = (a, now) => ms(a.confClose) <= ms(now) || (!!a.struck && !a.closeHeld);

// Of two same-way trains, the one AHEAD is the one that brings the barrier down first, whatever order the timetable lists
// them in (Portslade 23 Nov: 1H23, late, listed before 2Y21, which closed 3 min before it). They share a closure only
// when the second's close is confirmed and falls before the first's barrier-up.
// A train whose own barrier-up is already before its close has no closure of its own to show (it is past, and still listed):
// it goes with the one it falls in, as under "overlap".
const spent = (engine, a, now) => endOf(engine, a, now) <= closeOf(a);
function confirmedOverlap(engine, a, b, now) {
  const [first, second] = closeOf(a) <= closeOf(b) ? [a, b] : [b, a];
  // Where the crossing's wait between closures is measured (timing.afterBarrierUp, berth-first/after-up.js), a trigger strike is no
  // evidence that the barrier stayed down: the second waits its turn like any other.
  return ((!engine.timing.afterBarrierUp && confirmed(second, now)) || spent(engine, first, now) || spent(engine, second, now)) && closeOf(second) <= endOf(engine, first, now);
}

// The base pass: does train `a` share the closure of the same-way train listed before it? gapSecs = its barrier-down less
// that train's barrier-up. A held close never joins (register #20).
function sharesSameWay(engine, prev, a, gapSecs, now) {
  return gapSecs < 0 && !a.closeHeld && (!never(engine) || confirmedOverlap(engine, prev, a, now));
}

// The overlap re-check (register #15): of the trains whose close lands inside the previous closure, does any join it?
// Under "never" a train that overlaps only trains going its own way does so only on a confirmed close.
function joinsPrevious(engine, prev, inside, now) {
  if (!never(engine)) return inside.length > 0;
  return inside.some(a => !prev.some(b => sameWay(a, b))
    || prev.some(b => (sameWay(a, b) ? confirmedOverlap(engine, a, b, now) : endOf(engine, b, now) >= closeOf(a))));
}

// Under "never", between the two passes: closures holding trains going the same way are listed in the order they close (the
// page counts down to the first in the list). Any others keep their order.
function orderByClose(engine, groups) {
  if (!never(engine)) return;
  const first = new Map(groups.map(g => [g, Math.min(...g.map(a => ms(a.predClose)))]));
  for (let i = 1; i < groups.length; i++) for (let j = i; j > 0; j--) {          // nearly in order already: a step or two each
    const p = groups[j - 1], g = groups[j];
    if (first.get(g) >= first.get(p) || !g.some(a => p.some(b => sameWay(a, b)))) break;
    groups[j - 1] = g; groups[j] = p;
  }
}

// Under "never", after the grouping: a train is shown no sooner than the barrier-up of every same-way train ahead of it in
// another closure. If its own barrier-up is no later than that, its closure moves on whole, keeping its length (left behind,
// it opened before it closed: Yapton 19 Dec, 10 min a day in the first rows). Any other keeps its barrier-up: moved too, it
// ran into the closure after it (41 -> 3,898 s a day over 3 days) with 60% more messages, and no truer. Not in a closure a
// confirmed train is in: that one's end decides when BARRIERS DOWN ends. The gated close, which drives BARRIERS DOWN, is left alone.
// Marked closeBehind: unlike every other held close ("now + X", moving on with the clock), this one is the barrier-up of
// the train ahead, a fixed time unless that moves on with the clock itself (behindSlides: it is held, or a minimum). The
// page then lists it at its time, and it is neither sent again nor worked out again every second (16 Dec, 35 min at
// Yapton, without the mark: 1,962 messages an hour instead of 639).
function holdBehindLeader(engine, groups, now, addReason) {
  if (!never(engine)) return;
  const all = groups.flatMap((g, i) => g.map(a => ({ a, g: i, close: ms(a.predClose) }))).sort((x, y) => x.close - y.close || x.g - y.g);
  const fixed = groups.map(g => g.some(a => confirmed(a, now)));
  const ahead = new Map();            // direction -> the latest barrier-up so far, and the latest from any other closure than that one's
  for (const x of all) {
    const d = x.a.train.direction, h = ahead.get(d) || { up: -Infinity, g: -1, slides: false, up2: -Infinity, slides2: false };
    const [up, slides] = h.g === x.g ? [h.up2, h.slides2] : [h.up, h.slides];
    const e = endInfo(engine, x.a, now);
    let mineSlides = !!(e.holdingOpen || x.a.openMin);
    let mine = ms(e.at);
    if (x.close < up && !confirmed(x.a, now)) {
      if (!fixed[x.g] && mine <= up) {
        mine += up - x.close; mineSlides = slides;
        for (const y of all) {                                          // no further than the next closure
          if (y.g !== x.g && y.close > up && y.close < mine) { mine = y.close; mineSlides = !!(y.a.closeHeld || y.a.closeMin); }
        }
        x.a.behindUp = mine; x.a.behindUpSlides = mineSlides;           // the closure's end, no sooner than this (endBehind)
      }
      x.a.heldAnyway = !!x.a.closeHeld;     // also held on its own account: that bound does move on with the clock
      x.a.closeBehind = true;
      x.a.behindSlides = slides;
      x.a.predClose = new Date(up);
      x.a.closeHeld = true;
      x.a.heldReason = addReason({ heldReason: x.a.heldReason }, 'queued');
    }
    if (h.g === x.g) { if (mine > h.up) { h.up = mine; h.slides = mineSlides; } }
    else if (mine > h.up) { h.up2 = h.up; h.slides2 = h.slides; h.up = mine; h.slides = mineSlides; h.g = x.g; }
    else if (mine > h.up2) { h.up2 = mine; h.slides2 = mineSlides; }
    ahead.set(d, h);
  }
}

// A closure's end, given the end its trains' own estimates make: no sooner than the moved-on barrier-up of any train in it.
// null when that changes nothing; `slides`: it moves on with the clock (served openMin), as what set it does.
function endBehind(group, end) {
  const a = group.reduce((m, x) => ((x.behindUp || 0) > ((m && m.behindUp) || 0) ? x : m), null);
  return a && a.behindUp > ms(end) ? { at: new Date(a.behindUp), slides: !!a.behindUpSlides } : null;
}

module.exports = { SHARES, sameWayProblem, sharesSameWay, joinsPrevious, orderByClose, holdBehindLeader, endBehind, closeOf };
