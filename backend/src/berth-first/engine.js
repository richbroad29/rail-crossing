'use strict';

// The berth-first engine (docs/berth-first-design.md; docs/berth-first-v1-plan.md §2, step 4).
//
// Closures come only from trains the berths have seen (design §1, D1). Its parts:
//   tracker.js   follows every train berth by berth across the crossing's areas;
//   routes.js    the learned routes: which way a train is going, how far it is from the crossing;
//   link.js      which timetable or board entry a tracked train is;
//   timing.js    today's closure timing, copied (decision 2), told which trains to time.
// What it decides, every recompute, for each train the tracker has:
//   APPROACHING  on a route in, not moving away from the crossing: its timetable/board entry (or, with
//                none, a train made from what the berths know) goes to the timing;
//   STALLED      on a route in but past its berth's stall threshold BEFORE the berth that brings the barrier
//                down (design §5.6): not timed, listed as Delayed; it re-enters APPROACHING when it moves.
//                At or after that berth the barrier is already down, so it stays timed ("Train held"),
//                unless it has not moved for HELD_MAX_MS and 3x the threshold: then it is a left-over label
//                (a lost step left a copy behind: 3S93's stale copy in Portslade's 0005, 19 Nov) — STALE;
//   POSSIBLE     on a route but outside its last junction, with no timetable or board entry saying it will
//                cross (design §5.1, D13): not timed; it becomes APPROACHING once inside the junction;
//   CROSSED      made the clear step in the last few minutes: kept, the barrier may still be down for it;
//   UNCONFIRMED  last placed before a gap in the feed (an outage, or a restart whose downtime was as long): it
//                may have moved anywhere unseen, so it is neither timed nor listed until it moves again;
//   anything else (off the routes, backing out of the approach, a label that never stepped) is not timed.
// OUTAGE AND RESTART (design §5.11, §5.12, D7, D23; step 5). While any area the routes cross is silent past its
// limit (feed-health.js), while a fresh start has not yet replayed the logged last hour (restoreFromLog) and
// loaded the timetable, and for a settling time after a gap, the engine publishes no closures, no countdowns and
// no forecasts — only `unavailable`, with the agreed message. Its own state keeps updating underneath.
// A timetable or board train the berths have NOT seen is a FORECAST and never makes a closure (D14). It is
// listed on its own (api.berthFirst.forecast) with the time the timing would give it — "around HH:MM" — and
// becomes NOT YET SEEN once it is past the latest moment the berths should have shown it (design §5.8; v1
// has no status check, so that is the safe default and its berths still bring it back, D5).
//
// Inputs are its own copies (engines.js). It must never reach back into the serving engine.

const { BerthTracker, isHeadcode } = require('./tracker');
const { compileRoutes } = require('./routes');
const { linkEntries, entryKey, LATE_MS, EARLY_MS } = require('./link');
const ClosureTiming = require('./timing');
const { trainTypeOf } = require('../train-type');
const { parseLondonWallClock, londonDateStamp } = require('../time-utils');
const { FeedHealth, OUTAGE_MESSAGE } = require('./feed-health');
const { stationFor } = require('../schedule-parser');
const { LiveBarrier } = require('./live-barrier');
const { StillToCome } = require('./still-to-come');
const { compileLogic } = require('../groups/logic');
const { TrainGroups, project, minsToMs } = require('./groups');
const { goesElsewhere, RunHistory } = require('./unlinked');
const { forecastTimes } = require('./forecast');
const { OwnOrder } = require('./own-order');
const { LookAhead } = require('./look-ahead');

const CROSSED_KEEP_MS = 10 * 60e3;     // a train is kept this long after its clear step (barrier-up lags are < 1 min)
const STALL_DEFAULT_SECS = 300;        // a berth with too few trains for a measured stall threshold
const HELD_MAX_MS = 10 * 60e3;         // a train past its trigger berth longer than this (and 3x the threshold) is a left-over label
// Two entries of one number, the same way: one train? By their booked times where both have one, else by when they cross.
const SAME_TRAIN_MS = 30 * 60e3, SAME_BOOKED_MS = 10 * 60e3;
const sameTrain = (a, b) => {
  if (!a.headcode || a.headcode !== b.headcode || a.direction !== b.direction) return false;
  const ms = v => (v ? new Date(v).getTime() : NaN), booked = Math.abs(ms(a.scheduledTime) - ms(b.scheduledTime));
  return Number.isFinite(booked) ? booked <= SAME_BOOKED_MS : Math.abs(ms(a.bestTime) - ms(b.bestTime)) < SAME_TRAIN_MS;
};
const DEADLINE_BUFFER_MS = 2 * 60e3;   // allowance past the latest a forecast train should have appeared
const PLACED_MS = 3 * 60e3;            // a forecast row this near its barrier-down time says where its train is (_markStanding); the page needs it from 90 s
const BEST_TIME_FLOOR_MS = 30e3;       // as the classic timing: never a crossing time in the past
const RUN_IDLE_MS = 30 * 60e3;         // a train out of view this long (or gone from the tracker) has ended its run (run records)
const RUN_STATES = new Set(['approaching', 'possible', 'stalled', 'off', 'crossed']);
// After a gap in the feed, how long predictions wait for the trains that entered unseen to make a step and show
// themselves (an entry placed before the gap counts only once it moves). Measured 24 Nov (fixab/why/s5sweep.sh cut,
// s5score.js): 84 ten-minute cuts of LA+TB, 6 a day over 10-23 Nov, scored on the 1 s page against the same engine
// uncut. Crossings it then missed that the uncut engine caught, and seconds of BARRIERS DOWN missing, by settle:
// 0 s 12 / 1,134 s; 60 s 1 / 310 s; 120 s 1 / 90 s; 180-300 s 1 / 75 s. The 1 left is the 19 Nov describer fault.
const RECOVERY_SETTLE_MS = 120e3;

// The real barrier (live-barrier.js; rules agreed by Rich 2 Dec 2026).
const CLOSE_FINISH_MS = 10e3;          // rule 2: a close countdown with less than this left when the barrier comes down finishes
const LINK_MS = 5 * 60e3;              // rules 2, 6: the closure the barrier came down for is due within this (else: no train expected)
// Rules 5 and S2's holds, which decide the trains the real closure is down for, are per crossing and measured: the
// definition's liveBarrier.holdForNextSecs (this.holdBeforeUpMs, this.holdOverdueMs; Yapton's from 6 Dec, see its
// definition). The loader refuses a crossing whose block lacks them (crossing-definitions.js liveBarrierProblems).
const CROSSED_UP_HELD_MS = 2e3;
const CLOSING_SOON_WINDOW_MS = 90e3;   // = timing.js and the page's own (shared/predict.js CLOSING_SOON_MS)        // rule 7: a train past the crossing with the up bit on at least this long = the signal missed something

// The steps in towards the crossing along each direction's approach chain (td.<dir>.approachChain, nearest last, then
// the clear step's from-berth), as AREA:BERTH pairs: a label moving along them is a train (tracker APPROACH_STEPS_TRAIN).
function approachStepsOf(config) {
  const td = (config && config.td) || {}, out = [];
  for (const d of Object.keys(config.directions || {})) {
    const c = td[d] || {};
    const chain = (c.approachChain || []).slice();
    if (c.clear && c.clear.from && chain[chain.length - 1] !== c.clear.from) chain.push(c.clear.from);
    for (let i = 1; i < chain.length; i++) out.push([`${td.area}:${chain[i - 1]}`, `${td.area}:${chain[i]}`]);
  }
  return out;
}

class BerthFirstEngine {
  constructor(id, config, routesFile) {
    this.id = id;
    this.config = config;
    this.engine = 'berth-first';
    this.readsServiceDate = true;     // reads each timetable entry on its own date: takes the next day's early ones (engines.js)
    this.routesFile = routesFile || { areas: [] };
    this.areas = new Set(this.routesFile.areas || []);
    this.routes = this.routesFile.directions ? compileRoutes(this.routesFile) : null;
    this.tracker = new BerthTracker({
      sameBerths: this.routes ? this.routes.sameBerths : [],
      preferArea: this.routes ? this.routes.preferArea : null,
      knownSteps: this.routes ? this.routes.steps : [],
      approachSteps: approachStepsOf(config),
      onEvent: ev => {
        if (ev.type === 'skip') this._inferredStep(ev);
        else if (ev.type === 'merge' && ev.dropped) { this.timing.reownBerthRecords(ev.dropped.id, ev.entry.id); this._keepCrossings(ev.entry, ev.dropped); this._mergeRuns(ev.entry.id, ev.dropped.id); }
        else if (ev.type === 'move') this._noteCrossing(ev);
      }
    });
    this.timing = new ClosureTiming(id, config);
    this.fixes = new Set(config.engineFixes || []);   // crossing-definitions.js ENGINE_FIXES: off where the definition doesn't name them
    this.order = this.fixes.has('inOrder') ? new OwnOrder(this.timing) : null;   // each run's list of crossings, ticked off as it makes them
    // The crossing's groups (definition `groups`, written from the logic tool; ticket 11): each train's barrier-down and
    // barrier-up group, read at every berth step, gives the timing its trigger, offset, lead and lag. The definition
    // loader has already refused a crossing whose groups fail the checks; null for a crossing without groups.
    this.groups = null;
    this.groupOfId = new Map();       // tracked train id -> its groups, as last read
    if (config.groups) {
      const { logic, problems } = compileLogic(config, this.routesFile);
      if (!logic) throw new Error(`crossing ${id}: groups refused: ${problems.join('; ')}`);
      this.cancelledStops = new Set();   // `uid|ssd|TIPLOC`: stops the station boards have cancelled (updateCancelledStops)
      const skip = config.skippedStops, sch = config.schedule || {};
      this.groups = new TrainGroups(logic, this.routes, this.routesFile, { aheadGone: this.fixes.has('aheadGone'),
        skipped: skip ? { dirs: new Set(skip), stationOf: d => stationFor(sch.tiploc_station, d), cancelled: (cif, tpl) => this.cancelledStops.has(`${String(cif.uid || '').trim()}|${cif.serviceDate}|${tpl}`) } : null });
      this.timing.groupTriggers = logic.triggers;
    }
    // The real barrier, where the feed reports it (definition liveBarrier: { area, crossing, holdForNextSecs }); null
    // elsewhere. Its two holds, never a default and never another crossing's (crossing-launch skill):
    //   beforeUp  while the barrier is down and its barrier-up estimate is still ahead, a later closure of the estimates
    //             due within this of that estimate stays in the real closure (_ownRun, S2); beyond it, it is let go
    //   overdue   once the real closure has none of its own left to wait for -- its last train has passed the crossing
    //             (its closure leaves the estimates at the clear step, about its open lag before that estimate), or
    //             that estimate has passed with the barrier still down -- the next closure due within this of now is
    //             the one the barrier is held for (_absorb, rule 5). Acting at the last train's pass, not waiting for
    //             the estimate, measured better at Yapton (ticket 17, 6 Dec: waiting left the barrier down more than
    //             10 s after the time shown more often 2-5 min out, where the barrier was held for the next train)
    this.barrier = config.liveBarrier ? new LiveBarrier(config.liveBarrier) : null;
    if (this.barrier) {
      const h = config.liveBarrier.holdForNextSecs || {};
      if (!Number.isFinite(h.beforeUp) || !Number.isFinite(h.overdue)) throw new Error(`crossing ${id}: liveBarrier.holdForNextSecs { beforeUp, overdue } missing (measured per crossing)`);
      this.holdBeforeUpMs = h.beforeUp * 1e3;
      this.holdOverdueMs = h.overdue * 1e3;
    }
    // The times the page is given for the closures still to come, while the real barrier is up (still-to-come.js); null where
    // the crossing's liveBarrier block has neither of its numbers.
    const lb = config.liveBarrier || {};
    this.stillToCome = lb.whenTimePasses || lb.shortestAheadSecs ? new StillToCome(lb) : null;
    this.real = null;                 // the closure the real barrier is down for: { start, ids, end, trains, holdingOpen }
    // Unlinked trains, steps 2 and 3 (unlinked.js, ticket 26 part 4): the history of this crossing's runs (loadRunHistory,
    // at startup, from the run log), the runs open now (one per train and direction), and where each ended run goes
    // (runLog: a function, set by index.js; null = kept in the history only). One decision per train per berth.
    this.history = new RunHistory();
    this.runs = new Map();            // `${id}|${dir}` -> the run record being built
    this.runLog = null;
    this.decided = new Map();         // `${id}|${dir}|${berth}|${label}` -> steps 2-3 decision
    // The trains Network Rail has cancelled today (src/cancellations.js), given to every engine by engines.js; null: none known.
    this.cancellations = null;
    this.links = new Map();           // entry record → { id, expectedMs }
    this.linkedKeys = new Map();      // tracked train id → Set of the entries (link.js entryKey) it has been linked to
    this.forecast = [];               // the timing's trains the berths have not seen, as last selected
    this.view = [];                   // the tracked trains as last classified
    // Outage and restart (step 5). Until restoreFromLog has run (index.js, at startup, before the feed) and a
    // timetable has arrived, the engine is still starting and publishes nothing.
    this.health = new FeedHealth(this.routesFile.areas || [], this.routesFile.feedHealth || {}, Date.now());
    this.startedAt = Date.now();
    this.rebuilt = null;              // { events, sources, from, to, lastRx } once the logged last hour is replayed
    this.scheduleLoaded = false;
    this.settleMs = RECOVERY_SETTLE_MS;
    const engine = this;
    this.timing.bf = {
      entry: rec => engine.links.get(rec) || null,
      inView: headcode => !!headcode && engine.view.some(v => v.headcode === headcode || (v.headcodes && v.headcodes.includes(headcode))),
      select: (merged, now) => engine._select(merged, now),
      lost: id => !engine.tracker.has(id),
      group: id => engine.groupOfId.get(id) || null,
      // When tracked train `id` will strike `berth` (its barrier-down group's trigger, or 'XING': the clear step), from its
      // group's timings and the berth it is in (ticket 17), or null (no timings, not covered: the copy's own rules).
      project: (id, berth, nowMs) => engine._project(id, berth, nowMs),
      // Has tracked train `id` stood in `berthKey` since `ts` or before (it is there now and entered no later)?
      stoodIn: (id, berthKey, ts) => { const e = engine.tracker.byId(id); return !!e && e.key === engine.tracker.canon(berthKey) && e.enteredAt <= ts; },
      // The berths tracked train `id` has entered after `ms`, oldest first: [[berth key, entered ms], ...] ([] if none,
      // null if it isn't tracked). The past-trigger guard reads it (timing.js _pastTriggerCap).
      stepsSince: (id, ms) => { const e = engine.tracker.byId(id); return e ? e.path.filter(([, t]) => t > ms) : null; },
      // A timetable entry the berths have not seen, on a crossing with groups: when it should cross by its board or
      // timetable time (ticket 25, part 4), unmoved; the timing keeps it listed until then, not its booked time. null
      // elsewhere (the timing's own rules, unchanged).
      forecastCross: (entry, nowMs) => { const f = engine._forecastTimes(entry, entry && entry.direction, nowMs); return f ? f.rawCrossMs : null; }
    };
    if (this.fixes.has('lookAhead')) this.timing.ahead = new LookAhead(this);
    // Every recompute of the timing, however it was triggered (a poll, its own TD events, the hold tick),
    // first brings the links up to date with the tracker.
    const recompute = this.timing._recompute.bind(this.timing);
    this.timing._recompute = () => { engine._relink(new Date()); recompute(); engine._changed(); };
    // Who to tell when the closures may have changed (push.js): after every recompute, however triggered (a poll, a berth
    // event, the hold tick, a barrier event), once per tick however many recomputes it held.
    this._listeners = new Set();
    this._notifyScheduled = false;
    this._offerLive();
  }

  // fn() is called (on the next tick) after the closures may have changed. Returns a function that stops it.
  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }

  _changed() {
    if (!this._listeners.size || this._notifyScheduled) return;
    this._notifyScheduled = true;
    setImmediate(() => {
      this._notifyScheduled = false;
      for (const fn of this._listeners) {
        try { fn(); } catch (e) { console.error(`[${this.id}] change listener failed: ${e && e.message}`); }
      }
    });
  }

  get state() { return this.timing.state; }
  get ldbTrains() { return this.timing.ldbTrains; }
  get scheduleTrains() { return this.timing.scheduleTrains; }

  ownsTdArea(area) { return this.areas.has(area); }

  updateLdbTrains(trains) { this.timing.updateLdbTrains(trains || []); }

  // Which way a departure-board train is going, from this crossing's timetable (src/direction.js step 1; asked by the board
  // poll, index.js pollAll). The copied timing's own lookup, on its entries' own dates (a next-day entry before 04:30 too).
  timetableDirection(q) { return this.timing.timetableDirection(q); }

  // Darwin's departure board (ticket 25, part 2): the stations this crossing's groups have board steps for (the last
  // stations trains call at before the crossing: definition groups ... timings.board), and their rows as the logger's
  // table last gave them (src/darwin-board.js; { TIPLOC: [{ rid, uid, ssd, booked, ptd, et, at, delayed }] }, times as
  // Darwin wrote them). Only for trains the berths have NOT seen (berth-first; part 4 reads them). A crossing without
  // groups asks for nothing.
  boardStations() {
    const out = new Set();
    const add = tm => { if (tm && tm.board) for (const s of tm.board.keys()) out.add(s); };
    for (const D of Object.values((this.groups && this.groups.logic.dirs) || {})) {
      for (const T of Object.values(D.types || {})) {
        add(T.timings && T.timings.down);
        for (const g of Object.values((T.down && T.down.groups) || {})) add(g.timings);
      }
    }
    return [...out].sort();
  }
  updateDarwinBoard(stations) {
    const byKey = new Map();
    let n = 0;
    for (const [tpl, rows] of Object.entries(stations || {})) {
      for (const r of rows || []) { if (!r || !r.uid) continue; byKey.set(`${r.uid}|${r.ssd}|${tpl}`, r); n++; }
    }
    this.darwin = { byKey, rows: n, version: ((this.darwin && this.darwin.version) || 0) + 1 };
    this.timing._recompute();
  }
  // The stops the station boards have cancelled (definition skippedStops; live-crossings ticket 22): the stations a direction
  // with it on asks about are its own station and the ones booked before it, and { TIPLOC: [[uid, ssd], ...] } as last answered.
  cancelledStations() {
    const skip = this.config.skippedStops, sch = this.config.schedule || {}, out = new Set();
    for (const d of (this.groups && skip) || []) for (const s of [stationFor(sch.tiploc_station, d), ...((sch.tiplocsBefore || {})[d] || [])]) if (s) out.add(s);
    return [...out].sort();
  }
  updateCancelledStops(stations) {
    this.cancelledStops = new Set();
    for (const [tpl, l] of Object.entries(stations || {})) for (const [uid, ssd] of l || []) this.cancelledStops.add(`${uid}|${ssd}|${tpl}`);
    this.timing._recompute();
  }
  // The board row of train `uid` (its schedule start date `ssd`, London) at station `tpl`, or null.
  darwinRow(uid, ssd, tpl) { return (this.darwin && this.darwin.byKey.get(`${uid}|${ssd}|${tpl}`)) || null; }
  // The board poll's cancelled services (design §5.5): a train the berths have whose stop at the crossing's station
  // is cancelled runs through it. Replaced on every poll, as the board itself is.
  // GET /crossing/:id/live and /triggers (api.js), for a crossing whose page draws the berth chain (presentation.chain:
  // Portslade's feedback form and observer app). The copied timing keeps both; offered from the constructor, so that a
  // crossing without the chain (Yapton) still answers "not offered".
  _offerLive() {
    if (!(this.config.presentation && this.config.presentation.chain)) return;
    this.getLiveTrains = now => this.timing.getLiveTrains(now);
    this._getLiveTtlMs = () => this.timing._getLiveTtlMs();
    this.getTriggers = () => this.timing.getTriggers();
  }

  updateLdbCancelled(services) { this.ldbCancelled = Array.isArray(services) ? services : []; this.timing.ldbCancelledCount = this.ldbCancelled.length; }
  // Each entry is stamped with the London date it was parsed for (production parses, then loads, at once; an entry
  // that already carries one keeps it), so its minutes are read from that date even after midnight (timing.js
  // _scheduleTimeToDate, BERTH-FIRST 4).
  // `days` (optional): the timetable's step 1 facts for this crossing (schedule-parser timetableDays; ticket 26 part 3):
  // which headcodes cross here each way, and which have an entry that visits the area and doesn't, on the day before,
  // the day and the next day. Left as they were when not given.
  updateScheduleTrains(trains, days) {
    this.scheduleLoaded = true;
    if (days !== undefined) this.ttDays = days || null;
    const day = londonDateStamp();
    this.timing.updateScheduleTrains((trains || []).map(t => (t && !t.serviceDate ? { ...t, serviceDate: day } : t)));
  }

  // Every berth event the listener emits (index.js / engines.js fan each out to every engine): the
  // tracker takes those of the routes' areas, the copied timing those of the crossing's own area.
  recordTdEvent(evt) {
    if (!evt) return false;
    if (this.ownsTdArea(evt.area)) this.health.heard(evt.area, Date.parse(evt.ts), Date.now());
    const taken = this._takeEvent(evt);
    if (this.barrier) this._crossedUnderUp(evt);
    if (this.stillToCome) this._noteStep(evt);
    return taken;
  }

  // ---- the real barrier (live-barrier.js, rules 1-7) ----

  // A decoded S-Class event (td-listener 'barrier', engines.js). Only the crossing's own; others are ignored.
  recordBarrierEvent(ev) {
    if (!this.barrier) return false;
    const now = Date.now();
    this._barrierFeedCheck(now);
    const wasTrusted = this.barrier.trusted;
    // The countdowns the page is being shown at this moment, before the event changes them (rule 2).
    const before = this._countdowns(now);
    const r = this.barrier.event(ev, now);
    if (!r) return false;
    if (this.groups) this.groups.changed();   // the barrier's last up / down is a fact now (ticket 11)
    if (this.barrier.trusted && (r.changed || !wasTrusted)) {
      if (this.barrier.state === 'down') this._barrierDown(now, before);
      else this._barrierUp();
    }
    this._recompute();
    return true;
  }

  // Rule 2: Barriers down at once, unless the close countdown had under CLOSE_FINISH_MS left: then at its end.
  _barrierDown(now, before) {
    const c = before.close;
    const start = c != null && c > now && c - now < CLOSE_FINISH_MS ? c : now;
    this.real = { start, ids: new Set(), end: null, trains: [], holdingOpen: false };
  }

  // Rule 4: Crossing clear at once, however little the open countdown had left. The trains that crossed are dropped
  // from the timing (_select); one that has not stays, as the next closure. (Until 11 Dec 2026 a countdown with under
  // 7 s left finished first; with barrier-up timed to the raise start (Yapton ticket 07, fix 1) that held the page DOWN
  // after the barrier had started rising on 2 closures in 3: 8.2 min a day over 26-29 Nov, 0.9 without it. Rich agreed.)
  _barrierUp() {
    this.real = null;
  }

  // Rule 7: a train that steps past the crossing while the signal has said "up" for a while means the signal has
  // missed something (11 Nov 10:49-10:55: byte 09's messages lost). Back to the estimates until it next reports down.
  _crossedUnderUp(evt) {
    if (!this.barrier.trusted || !this.routes || evt.event !== 'CA' || !evt.from || !evt.to) return;
    const from = this.tracker.canon(`${evt.area}:${evt.from}`), to = this.tracker.canon(`${evt.area}:${evt.to}`);
    if (!this.routes.clears.some(c => c.from === from && c.to === to)) return;
    // Only a train the tracker followed in: not the other area's late second report of a step already made, which
    // the tracker takes for a train appearing from nowhere (LA reports Yapton's BH72>AR12 as BH72>A012, up to 30 s
    // after BM: 2E05 11 Nov 05:15:58, 32 s late, when the barrier was rightly up).
    const ls = this.tracker.lastStep;
    if (!ls || ls.echo || ls.t !== Date.parse(evt.ts) || !ls.entry || ls.entry.key !== to || ls.entry.path.length < 3) return;
    const now = Date.now();
    if (this.barrier.upBitHeldAt(now, CROSSED_UP_HELD_MS)) this._barrierDistrust('crossed while up', now);
  }

  // A train's step in the crossing's own signalling area, for the time given once the one shown has run out (still-to-come.js).
  _noteStep(evt) {
    if (evt.event !== 'CA' || !evt.to || evt.area !== (this.config.td && this.config.td.area)) return;
    const ls = this.tracker.lastStep;
    if (!ls || !ls.entry || ls.entry.key !== this.tracker.canon(`${evt.area}:${evt.to}`)) return;
    const now = Date.now();
    this.stillToCome.step(ls.entry.id, evt.to, now, this.barrier.trusted && this.barrier.state === 'up');
    this.stillToCome.prune(now);
  }

  // Rule 7: a gap in the feed of the barrier's area since the signal was last proven (its messages are sent only on a
  // change, so any made in the gap are lost for good).
  _barrierFeedCheck(now) {
    const B = this.barrier;
    if (!B || !B.trusted) return;
    const blind = this.health.blindOf(B.area);
    if (blind && blind.toWall > B.trustedSince) this._barrierDistrust('feed gap', now);
  }

  _barrierDistrust(reason, now) {
    if (this.barrier.distrust(reason, now)) {
      this.real = null;
      this.barrierDistrusts = (this.barrierDistrusts || []).concat({ reason, at: new Date(now).toISOString() }).slice(-20);
    }
  }

  // The closures the page is given while the real barrier is trusted, or null (then the estimates alone, as at a
  // crossing with no barrier in the feed). Each carries `barrier`, which the page reads (shared/predict.js):
  //   'down'     the real closure: current from `start` until the backend says otherwise, whatever the clock says of
  //              `end` (rule 5); `openUnknown` when no train is expected (rule 6);
  //   'awaiting' a closure the estimates expect: never current by the clock, only Closing soon (rule 3).
  _served(now) {
    const B = this.barrier;
    if (!B || !B.trusted || !B.state) return null;
    this._barrierFeedCheck(now);
    if (!B.trusted) return null;
    const ms = x => Date.parse(x);
    const all = (this.timing.closurePeriods || []).filter(p => p.holdingOpen || ms(p.end) > now)
      .sort((a, b) => ms(a.predictedStart || a.start) - ms(b.predictedStart || b.start));
    const out = [];
    let rest = all;
    if (B.state === 'down') {
      if (!this.real) this.real = { start: B.since, ids: new Set(), end: null, trains: [], holdingOpen: false };
      const mine = this._absorb(this.real, all, now);
      if (this.stillToCome) this.real.start = this.stillToCome.downFrom(this.real.start, this.real.end, now);
      rest = all.filter(p => !mine.includes(p));
      out.push(this._realPeriod(this.real, now));
    }
    for (const p of rest) out.push({ ...p, barrier: 'awaiting' });
    return this.stillToCome ? this.stillToCome.apply(out, now, B.state === 'up') : out;
  }

  // Which of the estimates' closures the real one is: the one due within LINK_MS when it came down (rule 2), or, once
  // it has none of its own left -- its last train has passed the crossing (its closure is gone from the estimates) or
  // its barrier-up estimate has passed with the barrier still down -- the next one if due within the crossing's
  // overdue hold of now (rule 5). Kept by the trains in it (bfId), as the estimates' closures are rebuilt on every
  // recompute.
  _absorb(R, all, now) {
    const has = p => p.trains.some(t => t.bfId != null && R.ids.has(t.bfId));
    let mine = this._ownRun(R, all.filter(has), now);
    const held = mine.some(p => p.holdingOpen);
    const ownEnd = mine.length ? Math.max(...mine.map(p => Date.parse(p.end))) : null;
    if (!mine.length || (!held && ownEnd <= now)) {
      const window = R.ids.size ? this.holdOverdueMs : LINK_MS;
      const next = all.find(p => !mine.includes(p) && Date.parse(p.predictedStart || p.start) <= now + window);
      if (next) { for (const t of next.trains) if (t.bfId != null) R.ids.add(t.bfId); mine = this._ownRun(R, all.filter(has), now); }
    }
    const key = t => (t.bfId != null ? `b${t.bfId}` : `${t.headcode}|${t.direction}|${t.bestTime}`);
    const fresh = new Map();
    for (const p of mine) for (const t of p.trains) if (!fresh.has(key(t))) fresh.set(key(t), t);
    // A booked train not under way yet (timing.countUnseen: no place on the berths, so it can't have crossed) goes with the
    // estimates: kept, it stood in this closure at its booked time beside its own run in the next (Hampden Park, 21 Nov 2026
    // 17:34: 1F51, booked 17:37, on its way for 17:38:32; 14 min a day).
    R.trains = (R.trains || []).filter(t => t.bfId != null || fresh.has(key(t)));
    if (mine.length) {
      R.end = Math.max(...mine.map(p => Date.parse(p.end)));
      R.holdingOpen = mine.some(p => p.holdingOpen);
      R.openMin = mine.some(p => p.openMin && Date.parse(p.end) === R.end);   // its open is a minimum (timing.js closeMin/openMin)
      // The trains it came down for stay listed after their own closures are gone (as in a merged closure).
      const seen = new Set();
      const before = R.trains.filter(t => t.bfId == null || R.ids.has(t.bfId));   // not the trains let go (_ownRun)
      R.trains = [];
      for (const t of [...before.map(t => fresh.get(key(t)) || t), ...fresh.values()]) {
        const k = key(t);
        if (!seen.has(k)) { seen.add(k); R.trains.push(t); }
      }
    } else R.holdingOpen = false;
    return mine;
  }

  // The real closure's own estimates' closures: the first of them and each later one the estimates expect while the
  // barrier is still down (it starts within the crossing's beforeUp hold of the end of those before it; once that end
  // has passed with the barrier down, within its overdue hold, as rule 5). One the estimates now put after that
  // end (the barrier is expected up in between: 23 Nov, 2Y16d adopted at 09:41:36 timed ~3 min out at A029, turned
  // into Littlehampton at 09:43:15, now due 10:00) is no longer this closure: its trains are let go, and it is served
  // as a closure to come ('awaiting'). Without this the real closure held every train it ever adopted, so its end
  // followed 2Y16d's to 10:08 while the barrier went up at 09:44:24. The estimates regroup trains on every recompute
  // with no hysteresis (timing.js _coalesceOverlapping); the real closure now follows them. Rule 5 can still take a
  // let-go train back, if the barrier is still down when it is due. A held train whose closure overlaps stays (06).
  _ownRun(R, mine, now) {
    if (mine.length < 2) return mine;
    const ms = x => Date.parse(x);
    const run = [mine[0]];
    let end = ms(mine[0].end);
    for (const p of mine.slice(1)) {
      const hold = end <= now ? this.holdOverdueMs : this.holdBeforeUpMs;
      if (ms(p.predictedStart || p.start) <= end + hold) { run.push(p); end = Math.max(end, ms(p.end)); continue; }
      for (const t of p.trains) if (t.bfId != null) R.ids.delete(t.bfId);
    }
    return run;
  }

  _realPeriod(R, now) {
    const p = this._period(R.start, R.end != null ? R.end : now, R.trains, { barrier: 'down' });
    if (R.holdingOpen) p.holdingOpen = true;
    if (R.openMin && !R.holdingOpen && R.end != null) p.openMin = true;
    if (R.end == null) p.openUnknown = true;
    return p;
  }

  _period(startMs, endMs, trains, extra) {
    const start = new Date(startMs).toISOString();
    return { start, predictedStart: start, closeConfirmed: true, closePending: false, holdingOpen: false,
      end: new Date(endMs).toISOString(), durationMins: Math.round((endMs - startMs) / 60000),
      reason: trains.length > 1 ? 'merged_consecutive' : 'single_train', trainCount: trains.length,
      hasFreight: trains.some(t => t.trainType === 'freight'), hasEcs: trains.some(t => t.trainType === 'ecs'),
      sources: [...new Set(trains.map(t => t.source))], trains, ...extra };
  }

  // The two countdowns as the page shows them now: { close, open } (ms or null).
  _countdowns(now) {
    const sv = this._served(now);
    const ps = sv || (this.timing.closurePeriods || []);
    let open = null, close = null, cur = null;
    for (const p of ps) {
      const s = Date.parse(p.start), e = Date.parse(p.end);
      const isCur = p.barrier === 'down' ? s <= now
        : p.barrier === 'awaiting' ? false
        : s <= now && (p.holdingOpen || now <= e);
      if (isCur && !cur) { cur = p; open = p.openUnknown ? null : e; }
      else if (!isCur && close == null && (p.barrier === 'awaiting' || s > now)) close = Date.parse(p.predictedStart || p.start);
    }
    return { open, close };
  }

  // A step is given to the copied timing with the tracked train that made it (bfId): it files strikes and clear steps
  // under that train as well as under the headcode, so a second train with the same headcode never reads them.
  _takeEvent(evt) {
    let taken = false;
    let owner = null;
    if (this.ownsTdArea(evt.area)) {
      this.tracker.event(evt); taken = true; this.timing._markDirty();
      const ls = this.tracker.lastStep;
      if (ls && ls.entry) owner = ls.entry.id;
    }
    if (this.timing.recordTdEvent(owner != null ? { ...evt, bfId: owner } : evt)) taken = true;
    return taken;
  }

  // A step the tracker inferred (its skipped-berth rule: the train turned up one or two berths on, so the step between
  // was never received — lost by the feed, or made while this process was restarting). The copied timing reads raw
  // steps, so it is told of it too, at the time of the step that revealed it: otherwise a lost CLEAR step leaves the
  // closure held until the train ages out (10 min; 1N14 18 Nov 08:20:06, during a restart's downtime), and a lost
  // STRIKE leaves BARRIERS DOWN waiting for a strike that already happened. Only steps inside the timing's own area.
  _inferredStep(ev) {
    const area = this.config.td && this.config.td.area;
    const [fa, from] = String(ev.from || '').split(':'), [ta, to] = String(ev.to || '').split(':');
    if (!area || fa !== area || ta !== area || !from || !to) return;
    this.inferredSteps = (this.inferredSteps || 0) + 1;
    this.timing.recordTdEvent({ headcode: ev.entry.label, ts: new Date(ev.t).toISOString(), area, event: 'CA', from, to, inferred: true, bfId: ev.entry.id });
  }

  // An area's heartbeat (td-listener 'heartbeat', every 30 s per area): proof the feed is alive when no train moves.
  recordTdHeartbeat(hb) {
    if (!hb || !this.ownsTdArea(hb.area)) return false;
    this.health.heard(hb.area, Date.parse(hb.ts), Date.now());
    return true;
  }

  // The areas whose logged last hour a restart replays (restart-log.js).
  restoreAreas() { return [...this.areas]; }

  // Restart (design §5.12): replay the logged berth events of the last hour (oldest first, as td-listener emitted
  // them) through the live path, so every train on the approach is back where it was, before the feed is heard
  // again. They are history, so they are not proof the feed is alive now. `lastRxMs`: when the previous process
  // last heard the feed; a downtime past an area's silence limit is a gap like an outage (feed-health.js). An
  // empty replay is a cold start, and is still a start: the engine then waits only for the timetable and the feed.
  restoreFromLog(events, { lastRxMs = null, sources = {}, fromMs = null, toMs = null } = {}) {
    const list = Array.isArray(events) ? events : [];
    let last = null;
    for (const e of list) { this._takeEvent(e); const t = Date.parse(e.ts); if (Number.isFinite(t) && (last === null || t > last)) last = t; }
    // The old process heard the feed at least until its last logged event, whatever its national log says.
    const from = Number.isFinite(lastRxMs) ? (last !== null ? Math.max(lastRxMs, last) : lastRxMs) : last;
    if (from !== null) this.health.markRestart(from);
    // The trains rebuilt here were the previous process's: their runs began (and may have ended) there, which wrote them
    // or lost them at its stop. Not written again (it would count the same run twice; ticket 26 part 4).
    this.restoredIds = new Set(this.tracker.entries().map(e => e.id));
    this.rebuilt = { events: list.length, sources, from: fromMs, to: toMs, lastRx: from };
    return this.rebuilt;
  }

  // Why the engine cannot predict now, or null. In order: still starting (the logged hour not yet replayed, no
  // timetable yet, or an area not yet heard since the start), an area silent past its limit, or the settling
  // time after a gap. `since` is when this spell began (wall ms).
  availability(nowMs = Date.now()) {
    const fp = this.health.problem(nowMs);
    if (fp && fp.reason === 'feed') return fp;
    if (!this.rebuilt || !this.scheduleLoaded || fp) {
      return { reason: 'starting', since: this.startedAt, ...(fp ? { areas: fp.areas } : {}),
        waiting: [!this.rebuilt && 'restore', !this.scheduleLoaded && 'timetable', fp && 'feed'].filter(Boolean) };
    }
    const rec = this.health.lastRecovery();
    if (rec && nowMs < rec.toWall + this.settleMs) return { reason: 'recovering', since: rec.fromWall, until: rec.toWall + this.settleMs, areas: [rec.area] };
    return null;
  }

  // The copied timing seeds its day's sightings from the crossing area's log, as today's engine does (index.js).
  seedSightings(entries) { return this.timing.seedSightings(entries); }

  _recompute() { this.timing._recompute(); }

  // ---- classification and linking ----
  // The latest clear step in the train's kept path: { dir, i } (i = the index of the berth it entered), or null.
  _lastCrossing(e) {
    const p = e.path;
    for (let i = p.length - 1; i > 0; i--) {
      for (const c of this.routes.clears) if (p[i][0] === c.to && p[i - 1][0] === c.from) return { dir: c.dir, i };
    }
    return null;
  }

  // Whether the path has made a step on one of direction d's learned routes after index i.
  // The names a train coming to the crossing on d may be linked to a timetable entry by: after it has crossed on d, only
  // the names it took since (Yapton ticket 28, fix 4). The names it carried then were that crossing's; an entry under
  // one of them is a crossing it has made (2S81, 22 Nov: crossed west as 1S62 06:02:06, re-described at Barnham, back
  // east 06:12:19, then into Littlehampton - linked to 1S62's entry again it was timed west, Closing soon from 06:16:59).
  // Undefined: it hasn't crossed on d, every name it has had may link it (link.js).
  _linkNames(e, d) {
    let at = (e.crossedAt && e.crossedAt[d]) || null;
    const p = e.path;
    for (let i = p.length - 1; i > 0 && at === null; i--) {
      if (this.routes.clears.some(c => c.dir === d && p[i][0] === c.to && p[i - 1][0] === c.from)) at = p[i][1];
    }
    if (at === null) return undefined;
    if (!e.labelAt) return [];
    return [...new Set(e.labels.filter((l, k) => e.labelAt[k] > at && isHeadcode(l)).reverse())];
  }

  // With the fix inOrder a train that has crossed that way (names = _linkNames' answer, none taken since) may also be linked by the
  // number it still carries: the crossings made under it are ticked off, so only one still to come can match (2Q53, 26 Nov: over
  // Yapton six times in 2 h 15).
  _byKeptName(e, names) { return !!(this.order && names && !names.length && e.headcode); }

  // Each train's latest crossing each way, kept on it for as long as it is tracked: its path keeps only the last 90 min
  // (tracker.js PATH_KEEP_MS), and a Portsmouth Harbour turn-round is back at Littlehampton later than that (1C62 crossed
  // west 22:02:00 on 23 Nov; as 2S95, at Littlehampton from 23:39:19).
  _noteCrossing(ev) {
    if (!this.routes) return;
    for (const c of this.routes.clears) if (ev.from === c.from && ev.to === c.to) {
      (ev.entry.crossedAt = ev.entry.crossedAt || {})[c.dir] = ev.t;
      if (this.order) this.order.tick(this.links, ev.entry.id, c.dir, ev.entry.headcode || ev.entry.label, ev.t);
    }
  }
  _keepCrossings(e, dropped) {
    if (dropped.dirSince) {
      e.dirSince = e.dirSince || {};
      for (const [d, t] of Object.entries(dropped.dirSince)) if (!(e.dirSince[d] <= t)) e.dirSince[d] = t;
    }
    if (!dropped.crossedAt) return;
    e.crossedAt = e.crossedAt || {};
    for (const [d, t] of Object.entries(dropped.crossedAt)) if (!(e.crossedAt[d] >= t)) e.crossedAt[d] = t;
  }

  _movedAlong(d, p, i) {
    for (let j = i + 1; j < p.length; j++) if (this.routes.onStep(d, p[j - 1][0], p[j][0])) return true;
    return false;
  }

  _classify(now) {
    const t = now.getTime();
    const out = [];
    if (!this.routes) return out;
    this.tracker.tick(t);
    for (const e of this.tracker.trains()) {
      const on = this.routes.onRoute(e.key);
      // Placed before a gap in the feed: it may have moved on, crossed or left unseen. It counts again when it
      // moves (the tracker's step out of this berth, or its skipped-berth rule, picks it up).
      if (Object.values(on).some(n => n >= 0) && this.health.placedBeforeBlind(e.key.split(':')[0], e.lastMove)) {
        out.push({ id: e.id, entry: e, headcode: e.headcode || null, label: e.label, dir: null, state: 'unconfirmed', berth: e.key, expectedMs: null });
        continue;
      }
      const last = e.path.length > 1 ? e.path[e.path.length - 2][0] : null;
      const back = this._lastCrossing(e);
      let pick = null;
      for (const [d, n] of Object.entries(on)) {
        if (n < 0) continue;
        // A train that crossed the other way counts for d only once it moves along one of d's routes: standing in a
        // berth a route of d starts from, or stepping onto one from off them, is the train going away, not one coming
        // back (Yapton ticket 28: 1S59, 23 Nov, read as westbound at Ford's eastbound platform a minute after crossing east).
        // With the fix comingBack (Newhaven Town): or once it is known to be its way back, though it has not moved off yet.
        if (back && back.dir !== d && !this._movedAlong(d, e.path, back.i) && !(this.fixes.has('comingBack') && this._knownBack(e, back.dir, d, now))) continue;
        const heading = last ? this.routes.heading(d, last, e.key) : 0;
        const cand = { d, n, heading };
        // A train moving towards the crossing on d beats one that merely sits on a berth of d.
        if (!pick || (cand.heading > pick.heading) || (cand.heading === pick.heading && cand.n < pick.n)) pick = cand;
      }
      if (pick && pick.heading >= 0) {
        const inBerth = (t - e.enteredAt) / 1000;
        const thr = this.routes.stallSecs(pick.d, e.key) || STALL_DEFAULT_SECS;
        let state = 'approaching';
        if (inBerth > thr) {
          state = pick.n > this._triggerN(pick.d) ? 'stalled'
            : (inBerth * 1000 > HELD_MAX_MS && inBerth > 3 * thr ? 'stale' : 'approaching');
        }
        // When it first appeared on a route this way: the day its timetable is read for (unlinked.js, step 1).
        const since = e.dirSince || (e.dirSince = {});
        if (since[pick.d] == null) since[pick.d] = t;
        const secs = this.routes.secsToClear(pick.d, e.key, inBerth);
        // Past its typical time in this berth, the estimate is "now + the rest of the route": it moves on with the clock
        // while the train stays put, a minimum rather than a time (served as closeMin/openMin, which the page slides itself).
        const overdue = secs !== null && secs <= this.routes.secsToClear(pick.d, e.key, 1e9);
        const names = this._linkNames(e, pick.d), keptName = this._byKeptName(e, names);
        out.push({ id: e.id, entry: e, headcode: e.headcode || null, headcodes: [...new Set(e.labels.filter(isHeadcode).reverse())], label: e.label, dir: pick.d, state,
          linkNames: keptName ? [e.headcode] : names, keptName, berth: e.key, toCrossing: pick.n, inBerthSecs: Math.round(inBerth), expectedMs: secs === null ? null : t + secs * 1000, overdue,
          ranThrough: this._ranThrough(pick.d, e.path) });
        continue;
      }
      if (pick && pick.heading < 0) {
        out.push({ id: e.id, entry: e, headcode: e.headcode || null, label: e.label, dir: pick.d, state: 'reversing', berth: e.key, expectedMs: null });
        continue;
      }
      // Crossed in the last few minutes?
      for (const c of this.routes.clears) {
        for (let i = e.path.length - 1; i > 0; i--) {
          if (t - e.path[i][1] > CROSSED_KEEP_MS) break;
          if (e.path[i][0] === c.to && e.path[i - 1][0] === c.from) {
            out.push({ id: e.id, entry: e, headcode: e.headcode || null, headcodes: [...new Set(e.labels.filter(isHeadcode).reverse())], label: e.label, dir: c.dir, state: 'crossed', berth: e.key, expectedMs: e.path[i][1],
              ranThrough: this._ranThrough(c.dir, e.path.slice(0, i + 1)) });
            i = 0;
          }
        }
      }
    }
    return out;
  }

  // How many berths before the clear step the train strikes the berth that brings the barrier down:
  // the crossing's approach berth (td.<dir>.approach.from), as today's timing anchors it. 0 if unknown.
  _triggerN(d) {
    if (this._trig && d in this._trig) return this._trig[d];
    this._trig = this._trig || {};
    const td = this.config.td || {}, a = td[d] && td[d].approach && td[d].approach.from;
    const n = a ? this.routes.onRoute(`${td.area}:${a}`)[d] : undefined;
    this._trig[d] = typeof n === 'number' ? n : 0;
    return this._trig[d];
  }

  // After a gap in the crossing's own area, the copied timing's position memory (liveTrains: headcode -> berth) still
  // holds every train where it was last placed, including trains that crossed unseen. Those would count as a train
  // ahead and hold the next train's BARRIERS DOWN (the queued gate). Forget every position placed before the gap; a
  // train that moves again is placed again by its step. Once per gap.
  _forgetBeforeBlind() {
    const area = this.config.td && this.config.td.area;
    const blind = area ? this.health.blindOf(area) : null;
    if (!blind || blind === this._forgotFor) return;
    this._forgotFor = blind;
    let n = 0;
    for (const [hc, v] of this.timing.liveTrains) if (v.lastSeen <= blind.fromFeed) { this.timing.liveTrains.delete(hc); n++; }
    this.forgotten = (this.forgotten || 0) + n;
  }

  _relink(now) {
    this._forgetBeforeBlind();
    this.view = this._classify(now);
    this.viewById = new Map(this.view.map(v => [v.id, v]));
    const timed = this.view.filter(v => v.state === 'approaching' || v.state === 'crossed');
    if (this.order) this.usual = new Set();       // the trains the usual rules have an entry for (link.js), for _noteRuns
    this.links = linkEntries(timed, this.timing.ldbTrains, this.timing.scheduleTrains, { had: this.linkedKeys, returns: this.fixes.has('earlyReturn') ? this._returnLegs(timed, now) : null,
      order: this.order ? { rule: (e, dir) => this.order.rule(e, dir, now), twin: (rec, dir) => this.timing._boardTwin(rec, dir), usual: this.usual } : null });
    // Remember every entry each train is linked to (a crossed train keeps only these); forget trains no longer in view.
    const inView = new Set(this.view.map(v => v.id));
    for (const id of [...this.linkedKeys.keys()]) if (!inView.has(id)) this.linkedKeys.delete(id);
    for (const [rec, l] of this.links) {
      if (!this.linkedKeys.has(l.id)) this.linkedKeys.set(l.id, new Set());
      this.linkedKeys.get(l.id).add(entryKey(rec, l.kind));
    }
    const linkedIds = new Set([...this.links.values()].map(l => l.id));
    for (const v of this.view) v.linked = linkedIds.has(v.id);
    for (const v of this.view) {
      if (v.linked || (v.state !== 'approaching' && v.state !== 'stalled')) continue;
      // Step 1 (unlinked.js; Rich, ticket 06): its timetable on the day says it goes elsewhere, and none that it crosses
      // here its way -> OFF, at every berth, inside the last junction too: not timed, not listed, not a train ahead.
      if (goesElsewhere(this.ttDays, v.headcodes || (v.headcode ? [v.headcode] : []), v.dir, v.entry.dirSince && v.entry.dirSince[v.dir], +now)) { v.state = 'off'; continue; }
      // Outside the last junction a train with no timetable or board entry saying it crosses (design §5.1, D13) is timed
      // only if its own past runs from this berth, else its type's share, say it more likely than not crosses (steps 2-3);
      // else it is only POSSIBLE (step 4): TB's main line carries every train for Brighton, few of which come to Portslade.
      if (v.state === 'approaching' && !this.routes.isCertain(v.dir, v.berth)) {
        const done = this.order ? this.order.nothingLeft(v, now) : this.fixes.has('bookedMade') && this._bookedAllMade(v, now);
        const d = done ? null : this._decideUnlinked(v, now);
        if (d && d.timed) v.timedBy = d.by; else v.state = 'possible';
      }
    }
    this._noteRuns(now.getTime());
    if (this.groups) this._readGroups(now);
  }

  // The fix comingBack: a train that crossed on `out` and stands where a route of d starts is on its way back if it has taken a new
  // number since (2C16 to Seaford, 24 Nov 2026: 2C21 from 09:45:37, off at 09:54:32), or if the timetable has the way back of this
  // same run still to come under the number it keeps (3S94, rail cleaning: Seaford and back every evening).
  _knownBack(e, out, d, now) {
    if ((this._linkNames(e, out) || []).length) return true;
    const T = this.timing, legs = T.scheduleTrains.filter(t => t.uid && t.headcode === e.headcode && t.direction === d);
    if (!legs.length) return false;
    const made = T._crossedAtByEntry(now);
    return legs.some(t => !made.has(t) && T.scheduleTrains.some(o => o.uid === t.uid && (o.serviceDate || '') === (t.serviceDate || '') &&
      o.direction === out && o.estimatedCrossingMins < t.estimatedCrossingMins));
  }

  // The timetable entries not crossed yet whose run (same uid and date) has crossed the other way, booked before: the way back
  // of an out-and-back train, for link.js. Only for the numbers on the approach now that have crossed the other way; else null.
  _returnLegs(timed, now) {
    const T = this.timing, wanted = new Set();
    if (!T.crossingsMade.size) return null;
    for (const v of timed) {
      if (v.state !== 'approaching') continue;
      for (const h of v.headcodes && v.headcodes.length ? v.headcodes : [v.headcode]) if (h && T.slots.some(d => d !== v.dir && T.crossingsMade.has(`${h}|${d}`))) wanted.add(`${h}|${v.dir}`);
    }
    if (!wanted.size) return null;
    const made = T._crossedAtByEntry(now), out = new Map(), run = e => `${e.uid}|${e.serviceDate || ''}`;
    for (const e of made.keys()) if (e.uid) { const k = run(e); if (!out.has(k)) out.set(k, []); out.get(k).push(e); }
    return new Set(T.scheduleTrains.filter(e => wanted.has(`${e.headcode}|${e.direction}`) && !made.has(e) &&
      (out.get(run(e)) || []).some(o => o.direction !== e.direction && o.estimatedCrossingMins < e.estimatedCrossingMins)));
  }

  // Has an unlinked train already made every crossing its timetable has for it this way, about now? Then it is only possible
  // until the last junction, whatever its past runs say: they hold the crossings it is booked for. 3S93, 24 Nov 2026: over
  // Pevensey and Wallsend and back by 10:01, then into Eastbourne and out again for Polegate; its morning runs from
  // Eastbourne all crossed, so it was counted down to a third crossing for ten minutes.
  _bookedAllMade(v, now) {
    const T = this.timing, names = v.headcodes && v.headcodes.length ? v.headcodes : [v.headcode];
    if (!names.some(h => T.crossingsMade.has(`${h}|${v.dir}`))) return false;
    const made = T._crossedAtByEntry(now), t = now.getTime();
    const booked = T.scheduleTrains.filter(e => e.direction === v.dir && names.includes(e.headcode) && T._couldBeCrossedAt(e, t));
    return booked.length > 0 && booked.every(e => made.has(e));
  }

  // Steps 2 and 3 for an unlinked approaching train outside the last junction: decided once per berth it enters, with
  // the headcode it carries there (RunHistory.decide).
  _decideUnlinked(v, now) {
    const label = v.headcode || v.label;
    const k = `${v.id}|${v.dir}|${v.berth}|${label}`;
    let d = this.decided.get(k);
    if (!d) { d = this.history.decide(v.dir, v.berth, label, now.getTime()); this.decided.set(k, d); }
    return d;
  }

  // ---- run records (ticket 26 part 4): the evidence steps 2 and 3 read ----
  // One per train and direction: every berth outside the last junction it entered (the first time, with the label it
  // carried there and what the engine made of it there: o off by step 1, p possible, t timed by steps 2-3, l linked,
  // s stalled), whether and as what it crossed, whether it was ever linked, ever taken off by step 1. Ended once
  // the train has been out of view RUN_IDLE_MS (or the tracker has let it go): then written (runLog) and added to the
  // history, where it counts from the next day on (decide reads earlier days only).
  _noteRuns(nowMs) {
    const inView = new Set();
    for (const v of this.view) {
      if (!v.dir || !RUN_STATES.has(v.state)) continue;
      const key = `${v.id}|${v.dir}`;
      inView.add(key);
      let r = this.runs.get(key);
      if (!r) { r = { crossing: this.id, day: londonDateStamp(new Date(nowMs)), dir: v.dir, id: v.id, berths: [], crossedAt: null, crossedAs: null, linked: false, off: false, lastSeen: nowMs }; this.runs.set(key, r); }
      r.lastSeen = nowMs;
      // The share is of trains the timetable has nothing for about then. inOrder must not change who is in it: a train counts as
      // linked where the usual rules would link it, not where only its own list does or doesn't. The returns (3S93, 3S97) are most
      // of the few such trains near Yapton; without them single trains lost 3-7 min of warning (2Y43, 5E90 28 Nov; 1C33, 5N69).
      if (this.order ? this.usual.has(v.id) : v.linked) r.linked = true;
      if (v.state === 'off') r.off = true;
      if (v.state === 'crossed') {
        if (r.crossedAt == null && Number.isFinite(v.expectedMs)) { r.crossedAt = v.expectedMs; r.crossedAs = v.headcode || v.label; }
      } else if (!this.routes.isCertain(v.dir, v.berth) && !r.berths.some(b => b[0] === v.berth)) {
        r.berths.push([v.berth, v.entry.enteredAt, v.headcode || v.label, v.state === 'off' ? 'o' : v.state === 'possible' ? 'p' : v.timedBy ? 't' : v.linked ? 'l' : 's']);
      }
    }
    for (const [key, r] of this.runs) {
      if (inView.has(key)) continue;
      if (this.tracker.has(r.id) && nowMs - r.lastSeen < RUN_IDLE_MS) continue;
      this._endRun(key, r);
    }
    for (const k of [...this.decided.keys()]) if (!inView.has(k.split('|').slice(0, 2).join('|'))) this.decided.delete(k);
  }

  _endRun(key, r) {
    this.runs.delete(key);
    if (!r.berths.length) return;            // nothing outside the last junction: no evidence for steps 2-3
    if (this.restoredIds && this.restoredIds.has(r.id)) { this.runsNotWritten = (this.runsNotWritten || 0) + 1; return; }
    const { lastSeen, ...rec } = r;          // eslint-disable-line no-unused-vars
    this.history.add(rec);
    if (this.runLog) { try { this.runLog(rec); } catch (e) { console.error(`[${this.id}] run log failed: ${e && e.message}`); } }
  }

  // End every open run now (a test, or a replay at its end); `all` = even those still in view.
  flushRuns(nowMs = Date.now(), all = false) {
    for (const [key, r] of [...this.runs]) if (all || !this.tracker.has(r.id) || nowMs - r.lastSeen >= RUN_IDLE_MS) this._endRun(key, r);
  }

  // The run records of earlier days (index.js: the run log's last KEEP_DAYS, at startup).
  loadRunHistory(records) { const add = this.startRunHistory(); for (const r of records || []) add(r); return this.endRunHistory(); }
  // The same a record at a time: what to hand each to, then what to call at the end (how many were read).
  startRunHistory() { const h = this.history = new RunHistory(); return r => h.add(r); }
  endRunHistory() { this.history.pack(); this.decided.clear(); return this.history.records; }

  // A tracker merge: the dropped train's open runs are the kept one's.
  _mergeRuns(keepId, dropId) {
    for (const [key, r] of [...this.runs]) {
      if (r.id !== dropId) continue;
      this.runs.delete(key);
      const k2 = `${keepId}|${r.dir}`, into = this.runs.get(k2);
      if (this.restoredIds && this.restoredIds.has(dropId)) this.restoredIds.add(keepId);
      if (!into) { r.id = keepId; this.runs.set(k2, r); continue; }
      for (const b of r.berths) if (!into.berths.some(x => x[0] === b[0])) into.berths.push(b);
      into.berths.sort((a, b) => a[1] - b[1]);
      if (into.crossedAt == null && r.crossedAt != null) { into.crossedAt = r.crossedAt; into.crossedAs = r.crossedAs; }
      into.linked = into.linked || r.linked; into.off = into.off || r.off; into.lastSeen = Math.max(into.lastSeen, r.lastSeen);
    }
  }

  // Where an approaching train's group timings put it (ticket 17; groups.js project): its strike into `berth`, the trigger
  // of its barrier-down group, or its clear step ('XING', from its barrier-up group's timings). Null where the crossing
  // has no timings, its group has none, they don't cover the berth it is in, or it isn't approaching.
  _project(id, berth, nowMs) {
    const g = this.groupOfId.get(id), v = this.viewById && this.viewById.get(id);
    if (!g || !g.timings || !v || v.state !== 'approaching') return null;
    const tm = berth === 'XING' ? g.timings.up : g.timings.down;
    if (!tm || (berth !== 'XING' && tm.berth !== berth)) return null;
    // its timetable's calls pick the way at a junction ahead; barrier up, the real barrier's down moment (if it is down)
    const B = berth === 'XING' && this.barrier && this.barrier.trusted && this.barrier.state === 'down' ? this.barrier.since : null;
    const p = project(tm, v.entry, nowMs, g.calls, B);
    return p ? { ts: p.ts, projected: true, expired: false, from: p.from, overdue: p.overdue, timings: true } : null;
  }

  // Every train's groups (ticket 11), read again only where something it depends on has changed (berth-first/groups.js).
  // A train newly crossed turns estimates into facts for the others (the train ahead has gone).
  _readGroups(now) {
    const G = this.groups, cifOf = new Map();
    for (const [rec, l] of this.links) if (l.kind === 'cif' && !cifOf.has(l.id)) cifOf.set(l.id, rec);
    const crossed = this.view.filter(v => v.state === 'crossed').map(v => v.id).sort().join(',');
    if (crossed !== this._crossedSig) { this._crossedSig = crossed; G.changed(); }
    const ctx = { now: now.getTime(), view: this.view, barrier: this.barrier };
    const ids = new Set();
    for (const v of this.view) {
      if (!v.dir || !v.entry) continue;
      ids.add(v.id);
      const r = G.groupOf(v, cifOf.get(v.id) || null, ctx);
      if (r) this.groupOfId.set(v.id, r); else this.groupOfId.delete(v.id);
    }
    for (const id of [...this.groupOfId.keys()]) if (!ids.has(id)) this.groupOfId.delete(id);
    G.keepOnly(ids);
  }

  // The timing's merged list, cut to the trains the berths have (linked entries), plus a train made from
  // the berths for every approaching train the timing does not otherwise have: one no timetable or board
  // entry is (design §5.4: timed as the class that brings the barrier down earliest, the classic timing's
  // 'fast'), or one whose entry the timing dropped. A train on the approach is never left untimed.
  //
  // ...and for a train that has just CROSSED, until its barrier is up (its clear step + the class's open lag): a linked
  // train keeps its entry while crossed, so its closure runs to barrier-up; one timed from the berths alone lost its
  // closure at the clear step (5E13 13 Nov: OPEN from 10:19:52, barrier up 10:20:32; 1.2 min a day over 10-23 Nov). Only
  // when the timing has its clear step, so the closure ends on it rather than being held open for a step to come.
  _select(merged, now) {
    // The real barrier up (and trusted): a train that has crossed is done, whatever its estimated barrier-up said; a
    // train of the same closure that has not crossed is timed on its own, as the next closure (rule 4).
    const B = this.barrier;
    const done = B && B.trusted && B.state === 'up' ? new Set(this.view.filter(v => v.state === 'crossed').map(v => v.id)) : null;
    // One row a train: the board's, where the timetable's entry is linked to the same one (a late train past midnight, whose
    // board entry has no train id: the timing keeps both). Only a crossing with a board has such pairs.
    const onBoard = new Set(merged.filter(m => m.bfId != null && m.source === 'ldbsv').map(m => m.bfId));
    const kept = merged.filter(m => m.bfId != null && !(done && done.has(m.bfId)) && (m.source === 'ldbsv' || !onBoard.has(m.bfId)));
    this._applyRunThrough(kept);
    const have = new Set(kept.map(m => m.bfId));
    const berthRow = (v, best) => ({
      origin: '', destination: '', operator: '', direction: v.dir, bestTime: best, scheduledTime: null,
      headcode: v.headcode || v.label, uid: null, trainType: v.headcode ? trainTypeOf(v.headcode) : 'passenger',
      delayMins: 0, isUncertain: true, etaText: 'Live (berths)', source: 'berth', callsAtStation: null,
      callsAtApproach: null, confidence: 'medium', tdSeen: true, tdSeenAt: null,
      unidentified: !v.headcode, bfId: v.id, dedupKey: `berth|${v.id}`
    });
    for (const v of this.view) {
      if (have.has(v.id)) continue;
      if (v.state === 'approaching') {
        const floor = now.getTime() + BEST_TIME_FLOOR_MS;
        // its group's timings where the crossing has them (ticket 17), else the routes' typical times
        const p = this._project(v.id, 'XING', now.getTime()), exp = p ? p.ts : v.expectedMs, overdue = p ? p.overdue : v.overdue;
        const row = berthRow(v, new Date(Math.max(exp || floor, floor)));
        if (p) { row.etaText = 'Live (berths)'; row.bestFromBerths = true; }
        if (!(exp >= floor) || overdue) row.bestTimeMin = true;   // floored, or overdue in its berth: a minimum
        kept.push(row);
      } else if (v.state === 'crossed' && Number.isFinite(v.expectedMs) && !done) {
        const row = berthRow(v, new Date(v.expectedMs));       // expectedMs of a crossed train = its clear step
        const lag = this.timing._getOpenLagSecs(v.dir, row.trainType, row);
        if (lag == null || now.getTime() >= v.expectedMs + lag * 1000) continue;
        if (!this.timing._freshClearStep(row, now)) continue;
        kept.push(row);
      }
    }
    // The trains the berths don't have under way: forecast rows, or listed with a countdown of their own (_countsDown).
    const due = [], rows = [];
    this.forecast = [];
    const waiting = merged.filter(m => m.bfId == null && !this._cancelledToday(m)), board = waiting.filter(m => m.source === 'ldbsv');
    const made = this.fixes.has('oneListing') ? this.timing._crossedAtByEntry(now) : null;
    for (const m of waiting) {
      if (this.order && m.entry && this.order.rule(m.entry, m.direction, now) === null) continue;   // a crossing its run has made or gone past
      if (made && this._spareCopy(m, kept, waiting, made)) continue;
      // the timetable's copy of a train the board has, or the board's copy of one under way (as above, not linked)
      if ((m.source === 'ldbsv' ? kept : kept.concat(board)).some(o => (o.source === 'ldbsv') !== (m.source === 'ldbsv') && sameTrain(o, m))) continue;
      const f = this._forecastRow(m, now);
      if (f && this._countsDown(m, f, kept, now)) due.push(m); else if (f) { this.forecast.push(f); rows.push([m, f]); }
    }
    this._markStanding(rows, kept, due, now.getTime());
    return due.length ? kept.concat(due) : kept;
  }

  // The fix oneListing (Newhaven Town): the timetable can hold one train several times over, the same number the same way within
  // minutes, a path for each place it may come from or go to; one of them runs (Wednesdays' 6O93: H57639 and H56940, a minute
  // apart; 6M26 four times over). A train not under way is a spare copy when its train is under way, has crossed as another
  // copy, or waits here as a better one: booked before "if required", the oftener run, the earlier, then by uid.
  _spareCopy(m, kept, waiting, made) {
    if (m.source === 'ldbsv' || !m.entry) return false;
    if (kept.some(k => sameTrain(k, m))) return true;
    const mins = m.entry.estimatedCrossingMins, near = t => t !== m.entry && t.headcode === m.headcode && t.direction === m.direction &&
      (t.serviceDate || '') === (m.entry.serviceDate || '') && Math.abs(t.estimatedCrossingMins - mins) * 60e3 <= SAME_BOOKED_MS;
    for (const t of made.keys()) if (near(t)) return true;
    const rank = x => [x.entry.runsAsRequired ? 1 : 0, -(typeof x.recentRunRate === 'number' ? x.recentRunRate : -1), x.entry.estimatedCrossingMins, String(x.entry.uid)];
    const mine = rank(m);
    return waiting.some(o => {
      if (o.source === 'ldbsv' || !o.entry || !near(o.entry)) return false;
      const its = rank(o), i = its.findIndex((v, k) => v !== mine[k]);
      return i >= 0 && its[i] < mine[i];
    });
  }

  // Has Network Rail cancelled this train, on the part of its journey that includes the crossing, or changed it to start from
  // a station beyond it (src/cancellations.js)?
  // Asked only of a train the berths don't have (above): one they have is running, and is shown whatever this would say.
  // It is left out of the list and nothing else: its timetable entry stays, so that it is linked and timed as ever if the
  // berths do see it. A board row carries no timetable date, so it is asked through its own timetable entry.
  _cancelledToday(m) {
    if (!this.cancellations || !m.uid) return false;
    return this.cancellations.covers(m.entry || this.timing._boardTwin(m, m.direction));
  }

  // A run of train `uid` was cancelled, reinstated or given a new start: if it is booked here, the list is worked out again now (a crossing where
  // nothing is moving is otherwise left until something does: timing.js _scheduleHoldTick). Returns its timetable entries.
  cancellationChanged(uid) {
    const booked = this.scheduleTrains.filter(t => t.uid === uid);
    if (booked.length) this.timing._markDirty();
    return booked;
  }

  // The stations the timing's class rule reads (below) that this path shows the train running through.
  _ranThrough(d, path) {
    const sch = this.config.schedule || {};
    const read = [sch.tiploc_approach_call, stationFor(sch.tiploc_station, d)].filter(Boolean);
    const all = read.length ? this.routes.ranThrough(d, path) : new Set();
    return new Set(read.filter(x => all.has(x)));
  }

  // Run-through (design §5.5): a train booked to stop that the berths show running through is timed as not
  // stopping there. Only the two stops the timing's class rule reads matter: the station inside the approach
  // berth (schedule.tiploc_approach_call, Portslade's Southwick: stoppingLocal -> stopping, anchored at 0008
  // instead of 0006 + 100 s) and the crossing's own station (schedule.tiploc_station -> fast). The berths that
  // show it, and their thresholds, are learned (routes file runThrough, with its earlier berth). The merged
  // trains are fresh copies every recompute, so the timetable and board entries themselves are never changed.
  //
  // Darwin (design §5.5, westbound's only signal: Portslade's stop is in the clear-step berth itself): a train on the
  // berths whose stop at the crossing's station the board lists as cancelled runs through it — timed as fast. 36 of 37
  // westbound run-throughs over 44 days had that cancellation in the 10 min before; 8 of 3,758 stoppers had it too
  // (they close early, the safe side). Matched by UID, else by headcode within 30 min of its booked time here.
  _applyRunThrough(kept) {
    const sch = this.config.schedule || {};
    const byId = new Map(this.view.map(v => [v.id, v]));
    for (const m of kept) {
      const v = byId.get(m.bfId);
      const ran = new Set(v && v.dir === m.direction && v.ranThrough ? v.ranThrough : []);
      const station = stationFor(sch.tiploc_station, m.direction);
      if (station && this._stopCancelled(m)) { ran.add(station); m.stopCancelled = true; }
      if (!ran.size) continue;
      m.ranThrough = [...ran];
      if (sch.tiploc_approach_call && ran.has(sch.tiploc_approach_call)) m.callsAtApproach = false;
      if (station && ran.has(station)) { m.callsAtStation = false; m.runThroughStation = true; }
    }
  }

  _stopCancelled(m) {
    const list = this.ldbCancelled || [];
    if (!list.length) return false;
    const ref = m.scheduledTime || m.bestTime;
    const refMs = ref instanceof Date ? ref.getTime() : (ref ? Date.parse(ref) : NaN);
    for (const c of list) {
      if (!c || c.isCancelled === false) continue;
      if (m.uid && c.uid) { if (m.uid === c.uid) return true; continue; }
      if (!m.headcode || c.trainid !== m.headcode) continue;
      const t = parseLondonWallClock(c.sta || c.std || '');
      if (t && Number.isFinite(refMs) && Math.abs(t.getTime() - refMs) <= 30 * 60e3) return true;
    }
    return false;
  }

  // timing.countUnseen { <direction>: seconds } (Portslade, 22 Dec 2026, Rich agreed): a booked train that is not under way on
  // the berths yet (standing at its first platform, or further out than they reach) is listed as a closure, on its board or
  // timetable time, until that many seconds before it crosses: by then it would be moving, so its time can't be right, and it
  // goes back to the forecast rows ("Expected around"). A crossing without the setting lists only trains under way.
  // It has no place, strike or clear step of its own (timing.js reads `unseen`), so it never brings BARRIERS DOWN. Not listed
  // when a train of its number is already under way this way at about its time: that is this train, on the other day's entry.
  _countsDown(m, f, kept, now) {
    const until = this.timing.timing.countUnseen && this.timing.timing.countUnseen[m.direction];
    if (until == null || f.state !== 'forecast') return false;
    const at = new Date(m.bestTime).getTime();
    if (at - now.getTime() < until * 1000) return false;
    if (kept.some(k => sameTrain(k, m) || (k.headcode === m.headcode && k.direction === m.direction && Math.abs(new Date(k.bestTime).getTime() - at) < SAME_TRAIN_MS))) return false;
    Object.defineProperty(m, 'unseen', { value: true, enumerable: false });
    return true;
  }

  // A forecast row: for a train not on the berths, when it should bring the barrier down and cross, and whether it is
  // overdue. On a crossing with groups (ticket 25, parts 3-4): its barrier-down group from its timetable alone, and its
  // times from Darwin's board, else its timetable with the measured crossing point (berth-first/forecast.js). Elsewhere
  // the timing's own estimate, as before.
  _forecastRow(m, now) {
    let cross = m.bestTime instanceof Date ? m.bestTime.getTime() : Date.parse(m.bestTime);
    if (!Number.isFinite(cross)) return null;
    const f = m.entry ? this._forecastTimes(m.entry, m.direction, now.getTime()) : null;
    let close = null, raw = cross;
    if (f) { cross = f.crossMs; close = f.closeMs; raw = f.rawCrossMs; }
    else { try { close = this.timing._computeCloseTime(m, now); } catch (e) { close = null; } }
    const due = raw - this._appearLeadMs(m.direction) + DEADLINE_BUFFER_MS;
    const g = f ? f.group : null;
    return {
      headcode: m.headcode || null, uid: m.uid || null, direction: m.direction, source: m.source,
      expectedCrossing: new Date(cross).toISOString(), expectedClose: close ? new Date(close).toISOString() : null,
      state: now.getTime() > due ? 'notYetSeen' : 'forecast', origin: m.origin || null, destination: m.destination || null,
      // what the page's row says of a freight (shared/closure-card.js typeLabel), as on a closure's trains (ticket 25, part 6)
      trainType: m.trainType || null, ...(m.runsAsRequired ? { runsAsRequired: true } : {}),
      ...(typeof m.recentRunRate === 'number' ? { recentRunRate: m.recentRunRate } : {}),
      ...(g ? { group: `${g.type}${g.down ? ` ${g.down.group}` : ''}`, ...(g.down ? { groupHow: g.down.how } : {}) } : {}),
      ...(f ? { timeFrom: f.from, ...(f.from === 'board' ? { boardStation: f.station, boardDeparture: new Date(f.depMs).toISOString(), boardKind: f.depKind } : {}),
        // closeMin: the time moves on with the clock (the page and the stream move it themselves, push.js); not for
        // Darwin's "delayed" with its departure still ahead, which stays put (found 11 Dec: the page moved 5 such rows
        // on 5 Dec, and the stream corrected them every second: 448 of ~740 forecast messages that morning)
        ...(f.slides ? { closeMin: true } : {}) } : {})
    };
  }

  // Where the forecast rows' trains are (live-crossings ticket 20, Rich agreed 30 Dec 2026). Within 90 s of its time, or past it, the
  // page calls such a row "Not yet seen"; but a train STANDING on its way in (stalled, so not timed) is one of these rows too, and
  // the berths have seen it: 1S27, 2E61 and 1N55 at Portslade, 30 Dec 20:08-20:32, on the berths since 19:39, 19:42 and 19:55.
  //   standing  the berths have this train, standing still
  // and on a row whose time is near or past:
  //   runSecs   the soonest the barrier could come down for it, in seconds from now: standing, if it set off now (the typical
  //             rest of its way from its berth); not seen, if it appeared now (_appearLeadMs)
  //   ahead, behind   a standing train's: the listed trains in front of it and behind it on its own line, by number
  // The page (shared/predict.js) says "Delayed" when a standing train can't make the time shown, and puts a row with no time where
  // its train can come. None of these moves with the clock, so they are sent only when something changes (push.js).
  _markStanding(rows, kept, due, nowMs) {
    const still = this._stillByNumber(), stood = rows.map(([m, f]) => this._standingTrain(m, Date.parse(f.expectedCrossing), still));
    const listed = new Map(kept.filter(k => k.bfId != null).map(k => [k.bfId, k.headcode]));   // tracked train id -> its number on the page
    rows.forEach(([m], i) => { if (stood[i]) listed.set(stood[i].id, m.headcode); });
    for (const m of due) { const v = this._standingTrain(m, +new Date(m.bestTime), still); if (v) listed.set(v.id, m.headcode); }   // counted down where it stands (_countsDown)
    rows.forEach(([m, f], i) => {
      const v = stood[i], close = Date.parse(f.expectedClose);
      if (v) f.standing = true;
      if (!(close - nowMs <= PLACED_MS) && !(f.state === 'notYetSeen' && Number.isFinite(close))) return;
      const rest = v ? this.routes.secsToClear(v.dir, v.berth, Infinity) : null, lead = this._leadMs(m, f, nowMs);
      f.runSecs = Math.max(0, Math.round(((rest === null ? this._appearLeadMs(m.direction) : rest * 1000) - lead) / 1000));
      if (!v) return;
      const ahead = [], behind = [];
      for (const w of this.view) {
        if (w.dir !== v.dir || w.berth === v.berth || !listed.has(w.id)) continue;
        if (this.routes.passes(v.dir, v.berth, w.berth)) ahead.push(listed.get(w.id));
        else if (this.routes.passes(v.dir, w.berth, v.berth)) behind.push(listed.get(w.id));
      }
      if (ahead.length) f.ahead = ahead.sort();
      if (behind.length) f.behind = behind.sort();
    });
  }

  // How long before its crossing the barrier comes down for a forecast row's train: its group's lead (a board row's group is its
  // timetable entry's), else the row's own two times. Not those first: past its time a board row's barrier-down time moves on
  // with the clock and its crossing does not (2E61, 30 Dec 20:30: 3 min "before" it).
  _leadMs(m, f, nowMs) {
    const entry = m.entry || (m.source === 'ldbsv' ? this.timing._boardTwin(m, m.direction) : null);
    const g = entry && this._forecastTimes(entry, m.direction, nowMs), lead = g && g.group.close.leadSecs;
    return Number.isFinite(lead) ? lead * 1000 : Math.max(0, Date.parse(f.expectedCrossing) - Date.parse(f.expectedClose));
  }

  // The trains standing on the berths, by each number they have carried and their way.
  _stillByNumber() {
    const out = new Map();
    for (const v of this.view) if (v.state === 'stalled') for (const h of v.headcodes || [v.headcode]) { const k = `${h}|${v.dir}`; if (h) out.set(k, [...(out.get(k) || []), v]); }
    return out;
  }

  // The train standing on the berths that row `m` is, or null: the same way, by its number, and either the entry it was linked to
  // while it moved, or, never linked (it has stood since it appeared), one whose time fits as a moving train's would (link.js).
  _standingTrain(m, crossMs, still = this._stillByNumber()) {
    let best = null, off = Infinity;
    for (const v of still.get(`${m.headcode}|${m.direction}`) || []) {
      const had = this.linkedKeys.get(v.id);
      if (had && had.size) {
        const cif = m.entry || (m.source === 'ldbsv' ? this.timing._boardTwin(m, m.direction) : null);
        if (had.has(entryKey(m, 'ldb')) || (cif && had.has(entryKey(cif, 'cif')))) return v;
        continue;
      }
      const late = v.expectedMs - crossMs;
      if (v.expectedMs === null || late > LATE_MS || late < -EARLY_MS || Math.abs(late) >= off) continue;
      best = v; off = Math.abs(late);
    }
    return best;
  }

  // A forecast train's group and times (ticket 25, parts 3-4), on a crossing with groups; null elsewhere, or where its
  // groups don't cover it. Its group's clock facts are read for its booked crossing, then once more for its board time
  // if that falls in another hour. Worked out once per entry, moment and board (the timing asks too, to keep it listed).
  _forecastTimes(entry, dir, nowMs) {
    if (!this.groups || !entry || !dir) return null;
    const memo = this._fcMemo || (this._fcMemo = new WeakMap()), had = memo.get(entry), bv = this.darwin ? this.darwin.version : 0;
    if (had && had.now === nowMs && had.dir === dir && had.bv === bv) return had.f;
    const booked = minsToMs(entry.estimatedCrossingMins, entry.serviceDate);
    let f = null;
    if (booked != null) {
      let g = this.groups.forecastGroupOf(entry, dir, booked);
      const rowOf = () => (entry.tt && entry.tt.lastCall ? this.darwinRow(entry.uid, entry.serviceDate, entry.tt.lastCall.tiploc) : null);
      let r = g ? forecastTimes(entry, g, rowOf(), nowMs) : null;
      if (r && r.from === 'board' && Math.floor(r.rawCrossMs / 3600e3) !== Math.floor(booked / 3600e3)) {
        const g2 = this.groups.forecastGroupOf(entry, dir, r.rawCrossMs);
        if (g2 && g2 !== g) { g = g2; r = forecastTimes(entry, g, rowOf(), nowMs) || r; }
      }
      if (r) f = { ...(this.order ? this._comingBackAt(entry, dir, r, nowMs) : r), group: g };
    }
    memo.set(entry, { now: nowMs, dir, bv, f });
    return f;
  }

  // The next crossing of a run that has made one (own-order.js), with no departure on the board: at the last one + the booked
  // gap, not its booked time, until it should have been seen on its way for that; then its booked time, if still to come.
  _comingBackAt(entry, dir, r, nowMs) {
    const by = r.from === 'timetable' ? this.order.shift(entry, new Date(nowMs)) : null;
    if (!by || (by < 0 && nowMs > r.rawCrossMs + by - this._appearLeadMs(dir) + DEADLINE_BUFFER_MS)) return r;
    return { ...r, closeMs: r.closeMs + by, crossMs: r.crossMs + by, rawCrossMs: r.rawCrossMs + by };
  }

  // How long before its crossing a train in direction d is on the berths at the latest: the shortest
  // route's p10 from first sighting (a starting platform's from departure), at least 3 min.
  _appearLeadMs(d) {
    this._lead = this._lead || {};
    if (d in this._lead) return this._lead[d];
    const x = (this.routesFile.directions || {})[d];
    let mins = Infinity;
    for (const r of (x && x.routes) || []) {
      const v = r.startingPlatform ? r.startingPlatform.minsFromDeparture && r.startingPlatform.minsFromDeparture.p10 : r.horizonMins && r.horizonMins.p10;
      if (typeof v === 'number' && v < mins) mins = v;
    }
    this._lead[d] = Math.max(3, Number.isFinite(mins) ? mins : 3) * 60e3;
    return this._lead[d];
  }

  getApiState(limit) {
    if (this.timing.ahead) this.timing.ahead.asked(limit, Date.now());
    const api = this.timing.getApiState(limit);
    api.engine = 'berth-first';
    if (this.timing.computedAt != null) api.computedAt = this.timing.computedAt;
    const now = Date.now();
    const un = this.availability(now);
    if (un) {
      // Design §6 "Feed down or rebuilding": the message, and nothing else — no closure, countdown or forecast.
      Object.assign(api, { state: 'UNAVAILABLE', currentClosure: null, nextClosure: null, upcomingClosures: [], closureCount: 0,
        nextCloseTime: null, nextOpenTime: null });
      api.unavailable = { reason: un.reason, since: new Date(un.since).toISOString(), message: OUTAGE_MESSAGE,
        ...(un.areas && un.areas.length ? { areas: un.areas } : {}), ...(un.until ? { until: new Date(un.until).toISOString() } : {}),
        ...(un.waiting ? { waiting: un.waiting } : {}) };
      api.berthFirst = { forecast: [], trains: [] };
      return api;
    }
    if (this.barrier) {
      const sv = this._served(now);
      if (sv) this._serveReal(api, sv, now, limit);
      else if (this.stillToCome) this._serveSignalOff(api, now);
      api.liveBarrier = this.barrier.status();
    }
    // The forecast trains: all of them, or, where the caller asks for a number (the page's poll, ?limit=; the stream,
    // push.js), that many, the earliest by barrier-down time: a day's timetable is ~270 rows, ~110 KB (ticket 25, part 6).
    const fc = this.forecast.filter(f => Date.parse(f.expectedCrossing) > now - 10 * 60e3);
    const closeOf = f => (f.expectedClose ? Date.parse(f.expectedClose) : Infinity);
    api.berthFirst = {
      forecast: Number.isFinite(limit) ? fc.slice().sort((a, b) => closeOf(a) - closeOf(b)).slice(0, limit) : fc,
      forecastCount: fc.filter(f => f.expectedClose).length,   // the rows a page can show (they have a barrier-down time)
      trains: this.view.filter(v => v.state !== 'crossed' && v.state !== 'unconfirmed' && v.state !== 'off').map(v => ({
        id: v.id, label: v.label, headcode: v.headcode, direction: v.dir, state: v.state, berth: v.berth,
        expected: v.expectedMs ? new Date(v.expectedMs).toISOString() : null, linked: !!v.linked, ...(v.timedBy ? { timedBy: v.timedBy } : {}),
        unidentified: !!v.entry.unidentified, ...(v.ranThrough && v.ranThrough.size ? { ranThrough: [...v.ranThrough] } : {})
      }))
    };
    return api;
  }

  // The page's closures and the fields derived from them, from the real barrier's view (_served).
  _serveReal(api, sv, now, limit) {
    const cur = sv.find(p => p.barrier === 'down' && Date.parse(p.start) <= now) || null;
    const nxt = sv.find(p => p !== cur) || null;
    const lim = Number.isFinite(limit) ? limit : sv.length;
    Object.assign(api, {
      upcomingClosures: sv.slice(0, lim), closureCount: sv.length, currentClosure: cur, nextClosure: nxt,
      nextCloseTime: nxt ? nxt.predictedStart : null,
      nextOpenTime: cur ? (cur.openUnknown ? null : cur.end) : (nxt ? nxt.end : null),
      state: cur ? 'CLOSED' : (nxt && Date.parse(nxt.predictedStart) - now <= CLOSING_SOON_WINDOW_MS ? 'CLOSING_SOON' : 'OPEN')
    });
  }

  // The signal not trusted: the estimates' closures as they are, but one still to come is never shown shorter than real ones
  // get (still-to-come.js). Without this the page could show a closure opening before it closes while the signal was off.
  _serveSignalOff(api, now) {
    const all = this.timing.closurePeriods || [], fixed = this.stillToCome.signalOff(all, now);
    const as = p => { const i = all.indexOf(p); return i < 0 ? p : fixed[i]; };
    api.upcomingClosures = api.upcomingClosures.map(as);
    if (!api.nextClosure) return;
    api.nextClosure = as(api.nextClosure);
    if (!api.currentClosure) api.nextOpenTime = api.nextClosure.end;
  }

  // Extra fields for the shadow log line (engines.js), beyond the closures every engine logs.
  shadowDetail() {
    const counts = {};
    for (const v of this.view) counts[v.state] = (counts[v.state] || 0) + 1;
    const un = this.availability(Date.now());
    return { trains: counts, unlinkedApproaching: this.view.filter(v => v.state === 'approaching' && !v.linked).length, tracker: this.tracker.stats,
      unlinkedTimed: this.view.filter(v => v.timedBy).length, runsOpen: this.runs.size, history: { records: this.history.records, visits: this.history.visits },
      ...(un ? { unavailable: un.reason } : {}) };
  }

  // For GET /health: whether this engine can predict, why not, and each area's silence (design §5.11).
  feedHealth(nowMs = Date.now()) {
    const un = this.availability(nowMs);
    return {
      engine: 'berth-first', available: !un,
      ...(un ? { reason: un.reason, since: new Date(un.since).toISOString() } : {}),
      restored: this.rebuilt ? { events: this.rebuilt.events, sources: this.rebuilt.sources } : null,
      timetable: this.scheduleLoaded,
      areas: this.health.status(nowMs).areas
    };
  }
}

module.exports = { BerthFirstEngine };
