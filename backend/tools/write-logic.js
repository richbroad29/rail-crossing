#!/usr/bin/env node
'use strict';
/**
 * Writes the logic Rich set in the logic tool into a crossing definition's `groups` block (.scratch/yapton-logic tickets
 * 11 and 07). Groups are data, never code, and never hand-edited (Rich, 3 Dec: 1000s of crossings x 10s of groups): this
 * script is the only way a definition gets them, the same for every crossing.
 *
 * usage: node tools/write-logic.js <settings.json> <data.json> <ctx.json> --def <definition.json> --out <file>
 *          [--holidays FILE]   GOV.UK bank-holidays.json (England and Wales): the day-type fact's holidays
 *
 *   settings.json  the tool's saved settings (db settings/<crossing>, version 4 or later: berths by id)
 *   data.json      the tool's data file for the crossing (tools/logic-data.js) — what the estimate tables and each
 *                  group's size are measured on
 *   ctx.json       its context file (--ctx of the same build): the seconds-to-cross table the train-ahead / other-way
 *                  facts are read with
 *   --def          the definition to add the block to; --out where to write the result (the definition is not changed
 *                  in place unless --out names it)
 *
 * Written per direction and train type: the type's own trigger, offset, lead and barrier-up lag; each kept split
 * (barrier down: `down`, barrier up: `up`) as saved, each group's settings and size (closures on record whose every
 * condition it holds: the fallback ranks by it), and the estimate tables for reading a train's group before it reaches
 * the split's berth (src/groups/facts.js LIVE CONTEXT), measured on the data file's closures (anomalies left out, as
 * the tool leaves them out):
 *   tau     median seconds from entering each berth to entering the split's berth
 *   prevT   median seconds through the berth before the split's berth
 *   reach   from each berth, the share of trains that went on through each berth a condition names
 *   toDown  median seconds from entering each berth to the barrier coming down
 * Refuses (exit 1) settings that are not complete and locked, or that name what the data file doesn't have.
 */
const fs = require('fs');
const path = require('path');
const F = require('../src/groups/facts');

const MIN_N = 5;   // a median or share from fewer trains is not written (the app then treats the estimate as unknown)

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else pos.push(argv[i]); }
  return { pos, opt };
}
const med = a => { if (!a || a.length < MIN_N) return null; const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const push = (m, k, v) => { let a = m.get(k); if (!a) m.set(k, a = []); a.push(v); };

// The closures whose deciding train is of direction di and type ti: barrier down by the first train, barrier up by the last.
function closuresOf(D, di, ti, mode, skipAnomalies) {
  const out = [];
  D.closures.forEach((c, ci) => {
    if (!c[2] || (skipAnomalies && (c[8] & 5))) return;
    const by = mode === 'open' && c[4] ? 'open' : 'close', t = by === 'open' ? c[4] : c[3];
    if (t && t[0] === di && t[1] === ti) out.push({ c, ci, by, t });
  });
  return out;
}
const firstStrikes = t => { const m = new Map(); for (let j = 5; j < t.length; j += 2) if (!m.has(t[j])) m.set(t[j], t[j + 1]); return m; };

// The estimate tables for one split (see the header), from its type's closures.
function estimatesFor(D, list, sp) {
  const A = F.berthPos(D, sp.atBerth);
  const Xs = [...new Set(Object.values(sp.kind === 'rules' ? sp.conds : {}).flat().map(cd => cd.fact).filter(f => /^passes:/.test(f)).map(f => f.slice(7)))];
  const Xp = Xs.map(x => [x, F.berthPos(D, x)]).filter(([, p]) => p != null);
  const tau = new Map(), toDown = new Map(), reachN = new Map(), prev = [];
  for (const { t } of list) {
    const fs1 = firstStrikes(t);
    for (const [b, s] of fs1) if (s < 0) push(toDown, b, -s);
    if (A != null && fs1.has(A)) {
      const sA = fs1.get(A);
      for (const [b, s] of fs1) if (s < sA) push(tau, b, sA - s);
      for (let j = 5; j < t.length; j += 2) if (t[j] === A) { if (j > 5) prev.push(sA - t[j - 1]); break; }
    }
    for (const [x, p] of Xp) for (const [b, s] of fs1) {
      const k = `${b}|${x}`, r = reachN.get(k) || [0, 0]; r[0]++; if (fs1.has(p) && fs1.get(p) > s) r[1]++; reachN.set(k, r);
    }
  }
  const byId = m => { const o = {}; for (const [b, a] of m) { const v = med(a); if (v != null) o[D.berths[b]] = v; } return o; };
  const reach = {};
  for (const [k, [n, y]] of reachN) {
    if (n < MIN_N) continue;
    const [b, x] = [Number(k.slice(0, k.indexOf('|'))), k.slice(k.indexOf('|') + 1)], id = D.berths[b];
    (reach[id] || (reach[id] = {}))[x] = Math.round((y / n) * 1000) / 1000;
  }
  return { tau: byId(tau), prevT: med(prev), reach, toDown: byId(toDown) };
}

// Each group's size: the type's closures (every one on record, as the tool counts them) whose every condition it holds.
function sizesFor(D, CX, list, sp) {
  const cs = F.compileSplit(sp, null), A = F.berthPos(D, sp.atBerth) ?? -1, n = {};
  for (const { c, ci, by } of list) {
    const it = F.itemOf(D, CX, c, ci, by, A);
    const g = cs.groups.find(gg => gg.conds.every(cd => cd.fact && cd.keys.has(F.keyFor(cd.fact.value(it), cd.bins))));
    if (g) n[g.id] = (n[g.id] || 0) + 1;
  }
  return n;
}

function buildBlock({ saved, D, CX, holidays }) {
  if (!(saved.version >= 4)) throw new Error(`settings version ${saved.version}: they name positions in one data file (translate them first)`);
  const S = saved.logic, problems = [], notes = [];
  const anomaliesOut = c => (c[8] & 5) && !(saved.anomaliesIn || {})[c[0]];
  const durs = D.closures.filter(c => c[2] && !anomaliesOut(c)).map(c => c[1]);
  const block = {
    _comment: 'Written by tools/write-logic.js from the logic tool\'s saved settings and data file — never edit by hand (rerun it). Read by src/groups/logic.js (checks) and src/berth-first/groups.js (each train\'s group, at every berth).',
    format: 1,
    written: { at: new Date().toISOString(), by: 'tools/write-logic.js',
      settings: { crossing: saved.crossing, version: saved.version, savedAt: saved.savedAt, data: saved.data || null },
      data: { crossing: D.crossing, from: D.generated.from, to: D.generated.to, contentSha256: D.generated.contentSha256 || null, routesLearned: D.generated.routesLearned || null } },
    closureSecs: med(durs),
    holidays: holidays || [],
    dirs: {}
  };
  for (const [k, types] of Object.entries(S)) {
    const di = D.dirs.findIndex(d => d.key === k);
    if (di < 0) { problems.push(`${k}: not a direction in the data file`); continue; }
    const out = { toClearMs: (CX && CX.toClearMs && CX.toClearMs[k]) || {}, types: {} };
    block.dirs[k] = out;
    for (const [type, n] of Object.entries(types)) {
      const ti = D.types.indexOf(type), where = `${k} ${type}`;
      if (ti < 0) { problems.push(`${where}: not a train type in the data file`); continue; }
      // Locked as the tool's final check reads it: where a type is split, each group; else the type itself. A type with
      // no trains on record keeps its starting values (nothing to lock them on).
      const lk = n.locked || {}, nClose = closuresOf(D, di, ti, 'close', false).length, nOpen = closuresOf(D, di, ti, 'open', false).length;
      if (nClose && !(n.split && n.groups) && !(lk.close && lk.lead)) problems.push(`${where}: the type's trigger and lead are not locked`);
      if (nOpen && !(n.openSplit && n.openGroups) && !lk.open) problems.push(`${where}: the type's barrier-up lag is not locked`);
      if (!nClose && !nOpen) notes.push(`${where}: no trains on record: its starting values are written as they are`);
      const T = { close: n.close, lead: n.lead, open: n.open, trains: nClose };
      for (const [mode, sk, gk, name] of [['close', 'split', 'groups', 'down'], ['open', 'openSplit', 'openGroups', 'up']]) {
        const sp = n[sk], gs = n[gk];
        if (!sp || !gs) continue;
        const all = closuresOf(D, di, ti, mode, false), fit = all.filter(x => !anomaliesOut(x.c));
        const sizes = sizesFor(D, CX, all, sp), groups = {};
        for (const g of sp.groups) {
          const v = gs[g], glk = (v && v.locked) || {};
          if (!v) { problems.push(`${where} ${name}: group ${g} has no settings`); continue; }
          if (mode === 'close' ? !(glk.close && glk.lead) : !glk.open) problems.push(`${where} ${name}: group ${g} is not locked`);
          groups[g] = mode === 'close' ? { close: v.close, lead: v.lead, trains: sizes[g] || 0 } : { open: v.open, trains: sizes[g] || 0 };
        }
        if (F.berthPos(D, sp.atBerth) == null) problems.push(`${where} ${name}: the split's berth ${sp.atBerth} is not in the data file`);
        T[name] = { split: sp, groups, est: estimatesFor(D, fit, sp) };
      }
      out.types[type] = T;
    }
  }
  return { block, problems, notes };
}

function holidaysFrom(file, from) {
  if (!file) return [];
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return ((j['england-and-wales'] || {}).events || []).map(e => e.date).filter(d => d >= from).sort();
}

if (require.main === module) {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  if (pos.length < 3 || !opt.def || !opt.out) { console.error('usage: node tools/write-logic.js <settings.json> <data.json> <ctx.json> --def <definition.json> --out <file> [--holidays FILE]'); process.exit(2); }
  const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
  const saved = read(pos[0]), D = read(pos[1]), CX = read(pos[2]);
  if (!CX.toClearMs) { console.error(`${pos[2]}: no toClearMs table (rebuild the data with tools/logic-data.js --ctx)`); process.exit(1); }
  const { block, problems, notes } = buildBlock({ saved, D, CX, holidays: holidaysFrom(opt.holidays, D.generated.from) });
  for (const n of notes) console.log(`note: ${n}`);
  if (problems.length) { console.error('Not written:\n  ' + problems.join('\n  ')); process.exit(1); }
  const def = read(opt.def);
  def.groups = block;
  fs.writeFileSync(opt.out, JSON.stringify(def, null, 2) + '\n');
  const n = Object.values(block.dirs).reduce((a, d) => a + Object.values(d.types).reduce((b, t) => b + (t.down ? Object.keys(t.down.groups).length : 0) + (t.up ? Object.keys(t.up.groups).length : 0), 0), 0);
  console.log(`${path.basename(opt.out)}: groups block written (${Object.keys(block.dirs).length} directions, ${n} groups) from settings v${saved.version} saved ${saved.savedAt} and data ${D.generated.contentSha256 || '?'}`);
}

module.exports = { buildBlock, estimatesFor, sizesFor, holidaysFrom };
