#!/usr/bin/env node
'use strict';
/**
 * Which trains share a closure: when the barrier stays down between trains (crossing-launch CLOSURE-SHARING.md).
 * The rule (Rich, 13 Dec 2026): keep the barrier closed if the first train's PLANNED barrier-up and the next train's
 * PLANNED barrier-down are less than x seconds apart. This reads x off the crossing's history, without a replay:
 *
 *   1. every pair of trains crossing one after the other in the logic tool's data file: the gap the logic plans between
 *      the first train's barrier-up (its clear step + its type's or group's lag, to the barrier starting to rise) and
 *      the next train's barrier-down (its group's trigger strike + offset), and whether the real barrier stayed down
 *      for both (one real closure: KEPT) or went up between them (RAISED);
 *   2. per kind of pair (opposite, same direction): the share kept by gap band;
 *   3. x scanned every second from 0 s up, until it is more than 10% worse in total than the best so far: the pairs a
 *      day the rule gets wrong each way (called two closures but the barrier stayed down: without the barrier in the
 *      feed the page says open while it is down; called one but the barrier went up); the best x (the fewest wrong) and
 *      the CHOSEN x, the lowest whose total is within 5% of the best (Rich, 13 Dec 2026);
 *   4. where the barrier is in the feed (the definition has liveBarrier): the same for holdForNextSecs.beforeUp (every
 *      pair) and holdForNextSecs.overdue (the pairs whose barrier was still down 10 s after the first train's planned
 *      barrier-up).
 *
 * The groups are the tool's own (src/groups/facts.js on the record, as the tool's page reads it; tools/check-groups.js
 * proves the app gives the same). The tool's record keeps each closure's first and last train: the second train of a
 * two-train closure is read as the tool reads a closure's last train, the first as it reads a first train. Pairs inside
 * closures of three or more trains, and closures flagged long (1) or in a signalling-data gap (4), are left out and
 * counted. The engine merges when the gap is x or LESS (timing.mergeOppositeMaxGapSecs), and the same direction only
 * when the two overlap (gap below 0): the counts use the same tests. They leave out the engine's queue hold (a train
 * behind another in the same direction is held, and a held close never merges), so for the same direction the rows that
 * keep it closed overstate what the page would do.
 *
 * usage: node tools/closure-sharing.js <definition.json> <routes.json> <data.json> <ctx.json>
 *          [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json FILE] [--combinations] [--examples N]
 *          [--write FILE --pick opposite=N,same=never|overlap[,beforeUp=N,overdue=N] --decided "Rich, <date>"]
 *   definition  with its groups block (tools/write-logic.js or tools/write-definition.js); data / ctx = the tool's files
 *   --examples N    the latest N pairs per setting where today's x and the chosen x disagree, as clock times
 *   --combinations  step 7 as well: is a separate x per combination of the two trains worth it (slower)
 *   --write     after Rich's pick: the holds file tools/write-definition.js reads (config/crossings/<id>.holds.json),
 *               with the counts behind it as its _provenance
 */
const fs = require('fs');
const F = require('../src/groups/facts');
const { compileLogic } = require('../src/groups/logic');
const { SHARES } = require('../src/same-way');

const KEPT_LONG = 1, DATA_GAP = 4;
const BANDS = [[-Infinity, -30], [-30, 0], [0, 15], [15, 30], [30, 45], [45, 60], [60, 90], [90, 120], [120, 180], [180, Infinity]];
const STOP_WORSE = 0.10, PICK_WITHIN = 0.05, MAX_X = 900;   // Rich, 13 Dec 2026: scan until 10% worse; pick the lowest within 5%
const londonDay = sec => new Date(sec * 1000).toLocaleString('sv-SE', { timeZone: 'Europe/London' }).slice(0, 10);

// The first strike (seconds from the closure's start) of a train into a berth id, or null.
function strikeInto(D, t, id) {
  for (let j = 5; j < t.length; j += 2) if (D.berths[t[j]] === id) return t[j + 1];
  return null;
}

// One train's planned barrier-down / barrier-up (epoch ms), as the logic plans them. t = the train's record, mode =
// 'close' (it is its closure's first train) or 'open' (its last), so the tool reads its facts as it reads that train.
function plannedDown(D, CX, logic, c, ci, mode) {
  const t = mode === 'close' ? c[3] : (c[4] || c[3]);
  const dir = D.dirs[t[0]].key, T = logic.dirs[dir] && logic.dirs[dir].types[D.types[t[1]]];
  if (!T) return null;
  let close = T.close, group = null;
  if (T.down) {
    const posA = F.berthPos(D, T.down.cs.atBerth) ?? -1;
    group = F.groupOfRecord(T.down.cs, F.itemOf(D, CX, c, ci, mode, posA)).group;
    if (group && T.down.groups[group] && T.down.groups[group].close) close = T.down.groups[group].close;
  }
  if (!close) return null;
  const s = strikeInto(D, t, close.id);
  return s == null ? null : { ms: (c[0] + s + close.offsetSecs) * 1000, group, rule: `${close.berth}${close.offsetSecs < 0 ? '' : '+'}${close.offsetSecs}` };
}
function plannedUp(D, CX, logic, c, ci, mode) {
  const t = mode === 'close' ? c[3] : (c[4] || c[3]);
  const d = D.dirs[t[0]], T = logic.dirs[d.key] && logic.dirs[d.key].types[D.types[t[1]]];
  if (!T) return null;
  let lag = T.lagSecs, group = null;
  if (T.up) {
    const posA = F.berthPos(D, T.up.cs.atBerth) ?? -1;
    group = F.groupOfRecord(T.up.cs, F.itemOf(D, CX, c, ci, mode, posA)).group;
    if (group && T.up.groups[group] && typeof T.up.groups[group].lagSecs === 'number') lag = T.up.groups[group].lagSecs;
  }
  const s = strikeInto(D, t, d.clear.to);
  return s == null || typeof lag !== 'number' ? null : { ms: (c[0] + s + lag) * 1000, group };
}

// Step 1: the pairs. Returns { pairs, days, left } (left = what was left out, by reason).
function pairsOf(D, CX, logic, { fromDay = null, toDay = null } = {}) {
  const rise = (D.generated && D.generated.barrierRise && D.generated.barrierRise.secs) || 0;
  const pairs = [], days = new Set(), left = { flagged: 0, inside3: 0, noPlan: 0 };
  let prev = null;
  D.closures.forEach((c, ci) => {
    const day = londonDay(c[0]);
    if ((fromDay && day < fromDay) || (toDay && day > toDay)) { prev = null; return; }
    if (c[8] & (KEPT_LONG | DATA_GAP)) { left.flagged++; prev = null; return; }
    if (!c[2]) return;                                     // a closure no train crossed: the barrier went up and down
    days.add(day);
    const hc = t => `${D.headcodes[t[2]]}${D.dirs[t[0]].key[0]}`;
    const add = (A, aMode, B, bMode, kept, upSecs) => {
      const tA = aMode === 'close' ? A.c[3] : (A.c[4] || A.c[3]), tB = bMode === 'close' ? B.c[3] : (B.c[4] || B.c[3]);
      const up = plannedUp(D, CX, logic, A.c, A.ci, aMode), down = plannedDown(D, CX, logic, B.c, B.ci, bMode);
      const aDown = plannedDown(D, CX, logic, A.c, A.ci, aMode);   // the first train's own barrier-down group (for splits by pair)
      if (!up || !down) { left.noPlan++; return; }
      // Was the barrier still down 10 s after the first train's planned barrier-up? (holdForNextSecs.overdue)
      const riseStartMs = (A.c[0] + A.c[1] - rise) * 1000;
      pairs.push({ at: (A.c[0] + tA[3]) * 1000, a: hc(tA), b: hc(tB), kind: tA[0] === tB[0] ? 'same' : 'opposite',
        aType: D.types[tA[1]], bType: D.types[tB[1]], aDir: D.dirs[tA[0]].key, bDir: D.dirs[tB[0]].key,
        gap: Math.round((down.ms - up.ms) / 1000), kept, upSecs, stillDown: kept || riseStartMs > up.ms + 10e3,
        plannedUpMs: up.ms, plannedDownMs: down.ms, downRule: down.rule, downGroup: down.group, aGroup: aDown ? aDown.group : null });
    };
    if (prev) add(prev, 'open', { c, ci }, 'close', false, c[7] == null ? null : c[7] + rise);
    if (c[2] === 2) add({ c, ci }, 'close', { c, ci }, 'open', true, 0);
    if (c[2] >= 3) left.inside3 += c[2] - 1;
    prev = { c, ci };
  });
  return { pairs, days: days.size, left };
}

// Steps 2 and 3 for one set of pairs: the table by gap band, and x scanned second by second (Rich, 13 Dec 2026): from
// 0 s up, every second, until x is more than STOP_WORSE worse in total than the best so far; the best = the fewest
// wrong; the CHOSEN x = the lowest within PICK_WITHIN of the best. keep(gap, x) is the engine's test. `today` (a number,
// or 'overlap') is counted as well, wherever it lies. "never" and "only when they overlap" are counted for information.
function score(pairs, days, strict = false, today = null) {
  const bands = BANDS.map(([lo, hi]) => { const r = pairs.filter(p => p.gap >= lo && p.gap < hi);
    return { lo, hi, n: r.length, kept: r.filter(p => p.kept).length }; });
  const per = n => Math.round(100 * n / Math.max(1, days)) / 100;
  // Sorted gaps with running sums, so each x is a lookup (the combination check scores thousands of subsets).
  const K = pairs.filter(p => p.kept).map(p => p.gap).sort((a, b) => a - b), R = pairs.filter(p => !p.kept).sort((a, b) => a.gap - b.gap);
  const Rg = R.map(p => p.gap), kTail = [0], rHead = [0];
  for (let i = K.length - 1; i >= 0; i--) kTail.unshift(kTail[0] + Math.max(0, K[i]));        // kTail[i] = gap seconds of K[i..]
  for (const p of R) rHead.push(rHead[rHead.length - 1] + (p.upSecs || 0));                   // rHead[i] = up seconds of R[..i-1]
  const bound = (a, x, upper) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (upper ? a[m] <= x : a[m] < x) lo = m + 1; else hi = m; } return lo; };
  // keep(gap, x): gap <= x (the engine's opposite-direction test), or gap < x when strict (same direction: 0 = overlap only).
  const at = (x, xs = x, st = strict) => {
    const ik = x === -Infinity ? 0 : bound(K, xs, !st), ir = x === -Infinity ? 0 : bound(Rg, xs, !st);
    const ok = K.length - ik, cu = ir;
    return { x, wrong: ok + cu, openKeptPerDay: per(ok), openKeptMinPerDay: per(kTail[ik] / 60), closedUpPerDay: per(cu), closedUpMinPerDay: per(rHead[ir] / 60), wrongPerDay: per(ok + cu) };
  };
  const scan = [];
  let min = Infinity;
  for (let x = 0; x <= MAX_X; x++) {
    const r = at(x); scan.push(r);
    if (r.wrong < min) min = r.wrong; else if (r.wrong > min * (1 + STOP_WORSE)) break;
  }
  const best = scan.reduce((b, r) => (r.wrong < b.wrong ? r : b));
  const chosen = scan.find(r => r.wrong <= best.wrong * (1 + PICK_WITHIN));
  const never = { ...at(-Infinity), x: 'never' }, overlap = at('overlap', 0, true);
  const info = [never, overlap];
  const todayRow = today === 'overlap' ? overlap : today === 'never' ? never : typeof today === 'number' ? (scan.find(r => r.x === today) || at(today)) : null;
  // Where the kept share crosses half: the first band (from the smallest gaps) with under half kept.
  const half = bands.find(b => b.n && b.kept / b.n < 0.5);
  return { n: pairs.length, kept: pairs.filter(p => p.kept).length, bands, scan, info, today: todayRow, best: best.x, chosen: chosen.x,
    scannedTo: scan[scan.length - 1].x, halfBand: half ? [half.lo, half.hi] : null };
}

// Step 7: is a separate x per COMBINATION of the two trains worth it (Rich, 13 Dec 2026: the timing is between paired
// trains, so every combination)? Every day is tested with x chosen from the other days (whole days in up to FOLDS
// folds, so all days serve for both choosing and testing): one x for all against a separate x per combination, for four
// splits (first train's type or group, next train's type or group) at three minimums (a combination keeps the one x
// unless its choosing days have that many pairs with a gap from -30 to 120 s). Paired by day, RESAMPLES draws of the
// days give the 95% range of the difference. Worth showing Rich only if a split saves more than PICK_WITHIN at every
// minimum with its range wholly below zero.
const FOLDS = 30, RESAMPLES = 2000, MINIMUMS = [20, 50, 100], VALUES_MIN = 50;
const SPLITS = {
  'type > type': p => `${p.aDir} ${p.aType} > ${p.bDir} ${p.bType}`,
  'group > group': p => `${p.aDir} ${p.aType} ${p.aGroup || '-'} > ${p.bDir} ${p.bType} ${p.downGroup || '-'}`,
  'type > group': p => `${p.aDir} ${p.aType} > ${p.bDir} ${p.bType} ${p.downGroup || '-'}`,
  'group > type': p => `${p.aDir} ${p.aType} ${p.aGroup || '-'} > ${p.bDir} ${p.bType}`,
};
function combinations(pairs, { folds = FOLDS, minimums = MINIMUMS, resamples = RESAMPLES } = {}) {
  const dayMemo = new Map(pairs.map(p => [p, new Date(p.at).toLocaleString('sv-SE', { timeZone: 'Europe/London' }).slice(0, 10)]));
  const dayOf = p => dayMemo.get(p);
  const days = [...new Set(dayMemo.values())].sort(), nf = Math.min(folds, days.length), foldOf = new Map(days.map((d, i) => [d, i % nf]));
  const foldP = new Map(pairs.map(p => [p, foldOf.get(dayMemo.get(p))]));
  const wrong = (p, x) => ((p.kept ? p.gap > x : p.gap <= x) ? 1 : 0);
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const near = g => g.filter(p => p.gap >= -30 && p.gap <= 120).length;
  const rows = [];
  for (const [split, key] of Object.entries(SPLITS)) for (const MIN of minimums) {
    const perDay = new Map(days.map(d => [d, [0, 0]]));
    for (let f = 0; f < nf; f++) {
      const fit = pairs.filter(p => foldP.get(p) !== f), single = score(fit, 1).chosen, groups = new Map(), xs = new Map();
      for (const p of fit) { const k = key(p); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
      for (const [k, g] of groups) if (near(g) >= MIN) xs.set(k, score(g, 1).chosen);
      for (const p of pairs) { if (foldP.get(p) !== f) continue; const v = perDay.get(dayOf(p));
        v[0] += wrong(p, single); v[1] += wrong(p, xs.has(key(p)) ? xs.get(key(p)) : single); }
    }
    const diffs = [...perDay.values()].map(([a, b]) => b - a), n = diffs.length;
    const one = [...perDay.values()].reduce((s, [a]) => s + a, 0) / n, sp = [...perDay.values()].reduce((s, [, b]) => s + b, 0) / n, boots = [];
    for (let i = 0; i < resamples; i++) { let t = 0; for (let j = 0; j < n; j++) t += diffs[Math.floor(rnd() * n)]; boots.push(t / n); }
    boots.sort((a, b) => a - b);
    rows.push({ split, min: MIN, oneX: Math.round(100 * one) / 100, splitX: Math.round(100 * sp) / 100, changePct: Math.round(1000 * (sp - one) / Math.max(1e-9, one)) / 10,
      range: [Math.round(100 * boots[Math.floor(0.025 * resamples)]) / 100, Math.round(100 * boots[Math.ceil(0.975 * resamples) - 1]) / 100] });
  }
  const worth = Object.keys(SPLITS).filter(sp => rows.filter(r => r.split === sp).every(r => r.changePct < -100 * PICK_WITHIN && r.range[1] < 0));
  // For a split worth showing: its values from ALL the days (a combination with under VALUES_MIN nearby pairs keeps one x).
  const single = score(pairs, 1).chosen, values = {};
  for (const sp of worth) {
    const groups = new Map(); for (const p of pairs) { const k = SPLITS[sp](p); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
    values[sp] = [...groups].map(([k, g]) => ({ k, n: g.length, near: near(g), x: near(g) >= VALUES_MIN ? score(g, 1).chosen : null }))
      .filter(v => v.x != null).sort((a, b) => b.n - a.n);
  }
  return { days: days.length, folds: nf, rows, worth, single, values };
}

function analyse(def, routes, D, CX, opt = {}) {
  const { logic, problems } = compileLogic(def, routes);
  if (!logic) throw new Error('the groups block is refused:\n  ' + problems.join('\n  '));
  const { pairs, days, left } = pairsOf(D, CX, logic, opt);
  const out = { crossing: (D.crossing && (D.crossing.name || D.crossing.id)) || def.id, days, left, from: opt.fromDay || null, to: opt.toDay || null,
    today: { mergeOppositeMaxGapSecs: (def.timing || {}).mergeOppositeMaxGapSecs ?? null, sameDirectionShare: (def.timing || {}).sameDirectionShare ?? null, holdForNextSecs: (def.liveBarrier || {}).holdForNextSecs || null }
  };
  const hold = (def.liveBarrier || {}).holdForNextSecs || {};
  out.opposite = score(pairs.filter(p => p.kind === 'opposite'), days, false, out.today.mergeOppositeMaxGapSecs);
  out.same = score(pairs.filter(p => p.kind === 'same'), days, true, out.today.sameDirectionShare);
  // Same direction is a yes/no (timing.sameDirectionShare; Rich, 21 Dec 2026): the fewer wrong of "never" and "overlap";
  // equal = "never", which never hides a barrier-up.
  const [nv, ov] = out.same.info;
  out.same.share = { never: nv.wrongPerDay, overlap: ov.wrongPerDay, chosen: nv.wrong <= ov.wrong ? 'never' : 'overlap' };
  if (def.liveBarrier) {
    out.beforeUp = score(pairs, days, false, hold.beforeUp ?? null);
    out.overdue = score(pairs.filter(p => p.stillDown), days, false, hold.overdue ?? null);
  }
  // Examples (step 6): the latest pairs where today's x and the chosen x disagree, for the clock-time example.
  if (opt.examples) {
    const pick = (P, sc, strict) => { if (sc.today == null || typeof sc.today.x !== 'number' && sc.today.x !== 'overlap') return [];
      const k = (g, x) => (x === 'overlap' ? g < 0 : strict ? g < x : g <= x);
      return P.filter(p => k(p.gap, sc.today.x) !== k(p.gap, sc.chosen)).slice(-opt.examples).reverse(); };
    out.examples = { opposite: pick(pairs.filter(p => p.kind === 'opposite'), out.opposite, false) };
    if (def.liveBarrier) { out.examples.beforeUp = pick(pairs, out.beforeUp, false); out.examples.overdue = pick(pairs.filter(p => p.stillDown), out.overdue, false); }
  }
  if (opt.combinations) {
    out.combinations = { opposite: combinations(pairs.filter(p => p.kind === 'opposite')) };
    if (def.liveBarrier) { out.combinations.beforeUp = combinations(pairs); out.combinations.overdue = combinations(pairs.filter(p => p.stillDown)); }
  }
  return { out, pairs };
}

function report(o) {
  const L = [], f = (v, w = 6) => String(v).padStart(w), lab = b => b.lo === -Infinity ? `under ${b.hi} s` : b.hi === Infinity ? `${b.lo} s and over` : `${b.lo} to ${b.hi} s`;
  L.push(`${o.crossing}: ${o.opposite.n + o.same.n} pairs of trains crossing one after the other, over ${o.days} days${o.from || o.to ? ` (${o.from || 'start'} to ${o.to || 'end'})` : ''}.`);
  L.push(`Left out: ${o.left.inside3} pairs inside closures of 3+ trains, ${o.left.noPlan} with no planned time (a train that never entered its trigger or clear berth), ${o.left.flagged} closures flagged long or in a data gap.`);
  L.push('Gap = the next train\'s planned barrier-down minus the first train\'s planned barrier-up (s); kept = the real barrier stayed down for both.');
  const block = (title, s) => {
    L.push('', `${title}: ${s.n} pairs, kept ${s.kept}`, '  gap               pairs   kept');
    for (const b of s.bands) if (b.n) L.push(`  ${lab(b).padEnd(16)}${f(b.n)}  ${f(Math.round(100 * b.kept / b.n), 4)}%`);
    L.push(`  scanned every second from 0 to ${s.scannedTo} s (stopped once more than ${100 * STOP_WORSE}% worse than the best); shown every 10 s, plus the`);
    L.push('  best, the chosen and today\'s:');
    L.push('  keep closed if the gap is     called two, barrier stayed down     called one, barrier went up     wrong');
    L.push('                                 per day   min/day (gap)              per day   min/day (up)         per day');
    const rows = [...s.info, ...s.scan.filter(r => r.x % 10 === 0 || r.x === s.best || r.x === s.chosen)];
    if (s.today && !rows.includes(s.today)) rows.push(s.today);
    const order = r => (r.x === 'never' ? -2 : r.x === 'overlap' ? -1 : r.x);
    for (const r of rows.sort((a, b) => order(a) - order(b))) {
      const name = r.x === 'overlap' ? 'only when they overlap' : r.x === 'never' ? 'never' : `${r.x} s or less`;
      const tag = [r.x === s.chosen ? 'CHOSEN' : '', r.x === s.best ? 'best' : '', r === s.today ? 'today' : ''].filter(Boolean).join(', ');
      L.push(`  ${name.padEnd(28)}${f(r.openKeptPerDay, 8)}  ${f(r.openKeptMinPerDay, 7)}                  ${f(r.closedUpPerDay, 8)}  ${f(r.closedUpMinPerDay, 7)}             ${f(r.wrongPerDay, 7)}${tag ? `   <- ${tag}` : ''}`);
    }
    const b = s.scan.find(r => r.x === s.best);
    L.push(`  best (fewest wrong): ${s.best} s, ${b.wrongPerDay} a day; CHOSEN (the lowest within ${100 * PICK_WITHIN}% of it): ${s.chosen} s; kept share first falls under half: ${s.halfBand ? lab({ lo: s.halfBand[0], hi: s.halfBand[1] }) : 'never'}`);
  };
  block('OPPOSITE directions (timing.mergeOppositeMaxGapSecs)', o.opposite);
  block('SAME direction (timing.sameDirectionShare: never, or only when they overlap)', o.same);
  L.push(`  SAME DIRECTION, the setting: "never" ${o.same.share.never} wrong a day, "overlap" ${o.same.share.overlap}: CHOSEN "${o.same.share.chosen}" (the fewer wrong)${o.today.sameDirectionShare ? `; today "${o.today.sameDirectionShare}"` : ''}`,
    '  (the seconds above are for information: the engine has only the two)');
  L.push('  (counted without the engine\'s queue hold: a train behind another is held, and a held close never merges, so the\n   rows that keep it closed overstate what the page would do for trains in the same direction)');
  if (o.beforeUp) block('barrier in the feed: holdForNextSecs.beforeUp (every pair)', o.beforeUp);
  if (o.overdue) block('barrier in the feed: holdForNextSecs.overdue (pairs still down 10 s after the planned barrier-up)', o.overdue);
  if (o.examples) {
    const t = ms => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Europe/London' }), d = ms => new Date(ms).toLocaleDateString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', year: 'numeric' });
    L.push('', 'EXAMPLES: the latest pairs where today\'s x and the chosen x disagree (London clock times; check each against the raw barrier and signalling logs before using it):');
    for (const [name, xs] of Object.entries(o.examples)) for (const p of xs)
      L.push(`  ${name}: ${d(p.at)}: ${p.a} crossed ${t(p.at)}; planned barrier-up ${t(p.plannedUpMs)}; ${p.b} planned barrier-down ${t(p.plannedDownMs)} (${p.downRule}${p.downGroup ? `, group ${p.downGroup}` : ''}); gap ${p.gap} s; real: ${p.kept ? 'the barrier stayed down' : `the barrier went up for ${p.upSecs} s`}`);
  }
  if (o.combinations) {
    L.push('', `A SEPARATE x PER COMBINATION OF THE TWO TRAINS? Every day tested with x chosen from the other days (${Object.values(o.combinations)[0].folds} folds of whole days);`,
      '  a combination keeps the one x unless its choosing days have at least N pairs with a gap from -30 to 120 s. Wrong in total per day,',
      '  change against one x and its 95% range (per day; below zero = fewer wrong):');
    for (const [name, c] of Object.entries(o.combinations)) {
      L.push(`  ${name} (${c.days} days; one x: ${c.rows[0].oneX} wrong a day)`);
      for (const sp of Object.keys(SPLITS)) L.push(`    ${sp.padEnd(14)}` + c.rows.filter(r => r.split === sp).map(r => `N ${r.min}: ${r.changePct > 0 ? '+' : ''}${r.changePct}% (${r.range[0]} to ${r.range[1]})`).join('   '));
      L.push(`    worth showing Rich (more than ${100 * PICK_WITHIN}% fewer at every N, range below zero): ${c.worth.length ? c.worth.join(', ') : 'none'}`);
      for (const [sp, vs] of Object.entries(c.values)) {
        L.push(`    ${sp}, values from all ${c.days} days (combinations with at least ${VALUES_MIN} nearby pairs; every other combination keeps one x, ${c.single} s):`);
        for (const v of vs) L.push(`      ${v.k.padEnd(46)} ${String(v.x).padStart(4)} s   (${v.n} pairs, ${v.near} nearby)`);
      }
    }
  }
  return L.join('\n');
}

// --write: the holds file, after Rich's pick.
function holdsFile(o, pick, decided, liveBarrier, previous = null) {
  const half = s => (s.halfBand ? `${s.halfBand[0]}-${s.halfBand[1]} s` : 'never');
  const h = { _comment: 'Which trains share a closure: Rich\'s pick from tools/closure-sharing.js (crossing-launch CLOSURE-SHARING.md). Read by tools/write-definition.js.',
    _provenance: `tools/closure-sharing.js ${new Date().toISOString().slice(0, 10)}: ${o.opposite.n + o.same.n} pairs over ${o.days} days${o.from || o.to ? ` (${o.from || 'start'} to ${o.to || 'end'})` : ''}, gap = planned barrier-up to planned barrier-down. ` +
      `x scanned every second from 0 s; chosen = the lowest within ${100 * PICK_WITHIN}% of the fewest wrong. Opposite: ${o.opposite.n} pairs, kept share under half from ${half(o.opposite)}, best ${o.opposite.best} s, chosen ${o.opposite.chosen} s, picked ${pick.opposite}. Same direction: ${o.same.n} pairs, kept ${o.same.kept}, never ${o.same.share.never} wrong a day, overlap ${o.same.share.overlap}, chosen ${o.same.share.chosen}, picked ${pick.same}.` +
      (liveBarrier ? ` beforeUp: best ${o.beforeUp.best} s, chosen ${o.beforeUp.chosen} s, picked ${pick.beforeUp}. overdue: ${o.overdue.n} pairs, best ${o.overdue.best} s, chosen ${o.overdue.chosen} s, picked ${pick.overdue}.` : '') + ` Decided: ${decided}.`,
    ...(liveBarrier ? { holdForNextSecs: { beforeUp: pick.beforeUp, overdue: pick.overdue } } : {}),
    mergeOppositeMaxGapSecs: pick.opposite,
    sameDirectionShare: pick.same,
    // not this tool's to choose, so kept as they are: the numbers for the closures still to come (src/berth-first/still-to-come.js)
    ...Object.fromEntries(['whenTimePasses', '_comment_whenTimePasses', 'shortestAheadSecs', '_comment_shortestAheadSecs'].filter(k => previous && previous[k] !== undefined).map(k => [k, previous[k]])),
    ...(previous ? { _previous: { holdForNextSecs: previous.holdForNextSecs, mergeOppositeMaxGapSecs: previous.mergeOppositeMaxGapSecs, sameDirectionShare: previous.sameDirectionShare, _provenance: previous._provenance } } : {}) };
  return h;
}

module.exports = { pairsOf, score, combinations, analyse, report, holdsFile, BANDS, STOP_WORSE, PICK_WITHIN, SPLITS };

if (require.main === module) {
  const args = process.argv.slice(2), opt = k => (args.includes(k) ? args[args.indexOf(k) + 1] : null), read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
  const VALUED = ['--from', '--to', '--json', '--write', '--pick', '--decided', '--examples'];
  const pos = args.filter((a, i) => !a.startsWith('--') && !(i && VALUED.includes(args[i - 1])));
  if (pos.length < 4) { console.error('usage: node tools/closure-sharing.js <definition.json> <routes.json> <data.json> <ctx.json> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json FILE] [--combinations] [--examples N] [--write FILE --pick opposite=N,same=never|overlap[,beforeUp=N,overdue=N] --decided "TEXT"]'); process.exit(2); }
  const [defP, routesP, dataP, ctxP] = pos, def = read(defP);
  const { out } = analyse(def, read(routesP), read(dataP), read(ctxP), { fromDay: opt('--from'), toDay: opt('--to'), combinations: args.includes('--combinations'), examples: Number(opt('--examples')) || 0 });
  console.log(report(out));
  if (opt('--json')) fs.writeFileSync(opt('--json'), JSON.stringify(out, null, 1));
  if (opt('--write')) {
    const pick = Object.fromEntries(String(opt('--pick') || '').split(',').filter(Boolean).map(kv => { const [k, v] = kv.split('='); return [k, k === 'same' ? v : Number(v)]; }));
    const need = ['opposite', ...(def.liveBarrier ? ['beforeUp', 'overdue'] : [])].filter(k => !Number.isFinite(pick[k]));
    if (!SHARES.includes(pick.same)) need.push(`same (${SHARES.join('/')})`);
    if (need.length || !opt('--decided')) { console.error(`--write needs --pick with ${need.join(', ') || 'every value'} and --decided "who, when"`); process.exit(2); }
    const prev = fs.existsSync(opt('--write')) ? read(opt('--write')) : null;   // kept as _previous: what it replaces, and why that was
    fs.writeFileSync(opt('--write'), JSON.stringify(holdsFile(out, pick, opt('--decided'), !!def.liveBarrier, prev), null, 2) + '\n');
    console.log(`\nwritten ${opt('--write')}`);
  }
}
