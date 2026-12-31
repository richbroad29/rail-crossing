// BERTH-FIRST: a frozen COPY of src/crossing-state.js at backend-v2 46257b8 (live 2026-11-22), the closure
// timing the berth-first engine uses once a train is on the approach (berth-first-v1-plan decision 2,
// agreed 2026-11-20: "copy the closure timing into the new engine rather than share it", so today's engine
// is never edited for berth-first). It goes when the classic engine is retired, a month after Portslade
// switches (D22).
//
// The berth-first engine (engine.js) decides WHICH trains this timing sees; the timing is today's. Every
// change from the original is marked "BERTH-FIRST:" and is one of these:
//   1. paths of the requires (this file sits one folder down);
//   2. its own state/held logging is silenced: the engines' closure log (engines.js) records a shadow,
//      and this copy must never write the live engine's state or held lines;
//   6. with the engine fix inOrder, the crossings own-order.js has ticked off are read by _crossedAtByEntry;
//   3. an optional adapter, `this.bf`, set by engine.js. With no adapter the copy behaves exactly as the
//      original. With one, in _mergeTrains:
//        - a timetable entry the berths show APPROACHING is not dropped by the rules for trains the
//          classic engine has not sighted (the no-show and late-minute rules): the berths have seen it;
//        - until the classic engine has its own position for such a train, its crossing time is the
//          berth-first estimate from where the tracker has it, not a stale booked time;
//        - the finished list is what bf.select() keeps: trains on the approach (and just crossed),
//          plus trains the berths saw that no timetable or board has. Forecast-only trains are left
//          out: a forecast never makes a closure (D14);
//        - the queued rule's "train ahead" is the run the berths are tracking, in the same direction
//          (_trainByHeadcode), and a tracked train never borrows the other direction's clear step
//          (_freshClearStep).
//        - a train the engine found running through the crossing's station is not stopping (_isStopping;
//          design §5.5 — the engine also clears its booked approach stop on the merged copy).
//   4. corrections to the copied rules, found in the shadow and proven by a 14-day page replay (Rich
//      agreed each one; the live engine keeps the original until Portslade switches):
//        - _coalesceOverlapping asks only the trains whose close is not held (25 Nov, two "Now" rows).
//        - a timetable entry's minutes are read from the date it was parsed for (entry.serviceDate), not today
//          (_scheduleTimeToDate), so yesterday's trains still to cross after midnight keep their time. An entry
//          without a date behaves as the original.
//   5. a crossing with groups and their timings (.scratch/yapton-logic ticket 17; Rich's design of 2 Dec): once the
//      berths have a train, where it will strike its barrier-down group's trigger, and make the clear step, comes from
//      the group's own timings from the berth it is in (bf.project; berth-first/groups.js project()), in place of the
//      transit table (_projectBerth). The same rules then run on it as on any projection: trigger + offset for the
//      close, clear step + lag for the open. A train sitting in its berth longer than usual is "now + the rest of the
//      way": its close and open are served as minimums (closeMin / openMin) and the page slides them. A board entry the
//      berths have takes its crossing time from them too (berth-first: no board or timetable time once the signalling
//      sees the train). Nothing changes for a crossing without timings: bf.project answers null.
//
const fs = require('fs');
const path = require('path');
// BERTH-FIRST (1, 2): no live logging from the copy.
const logger = { logState() {}, logHeld() {}, log() {} };
// A group's close: its own offset, no guard and no floor at the strike (Yapton ticket 07; _closeTimeInfo anchored()).
const NO_FLOOR = Symbol('no floor');
const { londonMinsToDate, serviceDayStamp, shiftDateStamp, SERVICE_DAY_START_HOUR } = require('../time-utils');
const { sameWayProblem, sharesSameWay, joinsPrevious, orderByClose, holdBehindLeader, endBehind, closeOf } = require('../same-way');
const { waitAfterUp } = require('./after-up');
const { entryKey } = require('./link');

// Measured berth→berth transits (scripts/derive-transits.js). Purely empirical: no close
// or open offsets are baked in, so recalibrating an offset or re-anchoring a class needs
// no regeneration here. Absent file ⇒ projection disabled and every path falls back to
// the bestTime estimates, so a crossing without a table behaves exactly as before.
let TRANSITS = {};
try {
  TRANSITS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'data', 'transits.json'), 'utf8'));
} catch (e) {
  console.warn('transits.json not loaded (' + e.code + ') — berth projection disabled');
}

// States: OPEN, CLOSING_SOON, CLOSED, OPENING_SOON
//
// MUST match the frontend's own CLOSING_SOON threshold (shared/crossing.js on `main`,
// `if (ms <= 90000)` in updateStatus). The frontend ignores this `state` field and
// derives its own from the periods, so the only consumer here is the state log — and
// a log that disagrees with what the user saw is worse than no log. It was 5 min,
// which made the log read CLOSING_SOON while the app still showed "next closure in
// ~5 min". Keep the two in step if either changes.
const CLOSING_SOON_WINDOW_MS = 90 * 1000;

// --- Late-running re-attachment (see _mergeTrains) ---
// A real, approaching train must never show an expired time or drop off the
// list, so a projected crossing is floored to now + this epsilon.
const BEST_TIME_EPSILON_MS = 30 * 1000;
// A TD-sighted (confirmed-live) train is kept until this long past its
// projected crossing, so a late-runner is never removed while still en route.
const SIGHTING_DROP_GRACE_MS = 3 * 60 * 1000;
// Un-sighted schedule trains are dropped once the *scheduled* crossing is this
// far in the past (the train has either run already or won't — no live signal).
const SCHEDULE_PAST_GRACE_MS = 10 * 60 * 1000;
// Within this lead of the *scheduled* crossing, an un-sighted train is treated
// as a no-show; a sighted train switches to sighting-based projection.
const TD_LOCK_LEAD_MS = 60 * 1000;
// How far a timetable entry's crossing time may be from the board's station time and still be
// the same train when matched by HEADCODE (timetableDirection, and since 2026-11-12
// _callsAtApproachStop). Headcodes repeat through the
// day, typically hourly. 20 min is the window the 2026-11-06 measurement used (34,031 matches
// over 179 days). UID matches are not windowed — a UID is unique to the train.
const TIMETABLE_DIRECTION_WINDOW_MS = 20 * 60 * 1000;

// How long the departure board's last answer can be read as complete (_offBoard); it is polled every 30 s.
const BOARD_FRESH_MS = 3 * 60 * 1000;
// How many trains it holds at most, cancelled ones included (no number is asked for: ldb-poller.js; Portslade, 1-16 Nov 2026).
const BOARD_ROWS = 10;
// Fallback "first TD sighting → crossing" lead if config omits areaEntryLeadSecs.
// Biased low so projections fire early rather than late (catch-every-closure).
// These are deliberately ROUGH and intentionally too short: the first sighting is
// when a headcode first appears ANYWHERE in area LA — often many berths (i.e.
// minutes) before the crossing — so the true lead is larger and variable. (The
// ~112s westbound figure these were seeded from is crossing-section occupancy,
// not sighting-to-crossing.) Precision is not needed: this path only fires for
// trains whose scheduled time has already passed, and the now+epsilon clamp
// guarantees they show as imminent rather than expiring, so too-short only makes
// the prediction fire early (the safe direction). This whole projection is a
// stopgap pending position-based triggering — do NOT tune these against TD logs.
const DEFAULT_AREA_ENTRY_LEAD_SECS = { east: 150, west: 112 };

// --- TD-triggered open (clear-step anchor) ---
// When TD shows a train performing the crossing CLEAR step (config td.<dir>.clear),
// the barrier's OPEN is anchored to that physical event + a per-direction/class lag
// (timing.openLagSecs), rather than the bestTime + openAfter fallback. Opening is
// deterministic — the barrier auto-raises on the departure-side track circuit
// clearing — so the clear step is ground truth. Recorded clear steps expire after
// this TTL (checked on both write and read) so a headcode reused later in the day
// can never match a stale crossing from earlier on.
const CLEAR_STEP_TTL_MS = 20 * 60 * 1000;
// --- A crossing ends the timetable entry it belongs to (crossingsMade) ---
// A clear step is matched to a timetable entry of the same headcode and direction whose booked
// crossing is no more than CROSSED_EARLY_MS after it, nor CROSSED_LATE_MS before it. Wide on
// purpose: the bound only has to stop a crossing being handed to a DIFFERENT run of the same
// headcode. Measured over 43 days (2026-10-01..11-12, 8,075 crossings paired): 98.9% within
// 30 min of booked; every one over 2 h is railhead treatment, up to 5 h 50 min early (3S97,
// 2026-10-22) and 2 h 51 min late (3S93). Same-headcode same-direction repeats in a day are
// rare (1Q75 2.5 h apart, 1S70/1S74 7 h) and the in-order pairing keeps them apart. Kept for
// CROSSINGS_MADE_KEEP_MS, past the point where any entry it could match is dropped anyway.
const CROSSED_EARLY_MS = 8 * 60 * 60 * 1000;
const CROSSED_LATE_MS = 4 * 60 * 60 * 1000;
const CROSSINGS_MADE_KEEP_MS = 24 * 60 * 60 * 1000;
const OWN_TICK_MS = 2 * 60 * 1000;      // a crossing recorded this near one ticked off (own-order.js) is the same one, reported twice
// A board train's own timetable entry (_boardTwin) must be booked this close to the board's time:
// by UID, 30 min (a UID repeats daily — see _boardTwin); by headcode, the dedup rule's 5 min.
const BOARD_TWIN_UID_WINDOW_MS = 30 * 60 * 1000;
const BOARD_TWIN_HEADCODE_WINDOW_MS = 5 * 60 * 1000;
// --- TD-triggered close (approach strike-in anchor) ---
// When TD shows a train stepping INTO the approach-side berth (config
// td.<dir>.approach.from — 0006 east / 0003 west), the barrier's CLOSE start can
// be anchored to that physical strike + a per-direction/class lag (timing.closeTrigger).
// Unlike the clear step (which moves a period's END), a close strike moves a period's
// START, so recording one recomputes. Recorded strikes expire after this TTL so a
// headcode reused later in the day can't match a stale approach from earlier on.
const CLOSE_STRIKE_TTL_MS = 20 * 60 * 1000;
// Max berth-strike steps retained per train in the B1 live map (feeds the feedback
// picker's calibration capture). Bounded so a long-dwelling headcode can't grow it.
const BERTH_HISTORY_MAX = 30;
// --- Last-known train cache (see this.knownTrains) ---
// How long a train's record stays available after its source last reported it. Long
// enough to cover a feedback tap well after the train has gone, bounded so a headcode
// reused later in the day can't resolve to this morning's working.
const KNOWN_TRAIN_TTL_MS = 45 * 60 * 1000;
// How many closure periods getApiState returns by default. Was 200 — effectively the whole
// day, 18.4 KB measured, of which the apps display three (public, expandable) and two
// (observer). 89% of every poll was periods nobody was going to look at, and that payload
// is what made a fast poll expensive: at 200 a 10s poll costs 6.6 MB/h per open tab, at 6
// it costs 1.8 MB/h — less than the old 30s poll while refreshing three times as often.
// `?limit=` raises it for "Show More"; `closureCount` tells the client how many exist.
const DEFAULT_CLOSURE_LIMIT = 6;

// --- HELD countdowns (register #14) -------------------------------------------------
//
// There used to be two constants here: OPEN_HOLD_FLOOR_MS (60s) and CLOSE_HOLD_FLOOR_MS
// (30s), floors on how close to `now` a predicted open/close was allowed to sit while we
// waited for the physical trigger. Both are gone, and nothing replaces them with another
// number, because the right value was never arbitrary — it was already measured and
// already in the config:
//
//   close  cannot happen sooner than closeTrigger.<dir>.classes.<class>.offsetSecs after
//          an anchor strike that has not happened yet   (east 20-100s, west 10-61s)
//   open   cannot happen sooner than openLagSecs[<dir>][<class>] after a clear step that
//          has not happened yet                         (east 35/70s, west 18/30s)
//
// Both are the class's own lag from its own trigger, so a held countdown reads as a real
// lower bound and joins continuously to the live value the instant the trigger fires
// (strike + offset ~= now + offset). See _closeTimeInfo and _periodEndInfo.
//
// What made the old floors load-bearing was not the countdown but the STATE: a period
// whose `end` slipped into the past stopped being current in three separate places and
// the app declared the crossing clear with a train still on it. That is now gated on the
// clear step rather than on the clock — see the holdingOpen flag and its three readers.
//
// A bound is "no sooner than the class lag from NOW", and it is only true at the instant
// it is stamped. Stored and served unchanged it stops being a bound and becomes a clock:
// it counts down a second a second, past zero, until something recomputes. Observed live
// 2026-08-24 — a westbound open bound of 18s served as "≥ 1s" seventeen seconds after the
// LDB poll that stamped it, then "held", then back to 18s on the next poll. The events
// that trigger a recompute are all PHYSICAL (a berth strike, an LDB poll), and a held
// train is by definition producing none of them, so nothing re-stamps it.
//
// HOLD_TICK_MS is the missing trigger: while any bound is live, time itself is an input,
// so recompute on the clock at the rate the client renders. Doing it here rather than
// re-deriving each bound from a stored lag is deliberate — the same code evaluated later
// cannot drift from itself, whereas shadow arithmetic in the serializer would have to be
// kept in step with three separate min/max compositions (predicted close, gated close,
// period end) every time one of them changes.
const HOLD_TICK_MS = 1000;

// WHICH rule raised a bound, as a '+'-joined sorted set: 'unstruck' (the anchor projection
// expired), 'queued' (a train ahead has not vacated), 'upstream' (TD still places it short
// of its anchor but cannot project), or a combination.
//
// A SET, not a precedence, and that is the whole point of the field. The rules overlap —
// a queued train's own anchor projection expires too, so it is 'queued+unstruck' — and a
// value that reported only the winner could not answer the question this exists for:
// how much held time would a given rule's threshold actually remove, given that another
// rule may be holding the same train up anyway. A precedence would have to be un-picked
// afterwards by re-deriving the other rules from the recording, which is exactly the
// re-implementation this project keeps a single source of truth to avoid.
//
// Diagnostic only. Nothing in the pipeline branches on it and neither front-end reads it:
// the bound itself is unchanged, and it is the same bound whichever rule raised it.
function heldReasons(info, reason) {
  const set = new Set(String((info && info.heldReason) || '').split('+').filter(Boolean));
  // Split the incoming side too: an episode folds one ALREADY-COMPOUND reason into another
  // ('queued' arriving on top of 'queued+unstruck'), and adding that whole string as a
  // single token would produce 'queued+queued+unstruck' — a value that groups as its own
  // category in the analysis and quietly splits the counts it exists to total.
  for (const r of String(reason || '').split('+')) if (r) set.add(r);
  return [...set].sort().join('+');
}

class CrossingState {
  constructor(crossingId, config) {
    this.id = crossingId;
    this.config = config;
    this.timing = config.timing;
    const sameWay = sameWayProblem(this.timing);
    if (sameWay) throw new Error(`crossing ${crossingId}: ${sameWay}`);
    // The crossing's two direction slots, in definition order. The code never names a slot
    // itself: each crossing names its own in `directions` (Portslade: east, west — the order
    // every loop below runs in), and every per-direction block in the definition is keyed by
    // those names. crossing-definitions.js refuses a definition without exactly two.
    this.slots = Object.keys(config.directions || {});
    // Measured berth→berth transits for this crossing. config.transits wins so a test (or
    // a second crossing) can supply its own; otherwise the generated file. Empty ⇒ no
    // projection, and every path falls back to the bestTime estimates.
    this.transits = config.transits || TRANSITS[crossingId] || {};

    // BERTH-FIRST (3): the berth-first engine's adapter, set by engine.js. null = the original behaviour.
    this.bf = null;

    // Data sources
    this.ldbTrains = [];           // From LDBSVWS polling
    this.scheduleTrains = [];      // From CIF schedule file

    // B1 live-position map: headcode → { berth, fromBerth, event, lastSeen(ms) }.
    // Updated on every TD berth step (the TD feed is area-wide for LA), pruned by
    // TTL on read. Serves the observer app AND — since the position-based projection
    // shipped — feeds the prediction, so an on-chain step marks the state dirty
    // (see recordTdBerth and _markDirty).
    this.liveTrains = new Map();

    // headcode → Date of first TD sighting in our area today. Trains entering
    // our (narrow) TD area give only ~1 min of warning before Portslade, but
    // a sighting is a definitive "this train is actually running today" signal
    // — used to upgrade Q-freight predictions from "may not run" to confirmed.
    this.tdSeenToday = new Map();
    this.tdSeenDay = null; // railway day (time-utils serviceDayStamp) for which tdSeenToday applies
    this.tdSeenEndMs = null; // the moment that railway day ends (03:00 London the next morning)

    // headcode → { ts(ms), direction } of the train's most recent CROSSING CLEAR
    // step (config td.<dir>.clear). Drives TD-triggered open: a period's end is
    // anchored to its FINAL train's clear step + openLagSecs. Pruned by TTL so a
    // reused headcode can't match a stale crossing from earlier in the day.
    this.clearStepSeen = new Map();

    // `${headcode}|${direction}` → [ms, ...]: every crossing clear step in the last
    // CROSSINGS_MADE_KEEP_MS, oldest first. Unlike clearStepSeen this is NOT a 20-minute
    // memory: it is the record that a timetable entry's train has already crossed, which has
    // to outlive the entry's own booked time however early the train ran. See _crossedAtByEntry.
    this.crossingsMade = new Map();

    // headcode → { ts(ms), direction } of the train's most recent APPROACH
    // strike-in (stepping into config td.<dir>.approach.from — 0006 east / 0003
    // west). Drives TD-triggered close: a period's START is anchored to this
    // strike + a per-direction/class lag (timing.closeTrigger). Pruned by TTL so a
    // reused headcode can't match a stale approach from earlier in the day.
    this.closeStrikeSeen = new Map();

    // BERTH-FIRST: the same strikes and clear steps filed by the tracked train that made them (the step's owner,
    // engine.js), `${id}|${berth}` and `${id}|${direction}`. Two trains can carry one headcode — a stale label that
    // steps on with the next train (1H15, 19 Nov 08:46), a second working — and each must read only its own. See
    // _freshStrike. Empty without the adapter.
    this.closeStrikeByEntry = new Map();
    this.clearStepByEntry = new Map();

    // headcode → { train, sourceSeenMs } — the last record we held for a train while one
    // of its SOURCES (LDB board / CIF schedule) still reported it.
    //
    // Exists for the feedback picker. An LDB board lists only services still to call, so
    // a departed train matches nothing but its CIF entry, and CIF entries carry no
    // schedArr/schedDep/liveArr/liveDep at all — those fields are LDB-only. An OPEN tap is
    // attributed to a just-cleared train by definition, so all four calibration anchors
    // were being lost for precisely the events that need them. _matchKnownTrain falls back
    // here so they survive the departure.
    this.knownTrains = new Map();
    this._unplacedWarned = new Set(); // board trains already reported as unplaceable (one line each)

    // "prevHeadcode|nextHeadcode" → ts(ms) of a boundary the overlap pass has already
    // coalesced. Hysteresis for _coalesceOverlapping: a pair we have merged stays merged
    // until the barrier is KNOWN to have lifted between them, so the grouping cannot flap
    // as the two moving estimates either side of it drift past each other. TTL-pruned on
    // write. See _coalesceOverlapping for why a physical event, not a threshold.

    // headcode → the OPEN "Train held" episode for that train:
    //   { ts, reasons, direction, trainClass }
    // ts is when the close FIRST became a bound (the payload's closePendingSince); reasons
    // accumulates every rule that has held it since. Rebuilt wholesale on each pass rather
    // than mutated — see _computeClosuresDirectional, which also logs the episode's two
    // ends so the record survives without a recorder running.
    this.closeHeldSince = new Map();
    this._fixedHolds = new WeakSet();

    // Computed state
    this.closurePeriods = [];
    this.ahead = null;             // how far ahead trains are worked out (look-ahead.js, set by engine.js); null: the whole day
    this._bookedAt = new WeakMap(); // timetable entry -> the moment it is booked to cross (_scheduleTimeToDate)
    this.state = 'OPEN';
    this.lastStateChange = new Date();

    // Set when a TD event has changed something a prediction depends on, cleared when the
    // coalesced recompute runs. See _markDirty.
    this._dirtyScheduled = false;

    // Pending clock-driven recompute while a bound is live. See _scheduleHoldTick.
    this._holdTimer = null;
  }

  // Request a recompute, coalescing everything that arrives in the same tick into one.
  //
  // Why coalesce rather than recompute inline: td-listener parses each STOMP frame into an
  // ARRAY and emits one 'berth' event per message synchronously, and each of those runs all
  // four recorders. A recompute measured at ~13 ms against a real 234-train day, so
  // recomputing per message would block the event loop for N x 13 ms per frame — with the
  // HTTP API queued behind it. Coalescing makes it one recompute per frame however many
  // messages it carried.
  //
  // It also fixes an ordering wrinkle: previously three recorders each recomputed
  // independently, so recordTdClearStep's recompute ran before recordTdCloseStrike had
  // written closeStrikeSeen — one recompute against a half-updated state, corrected by the
  // next. Deferring to the end of the tick means every recompute sees a consistent snapshot.
  //
  // setImmediate, not process.nextTick: a pending API response should go out before we
  // spend 13 ms of CPU. The try/catch matters because a throw inside a deferred callback
  // has no caller to catch it and would take the process down.
  _markDirty() {
    if (this._dirtyScheduled) return;
    this._dirtyScheduled = true;
    setImmediate(() => {
      this._dirtyScheduled = false;
      try {
        this._recompute();
      } catch (err) {
        console.error(`[${this.id}] deferred recompute failed:`, err && err.message);
      }
    });
  }

  // Does a TD event from describer area `area` belong to this crossing?
  //
  // Berth codes and headcodes are only unique WITHIN an area: 0006 exists in LA and in most
  // other areas, and a headcode is reused across the country. Every recorder below matches a
  // bare berth or a bare headcode, so an event from someone else's area would be read as one
  // of ours — a train stepping into ITS 0006 thirty miles away would anchor a real Portslade
  // close (multi-crossing-readiness.md, blocker 2). Filtering by area at the door is what makes
  // those bare keys safe, so the recorders themselves stay area-blind.
  //
  // No configured area means NOTHING is accepted, not everything: a crossing without TD config
  // must not be fed another area's trains as if they were its own.
  ownsTdArea(area) {
    const mine = this.config && this.config.td && this.config.td.area;
    return !!mine && area === mine;
  }

  // The single entry point for a live TD berth event (td-listener 'berth'). Drops any event
  // from another area, then acts on its kind (td-listener berthEvent says what each means):
  //   CA, a step       the four recorders below, in the order they always ran. An event with
  //                    no kind is a step, as every caller sent before 2026-11-20.
  //   CB, a cancel     a sighting, as it always was here, then recordTdCancel for the position.
  //   CC, an interpose not used by this engine; returns false.
  // Returns whether the event was taken, for the caller's tests.
  //
  // This engine's sighting rules (the first sighting plus areaEntryLeadSecs, the drop rule
  // that runs on it, the late-minute lock) were all set on steps and cancels, the two kinds
  // td-listener passed on before 2026-11-20. They keep exactly that diet:
  // - A cancel stays a sighting. A train handed in from a neighbouring area typically arrives
  //   as an interpose into our first berth and a cancel from the fringe berth in the same
  //   second (1H08, 2026-11-16: CC A001 + CB AM12 at 09:09:09), and the cancel is this
  //   engine's only sign of it until the first step. Not counting it would move the first
  //   sighting of 9,580 of 62,052 train-days (LA, 2026-05-23..11-19) a median 43 s later.
  // - An interpose is not used. Counting it would move the first sighting of 5,663 of 16,358
  //   train-days earlier (2026-10-01..11-16; median 4 min, p90 45 min: a description set up at
  //   a starting platform long before the train moves), and would time a train standing at its
  //   platform from the moment it was described. The berth-first engine is the one built to use
  //   interposes (docs/berth-first-design.md §5.2, §5.9).
  recordTdEvent(evt) {
    if (!evt || !this.ownsTdArea(evt.area)) return false;
    if (evt.event === 'CC') return false;
    if (evt.event === 'CB') {
      this.recordTdSighting(evt.headcode, evt.ts);
      this.recordTdCancel(evt);
      return true;
    }
    this.recordTdSighting(evt.headcode, evt.ts);
    this.recordTdBerth(evt);       // B1: feed the live-position map (berth in payload)
    this.recordTdClearStep(evt);   // TD-triggered open: anchor closure end to the crossing clear step
    this.recordTdCloseStrike(evt); // TD-triggered close: anchor closure start to the approach strike-in
    return true;
  }

  // Record a TD sighting (called for each berth step, CA). We only need the headcode and the
  // time — the berth itself doesn't matter for "is the train running today".
  recordTdSighting(headcode, when) {
    if (!headcode) return;
    const ts = when instanceof Date ? when : new Date(when);
    if (!Number.isFinite(ts.getTime())) return;
    // The railway day (time-utils serviceDayStamp: London, turning over at 03:00). Was the UTC
    // date until 2026-11-12 — a 00:00 turnover in winter, which let the last trains of the
    // evening, still stepping after midnight, mark their own headcode's run the next evening
    // as already seen (and in summer a 01:00 turnover, by accident of BST).
    const day = serviceDayStamp(ts);
    if (this.tdSeenDay !== day) this._startSeenDay(day);
    // Keep the FIRST sighting of the day — used as proof of running.
    if (!this.tdSeenToday.has(headcode)) {
      this.tdSeenToday.set(headcode, ts);
      // Recompute so any CIF entry with this headcode picks up tdSeen=true.
      this._markDirty();
    }
  }

  _startSeenDay(day) {
    this.tdSeenToday.clear();
    this.tdSeenDay = day;
    this.tdSeenEndMs = this._railwayDayEnd(day);
  }

  // When the railway day `day` ends (ms): 03:00 London the next morning.
  _railwayDayEnd(day) {
    const end = londonMinsToDate(SERVICE_DAY_START_HOUR * 60, shiftDateStamp(day, 1));
    return end ? end.getTime() : null;
  }

  // BERTH-FIRST (23 Dec 2026): is a train booked at `bookedMs` one of a later railway day than now's? Then nothing the berths have
  // shown so far under its number (a place, a sighting, a strike, a clear step) is its own: that was today's run of the number.
  // Tomorrow's first trains are listed all day, and while today's 1H13 stood in 0016 tomorrow's read its place and was timed for
  // today (13 Nov, 08:07). A train the berths ARE linked to is asked by its link instead, not by this.
  _ofLaterDay(bookedMs, now) {
    const t = now.getTime(), d = this._today;
    if (!d || t < d.from || t >= d.end) this._today = { from: t, end: this._railwayDayEnd(serviceDayStamp(now)) || Infinity };
    return bookedMs >= this._today.end;
  }

  // BERTH-FIRST (22 Dec 2026): the first sighting of `headcode` on the railway day the map holds, for a train booked at
  // `booked` (a Date, or its text), or undefined. It counts only for a train booked on that railway day or before it: the map is emptied
  // by the first berth event after 03:00, so until one comes (04:30:55 on 22 Dec) it still holds yesterday's trains, and
  // all evening it holds today's while tomorrow's early trains are listed too. The same headcode runs every day, so each
  // would read as "seen ~24 h ago, long gone" and be dropped from the list (Yapton 22 Dec: 8 of 294 trains listed from
  // 04:02 to 04:30:57). Without a booked time the map is read as it is.
  _seenToday(headcode, booked) {
    if (!headcode) return undefined;
    if (booked && this.tdSeenEndMs != null && new Date(booked).getTime() >= this.tdSeenEndMs) return undefined;
    return this.tdSeenToday.get(headcode);
  }

  // Rebuild today's first-sighting map from the day's TD log at startup.
  //
  // tdSeenToday is memory-only, so a restart wipes it and every train then in area LA
  // gets its "first sighting" stamped at boot. Any whose scheduled crossing has already
  // passed is then re-projected as imminent and floored into the near future,
  // resurrecting trains that ran long ago. Observed 2026-07-26 21:42:13, 1.3s after a
  // deploy: two CIF services that never ran were merged into a real closure and held
  // BARRIERS DOWN for 5m31s.
  //
  // Seeding restores the real first-sighting times, so the existing grace rules retire
  // those trains exactly as they would have without the restart. Deliberately does NOT
  // recompute per entry — this runs before the first poll and would otherwise rebuild
  // the closure list once per headcode.
  seedSightings(entries) {
    let n = 0;
    for (const e of entries) {                       // caller supplies chronological order
      if (!e || !e.headcode || !e.ts) continue;
      const ts = e.ts instanceof Date ? e.ts : new Date(e.ts);
      if (!Number.isFinite(ts.getTime())) continue;
      // The day's crossings too, so a restart does not bring back an entry whose train has
      // already crossed (see _crossedAtByEntry). Only when the log line carries the berths.
      if (e.from && e.to) {
        const dir = this._matchClearStep(e.from, e.to);
        if (dir) this._noteCrossingMade(e.headcode, dir, ts.getTime());
      }
      const day = serviceDayStamp(ts);                 // the railway day, as recordTdSighting
      if (this.tdSeenDay !== day) this._startSeenDay(day);
      if (this.tdSeenToday.has(e.headcode)) continue;
      this.tdSeenToday.set(e.headcode, ts);
      n++;
    }
    return n;
  }

  // B1: record a TD berth step into the live-position map. Called for the same berth steps
  // as recordTdSighting, with the payload that carries the berth.
  //
  // This used to say the live map "must not touch predictions", which stopped being true on
  // 2026-07-26 when the projection started reading it. It now marks the state dirty for an
  // on-chain step — see the note at the bottom of this method.
  recordTdBerth(evt) {
    if (!evt || !evt.headcode) return;
    const ms = evt.ts ? new Date(evt.ts).getTime() : Date.now();
    if (!Number.isFinite(ms)) return;
    const berth = evt.to || null;
    // Accumulate a per-train berth-strike history (each new berth = one strike;
    // consecutive same-berth events are deduped). Bounded, carried on the live-map
    // entry, and dropped with the train when it is TTL-pruned from getLiveTrains.
    const prev = this.liveTrains.get(evt.headcode);
    let history = prev && prev.history ? prev.history : [];
    if (berth && (history.length === 0 || history[history.length - 1].berth !== berth)) {
      history = history.concat([{ berth, ts: new Date(ms).toISOString(), event: evt.event || null }]);
      if (history.length > BERTH_HISTORY_MAX) history = history.slice(history.length - BERTH_HISTORY_MAX);
    }
    this.liveTrains.set(evt.headcode, {
      berth,                        // the berth the train just stepped INTO
      fromBerth: evt.from || null,
      event: evt.event || null,
      lastSeen: ms,
      history
    });
    // Prune HERE, on the write, and at the longest horizon any reader uses — not in
    // getLiveTrains, which is a read that two different consumers make for two different
    // reasons (register #14). The map is now a position MEMORY; each reader applies its own
    // tolerance: display and projection want a fresh position (live.ttlSecs, 240s), the
    // CLOSED gate wants to know whether a strike has been missed and is happy with a much
    // older one (CLOSE_STRIKE_TTL_MS, 20 min). Pruning at the shorter of those inside a read
    // is what let a /live poll change what the prediction said.
    this._pruneLiveTrains(ms);
    // Register #13. The projection is computed FROM this map (_strikeOrProjection ->
    // _chainIndex -> liveTrains), so a step that moves a train along its approach chain has
    // just made a sharper estimate available. Without this the new position waited for the
    // next LDB poll — up to 30 s — and the countdown lurched instead of tightening.
    //
    // Gated on the berth being on a configured approach chain: _chainIndex returns null for
    // anything else, so an off-chain step cannot change a prediction and recomputing for it
    // would be pure cost. Measured on 2026-07-29 that gate is the difference between 7,672
    // and 1,234 recompute requests a day.
    //
    // A step from a chain berth to an off-chain berth that is not the clear step
    // deliberately does NOT mark dirty: the projection then keeps the last known chain
    // position, which beats falling back to a timetable estimate, and the next LDB poll
    // reconciles it anyway.
    if (berth && this._matchCloseStrikeBerth(berth)) this._markDirty();
  }

  // A berth cancel (CB): the description has been removed from berth `from`.
  //
  // If that is the berth we have this train in, we no longer know where it is, so the
  // position is cleared. Its `lastSeen` and history are kept as they were: the train was not
  // seen anywhere new, so the position memory must not look fresher than its last real
  // position. A cancel at any other berth is about another description with the same headcode
  // (a signaller's duplicate, a rename elsewhere) and leaves our train alone.
  //
  // Before 2026-11-20 a cancel went through the step recorders (td-listener had CB and CC the
  // wrong way round), which refreshed `lastSeen` and blanked the position wherever the train
  // was. Seen on 2026-10-23: 2P06 stood in 0001 while a duplicate 2P06 description was put
  // into T677 and cancelled 4 s later, and the real train lost its position until its next step.
  recordTdCancel(evt) {
    if (!evt || !evt.headcode || !evt.from) return;
    const live = this.liveTrains.get(evt.headcode);
    if (!live || live.berth !== evt.from) return;
    this.liveTrains.set(evt.headcode, { ...live, berth: null, fromBerth: evt.from, event: 'CB' });
    // Losing a chain position changes the projection, as gaining one does (recordTdBerth).
    if (this._matchCloseStrikeBerth(evt.from)) this._markDirty();
  }

  // TD-triggered open: record a train performing the crossing CLEAR step. Only the
  // configured clear transitions (td.eastbound.clear / td.westbound.clear) count;
  // every other berth step is ignored here (the B1 live map handles those). Unlike
  // recordTdBerth, a clear step moves a closure's END, so this DOES recompute.
  recordTdClearStep(evt) {
    if (!evt || !evt.headcode || !evt.from || !evt.to) return;
    const direction = this._matchClearStep(evt.from, evt.to);
    if (!direction) return;
    const ms = evt.ts ? new Date(evt.ts).getTime() : Date.now();
    if (!Number.isFinite(ms)) return;
    // Keyed by headcode AND direction. A headcode used to mean one crossing a day, so one
    // slot was enough; an out-and-back working makes two, and the 2026-10-25 extract has
    // 3S97 crossing east at ~17:26 and west at ~17:31 — five minutes apart, inside the TTL.
    // With a single slot the west leg read the east leg's clear step and placed its own
    // barrier-up BEFORE its close, which is register #12's open-before-close all over again.
    const rec = { ts: ms, direction, headcode: evt.headcode, from: evt.from };
    if (evt.bfId != null) { rec.bfId = evt.bfId; this.clearStepByEntry.set(`${evt.bfId}|${direction}`, rec); }
    this.clearStepSeen.set(`${evt.headcode}|${direction}`, rec);
    this._pruneClearSteps(ms);
    this._noteCrossingMade(evt.headcode, direction, ms);
    this._markDirty();
  }

  // Add one crossing to the crossingsMade record (idempotent for a repeated event).
  _noteCrossingMade(headcode, direction, ms) {
    const key = `${headcode}|${direction}`;
    const list = this.crossingsMade.get(key) || [];
    if (!list.includes(ms)) {
      list.push(ms);
      list.sort((a, b) => a - b);
      this.crossingsMade.set(key, list);
      this.crossingsNoted = (this.crossingsNoted || 0) + 1;
    }
    for (const [k, l] of this.crossingsMade) {
      const kept = l.filter(x => ms - x <= CROSSINGS_MADE_KEEP_MS);
      if (kept.length) this.crossingsMade.set(k, kept); else this.crossingsMade.delete(k);
    }
  }

  // Which timetable entries have already been crossed: Map(entry → clear-step ms).
  //
  // Found 2026-11-12. 3S93 is an out-and-back working booked west at 12:40 that usually runs
  // 1–4 h early. Its real crossing was a fresh clear step for only 20 minutes
  // (CLEAR_STEP_TTL_MS); nothing else retired the 12:40 entry, because a later leg never gets
  // a sighting and its booked time was still hours ahead. So for 20 minutes the entry closed
  // at its real approach strike but opened at ~12:36, and every train in between was merged
  // into one closure — production showed CLOSED for 19–24 min on 10 of the 18 days
  // 2026-10-26..11-12 — and then it came back at 12:40 as a train "about to cross", for
  // another ~13 min of CLOSED. 3S97 did the same at night (booked 24:41/24:56, crossing
  // ~23:30). A train that has crossed has crossed: the entry it belongs to is done.
  // Replayed over 42 days: 485 min of CLOSED removed, 0.8 min added; spans of 10+ min 85 → 33.
  //
  // Matching: per headcode and direction, entries in booked order take crossings in time
  // order, each only within [booked - CROSSED_EARLY_MS, booked + CROSSED_LATE_MS]. In order,
  // so the two runs of one headcode the same way (an entry per traversal) each take their own.
  _crossedAtByEntry(now) {
    const out = new Map();
    if (!this.crossingsMade.size) return out;
    const nowMs = now.getTime();
    const groups = new Map();
    for (const t of this.scheduleTrains) {
      if (!t.headcode) continue;
      // BERTH-FIRST (6): with the engine fix inOrder, a crossing made by a train linked to an entry is that entry's own
      // (own-order.js), not the first in booked order's; only the others are paired below.
      const tick = this.ownTicks && this.ownTicks.size ? this.ownTicks.get(entryKey(t, 'cif')) : null;
      if (tick) { if (tick.ms <= nowMs) out.set(t, tick.ms); continue; }
      const key = `${t.headcode}|${t.direction}`;
      if (!this.crossingsMade.has(key)) continue;
      const est = this._scheduleTimeToDate(t.estimatedCrossingMins, t);
      if (!est) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ t, ms: est.getTime() });
    }
    for (const [key, entries] of groups) {
      let crossings = this.crossingsMade.get(key).filter(ms => ms <= nowMs);
      if (this.ownTicks && this.ownTicks.size) {
        const taken = [...this.ownTicks.values()].filter(x => x.name === key);
        crossings = crossings.filter(ms => !taken.some(x => Math.abs(x.ms - ms) <= OWN_TICK_MS));
      }
      entries.sort((a, b) => a.ms - b.ms);
      let ci = 0;
      for (const e of entries) {
        while (ci < crossings.length && crossings[ci] < e.ms - CROSSED_EARLY_MS) ci++;
        if (ci < crossings.length && crossings[ci] <= e.ms + CROSSED_LATE_MS) out.set(e.t, crossings[ci++]);
      }
    }
    return out;
  }

  // Could a crossing at `ms` be this timetable entry's own, by the same bounds?
  _couldBeCrossedAt(entry, ms) {
    const est = this._scheduleTimeToDate(entry.estimatedCrossingMins, entry), b = est ? est.getTime() : NaN;
    return ms >= b - CROSSED_EARLY_MS && ms <= b + CROSSED_LATE_MS;
  }

  // A board train's own timetable entry, so it can share that entry's crossing (above). The
  // matching itself is never done against the board: the board lists only trains still to
  // call, so an earlier run of the same headcode would be missing from it and in-order pairing
  // could hand that run's crossing to this one. The timetable holds the whole day.
  //  - With a UID (the board supplies one on every service): that UID and direction, booked
  //    within 30 min of the board's time. An out-and-back working has one UID and an entry per
  //    leg, so the direction picks the leg; two legs the same way, the one booked nearest.
  //  - Without one: the same headcode and direction booked within 5 min of the board's time,
  //    the window the dedup rule already uses.
  // Null when the timetable has no such entry (a short-notice train): today's rules then apply.
  //
  // The 30 min bound is not optional. A UID repeats every day the train runs, and just before
  // midnight the board lists tomorrow's first runs while the timetable still places "00:02"
  // TODAY — on the run that crossed ~24 h ago, still inside the 24 h crossing record. Unbounded,
  // that matched, and tonight's train was dropped as crossed: its countdown went missing until
  // midnight (full replay, 13 and 27-30 Oct, up to 35 min late). The board's time is the station
  // call and the entry's the crossing, a few minutes apart; 30 min covers that and nothing else.
  _boardTwin(t, direction) {
    const boardMs = Date.parse(t.scheduledTime || t.bestTime);
    if (!Number.isFinite(boardMs)) return null;
    const windowMs = t.uid ? BOARD_TWIN_UID_WINDOW_MS : BOARD_TWIN_HEADCODE_WINDOW_MS;
    let best = null, bestD = Infinity;
    for (const s of this.scheduleTrains) {
      if (s.direction !== direction) continue;
      if (t.uid ? s.uid !== t.uid : (!t.headcode || s.headcode !== t.headcode)) continue;
      const est = this._scheduleTimeToDate(s.estimatedCrossingMins, s);
      if (!est) continue;
      const d = Math.abs(est.getTime() - boardMs);
      if (d > windowMs) continue;
      if (best === null || d < bestD) { best = s; bestD = d; }
    }
    return best;
  }

  // A direction's TD settings (td.<slot>), or undefined for a direction that is not one of
  // this crossing's slots — 'unknown', or absent.
  _tdFor(direction) {
    const td = this.config && this.config.td;
    return td && this.slots.includes(direction) ? td[direction] : undefined;
  }

  // Which direction's crossing clear step (from→to) is, or null if it isn't one.
  _matchClearStep(from, to) {
    for (const dir of this.slots) {
      const c = this._tdFor(dir) && this._tdFor(dir).clear;
      if (c && c.from === from && c.to === to) return dir;
    }
    return null;
  }

  _pruneClearSteps(nowMs) {
    for (const [key, s] of this.clearStepSeen) {
      if (nowMs - s.ts > CLEAR_STEP_TTL_MS) this.clearStepSeen.delete(key);
    }
    for (const [key, s] of this.clearStepByEntry) {
      if (nowMs - s.ts > CLEAR_STEP_TTL_MS) this.clearStepByEntry.delete(key);
    }
  }

  // BERTH-FIRST: may train `t` read a strike or clear step `rec` that tracked train `id` made? Two cases are the same
  // train under another entry, and keep what the headcode rule gave before:
  //   - `t` has stood since before the step in the berth the step was made OUT of. The step was its own, credited to a
  //     same-named copy (19 Nov 12:36:02: a stale 3S93 label had sat in Portslade's 0005 since 12:12; the train
  //     running as 3S93 stepped in beside it and crossed, and the tracker moved the older entry);
  //   - `id` left the berths without crossing: a description lost and written again (the tracker cannot join them
  //     across a cancel).
  // Anything else made by another tracked train is that train's (1H15, 19 Nov 08:46: a label stepping in after the
  // real 1H15 had crossed).
  _mayBorrow(id, t, rec) {
    if (!this.bf) return false;
    const area = this.config && this.config.td && this.config.td.area;
    if (rec && rec.from && area && this.bf.stoodIn && this.bf.stoodIn(t.bfId, `${area}:${rec.from}`, rec.ts)) return true;
    if (!this.bf.lost || !this.bf.lost(id)) return false;
    for (const d of this.slots) if (this.clearStepByEntry.has(`${id}|${d}`)) return false;
    return true;
  }

  // BERTH-FIRST: the tracker joined two entries into one train (a hand-over split across a second, an advance
  // description, a late copy): what the dropped one made, the kept one made.
  reownBerthRecords(fromId, toId) {
    if (fromId == null || toId == null || fromId === toId) return;
    for (const map of [this.closeStrikeByEntry, this.clearStepByEntry]) {
      for (const [key, s] of [...map]) {
        const bar = key.indexOf('|');
        if (key.slice(0, bar) !== String(fromId)) continue;
        map.delete(key);
        s.bfId = toId;                                  // the headcode-keyed copy is the same record
        const to = `${toId}${key.slice(bar)}`;
        const have = map.get(to);
        if (!have || have.ts < s.ts) map.set(to, s);
      }
    }
  }

  // This train's own fresh clear step, or null. The single reader of clearStepSeen, so the
  // TTL and the direction rule are stated once.
  //
  // Direction rule, and why it is not a plain equality test: the old code deliberately had
  // NO direction test, so that a train whose direction join had missed could still anchor
  // its open. That stays true here — a headcode with exactly ONE fresh reading uses it
  // whichever way it points, which is every single-traversal train. The test only engages
  // when a headcode has readings BOTH ways, which only an out-and-back produces, and there
  // the leg must have its own or none: borrowing the other leg's is what put a barrier-up
  // before its own close.
  _freshClearStep(t, now) {
    if (t && t.unseen) return null;   // not under way yet (engine.js _countsDown): another train of its number made any there is
    if (!t || !t.headcode) return null;
    const nowMs = now instanceof Date ? now.getTime() : (now || Date.now());
    // BERTH-FIRST: a tracked train's clear step is the one it made. Another train's with the same headcode is that
    // train's crossing, never this one's (1H15, 19 Nov: a stale label stepping in at 08:46 read the real 1H15's
    // 08:45:32), unless the step was this train's own credited to a copy (_mayBorrow). A reading whose maker is not
    // known is still matched by headcode, as below.
    const tracked = this.bf && t.bfId != null;
    if (tracked) {
      const own = this.clearStepByEntry.get(`${t.bfId}|${t.direction}`);
      if (own && nowMs - own.ts <= CLEAR_STEP_TTL_MS) return own;
    }
    const fresh = [];
    for (const s of this.clearStepSeen.values()) {
      if (s.headcode !== t.headcode) continue;
      if (nowMs - s.ts > CLEAR_STEP_TTL_MS) continue;
      if (tracked && s.bfId != null && s.bfId !== t.bfId && !this._mayBorrow(s.bfId, t, s)) continue;
      fresh.push(s);
    }
    if (!fresh.length) return null;
    const mine = fresh.filter(s => s.direction === t.direction);
    if (mine.length) return mine.reduce((a, b) => (b.ts > a.ts ? b : a));
    // Nothing our way. A train KNOWN to cross more than once must not borrow the other
    // leg's reading — that is the whole point, and legCount is the only thing that can
    // tell "the other leg has cleared and I have not" from "my direction join is wrong".
    if (t.legCount > 1) return null;
    // BERTH-FIRST (3): a train the berths are tracking has a known direction, so the other direction's
    // clear step is never its own. (The merged train carries no legCount, so the guard above never fires
    // for timetable trains: 3S97 out and back, 21 Nov, took its westbound closure's end from its eastbound
    // crossing 15 min earlier, and the closure ended before it began. Live has the same; not fixed there.)
    if (this.bf && t.bfId != null) return null;
    return fresh.length === 1 ? fresh[0] : null;
  }

  // When the barrier can next be up for this train: its clear step plus the measured open
  // lag for its direction and class. Null when it has not cleared, or the lag is
  // unconfigured. The one quantity that says "this train is done with the road".
  _barrierUpAt(t, now) {
    const cleared = this._freshClearStep(t, now);
    if (!cleared) return null;
    const lagSecs = this._getOpenLagSecs(t.direction, t.trainType, t);
    return lagSecs == null ? null : cleared.ts + lagSecs * 1000;
  }

  // TD-triggered close: record a train stepping INTO any berth on a direction's
  // approach chain (td.<dir>.approachChain). One of those berths anchors the closure
  // START, and WHICH one depends on the train's class — eastbound berth 0006 contains
  // Southwick, so a service calling there strikes it ~160s before reaching 0004 while
  // one that doesn't strikes it ~49s before. Recording the whole chain lets
  // _computeCloseTime pick the right anchor per class, and lets the CLOSED backstop see
  // whether a train is still upstream of its anchor.
  //
  // Matched on the destination berth ONLY: the two directions use disjoint berths, so
  // entering one is unambiguous; the per-train direction gate in _freshStrike is the
  // second guard. Unlike recordTdBerth, a strike moves a closure's start, so this DOES
  // recompute — but only for berths that can actually anchor something, otherwise every
  // step of the chain would trigger a full recompute.
  recordTdCloseStrike(evt) {
    if (!evt || !evt.headcode || !evt.to) return;
    const dir = this._matchCloseStrikeBerth(evt.to);
    if (!dir) return;
    const ms = evt.ts ? new Date(evt.ts).getTime() : Date.now();
    if (!Number.isFinite(ms)) return;
    const strike = { ts: ms, direction: dir, headcode: evt.headcode, berth: evt.to, from: evt.from || null };
    // Step 2 (2026-10-26): how many berths ahead the nearest same-direction train was AT THIS
    // STRIKE — the quantity the table's queued cells are conditioned on (lib/td-runs.markAhead
    // builds them with the same definition), read once here because it cannot be recovered
    // later: by the time the close is computed the train ahead has moved on. null = nothing
    // in the way. Only when the live map already has this train in this berth (the 'berth'
    // hook records the berth first); otherwise left undefined, which means "not known".
    const live = this.liveTrains.get(evt.headcode);
    if (live && live.berth === evt.to) {
      const blk = this._blockedByAhead({ headcode: evt.headcode, direction: dir }, new Date(ms));
      strike.ahead = blk ? blk.steps : null;
    }
    if (evt.bfId != null) { strike.bfId = evt.bfId; this.closeStrikeByEntry.set(`${evt.bfId}|${evt.to}`, strike); }
    this.closeStrikeSeen.set(this._strikeKey(evt.headcode, evt.to), strike);
    this._pruneCloseStrikes(ms);
    if (this._isAnchorBerth(dir, evt.to)) this._markDirty();
  }

  _strikeKey(headcode, berth) { return `${headcode}|${berth}`; }

  // Which direction's approach chain contains berth `to`, or null if none does.
  // Falls back to the legacy single approach.from berth when no chain is configured,
  // so a crossing without approachChain behaves exactly as before.
  _matchCloseStrikeBerth(to) {
    const td = this.config && this.config.td;
    if (!td) return null;
    // A group's trigger may be off the approach chain (Yapton: Barnham's bay platform BH20, BH38): its direction comes
    // from the crossing's groups (ticket 11). Absent for every crossing without groups.
    if (this.groupTriggers && this.groupTriggers.has(to)) return this.groupTriggers.get(to);
    for (const dir of this.slots) {
      const cfg = td[dir];
      if (!cfg) continue;
      if (Array.isArray(cfg.approachChain)) {
        if (cfg.approachChain.includes(to)) return dir;
      } else if (cfg.approach && cfg.approach.from === to) {
        return dir;
      }
    }
    return null;
  }

  // Is this berth one that some class actually anchors its close to? Used to avoid
  // recomputing on every chain step. Unknown config ⇒ true (recompute, the safe side).
  _isAnchorBerth(direction, berth) {
    if (this.groupTriggers && this.groupTriggers.get(berth) === direction) return true;
    const ct = this.timing && this.timing.closeTrigger && this.timing.closeTrigger[direction];
    if (!ct) return true;
    if (ct.classes) return Object.values(ct.classes).some(c => c && c.berth === berth);
    const cfg = this._tdFor(direction);
    return !!(cfg && cfg.approach && cfg.approach.from === berth);
  }

  // The longest any reader trusts a remembered position: the display TTL or the CLOSED
  // gate's 20 min, whichever is longer.
  _liveHorizonMs() {
    return Math.max(this._getLiveTtlMs(), CLOSE_STRIKE_TTL_MS);
  }

  // Drop remembered positions past the longest horizon any reader uses. Called on the
  // write path only — see the note in recordTdBerth for why not on read.
  _pruneLiveTrains(nowMs) {
    const horizon = this._liveHorizonMs();
    for (const [headcode, t] of this.liveTrains) {
      if (nowMs - t.lastSeen > horizon) this.liveTrains.delete(headcode);
    }
  }

  _pruneCloseStrikes(nowMs) {
    for (const [key, s] of this.closeStrikeSeen) {          // key is `headcode|berth`
      if (nowMs - s.ts > CLOSE_STRIKE_TTL_MS) this.closeStrikeSeen.delete(key);
    }
    for (const [key, s] of this.closeStrikeByEntry) {
      if (nowMs - s.ts > CLOSE_STRIKE_TTL_MS) this.closeStrikeByEntry.delete(key);
    }
  }

  // TTL (ms) after which a train that hasn't stepped is dropped from the live
  // map. Config: crossing `live.ttlSecs`; default 4 min (rough area-transit guess).
  _getLiveTtlMs() {
    const secs = this.config && this.config.live && this.config.live.ttlSecs;
    return (typeof secs === 'number' ? secs : 240) * 1000;
  }

  // Find a known train (LDB first, then CIF schedule, then the last-known cache) by
  // headcode, for enriching a live berth sighting with direction / origin / destination
  // and the four Portslade times.
  //
  // The cache fallback is what keeps the feedback picker honest: an LDB board only lists
  // services that are still to call, so a train that has departed matches nothing but its
  // CIF entry — and CIF entries carry no schedArr/schedDep/liveArr/liveDep at all. Since
  // an OPEN event is always attributed to a train that has just left, those anchors were
  // being lost for precisely the events the calibration depends on.
  _matchKnownTrain(headcode) {
    if (!headcode) return null;
    for (const t of this.ldbTrains) if (t.headcode === headcode) return t;
    for (const t of this.scheduleTrains) if (t.headcode === headcode) return t;
    const cached = this.knownTrains.get(headcode);
    return cached ? cached.train : null;
  }

  // One of the four Portslade times: whatever a source is reporting right now, else the
  // last non-empty value we held for this train. An OPEN tap is attributed to a train
  // that has just left, so without this its estimates are blank exactly when the
  // calibration needs them.
  _lastKnownField(headcode, match, field) {
    if (match && match[field]) return match[field];
    const cached = this.knownTrains.get(headcode);
    return (cached && cached.train && cached.train[field]) || null;
  }

  // Fields carried forward when a source stops reporting them. A blanked estimate is
  // not new information about the timetable — it means the event has happened — so the
  // last value we actually saw is still the best answer for the feedback picker.
  static get STICKY_FIELDS() { return ['schedArr', 'schedDep', 'liveArr', 'liveDep']; }

  // Cache every train a source reported this cycle, and expire stale entries.
  _rememberTrains(merged, nowMs) {
    for (const t of merged) {
      if (!t.headcode || t.laterDay) continue;   // tomorrow's run must not stand in for today's
      const prev = this.knownTrains.get(t.headcode);
      const train = { ...t };
      if (prev && prev.train) {
        for (const k of CrossingState.STICKY_FIELDS) {
          if (!train[k] && prev.train[k]) train[k] = prev.train[k];
        }
      }
      this.knownTrains.set(t.headcode, { train, sourceSeenMs: nowMs });
    }
    for (const [hc, e] of this.knownTrains) {
      if (nowMs - e.sourceSeenMs > KNOWN_TRAIN_TTL_MS) this.knownTrains.delete(hc);
    }
  }

  // B1: current trains in the TD area, pruned by TTL and enriched from CIF/LDB.
  //  - direction: from the headcode→known-train join; "unknown" if no match
  //    (never guessed from raw berths).
  //  - stopping: true if the train is on the PLD LDB board (boards only list
  //    calling services); otherwise "unknown" — never false (a non-stopping
  //    fast simply isn't on the board, so absence ≠ non-stopping).
  // A READ. It must not mutate this.liveTrains — see _upstreamOfAnchor. This loop used to
  // delete entries past the display TTL, which meant serving GET /crossing/:id/live (every
  // 2.5s from the observer) destroyed the position evidence the CLOSED gate depends on, and
  // the app's behaviour changed according to whether anyone had the observer open. Filtering
  // here, pruning on the write path (recordTdBerth), and each reader applying its own
  // staleness tolerance is the whole fix (register #14).
  getLiveTrains(now = Date.now()) {
    const ttl = this._getLiveTtlMs();
    const out = [];
    for (const [headcode, t] of this.liveTrains) {
      if (now - t.lastSeen > ttl) continue;               // stale for DISPLAY; still remembered
      const match = this._matchKnownTrain(headcode);
      // On the board now, or on it when we last saw this train — an LDB-sourced cached
      // record is proof it was a calling service, so a departure shouldn't downgrade a
      // known `true` back to "unknown" in the feedback payload.
      const onBoard = this.ldbTrains.some(x => x.headcode === headcode) ||
        (match && typeof match.source === 'string' && match.source.startsWith('ldb'));
      out.push({
        headcode,
        berth: t.berth,
        fromBerth: t.fromBerth,
        event: t.event,
        direction: match && match.direction ? match.direction : 'unknown',
        stopping: onBoard ? true : 'unknown',
        origin: match ? (match.origin || null) : null,
        destination: match ? (match.destination || null) : null,
        // Four Portslade times (LDB sta/std/eta/etd) and the recent berth-strike
        // history — both feed the feedback picker. Resolved FIELD BY FIELD, not by
        // picking one record: Darwin does not drop a departed service from the board,
        // it keeps the row and BLANKS the estimates — liveArr as the train arrives,
        // liveDep as it leaves. So the live match still wins the record lookup while
        // holding nothing, and a record-level cache fallback never fires. Observed
        // 2026-07-26: 1N34 crossed with both live fields already empty.
        schedArr: this._lastKnownField(headcode, match, 'schedArr'),
        schedDep: this._lastKnownField(headcode, match, 'schedDep'),
        liveArr: this._lastKnownField(headcode, match, 'liveArr'),
        liveDep: this._lastKnownField(headcode, match, 'liveDep'),
        // The class the PREDICTION used, plus the two flags that decide it. Surfaced so a
        // barrier observation is recorded against the predictor's own discriminator instead
        // of one reconstructed afterwards — an analyst can otherwise only infer "does it stop
        // at the crossing" from protecting-berth dwell, which needs the train to have already
        // crossed and so is unavailable at the moment of a close. trainClass is null when we
        // cannot place the train at all (direction unknown), never a guess.
        trainClass: match && match.direction ? this._classOf(match) : null,
        // Tri-state on purpose: true / false / null, where null means unknowable (no schedule
        // match). Must not collapse to false — "we don't know" and "it doesn't call" select
        // different close anchors.
        //
        // `onBoard` first, mirroring _isStopping: an LDB board lists only CALLING services, so
        // being on it IS the answer, and the LDB poller never sets callsAtStation. Reporting
        // null for LDB trains would leave the field blank for exactly the near-term services
        // the calibration cares about, while _isStopping was answering true all along — the
        // field has to agree with what the predictor used.
        callsAtStation: onBoard ? true
          : (match && match.callsAtStation != null ? match.callsAtStation : null),
        callsAtApproach: match ? this._callsAtApproachStop(match) : null,
        history: (t.history || []).map(h => ({ berth: h.berth, ts: h.ts, event: h.event })),
        lastSeen: t.lastSeen,
        ageSecs: Math.round((now - t.lastSeen) / 1000)
      });
    }
    out.sort((a, b) => b.lastSeen - a.lastSeen); // most recently seen first
    return out;
  }

  // Step 1 of departure-board direction (src/direction.js): this crossing's own timetable
  // entry for the train. q = { uid, headcode, at } where `at` is the board's scheduled time
  // at the station (a Date). Returns 'east' | 'west' | null.
  //
  // UID first — it is the canonical identity and the same key _mergeTrains dedupes on. A UID
  // can carry more than one traversal (an out-and-back working, schedule-parser legIndex), and
  // then the legs go opposite ways, so the leg nearest `at` is the one meant. Headcode is the
  // fallback, only within TIMETABLE_DIRECTION_WINDOW_MS, because headcodes are reused in a day.
  timetableDirection(q) {
    if (!q) return null;
    const atMs = q.at instanceof Date ? q.at.getTime() : NaN;
    const nearest = (cands, windowMs) => {
      let best = null, bestD = Infinity;
      for (const s of cands) {
        if (!this.slots.includes(s.direction)) continue;
        const est = this._scheduleTimeToDate(s.estimatedCrossingMins, s);
        const d = est && Number.isFinite(atMs) ? Math.abs(est.getTime() - atMs) : (cands.length === 1 ? 0 : Infinity);
        if (d < bestD) { bestD = d; best = s; }
      }
      return best && bestD <= windowMs ? best.direction : null;
    };
    if (q.uid) {
      const byUid = this.scheduleTrains.filter(s => s.uid && s.uid === q.uid);
      if (byUid.length) {
        const dirs = new Set(byUid.map(s => s.direction));
        if (dirs.size === 1) { const [d] = dirs; if (this.slots.includes(d)) return d; }
        const d = nearest(byUid, Infinity);
        if (d) return d;
      }
    }
    if (q.headcode) {
      const byHc = this.scheduleTrains.filter(s => s.headcode === q.headcode);
      if (byHc.length) return nearest(byHc, TIMETABLE_DIRECTION_WINDOW_MS);
    }
    return null;
  }

  // Which direction's berths `berth` belongs to — the approach chain or the clear step —
  // or null. Used to place a train whose direction the board could not resolve.
  _directionFromBerth(berth) {
    const td = this.config && this.config.td;
    if (!td || !berth) return null;
    const hits = [];
    for (const dir of this.slots) {
      const c = td[dir] || {};
      const set = new Set([...(c.approachChain || []), c.clear && c.clear.from, c.clear && c.clear.to].filter(Boolean));
      if (set.has(berth)) hits.push(dir);
    }
    return hits.length === 1 ? hits[0] : null;
  }

  // Update LDB trains (called every 30s from poller)
  updateLdbTrains(trains) {
    this.ldbTrains = trains;
    this.ldbAt = Date.now();
    this.ldbReachesMs = Math.max(-Infinity, ...(trains || []).map(t => new Date(t.bestTime || t.scheduledTime || NaN).getTime()).filter(Number.isFinite));
    this._recompute();
  }

  // Update schedule trains (called once at startup / daily)
  updateScheduleTrains(trains) {
    this.scheduleTrains = trains;
    this._recompute();
  }

  // Merge and deduplicate trains from all sources
  // Dedup strategy: LDB (LDBSVWS) takes priority. For each CIF train:
  //   1. If LDB has same UID → drop CIF (UID is canonical, globally unique)
  //   2. Else if LDB has same headcode within ±5 min → drop CIF
  //   3. Else include CIF as source:"cif"
  // Fallback to direction+time only when both UID and headcode missing.
  // `now` is a parameter for the same reason _computeClosures takes one: so the merge can
  // be replayed against a recorded day instead of only against the wall clock. Defaults to
  // the real clock, which is what every production caller passes through _recompute.
  _mergeTrains(now = new Date()) {
    const merged = [];

    const ldbByUid = new Map();
    const ldbByHeadcode = new Map(); // headcode -> [trains]
    const crossedAt = this._crossedAtByEntry(now);

    for (const t of this.ldbTrains) {
      // A board train whose direction neither the timetable nor the place lists could give
      // (src/direction.js) is placed by the berth it is in, once it reaches this crossing's
      // berths — certain, because each direction's chain is its own. Until then it is left out
      // rather than given a guessed direction: a wrong one points the close/open logic at the
      // other direction's berths, so its real strikes are never matched. None of 34,399
      // Portslade board trains over 179 days reached this branch (2026-11-06).
      let direction = t.direction;
      if (!this.slots.includes(direction)) {
        const live = t.headcode ? this.liveTrains.get(t.headcode) : null;
        direction = live ? this._directionFromBerth(live.berth) : null;
        if (!direction) {
          if (!this._unplacedWarned.has(t.headcode || t.dedupKey)) {
            this._unplacedWarned.add(t.headcode || t.dedupKey);
            console.warn(`[${this.id}] board train ${t.headcode || '?'} ${t.origin} -> ${t.destination}: direction unknown, not yet on our berths — left out until it is`);
          }
          continue;
        }
      }
      // Crossed, and its clear step has expired: the board train is finished, whatever the
      // board still says. Read through the board train's own timetable entry (_boardTwin), so
      // it is the same crossing record that retires timetable entries below.
      //
      // Found 2026-11-20 replaying 2026-09-16/17. From 22:45 BST the board went on listing six
      // 1H trains 81–113 min after each had crossed (Darwin never recorded them passing
      // Portslade: 1H96 crossed 00:43 and stayed listed at 00:32 "on time" until 02:05). A
      // board train is kept for as long as the board lists it, and once its clear step is
      // CLEAR_STEP_TTL_MS old a sighted train with no clear step HOLDS its period open
      // (_trainEndInfo) — so the page read BARRIERS DOWN without a break from 23:04 to 03:00
      // (the 03:00 railway-day reset ended it), across 13 real crossings. 25 trains on 10 of
      // 177 days; 264 of the replay's 2,160 false BARRIERS DOWN minutes fall in their windows.
      //
      // Why at the TTL and not at barrier-up (crossing + openLagSecs), the rule timetable
      // entries use: the board normally drops a train 1–4 min after it crosses, and while it is
      // listed its period still ends on the clear step, so nothing is held. That short tail is
      // also what keeps one closure continuous when the next train's barrier comes down before
      // the engine has confirmed it (9 Jul 11:46: 2Y29 and 1S30 had crossed, 1N23's barrier was
      // already down). Retiring at barrier-up put the page on Closing soon, or OPEN, in that
      // gap — measured over the 10 affected days, +23 min of Closing soon and +1.3 min of OPEN
      // with the barrier down. At the TTL the change touches only what the bug touches.
      const twin = crossedAt.size ? this._boardTwin(t, direction) : null;
      if (twin && crossedAt.has(twin) && now.getTime() - crossedAt.get(twin) >= CLEAR_STEP_TTL_MS) continue;
      const train = {
        ...t,
        direction,
        bestTime: new Date(t.bestTime),
        scheduledTime: t.scheduledTime ? new Date(t.scheduledTime) : null,
        confidence: 'high'
      };
      // BERTH-FIRST (3): which tracked train, if any, this board entry is.
      const bfLdb = this.bf ? this.bf.entry(t, now) : null;
      if (bfLdb) train.bfId = bfLdb.id;
      // BERTH-FIRST (5): the berths have it: its crossing comes from its group's timings, not the board.
      const bfCross = bfLdb && this.bf.project ? this.bf.project(bfLdb.id, 'XING', now.getTime()) : null;
      if (bfCross) {
        train.bestTime = new Date(bfCross.ts); train.bestFromBerths = true; train.etaText = 'Live (berths)';
        if (bfCross.overdue) train.bestTimeMin = true;
      }
      merged.push(train);
      if (t.uid) ldbByUid.set(t.uid, train);
      if (t.headcode) {
        if (!ldbByHeadcode.has(t.headcode)) ldbByHeadcode.set(t.headcode, []);
        ldbByHeadcode.get(t.headcode).push(train);
      }
    }

    // LOOK-AHEAD (look-ahead.js; null: the whole day, as ever): a train booked further ahead than the page's rows need is left
    // out, unless something seen today may be about it. A later pass that needs it takes it in.
    const ahead = this.ahead, runOf = e => (e.uid ? `${e.uid}|${e.serviceDate || ''}` : null);
    const made = ahead && crossedAt.size ? new Set([...crossedAt.keys()].map(runOf)) : null;
    if (ahead) ahead.pass();
    for (const t of this.scheduleTrains) {
      const estTime = this._scheduleTimeToDate(t.estimatedCrossingMins, t);
      if (!estTime) continue;
      if (ahead && estTime.getTime() > ahead.to && !this.tdSeenToday.has(t.headcode) && !this.liveTrains.has(t.headcode)
        && !(this.bf && (this.bf.entry(t, now) || this.bf.inView(t.headcode))) && !(made && made.has(runOf(t))) && ahead.beyond(t, estTime.getTime())) continue;
      // BERTH-FIRST (3): a timetable entry the berths show approaching (or just crossed).
      const bfx = this.bf ? this.bf.entry(t, now) : null;

      // Already crossed, and the barrier is back up after it: this entry is finished, whatever
      // its booked time says. Until the barrier is up the rules below keep it (it is the reason
      // the barrier is down — see barrierStillDown). See _crossedAtByEntry.
      if (crossedAt.has(t)) {
        const lagSecs = this._getOpenLagSecs(t.direction, t.trainType, t);
        if (now.getTime() >= crossedAt.get(t) + (lagSecs || 0) * 1000) continue;
      }

      // The day's FIRST sighting, and only the first leg of a working may use it. A train
      // that crosses twice (schedule-parser legIndex) is sighted once, hours before its
      // return leg — handing that sighting to the later leg would date it from the outward
      // run, and the "clearly gone" test below would then drop the return within minutes of
      // the train first appearing, hours before it comes back. A later leg therefore starts
      // unsighted and is placed by its own berth strikes, which are already direction-matched
      // and run on a berth chain the other direction does not share.
      //
      // Inert for every single-traversal train: legIndex is 0 for those.
      //
      // Note the split below between this and `sightedToday`. The sighting answers two
      // different questions and only one of them is leg-sensitive:
      //   WHEN was it seen  -> a timestamp, and the outward run's timestamp says nothing
      //                        about the return. Leg-scoped: `tdSighting`.
      //   DOES it exist     -> a train seen anywhere today is running today, whichever leg
      //                        is being considered. Not leg-scoped: `sightedToday`.
      const later = !bfx && this._ofLaterDay(estTime.getTime(), now);
      const seenAt = later ? undefined : this._seenToday(t.headcode, estTime);
      const tdSighting = (seenAt && !t.legIndex) ? seenAt : null;

      // Where do we think this train reaches the road?
      //
      // FIRST CHOICE — measured, from where TD actually has it. A berth on our own
      // approach chain plus the transit for its class is a real position-based estimate
      // and it sharpens on every step.
      //
      // FALLBACK — the old area-entry projection: the first sighting is ANY berth
      // step in area LA and carries no berth, so it only means "somewhere in LA". That is
      // a poor estimate and, worse, it drives the drop rule below: measured over 10 days,
      // first-sighting→crossing is a median 2,329s eastbound against a 330s deadline, so
      // 95% of trains would breach it. Only reached now when we have no berth for the
      // train, which is precisely when we genuinely don't know where it is.
      const projected = later ? null : this._projectCrossing(t, now);
      // "TD has seen this train today" — an existence check, so it reads the map directly
      // rather than through the leg-scoped sighting above. A live berth position counts too:
      // that is a position on our own approach chain, which is strictly stronger evidence
      // than a sighting anywhere in the area. Identical to `!!tdSighting` for every
      // single-traversal train, since a berth step also writes the first-sighting map.
      const sightedToday = !!seenAt || !!projected;
      const leadMs = this._getAreaEntryLeadMs(t.direction);
      const projectedFromSighting = projected ? projected.ts
        : (tdSighting ? tdSighting.getTime() + leadMs : null);

      // A train that has made its clear step has passed the road, but the BARRIER is not up
      // until openLagSecs after that — so while that moment is still ahead, this train is
      // the reason the barrier is down and it must stay in the list. Dropping it here does
      // not merely lose a row: a closure period is built FROM these trains, so the period
      // disappears and the app reports the crossing clear with the barrier still lowered.
      //
      // Found 2026-10-25 replaying 3S93 over 2026-10-24. Eastbound the transit table has no
      // row from the clear-step berth to the crossing — there is nothing left to project —
      // so `projected` goes null the instant the train crosses, the deadline falls back to
      // the stale first-sighting, and the drop fires at the crossing itself: barrier-down
      // period ended 07:21:35 for a train that crossed at 07:21:50 and whose barrier did not
      // rise until ~07:22:30. Pre-existing and not specific to legs — it is the same for
      // every CIF-only train, which is freight and non-stopping passenger.
      //
      // Bounded by construction: openLagSecs is 40s east / 18s west, and the clear step
      // itself expires on CLEAR_STEP_TTL_MS, so this can only ever hold a train for its own
      // measured barrier-up lag.
      const barrierUpAt = later ? null : this._barrierUpAt(t, now);
      const barrierStillDown = barrierUpAt !== null && now.getTime() < barrierUpAt;
      // BERTH-FIRST (Yapton ticket 25, part 4): a timetable entry the berths have not seen, on a crossing with groups, is
      // kept until ITS OWN time (Darwin's board, else the measured crossing point: engine.js), not its booked one: a late
      // train with a board time stays listed. null elsewhere: the booked time, as before.
      const ownCross = !bfx && !tdSighting && !projected && this.bf && this.bf.forecastCross ? this.bf.forecastCross(t, now.getTime()) : null;
      const dropRef = ownCross != null ? ownCross : estTime.getTime();

      // Drop trains that have clearly gone:
      //  - Still holding the barrier down: never dropped, see above.
      //  - Sighted (confirmed live): keep until SIGHTING_DROP_GRACE_MS past the
      //    *projected* crossing, so a late-runner is never removed mid-approach.
      //  - Un-sighted: drop once the *scheduled* crossing is SCHEDULE_PAST_GRACE_MS
      //    stale (already ran, or a no-show). This preserves the old behaviour.
      if (barrierStillDown || bfx) {
        // keep (BERTH-FIRST (3): the berths have this train, whatever its booked time says)
      } else if (tdSighting || projected) {
        if (now.getTime() > projectedFromSighting + SIGHTING_DROP_GRACE_MS) continue;
      } else if (dropRef < now.getTime() - SCHEDULE_PAST_GRACE_MS) {
        continue;
      }

      // 1. UID match (canonical, both sides expose CIF train UID)
      if (t.uid && ldbByUid.has(t.uid)) continue;

      // 2. Headcode + time match (fallback when UID missing on either side)
      let covered = false;
      if (t.headcode && ldbByHeadcode.has(t.headcode)) {
        for (const m of ldbByHeadcode.get(t.headcode)) {
          if (Math.abs(m.bestTime.getTime() - estTime.getTime()) <= 300000) {
            covered = true;
            break;
          }
        }
      }
      if (covered) continue;

      // 3. Last-resort direction+time match (loose, for headcode-less services)
      if (!t.headcode) {
        const looseHit = merged.some(m =>
          m.direction === t.direction &&
          Math.abs(m.bestTime.getTime() - estTime.getTime()) <= 180000
        );
        if (looseHit) continue;
      }

      // Late-minute drop: within TD_LOCK_LEAD_MS of the scheduled crossing,
      // require a TD sighting to keep the prediction. On-time trains enter
      // our LA berths ~60–90s before crossing, so a missing sighting at T−60s
      // is strong evidence the train isn't running (typical Q-path no-show).
      // We re-add automatically on the next recompute if TD eventually sights
      // the headcode (the recordTdSighting hook triggers _recompute).
      // NOTE: this drop only fires for genuinely-absent (un-sighted) trains —
      // the sighted late-running path below is left intact.
      // Existence, not timing — so `sightedToday`, which a later leg shares with its
      // outward run. Reading the leg-scoped sighting here would call the return leg of a
      // train we have watched all morning a no-show.
      if (!sightedToday && !bfx && (dropRef - now.getTime()) < TD_LOCK_LEAD_MS) {
        continue;
      }

      // bestTime: normally the scheduled crossing. But once the scheduled time
      // has effectively passed (or we're inside the T−60s window) AND TD has
      // sighted the train, the schedule time is stale — a late-runner would
      // show an expired/disappearing prediction. Project from the sighting
      // instead and mark it low-confidence.
      let bestTime = estTime;
      let fromBerths = false;
      let confidence = t.trainType === 'freight' ? 'low' : 'medium';
      let etaText = 'Timetabled';
      if (projected) {
        // We can see the train. A measured position beats the timetable outright, so use
        // it whether or not the scheduled time has passed.
        bestTime = new Date(projected.ts);
        confidence = 'medium';
        etaText = 'Live (berth)';
      } else if (bfx && bfx.expectedMs) {
        // BERTH-FIRST (3): no position on this crossing's own chain yet, but the berths have it
        // further out: time it from there, not from a booked time it may be long past.
        bestTime = new Date(bfx.expectedMs);
        fromBerths = true;
        confidence = 'medium';
        etaText = 'Live (berths)';
      } else if (tdSighting && (estTime.getTime() - now.getTime()) < TD_LOCK_LEAD_MS) {
        bestTime = new Date(projectedFromSighting);
        confidence = 'low';
        etaText = 'Live (TD)';
      }

      // Never emit a crossing time in the past — a real approaching train must
      // not show an expired prediction or fall off the list.
      const floorMs = now.getTime() + BEST_TIME_EPSILON_MS;
      const bestTimeFloored = bestTime.getTime() < floorMs;
      if (bestTimeFloored) bestTime = new Date(floorMs);

      // A runs-as-required path with a measured run rate of ZERO, never sighted today, is a
      // timetable entry for a train that does not run. Dropped outright rather than held,
      // because a phantom in the list also bridges merges: on 2026-08-03 the 06:41 group was
      // [1H13, 1N14, 6O40] and the phantom 6O40 sat between two real trains. Requires BOTH
      // conditions — a sighting overrides the rate (a train TD can see is running whatever
      // its history says), and a null rate means no data, not zero.
      if (t.runsAsRequired && t.recentRunRate === 0 && !sightedToday && !bfx) continue;

      const row = {
        origin: t.origin,
        destination: t.destination,
        operator: t.operator,
        direction: t.direction,
        bestTime,
        scheduledTime: estTime,
        headcode: t.headcode,
        uid: t.uid,
        trainType: t.trainType,
        delayMins: 0,
        isUncertain: true,
        etaText,
        source: 'cif',
        callsAtStation: t.callsAtStation,
        callsAtApproach: t.callsAtApproach,
        confidence,
        runsAsRequired: !!t.runsAsRequired,
        recentRunRate: typeof t.recentRunRate === 'number' ? t.recentRunRate : null,
        recentRunSeen: t.recentRunSeen || 0,
        recentRunApplicable: t.recentRunApplicable || 0,
        tdSeen: sightedToday || !!bfx,
        tdSeenAt: tdSighting ? tdSighting.toISOString() : null,
        dedupKey: `cif|${t.uid || t.headcode || ''}|${t.estimatedCrossingMins}${t.serviceDate ? `|${t.serviceDate}` : ''}`,
        ...(bfx ? { bfId: bfx.id } : {}),
        // bestTime moves on with the clock ("not before now + X", worked out again every pass): floored above, or off a
        // berth estimate whose train has outstayed its typical time in the berth ("now + the rest of the route"). Its
        // close and open are served as minimums (closeMin / openMin) so the page slides them itself.
        ...(bestTimeFloored || (fromBerths && bfx.overdue) || (projected && projected.overdue) ? { bestTimeMin: true } : {})
      };
      // BERTH-FIRST (Yapton ticket 25): the timetable entry itself, for a forecast's group and times (engine.js
      // _forecastRow). Not enumerable: no copy, log or API output of the row changes.
      Object.defineProperty(row, 'entry', { value: t, enumerable: false });
      // No place or steps of its own. `unseen` is engine.js _countsDown's mark too, for today's trains not under way yet; those may
      // still be timed by a place under their number (it is theirs, not yet linked), so _projectBerth goes by `laterDay`.
      if (later) for (const k of ['unseen', 'laterDay']) Object.defineProperty(row, k, { value: true, enumerable: false });
      merged.push(row);
    }

    // Keep a last-known record of everything the sources reported, for the feedback
    // picker to fall back on once a train has left the board.
    this._rememberTrains(merged, now.getTime());

    // BERTH-FIRST (3): only trains the berths have, plus those no timetable or board has.
    if (this.bf) {
      const kept = this.bf.select(merged, now);
      merged.length = 0;
      merged.push(...kept);
      this._bfMerged = merged;
    }

    merged.sort((a, b) => a.bestTime - b.bestTime);
    return merged;
  }

  // Convert schedule minutes-since-midnight to Date for today (Europe/London wall-clock)
  // BERTH-FIRST (4): from the date the timetable entry was parsed for (entry.serviceDate, stamped by engine.js
  // when the timetable is loaded), not today. The original counts from today, so after midnight every train of
  // yesterday's timetable still to cross (minutes >= 1440) is placed 24 h late until the 04:00 reload: it drops
  // off the forecast and its berths can no longer link it (Yapton 18 Nov 00:12, 2S97: timed only from BH72,
  // the barrier down 82 s with the page clear). An entry without a date keeps the original behaviour.
  _scheduleTimeToDate(mins, entry) {
    if (!entry || !entry.serviceDate) return londonMinsToDate(mins, null);
    // An entry's own date and minutes always give the same moment, and every pass asks it of the whole timetable.
    const had = this._bookedAt.get(entry);
    if (had && had.mins === mins && had.day === entry.serviceDate) return had.ms === null ? null : new Date(had.ms);
    const at = londonMinsToDate(mins, entry.serviceDate);
    this._bookedAt.set(entry, { mins, day: entry.serviceDate, ms: at ? at.getTime() : null });
    return at;
  }

  // Nominal "entered TD area LA → crossing" transit for a direction, in ms.
  // Config: timing.areaEntryLeadSecs (per-direction object or single number);
  // falls back to DEFAULT_AREA_ENTRY_LEAD_SECS. Used to project a late-running
  // train's crossing from its TD sighting (see _mergeTrains).
  _getAreaEntryLeadMs(direction) {
    const cfg = this.timing && this.timing.areaEntryLeadSecs;
    let secs;
    if (cfg && typeof cfg === 'object') secs = cfg[direction];
    else if (typeof cfg === 'number') secs = cfg;
    if (typeof secs !== 'number') {
      secs = DEFAULT_AREA_ENTRY_LEAD_SECS[direction];
      if (typeof secs !== 'number') secs = 120;
    }
    return secs * 1000;
  }

  // Does this train CALL at the crossing station?
  //  - LDB source ⇒ yes. Boards list calling services only.
  //  - CIF source ⇒ read it from the schedule's calling pattern (`callsAtStation`,
  //    set by schedule-parser). Previously every CIF entry was treated as
  //    non-stopping, which silently mislabelled any passenger service beyond the
  //    ~2 h LDB window. `null` (unknowable) keeps the old conservative answer.
  _isStopping(t) {
    // BERTH-FIRST (3): the berth-first engine found this train running through the crossing's station (design
    // §5.5), so it is not stopping whatever its booking or the board says.
    if (this.bf && t.runThroughStation) return false;
    if (typeof t.source === 'string' && t.source.startsWith('ldb')) return true;
    return t.callsAtStation === true;
  }


  // Does this train also call at the station inside the approach berth (Southwick)?
  // Read from the CIF schedule, which covers the whole day, then applied to LDB-sourced
  // trains too by UID (headcode as fallback) — LDB only tells us about THIS station's
  // board, so it cannot answer this on its own. Returns true/false/null(unknown).
  _callsAtApproachStop(t) {
    if (t.callsAtApproach != null) return t.callsAtApproach;
    for (const s of this.scheduleTrains) {
      if (s.callsAtApproach == null) continue;
      if (t.uid && s.uid && t.uid === s.uid) return s.callsAtApproach;
    }
    // Headcode is the fallback, and headcodes are reused through the day: take the entry nearest
    // this train's time, within TIMETABLE_DIRECTION_WINDOW_MS, as timetableDirection does. Until
    // 2026-11-12 this took the FIRST entry with the headcode, whenever it ran, so a train could
    // borrow another run's calling pattern — and with it the wrong eastbound class.
    if (t.headcode) {
      const ref = t.scheduledTime || t.bestTime;
      const atMs = ref instanceof Date ? ref.getTime() : (ref ? Date.parse(ref) : NaN);
      const cands = this.scheduleTrains.filter(s => s.callsAtApproach != null && s.headcode === t.headcode);
      let best = null, bestD = Infinity;
      for (const s of cands) {
        const est = this._scheduleTimeToDate(s.estimatedCrossingMins, s);
        const d = est && Number.isFinite(atMs) ? Math.abs(est.getTime() - atMs) : (cands.length === 1 ? 0 : Infinity);
        if (d < bestD) { bestD = d; best = s; }
      }
      if (best && bestD <= TIMETABLE_DIRECTION_WINDOW_MS) return best.callsAtApproach;
    }
    return null;
  }

  // Class rule 'approachStop' (td.<dir>.classRule), for a direction whose approach berth
  // contains a station. Portslade eastbound: approach berth 0006 contains Southwick, so a
  // service calling there occupies 0006 ~3x longer, and the same strike means a very
  // different time-to-crossing. See closeTrigger._comment.
  //   freight       6xxx/7xxx — ~100s slower than fast passenger at every berth
  //   ecs           5xxx
  //   stoppingLocal calls Portslade AND Southwick   (1N/1S/2Y Brighton services)
  //   stopping      calls Portslade, NOT Southwick  (1H Victoria semi-fasts)
  //   fast          calls neither
  // An unknown Southwick answer falls to 'stoppingLocal', whose 0006 anchor is the
  // one number with field calibration behind it.
  _approachStopClass(t) {
    if (t.trainType === 'freight') return 'freight';
    if (t.trainType === 'ecs') return 'ecs';
    if (!this._isStopping(t)) return 'fast';
    return this._callsAtApproachStop(t) === false ? 'stopping' : 'stoppingLocal';
  }

  // The train's class, for BOTH directions — the single definition of the discriminator the
  // prediction actually uses. Which rule a direction uses is its td.<dir>.classRule:
  //   'approachStop' — five classes, splitting stopping trains on whether they also call at
  //                    the station inside the approach berth (_approachStopClass). Portslade
  //                    east, because Southwick sits inside 0006.
  //   'stopping'     — four classes: freight and ecs first, exactly as 'approachStop' asks
  //                    them, then whether the train calls at the crossing station. Portslade
  //                    west, and the default when classRule is absent. Until 2026-11-12 this
  //                    asked "stopping?" first, so a freight booked to stop was timed as a
  //                    stopping passenger train — the opposite order to the other rule. Inert at
  //                    Portslade when changed: no freight or ecs schedule in the CIF calls there.
  //
  // This used to be inlined in _transit while _closeAnchor called the east rule directly — two
  // copies that could drift, and nothing outside could ask "which class did you use?". It is
  // now also surfaced on the B1 live feed so a barrier observation is recorded against the
  // class the predictor picked, rather than one re-derived afterwards by an analyst.
  // `forceClass` is the introspection path, used by getTriggers to ask "what would this rule
  // be FOR class X" without a real train to classify. Explicit, because the alternative was
  // a stub object shaped to fall through the heuristics into the class you wanted — which
  // silently resolved every eastbound class to `fast` when first written, and would have
  // put four of the five map markers in the wrong place.
  _classOf(t) {
    if (t.forceClass) return t.forceClass;
    if (this._offBoard(t)) return 'fast';
    const rule = (this._tdFor(t.direction) || {}).classRule;
    if (rule === 'approachStop') return this._approachStopClass(t);
    if (t.trainType === 'freight') return 'freight';
    if (t.trainType === 'ecs') return 'ecs';
    return this._isStopping(t) ? 'stopping' : 'fast';
  }

  // The single approach berth for a direction (td.<dir>.approach.from). Used by the
  // westbound rule and by legacy flat east configs; strikes are always keyed by berth.
  _approachBerth(direction) {
    const cfg = this._tdFor(direction);
    return cfg && cfg.approach ? cfg.approach.from : undefined;
  }

  // Measured transit for this train's class between two berths, or null when we have no
  // sample. `XING` is a valid destination (the road crossing / clear step).
  _transit(t, from, to) {
    const byDir = this.transits[t.direction];
    if (!byDir) return null;
    const cell = (byDir[this._classOf(t)] || {})[`${from}>${to}`];
    return cell && typeof cell.secs === 'number' ? cell : null;
  }

  // PROJECTED arrival of a train at `berth`, from wherever TD last saw it, using measured
  // transits for its class. This is the sharpening step: every berth the train strikes
  // gives a fresher origin and a tighter spread, and the projection is replaced outright
  // by the real event once it happens.
  //
  // Returns { ts, sdSecs, projected:true, expired, from } or null when we can't project —
  // no live position, no transit sample, or the train is already past `berth`.
  //
  // `expired` is the difference between a projection and a strike, and it is why the close
  // countdown used to walk through zero with no trigger behind it (register #14). A recorded
  // strike is monotone: it happened, and nothing can falsify it. A projection has a shelf
  // life — the instant `now` passes it with no strike, the train has falsified it BY NOT
  // ARRIVING, and continuing to serve it means serving a time in the past. Measured on the
  // 0008 dwell: median 71s, sd 14, so a train still there at 180s is 7.8 sd out. It is not
  // running late, it is STOPPED, and there is nothing in the data that says when it will
  // move. Callers must not fabricate one — see _closeTimeInfo / _periodEndInfo, which
  // switch to the class's own lower bound and say so.
  //
  // `ts` is left UNTOUCHED when expired, deliberately: _mergeTrains drives the
  // late-runner drop rule off it (projected + SIGHTING_DROP_GRACE_MS), and that grace is
  // what stops a held closure lasting forever. Flooring ts here would extend it.
  _projectBerth(t, berth, now) {
    // BERTH-FIRST (5): the train's group's timings, where the crossing has them and they cover where it is.
    if (this.bf && this.bf.project) {
      const id = t.bfId != null ? t.bfId : (this.bf.entry ? (this.bf.entry(t, now) || {}).id : undefined);
      const p = id != null ? this.bf.project(id, berth, now.getTime()) : null;
      if (p) return p;
    }
    if (!t.headcode || t.laterDay) return null;   // laterDay (_mergeTrains): any place under its number is today's train's
    const live = this.liveTrains.get(t.headcode);
    if (!live || !live.berth || !live.lastSeen) return null;
    if (now.getTime() - live.lastSeen > this._getLiveTtlMs()) return null;
    if (live.berth === berth) return null;              // already there; caller wants the real strike
    const cell = this._transit(t, live.berth, berth);
    if (!cell) return null;
    const ts = live.lastSeen + cell.secs * 1000;
    return { ts, sdSecs: cell.sdSecs, projected: true, expired: ts < now.getTime(), from: live.berth };
  }

  // The strike a prediction should use for `berth`: the real one if it has happened,
  // otherwise a projection from the train's current position. Callers that gate a STATE
  // (rather than display a prediction) must use _freshStrike directly — a projection is
  // an estimate, never confirmation.
  _strikeOrProjection(t, berth, now) {
    return this._freshStrike(t, now, berth) || this._projectBerth(t, berth, now);
  }

  // Step 2 (2026-10-26) — a QUEUED train timed off its own median.
  //
  // The berth timings are measured mostly on clear runs, and a train that struck its berth with
  // another just ahead does not run like one: east stopping 0008>XING is +73s with the leader
  // one berth ahead and +41s at two (backtest-transits 6a). Until now the only true thing we
  // said about it was a lower bound — "Train held". The table now carries the same rows
  // measured on queued trains alone (portslade.queued, derive-transits), so the train gets a
  // countdown from its own median instead. Backtest 6b, east, from the anchor, N=2: MAE 39.2s,
  // 17.8% more than 30s early — against 34.8s / 21.0% for clear trains on their clear median.
  //
  // Read from the train's FRESHEST chain strike short of the protecting berth, using how far
  // ahead the nearest train was AT that strike (recordTdCloseStrike) — what the cells were built
  // on, and something the engine can know at the time. Returns
  //   { cross, close, berth, ahead, sdSecs, lead }   (ms epoch for cross/close)
  // or null when it does not apply: no queued table, exempt class, not queued at that strike,
  // no cell, or the protecting berth has struck (the close is under way; queuedBound has a
  // physical answer for that). `close` is cross minus the class's lead, the lead the anchor
  // rule already implies for a typical train (transit[anchor>XING] − offsetSecs: 134-146s east,
  // crossingLeadSecs 92s west).
  _queuedEstimate(t, now) {
    const table = this.transits && this.transits.queued;
    if (!table || !t || !t.headcode || !t.direction) return null;
    if (this._queueExemptClass(t)) return null;
    const spec = this._closeAnchor(t);
    if (!spec || typeof spec.offsetSecs !== 'number') return null;
    const cfg = this._tdFor(t.direction);
    // Opt-in per direction (td.<dir>.queuedEstimate). The trade is not the same both ways:
    // backtest section 7 has east queued countdowns as often early as east clear ones, but
    // west ones four times as often as west clear ones, for a 12% cut. See the config comment.
    if (!cfg || cfg.queuedEstimate !== true) return null;
    const chain = cfg.approachChain;
    if (!Array.isArray(chain)) return null;
    const prot = cfg.clear && cfg.clear.from;
    if (prot && this._freshStrike(t, now, prot)) return null;
    let best = null;
    for (const b of chain) {
      if (b === prot) continue;
      const s = this._freshStrike(t, now, b);
      if (s && (!best || s.ts > best.ts)) best = s;
    }
    if (!best || typeof best.ahead !== 'number') return null;
    // Within BOTH limits: the table's (what its cells mean) and the config's (what the
    // crossing calls a queue). Either missing means that side imposes none.
    const tableMax = table.maxAhead && typeof table.maxAhead[t.direction] === 'number' ? table.maxAhead[t.direction] : Infinity;
    if (best.ahead > Math.min(tableMax, this._queueMaxAhead(t.direction))) return null;
    const cell = ((table[t.direction] || {})[this._classOf(t)] || {})[`${best.berth}>XING`];
    if (!cell || typeof cell.secs !== 'number') return null;
    const base = this._transit(t, spec.berth, 'XING');
    if (!base) return null;
    const lead = base.secs - spec.offsetSecs;
    const cross = best.ts + cell.secs * 1000;
    return { cross, close: cross - lead * 1000, berth: best.berth, ahead: best.ahead, sdSecs: cell.sdSecs, lead };
  }

  // Projected crossing (the clear step) for every reader that wants one: _openPred, the period
  // end (_trainEndInfo) and the late-runner drop rule (_mergeTrains). The clear-run projection,
  // unless the train is queued and its own median puts the crossing LATER — so the open moves
  // with the close (a later close against a clear-run open is an inverted closure), and a
  // queued train is not dropped from the list for standing where queued trains stand.
  // Max, never min: this can only ever defer.
  _projectCrossing(t, now) {
    const proj = this._projectBerth(t, 'XING', now);
    const q = this._queuedEstimate(t, now);
    if (!q || (proj && proj.ts >= q.cross)) return proj;
    return { ts: q.cross, sdSecs: q.sdSecs, projected: true, expired: q.cross < now.getTime(),
             from: q.berth, queued: true };
  }

  // The berth this train's close is anchored to — its class anchor where configured,
  // otherwise the direction's single approach berth.
  _anchorBerthFor(t) {
    const a = this._closeAnchor(t);
    return a ? a.berth : this._approachBerth(t.direction);
  }

  // The train's group at a crossing with groups (berth-first/groups.js via the engine), or null: then everything reads
  // the crossing's own settings, exactly as before groups existed.
  _groupFor(t) {
    if (!this.bf || !this.bf.group || !t || t.bfId == null) return null;
    if (this._offBoard(t)) return null;
    return this.bf.group(t.bfId);
  }

  // BERTH-FIRST (Portslade, 22 Dec 2026): a passenger train on the berths that the timetable has calling here and the live
  // departure board does not list. The board lists every train that will call, so this one runs through: timed as the
  // crossing's 'fast' class, not as its stopping group. Only while the board can say so: it has answered within
  // BOARD_FRESH_MS (a failed poll leaves the old list, without the trains that have come onto it since), it is not
  // empty, and, when full (BOARD_ROWS), its last train is due after this one. Never at a crossing without a board.
  _offBoard(t) {
    if (!t || t.bfId == null || t.source !== 'cif' || t.trainType !== 'passenger' || !this.ldbTrains || !this.ldbTrains.length) return false;
    if (this.ldbAt == null || Date.now() - this.ldbAt > BOARD_FRESH_MS) return false;
    const full = this.ldbTrains.length + (this.ldbCancelledCount || 0) >= BOARD_ROWS;
    return !full || !t.bestTime || t.bestTime.getTime() <= this.ldbReachesMs;
  }

  // Is this train at its trigger berth or past it on the approach chain, by its last known place?
  _atOrPastAnchor(t, now) {
    const cfg = this._tdFor(t.direction), chain = (cfg && cfg.approachChain) || [];
    const i = this._chainIndex(t, CLOSE_STRIKE_TTL_MS, now);
    return i !== null && i >= chain.indexOf(this._anchorBerthFor(t));
  }

  // The past-trigger guard (crossings with groups; Portslade, 11 Dec). A group's close is its trigger strike + offset,
  // and the offset carries the group's usual time in the trigger berth. A train that leaves the trigger berth sooner than
  // usual was being timed as if it were still standing there: four eastbound trains went through Southwick's berth
  // (0006) in 46-48 s against their groups' 113 and 168 s, so the page said closed only after they had crossed, or never
  // (replay 22 Nov-1 Dec against Network Rail's barrier log). Once the train has entered a berth past its trigger, its
  // close is no later than the group's measured time from entering that berth to the barrier coming down (timings.after,
  // written from the data by tools/write-logic.js), the newest such berth deciding. It only ever brings a close forward;
  // a projected strike (the trigger not reached yet) and a held bound are left alone.
  _pastTriggerCap(t, struck, info) {
    if (!struck || struck.projected || info.held || !this.bf || !this.bf.stepsSince || t.bfId == null) return info;
    const g = this._groupFor(t), after = g && g.timings && g.timings.down && g.timings.down.after;
    if (!after || !after.size) return info;
    let cap = null;
    for (const [key, ms] of this.bf.stepsSince(t.bfId, struck.ts) || []) { const s = after.get(key); if (s != null) cap = ms + s * 1000; }
    if (cap == null || cap >= info.at.getTime()) return info;
    return { ...info, at: new Date(cap), pastTrigger: true };
  }

  // The close-anchor spec { berth, offsetSecs } for a train, or null when the crossing
  // isn't using per-class anchors (legacy single-berth config).
  _closeAnchor(t) {
    // A crossing with groups (ticket 11): the trigger and offset of the train's barrier-down group (or its type's),
    // read again at every berth step as its group firms up (berth-first/groups.js).
    const g = this._groupFor(t);
    if (g && g.close) return { berth: g.close.berth, offsetSecs: g.close.offsetSecs, group: true };
    const ct = this.timing && this.timing.closeTrigger && this.timing.closeTrigger[t.direction];
    if (!ct || !ct.classes) return null;
    // _classOf, not `east ? <east rule> : null`. A no-op today — west has no `classes` block,
    // so the guard above returns first and the old expression's `null` was never reached. But
    // it means adding west per-class anchors (register #12) works instead of being silently
    // ignored, which the hard-coded null would have caused.
    const spec = ct.classes[this._classOf(t)];
    if (!spec || !spec.berth) return null;

    // An explicit offsetSecs wins (east is calibrated per class from barrier observations).
    if (typeof spec.offsetSecs === 'number') return spec;

    // Otherwise DERIVE it: offset = transit[berth>XING] - crossingLeadSecs. Two reasons to
    // compute this rather than store the arithmetic's result. The transit table is regenerated
    // from TD data (scripts/derive-transits.js), so a hand-copied constant would silently drift
    // away from the measurement it came from. And it collapses one calibrated number
    // (crossingLeadSecs, the observed barrier lead before the crossing) plus a measured table
    // into every class, instead of four magic numbers that have to be recomputed by hand
    // whenever either input moves.
    if (typeof ct.crossingLeadSecs !== 'number') return null;
    const cell = this._transit(t, spec.berth, 'XING');
    if (!cell) return null;                              // no sample for this class+berth
    return { berth: spec.berth, offsetSecs: Math.round(cell.secs - ct.crossingLeadSecs),
             derived: true, transitSecs: cell.secs, transitSd: cell.sdSecs };
  }

  // Has TD seen this headcode AT ALL today? Deliberately not TTL-gated and not direction-
  // matched: the question is "does this train exist in the real world", not "where is it
  // now". tdSeenToday is seeded from the day's TD log at boot (seedSightings), so a restart
  // does not make every train look unsighted. Either map counts — they are fed by the same
  // TD events but written by different hooks, and a train with a known BERTH has
  // self-evidently been seen.
  //
  // A remembered position counts only while it is inside the horizon the map is pruned at.
  // The map is pruned when something is written to it, so overnight, when nothing steps, a
  // position from before the 03:00 reset can outlive tdSeenToday by hours; whether it did
  // depended on unrelated traffic. Until 2026-11-20 every signaller's cancel was such a write
  // (CLAUDE.md item 0b). Once cancels stopped writing, 3 Sep 2026 showed it: 1H72 last stepped
  // at 00:47 UTC, nothing wrote until 02:20, and its board entry for 02:31 counted as sighted,
  // so the page showed BARRIERS DOWN for 2.5 min with no train. Checked here against the same
  // horizon, the answer no longer depends on what else happened to arrive.
  _everSighted(t, now = new Date()) {
    if (t && t.unseen) return false;   // not under way yet (engine.js _countsDown): another train of its number made any there is
    if (!t.headcode) return false;
    if (this._seenToday(t.headcode, t.scheduledTime || t.bestTime)) return true;
    const live = this.liveTrains.get(t.headcode);
    return !!live && now.getTime() - live.lastSeen <= this._liveHorizonMs();
  }

  // The train's fresh, direction-matched strike at `berth` (or null). A strike matches
  // only if its recorded direction equals the train's and it is within the TTL. With no
  // berth given, falls back to the legacy per-headcode key (crossings without a chain).
  _freshStrike(t, now, berth) {
    if (t && t.unseen) return null;   // not under way yet (engine.js _countsDown): another train of its number made any there is
    if (!t.headcode) return null;
    // BERTH-FIRST: a tracked train's own strike first; another tracked train's, filed under the same headcode, only
    // if that train was lost before it crossed (_mayBorrow). 19 Nov 08:46: a stale 1H15 label stepping in behind the
    // real 1H15 read its 0008 strike, closed 08:42:46, joined 1N09's closure and held BARRIERS DOWN until 1N09 had
    // gone. Without the adapter, or for a strike whose maker is not known, the headcode rule as before.
    const tracked = this.bf && t.bfId != null && berth;
    if (tracked) {
      const own = this.closeStrikeByEntry.get(`${t.bfId}|${berth}`);
      if (own && own.direction === t.direction && (now.getTime() - own.ts) <= CLOSE_STRIKE_TTL_MS) return own;
    }
    const key = berth ? this._strikeKey(t.headcode, berth) : t.headcode;
    const struck = this.closeStrikeSeen.get(key);
    if (struck && struck.direction === t.direction &&
        (now.getTime() - struck.ts) <= CLOSE_STRIKE_TTL_MS) {
      if (tracked && struck.bfId != null && struck.bfId !== t.bfId && !this._mayBorrow(struck.bfId, t, struck)) return null;
      return struck;
    }
    return null;
  }

  // PREDICTED close time (display / countdown target) for a single train. Strike-based
  // once the class's anchor berth has struck (or is projected from the train's position);
  // otherwise a lead off bestTime. Gated on timing.closeTrigger — absent ⇒ the legacy
  // bestTime − closeBefore. One rule for every direction, configured per direction: see the
  // note at the end of _closeTimeInfo.
  //
  // Thin wrapper over _closeTimeInfo, which carries the `held` flag alongside the time.
  // Kept because several callers only want the Date, and re-deriving `held` at each of
  // them would be the same predicate written four times.
  _computeCloseTime(t, now) {
    return this._closeTimeInfo(t, now).at;
  }

  // { at: Date, held: bool }. `held` means the anchor strike has NOT happened and the
  // projection of it has expired, so `at` is a LOWER BOUND (now + the class's own offset),
  // not a prediction — the client renders it as "held" rather than counting it down.
  _closeTimeInfo(t, now) {
    const ct = this.timing && this.timing.closeTrigger;
    const cbFallback = () => ({ at: new Date(t.bestTime.getTime() - this._getCloseBefore(t.direction) * 60000), held: false });
    if (!ct) return cbFallback();

    const stopping = this._isStopping(t);
    const dirCfg = this._tdFor(t.direction);

    // Apply a class offset to its anchor. Three cases, and the third is register #14:
    //   real strike       -> strike + offset. Known to the second, monotone, not held.
    //   live projection   -> projected strike + offset. A genuine prediction; it sharpens
    //                        on every berth step and is replaced by the real strike.
    //   EXPIRED projection-> the train should have struck by now and hasn't, so we no longer
    //                        know when it will. Serve the only remaining true statement —
    //                        the close cannot come sooner than `offset` after a strike, and
    //                        the strike has not happened — and flag it as a bound.
    // The third case joins continuously to the first: holding at now+offset means that when
    // the strike finally lands, strike+offset is where the countdown already was.
    // floorSecs: the close comes no sooner than this after the strike (the guard; absent = the strike itself). NO_FLOOR
    // (a group's own offset, Yapton ticket 07): strike + offset as set, before the strike if the offset is negative;
    // but a held train's bound (base = now) is still never stamped in the past.
    const anchored = (struck, offsetSecs, floorSecs) => {
      const held = !!(struck && struck.expired);
      const base = held ? now.getTime() : struck.ts;
      const floorMs = floorSecs === NO_FLOOR ? (held ? 0 : -Infinity) : (floorSecs || 0) * 1000;
      const out = {
        at: new Date(Math.max(base + offsetSecs * 1000, base + floorMs)),
        held
      };
      if (held) out.heldReason = 'unstruck';
      // BERTH-FIRST (5): projected from a berth the train has stayed in longer than usual: "now + the rest", a minimum.
      if (!held && struck && struck.overdue) out.slides = true;
      return out;
    };

    // Final guard on every UNSTRUCK fall-back path below, and the last hole in #14.
    // `anchored` above only fires when we can still project; once the position is older
    // than the live TTL _projectBerth returns null rather than an expired projection, so
    // the code dropped to the timetable lead — and for a train held long enough, that lead
    // is already in the past, which is the "Soon with no trigger" symptom all over again
    // (reproduced at a 300s dwell). But we have not actually lost the train: the CLOSED
    // gate can still place it short of its anchor for a full 20 minutes. Whenever it can,
    // the same bound holds — no strike means no close for at least the class's own offset.
    const boundIfUpstream = (info) => {
      if (info.held) return info;
      const spec = this._closeAnchor(t);
      if (!spec || typeof spec.offsetSecs !== 'number') return info;
      if (this._freshStrike(t, now, spec.berth)) return info;
      if (!this._upstreamOfAnchor(t, now)) return info;   // can't place it ⇒ no claim to make
      const floor = now.getTime() + spec.offsetSecs * 1000;
      return info.at.getTime() >= floor
        ? info
        : { at: new Date(floor), held: true, heldReason: heldReasons(info, 'upstream') };
    };

    // Step 2 (2026-10-26): a train that was QUEUED at its freshest strike gets a countdown from
    // its own queued median (_queuedEstimate) instead of a hold — Rich, 2026-10-05: fix the
    // timing, not the label. Null when it does not apply, and the caller carries on as before:
    //   - not queued at that strike, no cell, or the estimate has already run out (a train past
    //     its own queued median is as unknown as any other: the existing rules hold it);
    //   - the train in front reopens later than the estimate — then IT decides the close, and
    //     that is the existing queued hold, floored on its open.
    // A held bound already stronger than the estimate wins, and the existing rules decide (so
    // the reasons logged are theirs): "not before X" from a strike that has not happened is a
    // physical fact, and the estimate cannot overrule it.
    // Otherwise max() with the anchor rule's own answer, so this can only ever defer the close.
    // The BARRIERS DOWN gate is untouched: this moves the countdown, never the CLOSED state.
    // When the train ahead lets the barrier up (ms), or 0 = no floor: it is not known, or it is known only as a raw
    // timetable entry and the berths cannot time it. Its booked time is not used: the berths have it, so that would be
    // a guess (it can be another run, hours away), and it used to throw (live-crossings ticket 14).
    const openOf = (ahead) => {
      const blocker = this._trainByHeadcode(ahead.headcode, t);
      const open = blocker ? this._openPred(blocker, now) : null;
      return open ? open.getTime() : 0;
    };
    const withQueuedEstimate = (info, ahead) => {
      const q = this._queuedEstimate(t, now);
      if (!q || q.close < now.getTime()) return null;
      const floor = ahead ? openOf(ahead) : 0;
      if (floor > q.close) return null;
      if (info.held) return info.at.getTime() >= q.close ? null : { at: new Date(q.close), held: false };
      return { at: new Date(Math.max(q.close, info.at.getTime())), held: false };
    };

    // Register #20 — a train queued behind another cannot be timed off its own berth
    // history, because the berth timings are measured on trains with a clear run and it
    // is not on one (0008 -> crossing, class `stopping`: 188s clear n=2759, 265s queued
    // n=462). We also cannot substitute a better number: the close is the signaller's
    // decision, and they have not made it — they are waiting for the road to clear. So the
    // only true statement left is a LOWER BOUND, which is what `held` already means
    // everywhere else in this function. Floored at `now` so the bound is never stamped in
    // the past, and never earlier than the anchor rule's own answer, so it cannot pull a
    // close EARLIER than the shipped behaviour — this can only ever defer.
    // Step 2 (2026-10-26) does substitute a number where the table has measured one — the
    // queued train's own median, withQueuedEstimate above. This bound is what is left when
    // that does not apply.
    const queuedBound = (info) => {
      // Distance-limited (td.<dir>.queueMaxAhead): only a train close enough to actually slow
      // this one holds its COUNTDOWN. Measured 2026-10-05 — east stopping is +73s with the
      // leader 1 berth ahead, +41s at 2, +5s at 3 — and the unlimited test was holding a third
      // of eastbound strikes for trains that were not late. The BARRIERS DOWN gate below in
      // _confirmedCloseTime deliberately keeps the unlimited test: this changes what the
      // countdown says, never when the app asserts the barrier is down.
      // A class the backtest measured no queueing penalty on is not queued, however close
      // the train ahead is (td.<dir>.queueExemptClasses). queueMaxAhead bounded the distance
      // but never the class, so the rule went on holding east stoppingLocal — measured at
      // -9s / -34s, the booked Southwick stop absorbing the queue — which was 688 of the 838
      // queued holds raised over 2026-10-22..23. Tested FIRST: it is a property of this
      // train alone, so there is no reason to go looking for a leader we would then ignore.
      if (this._queueExemptClass(t)) return info;
      const maxAhead = this._queueMaxAhead(t.direction);
      const ahead = this._blockedByAhead(t, now, maxAhead) || this._crossedAheadSinceStrike(t, now, maxAhead);
      const estimated = withQueuedEstimate(info, ahead);
      if (estimated) return estimated;
      if (!ahead) return info;
      // The bound STOPS RECEDING at the protecting berth (td.<dir>.clear.from). That strike
      // is the last physical event before the road, so the close is no longer open-ended:
      // it sits on the strike itself. Deliberately NO lag added — the lag for a queued train
      // is not calibrated (one field observation, 2026-08-23, puts it at +73s) and a guessed
      // constant here would be exactly the kind of unprovenanced number the rest of this
      // config avoids. Lag 0 is therefore EARLY by design, the safe direction, and it is
      // still flagged `held` because it is a bound and not a calibrated prediction.
      // Without this the bound follows `now` past the train's own crossing and the period
      // ends up starting after it ends.
      const prot = dirCfg && dirCfg.clear && dirCfg.clear.from;
      const protStrike = prot ? this._freshStrike(t, now, prot) : null;
      if (protStrike) {
        return { at: new Date(Math.max(info.at.getTime(), protStrike.ts)), held: true,
                 heldReason: heldReasons(info, 'queued') };
      }
      // Still short of the protecting berth: the barrier cannot come DOWN for this train
      // before it has come UP for the one in front, so floor there too. Not circular — it
      // reads the blocker's open, not the grouping — and max() can only ever defer.
      // (Where the crossing's own wait between closures is measured, after-up.js applies that instead.)
      const floor = this.timing.afterBarrierUp ? 0 : openOf(ahead);
      return { at: new Date(Math.max(info.at.getTime(), now.getTime(), floor)), held: true,
               heldReason: heldReasons(info, 'queued') };
    };

    // ---- one rule for every direction, driven by its settings (2026-11-06) ---------------
    //
    // East and west used to be two different code paths. They differed in four places, none of
    // them geography — calibration history — so each is now a per-direction setting carrying
    // Portslade's old behaviour as its value, and a new crossing chooses rather than inheriting
    // whichever direction it happens to be called:
    //   1. td.<dir>.queueHold          a train queued behind another is HELD (queuedBound) after
    //                                  the strike and before it; otherwise only the queued
    //                                  countdown estimate applies (withQueuedEstimate).
    //                                  Portslade: east true, west absent (false).
    //   2. closeTrigger.<dir>.minAfterStrikeSecs   floor after the anchoring strike.
    //                                  Portslade: west 10, east absent (no floor).
    //   3. the legacy single-berth settings (freightSecs / stoppingSecs / otherSecs) are honoured
    //      in any direction that has no per-class anchor. Portslade has an anchor for every class.
    //   4. pre-strike lead (below): one predictedLeadSecs for every source, or else a board lead
    //      (predictedDepartureLeadSecs) and a timetable lead (crossingLeadSecs).
    // Proven identical at Portslade by replaying recorded days through the old and new engines.
    const c = ct[t.direction] || {};
    const queueHold = !!(dirCfg && dirCfg.queueHold === true);
    const queued = (info) => queueHold ? queuedBound(info) : (withQueuedEstimate(info, null) || info);

    // Anchored on a strike: a real one if it has happened, else projected from wherever TD has
    // the train now. Either way the SAME rule runs on it, so recalibrating offsetSecs moves the
    // projection with it — the engine is the close logic, fed an estimated input.
    //
    // minAfterStrikeSecs: an offset is positive by construction (transit[berth>XING] − lead,
    // and a berth whose offset went negative is moved to an earlier anchor in config), but it
    // can be very small — Portslade west `fast` derives +2s — and a projection carries error,
    // so the floor stops a close landing on top of, or before, the strike that anchored it.
    //
    // West at Portslade was moved onto per-class berth anchors from `departure − 45s` (register
    // #12): Darwin publishes departures to the MINUTE, so the close moved in 60s jumps and could
    // invert against the berth-projected open. Over n=771 westbound crossings the 0005 strike
    // predicts the crossing with sd 19.6s against 48.8s for the live departure. Deliberately no
    // dwell term although the west platform is inside the protecting berth: booked dwell refit
    // gave sd 61s (worse) and live dwell doubled sd — there is nothing left to remove.
    //
    // A crossing with groups: the group's own offset, as set in the logic tool (Rich's design, 2 Dec: at the trigger,
    // strike + offset), never the guard. A group's offset is measured, not derived, and can be under 10 s or negative:
    // trains that never reach their parent's trigger have one past where the barrier usually comes down (Yapton up test
    // B: BH74 - 31 s; the guard aimed them 41 s late; ticket 07). Crossings without groups keep the guard.
    const anchor = this._closeAnchor(t);
    if (anchor) {
      const struck = this._strikeOrProjection(t, anchor.berth, now);
      if (struck) {
        const info = anchored(struck, anchor.offsetSecs, anchor.group ? NO_FLOOR : c.minAfterStrikeSecs);
        return queued(anchor.group ? this._pastTriggerCap(t, struck, info) : info);
      }
    } else {
      // Legacy single-berth settings: one approach berth, class picked by type only. Projected
      // too, so a crossing on the older config shape gets the same sharpening.
      const secs = t.trainType === 'freight' ? c.freightSecs
                 : (t.trainType === 'passenger' && stopping) ? c.stoppingSecs
                 : c.otherSecs;                          // non-stopping / ECS / unknown
      if (typeof secs === 'number') {
        const struck = this._strikeOrProjection(t, this._approachBerth(t.direction), now);
        if (struck) return queued(anchored(struck, secs, c.minAfterStrikeSecs));
      }
    }

    // Pre-strike: TD cannot place the train on its anchor at all, so lead bestTime. WHICH lead
    // depends on what bestTime MEANS for this direction and source:
    //   predictedLeadSecs              one lead for every source (Portslade east: 180, measured
    //                                  ~2–3.5 min, so the countdown doesn't lurch when the
    //                                  strike lands);
    //   otherwise, departure board     predictedDepartureLeadSecs — at Portslade west bestTime is
    //                                  the DEPARTURE estimate, the crossing is dep+46s measured
    //                                  and the close crossing−92s, so lead 46;
    //   otherwise, timetable           crossingLeadSecs — bestTime is an interpolated CROSSING
    //                                  time, so lead by the full 92. Subtracting a departure lead
    //                                  from a crossing time would anchor to the wrong event.
    //   none of these                  the legacy closeBefore minutes (cbFallback).
    // Dropping an unplaceable west train straight to closeBefore was a silent regression once
    // (its close 105s earlier, re-merging periods the clear-step merge key exists to separate).
    const isBoard = typeof t.source === 'string' && t.source.startsWith('ldb') && !t.bestFromBerths;   // BERTH-FIRST (5)
    // A crossing with groups: the train's group's lead (seconds from the barrier coming down to the train crossing) in
    // place of the direction's one crossingLeadSecs (ticket 11).
    const g = this._groupFor(t);
    const crossingLead = g && g.close && typeof g.close.leadSecs === 'number' ? g.close.leadSecs : c.crossingLeadSecs;
    const lead = typeof c.predictedLeadSecs === 'number' ? c.predictedLeadSecs
               : isBoard ? (typeof c.predictedDepartureLeadSecs === 'number' ? c.predictedDepartureLeadSecs : null)
               : (typeof crossingLead === 'number' ? crossingLead : null);
    const pre = lead !== null ? { at: new Date(t.bestTime.getTime() - lead * 1000), held: false } : cbFallback();
    pre.fromBest = true;   // off bestTime (a minimum when t.bestTimeMin)
    return queued(boundIfUpstream(pre));
  }

  // Where a train currently is on its direction's approach chain: the index in
  // td.<dir>.approachChain of the berth it last stepped into, or null when we don't
  // know (no live position, no chain configured, or it is somewhere else in the TD area).
  //
  // `maxAgeMs` is the caller's own staleness tolerance, because the two callers want
  // genuinely different things and conflating them was a bug (register #14). A PROJECTION
  // needs a recent position — a 10-minute-old berth says nothing about where the train is
  // now — so it passes the live display TTL. The CLOSED gate is asking a different
  // question: "do we have any reason to believe the anchor strike has already happened?"
  // A position from 10 minutes ago, with no strike recorded since, is strong evidence that
  // it has NOT, because approach strikes miss 14 times in 15,064 crossings (0.093%). So
  // the gate passes the strike TTL — the same window over which it would trust a strike
  // record, since trusting the absence of one is the same fact.
  _chainIndex(t, maxAgeMs, now) {
    if (t && t.unseen) return null;   // not under way yet (engine.js _countsDown): another train of its number made any there is
    const cfg = this._tdFor(t.direction);
    const chain = cfg && cfg.approachChain;
    if (!Array.isArray(chain) || !t.headcode) return null;
    const live = this.liveTrains.get(t.headcode);
    if (!live || !live.berth) return null;
    if (maxAgeMs != null) {
      const nowMs = now instanceof Date ? now.getTime() : (now || Date.now());
      if (nowMs - live.lastSeen > maxAgeMs) return null;
    }
    const i = chain.indexOf(live.berth);
    return i === -1 ? null : i;
  }

  // Where on the approach chain a place starts to say which of two trains is in front: td.<dir>.oneLineFrom, the first berth
  // from which every train is on the one line (tools/write-definition.js, from the learned routes). Before it the chain holds
  // two lines, or a station's platforms, one after the other, and a train on one of them is not in front of a train on another
  // (Hampden Park, 23 Dec 2026: trains from Hastings held behind trains from Polegate, up to 8 min). Absent: the whole chain.
  _oneLineIndex(direction) {
    const cfg = this._tdFor(direction), chain = cfg && cfg.approachChain;
    return Array.isArray(chain) && cfg.oneLineFrom ? Math.max(0, chain.indexOf(cfg.oneLineFrom)) : 0;
  }

  // Is the train known to be still UPSTREAM of the berth its close anchors to? If so the
  // anchor strike simply hasn't happened yet, and firing the bestTime backstop would
  // close the barrier off a timetable estimate for a train we can SEE is not there yet.
  // That is exactly what produced the 2026-07-24 21:42 false CLOSED. Unknown position ⇒
  // false (allow the backstop) — a train we cannot see must still be able to close.
  //
  // Register #14: this gate used to be decided by WHO HAD CALLED THE API. It read
  // liveTrains, and getLiveTrains DELETED entries past the 240s display TTL as a side
  // effect of serving GET /crossing/:id/live — which the observer polls every 2.5s. So a
  // train held short of its anchor for over 4 minutes stopped being "visibly upstream",
  // the gate opened, and CLOSED fired off bestTime with no strike anywhere — but only if
  // someone happened to have the observer open. Reproduced deterministically before the
  // fix. Now: the read no longer mutates (see getLiveTrains), and this asks for the
  // position on the strike TTL rather than the display TTL.
  //
  // Deliberately NO timer on the hold. It releases on the train's own next berth step —
  // the moment it reaches the anchor, hereIdx stops being upstream and the strike lands
  // anyway — so a held closure resolves itself on a physical event rather than expiring.
  _upstreamOfAnchor(t, now) {
    const anchor = this._closeAnchor(t);
    const berth = anchor ? anchor.berth : this._approachBerth(t.direction);
    if (!berth) return false;
    const cfg = this._tdFor(t.direction);
    const chain = cfg && cfg.approachChain;
    if (!Array.isArray(chain)) return false;
    const anchorIdx = chain.indexOf(berth);
    const hereIdx = this._chainIndex(t, CLOSE_STRIKE_TTL_MS, now);
    if (anchorIdx === -1 || hereIdx === null) return false;
    return hereIdx < anchorIdx;
  }

  // The train object behind a headcode, for the queued floor above. Reads the same
  // last-known list the feedback picker falls back on, so it still resolves for a train
  // that has just left the LDB board. Null when nothing is known — the caller then simply
  // skips the floor rather than guessing a direction.
  _trainByHeadcode(headcode, near = null) {
    if (!headcode) return null;
    // BERTH-FIRST (3): the train ahead is the run the berths are tracking now, in the same direction —
    // not the first entry with its headcode anywhere in the day. 3S93 runs several times a day: on
    // 20 Nov 1H11, queued behind it at 07:42, had its close floored on 3S93's run five hours later and
    // was shown closing at 12:40 (a closure ending before it began). Falls back to the original lookup.
    if (this.bf && this._bfMerged && near) {
      const m = this._bfMerged.find(x => x.headcode === headcode && x.bfId != null && x.direction === near.direction);
      if (m) return m;
    }
    const known = this.knownTrains && this.knownTrains.get(headcode);
    if (known && known.train) return known.train;
    for (const t of (this.ldbTrains || [])) if (t.headcode === headcode) return t;
    for (const t of (this.scheduleTrains || [])) if (t.headcode === headcode) return t;
    return null;
  }

  // The other half of register #20, and the one that outlives the block. `_blockedByAhead`
  // answers "is something in front of it NOW", which stops being true the moment the leader
  // vacates — at which point the stale anchor arithmetic (struck while queued) reappears,
  // typically already in the past. What actually matters is whether the train was queued
  // WHEN ITS ANCHOR STRUCK, because that is the reading the close is derived from.
  //
  // Read off physical events only: another train, same direction, performed the crossing
  // clear step AFTER this train's anchor strike and before this train crossed. If it
  // reached the road first but struck later than we did, it was in front of us — no chain
  // reasoning needed. Holds until this train clears, which is when the close stops mattering.
  //
  // `maxAhead` (default unlimited) limits it to a leader that was within that many berths at
  // THIS train's anchor strike — the moment the stale arithmetic was taken, so the only moment
  // its distance means anything. Placed from closeStrikeSeen, which holds every chain strike
  // for the strike TTL. A leader that cannot be placed counts as within the limit: the limit
  // only ever RELEASES a hold on positive evidence that the leader was too far off to matter.
  _crossedAheadSinceStrike(t, now, maxAhead = Infinity) {
    if (!t || !t.headcode || !t.direction) return null;
    const spec = this._closeAnchor(t);
    const berth = spec ? spec.berth : this._approachBerth(t.direction);
    const struck = berth ? this._freshStrike(t, now, berth) : null;
    if (!struck) return null;                          // no anchor reading ⇒ nothing tainted
    // Once WE have performed the clear step we have crossed, and a closure that has happened
    // has no close left to hold. Measured 2026-10-26 (scripts/gone-holds.js, 10-10..19): of 99
    // `how:"gone"` episodes — 8% of holds but 52.8% of all held time — every single train
    // crossed, and in 61 it crossed a median 212s BEFORE the hold ended, so the app advertised
    // "Train held, closure still to come" for three and a half minutes after that closure was
    // over. The old guard only released when our clear step predated the anchor STRIKE; a train
    // crossing AFTER its strike went on matching a leader inside the narrowed window below and
    // stayed queued until the 3-minute sighting grace dropped it.
    //
    // This does not make the close RIGHT — released, it reads strike + offset, still early by
    // the uncalibrated queued lag (CLAUDE.md step 2). It stops the hold outliving the train.
    // `_freshClearStep` applies a TTL but no upper bound, so a clear step stamped LATER than
    // `now` still comes back — which a test fixture that records a whole run up front will
    // produce, and which would release this hold before the train had gone anywhere. Compare
    // against the clock explicitly. (The old code was accidentally safe here: it used the
    // step only as an upper bound on the search window, where a future value is inert.)
    const nowMs = now instanceof Date ? now.getTime() : (now || Date.now());
    const mine = this._freshClearStep(t, now);
    if (mine && mine.ts <= nowMs) return null;
    const until = mine ? mine.ts : Infinity;
    for (const s of this.clearStepSeen.values()) {
      if (s.headcode === t.headcode) continue;
      if (s.direction !== t.direction) continue;       // the other road does not queue us
      if (!(s.ts > struck.ts && s.ts < until)) continue;
      if (maxAhead !== Infinity) {
        const steps = this._stepsAheadAt(t.direction, berth, s.headcode, struck.ts);
        if (steps !== null && steps > maxAhead) continue;   // too far off at our anchor strike
      }
      return { headcode: s.headcode, clearedAt: s.ts };
    }
    return null;
  }

  // How many berths ahead of `fromBerth` the train `headcode` was at time `atMs`, from its own
  // chain strikes in closeStrikeSeen. Null when it cannot be placed ahead (no strike recorded
  // by then, or recorded at or behind fromBerth) — callers treat null as "no evidence".
  _stepsAheadAt(direction, fromBerth, headcode, atMs) {
    const cfg = this._tdFor(direction);
    const chain = cfg && cfg.approachChain;
    if (!Array.isArray(chain)) return null;
    const fromIdx = chain.indexOf(fromBerth);
    if (fromIdx === -1) return null;
    let idx = -1;
    for (let j = 0; j < chain.length; j++) {
      const s = this.closeStrikeSeen.get(this._strikeKey(headcode, chain[j]));
      if (s && s.direction === direction && s.ts <= atMs) idx = j;
    }
    return idx > fromIdx ? idx - fromIdx : null;
  }

  // queueMaxAhead for a direction (crossings.json td.<dir>.queueMaxAhead), or Infinity when
  // unset — so a crossing that does not configure it behaves exactly as before 2026-10.
  // 0 means what it says (no train ahead ever queues this one); it must not fall through to
  // unlimited, which is the opposite.
  _queueMaxAhead(direction) {
    const cfg = this._tdFor(direction);
    const v = cfg && cfg.queueMaxAhead;
    return (typeof v === 'number' && v >= 0) ? v : Infinity;
  }

  // Classes a train ahead does not delay (td.<dir>.queueExemptClasses). The companion to
  // _queueMaxAhead: that one asks HOW FAR ahead the leader may be, this one asks WHETHER
  // this train is the kind a leader slows at all. Both come from the same backtest row, and
  // a class whose measured delay is zero has no queued behaviour to describe — holding it
  // is asserting a delay the calibration says is not there. Absent/empty ⇒ no exemption.
  _queueExemptClass(t) {
    const cfg = this._tdFor(t.direction);
    const list = cfg && cfg.queueExemptClasses;
    return Array.isArray(list) && list.indexOf(this._classOf(t)) >= 0;
  }

  // Register #20 — is this train QUEUED behind another going the same way?
  //
  // Returns { headcode, berth } of the nearest train ahead that has not yet vacated the
  // crossing, or null. Nothing can pass it, so this train's own berth timings — which are
  // measured on trains with a clear run — do not describe it.
  //
  // "Ahead" means: same direction, and either further along the approach chain than this
  // train, or sitting ON the crossing berth (the clear step's destination, 0002 east /
  // 0007 west), which is not part of the chain but is still squarely in the way. The
  // second half matters: it is what keeps the hold on until the road is genuinely free,
  // rather than releasing the instant the leader crosses and re-publishing a close time
  // that is already minutes in the past.
  //
  // Both positions come from the same liveTrains map the projection already uses, read on
  // the strike TTL rather than the display TTL (register #14 — a read must not be able to
  // change what the prediction says). No new input, no new constant.
  //
  // Measured over 108 days of TD, 9,939 consecutive eastbound pairs: of the 682 that merged
  // on the same-direction branch, 675 (99.0%) were queued by this test; of the 9,029 that
  // did not merge, 7 (0.1%) were. It isolates the fault almost exactly.
  //
  // `maxAhead` (default unlimited — the rule above) counts a train only if it is at most that
  // many berths ahead, the crossing berth being one step past the last chain berth. The
  // result now also carries `steps`, the distance to the nearest train ahead.
  _blockedByAhead(t, now, maxAhead = Infinity) {
    if (!t || !t.headcode || !t.direction) return null;
    const cfg = this._tdFor(t.direction);
    const chain = cfg && cfg.approachChain;
    if (!Array.isArray(chain)) return null;
    const hereIdx = this._chainIndex(t, CLOSE_STRIKE_TTL_MS, now);
    if (hereIdx === null) return null;                 // can't place it ⇒ no claim to make
    const xingBerth = cfg.clear && cfg.clear.to;       // 0002 east / 0007 west
    const nowMs = now instanceof Date ? now.getTime() : (now || Date.now());
    const oneLine = this._oneLineIndex(t.direction);

    let best = null;
    for (const [headcode, live] of this.liveTrains) {
      if (headcode === t.headcode || !live || !live.berth) continue;
      if (nowMs - live.lastSeen > CLOSE_STRIKE_TTL_MS) continue;
      const idx = chain.indexOf(live.berth);
      // On the crossing berth: in the way regardless of chain position (it has no index).
      const onXing = xingBerth && live.berth === xingBerth;
      if (!onXing && (idx === -1 || idx <= hereIdx || idx < oneLine)) continue;
      // Nearest to THIS train wins. The crossing berth is one step past the last chain berth,
      // so it ranks as the FURTHEST ahead — nearer the road, not nearer the follower. (This
      // comment used to say the opposite; the code always did this.)
      const rank = onXing ? chain.length : idx;
      if (!best || rank < best.rank) best = { headcode, berth: live.berth, rank };
    }
    if (!best) return null;
    const steps = best.rank - hereIdx;
    if (steps > maxAhead) return null;                 // nearest is too far off, so all are
    return { headcode: best.headcode, berth: best.berth, steps };
  }

  // CONFIRMED close time (gated CLOSED onset) for a single train. Strike-based when
  // struck (identical to the predicted time); otherwise a conservative backstop from the
  // LIVE bestTime (bestTime − safetyNetSecs[dir]), set SMALLER than the anchor's typical
  // lead so the precise strike normally wins and the backstop only fires on a genuinely
  // missed/dropped strike. Never uses scheduledTime — bestTime is the live estimate.
  //
  // The backstop is additionally POSITION-GATED: while TD shows the train still upstream
  // of its anchor berth, the backstop is held off, because we can see the anchor is still
  // to come. Only bestTime drift can put the backstop that early, and bestTime is the
  // least reliable input we have (eastbound crossing→bestTime sd ~55s). Measured missed-
  // strike rate is 0.093%, so deferring to position costs almost nothing.
  _confirmedCloseTime(t, now) {
    const ct = this.timing && this.timing.closeTrigger;
    if (!ct) return this._computeCloseTime(t, now);      // no trigger: confirmed == baseline

    const anchor = this._closeAnchor(t);
    const berth = anchor ? anchor.berth : this._approachBerth(t.direction);

    // Register #20 — for a QUEUED train the anchor strike is not evidence that a close is
    // imminent. It struck while the train was standing behind another, so it says only
    // "it passed that berth", not "the signaller is about to lower". Letting it gate
    // BARRIERS DOWN is what asserted the barrier was down across 96s of observed barrier-up
    // on 2026-08-23. Hold the gate — using the same formula as the upstream hold above, so
    // the two agree — until the train reaches the PROTECTING berth (td.<dir>.clear.from,
    // 0004 east / 0005 west). That strike is real evidence with no new constant behind it:
    // the train is now in the last berth before the road and nothing is left between them.
    //
    // Hold, never drop: the prediction is untouched, so the countdown and CLOSING_SOON
    // still run. What is deferred is only the assertion that the barrier is already down.
    const dirCfg = this._tdFor(t.direction);
    const protecting = dirCfg && dirCfg.clear && dirCfg.clear.from;
    // UNLIMITED on purpose (no queueMaxAhead): the 2026-10 distance limit narrows what the
    // countdown calls queued, not when the app may assert BARRIERS DOWN.
    if (protecting && !this._freshStrike(t, now, protecting)
        && (this._blockedByAhead(t, now) || this._crossedAheadSinceStrike(t, now))) {
      const offsetSecs = anchor && typeof anchor.offsetSecs === 'number' ? anchor.offsetSecs : 0;
      return new Date(Math.max(
        this._closeTimeInfo(t, now).at.getTime(),
        now.getTime() + offsetSecs * 1000
      ));
    }

    if (this._freshStrike(t, now, berth)) {
      return this._computeCloseTime(t, now);             // struck: gated onset == predicted
    }

    const c = ct[t.direction] || {};
    if (typeof c.safetyNetSecs === 'number') {
      let backstop = t.bestTime.getTime() - c.safetyNetSecs * 1000;
      // A backstop LATER than the predicted close means the countdown reaches zero while
      // the app still says the crossing is clear. Eastbound that is deliberate — it is
      // what makes the "Soon" state live (safetyNetSecs 145 < predictedLeadSecs 180) —
      // and is opted into per direction. Westbound it was an accident of two unrelated
      // config values (safetyNetSecs 90 vs closeBefore 150), giving every CIF-sourced
      // westbound a 60s window of "clear" after its own predicted barrier-down.
      //
      // Clamping rather than raising safetyNetSecs.west, because one number cannot serve
      // both westbound classes: stoppers predict off departure−45 and non-stoppers off
      // bestTime−150, so raising it to 150 would fix the latter and make CLOSED fire ~2
      // min early for the former.
      if (!c.confirmedMayFollowPredicted) {
        backstop = Math.min(backstop, this._computeCloseTime(t, now).getTime());
      }
      // Never TD-sighted today ⇒ the same hold, for a stronger reason. _upstreamOfAnchor can
      // only answer for a train TD has PLACED; one it has never seen at all falls through it
      // and the bestTime backstop fires unopposed, so CLOSED comes straight off the timetable.
      // That is the hole the 2026-07-26 restart incident came through (see seedSightings), but
      // a restart was never required to reach it. Observed unprompted 2026-08-03: 1H92
      // (06:41:38, 146s before the real train 1H07 reached 0006) and 6O40 (08:19:07), both
      // tdSeen:false, both driving BARRIERS DOWN. Audited against the raw TD log, a real
      // sighted train covered each closure, so holding loses no closure — it only stops one
      // being asserted from the timetable and attributed to a phantom.
      //
      // Holding rather than dropping the period keeps the countdown: the prediction is
      // untouched, so an unsighted train still reaches CLOSING_SOON.
      // timing.downGuardSecs (Portslade, 22 Dec 2026): BARRIERS DOWN needs the train seen AT its trigger berth or past it,
      // and until then is never less than this away: a train further out can still be held, or turn off.
      const guard = this.timing.downGuardSecs;
      if (this._upstreamOfAnchor(t, now) || !this._everSighted(t, now) || (guard != null && !this._atOrPastAnchor(t, now))) {
        // TD shows the train still short of its anchor berth, so the anchor strike is
        // genuinely still to come — HOLD the gated close rather than let a drifting
        // bestTime fire CLOSED early. Floored (not just "skip the backstop"): falling
        // through to _computeCloseTime would return the pre-strike prediction
        // bestTime − predictedLeadSecs, which is EARLIER than the backstop now that
        // safetyNet < predictedLead — i.e. the gate would have made CLOSED fire sooner,
        // the exact opposite of its purpose.
        //
        // The floor used to be a flat now+30s, which still let CLOSED fire up to two
        // minutes before the train's own predicted close. It is now the two things that
        // are actually true while the anchor is unstruck, whichever is later:
        //   - the predicted close itself — CLOSED must not precede the countdown, and
        //   - now + offsetSecs — the close cannot come sooner than the class's own lag
        //     after a strike that has not happened (register #14; same bound the
        //     predicted close holds at, so the two agree while held).
        // Releases as soon as the train reaches the anchor, or the strike lands and
        // re-anchors properly. No timer: a physical event ends the hold, not a clock.
        const offsetSecs = Math.max(anchor && typeof anchor.offsetSecs === 'number' ? anchor.offsetSecs : 0, guard || 0);
        const held = Math.max(
          backstop,
          this._closeTimeInfo(t, now).at.getTime(),
          now.getTime() + offsetSecs * 1000
        );
        // An unsighted train has no confirmed close AT ALL, so its bound must stay strictly
        // ahead of `now`. Without this, a crossing configured without per-class anchors has
        // offsetSecs 0, the hold lands exactly on `now`, and CLOSED fires regardless.
        // safetyNetSecs is the direction's own missed-strike lag. Applied ONLY to the
        // unsighted case, so the upstream hold keeps its existing value everywhere else.
        if (!this._everSighted(t, now)) {
          const lag = typeof c.safetyNetSecs === 'number' ? c.safetyNetSecs : 60;
          return new Date(Math.max(held, now.getTime() + lag * 1000));
        }
        return new Date(held);
      }
      return new Date(backstop);
    }
    return this._computeCloseTime(t, now);               // no backstop configured
  }

  // Predicted open (barrier-up) for a train — the grouping/merge end key, and the
  // basis for a period's raw end before _anchorEndToClearStep runs.
  //
  // A train we have WATCHED clear the crossing is not a prediction any more, so its
  // recorded clear step wins over bestTime + openAfter. This matters because the
  // merge key decides grouping: a train whose bestTime keeps drifting later (an LDB
  // arrival estimate goes stale once the train has actually passed) would otherwise
  // keep projecting an open time into the future and drag the FOLLOWING train into
  // its period, holding the barrier "down" across a gap where it has really lifted.
  // Observed live 2026-07-25: 1S27 cleared 19:07:39 but kept a 19:10:30 openPred off
  // a stale estimate, merging 2Y62 in and producing 2m03s of false barriers-down.
  //
  // Clear step via _freshClearStep, exactly like _anchorEndToClearStep — which keeps the
  // old "a train whose direction join missed can't be sidelined" property for every
  // single-traversal train, and only distinguishes the legs of an out-and-back.
  // Shortening is safe: callers take max() over the group and _anchorEndToClearStep
  // still owns the final train's end, so an intermediate clear can't end a period early.
  // Does _openPred(t, now) come off t.bestTime (its last rung), rather than a clear step or a projected crossing?
  _openPredFromBest(t, now) {
    const lagSecs = this._getOpenLagSecs(t.direction, t.trainType, t);
    if (this._freshClearStep(t, now) && lagSecs != null) return false;
    if (lagSecs != null && now && this._projectCrossing(t, now)) return false;
    return true;
  }

  // BERTH-FIRST (5): does _openPred come off a projected clear step that is "now + the rest" (the train has stayed in its
  // berth longer than usual), so the open moves on with the clock?
  _openProjectionSlides(t, now) {
    const lagSecs = this._getOpenLagSecs(t.direction, t.trainType, t);
    if (lagSecs == null || !now || this._freshClearStep(t, now)) return false;
    const p = this._projectCrossing(t, now);
    return !!(p && p.overdue && !p.queued);
  }

  _openPred(t, now) {
    const lagSecs = this._getOpenLagSecs(t.direction, t.trainType, t);
    const cleared = this._freshClearStep(t, now);
    if (cleared) {
      if (lagSecs != null) return new Date(cleared.ts + lagSecs * 1000);
    }
    // RUNG 2 (2026-08-05) — project the clear step from wherever TD has the train now.
    //
    // This used to read "deliberately NOT projected", on the grounds that grouping wants a
    // stable key more than a sharp one: replaying 2026-07-25, projecting here pushed
    // westbound stopper error at T−300s from 62s to 84s. That evidence is kept but no longer
    // decisive, for three measured reasons:
    //
    //  1. It was a SECOND-ORDER result. Projecting did not make the open worse; it changed
    //     which trains merged, which changed the group minimum, which moved the CLOSE. The
    //     finding was "grouping is fragile to key changes", not "a projected open is bad".
    //  2. The baseline it was measured against was broken. openAfter was +30s in BOTH
    //     directions with no provenance, against a measured east median of −21s
    //     (station-anchored, n=100) — so every east closure ran ~50s long and the A/B was
    //     scored against a key that was already wrong.
    //  3. The projection is accurate, and it TIGHTENS as the train advances. Leave-one-out
    //     over 8 days / 2,921 train-days, p50 absolute error predicting the clear strike:
    //       east stopping       0016 26s → 0008 18s → 0006 16s → 0004 10s
    //       east stoppingLocal  0016 52s → 0008 36s → 0006 35s → 0004 20s
    //       west stopping       T677 33s → 0001 22s → 0003 12s → 0005  9s
    //     At the anchor berths that matter that is at or inside the 20s merge threshold, and
    //     3–5× better than the constant it replaces. It is also STABLER: it does not move
    //     when Darwin revises bestTime by ±2 min, which is what makes the base grouping pass
    //     flip (register C1: 11 of 112 trains, 9 within 10 min of the closure).
    //
    // `XING` in transits.json IS the clear-berth strike (the 0004→0002 / 0005→0007 step —
    // see the naming warning in derive-transits.js), so barrier-up is that projection plus
    // openLagSecs, the rear-of-train circuit clear. No new data was needed for this.
    //
    // Read straight off _projectBerth rather than via bestTime, deliberately: bestTime is
    // only TD-projected for CIF trains (_mergeTrains), so going through it would leave every
    // LDBSVWS train — most near-term passenger traffic — on the timetable rung forever.
    //
    // An EXPIRED projection must not be used as-is — it puts the open in the past. It must not
    // fall through to the timetable rung either: that can move the open EARLIER, and a train we
    // can see has not cleared cannot have an earlier barrier-up. Falling through made this key
    // jump ~40s BACKWARDS mid-approach, the wrong direction for a grouping key. Held at
    // now + openLagSecs — the only thing still true while the clear step is outstanding, and the
    // same bound the close holds at (boundIfUpstream). Monotone: the key never walks back.
    if (lagSecs != null && now) {
      const proj = this._projectCrossing(t, now);
      if (proj) {
        return new Date(proj.expired
          ? now.getTime() + lagSecs * 1000
          : proj.ts + lagSecs * 1000);
      }
    }

    // RUNG 3 — timetable fallback, anchored per source. Only reached with no live berth.
    if (!t.bestTime) return null;   // a raw timetable entry (_trainByHeadcode): no time of its own, see openOf
    return new Date(t.bestTime.getTime() + this._getOpenAfterSecs(t.direction, t.bestFromBerths ? 'cif' : t.source) * 1000);   // BERTH-FIRST (5): a crossing time
  }

  // Compute closure periods from merged train list (sorted by bestTime). Uses the
  // direction-aware grouping when timing.mergeOppositeMaxGapSecs is configured; else
  // the legacy single-window grouping (unchanged for other crossings / rollback).
  _computeClosures(trains, now = new Date()) {
    if (!trains.length) {
      // Every train has left the merged list, so every open hold has left with it. Without
      // this the early return leaks the episode: never logged as ended, and then INHERITED
      // — stale start time and stale reasons — by the next hold on the same headcode, which
      // would read in the data as one implausibly long hold instead of two.
      this._trackHeldEpisodes([], now);
      return [];
    }
    if (this.timing && typeof this.timing.mergeOppositeMaxGapSecs === 'number') {
      return this._computeClosuresDirectional(trains, now);
    }

    const periods = [];
    let predStart = null, confStart = null, end = null, currentTrains = [];

    for (const t of trains) {
      const closeTime = this._computeCloseTime(t, now);       // predicted (grouping key)
      const confClose = this._confirmedCloseTime(t, now);     // gated CLOSED onset
      const openTime = this._openPred(t, now);

      if (predStart === null) {
        predStart = closeTime;
        confStart = confClose;
        end = openTime;
        currentTrains = [t];
        // `?? 1.5` so a crossing that omits consecutiveWindow falls back rather than
        // comparing against NaN (which is false, i.e. never merges — a silent behaviour
        // change). Portslade omits it: it uses the directional grouping above, and the key
        // sat in its config for weeks looking live while nothing read it.
      } else if (closeTime.getTime() - end.getTime() <= (this.timing.consecutiveWindow ?? 1.5) * 60000) {
        // Merge with current period
        end = new Date(Math.max(end.getTime(), openTime.getTime()));
        currentTrains.push(t);
      } else {
        // New period — anchor the finalised period's end to its final train's clear step
        periods.push(this._makePeriod(confStart, this._anchorEndToClearStep(end, currentTrains, now), currentTrains, predStart));
        predStart = closeTime;
        confStart = confClose;
        end = openTime;
        currentTrains = [t];
      }
    }

    if (predStart) {
      periods.push(this._makePeriod(confStart, this._anchorEndToClearStep(end, currentTrains, now), currentTrains, predStart));
    }

    return periods;
  }

  // Open / extend / close the "Train held" episodes implied by this pass's annotated trains,
  // and log each episode's two ends. `ann` is [] when the merged list is empty, which is a
  // real end: every open hold has gone with the trains.
  //
  // The map is rebuilt from `ann` on every pass rather than updated in place, so a train
  // that stops being held — or drops off the merged list — falls out on its own: no pruning
  // rule to get wrong, and no map that can grow across a day.
  //
  // An episode deliberately does NOT restart when the REASON changes. A train that was
  // 'unstruck' and is now 'queued+unstruck' has been held continuously, and the question
  // both the payload's closePendingSince and the log's durationSecs answer is how long ONE
  // episode of "Train held" has been on screen — which is what a threshold on the wording
  // would be set against.
  //
  // Called from _computeClosures and nowhere else, which has exactly one caller
  // (_recompute). Stamping or logging from a READ would put this back in the class of bug
  // register #14 was about — the CLOSED gate's own evidence destroyed by serving /live.
  _trackHeldEpisodes(ann, now) {
    // Each episode's two ends also go to the daily log (logger.logHeld), because
    // closePendingReason / closePendingSince are SERVED, not stored: they ride the payload
    // while the hold is up and are gone when it releases. Without this, answering "how
    // often, for how long, and under which rule" would mean having had record-vps.js
    // running at the time, and the question is about ordinary days, not audit windows.
    const prevHeldSince = this.closeHeldSince || new Map();
    const onList = new Set();
    const closedOn = new Set();
    this.closeHeldSince = new Map();
    this._fixedHolds = new WeakSet();
    for (const a of ann) {
      const hc = a.train.headcode;
      if (!hc) continue;
      onList.add(hc);
      if (!a.closeHeld) continue;
      // A hold is only ever SEEN on a closure that has not started: once the train's own
      // gated close has passed, its card reads "Closed" (closure-card.js) and the header
      // counts to the open. `held` itself stays set — a queued train keeps it through the
      // protecting strike and past its own crossing, until it drops off the list — but that
      // time is on no screen, and counting it put 22% of logged held time (10-19 Oct,
      // scripts/held-split.js) in the 'gone' tail. So the episode ends here, as 'closed'.
      // Only the episode: closePending in the payload is untouched.
      if (a.confClose && a.confClose.getTime() <= now.getTime()) { closedOn.add(hc); continue; }
      const open = prevHeldSince.get(hc);
      if (open) {
        // Same unbroken episode: fold in whatever is holding it NOW. `reasons` is therefore
        // every rule that has held this train, not just the current one — which is the form
        // the question needs, since relaxing one rule only shortens a hold the others were
        // not also keeping up.
        open.reasons = heldReasons({ heldReason: open.reasons }, a.heldReason);
        this.closeHeldSince.set(hc, open);
        continue;
      }
      const started = { ts: now.getTime(), reasons: a.heldReason || '',
                        direction: a.train.direction, trainClass: this._classOf(a.train) };
      this.closeHeldSince.set(hc, started);
      logger.logHeld(this.id, 'start', {
        headcode: hc, direction: started.direction, trainClass: started.trainClass,
        reason: started.reasons, since: new Date(started.ts).toISOString()
      });
    }
    for (const [hc, open] of prevHeldSince) {
      if (this.closeHeldSince.has(hc)) continue;
      // HOW it ended, and the two are not the same finding. 'released' is the train moving —
      // the anchor struck, or the road in front cleared. 'gone' is the train leaving the
      // merged list entirely (_mergeTrains drops a sighted train SIGHTING_DROP_GRACE_MS past
      // its projected crossing), i.e. the hold outlived our knowledge of the train rather
      // than the train outlived the hold. A duration histogram that mixed them would put the
      // drop grace's own 3 minutes into the tail and read it as how long trains stand.
      // 'closed' is the train's own close arriving while still held — the card went from
      // "Train held" to "Closed" without a countdown in between (see closedOn above).
      logger.logHeld(this.id, 'end', {
        headcode: hc, direction: open.direction, trainClass: open.trainClass,
        reasons: open.reasons, since: new Date(open.ts).toISOString(),
        durationSecs: Math.round((now.getTime() - open.ts) / 1000),
        how: !onList.has(hc) ? 'gone' : closedOn.has(hc) ? 'closed' : 'released'
      });
    }
  }

  // Direction-aware grouping (Change 3). Walk trains sorted by bestTime; for each
  // boundary compare this train's predicted close against the previous train's raw
  // predicted open:
  //   gapSecs = (thisClose − prevOpenPred) / 1000        (barrier-up seconds between)
  //   same direction → timing.sameDirectionShare (same-way.js): "never" on predicted times, or
  //                    "overlap" = split ALWAYS, except a true time overlap (gapSecs < 0)
  //   opposite direction → merge iff gapSecs ≤ mergeOppositeMaxGapSecs (incl. overlap)
  // A group is a maximal run where every internal boundary merges (transitive along
  // the chain). Each period carries start = the group's earliest CONFIRMED close (drives
  // CLOSED) and predictedStart = the group's earliest PREDICTED close (drives the
  // countdown / closing-soon); the end is the clear-step-anchored latest predicted open.
  _computeClosuresDirectional(trains, now) {
    const maxGap = this.timing.mergeOppositeMaxGapSecs;
    const ann = trains.map(t => {
      const ci = this._closeTimeInfo(t, now);
      const confClose = this._confirmedCloseTime(t, now);
      return {
        train: t,
        predClose: ci.at,
        closeHeld: ci.held,
        heldReason: ci.heldReason || null,
        confClose,
        // Is the gated close "not before now + X" — the hold at now + offset while the anchor is unstruck, an unsighted
        // train's now + lag, or off a bestTime that is itself a minimum? Asked directly: a second later (the train's
        // bestTime a second later too, when that moves with the clock) it is a second later. _confirmedCloseTime writes
        // nothing and tells trains apart by headcode, so asking again with a copy is safe.
        confCloseMin: this._confirmedCloseTime(t.bestTimeMin ? { ...t, bestTime: new Date(t.bestTime.getTime() + 1000) } : t,
          new Date(now.getTime() + 1000)).getTime() - confClose.getTime() === 1000,
        openPred: this._openPred(t, now),
        struck: !!this._freshStrike(t, now, this._anchorBerthFor(t)),
        closeMin: !!(ci.fromBest && !ci.held && t.bestTimeMin) || !!(ci.slides && !ci.held),
        openMin: (!!t.bestTimeMin && this._openPredFromBest(t, now)) || this._openProjectionSlides(t, now)
      };
    });

    const groups = [];
    let cur = null;
    for (const a of ann) {
      if (!cur) { cur = [a]; groups.push(cur); continue; }
      const prev = cur[cur.length - 1];
      const gapSecs = (a.predClose.getTime() - prev.openPred.getTime()) / 1000;
      const sameDir = a.train.direction === prev.train.direction;
      // Register #20 — a HELD close is a lower bound, and a bound cannot support a MERGE.
      // Merging asserts a positive fact ("these two overlap in time"); "not before X" does
      // not establish it, and for a queued train the true close is a measured ~77s later
      // than the bound. Splitting on a bound is the safe direction: it costs an extra row
      // if wrong, where merging hides a real barrier-up (96s of it, observed 2026-08-23).
      // Scoped to the SAME-direction branch, which is where the fault was measured (675 of
      // 682). The opposite-direction path and its mergeOppositeMaxGapSecs are untouched.
      // Two trains the same way: only as timing.sameDirectionShare allows (same-way.js, 21 Dec 2026).
      const merge = sameDir ? sharesSameWay(this, prev, a, gapSecs, now) : (gapSecs <= maxGap);
      if (merge) cur.push(a);
      else { cur = [a]; groups.push(cur); }
    }

    orderByClose(this, groups);
    this._coalesceOverlapping(groups, now);
    if (this.timing.afterBarrierUp) waitAfterUp(this, groups, now, CLOSE_STRIKE_TTL_MS);
    else holdBehindLeader(this, groups, now, heldReasons);

    // Episode bookkeeping for the held close, plus the log lines that outlive the payload. After the grouping: a train
    // held behind the one ahead of it is held too.
    this._trackHeldEpisodes(ann, now);

    return groups.map(g => {
      const groupTrains = g.map(a => a.train);
      const predStart = new Date(Math.min(...g.map(a => a.predClose.getTime())));
      const confStart = new Date(Math.min(...g.map(a => a.confClose.getTime())));
      const maxOpenPred = new Date(Math.max(...g.map(a => a.openPred.getTime())));
      const endInfo = this._periodEndInfo(maxOpenPred, groupTrains, now);
      // Is the close that actually gates this period anchored to a physical berth
      // strike, or still a timetable estimate? Read off the train that SET confStart,
      // since that is the one the CLOSED state follows.
      const driver = g.reduce((m, a) => (a.confClose < m.confClose ? a : m), g[0]);
      // closePending: the close that gates this period is a HELD lower bound, not a
      // prediction — the client renders it as held rather than counting it down.
      const closer = g.reduce((m, a) => (a.predClose < m.predClose ? a : m), g[0]);
      // Minimums (4 Dec, Rich agreed): a close or open off a bestTime that moves on with the clock ("not before now +
      // X") is served unchanged but MARKED, so the page slides it with the clock itself instead of being sent a new
      // time every second (measured at Yapton 11-24 Nov: pushes 1,378 -> 393 an hour, accuracy and warnings identical).
      // Display only: nothing here or in the page's state logic reads them.
      const moved = endBehind(g, endInfo.at);
      const ender = g.find(a => a.openPred.getTime() === maxOpenPred.getTime());
      const starter = g.find(a => a.confClose.getTime() === confStart.getTime());
      const startMin = !!starter && starter.confCloseMin;
      const closeMin = closer.closeBehind ? closer.behindSlides : !closer.closeHeld && !closer.struck && closer.closeMin;
      const openMin = moved ? moved.slides : !endInfo.holdingOpen && !!ender && ender.openMin && endInfo.at.getTime() === maxOpenPred.getTime();
      const period = this._makePeriod(confStart, moved ? moved.at : endInfo.at, groupTrains, predStart, driver.struck,
        { closePending: !!closer.closeHeld, holdingOpen: endInfo.holdingOpen,
          ...(startMin ? { startMin: true } : {}), ...(closeMin ? { closeMin: true } : {}), ...(openMin ? { openMin: true } : {}),
          ...(closer.closeBehind ? { closeBehind: true } : {}),
          closePendingReason: closer.heldReason,
          closePendingSince: closer.train.headcode
            ? (this.closeHeldSince.get(closer.train.headcode) || {}).ts : null });
      // Held at a fixed time (behind the train ahead, same-way.js): no need to work it out again every second (_scheduleHoldTick).
      if (closer.closeBehind && !closer.behindSlides && !closer.heldAnyway) this._fixedHolds.add(period);
      return period;
    });
  }

  // Register #15 — re-ask the grouping question against the ANCHORED ends.
  //
  // The grouping above compares each train's close with the previous train's RAW openPred
  // (bestTime + openAfter, or a recorded clear step). The end a user actually sees is
  // computed afterwards by _periodEndInfo, which can push it much later — hold-until-
  // cleared, or the open-lag bound while a train sits short of the crossing. Nothing then
  // re-checked the grouping, so the API could assert both "barrier lifts at 18:46:03" and
  // "barrier drops at 18:45:51". Observed in the field 2026-08-01 and reproduced against
  // the shipped config: BARRIERS DOWN, next close +28s, next open +40s.
  //
  // Merge-only, and iterated to a fixed point because merging changes which train is
  // final, and therefore the end. It cannot split a group the base pass produced, so it
  // is NOT the measured-worse "projecting the merge key" (which fed an estimate to the
  // grouping key itself and churned which trains merged in both directions, pushing
  // westbound stopper error 62s -> 84s). This only ever joins two periods that would
  // otherwise render as barrier-up-then-instantly-down.
  //
  // Physically: Boundary Road is MCB-CCTV. A signaller watching a second train's close
  // land inside the first train's hold does not raise and immediately re-lower — they
  // hold. One closure is what actually happens on the ground.
  _coalesceOverlapping(groups, now) {
    // Bounded by the number of merges possible; each pass removes at least one group.
    for (let guard = groups.length; guard > 0 && groups.length > 1; guard--) {
      let merged = false;
      for (let i = 0; i < groups.length - 1; i++) {
        const prev = groups[i], next = groups[i + 1];
        const prevTrains = prev.map(a => a.train);
        const prevEnd = this._periodEndInfo(
          new Date(Math.max(...prev.map(a => a.openPred.getTime()))), prevTrains, now).at.getTime();
        // The next period's barrier-down moment, whichever of its two closes comes first:
        // predictedStart drives the countdown, start drives CLOSED, and either landing
        // before the previous end is the inversion.
        // The next period's barrier-down moment, whichever of its two closes comes first:
        // predictedStart drives the countdown, start drives CLOSED, and either landing
        // before the previous end is the inversion.
        //
        // REVERTED 2026-08-05. Making this pass apply the 20s / true-overlap rule against the
        // anchored end — so the rule decided once, on displayed quantities — replayed WORSE:
        // over all 6,538 recorded samples of 3 Aug the grouping changed in 83.4% of them and
        // the dominant direction was MORE merging (4,642 samples with fewer periods against
        // 246 with more). _periodEndInfo pushes the anchored end later than the raw openPred
        // (hold-until-cleared, open-lag floors), so every gap shrinks. 263 unit tests passed
        // throughout and caught none of it. See the merge-rule note in memory before retrying:
        // the approach needs the hysteresis below replaced with a confirmation rule first,
        // because moving all merging into this pass makes that latch universal.
        // Register #20, same rule as the base pass: a HELD close is a LOWER BOUND, so "it lands
        // before the previous end" is not the #15 inversion — it is the only thing we are entitled
        // to say while the train is queued. Merging on it is what hid 96s of real barrier-up on
        // 2026-08-23. Without this the base pass's split is undone here, because a bound floored at
        // `now` always precedes a live period end.
        // BERTH-FIRST (4): the rule is applied per TRAIN, not per period. The original skipped the
        // whole period if ANY of its trains was held, so a period whose other train had a real close
        // inside the previous closure was left overlapping it, and the page showed two "Now" rows:
        // 25 Nov 11:14:48, 1S23e's struck close (11:13:41) inside 2Y24w's closure, beside 1H25e held,
        // 30 s (the shadow logged it as live did). Only the trains whose close is not held are asked;
        // a period of held trains alone is still never joined on its bound. Replay 11-24 Nov: two-"Now"
        // 15 s samples 8 -> 1, inverted closure ticks 194 -> 180, page different in 36 of 80,640 samples;
        // on the 1 s page missed, DOWN while the barrier is up, barrier down not DOWN, Closing soon unchanged.
        const firm = next.filter(a => !a.closeHeld);
        if (!firm.length) continue;
        const nextClose = Math.min(
          ...firm.map(a => Math.min(a.predClose.getTime(), a.confClose.getTime())));
        if (nextClose > prevEnd) continue;
        if (!joinsPrevious(this, prev, firm.filter(a => closeOf(a) <= prevEnd), now)) continue;
        if (this._barrierKnownToLift(prev, next, now)) continue;
        groups[i] = prev.concat(next);
        groups.splice(i + 1, 1);
        merged = true;
        break;
      }
      if (!merged) break;
    }
    // NO HYSTERESIS, deliberately (removed 2026-08-06). A pair joined above used to STAY
    // joined until the earlier train's clear step, so new time estimates could not separate
    // it again. That is contrary to the design intent: if a train's predicted open or close
    // genuinely moves and carries the pair out of the merge window, the grouping SHOULD
    // follow — damping it shows a stale answer, which is worse than a number that moves.
    // It was also measured inert: removing it left all 262 tests passing and the truth-scored
    // accuracy byte-identical (67.4%, false-merge 57,374, false-split 59,953), because this
    // pass only fires on the rare inversion case. It had no incident behind it either — the
    // field report in 2d8ca15 was the inversion itself, which the merge loop above fixes.
    // Do not reintroduce it, or a debounce, without a measurement showing churn is harmful.
  }

  // Do we have physical evidence the barrier came up between these two groups? Only a
  // recorded clear step counts: EVERY train in the earlier group has cleared, and the later
  // group's close falls after the LATEST of those clear steps + that train's open lag.
  // Anything else is two estimates being compared, which is what we are trying to stop
  // deciding this.
  //
  // Register #18 again, in the guard rather than the end. This used to ask only about
  // `prev[prev.length - 1]`, the final train by bestTime — so a group whose last-sorted
  // train had cleared claimed the barrier had lifted while another of its trains was still
  // short of the crossing, and the coalescing pass was blocked from joining two periods the
  // barrier never came up between. One train yet to cross means the barrier is down whatever
  // the others have done, which is why this is now an all-of rather than a one-of.
  _barrierKnownToLift(prev, next, now) {
    let liftedAt = null;
    for (const a of prev) {
      const t = a.train;
      if (!t || !t.headcode) return false;
      const cleared = this._freshClearStep(t, now);
      if (!cleared) return false;
      const at = cleared.ts + (this._getOpenLagSecs(t.direction, t.trainType, t) || 0) * 1000;
      if (liftedAt === null || at > liftedAt) liftedAt = at;
    }
    if (liftedAt === null) return false;
    const nextClose = Math.min(
      ...next.map(a => Math.min(a.predClose.getTime(), a.confClose.getTime())));
    return nextClose > liftedAt;
  }


  // start = CONFIRMED close (gated CLOSED onset). predictedStart = PREDICTED close
  // (countdown / closing-soon target); defaults to start for the legacy/no-trigger path.
  // closeConfirmed = the gating close is anchored to a physical berth strike rather than
  // a timetable estimate, so the client can show it without a confidence band instead of
  // inferring that from start === predictedStart, which is only a coincidence of the
  // current arithmetic.
  // closePending / holdingOpen (register #14) say that the corresponding time is a HELD
  // LOWER BOUND rather than a prediction: the physical trigger has not fired and the
  // projection of it has expired, so the value is "no sooner than this", recomputed against
  // now. Two consequences for a client: render it as held rather than counting it down, and
  // — for holdingOpen — keep treating the period as current past its `end`, because the
  // closure ends when the clear step lands, not when the clock runs out.
  _makePeriod(start, end, trains, predictedStart = start, closeConfirmed = false, held = {}) {
    // Determine reason
    let reason = 'single_train';
    if (trains.length > 1) reason = 'merged_consecutive';

    // Count sources
    const sources = new Set(trains.map(t => t.source));
    const hasFreight = trains.some(t => t.trainType === 'freight');
    const hasEcs = trains.some(t => t.trainType === 'ecs');

    const period = {
      start: start.toISOString(),
      predictedStart: (predictedStart || start).toISOString(),
      closeConfirmed: !!closeConfirmed,
      closePending: !!held.closePending,
      holdingOpen: !!held.holdingOpen,
      ...(held.startMin ? { startMin: true } : {}),
      ...(held.closeMin ? { closeMin: true } : {}),
      ...(held.openMin ? { openMin: true } : {}),
      ...(held.closeBehind ? { closeBehind: true } : {}),
      end: end.toISOString(),
      durationMins: Math.round((end - start) / 60000),
      reason,
      trainCount: trains.length,
      hasFreight,
      hasEcs,
      sources: [...sources],
      trains: trains.map(t => ({
        direction: t.direction,
        origin: t.origin,
        destination: t.destination,
        operator: t.operator,
        bestTime: t.bestTime.toISOString(),
        scheduledTime: t.scheduledTime?.toISOString(),
        headcode: t.headcode,
        uid: t.uid || null,
        trainType: t.trainType,
        delayMins: t.delayMins || 0,
        etaText: t.etaText,
        confidence: t.confidence,
        source: t.source,
        runsAsRequired: !!t.runsAsRequired,
        recentRunRate: typeof t.recentRunRate === 'number' ? t.recentRunRate : null,
        recentRunSeen: t.recentRunSeen || 0,
        recentRunApplicable: t.recentRunApplicable || 0,
        tdSeen: !!t.tdSeen,
        tdSeenAt: t.tdSeenAt || null,
        // The tracked train (berth-first), only where the real barrier is read (engine.js _absorb): elsewhere the
        // payload is unchanged.
        ...(this.config.liveBarrier && t.bfId != null ? { bfId: t.bfId } : {})
      }))
    };

    // Diagnostics for the held close, present ONLY while it is held. Carrying two null keys
    // on every closure instead would cost ~50 bytes x 6 closures on every 10s poll of every
    // open tab to say nothing at all, and the byte figures in CLAUDE.md have had to be
    // retracted once already. Absent rather than null is also the honest shape: a period
    // with no bound has no reason, and no moment at which one started.
    if (period.closePending) {
      if (held.closePendingReason) period.closePendingReason = held.closePendingReason;
      if (held.closePendingSince) period.closePendingSince = new Date(held.closePendingSince).toISOString();
    }
    return period;
  }

  _getCloseBefore(direction) {
    const cb = this.timing.closeBefore;
    if (typeof cb === 'object') return cb[direction] || 1.5;
    return cb || 1.5;
  }

  // Legacy MINUTES form. typeof, not `||` — an explicit 0 is a legitimate value and
  // `oa[direction] || 0.5` silently turned it into +30s, which would have made an east
  // setting of 0 a no-op.
  _getOpenAfter(direction) {
    const oa = this.timing.openAfter;
    if (oa && typeof oa === 'object') {
      return typeof oa[direction] === 'number' ? oa[direction] : 0.5;
    }
    return typeof oa === 'number' ? oa : 0.5;
  }

  // Far-out OPEN fallback in SECONDS — the BOTTOM rung of the barrier-up ladder, used only
  // until TD gives us a clear step (and, once the missing middle rung lands, only until we
  // can project one). Seconds to match every other timing constant in this config
  // (openLagSecs, safetyNetSecs, crossingLeadSecs, predictedLeadSecs); openAfter's minutes
  // are the legacy outlier, kept as the fallback so other crossings and the rollback path
  // are untouched.
  //
  // Portslade 2026-08-05: east 0s, west +35s. Measured against the clear-step-anchored open
  // over the 3 Aug audit as east median −21s / west +55s (n=100) — but deliberately rounded,
  // because that sample is STATION-anchored (LDB bestTime dominates near-term passenger)
  // while CIF trains carry a CROSSING-anchored bestTime, so no single value is strictly
  // correct for both and false precision would be misleading. Both signs read correctly
  // against the geometry: eastbound crosses the road BEFORE reaching the platform (so its
  // barrier is up at or before its station time), westbound departs the platform and then
  // crosses (so its barrier is up after).
  // Split by what THIS TRAIN'S bestTime is anchored to, because one offset cannot serve both
  // sources and the gap between them is ~60s eastbound:
  //   CIF   → bestTime is estimatedCrossingMins, or _projectBerth('XING') once a berth
  //           exists, both at/near the crossing ⇒ the open is bestTime + openLagSecs.
  //   LDBSV → bestTime is Darwin's time at Portslade STATION. Eastbound the crossing is
  //           BEFORE the platform, so the barrier is already up when bestTime arrives and
  //           the offset is NEGATIVE. Applying the CIF value here would land it 61s late.
  // Tested on 'cif' rather than on the LDB label because the poller has used both 'ldb' and
  // 'ldbsv'; anything that is not CIF is station-anchored. Accepts the older flat
  // per-direction shape too, so other crossings and the rollback path are untouched.
  _getOpenAfterSecs(direction, source) {
    const oas = this.timing.openAfterSecs;
    if (oas && typeof oas === 'object') {
      const bucket = source === 'cif' ? oas.crossingAnchored : oas.stationAnchored;
      if (bucket && typeof bucket[direction] === 'number') return bucket[direction];
      if (typeof oas[direction] === 'number') return oas[direction];
    }
    if (typeof oas === 'number') return oas;
    return this._getOpenAfter(direction) * 60;
  }

  // Per-direction/class OPEN lag (seconds) applied AFTER the TD clear step. Config
  // timing.openLagSecs.<direction>.<passenger|freight>. Class is 'freight' only for
  // trainType 'freight'; ECS and non-stopping passenger use the 'passenger' value
  // (interim, errs late = safe for an opener). Returns null when unconfigured, which
  // disables the clear-step anchor for the crossing (pure bestTime fallback).
  // A crossing with groups (ticket 11): the lag of the train's barrier-up group (or its type's), passed `t`.
  _getOpenLagSecs(direction, trainType, t) {
    const g = t ? this._groupFor(t) : null;
    if (g && typeof g.lagSecs === 'number') return g.lagSecs;
    const cfg = this.timing && this.timing.openLagSecs;
    if (!cfg || typeof cfg !== 'object') return null;
    const byDir = cfg[direction];
    if (!byDir || typeof byDir !== 'object') return null;
    const cls = trainType === 'freight' ? 'freight' : 'passenger';
    const secs = byDir[cls];
    return typeof secs === 'number' ? secs : null;
  }

  // Anchor a finalised period's END to the TD clear step of its FINAL train. Thin wrapper
  // over _periodEndInfo for callers that only want the Date.
  _anchorEndToClearStep(end, trains, now) {
    return this._periodEndInfo(end, trains, now).at;
  }

  // { at: Date, holdingOpen: bool }.
  //  - Cleared (clear step recorded, fresh): end = clearStep + openLagSecs[dir][class].
  //    Overrides the bestTime-based end in BOTH directions — earlier if the train ran
  //    early, later if it ran late (the late-running extend is the point of the feature).
  //  - Sighted but NOT yet cleared: the barrier physically cannot be up, so the period is
  //    HOLDING OPEN — `at` is a lower bound and the flag says so.
  //  - Not TD-sighted: unchanged (bestTime + openAfter fallback).
  // EVERY train in the period is consulted and the LATEST answer wins, so an intermediate
  // train's clear step still cannot shorten or open the period (a maximum cannot pull an
  // end back), but neither can an already-cleared train end it while another is still on
  // the approach. Gated entirely on timing.openLagSecs, so crossings without it keep the
  // pure fallback behaviour.
  //
  // Register #18 — why the fold, and not `trains[trains.length - 1]`.
  //
  // It used to consult only the final train, on the reasoning that the last train to arrive
  // is the last to leave. True when a closure runs one way; false the moment it does not.
  // `trains` is ordered by bestTime, which is the time at the STATION, and the platform sits
  // BEYOND the crossing eastbound and SHORT of it westbound — so in a group holding both
  // directions, station order and crossing order come apart by roughly the length of a dwell.
  //
  // Observed live 2026-08-06 14:42 BST: group [1H30 west, 2E37 east], 2E37 last by bestTime
  // but already cleared at 14:41:44, 1H30 not across until 14:42:27. The period ended on
  // 2E37's clear step (+40s = 14:42:24) and the API reported the crossing clear 21 s before
  // 1H30 crossed it. holdingOpen could not save it either — that flag was also read off the
  // final train alone. Structural rather than a near miss: the grouping joins same-direction
  // trains only on a true overlap, so essentially every merged period here alternates
  // direction and was exposed. See analysis-data/incident-2026-08-06-triple-merge.log.
  //
  // The old code floored a held end at `now + 60s` (OPEN_HOLD_FLOOR_MS). Two things were
  // wrong with that. The number was arbitrary — sized to exceed the client's poll interval
  // rather than measured — and because it was recomputed against `now` every pass, the
  // "Next Open" countdown SAT FROZEN at 60s instead of decaying, which is also how it
  // overtook the following period's close (register #15). The bound is now the class's own
  // measured openLagSecs: the barrier cannot rise until that long after a clear step that
  // has not happened. East passenger 35s, west passenger 18s — n=11, 31 Jul.
  //
  // What made the flat floor load-bearing was never the countdown, it was the STATE: an
  // `end` in the past stops the period being current, and the app declares the crossing
  // clear with a train still on it. That is what holdingOpen fixes, at its three readers —
  // which is what lets the bound here be the honest small number instead of a safe big one.
  //
  // Cannot hold forever: _mergeTrains drops a sighted timetable train SIGHTING_DROP_GRACE_MS
  // (3 min) past its projected crossing, drops a timetable train once it has crossed and its
  // barrier is up and a board train once its clear step has expired, and a period with no
  // trains ceases to exist. Before the board half of that (2026-11-20) a board train held for
  // as long as the board listed it.
  _periodEndInfo(end, trains, now) {
    const plain = (at) => ({ at, holdingOpen: false });
    if (!this.timing || !this.timing.openLagSecs) return plain(end);
    const named = (trains || []).filter(t => t && t.headcode);
    if (!named.length) return plain(end);

    // Latest `at` wins; holdingOpen is the OR, because a period must stay current while ANY
    // of its trains is yet to clear — even when that train's held bound is not the maximum.
    let at = null, holdingOpen = false;
    for (const t of named) {
      const info = this._trainEndInfo(end, t, now);
      if (at === null || info.at.getTime() > at.getTime()) at = info.at;
      if (info.holdingOpen) holdingOpen = true;
    }
    return { at, holdingOpen };
  }

  // One train's contribution to the period end. `end` is the group's raw maximum openPred,
  // used as this train's fallback when TD can tell us nothing sharper about it.
  _trainEndInfo(end, train, now) {
    const plain = (at) => ({ at, holdingOpen: false });

    const cleared = this._freshClearStep(train, now);
    if (cleared) {
      const lagSecs = this._getOpenLagSecs(train.direction, train.trainType, train);
      if (lagSecs != null) return plain(new Date(cleared.ts + lagSecs * 1000));
      return plain(end); // configured direction/class missing a value — safe fallback
    }

    // No clear step yet. PROJECT one from wherever TD has the train, and reopen at
    // projectedClear + the same openLagSecs the real anchor would use — so the estimate
    // sharpens berth by berth instead of sitting on a placeholder.
    const lagSecs = this._getOpenLagSecs(train.direction, train.trainType, train);
    const proj = this._projectCrossing(train, now);
    if (proj && lagSecs != null) {
      const at = proj.ts + lagSecs * 1000;
      // A live projection is a real prediction and is used as-is. An EXPIRED one (the train
      // should have crossed by now and has not) has been falsified, so fall back to the
      // bound: at least one open lag from now, and holding until the clear step lands.
      if (!proj.expired && at > now.getTime()) return plain(new Date(at));
      return { at: new Date(now.getTime() + lagSecs * 1000), holdingOpen: true };
    }

    // No projection available (no live position, or no transit sample for this class):
    // a TD-sighted train that has not cleared still holds the period, on the same bound.
    if (this._seenToday(train.headcode, train.scheduledTime || train.bestTime)) {
      const floorMs = now.getTime() + (lagSecs != null ? lagSecs * 1000 : 0);
      if (end.getTime() < floorMs) return { at: new Date(floorMs), holdingOpen: true };
    }
    return plain(end);
  }

  // Recompute everything
  _recompute() {
    const now = new Date();
    if (this.ahead) this.ahead.begin(now.getTime());
    do {
      const merged = this._mergeTrains(now);
      this.closurePeriods = this._computeClosures(merged, now);
    } while (this.ahead && !this.ahead.enough(now.getTime()));
    // The instant the closures were worked out: a time that moves on with the clock (a minimum, a held bound) is
    // "now + X" as of this moment (push.js compares those by X).
    this.computedAt = now.getTime();

    const oldState = this.state;
    this.state = this._deriveState(now);

    if (this.state !== oldState) {
      this.lastStateChange = now;
      logger.logState(this.id, oldState, this.state, 'recompute');
    }

    this._scheduleHoldTick();
  }

  // Keep recomputing on the clock for as long as the passage of time alone can change the
  // answer, and stop as soon as it cannot.
  //
  // WHEN. Three conditions, all of them "a number on screen is now-relative":
  //   holdingOpen   the reopen time is a bound of one open lag from now  (register #14)
  //   closePending  the close countdown is a bound of one class lag from now
  //   state != OPEN CLOSED / CLOSING_SOON — the gated close can itself be a held bound
  //                 (see _confirmedCloseTime's upstream / never-sighted holds), and that
  //                 one decides BARRIERS DOWN rather than a countdown, so a stale copy
  //                 fires the gate early rather than merely reading wrong.
  //
  // WHY NOT ALWAYS. A quiet crossing has nothing now-relative in its payload, so ticking
  // would be pure cost. Measured 10.3 ms per recompute against a full CIF day (900
  // services, of which _mergeTrains is 9.3 ms), so 1 Hz is ~1% of one core while it runs
  // — and it runs only around a closure, not all day.
  //
  // WHY NOT PER REQUEST. Tempting (zero cost when nobody is looking) and rejected:
  // getApiState is a pure reader by design — the comment on its derived fields says so —
  // and making an HTTP request trigger a 10 ms recompute puts that work on a public
  // endpoint. This also keeps `state` and the state log honest during a hold, which a
  // request-driven refresh would only do while someone happened to be polling.
  _scheduleHoldTick() {
    const nowRelative = this.state !== 'OPEN' ||
      this.closurePeriods.some(p => p.holdingOpen || (p.closePending && !this._fixedHolds.has(p)));
    if (!nowRelative) {
      if (this._holdTimer) { clearTimeout(this._holdTimer); this._holdTimer = null; }
      return;
    }
    if (this._holdTimer) return;                 // already ticking; don't stack timers
    this._holdTimer = setTimeout(() => {
      this._holdTimer = null;
      this._markDirty();                         // coalesces with any TD event in the same tick
    }, HOLD_TICK_MS);
    // Never hold the process open for this: it is a refresh of something already computed.
    if (typeof this._holdTimer.unref === 'function') this._holdTimer.unref();
  }

  // Derive the live state from the computed closure periods at `now`.
  //  - CLOSED is gated on the CONFIRMED close (p.start = strike-based, or the conservative
  //    backstop) so the crossing never shows CLOSED straight off the timetable before the
  //    approach strike (or safety net) confirms it.
  //  - CLOSING_SOON uses the PREDICTED close (p.predictedStart) so the countdown / soon
  //    banner reflects the display prediction (which leads the confirmed close).
  // Since confirmedClose ≤ predictedClose (equal once struck), CLOSED never precedes the
  // period start test, and the countdown never passes zero before CLOSED shows.
  _deriveState(now) {
    const closeTarget = (p) => new Date(p.predictedStart || p.start);
    const currentClosure = this.closurePeriods.find(p => this._isCurrent(p, now));
    if (currentClosure) return 'CLOSED';

    // Pick the next period by whether it has STARTED, not by whether its predicted
    // close is still ahead. Since safetyNet < predictedLead eastbound, there is a window
    // where predictedStart has passed but the gating start has not; keying off
    // closeTarget skipped such a period entirely and reported OPEN moments before the
    // barrier came down — in exactly the window the state log exists to capture.
    const nextClosure = this.closurePeriods.find(p => new Date(p.start) > now);
    if (nextClosure && (closeTarget(nextClosure) - now) <= CLOSING_SOON_WINDOW_MS) {
      return 'CLOSING_SOON';
    }
    return 'OPEN';
  }

  // Is this period the one we are IN? The end test is `holdingOpen ? still open : clock`,
  // and that distinction is the whole point of the flag (register #14).
  //
  // A period whose end is a HELD bound has not finished when that bound passes — the train
  // has not performed its clear step, so the barrier is physically still down. Testing the
  // clock alone dropped the period at three separate sites (here, the getApiState filter,
  // and PREDICT.derive on the client), each of which would then report the crossing CLEAR
  // with a train on it. That false-clear is the reason the old code floored the end at a
  // flat 60s; gating on the trigger instead is what lets the bound be the measured open lag.
  //
  // Bounded by _mergeTrains dropping a sighted train 3 min past its projected crossing: the
  // period loses its trains and ceases to exist, so a hold cannot outlive the train.
  _isCurrent(p, now) {
    const t = now instanceof Date ? now.getTime() : now;
    return t >= Date.parse(p.start) && (p.holdingOpen || t <= Date.parse(p.end));
  }

  // Every close and open TRIGGER, with its position on the approach chain. Serves the
  // observer's strip map (a field tool: "where on the ground does the barrier actually
  // start moving?").
  //
  // The PLACEMENT is computed here, not in the app, and that is the point. A trigger is
  // "berth B + N seconds", so where it sits between the drawn berths depends on the same
  // per-class transit table the prediction uses — and a copy of that table in the frontend
  // would drift away from the predictor the first time either is recalibrated. Config
  // change, deploy, map moves. Nothing to keep in step by hand.
  //
  // Walks the chain from the anchor berth, spending `offsetSecs` against each measured leg,
  // and reports where it runs out: { from, to, fraction }. This is the same arithmetic the
  // close rule performs, read positionally instead of temporally.
  //
  // Note what the numbers say: every east class fires 137-149s before the train reaches the
  // crossing and every west class at 92s (west offsets are DERIVED as transit − 92), yet
  // they land in different gaps — a Southwick stopper's 0006 is 246s from the road, a
  // fast's is 96s. Same instant-before-crossing, different place on the ground. That is
  // real, and it is why the anchor berth is per class in the first place.
  getTriggers() {
    const td = this.config.td || {};
    const ct = (this.timing && this.timing.closeTrigger) || {};
    const out = { crossingId: this.id, close: [], open: [], chain: {}, clear: {} };

    for (const direction of this.slots) {
      const dirCfg = td[direction];
      if (!dirCfg) continue;
      const chain = Array.isArray(dirCfg.approachChain) ? dirCfg.approachChain : [];
      out.chain[direction] = chain.concat(['XING']);
      out.clear[direction] = dirCfg.clear || null;

      const c = ct[direction] || {};
      const classes = c.classes || {};
      for (const [cls, spec] of Object.entries(classes)) {
        if (!spec || !spec.berth) continue;
        // Resolve the offset exactly as _closeAnchor does — explicit where east calibrated
        // one, derived from transit − crossingLeadSecs where west did not — by asking
        // _closeAnchor itself with a stub train, so the two can never disagree.
        const anchor = this._closeAnchor({ direction, trainType: cls === 'freight' ? 'freight' : 'passenger',
                                           forceClass: cls });
        let offsetSecs = anchor && anchor.berth === spec.berth ? anchor.offsetSecs : null;
        if (offsetSecs === null && typeof spec.offsetSecs === 'number') offsetSecs = spec.offsetSecs;
        if (offsetSecs === null) continue;               // no sample for this class+berth
        if (typeof c.minAfterStrikeSecs === 'number') offsetSecs = Math.max(offsetSecs, c.minAfterStrikeSecs);

        const toXing = this._transit({ direction, forceClass: cls }, spec.berth, 'XING');
        out.close.push({
          direction, trainClass: cls, berth: spec.berth, offsetSecs,
          derived: !!(anchor && anchor.derived),
          transitToCrossingSecs: toXing ? toXing.secs : null,
          transitSdSecs: toXing ? toXing.sdSecs : null,
          sampleN: toXing ? toXing.n : null,
          // Seconds before the train reaches the crossing that this trigger fires.
          firesSecsBeforeCrossing: toXing ? toXing.secs - offsetSecs : null,
          place: this._placeOnChain(direction, cls, spec.berth, offsetSecs)
        });
      }

      // OPEN triggers: the clear step + the measured per-class open lag. Position is the
      // client's to draw — the transit table only measures the approach, so the observer
      // places these on its own post-crossing (tac) axis from the same lag value.
      const lags = (this.timing && this.timing.openLagSecs && this.timing.openLagSecs[direction]) || {};
      for (const [cls, secs] of Object.entries(lags)) {
        if (typeof secs !== 'number') continue;
        out.open.push({
          direction, trainClass: cls, lagSecs: secs,
          clearStep: dirCfg.clear || null,
          clearBerth: dirCfg.clear ? dirCfg.clear.to : null
        });
      }
    }
    return out;
  }

  // Walk `offsetSecs` of measured travel downstream from `berth`, and report where it runs
  // out as a fraction of the leg it lands in. Returns null when the legs aren't measured.
  _placeOnChain(direction, cls, berth, offsetSecs) {
    const chain = (this._tdFor(direction) || {}).approachChain;
    if (!Array.isArray(chain)) return null;
    const nodes = chain.concat(['XING']);
    let i = nodes.indexOf(berth);
    if (i === -1) return null;
    let remaining = offsetSecs;
    while (i < nodes.length - 1) {
      const leg = this._transit({ direction, forceClass: cls }, nodes[i], nodes[i + 1]);
      if (!leg) return null;
      if (remaining <= leg.secs) {
        return { from: nodes[i], to: nodes[i + 1],
                 fraction: leg.secs > 0 ? remaining / leg.secs : 0, legSecs: leg.secs };
      }
      remaining -= leg.secs;
      i++;
    }
    // Past the crossing — a rule that fires after its own train has crossed. Should not
    // happen (offsets are chosen to stay feasible) but the map must not silently drop it.
    return { from: 'XING', to: 'XING', fraction: 0, legSecs: 0, beyondCrossing: true };
  }

  // Get the full state for the API
  getApiState(limit = DEFAULT_CLOSURE_LIMIT) {
    const now = new Date();
    const upcoming = this.closurePeriods.filter(p => p.holdingOpen || new Date(p.end) > now);
    const current = upcoming.find(p => this._isCurrent(p, now));
    const next = upcoming.find(p => new Date(p.start) > now);

    return {
      crossingId: this.id,
      name: this.config.name,
      road: this.config.road,
      // Derived per request. closurePeriods only changes on _recompute (LDB poll / TD
      // event), but the passage of time alone changes which period is current — so a
      // stored value goes stale between events while currentClosure/nextClosure below
      // are evaluated against request time, and the two disagreed.
      state: this._deriveState(now),
      lastStateChange: this.lastStateChange.toISOString(),
      currentClosure: current || null,
      nextClosure: next || null,
      upcomingClosures: upcoming.slice(0, limit),
      closureCount: upcoming.length,
      nextCloseTime: next ? next.start : null,
      nextOpenTime: current ? current.end : (next ? next.end : null),
      trainSources: {
        ldb: this.ldbTrains.length,
        cif: this.scheduleTrains.filter(t => {
          const est = this._scheduleTimeToDate(t.estimatedCrossingMins, t);
          return est && est > now;
        }).length
      },
      lastRefresh: new Date().toISOString()
    };
  }
}

module.exports = CrossingState;
