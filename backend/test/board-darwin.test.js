'use strict';
// Board steps from Darwin's actual departure (Yapton ticket 25, part 5).
// A. tools/logic-data.js joins Darwin's actual departure from the last station a train calls at before the crossing, read
//    from the Darwin logger's own hourly files: the real 1N16 of Fri 4 Dec 2026 (left Ford 09:30 by Darwin).
// B. src/groups/timings.js: a data file fitted up to a date (fitView) and the board step's order: the group's own
//    Darwin-timed trains (10 or more); else its signalling step + the station's measured Darwin offset; else, at a
//    station the signalling can't show leaving (no platform berth read: Horsham), Darwin's type, then all.
//    Planted railway, one direction, one type, berths PLAT (the station's platform) -> MID -> TRIG (trigger) -> X. The
//    barrier starts down 50 s after the TRIG strike. Days 0-9 (fitted, no Darwin yet): group A leaves STN 300 s before
//    TRIG, group B 200 s. Days 10-12 (after the fit date, Darwin logged): Darwin's departure 70 s before the signalling's;
//    A 12 trains from STN + 12 from HORS (no platform berth; Darwin leaves 1350 s before TRIG), B 4 from STN, E 3 from HORS.
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const T = require('../src/groups/timings');
const { darwinActuals } = require('../tools/logic-data');

let pass = 0, fail = 0;
const check = (label, got, want) => { const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${g}\n          expected: ${w}`); fail++; } };
console.log('\nboard-darwin\n');

(async () => {
  console.log('A. The join, on 1N16\'s real feed');
  const JOIN_WANT = [['G88585|2026-12-04|ANGMRNG', '09:23'], ['G88585|2026-12-04|FORD', '09:30']];   // ~10 min late, as the real barrier (09:30:54) says
  {
    const lines = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'darwin-1n16-2026-12-04.jsonl.gz'))).toString().trim().split('\n');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-darwin-'));
    // as the logger writes them: one Brotli file per UTC hour of receipt
    const byHour = new Map(); for (const l of lines) { const h = JSON.parse(l).rx.slice(0, 13); if (!byHour.has(h)) byHour.set(h, []); byHour.get(h).push(l); }
    for (const [h, ls] of byHour) fs.writeFileSync(path.join(dir, `darwin-${h}Z.jsonl.br`), zlib.brotliCompressSync(ls.join('\n') + '\n'));
    const want = new Set(['G88585|2026-12-04|FORD', 'G88585|2026-12-04|ANGMRNG', 'G88585|2026-12-03|FORD']);
    const got = await darwinActuals(dir, Date.parse('2026-12-04T00:00:00Z'), Date.parse('2026-12-05T00:00:00Z'), want);
    check('1N16 (G88585, run date 4 Dec): Darwin\'s actual departures from Angmering and Ford (booked 09:20:30 at Ford)', [...got].sort(), JOIN_WANT);
    check('  ...nothing for the day before', got.has('G88585|2026-12-03|FORD'), false);
    // Darwin takes an actual back (atRemoved): no actual
    fs.writeFileSync(path.join(dir, 'darwin-2026-12-04T10Z.jsonl.br'), zlib.brotliCompressSync(JSON.stringify({ rx: '2026-12-04T10:00:00.000Z', o: 1, d: { ts: '2026-12-04T10:00:00', uR: { TS: { rid: '202612047188585', uid: 'G88585', ssd: '2026-12-04', Location: { tpl: 'FORD', wtd: '09:20:30', dep: { atRemoved: 'true', et: '09:30' } } } } } }) + '\n'));
    const again = await darwinActuals(dir, Date.parse('2026-12-04T00:00:00Z'), Date.parse('2026-12-05T00:00:00Z'), want);
    check('an actual Darwin later takes back (atRemoved) is dropped', again.has('G88585|2026-12-04|FORD'), false);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('B. Fitted view and the board step\'s order');
  const DAY = 86400, T0 = 1780000000, FIT = T0 + 10 * DAY;
  const D = { berths: ['BM:PLAT', 'BM:MID', 'BM:TRIG', 'BM:X'], tiplocs: ['STN', 'HORS'], types: ['stopping'], headcodes: ['1A00'],
    dirs: [{ key: 'up', platforms: [{ station: 'STN', berth: 'BM:PLAT' }] }], closures: [], generated: { fitUntil: FIT } };
  const group = [];
  // one closure: first train strikes TRIG 50 s before the barrier starts down (t = 0); sig: seconds from leaving STN
  // (the MID strike) to TRIG, or null (from HORS: no platform berth); darwin: Darwin's departure, seconds before TRIG
  function add(day, g, { sig = null, darwin = null, stn = 0 } = {}) {
    const sT = -50, strikes = sig != null ? [0, sT - sig - 120, 1, sT - sig, 2, sT, 3, sT + 100] : [1, sT - 60, 2, sT, 3, sT + 100];
    const f = [0, 60, -1, -1, -1, -1, [], -1, -1, null, null, stn, null, -1, null, -1, null, darwin != null ? sT - darwin : null];
    D.closures.push([T0 + day * DAY + group.length * 60, 120, 1, [0, 0, 0, sT + 100, 1, ...strikes], 0, f, 0, 0, 0]); group.push(g);
  }
  for (let i = 0; i < 12; i++) { add(i % 10, 'A', { sig: 300 }); add(i % 10, 'B', { sig: 200 }); }
  for (let i = 0; i < 12; i++) { add(10 + (i % 3), 'A', { sig: 300, darwin: 370 }); add(10 + (i % 3), 'A', { darwin: 1350, stn: 1 }); }
  for (let i = 0; i < 4; i++) add(11, 'B', { sig: 200, darwin: 270 });
  for (let i = 0; i < 3; i++) add(12, 'E', { darwin: 1350, stn: 1 });
  const V = T.fitView(D);
  check('the fitted view: the 31 closures after the fit date read as closures with no train, the window ends on day 9',
    [V.closures.filter(c => !c[2]).length, V.closures.length === D.closures.length, V.fitLast < FIT && V.fitLast >= T0 + 9 * DAY, T.fitView(D) === V], [31, true, true, true]);
  check('  ...a file without a fit date is used as it is', T.fitView({ closures: [], generated: {} }).closures.length, 0);
  const inG = g => (c, ci) => group[ci] === g;
  const step = g => { const pops = T.populations(V, { dirIdx: 0, typeIdx: 0, mode: 'close', inGroup: inG(g) });
    return T.boardStep(V, pops, { target: 2, add: 50, platforms: T.platformMap(V, 0), darwin: T.darwinPopulations(D, { dirIdx: 0, typeIdx: 0, mode: 'close', inGroup: inG(g) }), full: D }); };
  const at = (B, s) => B.rows.find(r => r.station === s) || {};
  const A = step('A'), Bg = step('B'), E = step('E');
  check('A, 12 own Darwin-timed trains from STN: its own Darwin step 370 s (its signalling step 300 s)', [at(A, 0).secs, at(A, 0).source, at(A, 0).signalling.secs], [370, 'group (Darwin)', 300]);
  check('  ...and from HORS (no platform berth): its own Darwin step 1350 s', [at(A, 1).secs, at(A, 1).source], [1350, 'group (Darwin)']);
  check('B, 4 own Darwin-timed trains: its signalling step 200 s + STN\'s Darwin offset 70 s (16 trains with both) = 270 s',
    [at(Bg, 0).secs, at(Bg, 0).source, at(Bg, 0).offset.n, at(Bg, 0).offset.med], [270, 'group + Darwin offset', 16, 70]);
  check('E, 3 own trains from HORS, no signalling departure there: Darwin\'s type, 1350 s (15 trains)', [at(E, 1).secs, at(E, 1).source, at(E, 1).n], [1350, 'type (Darwin)', 15]);
  const plain = T.boardStep(V, T.populations(V, { dirIdx: 0, typeIdx: 0, mode: 'close', inGroup: inG('A') }), { target: 2, add: 50, platforms: T.platformMap(V, 0) });
  check('without Darwin: the signalling step, as before (A 300 s from STN; HORS not listed)', [at(plain, 0).secs, at(plain, 0).source, plain.rows.some(r => r.station === 1)], [300, 'group', false]);
  const noFit = T.boardStep(D, T.populations(D, { dirIdx: 0, typeIdx: 0, mode: 'close', inGroup: inG('A') }), { target: 2, add: 50, platforms: T.platformMap(D, 0) });
  check('  ...and on the whole file the signalling step reads the later closures too (24 trains: what --fit-until prevents)', at(noFit, 0).n, 24);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
