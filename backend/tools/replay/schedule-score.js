'use strict';
/**
 * Scores what the page showed against Rich's scoring schedule (locked 21 Dec 2026; SCHEDULE.md, "§" below), for any
 * crossing whose real barrier times are known. Reads the page's closures over time (page-dump.js) and rebuilds the page
 * at any second with the page's own code (predict.js slideMinimums / derive / barrierCurrent).
 *
 * usage: node tools/replay/schedule-score.js <yapton|portslade> --days YYYY-MM-DD,... --dumps DIR (<day>.page.jsonl.gz)
 *          --page DIR (main's shared/) --logs DIR (~/rc-data/pack) --out DIR [--truth FILE (Portslade's real closures)]
 *          [--from ISO] [--to ISO] [--routes FILE] [--no-false-warnings]
 *   writes <out>/<day>.entries.jsonl.gz (every scored entry), <out>/summary.json
 *        node tools/replay/schedule-score.js compare <outA> <outB> --days ...     B against A, with the luck test (§8)
 *
 * Settled here, where the schedule leaves a detail open:
 *  - gaps are rounded to the whole second (the real times are whole seconds);
 *  - a train = headcode + direction; the page's train with that name whose own time is nearest the real crossing (<= 90 min);
 *  - a closure the page no longer lists because its barrier-up time has passed keeps that barrier-up time ("a time already
 *    past keeps its value"): the page said "up at 12:10:00", reads clear since, the barrier rises 12:10:05: 5 s early.
 *    (summary `upNotKept` is the barrier-up score with those counted as not shown.)
 *  - tie-break seconds are averaged over the entries where the train was shown;
 *  - after a train's real barrier-up, the page still showing it for up to 5 min is not a false closure or opening.
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const PD = require('./page-dump');
const K = [300, 240, 180, 120, 60, 30, 0], FAR = [480, 420, 360];
const W = { 300: 1, 240: 2, 180: 3, 120: 4, 60: 5, 30: 6, 0: 7 };
const DOWN_WIN = { 0: [15, 30], 30: [20, 40], 60: [30, 50], 120: [40, 60], 180: [60, 80], 240: [80, 100], 300: [100, 120] };
const UP_WIN = { 0: [10, 10], 30: [20, 20], 60: [30, 30], 120: [40, 40], 180: [60, 60], 240: [80, 80], 300: [100, 100] };
const winOf = (kind, k) => (kind === 'down' ? DOWN_WIN : UP_WIN)[Math.min(k, 300)];
// e = predicted - real (s). Early (the page's time came first) is negative.
const outside = (kind, k, e) => { const [early, late] = winOf(kind, k); return e < -early ? -early - e : e > late ? e - late : 0; };
const HELD_FRESH = 15e3, NEAR = 300e3;
const iso = ms => new Date(ms).toISOString();

// ---- the page at one moment ----
// What it lists (closure-card.js listHtml's rows) and the times behind them; a held close or open is "now + X" (heldRef).
function pageAt(PREDICT, periods, t, age) {
  const P = PREDICT.slideMinimums(periods, age), d = PREDICT.derive(P, new Date(t), Math.min(age, 10e3)), held = Math.min(age, HELD_FRESH);
  const list = [];
  for (const p of P) {
    const s = p.start.getTime(), e = p.end.getTime(), cur = p.barrier ? PREDICT.barrierCurrent(p, t) : t >= s && (p.holdingOpen || t <= e);
    if (!(cur || p.holdingOpen || p.barrier === 'down' || e > t)) continue;
    const heldClose = p.closePending && !p.closeBehind;
    list.push({ down: p.predictedStart.getTime() + (heldClose && !cur ? held : 0), up: p.barrier === 'down' && p.openUnknown ? null : e + (p.holdingOpen || heldClose ? held : 0),
      isDown: d.status === 'CLOSED' && d.current === p, trains: p.trains });
  }
  return { status: d.status, list };
}

// ---- one day ----
// closures: [{ down, up }] ms, sorted; crossings: [{ hc, dir, ms }] sorted; from/to: the window scored (trains by crossing time);
// dump { rows, end }, next: the following day's dump (a closure over midnight); truthEnd: no real closures known after it;
// joined: Set of 'hc|dir' that joined a train that crossed (no false closure).
function scoreDay({ PREDICT, dump, next, closures, crossings, from, to, truthEnd = Infinity, joined = new Set() }) {
  const ded = [], lastAt = new Map();
  for (const c of crossings) { const l = lastAt.get(c.hc); if (l != null && c.ms - l < 60e3) continue; lastAt.set(c.hc, c.ms); ded.push({ ...c, key: `${c.hc}|${c.dir}`, ep: closures.find(e => c.ms >= e.down && c.ms <= e.up) || null }); }
  const byKey = new Map(); for (const c of ded) (byKey.get(c.key) || byKey.set(c.key, []).get(c.key)).push(c);
  const mine = ded.filter(c => c.ms >= from && c.ms < to), scored = mine.filter(c => c.ep), outsideReal = mine.filter(c => !c.ep);

  // checkpoints wanted at each second
  const want = new Map(), ask = (t, fn) => { const s = Math.round(t / 1000) * 1000; (want.get(s) || want.set(s, []).get(s)).push(fn); };
  const entries = [], id = e => e.down / 1000; let noPage = 0;
  const nearest = (hits, c) => hits.filter(h => h.best == null || Math.abs(h.best - c.ms) <= 90 * 60e3).sort((a, b) => Math.abs((a.best || c.ms) - c.ms) - Math.abs((b.best || c.ms) - c.ms))[0] || null;
  const find = (pg, c) => { const h = []; pg.list.forEach((p, i) => { for (const tr of p.trains) if (`${tr.headcode}|${tr.direction}` === c.key) h.push({ p, i, best: tr.bestTime }); }); return nearest(h, c); };
  for (const c of scored) for (const kind of ['down', 'up']) { const real = c.ep[kind];
    for (const k of [...FAR, ...K]) ask(real - k * 1000, (pg, t, spent) => {
      const h = find(pg, c); let pred = h ? h.p[kind] : null, kept = false;
      if (kind === 'up' && !h) { const s = spent.get(c.key); if (s && s.up != null && s.up <= t && Math.abs(s.best - c.ms) <= 90 * 60e3) { pred = s.up; kept = true; } }
      const e = pred == null ? null : Math.round((pred - real) / 1000), out = e == null ? null : outside(kind, k, e);
      entries.push({ kind, k, w: W[k] || 0, hc: c.hc, dir: c.dir, cross: c.ms / 1000, cl: id(c.ep), real: real / 1000, pred: pred == null ? null : Math.round(pred / 1000), e, hit: out === 0 ? 1 : 0, out, ...(kept ? { kept: 1 } : {}) }); }); }
  // merge pairs (§6)
  for (let i = 0; i + 1 < ded.length; i++) { const a = ded[i], b = ded[i + 1]; if (a.ms < from || a.ms >= to || b.ms - a.ms > 600e3 || !a.ep || !b.ep) continue;
    const real = a.ep === b.ep;
    for (const k of K) ask(a.ms - k * 1000, pg => { const x = find(pg, a), y = find(pg, b), said = x && y ? x.i === y.i : null;
      entries.push({ kind: 'merge', k, w: W[k], hc: a.hc, dir: a.dir, hc2: b.hc, dir2: b.dir, cross: a.ms / 1000, gap: (b.ms - a.ms) / 1000, cl: id(a.ep), real: real ? 1 : 0, said: said == null ? null : said ? 1 : 0, hit: said === real ? 1 : 0 }); }); }

  // ---- walk the page, every second ----
  const rows = next ? dump.rows.filter(r => r[0] < to).concat(next.rows.filter(r => r[0] >= to)) : dump.rows, lastMs = next ? next.end : dump.end;
  // (the next day's first line at or after midnight only carries what changed since its own last line: take that one too)
  if (next) { const before = next.rows.filter(r => r[0] < to).pop(); if (before) { const i = rows.findIndex(r => r[0] >= to); const shifted = [before[0], before[1]]; shifted.effAt = to; if (i < 0) rows.push(shifted); else rows.splice(i, 0, shifted); } }
  const eff = r => r.effAt || r[0];
  const spent = new Map(), epis = { down: new Map(), up: new Map() }, tl = [], down = [], cbo = { secs: 0, trains: new Set(), ex: [] }; let dA = null, ri = 0, P = null, pMs = 0;
  const falseTo = Math.min(to, truthEnd - NEAR), tail = [...want.keys()].reduce((a, b) => Math.max(a, b), 0);
  const nextReal = (key, t) => { const l = byKey.get(key) || []; let nx = null, done = false, unknown = false;
    for (const c of l) { if (!c.ep) { if (Math.abs(c.ms - t) <= 3600e3) unknown = true; continue; } if (c.ep.up > t) { if (!nx) nx = c.ep; } else if (t - c.ep.up <= NEAR) done = true; } return { nx, done, unknown }; };
  const falseEp = (kind, key, t, on, S, cl) => { const m = epis[kind], open = m.get(key); if (!on) { if (open) { open.to = t; m.delete(key); } return; } if (open) return;
    const { nx } = nextReal(key, t), ep = { kind, key, S, from: t, to: null, cl }; m.set(key, ep); epis.all.push(ep);
    for (const k of K) if (!nx || nx[kind] - (S - k * 1000) > NEAR) entries.push({ kind, k, w: W[k], hc: key.split('|')[0], dir: key.split('|')[1], cross: null, cl, real: nx ? nx[kind] / 1000 : null, pred: Math.round(S / 1000), e: null, hit: 0, out: null, false: 1, ep: `${key}@${Math.round(t / 1000)}` }); };
  epis.all = [];
  const t0 = Math.ceil(eff(rows[0]) / 1000) * 1000;
  // a barrier still down when the day ends: the page is watched on until it is up, if the next day was recorded (Newhaven Town 20 Nov 2026: down at 23:59:59)
  const over = closures.find(e => e.down >= from && e.down < to && e.up > to), watched = next ? next.end : to; let overShown = false;
  for (let t = t0; t <= Math.max(to - 1000, tail, over ? over.up : 0) && t <= lastMs; t += 1000) {
    let ch = false; while (ri < rows.length && eff(rows[ri]) <= t) { P = rows[ri]; pMs = rows[ri][0]; ri++; ch = true; }
    if (ch) P = P[1].map(PD.unpack);
    const pg = pageAt(PREDICT, P, t, t - pMs);
    const asks = want.get(t); if (asks) { for (const f of asks) f(pg, t, spent); want.delete(t); }
    const seen = new Map();
    for (const p of pg.list) for (const tr of p.trains) { const key = `${tr.headcode}|${tr.direction}`; if (!seen.has(key)) seen.set(key, p); spent.set(key, { up: p.up, best: tr.bestTime }); }
    if (over && t >= to && t < over.up && pg.status === 'CLOSED') overShown = true;
    if (t < from || t >= to) continue;
    const isDown = pg.status === 'CLOSED'; if (isDown && dA == null) dA = t; if (!isDown && dA != null) { down.push([dA, t]); dA = null; }
    tl.push([t / 1000, pg.status, 0, 0, pg.list.slice(0, 2).map(p => [Math.round(p.down / 1000), Math.round((p.up == null ? t + 60e3 : p.up) / 1000), 0, p.trains.map(x => `${x.headcode}${(x.direction || '?')[0]}/page`).join(',')])]);
    for (const [key, p] of seen) if (p.up != null && p.down >= p.up) { cbo.secs++; cbo.trains.add(key); if (cbo.ex.length < 20) cbo.ex.push(`${iso(t)} ${key} down ${iso(p.down).slice(11, 19)} up ${iso(p.up).slice(11, 19)}`); }
    if (t < falseTo) { const clNext = (closures.find(e => e.up > t) || { down: 0 }).down / 1000;
      for (const key of new Set([...seen.keys(), ...epis.down.keys(), ...epis.up.keys()])) { const p = seen.get(key), r = nextReal(key, t), ok = !r.done && !r.unknown && !joined.has(key);
        falseEp('down', key, t, !!p && ok && (p.isDown || p.down - t <= NEAR) && !(r.nx && r.nx.down - t <= NEAR), p && p.down, clNext);
        falseEp('up', key, t, !!p && ok && p.up != null && p.up - t <= NEAR && !(r.nx && r.nx.up - t <= NEAR), p && p.up, clNext); } }
  }
  for (const v of want.values()) noPage += v.length;
  if (dA != null) down.push([dA, to]);

  // ---- gates (§7) ----
  const ALLOW = 1000, truthTo = Math.min(to, truthEnd), eps = closures.filter(e => e.down >= from && e.down < truthTo);
  // the page before midnight counts for a train crossing in the day's first 20 s
  const inDown = ms => down.some(([a, b]) => ms >= a && ms < b);
  const missed = mine.filter(c => c.ms - 20e3 >= from && !inDown(c.ms - 20e3)).map(c => `${c.hc}|${c.dir} ${iso(c.ms)}${c.ep ? '' : ' (no real closure)'}`);
  // never shown: only a closure whose train crossed while the page was watched. One that has barely begun when the recording ends says nothing
  const never = eps.filter(e => ded.some(c => c.ep === e && c.ms < watched) && !down.some(([a, b]) => b > e.down && a < e.up) && !(e === over && overShown)).map(e => iso(e.down));
  const falseDown = down.filter(([a, b]) => a < truthTo && !closures.some(e => e.up + ALLOW > a && e.down - ALLOW < b)).map(([a, b]) => `${iso(a)} ${Math.round((b - a) / 1000)} s`);
  const label = e => [e.down / 1000, e.up / 1000, ded.filter(c => c.ep === e).map(c => `${c.hc}${c.dir[0]}@${Math.round(c.ms / 1000)}`).join(',')], mineToo = e => e.up > from && e.down < to;
  return { entries, noPage, trains: mine.length, scoredTrains: scored.length, outsideReal: outsideReal.map(c => `${c.hc}|${c.dir} ${iso(c.ms)}`), closures: eps.length, episodes: epis.all.map(e => ({ ...e, cl: undefined })),
    missed, never, falseDown, cbo: { secs: cbo.secs, trains: cbo.trains.size, ex: cbo.ex }, timeline: tl,
    // eps: the day's closures; near: those just outside it that score.js's false warnings ask for (a train is genuine if it crosses within an hour after it is shown, or crossed in the 5 minutes before)
    eps: closures.filter(mineToo).map(label), near: closures.filter(e => !mineToo(e) && e.up > from - 300e3 && e.down < to + 3600e3).map(label) };
}

// ---- the figures from entries ----
const rate = l => { let n = 0, h = 0; for (const x of l) { n += x.w; h += x.w * x.hit; } return n ? 100 * h / n : null; };
function figures(entries) {
  const o = {};
  for (const kind of ['down', 'up']) { const all = entries.filter(x => x.kind === kind), main = all.filter(x => x.w), real = main.filter(x => !x.false), shown = real.filter(x => x.e != null);
    const at = {}; for (const k of K) { const l = real.filter(x => x.k === k), f = main.filter(x => x.k === k), m = l.filter(x => !x.hit);
      const r = a => 100 * a / l.length; at[k] = { n: l.length, hit: r(l.length - m.length), withFalse: 100 * f.filter(x => x.hit).length / f.length, early: r(m.filter(x => x.e != null && x.e < 0).length), late: r(m.filter(x => x.e != null && x.e > 0).length), notShown: r(m.filter(x => x.e == null).length) }; }
    const tr = new Map(); for (const x of real) { const id = `${x.hc}|${x.dir}|${x.cross}`; tr.set(id, (tr.get(id) || 0) + x.hit); }
    const far = all.filter(x => !x.w); let sw = 0, so = 0; for (const x of shown) { sw += x.w; so += x.w * x.out; }
    o[kind] = { score: rate(main), scoreWithoutFalse: rate(real), at, trains: tr.size, allTheWay: 100 * [...tr.values()].filter(v => v === K.length).length / tr.size, far: 100 * far.filter(x => x.hit).length / far.length,
      secsOutside: so / sw, falseEntries: main.length - real.length, falseEpisodes: new Set(main.filter(x => x.false).map(x => x.ep)).size, keptPast: real.filter(x => x.kept).length };
    if (kind === 'up') o.up.upNotKept = rate(main.map(x => x.kept ? { ...x, hit: 0 } : x)); }
  const m = entries.filter(x => x.kind === 'merge'), at = {}; for (const k of K) { const l = m.filter(x => x.k === k), q = a => 100 * a.filter(x => x.hit).length / a.length; at[k] = { right: q(l), caught: q(l.filter(x => x.real)), apart: q(l.filter(x => !x.real)), notShown: 100 * l.filter(x => x.said == null).length / l.length }; }
  o.merge = { score: rate(m), caught: rate(m.filter(x => x.real)), apart: rate(m.filter(x => !x.real)), pairs: m.length / K.length, real: m.filter(x => x.real).length / K.length, at };
  return o;
}

// ---- the luck test (§8): B - A over 400 reshuffles of whole real closures, seed 7 ----
const rng = () => { let seed = 7; return () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648; };
function compare(A, B, days, draws = 400) {
  const sums = {}; // measure -> Map(closure -> [wA, hA, wB, hB])
  const add = (m, cl, i, w, h) => { const M = sums[m] || (sums[m] = new Map()), a = M.get(cl) || M.set(cl, [0, 0, 0, 0]).get(cl); a[i] += w; a[i + 1] += h; };
  [A, B].forEach((E, j) => { for (const x of E) { const i = 2 * j;
    if (!x.w) continue; add(`${x.kind} score`, x.cl, i, x.w, 100 * x.w * x.hit); add(`${x.kind} at ${x.k} s`, x.cl, i, 1, 100 * x.hit);
    if (x.kind === 'merge') add(x.real ? 'merges caught' : 'separations caught', x.cl, i, x.w, 100 * x.w * x.hit); else if (x.out != null) add(`${x.kind} seconds outside`, x.cl, i, x.w, x.w * x.out); } });
  const cls = [...new Set([...A, ...B].map(x => x.cl))].sort((a, b) => a - b), floor = 100 / (cls.length / days), rnd = rng(), draw = [];
  for (let i = 0; i < draws; i++) draw.push(cls.map(() => cls[Math.floor(rnd() * cls.length)]));
  const out = {};
  for (const [m, M] of Object.entries(sums)) { const val = ks => { const s = [0, 0, 0, 0]; for (const k of ks) { const a = M.get(k); if (a) for (let i = 0; i < 4; i++) s[i] += a[i]; } return [s[1] / s[0], s[3] / s[2]]; };
    const [a, b] = val(cls), d = draw.map(ks => { const [x, y] = val(ks); return y - x; }).filter(Number.isFinite).sort((x, y) => x - y), lo = d[Math.floor(0.025 * d.length)], hi = d[Math.floor(0.975 * d.length)], secs = / seconds /.test(` ${m} `);
    const fl = secs ? 1 : floor, beyond = (lo > 0 || hi < 0) && Math.abs(b - a) > fl; out[m] = { a, b, d: b - a, lo, hi, verdict: !beyond ? 'tie' : (b > a) === !secs ? 'better' : 'worse' }; }
  return { closures: cls.length, floorPts: floor, measures: out };
}

// ---- real events ----
const lines = f => fs.existsSync(f + '.gz') ? zlib.gunzipSync(fs.readFileSync(f + '.gz')).toString('utf8').split('\n').filter(Boolean) : fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : null;
const shift = (d, n) => iso(Date.parse(d + 'T12:00:00Z') + n * 864e5).slice(0, 10);
const SITES = {
  yapton: { area: 'BM', clear: { 'BH72>AR12': 'up', 'BH73>BH75': 'down' }, td: (logs, d) => path.join(logs, 'sclass', `cclass-BM-${d}.jsonl`),
    closures(opt, days) { const ev = []; for (const d of days) for (const l of lines(path.join(opt.logs, 'sclass', `barrier-${d}.jsonl`)) || []) { const x = JSON.parse(l); if (x.crossing === 'YN' && (x.phase === 'LOWER_START' || x.phase === 'RAISE_START')) ev.push([Date.parse(x.feedTime || x.ts), x.phase]); }
      ev.sort((a, b) => a[0] - b[0]); const out = []; let s = null; for (const [ms, p] of ev) { if (p === 'LOWER_START') { if (s == null) s = ms; } else if (s != null) { out.push({ down: s, up: ms }); s = null; } } return out; } },
  portslade: { area: 'LA', clear: { '0004>0002': 'east', '0005>0007': 'west' }, td: (logs, d) => path.join(logs, 'td', `td-${d}.jsonl`),
    closures(opt) { if (!opt.truth) throw new Error('--truth FILE needed'); return fs.readFileSync(opt.truth, 'utf8').split('\n').filter(Boolean).map(l => { const x = JSON.parse(l); return { down: Date.parse(x.start), up: Date.parse(x.open) }; }).sort((a, b) => a.down - b.down); } } };
function realOf(site, opt, day) {
  const S = SITES[site], days = [shift(day, -1), day, shift(day, 1)], crossings = [];
  for (const d of days) for (const l of lines(S.td(opt.logs, d)) || []) { const x = JSON.parse(l), dir = x.event === 'CA' && S.clear[`${x.from}>${x.to}`]; if (dir) crossings.push({ hc: x.desc, dir, ms: Date.parse(x.ts) }); }
  if (!lines(S.td(opt.logs, day))) throw new Error(`no berth log for ${day}`);
  return { closures: S.closures(opt, days), crossings: crossings.sort((a, b) => a.ms - b.ms) };
}

function main() {
  const pos = [], opt = {}, argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else pos.push(argv[i]);
  const days = String(opt.days || '').split(',').filter(Boolean), entriesOf = dir => days.flatMap(d => zlib.gunzipSync(fs.readFileSync(path.join(dir, `${d}.entries.jsonl.gz`))).toString('utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
  if (pos[0] === 'compare') { console.log(JSON.stringify(compare(entriesOf(pos[1]), entriesOf(pos[2]), days.length), null, 1)); return; }
  const site = pos[0]; if (!SITES[site] || !days.length || !opt.dumps || !opt.page || !opt.logs || !opt.out) { console.error('usage: see the top of tools/replay/schedule-score.js'); process.exit(2); }
  require(path.resolve(opt.page, 'predict.js')); const PREDICT = globalThis.PREDICT;
  fs.mkdirSync(opt.out, { recursive: true });
  const dumpOf = d => { const f = path.join(opt.dumps, `${d}.page.jsonl.gz`); return fs.existsSync(f) ? PD.read(f) : null; };
  const S = SITES[site], routes = JSON.parse(fs.readFileSync(opt.routes || path.join(__dirname, '../../config/crossings', `${site}.routes.json`), 'utf8'));
  const all = [], per = {}, fwDir = path.join(opt.out, 'work'); fs.mkdirSync(fwDir, { recursive: true });
  for (const d of days) {
    const dump = dumpOf(d); if (!dump) throw new Error(`no dump for ${d}`);
    const { closures, crossings } = realOf(site, opt, d), truthEnd = site === 'portslade' ? closures[closures.length - 1].up : Infinity;
    const from = Math.max(Date.parse(d + 'T00:00:00Z'), opt.from ? Date.parse(opt.from) : 0, Math.ceil(dump.rows[0][0] / 1000) * 1000), to = Math.min(Date.parse(d + 'T00:00:00Z') + 864e5, opt.to ? Date.parse(opt.to) : Infinity, truthEnd, dump.end + 60e3);
    const args = { PREDICT, dump, next: to % 864e5 === 0 ? dumpOf(shift(d, 1)) : null, closures, crossings, from, to, truthEnd };
    let r = scoreDay(args), fw = null;
    if (!opt['no-false-warnings']) {   // score.js's own rule; the trains that joined one that crossed are then not false closures
      fs.writeFileSync(path.join(fwDir, `${d}.json`), JSON.stringify({ day: d, eps: r.eps, near: r.near, timeline: r.timeline }));
      fw = require('./score').falseWarnings({ dir: fwDir }, [d], { logs: opt['td-all'] || opt.logs, routes, area: S.area });
      const joined = new Set(fw.joined.map(x => { const [, i] = x.match(/^\S+ (\S+?):/) || []; const dir = Object.values(S.clear).find(z => z[0] === i.slice(4)); return `${i.slice(0, 4)}|${dir}`; }));
      if (joined.size) r = scoreDay({ ...args, joined });
    }
    fs.writeFileSync(path.join(opt.out, `${d}.entries.jsonl.gz`), zlib.gzipSync(r.entries.map(x => JSON.stringify(x)).join('\n') + '\n'));
    for (const e of r.entries) all.push(e);
    const { entries, timeline, eps, ...rest } = r; per[d] = { from: iso(from), to: iso(to), hours: (to - from) / 3600e3, ...rest, falseWarnings: fw && { trains: fw.soonTrains, secs: fw.soonSecs, ex: fw.ex, joined: fw.joined }, figures: figures(r.entries) };
    const g = per[d].figures; console.log(d, `trains ${r.scoredTrains} (+${r.outsideReal.length} outside) closures ${r.closures} | down ${g.down.score.toFixed(1)} up ${g.up.score.toFixed(1)} merge ${g.merge.score.toFixed(1)} | missed ${r.missed.length} never ${r.never.length} false ${r.falseDown.length} wrong ${fw ? fw.soonTrains : '-'} | cbo ${r.cbo.secs} s | no page ${r.noPage}`);
  }
  const hours = days.reduce((s, d) => s + per[d].hours, 0), sum = f => days.reduce((s, d) => s + f(per[d]), 0), n = hours / 24;
  const out = { site, days, equivalentDays: n, figures: figures(all), perDay: { trains: sum(x => x.scoredTrains) / n, closures: sum(x => x.closures) / n, missed: sum(x => x.missed.length) / n, never: sum(x => x.never.length) / n, falseDown: sum(x => x.falseDown.length) / n, wrongTrains: sum(x => x.falseWarnings ? x.falseWarnings.trains : 0) / n, closeBeforeOpenSecs: sum(x => x.cbo.secs) / n }, outsideReal: sum(x => x.outsideReal.length), per };
  fs.writeFileSync(path.join(opt.out, 'summary.json'), JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ ...out, per: undefined }, null, 1));
}
module.exports = { scoreDay, figures, compare, outside, pageAt, realOf, K, W };
if (require.main === module) main();
