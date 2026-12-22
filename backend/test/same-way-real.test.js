'use strict';
// Yapton, 16 Dec 2026, 18:40-19:15 UTC, replayed every second from each train's first sighting, with the real barrier
// (live-crossings ticket 07): what the engine serves under timing.sameDirectionShare "overlap" (the rule that day) and "never".
//   A. 2Y52 then 1B50, both up. The page showed ONE closure at 18:56:29 and 18:58:19 (Mac recorder: 19:07:41-19:12:33). The
//      barrier went up between them for 72 s (up 19:09:56, down 19:11:08). "never": two. (Earlier, 18:40-18:52, they share one
//      with 1N51 or 1C57, going the other way, whose own closure overlaps both: opposite ways are unchanged.)
//   B. 1C57 then 1B59: the barrier went up between them (up 19:05:05, down 19:06:25). Never one closure on predictions.
//   C. While the barrier is down, both settings serve it as down: DOWN follows the barrier.
//   D. What is held says why: "queued", and never starts before the barrier-up of the same-way train ahead.
// The fixture (made by ~/rc-data/t07gaps/build/mkfixture.js): the listener's berth steps, the timetable entries and the barrier events.
// usage: node test/same-way-real.test.js [--show HH:MM:SS,...]
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
require('../src/logger').logHeld = function () {};
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
require('../src/berth-first/timing').prototype._markDirty = function () {};
const cfg = path.join(__dirname, '..', 'config', 'crossings');
const def = JSON.parse(fs.readFileSync(path.join(cfg, 'yapton.json'))), routes = JSON.parse(fs.readFileSync(path.join(cfg, 'yapton.routes.json')));
const FX = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'berth-first', 'same-way-2Y52-1B50-2026-12-16.json.gz'))));
const at = s => RealDate.parse(`${FX.day}T${s}Z`), hms = x => new RealDate(x).toISOString().slice(11, 19);
let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
function replay(share) {
  const d = JSON.parse(JSON.stringify(def)); d.timing.sameDirectionShare = share;
  const feed = [...FX.events.map(e => ({ ms: RealDate.parse(e.rx), e })), ...FX.barrier.map(b => ({ ms: RealDate.parse(b.ts), b }))].sort((a, b) => a.ms - b.ms);
  NOW = at('17:00:00'); const E = quiet(() => new BerthFirstEngine('yapton', d, routes)); quiet(() => { E.restoreFromLog([]); E.updateScheduleTrains(JSON.parse(JSON.stringify(FX.trains)).map(t => ({ ...t })), FX.days); });
  const out = new Map(); let i = 0;
  for (let t = at('17:00:00'); t <= at('19:15:00'); t += 1000) {
    if (t % 30000 === 0) for (const a of routes.areas) E.recordTdHeartbeat({ area: a, ts: new RealDate(t).toISOString(), event: 'CT' });
    let any = false;
    while (i < feed.length && feed[i].ms <= t) { const f = feed[i++]; NOW = f.ms; any = true; quiet(() => (f.b ? E.recordBarrierEvent(f.b) : E.recordTdEvent(f.e))); }
    NOW = t; if (t < at('18:40:00') && !any && t % 10000) continue;
    quiet(() => E._recompute()); if (t >= at('18:40:00')) out.set(t, quiet(() => E.getApiState(10)));
  }
  return out;
}
const R = { overlap: replay('overlap'), never: replay('never') };
const hcs = p => p.trains.map(t => t.headcode), pair = (a, b) => p => hcs(p).includes(a) && hcs(p).includes(b);
const show = api => api.upcomingClosures.map(p => `${hms(p.predictedStart)}-${hms(p.end)} ${hcs(p).join('+')}${p.barrier === 'down' ? ' DOWN' : ''}${p.closePending ? ' held:' + p.closePendingReason : ''}`);
if (process.argv[2] === '--show') { for (const s of process.argv[3].split(',')) for (const k of ['overlap', 'never']) console.log(s, k.padEnd(8), show(R[k].get(at(s))).slice(0, 5).join(' | ')); process.exit(0); }
const together = (k, a, b) => [...R[k]].filter(([, api]) => api.upcomingClosures.some(p => p.barrier !== 'down' && pair(a, b)(p))).map(([t]) => t);

console.log('A. 2Y52 then 1B50');
check('"overlap" shows them as one closure at 18:56:29 and 18:58:19, as the page did', ['18:56:29', '18:58:19'].map(s => together('overlap', '2Y52', '1B50').includes(at(s))), [true, true]);
check('"never": two at both', ['18:56:29', '18:58:19'].map(s => together('never', '2Y52', '1B50').includes(at(s))), [false, false]);
const alone = k => [...R[k]].filter(([, api]) => api.upcomingClosures.some(p => p.barrier !== 'down' && p.trains.length > 1 && new Set(p.trains.map(t => t.direction)).size === 1)).length;
check('no closure still to come ever holds only trains going the same way ("overlap": it did)', [alone('never'), alone('overlap') > 100], [0, true]);
console.log('B. 1C57 then 1B59');
check('"never": never one closure', together('never', '1C57', '1B59').length, 0);
console.log('C. DOWN follows the barrier');
{ let differ = 0, down = 0; for (const [t, a] of R.overlap) { const b = R.never.get(t); if (a.state === 'CLOSED') down++; if ((a.state === 'CLOSED') !== (b.state === 'CLOSED')) differ++; }
  check(`down in ${down} of ${R.overlap.size} seconds under both`, [differ, down > 300], [0, true]); }
console.log('D. Held behind the train ahead');
{ let held = 0, early = 0, noWhy = 0; const dirOf = p => new Set(p.trains.map(t => t.direction));
  for (const [, api] of R.never) api.upcomingClosures.forEach((p, i, all) => { if (!p.closePending) return; held++; if (!/queued|unstruck|upstream/.test(p.closePendingReason || '')) noWhy++;
    if (!/queued/.test(p.closePendingReason || '')) return;
    for (const q of all.slice(0, i)) if (q.barrier !== 'down' && [...dirOf(q)].every(d => dirOf(p).has(d)) && dirOf(q).size === 1 && dirOf(p).size === 1 && RealDate.parse(p.predictedStart) < RealDate.parse(q.end)) early++; });
  check(`held closures seen (${held}), each says why, none before the one ahead is up`, [held > 0, noWhy, early], [true, 0, 0]); }
console.log('E. Every closure to come opens after it closes, and before the next one closes (unless both close at the same moment)');
{ let rev = 0, over = 0; for (const [t, api] of R.never) api.upcomingClosures.forEach((p, i, all) => { if (RealDate.parse(p.predictedStart) <= t) return;
    if (p.predictedStart >= p.end) rev++; if (i && all[i - 1].predictedStart !== p.predictedStart && RealDate.parse(p.predictedStart) < RealDate.parse(all[i - 1].end)) over++; });
  check('"never", over 35 min of seconds (ab28b6c: 508 s opened before they closed)', [rev, over], [0, 0]); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
