// The two boxes under the status (Next Open / Next Close) when the barrier changes while the page is out of sight.
//
//   node .claude/skills/crossing-audit/scripts/event-cards-test.js
//
// WHAT IT PROTECTS (live-crossings ticket 05, Rich's Yapton screenshot of 16 Dec 18:57: the first box held "Next open
// 3m 0s / Open for 2m 30s" and the second was blank). The boxes are a strip of three slots; when the barrier goes down or
// up the strip slides one slot left (class "shifted" on #cardsTrack, added in the NEXT animation frame) and the next
// redraw after the slide snaps it back with the slots refilled. A browser holds animation frames back while the page is
// hidden (another tab or app in front) but keeps running its timers and the stream, so the snap-back came first and the
// held frame, run when the page came back, slid the strip with nothing left to undo it: the second slot's event in the
// first box and the empty off-screen slot in the second, until the barrier next changed. Reproduced in Chrome with the
// real stream of 16 Dec 18:54:41-18:55:54 (~/rc-data/yapton/box05/repro05.mjs).
//
// Here the frame is a queue this file runs when it chooses, so "hidden" is: redraws happen, frames don't.

const fs = require('fs'), path = require('path');
const REPO = process.argv[2] || path.resolve(__dirname, '../../../..');

const els = {};
const mkEl = id => ({
  id, textContent: '', innerHTML: '', disabled: false, className: '',
  style: new Proxy({}, { set: (o, k, v) => (o[k] = v, true), get: (o, k) => o[k] || '' }),
  classList: { _s: new Set(), add(...c) { c.forEach(x => this._s.add(x)); },
               remove(...c) { c.forEach(x => this._s.delete(x)); },
               contains(c) { return this._s.has(c); } },
  setAttribute() {}, getAttribute() { return ''; }, offsetWidth: 0, offsetHeight: 0,
});
global.document = { getElementById(id) { return els[id] || (els[id] = mkEl(id)); }, querySelectorAll() { return { forEach() {} }; }, title: '' };
global.navigator = { userAgent: 'node' };
let frames = [];
global.window = { location: { search: '' }, requestAnimationFrame(f) { frames.push(f); return frames.length; } };
global.fetch = () => Promise.reject(new Error('no network'));
global.setInterval = global.setTimeout = () => 0;
global.clearInterval = global.clearTimeout = () => {};
const runFrames = () => { const f = frames; frames = []; f.forEach(fn => fn(0)); };

const src = fs.readFileSync(path.join(REPO, 'shared/predict.js'), 'utf8') + ';\n'
  + fs.readFileSync(path.join(REPO, 'shared/closure-card.js'), 'utf8') + ';\n'
  + fs.readFileSync(path.join(REPO, 'shared/crossing.js'), 'utf8');
const app = new Function(src + ';return { renderEventCards, showNoLiveData, reset: function () { cardLeftKind = null; cardShiftEnd = 0; } };')();

let pass = 0, fail = 0;
function check(label, actual, expected) {
  if (actual === expected) { console.log(`  PASS  ${label}  (${actual})`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${actual}\n          expected: ${expected}`); fail++; }
}

const T0 = Date.parse('2026-12-16T18:55:20Z');
// What derive() hands the boxes: down with an open 10 s away, then clear with the next close 2m 49s away.
const down = t => ({ status: 'CLOSED', nextOpenTime: new Date(T0 + 10e3), nextCloseTime: new Date(T0 + 169e3) });
const clear = t => ({ status: 'OPEN', nextOpenTime: new Date(T0 + 307e3), nextCloseTime: new Date(T0 + 169e3) });
const track = () => document.getElementById('cardsTrack');
// What the person sees: slots 0 and 1, or 1 and 2 while the strip is slid.
const seen = () => { const o = track().classList.contains('shifted') ? 1 : 0;
  return [o, o + 1].map(i => document.getElementById('c' + i + 'label').textContent || '(blank)').join(' | '); };
function start() { app.reset(); frames = []; track().classList.remove('shifted'); }

console.log('\nIn sight: the strip slides, then snaps back with the boxes refilled\n');
start();
app.renderEventCards(down(), T0, 140e3, 160e3);
check('barriers closed', seen(), 'Next Open | Next Close');
app.renderEventCards(clear(), T0 + 11e3, 140e3, 160e3);   // the barrier went up
runFrames();                                               // the next frame: the slide starts
check('mid-slide: the next close slides in', seen(), 'Next Close | Next Open');
app.renderEventCards(clear(), T0 + 12e3, 140e3, 160e3);   // the next redraw, after the slide
check('after the slide', seen(), 'Next Close | Next Open');
check('strip back in place', track().classList.contains('shifted'), false);

console.log('\nOut of sight when the barrier went up (Rich, 16 Dec 18:57): redraws run, frames are held\n');
start();
app.renderEventCards(down(), T0, 140e3, 160e3);
app.renderEventCards(clear(), T0 + 11e3, 140e3, 160e3);   // the barrier went up; the frame is held
app.renderEventCards(clear(), T0 + 12e3, 140e3, 160e3);   // timers and the stream keep redrawing
app.renderEventCards(clear(), T0 + 30e3, 140e3, 160e3);
check('still out of sight', seen(), 'Next Close | Next Open');
runFrames();                                               // back in sight: the held frame runs
check('back in sight: both boxes filled, in order', seen(), 'Next Close | Next Open');
check('strip not left slid', track().classList.contains('shifted'), false);
app.renderEventCards(clear(), T0 + 31e3, 140e3, 160e3);
check('a second later', seen(), 'Next Close | Next Open');

console.log('\nOut of sight through two changes (up, then down again)\n');
start();
app.renderEventCards(down(), T0, 140e3, 160e3);
app.renderEventCards(clear(), T0 + 11e3, 140e3, 160e3);
app.renderEventCards(clear(), T0 + 12e3, 140e3, 160e3);
app.renderEventCards(down(), T0 + 170e3, 140e3, 160e3);
app.renderEventCards(down(), T0 + 171e3, 140e3, 160e3);
runFrames();
check('back in sight', seen(), 'Next Open | Next Close');
check('strip not left slid', track().classList.contains('shifted'), false);

console.log('\nIn sight, a change right after the held page came back still slides\n');
app.renderEventCards(clear(), T0 + 300e3, 140e3, 160e3);
runFrames();
check('mid-slide', track().classList.contains('shifted'), true);
app.renderEventCards(clear(), T0 + 301e3, 140e3, 160e3);
check('after the slide', seen(), 'Next Close | Next Open');
check('strip back in place', track().classList.contains('shifted'), false);

console.log('\nThe data goes away mid-slide: the no-data look must not leave the strip slid\n');
start();
app.renderEventCards(down(), T0, 140e3, 160e3);
app.renderEventCards(clear(), T0 + 11e3, 140e3, 160e3);
runFrames();
app.showNoLiveData();                                      // within the slide; no card redraw follows
check('strip back in place', track().classList.contains('shifted'), false);
check('both boxes in the no-data look', ['c0value', 'c1value'].map(i => document.getElementById(i).textContent).join(' | '), '-- | --');
start();
app.renderEventCards(down(), T0, 140e3, 160e3);
app.renderEventCards(clear(), T0 + 11e3, 140e3, 160e3);   // out of sight: the frame is held
app.showNoLiveData();
runFrames();
check('out of sight: strip not slid when it comes back', track().classList.contains('shifted'), false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
