'use strict';
// Real trains Yapton sees more than once (engine fix inOrder, src/berth-first/own-order.js), each with and without the fix:
// every message for the train from its first sighting, its own timetable, short notices and past runs; the closures as the
// page is given them, every 10 s. The real barrier is not in these cases, so closures come from the trains alone.
// usage: node test/own-order-real.test.js
const fs = require('fs'), os = require('os'), path = require('path');
const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const mute = () => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; return () => { console.warn = w; console.log = l; }; };
const { parseScheduleFile } = require('../src/schedule-parser');
const { berthFirstTimetables } = require('../src/timetable-publish');
const { VstpStore } = require('../src/vstp');
const { parseLondonWallClock, shiftDateStamp } = require('../src/time-utils');
const td = require('../src/td-listener');
const { Cancellations } = require('../src/cancellations');
const { BerthFirstEngine } = require('../src/berth-first/engine');
const { framesFromLines } = require('../tools/lib/replay-feed');
const FIX = path.join(__dirname, 'fixtures', 'berth-first'), has = f => fs.existsSync(path.join(FIX, f));
const lines = (f, skip = 1) => fs.readFileSync(path.join(FIX, f), 'utf8').split('\n').filter(Boolean).slice(skip).map(l => JSON.parse(l));
const def = require('../config/crossings/yapton.json'), routes = require('../config/crossings/yapton.routes.json');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'own-order-'));
td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`), survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
td._setCrossingAreasForTest(routes.areas);
let current = null; td.on('berth', ev => { if (current) current.recordTdEvent(ev); });
const hm = t => new RealDate(t).toISOString().slice(8, 16).replace('T', ' ');

// { crossed: [[dir, 'DD HH:MM']], spells: [{ dir, from, to, timed ms until it crossed, came }], expected(dir, at) }
// `each(engine, t)`: called at every look, before the list is worked out.
async function run(hc, days, fixes, each = () => {}) {
  const un = mute();
  try {
    const T0 = d => parseLondonWallClock(`${d}T00:00:00`).getTime();
    NOW = T0(days[0]) + 4 * 3600e3;
    const parsed = {}; for (const d of days) { NOW = T0(d) + 4 * 3600e3; parsed[d] = await parseScheduleFile(path.join(FIX, `cif-in-order-${hc}-${d}.json`), { yapton: def }); }
    const notices = has(`vstp-in-order-${hc}-${days[0]}.jsonl`) ? lines(`vstp-in-order-${hc}-${days[0]}.jsonl`, 0).map(r => ({ ms: RealDate.parse(r.rx), msg: r.msg })) : [];
    const frames = framesFromLines(lines(`td-in-order-${hc}-${days[0]}.jsonl`)), vstp = new VstpStore();
    const start = Math.floor(frames[0].ms / 10e3) * 10e3 - 60e3, end = frames[frames.length - 1].ms + 40 * 60e3;
    NOW = start;
    const e = new BerthFirstEngine('yapton', { ...JSON.parse(JSON.stringify(def)), engineFixes: fixes }, routes);
    const runs = []; e.runLog = r => runs.push([r.dir, r.berths[0][2], r.berths.length, r.crossedAs, r.linked, r.off]);
    e.restoreFromLog([]); e.loadRunHistory(lines(`runs-in-order-${hc}.jsonl`));
    let base = null, loads = days.map(d => ({ ms: Math.max(T0(d) + (4 * 60 + 2) * 60e3, 0), d })), i = 0, n = 0;
    const publish = () => { const y = berthFirstTimetables(base, vstp.list(), { yapton: def }).byCrossing.yapton; e.updateScheduleTrains(y.trains, y.days); };
    base = parsed[days[0]]; publish(); loads.shift();
    current = e;
    const crossed = [], spells = [], rows = [], note = e.timing._noteCrossingMade;
    e.timing._noteCrossingMade = function (h, d, ms) { if (h === hc && !crossed.some(c => c.dir === d && Math.abs(c.ms - ms) < 120e3)) crossed.push({ dir: d, ms }); return note.apply(this, arguments); };
    const open = {};
    for (let t = start; t <= end; t += 10e3) {
      NOW = t; for (const a of routes.areas) e.recordTdHeartbeat({ area: a, ts: new RealDate(t).toISOString(), event: 'CT' });
      while (n < notices.length && notices[n].ms <= t) { if (vstp.add(notices[n++].msg)) publish(); }
      if (loads.length && loads[0].ms <= t) { const l = loads.shift(); base = parsed[l.d]; vstp.prune(l.d); publish(); }
      while (i < frames.length && frames[i].ms <= t) { NOW = frames[i].ms; td._processMessageForTest(frames[i++].body); }
      NOW = t; each(e, t); e._recompute();
      const page = e.getApiState(20), on = {};
      for (const c of page.upcomingClosures || []) for (const x of c.trains) if (x.headcode === hc) on[x.direction] = (on[x.direction] || 0) + 1;
      for (const d of ['up', 'down']) {
        const s = open[d], gone = crossed.some(c => c.dir === d && s && c.ms >= s.from);
        if (on[d] && !(s && gone)) { if (s) { s.to = t; s.most = Math.max(s.most, on[d]); } else spells.push(open[d] = { dir: d, from: t, to: t, most: on[d] }); }
        else if (!on[d]) delete open[d];
      }
      if (t % 60e3 === 0) for (const f of (page.berthFirst && page.berthFirst.forecast) || []) if (f.headcode === hc) rows.push({ t, dir: f.direction, at: RealDate.parse(f.expectedCrossing) });
    }
    e.flushRuns(end, true); current = null;
    for (const s of spells) { const c = crossed.find(x => x.dir === s.dir && x.ms >= s.from - 10e3 && x.ms <= s.to + 60e3); s.came = !!c; s.mins = Math.round(((c ? c.ms : s.to) - s.from) / 60e3); }
    return { crossed: crossed.map(c => [c.dir, hm(c.ms)]), spells, rows, runs };
  } finally { un(); }
}
const ms = w => RealDate.parse(`2026-${w.slice(0, 2) === '01' ? '12' : '11'}-${w.slice(0, 2)}T${w.slice(3)}:00Z`);
// counted down to after it had crossed, and it did not come that way in the next 90 min: [[dir, from, minutes]]
const never = r => r.spells.filter(s => s.mins >= 1 && r.crossed.some(c => ms(c[1]) < s.from - 60e3 && ms(c[1]) > s.from - 12 * 3600e3) &&
  !r.crossed.some(c => c[0] === s.dir && ms(c[1]) >= s.from - 60e3 && ms(c[1]) <= s.from + 90 * 60e3)).map(s => [s.dir, hm(s.from), s.mins]);
// each real crossing: how many of its last 90 min it was on the page
const warned = r => r.crossed.map(([d, w]) => [d, w, Math.round(r.spells.filter(s => s.dir === d).reduce((n, s) => n + Math.max(0, Math.min(s.to, ms(w)) - Math.max(s.from, ms(w) - 90 * 60e3)), 0) / 60e3)]);
const most = r => Math.max(...r.spells.map(s => s.most));
module.exports = { run, never, warned, hm };

if (require.main === module) (async () => {
  const evidence = {};
  const two = async (hc, days) => { const r = [await run(hc, days, []), await run(hc, days, ['inOrder'])]; evidence[hc] = r.map(x => x.runs); return r; };
  const kept = (a, b) => warned(b).every((w, i) => w[2] >= warned(a)[i][2] - 1);   // to the minute
  // 3S93, rail cleaning, 1 Dec: down 12:18 (booked 13:32), up 12:46, then in and out of Barnham.
  let [a, b] = await two('3S93', ['2026-12-01']);
  check('3S93: without the fix, counted down twice more after its last crossing', never(a), [['down', '01 12:51', 15], ['down', '01 13:37', 3]]);
  check('...with it, never', never(b), []);
  check('...and all four real crossings are listed for as long as before', [b.crossed.length, kept(a, b)], [4, true]);
  const up = r => r.rows.filter(x => x.dir === 'up' && x.t > ms('01 12:19') && x.t < ms('01 12:30') && x.at < ms('01 23:59')).map(x => Math.round((x.at - ms('01 12:46')) / 60e3));
  check('...its way back at 12:46: expected 77 min late without the fix, within 5 with it', [[...new Set(up(a))], Math.max(...up(b)) <= 5], [[77], true]);
  // 2Q53, 26 Nov: over Yapton six times in 2 h 15.
  [a, b] = await two('2Q53', ['2026-11-26']);
  check('2Q53: six real crossings, all listed for as long as before', [b.crossed.length, kept(a, b)], [6, true]);
  check('...and never two closures at once for one train, as without the fix', [most(a), most(b)], [2, 1]);
  // 3S97, the night of 21 Nov: two timetables for one train.
  [a, b] = await two('3S97', ['2026-11-21', '2026-11-22']);
  check('3S97: the third and fourth crossings of the night are still listed', [b.crossed.slice(2, 4), kept(a, b)], [[['down', '21 23:42'], ['up', '21 23:53']], true]);
  check('...counted down again after midnight without the fix, not with it', [never(a).filter(s => s[1] < '22 06').length, never(b).filter(s => s[1] < '22 06').length], [2, 0]);
  check("...on the 22nd it was booked back at 18:55, headed that way and did not come: that countdown is its timetable's and stays", never(b).map(s => s[1]), ['22 18:27', '22 18:47']);
  // 1S70: a different train with the same number the next morning.
  [a, b] = await two('1S70', ['2026-11-21', '2026-11-22']);
  check("1S70: the next morning's train is another one, listed exactly as before", [b.crossed, JSON.stringify(a.spells) === JSON.stringify(b.spells)], [[['down', '21 22:59'], ['down', '22 08:17']], true]);
  // The rest of a run cancelled on the day, and it runs all the same (src/cancellations.js; live-crossings ticket 16): its next
  // crossing is still one it may make, so each countdown is there as if it had not been cancelled; only the rows for it go.
  for (const [hc, day, n] of [['3S93', '2026-12-01', 1], ['2Q53', '2026-11-26', 2]]) {
    const as = await run(hc, [day], ['inOrder']); let legs = null;
    const c = await run(hc, [day], ['inOrder'], (e, t) => {
      e.cancellations = e.cancellations || new Cancellations();
      if (legs || t < ms(as.crossed[n - 1][1]) + 60e3) return;      // after its n-th crossing, from just past its n-th on the list
      legs = e.scheduleTrains.filter(x => x.headcode === hc && x.serviceDate === day).sort((x, y) => x.estimatedCrossingMins - y.estimatedCrossingMins);
      e.cancellations.apply({ t: 'named', id: 'X', uid: legs[0].uid, day, dep: 0 }, t);
      e.cancellations.apply({ t: 'cancelled', id: 'X', at: legs[n - 1].estimatedCrossingMins - legs[n - 1].originMins + 1 }, t);
      legs = legs.map(x => e.cancellations.covers(x));
    });
    check(`${hc}, the rest of its journey cancelled after crossing ${n}: only what comes after is`, legs, legs.map((x, i) => i >= n));
    check('...every countdown as if it had not been, and fewer rows expected', [JSON.stringify(c.spells) === JSON.stringify(as.spells), c.rows.length < as.rows.length], [true, true]);
  }
  // What each run says about OTHER trains (unlinked.js, type share) is the same with the fix as without: 2Y43, 28 Nov.
  for (const [hc, [x, y]] of Object.entries(evidence)) check(`${hc}: its runs are the same evidence for other trains, with the fix or without (${x.length})`, y, x);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
