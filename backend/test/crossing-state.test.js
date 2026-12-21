'use strict';

// Fix 1 — late-running train re-attachment in CrossingState._mergeTrains.
//
// A CIF freight whose *scheduled* crossing time has passed must NOT show a
// stale/expired prediction (or vanish). When TD has sighted the headcode, its
// crossing is re-projected forward from the sighting and floored to the future;
// when there is no sighting, the genuinely-absent train is correctly dropped.
//
// _scheduleTimeToDate is stubbed per-test so the assertions are deterministic
// and independent of the wall clock / timezone.

const CrossingState = require('../src/crossing-state');

// The suite must not write held-episode lines into the SERVICE's real log. `logger.log`
// appends to data/logs/<today>.jsonl, and since 740d4fc that file is a measurement source:
// running `npm test` on the VPS was putting ~700 episodes a run into it, dated off this
// file's fixed 2023 epoch, with durations of about three years. held-report.js now drops
// them on sight, but the right place to stop it is here. Blocks that need to SEE the calls
// swap in their own recorder and restore this no-op afterwards.
require('../src/logger').logHeld = function () {};

// The live transit table WITHOUT its step-2 queued section (2026-10-26). The tests of the queued
// HOLD rule — #20, step 0's C20 case, queueMaxAhead, queueExemptClasses, the 'closed' episode —
// pin to it, so they go on testing the hold whatever the shipped table carries. Once a queued
// cell applies, a train queued at its strike counts down from its own median instead of being
// held; the step-2 block tests that.
const TABLE_NO_QUEUED = (() => {
  const t = JSON.parse(require('fs').readFileSync(
    require('path').join(__dirname, '..', 'data', 'transits.json'), 'utf8')).portslade || {};
  delete t.queued;
  return t;
})();
const holdOnly = cfg => ({ ...cfg, transits: TABLE_NO_QUEUED });

let pass = 0, fail = 0;
function check(label, actual, expected) {
  if (actual === expected) { console.log(`  PASS  ${label}`); pass++; }
  else {
    console.log(`  FAIL  ${label}`);
    console.log(`          got:      ${actual}`);
    console.log(`          expected: ${expected}`);
    fail++;
  }
}
function checkTruthy(label, actual) {
  if (actual) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label} (got: ${actual})`); fail++; }
}

// Every config here has Portslade's two direction slots, east and west, with east sorted by the
// approach-stop class rule — the shape the engine had hard-coded before the slots were named by
// the definition (2026-11-12). A config's own td.east settings are kept.
const slotted = c => ({
  directions: { east: {}, west: {} },
  ...c,
  td: { ...(c.td || {}), east: { classRule: 'approachStop', ...((c.td || {}).east || {}) } }
});

const WEST_LEAD_SECS = 112;
const cfg = slotted({
  name: 'Test Crossing', road: 'Test Rd',
  timing: {
    closeBefore: { east: 1.5, west: 2.5 },
    openAfter: { east: 0.5, west: 0.5 },
    consecutiveWindow: 1.5,
    areaEntryLeadSecs: { east: 150, west: WEST_LEAD_SECS }
  }
});

function lateFreight() {
  return {
    uid: 'T00001', headcode: '6O99', direction: 'west', trainType: 'freight',
    estimatedCrossingMins: 0, origin: 'EASTLEIGH', destination: 'VICTORIA', operator: 'ZZ'
  };
}

console.log('\nFix 1 — late-running freight re-attachment\n');

// Scheduled crossing 15 min in the past, no LDB coverage.
const now = Date.now();

// (a) No TD sighting → genuinely-absent train is dropped (TD-lock rationale).
{
  const state = new CrossingState('test', cfg);
  state._scheduleTimeToDate = () => new Date(now - 15 * 60000);
  state.scheduleTrains = [lateFreight()];
  const merged = state._mergeTrains();
  check('late freight WITHOUT a sighting is dropped', merged.some(m => m.headcode === '6O99'), false);
}

// (b) With a TD sighting (entered LA area just now) → reappears, future bestTime.
{
  const state = new CrossingState('test', cfg);
  state._scheduleTimeToDate = () => new Date(now - 15 * 60000);
  state.scheduleTrains = [lateFreight()];
  state.recordTdSighting('6O99', new Date(now)); // sighting == now

  const merged = state._mergeTrains();
  const t = merged.find(m => m.headcode === '6O99');
  checkTruthy('late freight WITH a sighting reappears in the merged list', t);
  check('bestTime is in the future', !!t && t.bestTime.getTime() > now, true);
  // Projected from sighting: now + west lead (112s), above the now+epsilon floor.
  check('bestTime == sighting + west area-entry lead',
    t ? t.bestTime.getTime() : null, now + WEST_LEAD_SECS * 1000);
  check('flagged low confidence', t ? t.confidence : null, 'low');
  check('scheduledTime preserved (stale schedule time, not the projection)',
    t ? t.scheduledTime.getTime() : null, now - 15 * 60000);
  check('tdSeen flag set', t ? t.tdSeen : null, true);
}

// (c) Sighted but crossed long ago (now well past projected + grace) → dropped.
{
  const state = new CrossingState('test', cfg);
  state._scheduleTimeToDate = () => new Date(now - 60 * 60000);
  state.scheduleTrains = [lateFreight()];
  state.recordTdSighting('6O99', new Date(now - 30 * 60000)); // sighted 30 min ago
  const merged = state._mergeTrains();
  check('sighted train that crossed long ago is dropped', merged.some(m => m.headcode === '6O99'), false);
}

// (d) ...UNLESS its barrier is still coming up. A train is dropped from this list only when
// it has stopped holding the road, and a cleared train still holds it for openLagSecs. The
// closure period is built from these trains, so an early drop reports the crossing clear
// with the barrier still down — measured at ~40s eastbound before this guard (see
// _mergeTrains). Applies to any CIF-only train; freight and non-stopping passenger are the
// ones with no LDB copy to fall back on.
{
  const lagCfg = slotted({
    ...cfg,
    td: { east: { clear: { from: '0004', to: '0002' } }, west: { clear: { from: '0005', to: '0007' } } },
    timing: { ...cfg.timing, openLagSecs: { east: { passenger: 40, freight: 70 }, west: { passenger: 18, freight: 30 } } }
  });
  const mk = () => {
    const st = new CrossingState('test', lagCfg);
    st._scheduleTimeToDate = () => new Date(now - 60 * 60000);  // booked an hour ago
    st.scheduleTrains = [lateFreight()];
    st.recordTdSighting('6O99', new Date(now - 30 * 60000));    // and sighted 30 min ago
    return st;
  };
  // Cleared 10s ago: west freight lag is 30s, so the barrier is still rising.
  const rising = mk();
  rising.recordTdClearStep({ headcode: '6O99', ts: new Date(now - 10000), from: '0005', to: '0007' });
  check('a train whose barrier has not finished rising is KEPT',
    rising._mergeTrains(new Date(now)).some(m => m.headcode === '6O99'), true);

  // Cleared 31s ago: past the 30s lag, the barrier is up and the train is gone.
  const up = mk();
  up.recordTdClearStep({ headcode: '6O99', ts: new Date(now - 31000), from: '0005', to: '0007' });
  check('  ...and dropped once that lag has elapsed',
    up._mergeTrains(new Date(now)).some(m => m.headcode === '6O99'), false);

  // The guard is the clear step, not mere lateness: no clear step, same timings, still gone.
  check('  ...with no clear step at all it is still dropped (c, unchanged)',
    mk()._mergeTrains(new Date(now)).some(m => m.headcode === '6O99'), false);
}

// ---------------------------------------------------------------------------
// TD-triggered open — clear-step anchor (CrossingState._anchorEndToClearStep)
//
// A closure's END is anchored to the FINAL train's TD crossing CLEAR step + a
// per-direction/class lag (timing.openLagSecs), overriding the bestTime+openAfter
// fallback. _computeClosures takes an explicit `now` so these are clock-independent.
// ---------------------------------------------------------------------------
console.log('\nTD-triggered open — clear-step anchor\n');

const BASE = 1700000000000; // fixed epoch ms for deterministic assertions

const anchorCfg = slotted({
  name: 'Anchor Test', road: 'Test Rd',
  td: {
    east: { clear: { from: '0004', to: '0002' } },
    west: { clear: { from: '0005', to: '0007' } }
  },
  timing: {
    closeBefore: { east: 1.5, west: 2.5 },
    openAfter: { east: 0.5, west: 0.5 },
    consecutiveWindow: 1.5,
    areaEntryLeadSecs: { east: 150, west: 112 },
    openLagSecs: {
      east: { passenger: 45, freight: 70 },
      west: { passenger: 18, freight: 30 }
    }
  }
});

// Minimal merged-train shape as _computeClosures consumes (bestTime a Date).
function mkTrain(o) {
  return {
    direction: o.dir, trainType: o.type || 'passenger', headcode: o.headcode,
    bestTime: new Date(o.bestTimeMs),
    scheduledTime: new Date(o.bestTimeMs),
    origin: 'A', destination: 'B', operator: 'ZZ',
    etaText: 'x', confidence: 'high', source: 'ldb'
  };
}

// (a) Sighted passenger EAST that has cleared → end = clearStep + 45s (overrides
//     the later bestTime fallback, proving the anchor takes precedence).
{
  const state = new CrossingState('t', anchorCfg);
  const stepTs = BASE - 5000;
  const t = mkTrain({ dir: 'east', headcode: '1A01', bestTimeMs: BASE + 60000 });
  state.tdSeenToday.set('1A01', new Date(stepTs));
  state.clearStepSeen.set('1A01|east', { ts: stepTs, direction: 'east', headcode: '1A01' });
  const periods = state._computeClosures([t], new Date(BASE));
  check('east passenger: end = clearStep + 45s',
    periods[0].end, new Date(stepTs + 45000).toISOString());
}

// (b) Sighted passenger WEST that has cleared → end = clearStep + 18s.
{
  const state = new CrossingState('t', anchorCfg);
  const stepTs = BASE - 3000;
  const t = mkTrain({ dir: 'west', headcode: '2W20', bestTimeMs: BASE + 60000 });
  state.tdSeenToday.set('2W20', new Date(stepTs));
  state.clearStepSeen.set('2W20|west', { ts: stepTs, direction: 'west', headcode: '2W20' });
  const periods = state._computeClosures([t], new Date(BASE));
  check('west passenger: end = clearStep + 18s',
    periods[0].end, new Date(stepTs + 18000).toISOString());
}

// (c) Freight EAST → end = clearStep + 70s.
{
  const state = new CrossingState('t', anchorCfg);
  const stepTs = BASE;
  const t = mkTrain({ dir: 'east', type: 'freight', headcode: '6O99', bestTimeMs: BASE + 60000 });
  state.tdSeenToday.set('6O99', new Date(stepTs));
  state.clearStepSeen.set('6O99|east', { ts: stepTs, direction: 'east', headcode: '6O99' });
  const periods = state._computeClosures([t], new Date(BASE));
  check('freight east: end = clearStep + 70s',
    periods[0].end, new Date(stepTs + 70000).toISOString());
}

// (d) ECS is treated as passenger (east → +45s, NOT a freight lag).
{
  const state = new CrossingState('t', anchorCfg);
  const stepTs = BASE;
  const t = mkTrain({ dir: 'east', type: 'ecs', headcode: '5A05', bestTimeMs: BASE + 60000 });
  state.tdSeenToday.set('5A05', new Date(stepTs));
  state.clearStepSeen.set('5A05|east', { ts: stepTs, direction: 'east', headcode: '5A05' });
  const periods = state._computeClosures([t], new Date(BASE));
  check('ECS east: treated as passenger (clearStep + 45s)',
    periods[0].end, new Date(stepTs + 45000).toISOString());
}

// (e) Merged two-train closure: end keyed to the SECOND train's clear step; the
//     first (intermediate) train's clear step must NOT shorten the period.
{
  const state = new CrossingState('t', anchorCfg);
  const a = mkTrain({ dir: 'east', headcode: '1A01', bestTimeMs: BASE + 60000 });
  const b = mkTrain({ dir: 'east', headcode: '1A02', bestTimeMs: BASE + 90000 }); // 30s later → merges
  state.tdSeenToday.set('1A01', new Date(BASE));
  state.tdSeenToday.set('1A02', new Date(BASE));
  state.clearStepSeen.set('1A01|east', { ts: BASE + 50000, direction: 'east', headcode: '1A01' }); // intermediate — ignored
  state.clearStepSeen.set('1A02|east', { ts: BASE + 80000, direction: 'east', headcode: '1A02' }); // final — governs end
  const periods = state._computeClosures([a, b], new Date(BASE));
  check('merged closure: collapses to one period', periods.length, 1);
  check('merged closure: two trains', periods[0].trainCount, 2);
  check('merged closure: end = 2nd train clearStep + 45s (intermediate ignored)',
    periods[0].end, new Date(BASE + 80000 + 45000).toISOString());
}

// (f) Un-sighted train (no TD sighting, no clear step) → unchanged fallback,
//     end = bestTime + openAfter (0.5 min).
{
  const state = new CrossingState('t', anchorCfg);
  const t = mkTrain({ dir: 'east', headcode: '1A09', bestTimeMs: BASE + 60000 });
  const periods = state._computeClosures([t], new Date(BASE));
  check('unsighted train: end = bestTime + openAfter fallback',
    periods[0].end, new Date(BASE + 60000 + 30000).toISOString());
}

// (g) Late-running: clear step arrives AFTER the bestTime-predicted end → end
//     is extended to clearStep + lag (the whole point of the feature).
{
  const state = new CrossingState('t', anchorCfg);
  const stepTs = BASE + 120000;              // train ran ~2 min late
  const t = mkTrain({ dir: 'east', headcode: '1A11', bestTimeMs: BASE }); // fallback end = BASE + 30s
  state.tdSeenToday.set('1A11', new Date(BASE - 60000));
  state.clearStepSeen.set('1A11|east', { ts: stepTs, direction: 'east', headcode: '1A11' });
  const periods = state._computeClosures([t], new Date(stepTs));
  check('late clear step: end = clearStep + 45s',
    periods[0].end, new Date(stepTs + 45000).toISOString());
  checkTruthy('late clear step: end extended past the bestTime + openAfter fallback',
    new Date(periods[0].end).getTime() > BASE + 30000);
}

// (h) Sighted but NOT yet cleared, with a stale bestTime end already in the past:
//     the closure is held open (never opens before the train clears).
{
  const state = new CrossingState('t', anchorCfg);
  const t = mkTrain({ dir: 'east', headcode: '1A13', bestTimeMs: BASE - 120000 }); // fallback end in the past
  state.tdSeenToday.set('1A13', new Date(BASE - 90000)); // sighted, no clear step
  const periods = state._computeClosures([t], new Date(BASE));
  const endMs = new Date(periods[0].end).getTime();
  checkTruthy('sighted-not-cleared: closure held into the future (not opened)', endMs > BASE);
  checkTruthy('sighted-not-cleared: end held past the stale bestTime fallback',
    endMs > (BASE - 120000 + 30000));
}

// (i) A clear step older than the TTL (e.g. a headcode reused later in the day)
//     is ignored — it must not resurrect a stale, long-past crossing.
{
  const state = new CrossingState('t', anchorCfg);
  const staleTs = BASE - 25 * 60000;         // 25 min ago (> 20 min TTL)
  const t = mkTrain({ dir: 'east', headcode: '1A01', bestTimeMs: BASE + 60000 });
  state.tdSeenToday.set('1A01', new Date(staleTs));
  state.clearStepSeen.set('1A01|east', { ts: staleTs, direction: 'east', headcode: '1A01' });
  const periods = state._computeClosures([t], new Date(BASE));
  check('stale clear step (> TTL) ignored → bestTime fallback',
    periods[0].end, new Date(BASE + 60000 + 30000).toISOString());
}

// ===========================================================================
// TD-triggered close + direction-aware hold + gated CLOSED state
// (Changes 1–5b). _computeClosures now emits period.start (CONFIRMED close,
// drives CLOSED) and period.predictedStart (PREDICTED close, drives the
// countdown / CLOSING_SOON). Deterministic: explicit `now`, strikes injected.
// ===========================================================================
console.log('\nTD-triggered close + direction-aware hold + gated state\n');

// closeTrigger + mergeOppositeMaxGapSecs + td.approach berths. No openLagSecs, so
// _anchorEndToClearStep leaves the end at the raw predicted open (deterministic).
const closeCfg = slotted({
  name: 'Close Test', road: 'Test Rd',
  td: {
    east: { approach: { from: '0006', to: '0004' }, clear: { from: '0004', to: '0002' } },
    west: { approach: { from: '0003', to: '0005' }, clear: { from: '0005', to: '0007' } }
  },
  timing: {
    closeBefore: { east: 1.5, west: 2.5 },
    openAfter: { east: 0.5, west: 0.5 },
    consecutiveWindow: 1.5,
    closeTrigger: {
      east: { freightSecs: 100, stoppingSecs: 100, otherSecs: 80, predictedLeadSecs: 180, safetyNetSecs: 210 },
      west: {
        // Production shape: only the ANCHOR BERTH is per class; the offset is derived at runtime
        // as transit[berth>XING] - crossingLeadSecs. `westTransits` below supplies the table.
        crossingLeadSecs: 92,
        predictedDepartureLeadSecs: 46,
        classes: {
          stopping: { berth: '0003' },   // 153 - 92 => +61s
          freight:  { berth: '0003' },   // 121 - 92 => +29s
          ecs:      { berth: '0001' },   // 148 - 92 => +56s
          fast:     { berth: '0001' },   //  94 - 92 =>  +2s
        },
        minAfterStrikeSecs: 10,
        safetyNetSecs: 90
      }
    },
    mergeOppositeMaxGapSecs: 20, sameDirectionShare: 'overlap'
  }
});
// Directional grouping WITHOUT closeTrigger: close = bestTime − closeBefore (east 90s,
// west 150s), open = bestTime + 30s — clean gap arithmetic for the merge tests.
const mergeCfg = slotted({
  name: 'Merge Test', road: 'Test Rd',
  timing: {
    closeBefore: { east: 1.5, west: 2.5 },
    openAfter: { east: 0.5, west: 0.5 },
    consecutiveWindow: 1.5,
    mergeOppositeMaxGapSecs: 20, sameDirectionShare: 'overlap'
  }
});
// Neither trigger present → legacy consecutiveWindow grouping, close = bestTime − closeBefore.
const legacyCfg = slotted({
  name: 'Legacy Test', road: 'Test Rd',
  timing: {
    closeBefore: { east: 1.5, west: 2.5 },
    openAfter: { east: 0.5, west: 0.5 },
    consecutiveWindow: 1.5
  }
});

// Merged-train shape with a settable source (ldb ⇒ stopping) and scheduledTime.
function mkT(o) {
  return {
    direction: o.dir, trainType: o.type || 'passenger', headcode: o.headcode || 'XXXX',
    bestTime: new Date(o.bestTimeMs),
    scheduledTime: new Date(o.schedMs != null ? o.schedMs : o.bestTimeMs),
    origin: 'A', destination: 'B', operator: 'ZZ',
    etaText: 'x', confidence: 'high', source: o.source || 'ldb'
  };
}
// West transits, matching backend/data/transits.json, so the derived close offsets resolve in
// tests exactly as they do in production. Without these _closeAnchor cannot compute an offset and
// every west test silently exercises the pre-strike fallback instead of the berth rule.
closeCfg.transits = {
  west: {
    stopping: { '0003>XING': { secs: 153, sdSecs: 25, n: 7172 }, '0001>XING': { secs: 202, sdSecs: 48, n: 7174 },
                '0005>XING': { secs: 116, sdSecs: 23, n: 7174 } },
    freight:  { '0003>XING': { secs: 121, sdSecs: 32, n: 37 },   '0001>XING': { secs: 192, sdSecs: 42, n: 37 } },
    ecs:      { '0003>XING': { secs: 89,  sdSecs: 36, n: 266 },  '0001>XING': { secs: 148, sdSecs: 48, n: 266 } },
    fast:     { '0003>XING': { secs: 53,  sdSecs: 25, n: 60 },   '0001>XING': { secs: 94,  sdSecs: 29, n: 60 } }
  }
};

const iso = (ms) => new Date(ms).toISOString();
// Strikes are keyed headcode|berth. Default to the direction's single approach berth
// (0006 east / 0003 west) so the legacy-shaped tests read the same as before.
function setStrike(state, hc, ts, dir, berth) {
  const b = berth || (dir === 'east' ? '0006' : '0003');
  state.closeStrikeSeen.set(`${hc}|${b}`, { ts, direction: dir, headcode: hc, berth: b });
}
// close a single train and return its one period (predictedStart / start / end).
// `seen` seeds tdSeenToday — "TD has sighted this train at some point today". The safety-net
// backstop requires it: its purpose is a MISSED STRIKE on a train that demonstrably exists,
// not a train TD has never seen at all (that one holds instead — see _confirmedCloseTime and
// the 1H92 / 6O40 closures of 2026-08-03). A supplied strike implies a sighting.
function periodFor(cfg, train, nowMs, strikes = [], seen = true) {
  const state = new CrossingState('t', cfg);
  if (seen && train.headcode) {
    state.seedSightings([{ headcode: train.headcode, ts: new Date(nowMs) }]);
  }
  for (const s of strikes) setStrike(state, s.hc, s.ts, s.dir, s.berth);
  return state._computeClosures([train], new Date(nowMs))[0];
}

// ---- Change 2: predicted close time (period.predictedStart) --------------
console.log('  -- predicted close (strike-anchored / prediction) --');

// C1: East stopping passenger, 0006 struck → strike + 100s, overriding a LATER bestTime.
{
  const p = periodFor(closeCfg,
    mkT({ dir: 'east', headcode: '1A01', bestTimeMs: BASE + 300000, source: 'ldb' }),
    BASE + 40000, [{ hc: '1A01', ts: BASE, dir: 'east' }]);
  check('east stopping (struck): predictedStart = strike + 100s', p.predictedStart, iso(BASE + 100000));
  check('east stopping (struck): start == predictedStart (gated onset == prediction)', p.start, iso(BASE + 100000));
}
// C1b: same strike overrides an EARLIER bestTime baseline too.
{
  const p = periodFor(closeCfg,
    mkT({ dir: 'east', headcode: '1A01', bestTimeMs: BASE - 100000, source: 'ldb' }),
    BASE + 40000, [{ hc: '1A01', ts: BASE, dir: 'east' }]);
  check('east stopping (struck): strike overrides an earlier bestTime', p.predictedStart, iso(BASE + 100000));
}
// C2: East freight → strike+100; East non-stopping (cif) → strike+80; East ECS → strike+80.
{
  const f = periodFor(closeCfg, mkT({ dir: 'east', headcode: '6O99', type: 'freight', bestTimeMs: BASE + 300000 }),
    BASE + 10000, [{ hc: '6O99', ts: BASE, dir: 'east' }]);
  check('east freight (struck): strike + 100s', f.predictedStart, iso(BASE + 100000));
  const ns = periodFor(closeCfg, mkT({ dir: 'east', headcode: '1A02', type: 'passenger', source: 'cif', bestTimeMs: BASE + 300000 }),
    BASE + 10000, [{ hc: '1A02', ts: BASE, dir: 'east' }]);
  check('east non-stopping cif passenger (struck): strike + 80s', ns.predictedStart, iso(BASE + 80000));
  const ecs = periodFor(closeCfg, mkT({ dir: 'east', headcode: '5A05', type: 'ecs', bestTimeMs: BASE + 300000 }),
    BASE + 10000, [{ hc: '5A05', ts: BASE, dir: 'east' }]);
  check('east ECS (struck): strike + 80s (other bucket)', ecs.predictedStart, iso(BASE + 80000));
}
// C3: East, no strike → predicted = bestTime − predictedLeadSecs (180s); confirmed = bestTime − safetyNet (210s).
//     (Supersedes Change-2's original closeBefore baseline per the Change-5 correction.)
{
  const p = periodFor(closeCfg, mkT({ dir: 'east', headcode: '1A03', bestTimeMs: BASE }), BASE - 300000);
  check('east (no strike): predictedStart = bestTime − 180s', p.predictedStart, iso(BASE - 180000));
  check('east (no strike): start = bestTime − 210s (safety-net backstop)', p.start, iso(BASE - 210000));
}
// C4: West stopping, struck → BERTH-ANCHORED (register #12). transit[0003>XING] 153s − 92s lead
//     = strike + 61s, and it is INDEPENDENT of bestTime — that independence is the whole point,
//     because bestTime is minute-rounded and its 60s jumps caused the open/close inversion.
{
  const a = periodFor(closeCfg, mkT({ dir: 'west', headcode: '2W20', source: 'ldb', bestTimeMs: BASE }),
    BASE + 5000, [{ hc: '2W20', ts: BASE, dir: 'west' }]);
  check('west stopping (struck): close = 0003 strike + 61s (153−92)', a.predictedStart, iso(BASE + 61000));
  const b = periodFor(closeCfg, mkT({ dir: 'west', headcode: '2W21', source: 'ldb', bestTimeMs: BASE + 200000 }),
    BASE + 5000, [{ hc: '2W21', ts: BASE, dir: 'west' }]);
  check('west stopping (struck): a 200s-later bestTime does NOT move it', b.predictedStart, iso(BASE + 61000));
}
// C5: West stopping, no strike and no position → the pre-strike lead, the westbound analogue of
//     east predictedLeadSecs. LDB bestTime IS a departure estimate, so lead by 46s.
{
  const p = periodFor(closeCfg, mkT({ dir: 'west', headcode: '2W22', source: 'ldb', bestTimeMs: BASE }), BASE - 300000);
  check('west stopping (no strike): predictedStart = departure − 46s', p.predictedStart, iso(BASE - 46000));
  check('west stopping (no strike): start = bestTime − 90s (safety-net backstop)', p.start, iso(BASE - 90000));
}
// C6: West freight and non-stopping. Each class has its OWN anchor berth, chosen so the derived
//     offset stays positive — freight anchors at 0003 (121−92 = +29s) but `fast` cannot, because
//     92s before its crossing is BEFORE it reaches 0003 (53−92 = −39s), so fast anchors at 0001.
{
  const f = periodFor(closeCfg, mkT({ dir: 'west', headcode: '6O80', type: 'freight', source: 'cif', bestTimeMs: BASE + 300000 }),
    BASE + 5000, [{ hc: '6O80', ts: BASE, dir: 'west' }]);
  check('west freight (0003 struck): strike + 29s (121−92)', f.predictedStart, iso(BASE + 29000));

  // No strike, no position: a CIF bestTime is an interpolated CROSSING time, so lead by the full
  // 92s — NOT the 46s departure lead, which would anchor to the wrong event.
  const fn = periodFor(closeCfg, mkT({ dir: 'west', headcode: '6O81', type: 'freight', source: 'cif', bestTimeMs: BASE }), BASE - 300000);
  check('west freight (no strike, CIF): predictedStart = crossing − 92s', fn.predictedStart, iso(BASE - 92000));

  // A fast train's anchor is 0001, so a 0003 strike must NOT trigger it.
  const ns = periodFor(closeCfg, mkT({ dir: 'west', headcode: '2W23', type: 'passenger', source: 'cif', bestTimeMs: BASE + 300000 }),
    BASE + 5000, [{ hc: '2W23', ts: BASE, dir: 'west', berth: '0003' }]);
  check('west fast: a 0003 strike does NOT anchor it (0001 is its berth)', ns.predictedStart, iso(BASE + 300000 - 92000));

  // ...but a 0001 strike does.
  const nsA = periodFor(closeCfg, mkT({ dir: 'west', headcode: '2W24', type: 'passenger', source: 'cif', bestTimeMs: BASE + 300000 }),
    BASE + 5000, [{ hc: '2W24', ts: BASE, dir: 'west', berth: '0001' }]);
  // The derived offset is +2s (94−92) but minAfterStrikeSecs floors it at +10s — deliberate,
  // since at a 2s margin our own pipeline latency dominates anyway.
  check('west fast (0001 struck): floored to strike + 10s', nsA.predictedStart, iso(BASE + 10000));
}
// C7: Strike older than the TTL → ignored (baseline used); prune removes it.
{
  const staleTs = BASE - 25 * 60000;                       // 25 min ago (> 20 min TTL)
  const state = new CrossingState('t', closeCfg);
  setStrike(state, '1A04', staleTs, 'east');
  const p = state._computeClosures([mkT({ dir: 'east', headcode: '1A04', bestTimeMs: BASE })], new Date(BASE))[0];
  check('stale strike (> TTL) ignored → east baseline (bestTime − 180s)', p.predictedStart, iso(BASE - 180000));
  state._pruneCloseStrikes(BASE);
  check('prune removes the stale strike', state.closeStrikeSeen.has('1A04|0006'), false);
}
// C8: closeTrigger absent → close = bestTime − closeBefore (unchanged); start == predictedStart.
{
  const p = periodFor(legacyCfg, mkT({ dir: 'east', headcode: '1A05', bestTimeMs: BASE }), BASE - 300000);
  check('no closeTrigger: predictedStart = bestTime − closeBefore.east (90s)', p.predictedStart, iso(BASE - 90000));
  check('no closeTrigger: start == predictedStart', p.start, p.predictedStart);
}

// ---- Change 1: recordTdCloseStrike berth matching -------------------------
console.log('  -- recordTdCloseStrike berth match --');
{
  const state = new CrossingState('t', closeCfg);
  state.recordTdCloseStrike({ headcode: '1A06', to: '0006', from: '0002', ts: iso(BASE) });
  const e = state.closeStrikeSeen.get('1A06|0006');
  check('entering 0006 records an EAST strike', e ? e.direction : null, 'east');
  check('strike ts parsed from event', e ? e.ts : null, BASE);
  state.recordTdCloseStrike({ headcode: '2W24', to: '0003', from: '0001', ts: iso(BASE) });
  const w = state.closeStrikeSeen.get('2W24|0003');
  check('entering 0003 records a WEST strike', w ? w.direction : null, 'west');
  state.recordTdCloseStrike({ headcode: '9Z99', to: '9999', from: '0000', ts: iso(BASE) });
  check('entering a non-approach berth is ignored', state.closeStrikeSeen.has('9Z99|9999'), false);
}

// ---- Change 3: direction-aware hold / merge -------------------------------
console.log('  -- direction-aware merge --');
// M9: two SAME-direction trains, small positive gap → split (two periods).
{
  const state = new CrossingState('t', mergeCfg);
  const ps = state._computeClosures([
    mkT({ dir: 'east', headcode: '1A01', bestTimeMs: BASE }),
    mkT({ dir: 'east', headcode: '1A02', bestTimeMs: BASE + 150000 })   // gap +30s
  ], new Date(BASE));
  check('same-direction small positive gap → two periods (split)', ps.length, 2);
}
// M10: two OPPOSITE-direction trains — merge iff gap ≤ 20s.
{
  const state = new CrossingState('t', mergeCfg);
  const merged = state._computeClosures([
    mkT({ dir: 'east', headcode: '1A01', bestTimeMs: BASE }),
    mkT({ dir: 'west', headcode: '2W20', bestTimeMs: BASE + 200000 })   // gap = 20s
  ], new Date(BASE));
  check('opposite gap = 20s → one period (merged)', merged.length, 1);
  const split = state._computeClosures([
    mkT({ dir: 'east', headcode: '1A01', bestTimeMs: BASE }),
    mkT({ dir: 'west', headcode: '2W20', bestTimeMs: BASE + 220000 })   // gap = 40s
  ], new Date(BASE));
  check('opposite gap = 40s → two periods (split)', split.length, 2);
}
// M11: W,E,W each opposite-adjacent ≤20 → one; W,E,E → the E,E boundary splits → two.
{
  const state = new CrossingState('t', mergeCfg);
  const wew = state._computeClosures([
    mkT({ dir: 'west', headcode: '2W20', bestTimeMs: BASE }),
    mkT({ dir: 'east', headcode: '1A01', bestTimeMs: BASE + 120000 }),
    mkT({ dir: 'west', headcode: '2W21', bestTimeMs: BASE + 300000 })
  ], new Date(BASE));
  check('W,E,W opposite-adjacent ≤20s → one merged period', wew.length, 1);
  check('W,E,W merged period spans three trains', wew[0].trainCount, 3);
  const wee = state._computeClosures([
    mkT({ dir: 'west', headcode: '2W20', bestTimeMs: BASE }),
    mkT({ dir: 'east', headcode: '1A01', bestTimeMs: BASE + 120000 }),
    mkT({ dir: 'east', headcode: '1A02', bestTimeMs: BASE + 300000 })
  ], new Date(BASE));
  check('W,E,E → E,E boundary (same dir) splits → two periods', wee.length, 2);
}
// M12: same-direction TRUE overlap (prev open after next close) → merged (physical fallback).
{
  const state = new CrossingState('t', mergeCfg);
  const ps = state._computeClosures([
    mkT({ dir: 'east', headcode: '1A01', bestTimeMs: BASE }),
    mkT({ dir: 'east', headcode: '1A02', bestTimeMs: BASE + 60000 })    // gap −60s (overlap)
  ], new Date(BASE));
  check('same-direction true overlap → one period (merged)', ps.length, 1);
  check('same-direction overlap: two trains', ps[0].trainCount, 2);
}
// M13: mergeOppositeMaxGapSecs absent → legacy consecutiveWindow grouping unchanged
//      (same-dir pair merges under legacy where directional would split).
{
  const state = new CrossingState('t', legacyCfg);
  const ps = state._computeClosures([
    mkT({ dir: 'east', headcode: '1A01', bestTimeMs: BASE }),
    mkT({ dir: 'east', headcode: '1A02', bestTimeMs: BASE + 120000 })   // within consecutiveWindow
  ], new Date(BASE));
  check('no merge config → legacy consecutiveWindow merges same-dir pair (one period)', ps.length, 1);
}

// ---- Change 5b: gated CLOSED state (_deriveState) -------------------------
console.log('  -- gated state (confirmed start / predicted countdown) --');
// Period shape: not struck → start ≤ predictedStart; struck → equal.
{
  const notStruck = periodFor(closeCfg, mkT({ dir: 'east', headcode: '1A07', bestTimeMs: BASE }), BASE - 400000);
  checkTruthy('not struck: start ≤ predictedStart (backstop earlier/safer)',
    new Date(notStruck.start).getTime() <= new Date(notStruck.predictedStart).getTime());
  check('not struck: start strictly earlier than predictedStart', notStruck.start !== notStruck.predictedStart, true);
  const struck = periodFor(closeCfg, mkT({ dir: 'east', headcode: '1A07', bestTimeMs: BASE, source: 'ldb' }),
    BASE - 180000, [{ hc: '1A07', ts: BASE - 280000, dir: 'east' }]);
  check('struck: start == predictedStart', struck.start, struck.predictedStart);
  check('struck: onset = strike + 100s', struck.start, iso(BASE - 180000));
}
// Late train, strike not yet in: countdown region shows CLOSING_SOON, NOT CLOSED, until
// the backstop; then CLOSED at the safety net (no-strike east period: start −210, pred −180).
{
  const state = new CrossingState('t', closeCfg);
  state.seedSightings([{ headcode: '1A08', ts: new Date(BASE - 400000) }]);   // exists, strike missed
  state.closurePeriods = state._computeClosures([mkT({ dir: 'east', headcode: '1A08', bestTimeMs: BASE })], new Date(BASE - 400000));
  check('no strike: CLOSING_SOON before the backstop (not CLOSED)', state._deriveState(new Date(BASE - 250000)), 'CLOSING_SOON');
  check('no strike: OPEN well before the predicted close', state._deriveState(new Date(BASE - 600000)), 'OPEN');
  check('no strike: CLOSED at the safety-net backstop (bestTime − 210s)', state._deriveState(new Date(BASE - 210000)), 'CLOSED');
  check('no strike: still CLOSING_SOON just before the backstop', state._deriveState(new Date(BASE - 220000)), 'CLOSING_SOON');
}
// With a normal strike: CLOSED at strike + 100s; the backstop (−210) never triggers.
{
  const state = new CrossingState('t', closeCfg);
  const t = mkT({ dir: 'east', headcode: '1A08', bestTimeMs: BASE, source: 'ldb' });
  setStrike(state, '1A08', BASE - 280000, 'east');
  state.closurePeriods = state._computeClosures([t], new Date(BASE - 180000));
  check('struck: NOT CLOSED at −200s (before strike onset, though past −210 backstop)',
    state._deriveState(new Date(BASE - 200000)), 'CLOSING_SOON');
  check('struck: CLOSED at strike + 100s (−180s)', state._deriveState(new Date(BASE - 180000)), 'CLOSED');
}
// West stopping gate: the flip to CLOSED is driven by start (backstop/strike), NOT the
// dep−45 prediction. Not struck → start (−90) earlier than predicted (−45); struck → equal.
{
  const ns = periodFor(closeCfg, mkT({ dir: 'west', headcode: '2W25', source: 'ldb', bestTimeMs: BASE }), BASE - 300000);
  check('west stopping (no strike): start = bestTime − 90s (not the prediction)', ns.start, iso(BASE - 90000));
  check('west stopping (no strike): predictedStart = dep − 46s', ns.predictedStart, iso(BASE - 46000));
  // Struck: berth-anchored at strike+61s. The strike is 120s before bestTime, so the close lands
  // at BASE−59s, and `start` follows it — the gate equals the prediction once a strike drives it.
  const st = periodFor(closeCfg, mkT({ dir: 'west', headcode: '2W25', source: 'ldb', bestTimeMs: BASE }),
    BASE - 45000, [{ hc: '2W25', ts: BASE - 120000, dir: 'west' }]);
  check('west stopping (struck): start == predictedStart == strike + 61s', st.start, iso(BASE - 59000));
}
// Live not scheduled: a late bestTime with an on-time scheduledTime closes off bestTime.
{
  const p = periodFor(closeCfg,
    mkT({ dir: 'east', headcode: '1A10', bestTimeMs: BASE + 600000, schedMs: BASE }), BASE);
  check('close computed off LIVE bestTime, not scheduledTime', p.predictedStart, iso(BASE + 420000));
}

// ---- Clear-step-aware merge key (_openPred) ------------------------------
// Regression for the live 2026-07-25 19:08 incident: 1S27 (east) physically cleared
// the crossing at 19:07:39, but its LDB arrival estimate kept drifting later, so its
// bestTime-based openPred (19:10:30) dragged the following westbound 2Y62 into the
// same period — the app showed one continuous 4m40s closure across a gap where the
// barrier had really lifted (2m03s of false barriers-down).
console.log('  -- clear-step-aware merge key --');

const mergeClearCfg = slotted({
  ...closeCfg,
  timing: { ...closeCfg.timing, openLagSecs: { east: { passenger: 45, freight: 70 }, west: { passenger: 18, freight: 30 } } }
});

{
  // BASE = the moment 1S27 cleared. Offsets are the real ones from the incident.
  const clearTs = BASE;
  const state = new CrossingState('t', mergeClearCfg);
  setStrike(state, '1S27', clearTs - 212000, 'east'); // 0006 at 19:04:07
  state.clearStepSeen.set('1S27|east', { ts: clearTs, direction: 'east', headcode: '1S27' });            // 0004→0002 19:07:39
  const east = mkT({ dir: 'east', headcode: '1S27', bestTimeMs: clearTs + 141000 }); // stale 19:10:00
  const west = mkT({ dir: 'west', headcode: '2Y62', bestTimeMs: clearTs + 186000 }); // 19:10:45
  const periods = state._computeClosures([east, west], new Date(clearTs + 46000));   // now = 19:08:25

  check('cleared train no longer merges the follower: 2 periods, not 1', periods.length, 2);
  check('period 1 (1S27) ends at its clear step + 45s', periods[0].end, iso(clearTs + 45000));
  check('period 1 holds only the cleared train', periods[0].trains.map(t => t.headcode).join(), '1S27');
  check('period 2 (2Y62) starts on its own dep − 46s', periods[1].predictedStart, iso(clearTs + 140000));

  // The same inputs WITHOUT a recorded clear step must still merge — proving the split
  // above comes from the clear step, not from some unrelated change to the gap maths.
  const naive = new CrossingState('t', mergeClearCfg);
  setStrike(naive, '1S27', clearTs - 212000, 'east');
  const merged = naive._computeClosures([east, west], new Date(clearTs + 46000));
  check('same inputs with no clear step recorded: still one merged period', merged.length, 1);
}

{
  // Safety property: an INTERMEDIATE train's clear step must never shorten a period.
  // Both trains cleared, but the period must run to the LATER of the two ends.
  const clearTs = BASE;
  const state = new CrossingState('t', mergeClearCfg);
  state.clearStepSeen.set('1A20|east', { ts: clearTs, direction: 'east', headcode: '1A20' });
  state.clearStepSeen.set('1A21|east', { ts: clearTs + 90000, direction: 'east', headcode: '1A21' });
  const a = mkT({ dir: 'east', headcode: '1A20', bestTimeMs: clearTs + 5000 });
  const b = mkT({ dir: 'east', headcode: '1A21', bestTimeMs: clearTs + 10000 });
  const periods = state._computeClosures([a, b], new Date(clearTs + 95000));
  check('merged period ends on the LAST train\'s clear step, not the first',
    periods[periods.length - 1].end, iso(clearTs + 90000 + 45000));
}

// ---- CIF calling-pattern classification (_isStopping) --------------------
// A CIF-sourced passenger service beyond the ~2h LDB window used to be treated as
// non-stopping simply because it wasn't on the board. schedule-parser now supplies
// callsAtStation, so it can be classified from the schedule instead.
console.log('  -- CIF calling-pattern classification --');

{
  const cif = (o) => ({ ...mkT({ ...o, source: 'cif' }), callsAtStation: o.callsAtStation });

  // East: a CIF passenger that CALLS gets stoppingSecs (100), not otherSecs (80).
  const calls = periodFor(closeCfg, cif({ dir: 'east', headcode: '1C01', bestTimeMs: BASE, callsAtStation: true }),
    BASE - 300000, [{ hc: '1C01', ts: BASE - 300000, dir: 'east' }]);
  check('east CIF caller: struck close = strike + stoppingSecs(100)', calls.predictedStart, iso(BASE - 200000));

  const passes = periodFor(closeCfg, cif({ dir: 'east', headcode: '1C02', bestTimeMs: BASE, callsAtStation: false }),
    BASE - 300000, [{ hc: '1C02', ts: BASE - 300000, dir: 'east' }]);
  check('east CIF non-caller: struck close = strike + otherSecs(80)', passes.predictedStart, iso(BASE - 220000));

  const unknown = periodFor(closeCfg, cif({ dir: 'east', headcode: '1C03', bestTimeMs: BASE, callsAtStation: null }),
    BASE - 300000, [{ hc: '1C03', ts: BASE - 300000, dir: 'east' }]);
  check('east CIF unknown: falls back to otherSecs(80), the old conservative answer',
    unknown.predictedStart, iso(BASE - 220000));

  // West: a CIF caller must NOT take the DEPARTURE lead — its bestTime is an interpolated
  // CROSSING time, so it takes the full crossing lead (92s). Previously this fell to the
  // arbitrary closeBefore baseline (150s); 92s is the measured figure, so this is the same
  // guard reaching a better answer.
  const w = periodFor(closeCfg, cif({ dir: 'west', headcode: '1C04', bestTimeMs: BASE, callsAtStation: true }), BASE - 300000);
  check('west CIF caller: crossing − 92s, NOT the 46s departure lead',
    w.predictedStart, iso(BASE - 92000));

  // ...while an LDB westbound stopper takes the departure lead, because its bestTime IS a departure.
  const wl = periodFor(closeCfg, mkT({ dir: 'west', headcode: '2W30', bestTimeMs: BASE, source: 'ldb' }), BASE - 300000);
  check('west LDB stopper: departure − 46s', wl.predictedStart, iso(BASE - 46000));
}

// ---- CLOSING_SOON window matches the frontend ----------------------------
// The frontend derives its own state and flips to CLOSING SOON at 90 s. This state
// field only feeds the state log, so it must agree with what the user actually saw.
console.log('  -- CLOSING_SOON window --');

{
  const state = new CrossingState('t', closeCfg);
  // Struck east stopper: predicted close == confirmed close == strike + 100s.
  const strike = BASE - 100000;                       // close lands exactly at BASE
  setStrike(state, '1A30', strike, 'east');
  const t = mkT({ dir: 'east', headcode: '1A30', bestTimeMs: BASE + 180000 });
  state.closurePeriods = state._computeClosures([t], new Date(BASE - 120000));

  check('OPEN at 100s before the predicted close', state._deriveState(new Date(BASE - 100000)), 'OPEN');
  check('CLOSING_SOON at exactly 90s before', state._deriveState(new Date(BASE - 90000)), 'CLOSING_SOON');
  check('CLOSING_SOON at 30s before', state._deriveState(new Date(BASE - 30000)), 'CLOSING_SOON');
  check('CLOSED once the close time is reached', state._deriveState(new Date(BASE)), 'CLOSED');
}

// ---- Per-class eastbound close anchors -----------------------------------
// Approach berth 0006 contains Southwick, so its strike means two different things
// depending on whether the service calls there. Each class anchors to its own berth.
console.log('  -- per-class eastbound anchors --');

const classCfg = slotted({
  name: 'Class Test', road: 'Test Rd',
  td: {
    east: {
      approach: { from: '0006', to: '0004' },
      clear: { from: '0004', to: '0002' },
      approachChain: ['0016', '0014', '0012', '0010', '0008', '0006', '0004']
    },
    west: {
      approach: { from: '0003', to: '0005' },
      clear: { from: '0005', to: '0007' },
      approachChain: ['T682', 'T677', '0001', '0003', '0005']
    }
  },
  timing: {
    closeBefore: { east: 1.5, west: 2.5 },
    openAfter: { east: 0.5, west: 0.5 },
    consecutiveWindow: 1.5,
    closeTrigger: {
      east: {
        classes: {
          stopping:      { berth: '0008', offsetSecs: 40 },
          stoppingLocal: { berth: '0006', offsetSecs: 100 },
          fast:          { berth: '0008', offsetSecs: 20 },
          ecs:           { berth: '0008', offsetSecs: 85 },
          freight:       { berth: '0006', offsetSecs: 20 }
        },
        predictedLeadSecs: 180,
        safetyNetSecs: 145,
        confirmedMayFollowPredicted: true   // as production: "Soon" is live eastbound
      },
      west: {
        crossingLeadSecs: 92,
        predictedDepartureLeadSecs: 46,
        classes: { stopping: { berth: '0003' }, freight: { berth: '0003' },
                   ecs: { berth: '0001' }, fast: { berth: '0001' } },
        minAfterStrikeSecs: 10,
        safetyNetSecs: 90
      }
    },
    mergeOppositeMaxGapSecs: 20, sameDirectionShare: 'overlap'
  }
});

// class determination
{
  const st = new CrossingState('t', classCfg);
  const cls = (o) => st._approachStopClass({ ...mkT({ dir: 'east', ...o }), callsAtApproach: o.callsAtApproach });
  check('freight → freight class', cls({ headcode: '6O68', type: 'freight' }), 'freight');
  check('5xxx ECS → ecs class', cls({ headcode: '5T91', type: 'ecs' }), 'ecs');
  check('LDB stopper NOT calling Southwick → stopping (class A)',
    cls({ headcode: '1H67', bestTimeMs: BASE, callsAtApproach: false }), 'stopping');
  check('LDB stopper calling Southwick → stoppingLocal (class B)',
    cls({ headcode: '1N61', bestTimeMs: BASE, callsAtApproach: true }), 'stoppingLocal');
  check('unknown Southwick answer → stoppingLocal (the calibrated rule)',
    cls({ headcode: '1N99', bestTimeMs: BASE, callsAtApproach: null }), 'stoppingLocal');
  const cifPass = { ...mkT({ dir: 'east', headcode: '1Z01', bestTimeMs: BASE, source: 'cif' }), callsAtStation: false };
  check('non-caller passenger → fast', st._approachStopClass(cifPass), 'fast');
}

// Southwick answer resolved from the CIF schedule by UID, for an LDB-sourced train
{
  const st = new CrossingState('t', classCfg);
  st.scheduleTrains = [{ uid: 'W12345', headcode: '1H67', callsAtApproach: false, callsAtStation: true }];
  const t = { ...mkT({ dir: 'east', headcode: '1H67', bestTimeMs: BASE }), uid: 'W12345' };
  check('LDB train inherits the Southwick answer from CIF by UID', st._approachStopClass(t), 'stopping');
}

// ...and by HEADCODE only within the timetable-match window (bug d, 2026-11-12). Headcodes are
// reused through the day; the first entry with the headcode used to answer for every run.
{
  const st = new CrossingState('t', classCfg);
  const MID = BASE - 10 * 3600000;                                   // "midnight": BASE is 10:00
  st._scheduleTimeToDate = mins => new Date(MID + mins * 60000);
  st.scheduleTrains = [
    { uid: 'W1', headcode: '1N61', callsAtApproach: false, callsAtStation: true, estimatedCrossingMins: 7 * 60 },
    { uid: 'W2', headcode: '1N61', callsAtApproach: true,  callsAtStation: true, estimatedCrossingMins: 10 * 60 + 2 }];
  const board = (ms) => ({ ...mkT({ dir: 'east', headcode: '1N61', bestTimeMs: ms }), uid: 'NOT-IN-CIF' });
  check('headcode match takes the run nearest in time (was: the first of the day)',
    st._callsAtApproachStop(board(BASE)), true);
  check('...the 07:00 run still answers for itself', st._callsAtApproachStop(board(MID + 7 * 3600000 + 60000)), false);
  check('...and a run with no entry within 20 min is unknown, not borrowed',
    st._callsAtApproachStop(board(MID + 13 * 3600000)), null);
  check('...which falls to stoppingLocal, the calibrated anchor', st._approachStopClass(board(MID + 13 * 3600000)), 'stoppingLocal');
}

// each class anchors to its own berth + offset
{
  const anchored = (o, strikes) => {
    const st = new CrossingState('t', classCfg);
    for (const s of strikes) setStrike(st, o.headcode, s.ts, 'east', s.berth);
    const t = { ...mkT({ dir: 'east', ...o }), callsAtApproach: o.callsAtApproach };
    return st._computeClosures([t], new Date(BASE - 300000))[0];
  };
  check('class A: 0008 strike + 40s',
    anchored({ headcode: '1H67', bestTimeMs: BASE, callsAtApproach: false },
      [{ ts: BASE - 240000, berth: '0008' }]).predictedStart, iso(BASE - 200000));
  check('class B: 0006 strike + 100s (unchanged)',
    anchored({ headcode: '1N61', bestTimeMs: BASE, callsAtApproach: true },
      [{ ts: BASE - 240000, berth: '0006' }]).predictedStart, iso(BASE - 140000));
  check('freight: 0006 strike + 20s (NOT the fast-passenger rule)',
    anchored({ headcode: '6O68', type: 'freight', bestTimeMs: BASE },
      [{ ts: BASE - 240000, berth: '0006' }]).predictedStart, iso(BASE - 220000));
  check('ecs: 0008 strike + 85s',
    anchored({ headcode: '5T91', type: 'ecs', bestTimeMs: BASE },
      [{ ts: BASE - 240000, berth: '0008' }]).predictedStart, iso(BASE - 155000));

  // A class-A train striking 0006 must NOT re-anchor — 0006 is not its berth. This is
  // what caused the CLOSED → CLOSING_SOON → CLOSED flicker on every 1H service.
  check('class A ignores a 0006 strike (wrong berth for its class)',
    anchored({ headcode: '1H67', bestTimeMs: BASE, callsAtApproach: false },
      [{ ts: BASE - 100000, berth: '0006' }]).predictedStart, iso(BASE - 180000));
}

// ---- Position-gated backstop ---------------------------------------------
console.log('  -- position-gated backstop --');
{
  // Sighted throughout — this block is the live POSITION gate, not the sighting gate. "No
  // live position" means TD saw the train and no longer has a berth for it: a missed strike,
  // exactly what the backstop is for. Never-sighted is covered under "sighting gate on CLOSED".
  const withPos = (berth) => {
    const st = new CrossingState('t', classCfg);
    st.seedSightings([{ headcode: '1H67', ts: new Date(BASE - 300000) }]);
    const t = { ...mkT({ dir: 'east', headcode: '1H67', bestTimeMs: BASE }), callsAtApproach: false };
    if (berth) st.liveTrains.set('1H67', { berth, lastSeen: BASE - 200000 });
    return st._computeClosures([t], new Date(BASE - 200000))[0];
  };
  check('no live position: backstop applies (bestTime − 145s)', withPos(null).start, iso(BASE - 145000));
  // Upstream: the gated close is HELD into the near future, never pulled earlier. It must
  // be strictly LATER than the ungated backstop, otherwise the gate would make CLOSED fire
  // sooner for a train we can see has not arrived — which is what it did on first write.
  const up = withPos('0012');
  check('upstream, backstop still future: gated close = the backstop, never earlier',
    up.start, iso(BASE - 145000));
  check('upstream close is NOT pulled back to the pre-strike prediction',
    Date.parse(up.start) > BASE - 180000, true);

  // Once the backstop time itself has passed, the hold has to bind — otherwise a train
  // we can see is still four berths away would show CLOSED off a drifting bestTime.
  const late = (berth, nowMs) => {
    const st = new CrossingState('t', classCfg);
    st.seedSightings([{ headcode: '1H67', ts: new Date(BASE - 300000) }]);
    const t = { ...mkT({ dir: 'east', headcode: '1H67', bestTimeMs: BASE }), callsAtApproach: false };
    if (berth) st.liveTrains.set('1H67', { berth, lastSeen: nowMs });
    return st._computeClosures([t], new Date(nowMs))[0];
  };
  const held = late('0012', BASE - 100000);          // past bestTime−145s, still at 0012
  // The bound is the CLASS's own lag from its own anchor — 1H67 is `stopping`, so 0008+40s
  // — not the flat 30s constant this used to assert (register #14). Two reasons it changed:
  // the old number was arbitrary where this one is the same offset the prediction uses, and
  // at 30s it still let CLOSED fire well before the train's own predicted close. Holding at
  // now+offset also means the value joins continuously to strike+offset when the strike lands.
  check('upstream past the backstop time: close held to now + the class offset (not CLOSED)',
    held.start, iso(BASE - 100000 + 40000));
  check('...so the period is still in the future — no CLOSED', Date.parse(held.start) > BASE - 100000, true);
  const free = late('0006', BASE - 100000);          // same instant, but past the anchor
  check('past the anchor at the same instant: backstop applies and CLOSED is allowed',
    Date.parse(free.start) <= BASE - 100000, true);
  check('at the anchor berth (0008) with no strike: backstop applies', withPos('0008').start, iso(BASE - 145000));
  check('past the anchor (0006) with no strike: backstop applies', withPos('0006').start, iso(BASE - 145000));
  check('elsewhere in the TD area (not on the chain): backstop applies', withPos('A012').start, iso(BASE - 145000));
}

// ---- Regression: the 2026-07-24 21:42 false CLOSED (1H67) -----------------
// Real timings: 0008 in 20:42:04, 0006 in 20:43:22, crossed 20:44:58, bestTime 20:46:00.
// Old behaviour: backstop (bestTime−210 = 20:42:30) fired CLOSED while the train was
// still in 0008; the 0006 strike then pushed the close out to 20:45:02 — four seconds
// AFTER it had already crossed the road — un-CLOSING and re-CLOSING the app.
console.log('  -- 1H67 regression (2026-07-24) --');
{
  const T = (hhmmss) => Date.parse(`2026-07-24T${hhmmss}Z`);
  const st = new CrossingState('t', classCfg);
  const t = { ...mkT({ dir: 'east', headcode: '1H67', bestTimeMs: T('20:46:00') }), callsAtApproach: false };

  // 20:42:03 — one second before reaching 0008, TD shows it in 0010.
  st.liveTrains.set('1H67', { berth: '0010', lastSeen: T('20:42:03') });
  let p = st._computeClosures([t], new Date(T('20:42:03')))[0];
  check('at 20:42:03 (in 0010): NOT closed — backstop held off by position',
    new Date(p.start) <= new Date(T('20:42:03')), false);

  // 20:42:04 — strikes 0008, its anchor.
  st.recordTdBerth({ headcode: '1H67', to: '0008', from: '0010', ts: new Date(T('20:42:04')).toISOString() });
  setStrike(st, '1H67', T('20:42:04'), 'east', '0008');
  p = st._computeClosures([t], new Date(T('20:42:04')))[0];
  check('0008 strike anchors the close to 20:42:44 (strike + 40s)', p.predictedStart, iso(T('20:42:44')));
  check('confirmed == predicted once struck', p.start, p.predictedStart);

  // 20:43:22 — strikes 0006. Must NOT move anything for this class.
  st.recordTdBerth({ headcode: '1H67', to: '0006', from: '0008', ts: new Date(T('20:43:22')).toISOString() });
  setStrike(st, '1H67', T('20:43:22'), 'east', '0006');
  const p2 = st._computeClosures([t], new Date(T('20:43:22')))[0];
  check('0006 strike does not move the close (no flicker)', p2.predictedStart, iso(T('20:42:44')));
  check('close now precedes the real crossing (20:44:58) by 134s',
    Math.round((T('20:44:58') - Date.parse(p2.predictedStart)) / 1000), 134);
}

// ---- Last-known train cache (feedback picker anchors) --------------------
// An LDB board lists only services still to call, so once a train departs it matches
// nothing but its CIF entry — and CIF entries carry no schedArr/schedDep/liveArr/liveDep
// at all. An OPEN tap is attributed to a just-cleared train by definition, so all four
// calibration anchors were being lost for exactly the events that need them.
//
// _mergeTrains reads the real clock (unlike _computeClosures, which takes an explicit
// `now`), so these are built around Date.now() rather than the fixed BASE epoch.
const NOW = Date.now();
const iso2 = (ms) => new Date(ms).toISOString();
const ldbTrain = (o) => ({
  origin: 'A', destination: 'B', operator: 'ZZ',
  scheduledTime: iso2(o.bestMs), bestTime: iso2(o.bestMs),
  direction: o.dir, delayMins: 0, isUncertain: false, etaText: 'On time',
  headcode: o.hc, uid: o.uid || null, trainType: 'passenger', source: 'ldbsv',
  schedArr: o.schedArr || '21:17', schedDep: o.schedDep || '21:18',
  liveArr: o.liveArr === undefined ? '21:18' : o.liveArr,
  liveDep: o.liveDep === undefined ? '21:19' : o.liveDep,
  dedupKey: 'x'
});

// ---- Feedback picker keeps its time anchors after departure ---------------
console.log('  -- picker anchors survive departure --');
{
  const state = new CrossingState('t', classCfg);
  state.ldbTrains = [ldbTrain({ hc: '1H69', dir: 'east', bestMs: NOW + 60000,
    schedArr: '21:17', schedDep: '21:18', liveArr: '21:19', liveDep: '21:20' })];
  state._mergeTrains();                                   // board still lists it: cached
  state.recordTdBerth({ headcode: '1H69', to: '0002', from: '0004', ts: iso2(NOW) });
  state.ldbTrains = [];                                   // departed: off the board
  const live = state.getLiveTrains(NOW + 1000).find(t => t.headcode === '1H69');
  check('departed train still resolves', !!live, true);
  check('schedArr survives the departure', live ? live.schedArr : null, '21:17');
  check('schedDep survives the departure', live ? live.schedDep : null, '21:18');
  check('liveArr survives the departure', live ? live.liveArr : null, '21:19');
  check('liveDep survives the departure', live ? live.liveDep : null, '21:20');
  check('direction still resolved (not "unknown")', live ? live.direction : null, 'east');
  check('stopping stays true rather than degrading to "unknown"', live ? live.stopping : null, true);

  // The real-world shape: Darwin KEEPS the departed service on the board and blanks the
  // estimates rather than dropping the row, so the live match still wins the record
  // lookup while holding nothing. Observed 2026-07-26 on 1N34.
  const st2 = new CrossingState('t', classCfg);
  st2.ldbTrains = [ldbTrain({ hc: '1N34', dir: 'west', bestMs: NOW + 60000,
    schedArr: '21:09', schedDep: '21:09', liveArr: '21:11', liveDep: '21:12' })];
  st2._mergeTrains();
  st2.recordTdBerth({ headcode: '1N34', to: '0007', from: '0005', ts: iso2(NOW) });
  // same row, estimates blanked as it arrives then departs
  st2.ldbTrains = [ldbTrain({ hc: '1N34', dir: 'west', bestMs: NOW + 60000,
    schedArr: '21:09', schedDep: '21:09', liveArr: null, liveDep: null })];
  st2._mergeTrains();
  const l2 = st2.getLiveTrains(NOW + 2000).find(t => t.headcode === '1N34');
  check('board blanks liveArr but keeps the row: last value retained', l2 ? l2.liveArr : null, '21:11');
  check('board blanks liveDep but keeps the row: last value retained', l2 ? l2.liveDep : null, '21:12');
  check('scheduled times unaffected', l2 ? l2.schedArr : null, '21:09');

  // A headcode reused much later in the day must not resolve to this morning's working.
  state.knownTrains.get('1H69').sourceSeenMs = NOW - 60 * 60000;
  state._mergeTrains();
  check('cache entry expires after its TTL', state.knownTrains.has('1H69'), false);
}

// ---- closeConfirmed / state derivation / west invariant ------------------
console.log('  -- closeConfirmed + state + west invariant --');

{
  // closeConfirmed reflects the train that SETS the gating close, not just any strike.
  const st = new CrossingState('t', classCfg);
  const t = { ...mkT({ dir: 'east', headcode: '1H67', bestTimeMs: BASE }), callsAtApproach: false };
  let p = st._computeClosures([t], new Date(BASE - 300000))[0];
  check('unstruck period: closeConfirmed false', p.closeConfirmed, false);

  setStrike(st, '1H67', BASE - 240000, 'east', '0008');
  p = st._computeClosures([t], new Date(BASE - 200000))[0];
  check('struck at its anchor: closeConfirmed true', p.closeConfirmed, true);
  check('...and start == predictedStart', p.start, p.predictedStart);

  // A strike on the WRONG berth for the class must not claim confirmation.
  const st2 = new CrossingState('t', classCfg);
  setStrike(st2, '1H67', BASE - 100000, 'east', '0006');   // class A anchors on 0008
  const p2 = st2._computeClosures([t], new Date(BASE - 90000))[0];
  check('strike on a berth this class does not anchor to: closeConfirmed false',
    p2.closeConfirmed, false);
}

{
  // _deriveState must not skip a period whose predicted close has passed but whose
  // gating start has not — the window that exists because safetyNet < predictedLead.
  const st = new CrossingState('t', classCfg);
  const t = { ...mkT({ dir: 'east', headcode: '1H67', bestTimeMs: BASE }), callsAtApproach: false };
  st.closurePeriods = st._computeClosures([t], new Date(BASE - 300000));
  const pred = Date.parse(st.closurePeriods[0].predictedStart);   // BASE − 180s
  const start = Date.parse(st.closurePeriods[0].start);           // BASE − 145s
  check('the gap under test exists (start after predictedStart)', start > pred, true);
  check('before the predicted close: CLOSING_SOON', st._deriveState(new Date(pred - 30000)), 'CLOSING_SOON');
  check('predicted passed, gate not reached: still CLOSING_SOON (was OPEN)',
    st._deriveState(new Date(pred + 10000)), 'CLOSING_SOON');
  check('gate reached: CLOSED', st._deriveState(new Date(start + 1000)), 'CLOSED');
}

{
  // The API's state must reflect request time, not the last recompute.
  const st = new CrossingState('t', classCfg);
  const t = { ...mkT({ dir: 'east', headcode: '1H67', bestTimeMs: Date.now() + 600000 }), callsAtApproach: false };
  st.ldbTrains = [];
  st.closurePeriods = st._computeClosures([t], new Date());
  st.state = 'CLOSED';                                     // deliberately stale
  check('getApiState derives state fresh rather than serving the stored value',
    st.getApiState().state === 'CLOSED', false);
}

{
  // West: the gated close must never sit later than the prediction it backs up.
  const wCfg = JSON.parse(JSON.stringify(classCfg));
  const nonStop = mkT({ dir: 'west', headcode: '6O99', type: 'freight', bestTimeMs: BASE, source: 'cif' });
  const stW = new CrossingState('t', wCfg);
  const pw = stW._computeClosures([nonStop], new Date(BASE - 400000))[0];
  check('west non-stopping: gated close clamped to the prediction, not 60s later',
    pw.start, pw.predictedStart);
  check('...which is bestTime − crossingLeadSecs (92s), the measured lead',
    pw.predictedStart, iso(BASE - 92000));

  // ...and a west stopper is untouched: its backstop is already earlier.
  const stopW = mkT({ dir: 'west', headcode: '2W30', bestTimeMs: BASE, source: 'ldb' });
  const stW2 = new CrossingState('t', wCfg);
  stW2.seedSightings([{ headcode: '2W30', ts: new Date(BASE - 400000) }]);
  const ps = stW2._computeClosures([stopW], new Date(BASE - 400000))[0];
  check('west stopper: still gated at bestTime − 90s (no regression)', ps.start, iso(BASE - 90000));
  check('west stopper: prediction is departure − 46s', ps.predictedStart, iso(BASE - 46000));
}

// ---- The sighting gate on CLOSED (1H92 / 6O40, 2026-08-03) ----------------------
// A CIF train TD has never seen must not reach CLOSED off its timetable. The countdown is
// deliberately untouched — it still predicts and still reaches CLOSING_SOON.
console.log('  -- sighting gate on CLOSED --');
{
  const t = () => mkT({ dir: 'east', headcode: '1H92', bestTimeMs: BASE, source: 'cif' });
  const unseen = periodFor(closeCfg, t(), BASE - 250000, [], false);
  const seen = periodFor(closeCfg, t(), BASE - 250000, [], true);
  check('unsighted: the prediction is unchanged (bestTime - 180s)', unseen.predictedStart, iso(BASE - 180000));
  check('sighted but unstruck: backstop still fires (bestTime - 210s)', seen.start, iso(BASE - 210000));
  check('unsighted: the gated close is NOT at the backstop', unseen.start !== iso(BASE - 210000), true);
  check('unsighted: the gated close is held into the future', Date.parse(unseen.start) > BASE - 250000, true);
  // The gate must keep deferring as the clock advances, or CLOSED merely arrives late.
  const sweep = [300, 250, 200, 150, 100, 50, 0].map(sec => {
    const nowMs = BASE - sec * 1000;
    const st = new CrossingState('t', closeCfg);
    st.closurePeriods = st._computeClosures([t()], new Date(nowMs));
    return st._deriveState(new Date(nowMs));
  });
  check('unsighted: never CLOSED anywhere across its approach', sweep.includes('CLOSED'), false);
  check('unsighted: but it does still reach CLOSING_SOON', sweep.includes('CLOSING_SOON'), true);
}

// A remembered position counts as a sighting only inside the horizon the map is pruned at
// (3 Sep 2026: 1H72's 00:47 UTC position outlived the 03:00 reset because nothing else
// stepped, and its 02:31 board entry went to BARRIERS DOWN with no train).
{
  const t = () => mkT({ dir: 'east', headcode: '1H92', bestTimeMs: BASE, source: 'cif' });
  const nowMs = BASE - 250000;
  const withPosition = ageMs => {
    const st = new CrossingState('t', closeCfg);
    st.liveTrains.set('1H92', { berth: '0202', fromBerth: '0023', event: 'CA', lastSeen: nowMs - ageMs, history: [] });
    return st._computeClosures([t()], new Date(nowMs))[0];
  };
  const stale = withPosition(93 * 60000), fresh = withPosition(5 * 60000);
  check('position 93 min old, no sighting since the reset: held like an unsighted train',
    Date.parse(stale.start) > nowMs && stale.start !== iso(BASE - 210000), true);
  check('position 5 min old: still a sighting, the backstop fires', fresh.start, iso(BASE - 210000));
}

// A runs-as-required path with a measured run rate of 0 and no sighting is dropped from the
// train list outright, so it cannot drive OR bridge a closure (6O40, 2026-08-03).
{
  const SOON = Date.now() + 600000;   // _mergeTrains reads the wall clock, not BASE
  const rar = (o) => ({ headcode: '6O40', direction: 'east', trainType: 'freight',
    estimatedCrossingMins: 0, origin: 'A', destination: 'B', operator: 'ZZ',
    runsAsRequired: true, recentRunRate: 0, ...o });
  const mk = (entries, sight) => {
    const st = new CrossingState('t', closeCfg);
    if (sight) st.seedSightings([{ headcode: '6O40', ts: new Date(SOON) }]);
    st.scheduleTrains = entries;
    st._scheduleTimeToDate = () => new Date(SOON);
    return st._mergeTrains().filter(x => x.headcode === '6O40');
  };
  check('runsAsRequired + rate 0 + unsighted: dropped', mk([rar({})], false).length, 0);
  check('runsAsRequired + rate 0 + SIGHTED: kept (a sighting beats the rate)', mk([rar({})], true).length, 1);
  check('runsAsRequired + rate null (no data): kept, null is not zero',
    mk([rar({ recentRunRate: null })], false).length, 1);
  check('rate 0 but NOT runsAsRequired: kept (a booked path is not conditional)',
    mk([rar({ runsAsRequired: false })], false).length, 1);
}

// ---- openAfterSecs: the far-out barrier-up fallback ------------------------------
console.log('  -- openAfterSecs (bottom rung of the barrier-up ladder) --');
{
  const mkSt = (timing) => new CrossingState('t', { name:'x', road:'y', timing });
  // The bug this replaced: `oa[direction] || 0.5` treated an explicit 0 as missing, so
  // setting east to 0 silently stayed +30s.
  check('legacy minutes: explicit 0 is honoured, not coerced to 0.5',
    mkSt({ openAfter: { east: 0, west: 0.5 } })._getOpenAfterSecs('east'), 0);
  check('legacy minutes: absent direction still defaults to 0.5 min',
    mkSt({ openAfter: { west: 0.5 } })._getOpenAfterSecs('east'), 30);
  check('legacy minutes converted to seconds',
    mkSt({ openAfter: { east: 2.5 } })._getOpenAfterSecs('east'), 150);
  check('flat openAfterSecs still supported (other crossings / rollback)',
    mkSt({ openAfter: { east: 0.5 }, openAfterSecs: { east: 12 } })._getOpenAfterSecs('east'), 12);

  // Source-aware split: one value cannot serve both anchors.
  const split = { openAfter: { east: 0.5, west: 0.5 }, openAfterSecs: {
    crossingAnchored: { east: 40, west: 20 }, stationAnchored: { east: -21, west: 55 } } };
  const st2 = mkSt(split);
  check('cif east -> crossing-anchored +40s', st2._getOpenAfterSecs('east', 'cif'), 40);
  check('cif west -> crossing-anchored +20s', st2._getOpenAfterSecs('west', 'cif'), 20);
  check('ldbsv east -> station-anchored -21s', st2._getOpenAfterSecs('east', 'ldbsv'), -21);
  check('ldb east -> station-anchored too (poller has used both labels)',
    st2._getOpenAfterSecs('east', 'ldb'), -21);
  check('unknown source -> station-anchored (the safe default, not CIF)',
    st2._getOpenAfterSecs('east', undefined), -21);
  check('the two anchors differ by 61s eastbound — why one value cannot serve both',
    st2._getOpenAfterSecs('east', 'cif') - st2._getOpenAfterSecs('east', 'ldbsv'), 61);

  // The shipped Portslade values, reaching _openPred with the train's own source.
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const st = new CrossingState('portslade', SHIPPED);
  const at = (dir, src) => st._openPred(
    { ...mkT({ dir, headcode: dir === 'east' ? '1E90' : '2W90', bestTimeMs: BASE }), source: src },
    new Date(BASE - 300000)).toISOString();
  check('shipped: east CIF open = bestTime + 40s', at('east', 'cif'), iso(BASE + 40000));
  check('shipped: west CIF open = bestTime + 20s', at('west', 'cif'), iso(BASE + 20000));
  check('shipped: east LDB open = bestTime - 21s', at('east', 'ldbsv'), iso(BASE - 21000));
  check('shipped: west LDB open = bestTime + 55s', at('west', 'ldbsv'), iso(BASE + 55000));
}

// ---- Berth projection: sharpening prediction ------------------------------
// The prediction engine IS the close/open logic, fed a projected anchor time when the
// real one hasn't happened yet. Measured transits are the only stored input, so
// recalibrating an offset moves the projection with it — no regeneration.
console.log('  -- berth projection --');

const projCfg = JSON.parse(JSON.stringify(classCfg));
projCfg.timing.openLagSecs = { east: { passenger: 45, freight: 70 }, west: { passenger: 18, freight: 30 } };
projCfg.transits = {
  east: {
    stopping:      { '0010>0008': { secs: 157, sdSecs: 23, n: 2229 },
                     '0010>XING': { secs: 355, sdSecs: 36, n: 2229 },
                     '0008>XING': { secs: 189, sdSecs: 28, n: 2235 } },
    stoppingLocal: { '0008>0006': { secs: 71, sdSecs: 14, n: 4553 } }
  }
};
classCfg.transits = Object.assign({}, classCfg.transits, { west: closeCfg.transits.west });
const NOW2 = Date.now();
const eastT = (o) => ({ ...mkT({ dir: 'east', headcode: o.hc, bestTimeMs: o.bestMs }),
                        callsAtApproach: o.fsg === undefined ? false : o.fsg });

{
  const st = new CrossingState('t', projCfg);
  const t = eastT({ hc: '1H67', bestMs: NOW2 + 400000 });
  st.recordTdBerth({ headcode: '1H67', to: '0010', from: '0012', ts: new Date(NOW2).toISOString() });

  // 0010 → 0008 is 157s, and class A closes at 0008 + 40 ⇒ close ≈ now + 197s
  const p = st._computeClosures([t], new Date(NOW2 + 1000))[0];
  check('close projected from the current berth, not bestTime',
    Math.round((Date.parse(p.predictedStart) - NOW2) / 1000), 197);

  // ...and it is the CLOSE LOGIC being projected: change the offset, the projection moves
  const cfg2 = JSON.parse(JSON.stringify(projCfg));
  cfg2.timing.closeTrigger.east.classes.stopping.offsetSecs = 90;   // 40 -> 90
  const st2 = new CrossingState('t', cfg2);
  st2.recordTdBerth({ headcode: '1H67', to: '0010', from: '0012', ts: new Date(NOW2).toISOString() });
  const p2 = st2._computeClosures([eastT({ hc: '1H67', bestMs: NOW2 + 400000 })], new Date(NOW2 + 1000))[0];
  check('recalibrating the offset moves the projection with it (no regeneration)',
    Math.round((Date.parse(p2.predictedStart) - NOW2) / 1000), 247);
}

{
  // A real strike must beat a projection, and must collapse it to the exact value.
  const st = new CrossingState('t', projCfg);
  const t = eastT({ hc: '1H67', bestMs: NOW2 + 400000 });
  st.recordTdBerth({ headcode: '1H67', to: '0010', from: '0012', ts: new Date(NOW2).toISOString() });
  setStrike(st, '1H67', NOW2 + 150000, 'east', '0008');
  const p = st._computeClosures([t], new Date(NOW2 + 151000))[0];
  check('a real strike overrides the projection', p.predictedStart, iso(NOW2 + 190000));
  check('...and the close is then confirmed', p.closeConfirmed, true);
}

{
  // A projection is an estimate, never confirmation: it must not gate CLOSED.
  const st = new CrossingState('t', projCfg);
  const t = eastT({ hc: '1H67', bestMs: NOW2 + 400000 });
  st.recordTdBerth({ headcode: '1H67', to: '0010', from: '0012', ts: new Date(NOW2).toISOString() });
  const p = st._computeClosures([t], new Date(NOW2 + 1000))[0];
  check('projected close does NOT mark the period confirmed', p.closeConfirmed, false);
  check('projected close does NOT become the CLOSED gate', p.start === p.predictedStart, false);
}

{
  // No live position, or no transit sample: fall back to the bestTime prediction exactly
  // as before, so a crossing without a table is unaffected.
  const st = new CrossingState('t', projCfg);
  const t = eastT({ hc: '1H67', bestMs: NOW2 + 400000 });
  const p = st._computeClosures([t], new Date(NOW2))[0];
  check('no live position: falls back to bestTime − predictedLeadSecs',
    Math.round((Date.parse(p.predictedStart) - NOW2) / 1000), 220);

  const bare = new CrossingState('t', classCfg);      // no transits at all
  bare.recordTdBerth({ headcode: '1H67', to: '0010', from: '0012', ts: new Date(NOW2).toISOString() });
  const pb = bare._computeClosures([eastT({ hc: '1H67', bestMs: NOW2 + 400000 })], new Date(NOW2))[0];
  check('no transit table: unchanged behaviour',
    Math.round((Date.parse(pb.predictedStart) - NOW2) / 1000), 220);
}

{
  // OPEN: reopen projected from the current berth instead of the now+60 placeholder that
  // trailed the clock and made the countdown run backwards.
  const st = new CrossingState('t', projCfg);
  const t = eastT({ hc: '1H67', bestMs: NOW2 - 60000 });      // bestTime already passed
  st.tdSeenToday.set('1H67', new Date(NOW2));
  st.recordTdBerth({ headcode: '1H67', to: '0010', from: '0012', ts: new Date(NOW2).toISOString() });
  const p = st._computeClosures([t], new Date(NOW2 + 1000))[0];
  // 0010 → XING 355s, east passenger open lag 45s ⇒ reopen ≈ now + 400s
  check('reopen projected from the berth (not now + 60s)',
    Math.round((Date.parse(p.end) - NOW2) / 1000), 400);

  // and it must never land in the past while the train demonstrably hasn't cleared
  const late = st._computeClosures([t], new Date(NOW2 + 600000))[0];
  check('a stale projection is floored into the future, never expiring the closure',
    Date.parse(late.end) > NOW2 + 600000, true);
}

// ---- CIF merge: berth projection replaces the area-entry stopgap ----------
console.log('  -- CIF projection replaces areaEntryLeadSecs --');
{
  const cfg2 = JSON.parse(JSON.stringify(projCfg));
  const mk2 = () => ({ uid: 'C1', headcode: '1N63', direction: 'east', trainType: 'passenger',
    estimatedCrossingMins: 0, origin: 'A', destination: 'B', operator: 'ZZ',
    callsAtStation: true, callsAtApproach: false, source: 'schedule' });
  const T = Date.now();

  // Sighted entering area LA 20 min ago. The old rule projects sighting + 150s and drops
  // the train 3 min after that — i.e. ~15 min before it actually crosses. Measured over
  // 10 days this fires for 95% of eastbound trains.
  const stale = new CrossingState('t', cfg2);
  stale._scheduleTimeToDate = () => new Date(T - 10 * 60000);
  stale.scheduleTrains = [mk2()];
  stale.recordTdSighting('1N63', new Date(T - 20 * 60000));
  check('old path: a long-sighted train is dropped even though it is still coming',
    stale._mergeTrains().some(m => m.headcode === '1N63'), false);

  // Same train, but TD has it on our chain at 0010.
  const seen = new CrossingState('t', cfg2);
  seen._scheduleTimeToDate = () => new Date(T - 10 * 60000);
  seen.scheduleTrains = [mk2()];
  seen.recordTdSighting('1N63', new Date(T - 20 * 60000));
  seen.recordTdBerth({ headcode: '1N63', to: '0010', from: '0012', ts: new Date(T).toISOString() });
  const m = seen._mergeTrains().find(x => x.headcode === '1N63');
  check('berth projection keeps a train we can actually see', !!m, true);
  check('...with bestTime measured from the berth (0010 → crossing = 355s)',
    m ? Math.round((m.bestTime.getTime() - T) / 1000) : null, 355);
  check('...and labelled as a position estimate', m ? m.etaText : null, 'Live (berth)');
}

// ---- Restart artefact: seed the first-sighting map --------------------------
// tdSeenToday is memory-only, so a restart stamps every train then in area LA with a
// "first sighting" at boot; any whose scheduled crossing has passed is re-projected as
// imminent. Observed 2026-07-26 21:42:13 — two CIF services that never ran were merged
// into a real closure and held BARRIERS DOWN for 5m31s.
console.log('  -- restart: seeded sightings --');
{
  const T = Date.now();
  const ghost = () => ({ uid: 'G1', headcode: '1H90', direction: 'west', trainType: 'passenger',
    estimatedCrossingMins: 0, origin: 'A', destination: 'B', operator: 'ZZ' });

  // Cold restart: the train ran an hour ago, but its only sighting is stamped now.
  const cold = new CrossingState('t', cfg);
  cold._scheduleTimeToDate = () => new Date(T - 60 * 60000);
  cold.scheduleTrains = [ghost()];
  cold.recordTdSighting('1H90', new Date(T));            // bogus "first" sighting at boot
  const m = cold._mergeTrains().find(x => x.headcode === '1H90');
  check('cold restart resurrects a train that ran an hour ago', !!m, true);
  check('...and floors it into the near future', m ? m.bestTime.getTime() > T : null, true);

  // Seeded from the day's log first: the real first sighting is an hour old, so the
  // existing grace rules retire it exactly as they would have without the restart.
  const seeded = new CrossingState('t', cfg);
  seeded._scheduleTimeToDate = () => new Date(T - 60 * 60000);
  seeded.scheduleTrains = [ghost()];
  seeded.seedSightings([{ headcode: '1H90', ts: new Date(T - 65 * 60000).toISOString() }]);
  seeded.recordTdSighting('1H90', new Date(T));          // later step must not overwrite
  check('seeded: the real first sighting is kept',
    seeded.tdSeenToday.get('1H90').getTime(), T - 65 * 60000);
  check('seeded: the ghost is retired, not resurrected',
    seeded._mergeTrains().some(x => x.headcode === '1H90'), false);

  // A genuinely late train sighted just now is still re-projected — the Fix-1 behaviour
  // this must not break.
  const late = new CrossingState('t', cfg);
  late._scheduleTimeToDate = () => new Date(T - 15 * 60000);
  late.scheduleTrains = [{ ...ghost(), headcode: '6O99', trainType: 'freight' }];
  late.seedSightings([{ headcode: '6O99', ts: new Date(T).toISOString() }]);
  check('a genuinely late train, first seen now, is still kept',
    late._mergeTrains().some(x => x.headcode === '6O99'), true);

  check('seeding is idempotent', seeded.seedSightings([{ headcode: '1H90', ts: new Date(T).toISOString() }]), 0);
}

// ---- "Seen today" is the railway day: London, turning over at 03:00 (bug a, 2026-11-12) ------
// Was the UTC date: a midnight turnover in winter, 01:00 in summer. At midnight the last trains of
// the evening are still stepping through the berths, and their step became the new day's "first
// sighting" of a headcode that runs again that evening (2T92: crosses 23:49, steps until 00:13).
console.log('  -- seen today: railway day --');
{
  for (const [season, evening, after, early, morning] of [
    ['BST', '2026-10-07T22:49:00Z', '2026-10-07T23:13:00Z', '2026-10-08T01:30:00Z', '2026-10-08T02:10:00Z'],
    ['GMT', '2026-11-04T23:49:00Z', '2026-11-05T00:13:00Z', '2026-11-05T02:30:00Z', '2026-11-05T03:10:00Z']]) {
    const st = new CrossingState('t', cfg);
    st.recordTdSighting('2T92', new Date(evening));   // 23:49 London, crossing
    st.recordTdSighting('2T92', new Date(after));     // 00:13 London, still stepping
    check(`${season}: a step after midnight is still the evening's run`,
      st.tdSeenToday.get('2T92').toISOString(), new Date(evening).toISOString());
    st.recordTdSighting('5T97', new Date(early));     // 02:30 London
    check(`${season}: ...and so is anything before 03:00`, st.tdSeenToday.has('2T92'), true);
    st.recordTdSighting('1N02', new Date(morning));   // 03:10 London: the new day
    check(`${season}: 03:00 London starts the new day`, st.tdSeenToday.has('2T92'), false);
    check(`${season}: ...stamped with its London date`, st.tdSeenDay, morning.slice(0, 10));

    const seed = new CrossingState('t', cfg);          // the boot path, same rule
    seed.seedSightings([after, early, morning].map((ts, i) => ({ headcode: ['2T92', '5T97', '1N02'][i], ts })));
    check(`${season} seed: keeps only the railway day`, [...seed.tdSeenToday.keys()].join(','), '1N02');
  }
}

// ---- _classOf: one definition of the class discriminator -------------------------------
// It used to be inlined in _transit while _closeAnchor called _eastClass — two copies that
// could drift. These assert they agree, and that the live feed reports the same label the
// prediction used (the whole point of surfacing it for calibration).
console.log('  -- _classOf single source of truth --');
{
  const st = new CrossingState('t', classCfg);
  const mk = (o) => ({ direction: o.dir, headcode: o.hc, trainType: o.type || 'passenger',
                       callsAtStation: o.station, callsAtApproach: o.approach,
                       source: o.source, bestTime: new Date(BASE + 300000) });

  check('east, calls Portslade + Southwick => stoppingLocal', st._classOf(mk({dir:'east',hc:'1N01',station:true,approach:true})), 'stoppingLocal');
  check('east, calls Portslade not Southwick => stopping',    st._classOf(mk({dir:'east',hc:'1H01',station:true,approach:false})), 'stopping');
  check('east, calls neither => fast',                        st._classOf(mk({dir:'east',hc:'1A01',station:false,approach:false})), 'fast');
  check('east freight => freight',                            st._classOf(mk({dir:'east',hc:'6V01',type:'freight'})), 'freight');
  check('east ecs => ecs',                                    st._classOf(mk({dir:'east',hc:'5E01',type:'ecs'})), 'ecs');
  check('west, calls Portslade => stopping',                  st._classOf(mk({dir:'west',hc:'1N02',station:true})), 'stopping');
  check('west, does not call => fast',                        st._classOf(mk({dir:'west',hc:'1A02',station:false})), 'fast');
  check('west freight => freight',                            st._classOf(mk({dir:'west',hc:'6V02',type:'freight'})), 'freight');
  // Bug c (2026-11-12): both rules ask freight/ecs BEFORE stopping. West used to ask stopping first.
  check('west freight booked to stop => freight (was stopping)', st._classOf(mk({dir:'west',hc:'6V03',type:'freight',station:true})), 'freight');
  check('west ecs booked to stop => ecs (was stopping)',         st._classOf(mk({dir:'west',hc:'5E03',type:'ecs',station:true})), 'ecs');
  check('east freight booked to stop => freight (unchanged)',    st._classOf(mk({dir:'east',hc:'6V04',type:'freight',station:true})), 'freight');
  // An unknown Southwick answer must fall to stoppingLocal — the one east anchor with field
  // calibration behind it — not to a bare 'stopping'.
  check('east, Southwick unknown => stoppingLocal (calibrated anchor)', st._classOf(mk({dir:'east',hc:'1H03',station:true,approach:null})), 'stoppingLocal');

  // _closeAnchor must resolve via the SAME label, so a class change moves the anchor with it.
  // The numbers below are this block's FIXTURE, not the shipped config — east stopping ships
  // at 0008+55 since 2026-08-02. Don't read these literals as live calibration; what is being
  // asserted is that the label resolves to its own class's anchor, whatever that anchor is.
  const anchorFor = (t) => { const a = st._closeAnchor(t); return a ? a.berth + '+' + a.offsetSecs : null; };
  check('_closeAnchor agrees with _classOf (stoppingLocal -> 0006+100)', anchorFor(mk({dir:'east',hc:'1N01',station:true,approach:true})), '0006+100');
  check('_closeAnchor agrees with _classOf (stopping -> 0008+40)',       anchorFor(mk({dir:'east',hc:'1H01',station:true,approach:false})), '0008+40');
  check('_closeAnchor agrees with _classOf (fast -> 0008+20)',           anchorFor(mk({dir:'east',hc:'1A01',station:false,approach:false})), '0008+20');
  // West NOW has a `classes` block (register #12), and its offsets are DERIVED from the transit
  // table rather than stored — so this asserts the derivation, not a stored constant. It was
  // `null` before west went per-class, and switching _closeAnchor to _classOf is what let the
  // block take effect.
  check('west stopping resolves a DERIVED anchor (153−92)', anchorFor(mk({dir:'west',hc:'1N02',station:true})), '0003+61');
  check('west fast anchors further out at 0001 (94−92)', anchorFor(mk({dir:'west',hc:'1A02',station:false,source:'cif'})), '0001+2');

  // The live feed must report the same label, so an observation is filed under the class the
  // prediction actually used.
  const live = new CrossingState('t', classCfg);
  live.ldbTrains = [mk({dir:'east',hc:'1H01',station:true,approach:false,source:'ldb'})];
  live.recordTdBerth({ headcode:'1H01', to:'0008', from:'0010', ts: iso(BASE), event:'CA' });
  const row = live.getLiveTrains(BASE + 1000).find(x => x.headcode === '1H01');
  checkTruthy('live feed exposes a row for the train', !!row);
  check('live trainClass matches _classOf', row ? row.trainClass : null, st._classOf(mk({dir:'east',hc:'1H01',station:true,approach:false,source:'ldb'})));
  check('live callsAtStation passed through', row ? row.callsAtStation : 'missing', true);
  // An LDB board lists only calling services, so on-board IS the answer — the field must
  // agree with _isStopping rather than reporting null just because LDB omits the flag.
  const ldbOnly = new CrossingState('t', classCfg);
  ldbOnly.ldbTrains = [{ direction:'east', headcode:'1H09', trainType:'passenger', source:'ldbsv',
                         bestTime:new Date(BASE+300000) }];   // no callsAtStation at all
  ldbOnly.recordTdBerth({ headcode:'1H09', to:'0008', from:'0010', ts: iso(BASE), event:'CA' });
  const lrow = ldbOnly.getLiveTrains(BASE+1000).find(x => x.headcode === '1H09');
  check('LDB-only train: callsAtStation true (on the board)', lrow ? lrow.callsAtStation : 'missing', true);
  check('LDB-only train: agrees with _isStopping', lrow ? lrow.callsAtStation : null, ldbOnly._isStopping(ldbOnly.ldbTrains[0]));
  check('LDB-only train: still classified (not null)', !!(lrow && lrow.trainClass), true);
  check('live callsAtApproach passed through', row ? row.callsAtApproach : 'missing', false);
  // Unknown direction must yield null, never a guessed class.
  const unk = new CrossingState('t', classCfg);
  unk.recordTdBerth({ headcode:'9Z99', to:'0008', from:'0010', ts: iso(BASE), event:'CA' });
  const urow = unk.getLiveTrains(BASE + 1000).find(x => x.headcode === '9Z99');
  check('unmatched train => trainClass null', urow ? urow.trainClass : 'missing', null);
}

// ---- Register #12: the westbound close cannot invert, and cannot jump ------------------
// The bug: the close came from Darwin's MINUTE-precision departure estimate, so it moved in 60s
// steps while the period end moved smoothly off the second-precision berth projection. Past a
// 63s gap the order inverted and a closure was predicted to OPEN before it CLOSED.
console.log('  -- #12 west close: berth-anchored, cannot invert or jump --');
{
  // Deliberately the SHIPPED config, not a fixture. #12 is a regression test about a production
  // bug, so the thing worth asserting is that the deployed configuration cannot reproduce it.
  // (A hand-made fixture missing openLagSecs cannot anchor the period end to the clear step and
  // invents inversions that production does not have — which is how this test first "failed".)
  const CFG = require('../src/crossing-definitions').loadCrossings().portslade;
  // crossingId 'portslade' matters: the shipped config has no inline `transits`, so the class
  // transit table is loaded by id (config.transits || TRANSITS[crossingId]). With a dummy id the
  // offsets cannot be derived and every class silently falls back to the pre-strike lead.
  const T = BASE;
  const build = (depOffsetSecs) => {
    const st = new CrossingState('portslade', CFG);
    const t = mkT({ dir: 'west', headcode: '1N44', source: 'ldb', bestTimeMs: T + depOffsetSecs * 1000 });
    setStrike(st, '1N44', T - 60000, 'west', '0003');
    st.recordTdBerth({ headcode: '1N44', to: '0005', from: '0003', ts: new Date(T - 5000).toISOString(), event: 'CA' });
    st.clearStepSeen.set('1N44|west', { ts: T + 60000, direction: 'west', headcode: '1N44' });
    return st._computeClosures([t], new Date(T))[0];
  };
  // Sweep the departure estimate across +/-10 min: nothing about the close may move, and the
  // period may never invert. This is the register's own reproduction case.
  let inverted = 0; const distinct = new Set();
  for (let d = -600; d <= 600; d += 30) {
    const p = build(d);
    if (!p) continue;
    distinct.add(p.predictedStart);
    if (Date.parse(p.end) <= Date.parse(p.predictedStart)) inverted++;
  }
  check('#12: no inversion across a +/-10 min departure sweep', inverted, 0);
  check('#12: close is INDEPENDENT of the departure estimate', distinct.size, 1);
  check('#12: and it is the berth anchor (strike−60s + 61s = T+1s)', [...distinct][0], iso(T + 1000));

  // No-jank: repeated recomputes with a moving clock and a revised bestTime must not move it.
  const st2 = new CrossingState('portslade', CFG);
  const t2 = mkT({ dir: 'west', headcode: '2W44', source: 'ldb', bestTimeMs: T + 200000 });
  setStrike(st2, '2W44', T - 60000, 'west', '0003');
  const seen = new Set();
  for (const [nowOff, bestOff] of [[0, 200], [15, 260], [30, 140], [45, 320]]) {
    t2.bestTime = new Date(T + bestOff * 1000);
    const p = st2._computeClosures([t2], new Date(T + nowOff * 1000))[0];
    if (p) seen.add(p.predictedStart);
  }
  check('no-jank: close frozen across 4 recomputes with a revised bestTime', seen.size, 1);

  // Feasibility: for every class the close must never precede the strike anchoring it.
  const classes = [['stopping', 'passenger', true, 'ldb', '0003'], ['freight', 'freight', null, 'cif', '0003'],
                   ['ecs', 'ecs', null, 'cif', '0001'], ['fast', 'passenger', false, 'cif', '0001']];
  const early = [];
  for (const [name, type, station, src, berth] of classes) {
    const st3 = new CrossingState('portslade', CFG);
    const t3 = mkT({ dir: 'west', headcode: 'Z' + name.slice(0, 3), type, source: src, bestTimeMs: T + 300000 });
    t3.callsAtStation = station;
    setStrike(st3, t3.headcode, T, 'west', berth);
    const p = st3._computeClosures([t3], new Date(T + 5000))[0];
    if (p && Date.parse(p.predictedStart) < T) early.push(name);
  }
  check('feasibility: no class closes before the strike anchoring it', early.join(',') || 'none', 'none');
}

// ---- Register #13: a berth step on the approach chain refreshes the prediction ---------
// The projection is computed FROM liveTrains, so a step along the chain has just made a
// sharper estimate available. Before this, the new position waited for the next LDB poll.
// Recomputes are coalesced to one per tick, so each case awaits a macrotask.
// ---- Register #14: a countdown to a trigger that has not fired ------------------------
//
// Observed in the field 2026-08-01: "Next Close" reached zero and rendered "Soon" with no
// approach strike anywhere, and the app went on to show BARRIERS DOWN. Two causes.
//
//  (a) The close is projectedStrike + offset, where projectedStrike = berth entry + the
//      MEDIAN transit. That is a fixed timestamp, so a train dwelling longer than the
//      median walks the countdown straight through zero. A train still in 0008 at 180s is
//      7.8 sd past the median 71s: it is stopped, not slow, and nothing in the data says
//      when it will move — so the only honest output is the lower bound.
//  (b) The CLOSED gate read liveTrains, and getLiveTrains DELETED past the display TTL, so
//      polling /live (2.5s, from the observer) destroyed the evidence the gate needed.
console.log('  -- #14 held countdowns: no trigger, no zero --');
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const T = BASE;
  // crossingId 'portslade' or the transit table does not load and every class silently
  // falls back to the pre-strike lead (method trap, 2026-08-01).
  const eastLocal = (hc, bestMs) => ({
    ...mkT({ dir: 'east', headcode: hc, bestTimeMs: bestMs }),
    callsAtStation: true, callsAtApproach: true      // => stoppingLocal, anchor 0006 +100s
  });
  const OFFSET = 100;

  // A train that entered 0008 at T and has not moved since. 0008>0006 is a median 71s, so
  // by +180s the projected strike is long gone.
  const heldAt = (dwellSecs, { pollLive = false } = {}) => {
    const st = new CrossingState('portslade', SHIPPED);
    const now = new Date(T + dwellSecs * 1000);
    const t = eastLocal('1N01', T + 200000);
    st.recordTdBerth({ headcode: '1N01', to: '0008', from: '0010', ts: iso(T), event: 'CA' });
    st.recordTdSighting('1N01', new Date(T));
    if (pollLive) st.getLiveTrains(now.getTime());     // what GET /crossing/:id/live does
    return { st, now, p: st._computeClosures([t], now)[0], t };
  };

  let everExpired = 0, everClosed = 0, everStruck = 0;
  for (let d = 0; d <= 900; d += 15) {
    const { st, now, p, t } = heldAt(d);
    if (Date.parse(p.predictedStart) <= now.getTime()) everExpired++;
    if (st._isCurrent(p, now)) everClosed++;
    if (st._freshStrike(t, now, '0006')) everStruck++;
  }
  check('#14: 0006 never strikes in this sweep (the premise)', everStruck, 0);
  check('#14: the close countdown NEVER reaches zero unstruck', everExpired, 0);
  check('#14: and CLOSED never fires unstruck', everClosed, 0);

  // The bound is the class's own offset, and it is the same whether or not anyone polled
  // /live — which is the half that made the old behaviour depend on who was watching.
  for (const d of [180, 250, 400, 900]) {
    const plain = heldAt(d), polled = heldAt(d, { pollLive: true });
    check(`#14: held at now + offset at ${d}s dwell`,
      Date.parse(plain.p.predictedStart) - plain.now.getTime(), OFFSET * 1000);
    check(`#14: a /live poll cannot change it at ${d}s dwell`,
      polled.p.predictedStart, plain.p.predictedStart);
    check(`#14: flagged as a bound, not a prediction, at ${d}s`, plain.p.closePending, true);
  }

  // Continuity: holding at now+offset means that when the strike finally lands, the
  // countdown is already where strike+offset puts it — no lurch at the handover.
  {
    const strikeAt = T + 400000;
    const st = new CrossingState('portslade', SHIPPED);
    const t = eastLocal('1N02', T + 200000);
    st.recordTdBerth({ headcode: '1N02', to: '0008', from: '0010', ts: iso(T), event: 'CA' });
    const before = st._computeClosures([t], new Date(strikeAt - 1000))[0];
    setStrike(st, '1N02', strikeAt, 'east', '0006');
    st.recordTdBerth({ headcode: '1N02', to: '0006', from: '0008', ts: iso(strikeAt), event: 'CA' });
    const after = st._computeClosures([t], new Date(strikeAt))[0];
    check('#14: struck close = strike + offset', after.predictedStart, iso(strikeAt + OFFSET * 1000));
    check('#14: no longer a bound once struck', after.closePending, false);
    checkTruthy('#14: the handover moves the close by <= 1s (no lurch)',
      Math.abs(Date.parse(after.predictedStart) - Date.parse(before.predictedStart)) <= 1000);
    // ...and now that it IS a real anchor, zero means closed: for a struck train the gated
    // close equals the predicted one, so the countdown can finally run out — as it should.
    check('#14: struck ⇒ gated close == predicted close', after.start, after.predictedStart);
  }

  // The OPEN side of the same idea. A train that has not performed its clear step cannot
  // have let the barrier up, so the period is HOLDING OPEN: the end is a bound (one open lag
  // from now, 18s westbound), and — the part that matters — the period stays current past
  // it. Testing the clock alone is what would report the crossing clear with a train on it.
  {
    const st = new CrossingState('portslade', SHIPPED);
    const now = new Date(T + 600000);                 // long past any projection from 0005
    const t = mkT({ dir: 'west', headcode: '1W09', bestTimeMs: T + 60000 });
    setStrike(st, '1W09', T, 'west', '0003');
    st.recordTdBerth({ headcode: '1W09', to: '0005', from: '0003', ts: iso(T + 30000), event: 'CA' });
    st.recordTdSighting('1W09', new Date(T));
    const p = st._computeClosures([t], now)[0];
    check('#14: no clear step ⇒ holdingOpen', p.holdingOpen, true);
    check('#14: end held at now + the class open lag (west passenger 18s)',
      Date.parse(p.end) - now.getTime(), 18000);
    checkTruthy('#14: and the period is still CURRENT despite an end that keeps moving',
      st._isCurrent(p, now));
    // All three readers, because the old flat floor was load-bearing at each of them.
    st.closurePeriods = [p];
    check('#14: _deriveState still CLOSED', st._deriveState(now), 'CLOSED');
    const api = st.getApiState();
    checkTruthy('#14: getApiState keeps it in upcomingClosures', api.upcomingClosures.length === 1);
    checkTruthy('#14: ...and reports it as the current closure', !!api.currentClosure);

    // Once the train clears, the hold ends and the end becomes the real anchored value.
    st.clearStepSeen.set('1W09|west', { ts: now.getTime(), direction: 'west', headcode: '1W09' });
    const q = st._computeClosures([t], now)[0];
    check('#14: clear step ⇒ no longer holding', q.holdingOpen, false);
    check('#14: end = clear step + open lag', q.end, iso(now.getTime() + 18000));
  }
}

// ---- Register #19: a bound must be re-stamped, or it is only a countdown --------------
//
// Field report 2026-08-24, 08:24. BARRIERS DOWN, "Next Open >= 1s", and the closure row
// agreeing with it at "Closed >= 1s". The bound was right when it was made — one west open
// lag, 18s — and then nothing touched it for seventeen seconds.
//
// #14 made the bound honest; what it did not give it is a heartbeat. Every recompute
// trigger is a PHYSICAL event (a berth strike, an anchor step, the 30s LDB poll), and a
// train stopped short of its trigger is producing none of them — that is what "held"
// MEANS. So the stored ISO time sat there while the client subtracted a moving `now` from
// it: 18, 17, ... 1, then "held", then back to 18 when the poll landed. A lower bound that
// counts down is not a lower bound.
//
// The fix is a clock-driven recompute while anything in the payload is now-relative, so
// the two halves under test are (a) the arithmetic of the decay, and (b) when that tick is
// armed — and, just as important, when it is disarmed, because a tick that never stops is
// a 1 Hz recompute on an idle crossing.
console.log('  -- #19 held bounds are re-stamped on the clock, not left to decay --');
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const T = BASE;
  const STAMP = T + 600000;                    // long past any projection from 0005
  const WEST_OPEN_LAG = 18000;                 // openLagSecs.west.passenger
  const EAST_OFFSET = 100000;                  // closeTrigger.east.classes.stoppingLocal

  // The screenshot's shape: westbound, struck 0003, stepped on to 0005, never cleared.
  const heldOpen = () => {
    const st = new CrossingState('portslade', SHIPPED);
    const t = mkT({ dir: 'west', headcode: '1W09', bestTimeMs: T + 60000 });
    setStrike(st, '1W09', T, 'west', '0003');
    st.recordTdBerth({ headcode: '1W09', to: '0005', from: '0003', ts: iso(T + 30000), event: 'CA' });
    st.recordTdSighting('1W09', new Date(T));
    return { st, t };
  };

  // (a) The decay, as arithmetic. Nothing here is broken code — it is the same value read
  //     at two different `now`s, which is exactly what the backend was serving.
  {
    const { st, t } = heldOpen();
    const p = st._computeClosures([t], new Date(STAMP))[0];
    check('#19: stamped, the bound is one west open lag away',
      Date.parse(p.end) - STAMP, WEST_OPEN_LAG);
    check('#19: the SAME stored value, read 17s later, is the screenshot',
      Date.parse(p.end) - (STAMP + 17000), 1000);
    const q = st._computeClosures([t], new Date(STAMP + 17000))[0];
    check('#19: recomputed at that later now, it is a bound again',
      Date.parse(q.end) - (STAMP + 17000), WEST_OPEN_LAG);
  }

  // (b) OPEN side: a held open arms the tick, and clearing the train disarms it.
  {
    const { st, t } = heldOpen();
    const now = new Date(STAMP);
    st.closurePeriods = st._computeClosures([t], now);
    st.state = st._deriveState(now);
    check('#19: the premise — the period is holding open', st.closurePeriods[0].holdingOpen, true);
    st._scheduleHoldTick();
    checkTruthy('#19: a held open arms the clock tick', !!st._holdTimer);

    st.clearStepSeen.set('1W09|west', { ts: now.getTime(), direction: 'west', headcode: '1W09' });
    st.closurePeriods = st._computeClosures([t], now);
    check('#19: cleared => no longer holding', st.closurePeriods[0].holdingOpen, false);
    st.state = 'OPEN';                         // and the crossing behind it is clear
    st._scheduleHoldTick();
    check('#19: nothing now-relative => the tick is disarmed', st._holdTimer, null);
    if (st._holdTimer) clearTimeout(st._holdTimer);
  }

  // (c) CLOSE side, the equivalent guarantee. A train sitting in 0008 that has not struck
  //     0006: the crossing is OPEN, so `state` alone would not arm anything — the held
  //     countdown has to arm it on its own.
  {
    const st = new CrossingState('portslade', SHIPPED);
    const t = { ...mkT({ dir: 'east', headcode: '1N01', bestTimeMs: T + 200000 }),
                callsAtStation: true, callsAtApproach: true };   // stoppingLocal, 0006 +100s
    st.recordTdBerth({ headcode: '1N01', to: '0008', from: '0010', ts: iso(T), event: 'CA' });
    st.recordTdSighting('1N01', new Date(T));
    const now = new Date(T + 180000);          // 0008>0006 is a median 71s: long expired
    const p = st._computeClosures([t], now)[0];
    check('#19: the premise — the close is a bound', p.closePending, true);
    check('#19: and it is stamped at now + the class offset',
      Date.parse(p.predictedStart) - now.getTime(), EAST_OFFSET);
    check('#19: the same value 60s on has decayed by 60s',
      Date.parse(p.predictedStart) - (now.getTime() + 60000), EAST_OFFSET - 60000);

    st.closurePeriods = [p];
    st.state = 'OPEN';                         // not CLOSED, not CLOSING_SOON
    st._scheduleHoldTick();
    checkTruthy('#19: a held close arms the tick even on an OPEN crossing', !!st._holdTimer);
    if (st._holdTimer) clearTimeout(st._holdTimer);

    st.closurePeriods = [{ ...p, closePending: false }];
    st._holdTimer = null;
    st._scheduleHoldTick();
    check('#19: ...and a close that is a real prediction does not', st._holdTimer, null);
  }

  // (d) The gated close can be a held bound of its own (the upstream / never-sighted holds
  //     in _confirmedCloseTime), and that one decides BARRIERS DOWN rather than a
  //     countdown — a stale copy fires the gate EARLY. It has no flag on the period, so
  //     the tick keys off the state instead: anything other than plain OPEN keeps ticking.
  {
    const st = new CrossingState('portslade', SHIPPED);
    st.closurePeriods = [];
    for (const state of ['CLOSED', 'CLOSING_SOON']) {
      st.state = state;
      st._holdTimer = null;
      st._scheduleHoldTick();
      checkTruthy(`#19: ${state} keeps the tick armed with no held period`, !!st._holdTimer);
      clearTimeout(st._holdTimer);
    }
    st.state = 'OPEN';
    st._holdTimer = null;
    st._scheduleHoldTick();
    check('#19: a quiet OPEN crossing does not tick at all', st._holdTimer, null);
  }

  // (e) One tick must not stack on another: the timer is armed once and re-armed by the
  //     recompute it triggers, not by every caller that notices the hold.
  {
    const { st, t } = heldOpen();
    st.closurePeriods = st._computeClosures([t], new Date(STAMP));
    st.state = 'CLOSED';
    st._scheduleHoldTick();
    const first = st._holdTimer;
    st._scheduleHoldTick();
    check('#19: a second call reuses the pending timer', st._holdTimer, first);
    clearTimeout(st._holdTimer);
  }
}

// ---- Register #15: a closure may not open after the next one closes -------------------
//
// The screenshot: BARRIERS DOWN, next close +28s, next open +40s. The barrier cannot drop
// 12s before it rises. Cause: grouping compares each train's close with the previous
// train's RAW openPred, but the displayed end is computed afterwards by _periodEndInfo,
// which can push it much later (hold-until-cleared). Nothing re-checked the grouping.
// This is #12 one scope wider — that was one train's own open preceding its own close.
console.log('  -- #15 anchored ends cannot invert across periods --');
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const T = BASE;

  // The field case: a westbound stopper struck 0003 and sitting in the protecting berth
  // without clearing (so its end is held), and an eastbound behind it whose close lands
  // inside that hold. Raw openPred puts them 40s apart — beyond the 20s opposite-direction
  // merge window — so the base pass splits them.
  const build = (nowMs) => {
    const st = new CrossingState('portslade', SHIPPED);
    const A = mkT({ dir: 'west', headcode: '1W01', bestTimeMs: T - 60000 });
    const B = mkT({ dir: 'east', headcode: '1E02', bestTimeMs: T + 190000 });
    setStrike(st, '1W01', T - 120000, 'west', '0003');
    st.recordTdBerth({ headcode: '1W01', to: '0005', from: '0003', ts: iso(T - 100000), event: 'CA' });
    st.recordTdSighting('1W01', new Date(T - 120000));
    return { st, trains: [A, B], ps: st._computeClosures([A, B], new Date(nowMs)) };
  };

  const { st, ps } = build(T);
  check('#15: the overlapping pair is one period, not two', ps.length, 1);
  check('#15: and it carries both trains', ps[0].trainCount, 2);
  checkTruthy('#15: the merged period is still current at now', st._isCurrent(ps[0], new Date(T)));

  // The invariant itself, swept: no period may start before the previous one ends, and
  // while CLOSED the next close may never precede the current open.
  let inversions = 0, gapViolations = 0;
  for (let d = -120; d <= 300; d += 5) {
    const now = T + d * 1000;
    const { st: s2, ps: list } = build(now);
    for (let i = 0; i < list.length - 1; i++) {
      if (Math.min(Date.parse(list[i + 1].start), Date.parse(list[i + 1].predictedStart))
          <= Date.parse(list[i].end)) inversions++;
    }
    const cur = list.find(p => s2._isCurrent(p, new Date(now)));
    const nxt = list.find(p => Date.parse(p.start) > now);
    if (cur && nxt && Date.parse(nxt.predictedStart) < Date.parse(cur.end)) gapViolations++;
  }
  check('#15: no period starts before the previous ends, across the sweep', inversions, 0);
  check('#15: while CLOSED, the next close never precedes the current open', gapViolations, 0);

  // Hysteresis. The end bound moves with the clock and the following close moves with each
  // LDB revision, so without a physical tie-breaker the pair merges and splits as the two
  // drift past each other — C1's failure mode (5-6 flips per pair, wrong 72-82% of the
  // time). Sweep the clock AND jitter the follower's estimate: the grouping must not flap.
  {
    const s3 = new CrossingState('portslade', SHIPPED);
    const A = mkT({ dir: 'west', headcode: '1W03', bestTimeMs: T - 60000 });
    const B = mkT({ dir: 'east', headcode: '1E04', bestTimeMs: T + 190000 });
    setStrike(s3, '1W03', T - 120000, 'west', '0003');
    s3.recordTdBerth({ headcode: '1W03', to: '0005', from: '0003', ts: iso(T - 100000), event: 'CA' });
    s3.recordTdSighting('1W03', new Date(T - 120000));
    let flips = 0, prevCount = null;
    for (let i = 0; i <= 40; i++) {
      B.bestTime = new Date(T + 190000 + ((i % 4) - 2) * 60000);   // +/- 2 min of Darwin jitter
      const n = s3._computeClosures([A, B], new Date(T + i * 5000)).length;
      if (prevCount !== null && n !== prevCount) flips++;
      prevCount = n;
    }
    // Bounded churn, NOT a defect to eliminate. Rich's position (2026-08-06), and it is the
    // same one that rejected grouping hysteresis outright: if a train's predicted open or close
    // genuinely moves and that legitimately carries the pair into or out of the merge window,
    // the grouping SHOULD follow. Suppressing that shows a stale answer, which is worse than a
    // number that moves. So 0 is NOT the target and this must not be "fixed" by damping.
    //
    // The guard is only against RUNAWAY churn — many flips per pair from noise in an estimate
    // that has not really changed. 2 is the observed value under +/-2 min of synthetic Darwin
    // jitter (4 before the projected-open rung stabilised the train that has a TD position).
    // Raise the bound if a real change legitimately increases it; investigate if it climbs
    // without one.
    checkTruthy('#15: grouping churn stays bounded under clock + estimate jitter (' + flips + ')',
      flips <= 4);

    // But a PHYSICAL event may still split them: once the first train has demonstrably
    // cleared and the barrier is up before the second close, two periods is the truth.
    s3.clearStepSeen.set('1W03|west', { ts: T - 30000, direction: 'west', headcode: '1W03' });
    B.bestTime = new Date(T + 190000);
    const split = s3._computeClosures([A, B], new Date(T));
    check('#15: a recorded clear step CAN split the pair again', split.length, 2);
  }
}

// ---- Register #18: a merged period ends on the last train to CLEAR ---------------------
//
// Observed live 2026-08-06, 14:42 BST (analysis-data/incident-2026-08-06-triple-merge.log).
// A merged closure ended on ONE train's clear step — trains[trains.length - 1], the last by
// bestTime — and the API reported the crossing clear 21s BEFORE another train in that same
// closure had crossed it.
//
// bestTime is the time at Portslade STATION, and the platform sits beyond the crossing
// eastbound and short of it westbound. So in a group holding both directions, station order
// and crossing order come apart: 2E37 (east) sorted LAST yet had already cleared at 14:41:44,
// while 1H30 (west) sorted first and did not cross until 14:42:27. The period ended on 2E37's
// clear step (+40s = 14:42:24) and the group maximum — which already held 1H30's outstanding
// open — was discarded. holdingOpen (#14) could not fire either: it too only ever consulted
// the final train.
//
// Structural here, not a near miss: the merge rule joins same-direction trains only on a true
// overlap, so essentially every merged period at Portslade is direction-alternating.
console.log('  -- #18 a merged period ends on the last train to CLEAR, not the last by bestTime --');
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;

  // T = 2E37's clear step (0004->0002), 13:41:44Z. Every other instant is the real observed
  // offset from it, so the arithmetic below is the field case and not a constructed one.
  const T = BASE;
  const NOW = T + 42000;              // 13:42:26Z — the second the app said CLOSING SOON
  const E_STRIKE = T - 317000;        // 2E37 struck 0006 at 13:36:27
  const W_STRIKE = T - 96000;         // 1H30 struck 0003 at 13:40:08
  const W_0005   = T - 63000;         // 1H30 reached the westbound platform at 13:40:41
  const W_CLEAR  = T + 43000;         // 1H30 actually crossed at 13:42:27

  // The group as the API served it: [1H30 west, 2E37 east], east LAST by bestTime.
  const build = () => {
    const st = new CrossingState('portslade', SHIPPED);
    const W = mkT({ dir: 'west', headcode: '1H30', bestTimeMs: T + 28000 });
    const E = mkT({ dir: 'east', headcode: '2E37', bestTimeMs: T + 30000 });
    setStrike(st, '2E37', E_STRIKE, 'east', '0006');
    st.recordTdSighting('2E37', new Date(E_STRIKE));
    st.recordTdBerth({ headcode: '2E37', to: '0004', from: '0006', ts: iso(T - 155000), event: 'CA' });
    st.recordTdBerth({ headcode: '2E37', to: '0002', from: '0004', ts: iso(T), event: 'CA' });
    st.recordTdClearStep({ headcode: '2E37', to: '0002', from: '0004', ts: iso(T) });
    setStrike(st, '1H30', W_STRIKE, 'west', '0003');
    st.recordTdSighting('1H30', new Date(W_STRIKE));
    st.recordTdBerth({ headcode: '1H30', to: '0005', from: '0003', ts: iso(W_0005), event: 'CA' });
    return { st, W, E };
  };

  const { st, W, E } = build();
  const ps = st._computeClosures([W, E], new Date(NOW));

  // Premise first — if these drift the assertion below stops meaning anything.
  check('#18: the pair is one closure', ps.length, 1);
  check('#18: …carrying both trains', ps[0].trainCount, 2);
  check('#18: …and it starts on the real 0006+100s close (13:38:07Z)',
    ps[0].predictedStart, iso(T - 217000));
  checkTruthy('#18: the east train HAS cleared, the west train has NOT (the premise)',
    st.clearStepSeen.has('2E37|east') && !st.clearStepSeen.has('1H30|west'));

  // THE BUG. 2E37's clear step + 40s = T+40000, which is 2s before NOW, so the period
  // expires and the app reports the crossing clear — with 1H30 one second from the road.
  checkTruthy('#18: the closure is STILL CURRENT while a train in it has not crossed',
    st._isCurrent(ps[0], new Date(NOW)));
  checkTruthy('#18: …and its end is not the already-cleared train\'s (13:42:24Z)',
    Date.parse(ps[0].end) > T + 40000);
  // The west train is projected across from 0005 (measured 116s) and reopens 18s later,
  // so the honest end is 13:42:55Z — 10s past the 13:42:45Z truth, i.e. late, which is the
  // safe direction for an opener.
  check('#18: the end follows the train that has yet to clear', ps[0].end, iso(T + 71000));

  // All three holdingOpen readers, as #14 does — an end in the past at any one of them is
  // what puts CROSSING CLEAR on the screen with a train on the road.
  st.closurePeriods = ps;
  check('#18: _deriveState still CLOSED', st._deriveState(new Date(NOW)), 'CLOSED');

  // The property the old single-train rule existed to protect, kept: an intermediate train's
  // clear step must not SHORTEN the period. A maximum cannot, which is why this is safe.
  {
    const { st: s2, W: W2, E: E2 } = build();
    s2.clearStepSeen.set('1H30|west', { ts: W_CLEAR, direction: 'west', headcode: '1H30' });
    const p2 = s2._computeClosures([W2, E2], new Date(W_CLEAR + 1000))[0];
    check('#18: once BOTH have cleared, the end is the LATER clear step + its lag',
      p2.end, iso(W_CLEAR + 18000));
    check('#18: …and no longer holding', p2.holdingOpen, false);
  }

  // And the hold itself: a train whose projection has been falsified (it should have crossed
  // and has not) must raise holdingOpen even when a LATER-sorted train has already cleared.
  {
    const { st: s3, W: W3, E: E3 } = build();
    const late = W_0005 + 116000 + 60000;        // a minute past the projected crossing
    const p3 = s3._computeClosures([W3, E3], new Date(late))[0];
    checkTruthy('#18: an expired projection still holds the period open', p3.holdingOpen);
    checkTruthy('#18: …and the period stays current on it', s3._isCurrent(p3, new Date(late)));
  }

  // The same defect in the coalescing guard. _barrierKnownToLift is the physical-evidence
  // test that stops two periods being joined, and it asked only about the group's final
  // train — so a group whose last-sorted train had cleared claimed a lift with another of
  // its trains still short of the road. Evidence of a lift is an ALL-of, not a one-of.
  {
    const st = new CrossingState('portslade', SHIPPED);
    const W = mkT({ dir: 'west', headcode: '1H30', bestTimeMs: T + 28000 });
    const E = mkT({ dir: 'east', headcode: '2E37', bestTimeMs: T + 30000 });
    const prev = [{ train: W }, { train: E }];         // E last by bestTime, and cleared
    const next = [{ predClose: new Date(T + 90000), confClose: new Date(T + 90000) }];
    st.clearStepSeen.set('2E37|east', { ts: T, direction: 'east', headcode: '2E37' });
    checkTruthy('#18: no lift while a train in the group has not cleared',
      st._barrierKnownToLift(prev, next, new Date(T + 42000)) === false);

    // Both cleared: the lift is the LATER clear step + that train's own lag, not the
    // earlier one — 1H30 at T+43s on the west 18s lag, i.e. T+61s, not 2E37's T+40s.
    st.clearStepSeen.set('1H30|west', { ts: T + 43000, direction: 'west', headcode: '1H30' });
    checkTruthy('#18: once both have cleared, the barrier is known to lift',
      st._barrierKnownToLift(prev, next, new Date(T + 61000)) === true);
    const tooSoon = [{ predClose: new Date(T + 55000), confClose: new Date(T + 55000) }];
    checkTruthy('#18: …and a close inside that lift is not a lift (T+55s < T+61s)',
      st._barrierKnownToLift(prev, tooSoon, new Date(T + 61000)) === false);
  }
}

// ---- Register #20: a train queued behind another is not on a clear run -----------------
//
// FIELD CASE, 2026-08-23 (Rich's observer session, episodes 43/44). Two eastbound trains
// three minutes apart. The app showed ONE closure, BARRIERS DOWN 09:50:54 -> 09:58:24Z.
// The barrier really lifted for 96 seconds in the middle of it:
//
//     1S15 (stoppingLocal)  observed close 09:49:02   crossed 09:54:16   observed open 09:55:04
//     1H23 (stopping)       observed close 09:56:40   crossed 09:57:22   observed open 09:58:06
//
// 1H23 was queued behind 1S15 the whole way in: it stood at Southwick, then at the signal
// protecting the crossing, and did not reach the road until 1S15 had vacated it. Its close
// anchor (0008 + 55s) fired at 09:52:36 — 286 SECONDS before it actually crossed, and 140s
// before the barrier was even due to rise for 1S15. Two closures were therefore predicted to
// overlap in time, which is the one condition under which the same-direction branch merges.
//
// The offset is not mis-tuned. Measured over 108 days of TD, 0008 -> crossing for this class:
//     clear run   n=2759  median 188s   (the config assumes 189)
//     queued      n= 462  median 265s
// It is right to the second on the population it was measured on, and applied to one it
// was not. Of 9,939 consecutive eastbound pairs, 682 merged on this branch; 675 of those
// (99.0%) had a train ahead still short of the crossing, against 7 of the 9,029 pairs that
// did not (0.1%). So "merged" and "queued behind" are very nearly the same set.
//
// A queued train's close is therefore a LOWER BOUND, not a prediction — we cannot know when
// the signaller will lower for a train that is standing still. A bound may not be used to
// justify a MERGE, because merging asserts a positive fact (these two overlap) that a bound
// cannot support. It may still SPLIT: that is the direction that costs nothing if wrong.
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;

  // T = 1S15's clear step (0004->0002), 09:54:16Z on 2026-08-23. Every other instant below is
  // that day's real TD offset from it, so this is the field case, not a constructed one.
  const T = BASE;
  const S15_0006  = T - 322000;   // 09:48:54  1S15 strikes its anchor berth
  const S15_0004  = T - 160000;   // 09:51:36
  const S15_T686  = T + 131000;   // 09:56:27  1S15 finally vacates the crossing berth
  const H23_0008  = T - 155000;   // 09:51:41  1H23 strikes ITS anchor berth (0008)
  const H23_0006  = T -  46000;   // 09:53:30
  const H23_0004  = T +  71000;   // 09:55:27
  const OBS_CLOSE = T + 144000;   // 09:56:40  observed barrier-down for 1H23

  // Rebuilt per instant so each assertion sees only the TD the app had by then.
  const build = (nowMs) => {
    const st = new CrossingState('portslade', holdOnly(SHIPPED));
    const step = (hc, to, from, ts) => {
      if (ts > nowMs) return;
      st.recordTdSighting(hc, new Date(ts));
      st.recordTdBerth({ headcode: hc, to, from, ts: iso(ts), event: 'CA' });
      st.recordTdClearStep({ headcode: hc, to, from, ts: iso(ts) });
      st.recordTdCloseStrike({ headcode: hc, to, from, ts: iso(ts) });
    };
    step('1S15', '0006', '0008', S15_0006);
    step('1S15', '0004', '0006', S15_0004);
    step('1S15', '0002', '0004', T);
    step('1S15', 'T686', '0002', S15_T686);
    step('1H23', '0008', '0010', H23_0008);
    step('1H23', '0006', '0008', H23_0006);
    step('1H23', '0004', '0006', H23_0004);
    // callsAtApproach is the class discriminator: 1S15 calls at Southwick, 1H23 does not.
    // Confirmed against the CIF for 2026-08-23 (STHWICK present / absent respectively).
    const L = { ...mkT({ dir: 'east', headcode: '1S15', bestTimeMs: T + 90000 }),
                callsAtStation: true, callsAtApproach: true };
    const F = { ...mkT({ dir: 'east', headcode: '1H23', bestTimeMs: T + 74000 }),
                callsAtStation: true, callsAtApproach: false };
    return { st, L, F };
  };

  // --- the premise, so a drift in classification cannot silently pass this test ----------
  {
    const { st, L, F } = build(T - 140000);           // 09:51:56Z
    check('#20 premise: leader is stoppingLocal (0006+100)', st._classOf(L), 'stoppingLocal');
    check('#20 premise: follower is stopping (0008+55)', st._classOf(F), 'stopping');
    check('#20 premise: the follower\'s anchor HAS struck', !!st._freshStrike(F, new Date(T - 140000), '0008'), true);
  }

  // --- 1. the blocked test itself --------------------------------------------------------
  {
    const now = new Date(T - 140000);                 // 09:51:56Z: 1S15 in 0004, 1H23 in 0008
    const { st, L, F } = build(T - 140000);
    checkTruthy('#20: the follower is seen as queued behind the leader',
      !!st._blockedByAhead(F, now));
    check('#20: …and names the train in front', (st._blockedByAhead(F, now) || {}).headcode, '1S15');
    checkTruthy('#20: the LEADER is not queued behind anything', !st._blockedByAhead(L, now));
  }

  // --- 2. a queued train\'s close is a bound, not a prediction ---------------------------
  {
    const now = new Date(T - 140000);
    const { st, F } = build(T - 140000);
    const ci = st._closeTimeInfo(F, now);
    checkTruthy('#20: the queued train\'s close is flagged HELD', ci.held);
    checkTruthy('#20: …and is never stamped in the past', ci.at.getTime() >= now.getTime());
  }

  // --- 3. THE BUG: the merge that produced the field symptom ----------------------------
  {
    const now = new Date(T + 14000);                  // 09:54:30Z, mid-closure
    const { st, L, F } = build(T + 14000);
    const ps = st._computeClosures([L, F], now);
    check('#20: the pair is TWO closures, not one', ps.length, 2);
    check('#20: …the first is the leader alone', ps[0].trains.map(t => t.headcode).join('+'), '1S15');
    check('#20: …the second is the follower alone', ps[1].trains.map(t => t.headcode).join('+'), '1H23');
    checkTruthy('#20: …and the follower\'s close is presented as held',
      !!ps[1].closePending);
    // The leader's own period is untouched: clear step + 40s = 09:54:56Z, 8s from the
    // observed booms-up at 09:55:04. The open rule was never the problem.
    check('#20: the leader\'s closure still ends on its own clear step + 40s',
      ps[0].end, iso(T + 40000));
  }

  // --- 4. the release: once the road is clear, the real gap keeps them apart -------------
  {
    const now = new Date(OBS_CLOSE);                  // 09:56:40Z, the observed close
    const { st, L, F } = build(OBS_CLOSE);
    checkTruthy('#20: the follower is no longer queued once the leader has vacated',
      !st._blockedByAhead(F, now));
    const ps = st._computeClosures([L, F], now);
    check('#20: …and they are still two closures', ps.length, 2);
  }

  // --- 5. the hold outlives the block --------------------------------------------------
  // The leader vacates at 09:56:27 and `_blockedByAhead` goes quiet, but the follower's
  // anchor was READ while it was queued, so the arithmetic behind it (0008 + 55s =
  // 09:52:36) is stale and already four minutes in the past. It must stay a bound.
  {
    const now = new Date(OBS_CLOSE);
    const { st, F } = build(OBS_CLOSE);
    checkTruthy('#20: nothing is in front of it any more (the premise)',
      !st._blockedByAhead(F, now));
    checkTruthy('#20: …but it is still known to have been queued at its strike',
      !!st._crossedAheadSinceStrike(F, now));
    const ci = st._closeTimeInfo(F, now);
    checkTruthy('#20: …so its close is STILL held, not the stale 09:52:36', ci.held);
    // By now it has reached the protecting berth (09:55:27), so the bound has stopped
    // receding and sits on that strike. It may therefore be in the past — that is the
    // point: a stable time, not one that follows the clock past the train's own crossing.
    check('#20: …and is pinned to the protecting-berth strike, not the clock',
      ci.at.toISOString(), iso(H23_0004));
  }

  // --- 5b. the BARRIERS DOWN gate is deferred, not just the countdown -------------------
  // The bug was not only a wrong countdown: the merged period asserted the barrier was
  // ALREADY DOWN across the 96s it was really up. The confirmed close is what gates that,
  // so it must not fire off an anchor read while the train was queued. It releases on the
  // protecting-berth strike (0004 at 09:55:27), which is physical evidence with no new
  // constant behind it.
  {
    const midGap = T + 48000;                        // 09:55:04Z — the observed booms-up
    const { st, F } = build(midGap);
    const now = new Date(midGap);
    checkTruthy('#20 premise: the follower has NOT reached the protecting berth yet',
      !st._freshStrike(F, now, '0004'));
    checkTruthy('#20: BARRIERS DOWN is not asserted from a queued train\'s anchor',
      st._confirmedCloseTime(F, now).getTime() > now.getTime());

    // …and it releases once the train is in the last berth before the road.
    const after = T + 71000;                         // 09:55:27Z — 1H23 strikes 0004
    const { st: st2, F: F2 } = build(after);
    const now2 = new Date(after);
    checkTruthy('#20 premise: it has now struck the protecting berth',
      !!st2._freshStrike(F2, now2, '0004'));
    checkTruthy('#20: …and the gate is released',
      st2._confirmedCloseTime(F2, now2).getTime() <= after + 1000);
  }

  // --- 6. the clear-run path is BYTE-IDENTICAL ------------------------------------------
  // The leader has a clear run, so nothing about it may change. This is the 93% of traffic.
  {
    const now = new Date(T - 140000);
    const { st, L } = build(T - 140000);
    const solo = st._computeClosures([L], now);
    check('#20: a clear-run train still closes on 0006 + 100s',
      solo[0].predictedStart, iso(S15_0006 + 100000));
    checkTruthy('#20: …and is NOT flagged held', !solo[0].closePending);
  }
}

// ---- Trigger map (GET /crossing/:id/triggers) ------------------------------------------
// Feeds the observer's approach map. The assertions that matter are the PLACEMENTS: they
// come from the per-class transit table, so if the classification silently collapses (as it
// did on first write — every east class resolved to `fast`, putting four of five markers in
// the wrong gap) the fractions move and this catches it.
console.log('  -- trigger map --');
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const tg = new CrossingState('portslade', SHIPPED).getTriggers();
  const byKey = Object.fromEntries(tg.close.map(c => [`${c.direction}:${c.trainClass}`, c]));

  check('every configured close class is placed', tg.close.filter(c => !c.place).length, 0);
  check('east has 5 close triggers', tg.close.filter(c => c.direction === 'east').length, 5);
  check('west has 4 close triggers', tg.close.filter(c => c.direction === 'west').length, 4);
  check('open triggers cover both directions x2 classes', tg.open.length, 4);

  // A Southwick stopper and a fast BOTH strike 0008, but their 0008 is a different distance
  // from the road, so the same rule shape lands in different places. This is the assertion
  // that fails if the class lookup collapses.
  check('east stoppingLocal anchors 0006 +100s',
    `${byKey['east:stoppingLocal'].berth}+${byKey['east:stoppingLocal'].offsetSecs}`, '0006+100');
  check('east stoppingLocal lands between 0006 and 0004',
    `${byKey['east:stoppingLocal'].place.from}>${byKey['east:stoppingLocal'].place.to}`, '0006>0004');
  check('east fast lands between 0008 and 0006 (different gap, same 0008 anchor as stopping)',
    `${byKey['east:fast'].place.from}>${byKey['east:fast'].place.to}`, '0008>0006');
  checkTruthy('east stopping and east fast are placed differently despite sharing a berth',
    Math.abs(byKey['east:stopping'].place.fraction - byKey['east:fast'].place.fraction) > 0.1);

  // West offsets are DERIVED (transit − crossingLeadSecs), so every west class must fire at
  // exactly crossingLeadSecs before the crossing. That is the invariant of the derivation.
  const westLead = SHIPPED.timing.closeTrigger.west.crossingLeadSecs;
  const westFires = tg.close.filter(c => c.direction === 'west' && !c.offsetClamped)
    .map(c => c.firesSecsBeforeCrossing);
  check('west stopping/freight/ecs fire at exactly crossingLeadSecs before the crossing',
    westFires.filter(s => s === westLead).length, 3);
  checkTruthy('west fast is the exception — its derived +2s is clamped up to minAfterStrikeSecs',
    byKey['west:fast'].offsetSecs === SHIPPED.timing.closeTrigger.west.minAfterStrikeSecs);
  check('west offsets are flagged as derived', tg.close.filter(c => c.direction === 'west' && c.derived).length, 4);
  check('east offsets are NOT derived (field-calibrated, explicit in config)',
    tg.close.filter(c => c.direction === 'east' && c.derived).length, 0);

  // No rule may fire after its own train has already crossed.
  check('no trigger lands beyond the crossing', tg.close.filter(c => c.place.beyondCrossing).length, 0);
  check('every fraction is within its leg',
    tg.close.filter(c => c.place.fraction < 0 || c.place.fraction > 1).length, 0);

  // Open triggers carry the clear step the observer draws them from.
  // Read the lag from the shipped config, as the west block above does: this asserts the
  // WIRING (clear berth + configured lag reach the endpoint), not the calibrated number.
  // Hard-coding it made a pure recalibration (35 -> 40, 2026-08-02) look like a code break.
  const eastLag = SHIPPED.timing.openLagSecs.east.passenger;
  const eop = tg.open.find(o => o.direction === 'east' && o.trainClass === 'passenger');
  check(`east open = 0002 strike + ${eastLag}s`, `${eop.clearBerth}+${eop.lagSecs}`, `0002+${eastLag}`);
}

// ---- Step 0 for "show Train held less often": say WHICH rule raised the bound ----------
//
// The payload carries `closePending` but not what put it up, and the three rules that can
// are not interchangeable:
//
//   unstruck  the anchor projection expired          — a tolerance on `expired` would remove it
//   queued    a train ahead has not vacated (#20)    — a tolerance would NOT; nothing is late
//   upstream  placed short of the anchor, unprojectable
//
// So "how much of the held time would rule X's threshold actually remove" cannot be answered
// from a recording today, and any threshold set now would be another unprovenanced constant
// in a config that has been careful not to accumulate them. closePendingReason +
// closePendingSince make the recorder's raw payloads answer it — no recorder change needed,
// record-vps.js already stores /crossing/:id verbatim.
//
// Instrumentation only: the bound itself, the flag, the state and the grouping are untouched,
// which is what the "byte-identical" assertions at the end of this block are for.
console.log('  -- step 0: closePendingReason / closePendingSince --');
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const T = BASE;
  const eastLocal = (hc, bestMs) => ({
    ...mkT({ dir: 'east', headcode: hc, bestTimeMs: bestMs }),
    callsAtStation: true, callsAtApproach: true      // => stoppingLocal, anchor 0006 +100s
  });

  // The #14 scenario: stopped in 0008, 0006 never struck, so the 0008>0006 projection
  // (median 71s) is long expired.
  const stuck = (dwellSecs, { leaderAt = null, freight = false } = {}) => {
    const st = new CrossingState('portslade', SHIPPED);
    const now = new Date(T + dwellSecs * 1000);
    // `freight` is for the overlap case below, and only for it. Since 2026-10-25 east
    // stoppingLocal is in td.east.queueExemptClasses — the backtest measures no
    // queueing penalty on it — so it can no longer raise 'queued' and could not carry two
    // rules at once. East freight anchors at 0006 like stoppingLocal does, so a train
    // standing in 0008 still has an expired projection ('unstruck'), and it is not exempt,
    // so a leader two berths ahead still queues it. Same two rules, same assertion, a class
    // the rule still applies to. The 'unstruck'/'upstream' cases keep the original train:
    // they have no leader, so the exemption cannot reach them.
    const t = freight
      ? { ...mkT({ dir: 'east', type: 'freight', headcode: '6X01', bestTimeMs: T + 200000 }) }
      : eastLocal('1N01', T + 200000);
    const hc = t.headcode;
    st.recordTdBerth({ headcode: hc, to: '0008', from: '0010', ts: iso(T), event: 'CA' });
    st.recordTdSighting(hc, new Date(T));
    // A leader two berths ahead (in 0004, the follower being in 0008) — close enough to queue
    // it under the shipped td.east.queueMaxAhead of 2. This used to stand the leader on
    // the crossing berth, 0002, which is THREE ahead of 0008 and so, since 2026-10, correctly
    // not a queue at all: the backtest measured a +5s delay at that distance. The test is about
    // two rules holding one train at once, not about distance, so the leader moved in.
    if (leaderAt !== null) {
      st.recordTdSighting('1S99', new Date(leaderAt));
      st.recordTdBerth({ headcode: '1S99', to: '0004', from: '0006', ts: iso(leaderAt), event: 'CA' });
    }
    return { st, now, t, p: st._computeClosures([t], now)[0] };
  };

  // --- 1. 'unstruck': the expired projection, on its own --------------------------------
  //
  // 180s: 0008>0006 (median 71s) is long gone, but the train's last berth step is still
  // inside the live TTL, so there IS a projection and it has expired. That is the window
  // the 'unstruck' rule owns, and it is the one a tolerance on `expired` would act on.
  {
    const { p, now } = stuck(180);
    check('step 0 premise: a stopped train is held', p.closePending, true);
    check('step 0: the expired projection is named', p.closePendingReason, 'unstruck');
    check('step 0: …and the hold is stamped at the first pass that raised it',
      p.closePendingSince, iso(now.getTime()));
  }

  // --- 1b. 'upstream': the same train once its position outlives the live TTL ------------
  //
  // Past the live TTL _projectBerth returns null rather than an expired projection, so the
  // bound comes from the #14 final guard instead — same number, different rule. Worth its
  // own name in the data: a tolerance on `expired` would not touch this one either.
  {
    const { p } = stuck(300);
    check('step 0 premise: still held once the position is stale', p.closePending, true);
    check('step 0: the final-guard hold is named separately', p.closePendingReason, 'upstream');
  }

  // --- 2. 'queued': the C20 field case, where the anchor HAS struck ----------------------
  //
  // 1H23 struck its own anchor (0008 + 55s) at 09:51:41 and is held only because 1S15 is
  // still in front of it. Nothing about it is late, so a tolerance on `expired` would not
  // touch this hold — which is exactly the distinction the field exists to expose.
  {
    const S15_0006 = T - 322000, S15_0004 = T - 160000, H23_0008 = T - 155000;
    const st = new CrossingState('portslade', holdOnly(SHIPPED));
    const step = (hc, to, from, ts) => {
      st.recordTdSighting(hc, new Date(ts));
      st.recordTdBerth({ headcode: hc, to, from, ts: iso(ts), event: 'CA' });
      st.recordTdCloseStrike({ headcode: hc, to, from, ts: iso(ts) });
    };
    step('1S15', '0006', '0008', S15_0006);
    step('1S15', '0004', '0006', S15_0004);
    step('1H23', '0008', '0010', H23_0008);
    const now = new Date(T - 140000);
    const L = { ...mkT({ dir: 'east', headcode: '1S15', bestTimeMs: T + 90000 }),
                callsAtStation: true, callsAtApproach: true };
    const F = { ...mkT({ dir: 'east', headcode: '1H23', bestTimeMs: T + 74000 }),
                callsAtStation: true, callsAtApproach: false };
    check('step 0 premise: the follower\'s own anchor has struck',
      !!st._freshStrike(F, now, '0008'), true);
    const ps = st._computeClosures([L, F], now);
    const follower = ps.find(x => x.trains.some(t => t.headcode === '1H23'));
    check('step 0 premise: the follower is held', follower.closePending, true);
    check('step 0: a queued train is named as queued, not as a late one',
      follower.closePendingReason, 'queued');
    check('step 0: the leader, which is on a clear run, carries no reason',
      'closePendingReason' in ps.find(x => x.trains.some(t => t.headcode === '1S15')), false);
  }

  // --- 3. the overlap: both rules at once, which is why this is a set and not a winner ---
  //
  // Same stopped train, with a leader standing on the crossing berth. Its projection has
  // expired AND it is queued. A precedence would report one and hide the other, and the
  // hidden one is the reason a tolerance on `expired` would leave this hold exactly where
  // it is — which is the mistake this field exists to prevent anyone making.
  {
    const { p, st, t } = stuck(180, { leaderAt: T + 100000, freight: true });
    check('step 0 premise: the class is one a queue still applies to', st._classOf(t), 'freight');
    check('step 0: two rules holding one train are BOTH reported',
      p.closePendingReason, 'queued+unstruck');
  }

  // --- 4. `since` measures one continuous episode, across a change of rule ---------------
  //
  // The same train at 180s and at 300s is held by 'unstruck' and then by 'upstream' — one
  // unbroken episode of "Train held" on screen, two different rules holding it up. The
  // stamp must not restart at the handover, or a duration histogram built from a recording
  // would count one five-minute hold as several short ones and understate the thing being
  // measured.
  {
    const st = new CrossingState('portslade', SHIPPED);
    const t = eastLocal('1N02', T + 200000);
    st.recordTdBerth({ headcode: '1N02', to: '0008', from: '0010', ts: iso(T), event: 'CA' });
    st.recordTdSighting('1N02', new Date(T));
    const first = st._computeClosures([t], new Date(T + 180000))[0];
    const later = st._computeClosures([t], new Date(T + 300000))[0];
    check('step 0: the premise — held at both instants',
      !!(first.closePending && later.closePending), true);
    check('step 0: …by different rules',
      first.closePendingReason + ' -> ' + later.closePendingReason, 'unstruck -> upstream');
    check('step 0: `since` does not move with the clock',
      later.closePendingSince, first.closePendingSince);
    check('step 0: …nor restart when the rule changes', later.closePendingSince, iso(T + 180000));
    check('step 0: …so the episode reads 120s old, not 0s',
      (T + 300000 - Date.parse(later.closePendingSince)) / 1000, 120);
  }

  // --- 5. release: the fields go, and so does the map entry -------------------------------
  //
  // `tracked` reads the map defensively so that this block still RUNS against a build that
  // has no map at all. That is not politeness: reverting the source to falsify these tests
  // otherwise throws here and every assertion below it is silently never evaluated, which
  // is the failure mode where a test suite reports what it did not check.
  {
    const tracked = (s) => (s.closeHeldSince ? s.closeHeldSince.size : -1);
    const strikeAt = T + 400000;
    const st = new CrossingState('portslade', SHIPPED);
    const t = eastLocal('1N03', T + 200000);
    st.recordTdBerth({ headcode: '1N03', to: '0008', from: '0010', ts: iso(T), event: 'CA' });
    const before = st._computeClosures([t], new Date(strikeAt - 1000))[0];
    check('step 0 premise: held before the strike', before.closePending, true);
    check('step 0 premise: …and tracked', tracked(st), 1);
    setStrike(st, '1N03', strikeAt, 'east', '0006');
    st.recordTdBerth({ headcode: '1N03', to: '0006', from: '0008', ts: iso(strikeAt), event: 'CA' });
    const after = st._computeClosures([t], new Date(strikeAt))[0];
    check('step 0: struck ⇒ no longer held', after.closePending, false);
    check('step 0: …no reason key at all', 'closePendingReason' in after, false);
    check('step 0: …no since key at all', 'closePendingSince' in after, false);
    check('step 0: …and the train drops out of the map, so it cannot grow across a day',
      tracked(st), 0);
  }

  // --- 6. instrumentation only: an unheld closure is byte-identical ----------------------
  //
  // The cost note in CLAUDE.md was measured and once retracted, so this asserts the quiet
  // case is unchanged on the wire rather than assuming two null keys are free: 6 closures
  // x every 10s x every open tab is not nothing, and a period with no bound has no reason
  // and no start time for one — absent is the honest shape as well as the cheap one.
  {
    const st = new CrossingState('portslade', SHIPPED);
    const t = eastLocal('1N04', T + 600000);
    const p = st._computeClosures([t], new Date(T))[0];
    check('step 0 premise: nothing held here', p.closePending, false);
    check('step 0: an ordinary closure gains no keys',
      Object.keys(p).some(k => k.startsWith('closePending') && k !== 'closePending'), false);
  }
}

// ---- the held-episode log: the record that survives without a recorder ------------------
//
// closePendingReason / closePendingSince are SERVED, not stored — they ride the payload for
// the length of the hold and are gone afterwards. So the question "how often does Train held
// happen, for how long, and under which rule" could only be answered from a window someone
// had thought to record. Two lines per episode in the daily log answer it for ordinary days.
//
// The properties that matter are TRANSITIONS not ticks (a hold recomputes at 1 Hz and the
// logger appends synchronously), the reason set ACCUMULATED across the episode, and the two
// different ways an episode can end.
console.log('  -- step 0: the held-episode log --');
{
  const logger = require('../src/logger');
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const T = BASE;
  const realLogHeld = logger.logHeld;
  const lines = [];
  // Indexing is via `row` so that reverting the source to falsify these tests FAILS them
  // rather than throwing on the first missing line and abandoning every assertion below it.
  const row = (arr, i) => arr[i] || {};
  logger.logHeld = (crossing, phase, data) => { lines.push({ crossing, phase, ...data }); };

  const eastLocal = (hc, bestMs) => ({
    ...mkT({ dir: 'east', headcode: hc, bestTimeMs: bestMs }),
    callsAtStation: true, callsAtApproach: true
  });
  const held = (hc) => {
    const st = new CrossingState('portslade', SHIPPED);
    const t = eastLocal(hc, T + 200000);
    st.recordTdBerth({ headcode: hc, to: '0008', from: '0010', ts: iso(T), event: 'CA' });
    st.recordTdSighting(hc, new Date(T));
    return { st, t };
  };

  try {
    // --- 1. one start line, and it does NOT repeat while the hold continues -------------
    {
      lines.length = 0;
      const { st, t } = held('1N01');
      st._computeClosures([t], new Date(T + 180000));      // hold opens here: 'unstruck'
      const opened = lines.filter(l => l.phase === 'start');
      check('log: a hold writes one start line', opened.length, 1);
      check('log: …naming the rule that opened it', row(opened, 0).reason, 'unstruck');
      check('log: …the train', row(opened, 0).headcode + '/' + row(opened, 0).direction + '/' + row(opened, 0).trainClass,
        '1N01/east/stoppingLocal');
      check('log: …and when the episode began', row(opened, 0).since, iso(T + 180000));

      // Four more passes, including one where the RULE changes (past the live TTL the bound
      // comes from the #14 final guard instead). Still one episode, still one line: this is
      // the assertion that keeps a 1 Hz hold from writing 1 Hz to disk.
      st._computeClosures([t], new Date(T + 185000));
      st._computeClosures([t], new Date(T + 240000));
      st._computeClosures([t], new Date(T + 300000));
      st._computeClosures([t], new Date(T + 360000));
      check('log: a continuing hold writes nothing further', lines.length, 1);
      check('log: …not even when the rule holding it changes',
        (st.closeHeldSince.get('1N01') || {}).reasons, 'unstruck+upstream');
    }

    // --- 2. released: the train moves, and the episode closes with what held it ----------
    {
      lines.length = 0;
      const { st, t } = held('1N02');
      st._computeClosures([t], new Date(T + 180000));
      st._computeClosures([t], new Date(T + 300000));      // rule moves to 'upstream'
      setStrike(st, '1N02', T + 400000, 'east', '0006');
      st.recordTdBerth({ headcode: '1N02', to: '0006', from: '0008', ts: iso(T + 400000), event: 'CA' });
      st._computeClosures([t], new Date(T + 400000));      // anchor struck ⇒ released
      const ended = lines.filter(l => l.phase === 'end');
      check('log: the release writes one end line', ended.length, 1);
      check('log: …how it ended', row(ended, 0).how, 'released');
      check('log: …how long it lasted', row(ended, 0).durationSecs, 220);
      check('log: …and EVERY rule that held it, not just the last',
        row(ended, 0).reasons, 'unstruck+upstream');
      check('log: …keyed to the same episode the payload carried', row(ended, 0).since, iso(T + 180000));
    }

    // --- 3. gone: the hold outlived our knowledge of the train ---------------------------
    //
    // _mergeTrains drops a sighted train 3 min past its projected crossing, so a held train
    // can leave the list rather than be released. Separating the two matters for the
    // durations: mixing them would put the drop grace's own 3 minutes into the tail and read
    // it as how long trains actually stand.
    {
      lines.length = 0;
      const { st, t } = held('1N03');
      st._computeClosures([t], new Date(T + 180000));
      st._computeClosures([], new Date(T + 200000));        // train no longer on the list
      const ended = lines.filter(l => l.phase === 'end');
      check('log: a train leaving the list also ends the episode', ended.length, 1);
      check('log: …and is recorded as a different ending', row(ended, 0).how, 'gone');
      check('log: …with no episode left open', st.closeHeldSince.size, 0);
    }

    // --- 4. the leak that hole would have caused ------------------------------------------
    //
    // _computeClosures returns early on an empty list, so without the explicit close-out the
    // episode above survives it — unlogged, and then INHERITED by the next hold on the same
    // headcode, which in the data reads as one implausibly long hold instead of two.
    {
      lines.length = 0;
      const { st, t } = held('1N04');
      st._computeClosures([t], new Date(T + 180000));
      st._computeClosures([], new Date(T + 200000));
      st._computeClosures([t], new Date(T + 240000));       // same headcode holds again
      const opened = lines.filter(l => l.phase === 'start');
      check('log: a later hold on the same train is a NEW episode', opened.length, 2);
      check('log: …starting when it actually started', row(opened, 1).since, iso(T + 240000));
      check('log: …and not inheriting the old reasons', row(opened, 1).reason, 'unstruck');
    }

    // --- 5. an episode still up when the process stops has no end line --------------------
    {
      lines.length = 0;
      const { st, t } = held('1N05');
      st._computeClosures([t], new Date(T + 180000));
      check('log: a hold still up is one start and no end',
        lines.map(l => l.phase).join(','), 'start');
      check('log: …and is still open in memory', st.closeHeldSince.has('1N05'), true);
    }

    // --- 6. a crossing with nothing held writes nothing ------------------------------------
    {
      lines.length = 0;
      const st = new CrossingState('portslade', SHIPPED);
      st._computeClosures([eastLocal('1N06', T + 600000)], new Date(T));
      check('log: an ordinary closure writes no held lines', lines.length, 0);
    }

    // --- 7. closed: the train's own close arrives while it is still held -----------------
    //
    // A queued train stays `held` through its protecting strike, and the episode ends there,
    // as `closed`. 10-19 Oct that was 22% of all logged held time.
    //
    // This block used to assert that `closePending` ALSO stayed true past the train's own
    // crossing, on the stated grounds that "none of that is on a screen — its card reads
    // Closed". That grounds was wrong, and the correction is the point of the 2026-10-26
    // change below. Rendered through the deployed closure-card over this very fixture: the
    // period's end is the clear step + the east open lag, so once it passes, `isCurrent` is
    // false and the row falls through to the `closePending` branch and reads **"Train held"**
    // again — with the banner back at CROSSING CLEAR — until `relevant()` drops the period at
    // end + 60s. About 55 seconds per episode of advertising a held closure for a train that
    // has already gone, roughly 9 times a day.
    //
    // So `closePending` must go false once the train has crossed. The closure itself is NOT
    // affected: BARRIERS DOWN still fires at the protecting strike (measured — all 99 of the
    // `how:"gone"` trains over 10-19 Oct struck it before crossing), which is why this is a
    // stale row rather than a missed closure.
    {
      lines.length = 0;
      const st = new CrossingState('portslade', holdOnly(SHIPPED));
      const F = { ...mkT({ dir: 'east', headcode: '1N07', bestTimeMs: T + 200000 }),
                  callsAtStation: true, callsAtApproach: false };     // stopping: 0008 + 55s
      const step = (hc, from, to, ts) => {
        st.recordTdSighting(hc, new Date(ts));
        st.recordTdBerth({ headcode: hc, to, from, ts: iso(ts), event: 'CA' });
        st.recordTdClearStep({ headcode: hc, to, from, ts: iso(ts) });
        st.recordTdCloseStrike({ headcode: hc, to, from, ts: iso(ts) });
      };
      // Fed in time order as the clock runs, as the live feed does. Recording them all up front
      // would make the protecting strike "fresh" from the first pass (a strike stamped in the
      // future reads as recent), which is not a situation the engine ever meets.
      const events = [
        ['1L07', '0008', '0006', T - 5000],             // leader 1 ahead at our anchor strike
        ['1N07', '0010', '0008', T],
        ['1L07', '0006', '0004', T + 30000],
        ['1L07', '0004', '0002', T + 60000],
        ['1N07', '0008', '0006', T + 130000],
        ['1N07', '0006', '0004', T + 170000],           // protecting strike: barriers down
        ['1N07', '0004', '0002', T + 200000]            // crossed
      ];
      let last = [];
      for (let s = 0; s <= 400; s += 5) {
        while (events.length && events[0][3] <= T + s * 1000) step(...events.shift());
        last = st._computeClosures([F], new Date(T + s * 1000));
      }
      const ended = lines.filter(l => l.phase === 'end');
      check('closed: the queued hold opened at the start', row(lines.filter(l => l.phase === 'start'), 0).reason, 'queued');
      check('closed: it ends once, at the protecting strike', ended.length, 1);
      check('closed: …recorded as its own ending', row(ended, 0).how, 'closed');
      check('closed: …lasting until the close, not until the train left the list', row(ended, 0).durationSecs, 170);
      check('closed: nothing is held in memory after the train has crossed', st.closeHeldSince.size, 0);
      check('closed: closePending is FALSE once the train has crossed (2026-10-26)',
        !!(last[0] || {}).closePending, false);
      // The closure itself is untouched — it still gates on the protecting strike and still
      // ends on the clear step + open lag. Only the "still to come" claim is withdrawn.
      check('closed: …and the period still ends on the clear step + east open lag',
        (last[0] || {}).end, iso(T + 200000 + 40000));
    }
  } finally {
    logger.logHeld = realLogHeld;
  }
}

// ---- 2026-10: queueMaxAhead — a train ahead only queues this one within N berths -----------
//
// The backtest (scripts/backtest-transits.js §6a, training to 2026-07-26) measured the delay on
// east stopping's anchor->crossing row by distance to the train ahead at the anchor strike:
// +73s at 1 berth, +41s at 2, +5s at 3. The unlimited test was holding the countdown for that
// third group — 18% of stopping trains — for a five-second effect, and in all it held a third of
// eastbound strikes. td.<dir>.queueMaxAhead = 2 limits the COUNTDOWN's queued hold to trains
// that are actually slowed. The BARRIERS DOWN gate keeps the unlimited test, and a crossing
// that does not configure the limit must behave exactly as before.
console.log('  -- 2026-10 queueMaxAhead: a train ahead only queues this one within N berths --');
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const variant = (n) => { const c = JSON.parse(JSON.stringify(SHIPPED));
    for (const d of ['east', 'west']) { if (n === undefined) delete c.td[d].queueMaxAhead; else c.td[d].queueMaxAhead = n; }
    return c; };
  const UNLIMITED = variant(undefined), ONE = variant(1);
  const T = BASE;
  // 1H01 calls at Portslade but not Southwick: class stopping, close anchor 0008 + 55s.
  const F = { ...mkT({ dir: 'east', headcode: '1H01', bestTimeMs: T + 200000 }), callsAtStation: true, callsAtApproach: false };
  const build = (cfg, leaderTo, leaderFrom) => {
    const st = new CrossingState('portslade', holdOnly(cfg));
    const step = (hc, to, from, ts) => {
      st.recordTdSighting(hc, new Date(ts));
      st.recordTdBerth({ headcode: hc, to, from, ts: iso(ts), event: 'CA' });
      st.recordTdClearStep({ headcode: hc, to, from, ts: iso(ts) });
      st.recordTdCloseStrike({ headcode: hc, to, from, ts: iso(ts) });
    };
    step('1L01', leaderTo, leaderFrom, T - 5000);     // the leader, 5s before...
    step('1H01', '0008', '0010', T);                   // ...the follower strikes its anchor
    return st;
  };
  const now = new Date(T + 10000);
  const queuedHold = ci => !!(ci.held && /queued/.test(ci.heldReason || ''));

  check('premise: the follower is class stopping', new CrossingState('portslade', SHIPPED)._classOf(F), 'stopping');
  check('premise: the shipped limit is 2 eastbound', new CrossingState('portslade', SHIPPED)._queueMaxAhead('east'), 2);
  check('premise: …and 2 westbound', new CrossingState('portslade', SHIPPED)._queueMaxAhead('west'), 2);

  // 1 and 2 berths ahead: measured +73s and +41s — still a queue.
  for (const [to, from, n] of [['0006', '0008', 1], ['0004', '0006', 2]]) {
    const st = build(SHIPPED, to, from);
    check(`${n} ahead: seen at distance ${n}`, (st._blockedByAhead(F, now, 2) || {}).steps, n);
    checkTruthy(`${n} ahead: the countdown is still held as queued`, queuedHold(st._closeTimeInfo(F, now)));
  }

  // 3 ahead — the leader standing in the platform, 0002. Measured +5s: not a queue.
  {
    const st = build(SHIPPED, '0002', '0004');
    check('3 ahead: the unlimited test still sees it (the premise)', (st._blockedByAhead(F, now) || {}).steps, 3);
    check('3 ahead: outside the shipped limit', st._blockedByAhead(F, now, 2), null);
    const ci = st._closeTimeInfo(F, now);
    check('3 ahead: the countdown is NOT held', ci.held, false);
    check('3 ahead: …it counts down to the plain anchor close, 0008 + 55s', ci.at.toISOString(), iso(T + 55000));
  }

  // A crossing that does not set the limit behaves exactly as before.
  {
    const st = build(UNLIMITED, '0002', '0004');
    check('unconfigured: the limit is unlimited', st._queueMaxAhead('east'), Infinity);
    check('0 means no train ahead queues it — not unlimited', new CrossingState('portslade', variant(0))._queueMaxAhead('east'), 0);
    checkTruthy('unconfigured: 3 ahead is still held as queued, as before 2026-10', queuedHold(st._closeTimeInfo(F, now)));
  }

  // The BARRIERS DOWN gate does not move — it keeps the unlimited test on purpose.
  {
    const a = build(SHIPPED, '0002', '0004'), b = build(UNLIMITED, '0002', '0004');
    check('the BARRIERS DOWN gate is identical with and without the limit',
      a._confirmedCloseTime(F, now).toISOString(), b._confirmedCloseTime(F, now).toISOString());
    checkTruthy('…and is still deferred past the plain anchor close (the premise that it fired)',
      a._confirmedCloseTime(F, now).getTime() > T + 55000);
  }

  // C20's second half — held until we cross once a leader clears after our anchor strike — is
  // gated on where that leader was AT our anchor strike. Inert at Portslade with N=2 (no anchor
  // here has more than two chain berths ahead of it), so it is exercised at N=1.
  {
    const mk = cfg => {
      const st = build(cfg, '0004', '0006');           // leader 2 ahead at our anchor strike
      st.recordTdBerth({ headcode: '1L01', to: '0002', from: '0004', ts: iso(T + 20000), event: 'CA' });
      st.recordTdClearStep({ headcode: '1L01', to: '0002', from: '0004', ts: iso(T + 20000) });
      st.recordTdBerth({ headcode: '1L01', to: 'T686', from: '0002', ts: iso(T + 90000), event: 'CA' });
      return st;
    };
    const later = new Date(T + 100000);
    const one = mk(ONE), unl = mk(UNLIMITED);
    check('crossed ahead: the leader has left the road (the premise)', one._blockedByAhead(F, later), null);
    checkTruthy('crossed ahead, unlimited: held — the leader cleared after our anchor strike', !!unl._crossedAheadSinceStrike(F, later));
    check('crossed ahead, N=1: released — that leader was 2 ahead at our anchor strike', one._crossedAheadSinceStrike(F, later, 1), null);
    checkTruthy('crossed ahead, N=2: still held at 2 ahead', !!one._crossedAheadSinceStrike(F, later, 2));
    const blind = mk(ONE); blind.closeStrikeSeen.delete('1L01|0004');
    checkTruthy('crossed ahead, leader unplaceable: held — the limit only releases on evidence', !!blind._crossedAheadSinceStrike(F, later, 1));
    checkTruthy('crossed ahead, N=1, through the countdown: not held as queued', !queuedHold(one._closeTimeInfo(F, later)));
  }
}

// ---- 2026-10: queueExemptClasses — a class a queue does not delay is never queued ---------
//
// queueMaxAhead bounded how FAR ahead a leader may be, but nothing bounded WHICH CLASS could
// be held. The same backtest row it was set from (§6a, 2026-10-05) measured east stoppingLocal
// at -9s with a leader 1 berth ahead and -34s at 2: no penalty at any distance, because the
// booked Southwick stop sits inside the approach berth and absorbs the queue. So the rule was
// holding the one class its own calibration says is not delayed — measured over 2026-10-22..23
// of live TD, 688 of the 838 queued holds raised eastbound were stoppingLocal.
//
// The exemption is a property of the FOLLOWER alone, so it must not depend on where the leader
// is, and it must leave every other class exactly as it was.
console.log('  -- 2026-10 queueExemptClasses: a class a queue does not delay is never queued --');
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const noExempt = () => { const c = JSON.parse(JSON.stringify(SHIPPED));
    for (const d of ['east', 'west']) delete c.td[d].queueExemptClasses;
    return c; };
  const T = BASE;
  // Both follow a leader two berths ahead — inside the shipped queueMaxAhead of 2, so distance
  // is never what separates them. They differ only in class.
  //   1N01 calls at Southwick => stoppingLocal, anchor 0006 + 100s  (exempt)
  //   1H01 does not           => stopping,      anchor 0008 +  55s  (not exempt)
  const LOCAL = { ...mkT({ dir: 'east', headcode: '1N01', bestTimeMs: T + 200000 }),
                  callsAtStation: true, callsAtApproach: true };
  const THRU  = { ...mkT({ dir: 'east', headcode: '1H01', bestTimeMs: T + 200000 }),
                  callsAtStation: true, callsAtApproach: false };
  const build = (cfg, follower) => {
    const st = new CrossingState('portslade', holdOnly(cfg));
    const step = (hc, to, from, ts) => {
      st.recordTdSighting(hc, new Date(ts));
      st.recordTdBerth({ headcode: hc, to, from, ts: iso(ts), event: 'CA' });
      st.recordTdClearStep({ headcode: hc, to, from, ts: iso(ts) });
      st.recordTdCloseStrike({ headcode: hc, to, from, ts: iso(ts) });
    };
    step('1L01', '0004', '0006', T - 5000);            // leader, two berths ahead
    step(follower.headcode, '0008', '0010', T);        // follower strikes 0008
    return st;
  };
  const now = new Date(T + 10000);
  const queuedHold = ci => !!(ci.held && /queued/.test(ci.heldReason || ''));
  const shipped = new CrossingState('portslade', SHIPPED);

  check('premise: the local train is stoppingLocal', shipped._classOf(LOCAL), 'stoppingLocal');
  check('premise: the through train is stopping', shipped._classOf(THRU), 'stopping');
  check('premise: stoppingLocal is the shipped exemption', shipped._queueExemptClass(LOCAL), true);
  check('premise: …and stopping is not', shipped._queueExemptClass(THRU), false);

  // The exempt class: the leader is right there, and it still is not a queue.
  {
    const st = build(SHIPPED, LOCAL);
    check('exempt: the leader IS two berths ahead (so distance is not what excused it)',
      (st._blockedByAhead(LOCAL, now, 2) || {}).steps, 2);
    const ci = st._closeTimeInfo(LOCAL, now);
    checkTruthy('exempt: the countdown is NOT held as queued', !queuedHold(ci));
  }

  // The same position, a class the backtest DID measure a delay on: unchanged.
  {
    const st = build(SHIPPED, THRU);
    checkTruthy('not exempt: still held as queued at the same distance',
      queuedHold(st._closeTimeInfo(THRU, now)));
  }

  // Byte-identical for every non-exempt class — this must not quietly move the 93% case.
  {
    const a = build(SHIPPED, THRU), b = build(noExempt(), THRU);
    check('not exempt: the close is identical with and without the exemption configured',
      a._closeTimeInfo(THRU, now).at.toISOString(), b._closeTimeInfo(THRU, now).at.toISOString());
  }

  // A crossing that does not configure it behaves exactly as before 2026-10-25.
  {
    const st = build(noExempt(), LOCAL);
    check('unconfigured: nothing is exempt', st._queueExemptClass(LOCAL), false);
    checkTruthy('unconfigured: stoppingLocal is queued again, as before 2026-10-25',
      queuedHold(st._closeTimeInfo(LOCAL, now)));
  }

  // Westbound has no stoppingLocal at all (only east uses classRule approachStop), so the empty list there
  // is correct rather than an omission — assert the class genuinely cannot arise.
  {
    const W = { ...mkT({ dir: 'west', headcode: '1W01', bestTimeMs: T + 200000 }),
                callsAtStation: true, callsAtApproach: true };
    check('west: a calling train is stopping, never stoppingLocal', shipped._classOf(W), 'stopping');
    check('west: so nothing is exempt there', shipped._queueExemptClass(W), false);
  }

  // The BARRIERS DOWN gate is deliberately NOT exempted here — same scoping decision
  // queueMaxAhead made. This change moves what the countdown says, not when the app
  // asserts the barrier is down.
  {
    const a = build(SHIPPED, LOCAL), b = build(noExempt(), LOCAL);
    check('the BARRIERS DOWN gate is unchanged by the exemption',
      a._confirmedCloseTime(LOCAL, now).toISOString(), b._confirmedCloseTime(LOCAL, now).toISOString());
  }
}

// ---- 2026-10-26: step 2 — a queued train counts down from its own median -------------------
//
// Rich, 2026-10-05: fix the timing, not the label. A train that struck its berth with another
// within queueMaxAhead in front does not run like the clear runs the table is mostly measured on
// (east stopping 0008>XING +73s at 1 ahead, +41s at 2: backtest 6a), and the only true thing we
// said about it was "Train held". The table's queued section (derive-transits) gives it its own
// median, conditioned on where the nearest train was AT the strike (recordTdCloseStrike). Built
// on the real base table plus a queued fixture; the numbers below are plain arithmetic on them:
// east stopping 0008>XING 189s and offsetSecs 55, so the class lead is 134s; west stopping
// 0003>XING 153s with crossingLeadSecs 92; east passenger open lag 40s.
console.log('  -- 2026-10-26 step 2: a queued train counts down from its own (queued) median --');
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const QT = JSON.parse(JSON.stringify(TABLE_NO_QUEUED));
  QT.queued = {
    maxAhead: { east: 2, west: 2 },
    east: {
      stopping: { '0010>XING': { secs: 420, sdSecs: 60, n: 40 }, '0008>XING': { secs: 250, sdSecs: 50, n: 174 },
                  '0006>XING': { secs: 160, sdSecs: 40, n: 150 } },
      stoppingLocal: { '0006>XING': { secs: 230, sdSecs: 50, n: 330 } }
    },
    west: { stopping: { '0003>XING': { secs: 175, sdSecs: 30, n: 187 } } }
  };
  const withQ = (cfg, table) => ({ ...cfg, transits: table || QT });
  const T = BASE, LAG = 40;
  const stopping = hc => ({ ...mkT({ dir: 'east', headcode: hc, bestTimeMs: T + 300000 }),
                            callsAtStation: true, callsAtApproach: false });
  const local = hc => ({ ...mkT({ dir: 'east', headcode: hc, bestTimeMs: T + 300000 }),
                         callsAtStation: true, callsAtApproach: true });
  // TD fed the way the 'sighting' hook feeds it, in time order — berth first, then the strike.
  const world = (cfg, steps) => {
    const st = new CrossingState('portslade', cfg);
    for (const [hc, from, to, ts] of steps) {
      st.recordTdSighting(hc, new Date(ts));
      st.recordTdBerth({ headcode: hc, to, from, ts: iso(ts), event: 'CA' });
      st.recordTdClearStep({ headcode: hc, to, from, ts: iso(ts) });
      st.recordTdCloseStrike({ headcode: hc, to, from, ts: iso(ts) });
    }
    return st;
  };
  const F = stopping('1H01');
  const ONE_AHEAD = [['1L01', '0008', '0006', T - 5000], ['1H01', '0010', '0008', T]];
  const now = new Date(T + 10000);
  const sig = ci => `${ci.at.toISOString()}/${ci.held}/${ci.heldReason || '-'}`;
  // Methods this block introduces, called defensively so that falsifying against an engine
  // without them FAILS every assertion rather than throwing at the first.
  const call = (st, name, ...a) => (typeof st[name] === 'function' ? st[name](...a) : undefined);

  // The quantity the cells are conditioned on, read once at the strike.
  {
    check('strike: how far ahead the nearest train was is recorded with it',
      (world(withQ(SHIPPED), ONE_AHEAD).closeStrikeSeen.get('1H01|0008') || {}).ahead, 1);
    check('strike: nothing ahead is recorded as null',
      (world(withQ(SHIPPED), [['1H02', '0010', '0008', T]]).closeStrikeSeen.get('1H02|0008') || {}).ahead, null);
    const blind = new CrossingState('portslade', withQ(SHIPPED));
    blind.recordTdCloseStrike({ headcode: '1H03', to: '0008', from: '0010', ts: iso(T) });
    check('strike: a train the live map has not placed there is "not known", never guessed',
      'ahead' in (blind.closeStrikeSeen.get('1H03|0008') || {}), false);
  }

  // The rule itself.
  {
    check('premise: without queued cells this train is held as queued',
      sig(world(holdOnly(SHIPPED), ONE_AHEAD)._closeTimeInfo(F, now)).split('/').slice(1).join('/'), 'true/queued');
    const st = world(withQ(SHIPPED), ONE_AHEAD);
    const ci = st._closeTimeInfo(F, now);
    check('queued at its strike: a countdown, not a hold', ci.held, false);
    check('…to strike + its queued median - the class lead (0008 + 250 - 134)', ci.at.toISOString(), iso(T + 116000));
    check('…and the open moves with it: queued crossing + open lag', st._openPred(F, now).toISOString(), iso(T + (250 + LAG) * 1000));
    const p = st._computeClosures([F], now)[0] || {};
    checkTruthy('…so the closure is not inverted', Date.parse(p.end) >= Date.parse(p.predictedStart || p.start));
    check('…the period end is that open too', p.end, iso(T + (250 + LAG) * 1000));
    check('…and the period is not closePending', !!p.closePending, false);
    const pc = call(st, '_projectCrossing', F, now) || {};
    check('the crossing projection every reader shares is the queued one when later',
      `${pc.ts}/${!!pc.queued}`, `${T + 250000}/true`);
    check('…and the clear-run one without the cells (0008 + 189)',
      (call(world(holdOnly(SHIPPED), ONE_AHEAD), '_projectCrossing', F, now) || {}).ts, T + 189000);
    check('past its queued median, still blocked: held as queued, as before',
      sig(st._closeTimeInfo(F, new Date(T + 120000))), `${iso(T + 120000)}/true/queued`);
  }

  // The train list's late-runner drop rule reads the same projection. A timetable-only (CIF)
  // train is dropped 3 min past its projected crossing; empty stock queued at 0008 stands far
  // longer than its clear-run timing allows (+219s at 1 ahead, 6a), so on the clear projection
  // it would vanish from the list mid-approach — a closure not shown, goal 1. Real clock here:
  // _mergeTrains reads it.
  {
    const now0 = Date.now();
    const QE = JSON.parse(JSON.stringify(QT));
    QE.queued.east.ecs = { '0008>XING': { secs: 500, sdSecs: 90, n: 265 } };
    const mk = table => {
      const st = new CrossingState('portslade', withQ(SHIPPED, table));
      for (const [hc, from, to, ts] of [['5L00', '0008', '0006', now0 - 425000], ['5H01', '0010', '0008', now0 - 420000]]) {
        st.recordTdSighting(hc, new Date(ts));
        st.recordTdBerth({ headcode: hc, to, from, ts: new Date(ts).toISOString(), event: 'CA' });
        st.recordTdCloseStrike({ headcode: hc, to, from, ts: new Date(ts).toISOString() });
      }
      st._scheduleTimeToDate = () => new Date(now0 - 10 * 60000);
      st.scheduleTrains = [{ uid: 'E00001', headcode: '5H01', direction: 'east', trainType: 'ecs',
        estimatedCrossingMins: 0, origin: 'A', destination: 'B', operator: 'ZZ' }];
      return st._mergeTrains().find(m => m.headcode === '5H01');
    };
    check('premise: on the clear-run projection the queued ECS falls off the list', mk(TABLE_NO_QUEUED), undefined);
    const kept = mk(QE);
    checkTruthy('on its queued crossing it stays on the list', !!kept);
    // 80s out, clear of the list's 30s floor on bestTime (BEST_TIME_EPSILON_MS), which would
    // otherwise win by however many ms the clock moved since now0.
    check('…with that crossing as its time (0008 + 500)', kept ? kept.bestTime.getTime() : null, now0 - 420000 + 500000);
  }

  // Where it does not apply, the answer is exactly what it was.
  {
    const steps = [['1L01', '0004', '0002', T - 5000], ['1H01', '0010', '0008', T]];
    check('3 ahead at its strike: not queued — identical to no cells',
      sig(world(withQ(SHIPPED), steps)._closeTimeInfo(F, now)), sig(world(holdOnly(SHIPPED), steps)._closeTimeInfo(F, now)));
    const L = local('1N01');
    const lsteps = [['1L01', '0006', '0004', T - 5000], ['1N01', '0008', '0006', T]];
    check('exempt class (stoppingLocal): no estimate — identical to no cells',
      sig(world(withQ(SHIPPED), lsteps)._closeTimeInfo(L, now)), sig(world(holdOnly(SHIPPED), lsteps)._closeTimeInfo(L, now)));
    check('no queued section in the table: no estimate', call(world(holdOnly(SHIPPED), ONE_AHEAD), '_queuedEstimate', F, now), null);
  }

  // Before its anchor: the estimate beats the 'unstruck' bound until now + offset overtakes it.
  {
    const steps = [['1L01', '0008', '0006', T - 5000], ['1H01', '0012', '0010', T]];   // 2 ahead
    const st = world(withQ(SHIPPED), steps);
    check('pre-anchor, clear projection to 0008 expired, queued at 0010: counts down (0010 + 420 - 134)',
      sig(st._closeTimeInfo(F, new Date(T + 200000))), `${iso(T + 286000)}/false/-`);
    const n2 = new Date(T + 235000);                  // now + 55 = +290, past the estimate
    check('…once the bound passes the estimate, the old rules decide, reasons and all',
      sig(st._closeTimeInfo(F, n2)), sig(world(holdOnly(SHIPPED), steps)._closeTimeInfo(F, n2)));
    check('…which is the bound, named for both rules', st._closeTimeInfo(F, n2).heldReason, 'queued+unstruck');
  }

  // The train in front reopens later than the estimate: then it decides the close.
  {
    const QT2 = JSON.parse(JSON.stringify(QT));
    QT2.queued.east.stopping['0008>XING'].secs = 200;                // estimate 0008 + 200 - 134
    const steps = [['1L01', '0006', '0004', T - 5000], ['1H01', '0010', '0008', T]];
    const st = world(withQ(SHIPPED, QT2), steps);
    const L = stopping('1L01');
    st.ldbTrains = [L];
    const floor = st._openPred(L, now).getTime();
    checkTruthy('premise: the train in front reopens after the estimate', floor > T + 66000);
    check('…so it is held as queued, floored on that open', sig(st._closeTimeInfo(F, now)),
      `${new Date(floor).toISOString()}/true/queued`);
  }

  // Protecting berth struck: the close is under way and the physical rule answers.
  {
    const steps = ONE_AHEAD.concat([['1L01', '0006', '0004', T + 20000], ['1L01', '0004', '0002', T + 40000],
      ['1H01', '0008', '0006', T + 60000], ['1H01', '0006', '0004', T + 90000]]);
    check('protecting berth struck: no estimate', call(world(withQ(SHIPPED), steps), '_queuedEstimate', F, new Date(T + 95000)), null);
  }

  // BARRIERS DOWN is not this rule's to move.
  {
    const st = world(withQ(SHIPPED), ONE_AHEAD);
    const conf = st._confirmedCloseTime(F, now).getTime();
    checkTruthy('BARRIERS DOWN gate: still deferred past now + offset while the train ahead is in the way',
      conf >= now.getTime() + 55000);
    checkTruthy('…and never before the countdown now shown', conf >= st._closeTimeInfo(F, now).at.getTime());
  }

  // Opt-in per direction (td.<dir>.queuedEstimate). Portslade ships east ON, west OFF — backtest
  // section 7: west queued countdowns would be 22.5% early against 5.9% for west clear trains.
  {
    const sw = (east, west) => { const c = JSON.parse(JSON.stringify(SHIPPED));
      c.td.east.queuedEstimate = east; c.td.west.queuedEstimate = west; return c; };
    check('premise: shipped east on, west off',
      `${SHIPPED.td.east.queuedEstimate}/${SHIPPED.td.west.queuedEstimate}`, 'true/undefined');
    check('east switched off: identical to no cells',
      sig(world(withQ(sw(false, undefined)), ONE_AHEAD)._closeTimeInfo(F, now)),
      sig(world(holdOnly(SHIPPED), ONE_AHEAD)._closeTimeInfo(F, now)));
    const W = { ...mkT({ dir: 'west', headcode: '1W01', bestTimeMs: T + 300000 }), callsAtStation: true };
    const steps = [['1W00', '0003', '0005', T - 5000], ['1W01', '0001', '0003', T]];
    check('west premise: without the cells, the clear-run close (0003 + 153 - 92)',
      sig(world(holdOnly(SHIPPED), steps)._closeTimeInfo(W, now)), `${iso(T + 61000)}/false/-`);
    check('west as shipped (off): the clear-run close, cells or not',
      sig(world(withQ(SHIPPED), steps)._closeTimeInfo(W, now)), `${iso(T + 61000)}/false/-`);
    check('west switched on: the same rule, its own median (0003 + 175 - 92)',
      sig(world(withQ(sw(true, true)), steps)._closeTimeInfo(W, now)), `${iso(T + 83000)}/false/-`);
  }
}

// ---- 2026-10-26: a train that has CROSSED is not still queued -----------------------------
//
// FIELD MEASUREMENT, the `how:"gone"` holds. Over 2026-10-10..19, 99 held episodes ended by the
// train leaving the merged list at the 3-minute sighting grace rather than by the hold being
// released. They were 8% of episodes but 52.8% of all held time (mean 536s, ~9/day).
//
// scripts/gone-holds.js joined each one to the crossing clear step in the TD log. EVERY ONE of
// the 99 trains crossed — none failed to run — so this is not a false alarm (goal 2) but real
// closures being shown wrong (goal 1). In 61 of them the train crossed a median 212s BEFORE the
// hold ended: the app went on advertising "Train held, closure still to come" for three and a
// half minutes after that closure had been and gone, ~19 min/day of it.
//
// The cause is here. `_crossedAheadSinceStrike` exists because an anchor that struck while we
// were queued is too early to trust. Once WE have performed the clear step we have crossed, so
// there is no close left to hold — and its own comment says "once we have crossed, this is
// moot". But the guard only returned null when our clear step predated the anchor STRIKE; a
// train that crossed after its strike kept matching a leader inside the narrowed window and
// stayed flagged queued until it was dropped. `if (mine) return null` is what the comment
// already described.
//
// NOT a fix for the queued close being early (the uncalibrated lag, CLAUDE.md step 2). Once
// released, the period starts at strike + offset, still ~73s early. What it stops is the hold
// outliving the train.
console.log('  -- 2026-10-26: a train that has crossed is not still queued --');
{
  const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
  const T = BASE;
  const step = (st, hc, to, from, ts) => {
    st.recordTdSighting(hc, new Date(ts));
    st.recordTdBerth({ headcode: hc, to, from, ts: iso(ts), event: 'CA' });
    st.recordTdClearStep({ headcode: hc, to, from, ts: iso(ts) });
    st.recordTdCloseStrike({ headcode: hc, to, from, ts: iso(ts) });
  };
  // 1H01 is east `stopping` (anchor 0008 + 55s), queued behind 1L01 when its anchor struck.
  const F = { ...mkT({ dir: 'east', headcode: '1H01', bestTimeMs: T + 260000 }),
              callsAtStation: true, callsAtApproach: false };
  // `upTo` lets each assertion see only the TD that had happened by then.
  const build = (upTo) => {
    const st = new CrossingState('portslade', SHIPPED);
    const ev = [['1L01','0006','0008',T], ['1H01','0008','0010',T+5000],
                ['1L01','0004','0006',T+60000], ['1L01','0002','0004',T+120000],
                ['1H01','0006','0008',T+150000], ['1H01','0004','0006',T+200000],
                ['1H01','0002','0004',T+260000]];
    for (const [hc, to, from, ts] of ev) if (ts <= upTo) step(st, hc, to, from, ts);
    return st;
  };

  // Premise: while it really is behind the leader, it is held — the rule must still work.
  {
    const st = build(T + 130000), now = new Date(T + 130000);
    check('premise: the follower is class stopping', st._classOf(F), 'stopping');
    checkTruthy('premise: before it crosses, the leader having cleared keeps it queued',
      !!st._crossedAheadSinceStrike(F, now, 2));
    checkTruthy('premise: …and the close is held', !!st._closeTimeInfo(F, now).held);
  }

  // The fix: its own clear step has landed, so it has crossed.
  {
    const now = new Date(T + 300000), st = build(T + 300000);
    checkTruthy('premise: our own clear step is recorded', !!st._freshClearStep(F, now));
    check('premise: nothing is ahead of it any more', st._blockedByAhead(F, now, 2), null);
    check('a train that has crossed is no longer queued',
      st._crossedAheadSinceStrike(F, now, 2), null);
    const ci = st._closeTimeInfo(F, now);
    check('…so its close is no longer held', !!ci.held, false);
    check('…and reads the plain anchor arithmetic, 0008 + 55s',
      ci.at.toISOString(), iso(T + 5000 + 55000));
    const p = st._computeClosures([F], now)[0];
    check('…and the period is a closure, not a pending hold', !!p.closePending, false);
    check('…ending on its own clear step + the east open lag',
      p.end, iso(T + 260000 + 40000));
  }

  // The older guard still has to work: crossed BEFORE the anchor struck (a stale strike).
  {
    const st = new CrossingState('portslade', SHIPPED);
    step(st, '1H01', '0002', '0004', T);            // crossed first
    step(st, '1H01', '0008', '0010', T + 60000);    // then a later strike
    const now = new Date(T + 70000);
    check('crossed before the strike: still not queued (the pre-existing guard)',
      st._crossedAheadSinceStrike(F, now, 2), null);
  }
}

console.log('  -- #13 recompute on berth steps (coalesced) --');
{
  const tick = () => new Promise(r => setImmediate(r));
  // Count recomputes without changing behaviour.
  function spy(state) {
    const real = state._recompute.bind(state);
    state._recomputes = 0;
    state._recompute = () => { state._recomputes++; return real(); };
    return state;
  }

  (async () => {
    // 1. on-chain step marks dirty, and exactly once per tick
    const a = spy(new CrossingState('t', classCfg));
    a.recordTdBerth({ headcode: '1A01', to: '0008', from: '0010', ts: iso(BASE), event: 'CA' });
    check('on-chain step does not recompute synchronously', a._recomputes, 0);
    await tick();
    check('on-chain step recomputes after one tick', a._recomputes, 1);

    // 2. off-chain step must not recompute — _chainIndex cannot use it
    const b = spy(new CrossingState('t', classCfg));
    b.recordTdBerth({ headcode: '9Z99', to: '9999', from: '9998', ts: iso(BASE), event: 'CA' });
    await tick();
    check('off-chain step does not recompute', b._recomputes, 0);
    checkTruthy('off-chain step still lands in the live map', b.liveTrains.has('9Z99'));

    // 3. a whole STOMP frame's worth of synchronous events collapses into ONE recompute.
    //    This is the property that makes a 13 ms recompute affordable on the TD hot path.
    const c = spy(new CrossingState('t', classCfg));
    for (let i = 0; i < 10; i++) {
      c.recordTdSighting(`1A0${i}`, new Date(BASE));
      c.recordTdBerth({ headcode: `1A0${i}`, to: '0008', from: '0010', ts: iso(BASE), event: 'CA' });
      c.recordTdCloseStrike({ headcode: `1A0${i}`, to: '0006', from: '0008', ts: iso(BASE) });
    }
    check('30 synchronous recorder calls in one tick => 1 recompute', c._recomputes, 0);
    await tick();
    check('…and exactly 1 after the tick', c._recomputes, 1);

    // 4. The user-facing symptom, end to end: a berth step must reach closurePeriods with
    //    no LDB poll. projCfg has a measured 0010>0008 transit of 157s and the east stopping
    //    class closes at 0008+40s, so a train seen at 0010 NOW should predict a close at
    //    now+197s. Without the fix closurePeriods would still hold the bestTime fallback
    //    (bestTime − predictedLeadSecs 180 = now+220s), which is what makes the two
    //    distinguishable — this asserts the projection actually got through, not just that
    //    a number changed.
    const d = new CrossingState('t', projCfg);
    const stepAt = Date.now();
    d.ldbTrains = [eastT({ hc: '1H67', bestMs: stepAt + 400000 })];
    d.recordTdBerth({ headcode: '1H67', to: '0010', from: '0012', ts: new Date(stepAt).toISOString() });
    await tick();
    const got = d.closurePeriods[0] && Math.round((Date.parse(d.closurePeriods[0].predictedStart) - stepAt) / 1000);
    checkTruthy('a berth step alone produces a closure period', !!d.closurePeriods[0]);
    checkTruthy(`berth step reaches the prediction without an LDB poll (projected +197s, got +${got}s)`,
      got !== null && Math.abs(got - 197) <= 2);
    checkTruthy('…and it is the projection, not the bestTime fallback (+220s)', got !== null && Math.abs(got - 220) > 2);

    // #19 end to end — the clock tick has to actually fire. Everything else about #19 is
    // unit-tested above against a stamped `now`; what only a real timer can show is that the
    // loop CLOSES: a recompute arms it, it fires with no physical event behind it, and the
    // recompute it triggers arms the next one. Break any link and the bound decays again.
    {
      const SHIPPED = require('../src/crossing-definitions').loadCrossings().portslade;
      const st = spy(new CrossingState('portslade', SHIPPED));
      const t0 = Date.now();
      // Stopped in 0008 with 0006 unstruck. 0008>0006 is a median 71s, so the projected
      // strike is ~110s gone and the close is a bound. bestTime stays ahead of now so
      // _mergeTrains keeps the train: this runs the real entry point, not _computeClosures.
      st.ldbTrains = [{ ...mkT({ dir: 'east', headcode: '1N01', bestTimeMs: t0 + 200000 }),
                        callsAtStation: true, callsAtApproach: true }];
      st.recordTdSighting('1N01', new Date(t0 - 180000));
      st.recordTdBerth({ headcode: '1N01', to: '0008', from: '0010', ts: iso(t0 - 180000), event: 'CA' });
      await tick();
      const before = st.closurePeriods[0];
      checkTruthy('#19 e2e: the premise — the close is a bound', !!before && before.closePending);
      checkTruthy('#19 e2e: _recompute armed the tick', !!st._holdTimer);
      const n0 = st._recomputes;

      await new Promise(r => setTimeout(r, 1200));
      await tick();
      const after = st.closurePeriods[0];
      checkTruthy('#19 e2e: the tick fired with no physical event behind it', st._recomputes > n0);
      checkTruthy('#19 e2e: ...and armed the next one', !!st._holdTimer);
      const moved = after && before
        ? Date.parse(after.predictedStart) - Date.parse(before.predictedStart) : null;
      checkTruthy(`#19 e2e: the bound moved forward with the clock (+${moved}ms)`,
        moved !== null && moved >= 900 && moved <= 2500);
      if (st._holdTimer) clearTimeout(st._holdTimer);
    }

    console.log();
    if (fail > 0) { console.error(`${fail} FAILED, ${pass} passed`); process.exit(1); }
    else { console.log(`All ${pass} tests passed.`); }
  })();
}
