/*
 * shared/closure-card.js — the closure card, rendered identically by both front-ends.
 *
 * Why this is shared rather than "presentation, so it lives in each app". The usual split
 * in this repo is right: shared maths, separate prose, because "Approaching (~3 min)" is
 * for a passer-by and "Approaching (3m20s)" is for someone with a stopwatch. This is the
 * exception, and deliberately so — the observer's job is to show WHAT THE PUBLIC APP IS
 * SHOWING so that a mismatch is a real bug. A second copy of this markup would make the two
 * apps able to disagree about the same closure at the same moment, which is precisely the
 * failure shared/predict.js exists to prevent. So: one string builder, one stylesheet
 * (shared/closure-card.css), both apps.
 *
 * DOM-free like predict.js — returns an HTML string, no build step, loads via <script>.
 * It formats; it does not decide. Every value comes from a period built by
 * PREDICT.buildClosures, so it cannot invent a number the prediction core didn't produce.
 */
(function (root) {
  'use strict';
  var P = root.PREDICT;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Four-state freight label, by descending confidence. A TD sighting today is live
  // confirmation and beats recent history; recent history beats schedule-only. A Q-flagged
  // freight with a low historical run rate is the typical false-positive culprit, and
  // saying so is the difference between a useful prediction and a cried wolf.
  function typeLabel(t) {
    if (t.trainType !== 'freight') return '';
    if (t.tdSeen) return ' (freight — confirmed)';
    if (t.runsAsRequired && t.recentRunRate !== null && t.recentRunRate < 0.3) {
      return ' (freight — usually doesn’t run)';
    }
    if (t.runsAsRequired) return ' (freight — may not run)';
    return ' (freight)';
  }

  // Which trains this closure is for — direction, route, and how much to trust a freight.
  // No time and no punctuality label, deliberately (2026-08-14).
  //
  // The card header already answers the only question the app exists to answer: when the
  // barrier moves, and for how long. A train's own time answered a different question and
  // answered it ambiguously — it was the Portslade STATION time for a train off the live
  // departure board (westbound departure, eastbound arrival) but an estimate of the time at
  // the CROSSING for one off the timetable (freight, ECS, anything beyond the ~2h board
  // horizon). Same column, two meanings, no way to tell which from looking.
  //
  // It was also the one thing on the card that could be confidently wrong. The feed swaps a
  // forecast for a published actual once a train has been past, and we were not reading the
  // actual: so ~180 services a day spent about 90s each showing their timetabled time beside
  // the words "On time" — 1H42 on 2026-08-14 read "17:29 On time" while it was physically on
  // the crossing 9 minutes late, which is what got this looked at. That fault is fixed at
  // source in the backend, but the column it was displayed in was not worth keeping either.
  //
  // Timing doubt still gets said, once per closure rather than once per train: the
  // .closure-warn line above, and the held / "any moment now" treatments in the header.
  // (The ± band was part of that set until 2026-08-14; the window it came from now reaches
  // the user only as the precision of the pill's countdown — see fmtWhen in predict.js.)
  function trainRow(t) {
    var look = root.PREDICT.dirLook(t.direction);   // this crossing's arrow + colour (setDirections)
    return '<div class="closure-train">'
      + '<span style="color:' + look.colour + ';font-weight:700;flex-shrink:0">' + look.arrow + '</span>'
      + '<span class="closure-train-route">' + esc(t.origin) + ' → ' + esc(t.destination) + esc(typeLabel(t)) + '</span>'
      + '</div>';
  }

  // One closure period. `now` is a Date; the caller re-renders on its own tick.
  //
  // `heldT` (PREDICT.heldRef) is where a HELD value is measured from: the moment the
  // payload was built, not now. A bound that loses a second a second between polls is a
  // countdown, not a bound. Defaults to `now` so a caller that has no payload age still
  // renders — the observer passes it, the public app passes it.
  function cardHtml(p, now, heldT) {
    var t = now.getTime();
    if (typeof heldT !== 'number') heldT = t;
    // A period holding open has not finished when its end passes — the train has not
    // performed its clear step (register #14) — so "are we in it" cannot be the clock
    // alone. Same test as PREDICT.derive, for the same reason.
    var isCurrent = p.barrier ? P.barrierCurrent(p, t) : t >= p.start.getTime() && (p.holdingOpen || t <= p.end.getTime());
    // Measure from the PREDICTED close, not the confirmed `start`. Everything the user
    // sees (header countdown, the time on this row, the Down For card) targets the
    // predicted close, and `start` sits earlier by the safety-net margin — measuring
    // from it would overstate the closure and disagree with the Down For card.
    // fmtDownFor, the SAME formatter the "Down For" card uses — not merely the same
    // rounding. Both already rounded to 10s so the VALUE always agreed, but the two
    // spellings did not: on 2026-08-03 this pill read "3m" beside a card reading
    // "3 mins", 132 samples across the day (register UX5). They differed only on exact
    // whole minutes; every mixed value ("1m 50s") already matched, which is why it
    // survived a rounding fix. One formatter is the only way they cannot drift again.
    // No '~' strip needed — fmtDownFor does not add one.
    var duration = P.fmtDownFor(p.end - (p.predictedStart || p.start));
    var html = '<div class="closure-card' + (isCurrent ? ' closure-active' : '') + '">';
    html += '<div class="closure-hdr">';

    if (isCurrent) {
      html += '<span class="closure-time closure-now">NOW — ' + P.fmtShort(p.end) + '</span>';
      // How much longer it stays shut, counting down — the SAME value and the same
      // formatter as the observer's Next Open card above, deliberately. derive() sets that card from
      // `current.end` and `current.holdingOpen` (predict.js), which is exactly the pair
      // passed here, so the two cannot drift apart: a user glancing between them sees one
      // number, not two that agree by luck.
      //
      // fmtEta carries the held case with it — "> 9s" while the train has not cleared,
      // "held" once even that bound has passed, "Soon" when a live countdown reaches zero
      // before the state catches up. Each is the token the card above is showing at that
      // moment, so the mirror holds in the awkward states too, not just the tidy one.
      //
      // The closure's TOTAL length is no longer printed here. It was a static number
      // sitting where a moving one belongs, and "Closed 2m 20s · opens in 1m 16s" made the
      // reader work out which of the two was the answer to "how long until I can cross".
      html += '<span class="closure-pill closure-pill-active">Closed '
        + P.fmtEta(p.end.getTime() - (p.holdingOpen ? heldT : t), p.holdingOpen) + '</span>';
    } else {
      var w = p.window || { imminent: false, halfWidthSecs: 120 };
      // Show the PREDICTED close time/countdown (matches the header countdown);
      // isCurrent above still gates on the confirmed start.
      var pStart = p.predictedStart || p.start;
      var secsUntil = pStart.getTime() - t;
      if (p.closePending) {
        // The trigger has not fired and its projection has expired: the time on this row is
        // a lower bound, so showing a clock time would be a false precision. Say what is
        // actually happening instead — a train stopped short of the crossing means the
        // barrier is NOT about to drop, which is the opposite of what the old "Soon" said.
        html += '<div class="closure-time-group"><span class="closure-time closure-held">Train held</span></div>';
        html += '<span class="closure-pill">Closed ' + duration + ' · not before '
          + P.fmtCountdown(Math.max(0, pStart.getTime() - (p.closeBehind ? t : heldT))) + '</span>';
      } else if (w.imminent) {
        // The end is a real prediction here: `imminent` means the trigger HAS fired and the
        // state is catching up (register #14), so only the start is too close to put a clock
        // time on. Same range as below, with the phrase standing in for the start.
        //
        // The pill drops its own "· any moment now": it repeated the header word for word,
        // and at 390px the two together overflowed the row — measured, the end truncated to
        // "17:4" and the pill ellipsised to "any momen…". A half-printed clock time is worse
        // than no clock time. Losing the duplicate is what buys the range its room.
        html += '<div class="closure-time-group"><span class="closure-time closure-imminent">Any moment now — ' + P.fmtShort(p.end) + '</span></div>';
        html += '<span class="closure-pill">Closed ' + duration + '</span>';
      } else {
        // No ± band (2026-08-14). The window is still computed and still used — it decides
        // whether the pill's countdown is spelled to the second or rounded (`fmtWhen`
        // below) — it is just no longer drawn. Confidence is expressed by improving the
        // prediction, not by printing an error bar beside it.
        html += '<div class="closure-time-group"><span class="closure-time">' + P.fmtShort(pStart) + ' — ' + P.fmtShort(p.end) + '</span></div>';
        html += '<span class="closure-pill">Closed ' + duration + ' · ' + P.fmtWhen(secsUntil, w.halfWidthSecs >= 60) + '</span>';
      }
    }
    html += '</div>';

    var hasUncertain = p.trains.some(function (x) { return x.isUncertain; });
    if (hasUncertain) {
      html += '<div class="closure-warn">⚠ Timing uncertain — train delayed with no estimate</div>';
    }
    for (var j = 0; j < p.trains.length; j++) html += trainRow(p.trains[j]);
    return html + '</div>';
  }

  // The periods worth showing at `now`: everything that hasn't finished, plus a minute of
  // grace so a closure doesn't vanish the instant it ends. `limit` caps the list.
  function relevant(periods, now, limit) {
    var t = now.getTime();
    var out = [];
    for (var i = 0; i < (periods || []).length; i++) {
      var p = periods[i];
      // A closure the real barrier holds down stays listed past its open estimate (rule 5: "Any moment").
      if (p.holdingOpen || p.barrier === 'down' || p.end.getTime() > t - 60000) out.push(p);
      if (limit && out.length >= limit) break;
    }
    return out;
  }

  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

  // What list-motion.js tells rows and trains apart by: data-at, a row's time in minutes; data-t, a train's headcode (a
  // timetable row has none until its train is on the signalling); data-r, its route.
  function atAttr(d) { return ' data-at="' + Math.round(d.getTime() / 60000) + '"'; }
  function trainLine(t) {
    return '<span data-t="' + (t.headcode ? esc(t.headcode + '/' + t.direction) : '') + '" data-r="' + esc(t.origin + '>' + t.destination + '/' + t.direction) +
      '" class="cr-train">' + esc(t.origin) + ' → ' + esc(t.destination) + esc(typeLabel(t)) + '</span>';
  }

  // The same closure as a ROW — the public app's layout since the 2026-11 rebrand. Left: when it
  // closes ("Now" for the current one), with how long underneath ("Closed for 2m 30s", or for the
  // current one "Open in 1m 12s"). Middle: every train, origin → destination. Right: how soon, in a
  // pill ("In 8 mins"), on every row, the first too: the status box counts down to that one as well, but without
  // its pill it looked like a fault. Always whole minutes, "In 2 mins", "In 1 min", down to "Under 1 min": the seconds are the
  // box's (Rich, 30 Dec 2026; the last one was "In under a minute" until 1 Jan 2027, so wide that it re-wrapped the names).
  // The observer keeps cardHtml, whose pill has seconds when the window is narrow.
  //
  // Same values, same formatters and the same held / imminent rules as cardHtml — only arranged
  // differently — so the two layouts cannot describe one closure two ways. (One difference, Rich 26 Dec 2026: "Closed for" is
  // by fmtLength here, as in the status box: whole minutes for a closure an hour or more away; the observer's cards keep the seconds.) In particular the
  // current closure's "Open in" countdown is P.fmtEta on exactly the pair the status box's "Opening in" is
  // derived from (see the comment in cardHtml), and card-test.js checks the two agree.
  // `openStill`: the countdown to this closure's end has stood still (crossing.js stoodStill): a minimum, "or more", as in the box.
  function rowHtml(p, now, heldT, openStill) {
    var t = now.getTime();
    if (typeof heldT !== 'number') heldT = t;
    var isCurrent = p.barrier ? P.barrierCurrent(p, t) : t >= p.start.getTime() && (p.holdingOpen || t <= p.end.getTime());
    var startsAt = p.predictedStart || p.start;
    var duration = P.fmtLength(p.end - startsAt, startsAt - now);
    var when, whenCls = '', under, pill = '', pillCls = '';
    if (isCurrent) {
      var openLeft = p.end.getTime() - (p.holdingOpen ? heldT : t);
      var eta = P.fmtEta(openLeft, p.holdingOpen);
      when = 'Now'; whenCls = ' cr-now';
      // fmtEta's tokens put into words: "held" once even the bound has passed (the train has not cleared); "Soon" once the open
      // time has passed and the barrier is still down; a held open is a minimum, "or more" (tickets 06 + 11: the state's words
      // are said once, in the heading and the line under it, never again here).
      under = eta === 'held' ? 'Open once the train is clear' : eta === 'Soon' ? 'Was due to open at ' + P.fmtShort(p.end)
        : p.holdingOpen || (openStill && p.openMin) ? 'Open in ' + P.fmtCountdown(openLeft) + ' or more' : 'Open in ' + eta;
      // The real barrier (predict.js derive): down with no train expected, or still down past its open estimate.
      if (p.barrier === 'down' && p.openUnknown) under = 'No train expected';
    } else {
      var pStart = p.predictedStart || p.start;
      under = 'Closed for ' + duration;
      if (p.closePending) {
        // Held: the time it was due (since the hold began), in grey; "Overdue" once even the minimum has passed. Behind the
        // train ahead (closeBehind): the soonest it can come down, that train's barrier-up, in grey.
        when = p.closeBehind ? P.fmtShort(pStart) : p.closePendingSince ? P.fmtShort(p.closePendingSince) : '—'; whenCls = ' cr-held';
        if (pStart.getTime() - (p.closeBehind ? t : heldT) <= 0) pill = 'Overdue';
      } else if (pStart.getTime() <= t) {
        // Its time has come and it has not closed yet: the time it was due, "Overdue", and when it reopens (the reopen holds
        // when the barrier is late; "Closed for" would overstate it).
        when = P.fmtShort(pStart); pill = 'Overdue'; pillCls = ' cr-pill-imminent';
        if (p.end.getTime() > t) under = 'Open in ' + P.fmtCountdown(p.end.getTime() - t);
      } else {
        when = P.fmtShort(pStart);
        pill = pStart.getTime() - t < 60000 ? 'Under 1 min' : cap(P.fmtWhen(pStart.getTime() - t, true));
      }
    }
    var html = '<div class="cr-row' + (isCurrent ? ' cr-current' : '') + '"' + atAttr(startsAt) + '>';
    html += '<span class="cr-when' + whenCls + '">' + esc(when) + '</span>';
    html += '<span class="cr-trains">';
    for (var j = 0; j < p.trains.length; j++) html += trainLine(p.trains[j]);
    html += '</span>';
    if (pill) html += '<span class="cr-pill' + pillCls + '">' + esc(pill) + '</span>';
    // A line carrying a clock time ("Was due to open at 18:55") is set in normal figures: the tabular colon reads "18 : 55".
    html += '<span class="cr-under' + (isCurrent ? ' cr-now' : '') + (/\d\d:\d\d/.test(under) ? ' cr-clock' : '') + '">' + esc(under) + '</span>';
    if (p.trains.some(function (x) { return x.isUncertain; })) {
      html += '<span class="cr-warn">⚠ Timing uncertain — train delayed with no estimate</span>';
    }
    return html + '</div>';
  }

  // A FORECAST train as a row (Yapton ticket 25, part 6; design §6): one the signalling has not seen yet, from
  // PREDICT.parseForecast. One per row, never merged with another, and never a countdown: its barrier-down time as a
  // clock time, "around" it; or "Not yet seen" or "Delayed", with no time (PREDICT.forecastLook). No "Closed for": how long the
  // barrier will be down is not known until the train is on the signalling.
  function forecastRowHtml(f, now) {
    var look = P.forecastLook(f, now.getTime()), seen = look === 'forecast';
    var html = '<div class="cr-row cr-forecast"' + atAttr(f.at) + '>';
    html += '<span class="cr-when' + (seen ? '' : ' cr-held') + '">' + esc(seen ? P.fmtShort(f.at) : '—') + '</span>';
    html += '<span class="cr-trains">' + trainLine(f) + '</span>';
    if (!seen) html += '<span class="cr-pill">' + (look === 'delayed' ? 'Delayed' : 'Not yet seen') + '</span>';
    html += '<span class="cr-under">' + esc(seen ? 'Expected around ' + P.fmtShort(f.at) : 'Time not known yet') + '</span>';
    return html + '</div>';
  }

  // `opts.layout`: 'rows' for the public app, anything else (the observer) for the cards. `opts.forecast` (the public
  // app, where the backend sends them): forecast trains, listed among the closures by time, each on its own row.
  function listHtml(periods, now, limit, heldT, opts) {
    var fc = (opts && opts.layout === 'rows' && opts.forecast) || [];
    // Rows only: a closure that has ended (not held open, not down) is not listed. relevant() keeps it a minute past its end,
    // and rowHtml drew it as one still to come: "08:41 · Any moment now" after every Portslade closure until the next poll
    // dropped it (~150 a day, median 7 s; live-crossings ticket 06). The observer's cards keep relevant() as it is.
    var tt = now.getTime();
    var rel = relevant(opts && opts.layout === 'rows' ? (periods || []).filter(function (p) {
      var cur = p.barrier ? P.barrierCurrent(p, tt) : tt >= p.start.getTime() && (p.holdingOpen || tt <= p.end.getTime());
      return cur || p.holdingOpen || p.barrier === 'down' || p.end.getTime() > tt;
    }) : periods, now, fc.length ? 0 : limit);
    if (!rel.length && !fc.length) return '<div class="empty">No upcoming closures</div>';
    var rows = opts && opts.layout === 'rows';
    var one = function (p) { return rows ? rowHtml(p, now, heldT, opts.openStill) : cardHtml(p, now, heldT); };
    if (!fc.length) return rel.map(one).join('');
    // By time: a closure by its close (the current one first), a forecast train by its barrier-down time, or, shown with no time,
    // where its train can come (PREDICT.placeForecasts).
    var t = tt, items = [];
    rel.forEach(function (p, i) {
      var cur = p.barrier ? P.barrierCurrent(p, t) : t >= p.start.getTime();
      items.push({ k: cur ? -Infinity : (p.predictedStart || p.start).getTime(), i: i, trains: (p.trains || []).map(function (x) { return x.headcode + '|' + x.direction; }), html: function () { return one(p); } });
    });
    fc.forEach(function (f, i) { items.push({ k: f.at.getTime(), i: rel.length + i, f: f, trains: [f.headcode + '|' + f.direction], html: function () { return forecastRowHtml(f, now); } }); });
    P.placeForecasts(items, t).sort(function (a, b) { return a.k - b.k || a.i - b.i; });
    if (limit) items = items.slice(0, limit);
    return items.map(function (x) { return x.html(); }).join('');
  }

  root.CLOSURE_CARD = { cardHtml: cardHtml, rowHtml: rowHtml, forecastRowHtml: forecastRowHtml, listHtml: listHtml,
    relevant: relevant, typeLabel: typeLabel };
})(typeof globalThis !== 'undefined' ? globalThis : this);
