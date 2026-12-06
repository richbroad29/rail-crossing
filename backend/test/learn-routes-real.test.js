'use strict';

// tools/learn-routes.js over REAL messages, cut unchanged from the national log into test/fixtures/berth-first/.
//
// Yapton ticket 29 (20 Nov, BM + LA + ZH + TB, 05:00-13:00): every train BM labels (interposes) at H987, the berth
// before Arundel, in the same second as ZH steps it H985>H987 and TB 0985>0987 (1C02: 06:39:25). Three areas name that
// berth (and the next, H989; and A001/AR01, A003/AR03 ...). The same-berth rule used to demand ONE clear favourite
// over all areas, which a berth with three names never has (BM:H987: TB:0987 80.5 votes, ZH:H987 78.5), so BM:H987
// stayed apart, BM's label started a new train there, and every westbound Arun Valley train was learned as starting
// at BM:H987, ~10 min out, though ZH and TB see it from Horsham, ~35 min out (141 of 141 runs, 19-21 Nov).

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { learn, loadSpec, trackPass, aimReport } = require('../tools/learn-routes');
const { catalogue } = require('../tools/lib/td-sources');
const { countSameSteps, chooseSameBerths } = require('../tools/lib/route-tracker');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}

const FIX = path.join(__dirname, 'fixtures', 'berth-first', 'labelled-handover-H987-2026-11-20.jsonl.gz');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'learn-routes-real-'));
const dirs = { tdAllDir: path.join(tmp, 'td-all'), sclassDir: path.join(tmp, 'sclass'), tdDir: path.join(tmp, 'td') };
const configDir = path.join(tmp, 'crossings');
for (const d of [...Object.values(dirs), configDir]) fs.mkdirSync(d);
// The fixture's first line is a note, not a message.
const lines = zlib.gunzipSync(fs.readFileSync(FIX)).toString().split('\n').filter(Boolean).slice(1);
fs.writeFileSync(path.join(dirs.tdAllDir, 'td-all-2026-11-20.jsonl'), lines.join('\n') + '\n');
fs.copyFileSync(path.join(__dirname, '..', 'config', 'crossings', 'yapton.seed.json'), path.join(configDir, 'yapton.seed.json'));

(async () => {
  console.log('learn-routes over real messages: a train the next area labels in (Yapton ticket 29, 20 Nov)');
  const spec = loadSpec('yapton', configDir);
  const cat = catalogue(dirs);
  const areas = ['BM', 'LA', 'ZH', 'TB'];

  // 1. The berths three areas name are one berth.
  const { readDay } = require('../tools/lib/td-sources');
  const day = await readDay(cat, '2026-11-20', areas, { foreign: false });
  const same = chooseSameBerths(countSameSteps(day.events));
  const groupOf = k => (same.find(x => x.berths.includes(k)) || { berths: [] }).berths;
  check('BM:H987, TB:0987 and ZH:H987 are one berth (three names)', groupOf('BM:H987'), ['BM:H987', 'TB:0987', 'ZH:H987']);
  check('...and so are BM:H989, TB:0989 and ZH:H989', groupOf('BM:H989'), ['BM:H989', 'TB:0989', 'ZH:H989']);
  check('no group holds two berths of one area', same.filter(x => new Set(x.berths.map(b => b.slice(0, 2))).size !== x.berths.length).length, 0);

  // 2. 1C02 is one train from Horsham's area to the crossing: left Horsham 06:19:52 (ZH H853>H855), BM's label at H987
  //    06:39:25, crossed BH73>BH75 06:56:05; first seen by TB at 06:01:39 (the fixture starts 45 min before the label).
  const p = await trackPass(spec, cat, ['2026-11-20'], areas, same.map(x => x.berths));
  const r = p.runs.find(x => x.dir === 'down' && x.descr === '1C02');
  const first = r && r.seg[0];
  check('1C02 crosses westbound once', p.runs.filter(x => x.dir === 'down' && x.descr === '1C02').length, 1);
  // Berths ZH and TB both name are filed under one of the two (TB:0281 for 1C02, first seen 06:01:39 beyond Horsham).
  check('...its walk-back starts on the Horsham side (ZH or TB), not at BM:H987', first && ['ZH', 'TB'].includes(first[0].slice(0, 2)), true);
  check('...at least 25 min before the crossing (design D2)', first && (r.t - first[1]) / 60000 >= 25, true);
  check('...through BM:H987 as one train (no new train where BM labels it)', r && r.seg.some(s => s[0] === 'BM:H987'), true);

  // 3. The whole learner: areas found, the berth joined, the westbound route starts in ZH and reaches 25 min.
  const quiet = process.stderr.write; process.stderr.write = () => true;
  let out;
  try { out = await learn({ id: 'yapton', from: '2026-11-20', to: '2026-11-20', configDir, dirs, cifFile: null }); }
  finally { process.stderr.write = quiet; }
  check('the learner reads ZH and TB (found from the hand-overs at H987)', ['ZH', 'TB'].every(a => out.areas.includes(a)), true);
  check('...and lists BM:H987 with both other names', (out.sameBerths.list.find(([k]) => k === 'BM:H987') || [])[1], ['TB:0987', 'ZH:H987']);
  const dn = out.directions.down.routes;
  const viaH987 = dn.filter(rt => rt.berths.includes('BM:H987'));
  check('every westbound route through BM:H987 starts outside BM', viaH987.length > 0 && viaH987.every(rt => !rt.berths[0].startsWith('BM:')), true);
  const n = viaH987.reduce((a, rt) => a + rt.trains, 0), n25 = viaH987.reduce((a, rt) => a + rt.trains * rt.horizonMins.atLeast25pct / 100, 0);
  check('...and most of their trains are seen at least 25 min out', n > 0 && n25 / n >= 0.9, true);

  // 4. Every learn reports the 25-minute aim and flags a hand-over it does not join.
  const a = out.aim25;
  check('the report measures the 25-minute aim on the days every area was read', [a.target, a.days.allAreasRead], [25, 1]);
  check('...westbound: every train meets it', [a.down.trains > 0, a.down.meets.pct], [true, 100]);
  check('...and no hand-over is left unjoined', a.flags.handedOverUnjoined, []);
  check('...no area read on fewer days than BM', a.flags.areasReadFewerDays, []);
  // Without the same-berth groups (as before the fix) the flag finds the hand-over at H987.
  const p0 = await trackPass(spec, cat, ['2026-11-20'], areas, []);
  const quiet2 = process.stderr.write; process.stderr.write = () => true;
  let f0; try { f0 = aimReport(spec, p0, ['2026-11-20']).flags.handedOverUnjoined; } finally { process.stderr.write = quiet2; }
  const at987 = f0.find(h => h.dir === 'down' && h.startsAt === 'BM:H987');
  check('unjoined, the flag names the hand-over into BM:H987 from the Horsham side, for every train', at987 && [['ZH', 'TB'].includes(at987.seenIn.slice(0, 2)), at987.trains, at987.ofStartingThere], [true, 23, 23]);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e.stack || e.message); process.exit(1); });
