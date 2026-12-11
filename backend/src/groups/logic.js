'use strict';
// A crossing's groups, as its definition carries them (the `groups` block, written from the logic tool's saved settings
// by tools/write-logic.js — never by hand), checked and compiled once at load (.scratch/yapton-logic ticket 11).
//
// The block, per direction and train type: the type's own trigger + offset + lead and barrier-up lag; and, where Rich kept
// a split in the tool, the barrier-down split (`down`: each group's trigger, offset, lead) and the barrier-up split
// (`up`: each group's lag), each with the estimate tables the app reads a train's group with before it reaches the split's
// berth (facts.js LIVE CONTEXT). Plus what the context facts need: seconds to cross from each berth (the train ahead, the
// train the other way), the usual closure length (time since the barrier went up), bank holidays (the day type).
//
// Nothing here is per crossing: every crossing's block goes through the same checks, and a block that fails any of them
// refuses that crossing only (crossing-definitions.js), with every reason. What is checked, and why:
//   - each fact a split uses is one facts.js knows, and one this crossing can supply live (the barrier fact needs the
//     crossing's barrier feed, the day type a list of bank holidays, the context facts the seconds-to-cross table);
//   - every trigger, and every berth a split is decided at, is on the direction's learned routes — off them the app can't
//     time a train at all (ticket 21) — and in the crossing's own signalling area (the copied timing hears only that);
//   - every barrier-up berth is the clear step's (the app times barrier up from the clear step);
//   - every group a split names has its settings; barrier-up splits use no context facts (on record for the first
//     train only, Rich 2 Dec);
//   - each group's timings (format 2, ticket 17: written by tools/write-logic.js with src/groups/timings.js) are
//     measured to that group's own trigger (barrier up: the clear step's berth), from berths on the direction's learned
//     routes (a berth off them means they were measured on other routes: write them again), as numbers; a group with
//     trains on record and no timings is refused too (the writer gives every locked group its own).
// A group's timings compile to look-ups: berth (in the routes' own names) -> [seconds to the trigger, usual seconds in
// the berth, and { tiploc, yes, no } where the timetable says which way a train goes at a junction ahead, { down } the
// seconds from the barrier starting down to the clear step for a train in the berth then (barrier up)]; board station (TIPLOC) -> seconds from leaving it to the trigger; the crossing's share between the timing
// points either side; berths past the trigger (barrier down) -> seconds from entering one to the barrier coming down, the
// latest a train's close may be once it has entered it (`after`, the engine's guard, Portslade 11 Dec).
// Compiled: key lists become sets, berth ids are checked once, and for every berth a condition names, the berths a train
// can still reach it from (so "can't reach it any more" is one look-up per train step).

const F = require('./facts');
const { compileRoutes } = require('../berth-first/routes');

const FORMAT = 2;   // 2: with each group's timings (ticket 17)
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const isId = v => typeof v === 'string' && /^[A-Z0-9]{2}:[A-Z0-9]{1,4}$/.test(v);
const isTiploc = v => typeof v === 'string' && /^[A-Z0-9]{3,7}$/.test(v);

// For berth X on direction d: the berths a train can still reach X from (before X on a route through it), and the berths
// directly before X. From the routes file's routes, in the routes' own names (canon).
function reachOf(routesFile, R, d, X) {
  const x = (routesFile.directions || {})[d] || {}, from = new Set(), prev = new Set(), k = R.canon(X);
  for (const r of x.routes || []) {
    const ks = r.berths.map(R.canon), i = ks.indexOf(k);
    if (i < 0) continue;
    for (let j = 0; j < i; j++) from.add(ks[j]);
    if (i > 0) prev.add(ks[i - 1]);
  }
  return { from, prev };
}

// def: the crossing definition; routesFile: its learned routes (the parsed <id>.routes.json).
// Returns { logic: compiled or null (no block), problems: [text] } — any problem means the crossing must not load.
function compileLogic(def, routesFile) {
  const block = def && def.groups;
  if (!block) return { logic: null, problems: [] };
  const problems = [];
  const bad = msg => problems.push(msg);
  if (block.format !== FORMAT) bad(`groups.format must be ${FORMAT}, is ${JSON.stringify(block.format)}`);
  const area = def.td && def.td.area;
  let R = null;
  try { R = routesFile && routesFile.directions ? compileRoutes(routesFile) : null; } catch (e) { R = null; }
  if (!R) { bad('groups need the crossing\'s learned routes (<id>.routes.json)'); return { logic: null, problems }; }
  const holidays = Array.isArray(block.holidays) ? block.holidays.filter(h => typeof h === 'string') : null;
  const closureSecs = isNum(block.closureSecs) ? block.closureSecs : null;
  const logic = { area, holidays: new Set(holidays || []), closureSecs, dirs: {}, triggers: new Map() };
  const reachMemo = new Map();   // one per direction and berth, shared by every type and split that names it

  for (const [d, x] of Object.entries(block.dirs || {})) {
    if (!def.directions || !def.directions[d]) { bad(`groups.dirs.${d}: not a direction of this crossing`); continue; }
    const clear = R.clearOf(d);
    if (!clear) { bad(`groups.dirs.${d}: the routes file has no clear step for this direction`); continue; }
    const onRoute = id => { const n = R.onRoute(id)[d]; return (typeof n === 'number' && n >= 0) || R.canon(id) === clear.to; };
    const toClearMs = new Map(Object.entries(x.toClearMs || {}).filter(([, v]) => isNum(v)).map(([k, v]) => [R.canon(k), v]));
    const D = { toClearMs, types: {} };
    logic.dirs[d] = D;
    const trigger = (where, b) => {
      if (!isId(b)) { bad(`${where}: trigger ${JSON.stringify(b)} is not a berth id like "BM:BH76"`); return null; }
      if (b.split(':')[0] !== area) bad(`${where}: trigger ${b} is outside the crossing's signalling area ${area} (the timing hears only ${area})`);
      else if (!onRoute(b)) bad(`${where}: trigger ${b} is not on the ${d} learned routes: the app can't time a train there`);
      logic.triggers.set(b.split(':')[1], d);
      return { id: b, berth: b.split(':')[1] };
    };
    const closeOf = (where, c, lead) => {
      if (!c || !isNum(c.offset)) { bad(`${where}: close needs a trigger berth and offset`); return null; }
      if (!isNum(lead)) bad(`${where}: lead must be seconds`);
      const t = trigger(where, c.berth);
      return t ? { ...t, offsetSecs: c.offset, leadSecs: isNum(lead) ? lead : null } : null;
    };
    // One group's timings (see the header), measured to `to`; null with no timings (then the train type's own fallbacks:
    // a group with no trains on record has nothing to measure).
    const timingsOf = (where, tm, to, trains, mode) => {
      if (!tm) { if (trains > 0) bad(`${where}: no timings (${trains} trains on record): write the block again with tools/write-logic.js`); return null; }
      if (!isId(tm.to) || !isId(to) || R.canon(tm.to) !== R.canon(to)) { bad(`${where}: timings measured to ${JSON.stringify(tm.to)}, not to ${to}: write them again`); return null; }
      const berths = new Map();
      for (const [id, v] of Object.entries(tm.berths || {})) {
        if (!isId(id) || !Array.isArray(v) || !isNum(v[0]) || !isNum(v[1]) || v[1] < 0) { bad(`${where}: timing from ${JSON.stringify(id)} is not [seconds, seconds in the berth]`); continue; }
        if (!onRoute(id)) { bad(`${where}: timing from ${id}, which is not on the ${d} learned routes: measured on other routes, write them again`); continue; }
        // a third item: each way's timing where the timetable says which way it goes at a junction ahead (ticket 17)
        // a third item: each way's timing where the timetable says which way it goes at a junction ahead, and (barrier up)
        // the seconds from the barrier starting down to the clear step for a train in this berth then (ticket 17)
        let ex = null;
        if (v.length > 2) {
          const w = v[2] || {}, m = typeof w.fact === 'string' ? /^calls:([A-Z0-9]{3,7})$/.exec(w.fact) : null;
          const pair = x => Array.isArray(x) && isNum(x[0]) && isNum(x[1]) && x[1] >= 0;
          const okWay = w.fact === undefined || (m && pair(w.yes) && pair(w.no)), okDown = w.down === undefined || (isNum(w.down) && w.down >= 0 && mode === 'up');
          if (typeof v[2] !== 'object' || !okWay || !okDown || (w.fact === undefined && w.down === undefined)) {
            bad(`${where}: timing from ${id}: ${JSON.stringify(v[2])} is not { fact: "calls:<TIPLOC>", yes: [seconds, stay], no: [seconds, stay] } and/or (barrier up) { down: seconds }`); continue; }
          ex = { ...(m ? { tiploc: m[1], yes: [w.yes[0], w.yes[1]], no: [w.no[0], w.no[1]] } : {}), ...(w.down !== undefined ? { down: w.down } : {}) };
        }
        berths.set(R.canon(id), ex ? [v[0], v[1], ex] : [v[0], v[1]]);
      }
      const out = { to: R.canon(to), berth: to.split(':')[1], berths, board: null, crossing: null, after: null };
      if (mode === 'down') {
        out.board = new Map();
        for (const [stn, secs] of Object.entries(tm.board || {})) { if (!isTiploc(stn) || !isNum(secs)) { bad(`${where}: board step ${JSON.stringify(stn)}: ${JSON.stringify(secs)} is not TIPLOC: seconds`); continue; } out.board.set(stn, secs); }
        const x = tm.crossing;
        if (x) { if (!isNum(x.share) || !isTiploc(x.before) || !isTiploc(x.after)) bad(`${where}: crossing point ${JSON.stringify(x)} is not { share, before, after }`); else out.crossing = { share: x.share, before: x.before, after: x.after }; }
        // berths past the trigger (the guard, Portslade 11 Dec): the latest a train's close may be once it has entered
        // one. Absent in blocks written before it: no guard, as before.
        out.after = new Map();
        for (const [id, secs] of Object.entries(tm.after || {})) {
          if (!isId(id) || !isNum(secs)) { bad(`${where}: past-trigger timing ${JSON.stringify(id)}: ${JSON.stringify(secs)} is not berth id: seconds`); continue; }
          if (!onRoute(id)) { bad(`${where}: past-trigger timing from ${id}, which is not on the ${d} learned routes: write them again`); continue; }
          out.after.set(R.canon(id), secs);
        }
      }
      return out;
    };
    const lagOf = (where, o) => {
      if (!o || !isNum(o.lag)) { bad(`${where}: open needs a barrier-up berth and lag`); return null; }
      if (!isId(o.berth) || R.canon(o.berth) !== clear.to) bad(`${where}: barrier-up berth ${JSON.stringify(o.berth)} must be the clear step's (${clear.to}): the app times barrier up from the clear step`);
      return o.lag;
    };
    for (const [t, y] of Object.entries(x.types || {})) {
      const where = `groups ${d} ${t}`;
      if (!F.TYPES.includes(t)) { bad(`${where}: not a train type (${F.TYPES.join('/')})`); continue; }
      const T = { close: closeOf(where, y.close, y.lead), lagSecs: lagOf(where, y.open), down: null, up: null, timings: { down: null, up: null } };
      const tt = y.timings || {}, nT = isNum(y.trains) ? y.trains : 0;
      // A type without a split carries its own timings (barrier down: to its trigger; up: to the clear step's berth).
      if (!y.down && y.close) T.timings.down = timingsOf(`${where} barrier-down timings`, tt.down, y.close.berth, nT, 'down');
      if (!y.up && y.open) T.timings.up = timingsOf(`${where} barrier-up timings`, tt.up, y.open.berth, nT, 'up');
      for (const mode of ['down', 'up']) {
        const s = y[mode]; if (!s) continue;
        const w = `${where} ${mode === 'down' ? 'barrier-down' : 'barrier-up'} split`;
        const sizes = Object.fromEntries(Object.entries(s.groups || {}).map(([g, v]) => [g, v && v.trains]));
        const cs = F.compileSplit(s.split, sizes);
        for (const p of cs.problems) bad(`${w}: ${p}`);
        if (cs.atBerth && isId(cs.atBerth) && !onRoute(cs.atBerth)) bad(`${w}: decided at ${cs.atBerth}, not on the ${d} learned routes: the app can't time a train there`);
        const groups = {};
        for (const g of cs.groups) {
          const v = (s.groups || {})[g.id];
          if (!v) { bad(`${w}: group ${g.id} has no settings`); continue; }
          groups[g.id] = mode === 'down' ? { close: closeOf(`${w} group ${g.id}`, v.close, v.lead) } : { lagSecs: lagOf(`${w} group ${g.id}`, v.open) };
          const to = mode === 'down' ? v.close && v.close.berth : v.open && v.open.berth;
          if (to) groups[g.id].timings = timingsOf(`${w} group ${g.id} timings`, v.timings, to, isNum(v.trains) ? v.trains : 0, mode);
        }
        for (const fid of cs.facts) {
          const f = F.factById(fid);
          if (mode === 'up' && f.closeOnly) bad(`${w}: ${fid} is a barrier-down fact (the train ahead / the other way are known for the first train only)`);
          if (f.needs === 'barrier' && !def.liveBarrier) bad(`${w}: ${fid} needs the crossing's barrier feed (definition liveBarrier)`);
          if (f.needs === 'barrier' && closureSecs == null) bad(`${w}: ${fid} needs groups.closureSecs (the usual closure length)`);
          if (f.needs === 'holidays' && !(holidays && holidays.length)) bad(`${w}: ${fid} needs groups.holidays (bank holidays)`);
          if (f.needs === 'context' && !toClearMs.size) bad(`${w}: ${fid} needs groups.dirs.${d}.toClearMs (seconds to cross from each berth)`);
        }
        // Every berth a condition names (and the split's own berth): where a train can still reach it from.
        const berths = new Set([cs.atBerth, ...cs.facts.filter(fid => fid.startsWith('passes:')).map(fid => fid.slice(7))].filter(isId));
        const reach = new Map([...berths].map(b => { const k = `${d}|${b}`; if (!reachMemo.has(k)) reachMemo.set(k, reachOf(routesFile, R, d, b)); return [b, reachMemo.get(k)]; }));
        const est = s.est || {};
        T[mode] = { cs, groups, reach, est: { tau: est.tau || {}, prevT: isNum(est.prevT) ? est.prevT : null, reach: est.reach || {}, toDown: est.toDown || {}, dur: closureSecs } };
      }
      D.types[t] = T;
    }
  }
  return { logic: problems.length ? null : logic, problems };
}

module.exports = { compileLogic, FORMAT };
