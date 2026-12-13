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
 *   3. per candidate x: the pairs a day the rule gets wrong each way (called two closures but the barrier stayed down:
 *      without the barrier in the feed the page says open while it is down; called one but the barrier went up), and
 *      the best x (the fewest wrong a day; equal counts: fewer "called two, barrier stayed down"), and every x within
 *      0.2 a day of it (about equal: shown, not chosen between by the code);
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
 *          [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json FILE]
 *          [--write FILE --pick opposite=N[,beforeUp=N,overdue=N] --decided "Rich, <date>"]
 *   definition  with its groups block (tools/write-logic.js or tools/write-definition.js); data / ctx = the tool's files
 *   --write     after Rich's pick: the holds file tools/write-definition.js reads (config/crossings/<id>.holds.json),
 *               with the counts behind it as its _provenance
 */
const fs = require('fs');
const F = require('../src/groups/facts');
const { compileLogic } = require('../src/groups/logic');

const KEPT_LONG = 1, DATA_GAP = 4;
const BANDS = [[-Infinity, -30], [-30, 0], [0, 15], [15, 30], [30, 45], [45, 60], [60, 90], [90, 120], [120, 180], [180, Infinity]];
const CANDIDATES = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 150, 180];
const NEAR_PER_DAY = 0.2;   // shown as about equal to the best: a flat curve is information, not a tie-break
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
      if (!up || !down) { left.noPlan++; return; }
      // Was the barrier still down 10 s after the first train's planned barrier-up? (holdForNextSecs.overdue)
      const riseStartMs = (A.c[0] + A.c[1] - rise) * 1000;
      pairs.push({ at: (A.c[0] + tA[3]) * 1000, a: hc(tA), b: hc(tB), kind: tA[0] === tB[0] ? 'same' : 'opposite',
        gap: Math.round((down.ms - up.ms) / 1000), kept, upSecs, stillDown: kept || riseStartMs > up.ms + 10e3,
        plannedUpMs: up.ms, plannedDownMs: down.ms, downRule: down.rule, downGroup: down.group });
    };
    if (prev) add(prev, 'open', { c, ci }, 'close', false, c[7] == null ? null : c[7] + rise);
    if (c[2] === 2) add({ c, ci }, 'close', { c, ci }, 'open', true, 0);
    if (c[2] >= 3) left.inside3 += c[2] - 1;
    prev = { c, ci };
  });
  return { pairs, days: days.size, left };
}

// Steps 2 and 3 for one set of pairs: the table by gap band, and every candidate x. keep(gap, x) is the engine's test.
function score(pairs, days, keep = (g, x) => g <= x) {
  const bands = BANDS.map(([lo, hi]) => { const r = pairs.filter(p => p.gap >= lo && p.gap < hi);
    return { lo, hi, n: r.length, kept: r.filter(p => p.kept).length }; });
  const per = n => Math.round(100 * n / Math.max(1, days)) / 100;
  const rows = [{ x: 'never', test: () => false }, { x: 'overlap', test: g => g < 0 }, ...CANDIDATES.map(x => ({ x, test: g => keep(g, x) }))].map(({ x, test }) => {
    const openKept = pairs.filter(p => p.kept && !test(p.gap)), closedUp = pairs.filter(p => !p.kept && test(p.gap));
    return { x, openKeptPerDay: per(openKept.length), openKeptMinPerDay: per(openKept.reduce((s, p) => s + Math.max(0, p.gap), 0) / 60),
      closedUpPerDay: per(closedUp.length), closedUpMinPerDay: per(closedUp.reduce((s, p) => s + (p.upSecs || 0), 0) / 60),
      wrongPerDay: per(openKept.length + closedUp.length) };
  });
  const best = rows.slice().sort((a, b) => a.wrongPerDay - b.wrongPerDay || a.openKeptPerDay - b.openKeptPerDay)[0];
  const near = rows.filter(r => r.wrongPerDay <= best.wrongPerDay + NEAR_PER_DAY).map(r => r.x);
  // Where the kept share crosses half: the first band (from the smallest gaps) with under half kept.
  const half = bands.find(b => b.n && b.kept / b.n < 0.5);
  return { n: pairs.length, kept: pairs.filter(p => p.kept).length, bands, rows, best: best.x, near, halfBand: half ? [half.lo, half.hi] : null };
}

function analyse(def, routes, D, CX, opt = {}) {
  const { logic, problems } = compileLogic(def, routes);
  if (!logic) throw new Error('the groups block is refused:\n  ' + problems.join('\n  '));
  const { pairs, days, left } = pairsOf(D, CX, logic, opt);
  const out = { crossing: (D.crossing && (D.crossing.name || D.crossing.id)) || def.id, days, left, from: opt.fromDay || null, to: opt.toDay || null,
    today: { mergeOppositeMaxGapSecs: (def.timing || {}).mergeOppositeMaxGapSecs ?? null, holdForNextSecs: (def.liveBarrier || {}).holdForNextSecs || null },
    opposite: score(pairs.filter(p => p.kind === 'opposite'), days),
    same: score(pairs.filter(p => p.kind === 'same'), days, (g, x) => g < x) };
  if (def.liveBarrier) {
    out.beforeUp = score(pairs, days);
    out.overdue = score(pairs.filter(p => p.stillDown), days);
  }
  return { out, pairs };
}

function report(o) {
  const L = [], f = (v, w = 6) => String(v).padStart(w), lab = b => b.lo === -Infinity ? `under ${b.hi} s` : b.hi === Infinity ? `${b.lo} s and over` : `${b.lo} to ${b.hi} s`;
  L.push(`${o.crossing}: ${o.opposite.n + o.same.n} pairs of trains crossing one after the other, over ${o.days} days${o.from || o.to ? ` (${o.from || 'start'} to ${o.to || 'end'})` : ''}.`);
  L.push(`Left out: ${o.left.inside3} pairs inside closures of 3+ trains, ${o.left.noPlan} with no planned time (a train that never entered its trigger or clear berth), ${o.left.flagged} closures flagged long or in a data gap.`);
  L.push('Gap = the next train\'s planned barrier-down minus the first train\'s planned barrier-up (s); kept = the real barrier stayed down for both.');
  const block = (title, s, today) => {
    L.push('', `${title}: ${s.n} pairs, kept ${s.kept}`, '  gap               pairs   kept');
    for (const b of s.bands) if (b.n) L.push(`  ${lab(b).padEnd(16)}${f(b.n)}  ${f(Math.round(100 * b.kept / b.n), 4)}%`);
    L.push('  keep closed if the gap is     called two, barrier stayed down     called one, barrier went up     wrong');
    L.push('                                 per day   min/day (gap)              per day   min/day (up)         per day');
    for (const r of s.rows) {
      const name = r.x === 'overlap' ? 'only when they overlap' : r.x === 'never' ? 'never' : `${r.x} s or less`;
      const tag = [r.x === s.best ? 'BEST' : '', today != null && (r.x === today || (today === 'overlap' && r.x === 'overlap')) ? 'today' : ''].filter(Boolean).join(', ');
      L.push(`  ${name.padEnd(28)}${f(r.openKeptPerDay, 8)}  ${f(r.openKeptMinPerDay, 7)}                  ${f(r.closedUpPerDay, 8)}  ${f(r.closedUpMinPerDay, 7)}             ${f(r.wrongPerDay, 7)}${tag ? `   <- ${tag}` : ''}`);
    }
    L.push(`  kept share first falls under half: ${s.halfBand ? lab({ lo: s.halfBand[0], hi: s.halfBand[1] }) : 'never'}; about equal to the best (within ${NEAR_PER_DAY} a day): ${s.near.join(', ')}`);
  };
  block('OPPOSITE directions (timing.mergeOppositeMaxGapSecs)', o.opposite, o.today.mergeOppositeMaxGapSecs);
  block('SAME direction (the engine: only when they overlap)', o.same, 'overlap');
  L.push('  (counted without the engine\'s queue hold: a train behind another is held, and a held close never merges, so the\n   rows that keep it closed overstate what the page would do for trains in the same direction)');
  if (o.beforeUp) block('barrier in the feed: holdForNextSecs.beforeUp (every pair)', o.beforeUp, (o.today.holdForNextSecs || {}).beforeUp);
  if (o.overdue) block('barrier in the feed: holdForNextSecs.overdue (pairs still down 10 s after the planned barrier-up)', o.overdue, (o.today.holdForNextSecs || {}).overdue);
  return L.join('\n');
}

// --write: the holds file, after Rich's pick.
function holdsFile(o, pick, decided, liveBarrier) {
  const half = s => (s.halfBand ? `${s.halfBand[0]}-${s.halfBand[1]} s` : 'never');
  const h = { _comment: 'Which trains share a closure: Rich\'s pick from tools/closure-sharing.js (crossing-launch CLOSURE-SHARING.md). Read by tools/write-definition.js.',
    _provenance: `tools/closure-sharing.js ${new Date().toISOString().slice(0, 10)}: ${o.opposite.n + o.same.n} pairs over ${o.days} days${o.from || o.to ? ` (${o.from || 'start'} to ${o.to || 'end'})` : ''}, gap = planned barrier-up to planned barrier-down. ` +
      `Opposite: ${o.opposite.n} pairs, kept share under half from ${half(o.opposite)}, best x ${o.opposite.best}, picked ${pick.opposite}. Same direction: ${o.same.n} pairs, best ${o.same.best} (the engine: only when they overlap).` +
      (liveBarrier ? ` beforeUp: best ${o.beforeUp.best}, picked ${pick.beforeUp}. overdue: ${o.overdue.n} pairs, best ${o.overdue.best}, picked ${pick.overdue}.` : '') + ` Decided: ${decided}.`,
    ...(liveBarrier ? { holdForNextSecs: { beforeUp: pick.beforeUp, overdue: pick.overdue } } : {}),
    mergeOppositeMaxGapSecs: pick.opposite };
  return h;
}

module.exports = { pairsOf, score, analyse, report, holdsFile, BANDS, CANDIDATES };

if (require.main === module) {
  const args = process.argv.slice(2), opt = k => (args.includes(k) ? args[args.indexOf(k) + 1] : null), read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
  const pos = args.filter((a, i) => !a.startsWith('--') && !(i && args[i - 1].startsWith('--')));
  if (pos.length < 4) { console.error('usage: node tools/closure-sharing.js <definition.json> <routes.json> <data.json> <ctx.json> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json FILE] [--write FILE --pick opposite=N[,beforeUp=N,overdue=N] --decided "TEXT"]'); process.exit(2); }
  const [defP, routesP, dataP, ctxP] = pos, def = read(defP);
  const { out } = analyse(def, read(routesP), read(dataP), read(ctxP), { fromDay: opt('--from'), toDay: opt('--to') });
  console.log(report(out));
  if (opt('--json')) fs.writeFileSync(opt('--json'), JSON.stringify(out, null, 1));
  if (opt('--write')) {
    const pick = Object.fromEntries(String(opt('--pick') || '').split(',').filter(Boolean).map(kv => { const [k, v] = kv.split('='); return [k, Number(v)]; }));
    const need = ['opposite', ...(def.liveBarrier ? ['beforeUp', 'overdue'] : [])].filter(k => !Number.isFinite(pick[k]));
    if (need.length || !opt('--decided')) { console.error(`--write needs --pick with ${need.join(', ') || 'every value'} and --decided "who, when"`); process.exit(2); }
    fs.writeFileSync(opt('--write'), JSON.stringify(holdsFile(out, pick, opt('--decided'), !!def.liveBarrier), null, 2) + '\n');
    console.log(`\nwritten ${opt('--write')}`);
  }
}
