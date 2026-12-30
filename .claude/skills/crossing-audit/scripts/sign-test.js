// The sign in the status box (Rich, 29 Dec 2026: "Fold"): it always ends on the state the heading gives.
//
//   node .claude/skills/crossing-audit/scripts/sign-test.js
//
// WHAT IT PROTECTS. The sign is drawn frame by frame, and a browser holds animation frames back while the page is hidden
// (another tab or app in front) but keeps running its timers and the stream. The two boxes this page used to have stuck
// that way (register C24: Rich's Yapton screenshot of 16 Dec 2026 18:57). So, whatever happens to the frames, the shape and
// the colour are the state's own when the page is looked at again:
//   - opening the page, and data coming back, put the sign in place: nothing moves.
//   - a change out of sight is put in place at once; frames held from before it do nothing when they run.
//   - a change half-way through another starts from the shape drawn at that moment and ends on the newer state.
//   - no data = no symbol, also half-way through a change.
//   - less movement asked for: put in place, and faded in.
//
// Here the frames are a queue this file runs when it chooses, so "hidden" is: redraws happen, frames don't.

const fs = require('fs'), path = require('path');
const REPO = process.argv[2] || path.resolve(__dirname, '../../../..');

let els, frames, faded, calm;
const mkEl = id => ({ id, textContent: '', innerHTML: '', attrs: {}, style: {},
  classList: { _s: new Set(), add(...c) { c.forEach(x => this._s.add(x)); }, remove(...c) { c.forEach(x => this._s.delete(x)); }, contains(c) { return this._s.has(c); } },
  setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; }, animate() { faded++; } });
global.document = { hidden: false, getElementById(id) { return els[id] || (els[id] = mkEl(id)); }, title: '' };
global.navigator = { userAgent: 'node' };
global.window = { location: { search: '' }, requestAnimationFrame(f) { frames.push(f); }, matchMedia: () => ({ matches: calm }) };
global.fetch = () => Promise.reject(new Error('no network'));
global.setInterval = global.setTimeout = () => 0;
global.clearInterval = global.clearTimeout = () => {};

const src = ['predict', 'closure-card', 'crossing'].map(f => fs.readFileSync(path.join(REPO, `shared/${f}.js`), 'utf8')).join(';\n');
let app;
function open() {   // a fresh page
  els = {}; frames = []; faded = 0; calm = false; document.hidden = false;
  app = new Function(src + ';return { setSign, showNoLiveData, SIGN, SIGN_MS };')();
}
// Animation frames up to `ms` after the first of them. The queue empties when the movement is over.
let clock = 0;
function run(ms) { const from = clock; for (let t = 0; t <= ms && frames.length; t += 16) { const f = frames; frames = []; clock = from + t; f.forEach(fn => fn(clock)); } clock += 16; }

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}  (${a})`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const ON = { bw: 'barrierWrap', st: 'statusCard' };
const cls = id => [...document.getElementById(id).classList._s].sort().join(' ');
const shape = () => (document.getElementById('signShape').attrs.d || '') + ' dot ' + document.getElementById('signDot').attrs.cy;
// The shape of each state, as an opened page puts it there.
const REST = {};
for (const st of ['OPEN', 'CLOSING_SOON', 'CLOSED']) { open(); app.setSign(st); REST[st] = shape(); }
const which = () => Object.keys(REST).find(k => REST[k] === shape()) || 'in between';
const looks = () => [which(), cls(ON.bw).split(' ').filter(c => /^bw-(open|closing|closed)$/.test(c)).join(' ') || 'plain disc'];

console.log('\nOpening the page: the sign is put in place, nothing moves\n');
check('three different shapes', new Set(Object.values(REST)).size, 3);
open(); app.setSign('CLOSED');
check('closed', [looks(), frames.length, cls(ON.bw)], [['CLOSED', 'bw-closed'], 0, 'bw-closed']);
app.setSign('CLOSED');
check('the same state again: nothing', [looks(), frames.length], [['CLOSED', 'bw-closed'], 0]);

console.log('\nIn sight: it folds from one to the next\n');
for (const [a, b, tone, direct] of [['CLOSED', 'OPEN', 'bw-open', true], ['OPEN', 'CLOSING_SOON', 'bw-closing', false], ['CLOSING_SOON', 'CLOSED', 'bw-closed', false],
  ['CLOSED', 'CLOSING_SOON', 'bw-closing', false], ['CLOSING_SOON', 'OPEN', 'bw-open', false], ['OPEN', 'CLOSED', 'bw-closed', true]]) {
  open(); app.setSign(a); app.setSign(b);
  check(`${a} -> ${b}: the first frame is still the old shape`, (run(0), which()), a);
  run(app.SIGN_MS / 2);
  const mid = which();
  run(app.SIGN_MS);
  check('...then in between, then the new one; the colour with it', [mid, ...looks(), frames.length], ['in between', b, tone, 0]);
  check('...by way of amber only straight between open and closed', document.getElementById(ON.bw).classList.contains('bw-direct'), direct);
}

console.log('\nChanged again half-way: it turns round from where it is\n');
open(); app.setSign('CLOSED'); app.setSign('OPEN'); run(app.SIGN_MS / 2);
const half = shape();
app.setSign('CLOSED');
run(0);
check('no jump: the next frame is the shape it had', shape() === half, true);
run(app.SIGN_MS * 2);
check('ends on the newer state', [...looks(), frames.length], ['CLOSED', 'bw-closed', 0]);

console.log('\nOut of sight when the barrier moves (the fault of 16 Dec 18:57): redraws run, frames are held\n');
open(); app.setSign('CLOSED'); document.hidden = true; app.setSign('OPEN');
check('put in place at once, no frame waiting', [...looks(), frames.length], ['OPEN', 'bw-open', 0]);
open(); app.setSign('CLOSED'); app.setSign('CLOSING_SOON');                     // in sight; the frame is asked for...
document.hidden = true; app.setSign('OPEN'); app.setSign('CLOSED');            // ...and held, through two more changes
document.hidden = false; run(app.SIGN_MS * 2);                                  // back in sight: the held frame runs
check('two changes out of sight, then the held frame: still right', [...looks(), frames.length], ['CLOSED', 'bw-closed', 0]);
open(); app.setSign('CLOSED'); app.setSign('OPEN'); run(100); clock += 60000; run(0);   // hidden mid-way, a minute passes
check('hidden half-way, back a minute later: finished', [...looks(), frames.length], ['OPEN', 'bw-open', 0]);

console.log('\nThe data goes away\n');
open(); app.setSign('CLOSED'); app.setSign('OPEN'); run(100); app.showNoLiveData(); run(app.SIGN_MS * 2);
check('half-way through a change: a plain disc, and it stays one', [looks()[1], cls(ON.bw), cls(ON.st)], ['plain disc', '', 'st-none']);
app.setSign('CLOSED');
check('...back again: put in place, nothing moves', [...looks(), frames.length, cls(ON.bw)], ['CLOSED', 'bw-closed', 0, 'bw-closed']);

console.log('\nLess movement asked for\n');
open(); calm = true; app.setSign('CLOSED'); app.setSign('OPEN');
check('put in place, faded in once', [...looks(), frames.length, faded], ['OPEN', 'bw-open', 0, 1]);

console.log(`\nAll ${pass + fail} checks: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
