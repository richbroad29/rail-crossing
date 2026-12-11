// Tests for rules.js on planted data with known answers. Run: node rules.test.js
const R = require('./rules.js');
let pass = 0, fail = 0;
const check = (label, got, want) => { const g = JSON.stringify(got), w = JSON.stringify(want); if (g === w) { pass++; console.log('  PASS ', label); } else { fail++; console.log('  FAIL ', label, '\n     got', g, '\n     want', w); } };
const DAY = 86400, B = 7, T0 = 1780000000;
let seed = 1; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const noisy = (m, w) => m + (rnd() - 0.5) * w;
// The data file the planted trains name things from (ticket 20: facts name timing points by TIPLOC, not position).
const TD = { tiplocs: ['T0', 'T1', 'T2', 'T3', 'T4', 'T5', 'T6'], codes: [], berths: [], dirs: [] };
// 120 days of closures; fact "stand" = f[1]: 90 s for most, 420 s for a group whose barrier comes ~350 s later.
function make(n, groupShare, shift, extra) {
  const items = [];
  for (let i = 0; i < n; i++) {
    const long = rnd() < groupShare, start = T0 + Math.floor(i * 120 * DAY / n);
    const x = new Map([[B, noisy(long ? 150 + shift : 150, 60)], [3, noisy(400, 200)]]);
    const f = [0, long ? 420 : (rnd() < 0.5 ? 60 : 90), -1, -1, -1, -1, [], -1, -1, null, null];
    items.push({ c: [start, 200, 1, null, 0, f, 0, 500, 0], t: [0, 0, 0], f, x, s: -150, sPrev: -300, cx: null, hol: new Set(), hc: '1A00', start, i, D: TD, ...(extra || {}) });
  }
  return items;
}
check('noise level: half the middle half, floored at 15 s', [R.noiseOf([0, 10, 20, 30]), R.noiseOf([0, 100, 200, 300, 400])], [15, 100]);
const a = { n: 200, med: 150, iqr: 60 }, b = { n: 200, med: 160, iqr: 60 }, c = { n: 200, med: 300, iqr: 60 }, w = { n: 200, med: 152, iqr: 120 };
check('distinct: 10 s apart is not, 150 s apart is, a 2x wider spread is', [R.distinct(a, b, 30), R.distinct(a, c, 30), R.distinct(a, w, 30)], [false, true, true]);
const items = make(3000, 0.06, 350); R.markJudge(items);
const stand = R.factById('stand'), N = R.noiseOf(items.filter(i => !i.judge).map(i => i.x.get(B)));
const gf = R.groupFact(items, stand, { b: B, N, mode: 'close' });
check('groupFact: 60 s and 90 s merge, 420 s stands apart', gf.groups.map(g => g.rows.map(r => r.k).sort()), [['60', '90'], ['420']]);
const P = R.propose(items, [stand, R.factById('hour')], { mode: 'close', berth: B, clearBerth: 99 });
check('propose: splits by stand time into 2 groups and keeps it', [P.overall.ok, P.leaves.length, P.chosen && P.chosen.fact], [true, 2, 'stand']);
check('propose: the long-stand group gets an offset about 350 s later', Math.round(P.leaves.map(g => g.own.offset).sort((x, y) => x - y)[1] / 50) * 50, 500);
const tiny = make(3000, 0.004, 350); R.markJudge(tiny);
const gf2 = R.groupFact(tiny, stand, { b: B, N, mode: 'close' });
check('rule 7: a group too small even on all data is merged', gf2.groups.length, 1);
const flat = make(3000, 0.06, 5); R.markJudge(flat);
const P2 = R.propose(flat, [stand], { mode: 'close', berth: B, clearBerth: 99 });
check('no difference -> no grouping recommended', P2.overall.ok && P2.leaves.length > 1, false);
// Compare table: only the long-stand group's prediction moves; it gets much closer, and it helps week after week.
const E = R.evaluate(P.leaves, P.baseline, 'close'), longK = P.leaves.findIndex(g => g.own.offset > 300);
const longJudged = P.leaves[longK].items.filter(i => i.judge).length;
check('evaluate: the trains moved are the long-stand group judged', E.moved.n, longJudged);
check('evaluate: their gap drops from about 350 s to under 60 s', [Math.round(E.moved.before.gap / 50) * 50, E.moved.after.gap < 60], [350, true]);
check('evaluate: better in nearly every week, worse in none', [E.weeks.better >= E.weeks.total - 2, E.weeks.worse], [true, 0]);
const E1 = R.evaluate([{ items, own: P.baseline }], P.baseline, 'close');
check('evaluate: one setting moves nobody and matches its own before', [E1.moved.n, Math.round(E1.all.after.gap) === Math.round(E1.all.before.gap)], [0, true]);
// Two steps: long-stand trains come down ~350 s later and, among the short-stand ones, those from origin 6 ~200 s
// later; the proposal should use both facts (either order) and twoStep should offer stand, then origin.
const two = make(4000, 0.08, 350);
for (const it of two) { const o = it.f[1] < 400 && rnd() < 0.3 ? 6 : 5; it.f[2] = o; if (o === 6) it.x.set(B, it.x.get(B) + 200); }
R.markJudge(two);
const N3 = R.noiseOf(two.filter(i => !i.judge).map(i => i.x.get(B)));
const P3 = R.propose(two, [stand, R.factById('origin')], { mode: 'close', berth: B, clearBerth: 99 });
check('rule 9: proposal uses both facts, one inside a group of the other (3 groups)', [P3.leaves.length, [...new Set(P3.leaves.flatMap(g => g.conds.map(c => c.fact)))].sort(), P3.leaves.some(g => g.conds.length === 2)], [3, ['origin', 'stand'], true]);
check('each leaf says what was tried inside it, or why not', P3.leaves.every(g => g.triedInside || g.insideNote), true);
const top3 = R.groupFact(two, stand, { b: B, N: N3, mode: 'close' });
const T = R.twoStep([{ fact: 'stand', gf: top3 }], [stand, R.factById('origin')], { mode: 'close', clearBerth: 99, b: B, N: N3, baseline: P3.baseline });
check('twoStep: stand, then origin inside one group', T.map(o => [o.fact, o.steps.map(s => s.fact), o.leaves.length]), [['stand', ['origin'], 3]]);
// The order of importance: a real improvement ranks first; with no difference, one setting (simpler) wins.
{
  const ctx = R.rankCtx(items, 'close'), whole = { groups: [{ items, own: P.baseline }] }, split = { groups: P.leaves };
  const r = R.rankOptions(ctx, [whole, split]);
  check('ranking: the stand-time split ranks first, one setting second (behind at a measure)', [r.order, r.lost[0] && ['early30', 'gap', 'late60'].includes(r.lost[0].level)], [[1, 0], true]);
  const fctx = R.rankCtx(flat, 'close'), fwhole = { groups: [{ items: flat, own: P2.baseline }] };
  const fg = R.groupFact(flat, stand, { b: B, N: R.noiseOf(flat.filter(i => !i.judge).map(i => i.x.get(B))), mode: 'close' });
  const fsplit = { groups: R.judge(fg.groups.length > 1 ? fg.groups : [{ items: flat.filter(i => i.f[1] === 420) }, { items: flat.filter(i => i.f[1] !== 420) }], P2.baseline, 'close', 99, 15).groups };
  const fr = R.rankOptions(fctx, [fsplit, fwhole]);
  check('ranking: no real difference -> one setting first, the split loses on groups', [fr.order[0], fr.lost[0] && fr.lost[0].level], [1, 'groups']);
  const pw = R.pairwise(ctx, whole, split), pw2 = R.pairwise(ctx, split, whole);
  check('head to head is the same both ways round', [pw.winner, pw2.winner, pw.level === pw2.level], ['B', 'A', true]);
}
// Whether a train passes a berth (the split for trains that never reach their trigger), named by berth id.
{
  const BD = { berths: ['BM:0000', 'BM:0001', 'BM:0002', 'BM:0003', 'BM:0004', 'BM:0005', 'BM:0006', 'BM:0007'], tiplocs: [], codes: [], dirs: [] };
  const f = R.factById('passes:BM:0007'), it = b => ({ x: new Map(b.map(k => [k, 10])), D: BD });
  check('passes: 1 when the train went through the berth, 0 when not, none with no strikes',
    [R.keyOf(f, it([3, 7]), null), R.keyOf(f, it([3, 5]), null), R.keyOf(f, { x: new Map(), D: BD }, null)], ['1', '0', 'none']);
  check('passes: a berth this data file never saw is passed by nobody', R.keyOf(R.factById('passes:BM:9999'), it([3, 7]), null), '0');
  check('the old forms naming a position ("passes:7", "calls:12") are not facts', [R.factById('passes:7'), R.factById('calls:12')], [null, null]);
}
// Stable names (ticket 20): the same closures in a data file whose tables are in another order give the same key for
// every fact, so saved settings mean the same trains after a rebuild.
{
  const { permute } = require('./permute.js');
  const D = { types: ['stopping', 'passing'], berths: ['BM:A', 'BM:B', 'BM:C', 'BM:D', 'BM:E'], headcodes: ['1A01', '2B02'],
    tiplocs: ['BRHM', 'FORD', 'ARUNDEL', 'LTLHMPT'], codes: ['EMU', 'P1', 'P3', '600'], bankHolidays: [],
    dirs: [{ key: 'up', routes: [{ berths: ['BM:A', 'BM:B', 'BM:E'] }, { berths: ['BM:C', 'BM:B', 'BM:E'] }] }, { key: 'down', routes: [{ berths: ['BM:D', 'BM:E'] }] }],
    closures: [
      [T0, 120, 1, [0, 0, 0, 100, 1, 0, -300, 1, -150, 4, 100], 0, [0, 90, 0, 1, 0, 3, [2, 3], 2, 1, 50, 100], 0, 400, 0],
      [T0 + 999, 130, 2, [0, 1, 1, 110, 1, 2, -280, 1, -140, 4, 110], [1, 0, 0, 120, 0, 3, -60, 4, 120], [1, null, 3, 0, 0, 3, [], 3, 2, null, 110], [0, 60, 1, 1, 0, 3, [3], 2, -1, 40, 120], 300, 0],
      [T0 + 2000, 100, 1, [1, 0, 1, 90, 0, 3, -200, 4, 90], 0, [-1, null, -1, -1, -1, -1, [], -1, -1, null, null], 0, 500, 0]] };
  const P = permute(D, null, { seed: 3 }).D;
  const facts = ['line', 'platform', 'origin', 'dest', 'route', 'service', 'calls:ARUNDEL', 'calls:LTLHMPT', 'passes:BM:A', 'passes:BM:C', 'passes:BM:D'].map(R.factById);
  const keys = (DD, mode) => DD.closures.map((c, i) => facts.map(f => { const it = R.itemOf(DD, null, c, i, mode, R.berthPos(DD, 'BM:B')); return it ? R.keyOf(f, it, null) : '-'; }));
  check('the permuted file really is in another order', [P.berths.join() !== D.berths.join(), P.tiplocs.join() !== D.tiplocs.join(), P.closures[0][3][5] !== D.closures[0][3][5]], [true, true, true]);
  check('every fact gives the same key on both files, barrier down', keys(P, 'close'), keys(D, 'close'));
  check('every fact gives the same key on both files, barrier up', keys(P, 'open'), keys(D, 'open'));
  check('keys are stable names: line and origin by TIPLOC, platform by code, route by its berths',
    keys(D, 'close')[0].slice(0, 5), ['ARUNDEL', '1', 'BRHM', 'FORD', 'BM:A BM:B BM:E']);
  const items = [0, 1].map(i => R.itemOf(D, null, D.closures[i], i, 'close', 1));
  check('callFacts names calling points by TIPLOC', R.callFacts(items).map(f => f.id).sort(), ['calls:ARUNDEL', 'calls:LTLHMPT']);
}
{
  // Berths the app times trains in (ticket 21). Up: BM:BAY is a bay platform off every learned route; its trains reach
  // the barrier at a steadier time than from BM:MAIN, so by spread alone it would be each group's own trigger. The data
  // file records the routes (dirs[].onRoute): BAY is not a trigger the app could use, so MAIN is chosen.
  const D = { berths: ['BM:MAIN', 'BM:BAY', 'BM:X76'], tiplocs: [], codes: [], headcodes: ['1A00'],
    dirs: [{ key: 'up', clear: { from: 'BM:X74', to: 'BM:X76' }, onRoute: { 'BM:MAIN': 3, 'BM:X74': 0 } }] };
  check('canTime: on the routes yes, the bay no, the crossing itself yes (it sets the lead)',
    [R.canTime(D, 0, 0), R.canTime(D, 0, 1), R.canTime(D, 0, 2), R.canTimeId(D, 0, 'BM:BAY'), R.canTimeId(D, 0, 'BM:NOWHERE')], [true, false, true, false, false]);
  const its = Array.from({ length: 100 }, (_, i) => ({ t: [0, 0, 0], D, judge: false, x: new Map([[0, 200 + (i % 40)], [1, 300 + (i % 4)]]) }));
  check('own trigger: the steadiest berth the app can time trains in, not the bay', R.ownBerth(its, 'close', 2).b, 0);
  const old = { ...D, dirs: [{ key: 'up', clear: D.dirs[0].clear }] };   // a file built before 4 Dec: no onRoute
  check('...a file that does not record the routes refuses nothing (the bay is steadiest)', R.ownBerth(its.map(x => ({ ...x, D: old })), 'close', 2).b, 1);
}
// Berth timings (ticket 16): tested with their module, backend test/groups-timings.test.js.
console.log(fail ? `${fail} FAILED, ${pass} passed` : `All ${pass} tests passed.`); process.exit(fail ? 1 : 0);
