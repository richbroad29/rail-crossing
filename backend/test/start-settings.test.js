'use strict';
// tools/start-settings.js: a new crossing's starting settings from its closures. Run: node test/start-settings.test.js
const { possible, start, judge, bestDelay, strikesSaid, timesTo, afterUp } = require('../tools/start-settings');
let bad = 0; const check = (n, a, e) => { const x = JSON.stringify(a), y = JSON.stringify(e); if (x === y) console.log('  PASS ', n); else { bad++; console.log(`  FAIL  ${n}\n    got ${x}\n    expected ${y}`); } };
const near = (n, v, want, by) => check(`${n} (${v}, want ${want} within ${by})`, Math.abs(v - want) <= by, true);

// A made-up crossing: berths F > A > B > (road) C, one direction, 16 weeks. The barrier comes down 60 s after A for trains that
// don't stop at MID and 150 s after A for those that do; they cross 80 s after that, and it is up 20 s after the crossing.
// Every 10th train comes from a siding straight into B and never strikes A: down 30 s after B.
function made({ sundayTwist = false } = {}) {
  const T0 = Date.parse('2026-07-06T06:00:00Z') / 1e3, closures = [], jit = i => ((i * 7) % 11) - 5; let i = 0;
  for (let d = 0; d < 112; d++) for (let h = 0; h < 12; h++, i++) {
    const start = T0 + d * 86400 + h * 3600, stops = i % 3 === 0, siding = i % 10 === 9, sunday = d % 7 === 6, j = jit(i);
    const wait = siding ? null : (stops !== (sundayTwist && sunday) ? 150 : 60) + j;
    const strikes = siding ? [2, -30 + j] : [0, -wait - 140 - (i * 53) % 121, 1, -wait, 2, 10];
    const t = [0, 0, 0, 80, 1, ...strikes, 3, 80], f = [0, null, 0, 1, -1, -1, stops ? [2] : [], -1, -1, null, null, null, null, null, null, null, null];
    closures.push([start, 100, 1, t, 0, f, 0, 1500 + (i * 397) % 1900, 0]);
  }
  return { crossing: 'made', generated: { at: 'x', from: '2026-07-06', to: '2026-10-25', contentSha256: 'x' }, types: ['stopping', 'passing'], berths: ['X:F', 'X:A', 'X:B', 'X:C'], headcodes: ['1A00'],
    tiplocs: ['ORIG', 'DEST', 'MID'], codes: [], bankHolidays: [], dirs: [{ key: 'up', clear: { from: 'X:B', to: 'X:C' }, station: null, routes: [{ berths: ['X:F', 'X:A', 'X:B'] }], onRoute: { 'X:F': 1, 'X:A': 1, 'X:B': 1 } }], closures };
}
const D = made(), { settings, report } = start(D, null, {}), S = settings.logic.up.stopping, G = Object.entries(S.split ? S.split.conds : {}).map(([g, c]) => ({ c, set: S.groups[g] }));
const has = (g, fact, key) => g.c.some(c => c.fact === fact && c.keys.includes(key)), find = (calls, pass) => (G.find(g => has(g, 'calls:MID', calls) && (pass == null || has(g, 'passes:X:A', pass))) || {}).set;
check('split by whether it stops on the way', report[0].kept.map(k => k.fact), ['calls:MID']);
check('each group has the trigger that knows best (B is struck after the barrier)', [find('0', '1') && find('0', '1').close.berth, find('1', '1') && find('1', '1').close.berth], ['X:A', 'X:A']);
// the locked limits allow 15 s early and 30 s late at the event, so the best delay sits a few seconds after the middle
near('delay, not stopping', find('0', '1').close.offset, 67, 8); near('delay, stopping', find('1', '1').close.offset, 157, 8);
near('barrier down + lead = the train crossing', find('0', '1').close.offset + find('0', '1').lead, 140, 3); near('trains from the siding: their own trigger, B', find('0', '0').close.berth === 'X:B' ? find('0', '0').close.offset : -999, 30, 8);
near('barrier up after the clear step', S.open.lag, 20, 10);
check('barrier up is timed from the clear step', S.open.berth, 'X:C');
check('a type with no closures takes the busiest type\'s, and the report says so', [settings.logic.up.passing.close, report.find(r => r.type === 'passing').borrowed], [S.close, 'stopping']);
check('everything is locked, in the format write-logic reads', [settings.version, S.locked, Object.values(S.groups).every(g => g.locked.close && g.locked.lead)], [4, { close: true, lead: true, open: true }, true]);
{ const o = S.openSplit; check('barrier up is timed on the barrier-down groups the timetable tells apart, siding or not', o && Object.values(o.conds).map(c => c.map(x => x.fact)), [['calls:MID'], ['calls:MID']]);
  check('no split of the barrier-down: none for the barrier-up', 'openSplit' in start(made({ sundayTwist: true }), null, {}).settings.logic.up.stopping, false); }
check('a split that is wrong on Sundays is not kept', start(made({ sundayTwist: true }), null, {}).report[0].kept.map(k => k.fact), []);
check('days outside --from/--to are not read', start(D, null, { from: '2026-07-06', to: '2026-08-02' }).report[0].n, 28 * 12);
{ // the train is in F at 300 s, in A from 60 s before: the page says F's usual time on to A until then, never earlier than now
  const it = { x: new Map([[0, 260], [1, 60]]), D, t: [0] }, to = new Map([[0, 150], [1, 0]]);
  check('what the page would say at 300, 240 ... 0 s', strikesSaid({ ...it }, 1, to).slice().sort((a, b) => (b ?? 1e9) - (a ?? 1e9)), [null, 110, 110, 110, 60, 60, 60].sort((a, b) => (b ?? 1e9) - (a ?? 1e9)));
  check('a train later than usual is due now, not in the past', strikesSaid({ x: new Map([[0, 290], [1, 5]]), D, t: [0] }, 1, new Map([[0, 270], [1, 0]])).includes(20) , true);
  check('usual times from the trains themselves', [...timesTo([1, 2, 3, 4, 5].map(n => ({ x: new Map([[0, 100 + n], [1, 10]]) })), 1)], [[0, 93], [1, 0]]);
}
check('best delay: the middle of the delays that do equally well', bestDelay(Array.from({ length: 50 }, () => [100, 100, 100, 100, 100, 100, 100]), 'open').offset, 100);
check('...barrier down: the one nearest the usual real time, not the middle (the limits allow more late than early)',
  bestDelay(Array.from({ length: 50 }, () => [100, 100, 100, 100, 100, 100, 100]), 'close').offset, 100);
check('...but never outside the delays that do equally well: 26 strikes at 100 s, 24 at 130 s, only 115-130 s suits both',
  (() => { const b = bestDelay([...Array(26).fill([100, 100, 100, 100, 100, 100, 100]), ...Array(24).fill([130, 130, 130, 130, 130, 130, 130])], 'close'); return [b.offset, b.points]; })(), [115, 100]);
{ const a = judge(D, null, settings, { from: '2026-09-28', to: '2026-10-25' }), worse = JSON.parse(JSON.stringify(settings)); for (const g of Object.values(worse.logic.up.stopping.groups)) g.close.offset += 60;
  const b = judge(D, null, worse, { from: '2026-09-28', to: '2026-10-25' }), p = j => j.pick('close', () => true).score; check(`--judge: settings a minute out score lower (${p(a).toFixed(1)} > ${p(b).toFixed(1)})`, p(a) > p(b) + 20, true); }
{ // One closure in three comes 60 s after the last barrier-up, and the page has it 45 s early: a wait mends those. The barrier takes 8 s to rise.
  const at = (n, sun) => 1782864000 + n * 86400 + (sun ? 0 : 3600), closures = Array.from({ length: 300 }, (_, i) => [at(i % 100), 100 + (i % 50), 1, 0, 0, 0, 0, i % 3 ? 300 : 60, 0]);
  const rows = e => closures.map((c, i) => ({ mode: 'close', sunday: i % 7 === 0, es: Array(7).fill(c[7] === 60 ? e : 0), it: { c, start: c[0] } })), G = { generated: { barrierRise: { secs: 8 } }, closures };
  const u = afterUp(G, rows(-45)); near('wait after a barrier-up, from the barrier starting up', u.set.waitSecs, 68, 15);
  check('the shortest closure: one in ten one-train closures is shorter', u.set.shortestSecs, 97);
  check('no gain: no wait', afterUp(G, rows(0)).set, null); }
{ const n = k => Array(k).fill(0), l = [{ items: n(300), set: { b: 1, offset: 93, lead: 140 } }, { items: n(20), set: { b: 2, offset: 1812, lead: -1291 } }, { items: n(8), set: { b: 3, offset: 124, lead: -29 } }], log = [];
  possible(l, log);
  check('a barrier never comes down after its train: as long before as the largest group, at its own trigger', l.map(x => [x.set.b, x.set.offset, x.set.lead]), [[1, 93, 140], [2, 381, 140], [3, 0, 95]]); check('and says so', log.length, 2); }
console.log(bad ? `${bad} FAILED` : 'all passed'); process.exit(bad ? 1 : 0);
