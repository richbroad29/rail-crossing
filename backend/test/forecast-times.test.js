'use strict';
// Forecast trains' times (Yapton ticket 25, part 4): Darwin's departure from the last station a train calls at before
// the crossing + its group's board step + offset = barrier down (+ lead = crossing); with no board, the booked time at
// the timing point before + the measured share of the run to the next - the group's lead. A passed forecast departure
// moves on with the clock; a late train stays listed until its own time.
// Real case: 1N16 on Fri 4 Dec 2026 (booked to leave Ford 09:20:30; Darwin 09:31 at 09:05, 09:30 at 09:15; real barrier
// down 09:30:54), Darwin's messages as the logger wrote them, Yapton's 7 Dec groups (stopping A: Ford step -143 s, BH71 +
// 78 s, lead 123 s, crossing share 0.46 Ford -> Barnham) and its 4 Dec timetable entries, as the parser now gives them.
const fs = require('fs'), path = require('path'), zlib = require('zlib');

const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
require('../src/logger').logHeld = function () {};
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const T = require('../src/darwin-table');
const { darwinTimeMs } = require('../src/berth-first/forecast');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
console.log('\nforecast-times\n');

const cfg = path.join(__dirname, '..', 'config', 'crossings'), fx = path.join(__dirname, 'fixtures', 'berth-first');
const draft = JSON.parse(fs.readFileSync(path.join(cfg, 'yapton.draft.json'), 'utf8'));
const routes = JSON.parse(fs.readFileSync(path.join(cfg, 'yapton.routes.json'), 'utf8'));
const GROUPS = JSON.parse(fs.readFileSync(path.join(fx, 'yapton-groups-2026-12-07.json'), 'utf8')); delete GROUPS._comment;
const TT = JSON.parse(fs.readFileSync(path.join(fx, 'yapton-tt-2026-12-04.json'), 'utf8')).entries.map(e => ({ ...e, serviceDate: '2026-12-04' }));
const lines = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'darwin-1n16-2026-12-04.jsonl.gz'))).toString().trim().split('\n').map(l => JSON.parse(l));
const at = s => RealDate.parse(`2026-12-04T${s}Z`);   // GMT: London = UTC
const hms = iso => (iso ? iso.slice(11, 19) : null);
const engine = (g = GROUPS) => quiet(() => new BerthFirstEngine('yapton', { ...JSON.parse(JSON.stringify(draft)), ...(g ? { groups: JSON.parse(JSON.stringify(g)) } : {}) }, routes));
// The engine at moment s, its board as the logger's table held it then (the real messages received by s), or none.
function at_(s, { board = true, g = GROUPS } = {}) {
  const e = engine(g);
  NOW = at(s);
  quiet(() => e.updateScheduleTrains(TT));
  if (board) { const t = new T.DarwinTable(); for (const j of lines) if (RealDate.parse(j.rx) <= NOW) t.apply(j.d, RealDate.parse(j.rx)); quiet(() => e.updateDarwinBoard(t.answer(['FORD', 'BRHM', 'ANGMRNG', 'LTLHMPT'], 0).stations)); }
  quiet(() => e.timing._recompute());
  return e;
}
const row = (e, hc) => e.forecast.find(f => f.headcode === hc) || null;
const show = f => f && [f.timeFrom, f.boardStation || null, hms(f.boardDeparture), f.boardKind || null, hms(f.expectedClose), hms(f.expectedCrossing), !!f.closeMin, f.state];

console.log('A. 1N16, 4 Dec: the board');
check('09:05, Darwin says it leaves Ford 09:31: barrier down 09:31:00 - 143 + 78 = 09:29:55, crossing + 123 = 09:31:58 (the real barrier: 09:30:54)',
  show(row(at_('09:05:30'), '1N16')), ['board', 'FORD', '09:31:00', 'forecast', '09:29:55', '09:31:58', false, 'forecast']);
check('09:15, Darwin says 09:30: barrier down 09:28:55', show(row(at_('09:15:30'), '1N16')).slice(4, 6), ['09:28:55', '09:30:58']);

console.log('B. No board: the timetable with the measured crossing point');
check('09:05 with Darwin silent: Ford 09:20:30 + 0.46 x 5 min (to Barnham 09:25:30) = crossing 09:22:48; - lead 123 = barrier down 09:20:45',
  show(row(at_('09:05:30', { board: false }), '1N16')), ['timetable', null, null, null, '09:20:45', '09:22:48', false, 'forecast']);
check('  ...today\'s code (no groups): halfway minus the direction\'s one lead', (f => [hms(f.expectedClose), hms(f.expectedCrossing), 'timeFrom' in f])(row(at_('09:05:30', { board: false, g: null }), '1N16')), ['09:21:07', '09:23:00', false]);

console.log('C. A late train stays listed to its own time');
check('09:22:30, past its booked crossing - 60 s: with the board (09:31) still a forecast', show(row(at_('09:22:30'), '1N16')), ['board', 'FORD', '09:31:00', 'forecast', '09:29:55', '09:31:58', false, 'forecast']);
check('  ...with no board, gone at its timetable time - 60 s (as before)', row(at_('09:22:30', { board: false }), '1N16'), null);

console.log('D. A passed forecast departure moves on with the clock (Darwin quiet: keep the last forecast)');
{
  // Darwin's last word on 1N16 before 09:17 is "leaves Ford 09:31"; the feed then says nothing (as if quiet). A station
  // this close to the crossing (Ford: step + offset + lead = 58 s) drops a train not yet seen before its forecast
  // departure passes (seen-by rule: its own crossing - 60 s); moving on matters for stations further out (Littlehampton,
  // Horsham). So here Ford is made 600 s out: at 09:33 it has not left by Darwin, its departure is "now" (a minimum).
  const g = JSON.parse(JSON.stringify(GROUPS)); g.dirs.down.types.stopping.down.groups.A.timings.board.FORD = 600;
  const e = engine(g); NOW = at('09:33:00'); quiet(() => e.updateScheduleTrains(TT));
  const t = new T.DarwinTable(); for (const j of lines) if (RealDate.parse(j.rx) <= at('09:17:00')) t.apply(j.d, RealDate.parse(j.rx));
  quiet(() => e.updateDarwinBoard(t.answer(['FORD'], 0).stations)); quiet(() => e.timing._recompute());
  check('09:33, last forecast 09:31 (no actual): departure moved on to 09:33:00 -> barrier down 09:33:00 + 600 + 78 = 09:44:18, a minimum',
    show(row(e, '1N16')).slice(0, 7), ['board', 'FORD', '09:31:00', 'forecast', '09:44:18', '09:46:21', true]);
  NOW = at('09:45:00'); quiet(() => e.timing._recompute());
  check('  ...not seen 60 s before its own unmoved crossing (09:31 + 600 + 78 + 123 = 09:44:21): dropped, as an unseen train is', row(e, '1N16'), null);
}
{
  const g = JSON.parse(JSON.stringify(GROUPS)); g.dirs.down.types.stopping.down.groups.A.timings.board.FORD = 600;
  check('once Darwin has its actual (09:30, received 09:31:30), it is used as it is (Ford made 600 s out again): 09:30:00 + 678 = 09:41:18',
    show(row(at_('09:31:40', { g }), '1N16')).slice(0, 7), ['board', 'FORD', '09:30:00', 'actual', '09:41:18', '09:43:21', false]);
}

console.log('E. Darwin\'s times are dated against the booked departure');
check('"00:05" near a booked 23:58 is the next day; "23:50" near a booked 00:10 is the day before; "09:31" near 09:20 the same day',
  [darwinTimeMs('00:05', RealDate.parse('2026-12-04T23:58:00Z')), darwinTimeMs('23:50', RealDate.parse('2026-12-05T00:10:00Z')), darwinTimeMs('09:31', at('09:20:30'))].map(ms => new RealDate(ms).toISOString()),
  ['2026-12-05T00:05:00.000Z', '2026-12-04T23:50:00.000Z', '2026-12-04T09:31:00.000Z']);

console.log('F. Where the board does not apply');
{
  const e = at_('09:05:30');
  check('1C16 last calls at Horsham, where its group (G) has no board step: the timetable (part 5 measures Horsham)', show(row(e, '1C16')).slice(0, 2), ['timetable', null]);
  check('1N17 (eastbound) last calls at Barnham; the board has no row for it here: the timetable', show(row(e, '1N17')).slice(0, 2), ['timetable', null]);
  const plain = at_('09:05:30', { g: null });
  check('a crossing without groups: rows as before (no timeFrom), whatever the board holds', plain.forecast.filter(f => 'timeFrom' in f || 'group' in f).length, 0);
}

console.log('G. Darwin\'s "delayed" with the departure still ahead: a minimum that stays put, not moved on with the clock');
{
  // Real: 5 Dec 16:39:30, 1N41 (Barnham 16:46, "delayed") and 4 more such rows were served as moving with the clock; the
  // page moved them on and the stream put them back every second (ticket 25 part 6, 11 Dec). Here 1N16 at 09:05:30 with
  // its Ford row marked delayed, as Darwin does for an unknown delay.
  const e = engine(); NOW = at('09:05:30'); quiet(() => e.updateScheduleTrains(TT));
  const t = new T.DarwinTable(); for (const j of lines) if (RealDate.parse(j.rx) <= NOW) t.apply(j.d, RealDate.parse(j.rx));
  const st = t.answer(['FORD', 'BRHM', 'ANGMRNG', 'LTLHMPT'], 0).stations;
  for (const r of st.FORD || []) r.delayed = true;
  quiet(() => e.updateDarwinBoard(st)); quiet(() => e.timing._recompute());
  check('the same time (09:31:00 - 143 + 78 = 09:29:55), not moving: no closeMin', show(row(e, '1N16')).slice(0, 7),
    ['board', 'FORD', '09:31:00', 'forecast', '09:29:55', '09:31:58', false]);
  const f = e._forecastTimes(TT.find(x => x.headcode === '1N16'), 'down', NOW);
  check('...still a minimum to the forecast itself (min), but it does not slide', [f.min, f.slides], [true, false]);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
