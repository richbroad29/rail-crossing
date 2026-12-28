var API_BASE = 'https://api.railcrossing.uk';
var BASE_URL = 'https://railcrossing.uk/';

var CFG = null;
var trains = [];
var closurePeriods = [];
var vpsClosures = []; // raw backend-computed closures from the last fetch (authoritative timing)
var nextCloseTime = null;
var nextOpenTime = null;
// "Down For" card: how long the barrier is expected to be down for the closure the
// other two cards refer to — the CURRENT one while closed, otherwise the next one.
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
//    and buildEventCard already renders that as no sub-line, which is the honest answer.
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
// so the card says "Open until around 10:26" instead of "Lasts …".
function forecastBeforeGap(time, gapMs, fcs) {
  return PREDICT.forecastNext(fcs, Date.now(), time, gapMs == null ? null : time + gapMs, true);
}
// ---- the two-slot event timeline ------------------------------------------------------
// Must match the .55s transition on .cards-track in crossing.css.
var CARD_SHIFT_MS = 550;
var cardLeftKind = null;   // 'open' | 'close' — what is in the left slot right now
var cardShiftEnd = 0;      // while now < this, an animation owns the DOM; don't touch it
var cardShiftId = 0;       // the slide a waiting animation frame belongs to; the snap-back moves it on

// One card = one upcoming event: when it happens, over how long the state it starts lasts.
// `t` (now): an event an hour or more away has its length in whole minutes (PREDICT.fmtLength).
// "Lasts 2m 40s" (28 Dec 2026), not "Closed for 2m 40s": under the heading "Barriers closed" that read as how long they had
// been closed already. The rows keep "Closed for": each stands beside its own clock time.
function buildEventCard(kind, pr, closedForMs, openForMs, t) {
  // The next close is a forecast train (design §6): no open time is known after it, and the close is a clock time
  // "around" it, or "Not yet seen".
  if (pr.fc && kind === 'open' && pr.status !== 'CLOSED') return { kind: 'open', at: null };
  if (pr.fc && kind === 'close') return { kind: 'close', forecast: pr.fc.look, at: pr.fc.f.at };
  if (kind === 'open') {
    // The real barrier (PREDICT.derive): still down past its open estimate -> "Overdue"; down with no train
    // expected -> no open time at all ("Unknown").
    return { kind: 'open', at: pr.nextOpenTime, held: pr.openHeld, awaiting: pr.openAwaiting, unknown: pr.openUnknown,
             sub: pr.openHeld ? ''
                              : pr.openUntilFc ? 'Open until around ' + PREDICT.fmtShort(pr.openUntilFc.f.at)
                              : (openForMs > 0 ? 'Lasts ' + fmtLength(openForMs, pr.nextOpenTime - t) : '') };
  }
  // The real barrier: the close estimate has passed and it is not down yet -> "Overdue".
  return { kind: 'close', at: pr.nextCloseTime, held: pr.closeHeld, behind: pr.closeBehind, awaiting: pr.closeAwaiting,
           sub: pr.closeHeld ? ''
                             : (closedForMs > 0 ? 'Lasts ' + fmtLength(closedForMs, pr.nextCloseTime - t) : '') };
}

// A held value (a minimum) is its figure in grey with "or more" on the line under it, never a countdown: "More than 2m 2s"
// wrapped to two lines or overflowed the 165 px box at 390 px (tickets 06 + 11, 20 Dec 2026). Once a time has passed
// without the barrier moving, the box says "Overdue"; under an overdue close there is no "Lasts", because the
// reopen time holds when the barrier comes down late (Yapton's record: down a median 34 s late, up 10 s late), so that
// figure would overstate the closure and contradict Next open.
//
// A live countdown is measured from `t` and a held one from `heldT` (PREDICT.heldRef): the
// first targets a moment and must tick towards it, the second is a lower bound stamped when
// the payload was built and must NOT tick, or it is not a bound. Except a close held behind the train ahead (`behind`):
// its minimum is a moment, that train's barrier-up, so it ticks towards it, still "or more".
function fillEventCard(slot, ev, t, heldT) {
  $('c' + slot + 'label').textContent = ev ? (ev.kind === 'open' ? 'Next Open' : 'Next Close') : '';
  var v = $('c' + slot + 'value');
  setClock(v, !!(ev && ev.forecast === 'forecast'));
  setWord(v, !!(ev && (ev.forecast === 'notYetSeen' || ev.unknown || (ev.awaiting && ev.at))));
  if (ev && ev.forecast) {
    // A forecast train: its barrier-down time as a clock time, not ticking; "Not yet seen" in the grey of a held
    // train (it is not about to happen: it cannot reach the crossing until the signalling has it).
    var seen = ev.forecast === 'forecast';
    v.textContent = seen ? PREDICT.fmtShort(ev.at) : 'Not yet seen';
    setValueTone(v, seen ? 'cv-close' : 'cv-held');
    $('c' + slot + 'sub').textContent = seen ? 'Expected around then' : '';
    return;
  }
  if (ev && ev.unknown) { v.textContent = 'Unknown'; setValueTone(v, 'cv-idle'); $('c' + slot + 'sub').textContent = 'no train expected'; return; }
  if (ev && ev.awaiting && ev.at) {
    // Overdue: the time has passed and the real barrier has not moved. Under a close, no "Lasts": the reopen time holds
    // when the barrier is late (Yapton record 17-19 Dec), so the closure will be shorter than that figure.
    v.textContent = 'Overdue';
    setValueTone(v, ev.kind === 'open' ? 'cv-open' : 'cv-close'); $('c' + slot + 'sub').textContent = ev.kind === 'open' ? (ev.sub || '') : ''; return;
  }
  if (!ev || !ev.at) {
    v.textContent = ev ? '--' : ''; setValueTone(v, 'cv-idle');
    $('c' + slot + 'sub').textContent = ''; return;
  }
  var left = ev.at.getTime() - (ev.held && !ev.behind ? heldT : t);
  setWord(v, left <= 0);
  // A minimum shows its figure with "or more" under it ("More than 2m 2s" wraps or overflows the box at 390 px).
  v.textContent = left <= 0 ? 'Overdue' : fmtCountdown(left);
  setValueTone(v, ev.held ? 'cv-held' : (ev.kind === 'open' ? 'cv-open' : 'cv-close'));
  $('c' + slot + 'sub').textContent = ev.held ? (left > 0 ? 'or more' : '') : (left <= 0 && ev.kind === 'close' ? '' : ev.sub);
}

// The slots are positional: slot 0 is whatever happens NEXT. While the barriers are closed
// that is the open; while the crossing is clear it is the close. So the pair swaps order
// exactly when an event happens, and the swap is animated as a push rather than a redraw —
// the spent card slides out left, the other takes its place, and the following event comes
// in from the right.
//
// The trigger is the left slot changing KIND, which is precisely "an event has happened":
// BARRIERS OPEN -> CLOSING SOON leaves it alone (nothing has happened yet), CLOSING SOON ->
// BARRIERS CLOSED flips it. Nothing here reads the status directly for that reason.
function renderEventCards(pr, t, closedForMs, openForMs) {
  var heldT = pr.heldRef;
  var kinds = pr.status === 'CLOSED' ? ['open', 'close'] : ['close', 'open'];
  var evs = [buildEventCard(kinds[0], pr, closedForMs, openForMs, t),
             buildEventCard(kinds[1], pr, closedForMs, openForMs, t)];
  var track = $('cardsTrack');
  // Mid-animation: leave the DOM alone. The shifted strip is showing slots 1 and 2, which
  // ARE the current pair, so arriving here late costs nothing but a second of countdown.
  if (t < cardShiftEnd) return;
  if (cardShiftEnd) {
    cardShiftEnd = 0;
    cardShiftId++;                          // that slide is over, whether or not its frame has run yet
    track.style.transition = 'none';        // snap back without animating the return
    track.classList.remove('shifted');
    track.offsetHeight;                     // reflow, so the removal is not transitioned
    track.style.transition = '';
  }
  // No animation without a real browser: the audit harnesses run this file against a stub
  // DOM with no rAF and no working timers, and must still get the right text in the slots.
  var canAnimate = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function';
  var shift = canAnimate && cardLeftKind !== null && cardLeftKind !== kinds[0];
  cardLeftKind = kinds[0];
  if (!shift) {
    fillEventCard(0, evs[0], t, heldT); fillEventCard(1, evs[1], t, heldT);
    fillEventCard(2, null, t, heldT);
    return;
  }
  // Stage the arriving card off-screen, then push. Slot 1 already holds evs[0] — it is the
  // same event, one position along — so the strip stays continuous through the move.
  // The slide starts in the next animation frame, which is not always before the next redraw: a browser holds frames
  // back while the page is hidden (another tab or app in front) but keeps its timers and the stream running, so the
  // snap-back can come first. A frame that runs after its slide was snapped back must do nothing, or it slides the strip
  // with nothing left to undo it: the second box's event in the first box and the empty third slot in the second until
  // the barrier next changes (live-crossings ticket 05, Rich's Yapton screenshot of 16 Dec 18:57;
  // .claude/skills/crossing-audit/scripts/event-cards-test.js).
  fillEventCard(2, evs[1], t, heldT);
  cardShiftEnd = t + CARD_SHIFT_MS;
  var id = ++cardShiftId;
  window.requestAnimationFrame(function () { if (id === cardShiftId) track.classList.add('shifted'); });
}

// Colours live in shared/theme.css. The code only says WHICH tone applies, as a class, so the
// look of the site can change without touching this file. classList.add/remove only: the audit
// harnesses run this file against a stub DOM that has no toggle.
var STATUS_TONES = ['st-closed', 'st-closing', 'st-open', 'st-none'];
var VALUE_TONES = ['cv-idle', 'cv-open', 'cv-close', 'cv-held'];
var BARRIER_TONES = ['bw-closed', 'bw-closing', 'bw-open'];
function setTone(el, all, tone) {
  all.forEach(function (c) { el.classList.remove(c); });
  if (tone) el.classList.add(tone);
}
function setStatusTone(st) {
  setTone($('statusCard'), STATUS_TONES,
    st === 'CLOSED' ? 'st-closed' : st === 'CLOSING_SOON' ? 'st-closing' : st === 'OPEN' ? 'st-open' : 'st-none');
}
function setValueTone(el, tone) { setTone(el, VALUE_TONES, tone); }
// A clock time in a countdown's place (a forecast train's "10:26"): normal figures, not the countdown's tabular ones,
// whose colon is digit-wide ("10 : 26").
function setClock(el, on) { if (on) el.classList.add('cv-clock'); else el.classList.remove('cv-clock'); }
// A word in a countdown's place: set smaller so it stays on one line (crossing.css .cv-word).
function setWord(el, on) { if (on) el.classList.add('cv-word'); else el.classList.remove('cv-word'); }
// The barrier drawing: null puts it back to the page's own LOADING look (grey booms).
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
  } else if (outage || liveData === 'failed') {
    // The outage message is in the list (renderClosures), and a failed poll is said in the status box and the list (its
    // technical reason, "Failed to fetch", is in the console); nothing to add at the foot of the page.
    trains = [];
    $('errorBox').classList.add('hidden');
  } else {
    trains = [];
    // The old "Data: LIVE" card is gone — LIVE was the expected state ~always and
    // told the user nothing. Only the failure cases are worth surfacing, and the
    // error box already does that; "no data" now gets its own message there.
    $('errorBox').textContent = 'No live data — showing nothing rather than a stale guess.';
    $('errorBox').classList.remove('hidden');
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

function renderClosures(periods) {
  // Before the first poll returns, leave the page's placeholder cards alone: rendering an empty
  // list then wrote "No upcoming closures" with no data behind it, and collapsed the list so the
  // page jumped when the closures arrived. After a failed poll, say there is no data (see liveData).
  if (liveData === 'loading') return;
  if (liveData === 'failed') {
    $('closureList').innerHTML = waitingRows('No live data right now');
    $('showMoreBtn').classList.add('hidden');
    return;
  }
  // The backend cannot predict: the agreed message (Rich, 19 Nov) where the closures would be, and nothing else. The
  // page's own copy of it, in the site's typography (the backend sends the same words with straight apostrophes).
  if (outage) {
    $('closureList').innerHTML = '<div class="empty">' + OUTAGE_TEXT + '</div>';
    $('showMoreBtn').classList.add('hidden');
    return;
  }
  var now = new Date();
  periods = periods || shownPeriods();
  var fcs = shownForecasts();
  var relevant = CLOSURE_CARD.relevant(periods, now);
  if (!relevant.length && !fcs.length) {
    $('closureList').innerHTML = '<div class="empty">No upcoming closures</div>';
    $('showMoreBtn').classList.add('hidden');
    return;
  }
  $('closureList').innerHTML = CLOSURE_CARD.listHtml(periods, now, closuresVisible,
    PREDICT.heldRef(now.getTime(), payloadAgeMs), { layout: 'rows', forecast: fcs });
  // "Are there more?" is now the BACKEND's count, not the length of what it sent — the
  // response is capped at what we asked for, so `relevant.length` can no longer answer it
  // and Show More would have hidden itself the moment the cap bound. Forecast trains are
  // rows of the same list, so they count too.
  var haveMore = Math.max(closureTotal, relevant.length) + Math.max(forecastTotal, fcs.length);
  if (haveMore > closuresVisible) {
    $('showMoreBtn').textContent = 'Show more closures';
    $('showMoreBtn').classList.remove('hidden');
    $('showMoreBtn').disabled = false;
    $('showMoreBtn').style.opacity = '';
    $('showMoreBtn').style.cursor = '';
  } else if (closuresVisible > 3 && closuresVisible >= haveMore && (relevant.length > 0 || fcs.length > 0)) {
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
  renderClosures();
  refreshData();
}

// No data to describe (see liveData): say so in the status card, and put the rest back to the
// page's own LOADING look — the posts and the road with no booms (a boom, up or down, would be a
// claim about the barrier), no lights, no countdowns.
// The design's words for an outage (§5.11, agreed with Rich 19 Nov; backend berth-first feed-health.js OUTAGE_MESSAGE).
var OUTAGE_TEXT = 'Network Rail data is currently unavailable, so we can\u2019t predict closures. We\u2019re working to get this fixed.';
var boomsPlaced = false;   // the drawing shows a real barrier state (updateStatus)
function showNoLiveData() {
  boomsPlaced = false; $('barrierWrap').classList.remove('bw-moves');   // placed, not swung: the barrier has not moved
  setStatusTone('NONE');
  $('statusTitle').textContent = 'NO LIVE DATA';
  // The backend cannot predict (outage): the same look, its message in the list below (renderClosures).
  $('statusMsg').textContent = outage ? 'Network Rail data is unavailable' : 'Can\u2019t reach the train data. Retrying\u2026';
  setBarrierTone(null);   // no state class = no booms (crossing.css .barrier-arm)
  ['lightA', 'lightB'].forEach(function(id) { $(id).setAttribute('opacity', '0'); $(id).setAttribute('class', ''); });
  for (var i = 0; i < 2; i++) {
    $('c' + i + 'label').textContent = '';
    $('c' + i + 'value').textContent = '--'; setValueTone($('c' + i + 'value'), 'cv-idle');
    setClock($('c' + i + 'value'), false); setWord($('c' + i + 'value'), false);
    $('c' + i + 'sub').textContent = '';
  }
  cardLeftKind = null;   // so the first good poll fills the cards in place, not with a slide
  // A slide still under way ends here too: no redraw of the cards follows while there is no data to snap it back, and
  // a strip left slid would show the emptied second slot and the staged third (ticket 05).
  if (cardShiftEnd) {
    cardShiftEnd = 0; cardShiftId++;
    $('cardsTrack').classList.remove('shifted');
  }
}

function updateStatus() {
  if (liveData === 'loading') return;
  // Too old to describe: the line is lost, or the phone slept. Say so, and ask again now rather than at the next poll.
  if (liveData === 'ok' && Date.now() - lastPayloadAt > STALE_MS) { liveData = 'failed'; refreshData(); }
  if (liveData === 'failed' || outage) { showNoLiveData(); renderClosures(); return; }
  var now = new Date();
  var t = now.getTime();
  payloadAgeMs = lastPayloadAt ? (t - lastPayloadAt) : Infinity;
  // THE prediction — the same call the observer app makes, so the two can never show a
  // different state for the same moment. Everything below this line is presentation.
  var shown = shownPeriods();
  var pr = PREDICT.derive(shown, now, payloadAgeMs);
  var status = pr.status, msg = '';
  var currentClosure = pr.current, upcoming = pr.upcoming;
  nextCloseTime = pr.nextCloseTime; nextOpenTime = pr.nextOpenTime;
  // Forecast trains (design §6): the next close is a forecast train's when one comes before the next closure
  // (PREDICT.forecastFirst: { f, look } or null).
  var fcs = shownForecasts();
  pr.fc = PREDICT.forecastFirst(pr, fcs, t);
  if (currentClosure) {
    var openMs = currentClosure.end.getTime() - t;
    // One headline and one countdown line, the same shape in every state — the card used to
    // carry a third line here (the reopen clock time) and nowhere else, which is what made
    // it change height on every state change. The clock time is still on the Next Open card.
    //
    // A held open has no time to reopen at — the train hasn't cleared the crossing, so we
    // genuinely don't know. Say that rather than counting down to a bound (register #14).
    if (pr.openHeld) { msg = 'Opening once the train is clear'; }
    else if (pr.openUnknown) { msg = 'No train expected — opening time unknown'; }
    else if (pr.openAwaiting) { msg = 'Opening any moment'; }
    else { msg = openMs <= 0 ? 'Opening soon' : 'Opening in ' + fmtCountdown(openMs); }
  } else {
    if (upcoming) {
      var ms = nextCloseTime.getTime() - t;
      // The heading names the state once; this line says why or when, never the heading's words again (live-crossings
      // tickets 06 + 11, Rich agreed 20 Dec 2026). Held: why, from the server's reason (sent only while held) — a train
      // ahead within two sections ("queued") or not yet at the point that lowers the barrier. Deliberately worded WITHOUT
      // the berth: "0006" means nothing at the roadside. The minimum itself is in the Next close box ("59s / or more").
      // Overdue (the close time has passed, the closure has not started): the time it was expected.
      if (pr.closeHeld) { msg = /queued/.test(upcoming.closePendingReason || '') ? 'Waiting for the train ahead' : 'Train slower than expected'; }
      else if (status === 'CLOSING_SOON') { msg = ms <= 0 ? 'Expected at ' + PREDICT.fmtShort(nextCloseTime) : 'Closing in ' + fmtCountdown(ms); }
      else { msg = 'Next closure in ' + fmtCountdown(ms); }
    } else { msg = 'No more closures expected today'; }
    // A forecast train first (design §6): "Next closure around 10:26", a clock time that does not tick ("Open until around"
    // before 28 Dec 2026, which under "Barriers open" would name the state twice); or, for one the
    // signalling should have shown by now, "Next train not yet seen". With nothing ahead but overdue trains, the same.
    if (pr.fc) msg = pr.fc.look === 'forecast' ? 'Next closure around ' + PREDICT.fmtShort(pr.fc.f.at) : 'Next train not yet seen';
    else if (!upcoming && PREDICT.forecastOverdue(fcs)) msg = 'Next train not yet seen';
  }
  setStatusTone(status);
  $('statusTitle').textContent = PREDICT.stateLabel(status);   // BARRIERS OPEN / CLOSING SOON / BARRIERS CLOSED
  $('statusMsg').textContent = msg;
  // Two booms, mirrored, so one angle drives both with the sign flipped. CLOSING_SOON sits
  // at 55° — nearer "up" than "down" on purpose: the old 30° drew a boom most of the way
  // down while the barrier was physically still up, which reads as "already closed".
  //
  // Angle only — the boom is the SAME length in every state and runs off the top of the
  // frame when raised (see the note on the svg). Do not reintroduce a scale here: shrinking
  // the boom as it rises keeps it in frame but draws a stubby half-boom, which reads as a
  // broken barrier rather than a raised one.
  // They swing (crossing.css .bw-moves) only from a state already on the page: the first drawing, on opening the page or
  // after an outage, puts them where they are. Swinging there showed barriers rising that had been up all along.
  if (boomsPlaced) $('barrierWrap').classList.add('bw-moves');
  boomsPlaced = true;
  var deg = status === 'CLOSED' ? 0 : status === 'CLOSING_SOON' ? 55 : 80;
  $('barrierArmL').style.transform = 'rotate(-' + deg + 'deg)';
  $('barrierArmR').style.transform = 'rotate(' + deg + 'deg)';
  setBarrierTone(status);
  // setAttribute('class'), NOT .className: on an SVG element className is a read-only
  // SVGAnimatedString, so `el.className = 'blink-a'` silently does nothing — which is why
  // the wig-wag lights appeared but never actually blinked.
  var lit = status === 'CLOSED';
  $('lightA').setAttribute('opacity', lit ? '1' : '0');
  $('lightB').setAttribute('opacity', lit ? '1' : '0');
  $('lightA').setAttribute('class', lit ? 'blink-a' : '');
  $('lightB').setAttribute('class', lit ? 'blink-b' : '');
  // Neither duration comes from pr.downForMs: that describes whichever closure is CURRENT,
  // which is the wrong one for a card about the NEXT one. The next close's is the length of the
  // upcoming closure; the next open's is the gap from the reopen to the close after it.
  var closedForMs = upcoming ? upcoming.end.getTime() - (upcoming.predictedStart || upcoming.start).getTime() : null;
  // Exclude the period nextOpenTime came from — current while the barriers are down,
  // upcoming while the crossing is clear (see derive()). Without it a period's own close,
  // which always precedes its own end, would be the answer every time.
  var openForMs = nextOpenTime
    ? gapToNextCloseAfter(nextOpenTime.getTime(), currentClosure || upcoming, shown) : null;
  // ...unless a forecast train comes first: then the open period runs until around its time (no countdown).
  pr.openUntilFc = nextOpenTime && !pr.openHeld && !(pr.fc && status !== 'CLOSED')
    ? forecastBeforeGap(nextOpenTime.getTime(), openForMs, fcs) : null;
  renderEventCards(pr, t, closedForMs, openForMs);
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
