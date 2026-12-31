'use strict';
// tools/replay/schedule-score.js on made-up pages with planted answers, one per rule of the locked schedule (21 Dec 2026).
// The page's code is main's shared/predict.js: PAGE=<dir>, else read from git (origin/main).
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
if (process.env.PAGE) require(path.resolve(process.env.PAGE, 'predict.js'));
else { let src; try { src = execFileSync('git', ['show', 'origin/main:shared/predict.js'], { cwd: __dirname }).toString(); } catch (e) { console.log('schedule-score: skipped (no origin/main here; set PAGE)'); process.exit(0); }
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sched-')), 'predict.js'); fs.writeFileSync(f, src); require(f); }
const PREDICT = globalThis.PREDICT, S = require('../tools/replay/schedule-score'), PD = require('../tools/replay/page-dump');
let n = 0; const t = (name, fn) => { fn(); n++; console.log('  ok', name); };
const D0 = Date.parse('2026-12-01T00:00:00Z'), at = h => { const [a, b, c] = h.split(':').map(Number); return D0 + (a * 3600 + b * 60 + (c || 0)) * 1000; };
const cl = (down, up, trains, flags = '', start) => [at(start || down), at(down), at(up), flags, trains.map(([hc, dir, b]) => [hc, dir || 'up', at(b || up)])];
const real = (...x) => x.map(([a, b]) => ({ down: at(a), up: at(b) }));
const cross = (...x) => x.map(([hc, dir, h]) => ({ hc, dir, ms: at(h) }));
const run = (rows, closures, crossings, more = {}) => S.scoreDay({ PREDICT, dump: { rows: rows.map(([h, c]) => [at(h), c]), end: at(more.end || '13:00:00') }, closures, crossings, from: at('11:00:00'), to: at('13:00:00'), ...more, end: undefined });
const pick = (r, kind, k, hc) => r.entries.filter(x => x.kind === kind && x.k === k && !x.false && (!hc || x.hc === hc))[0];

t('windows are inclusive at both edges', () => {
  for (const [k, e, l] of [[0, 15, 30], [30, 20, 40], [60, 30, 50], [120, 40, 60], [180, 60, 80], [240, 80, 100], [300, 100, 120]]) {
    assert.strictEqual(S.outside('down', k, -e), 0); assert.strictEqual(S.outside('down', k, l), 0); assert.strictEqual(S.outside('down', k, -e - 1), 1); assert.strictEqual(S.outside('down', k, l + 1), 1); }
  for (const [k, w] of [[0, 10], [30, 20], [60, 30], [120, 40], [180, 60], [240, 80], [300, 100]]) { assert.strictEqual(S.outside('up', k, w), 0); assert.strictEqual(S.outside('up', k, -w), 0); assert.strictEqual(S.outside('up', k, w + 2), 2); }
  assert.strictEqual(S.outside('down', 480, 120), 0); assert.strictEqual(S.outside('down', 360, 121), 1);
  assert.deepStrictEqual(S.K.map(k => S.W[k]), [1, 2, 3, 4, 5, 6, 7]);
});
t('a right page: every checkpoint a hit, both scores 100', () => {
  const r = run([['11:00:00', [cl('12:10:00', '12:12:00', [['1A01']])]]], real(['12:10:00', '12:12:00']), cross(['1A01', 'up', '12:11:40']));
  const f = S.figures(r.entries); assert.strictEqual(f.down.score, 100); assert.strictEqual(f.up.score, 100); assert.strictEqual(f.down.allTheWay, 100); assert.strictEqual(f.down.falseEntries + f.up.falseEntries, 0);
  assert.strictEqual(r.entries.filter(x => x.kind === 'down').length, 10); assert.deepStrictEqual([r.missed.length, r.never.length, r.falseDown.length, r.cbo.secs], [0, 0, 0, 0]);
});
t('a time already past keeps its value (12:10:00 shown, down 12:10:20: a miss, 5 s outside)', () => {
  const r = run([['11:00:00', [cl('12:10:00', '12:12:00', [['1A01']], '', '12:10:30')]]], real(['12:10:20', '12:12:00']), cross(['1A01', 'up', '12:11:40']));
  const x = pick(r, 'down', 0); assert.deepStrictEqual([x.e, x.hit, x.out], [-20, 0, 5]); assert.strictEqual(pick(r, 'down', 30).hit, 1);
});
t('a barrier-up already past keeps its value though the closure has left the list', () => {
  const mk = up => pick(run([['11:00:00', [cl('12:10:00', up, [['1A01', 'up', '12:11:40']])]], ['12:12:02', []]], real(['12:10:00', '12:12:05']), cross(['1A01', 'up', '12:11:40'])), 'up', 0);
  assert.deepStrictEqual([mk('12:12:00').e, mk('12:12:00').hit, mk('12:12:00').kept], [-5, 1, 1]);
  assert.deepStrictEqual([mk('12:11:50').e, mk('12:11:50').hit, mk('12:11:50').out], [-15, 0, 5]);
  assert.strictEqual(mk('12:12:30').e, null);   // dropped BEFORE its time came: not shown
});
t('not shown = a miss with no seconds', () => {
  const r = run([['11:00:00', []], ['12:08:30', [cl('12:10:00', '12:12:00', [['1A01']])]]], real(['12:10:00', '12:12:00']), cross(['1A01', 'up', '12:11:40']));
  const x = pick(r, 'down', 120); assert.deepStrictEqual([x.e, x.hit, x.out], [null, 0, null]);
  const f = S.figures(r.entries); assert.strictEqual(f.down.score, 100 * 18 / 28); assert.strictEqual(f.down.secsOutside, 0); assert.strictEqual(f.down.allTheWay, 0); assert.strictEqual(f.down.at[120].notShown, 100);
});
t('the same name the other way is not this train', () => {
  const r = run([['11:00:00', [cl('12:10:00', '12:12:00', [['1A01', 'down']])]]], real(['12:10:00', '12:12:00']), cross(['1A01', 'up', '12:11:40']));
  assert.strictEqual(pick(r, 'down', 0).e, null);
});
t('a closure of 3 trains counts 3 times, each against its start and end', () => {
  const r = run([['11:00:00', [cl('12:10:00', '12:16:00', [['1A01'], ['1A02'], ['1A03']])]]], real(['12:10:00', '12:16:00']), cross(['1A01', 'up', '12:11:40'], ['1A02', 'up', '12:13:40'], ['1A03', 'up', '12:15:40']));
  assert.strictEqual(r.scoredTrains, 3); assert.strictEqual(r.entries.filter(x => x.kind === 'down' && x.k === 0 && x.hit).length, 3);
});
t('the same train stepping twice within 60 s is one crossing; one outside every closure is listed, not scored', () => {
  const r = run([['11:00:00', [cl('12:10:00', '12:12:00', [['1A01']])]]], real(['12:10:00', '12:12:00']), cross(['1A01', 'up', '12:11:00'], ['1A01', 'up', '12:11:40'], ['1A09', 'up', '12:40:00']));
  assert.strictEqual(r.scoredTrains, 1); assert.strictEqual(r.outsideReal.length, 1);
});
t('a held close is "now + X": it moves with the clock; a minimum likewise', () => {
  const r = run([['11:00:00', [cl('12:09:40', '12:12:00', [['1A01']], 'c', '12:30:00')]]].map(([h, c]) => ['12:09:00', c]), real(['12:10:00', '12:12:00']), cross(['1A01', 'up', '12:11:40']));
  assert.strictEqual(pick(r, 'down', 30).e, 10); assert.strictEqual(pick(r, 'down', 0).e, 40);
});
t('false closure: a train that never comes adds seven misses from the first second within 300 s', () => {
  const r = run([['11:00:00', [cl('12:10:00', '12:12:00', [['1A01']])]], ['12:09:00', []]], [], []);
  const f = r.entries.filter(x => x.kind === 'down' && x.false); assert.strictEqual(f.length, 7); assert.ok(f.every(x => x.pred === at('12:10:00') / 1000 && !x.hit));
  assert.strictEqual(r.episodes.filter(e => e.kind === 'down')[0].from, at('12:05:00')); assert.strictEqual(r.episodes.filter(e => e.kind === 'down')[0].to, at('12:09:00'));
  assert.strictEqual(S.figures(r.entries).down.score, 0); assert.strictEqual(S.figures(r.entries).down.secsOutside, NaN);
});
t('false closure: comes back = a new episode', () => {
  const c = [cl('12:10:00', '12:12:00', [['1A01']])];
  const r = run([['11:00:00', c], ['12:08:00', []], ['12:08:30', c], ['12:09:00', []]], [], []); assert.strictEqual(r.episodes.filter(e => e.kind === 'down').length, 2);
});
t('false closure ends when the real event comes within 300 s; only checkpoints still over 300 s from it count', () => {
  // shown 12:10:00, real 12:12:00: false from 12:05:00 to 12:06:59; checkpoints S-300 (420 s away), S-240 (360 s) count, S-180 (300 s) does not
  const r = run([['11:00:00', [cl('12:10:00', '12:14:00', [['1A01']], '', '12:12:00')]]], real(['12:12:00', '12:14:00']), cross(['1A01', 'up', '12:13:40']));
  const f = r.entries.filter(x => x.kind === 'down' && x.false); assert.deepStrictEqual(f.map(x => x.k), [300, 240]);
  const e = r.episodes.filter(x => x.kind === 'down'); assert.strictEqual(e.length, 1); assert.strictEqual(e[0].to, at('12:07:00'));
});
t('false opening: a long real closure the page splits', () => {
  const r = run([['11:00:00', [cl('12:10:00', '12:12:00', [['1A01']]), cl('12:14:00', '12:20:00', [['1A02']])]]], real(['12:10:00', '12:20:00']), cross(['1A01', 'up', '12:11:40'], ['1A02', 'down', '12:19:40']));
  const f = r.entries.filter(x => x.kind === 'up' && x.false && x.hc === '1A01'); assert.strictEqual(f.length, 7);
  assert.strictEqual(r.entries.filter(x => x.kind === 'down' && x.false && x.hc === '1A01').length, 0);
});
t('no false closure for a train lingering just after its real barrier-up', () => {
  const r = run([['11:00:00', [cl('12:10:00', '12:13:00', [['1A01']])]]], real(['12:10:00', '12:12:00']), cross(['1A01', 'up', '12:11:40'])); assert.strictEqual(r.episodes.length, 0);
});
t('merge pairs: right, wrong, a missing train, over 600 s apart', () => {
  const two = [cl('12:10:00', '12:14:00', [['1A01'], ['1A02', 'down']])], split = [cl('12:10:00', '12:12:00', [['1A01']]), cl('12:12:30', '12:14:00', [['1A02', 'down']])];
  const X = cross(['1A01', 'up', '12:11:40'], ['1A02', 'down', '12:13:40'], ['1A03', 'up', '12:30:00']);
  const one = real(['12:10:00', '12:14:00'], ['12:29:00', '12:31:00']), sep = real(['12:10:00', '12:12:00'], ['12:12:30', '12:14:00'], ['12:29:00', '12:31:00']);
  const m = (p, R) => { const r = run([['11:00:00', p]], R, X); assert.strictEqual(r.entries.filter(x => x.kind === 'merge').length, 7); return S.figures(r.entries).merge; };
  assert.strictEqual(m(two, one).score, 100); assert.strictEqual(m(two, one).caught, 100); assert.strictEqual(m(split, one).score, 0);
  assert.strictEqual(m(split, sep).apart, 100); assert.strictEqual(m(two, sep).apart, 0); assert.strictEqual(m([split[0]], sep).score, 0);
});
t('close before open: each train-second with the barrier-down at or after the barrier-up', () => {
  const r = run([['11:00:00', [cl('12:14:00', '12:12:00', [['1A01'], ['1A02']])]], ['11:00:10', []]], [], []); assert.strictEqual(r.cbo.secs, 20);
});
t('gates: missed, never shown DOWN, a page DOWN over no real closure', () => {
  const r = run([['11:00:00', [cl('11:30:00', '11:32:00', [['1A05']])]]], real(['12:10:00', '12:12:00']), cross(['1A01', 'up', '12:11:40']));
  assert.deepStrictEqual([r.missed.length, r.never.length, r.falseDown.length], [1, 1, 1]);
});
t('a barrier down in the last second of the day: judged on the next day\'s page, or not at all', () => {
  const R = real(['12:10:00', '12:12:00']), late = cross(['1A01', 'up', '12:11:40']), to = at('12:10:01'), row = [cl('12:10:05', '12:12:00', [['1A01']])], rows = (...x) => ({ rows: x.map(([h, c]) => [at(h), c]), end: at('13:00:00') });
  const never = (next, X = late, z = to) => run([['11:00:00', next ? row : []]], R, X, { to: z, end: '12:10:01', next }).never.length;
  assert.strictEqual(never(rows(['12:10:01', row])), 0);                    // the page went down 5 s later, on the next day
  assert.strictEqual(never(rows(['12:10:01', []])), 1);                     // it never did
  assert.strictEqual(never(null), 0);                                       // the next day was not recorded: nothing to go on
  assert.strictEqual(never(null, cross(['1A01', 'up', '12:10:40']), at('12:11:00')), 1);   // but its train crossed before the recording ended, with the page not down
});
t('a train shown closing just before midnight that crosses just after is no false warning; one that never comes is', () => {
  const day = '2026-12-01', logs = fs.mkdtempSync(path.join(os.tmpdir(), 'near-')); fs.mkdirSync(path.join(logs, 'td-all')); fs.writeFileSync(path.join(logs, 'td-all', `td-all-${day}.jsonl`), '');
  const page = [cl('12:10:30', '12:12:00', [['1A01']])], warned = X => { const r = run([['11:00:00', page]], real(['12:10:30', '12:12:00']), X, { to: at('12:10:01') }); fs.writeFileSync(path.join(logs, `${day}.json`), JSON.stringify({ day, eps: r.eps, near: r.near, timeline: r.timeline }));
    return require('../tools/replay/score').falseWarnings({ dir: logs }, [day], { logs, routes: { areas: [], directions: {} }, area: 'X' }).ex.length; };
  assert.deepStrictEqual([warned(cross(['1A01', 'up', '12:11:40'])), warned([])], [0, 1]);
});
t('the live barrier: awaiting is never DOWN, down is from its start; an unknown opening time is not a time', () => {
  const r = run([['11:00:00', [cl('12:10:00', '12:12:00', [['1A01']], 'A')]], ['12:10:21', [cl('12:10:20', '12:12:00', [['1A01']], 'D')]], ['12:11:30', [cl('12:10:20', '12:12:00', [['1A01']], 'DU')]], ['12:12:01', []]], real(['12:10:20', '12:12:00']), cross(['1A01', 'up', '12:11:40']));
  assert.strictEqual(pick(r, 'down', 0).e, -20); assert.strictEqual(pick(r, 'up', 30).e, null); assert.strictEqual(pick(r, 'up', 60).e, 0); assert.strictEqual(r.never.length, 0);
});
t('the dump rebuilds the page: minimums slide, nothing written while only they moved', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dump-')), 'x.gz'), w = PD.writer(f), P = ms => PREDICT.buildClosures([{ start: new Date(at('12:00:00') + ms), predictedStart: new Date(at('12:00:00') + ms), end: new Date(at('12:02:00')), startMin: true, closeMin: true, trains: [{ headcode: '1A01', direction: 'up', bestTime: new Date(at('12:01:00')) }] }], {});
  w.page(at('11:00:00'), P(0)); w.page(at('11:00:07'), P(7000)); w.page(at('11:00:10'), P(9000)); assert.strictEqual(w.close(at('11:00:20')), 2);
  const d = PD.read(f); assert.strictEqual(d.rows.length, 2); assert.strictEqual(d.end, at('11:00:20')); assert.strictEqual(PD.unpack(d.rows[0][1][0]).closeMin, true);
});
t('luck test: the same arms tie at 0; a planted gain on every closure is better', () => {
  const E = hit => { const o = []; for (let c = 0; c < 300; c++) for (const k of S.K) o.push({ kind: 'down', k, w: S.W[k], cl: c, hit: hit(c, k), out: hit(c, k) ? 0 : 10 }); return o; };
  const a = E((c, k) => (c + k / 30) % 2 < 1 ? 1 : 0), b = E((c, k) => (c + k / 30) % 2 < 1 || c % 3 === 0 ? 1 : 0);
  assert.ok(Object.values(S.compare(a, a, 1).measures).every(m => m.verdict === 'tie' && m.d === 0));
  const m = S.compare(a, b, 1).measures; assert.strictEqual(m['down score'].verdict, 'better'); assert.strictEqual(m['down seconds outside'].verdict, 'better'); assert.strictEqual(S.compare(b, a, 1).measures['down score'].verdict, 'worse');
});
console.log(`schedule-score: ${n} passed`);
