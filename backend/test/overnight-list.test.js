'use strict';
// Overnight the page must list the first trains of the morning (Rich, 22 Dec 2026).
//
// Found on the live Yapton page, 22 Dec: from 01:46 to 04:02 it listed nothing ("No upcoming closures") with a closure due at
// 04:44, and from 04:02 to 04:30:57 only 8 of the day's 294 trains. Two causes, one after the other:
//   1. a parse kept the next day's trains only up to 04:30 (schedule-parser NEXT_DAY_BEFORE_MINS), so after the last train of
//      the night there were none to list until the 04:00 refresh;
//   2. the timing's memory of which headcodes were seen today (tdSeenToday) was emptied only by the first berth event after
//      03:00. Until then a train booked for the new day, whose headcode ran the day before, counted as seen ~24 h ago and long
//      gone, and was dropped. On 22 Dec that first event was a cancelled label at 04:30:55; the list filled at 04:30:57. The
//      same rule would have dropped tomorrow's trains all evening once cause 1 was mended.
// A sighting now counts only for a train booked on the railway day of the sighting, or before it.
//
// Real records: the 26 Nov timetable's entries for five trains that run Monday to Friday (cut unchanged), and the national log's
// messages for two of them on 26 Nov. 2N01 and 5S99 crossed on the 26th and are booked again at the same times on the 27th.
// Not real: that nothing at all moved between 03:00 and 04:02 on the 27th (a cancelled label came at 03:08 that night). It is
// left out here so the night is as quiet as 22 Dec's really was.
// usage: node test/overnight-list.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const RealDate = Date; let NOW = RealDate.parse('2026-11-26T04:02:00Z');
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
const quietA = async fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return await fn(); } finally { console.warn = w; console.log = l; } };

const { parseScheduleFile } = require('../src/schedule-parser');
const td = require('../src/td-listener');
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { framesFromLines } = require('../tools/lib/replay-feed');
const FIX = path.join(__dirname, 'fixtures', 'berth-first');
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const def = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.json'), 'utf8'));
const routes = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.routes.json'), 'utf8'));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const ms = s => RealDate.parse(s);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'overnight-list-'));

(async () => {
  const parseAt = async at => { NOW = ms(at); return quietA(() => parseScheduleFile(path.join(FIX, 'cif-overnight-2026-11-26.json'), { yapton: def })); };
  const first = (await parseAt('2026-11-26T04:02:00Z')).yapton;

  console.log('A. The 26 Nov parse keeps the 27 Nov trains booked to cross before 10:00');
  check('5S99, 2N01, 1C05 and 1N18 (09:53) dated 27 Nov; 2Y16 (10:04) left to the next load',
    first.filter(t => t.serviceDate === '2026-11-27').map(t => t.headcode).sort(), ['1C05', '1N18', '2N01', '5S99']);

  // The engine as production runs it from the 04:00 refresh of the 26th.
  const frames = framesFromLines(fs.readFileSync(path.join(FIX, 'overnight-2026-11-26.jsonl'), 'utf8').split('\n').filter(Boolean).slice(1).map(JSON.parse));
  td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`),
    survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
  td._setCrossingAreasForTest(routes.areas);
  NOW = ms('2026-11-26T04:02:00Z');
  const e = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(def)), routes));
  quiet(() => e.restoreFromLog([]));
  const load = trains => quiet(() => e.updateScheduleTrains(JSON.parse(JSON.stringify(trains))));
  load(first);
  td.on('berth', ev => quiet(() => e.recordTdEvent(ev)));
  let i = 0, beat = NOW;
  // The heartbeats never stop (a gap would read as the feed down); the page is read as the server serves it.
  const at = s => {
    const t = ms(s);
    for (beat += 30e3; beat <= t; beat += 30e3) {
      while (i < frames.length && frames[i].ms <= beat) { NOW = frames[i].ms; quiet(() => td._processMessageForTest(frames[i++].body)); }
      NOW = beat;
      for (const a of routes.areas) quiet(() => e.recordTdHeartbeat({ area: a, ts: new RealDate(beat).toISOString(), event: 'CT' }));
    }
    beat -= 30e3;
    NOW = t; quiet(() => e._recompute());
    return quiet(() => e.getApiState(20));
  };
  // Every train the page lists, closures and "Expected around" rows alike: headcode, and the day it is to cross.
  const listed = api => [...(api.upcomingClosures || []).flatMap(c => c.trains.map(t => `${t.headcode}@${c.end.slice(8, 10)}`)),
    ...api.berthFirst.forecast.map(f => `${f.headcode}@${f.expectedCrossing.slice(8, 10)}`)].sort();
  const all27 = ['1C05@27', '1N18@27', '2N01@27', '5S99@27'];

  console.log('\nB. In the evening and through the night, after the day\'s last train');
  for (const s of ['2026-11-26T23:30:00Z', '2026-11-27T01:55:00Z', '2026-11-27T02:59:00Z', '2026-11-27T03:30:00Z']) {
    check(`${s.slice(8, 16).replace('T', ' Nov ')}: the 27 Nov trains, 2N01 and 5S99 too although both were seen on the 26th`, listed(at(s)), all27);
  }

  console.log('\nC. After the 04:02 refresh, with nothing moved since 03:00 (22 Dec: 8 of 294 listed until 04:30:57)');
  load((await parseAt('2026-11-27T04:02:00Z')).yapton);
  check('04:02:30: every morning train still listed, once', listed(at('2026-11-27T04:02:30Z')).filter(x => x.endsWith('@27') && x !== '2Y16@27'), all27);

  console.log('\nD. A train seen yesterday and not today is still not a train on the way');
  {
    const bad = [];
    for (let t = ms('2026-11-27T04:45:00Z'); t <= ms('2026-11-27T05:06:00Z'); t += 30e3) {
      const s = new RealDate(t).toISOString(), api = at(s);
      if (api.state !== 'OPEN' || api.upcomingClosures.length) bad.push(`${s.slice(11, 19)} ${api.state}`);
    }
    check('04:45-05:06, 5S99 and 2N01 booked but not running: page stays OPEN, no countdown', bad, []);
  }

  console.log('\nE. On its own day a sighting still counts');
  {
    NOW = ms('2026-11-26T04:02:00Z');
    const d = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(def)), routes));
    quiet(() => d.updateScheduleTrains(JSON.parse(JSON.stringify(first))));
    const T = d.timing;
    T.recordTdSighting('2N01', new RealDate(ms('2026-11-26T04:51:15Z')));
    const booked = day => new RealDate(ms(`${day}T05:01:00Z`));
    check('2N01 seen 04:51 on the 26th: seen for the 26 Nov train, not for the 27 Nov one',
      [!!T._seenToday('2N01', booked('2026-11-26')), !!T._seenToday('2N01', booked('2026-11-27'))], [true, false]);
    check('a late train booked before 03:00 and first seen after it still counts (the day turns over at 03:00)',
      !!T._seenToday('2N01', new RealDate(ms('2026-11-26T02:50:00Z'))), true);
    T.recordTdSighting('5S72', new RealDate(ms('2026-11-27T00:34:00Z')));
    check('00:34 on the 27th is still the 26th\'s railway day: seen for a train booked 00:39, not for one booked 23:50 that night',
      [!!T._seenToday('5S72', new RealDate(ms('2026-11-27T00:39:00Z'))), !!T._seenToday('5S72', new RealDate(ms('2026-11-27T23:50:00Z')))], [true, false]);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
