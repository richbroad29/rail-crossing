'use strict';
// Yapton ticket 26, part 2: short-notice timetables (VSTP) are read for linking, berth-first engines only.
//
// The app logged VSTP (data/logs/vstp/) and never read it, so a train whose only timetable was sent that day stayed
// unlinked: 7 trains crossed Yapton unlinked with a VSTP entry crossing here, 21 Nov-5 Dec; measured before building
// (~/rc-data/yapton/t26/p2/vstplink.js), its entry LINKS 5 of them (8Y90's two runs, 29 Nov, ran 81-91 min early,
// outside the link window) and none of the 2 unlinked trains with a VSTP entry that didn't cross.
//
// Real case (test/fixtures/berth-first/vstp-5N17-2026-12-02.jsonl, the logged message unchanged;
// vstp-run-5N17-2026-12-02.jsonl, the national log): 5N17, 2 Dec, ECS Lovers Walk 09:05 - Ford 10:04½ - Barnham 10:08,
// uid " 38334" (VSTP uids carry a leading space), STP N, sent 06:54 that morning. "Possible" and unlinked outside the
// last junction from 09:10:40 to 10:00:30, crossed westbound 10:07:13.
// usage: node test/vstp.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const RealDate = Date; let NOW = RealDate.parse('2026-12-02T07:00:00Z');
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };

const { vstpSchedule, VstpStore, readVstpLogs } = require('../src/vstp');
const { applyScheduleRecords } = require('../src/schedule-parser');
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
const short = list => list.map(t => `${t.headcode}${t.direction[0]}@${t.estimatedCrossingMins}${t.vstp ? '/vstp' : ''}${t.serviceDate ? '/' + t.serviceDate : ''}`).sort();
const logLine = fs.readFileSync(path.join(FIX, 'vstp-5N17-2026-12-02.jsonl'), 'utf8').trim();
const msg = JSON.parse(logLine).msg;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vstp-'));

console.log('A. A VSTP message as a timetable record (the parser\'s own shape)');
{
  const s = vstpSchedule(msg);
  const locs = s.schedule_segment.schedule_location;
  check('uid without its leading space, STP, dates, days, headcode, category', [s.CIF_train_uid, s.CIF_stp_indicator, s.transaction_type,
    s.schedule_start_date, s.schedule_end_date, s.schedule_days_runs, s.schedule_segment.signalling_id, s.schedule_segment.CIF_train_category],
    ['38334', 'N', 'Create', '2026-12-02', '2026-12-02', '0010000', '5N17', 'EE']);
  check('times HHMMSS -> HHMM / HHMMH, blank -> none', locs.filter(l => ['PRSP', 'WORTHNG', 'FORD', 'BRHM'].includes(l.tiploc_code))
    .map(l => [l.tiploc_code, l.arrival || null, l.departure || null, l.pass || null]),
    [['PRSP', '0915', '0925', null], ['WORTHNG', null, null, '0942H'], ['FORD', null, null, '1004H'], ['BRHM', '1008', null, null]]);
}

console.log('\nB. Over the day\'s CIF, by the update extract\'s STP rules');
{
  const st = new VstpStore();
  st.add(msg);
  const base = { yapton: [] };
  const { trains } = quiet(() => applyScheduleRecords(st.list(), { yapton: def }, base, { vstp: true }));
  check('5N17 westbound ~10:06 (Ford 10:04½ - Barnham 10:08), marked vstp', short(trains.yapton), ['5N17d@606.25/vstp']);
  // A Delete takes back the Create it names (uid, start date, STP), and nothing else.
  const del = JSON.parse(JSON.stringify(msg)); del.VSTPCIFMsgV1.schedule.transaction_type = 'Delete';
  st.add(del);
  check('...a Delete of that schedule takes it back', st.list().length, 0);
  // A VSTP cancellation of a CIF train withdraws it, as a CIF one would.
  const cif = [{ uid: 'C99999', headcode: '1X99', direction: 'up', estimatedCrossingMins: 700, stp: 'P', trainType: 'passenger' }];
  const can = JSON.parse(JSON.stringify(msg)); Object.assign(can.VSTPCIFMsgV1.schedule, { CIF_train_uid: 'C99999', CIF_stp_indicator: 'C', schedule_segment: [{ signalling_id: ' ' }] });
  const st2 = new VstpStore(); st2.add(can);
  const r2 = quiet(() => applyScheduleRecords(st2.list(), { yapton: def }, { yapton: cif }, { vstp: true }));
  check('...a VSTP cancellation (STP C) of a CIF train withdraws it', short(r2.trains.yapton), []);
}

console.log('\nC. Only a berth-first engine is given the VSTP entries');
{
  const got = {};
  const fake = kind => () => ({ engine: kind === 'bf' ? 'berth-first' : undefined, readsServiceDate: kind === 'bf',
    updateScheduleTrains: t => { got[kind] = short(t); }, ownsTdArea: () => false });
  const E = new CrossingEngines({ x: { name: 'x', engine: 'classic', shadowEngine: 'berth-first' } }, {},
    { factories: { classic: fake('classic'), 'berth-first': fake('bf') }, log: () => {} });
  const cifOnly = [{ headcode: '1A01', direction: 'up', estimatedCrossingMins: 600 }];
  E.schedule('x', cifOnly, { trains: cifOnly.concat([{ headcode: '5N17', direction: 'down', estimatedCrossingMins: 606.25, vstp: true }]) });
  check('classic: the CIF entries', got.classic, ['1A01u@600']);
  check('berth-first: with VSTP', got.bf, ['1A01u@600', '5N17d@606.25/vstp']);
}

console.log('\nD. A restart reads the last 3 days of VSTP logs (plain and gzipped)');
{
  const dir = path.join(tmp, 'vstp'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'vstp-2026-12-02.jsonl'), logLine + '\n');
  fs.writeFileSync(path.join(dir, 'vstp-2026-11-28.jsonl'), logLine.replace('"5N17"', '"5X99"') + '\n');   // 4 days back: not read
  const st = new VstpStore();
  const n = readVstpLogs(dir, RealDate.parse('2026-12-02T07:00:00Z')).reduce((k, m) => k + (st.add(m) ? 1 : 0), 0);
  check('5N17 from today\'s log; nothing from 4 days back', [n, st.list().map(s => s.schedule_segment.signalling_id)], [1, ['5N17']]);
}

console.log('\nE. 5N17, 2 Dec: linked outside the last junction from its VSTP entry');
{
  const st = new VstpStore(); st.add(msg);
  const { trains } = quiet(() => applyScheduleRecords(st.list(), { yapton: def }, { yapton: [] }, { vstp: true }));
  const lines = fs.readFileSync(path.join(FIX, 'vstp-run-5N17-2026-12-02.jsonl'), 'utf8').split('\n').filter(Boolean).slice(1).map(JSON.parse);
  const frames = framesFromLines(lines);
  td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`),
    survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
  td._setCrossingAreasForTest(routes.areas);
  NOW = RealDate.parse('2026-12-02T07:00:00Z');
  const e = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(def)), routes));
  quiet(() => e.restoreFromLog([]));
  quiet(() => e.updateScheduleTrains(JSON.parse(JSON.stringify(trains.yapton))));
  td.on('berth', ev => quiet(() => e.recordTdEvent(ev)));
  const seen = {};
  const from = RealDate.parse('2026-12-02T09:05:00Z'), to = RealDate.parse('2026-12-02T10:00:00Z');
  let last = from - 30e3, i = 0;
  for (let t = from; t <= to; t += 1000) {
    while (last + 30e3 <= t) { last += 30e3; NOW = last; for (const a of routes.areas) quiet(() => e.recordTdHeartbeat({ area: a, ts: new RealDate(last).toISOString(), event: 'CT' })); }
    NOW = t;
    while (i < frames.length && frames[i].ms <= t) quiet(() => td._processMessageForTest(frames[i++].body));
    if ((t - from) % 5000) continue;
    quiet(() => e._recompute());
    const hms = new RealDate(t).toISOString().slice(11, 19);
    if (hms === '09:41:00' || hms === '09:56:00') {
      const v = (e.view || []).find(x => x.label === '5N17');
      const api = quiet(() => e.getApiState(10));
      seen[hms] = [v ? `${v.state}@${v.berth}` : null, !!(v && v.linked), (api.upcomingClosures || []).some(c => c.trains.some(x => x.headcode === '5N17'))];
    }
  }
  check('at LA:0021 (09:41) and BM:L041 (09:56), outside the last junction: approaching, linked, in a closure',
    seen, { '09:41:00': ['approaching@LA:0021', true, true], '09:56:00': ['approaching@BM:L041', true, true] });
}

console.log('\nF. The feed logger hands each VSTP message on after logging it');
{
  const fl = require('../src/feed-logger');
  const got = [];
  fl._setLogRootForTest(path.join(tmp, 'logs'));
  fl._initStateForTest('vstp');
  fl._setReadersForTest({ vstp: m => got.push(vstpSchedule(m).schedule_segment.signalling_id) });
  quiet(() => fl._recordForTest('vstp', JSON.stringify(msg), new RealDate('2026-12-02T06:54:26Z')));
  check('logged, and read', [fs.existsSync(path.join(tmp, 'logs', 'vstp', 'vstp-2026-12-02.jsonl')), got], [true, ['5N17']]);
}

console.log('\nG. After midnight, VSTP is still judged for the day the timetable in use is for');
{
  const { PARSE_DAY } = require('../src/schedule-parser');
  const base = { yapton: [] }; Object.defineProperty(base, PARSE_DAY, { value: '2026-12-02' });
  NOW = RealDate.parse('2026-12-03T01:00:00Z');
  const st = new VstpStore(); st.add(msg);
  const r = quiet(() => applyScheduleRecords(st.list(), { yapton: def }, base, { vstp: true, day: base[PARSE_DAY] }));
  check('01:00 on 3 Dec, the 2 Dec timetable still in use: 5N17 (2 Dec only) is there', short(r.trains.yapton), ['5N17d@606.25/vstp']);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
