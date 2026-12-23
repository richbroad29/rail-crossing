'use strict';
// A train that has made every crossing its timetable has for it one way, and is seen on that approach again (Wallsend,
// 24 Nov 2026). 3S93, rail cleaning, is booked over Wallsend and back; it then ran into Eastbourne and out again for
// Polegate. Its earlier runs from Eastbourne, on their way to the first crossing, had nearly all crossed, so its past runs timed it
// (unlinked.js step 2) and the page counted down to a third crossing from 10:07 to 10:17. The barrier stayed up.
// Real case: every message for it from its first sighting, its own timetable entry, its own past runs.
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

// The day from its first message to 10:17:10, the page read every 5 s: { spans: [[from, to]] with the 24th's 3S93 down on it (the 25th's is
// listed all day), states: the engine's for it after 10:07 }
async function morning(editTimetable) {
  NOW = RealDate.parse('2026-11-24T04:02:00Z');
  const parsed = await quietA(() => parseScheduleFile(path.join(FIX, 'cif-booked-made-2026-11-24.json'), { wallsend: def }));
  if (editTimetable) editTimetable(parsed.wallsend);
  const e = quiet(() => new BerthFirstEngine('wallsend', JSON.parse(JSON.stringify(def)), routes));
  quiet(() => e.restoreFromLog([]));
  quiet(() => e.updateScheduleTrains(parsed.wallsend, timetableDays(parsed).wallsend));
  e.loadRunHistory(lines('runs-booked-made-3S93.jsonl'));
  const frames = framesFromLines(lines('td-booked-made-3S93-2026-11-24.jsonl')), start = Math.floor(frames[0].ms / 5000) * 5000;
  current = e;
  let i = 0, last = start - 30e3; const spans = [], states = new Set(), hms = t => new RealDate(t).toISOString().slice(11, 19);
  for (let t = start; t <= RealDate.parse('2026-11-24T10:17:10Z'); t += 1000) {
    while (last + 30e3 <= t) { last += 30e3; NOW = last; for (const a of routes.areas) quiet(() => e.recordTdHeartbeat({ area: a, ts: new RealDate(last).toISOString(), event: 'CT' })); }
    NOW = t;
    while (i < frames.length && frames[i].ms <= t) quiet(() => td._processMessageForTest(frames[i++].body));
    if (t % 5000) continue;
    quiet(() => e._recompute());
    if (t >= RealDate.parse('2026-11-24T10:07:30Z')) for (const v of e.view.filter(x => x.label === '3S93' && x.dir === 'down')) states.add(v.state);
    const on = (quiet(() => e.getApiState(20)).upcomingClosures || []).some(c => c.predictedStart < '2026-11-25' && c.trains.some(x => x.headcode === '3S93' && x.direction === 'down'));
    const s = spans[spans.length - 1];
    if (on && s && s.open) s.to = t; else if (on) spans.push({ from: t, to: t, open: true }); else if (s) s.open = false;
  }
  current = null;
  return { spans: spans.map(s => [hms(s.from), hms(s.to)]), states: [...states].sort() };
}

(async () => {
  const r = await morning();
  check('counted down to its booked crossing, and gone from the page for good after it (09:17)', [r.spans.length > 0, r.spans.every(s => s[1] < '09:18:00')], [true, true]);
  check('in Eastbourne again from 10:07, both booked crossings made: only possible', r.states, ['possible']);
  // The same morning with a second booked down crossing at 10:40: it is that one's train, and stays on the page.
  const s = await morning(list => { const a = list.find(x => x.headcode === '3S93' && x.direction === 'down'); list.push({ ...a, uid: 'G99999', estimatedCrossingMins: 640 }); });
  check('with another booked crossing still to make, it is listed', [s.states, s.spans[s.spans.length - 1][1]], [['approaching'], '10:17:10']);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
