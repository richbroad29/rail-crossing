'use strict';
// Berth-first, Yapton ticket 29: a train the next area LABELS in is the same train.
//
// Real case, cut unchanged from the national log (test/fixtures/berth-first/labelled-handover-H987-2026-11-20.jsonl.gz),
// replayed through the REAL td-listener into the engine with Yapton's learned routes and 1C02's timetable entry:
//
//   1C02, 20 Nov (Three Bridges - Portsmouth Harbour, via Horsham and Arundel): TB first sees it at 06:01:39, it leaves
//   Horsham 06:19:52 (ZH H853>H855), and at 06:39:25 ZH steps it H985>H987, TB 0985>0987 and BM LABELS it into H987 in
//   the same second: three areas name that berth. It crosses Yapton westbound BH73>BH75 at 06:56:05.
//   Before ticket 29 the routes file left BM:H987 apart from ZH:H987/TB:0987 (the learner's same-berth rule could pair
//   only two names), so BM's label made a NEW train at BM:H987, 17 min before the crossing, and the train ZH and TB had
//   followed from beyond Horsham was not the one the engine timed. With the routes' three-name berths it is one train,
//   on a westbound route from at least 25 min out (design D2).
// usage: node test/berth-labelled-handover.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };

const td = require('../src/td-listener');
const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
const { framesFromLines } = require('../tools/lib/replay-feed');
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');
const def = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.draft.json'), 'utf8'));
const routes = JSON.parse(fs.readFileSync(path.join(cfgDir, 'yapton.routes.json'), 'utf8'));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'berth-labelled-handover-'));
td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`),
  survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
td._setCrossingAreasForTest(routes.areas);
let current = null;
td.on('berth', e => { if (current) quiet(() => current.recordTdEvent(e)); });

const hms = ms => new RealDate(ms).toISOString().slice(11, 19);
const at = s => RealDate.parse(`2026-11-20T${s}Z`);
// The timetable entry as the schedule gives it (data-tt/sched-2026-11-20.json, unchanged but for the fields kept short).
const TT = { uid: 'C82497', headcode: '1C02', direction: 'down', estimatedCrossingMins: 417.25, callsAtStation: true, origin: 'THBDGS', destination: 'PHBR' };

const FIX = path.join(__dirname, 'fixtures', 'berth-first', 'labelled-handover-H987-2026-11-20.jsonl.gz');
const lines = zlib.gunzipSync(fs.readFileSync(FIX)).toString().split('\n').filter(Boolean).slice(1).map(JSON.parse);
const frames = framesFromLines(lines);

console.log('1C02, 20 Nov: labelled into BM:H987 as ZH and TB step it there; crosses westbound 06:56:05');
{
  const from = '05:55:00', fine = '06:38:00', to = '06:57:00';
  NOW = at(from) - 60e3;
  const e = quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(def)), routes));
  quiet(() => e.restoreFromLog([]));
  quiet(() => e.updateScheduleTrains([{ category: 'XX', operator: 'SN', trainType: 'passenger', source: 'schedule', stp: 'P',
    legIndex: 0, legCount: 1, runsAsRequired: false, daysPattern: '1111100', ...TT }]));
  current = e;
  const seen = [];                      // [t, id, state, berth] for the tracked train labelled 1C02, westbound
  const bornAtH987 = new Set();
  let last = NOW, i = 0;
  try {
    for (let t = at(from); t <= at(to); t += 1000) {
      if (t < at(fine) && (t - at(from)) % 15e3) continue;          // the lead-in at 15 s steps
      while (last + 30e3 <= t) { last += 30e3; NOW = last; for (const a of routes.areas) quiet(() => e.recordTdHeartbeat({ area: a, ts: new RealDate(last).toISOString(), event: 'CT' })); }
      NOW = t;
      while (i < frames.length && frames[i].ms <= t) quiet(() => td._processMessageForTest(frames[i++].body));
      quiet(() => e._recompute());
      for (const v of e.view || []) {
        if (v.label !== '1C02' && !(v.headcodes || []).includes('1C02')) continue;
        if (v.entry && v.entry.born && v.entry.born.key === 'BM:H987' && v.entry.born.t >= at('06:39:00')) bornAtH987.add(v.id);
        if (v.dir === 'down') seen.push([t, v.id, v.state, v.berth]);
      }
    }
  } finally { current = null; }
  const crossed = seen.find(([, , s]) => s === 'crossed');
  const id = crossed && crossed[1];
  const firstOnRoute = seen.find(([, x]) => x === id);
  check('the train that crosses westbound is the one tracked before BM labels it (06:39:25)', !!firstOnRoute && firstOnRoute[0] < at('06:39:25'), true);
  check('...on a westbound route at least 25 min before it crosses (06:31:05)', !!firstOnRoute && firstOnRoute[0] <= at('06:31:05'),
    true);
  if (firstOnRoute) console.log(`        first westbound at ${hms(firstOnRoute[0])} in ${firstOnRoute[3]} (${firstOnRoute[2]})`);
  check('...and BM\'s label at H987 makes no train of its own', [...bornAtH987], []);
  check('...one tracked train throughout, from its first westbound sighting to the crossing', [...new Set(seen.filter(([t]) => t >= firstOnRoute[0]).map(([, x]) => x))], [id]);
}

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
