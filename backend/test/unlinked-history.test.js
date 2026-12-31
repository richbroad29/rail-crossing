'use strict';
// Yapton ticket 26, part 4: Rich's steps 2 and 3 for unlinked trains (ticket 06, 4 Dec), from the engine's own runs.
//
// An unlinked train outside the last junction, not taken off by step 1, is decided at each berth:
//   2. its own past runs from this berth (same direction, same headcode, earlier days, within an hour of the time of
//      day; the last 30 days if 3+, else all days if 3+): timed if at least half went on to cross - a run counts as
//      crossed only if it crossed still carrying the headcode it had at this berth (1C52 runs to Bognor and comes back
//      an hour later as 1C67: before this rule 104 of 109 "timed, never crossed" trains in the 7 Dec simulation);
//   3. else its type's share at this berth (unlinked runs not taken off by step 1; 10+ of its type, else 10+ of all):
//      timed if at least half crossed;
//   4. else "possible", as before.
// The engine writes one record per train and direction when its run ends (data/logs/runs/runs-<date>.jsonl), and
// reads the last KEEP_DAYS (retention.js) of them at startup.
//
// Real cases (history = run records of earlier days cut from the 7 Dec replays of the engine, t26/unl26.js; feeds from
// the national log):
//   A. 3S93, 24 Nov (railhead treatment, booked 14:03 up, runs ~2 h early every weekday: never linked). BH76 12:03:25;
//      its runs at BH76 within an hour of 12:03 on earlier days all crossed as 3S93. Before: Crossing clear until 12:05:43.
//   B. 1C52, 25 Nov: at Bognor's B3:H023 20:09:50, an hour before it crosses again as 1C67. Its 3 earlier runs from H023
//      at that time each crossed as 1C67, never as 1C52: 0 of 3, not timed.
// usage: node test/unlinked-history.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const RealDate = Date; let NOW = RealDate.parse('2026-11-24T04:00:00Z');
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };

const { RunHistory } = require('../src/berth-first/unlinked');
const td = require('../src/td-listener');
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { framesFromLines } = require('../tools/lib/replay-feed');
const FIX = path.join(__dirname, 'fixtures', 'berth-first');
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const def = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.draft.json'), 'utf8'));
delete def.liveBarrier;
const routes = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.routes.json'), 'utf8'));
const history = fs.readFileSync(path.join(FIX, 'runs-3S93-1C52-history.jsonl'), 'utf8').split('\n').filter(Boolean).slice(1).map(JSON.parse);

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unlinked-history-'));
td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`),
  survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
td._setCrossingAreasForTest(routes.areas);
let current = null;
td.on('berth', ev => { if (current) quiet(() => current.recordTdEvent(ev)); });

function run(fixture, day, from, to, look, opts = {}) {
  NOW = RealDate.parse(`${day}T04:00:00Z`);
  const e = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(def)), routes));
  quiet(() => e.restoreFromLog([]));
  quiet(() => e.updateScheduleTrains([], null));
  e.loadRunHistory(opts.history || history);
  const written = [];
  e.runLog = rec => written.push(rec);
  const frames = framesFromLines(fs.readFileSync(path.join(FIX, fixture), 'utf8').split('\n').filter(Boolean).slice(1).map(JSON.parse));
  current = e;
  const at = s => RealDate.parse(`${day}T${s}Z`);
  let last = at(from) - 30e3, i = 0;
  for (let t = at(from); t <= at(to); t += 1000) {
    while (last + 30e3 <= t) { last += 30e3; NOW = last; for (const a of routes.areas) quiet(() => e.recordTdHeartbeat({ area: a, ts: new RealDate(last).toISOString(), event: 'CT' })); }
    NOW = t;
    while (i < frames.length && frames[i].ms <= t) quiet(() => td._processMessageForTest(frames[i++].body));
    if ((t - at(from)) % 5000) continue;
    quiet(() => e._recompute());
    look(new RealDate(t).toISOString().slice(11, 19), e, quiet(() => e.getApiState(10)));
  }
  current = null;
  return { e, written };
}

console.log('A/B. The rules on the history alone');
{
  const H = new RunHistory();
  H.addAll(history);
  check('3S93 up at BH76, 24 Nov 12:03:25: its past runs within an hour, all crossed as 3S93 -> timed',
    H.decide('up', 'BM:BH76', '3S93', RealDate.parse('2026-11-24T12:03:25Z')), { timed: true, by: 'past runs', runs: 15, crossed: 15 });
  check('1C52 up at B3:H023, 25 Nov 20:09:50: 3 past runs, each crossed as 1C67 -> 0 of 3, not timed',
    H.decide('up', 'B3:H023', '1C52', RealDate.parse('2026-11-25T20:09:50Z')), { timed: false, by: 'past runs', runs: 3, crossed: 0 });
  check('...counting a crossing under any name (the rule NOT built) would have timed it',
    H.decide('up', 'B3:H023', '1C52', RealDate.parse('2026-11-25T20:09:50Z'), { anyName: true }).timed, true);
}

console.log('\nA. 3S93, 24 Nov: timed from BH76 by its past runs');
{
  const seen = {};
  run('td-runs-3S93-2026-11-24.jsonl', '2026-11-24', '11:50:00', '12:05:00', (hms, e, api) => {
    if (hms !== '12:04:00') return;
    const v = (e.view || []).find(x => x.label === '3S93' && x.dir === 'up');
    seen[hms] = [v ? `${v.state}@${v.berth}` : null, v ? v.timedBy || null : null, (api.upcomingClosures || []).some(c => c.trains.some(x => x.headcode === '3S93'))];
  });
  check('12:04:00 in BH76: approaching, timed by its past runs, in a closure', seen, { '12:04:00': ['approaching@BM:BH76', 'past runs', true] });
}

console.log('\nB. 1C52, 25 Nov: at Bognor\'s H023 its past runs say it does not cross as 1C52');
{
  const seen = {};
  run('td-runs-1C52-2026-11-25.jsonl', '2026-11-25', '19:55:00', '20:14:00', (hms, e, api) => {
    if (hms !== '20:10:30') return;
    const v = (e.view || []).find(x => x.label === '1C52' && x.dir === 'up');
    seen[hms] = [v ? `${v.state}@${v.berth}` : null, (api.upcomingClosures || []).some(c => c.trains.some(x => x.headcode === '1C52'))];
  });
  check('20:10:30 in H023: possible, in no closure', seen, { '20:10:30': ['possible@B3:H023', false] });
}

console.log('\nC. Type share (step 3) where it has no past runs at the berth: 10+ of its type, else 10+ of all unlinked');
{
  const day = n => `2026-11-${String(n).padStart(2, '0')}`;
  const rec = (d, hc, crossed) => ({ crossing: 'yapton', day: day(d), dir: 'up', id: d * 100 + Number(hc.slice(2)),
    berths: [['BM:BH76', RealDate.parse(`${day(d)}T10:00:00Z`), hc]], crossedAt: crossed ? RealDate.parse(`${day(d)}T10:05:00Z`) : null,
    crossedAs: crossed ? hc : null, linked: false, off: false });
  // 12 ECS (5xxx) runs, 7 crossed; 4 freight (6xxx), 1 crossed
  const H = new RunHistory();
  H.addAll([...Array(12)].map((_, k) => rec(10 + k, `5X${10 + k}`, k < 7)).concat([...Array(4)].map((_, k) => rec(10 + k, `6X${10 + k}`, k < 1))));
  const at = RealDate.parse('2026-11-24T10:00:00Z');
  check('a new ECS headcode: 7 of 12 ECS crossed -> timed by type share', H.decide('up', 'BM:BH76', '5Z99', at), { timed: true, by: 'type share', runs: 12, crossed: 7 });
  check('a new freight headcode: only 4 freight, so all 16 unlinked: 8 of 16 -> timed (at least half)', H.decide('up', 'BM:BH76', '6Z99', at), { timed: true, by: 'all unlinked', runs: 16, crossed: 8 });
  check('a berth with no history: not timed', H.decide('up', 'BM:BH74', '5Z99', at), { timed: false, by: 'no data', runs: 0, crossed: 0 });
  // a linked run, or one taken off by step 1, is no evidence for the type share; nor a day linked without its own timetable
  const H2 = new RunHistory();
  H2.addAll([...Array(12)].map((_, k) => ({ ...rec(10 + k, `5X${10 + k}`, true), linked: k < 6, off: k === 6, ...(k === 7 ? { linkKnown: false } : {}) })));
  check('...linked runs, runs taken off, and runs linked without the day\'s own timetable are left out of it', H2.decide('up', 'BM:BH76', '5Z99', at), { timed: false, by: 'no data', runs: 0, crossed: 0 });
}

console.log('\nD. The engine writes each run when it ends: 5N17, 2 Dec (no timetable here: unlinked)');
{
  const { e, written } = run('vstp-run-5N17-2026-12-02.jsonl', '2026-12-02', '09:05:00', '10:08:00', () => {}, { history: [] });
  NOW = RealDate.parse('2026-12-02T11:00:00Z');
  quiet(() => e._recompute());
  e.flushRuns(NOW, true);
  const r = written.find(x => x.dir === 'down' && x.berths.some(b => b[2] === '5N17'));
  // (the berth times are the strikes themselves: the 7 Dec records have them to the 5 s they were sampled at, 09:10:40, 10:00:30)
  check('one record: down, its berths outside the last junction (first TB:1246 09:10:35, last BM:A031 10:00:29), crossed 10:07:13 as 5N17, not linked',
    r ? [r.crossing, r.day, r.dir, r.berths[0][0], new RealDate(r.berths[0][1]).toISOString().slice(11, 19), r.berths[r.berths.length - 1][0], new RealDate(r.berths[r.berths.length - 1][1]).toISOString().slice(11, 19), new RealDate(r.crossedAt).toISOString().slice(11, 19), r.crossedAs, r.linked, r.off] : null,
    ['yapton', '2026-12-02', 'down', 'TB:1246', '09:10:35', 'BM:A031', '10:00:29', '10:07:13', '5N17', false, false]);
}

console.log('\nE. The run log: written a day a file, read back by crossing; not written twice over a restart');
{
  const runLog = require('../src/run-log');
  const dir = path.join(tmp, 'runs');
  runLog.append(dir, { crossing: 'yapton', day: '2026-12-01', dir: 'up', berths: [['BM:BH76', 1, '1A01']] }, new RealDate('2026-12-01T10:00:00Z'));
  runLog.append(dir, { crossing: 'portslade', day: '2026-12-02', dir: 'up', berths: [['LA:0006', 2, '1A02']] }, new RealDate('2026-12-02T10:00:00Z'));
  runLog.append(dir, { crossing: 'yapton', day: '2026-07-01', dir: 'up', berths: [] }, new RealDate('2026-07-01T10:00:00Z'));   // older than KEEP_DAYS
  const back = runLog.readRecent(dir, RealDate.parse('2026-12-02T12:00:00Z'));
  check('two days\' files, by crossing; nothing older than KEEP_DAYS', [...back.entries()].map(([c, l]) => [c, l.length]).sort(), [['portslade', 1], ['yapton', 1]]);
  const fl = require('../src/feed-logger');
  check('...kept as long as every other log (rotation)', fl.KEEP_DAYS.runs, require('../src/retention').KEEP_DAYS);

  // 5N17 again: the process restarts at 09:40 with the last hour replayed (restoreFromLog), then runs on. Its run began
  // before the restart: the previous process had it, so it is not written again.
  const lines = fs.readFileSync(path.join(FIX, 'vstp-run-5N17-2026-12-02.jsonl'), 'utf8').split('\n').filter(Boolean).slice(1).map(JSON.parse);
  const frames = framesFromLines(lines);
  const cut = RealDate.parse('2026-12-02T09:40:00Z');
  const before = [];
  let grabbing = true;
  td.on('berth', ev => { if (grabbing) before.push(ev); });
  for (const f of frames.filter(f => f.ms <= cut)) { NOW = f.ms; quiet(() => td._processMessageForTest(f.body)); }
  grabbing = false;
  NOW = cut + 5e3;
  const e = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(def)), routes));
  quiet(() => e.restoreFromLog(before));
  quiet(() => e.updateScheduleTrains([], null));
  const written = []; e.runLog = rec => written.push(rec);
  current = e;
  let last = cut;
  for (let t = cut + 5e3; t <= RealDate.parse('2026-12-02T10:09:00Z'); t += 5000) {
    while (last + 30e3 <= t) { last += 30e3; NOW = last; for (const a of routes.areas) quiet(() => e.recordTdHeartbeat({ area: a, ts: new RealDate(last).toISOString(), event: 'CT' })); }
    NOW = t;
    for (const f of frames) if (f.ms > t - 5000 && f.ms <= t) quiet(() => td._processMessageForTest(f.body));
    quiet(() => e._recompute());
  }
  current = null;
  e.flushRuns(NOW, true);
  check('the run rebuilt at the restart is not written again', [written.length, e.runsNotWritten], [0, 1]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
