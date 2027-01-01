var API_BASE = 'https://api.railcrossing.uk';
var BASE_URL = 'https://railcrossing.uk/';

var CFG = null;
var trains = [];
var closurePeriods = [];
var vpsClosures = []; // raw backend-computed closures from the last fetch (authoritative timing)
var lastError = '';
var trainHistory = [];
var crossingId = '';
var lastPassedTrain = null;
var closuresVisible = 3;
// How many closures the backend holds (it now sends only as many as we asked for), and how
// old the last payload is — the latter bounds how long we'll honour a holdingOpen period,
// so a device that has lost the backend can't sit on BARRIERS CLOSED forever.
var closureTotal = 0;
// Forecast trains (Yapton ticket 25, part 6; design §6): trains the signalling has not seen yet, from the backend's
// berthFirst.forecast (PREDICT.parseForecast), and how many it has. None on a crossing whose backend sends none.
var forecastRows = [];
var forecastTotal = 0;
// The backend cannot predict (design §5.11 / §6, "Feed down or rebuilding"; Rich, 11 Dec: "agreed"): a berth-first
// backend sends `unavailable` { reason, since, message } and no closures, countdowns or forecast trains. null otherwise.
var outage = null;
var lastPayloadAt = 0;
var payloadAgeMs = Infinity;
// Whether the page has live data to describe (2026-11-23). An empty closure list means one of
// two things: the backend says no train is due, or the page has nothing from the backend at
// all. Only the first may be drawn as BARRIERS OPEN. Before this, a page still waiting for its
// first poll (the 1 s tick beats a slow connection) or whose last poll failed (weak signal, a
// backend restart) showed "Crossing clear" (BARRIERS OPEN's name then) · "No more closures expected today" off the empty list.
//   'n/a'      not a live page: the audit replay harness sets periods itself and never fetches,
//              so it must behave exactly as before
//   'loading'  from initCrossing() until the first poll returns: the page's LOADING markup stands
//   'ok' / 'failed'  the outcome of the latest poll
var liveData = 'n/a';
// Server push (Rich, 3 Dec 2026: "we'd want the server to tell the page of any change on the page"), where the crossing
// has it (crossings.json push: true, from its definition). One connection, GET /crossing/<id>/stream (backend push.js):
// the server sends what changed the moment it changes, and a heartbeat every 10 s when nothing has. shared/stream.js
// keeps what it has sent. The 10 s poll stays as the fallback and runs whenever the stream has been quiet for
// STREAM_QUIET_MS (no connection, a dropped one, a sleeping tab), or when Show More asks for more closures than the
// stream carries (STREAM_LIMIT, backend push.js).
var STREAM_LIMIT = 6, STREAM_QUIET_MS = 15000;
var stream = null, streamState = null, lastStreamAt = 0, streamRetry = null;
// How long the last data is still described (27 Dec 2026): past this the page says "No live data". Without a limit the
// closures it knew of ran out one by one and it said "Crossing clear". The homepage map's rule for its dots, and predict.js's
// for a held close.
var STALE_MS = 90000;
// A request that never answers is given up; an answer that lands after a newer one is dropped (pollSeq asked, takenSeq shown).
var POLL_TIMEOUT_MS = 8000, pollSeq = 0, takenSeq = 0;

var isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1); // iPadOS 13+ reports as a Mac
var isAndroid = /Android/.test(navigator.userAgent);
var lastRefreshTs = null;

function $(id) { return document.getElementById(id); }

// "Add as app" (header button + the Quick Links button). Chrome, Edge and Samsung Internet
// fire beforeinstallprompt once the page meets their install criteria (portslade/
// manifest.webmanifest + some engagement); we keep it so one tap opens the browser's own
// "Install app" dialog. iOS has no equivalent API — Safari only installs from its Share
// menu — so there, and in any browser that hasn't fired the event (yet), the button opens
// the step-by-step guide instead. Guarded throughout: the audit harnesses load this file
// with a stub window that has no addEventListener or matchMedia.
var installPrompt = null;
function isStandaloneApp() {
  try {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
      navigator.standalone === true;
  } catch (e) { return false; }
}
function setAddAppVisible(show) { var b = $('addAppBtn'); if (b) b.classList.toggle('hidden', !show); }
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installPrompt = e; });
  window.addEventListener('appinstalled', function () { installPrompt = null; setAddAppVisible(false); });
  setAddAppVisible(!isStandaloneApp());
}
// The click itself is counted by the button's data-track; these count what it led to
// (shared/track.js, names in docs/analytics.md).
function trackApp(name) { if (typeof window !== 'undefined' && typeof window.TRACK === 'function') window.TRACK(name); }
function addAsApp() {
  if (installPrompt) {
    var p = installPrompt;
    installPrompt = null; // single-use; the browser fires a fresh one if it is dismissed
    p.prompt();
    trackApp('add-app-shown: install prompt');
    if (p.userChoice) p.userChoice.then(function (c) {
      trackApp('add-app-choice: ' + c.outcome);
      if (c.outcome === 'accepted') setAddAppVisible(false);
    }, function () {});
    return;
  }
  var ua = navigator.userAgent || '';
  trackApp('add-app-shown: ' + (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iphone steps'
    : /Android/.test(ua) ? 'android steps' : 'other steps'));
  showModal('homescreen');
}
// The formatters, the closure mapping and the prediction itself all live in
// shared/predict.js, and the observer app renders the same values from the same
// functions — so neither app can drift into its own idea of what the barrier is doing.
// Aliased here so the call sites below read as they always did. Do NOT reintroduce a
// local copy of any of these: a second implementation is exactly the failure this file
// was split to prevent.
var fmtTime = PREDICT.fmtTime, fmtShort = PREDICT.fmtShort, fmtCountdown = PREDICT.fmtCountdown,
    fmtWhen = PREDICT.fmtWhen, fmtSoon = PREDICT.fmtSoon,
    fmtDuration = PREDICT.fmtDuration, fmtLength = PREDICT.fmtLength;
// How long the crossing stays clear from `time`: the gap from it to the EARLIEST predicted
// close still to come, excluding the period that ends at `time` itself. Walks the period list
// rather than reading derive(), which surfaces only the FIRST upcoming closure — while the
// crossing is clear the relevant one is the second, because the first is the closure we are
// counting down to. Null when the backend sent nothing beyond it.
//
// Three things this must NOT do, each of which it used to.
//
// 1. Skip a closure that starts at or before `time`. The test was `s > time`, so a next
//    closure landing before the reopen was passed over and the gap measured to the one after
//    it — the card then promised an open period that the card beside it was simultaneously
//    denying. That is the "Open for 4m 30s" on Rich's 2026-08-31 screenshot: the real next
//    close was 29s BEFORE the reopen, and the answer printed was the 273s gap to the closure
//    after that. A close at or before `time` means there is no open period; the gap is <= 0
//    and statusLines gives it no third line, which is the honest answer.
// 2. Count the period that ends at `time`. Its own close is necessarily before its own end,
//    so with (1) fixed it would always win and the gap would always be negative. `exclude` is
//    the period derive() took `nextOpenTime` from — current while down, upcoming while clear.
// 3. Take the first MATCH IN LIST ORDER rather than the earliest in time. The list is not
//    guaranteed sorted by close, and a period that has already finished can still carry a
//    start in the future (register #14 keeps those alive so an unsighted train still counts
//    down) — so the same `stillDown` test derive() uses skips them here too.
function gapToNextCloseAfter(time, exclude, periods) {
  var now = Date.now(), best = null;
  periods = periods || closurePeriods;
  for (var i = 0; i < periods.length; i++) {
    var p = periods[i];
    if (p === exclude) continue;
    if (!p.holdingOpen && p.end.getTime() <= now) continue;   // already finished
    var s = (p.predictedStart || p.start).getTime();
    if (best === null || s < best) best = s;
  }
  return best === null ? null : best - time;
}
// A forecast train (design §6) that brings the barrier down after `time` and before the closure gapToNextCloseAfter
// found (gapMs from `time`, or null: none): then the open period runs until around ITS time, which has no countdown,
// so the status box says "Open until around 10:26" instead of "Open for …".
function forecastBeforeGap(time, gapMs, fcs) {
  return PREDICT.forecastNext(fcs, Date.now(), time, gapMs == null ? null : time + gapMs, true);
}
// ---- the status box: three lines and the sign (Rich, 28-29 Dec 2026) ----------------------------------
// The state; when it changes; how long what comes next lasts ("Barriers open" / "Closing in 5m 14s" / "Closed for 1m 40s").
// It is the page's one countdown: the two boxes under the header (Next Open, Next Close) said the same things again.
//
// `pr` is PREDICT.derive's answer, `shown` and `fcs` the periods and forecast trains it was given, `t` now. Returns
// { when: [words, figure, after], then: [words, figure] or { more: why }, long }: the figure is drawn bold; long = smaller type. A line never repeats the heading's
// words (live-crossings tickets 06 + 11, Rich agreed 20 Dec 2026). `still`: the countdown has stood still (stoodStill below).
function statusLines(pr, shown, fcs, t, still) {
  var cur = pr.current, up = pr.upcoming;
  if (cur) {
    // Down with no train expected: no open time at all. Held open: the train has not cleared the crossing, so we don't know
    // (register #14); its row gives the minimum. Down past its open estimate: any moment.
    if (pr.openUnknown) return { when: ['No train expected \u2014 opening time unknown'], long: true };
    if (pr.openHeld) return { when: ['Opening once the train is clear'] };
    var end = cur.end.getTime(), left = end - t;
    if (pr.openAwaiting || left <= 0) return { when: ['Opening any moment'] };
    if (still) return { when: ['Opening in', fmtCountdown(left)], then: { more: SLOW } };
    // How long it will be open. A forecast train that comes before the next closure has no countdown: "until around" its time.
    var gap = gapToNextCloseAfter(end, cur, shown), fc = forecastBeforeGap(end, gap, fcs);
    return { when: ['Opening in', fmtCountdown(left)],
             then: fc ? ['Open until around', fmtShort(fc.f.at)] : gap > 0 ? ['Open for', fmtLength(gap, left)] : null };
  }
  // The next close is a forecast train's (design §6): a clock time that does not tick; or one the signalling should have
  // shown by now, or one standing still that can't make its time, which have no time. How long it will be down is not known until
  // the train is moving on the signalling.
  var first = PREDICT.forecastFirst(pr, fcs, t) || (!up && PREDICT.forecastOverdue(fcs, t));
  if (first) return { when: first.look === 'forecast' ? ['Closing around', fmtShort(first.f.at)] : first.look === 'delayed' ? ['Next train delayed'] : ['Next train not yet seen'] };
  if (!up) return { when: ['No more closures expected today'] };
  var close = pr.nextCloseTime.getTime();
  if (pr.closeHeld) {
    // Held: why, from the server's reason (sent only while held) — a train ahead within two sections ("queued") or not yet
    // at the point that lowers the barrier. Never the berth: "0006" means nothing at the roadside. Its time is a minimum,
    // "or more", and stands still between messages (PREDICT.heldRef), except behind the train ahead (closeBehind): that is a
    // moment, that train's barrier-up, so it counts down to it. Once even the minimum has passed, the reason alone.
    var why = /queued/.test(up.closePendingReason || '') ? 'Waiting for the train ahead' : SLOW;
    var least = close - (pr.closeBehind ? t : pr.heldRef);
    return least > 0 ? { when: ['Closing in', fmtCountdown(least), 'or more'], then: [why], long: true } : { when: [why] };
  }
  // Its time has passed and the barriers are not down yet: when it was expected, and when it reopens. No "Closed for": the
  // reopen holds when the barrier comes down late (Yapton's record: down a median 34 s late, up 10 s late), so that figure
  // would overstate it.
  if (close <= t) return { when: ['Expected at', fmtShort(pr.nextCloseTime)],
                           then: up.end.getTime() > t ? ['Open again in', fmtCountdown(up.end.getTime() - t)] : null };
  if (still) return { when: ['Closing in', fmtCountdown(close - t)], then: { more: SLOW } };
  return { when: ['Closing in', fmtCountdown(close - t)], then: ['Closed for', fmtLength(up.end.getTime() - close, close - t)] };
}
// A countdown that stands still, and why (live-crossings ticket 26; Rich agreed 1 Jan 2027). While a train takes longer than usual
// on its way, its time is a minimum, "not before now + X" (predict.js closeMin / openMin): X is right, but on the page it was a
// clock that had stopped, with no word of why, 40-75 min a day at each crossing. After STILL_MS of it the box says so in the words
// of a held train: "Closing in 2m 10s" / "or more" / "Train slower than expected", and the current row "Open in 45s or more". Not at
// once: a third of these stops at Portslade are over in under 3 s, and the words would flash. They go as soon as the number moves.
// The figure is being read, so it keeps its place and its size ("or more" does not fit beside it under 430 px); only the line
// under it changes, and that rolls (rollSub).
var SLOW = 'Train slower than expected';
var STILL_MS = 3000;
var stillOf = null, stillSince = 0;   // which countdown stands still ('open' / 'close', null: none), and since when
function stoodStill(pr, t) {
  var cur = pr.current, up = pr.upcoming;
  var of = cur ? (cur.openMin && !pr.openHeld && pr.nextOpenTime && pr.nextOpenTime.getTime() > t ? 'open' : null)
    : up && up.closeMin && !pr.closeHeld && pr.nextCloseTime.getTime() > t ? 'close' : null;
  if (of !== stillOf) { stillOf = of; stillSince = t; }
  return !!of && t - stillSince >= STILL_MS;
}
// One line of the box. A clock time is set in normal figures, not the countdown's tabular ones, whose colon is digit-wide ("10 : 26").
// { more: why }: two small lines in the place of one, "or more" and why (crossing.css .status-note).
function setLine(id, line) {
  var html = !line ? '' : line.more ? '<span class="status-note">or more <br>' + fbEsc(line.more) + '</span>' : fbEsc(line[0]) + (line[1] ? ' <b class="status-fig' + (/:/.test(line[1]) ? ' status-clock' : '') + '">' + fbEsc(line[1]) + '</b>' : '') +
    (line[2] ? ' <span class="status-more">' + fbEsc(line[2]) + '</span>' : '');
  var el = $(id);
  if (el._html !== html) { el.innerHTML = html; el._html = html; }
}
// The line under the figure when a countdown stops (up) and when it runs again (down), as on a departure board: the old words and
// the new ones move as one strip behind the line's own edges. One movement, nothing fades, the figure above stays still (Rich,
// 1 Jan 2027: "make sure the transition looks nice"). A change half-way turns round from where the strip is.
var ROLL_MS = 1500;           // slow on purpose, as the closures list (Rich chose it on 1 Jan 2027, beside 300)
var rolling = null;           // the roll under way: { was: the old words' copy, anims, done }
function rollSub(line, up) {
  var el = $('statusSub'), box = el.parentNode, line1 = box.clientHeight, y = 0, edge = line1 - tall(el);
  if (rolling) {
    y = new DOMMatrix(getComputedStyle(el).transform).m42;
    edge = parseFloat((/(-?[\d.]+)px\)$/.exec(getComputedStyle(box).clipPath) || [0, edge])[1]);
    rolling.done();
  }
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {      // less movement asked for: nothing slides
    setLine('statusSub', line);
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease' });
    return;
  }
  var was = el.cloneNode(true);
  was.removeAttribute('id'); was.setAttribute('aria-hidden', 'true'); was.classList.add('status-was');
  setLine('statusSub', line);
  box.appendChild(was);
  // The strip moves by one line, the new words straight behind the old; its lower edge goes with it, from one line to two or back.
  var d = up ? line1 : -line1, cut = function (px) { return 'inset(0px 0px ' + px + 'px)'; }, how = { duration: ROLL_MS, easing: getComputedStyle(document.documentElement).getPropertyValue('--rc-ease-move').trim() || 'ease-in-out', fill: 'both' };
  var run = rolling = { anims: [was.animate([{ transform: 'translateY(' + y + 'px)' }, { transform: 'translateY(' + -d + 'px)' }], how),
    el.animate([{ transform: 'translateY(' + (y + d) + 'px)' }, { transform: 'translateY(0)' }], how),
    box.animate([{ clipPath: cut(edge) }, { clipPath: cut(line1 - tall(el)) }], how)],
    done: function () { if (rolling !== run) return; rolling = null; run.anims.forEach(function (a) { a.cancel(); }); was.remove(); } };
  run.anims[1].onfinish = run.done;
}
function tall(el) { return Math.max(el.offsetHeight, el.firstElementChild ? el.firstElementChild.offsetHeight : 0); }
var slowShown = false;        // the line under the figure says "or more" now
// Rolls only when the countdown stops or runs again in front of someone: not with a change of state (the sign moves then), nor
// as the page opens, nor out of sight.
function setSub(line, sameState) {
  var slow = !!(line && line.more), el = $('statusSub');
  var rolls = slow !== slowShown && sameState && line && el._html && !document.hidden && typeof el.animate === 'function';
  if (rolling && (!sameState || !line || (slow !== slowShown && !rolls))) rolling.done();   // the state changed half-way: the words are simply there
  slowShown = slow;
  if (rolls) rollSub(line, slow); else setLine('statusSub', line);
}

// ---- the sign (Rich, 29 Dec 2026: "Fold") ----
// A road sign in the state's colour: a bar across while closed, an arrow ahead while open, "!" while closing soon. All three are
// one white shape: a bar hinged at its middle whose halves fold into the arrow's point, with a stem that comes down out of
// the fold, and, for the "!", the halves closed together over a dot.
// [how high the hinge sits, how far each half has folded (degrees), where the stem ends, where the dot sits], in a 96-unit square.
var SIGN = { CLOSED: [48, 0, 53, 48], CLOSING_SOON: [26, 90, 50, 70], OPEN: [26, 45, 80, 70] };
var SIGN_MS = 450;            // the fold; its colour takes .3s beside it (crossing.css .sign-disc)
var signState = null;         // the state drawn now; null = none (loading, no live data): a plain disc
var signNow = null;           // the four numbers drawn now, so a change half-way turns round from where it is
var signRun = 0;              // the change a waiting animation frame belongs to
function drawSign(p) {
  signNow = p;
  var a = p[1] * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a), w = 5.5;      // 11 wide, 16 with the 5-unit stroke that rounds its corners
  var past = w * Math.tan(Math.min(a, Math.PI / 4));                                 // how far each half runs past the hinge, so they meet in a clean point
  function at(side, x, y) { return (48 + side * (x * cos - y * sin)).toFixed(2) + ' ' + (p[0] + x * sin + y * cos).toFixed(2); }
  function half(side) { return 'M' + [at(side, -past, -w), at(side, 27.5, -w), at(side, 27.5, w), at(side, 0, w)].join('L') + 'Z'; }
  var hinge = p[0].toFixed(2);
  $('signShape').setAttribute('d', half(1) + half(-1) +
    'M' + [at(1, -past, -w), at(-1, -past, -w), '48 ' + hinge].join('L') + 'Z' +
    'M42.5 ' + hinge + 'H53.5V' + p[2].toFixed(2) + 'H42.5Z');
  $('signDot').setAttribute('cy', p[3].toFixed(2));
}
// Like the barrier, it moves only from a state already on the page: opening the page, and data coming back, put it where it
// is. Out of sight (another tab or app in front) it is put there too: a browser holds animation frames back while the page
// is hidden, and people come back to look at the state, not to watch it arrive.
function setSign(st) {
  if (st === signState) return;
  var was = signState, run = ++signRun, moves = !!(SIGN[was] && SIGN[st]) && typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' && !document.hidden;
  var calm = moves && !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  signState = SIGN[st] ? st : null;
  setMoves(moves, was !== 'CLOSING_SOON' && st !== 'CLOSING_SOON');
  setBarrierTone(signState);
  if (!signState) return;                                   // no state class = no symbol (crossing.css .sign-mark)
  if (!moves || calm) {
    drawSign(SIGN[st]);
    if (calm && $('signMark').animate) $('signMark').animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease' });
    return;
  }
  var from = signNow, to = SIGN[st], t0 = null;
  window.requestAnimationFrame(function frame(ts) {
    if (run !== signRun) return;                            // a later change has taken over
    if (t0 === null) t0 = ts;
    var x = Math.min(1, (ts - t0) / SIGN_MS), e = x < .5 ? 4 * x * x * x : 1 - Math.pow(2 - 2 * x, 3) / 2;
    drawSign(from.map(function (v, i) { return v + (to[i] - v) * e; }));
    if (x < 1) window.requestAnimationFrame(frame);
  });
}
// The colours change gently only when the sign moves. Straight between red and green would pass through brown, so that change
// goes by way of amber, as a traffic light does.
function setMoves(moves, direct) {
  setTone($('statusCard'), ['st-moves'], moves ? 'st-moves' : null);
  setTone($('barrierWrap'), ['bw-moves', 'bw-direct'], moves ? 'bw-moves' : null);
  if (moves && direct) $('barrierWrap').classList.add('bw-direct');
}

// Colours live in shared/theme.css. The code only says WHICH tone applies, as a class, so the
// look of the site can change without touching this file. classList.add/remove only: the audit
// harnesses run this file against a stub DOM that has no toggle.
var STATUS_TONES = ['st-closed', 'st-closing', 'st-open', 'st-none'];
var BARRIER_TONES = ['bw-closed', 'bw-closing', 'bw-open'];
function setTone(el, all, tone) {
  all.forEach(function (c) { el.classList.remove(c); });
  if (tone) el.classList.add(tone);
}
function setStatusTone(st) {
  setTone($('statusCard'), STATUS_TONES,
    st === 'CLOSED' ? 'st-closed' : st === 'CLOSING_SOON' ? 'st-closing' : st === 'OPEN' ? 'st-open' : 'st-none');
}
// The sign: null puts it back to the page's own LOADING look (a plain disc).
function setBarrierTone(st) {
  setTone($('barrierWrap'), BARRIER_TONES,
    st === 'CLOSED' ? 'bw-closed' : st === 'CLOSING_SOON' ? 'bw-closing' : st === 'OPEN' ? 'bw-open' : null);
}

// Direction-dependent config helpers — supports both old flat values and new {east, west} objects
function getCloseBefore(direction) {
  if (CFG.closeBefore && typeof CFG.closeBefore === 'object') return CFG.closeBefore[direction] || 1.5;
  return CFG.closeBefore || 1.5;
}
function getOpenAfter(direction, train) {
  // Freight trains take longer to clear — use openAfterFreight if set (calibrated from feedback)
  if (train && train.trainType === 'freight' && CFG.openAfterFreight != null) return CFG.openAfterFreight;
  if (CFG.openAfter && typeof CFG.openAfter === 'object') return CFG.openAfter[direction] || 0.75;
  return CFG.openAfter || 0.75;
}

// The trains, [] with no data to show, or null when what is on the page still stands.
async function fetchNationalRail() {
  var seq = ++pollSeq;
  var ctl = typeof AbortController === 'function' ? new AbortController() : null;
  var timer = ctl ? setTimeout(function () { ctl.abort(); }, POLL_TIMEOUT_MS) : null;
  try {
    // Ask only for as many closures as we can currently display. The default response used
    // to carry the whole day — 22 periods, 18.4 KB measured, of which the page shows three
    // — and that payload was the reason the poll had to be slow. `?limit=` is what makes a
    // 10s refresh cheaper than the old 30s one; Show More raises it (see showMoreClosures).
    var url = API_BASE + '/crossing/' + crossingId + '?limit=' + Math.max(6, closuresVisible + 1);
    var response = await fetch(url, ctl ? { signal: ctl.signal } : undefined);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    var data = await response.json();
    if (seq < takenSeq) return null;
    takenSeq = seq;
    return takeData(data);
  } catch(e) {
    console.error('VPS API error:', e);
    if (seq < takenSeq || (liveData === 'ok' && Date.now() - lastPayloadAt <= STALE_MS)) return null;
    lastError = e.message;
    liveData = 'failed';
    vpsClosures = [];
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// The backend's state, from a poll or from the stream: what the page shows from now on.
function takeData(data) {
  lastError = '';
  vpsClosures = data.upcomingClosures || [];
  // How many the backend HAS, which is no longer the same as how many it sent.
  closureTotal = typeof data.closureCount === 'number' ? data.closureCount : vpsClosures.length;
  outage = data.unavailable || null;
  forecastRows = PREDICT.parseForecast(data.berthFirst && data.berthFirst.forecast);
  forecastTotal = data.berthFirst && typeof data.berthFirst.forecastCount === 'number' ? data.berthFirst.forecastCount : forecastRows.length;
  payloadAgeMs = 0;
  lastPayloadAt = Date.now();
  liveData = 'ok';
  return parseVpsResponse(data);
}

// Both of these are thin wrappers over the shared core — see shared/predict.js.
// Convert the VPS /crossing/<id> JSON into the train-array shape the rest of the app
// expects (backend already deduped + sorted).
function parseVpsResponse(data) { return PREDICT.parseTrains(data); }
// Build display periods straight from the backend's pre-computed closures.
function buildClosuresFromVps(closures) { return PREDICT.buildClosures(closures, CFG); }

var refreshSvgArrow = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 8a6 6 0 11-1.5-4"/><path d="M14 2v4h-4"/></svg>';
var refreshSvgTick = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 8.5l3.5 3.5 6.5-8"/></svg>';

// The arrow turns and becomes a tick only for a refresh somebody asked for. The page fetches by itself every 10 s;
// until 2026-12-27 each of those spun it too, the only thing moving on a page where nothing had changed.
var refreshTickTimer = null;
function setRefreshState(state) {
  var btn = $('refreshBtn');
  if (!btn) return;
  if (refreshTickTimer) { clearTimeout(refreshTickTimer); refreshTickTimer = null; }
  if (state === 'loading') {
    btn.classList.remove('refresh-done');
    btn.innerHTML = refreshSvgArrow;
    btn.classList.remove('refreshing');
    void btn.offsetWidth;
    btn.classList.add('refreshing');
  } else if (state === 'done') {
    btn.classList.remove('refreshing');
    btn.classList.add('refresh-done');
    btn.innerHTML = refreshSvgTick;
    refreshTickTimer = setTimeout(function() { setRefreshState('idle'); }, 1500);
  } else {
    btn.classList.remove('refreshing', 'refresh-done');
    btn.innerHTML = refreshSvgArrow;
  }
}

// byHand: the refresh button, whose icon answers (setRefreshState). Not the page's own 10 s poll.
async function refreshData(byHand) {
  if (!CFG) return;   // no settings file yet: initCrossing is retrying, and there is nothing to draw the answer with
  try {
    if (byHand) setRefreshState('loading');
    var liveTrains = await fetchNationalRail();
    if (liveTrains) {
      $('errorBox').classList.add('hidden');   // only now, so a message still true does not blink at every poll
      useTrains(liveTrains);
    }
    updateStatus();   // at once, as the stream does, not up to a second later: the barrier is what people came for
    if (byHand) setRefreshState(!liveTrains || liveData === 'failed' ? 'idle' : 'done');   // the tick only for new data
  } catch(e) {
    // A fault in drawing the page, not in reaching the data (fetchNationalRail catches its own). The reason is for
    // the console; the visitor gets what to do.
    console.error('Refresh error:', e);
    $('errorBox').textContent = 'Something went wrong showing the times. Reload the page to try again.';
    $('errorBox').classList.remove('hidden');
    if (byHand) setRefreshState('idle');
  }
}

// The trains and closures of the latest data, drawn.
function useTrains(liveTrains) {
  if (liveTrains.length > 0) {
    trains = liveTrains;
    for (var th = 0; th < trains.length; th++) {
      var t = trains[th];
      var found = false;
      for (var hi = 0; hi < trainHistory.length; hi++) {
        if (trainHistory[hi].dedupKey === t.dedupKey) { found = true; trainHistory[hi] = t; break; }
      }
      if (!found) trainHistory.push(t);
    }
    var cutoff = new Date(new Date().getTime() - 3600000);
    trainHistory = trainHistory.filter(function(t) { return t.bestTime > cutoff; });
    lastRefreshTs = new Date();
  } else {
    // No trains, and nothing to add here. A failed poll or an outage is said in the status box and the list; an answer
    // with no trains in it is a quiet spell, or a barrier down with no train to explain it, and both of those say so too.
    // The server never sends an empty answer for a fault: it sends `unavailable`. Until 28 Dec 2026 this put up a red
    // "No live data" box, under a status box saying the barriers were open.
    trains = [];
  }
  // Render the backend's pre-computed closures — they carry the authoritative,
  // TD clear-step-anchored OPEN time (and hold-until-cleared). buildClosuresFromVps
  // safely returns [] when the backend sent none.
  closurePeriods = buildClosuresFromVps(vpsClosures);
  renderClosures();
  renderDebugPanel();
}

// ---- server push ---------------------------------------------------------------------------
function streamLive() { return !!stream && Date.now() - lastStreamAt < STREAM_QUIET_MS; }
function startStream() {
  if (!CFG || !CFG.push || typeof EventSource === 'undefined' || stream) return;
  if (closuresVisible + 1 > STREAM_LIMIT) return;
  streamState = STREAM.create();
  stream = new EventSource(API_BASE + '/crossing/' + crossingId + '/stream');
  ['snapshot', 'change', 'hb'].forEach(function (type) {
    stream.addEventListener(type, function (e) {
      if (!stream) return;
      var msg;
      try { msg = JSON.parse(e.data); } catch (x) { return; }
      var now = Date.now();
      if (!STREAM.apply(streamState, type, msg, now)) return;
      lastStreamAt = now;
      takenSeq = pollSeq + 1;   // newer than any poll already asked for
      $('errorBox').classList.add('hidden');
      useTrains(takeData(STREAM.data(streamState)));
      // At once, not at the next second: a barrier coming down shows the moment the server hears of it.
      updateStatus();
    });
  });
  // EventSource reconnects by itself after a dropped line (retry: 5 s, from the server), but an error reply (502 while the
  // server restarts) closes it for good. Then open a new one, 20-40 s on so every page is not back at once. The poll covers the gap.
  stream.onerror = function () {
    if (!stream || stream.readyState !== 2) return;
    stopStream();
    clearTimeout(streamRetry);
    streamRetry = setTimeout(startStream, 20000 + Math.random() * 20000);
  };
}
function stopStream() { if (stream) { stream.close(); stream = null; streamState = null; lastStreamAt = 0; } }

// The card markup itself lives in shared/closure-card.js, because the observer renders the
// SAME view and a second copy would let the two apps disagree about one closure — see the
// note at the top of that file. This function now owns only what is specific to the public
// app: which periods are relevant, and the Show More control.
// The closures as shown at this moment: each minimum moved on by the payload's age (predict.js slideMinimums).
function shownPeriods() {
  var age = lastPayloadAt ? Date.now() - lastPayloadAt : 0;
  return PREDICT.slideMinimums ? PREDICT.slideMinimums(closurePeriods, age) : closurePeriods;
}
// The forecast trains as shown at this moment: a minimum moved on by the payload's age, as a closure's.
function shownForecasts() {
  var age = lastPayloadAt ? Date.now() - lastPayloadAt : 0;
  return PREDICT.slideForecast(forecastRows, age);
}

// The page's placeholder rows (crossing-page template) with a message in the first. No live data is a pause, not an
// ending: with the room kept, the page below stays put when the data goes and when it comes back (it jumped up by
// 193px, 0.09 on Google's layout-shift scale where 0.1 fails).
function waitingRows(text) {
  function row(t) {
    return '<div class="cr-row cr-skel"' + (t ? '' : ' aria-hidden="true"') + '><span class="cr-when">&nbsp;</span>' +
      '<span class="cr-trains"><span class="cr-train">' + (t || '&nbsp;') + '</span></span><span class="cr-under">&nbsp;</span></div>';
  }
  return row(text) + row('') + row('') +
    '<button class="show-more-btn" type="button" tabindex="-1" aria-hidden="true" disabled style="visibility:hidden">Show more closures</button>';
}

// Puts the list on the page, with whatever goes with it further down. Rows that merge, split, swap or end slide to their new
// places and the page below goes with them (list-motion.js); everything else, and every change out of sight, is put in place
// at once. So is the answer to Show More (`listGrows`): a tap is answered now.
var listGrows = false;
function drawList(html, also) {
  var list = $('closureList');
  if (typeof LIST_MOTION !== 'undefined' && list.animate) LIST_MOTION.draw(list, html, !document.hidden && !listGrows, also);
  else { list.innerHTML = html; also(); }
}
function hideShowMore() { $('showMoreBtn').classList.add('hidden'); }

function renderClosures(periods) {
  // Before the first poll returns, leave the page's placeholder cards alone: rendering an empty
  // list then wrote "No upcoming closures" with no data behind it, and collapsed the list so the
  // page jumped when the closures arrived. After a failed poll, say there is no data (see liveData).
  if (liveData === 'loading') return;
  if (liveData === 'failed') {
    drawList(waitingRows('No live data right now'), hideShowMore);
    return;
  }
  // The backend cannot predict: the agreed message (Rich, 19 Nov) where the closures would be, and nothing else. The
  // page's own copy of it, in the site's typography (the backend sends the same words with straight apostrophes).
  if (outage) {
    drawList('<div class="empty">' + OUTAGE_TEXT + '</div>', hideShowMore);
    return;
  }
  var now = new Date();
  periods = periods || shownPeriods();
  var fcs = shownForecasts();
  var relevant = CLOSURE_CARD.relevant(periods, now);
  if (!relevant.length && !fcs.length) {
    drawList('<div class="empty">No upcoming closures</div>', hideShowMore);
    return;
  }
  drawList(CLOSURE_CARD.listHtml(periods, now, closuresVisible,
    PREDICT.heldRef(now.getTime(), payloadAgeMs), { layout: 'rows', forecast: fcs,
      openStill: stillOf === 'open' && now.getTime() - stillSince >= STILL_MS }),
    function () { drawShowMore(relevant.length, fcs.length); });
}

function drawShowMore(closures, forecasts) {
  // "Are there more?" is now the BACKEND's count, not the length of what it sent — the
  // response is capped at what we asked for, so the number of `closures` can no longer answer it
  // and Show More would have hidden itself the moment the cap bound. Forecast trains are
  // rows of the same list, so they count too.
  var haveMore = Math.max(closureTotal, closures) + Math.max(forecastTotal, forecasts);
  if (haveMore > closuresVisible) {
    $('showMoreBtn').textContent = 'Show more closures';
    $('showMoreBtn').classList.remove('hidden');
    $('showMoreBtn').disabled = false;
    $('showMoreBtn').style.opacity = '';
    $('showMoreBtn').style.cursor = '';
  } else if (closuresVisible > 3 && closuresVisible >= haveMore && (closures > 0 || forecasts > 0)) {
    $('showMoreBtn').textContent = 'Return later for further closures';
    $('showMoreBtn').classList.remove('hidden');
    $('showMoreBtn').disabled = true;
    $('showMoreBtn').style.opacity = '.5';
    $('showMoreBtn').style.cursor = 'default';
  } else {
    $('showMoreBtn').classList.add('hidden');
  }
}

function showMoreClosures() {
  closuresVisible += 5;
  // More closures than the stream carries: back to the poll, which asks for as many as are shown.
  if (closuresVisible + 1 > STREAM_LIMIT) stopStream();
  // The backend now sends only what we asked for, so "show more" needs more fetching, not
  // just more rendering. Refresh immediately rather than waiting for the next tick.
  listGrows = true;
  renderClosures();
  refreshData().then(function () { listGrows = false; });
}

// No data to describe (see liveData): say so in the status box, and put the sign back to the page's own LOADING look, a plain
// disc: any symbol would be a claim about the barrier.
// The design's words for an outage (§5.11, agreed with Rich 19 Nov; backend berth-first feed-health.js OUTAGE_MESSAGE).
var OUTAGE_TEXT = 'Network Rail data is currently unavailable, so we can\u2019t predict closures. We\u2019re working to get this fixed.';
function showNoLiveData() {
  setSign(null);
  setStatusTone('NONE');
  setTone($('statusCard'), ['st-long'], null);
  $('statusTitle').textContent = 'NO LIVE DATA';
  // The backend cannot predict (outage): the same look, its message in the list below (renderClosures).
  setLine('statusMsg', [outage ? 'Network Rail data is unavailable' : 'Can\u2019t reach the train data. Retrying\u2026']);
  setSub(null);
}

function updateStatus() {
  if (liveData === 'loading') return;
  // Too old to describe: the line is lost, or the phone slept. Say so, and ask again now rather than at the next poll.
  if (liveData === 'ok' && Date.now() - lastPayloadAt > STALE_MS) { liveData = 'failed'; refreshData(); }
  if (liveData === 'failed' || outage) { stillOf = null; showNoLiveData(); renderClosures(); return; }
  var now = new Date();
  var t = now.getTime();
  payloadAgeMs = lastPayloadAt ? (t - lastPayloadAt) : Infinity;
  // THE prediction — the same call the observer app makes, so the two can never show a
  // different state for the same moment. Everything below this line is presentation.
  var shown = shownPeriods();
  var pr = PREDICT.derive(shown, now, payloadAgeMs);
  var status = pr.status, lines = statusLines(pr, shown, shownForecasts(), t, stoodStill(pr, t));
  var same = status === signState;
  setSign(status);
  setStatusTone(status);
  setTone($('statusCard'), ['st-long'], lines.long ? 'st-long' : null);
  $('statusTitle').textContent = PREDICT.stateLabel(status);   // BARRIERS OPEN / CLOSING SOON / BARRIERS CLOSED
  setLine('statusMsg', lines.when);
  setSub(lines.then, same);
  renderClosures(shown);

  var allForHistory = trainHistory.length > 0 ? trainHistory : trains;
  for (var lt = 0; lt < allForHistory.length; lt++) {
    if (allForHistory[lt].bestTime <= now) {
      if (!lastPassedTrain || allForHistory[lt].bestTime > lastPassedTrain.bestTime) {
        lastPassedTrain = allForHistory[lt];
      }
    }
  }
}

function renderDebugPanel() {
  var panel = $('debugPanel');
  if (!panel) return;
  if (window.location.search.indexOf('debug=1') < 0) { panel.classList.add('hidden'); return; }
  panel.classList.remove('hidden');

  var html = '<div class="dbg-hdr">DEBUG</div>';
  html += '<div class="dbg-row">Last refresh: ' + (lastRefreshTs ? fmtTime(lastRefreshTs) : '—') + '</div>';
  html += '<div class="dbg-row">Trains in last refresh: ' + trains.length + '</div>';

  if (CFG) {
    var cb = CFG.closeBefore, oa = CFG.openAfter;
    // Per direction, labelled by the slot's initial: "E:1.5m W:2.5m" at Portslade.
    var perDir = function (v) {
      return Object.keys(v).map(function (k) { return k.charAt(0).toUpperCase() + ':' + v[k] + 'm'; }).join(' ');
    };
    var cbStr = (typeof cb === 'object') ? perDir(cb) : cb + 'm';
    var oaStr = (typeof oa === 'object') ? perDir(oa) : oa + 'm';
    html += '<div class="dbg-row">closeBefore: ' + cbStr + ' · openAfter: ' + oaStr + '</div>';
  }

  html += '<div class="dbg-divider"></div>';

  if (!trains.length) {
    html += '<div class="dbg-row dbg-muted">No trains</div>';
  } else {
    for (var i = 0; i < trains.length; i++) {
      var t = trains[i];
      var cl = new Date(t.bestTime.getTime() - getCloseBefore(t.direction) * 60000);
      var op = new Date(t.bestTime.getTime() + getOpenAfter(t.direction, t) * 60000);
      var arrow = PREDICT.dirLook(t.direction).arrow;
      html += '<div class="dbg-row">' +
        fmtShort(t.scheduledTime || t.bestTime) + ' ' + arrow + ' ' +
        t.origin + ' → ' + t.destination +
        ' &nbsp;[' + fmtShort(cl) + '–' + fmtShort(op) + ']' +
        '</div>';
    }
  }

  panel.innerHTML = html;
}

// ============================================================================
// Barrier feedback — train picker.
// Tapping "Closing/Opening now" FREEZES the event moment (timestamp + a snapshot
// of every live train's position/times), then asks which train caused it.
// Positions keep updating live for identification, but the DATA recorded is the
// event-moment snapshot. Berth topology + time-to-crossing are ported from the
// observer app's 28-day TD derivation (Portslade-specific).
// ============================================================================
function fbArrow(d){ return PREDICT.dirLook(d).marker; }
function fbEsc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }
// A gap in words. Coarse above two minutes (where the estimate can't support seconds),
// exact below it — which is the whole window in which someone is actually standing at the
// barrier choosing a train, and the reason this ticks at all.
function fbGap(secs){
  if(secs >= 120) return Math.round(secs/60)+' min';
  if(secs >= 60) return Math.floor(secs/60)+'m '+(secs%60)+'s';
  return secs+'s';
}
// The berth chain and the position maths are in shared/predict.js (PREDICT.proximity /
// PREDICT.eta) so the observer app measures distance-to-crossing exactly the same way.
// Only the WORDING is this app's: a passer-by wants "Approaching (~3 min)", the field
// observer wants seconds. That is the one thing the two apps are meant to differ on.
//
// Recomputed every second against `nowMs` rather than once per berth step. It used to be
// the latter, and the labels were effectively frozen: on the 2026-07-27 recording an
// eastbound train held "Approaching (~3 min)" for 177 s and then "About to pass the
// crossing" for another 166 s, so across the 10–30 s it takes to pick a train nothing
// moved at all — and the "~3 min" was still on screen when the train was 20 s out.
function fbPosLabel(t, nowMs){
  if(!t || !t.prox) return 'Elsewhere in the area';
  var e = PREDICT.eta(t, nowMs);
  // "Just" is a claim too — a train that cleared nine minutes ago is still on the chain,
  // and calling that "just passed" invites attributing an open event to the wrong train.
  if(t.prox.stage==='passed'){
    return (e.sinceSecs <= 180 ? 'Just passed the crossing (' : 'Passed the crossing (')+fbGap(e.sinceSecs)+' ago)';
  }
  // Overdue against its own predicted crossing time by more than a couple of minutes:
  // held at a signal, or sitting in a platform. Don't keep insisting it is imminent.
  if(e.overdueSecs > 120) return 'Held near the crossing';
  // "At the crossing" is a claim about where the train IS, so only make it when the berth
  // feed agrees — the protecting berth is the last one before the crossing. Both time
  // estimates will occasionally run a train's countdown to zero while it is still two
  // minutes out (measured on the 2026-07-27 recording: 14 such samples for the predicted
  // time, 17 for the berth median), and the berth is the half of this we actually know.
  if(t.prox.role === 'protecting' && e.secs <= 20) return 'At the crossing now';
  if(e.secs <= 5) return 'Any moment now';
  if(e.secs <= 90) return 'About to pass the crossing ('+fbGap(e.secs)+')';
  return 'Approaching ('+fbGap(e.secs)+')';
}
// Scheduled + live Portslade time for a headcode, joined from the closure trains.
function fbTimes(hc){
  var pool = trainHistory.length ? trainHistory : trains;
  for(var i=0;i<pool.length;i++){ if(pool[i].headcode===hc) return { sched: pool[i].scheduledTime||null, live: pool[i].bestTime||null }; }
  return { sched:null, live:null };
}
function fbEnrich(lt){
  var t = PREDICT.enrich(lt, fbTimes);
  t.posLabel = fbPosLabel(t);   // frozen at the event moment — this is what gets recorded
  return t;
}
function fetchLive(){
  return fetch(API_BASE+'/crossing/'+crossingId+'/live')
    .then(function(r){ return r.ok ? r.json() : { trains:[] }; })
    .then(function(d){ return d.trains || []; })
    .catch(function(){ return []; });
}
// The backend's trigger table (GET /crossing/:id/triggers), fetched once — it is static
// per deploy. It is what lets the picker rank trains against the instants the predictor
// actually fires on rather than against the crossing. Absent (no table, failed fetch)
// the ranking degrades to distance-from-crossing, which is still correct in the ordinary
// case; see PREDICT.eventRank for why the reference point matters.
// Asked for the first time the picker opens, not on page load (2026-12-19, PageSpeed): the
// picker is its only reader and is hidden, so every visit paid a request for it, and where
// the server offers no table (Yapton: 404 "Not offered for this crossing: triggers") every
// visit also logged a failed request in the browser.
var fbTriggers = null, fbTriggersAsked = null;
function fbFetchTriggers(){
  if (!fbTriggersAsked) fbTriggersAsked = fetch(API_BASE+'/crossing/'+crossingId+'/triggers', { cache:'no-store' })
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(d){ fbTriggers = d; })
    .catch(function(){ fbTriggers = null; });
  return fbTriggersAsked;   // always resolves
}
// Which train an event belongs to, and the order the picker lists them in. Both are
// PREDICT.eventRank so the observer and this app cannot disagree about the same event —
// the ranking used to be `ageSecs` in both, separately, and was wrong in both.
function fbSuggest(type, enriched){
  return PREDICT.suggestForEvent(type, enriched, Date.now(), fbTriggers);
}
function fbSortKey(type, t){
  var r = PREDICT.eventRank(type, t, Date.now(), fbTriggers);
  return r == null ? 100000 + (t.ageSecs||0) : r;                      // off-chain: last
}

var fbEvent = null;      // frozen event snapshot { type, tsISO, predictedState, snapshot, order, guess }
var fbLive = {};         // headcode -> latest enriched train, for the live position line only
var fbPollTimer = null;
var fbTickTimer = null;
var fbMsgTimer = null;

function openFeedbackPicker(type){
  var tsISO = new Date().toISOString();   // freeze the event moment at the tap, before the fetch
  return Promise.all([fetchLive(), fbFetchTriggers()]).then(function(res){
    var live = res[0];
    var enriched = live.map(fbEnrich);
    var order = enriched.slice().sort(function(a,b){ return fbSortKey(type,a)-fbSortKey(type,b); }).map(function(t){ return t.headcode; });
    var guess = fbSuggest(type, enriched);
    if(guess){ order = order.filter(function(h){ return h!==guess.headcode; }); order.unshift(guess.headcode); }
    var snap = {}; enriched.forEach(function(t){ snap[t.headcode] = t; });
    fbEvent = { eventId: tsISO+'-'+Math.random().toString(36).slice(2,7), type:type, tsISO:tsISO,
                crossing:crossingId, crossingName:CFG.name,
                predictedState:$('statusTitle').textContent, snapshot:snap, order:order, guess:guess };
    fbLive = {}; enriched.forEach(function(t){ fbLive[t.headcode] = t; });
    var m = $('fbMsg'); m.classList.remove('fb-shown'); m.classList.add('hidden'); clearTimeout(fbMsgTimer);
    renderFbPicker();
    fbOpenPicker();
    if(fbPollTimer) clearInterval(fbPollTimer);
    if(fbTickTimer) clearInterval(fbTickTimer);
    fbPollTimer = setInterval(fbPollLive, 2500);   // new berth positions
    fbTickTimer = setInterval(fbTickPositions, 1000);  // the countdown between them
    fbPost(fbBuildPayload(null, false));  // capture the event at button-tap, even if never completed
  });
}
function fbPollLive(){
  if(!fbEvent){ fbStopTimers(); return; }
  fetchLive().then(function(live){
    live.forEach(function(lt){ fbLive[lt.headcode] = PREDICT.enrich(lt, fbTimes); });
    renderFbPicker();
  });
}
// The per-second update. Touches ONLY the position line's text — re-rendering the whole
// picker every second would rebuild the candidate buttons under the user's finger while
// they are reaching for one.
function fbTickPositions(){
  if(!fbEvent){ fbStopTimers(); return; }
  var now = Date.now();
  fbEvent.order.slice(0, 3).forEach(function(hc){
    var el = $('fbPos-'+hc); if(!el) return;
    el.textContent = fbPosLabel(fbLive[hc] || fbEvent.snapshot[hc], now);
  });
}
function fbStopTimers(){
  if(fbPollTimer){ clearInterval(fbPollTimer); fbPollTimer = null; }
  if(fbTickTimer){ clearInterval(fbTickTimer); fbTickTimer = null; }
}
function fbMinOf(hhmm){ var m=/^(\d{1,2}):(\d{2})/.exec(hhmm||''); return m ? (parseInt(m[1],10)*60 + parseInt(m[2],10)) : null; }
// Direction-appropriate time for the card's right column — the board time nearest the crossing
// for this direction (the definition's directions.<dir>.boardTime; Portslade westbound departure,
// eastbound arrival), with a lateness tag vs schedule. Returns { time, tag, cls }.
function fbTimeParts(t){
  var dep = PREDICT.dirLook(t.direction).boardTime === 'departure';
  var live = dep ? t.liveDep : t.liveArr;
  var liveReal = dep ? t.liveDepReal : t.liveArrReal;
  var sched = dep ? t.schedDep : t.schedArr;
  var time = live || sched || t.liveStr || t.schedStr || '';
  if(!time) return { time:'', tag:'', cls:'' };
  // No real estimate means we are showing the timetable, so say so. Comparing the
  // fallback against schedule would find them equal and label a train of unknown
  // lateness "on time" — the worst answer, and it poisons the calibration set.
  if(!liveReal) return { time:time, tag:'timetabled', cls:'' };
  var lm = fbMinOf(liveReal), sm = fbMinOf(sched);
  if(lm!=null && sm!=null){
    var d = lm - sm;
    if(d===0) return { time:time, tag:'on time', cls:'fb-on' };
    return { time:time, tag:Math.abs(d)+'m '+(d>0?'late':'early'), cls:'fb-late' };
  }
  return { time:time, tag:'', cls:'' };
}
function fbCardHtml(hc, isGuess){
  var t = fbEvent.snapshot[hc]; if(!t) return '';
  // Position is the one thing on the card that is LIVE — everything else is the frozen
  // event-moment snapshot, because that is what gets recorded. fbTickPositions() rewrites
  // this line by id every second.
  var pos = fbPosLabel(fbLive[hc] || t);
  var typeTag = t.type==='freight'?'Freight · ':t.type==='ecs'?'Empty · ':'';
  var tm = fbTimeParts(t);
  var timeHtml = tm.time
    ? '<span class="fb-cand-time">'+fbEsc(tm.time)+(tm.tag?'<span class="fb-cand-late '+tm.cls+'">'+fbEsc(tm.tag)+'</span>':'')+'</span>'
    : '<span class="fb-cand-time fb-cand-tunk">–</span>';
  return '<button class="fb-cand'+(isGuess?' fb-cand-guess':'')+'" onclick="fbSubmit(\''+hc+'\')">'+
    (isGuess?'<div class="fb-guess-tag">Our guess</div>':'')+
    '<div class="fb-cand-top">'+
      '<span class="fb-cand-route">'+fbArrow(t.direction)+' '+fbEsc(typeTag+t.route)+'</span>'+
      timeHtml+
    '</div>'+
    '<div class="fb-cand-pos" id="fbPos-'+fbEsc(hc)+'">'+fbEsc(pos)+'</div>'+
    '</button>';
}
function renderFbPicker(){
  if(!fbEvent) return;
  var verb = fbEvent.type==='closing' ? 'closing' : 'opening';
  // The instruction has to name the direction of time, not just "the train you can
  // see": at a close the causing train has not reached the crossing yet, at an open
  // it already has, and "the train you can see" pointed at the wrong one half the time.
  var sub = fbEvent.type==='closing'
    ? 'Tap the train that next crosses the crossing — it helps us learn the exact timings'
    : 'Tap the train that just crossed the crossing — it helps us learn the exact timings';
  var order = fbEvent.order.slice(0, 3);
  var cards = order.map(function(hc){ return fbCardHtml(hc, fbEvent.guess && hc===fbEvent.guess.headcode); }).join('');
  if(!cards) cards = '<div class="fb-none">No trains detected nearby right now — tap below to just log the time.</div>';
  $('fbPicker').innerHTML =
    '<div class="fb-picker-hdr">Which train is '+verb+' the barrier?</div>'+
    '<div class="fb-picker-sub">'+sub+'</div>'+
    '<div class="fb-cands">'+cards+'</div>'+
    '<button class="fb-notsure" onclick="fbSubmit(null)">Not sure / no train visible</button>';
}
// Build the feedback payload. Shared by the button-tap capture (completed=false, no
// selection yet) and the final submission (completed=true). eventId ties them to one
// row so a later selection updates the row already written at button-tap. The shape
// lives in shared/predict.js so an observer-recorded row means the same thing as a
// public-app one, column for column.
function fbBuildPayload(hc, completed){
  // `source` distinguishes these rows from the observer's, which land in the same tab.
  return PREDICT.feedbackPayload(fbEvent, hc, completed, { source:'public' });
}
function fbPost(payload){
  if(!payload) return;
  fetch(CFG.feedbackUrl, { method:'POST', mode:'no-cors', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload) }).catch(function(){});
}
function fbSubmit(hc){
  var e = fbEvent; if(!e) return;
  var payload = fbBuildPayload(hc, true);         // completed — updates the button-tap row by eventId
  var sel = hc ? e.snapshot[hc] : null;
  fbStopTimers();
  fbClosePicker();                                // roll the picker up
  var when = fmtShort(new Date(e.tsISO));
  // Optimistic confirmation — reveals as one blind as the picker collapses.
  fbRevealMsg('Thanks! Recorded the '+e.type+' at '+when+(sel?' ('+sel.route+').':'.'));
  fbEvent = null;
  fbPost(payload);
}
function fbCancel(){
  fbStopTimers();
  fbEvent = null; fbClosePicker();
}
// Blind-style reveal/collapse for BOTH the picker and the confirmation, so the whole
// flow is one smooth motion. (fb-shown, NOT fb-open — fb-open is the green "Barriers
// Opening Now" button class.)
function fbOpenPicker(){ var p=$('fbPicker'); p.classList.remove('hidden'); void p.offsetHeight; p.classList.add('fb-shown'); }
function fbClosePicker(){ var p=$('fbPicker'); p.classList.remove('fb-shown'); setTimeout(function(){ p.classList.add('hidden'); p.innerHTML=''; }, 400); }
function fbRevealMsg(txt){
  var m=$('fbMsg'); m.textContent=txt; m.classList.remove('hidden'); void m.offsetHeight; m.classList.add('fb-shown');
  clearTimeout(fbMsgTimer);
  fbMsgTimer = setTimeout(function(){ m.classList.remove('fb-shown'); setTimeout(function(){ m.classList.add('hidden'); }, 360); }, 6000);
}

function showModal(type) {
  var title = '', body = '';
  var appUrl = BASE_URL + crossingId + '/';
  var shareIcon = '<svg style="display:inline-block;vertical-align:middle;margin:0 3px;color:var(--rc-info)" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14v5a2 2 0 002 2h12a2 2 0 002-2v-5"/><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/></svg>';
  var dotsIcon = '<svg style="display:inline-block;vertical-align:middle;margin:0 3px;color:var(--rc-info)" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2.5"/><circle cx="12" cy="12" r="2.5"/><circle cx="12" cy="19" r="2.5"/></svg>';
  if (type === 'homescreen') {
    if (isIOS) {
      title = 'Add as App \u2014 iPhone';
      body = '<ol><li>Make sure you are viewing this page in <strong>Safari</strong></li>';
      body += '<li>Tap the <strong>Share button</strong> ' + shareIcon + ' (on newer iPhones, tap <strong>\u00b7\u00b7\u00b7</strong> first, then Share)</li>';
      body += '<li>Scroll down and tap <strong>"Add to Home Screen"</strong> (you may need to tap <strong>More</strong> first)</li>';
      body += '<li>Tap <strong>Add</strong></li></ol>';
      body += '<p>The app will appear on your home screen and open full-screen.</p>';
    } else if (isAndroid) {
      title = 'Add as App \u2014 Android';
      body = '<ol><li>Open this page in <strong>Chrome</strong></li>';
      body += '<li>Tap the <strong>three-dot menu</strong> ' + dotsIcon + ' in the top right</li>';
      body += '<li>Tap <strong>"Add to Home screen"</strong> or <strong>"Install app"</strong></li>';
      body += '<li>Tap <strong>Add</strong></li></ol>';
    } else {
      title = 'Add App to Home Screen';
      body = '<p><strong>iPhone (Safari):</strong></p><ol><li>Tap the Share button ' + shareIcon + '</li><li>Tap "Add to Home Screen"</li><li>Tap Add</li></ol>';
      body += '<p><strong>Android (Chrome):</strong></p><ol><li>Tap the three-dot menu ' + dotsIcon + '</li><li>Tap "Add to Home screen"</li><li>Tap Add</li></ol>';
    }
  }
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = body;
  modalFrom = document.activeElement;
  $('modalOverlay').classList.add('show');
  $('modalBox').focus();
}
var modalFrom = null;   // where the keyboard was: closing the pop-up goes back there

function closeModal(e) {
  if (e && e.stopPropagation) e.stopPropagation();
  $('modalOverlay').classList.remove('show');
  if (modalFrom && modalFrom.focus) modalFrom.focus();
  modalFrom = null;
}

async function initCrossing(id) {
  crossingId = id;
  try {
    var configUrl = BASE_URL + 'shared/crossings.json';
    // no-cache: revalidate every load, so a page whose shared code was just updated (those
    // URLs carry a version stamp) never runs it against a crossings.json the browser cached
    // from before — the two change together.
    var resp = await fetch(configUrl, { cache: 'no-cache' });
    var allConfig = await resp.json();
    CFG = allConfig[id];
    if (!CFG) { $('statusMsg').textContent = 'Unknown crossing: ' + id; return; }
    PREDICT.setChain(CFG.chain);   // this crossing's berth chain (shared/predict.js setChain)
    PREDICT.setDirections(CFG.directions);   // ...and how each of its directions is drawn
  } catch(e) {
    // The settings file didn't arrive (a dropped connection, usually). The same words and look as losing the train data,
    // and a new try every 10 s: this used to say "Failed to load config" under "Loading" and stop for good.
    console.error('Settings error:', e);
    liveData = 'failed';
    updateStatus();
    setTimeout(function () { initCrossing(id); }, 10000);
    return;
  }

  $('crossingName').textContent = CFG.name;
  $('crossingRoad').textContent = CFG.road;
  // The page's <title> is written in at build time (scripts/build-crossings.js) and is already
  // right; overwriting it here with the bare name would undo it for every crawler that runs code.


  setRefreshState('idle');
  liveData = 'loading';
  refreshData();
  startStream();
  setInterval(updateStatus, 1000);
  // 10s, not 30s. A berth strike can move a predicted close by over a minute (one measured
  // at −74s the instant the train struck its first chain berth), and the backend recomputes
  // within a tick of the strike — so the poll interval WAS the staleness. It got cheaper at
  // the same time: ?limit= dropped the response from ~18.4 KB to ~5 KB, so 10s costs about
  // 1.8 MB/h per open tab against 2.2 MB/h for the old 30s poll. Faster and cheaper.
  //
  // With server push (startStream), the poll runs only while the stream is quiet (streamLive).
  setInterval(function () { if (!streamLive()) refreshData(); }, 10000);
}
