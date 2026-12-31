'use strict';
// Newhaven Town, 24 Dec 2026: two fixes of the shared engine, each on only where a definition names it (engineFixes).
//
//   comingBack   The single line to Seaford (X7:1588) is where trains go AND where trains back start. 2C16, 24 Nov: crosses towards
//               Seaford 09:40:58, into 1588 at 09:44:28, is given its return number 2C21 there at 09:45:37, moves off 09:54:32 and
//               crosses back 10:01:14. It is not on its way back as 2C16; it is as 2C21, standing there, 9 min before it moves.
//               (Before: the learned up routes began on the line out, so every such train was listed coming back 4 min after it
//               crossed, 36 a day; with the routes right and no fix, 2C21 was not seen until it moved.)
//               3S94, rail cleaning, keeps its number: the timetable has its way back, so it is on it from 1588 (18:05:11), not
//               from when it moves off (18:11:56). Found on 13 days: with new numbers only, it was listed up to 7 min late, daily.
//   oneListing  The timetable holds one train several times over (Wednesday 25 Nov: 6O93 twice, 6M26 four times). It is listed once,
//               and not again once it is under way or has crossed.
// usage: node test/coming-back.test.js
const fs = require('fs'), os = require('os'), path = require('path');
const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
const td = require('../src/td-listener');
const { Cancellations } = require('../src/cancellations');
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { framesFromLines } = require('../tools/lib/replay-feed');
const FIX = path.join(__dirname, 'fixtures', 'berth-first'), read = f => fs.readFileSync(path.join(FIX, f), 'utf8');
const def = JSON.parse(read('newhaven-town-def-2026-12-24.json')), routes = require('../config/crossings/newhaven-town.routes.json');
const TT = JSON.parse(read('coming-back-one-listing-timetable.json')).days;
const BOTH = ['aheadGone', 'bookedMade', 'comingBack', 'oneListing'], WITHOUT = f => BOTH.filter(x => x !== f);

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coming-back-'));
td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`), survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
td._setCrossingAreasForTest(routes.areas);
let current = null;
td.on('berth', ev => { if (current) quiet(() => current.recordTdEvent(ev)); });
const hms = t => new RealDate(t).toISOString().slice(11, 19);

// One day from `from` to `to`, the page read every 5 s. `file`: the messages, or null (nothing on the berths).
function replay({ day, file, entries, from, to, fixes, cancelled = [] }, look) {
  const at = s => RealDate.parse(`${day}T${s}Z`), lines = file ? read(file).split('\n').filter(Boolean).slice(1).map(l => JSON.parse(l)) : [];
  const frames = framesFromLines(lines);
  NOW = at(from) - 60e3;
  const e = quiet(() => new BerthFirstEngine('newhaven-town', { ...JSON.parse(JSON.stringify(def)), engineFixes: fixes }, routes));
  quiet(() => e.restoreFromLog([]));
  quiet(() => e.updateScheduleTrains(JSON.parse(JSON.stringify(entries))));
  if (cancelled.length) { e.cancellations = new Cancellations();   // whole journeys, cancelled before the first look
    for (const uid of cancelled) { e.cancellations.apply({ t: 'named', id: `ID${uid}`, uid, day, dep: 0 }, NOW); e.cancellations.apply({ t: 'cancelled', id: `ID${uid}`, at: 0 }, NOW); } }
  current = e;
  let i = 0, last = NOW - 30e3;
  for (let t = at(from); t <= at(to); t += 1000) {
    while (last + 30e3 <= t) { last += 30e3; NOW = last; for (const a of routes.areas) quiet(() => e.recordTdHeartbeat({ area: a, ts: new RealDate(last).toISOString(), event: 'CT' })); }
    NOW = t;
    while (i < frames.length && frames[i].ms <= t) quiet(() => td._processMessageForTest(frames[i++].body));
    if (t % 5000) continue;
    quiet(() => e._recompute());
    const api = quiet(() => e.getApiState(20));
    look(t, [...(api.upcomingClosures || []).flatMap(c => c.trains.map(x => ({ hc: x.headcode, dir: x.direction, uid: x.uid, row: 'closure' }))),
      ...((api.berthFirst && api.berthFirst.forecast) || []).map(f => ({ hc: f.headcode, dir: f.direction, uid: f.uid, row: 'around' }))]);
  }
  current = null;
}

console.log('comingBack: 2C16 to Seaford comes back as 2C21');
{
  const run = fixes => {
    const back = [], seen = []; let crossedBack = null;
    replay({ day: '2026-11-24', file: 'coming-back-2C16-2C21-2026-11-24.jsonl', entries: TT['2026-11-24'].filter(e => e.headcode !== '3S94'), from: '09:00:00', to: '10:04:00', fixes }, (t, rows) => {
      if (rows.some(r => r.hc === '2C16' && r.dir === 'up')) back.push(hms(t));
      if (rows.some(r => r.hc === '2C21' && r.dir === 'up' && r.row === 'closure')) seen.push(hms(t));
    });
    return { back, first: seen[0], last: seen[seen.length - 1], gaps: seen.filter((s, i) => i && RealDate.parse(`2026-11-24T${s}Z`) - RealDate.parse(`2026-11-24T${seen[i - 1]}Z`) > 5000).length };
  };
  const on = run(BOTH), off = run(WITHOUT('comingBack'));
  check('2C16 is never listed as coming back', on.back, []);
  check('2C21 is listed from its new number (09:45:37), standing there, without a gap', [on.first, on.gaps], ['09:45:40', 0]);
  check('...until its barrier is up after it crosses back (10:01:14)', on.last > '10:01:14' && on.last < '10:02:30', true);
  check('without the fix it is not listed until it moves off (09:54:32)', off.first, '09:54:35');
}

console.log('comingBack: 3S94 to Seaford and back under one number');
{
  const first = (fixes, entries) => {
    let up = null;
    replay({ day: '2026-11-24', file: 'coming-back-3S94-2026-11-24.jsonl', entries, from: '17:30:00', to: '18:19:00', fixes }, (t, rows) => {
      if (!up && hms(t) > '17:54:30' && rows.some(r => r.hc === '3S94' && r.dir === 'up' && r.row === 'closure')) up = hms(t);
    });
    return up;
  };
  const own = TT['2026-11-24'].filter(e => e.headcode === '3S94');
  check('it is booked out and back in one run', [own.length, new Set(own.map(e => e.uid)).size, own.map(e => e.direction).sort()], [2, 1, ['down', 'up']]);
  check('listed coming back from the single line (1588, 18:05:11)', first(BOTH, own), '18:05:15');
  check('without the fix, only once it moves off (18:11:56)', first(WITHOUT('comingBack'), own), '18:12:00');
  check('not booked back: only once it moves off', first(BOTH, own.filter(e => e.direction === 'down')), '18:12:00');
}

console.log('oneListing: Wednesday\'s 6O93 (two entries) and 6M26 (four)');
{
  const count = fixes => {
    const most = { '6O93': 0, '6M26': 0 }, least = { '6O93': 9, '6M26': 9 };
    replay({ day: '2026-11-25', file: null, entries: TT['2026-11-25'], from: '09:30:00', to: '10:20:00', fixes }, (t, rows) => {
      for (const h of Object.keys(most)) { const n = rows.filter(r => r.hc === h).length; most[h] = Math.max(most[h], n); least[h] = Math.min(least[h], n); }
    });
    return [most, least];
  };
  check('each is on the list once, all the time', count(BOTH), [{ '6O93': 1, '6M26': 1 }, { '6O93': 1, '6M26': 1 }]);
  check('without the fix: 6O93 twice, 6M26 four times', count(WITHOUT('oneListing'))[0], { '6O93': 2, '6M26': 4 });
  // One of the copies cancelled on the day (src/cancellations.js): the other is on the list, whichever it is. A cancelled copy
  // must not count as the better one of the two, or the train that runs is hidden.
  const uids = h => [...new Set(TT['2026-11-25'].filter(e => e.headcode === h).map(e => e.uid))].sort();
  const listed = (h, cancelled) => { const seen = new Set(); let least = 9;
    replay({ day: '2026-11-25', file: null, entries: TT['2026-11-25'], from: '09:30:00', to: '09:40:00', fixes: BOTH, cancelled }, (t, rows) => { const x = rows.filter(q => q.hc === h); least = Math.min(least, x.length); x.forEach(q => seen.add(q.uid)); });
    return [least, seen.size, [...seen].some(u => cancelled.includes(u))]; };
  for (const h of ['6O93', '6M26']) {
    check(`${h}: any one copy cancelled, another is listed, once, all the time`, uids(h).map(u => listed(h, [u])), uids(h).map(() => [1, 1, false]));
    check(`${h}: every copy cancelled, none is`, listed(h, uids(h)), [0, 0, false]);
  }
  // The real run of 24 Nov (crosses 11:27:52) with Wednesday's two entries.
  const after = fixes => {
    let most = 0, later = 0;
    replay({ day: '2026-11-24', file: 'one-listing-6O93-2026-11-24.jsonl', entries: TT['2026-11-25'].filter(e => e.headcode === '6O93'), from: '10:30:00', to: '11:45:00', fixes }, (t, rows) => {
      const n = rows.filter(r => r.hc === '6O93').length; most = Math.max(most, n); if (hms(t) > '11:29:30') later = Math.max(later, n);
    });
    return [most, later];
  };
  check('under way it is on the list once, and not at all once it has crossed', after(BOTH), [1, 0]);
}

console.log('\nOff everywhere else');
{
  const { loadCrossings, definitionProblems } = require('../src/crossing-definitions');
  const live = quiet(() => loadCrossings());
  check('no other crossing has either fix', Object.keys(live).filter(id => id !== 'newhaven-town' && (live[id].engineFixes || []).some(f => ['comingBack', 'oneListing'].includes(f))), []);
  check('both names are accepted', definitionProblems({ ...live.polegate, engineFixes: ['comingBack', 'oneListing'] }).filter(p => /engineFixes/.test(p)), []);
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
