'use strict';
// Berth-first, Yapton ticket 28: a train that has just crossed is not a train coming back the other way.
//
// Real cases, cut unchanged from the national log into test/fixtures/berth-first/, replayed through the REAL td-listener
// into the engine with Yapton's learned routes and its timetable entries, every second:
//
//   A. 1S59, 23 Nov: crosses eastbound 19:33:39, stops at Ford's eastbound platform (A010) 19:34:33, moves on to A008
//      19:35:59 and leaves towards Angmering 19:37:21. Before ticket 28 the engine read it as a WESTBOUND train from
//      19:34:33: the westbound routes held A010/A008 (the route learner lost trains at Ford's hand-over and started them
//      again there), and a train merely standing in a berth a route starts from counted as approaching.
//   B. 1C14, 23 Nov: crosses westbound 09:57:58 and stands at Barnham in BH39 09:59:20-10:02:47, a berth eastbound
//      trains start from (Barnham turn-rounds). Stepping into it from BH75 is not moving along an eastbound route.
//   C. 2N03/2Y76, 23 Nov: crosses eastbound 06:00:10, goes to Littlehampton, is re-described 2Y76 and turns round there,
//      and crosses back westbound 06:36:09. It is NOT westbound while it goes out along the main line, it IS once it
//      moves along a westbound route (timed, in a closure, before it crosses), and once it has crossed back it is not
//      an eastbound train (before ticket 28 the page closed for it again at 06:41:47).
//   D. 1S62/2S81, 22 Nov: 1S62 crosses westbound 06:02:06, is re-described 2S81 at Barnham, crosses back eastbound
//      06:12:19 and goes by Ford into Littlehampton and out towards Angmering. Before fix 4 it stayed linked to 1S62's
//      timetable entry - a crossing it had already made - and was timed as a westbound train from Littlehampton
//      (Closing soon 06:16:59-06:18:26 for a train that never came).
//   E. 1C62/2S95, 23 Nov: the same after a Portsmouth Harbour turn-round: 1C62 crosses westbound 22:02:00, comes back as
//      2S95, crosses eastbound 23:33:52, into Littlehampton; before fix 4 linked to 1C62 again, in a closure from 23:41.
// usage: node test/berth-crossed-back.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };

const td = require('../src/td-listener');
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { framesFromLines } = require('../tools/lib/replay-feed');
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const def = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.draft.json'), 'utf8'));
const routes = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.routes.json'), 'utf8'));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}

// The listener writes its logs; send them to a scratch folder.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'berth-crossed-back-'));
td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`),
  survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
td._setCrossingAreasForTest(routes.areas);
let current = null;
td.on('berth', e => { if (current) quiet(() => current.recordTdEvent(e)); });

const hms = ms => new RealDate(ms).toISOString().slice(11, 19);
const at = s => RealDate.parse(`2026-11-23T${s}Z`);
// Timetable entries as the schedule gives them (data-tt/sched-2026-11-23.json, unchanged but for the fields kept short).
const TT = {
  '1S59': { uid: 'C93294', headcode: '1S59', direction: 'up', estimatedCrossingMins: 1170.25, callsAtStation: true, origin: 'PSEA', destination: 'BRGHTN' },
  '1S50': { uid: 'G26997', headcode: '1S50', direction: 'down', estimatedCrossingMins: 1095.75, callsAtStation: false, origin: 'BRGHTN', destination: 'PSEA' },
  '1C14': { uid: 'G26161', headcode: '1C14', direction: 'down', estimatedCrossingMins: 597.25, callsAtStation: false, origin: 'VICTRIC', destination: 'PHBR' },
  '2N03': { uid: 'C09786', headcode: '2N03', direction: 'up', estimatedCrossingMins: 359.25, callsAtStation: true, origin: 'BOGNORR', destination: 'LTLHMPT', category: 'OO', stp: 'O', daysPattern: '1000000' },
  '2Y76': { uid: 'W32833', headcode: '2Y76', direction: 'down', estimatedCrossingMins: 394.5, callsAtStation: true, origin: 'LTLHMPT', destination: 'CHCHSTR', category: 'OO', stp: 'O', daysPattern: '1000000' },
  // 22 Nov (Sunday)
  '1S62': { uid: 'X24137', headcode: '1S62', direction: 'down', estimatedCrossingMins: 361.75, callsAtStation: true, origin: 'LTLHMPT', destination: 'BRHM', stp: 'N', daysPattern: '0000001' },
  '2S81': { uid: 'W28930', headcode: '2S81', direction: 'up', estimatedCrossingMins: 370.25, callsAtStation: true, origin: 'BRHM', destination: 'BRGHTN', category: 'OO', daysPattern: '0000001' },
  '1C62': { uid: 'G26259', headcode: '1C62', direction: 'down', estimatedCrossingMins: 1317.25, callsAtStation: false, origin: 'VICTRIC', destination: 'PHBR' },
  '2S95': { uid: 'G27933', headcode: '2S95', direction: 'up', estimatedCrossingMins: 1414.5, callsAtStation: true, origin: 'PHBR', destination: 'BRGHTN', category: 'OO', daysPattern: '1111000' }
};

// Replay one fixture second by second from `from` to `to`; look(t, engine) at every second. Before `fine` (if given),
// every 15 s only: a long lead-in (the train's whole earlier journey) at a test's pace.
function replay(file, entries, from, to, look, fine = from) {
  const day = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'berth-first', file), 'utf8').split('\n')[1]).rx.slice(0, 10);
  const at = s => RealDate.parse(`${day}T${s}Z`);
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures', 'berth-first', file), 'utf8').split('\n').filter(Boolean).slice(1).map(JSON.parse);
  const frames = framesFromLines(lines);
  NOW = at(from) - 60e3;
  const e = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(def)), routes));
  quiet(() => e.restoreFromLog([]));
  quiet(() => e.updateScheduleTrains(entries.map(t => ({ category: 'XX', operator: 'SN', trainType: 'passenger', source: 'schedule', stp: 'P',
    legIndex: 0, legCount: 1, runsAsRequired: false, daysPattern: '1111100', ...t }))));
  current = e;
  let last = NOW, i = 0;
  try {
    for (let t = at(from); t <= at(to); t += 1000) {
      if (t < at(fine) && (t - at(from)) % 15e3) continue;
      while (last + 30e3 <= t) { last += 30e3; NOW = last; for (const a of routes.areas) quiet(() => e.recordTdHeartbeat({ area: a, ts: new RealDate(last).toISOString(), event: 'CT' })); }
      NOW = t;
      while (i < frames.length && frames[i].ms <= t) quiet(() => td._processMessageForTest(frames[i++].body));
      quiet(() => e._recompute());
      look(t, e, quiet(() => e.getApiState(10)));
    }
  } finally { current = null; }
}
// What the engine makes of the tracked train carrying any of these labels, and the closures it is in.
const viewOf = (e, labels) => (e.view || []).filter(x => labels.includes(x.label) || (x.headcodes || []).some(h => labels.includes(h)));
const closuresWith = (api, labels) => (api.upcomingClosures || []).filter(c => c.trains.some(t => labels.includes(t.headcode)));

console.log('A. 1S59 crosses eastbound, stops at Ford, leaves towards Angmering');
{
  const wrong = [];
  replay('crossed-back-1S59-2026-11-23.jsonl', [TT['1S59'], TT['1S50']], '19:20:00', '19:45:00', (t, e, api) => {
    if (t <= at('19:33:39')) return;
    for (const x of viewOf(e, ['1S59', '1S50'])) if (x.dir === 'down') wrong.push(`${hms(t)} ${x.state}@${x.berth}`);
    for (const c of closuresWith(api, ['1S59', '1S50'])) if (c.trains.some(tr => tr.direction === 'down')) wrong.push(`${hms(t)} in a westbound closure`);
  });
  check('after crossing eastbound (19:33:39) it is never read as westbound, nor in a westbound closure', wrong.slice(0, 3), []);
}

console.log('\nB. 1C14 crosses westbound and stands at Barnham in BH39, where eastbound routes start');
{
  const wrong = [], states = new Set();
  replay('crossed-back-1C14-2026-11-23.jsonl', [TT['1C14']], '09:50:00', '10:05:00', (t, e) => {
    if (t <= at('09:57:58')) return;
    for (const x of viewOf(e, ['1C14'])) { states.add(`${x.dir}/${x.state}`); if (x.dir === 'up') wrong.push(`${hms(t)} ${x.state}@${x.berth}`); }
  });
  check('after crossing westbound (09:57:58) it is never read as eastbound, standing in BH39 or leaving it', wrong.slice(0, 3), []);
  check('...it is the westbound train that crossed', [...states], ['down/crossed']);
}

console.log('\nC. 2N03 crosses eastbound, turns round at Littlehampton as 2Y76 and crosses back westbound');
{
  const outWrong = [], closeWrong = [], afterWrong = [], back = {};
  replay('crossed-back-2N03-2Y76-2026-11-23.jsonl', [TT['2N03'], TT['2Y76']], '05:55:00', '06:39:00', (t, e, api) => {
    const v = viewOf(e, ['2N03', '2Y76']);
    // Out along the main line and into the branch (AR12, A010, A035, L062): it is going away. From L062>L002 (06:05:21)
    // it is on the way the hourly trains reversing at Littlehampton take to cross westbound: a possible westbound train.
    if (t > at('06:00:10') && t < at('06:05:21')) for (const x of v) if (x.dir === 'down') outWrong.push(`${hms(t)} ${x.state}@${x.berth}`);
    if (t > at('06:00:10') && t < at('06:06:37')) for (const c of closuresWith(api, ['2N03'])) if (c.trains.some(tr => tr.direction === 'down')) closeWrong.push(`${hms(t)} ${hms(RealDate.parse(c.start))}`);
    if (t === at('06:27:00') || t === at('06:33:00')) {
      const x = v.find(y => y.dir === 'down');
      const c = closuresWith(api, ['2Y76'])[0];
      back[hms(t)] = [x ? x.state : null, !!c];
    }
    // Crossed back westbound at 06:36:09: before ticket 28 it was then an EASTBOUND train at BH75 (eastbound routes
    // started there, from turn-rounds under one description) and the page closed for it again at 06:41:47.
    if (t > at('06:36:09')) { for (const x of v) if (x.dir === 'up') afterWrong.push(`${hms(t)} ${x.state}@${x.berth}`);
      for (const c of closuresWith(api, ['2Y76'])) if (c.trains.some(tr => tr.direction === 'up')) afterWrong.push(`${hms(t)} eastbound closure ${hms(RealDate.parse(c.start))}`); }
  });
  check('going out along the main line (06:00:10 until it steps L062>L002 at 06:05:21) it is never read as westbound', outWrong.slice(0, 3), []);
  check('...and as 2N03 it is never in a westbound closure', closeWrong.slice(0, 3), []);
  check('coming back it is a westbound train, timed in a closure, before it crosses (06:27:00, 06:33:00)', back, { '06:27:00': ['approaching', true], '06:33:00': ['approaching', true] });
  check('after crossing back westbound (06:36:09) it is never read as eastbound, nor in an eastbound closure', afterWrong.slice(0, 3), []);
}

// A train that has crossed westbound and come back eastbound is never again linked to the westbound timetable entry
// it crossed as, nor timed or put in a closure as a westbound train, once it has crossed back (Yapton ticket 28, fix 4).
function crossedBack(file, entries, from, to, fine, westName, backName, westBefore, backAt) {
  const before = {}, wrong = [];
  replay(file, entries, from, to, (t, e, api) => {
    if (t === at22(file, westBefore)) {
      const x = viewOf(e, [westName]).find(y => y.dir === 'down');
      before[westBefore] = [x ? x.state : null, !!(x && x.linked), closuresWith(api, [westName]).some(c => c.trains.some(tr => tr.direction === 'down'))];
    }
    if (t <= at22(file, backAt)) return;
    for (const x of viewOf(e, [westName, backName])) {
      if (x.dir !== 'down') continue;
      for (const [rec, l] of e.links) if (l.id === x.id && rec.headcode === westName) wrong.push(`${hms(t)} linked to ${westName}'s entry @${x.berth}`);
      if (x.state === 'approaching') wrong.push(`${hms(t)} approaching westbound @${x.berth}`);
    }
    for (const c of closuresWith(api, [westName, backName])) if (c.trains.some(tr => tr.direction === 'down')) wrong.push(`${hms(t)} in a westbound closure ${hms(RealDate.parse(c.start))}`);
  }, fine);
  return { before, wrong };
}
const at22 = (file, s) => RealDate.parse(`${file.match(/(\d{4}-\d\d-\d\d)/)[1]}T${s}Z`);

console.log('\nD. 1S62 crosses westbound, turns round at Barnham as 2S81, crosses back eastbound into Littlehampton');
{
  const r = crossedBack('crossed-back-1S62-2S81-2026-11-22.jsonl', [TT['1S62'], TT['2S81']], '05:42:00', '06:30:00', '05:42:00', '1S62', '2S81', '06:00:00', '06:12:19');
  check('going west it is 1S62: linked to its timetable entry, timed, in a closure (06:00:00)', r.before, { '06:00:00': ['approaching', true, true] });
  check('after crossing back eastbound (06:12:19) it is never linked to 1S62 again, timed westbound, or in a westbound closure', r.wrong.slice(0, 3), []);
}

console.log('\nE. 1C62 crosses westbound, turns round at Portsmouth Harbour as 2S95, crosses back eastbound into Littlehampton');
{
  const r = crossedBack('crossed-back-1C62-2S95-2026-11-23.jsonl', [TT['1C62'], TT['2S95']], '20:45:00', '23:52:00', '23:30:00', '1C62', '2S95', '21:59:00', '23:33:52');
  check('going west it is 1C62: linked to its timetable entry, timed, in a closure (21:59:00)', r.before, { '21:59:00': ['approaching', true, true] });
  check('after crossing back eastbound (23:33:52) it is never linked to 1C62 again, timed westbound, or in a westbound closure', r.wrong.slice(0, 3), []);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
