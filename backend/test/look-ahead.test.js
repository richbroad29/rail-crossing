'use strict';
// A crossing works its trains out only as far ahead as the rows a page is sent (Rich, 30 Dec 2026; src/berth-first/look-ahead.js).
// The page must not be able to tell: whatever a page is sent (six closures, six forecast rows: push.js STREAM_LIMIT) is what
// the whole day gives, and "Show more" gives the whole day. Each engine here is run beside its twin without the switch.
//
// Real records: the timetables of the three crossings live that day's trains on 24 Nov 2026, as the app published them, and
// forty minutes of the national log for Portslade's area that morning.
// (The full proof is whole recorded days, every event compared: ~/rc-data/capacity/lighter-2026-12-30/look.js on Rich's Mac.)
// usage: node test/look-ahead.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const RealDate = Date; let NOW = RealDate.parse('2026-11-24T04:00:00Z');
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };

const td = require('../src/td-listener');
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { ROWS } = require('../src/berth-first/look-ahead');
const { STREAM_LIMIT } = require('../src/push');
const FIX = path.join(__dirname, 'fixtures', 'berth-first');
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const unzip = f => zlib.gunzipSync(fs.readFileSync(path.join(FIX, f))).toString('utf8');
const timetables = JSON.parse(unzip('look-ahead-timetables-2026-11-24.json.gz'));
const read = f => JSON.parse(fs.readFileSync(path.join(cfgDir, f), 'utf8'));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const at = hms => RealDate.parse(`2026-11-24T${hms}Z`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'look-ahead-'));
td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`),
  survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });

// The crossing with the switch and its twin without it, the same in everything else.
function pair(id) {
  const def = read(`${id}.json`), routes = read(`${id}.routes.json`);
  const make = on => {
    const d = JSON.parse(JSON.stringify(def));
    d.engineFixes = (d.engineFixes || []).filter(f => f !== 'lookAhead').concat(on ? ['lookAhead'] : []);
    const e = quiet(() => new BerthFirstEngine(id, d, JSON.parse(JSON.stringify(routes))));
    quiet(() => e.restoreFromLog([]));
    quiet(() => e.updateScheduleTrains(JSON.parse(JSON.stringify(timetables[id].trains)), timetables[id].days));
    return e;
  };
  return { near: make(true), whole: make(false), areas: routes.areas };
}
// What a page is sent, and the one thing it asks of the totals: are there more rows than the three it opens with? Not
// compared: since when a closure held BEHIND THE TRAIN AHEAD has been held, which no page shows (it gives the soonest time
// that train lets it down: shared/closure-card.js). A train worked out from 04:00 is "held" from 04:00, one from an hour ahead later.
const shown = c => { if (!c || !c.closeBehind) return c; const { closePendingSince, ...rest } = c; return rest; };
const page = (e, limit = STREAM_LIMIT) => {
  const { closureCount, lastRefresh, computedAt, ...s } = quiet(() => e.getApiState(limit)), { forecastCount, ...bf } = s.berthFirst || {};
  return JSON.stringify({ ...s, upcomingClosures: s.upcomingClosures.map(shown), currentClosure: shown(s.currentClosure), nextClosure: shown(s.nextClosure), berthFirst: bf, more: closureCount + (forecastCount || 0) > 3 });
};
// Every area's heartbeat, each 30 s up to `until`, as the feed sends them (a silent area makes the page "unavailable").
const beatTo = (engines, areas, until) => {
  for (; NOW < until; NOW = Math.min(until, NOW + 30e3))
    for (const area of areas) for (const e of engines) quiet(() => e.recordTdHeartbeat({ area, ts: new RealDate(NOW).toISOString(), event: 'CT' }));
};

check('it fills exactly the rows a page is sent', ROWS, STREAM_LIMIT);

console.log('\nA. A whole day by the timetable, every ten minutes and into the night: the same page, far fewer trains');
for (const id of ['portslade', 'polegate', 'yapton']) {
  NOW = at('04:00:00');
  const { near, whole, areas } = pair(id);
  let looks = 0, differ = 0, left = 0, listed = 0, first = null, most = 0;
  for (let t = at('04:02:00'); t <= at('23:59:00') + 3 * 3600e3; t += 600e3) {
    beatTo([near, whole], areas, t);
    for (const e of [near, whole]) quiet(() => e._recompute());
    looks++;
    const a = page(near), b = page(whole);
    if (a !== b) { differ++; first = first || new RealDate(NOW).toISOString().slice(11, 16); }
    const s = JSON.parse(b); listed += s.upcomingClosures.length + ((s.berthFirst && s.berthFirst.forecast) || []).length;
    left += near.timing.ahead.leftOut; most = Math.max(most, near.timing.ahead.leftOut);
  }
  check(`${id}: ${looks} looks, the same page at each`, [differ, first], [0, null]);
  check(`${id}: ...and they were not empty pages, nor the whole day worked out`, [listed > looks * 3, left > looks * 20, most > 100], [true, true, true]);
}

console.log('\nB. Portslade, 07:30 to 08:09 with the trains running: the same page after every message');
{
  NOW = at('07:28:00');
  const { near, whole, areas } = pair('portslade');
  const both = [near, whole], others = areas.filter(a => a !== 'LA');
  beatTo(both, areas, at('07:29:59'));
  td._setCrossingAreasForTest(areas);
  for (const ch of ['sighting', 'berth']) td.on(ch, ev => both.forEach(e => quiet(() => e.recordTdEvent(ev))));
  td.on('heartbeat', h => both.forEach(e => quiet(() => e.recordTdHeartbeat(h))));
  let looks = 0, differ = 0, first = null, seen = 0;
  for (const l of unzip('look-ahead-la-2026-11-24.jsonl.gz').split('\n').filter(Boolean)) {
    const { rx, type, ...m } = JSON.parse(l);
    beatTo(both, others, RealDate.parse(rx));
    quiet(() => td._processMessageForTest(JSON.stringify([{ [type]: m }])));
    both.forEach(e => quiet(() => e._recompute()));
    looks++;
    const b = page(whole);
    if (page(near) !== b) { differ++; first = first || rx; }
    if (/"tdSeen":true/.test(b)) seen++;
  }
  check(`${looks} messages, the same page after each`, [differ, first], [0, null]);
  check('...with trains the signalling had seen on it nearly all the time', seen > looks * 0.8, true);

  console.log('\nC. "Show more": the whole day, at once, for as long as somebody asks');
  check('nobody asking: trains left out', near.timing.ahead.leftOut > 100, true);
  const more = page(near, STREAM_LIMIT + 3);
  check('nine rows asked for: the nine the whole day gives', more, page(whole, STREAM_LIMIT + 3));
  check('...from the whole day', near.timing.ahead.leftOut, 0);
  beatTo(both, areas, NOW + 10e3); both.forEach(e => quiet(() => e._recompute()));
  check('ten seconds on (the page asks every ten): still the whole day', [near.timing.ahead.leftOut, page(near, 200) === page(whole, 200)], [0, true]);
  beatTo(both, areas, NOW + 16e3); both.forEach(e => quiet(() => e._recompute()));
  check('sixteen seconds after the last asking: only what the page needs again', near.timing.ahead.leftOut > 100, true);
  check('...and the page the same', page(near), page(whole));
}

console.log('\nD. Only where a crossing names it');
{
  const { whole } = pair('yapton');
  check('without the switch the whole day is worked out, as ever', whole.timing.ahead, null);
  const { definitionProblems, loadCrossings } = require('../src/crossing-definitions'), live = loadCrossings();
  check('Portslade, Yapton and Polegate name it (Rich, 30 Dec 2026)', ['portslade', 'yapton', 'polegate'].map(id => (live[id].engineFixes || []).includes('lookAhead')), [true, true, true]);
  check('...and it is a switch the definitions know', definitionProblems(live.portslade).filter(p => /engineFixes/.test(p)), []);
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
