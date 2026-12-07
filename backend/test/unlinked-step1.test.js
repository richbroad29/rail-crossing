'use strict';
// Yapton ticket 26, part 3: Rich's step 1 for unlinked trains (ticket 06, 4 Dec), at EVERY berth.
//
// An unlinked train (the timetable doesn't say it crosses here) whose timetable on the day has an entry for its
// headcode that visits the area and doesn't cross here, and none that crosses here its way, is taken off: not timed,
// not listed. "The area" = the places the crossing's own trains visit in the 20 min before it, from the day's parse.
// "On the day" = the London date it first appeared on a route that way; the day before's entries too only if that was
// before 04:00 (a Saturday entry must not speak for a Sunday train). Measured 21 Nov-5 Dec (t26/elsewhere.js): it
// takes off 4,230 trains that never crossed and none that did; inside the last junction, 4 of the 5 that reversed.
//
// Real cases (timetable records cut unchanged from the app's day timetables, t26/tt; feeds from the national log):
//   A. 6U88, Sun 22 Nov (engineering, DH): its entries that day (U08235 Horsham - Angmering, U08236 Angmering - Ford -
//      Arundel Jn - Horsham) never cross Yapton. (The cut also holds 1S06, C93217, a Sunday train crossing Yapton from
//      Angmering 08:08½ and Ford 08:16: the area is made from the day's crossing trains, and it puts Angmering in it.) It ran ~2 h early: A029, A031, past the last junction into A007
//      04:42:10 and Ford's westbound platform BH71 04:43:20, reversed 04:46:52. Before: Closing soon from 04:42:10, no
//      barrier (one of the two false warnings left after ticket 28).
//   C. 6U88 with the night before (added 7 Dec, after the full replay still warned for it): see the case below.
//   B. 1C13, Sun 29 Nov: Sunday's 1C13 (C82523) terminates at Barnham; Saturday's (C82522) and Monday's (C82521) cross
//      Yapton eastbound. First seen 07:16: Sunday's entry alone speaks for it -> off. Had it first appeared before 04:00,
//      Saturday's would count too -> not off.
// usage: node test/unlinked-step1.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
const quietA = async fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return await fn(); } finally { console.warn = w; console.log = l; } };

const { parseScheduleFile, timetableDays } = require('../src/schedule-parser');
const { goesElsewhere } = require('../src/berth-first/unlinked');
const td = require('../src/td-listener');
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unlinked-step1-'));
td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`),
  survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
td._setCrossingAreasForTest(routes.areas);
let current = null;
td.on('berth', ev => { if (current) quiet(() => current.recordTdEvent(ev)); });

// The day's parse at 04:00, as production loads it, then the feed replayed second by second from..to; look() each 5 s.
async function run(cif, parseAt, fixture, from, to, look) {
  NOW = RealDate.parse(parseAt);
  const parsed = await quietA(() => parseScheduleFile(path.join(FIX, cif), { yapton: def }));
  const days = timetableDays(parsed).yapton;
  const e = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(def)), routes));
  quiet(() => e.restoreFromLog([]));
  quiet(() => e.updateScheduleTrains(JSON.parse(JSON.stringify(parsed.yapton)), JSON.parse(JSON.stringify(days))));
  const frames = framesFromLines(fs.readFileSync(path.join(FIX, fixture), 'utf8').split('\n').filter(Boolean).slice(1).map(JSON.parse));
  current = e;
  const day = parseAt.slice(0, 10), at = s => RealDate.parse(s.includes('T') ? s : `${day}T${s}Z`);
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
  return { parsed, days, e };
}

(async () => {
  console.log('A. 6U88, 22 Nov: its entries that day go elsewhere -> off at every berth, past the last junction too');
  {
    const states = new Set(), timed = [], listed = [];
    const { days } = await run('cif-step1-2026-11-22.json', '2026-11-22T04:00:00Z', 'td-step1-6U88-2026-11-22.jsonl', '04:30:00', '04:46:50', (hms, e, api) => {
      for (const v of (e.view || []).filter(x => x.label === '6U88' && x.dir === 'down')) states.add(`${v.state}@${v.berth}`);
      if ((api.upcomingClosures || []).some(c => c.trains.some(x => x.headcode === '6U88'))) timed.push(hms);
      if (((api.berthFirst && api.berthFirst.trains) || []).some(x => x.label === '6U88')) listed.push(hms);
    });
    check('the day\'s facts: 6U88 has an entry visiting the area, none crossing', days.days['2026-11-22'] && [days.days['2026-11-22'].else['6U88'] || 0, days.days['2026-11-22'].cross['6U88'] || null], [2, null]);
    // (At A029 it is a label described there, 04:31:45, not yet a train on a route: the engine never had it there.)
    check('off at A031, and past the last junction at A007 and BH71', [...states].sort(), ['off@BM:A007', 'off@BM:A031', 'off@BM:BH71']);
    check('never in a closure, never listed', [timed.slice(0, 3), listed.slice(0, 3)], [[], []]);
  }

  console.log('\nB. 1C13, Sun 29 Nov: Sunday\'s entry terminates at Barnham; Saturday\'s and Monday\'s cross. On the day -> off');
  {
    const states = new Set();
    const { days } = await run('cif-step1-2026-11-29.json', '2026-11-29T04:00:00Z', 'td-step1-1C13-2026-11-29.jsonl', '07:15:00', '07:35:00', (hms, e) => {
      for (const v of (e.view || []).filter(x => x.label === '1C13' && x.dir === 'up')) states.add(v.state);
    });
    const f = d => [days.days[d] && days.days[d].cross['1C13'] || null, days.days[d] && days.days[d].else['1C13'] || 0];
    check('facts by day: Sat 28 crosses up; Sun 29 goes elsewhere; Mon 30 crosses up', [f('2026-11-28'), f('2026-11-29'), f('2026-11-30')],
      [[['up'], 0], [null, 1], [['up'], 0]]);
    check('first seen 07:16 on Sunday: off (never possible, never timed)', [...states], ['off']);
    const first = ms => goesElsewhere(days, ['1C13'], 'up', RealDate.parse(ms));
    check('...had it first appeared at 03:30, Saturday\'s crossing entry would count: not off', [first('2026-11-29T07:16:15Z'), first('2026-11-29T03:30:00Z')], [true, false]);
  }

  console.log('\nC. 6U88 again, with the night before (the full replay, 7 Dec, still warned for it at 04:42): 2S93 crosses east\n' +
    '   21 Nov 23:20 and stands in Littlehampton\'s platform; 6U88 runs into it 00:57 and the tracker takes them for one train,\n' +
    '   first seen 21 Nov 23:25 going west. "On the day" = every day it has been running on, first seen to now: 21 Nov (no\n' +
    '   6U88 entry) AND 22 Nov (two, elsewhere) -> off. (Here only the two trains\' messages: 6U88 is lost after 01:29.)');
  {
    const before = new Set(), after = new Set(), since = new Set();
    await run('cif-step1-2026-11-22.json', '2026-11-22T04:00:00Z', 'td-step1-6U88-2S93-2026-11-21-22.jsonl', '2026-11-21T23:00:00Z', '2026-11-22T01:29:30Z', (hms, e) => {
      for (const v of (e.view || []).filter(x => x.label === '6U88' && x.dir === 'down')) {
        const merged = v.entry && v.entry.dirSince && v.entry.dirSince.down < RealDate.parse('2026-11-22T00:00:00Z');
        (merged ? after : before).add(v.state);
        if (merged) since.add(new RealDate(v.entry.dirSince.down).toISOString().slice(0, 19));
      }
    });
    check('first seen 00:23 (22 Nov): off (reversing at A033 00:52 aside); after the 00:57 merge, first seen = 2S93\'s, 21 Nov 23:25:50',
      [[...before].sort(), [...since]], [['off', 'reversing'], ['2026-11-21T23:25:50']]);
    check('...and still off after it (FL32, A036, A034, LA 0025-0039)', [...after], ['off']);
    const facts = { days: { '2026-11-21': { cross: {}, else: {} }, '2026-11-22': { cross: {}, else: { '6U88': 2 } } } };
    const first = RealDate.parse('2026-11-21T23:26:35Z');
    check('goesElsewhere: at 04:42 on 22 Nov both days count -> true; asked on 21 Nov itself only that day -> false',
      [goesElsewhere(facts, ['6U88'], 'down', first, RealDate.parse('2026-11-22T04:42:10Z')), goesElsewhere(facts, ['6U88'], 'down', first, first + 60e3)], [true, false]);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
