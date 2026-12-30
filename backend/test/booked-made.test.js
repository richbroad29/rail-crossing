'use strict';
// A train that has made every crossing its timetable has for it one way, and is seen on that approach again (Wallsend,
// 24 Nov 2026). 3S93, rail cleaning, is booked over Wallsend and back; it then ran into Eastbourne and out again for
// Polegate. Its earlier runs from Eastbourne, on their way to the first crossing, had nearly all crossed, so its past runs timed it
// (unlinked.js step 2) and the page counted down to a third crossing from 10:07 to 10:17. The barrier stayed up.
// Real case: every message for it from its first sighting, its own timetable entry, its own past runs.
//
// And one that comes back more than 30 min before its booked return (3S94, 27 Nov, 39 min; Wallsend and Pevensey, most
// evenings): it was not matched to that booking, so it was listed as it crossed and again at the booked time.
// usage: node test/booked-made.test.js
const fs = require('fs'), os = require('os'), path = require('path');
const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
const quietA = async fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return await fn(); } finally { console.warn = w; console.log = l; } };
const { parseScheduleFile, timetableDays } = require('../src/schedule-parser');
const td = require('../src/td-listener');
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { framesFromLines } = require('../tools/lib/replay-feed');
const FIX = path.join(__dirname, 'fixtures', 'berth-first'), read = f => fs.readFileSync(path.join(FIX, f), 'utf8');
const def = JSON.parse(read('wallsend-def-2026-12-23.json')), routes = require('../config/crossings/wallsend.routes.json');
def.engineFixes = ['aheadGone', 'bookedMade', 'earlyReturn'];
const lines = f => read(f).split('\n').filter(Boolean).slice(1).map(l => JSON.parse(l));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'booked-made-'));
td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`), survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
td._setCrossingAreasForTest(routes.areas);
let current = null;
td.on('berth', ev => { if (current) quiet(() => current.recordTdEvent(ev)); });

// A day from the cut's first message to `to`, the page read every 5 s. o: { day, to, hc, cut } (the fixtures' names), look(ms, engine, page).
async function replay(o, look, editTimetable, fixes) {
  NOW = RealDate.parse(`${o.day}T04:02:00Z`);
  const parsed = await quietA(() => parseScheduleFile(path.join(FIX, `cif-${o.cut}-${o.day}.json`), { wallsend: def }));
  if (editTimetable) editTimetable(parsed.wallsend);
  const e = quiet(() => new BerthFirstEngine('wallsend', { ...JSON.parse(JSON.stringify(def)), engineFixes: fixes }, routes));
  quiet(() => e.restoreFromLog([]));
  quiet(() => e.updateScheduleTrains(parsed.wallsend, timetableDays(parsed).wallsend));
  e.loadRunHistory(lines(`runs-${o.cut}-${o.hc}.jsonl`));
  const frames = framesFromLines(lines(`td-${o.cut}-${o.hc}-${o.day}.jsonl`)), start = Math.floor(frames[0].ms / 5000) * 5000;
  current = e;
  let i = 0, last = start - 30e3;
  for (let t = start; t <= RealDate.parse(`${o.day}T${o.to}Z`); t += 1000) {
    while (last + 30e3 <= t) { last += 30e3; NOW = last; for (const a of routes.areas) quiet(() => e.recordTdHeartbeat({ area: a, ts: new RealDate(last).toISOString(), event: 'CT' })); }
    NOW = t;
    while (i < frames.length && frames[i].ms <= t) quiet(() => td._processMessageForTest(frames[i++].body));
    if (t % 5000) continue;
    quiet(() => e._recompute());
    look(t, e, quiet(() => e.getApiState(20)).upcomingClosures || []);
  }
  current = null;
}
const hms = t => new RealDate(t).toISOString().slice(11, 19);

// 3S93's morning: { spans: [[from, to]] with the 24th's 3S93 down on the page (the 25th's is listed all day), states: the
// engine's for it after 10:07 }
async function morning(editTimetable, fixes) {
  const spans = [], states = new Set();
  await replay({ day: '2026-11-24', to: '10:17:10', hc: '3S93', cut: 'booked-made' }, (t, e, page) => {
    if (hms(t) >= '10:07:30') for (const v of e.view.filter(x => x.label === '3S93' && x.dir === 'down')) states.add(v.state);
    const on = page.some(c => c.predictedStart < '2026-11-25' && c.trains.some(x => x.headcode === '3S93' && x.direction === 'down'));
    const s = spans[spans.length - 1];
    if (on && s && s.open) s.to = t; else if (on) spans.push({ from: t, to: t, open: true }); else if (s) s.open = false;
  }, editTimetable, fixes);
  return { spans: spans.map(s => [hms(s.from), hms(s.to)]), states: [...states].sort() };
}
// 3S94's evening: how many closures the page has for it going back over the crossing, from its first berth that way to its crossing
async function evening(editTimetable, fixes) {
  const n = new Set();
  await replay({ day: '2026-11-27', to: '21:14:00', hc: '3S94', cut: 'return-leg' }, (t, e, page) => {
    if (e.view.some(v => v.label === '3S94' && v.dir === 'up' && v.state === 'approaching')) n.add(page.filter(c => c.predictedStart < '2026-11-28' && c.trains.some(x => x.headcode === '3S94' && x.direction === 'up')).length);
  }, editTimetable, fixes);
  return [...n].sort();
}

(async () => {
  const ALL = def.engineFixes, r = await morning(null, ALL);
  check('counted down to its booked crossing, and gone from the page for good after it (09:17)', [r.spans.length > 0, r.spans.every(s => s[1] < '09:18:00')], [true, true]);
  check('in Eastbourne again from 10:07, both booked crossings made: only possible', r.states, ['possible']);
  // The same morning with a second booked down crossing at 10:40: it is that one's train, and stays on the page.
  const s = await morning(list => { const a = list.find(x => x.headcode === '3S93' && x.direction === 'down'); list.push({ ...a, uid: 'G99999', estimatedCrossingMins: 640 }); }, ALL);
  check('with another booked crossing still to make, it is listed', [s.states, s.spans[s.spans.length - 1][1]], [['approaching'], '10:17:10']);
  check('3S94 back 39 min before its booked time: one closure for it, never two', await evening(null, ALL), [1]);
  check('...but a run that has not gone out yet has no way back to match: another uid for the way out, so both are listed',
    (await evening(list => { list.find(x => x.headcode === '3S94' && x.direction === 'down').uid = 'G99999'; }, ALL)).includes(2), true);
  // Rich, 23 Dec 2026: one crossing's fix never changes another. Each acts only where the definition names it (engineFixes).
  const [off, one] = [await morning(null, undefined), await evening(null, ['bookedMade'])];
  check('a crossing without the fixes keeps the engine as it was: 3S93 timed for a third crossing, 3S94 listed twice', [off.states, one], [['approaching'], [2]]);
  const { loadCrossings, definitionProblems } = require('../src/crossing-definitions'), live = loadCrossings();
  check('of the fixes to the logic Yapton has only its own (inOrder, 28 Dec 2026), Portslade none; Polegate has two, not the early return', ['yapton', 'portslade', 'polegate'].map(id => (live[id].engineFixes || []).filter(f => f !== 'lookAhead')), [['inOrder'], [], ['aheadGone', 'bookedMade']]);
  check('...3S93 is at Eastbourne between crossing Polegate and coming back: an early return would list it there', live.polegate.engineFixes.includes('earlyReturn'), false);
  check('a fix that does not exist is refused', definitionProblems({ ...live.polegate, engineFixes: ['aheadGone', 'nosuch'] }).filter(p => /engineFixes/.test(p)).length, 1);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
