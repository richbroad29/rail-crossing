'use strict';
// Yapton ticket 26, part 1: a day's early trains are loaded with the day before's timetable. Booked to cross before 04:30 at
// first; before 10:00 since 22 Dec 2026, so the page can list the morning overnight (test/overnight-list.test.js).
//
// The app loads each day's timetable at its 04:00 refresh, so the trains of that day booked to cross between 00:00 and
// 04:00 were never in any timetable the app held: the previous day's parse has only the previous day's trains. The
// berth-first engine reads every entry on the date it was parsed for, so it never linked them (22 such trains crossed
// Yapton in 15 days, 21 Nov-5 Dec, ~7 a night at Portslade). The classic engine hid it by reading yesterday's list as
// today's after midnight, so it must keep getting the day's own entries alone (it would count them twice).
//
// Real case (test/fixtures/berth-first/cif-early-2026-11-30.json, records cut unchanged from the 30 Nov timetable as the
// app's 04:00 full had it; early-5S72-2026-12-01.jsonl, the national log):
//   5S72 (C12812) ECS Littlehampton 00:33 - Ford 00:37½ - Barnham 00:41, STP O 1-4 Dec, Tue-Fri: on the 1 Dec service
//   day, booked across Yapton westbound at ~00:39. 30 Nov is a Monday: the 30 Nov timetable has no 5S72 at all. It ran:
//   A036 00:34:31, A034 00:36:39 (both outside the last junction), crossed BH73>BH75 00:40:16 - never linked.
//   5S94 (X26242, STP N 1-4 Dec) up ~00:25 on 1 Dec: also early, also kept.
//   5N08 (G28134) down ~04:43 on 1 Dec: kept too since the limit is 10:00.
//   5C01 (C20821) up ~02:07: runs on Monday 30 Nov (a day's own entry, unchanged) and is CANCELLED on 1 Dec (STP C
//   1-11 Dec): each day's own STP winners decide, so it is not loaded as a 1 Dec train.
// usage: node test/early-trains.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const RealDate = Date; let NOW = RealDate.parse('2026-11-30T04:00:00Z');   // 04:00 London (GMT), the daily refresh
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
const quietA = async fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return await fn(); } finally { console.warn = w; console.log = l; } };

const { parseScheduleFile, applyUpdateExtract } = require('../src/schedule-parser');
const td = require('../src/td-listener');
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { CrossingEngines } = require('../src/engines');
const { framesFromLines } = require('../tools/lib/replay-feed');
const FIX = path.join(__dirname, 'fixtures', 'berth-first');
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const def = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.draft.json'), 'utf8'));
delete def.liveBarrier;
const routes = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.routes.json'), 'utf8'));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const short = list => list.map(t => `${t.headcode}${t.direction[0]}@${t.estimatedCrossingMins}${t.serviceDate ? '/' + t.serviceDate : ''}`).sort();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'early-trains-'));

(async () => {
  console.log('A. The 30 Nov parse (04:00) keeps 1 Dec\'s trains booked to cross before 10:00, by 1 Dec\'s own STP winners');
  const parsed = await quietA(() => parseScheduleFile(path.join(FIX, 'cif-early-2026-11-30.json'), { yapton: def }));
  const Y = parsed.yapton;
  check('30 Nov\'s own 5C01 unchanged (no serviceDate); 1 Dec\'s 5S72 (from its 1 Dec overlay), 5S94 and 5N08 (04:43) added, dated 1 Dec; ' +
    'not 5C01 (cancelled 1 Dec)', short(Y), ['5C01u@127.75', '5N08d@283.25/2026-12-01', '5S72d@39.25/2026-12-01', '5S94u@25.5/2026-12-01']);

  console.log('\nB. The update extract keeps each day\'s entries apart (one train id, two service days)');
  {
    // An overlay of 5S72 running Monday-Friday 30 Nov - 1 Dec, a minute later: on 30 Nov (a day's own entry, crossing
    // 00:40 = minute 40 of 30 Nov, long past at 04:00 but listed as the parse lists every entry of its day) and on 1 Dec
    // (an early entry). Keyed by train alone the two would replace each other.
    const L = fs.readFileSync(path.join(FIX, 'cif-early-2026-11-30.json'), 'utf8').split('\n').filter(Boolean);
    const o = JSON.parse(L.find(l => l.includes('"C12812"') && l.includes('"CIF_stp_indicator":"O"')));
    const s = o.JsonScheduleV1;
    Object.assign(s, { transaction_type: 'Create', schedule_start_date: '2026-11-30', schedule_end_date: '2026-12-01', schedule_days_runs: '1111100' });
    for (const loc of s.schedule_segment.schedule_location) for (const k of ['departure', 'arrival', 'pass']) {
      if (loc[k]) { const m = +loc[k].slice(0, 2) * 60 + +loc[k].slice(2, 4) + 1; loc[k] = String(Math.floor(m / 60)).padStart(2, '0') + String(m % 60).padStart(2, '0') + loc[k].slice(4); }
    }
    // and a cancellation of 5S94 on 1 Dec
    const c = { JsonScheduleV1: { transaction_type: 'Create', CIF_train_uid: 'X26242', CIF_stp_indicator: 'C', schedule_start_date: '2026-12-01',
      schedule_end_date: '2026-12-01', schedule_days_runs: '0100000', schedule_segment: { signalling_id: '' } } };
    const f = path.join(tmp, 'update.json');
    fs.writeFileSync(f, [L[0].replace('"full"', '"update"'), JSON.stringify(o), JSON.stringify(c)].join('\n') + '\n');
    const { trains } = await quietA(() => applyUpdateExtract(f, { yapton: def }, parsed));
    check('5S72 on both days, a minute later; 5S94 withdrawn on 1 Dec; 5C01 kept', short(trains.yapton),
      ['5C01u@127.75', '5N08d@283.25/2026-12-01', '5S72d@40.25', '5S72d@40.25/2026-12-01']);
  }

  console.log('\nC. Only a berth-first engine is given another day\'s entries (the classic engine reads its list as today\'s)');
  {
    const got = {};
    const fake = kind => (id) => ({ engine: kind === 'bf' ? 'berth-first' : undefined, readsServiceDate: kind === 'bf',
      updateScheduleTrains: t => { got[kind] = short(t); }, ownsTdArea: () => false });
    const E = new CrossingEngines({ x: { name: 'x', engine: 'classic', shadowEngine: 'berth-first' } }, {},
      { factories: { classic: fake('classic'), 'berth-first': fake('bf') }, log: () => {} });
    E.schedule('x', Y);
    check('classic: the day\'s own entries', got.classic, ['5C01u@127.75']);
    check('berth-first: every entry', got.bf, short(Y));
  }

  console.log('\nD. 5S72, 1 Dec ~00:38: the berth-first engine, loaded at 04:02 on 30 Nov, has it and links it outside the last junction');
  {
    const lines = fs.readFileSync(path.join(FIX, 'early-5S72-2026-12-01.jsonl'), 'utf8').split('\n').filter(Boolean).slice(1).map(JSON.parse);
    const frames = framesFromLines(lines);
    td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`),
      survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
    td._setCrossingAreasForTest(routes.areas);
    NOW = RealDate.parse('2026-11-30T04:02:00Z');
    const e = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(def)), routes));
    quiet(() => e.restoreFromLog([]));
    quiet(() => e.updateScheduleTrains(JSON.parse(JSON.stringify(Y))));
    td.on('berth', ev => quiet(() => e.recordTdEvent(ev)));
    const seen = {};
    const from = RealDate.parse('2026-12-01T00:30:00Z'), to = RealDate.parse('2026-12-01T00:40:00Z');
    let last = from - 30e3, i = 0;
    for (let t = from; t <= to; t += 1000) {
      while (last + 30e3 <= t) { last += 30e3; NOW = last; for (const a of routes.areas) quiet(() => e.recordTdHeartbeat({ area: a, ts: new RealDate(last).toISOString(), event: 'CT' })); }
      NOW = t;
      while (i < frames.length && frames[i].ms <= t) quiet(() => td._processMessageForTest(frames[i++].body));
      quiet(() => e._recompute());
      const hms = new RealDate(t).toISOString().slice(11, 19);
      if (hms === '00:35:30' || hms === '00:37:00') {
        const v = (e.view || []).find(x => x.label === '5S72');
        const api = quiet(() => e.getApiState(10));
        seen[hms] = [v ? `${v.state}@${v.berth}` : null, !!(v && v.linked), (api.upcomingClosures || []).some(c => c.trains.some(x => x.headcode === '5S72'))];
      }
    }
    check('in A036 (00:35:30) and A034 (00:37:00), outside the last junction: approaching, linked, in a closure',
      seen, { '00:35:30': ['approaching@BM:A036', true, true], '00:37:00': ['approaching@BM:A034', true, true] });
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
