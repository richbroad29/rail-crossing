/*
 * shared/predict.js — the prediction core shared by BOTH front-ends.
 *
 * Why this file exists: the public app (portslade/index.html + shared/crossing.js) and
 * the observer (portslade/observe/) must never disagree about what the barrier is about
 * to do. Before this file the observer had no prediction at all, and each app carried its
 * own copy of the Portslade berth chain — so the two could drift apart silently, and one
 * of them would be lying to whoever was standing at the crossing. Everything the two apps
 * must agree on lives here. Everything about how either of them LOOKS does not: the label
 * wording stays in each app, because "Approaching (~3 min)" is for a passer-by and
 * "Approaching (~3m20s)" is for someone with a stopwatch. Shared maths, separate prose.
 *
 * DOM-free and framework-free on purpose — a plain global, no build step (the repo has
 * none), so it loads via <script> in both apps and inside the audit replay harness.
 *
 * The BACKEND owns the authoritative timing — the TD clear-step-anchored open, the
 * strike-anchored close, hold-until-cleared. This file maps those pre-computed periods
 * and derives the display state from them. It does not re-predict anything.
 */
(function (root) {
  'use strict';

  // CLOSING_SOON fires this far ahead of the PREDICTED close (barrier-down) time.
  var CLOSING_SOON_MS = 90000;

  // ---- formatters -----------------------------------------------------------------
  function fmtTime(d) { if (!d) return '--:--'; return d.toLocaleTimeString('en-GB', {hour:'2-digit',minute:'2-digit',second:'2-digit'}); }
  function fmtShort(d) { if (!d) return ''; return d.toLocaleTimeString('en-GB', {hour:'2-digit',minute:'2-digit'}); }
  // An hour or more is hours and minutes, to the nearest minute, no seconds: "13h 44m" (Rich, 26 Dec 2026). The pages list
  // the next morning's first trains all night since 23 Dec, and "824m 28s" is not a time anyone can read.
  var HOUR_MS = 3600000;
  function fmtHours(ms) {
    var m = Math.round(ms / 60000);
    return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  }
  function fmtCountdown(ms) {
    if (ms <= 0) return 'NOW';
    if (ms >= HOUR_MS) return fmtHours(ms);
    var s = Math.floor(ms / 1000), m = Math.floor(s / 60), sec = s % 60;
    return m > 0 ? m + 'm ' + sec + 's' : sec + 's';
  }
  function fmtUncertainty(secs) {
    if (secs % 60 === 0) return (secs / 60) + ' min';
    return secs + 's';
  }
  function fmtCountdownRough(ms) {
    var m = Math.round(ms / 60000);
    return m <= 0 ? 'now' : ms >= HOUR_MS ? fmtHours(ms) : m + (m === 1 ? ' min' : ' mins');   // "1 min", "2 mins" (Rich, 30 Dec 2026)
  }
  // The "when" half of a closure pill, as a phrase rather than a bare value — the
  // template used to prefix "in " unconditionally, so a countdown sitting at or past
  // zero rendered "in now". Past zero it is "any moment now", not a time. `rough` is
  // driven by the confidence window: when the window is a minute or wider, second
  // precision is a lie. The window is no longer DRAWN as a ± band (2026-08-14) — this is
  // now the only place it reaches the user, as the difference between "in 3m 20s" and
  // "in 3 mins", which is the honest way to spend it. The observer's cards only: the public
  // page's rows are always `rough`, whole minutes (Rich, 30 Dec 2026).
  function fmtWhen(ms, rough) {
    if (ms <= 0) return 'any moment now';
    if (!rough) return 'in ' + fmtCountdown(ms);
    return ms < 60000 ? 'in under a minute' : 'in ' + fmtCountdownRough(ms);
  }
  // A countdown that has reached/passed zero but whose state hasn't advanced yet reads
  // "Soon" rather than "0s" / "NOW" or a negative value.
  //
  // After register #14 this is a much narrower case than it was. It used to be reached by
  // any train whose projected trigger had quietly expired — a train STOPPED short of the
  // crossing would show "Soon", i.e. "the barrier is about to drop", when the truth was the
  // opposite: nothing was going to happen for at least a hundred seconds. The backend now
  // holds such a countdown at a lower bound and flags it (see fmtHeld), so "Soon" is left
  // meaning only what it was designed to mean: the trigger HAS fired and we are inside the
  // gap before the state catches up.
  function fmtSoon(ms) { return ms <= 0 ? 'Soon' : fmtCountdown(ms); }
  // A countdown whose trigger has NOT fired. The value is a lower bound recomputed against
  // now, so it does not tick down — rendering it as a bare countdown would read as a hung
  // clock. Prefixed instead, and the caller pairs it with a "held" note.
  function fmtHeld(ms) { return ms <= 0 ? 'held' : '> ' + fmtCountdown(ms); }
  // The countdown for a close/open card: held bound or live countdown, whichever applies.
  function fmtEta(ms, held) { return held ? fmtHeld(ms) : fmtSoon(ms); }
  // A duration (not a countdown) — reads as a length of time, to the nearest 10 s:
  // "~50s", "~2m 40s", "~3m". Ten seconds is about the resolution the underlying
  // prediction can honestly support, so don't tighten it without better calibration.
  function fmtDuration(ms) {
    var s = Math.max(10, Math.round(ms / 10000) * 10);
    if (s < 60) return '~' + s + 's';
    var m = Math.floor(s / 60), sec = s % 60;
    return sec === 0 ? '~' + m + 'm' : '~' + m + 'm ' + sec + 's';
  }
  // The "Down For" card version of the same duration. Two differences from the pill
  // above, both because this one is read on its own rather than inside a sentence:
  // no leading "~" (a tilde against a bare number just read as noise; the uncertainty
  // used to be carried by the ± band on the closure row, which no longer exists — see
  // fmtWhen for where the window goes now), and a whole-minute value
  // spells its unit out — "3m" alone was easy to scan as seconds. Mixed values stay
  // compact ("2m 40s"); spelling those out overflows the card. Same 10 s rounding, so
  // the card and the pill can never disagree.
  // An hour or more is hours and minutes: "1h 40m".
  function fmtDownFor(ms) {
    var s = Math.max(10, Math.round(ms / 10000) * 10);
    if (ms >= HOUR_MS) return fmtHours(ms);
    if (s < 60) return s + ' secs';
    var m = Math.floor(s / 60), sec = s % 60;
    if (sec === 0) return m + (m === 1 ? ' min' : ' mins');
    return m + 'm ' + sec + 's';
  }

  // "Closed for" / "Open for" on the public pages, boxes and rows alike. `awayMs` is how far off the event it belongs to
  // is: an hour or more, and its countdown has no seconds, so its length has none either, to the nearest minute ("3 mins";
  // "under a minute", never "0 mins"). Nearer than that it is fmtDownFor, as ever: Rich, 26 Dec 2026, nothing under an
  // hour changes.
  function fmtLength(ms, awayMs) {
    if (!(awayMs >= HOUR_MS)) return fmtDownFor(ms);
    var m = Math.round(ms / 60000);
    return m < 1 ? 'under a minute' : m >= 60 ? fmtHours(ms) : m + (m === 1 ? ' min' : ' mins');
  }

  // ---- closure mapping ------------------------------------------------------------
  // Build display periods straight from the backend's pre-computed closures.
  // The backend owns the authoritative timing — crucially the TD clear-step-anchored
  // OPEN (period end) and the "hold the closure open until the train has physically
  // cleared" behaviour — neither of which a client can reproduce (it has no berth-step
  // feed, only each train's bestTime). So we render the backend's periods verbatim
  // (start/end parsed to Dates) and only attach the client-side confidence window for
  // display. buildClosures([]) safely returns [] when the backend sent none.
  function buildClosures(closures, cfg) {
    var periods = [];
    closures = closures || [];
    for (var i = 0; i < closures.length; i++) {
      var c = closures[i];
      if (!c || !c.start || !c.end) continue;
      var ts = c.trains || [];
      var mapped = [];
      for (var j = 0; j < ts.length; j++) {
        var t = ts[j];
        var delayMins = t.delayMins || 0;
        mapped.push({
          origin: t.origin,
          destination: t.destination,
          operator: t.operator,
          direction: t.direction,
          bestTime: new Date(t.bestTime),
          scheduledTime: t.scheduledTime ? new Date(t.scheduledTime) : null,
          delayMins: delayMins,
          isDelayed: delayMins > 0,
          isUncertain: !!t.isUncertain,
          etaText: t.etaText,
          source: t.source,
          headcode: t.headcode,
          trainType: t.trainType,
          tdBerth: t.tdBerth,
          runsAsRequired: !!t.runsAsRequired,
          recentRunRate: typeof t.recentRunRate === 'number' ? t.recentRunRate : null,
          tdSeen: !!t.tdSeen
        });
      }
      // start = CONFIRMED close (drives the CLOSED/DOWN state). predictedStart =
      // PREDICTED close (drives the countdown / closing-soon); backend adds it — fall
      // back to start for older payloads. end = raw predicted open (drives reopen).
      var p = { start: new Date(c.start), predictedStart: new Date(c.predictedStart || c.start), end: new Date(c.end), trains: mapped,
                // Backend flag: this close is anchored to a physical berth strike, not a
                // timetable estimate. Absent on older payloads, so default false.
                closeConfirmed: !!c.closeConfirmed,
                // Register #14. The corresponding time is a HELD LOWER BOUND, not a
                // prediction: the physical trigger has not fired and the projection of it
                // has expired, so the backend is saying "no sooner than this", recomputed
                // against now. closePending -> render the close as held, don't count it
                // down. holdingOpen -> ALSO keep treating the period as current past its
                // end (see derive), because the closure ends when the train performs its
                // clear step, not when the clock runs out. Both absent on older payloads.
                closePending: !!c.closePending,
                // Held behind a train going the same way (backend same-way.js; live-crossings ticket 07): the close is no
                // sooner than that train's barrier-up, a time to count down to. Any other held close is "now + X".
                closeBehind: !!c.closeBehind,
                holdingOpen: !!c.holdingOpen,
                // Why a close is held and since when (backend closePendingReason: unstruck / upstream / queued, '+'-joined;
                // closePendingSince), present only while held. The page says why in words (tickets 06 + 11).
                closePendingReason: c.closePendingReason || null,
                closePendingSince: c.closePendingSince ? new Date(c.closePendingSince) : null,
                // The REAL barrier, at a crossing whose barrier the signalling feed reports (Yapton; rules agreed
                // 2 Dec 2026, backend berth-first/live-barrier.js). Absent elsewhere, and then nothing changes:
                //   'down'     the barrier is down: current from start until the backend says it is up, whatever
                //              the clock says of end; openUnknown = no train expected, so no open time;
                //   'up'       it has just come up: current until end, while the open countdown finishes;
                //   'awaiting' a closure the estimates expect: never current by the clock (Closing soon at most),
                //              only the barrier makes it so.
                barrier: c.barrier || null,
                openUnknown: !!c.openUnknown,
                // A MINIMUM (4 Dec 2026, Rich agreed; backend berth-first timing.js): this close / open is "not before
                // now + X", worked out again against the clock every time the backend recomputes — a train has
                // outstayed its usual time in a signal section, or is past its estimate. It moves on with the clock,
                // so the page moves it on itself (slideMinimums) rather than being sent a new time every second.
                // startMin: the same for the confirmed start (`start`): the gate held at now + offset while the train
                // has not struck its trigger berth (register #14), so the closure never turns current by the clock.
                startMin: !!c.startMin, closeMin: !!c.closeMin, openMin: !!c.openMin };
      p.window = getWindowTier(p, cfg);
      periods.push(p);
    }
    return periods;
  }

  function getWindowTier(closure, cfg, now) {
    cfg = cfg || {};
    var cw = cfg.confidenceWindows || {};
    now = now || new Date();
    var secsToStart = (closure.start.getTime() - now.getTime()) / 1000;

    // The backend has anchored this close to a berth strike, so it knows the time to the
    // second. Any ± band would be inventing doubt we do not have — this was the widest
    // gap between what the app knew and what it showed (±2 min beside an exact time).
    // Not `imminent`: that tier means "too close to give a time", the opposite of this.
    if (closure.closeConfirmed) return { imminent: false, tier: 'confirmed', halfWidthSecs: 0 };

    for (var i = 0; i < closure.trains.length; i++) {
      var t = closure.trains[i];
      if (t.tdBerth === 'imminent')   return { imminent: true,  tier: 'td_imminent',   halfWidthSecs: 0 };
      if (t.tdBerth === 'protecting') return { imminent: false, tier: 'td_protecting', halfWidthSecs: cw.td_protecting_secs || 30 };
      if (t.tdBerth === 'approach')   return { imminent: false, tier: 'td_approach',   halfWidthSecs: cw.td_approach_secs  || 60 };
    }

    var hasLdb = closure.trains.some(function(t) { return !t.source || t.source === 'ldb' || t.source === 'ldbsv'; });
    if (hasLdb && secsToStart <= 300) {
      return { imminent: false, tier: 'ldb', halfWidthSecs: cw.ldb_near_secs || 90 };
    }
    return { imminent: false, tier: 'schedule', halfWidthSecs: cw.schedule_secs || 120 };
  }

  // Flatten the closures' trains into one deduped, time-sorted list — the shape the
  // apps keep as history and join feedback taps against.
  function parseTrains(data) {
    var results = [];
    var seen = {};
    var closures = (data && data.upcomingClosures) || [];
    for (var i = 0; i < closures.length; i++) {
      var ts = closures[i].trains || [];
      for (var j = 0; j < ts.length; j++) {
        var t = ts[j];
        var key = t.dedupKey || ((t.headcode || '') + '|' + t.bestTime + '|' + t.destination);
        if (seen[key]) continue;
        seen[key] = true;
        var delayMins = t.delayMins || 0;
        results.push({
          origin: t.origin,
          destination: t.destination,
          operator: t.operator,
          direction: t.direction,
          bestTime: new Date(t.bestTime),
          scheduledTime: t.scheduledTime ? new Date(t.scheduledTime) : null,
          delayMins: delayMins,
          isDelayed: delayMins > 0,
          isUncertain: !!t.isUncertain,
          isRealtime: true,
          etaText: t.etaText,
          dedupKey: key,
          source: t.source,
          headcode: t.headcode,
          trainType: t.trainType,
          tdBerth: t.tdBerth,
          runsAsRequired: !!t.runsAsRequired,
          recentRunRate: typeof t.recentRunRate === 'number' ? t.recentRunRate : null,
          recentRunSeen: t.recentRunSeen || 0,
          recentRunApplicable: t.recentRunApplicable || 0,
          tdSeen: !!t.tdSeen,
          tdSeenAt: t.tdSeenAt || null
        });
      }
    }
    results.sort(function(a, b) { return a.bestTime - b.bestTime; });
    return results;
  }

  // ---- state derivation -----------------------------------------------------------
  // THE prediction, as both apps must show it. Pure: periods in, facts out, no strings
  // about how to phrase it and no DOM. Returns
  //   { status, current, upcoming, nextCloseTime, nextOpenTime, downForMs, downForRange }
  // status is the backend's vocabulary: OPEN | CLOSING_SOON | CLOSED.
  // How stale the backend payload may be while we still honour holdingOpen. A held period
  // has no meaningful end — it lasts until the train clears — so a device that has lost the
  // backend would otherwise sit on BARRIERS CLOSED indefinitely. Past this we fall back to the
  // clock. 90s matches the threshold the observer already marks its own feed bad at.
  var HOLD_TRUST_MS = 90000;

  // WHERE A HELD COUNTDOWN IS MEASURED FROM.
  //
  // A bound is "no sooner than the class lag from the moment the backend last looked". Held
  // against `now` it is not a bound at all — it loses a second a second between polls, so
  // an 18s open bound reads 18, 17 … 9, 8 across one 10s poll cycle and then jumps back.
  // That is a countdown wearing a "≥", which is the exact thing the ≥ exists to deny. The
  // backend re-stamps its bounds on the clock now (HOLD_TICK_MS there); this is the same
  // fix one layer up, for the gap between two polls.
  //
  // Pinned, not frozen. Past HELD_FRESH_MS we have genuinely lost touch with the backend,
  // the stamp really is ageing, and the value goes back to decaying — down to "held", as it
  // always did. 15s is one 10s poll plus margin, so a healthy app never reaches it.
  var HELD_FRESH_MS = 15000;
  // The periods as the backend would have them `ageMs` after it sent them: each minimum (startMin / closeMin / openMin) moved on by
  // that much. Display only — derive() and the cards run on the result exactly as on any other times. The same array
  // back when nothing is a minimum (every crossing but those served by berth-first), so nothing changes there.
  function slideMinimums(periods, ageMs) {
    if (!(ageMs > 0) || !isFinite(ageMs) || !periods) return periods;
    var any = false;
    for (var i = 0; i < periods.length; i++) if (periods[i].startMin || periods[i].closeMin || periods[i].openMin) { any = true; break; }
    if (!any) return periods;
    return periods.map(function (p) {
      if (!p.startMin && !p.closeMin && !p.openMin) return p;
      var q = Object.assign({}, p);
      if (p.startMin) q.start = new Date(p.start.getTime() + ageMs);
      if (p.closeMin) q.predictedStart = new Date((p.predictedStart || p.start).getTime() + ageMs);
      if (p.openMin) q.end = new Date(p.end.getTime() + ageMs);
      return q;
    });
  }

  // ---- Forecast trains (Yapton ticket 25, part 6; design §6, D12) ------------------------
  // A train the signalling has not seen yet: the backend lists it on its own (berth-first engine.js, forecast rows; the
  // stream sends the earliest 6, backend push.js), never as a closure. It is shown "around" its barrier-down time, a
  // clock time that does not tick: a countdown appears only once the train causing it is on the signalling. Within 90 s
  // of that time, or once the backend says the signalling should have shown it by now (state 'notYetSeen'), it is
  // "Not yet seen", with no time: a train the signalling has not seen cannot reach the crossing that fast (99.4% of
  // 8,798 crossings over 47 days had the train on the signalling at least 90 s before the barrier came down).
  var NOT_SEEN_MS = 90000;
  // The rows as the page uses them: `at` its barrier-down time; rows without one left out.
  function parseForecast(rows) {
    var out = [];
    for (var i = 0; i < (rows || []).length; i++) {
      var r = rows[i], at = r && r.expectedClose ? new Date(r.expectedClose) : null;
      if (!at || isNaN(at.getTime())) continue;
      out.push({ at: at, state: r.state || 'forecast', closeMin: !!r.closeMin, direction: r.direction || null,
        origin: r.origin || '', destination: r.destination || '', trainType: r.trainType || 'passenger',
        runsAsRequired: !!r.runsAsRequired, recentRunRate: typeof r.recentRunRate === 'number' ? r.recentRunRate : null,
        // where its train is, on a row whose time is near or past (backend engine.js _markStanding)
        standing: !!r.standing, runSecs: typeof r.runSecs === 'number' ? r.runSecs : null, headcode: (r.standing && r.headcode) || null,
        ahead: r.ahead || [], behind: r.behind || [] });
    }
    return out.sort(function (a, b) { return a.at - b.at; });
  }
  // A passed forecast departure with no actual moves on with the clock (closeMin), as a closure's minimum does.
  function slideForecast(list, ageMs) {
    if (!(ageMs > 0) || !isFinite(ageMs) || !list) return list;
    var any = false;
    for (var i = 0; i < list.length; i++) if (list[i].closeMin) { any = true; break; }
    if (!any) return list;
    return list.map(function (f) { return f.closeMin ? Object.assign({}, f, { at: new Date(f.at.getTime() + ageMs) }) : f; });
  }
  // How the page shows this train at t: 'forecast' ("around" its time), 'notYetSeen', or 'delayed'.
  // A train standing still on its way in is one of these rows too, though the signalling has seen it (live-crossings ticket 20,
  // Rich agreed 30 Dec 2026). It is never "Not yet seen": while it could still make its time if it set off now it keeps it, and
  // once that would be DELAYED_MS late or more it is "Delayed", with no time. Measured on the real pages of 18-30 Dec: of the
  // time it reads "Delayed" the train really was that late 92% at Portslade, 100% at Yapton and Polegate; said at once, 82% at Portslade.
  var DELAYED_MS = 60000;
  function forecastLook(f, t) {
    if (f.state !== 'notYetSeen' && f.at.getTime() - t > NOT_SEEN_MS) return 'forecast';
    if (!f.standing || f.runSecs === null) return 'notYetSeen';
    return t + f.runSecs * 1000 - f.at.getTime() >= DELAYED_MS ? 'delayed' : 'forecast';
  }
  // Where each row goes in the list at t. `items`: [{ k: its time in ms, trains: ['1S27|east', ...], f: the forecast train, or none }];
  // sets each item's `k`. A row with a time stays at it. A row with none goes where its train can come: no sooner than runSecs
  // from now, and a standing train after every train ahead of it on its own line and before every train behind it there, which
  // can't pass it (30 Dec 2026, 20:30:13: Littlehampton and Southampton stood above the 20:32 train in front of both).
  function placeForecasts(items, t) {
    var none = items.filter(function (x) { return x.f && x.f.runSecs != null && forecastLook(x.f, t) !== 'forecast'; });
    none.forEach(function (x) { x.k = Math.max(x.k, t + x.f.runSecs * 1000); });
    none.filter(function (x) { return x.f.standing; }).sort(function (a, b) { return a.f.runSecs - b.f.runSecs; }).forEach(function (x) {
      var lo = -Infinity, hi = Infinity;
      var has = function (names, y) { return names.some(function (n) { return y.trains.indexOf(n + '|' + x.f.direction) >= 0; }); };
      items.forEach(function (y) {
        if (y === x) return;
        if (has(x.f.ahead, y)) lo = Math.max(lo, y.k);
        else if (has(x.f.behind, y) && none.indexOf(y) < 0) hi = Math.min(hi, y.k);
      });
      x.k = Math.max(Math.min(x.k, hi - 1), lo + 1);
    });
    return items;
  }
  // The first forecast train to bring the barrier down after `after` (ms), if it comes before `before` (ms, or null:
  // no closure to beat): { f, look } or null. A row whose time has passed is skipped (the backend keeps it listed 10 min
  // past its crossing, "Not yet seen"): the replays that scored this (ticket 25, 4-7 Dec) took the earliest time ahead.
  // `aroundOnly`: only a train shown "around" a time, passing over those shown as "Not yet seen".
  function forecastNext(list, t, after, before, aroundOnly) {
    for (var i = 0; i < (list || []).length; i++) {
      var f = list[i], a = f.at.getTime();
      if (a <= after) continue;
      if (before != null && a >= before) return null;
      var look = forecastLook(f, t);
      if (aroundOnly && look !== 'forecast') continue;
      return { f: f, look: look };
    }
    return null;
  }
  // The forecast train, if any, that is the page's next close (design §6), given derive()'s answer `pr` at t: one that
  // brings the barrier down before the next closure: while the crossing is clear, or, while the barriers are down, after
  // this closure ends (not while its end is held or unknown). Never while CLOSING SOON: that comes only from a train on
  // the signalling, 90 s or less away. { f, look } or null.
  // A "Not yet seen" train never takes the place of a time the page has (Rich, 11 Dec: "agreed"): a closure from a train
  // on the signalling, or another forecast train "around" a time, comes first and the unseen train stays a row in the
  // list. Only with no other time ahead is the next close "Not yet seen". Measured 4-7 Dec (ticket 25 part 6): of 23
  // trains that would otherwise have hidden a closure from trains on the signalling (1,563 s, about 6 1/2 min a day),
  // 5 were the train that next brought the barrier down, each seen within 1-6 s.
  function forecastFirst(pr, fcs, t) {
    var before = pr.upcoming && pr.nextCloseTime ? pr.nextCloseTime.getTime() : null, after;
    if (pr.status === 'OPEN') after = t;
    else if (pr.status === 'CLOSED' && pr.nextOpenTime && !pr.openHeld && !pr.openUnknown) after = Math.max(t, pr.nextOpenTime.getTime());
    else return null;
    var x = forecastNext(fcs, t, after, before, true);
    if (x || before != null) return x;
    return forecastNext(fcs, t, after, null);
  }
  // The first listed forecast train that is overdue (the backend says the signalling should have shown it by now), or null:
  // { f, look }.
  function forecastOverdue(list, t) {
    for (var i = 0; i < (list || []).length; i++) if (list[i].state === 'notYetSeen') return { f: list[i], look: forecastLook(list[i], t) };
    return null;
  }

  function heldRef(t, payloadAgeMs) {
    return t - Math.min(payloadAgeMs > 0 ? payloadAgeMs : 0, HELD_FRESH_MS);
  }

  // A closure the REAL barrier governs (buildClosures `barrier`): is it the one happening at t? 'awaiting' never is (only
  // the barrier makes it so); 'down' is from its start whatever the clock says of its end; 'up' is the clock. The closure
  // list (closure-card.js) asks this for such a period, so its "Now" row is the closure derive() calls current.
  function barrierCurrent(p, t) {
    if (p.barrier === 'awaiting') return false;
    if (p.barrier === 'down') return t >= p.start.getTime();
    return t >= p.start.getTime() && t <= p.end.getTime();
  }

  function derive(periods, now, payloadAgeMs) {
    var t = (now || new Date()).getTime();
    var trustHold = !(payloadAgeMs > HOLD_TRUST_MS);
    var current = null, upcoming = null;
    periods = periods || [];
    for (var i = 0; i < periods.length; i++) {
      var p = periods[i];
      // The real barrier decides (see buildClosures), while the payload is fresh: past HOLD_TRUST_MS this device has
      // lost the backend, which alone can say the barrier moved, so it falls back to the clock like any period.
      var gate = trustHold ? p.barrier : null;
      if (gate === 'awaiting') { if (!upcoming) upcoming = p; continue; }
      if (gate === 'down') {
        if (!current && t >= p.start.getTime()) current = p;
        else if (!upcoming && p.start.getTime() > t) upcoming = p;
        continue;
      }
      // Find BOTH the current closure and the next upcoming one (don't stop at the
      // current) — so while CLOSED we can still show the countdown to the next close.
      //
      // The end test is `holdingOpen ? still down : clock` (register #14). A period whose
      // end is a held bound has NOT finished when that bound passes: the train has not
      // performed its clear step, so the barrier is physically still down. Testing the
      // clock alone is what reported the crossing CLEAR with a train on it — the failure
      // the backend's flat 60s end floor existed to paper over.
      var stillDown = (p.holdingOpen && trustHold) || t <= p.end.getTime();
      if (!current && t >= p.start.getTime() && stillDown) { current = p; }
      // `stillDown` on BOTH branches. A future start was taken as sufficient to call a period
      // "the next closure", which it is not: a period can have a start in the future and an
      // end already in the past, and that one has nothing left to happen in it.
      //
      // It is not a malformed payload. The backend deliberately keeps such a period alive so
      // an unstruck or never-sighted train still counts down and still reaches CLOSING_SOON
      // (register #14) — its close is held at `now + offset`, permanently ahead of the clock,
      // while its open came from a bestTime that has already gone by. Three backend tests
      // encode that on purpose, so the period is doing its job; the mistake was here, in
      // reading it as a closure still to come.
      //
      // Picked ahead of the real one, it put its own expired predictedStart into Next Close:
      // 105 of 125 samples on 2026-10-23, replayed from live TD, showed a next close BEFORE
      // the current closure's reopen. Same test as the current branch above, so the two
      // cannot disagree about whether a period has finished, and the same one `relevant()`
      // in closure-card.js has always applied to the list — which is why the rows below
      // looked right while the two cards above contradicted each other.
      else if (!upcoming && p.start.getTime() > t && stillDown) { upcoming = p; }
    }
    var out = { status: 'OPEN', current: current, upcoming: upcoming,
                nextCloseTime: null, nextOpenTime: null, downForMs: null, downForRange: null,
                // Is the corresponding countdown a held lower bound rather than a live
                // prediction? Presentation reads these; the numbers are unchanged.
                closeHeld: false, closeBehind: false, openHeld: false,
                // The instant a held countdown must be measured from — see heldRef. Every
                // renderer of a ≥ value uses this in place of `now`, so the four places a
                // bound can appear cannot disagree about how old it is.
                heldRef: heldRef(t, payloadAgeMs),
                // The real barrier (buildClosures): the close countdown has run out and the barrier has not come
                // down (show "Closing soon"); the open countdown has run out and it is still down ("Any moment");
                // it is down with no train expected (no open time).
                closeAwaiting: false, openAwaiting: false, openUnknown: false,
                // Invariants the backend is supposed to guarantee. Populated rather than
                // silently repaired: the observer exists to surface a disagreement between
                // the two apps and the backend, and quietly clamping here would hide
                // exactly the class of bug it is deployed to catch. The public app ignores
                // them.
                warnings: [] };
    if (current) {
      out.status = 'CLOSED';
      out.nextOpenTime = current.end;
      out.openHeld = !!current.holdingOpen;
      if (current.barrier === 'down' && trustHold) {
        out.openUnknown = !!current.openUnknown;
        if (out.openUnknown) out.nextOpenTime = null;
        else if (!out.openHeld && current.end.getTime() <= t) out.openAwaiting = true;
      }
      // Even while down, surface the countdown to the NEXT closure if another is coming
      // (back-to-back closures are a useful heads-up). Targets the predicted close.
      if (upcoming) {
        out.nextCloseTime = upcoming.predictedStart || upcoming.start;
        out.closeHeld = !!upcoming.closePending; out.closeBehind = !!upcoming.closeBehind;
        if (upcoming.barrier === 'awaiting' && trustHold && out.nextCloseTime.getTime() <= t) out.closeAwaiting = true;
        // Register #15: the barrier cannot drop before it has risen. The backend now
        // coalesces periods whose anchored ends overlap, so this should be unreachable —
        // which is the reason to report it rather than assume it.
        if (out.nextCloseTime.getTime() < current.end.getTime()) {
          out.warnings.push('next close precedes current open');
        }
      }
      // "Down For" describes the closure we're IN — it pairs with Next Open.
      setDownFor(out, current);
    } else if (upcoming) {
      // Close countdown / closing-soon target the PREDICTED close (barrier-down);
      // the CLOSED state itself gates on the confirmed start (the loop above).
      var closeTarget = upcoming.predictedStart || upcoming.start;
      out.nextCloseTime = closeTarget;
      out.nextOpenTime = upcoming.end;
      out.closeHeld = !!upcoming.closePending; out.closeBehind = !!upcoming.closeBehind;
      if (upcoming.barrier === 'awaiting' && trustHold && closeTarget.getTime() <= t) out.closeAwaiting = true;
      setDownFor(out, upcoming);
      // A held close follows the same 90-second rule as any other close, measured on its minimum (from heldRef, so it does
      // not tick between polls). Until 20 Dec 2026 a held close was never Closing soon ("the trigger has not fired"), so the
      // page went amber -> green the moment a train became held (43 times a day at Portslade). Network Rail's barrier record
      // said otherwise: in 81.5% of the seconds Portslade showed a held close (25 Nov - 1 Dec), the real barrier was already
      // coming down or started within 90 s (live-crossings tickets 06 + 11; Rich agreed 20 Dec).
      var closeIn = closeTarget.getTime() - (out.closeHeld && !out.closeBehind ? out.heldRef : t);
      if (closeIn <= CLOSING_SOON_MS) out.status = 'CLOSING_SOON';
      // The open after a held close is a minimum too: it comes from where the train is expected to cross, which the hold says
      // is not known. Shown as a countdown it was a median 78 s before the barrier was really fully up; as a minimum it holds
      // in 85% of those seconds (same record).
      if (out.closeHeld) out.openHeld = true;
    }
    return out;
  }
  // How long the barrier is down for a period, measured from the PREDICTED close (the
  // barrier-down estimate the countdown targets) to the period end — not from `start`,
  // which is the conservative confirmed-close gate and would overstate the duration.
  function setDownFor(out, p) {
    var from = p.predictedStart || p.start;
    out.downForMs = p.end.getTime() - from.getTime();
    out.downForRange = fmtShort(from) + '–' + fmtShort(p.end);
  }

  // The state in the words a user sees. Lives here because it is recorded into a single
  // sheet column by both apps — the public app has always written these words, so the
  // observer must write them too rather than the internal OPEN/CLOSING_SOON/CLOSED.
  // Barriers open / Closing soon / Barriers closed (Rich, 28 Dec 2026): one sequence, in the words the countdowns use
  // ("Next open", "Opening in"). Until then CROSSING CLEAR and BARRIERS DOWN, as older sheet rows and recordings say.
  function stateLabel(status) {
    return status === 'CLOSED' ? 'BARRIERS CLOSED'
      : status === 'CLOSING_SOON' ? 'CLOSING SOON'
      : status === 'OPEN' ? 'BARRIERS OPEN' : '';
  }

  // ---- Berth chain (per crossing, from config) -------------------------------------
  // The berth chain toward/through the crossing comes from the crossing's entry in
  // shared/crossings.json (`chain`) — see the _comment_chain there for what gap / role / ttc /
  // tac mean and how they were measured. It used to be a Portslade constant here, which gave
  // every other crossing Portslade's berths (multi-crossing item 6, 2026-11-06).
  //
  // Each app calls PREDICT.setChain(CFG.chain) once its config has loaded. CHAIN and CHAININ are
  // filled IN PLACE, never replaced, so anything that took a reference to PREDICT.CHAIN before
  // that (observe.js does, at load) sees the chain once it arrives. Until then — or for a
  // crossing with no chain — every train is "elsewhere in the area".
  // ---- Direction slots (per crossing, from config) --------------------------------------
  // A crossing names its own two directions (Portslade: east, west) and says how each is drawn —
  // shared/crossings.json `directions`: { <slot>: { arrow, marker, colour, boardTime } }. Each app
  // calls PREDICT.setDirections(CFG.directions) beside setChain. The shared code never names a
  // slot; a direction it has no entry for (none loaded yet, or 'unknown') is drawn as a grey dot
  // and read off its arrival time.
  var DIRS = {};
  var NO_DIR = { arrow: '·', marker: '·', colour: '#94A3B8', boardTime: 'arrival' };
  function setDirections(dirs) { DIRS = dirs || {}; }
  function dirLook(d) {
    var e = Object.prototype.hasOwnProperty.call(DIRS, d) ? DIRS[d] : null;
    if (!e) return NO_DIR;
    return { arrow: e.arrow || NO_DIR.arrow, marker: e.marker || NO_DIR.marker,
             colour: e.colour || NO_DIR.colour, boardTime: e.boardTime || NO_DIR.boardTime };
  }

  var CHAIN = {};
  // Precomputed per direction: berth → node index, and the crossing index.
  var CHAININ = {};
  function setChain(chain) {
    Object.keys(CHAIN).forEach(function (d) { delete CHAIN[d]; });
    Object.keys(CHAININ).forEach(function (d) { delete CHAININ[d]; });
    if (!chain) return;
    Object.keys(chain).forEach(function (d) {
      if (d.charAt(0) === '_' || !Array.isArray(chain[d])) return;
      CHAIN[d] = chain[d];
      var idx = {}, xi = -1;
      chain[d].forEach(function (n, i) { if (n.x) xi = i; else idx[n.b] = i; });
      CHAININ[d] = { idx: idx, xi: xi };
    });
  }

  // Sum of gaps from node index i up to (and including) the protecting berth — the
  // estimated seconds from entering berth i to reaching the crossing. Fallback for the
  // few chain berths with no measured ttc.
  function etaToCrossing(d, i) {
    var c = CHAININ[d]; if (!c || i < 0 || i >= c.xi) return 0;
    var s = 0; for (var j = i; j < c.xi; j++) { s += (CHAIN[d][j].gap || 60); } return s;
  }

  // Where a train is on its chain. Returns null when the berth isn't on the crossing's
  // chain (or the direction is unknown) → "elsewhere in the area".
  //   { stage:'approach'|'passed', role, index, etaSecs, sinceSecs, rank }
  // etaSecs/sinceSecs are the STATIC per-berth medians. Callers wanting a countdown that
  // actually moves use PREDICT.eta() — see the note there for why a median alone isn't
  // good enough.
  function proximity(berth, direction) {
    var c = CHAININ[direction]; if (!c) return null;
    var i = c.idx[berth]; if (i === undefined) return null;
    var node = CHAIN[direction][i];
    if (i > c.xi) {
      // tac = seconds from the crossing to ENTERING this berth, so it is the floor on
      // "how long ago did it cross". The clear berth itself has none: stepping into it
      // IS the crossing, so that floor is zero.
      var since = (node.tac && node.tac.med != null) ? node.tac.med : 0;
      return { stage: 'passed', role: node.role || null, index: i, etaSecs: null, sinceSecs: since, rank: 9999 };
    }
    var eta = (node.ttc && node.ttc.med != null) ? node.ttc.med : etaToCrossing(direction, i);
    return { stage: 'approach', role: node.role || null, index: i, etaSecs: eta, sinceSecs: null, rank: eta };
  }

  // How far a train is from the crossing RIGHT NOW, as of nowMs. Returns
  //   { secs, sinceSecs, basis:'predicted'|'berth', overdueSecs }
  // or null when the train isn't on the chain.
  //
  // Why this is not just "the berth's median minus time in the berth": eastbound berth
  // 0006 contains Southwick station. A service that calls there sits in the berth ~160 s
  // longer than one that runs through, so the berth median describes two populations at
  // once and fits neither. Measured on the 2026-07-27 recording, a median-decay countdown
  // for 2Y21 reached zero 134 s before the train actually reached the crossing — and did
  // it confidently.
  //
  // So when the train is joined to a closure we use the BACKEND's own predicted crossing
  // time (bestTime), which is class-aware and position-projected, and which the closure
  // list and the header countdown are already showing. Same recording: bestTime lands
  // within ~±30 s for most trains inside T-120 s. Two wins — better numbers, and the
  // picker stops being a third independent estimate that contradicts the two on screen.
  //
  // The berth median stays as the fallback for a train with no closure join at all
  // (unmatched freight, direction "unknown"), where it is the only thing we have. Past
  // zero it reports overdueSecs and the caller says so, rather than counting negative or
  // parking on a confident "now".
  function eta(t, nowMs) {
    if (!t || !t.prox) return null;
    nowMs = nowMs || Date.now();
    var inBerthSecs = t.strikeAtMs ? Math.max(0, (nowMs - t.strikeAtMs) / 1000) : 0;
    if (t.prox.stage === 'passed') {
      return { secs: null, sinceSecs: Math.round((t.prox.sinceSecs || 0) + inBerthSecs),
               basis: 'berth', overdueSecs: 0 };
    }
    var secs;
    if (t.bestTime) {
      secs = Math.round((t.bestTime.getTime() - nowMs) / 1000);
      return { secs: Math.max(0, secs), sinceSecs: null, basis: 'predicted',
               overdueSecs: secs < 0 ? -secs : 0 };
    }
    secs = Math.round((t.prox.etaSecs || 0) - inBerthSecs);
    return { secs: Math.max(0, secs), sinceSecs: null, basis: 'berth',
             overdueSecs: secs < 0 ? -secs : 0 };
  }

  // ---- which train an observed barrier event belongs to ----
  //
  // One rule for both events: rank every candidate by how far it is from the trigger that
  // fires THIS event, counting distance on either side of it. For a CLOSE that is the
  // train's own per-class close trigger (0008+55, 0006+100, …); for an OPEN it is the
  // clear step plus the class open lag. Both are published by GET /crossing/:id/triggers,
  // so the picker points at the same physical instants the predictor fires on.
  //
  // The key this replaced was `ageSecs`, the age of the train's last berth step — and a
  // train keeps stepping after it crosses (west 0007→0009→0011→0013, east 0002→T686), so
  // each step reset it. At the 2026-08-01 17:43:36 barrier-up, 1H46 had crossed 175 s
  // earlier but stepped into 0013 36 s earlier, while 1N47 had crossed 51 s earlier and
  // was standing in 0002. `ageSecs` chose 1H46 — and the app was at that moment rendering
  // "Passed (+4m54s)" beside the train it recommended. The observation went into the sheet
  // against the wrong train.
  //
  // Why the trigger and not simply "nearest the crossing": the open trigger sits AFTER the
  // crossing (clear step + 18–40 s), so a train 20 s short of the road ranks worse than one
  // 80 s past it. That is the physical truth — the barrier cannot rise before a train has
  // cleared — and the asymmetry comes out of the calibrated lag rather than a hand-set
  // constant. With no triggers to hand the reference degrades to the crossing itself, which
  // is still strictly better than the step age.

  // Signed seconds until the train reaches the crossing: positive ahead of it, negative
  // once past. null when the train isn't on the chain at all.
  function secsToCrossing(t, nowMs) {
    var e = eta(t, nowMs);
    if (!e) return null;
    return e.secs != null ? e.secs : -(e.sinceSecs || 0);
  }

  // Where this event's trigger sits for this train, in signed seconds-before-crossing.
  // CLOSE: the class's own firesSecsBeforeCrossing. OPEN: minus the class's open lag,
  // since that trigger is that many seconds AFTER the crossing. 0 when we can't tell,
  // which makes the reference the crossing itself.
  function triggerRef(type, t, triggers) {
    if (!triggers || !t) return 0;
    var dir = t.direction, i, list;
    if (type === 'opening' || type === 'OPEN') {
      // The backend keys open lags by passenger/freight only (see _getOpenLagSecs), not by
      // the five close classes, so collapse to the same two buckets it uses.
      var cls = ((t.trainClass || t.type) === 'freight') ? 'freight' : 'passenger';
      list = triggers.open || [];
      for (i = 0; i < list.length; i++) {
        if (list[i].direction === dir && list[i].trainClass === cls) {
          return typeof list[i].lagSecs === 'number' ? -list[i].lagSecs : 0;
        }
      }
      return 0;
    }
    list = triggers.close || [];
    for (i = 0; i < list.length; i++) {
      if (list[i].direction === dir && list[i].trainClass === t.trainClass) {
        return typeof list[i].firesSecsBeforeCrossing === 'number' ? list[i].firesSecsBeforeCrossing : 0;
      }
    }
    return 0;
  }

  // Seconds between this train and the trigger that fires this event. null off-chain, so
  // callers can sort those last rather than inventing a distance for them.
  //
  // Two things are physically impossible and the distance alone does not rule them out: a
  // barrier does not close for a train that has already gone, and it does not rise for one
  // that has not yet arrived. Those trains are ranked into a band ABOVE every eligible one
  // (INELIGIBLE_BAND) instead of being dropped, so they still appear in the picker and can
  // still be chosen when nothing else is on the chain — which is the case that matters when
  // the berth feed is lagging. The 2026-07-27 replay is what caught this: without the guard
  // a CLOSE was attributed to a train that had crossed 25 s earlier.
  //
  // Note `secs` is clamped at zero by eta() and `sinceSecs` is only set for a passed train,
  // so s < 0 is exactly prox.stage === 'passed' — the same test the berth-based filter this
  // replaced was making, now expressed once for both apps.
  var INELIGIBLE_BAND = 90000;
  function eventRank(type, t, nowMs, triggers) {
    var s = secsToCrossing(t, nowMs);
    if (s == null) return null;
    var opening = (type === 'opening' || type === 'OPEN');
    var rank = Math.abs(s - triggerRef(type, t, triggers));
    var possible = opening ? (s <= 0) : (s >= 0);
    return possible ? rank : INELIGIBLE_BAND + Math.min(rank, 9999);
  }

  // The app's best guess at which train an observed event belongs to: nearest its trigger.
  //
  // The two events differ in what they do when nothing eligible is on the chain, and the
  // asymmetry is deliberate — it is the behaviour both apps already had, kept because a
  // wrong suggestion is worse than none. A picker default gets accepted: every one of the
  // 15 rows in the 1 Aug session carries wasOurGuess=TRUE, including the one Rich then
  // annotated as the wrong train.
  //  - OPEN falls back to an approaching train. A barrier that has just risen means a train
  //    HAS cleared, so if none shows as cleared the berth feed is behind and the train about
  //    to be named is very likely the right one.
  //  - CLOSE does not fall back. No approaching train means the one causing the close has
  //    not been sighted in our berths yet; the trains that HAVE been sighted are the ones
  //    that already went, and naming one of those is a guess with nothing behind it. The
  //    2026-07-27 replay produced exactly that — a close attributed to a train 2 s past the
  //    road. They stay in the list (see eventRank) so a human can still pick one.
  function suggestForEvent(type, trains, nowMs, triggers) {
    var allowIneligible = (type === 'opening' || type === 'OPEN');
    var best = null, bestRank = Infinity;
    (trains || []).forEach(function (t) {
      var r = eventRank(type, t, nowMs, triggers);
      if (r == null || r >= bestRank) return;
      if (r >= INELIGIBLE_BAND && !allowIneligible) return;
      best = t; bestRank = r;
    });
    return best;
  }

  // ---- live-train enrichment (feedback / attribution) -----------------------------
  function trainKind(hc) { if (!hc) return 'passenger'; var c = hc.charAt(0); if (c === '6' || c === '7') return 'freight'; if (c === '5') return 'ecs'; if (c === '3') return 'test'; return 'passenger'; }
  // Extract HH:MM from a feed time (full ISO like 2026-07-24T08:29:00, or already HH:MM).
  function hhmm(t) { if (!t) return ''; var m = String(t).match(/(\d{2}):(\d{2})/); return m ? m[0] : ''; }

  // Turn one /live train into the record the pickers display and the sheet records.
  // `join(headcode)` is supplied by the caller and returns { sched, live } Dates from
  // its own closure history — the two apps keep different pools, the join shape is the
  // same. Berth-strike history comes straight from the feed.
  function enrich(lt, join) {
    // NOTE: this object is what a barrier observation RECORDS — the observer snapshots it at the
    // moment of a capture and feedbackPayload reads fields straight off it. So adding a field
    // here is only half a change: it also needs a column in shared/apps-script-feedback.gs, or
    // it gets collected and then silently discarded at the sheet.
    var tm = (join && join(lt.headcode)) || { sched: null, live: null };
    var prox = proximity(lt.berth, lt.direction);
    var strikes = (lt.history || []).map(function (h) { return { berth: h.berth || h.to || '', ts: h.ts || '', event: h.event || '' }; });
    return {
      headcode: lt.headcode, direction: lt.direction || '',
      route: (lt.origin || '?') + ' → ' + (lt.destination || '?'),
      type: trainKind(lt.headcode), berth: lt.berth || '', ageSecs: lt.ageSecs || 0,
      // Feed fields passed straight through, so an enriched train is a superset of the raw
      // one and callers never need to keep both.
      origin: lt.origin || null, destination: lt.destination || null,
      stopping: lt.stopping, fromBerth: lt.fromBerth || null, event: lt.event || null,
      lastSeen: lt.lastSeen || null,
      // The class the BACKEND's prediction used, and the two flags that decide it. Recorded
      // with every barrier observation so calibration groups trains exactly the way the
      // predictor groups them. `type` above is this app's own guess from the headcode's first
      // character; trainClass is the real thing and the two can legitimately disagree.
      // Tri-state is preserved: null means unknowable, which is not the same as false.
      trainClass: lt.trainClass || null,
      callsAtStation: lt.callsAtStation === undefined ? null : lt.callsAtStation,
      callsAtApproach: lt.callsAtApproach === undefined ? null : lt.callsAtApproach,
      prox: prox,
      // When this train stepped into its current berth, on the DEVICE clock: the feed's
      // ageSecs is server-computed, so subtracting it from local "now" at the moment the
      // response lands gives a device-consistent instant with no clock-skew correction
      // needed. Drives the live countdown in eta().
      strikeAtMs: Date.now() - (lt.ageSecs || 0) * 1000,
      // Four Portslade times from the live feed (backend-provided): scheduled & live
      // (estimated) arrival & departure.
      schedArr: hhmm(lt.schedArr), schedDep: hhmm(lt.schedDep),
      // The REAL live estimate, blank when the feed gives none. Kept separate from the
      // display value below because the two must not be confused: a train that has lost
      // its estimate was being shown — and logged — as "on time", since the fallback made
      // live equal scheduled. This is the field the calibration payload carries, so a
      // "live" column in the sheet always means an actual live estimate.
      liveArrReal: hhmm(lt.liveArr), liveDepReal: hhmm(lt.liveDep),
      // Display value: falls back to scheduled so the card is never blank.
      liveArr: hhmm(lt.liveArr) || hhmm(lt.schedArr), liveDep: hhmm(lt.liveDep) || hhmm(lt.schedDep),
      schedStr: tm.sched ? fmtShort(tm.sched) : '', liveStr: tm.live ? fmtShort(tm.live) : '',
      // The backend's own predicted crossing time for this train, when it is joined to a
      // closure. Drives the live position countdown — see PREDICT.eta().
      bestTime: tm.live || null,
      strikes: strikes
    };
  }

  // ---- feedback payload -----------------------------------------------------------
  // One payload shape for BOTH apps, so a row in the sheet means the same thing however
  // it was recorded. `evt` is the frozen event { eventId, type, tsISO, predictedState,
  // snapshot, guess }; `hc` is the selected headcode (null = not sure); `extra` carries
  // the recorder-specific columns (source, confidence, note, prediction snapshot…).
  // eventId ties the button-tap post and the final submission to one row, so a later
  // selection updates the row already written at the tap.
  // A tri-state flag as a sheet cell. true/false survive as booleans; null, undefined and
  // the feed's literal "unknown" all become blank. Writing false for "we don't know" would
  // silently merge two different states that select different close anchors.
  function tri(v) {
    if (v === true || v === false) return v;
    return '';
  }
  function feedbackPayload(evt, hc, completed, extra) {
    if (!evt) return null;
    var sel = hc ? evt.snapshot[hc] : null;
    var g = evt.guess;
    var out = {
      eventId: evt.eventId, completed: !!completed,
      crossing: evt.crossing, crossingName: evt.crossingName,
      eventTimestamp: evt.tsISO, event: evt.type, predictedState: evt.predictedState,
      ourGuessHeadcode: g?g.headcode:'', ourGuessRoute: g?g.route:'', ourGuessDirection: g?g.direction:'',
      ourGuessType: g?g.type:'',
      ourGuessSchedArr: g?g.schedArr:'', ourGuessSchedDep: g?g.schedDep:'', ourGuessLiveArr: g?g.liveArrReal:'', ourGuessLiveDep: g?g.liveDepReal:'',
      ourGuessPosition: g?g.posLabel:'', ourGuessBerth: g?g.berth:'',
      ourGuessBerthHistory: g?JSON.stringify(g.strikes||[]):'',
      ourGuessStopping: tri(g && g.stopping), ourGuessClass: (g && g.trainClass) || '',
      ourGuessCallsAtStation: tri(g && g.callsAtStation), ourGuessCallsAtApproach: tri(g && g.callsAtApproach),
      submittedAt: new Date().toISOString(),
      selectedHeadcode: sel?sel.headcode:'', selectedRoute: sel?sel.route:'', selectedDirection: sel?sel.direction:'',
      selectedType: sel?sel.type:'',
      selectedSchedArr: sel?sel.schedArr:'', selectedSchedDep: sel?sel.schedDep:'', selectedLiveArr: sel?sel.liveArrReal:'', selectedLiveDep: sel?sel.liveDepReal:'',
      selectedPosition: sel?sel.posLabel:'', selectedBerth: sel?sel.berth:'',
      selectedBerthHistory: sel?JSON.stringify(sel.strikes||[]):'',
      selectedStopping: tri(sel && sel.stopping), selectedClass: (sel && sel.trainClass) || '',
      selectedCallsAtStation: tri(sel && sel.callsAtStation), selectedCallsAtApproach: tri(sel && sel.callsAtApproach),
      wasOurGuess: !!(sel && g && sel.headcode===g.headcode), notSure: !!(completed && !hc)
    };
    if (extra) { for (var k in extra) { if (Object.prototype.hasOwnProperty.call(extra, k)) out[k] = extra[k]; } }
    return out;
  }

  root.PREDICT = {
    CLOSING_SOON_MS: CLOSING_SOON_MS,
    CHAIN: CHAIN, CHAININ: CHAININ, setChain: setChain,
    setDirections: setDirections, dirLook: dirLook,
    fmtTime: fmtTime, fmtShort: fmtShort, fmtCountdown: fmtCountdown, fmtUncertainty: fmtUncertainty,
    fmtCountdownRough: fmtCountdownRough, fmtWhen: fmtWhen, fmtSoon: fmtSoon,
    fmtHeld: fmtHeld, fmtEta: fmtEta, heldRef: heldRef, barrierCurrent: barrierCurrent, slideMinimums: slideMinimums,
    NOT_SEEN_MS: NOT_SEEN_MS, parseForecast: parseForecast, slideForecast: slideForecast, forecastLook: forecastLook,
    forecastNext: forecastNext, forecastFirst: forecastFirst, forecastOverdue: forecastOverdue, placeForecasts: placeForecasts,
    fmtDuration: fmtDuration, fmtDownFor: fmtDownFor, fmtLength: fmtLength,
    buildClosures: buildClosures, getWindowTier: getWindowTier, parseTrains: parseTrains,
    derive: derive, stateLabel: stateLabel,
    proximity: proximity, etaToCrossing: etaToCrossing, eta: eta,
    secsToCrossing: secsToCrossing, triggerRef: triggerRef,
    eventRank: eventRank, suggestForEvent: suggestForEvent,
    trainKind: trainKind, hhmm: hhmm, enrich: enrich, feedbackPayload: feedbackPayload
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
