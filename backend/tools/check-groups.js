#!/usr/bin/env node
'use strict';
/**
 * Proves, for any crossing, that the app puts every recorded closure's train in the group the logic tool does
 * (.scratch/yapton-logic ticket 11, requirement 7). One command, no hand-written cases; part of every launch.
 *
 * usage: node tools/check-groups.js <definition.json> <routes.json> <data.json> <ctx.json> [--list N]
 *   definition  with its groups block (tools/write-logic.js); routes = <id>.routes.json; data / ctx = the tool's files
 *
 * For each closure on record and each kept split (barrier down: its first train; barrier up: its last):
 *   tool  the group the tool gives it (facts.js on the record, as the tool's page does);
 *   app   the group the app's own reader (src/berth-first/groups.js, the engine's code) gives the same train at the
 *         moment it enters the split's berth — its berths so far, its timetable entry, the barrier's last up, the
 *         train ahead / the other way as recorded then; a train that never enters it, at its last berth before crossing.
 * Prints per direction, type and mode how many agree, and every disagreement with the facts that differed. Exit 1 if
 * any closure disagrees.
 */
const fs = require('fs');
const F = require('../src/groups/facts');
const { compileLogic } = require('../src/groups/logic');
const { compileRoutes } = require('../src/berth-first/routes');
const { TrainGroups } = require('../src/berth-first/groups');

const args = process.argv.slice(2), read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
if (args.length < 4) { console.error('usage: node tools/check-groups.js <definition.json> <routes.json> <data.json> <ctx.json> [--list N]'); process.exit(2); }
const LIST = args.includes('--list') ? Number(args[args.indexOf('--list') + 1]) : 20;
const def = read(args[0]), routesFile = read(args[1]), D = read(args[2]), CX = read(args[3]);
const { logic, problems } = compileLogic(def, routesFile);
if (!logic) { console.error('the groups block is refused:\n  ' + problems.join('\n  ')); process.exit(1); }
const R = compileRoutes(routesFile);
const day = ms => new Date(ms).toLocaleString('sv-SE', { timeZone: 'Europe/London' }).slice(0, 10);
const londonMins = ms => { const d = new Date(ms), p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(d).map(x => [x.type, x.value])); return (Number(p.hour) % 24) * 60 + Number(p.minute) + Number(p.second) / 60; };

// The app's reader, with the context recorded at the moment instead of the other trains' live positions.
const G = new TrainGroups(logic, R, routesFile);
let recorded = null;
G._others = () => recorded;

// The timetable entry as the app holds it (minutes on its day; facts.js reads them as times), from the record.
function entryOf(f, c0, t) {
  if (!f || f[2] < 0) return null;
  // Its day = the day of its booked crossing; a time on the day before or after counts -1440 / +1440 minutes.
  const date = day((c0 + (f[10] != null ? f[10] : 0)) * 1000), d0 = Date.parse(`${date}T12:00:00Z`);
  const mins = s => { if (s == null) return null; const ms = (c0 + s) * 1000; return londonMins(ms) + 1440 * Math.round((Date.parse(`${day(ms)}T12:00:00Z`) - d0) / 864e5); };
  const type = D.types[t[1]];
  return { uid: `rec${t[2]}`, serviceDate: date, estimatedCrossingMins: mins(f[10]),
    category: type === 'ecs' ? 'EE' : type === 'freight' ? 'FA' : type === 'none' ? 'BR' : 'OO', callsAtStation: type === 'stopping',
    tt: { stationMins: mins(f[9]), dwellSecs: f[1], line: f[7] >= 0 ? D.tiplocs[f[7]] : null, platform: f[8] >= 0 ? String(D.codes[f[8]]).replace(/^P/, '') : null,
      origin: D.tiplocs[f[2]], dest: f[3] >= 0 ? D.tiplocs[f[3]] : null, calls: (f[6] || []).map(i => D.tiplocs[i]), crossMins: mins(f[10]) } };
}

const tally = new Map(), diffs = [], whyN = new Map();
let id = 0;
D.closures.forEach((c, ci) => {
  if (!c[2]) return;
  for (const [mode, by] of [['down', 'close'], ['up', 'open']]) {
    const t = by === 'close' ? c[3] : (c[4] || c[3]), f = by === 'close' ? c[5] : (c[6] || c[5]), byI = by === 'open' && c[4] ? 'open' : 'close';
    if (!t) continue;
    const dir = D.dirs[t[0]].key, type = D.types[t[1]], T = logic.dirs[dir] && logic.dirs[dir].types[type], S = T && T[mode];
    if (!S) continue;
    const A = S.cs.atBerth, posA = F.berthPos(D, A) ?? -1;
    const tool = F.groupOfRecord(S.cs, F.itemOf(D, CX, c, ci, byI, posA)).group;
    // Its berths up to the split's berth (or, never entering it, up to the last one before it crosses).
    const clearTo = D.dirs[t[0]].clear.to, path = [];
    let stop = -1;
    for (let j = 5; j < t.length; j += 2) {
      const b = D.berths[t[j]];
      if (b === clearTo) break;
      path.push([b, (c[0] + t[j + 1]) * 1000]);
      if (b === A) { stop = path.length; break; }
    }
    if (!path.length) continue;
    const last = path[path.length - 1], hc = D.headcodes[t[2]];
    // At the strike into A: the train ahead / the other way as recorded then (first train only), the barrier as it was.
    const k = stop > 0 ? stop - 1 : -1, cx = by === 'close' && CX.closures[ci] && k >= 0 ? CX.closures[ci] : null;
    const mineMs = ((def.groups.dirs[dir] || {}).toClearMs || {})[path[path.length - 1][0]];
    recorded = cx ? { opposite: cx[0][k], ahead: cx[1][k], mine: mineMs == null ? null : Math.round(mineMs / 1000) } : null;
    const sA = last[1], prevEnd = c[7] == null ? null : (c[0] - c[7]) * 1000;
    // The barrier's up bit as the app heard it: the previous closure's end, and this closure's start if the train
    // entered the berth after the barrier came down for it.
    const pc0 = D.closures[ci - 1], h = [];
    if (pc0 && pc0[7] != null) h.push({ ms: (pc0[0] - pc0[7]) * 1000, up: true });   // the up before the previous closure
    if (pc0) h.push({ ms: pc0[0] * 1000, up: false });                                  // the previous closure
    if (prevEnd != null) h.push({ ms: prevEnd, up: true });
    h.push({ ms: c[0] * 1000, up: false });                                             // this closure
    h.sort((x, y) => x.ms - y.ms);
    const barrier = h.length ? { history: h } : null;
    // The previous closure's last train, crossed by then (the engine keeps a crossed train in view for 10 min).
    const pc = D.closures[ci - 1], pt = pc && pc[2] ? (pc[4] || pc[3]) : null, pClear = pt ? (pc[0] + pt[3]) * 1000 : null;
    const crossedRow = pClear != null && pClear <= sA && sA - pClear < 600e3 ? [{ id: -1, state: 'crossed', expectedMs: pClear }] : [];
    const downAtA = c[0] * 1000 <= sA;
    const v = { id: ++id, entry: { path, key: last[0], enteredAt: last[1] }, headcode: hc, dir, state: 'approaching', berth: last[0] };
    const res = G.groupOf(v, entryOf(f, c[0], t), { now: last[1], view: [v, ...crossedRow], barrier });
    G.cache.delete(v.id);
    const app = res && res[mode] ? res[mode].group : null;
    const key = `${dir} ${type} ${mode}`, a = tally.get(key) || { n: 0, same: 0, nd: 0, sameD: 0 };
    // Barrier down: did the train reach the split's berth before the barrier came down (the group decides its predicted
    // close) or after (the barrier is already down: its barrier-down group no longer changes anything for it)?
    const late = mode === 'down' && downAtA;
    if (late) { a.nd++; if (app === tool) a.sameD++; } else { a.n++; if (app === tool) a.same++; }
    if (app !== tool) {   // which facts read differently (record key vs the app's key, per condition)
      const it = F.itemOf(D, CX, c, ci, byI, posA), why = new Set();
      for (const g of S.cs.groups) for (const cd of g.conds) { const r = res && res[mode] && res[mode].read[cd.id]; const ka = r && r.known ? F.keyFor(r.v, cd.bins) : 'none'; if (F.keyFor(cd.fact.value(it), cd.bins) !== ka) why.add(`${cd.id}${r && r.known === 'estimate' ? ' (estimate)' : r && !r.known ? ' (unknown)' : ''}`); }
      const wk = `${late ? 'after' : 'before'}: ${[...why].sort().join(' + ') || '?'}`; whyN.set(wk, (whyN.get(wk) || 0) + 1);
    }
    if (app !== tool) diffs.push({ key, late, start: new Date(c[0] * 1000).toISOString(), hc, tool, app, at: last[0], reached: stop > 0, read: res && res[mode] && res[mode].read });
    tally.set(key, a);
  }
});
let n = 0, same = 0, nd = 0, sameD = 0;
console.log(`${''.padEnd(24)} ${'before the barrier came down'.padEnd(34)} after (barrier already down)`);
for (const [key, a] of [...tally].sort()) { n += a.n; same += a.same; nd += a.nd; sameD += a.sameD;
  console.log(`${key.padEnd(24)} ${`${a.same} / ${a.n} agree${a.same < a.n ? ` (${a.n - a.same} differ)` : ''}`.padEnd(34)} ${a.nd ? `${a.sameD} / ${a.nd} agree` : '-'}`); }
console.log(`\nBefore the barrier came down: ${same} / ${n} closures in the same group (${(100 * same / Math.max(1, n)).toFixed(2)}%)`);
console.log(`After (barrier-down groups only): ${sameD} / ${nd} (${(100 * sameD / Math.max(1, nd)).toFixed(2)}%)`);
console.log('\nWhat differed:'); for (const [k, v] of [...whyN].sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)}  ${k}`);
diffs.sort((x, y) => x.late - y.late);
for (const d of diffs.slice(0, LIST)) console.log(`  ${d.late ? '[after] ' : ''}${d.key} ${d.start} ${d.hc}: tool ${d.tool}, app ${d.app} (at ${d.at}${d.reached ? '' : ', never entered the split\'s berth'}) ${JSON.stringify(Object.fromEntries(Object.entries(d.read || {}).map(([k, r]) => [k, `${r.v}/${r.known}`])))}`);
if (diffs.length > LIST) console.log(`  ... and ${diffs.length - LIST} more (--list N)`);
process.exit(same < n ? 1 : 0);
