'use strict';
/**
 * Scores replayed days (tools/replay/replay-day.js) in Rich's order of importance and states the launch checks
 * (crossing-launch ship gates) the replay decides. One arm (a launch: against the real barrier and the reference
 * crossing's launch figures), or two (a change: the new arm against the old, paired by real closure, with 95% ranges).
 * From ticket 07's scorers (~/rc-data/yapton: t25/t17score25.js, t07/bootd.js, t26/meas/score/boot.js,
 * t07/falsewarn2.js, t26/meas/score/wrongway-replay.js) with the crossing read from its files, plus the group check
 * (each crossing train's group in the app when it crossed, against the logic tool's group for the same closure).
 *
 * Measures (every one: what the PAGE showed, per second, against the real barrier; bands = how far ahead of the event):
 *   catching every closure  trains the page wasn't DOWN for 20 s before they crossed; closures never shown DOWN; barrier
 *                           down with the page not DOWN (at the start, minutes a day); page CLEAR, not even Closing soon
 *   false warnings          trains shown in the next closure (Closing soon or DOWN) that never crossed that way (a train
 *                           that joined one that did is credited); trains in a closure the wrong way after crossing
 *   barrier down            the next close the page shows (forecast trains included; a time already past reads "any
 *                           moment now", as the page says it): early >30 s = the barrier came down more than 30 s BEFORE
 *                           the time shown (% of seconds), average gap (s), late >60 s; better = lower, each
 *   barrier up              the barrier-up time shown: still down >10 s after it (%), average gap (s), up >10 s early (%)
 *   the page                full 90 s Closing soon before barrier down (% of closures); DOWN shown while the barrier was
 *                           up, before / after it (min a day); page = server every second (mismatched seconds)
 *   groups                  closures whose deciding train was in the same group in the app as in the tool
 *
 * usage: node tools/replay/score.js <crossing> --arm DIR --days YYYY-MM-DD,... [--vs DIR]
 *          --logs DIR                the logs the replay read (td-all/ for the false-warning joins)
 *          [--routes FILE] [--def FILE]   default config/crossings/<id>.routes.json and the definition the arm ran
 *          [--data FILE --ctx FILE]  the logic tool's data + context files: the group check (days inside its window)
 *          [--reference FILE]        the launch figures new crossings are held to (launch checks 2 and 3)
 *          [--no-clamp]              barrier down: score the time the server carries, not what the page says
 *          [--out FILE]              the report (markdown; default stdout)  [--json FILE] the numbers
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const ROOT = path.join(__dirname, '..', '..');

const DOWN_BANDS = ['0-1m', '1-2m', '2-5m', '5-8m'];
const UP_BANDS = [[0, 60, '0-1m'], [60, 120, '1-2m'], [120, 300, '2-5m'], [300, 480, '5-8m']];
const hms = s => new Date(s * 1000).toISOString().slice(11, 19);
const readJ = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const dayFile = (dir, d, ext = '.json') => path.join(dir, `${d}${ext}`);

// The same pseudo-random draws as ticket 07's scorers (seed 7), so their ranges are reproduced exactly.
const rng = () => { let seed = 7; return () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648; };

// ---- barrier down, from the per-second records (t07/bootd.js) ----
function barrierDown(arms, days, { clamp = true, col = 3 } = {}) {
  const [X, Y] = arms, cl = new Map();
  for (const arm of arms) for (const d of days) {
    for (const r of readJ(dayFile(arm.dir, d, '.d3.json'))) {
      let e = r[col]; if (e == null || !DOWN_BANDS.includes(r[1])) continue;
      if (clamp) { const [h, m, x] = r[4].split(':').map(Number); let rs = Date.parse(d + 'T00:00:00Z') / 1000 + h * 3600 + m * 60 + x;
        if (rs < r[0] - 43200) rs += 86400; e = Math.max(e, r[0] - rs); }
      const k = `${d}|${r[4]}`; let c = cl.get(k); if (!c) cl.set(k, c = {});
      const b = c[r[1]] || (c[r[1]] = Object.fromEntries(arms.map(a => [a.name, [0, 0, 0, 0]]))); const a = b[arm.name];
      a[0]++; a[1] += Math.abs(e); if (e > 30) a[2]++; if (e < -60) a[3]++;
    }
  }
  const keys = [...cl.keys()], perDay = keys.length / days.length, floorPts = 100 / perDay;
  const rate = (ks, band, arm) => { let n = 0, abs = 0, ea = 0, la = 0; for (const k of ks) { const b = cl.get(k)[band]; if (!b) continue; const a = b[arm]; n += a[0]; abs += a[1]; ea += a[2]; la += a[3]; }
    return n ? [100 * ea / n, abs / n, 100 * la / n] : [NaN, NaN, NaN]; };
  const rnd = rng(), out = { closures: keys.length, perDay, floorPts, bands: {} };
  for (const band of DOWN_BANDS) {
    const x = rate(keys, band, X.name), row = { [X.name]: x };
    if (Y) {
      const y = rate(keys, band, Y.name), dif = y.map((v, i) => v - x[i]), draws = [[], [], []];
      for (let i = 0; i < 400; i++) { const s = keys.map(() => keys[Math.floor(rnd() * keys.length)]); const a = rate(s, band, X.name), b = rate(s, band, Y.name); for (let j = 0; j < 3; j++) draws[j].push(b[j] - a[j]); }
      row[Y.name] = y;
      row.diff = dif.map((v, j) => { const s = draws[j].filter(Number.isFinite).sort((p, q) => p - q), lo = s[Math.floor(0.025 * s.length)], hi = s[Math.floor(0.975 * s.length)], fl = j === 1 ? 1 : floorPts;
        return { d: v, lo, hi, verdict: Math.abs(v) < fl || (lo <= 0 && hi >= 0) ? 'tie' : v < 0 ? 'better' : 'worse' }; });
    }
    out.bands[band] = row;
  }
  return out;
}

// ---- barrier up, from the timelines (t26/meas/score/boot.js) ----
function barrierUp(arms, days) {
  const [X, Y] = arms, per = {};
  for (const day of days) {
    const A = readJ(dayFile(X.dir, day)), Bd = Y ? readJ(dayFile(Y.dir, day)) : null;
    const byT = o => { const m = new Map(); for (const r of o.timeline) m.set(r[0], r); return m; };
    const TA = byT(A), TB = Bd ? byT(Bd) : null;
    const cl = row => (row[4] || []).find(x => x[1] > row[0] - 1) || (row[4] || [])[0];
    for (const [lo, up] of A.eps) for (const [a, b, name] of UP_BANDS) {
      const s = { x: { n: 0, m1: 0, gap: 0, m3: 0 }, y: { n: 0, m1: 0, gap: 0, m3: 0 } };
      for (let t = up - b + 1; t <= up - a; t++) { const ra = TA.get(t), rb = TB ? TB.get(t) : ra; if (!ra || !rb) continue; const ca = cl(ra), cb = cl(rb); if (!ca || !cb) continue;
        for (const [k, c] of [['x', ca], ['y', cb]]) { const e = c[1] - up; s[k].n++; s[k].gap += Math.abs(e); if (e < -10) s[k].m1++; if (e > 10) s[k].m3++; } }
      if (s.x.n) (per[name] || (per[name] = [])).push(s);
    }
  }
  const agg = (rows, k) => { let n = 0, m1 = 0, gap = 0, m3 = 0; for (const r of rows) { n += r[k].n; m1 += r[k].m1; gap += r[k].gap; m3 += r[k].m3; } return [100 * m1 / n, gap / n, 100 * m3 / n]; };
  const rnd = rng(), out = { bands: {} };
  for (const [, , name] of UP_BANDS) { const rows = per[name] || []; if (!rows.length) continue;
    const row = { closures: rows.length, [X.name]: agg(rows, 'x') };
    if (Y) { row[Y.name] = agg(rows, 'y');
      const d = []; for (let i = 0; i < 400; i++) { const s = []; for (let j = 0; j < rows.length; j++) s.push(rows[Math.floor(rnd() * rows.length)]); const p = agg(s, 'x'), q = agg(s, 'y'); d.push(q.map((v, k) => v - p[k])); }
      row.diff = [0, 1, 2].map(k => { const v = d.map(x => x[k]).sort((a, b) => a - b), dif = row[Y.name][k] - row[X.name][k], lo = v[10], hi = v[389];   // boot.js's own cut points
        return { d: dif, lo, hi, verdict: (lo <= 0 && hi >= 0) || Math.abs(dif) < (k === 1 ? 1 : 0) ? 'tie' : dif < 0 ? 'better' : 'worse' }; }); }
    out.bands[name] = row; }
  return out;
}

// ---- the page against the barrier, a day at a time (t25/t17score25.js) ----
const PAGE = [
  ['missed', 'trains not DOWN 20 s before crossing (a day)', o => o.missedTrains.length],
  ['neverDown', 'closures never shown DOWN (a day)', o => o.missedEps.length],
  ['downEarly', 'DOWN shown before the barrier came down (min a day)', o => o.downWhileUpSecs.early / 60],
  ['downLate', 'DOWN shown after it went up (min a day)', o => o.downWhileUpSecs.late / 60],
  ['notShownStart', 'barrier down, page not DOWN, at the start (min a day)', o => o.notShownSecs.start / 60],
  ['notShownEnd', '... at the end (min a day)', o => o.notShownSecs.end / 60],
  ['notSoon', '... page said CLEAR, not even Closing soon (min a day)', o => o.notShownSecs.notSoonEither / 60],
  ['full90', 'full 90 s warning before barrier down (% of closures)', o => 100 * o.soon.s90 / o.soon.n],
  ['mismatch', 'page != server (seconds a day)', o => (o.ship && o.ship.mismatch) || 0],
  ['inverted', 'a closure listed before the previous one ends (seconds a day)', o => o.invTicks || 0]];
function page(arm, days) {
  const O = days.map(d => readJ(dayFile(arm.dir, d)));
  const per = fn => O.reduce((s, o) => s + fn(o), 0) / O.length;
  return { per: Object.fromEntries(PAGE.map(([k, , fn]) => [k, per(fn)])),
    missedTrains: O.flatMap(o => o.missedTrains.map(x => `${o.day} ${x}`)), missedEps: O.flatMap(o => o.missedEps.map(x => `${o.day} ${x}`)),
    closures: O.reduce((s, o) => s + o.episodes, 0), unavailMin: O.reduce((s, o) => s + o.unavailMin, 0) };
}

// ---- false warnings (t07/falsewarn2.js v3) and the wrong way after crossing (t26/meas/score/wrongway-replay.js) ----
function falseWarnings(arm, days, { logs, routes, area }) {
  const adj = new Set(); for (const d of Object.values(routes.directions)) for (const r of d.routes) for (let i = 1; i < r.berths.length; i++) adj.add(`${r.berths[i - 1]}>${r.berths[i]}`);
  const tdOf = {};
  const td = day => tdOf[day] || (tdOf[day] = (() => {   // events in the crossing's areas: by descr, and its area's labels by berth
    const by = new Map(), ccAt = new Map(), areas = new Set(routes.areas);
    const f = path.join(logs, 'td-all', `td-all-${day}.jsonl.gz`);
    const text = fs.existsSync(f) ? zlib.gunzipSync(fs.readFileSync(f)).toString('utf8') : fs.readFileSync(f.replace(/\.gz$/, ''), 'utf8');
    for (const l of text.split('\n')) {
      const i = l.indexOf('"area_id":"'); if (i < 0 || !areas.has(l.substr(i + 11, 2))) continue; const r = JSON.parse(l); if (!r.descr) continue;
      const e = { ms: +r.time, type: r.type, area: r.area_id, from: r.from && `${r.area_id}:${r.from}`, to: r.to && `${r.area_id}:${r.to}` };
      (by.get(r.descr) || by.set(r.descr, []).get(r.descr)).push(e);
      if (r.area_id === area && r.type === 'CC_MSG') (ccAt.get(e.to) || ccAt.set(e.to, []).get(e.to)).push(e.ms); }
    return { by, ccAt }; })());
  // A train that JOINED one that crossed (strictly: cancelled in a berth with no step out, not seen again within 10 min,
  // nothing labelled in within 60 s, and the train it joined was standing one route step on since before it arrived).
  const joined = (day, hc, dirL, crossedAt) => {
    const { by, ccAt } = td(day); const ev = (by.get(hc) || []).filter(e => e.area === area);
    for (let i = 0; i < ev.length; i++) {
      if (ev[i].type !== 'CB_MSG' || !ev[i].from) continue;
      const K = ev[i].from, tc = ev[i].ms;
      if ((by.get(hc) || []).some(e => e.ms > tc && e.ms <= tc + 600e3)) continue;
      if ((ccAt.get(K) || []).some(t => t >= tc && t <= tc + 60e3)) continue;
      const inK = ev.slice(0, i).reverse().find(e => e.type === 'CA_MSG' && e.to === K);
      if (!inK || !inK.from) continue;
      for (const [y, yt] of crossedAt) {
        if (!y.endsWith(dirL) || y.slice(0, 4) === hc || yt <= tc) continue;
        const yev = (by.get(y.slice(0, 4)) || []).filter(e => e.area === area);
        const out = yev.find(e => e.type === 'CA_MSG' && e.ms >= tc - 90e3 && e.ms <= tc + 30e3 && adj.has(`${inK.from}>${e.from}`));
        if (!out) continue;
        const cameIn = yev.filter(e => e.ms < out.ms && (e.to === out.from)).pop();
        if (!cameIn || cameIn.ms > inK.ms) continue;
        return `joined ${y} (cancelled ${hms(tc / 1000)} behind it; it crossed ${hms(yt / 1000)})`;
      }
    }
    return null;
  };
  const R = { soonTrains: 0, soonSecs: 0, anyTrains: 0, anySecs: 0, joined: [], ex: [], wrongWay: 0, wrongWaySecs: 0, wrongWayEx: [] };
  let atMidnight = new Set();   // shown at 23:59:59: the same warning if shown again from 00:00:00 (counted once)
  for (const day of days) {
    const o = readJ(dayFile(arm.dir, day));
    const crossedAt = new Map(), times = new Map();
    const each = (l, fn) => { for (const [, up, lbl] of l) for (const x of lbl.split(',')) { const [id, ts] = x.split('@'); if (id) fn(id, ts ? +ts * 1000 : up * 1000); } }, at = (id, ms) => (times.get(id) || times.set(id, []).get(id)).push(ms / 1000);
    each(o.eps, (id, ms) => { crossedAt.set(id, ms); at(id, ms); }); each(o.near || [], at);   // near: the closures just over midnight, either side (schedule-score.js)
    // genuine if it crosses that way during the real closure in progress (+10 s: the old countdown tail), within 5 min
    // before, or within an hour after
    const realAt = t => o.eps.find(e => e[0] <= t && e[1] + 10 >= t);
    const crossesNear = (id, t) => { const Rr = realAt(t), from = Rr ? Math.min(Rr[0] - 60, t - 300) : t - 300; return (times.get(id) || []).some(x => x >= from && x <= t + 3600); };
    const soon = new Map(), any = new Map(), firstAt = new Map();
    for (const r of o.timeline) { const t = r[0], c = (r[4] || []).find(x => x[1] > t - 1); if (!c) continue;
      for (const tr of String(c[3] || '').split(',')) { const id = tr.split('/')[0]; if (!id || crossesNear(id, t)) continue;
        any.set(id, (any.get(id) || 0) + 1); if (c[0] - t <= 90) { soon.set(id, (soon.get(id) || 0) + 1); if (!firstAt.has(id)) firstAt.set(id, t); } } }
    const jc = new Map(); for (const id of new Set([...any.keys()])) { const j = joined(day, id.slice(0, 4), id.slice(4), crossedAt); if (j) jc.set(id, j); }
    for (const [id, v] of any) if (!jc.has(id)) { R.anyTrains++; R.anySecs += v; }
    const dayStart = Date.parse(`${day}T00:00:00Z`) / 1000, carried = id => atMidnight.has(id) && firstAt.get(id) === dayStart;
    for (const [id, v] of soon) { if (jc.has(id)) { R.joined.push(`${day} ${id}: ${jc.get(id)}`); continue; } if (!carried(id)) R.soonTrains++; R.soonSecs += v; R.ex.push(`${day} ${id} ${v} s from ${hms(firstAt.get(id))}${carried(id) ? ' (same warning as the night before)' : ''}`); }
    atMidnight = new Set(); { const last = o.timeline[o.timeline.length - 1]; const c = last && (last[4] || []).find(x => x[1] > last[0] - 1);
      if (c && c[0] - last[0] <= 90) for (const tr of String(c[3] || '').split(',')) atMidnight.add(tr.split('/')[0]); }
    // the wrong way after crossing (within 3 h), not then crossing that way
    const cross = new Map();
    for (const [, up, lbl] of o.eps) for (const x of lbl.split(',')) { const [id, ts] = x.split('@'); if (!id) continue; const hc = id.slice(0, 4); (cross.get(hc) || cross.set(hc, []).get(hc)).push({ d: id.slice(4), t: ts ? +ts : up }); }
    for (const v of cross.values()) v.sort((p, q) => p.t - q.t);
    const per = new Map();
    for (const r of o.timeline) { const t = r[0], seen = new Set();
      for (const c of r[4] || []) for (const tr of String(c[3] || '').split(',')) {
        const id = tr.split('/')[0]; if (!id || seen.has(id)) continue; seen.add(id);
        const hc = id.slice(0, 4), d = id.slice(4), cs = cross.get(hc) || [];
        const last = cs.filter(x => x.t < t).pop();
        if (!last || last.d === d || t - last.t > 3 * 3600) continue;
        if (crossesNear(id, t)) continue;
        const k = `${day} ${hc} crossed ${last.d} ${hms(last.t)}, then in a ${d} closure`;
        const g = per.get(k) || { secs: 0, first: t }; g.secs++; per.set(k, g); } }
    for (const [k, g] of per) { R.wrongWay++; R.wrongWaySecs += g.secs; R.wrongWayEx.push(`${k} from ${hms(g.first)}, ${g.secs} s`); }
  }
  return R;
}

// ---- groups: the app's group against the tool's for the same closure ----
// Barrier down: the closure's first train (the tool's record), its group in the app the last second before the real
// barrier came down (the group that decided the close shown until then), split as tools/check-groups.js splits it: the
// train had struck the split's berth by then (its facts are known: the groups should agree), or not yet (the app was
// still estimating; the barrier was down before the facts were in, so its group no longer changed anything: shown, not
// a measure). Barrier up: the closure's last train, its group in the app when it crossed.
function groupCheck(arm, days, { def, routes, D, CX }) {
  const F = require(path.join(ROOT, 'src', 'groups', 'facts'));
  const { compileLogic } = require(path.join(ROOT, 'src', 'groups', 'logic'));
  const { logic } = compileLogic(def, routes);
  if (!logic) return { error: 'the groups block is refused' };
  const lon = ms => new Date(ms).toLocaleString('sv-SE', { timeZone: 'Europe/London' }).slice(0, 10);
  const want = new Set(days), byStart = new Map();
  D.closures.forEach((c, ci) => { if (c[2] && want.has(lon(c[0] * 1000))) byStart.set(c[0], ci); });
  const tally = new Map(), diffs = []; let notInData = 0, noLive = 0;
  const add = (key, same, late, msg) => { const a = tally.get(key) || { n: 0, same: 0, nLate: 0, sameLate: 0 };
    if (late) { a.nLate++; if (same) a.sameLate++; } else { a.n++; if (same) a.same++; else diffs.push(msg); } tally.set(key, a); };
  for (const day of days) {
    const o = readJ(dayFile(arm.dir, day)), gc = readJ(dayFile(arm.dir, day, '.gclear.json'));
    const gdF = dayFile(arm.dir, day, '.gdown.json'), gd = fs.existsSync(gdF) ? new Map(readJ(gdF).map(([sec, rows]) => [sec, rows])) : null;
    for (const [lower, , lbl] of o.eps) {
      const trains = lbl.split(',').filter(Boolean).map(x => { const [id, ts] = x.split('@'); return { hc: id.slice(0, 4), dir: id.slice(4), t: +ts }; }).sort((a, b) => a.t - b.t);
      if (!trains.length) continue;
      let ci = null; for (let s = lower - 3; s <= lower + 3 && ci == null; s++) if (byStart.has(s)) ci = byStart.get(s);
      if (ci == null) { notInData++; continue; }
      const c = D.closures[ci];
      for (const mode of ['down', 'up']) {
        const by = mode === 'down' ? 'close' : 'open', t = by === 'close' ? c[3] : (c[4] || c[3]), byI = by === 'open' && c[4] ? 'open' : 'close';
        if (!t) continue;
        const dir = D.dirs[t[0]].key, type = D.types[t[1]], hc = D.headcodes[t[2]], T = logic.dirs[dir] && logic.dirs[dir].types[type], S = T && T[mode];
        if (!S) continue;
        const posA = F.berthPos(D, S.cs.atBerth) ?? -1;
        const tool = F.groupOfRecord(S.cs, F.itemOf(D, CX, c, ci, byI, posA)).group;
        const key = `${dir} ${type} ${mode === 'down' ? 'barrier down' : 'barrier up'}`;
        let app = null, late = false, appType = null;
        if (mode === 'down') {
          if (!gd) { noLive++; continue; }
          let rows = null; for (let s = lower - 3; s <= lower + 3 && !rows; s++) rows = gd.get(s) || null;
          const r = rows && rows.find(x => x[1] === dir && (x[0] === hc || String(x[4] || '').split('/').includes(hc)));
          if (!r) { noLive++; continue; }
          app = r[3]; appType = r[2];
          let strikeA = null; for (let k = 5; k < t.length; k += 2) if (t[k] === posA) { strikeA = t[k + 1]; break; }
          late = strikeA == null || strikeA >= 0;   // never struck it, or struck it after the barrier came down
        } else {
          const tr = trains[trains.length - 1], live = gc.find(g => g[0] === tr.hc && g[1][0] === tr.dir && Math.abs(g[2] - tr.t) <= 5);
          if (!live) { noLive++; continue; }
          app = live[5]; appType = live[3];
        }
        add(key, app === tool, late, `${day} ${hms(lower)} ${hc}: ${key}: tool ${tool}, app ${app}${appType && appType !== type ? ` (app reads it as ${appType})` : ''}`);
      }
    }
  }
  return { tally: Object.fromEntries([...tally].sort()), diffs, notInData, noLive };
}

// ---- the report ----
const f1 = x => (x >= 0 ? '+' : '') + x.toFixed(1);
const pct = x => Number.isFinite(x) ? x.toFixed(1) + '%' : '-';
function report({ id, days, arms, down, up, pg, fw, groups, reference, gates }) {
  const [X, Y] = arms, L = [];
  L.push(`# Replay check: ${id}, ${days[0]} to ${days[days.length - 1]} (${days.length} days, ${down.closures} real closures)`, '');
  L.push(`Arms: ${arms.map(a => `**${a.name}** (${a.dir})`).join(' vs ')}. Everything is what the page showed, every second, against the real barrier.`, '');
  if (gates) { L.push('## Launch checks', '', '| Check | Bar | Result | |', '|---|---|---|---|');
    for (const g of gates) L.push(`| ${g.name} | ${g.bar} | ${g.result} | ${g.verdict} |`); L.push(''); }
  L.push('## 1. Catching every closure', '', `| per day | ${arms.map(a => a.name).join(' | ')} |`, `|---|${arms.map(() => '---').join('|')}|`);
  for (const [k, lab] of PAGE.slice(0, 7).map(([k, lab]) => [k, lab])) L.push(`| ${lab} | ${arms.map(a => pg[a.name].per[k].toFixed(2)).join(' | ')} |`);
  for (const a of arms) if (pg[a.name].missedTrains.length || pg[a.name].missedEps.length) L.push('', `${a.name}: missed ${pg[a.name].missedTrains.join('; ') || 'none'}; never shown DOWN ${pg[a.name].missedEps.join('; ') || 'none'}`);
  L.push('', '## 2. False warnings', '', `| | ${arms.map(a => a.name).join(' | ')} |`, `|---|${arms.map(() => '---').join('|')}|`);
  L.push(`| trains shown Closing soon / DOWN that never crossed that way | ${arms.map(a => `${fw[a.name].soonTrains} (${fw[a.name].soonSecs} s)`).join(' | ')} |`);
  L.push(`| trains in a closure the wrong way after crossing | ${arms.map(a => `${fw[a.name].wrongWay} (${fw[a.name].wrongWaySecs} s)`).join(' | ')} |`);
  for (const a of arms) if (fw[a.name].ex.length) L.push('', `${a.name}: ${fw[a.name].ex.join('; ')}`);
  L.push('', `## 3. Barrier down (the next close shown, forecast trains included${down.clamp ? '; a past time = "any moment now"' : ''})`, '',
    `Order of importance: early >30 s, then average gap, then late >60 s; lower is better. ${down.closures} closures, ${down.perDay.toFixed(0)} a day (floor ${down.floorPts.toFixed(2)} points, 1 s).`, '');
  L.push(`| ahead | ${arms.map(a => `${a.name}: early >30 / gap / late >60`).join(' | ')}${Y ? ' | difference (95% range) |' : ' |'}`, `|---|${arms.map(() => '---').join('|')}${Y ? '|---|' : '|'}`);
  for (const b of DOWN_BANDS) { const r = down.bands[b]; if (!r) continue;
    L.push(`| ${b} | ${arms.map(a => `${pct(r[a.name][0])} / ${r[a.name][1].toFixed(0)} s / ${pct(r[a.name][2])}`).join(' | ')}${Y ? ` | ${r.diff.map((x, j) => `${f1(x.d)} [${f1(x.lo)}, ${f1(x.hi)}] ${x.verdict}`).join(' · ')} |` : ' |'}`); }
  L.push('', '## 4. Barrier up (the barrier starting to rise)', '', 'Order: still down >10 s after the time shown, average gap, up >10 s before it; lower is better.', '');
  L.push(`| ahead | closures | ${arms.map(a => `${a.name}: down >10 / gap / up >10 early`).join(' | ')}${Y ? ' | difference (95% range) |' : ' |'}`, `|---|---|${arms.map(() => '---').join('|')}${Y ? '|---|' : '|'}`);
  for (const [, , b] of UP_BANDS) { const r = up.bands[b]; if (!r) continue;
    L.push(`| ${b} | ${r.closures} | ${arms.map(a => `${pct(r[a.name][0])} / ${r[a.name][1].toFixed(0)} s / ${pct(r[a.name][2])}`).join(' | ')}${Y ? ` | ${r.diff.map(x => `${f1(x.d)} [${f1(x.lo)}, ${f1(x.hi)}] ${x.verdict}`).join(' · ')} |` : ' |'}`); }
  L.push('', '## 5. The page', '', `| per day | ${arms.map(a => a.name).join(' | ')} |`, `|---|${arms.map(() => '---').join('|')}|`);
  for (const [k, lab] of PAGE.slice(7).map(([k, lab]) => [k, lab])) L.push(`| ${lab} | ${arms.map(a => pg[a.name].per[k].toFixed(2)).join(' | ')} |`);
  L.push(`| live data unavailable (min over the days) | ${arms.map(a => pg[a.name].unavailMin.toFixed(1)).join(' | ')} |`);
  if (groups) { L.push('', '## 6. Groups: the app when the train crossed vs the logic tool, same closure', '');
    for (const a of arms) { const g = groups[a.name]; if (!g) continue; if (g.error) { L.push(`${a.name}: ${g.error}`); continue; }
      const sum = f => Object.values(g.tally).reduce((s, x) => s + x[f], 0), n = sum('n'), same = sum('same'), nl = sum('nLate'), sl = sum('sameLate');
      L.push(`${a.name}: ${same} of ${n} the same (${(100 * same / Math.max(1, n)).toFixed(2)}%) where the facts were in before the barrier came down (barrier up: when the last train crossed)${g.notInData ? `; ${g.notInData} closures not in the tool's data` : ''}${g.noLive ? `; ${g.noLive} with no live group` : ''}.`,
        `Barrier down with the train not yet at its split's berth (the app still estimating; its group no longer changed the close): ${sl} of ${nl} the same.`, '');
      for (const [k, x] of Object.entries(g.tally)) if (x.same < x.n) L.push(`- ${k}: ${x.same} / ${x.n}`);
      if (g.diffs.length) L.push('', ...g.diffs.slice(0, 20).map(d => `  - ${d}`), g.diffs.length > 20 ? `  - ... and ${g.diffs.length - 20} more` : ''); } }
  if (reference) L.push('', `Reference for the launch checks: ${reference.crossing}, ${reference.from} to ${reference.to} (${reference.source}).`);
  return L.join('\n') + '\n';
}

// The trains cancelled, or changed to start beyond the crossing, before they were due here and not put back, from the replays' records (replay-day.js `cancelled`).
const LISTED_SECS = 5;   // the page may take a moment to lose it
function cancelledTrains(arm, days) {
  const without = [], trains = [];
  for (const d of days) {
    const f = dayFile(arm.dir, d); if (!fs.existsSync(f)) continue;
    const c = readJ(f).cancelled;
    if (!c || c.days < 3 || !c.messages) { without.push(d); continue; }
    for (const t of c.trains) if (!t.reinstated && t.cancelled < (t.crossed || t.booked)) trains.push({ day: d, ...t });
  }
  const at = ms => new Date(ms).toISOString().slice(11, 16), name = t => `${t.day} ${t.headcode} due ${at(t.booked)}`;
  return { without, trains, listed: trains.filter(t => t.listedSecs > LISTED_SECS).map(t => `${name(t)}, ${t.listedSecs} s`), ran: trains.filter(t => t.crossed).map(name) };
}

// Trains standing still on their way in, over the days: replay-day.js's `standing`, added up; the days without it.
function standingTrains(arm, days) {
  const sum = {}, without = [];
  for (const d of days) { const f = dayFile(arm.dir, d), x = fs.existsSync(f) ? readJ(f).standing : null; if (!x) { without.push(d); continue; } for (const [k, v] of Object.entries(x)) sum[k] = (sum[k] || 0) + v; }
  return { ...sum, without };
}
const DELAYED_MIN_SECS = 300, DELAYED_RIGHT = 80;   // at least 5 min of "Delayed" to judge; the live crossings, 18-30 Dec 2026: 92% (Portslade), 100%, 100%

// The launch checks the replay decides (crossing-launch ship gates), one arm against the reference crossing's launch figures.
function launchChecks({ arm, days, down, up, pg, fw, reference }) {
  const G = [], p = pg[arm.name].per;
  // (A closure listed before the previous one ends is the server's list order, which the page handles since 7dd96cb:
  // shown in section 5, not a bar.)
  G.push({ name: '5. Replay integrity', bar: '0 trains missed, page = server every second',
    result: `missed ${p.missed.toFixed(2)}/day, page != server ${p.mismatch.toFixed(2)} s/day`, verdict: p.missed === 0 && p.mismatch === 0 ? 'PASS' : 'FAIL' });
  G.push({ name: '8. Every closure caught (timetabled or not)', bar: '0 closures never shown DOWN', result: `${pg[arm.name].missedEps.length}`, verdict: pg[arm.name].missedEps.length ? 'FAIL' : 'PASS' });
  G.push({ name: '7. False warnings measured and shown', bar: 'counted, shown in section 2', result: `${fw[arm.name].soonTrains} trains, ${fw[arm.name].soonSecs} s`, verdict: 'PASS' });
  // Trains cancelled on the day (live-crossings ticket 16), or changed to start beyond the crossing (ticket 19): off the page once cancelled, unless the berths have them. That one
  // that ran all the same was still caught is checks 5 and 8, over every train that crossed.
  if (days) {
    const c = cancelledTrains(arm, days), n = c.trains.length, st = c.trains.filter(t => t.starts).length;
    G.push({ name: '14. Cancelled trains off the page', bar: 'every day replayed with its cancellations; none listed once cancelled',
      result: c.without.length ? `no cancellations, or none of the changes of start, in the logs for ${c.without.join(', ')}` : `${n} cancelled${st ? ` or starting beyond the crossing (${st})` : ''} before due, ${c.listed.length} still listed${c.listed.length ? ` (${c.listed.join('; ')})` : ''}, ${c.ran.length} ran all the same${c.ran.length ? ` (${c.ran.join('; ')})` : ''}`,
      verdict: c.without.length || c.listed.length ? 'FAIL' : 'PASS' });
    // Trains the signalling has standing still (live-crossings ticket 20): never "Not yet seen", and "Delayed" only when they are.
    const s = standingTrains(arm, days), share = s.delayedScored ? 100 * s.delayedRight / s.delayedScored : null, few = !(s.delayedScored >= DELAYED_MIN_SECS), m = x => (x / 60).toFixed(1);
    G.push({ name: '15. Trains standing still', bar: `none reads "Not yet seen"; "Delayed" right ${DELAYED_RIGHT}% of the time or more`,
      result: s.without.length ? `not recorded for ${s.without.join(', ')} (replayed by an older replay-day.js)` : `"Not yet seen" ${s.notSeen} s; "Delayed" ${m(s.delayed)} min${share === null ? '' : `, the barrier 1 min or more late for ${pct(share)} of it`}${few ? ' (too little to judge)' : ''}; kept their time ${m(s.kept)} min${s.keptScored ? `, within 2 min for ${pct(100 * s.keptRight / s.keptScored)}` : ''}`,
      verdict: s.without.length || s.notSeen ? 'FAIL' : !few && share < DELAYED_RIGHT ? 'STOP: bring it to Rich' : 'PASS' });
  }
  if (reference) {
    const floor = down.floorPts;
    const cmp = (lab, mine, ref) => { const worse = mine.map((v, i) => v - ref[i] > floor); return { name: lab, bar: `no worse than ${reference.crossing} at launch by more than 1 closure a day (${floor.toFixed(2)} points)`,
      result: `0-1 min ${pct(mine[0])} (${reference.crossing} ${pct(ref[0])}), 1-2 min ${pct(mine[1])} (${pct(ref[1])})`, verdict: worse.some(Boolean) ? 'STOP: bring it to Rich' : 'PASS' }; };
    G.push(cmp('2. Barrier down: early >30 s, last 2 min', DOWN_BANDS.slice(0, 2).map(b => down.bands[b][arm.name][0]), reference.down.early30));
    G.push(cmp('3. Barrier up: still down >10 s, last 2 min', UP_BANDS.slice(0, 2).map(([, , b]) => up.bands[b][arm.name][0]), reference.up.down10));
  }
  return G;
}

function score(o) {
  const arms = [{ name: o.armName || path.basename(o.arm), dir: o.arm }];
  if (o.vs) arms.unshift({ name: o.vsName || path.basename(o.vs), dir: o.vs });   // the baseline first: differences = new - old
  const down = barrierDown(arms, o.days, { clamp: o.clamp !== false }); down.clamp = o.clamp !== false;
  const up = barrierUp(arms, o.days);
  const pg = Object.fromEntries(arms.map(a => [a.name, page(a, o.days)]));
  const fw = Object.fromEntries(arms.map(a => [a.name, falseWarnings(a, o.days, { logs: o.logs, routes: o.routes, area: o.def.td.area })]));
  const groups = o.D ? Object.fromEntries(arms.map(a => [a.name, groupCheck(a, o.days, { def: o.def, routes: o.routes, D: o.D, CX: o.CX })])) : null;
  const gates = o.vs ? null : launchChecks({ arm: arms[0], days: o.days, down, up, pg, fw, reference: o.reference });
  return { arms, down, up, pg, fw, groups, gates, text: report({ id: o.id, days: o.days, arms, down, up, pg, fw, groups, reference: o.reference, gates }) };
}

if (require.main === module) {
  const pos = [], opt = {}; const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else pos.push(argv[i]); }
  const id = pos[0];
  if (!id || !opt.arm || !opt.days || !opt.logs) { console.error('usage: node tools/replay/score.js <crossing> --arm DIR --days a,b,... --logs DIR [--vs DIR] [--routes FILE] [--def FILE] [--data FILE --ctx FILE] [--reference FILE] [--no-clamp] [--out FILE] [--json FILE]'); process.exit(2); }
  const days = String(opt.days).split(',');
  const cfg = f => path.join(ROOT, 'config', 'crossings', f);
  const first = readJ(dayFile(opt.arm, days[0]));
  const def = readJ(opt.def || first.definition || cfg(`${id}.json`));
  const res = score({ id, days, arm: opt.arm, vs: opt.vs || null, logs: opt.logs, def, routes: readJ(opt.routes || cfg(`${id}.routes.json`)),
    D: opt.data ? readJ(opt.data) : null, CX: opt.ctx ? readJ(opt.ctx) : null, reference: opt.reference ? readJ(opt.reference) : null, clamp: !opt['no-clamp'] });
  if (opt.out) fs.writeFileSync(opt.out, res.text); else process.stdout.write(res.text);
  if (opt.json) fs.writeFileSync(opt.json, JSON.stringify({ arms: res.arms, down: res.down, up: res.up, page: res.pg, falseWarnings: res.fw, groups: res.groups, gates: res.gates }, null, 1));
  if (res.gates && res.gates.some(g => g.verdict !== 'PASS')) process.exitCode = 1;
}

module.exports = { score, barrierDown, barrierUp, page, falseWarnings, groupCheck, launchChecks, cancelledTrains };
