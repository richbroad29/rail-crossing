// The closure card's header, checked against the countdown above it that it is supposed to agree with.
//
//   node .claude/skills/crossing-audit/scripts/card-test.js
//
// Both files are DOM-free IIFEs that attach to globalThis, so this needs no browser — which
// is the point: a screenshot shows one moment, and the property worth protecting here is one
// that only breaks over time or in a state nobody screenshots.
//
// WHAT IT PROTECTS. The active closure's pill ("Closed 1m 16s") is the same countdown as the
// Next Open card above it in the observer, and as "Opening in" in the public page's status box. They are not merely similar: derive() sets that card from
// `current.end` and `current.holdingOpen`, and cardHtml is handed the same period, so the two
// are the same number by construction. Nothing enforces that but this file. If someone later
// gives the pill its own arithmetic — a rounding, a floor, a different formatter — the app
// will show two different answers to "how long until I can cross", inches apart, and it will
// look deliberate. That is the failure this exists to catch.
//
// The held states are asserted too, because they are where a mirror usually cracks: "> 9s"
// while a train has not cleared, "held" once even that bound has passed, "Soon" when a live
// countdown reaches zero before the state catches up. Each has to be the token the card above
// is showing at that instant.

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..', '..');

eval(fs.readFileSync(path.join(ROOT, 'shared/predict.js'), 'utf8'));
eval(fs.readFileSync(path.join(ROOT, 'shared/closure-card.js'), 'utf8'));
const P = globalThis.PREDICT, C = globalThis.CLOSURE_CARD;
// This crossing's arrows and colours, as the apps load them (shared/predict.js setDirections).
P.setDirections(JSON.parse(fs.readFileSync(path.join(ROOT, 'shared/crossings.json'), 'utf8')).portslade.directions);

let pass = 0, fail = 0;
function check(label, actual, expected) {
  if (actual === expected) { console.log(`  PASS  ${label}  (${actual})`); pass++; }
  else {
    console.log(`  FAIL  ${label}`);
    console.log(`          got:      ${actual}`);
    console.log(`          expected: ${expected}`);
    fail++;
  }
}

const T0 = new Date('2026-08-14T17:39:10Z').getTime();

// One current closure, ending `endOffsetSecs` from T0. `holdingOpen` is the register-#14
// case: the train has not performed its clear step, so the end is a bound, not a prediction.
function periods(endOffsetSecs, holdingOpen, extra) {
  return P.buildClosures([Object.assign({
    start: new Date(T0 - 190000).toISOString(),
    predictedStart: new Date(T0 - 133000).toISOString(),
    end: new Date(T0 + endOffsetSecs * 1000).toISOString(),
    holdingOpen: holdingOpen, closeConfirmed: true, closePending: false,
    trains: [{
      headcode: '1H42', direction: 'west', origin: 'London Victoria', destination: 'Littlehampton',
      bestTime: new Date(T0).toISOString(), scheduledTime: new Date(T0).toISOString(), source: 'ldbsv'
    }]
  }, extra || {})], { confidenceWindows: {} });
}

const pillOf = html => { const m = /closure-pill-active">Closed ([^<]*)</.exec(html); return m && m[1]; };
// Exactly what the observer's Next Open card prints, from the same derive() output.
const boxOf = (pr, t) => P.fmtEta(pr.nextOpenTime.getTime() - t, pr.openHeld);

console.log('\nActive-closure pill mirrors the Next Open card\n');
[false, true].forEach(held => {
  [136, 76, 9, -5].forEach(off => {
    const ps = periods(off, held);
    if (!ps.length) return;
    const now = new Date(T0);
    const html = C.cardHtml(ps[0], now);
    if (pillOf(html) === null) return;   // not rendered as current at this offset
    check((held ? 'held' : 'live') + ', end ' + (off < 0 ? off : '+' + off) + 's',
          pillOf(html), boxOf(P.derive(ps, now, 0), T0));
  });
});

console.log('\nIt is a countdown, not a static duration\n');
const ticking = [0, 30, 60, 120].map(a => pillOf(C.cardHtml(periods(136, false)[0], new Date(T0 + a * 1000))));
console.log('  t+0/30/60/120s ->', ticking.join('  ->  '));
check('a distinct value at each tick', new Set(ticking).size, ticking.length);
check('starts at the full remaining time', ticking[0], '2m 16s');
check('and has counted down by t+120s', ticking[3], '16s');

console.log('\nA held value is a bound, so it must NOT tick between polls\n');
// 2026-08-24: "Next Open >= 1s" under BARRIERS CLOSED (BARRIERS DOWN then). The backend had stamped an 18s bound
// and then nothing re-stamped it for 17 seconds, so the client counted it down. Backend side
// that is HOLD_TICK_MS; client side it is PREDICT.heldRef — a held value is measured from the
// moment the payload was BUILT, so it survives the gap between two 10s polls unchanged.
{
  const held = periods(18, true);                     // bound: 18s, the west open lag
  const at = (secs, ageMs) => {
    const now = new Date(T0 + secs * 1000);
    const pr = P.derive(held, now, ageMs);
    return { pill: pillOf(C.cardHtml(held[0], now, pr.heldRef)),
             box: P.fmtEta(pr.nextOpenTime.getTime() - pr.heldRef, pr.openHeld) };
  };
  // Across one poll cycle the payload ages but the bound does not move.
  const fresh = [0, 4, 8, 10].map(secs => at(secs, secs * 1000).pill);
  console.log('  age 0/4/8/10s ->', fresh.join('  ->  '));
  check('the bound holds across a whole poll cycle', new Set(fresh).size, 1);
  check('...at the value the backend stamped', fresh[0], '> 18s');
  // The mirror has to survive the new reference too: the pill and the Next Open card are
  // fed the same instant, or they drift apart in exactly the state this file exists for.
  const mid = at(8, 8000);
  check('pill and Next Open card still agree while held', mid.pill, mid.box);
  // Pinned, not frozen. Past HELD_FRESH_MS (15s) the app has lost touch and the bound ages.
  const stale = at(20, 20000);
  check('a stale payload lets it decay again', stale.pill, '> 13s');
  check('...and eventually says so outright', at(40, 40000).pill, 'held');
  // The non-regression: a LIVE countdown is a prediction of a moment and must still tick,
  // payload age or not. Only bounds are pinned.
  const live = [0, 30].map(secs => {
    const ps = periods(136, false);
    const now = new Date(T0 + secs * 1000);
    return pillOf(C.cardHtml(ps[0], now, P.derive(ps, now, secs * 1000).heldRef));
  });
  check('a live countdown is untouched by the payload age', live.join(' '), '2m 16s 1m 46s');
}

console.log('\nThe closure total is no longer printed beside it\n');
check('no "opens in" phrasing', /opens in/.test(C.cardHtml(periods(136, false)[0], new Date(T0))), false);

console.log('\nNo confidence band anywhere (removed 2026-08-14)\n');
const upcoming = P.buildClosures([{
  start: new Date(T0 + 600000).toISOString(), predictedStart: new Date(T0 + 600000).toISOString(),
  end: new Date(T0 + 820000).toISOString(), holdingOpen: false, closeConfirmed: false, closePending: false,
  trains: [{ headcode: '1N63', direction: 'east', origin: 'A', destination: 'B',
             bestTime: new Date(T0 + 600000).toISOString(), scheduledTime: new Date(T0 + 600000).toISOString(),
             source: 'cif' }]
}], { confidenceWindows: {} });
const markup = [periods(136, false)[0], upcoming[0]].map(p => C.cardHtml(p, new Date(T0))).join('');
check('no ± in the markup', /±/.test(markup), false);
check('no .closure-uncertainty element', /closure-uncertainty/.test(markup), false);
// The window itself must survive — it still decides the countdown's precision.
check('window still computed for an upcoming period', typeof upcoming[0].window.halfWidthSecs, 'number');

console.log('\nUpcoming closures read as a range\n');
check('start — end in the header',
      /closure-time">(\d\d:\d\d) — (\d\d:\d\d)</.test(C.cardHtml(upcoming[0], new Date(T0))), true);

// The public app's ROW layout (rowHtml, 2026-11 rebrand) shows the same countdown in words —
// "Open in 1m 16s" under the current closure — so the mirror has to hold there too. Its only
// rewordings are fmtEta's tokens put into words: "held" and "Soon" become sentences, and a minimum ("> 9s" in the observer's
// card) reads "Open in 9s or more" (tickets 06 + 11, 20 Dec 2026: the public page writes no ">"). Same figure either way.
console.log('\nRow layout: the current closure\'s "Open in" mirrors the Next Open card\n');
const openInOf = html => {
  const m = /cr-under cr-now(?: cr-clock)?">([^<]*)</.exec(html); if (!m) return null;
  const t = m[1].replace(/&gt;/g, '>');   // rowHtml escapes its text
  if (t === 'Open once the train is clear') return 'held';
  if (/^Was due to open at /.test(t)) return 'Soon';
  const mm = /^Open in (.*) or more$/.exec(t); if (mm) return '> ' + mm[1];
  return t.replace(/^Open in /, '');
};
[false, true].forEach(held => {
  [136, 76, 9, -5].forEach(off => {
    const ps = periods(off, held);
    if (!ps.length) return;
    const now = new Date(T0);
    const html = C.rowHtml(ps[0], now);
    if (openInOf(html) === null) return;
    check('rows, ' + (held ? 'held' : 'live') + ', end ' + (off < 0 ? off : '+' + off) + 's',
          openInOf(html), boxOf(P.derive(ps, now, 0), T0));
  });
});
{
  const held = periods(18, true);
  const now = new Date(T0 + 8000), pr = P.derive(held, now, 8000);
  check('rows: still agree while held, mid-poll', openInOf(C.rowHtml(held[0], now, pr.heldRef)),
        P.fmtEta(pr.nextOpenTime.getTime() - pr.heldRef, pr.openHeld));
}
console.log('\nRow layout: an upcoming closure\n');
{
  const row = C.rowHtml(upcoming[0], new Date(T0));
  check('the time it closes on the left', /cr-when">(\d\d:\d\d)</.test(row), true);
  check('how long underneath, with the card\'s own formatter', /cr-under">Closed for ([^<]*)</.exec(row)[1],
        P.fmtLength(upcoming[0].end - (upcoming[0].predictedStart || upcoming[0].start), upcoming[0].predictedStart - T0));
  check('how soon in the pill, fmtWhen capitalised, always whole minutes', /cr-pill">([^<]*)</.exec(row)[1],
        (s => s.charAt(0).toUpperCase() + s.slice(1))(P.fmtWhen(upcoming[0].predictedStart - T0, true)));
  // ...however sure the time is: the signalling's narrowest windows gave "In 2m 57s", the status box's own figure again.
  [['protecting', 177, 'In 3 mins'], ['protecting', 80, 'In 1 min'], ['imminent', 100, 'In 2 mins'], ['imminent', 30, 'In under a minute']].forEach(([berth, s, want]) => {
    const p = { ...upcoming[0], start: new Date(T0 + s * 1000), predictedStart: new Date(T0 + s * 1000), window: { imminent: berth === 'imminent', halfWidthSecs: berth === 'imminent' ? 0 : 30 } };
    check('pill, ' + berth + ', ' + s + ' s', /cr-pill">([^<]*)</.exec(C.rowHtml(p, new Date(T0)))[1], want);
  });
  check('no direction arrow before the origin', /cr-train">A → B</.test(row), true);
  check('listHtml picks rows only when asked', /cr-row/.test(C.listHtml(upcoming, new Date(T0), 3, T0)), false);
  check('...and rows when asked', /cr-row/.test(C.listHtml(upcoming, new Date(T0), 3, T0, { layout: 'rows' })), true);
}

console.log('\nAn hour or more: hours and minutes, no seconds (Rich, 26 Dec 2026)\n');
{
  const S = 1000, M = 60 * S, H = 60 * M;
  [[59 * M + 59 * S, '59m 59s'], [H, '1h 0m'], [H + 29 * S, '1h 0m'], [H + 30 * S, '1h 1m'], [2 * H - 20 * S, '2h 0m'],
   [824 * M + 28 * S, '13h 44m'], [827 * M + 39 * S, '13h 48m'], [1402 * M, '23h 22m']]
    .forEach(([ms, want]) => check('countdown, ' + ms / S + ' s', P.fmtCountdown(ms), want));
  // "1 min", "2 mins" (Rich, 30 Dec 2026)
  [[59 * S, 'in under a minute'], [M, 'in 1 min'], [89 * S, 'in 1 min'], [90 * S, 'in 2 mins'], [2 * M, 'in 2 mins'], [11 * M, 'in 11 mins'],
   [59 * M, 'in 59 mins'], [59 * M + 40 * S, 'in 60 mins'], [H, 'in 1h 0m'], [824 * M + 28 * S, 'in 13h 44m'], [927 * M, 'in 15h 27m']]
    .forEach(([ms, want]) => check('rounded pill, ' + ms / S + ' s', P.fmtWhen(ms, true), want));
  // "Closed for" / "Open for" on the public pages: [length, how far off its event is, wanted]. Nearer than an hour, the
  // same words as before (fmtDownFor); an hour or more, to the nearest minute.
  [[190 * S, H - S, '3m 10s'], [20 * S, 5 * M, '20 secs'], [190 * S, H, '3 mins'], [110 * S, 5 * H, '2 mins'], [80 * S, 5 * H, '1 min'],
   [30 * S, 5 * H, '1 min'], [29 * S, 5 * H, 'under a minute'], [59 * M + 30 * S, 5 * H, '1h 0m'], [59 * M + 50 * S, 10 * M, '59m 50s'],
   [99 * M + 50 * S, 5 * H, '1h 40m'], [99 * M + 50 * S, 10 * M, '1h 40m'], [99 * M + 26 * S, 10 * M, '1h 39m']]
    .forEach(([ms, away, want]) => check('length, ' + ms / S + ' s, event ' + away / S + ' s off', P.fmtLength(ms, away), want));
}

console.log();
if (fail > 0) { console.error(`${fail} FAILED, ${pass} passed`); process.exit(1); }
console.log(`All ${pass} checks passed.`);
