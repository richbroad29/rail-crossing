'use strict';

// Loads the crossing definitions: one file per crossing in config/crossings/<id>.json, the
// file name being the crossing id. Returns { <id>: definition } — the same shape the single
// config/crossings.json used to have, so every consumer reads it exactly as before.
//
// A definition holds everything about one crossing (docs/crossing-definition.md on main):
// the backend settings, plus a `presentation` block the backend ignores and the website's
// generator (scripts/build-crossings.js on main) reads.
//
// Not loaded as definitions: anything not named <id>.json with a lower-case id, and generated
// companion files such as <id>.timings.json.

const fs = require('fs');
const path = require('path');
const { isValidArea } = require('./td-paths');
const { compileLogic } = require('./groups/logic');
const { sameWayProblem } = require('./same-way');
const { afterUpProblem } = require('./berth-first/after-up');
const { stillToComeProblems } = require('./berth-first/still-to-come');

const DEFAULT_DIR = path.join(__dirname, '..', 'config', 'crossings');
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

const BOARD_TIMES = ['arrival', 'departure'];
const CLASS_RULES = ['approachStop', 'stopping'];

// --- Which engine predicts a crossing (docs/berth-first-design.md D22, berth-first-v1-plan §3) ---
// `engine` is the one that serves the crossing's page; `shadowEngine`, if set, is fed the same
// inputs beside it and only logged. Absent `engine` means 'classic', today's engine
// (crossing-state.js), so a definition that names neither behaves exactly as before. Rollback is
// a settings change and a restart.
const ENGINES = ['classic', 'berth-first'];
// Engines allowed to serve a page. berth-first serves since Yapton's launch (ticket 22): built, replayed against the
// real barrier (tickets 07, 10) and run end to end through this server. It ran only as a shadow before.
const SERVABLE_ENGINES = ['classic', 'berth-first'];
// It serves a crossing with a departure board too since Portslade's switch (22 Dec 2026): the board poll's direction
// lookup (index.js pollAll, timetableDirection) is answered by either engine.
const engineOf = def => (def && def.engine) || 'classic';
const shadowEngineOf = def => (def && def.shadowEngine) || null;
const usesBerthFirst = def => engineOf(def) === 'berth-first' || shadowEngineOf(def) === 'berth-first';

function engineProblems(def) {
  const problems = [];
  if (def.engine !== undefined) {
    if (!ENGINES.includes(def.engine)) problems.push(`engine must be one of ${ENGINES.join('/')}, is ${JSON.stringify(def.engine)}`);
    else if (!SERVABLE_ENGINES.includes(def.engine)) problems.push(`engine ${def.engine} cannot serve a page yet; it can run only as shadowEngine`);
  }
  if (def.shadowEngine !== undefined) {
    if (!ENGINES.includes(def.shadowEngine)) problems.push(`shadowEngine must be one of ${ENGINES.join('/')}, is ${JSON.stringify(def.shadowEngine)}`);
    else if (def.shadowEngine === engineOf(def)) problems.push(`shadowEngine is the engine that already serves (${def.shadowEngine})`);
  }
  return problems;
}

// --- The berth-first routes file: <id>.routes.json beside the definition ---
// Written by tools/learn-routes.js (berth-first-v1-plan §4) and required by any crossing that
// uses berth-first, serving or shadow. `areas` is every TD area its routes cross: the listener
// has to hear all of them (td-paths.crossingTdAreas), not just the crossing's own td.area.
function routesProblems(routes) {
  const problems = [];
  if (!routes || typeof routes !== 'object' || Array.isArray(routes)) return ['is not a JSON object'];
  if (!Array.isArray(routes.areas) || !routes.areas.length) problems.push('areas must be a non-empty list of TD areas');
  else for (const a of routes.areas) if (!isValidArea(a)) problems.push(`areas: ${JSON.stringify(a)} is not a TD area id`);
  return problems;
}

function loadRoutes(id, source = DEFAULT_DIR) {
  const f = path.join(source, `${id}.routes.json`);
  let routes;
  try {
    routes = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    throw new Error(`crossing ${id} uses berth-first but its routes file ${path.basename(f)} could not be read: ${e.message}`);
  }
  const problems = routesProblems(routes);
  if (problems.length) throw new Error(`routes file ${path.basename(f)}: ${problems.join('; ')}`);
  return routes;
}

// The routes of every crossing that uses berth-first, { <id>: routes }; the rest have none.
function loadRoutesFor(crossings, source = DEFAULT_DIR) {
  const out = {};
  for (const [id, def] of Object.entries(crossings)) if (usesBerthFirst(def)) out[id] = loadRoutes(id, source);
  return out;
}

// The direction slots are the two keys of `directions`; every per-direction block is keyed by
// them, and the code never names one (docs/crossing-definition.md on main). A block keyed by
// anything else would be silently ignored — the shape a half-done rename leaves behind — so
// it is refused here, at load, instead. Returns a list of problems (empty = ok).
function definitionProblems(def) {
  const problems = [];
  const slots = Object.keys(def.directions || {});
  if (slots.length !== 2) {
    problems.push(`directions must name exactly two direction slots, has ${slots.length}`);
    return problems;
  }
  const isSlot = k => slots.includes(k);
  const isComment = k => k.startsWith('_');
  const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
  for (const d of slots) {
    const bt = def.directions[d] && def.directions[d].boardTime;
    if (!BOARD_TIMES.includes(bt)) problems.push(`directions.${d}.boardTime must be one of ${BOARD_TIMES.join('/')}, is ${JSON.stringify(bt)}`);
  }
  const td = def.td || {};
  for (const [k, v] of Object.entries(td)) {
    if (isComment(k) || !isObj(v)) continue;            // e.g. td.area
    if (!isSlot(k)) problems.push(`td.${k} is not a direction slot (${slots.join(', ')})`);
    else if (v.classRule !== undefined && !CLASS_RULES.includes(v.classRule)) {
      problems.push(`td.${k}.classRule must be one of ${CLASS_RULES.join('/')}, is ${JSON.stringify(v.classRule)}`);
    }
    if (isSlot(k) && v.oneLineFrom !== undefined && !(v.approachChain || []).includes(v.oneLineFrom)) problems.push(`td.${k}.oneLineFrom must be a berth of its approachChain, is ${JSON.stringify(v.oneLineFrom)}`);
  }
  const sched = def.schedule || {};
  const before = sched.tiplocsBefore;
  if (before !== undefined) {
    const keys = Object.keys(before).filter(k => !isComment(k));
    if (keys.length !== 2 || !keys.every(isSlot)) {
      problems.push(`schedule.tiplocsBefore must be keyed by the two direction slots (${slots.join(', ')}), has ${keys.join(', ') || 'none'}`);
    } else {
      const other = new Set(before[slots[1]] || []);
      for (const t of before[slots[0]] || []) if (other.has(t)) problems.push(`schedule.tiplocsBefore: ${t} is on both sides`);
    }
  }
  const st = sched.tiploc_station;
  if (st !== undefined && typeof st !== 'string') {
    const keys = isObj(st) ? Object.keys(st).filter(k => !isComment(k)) : [];
    if (!isObj(st) || !keys.every(isSlot) || !keys.every(k => typeof st[k] === 'string')) {
      problems.push(`schedule.tiploc_station must be a TIPLOC or { <direction slot>: TIPLOC }, is ${JSON.stringify(st)}`);
    } else if (sched.stationSide !== undefined) {
      problems.push('schedule.stationSide needs one station for both directions (schedule.tiploc_station a TIPLOC)');
    }
  }
  if (sched.stationSide !== undefined && !isSlot(sched.stationSide)) {
    problems.push(`schedule.stationSide must be a direction slot (${slots.join(', ')}), is ${JSON.stringify(sched.stationSide)}`);
  }
  // Every other block keyed by direction.
  const timing = def.timing || {}, pres = def.presentation || {};
  const keyed = {
    'schedule.interpolation': sched.interpolation,
    'timing.closeBefore': timing.closeBefore,
    'timing.openAfter': timing.openAfter,
    'timing.openAfterSecs.crossingAnchored': timing.openAfterSecs && timing.openAfterSecs.crossingAnchored,
    'timing.openAfterSecs.stationAnchored': timing.openAfterSecs && timing.openAfterSecs.stationAnchored,
    'timing.openLagSecs': timing.openLagSecs,
    'timing.areaEntryLeadSecs': timing.areaEntryLeadSecs,
    'timing.closeTrigger': timing.closeTrigger,
    'presentation.directions': pres.directions,
    'presentation.chain': pres.chain,
    'presentation.offChainEta': pres.offChainEta
  };
  for (const [where, block] of Object.entries(keyed)) {
    if (!isObj(block)) continue;
    for (const k of Object.keys(block)) {
      if (!isComment(k) && !isSlot(k)) problems.push(`${where}.${k} is not a direction slot (${slots.join(', ')})`);
    }
  }
  problems.push(...engineProblems(def), ...engineFixesProblems(def), ...skippedStopsProblems(def), ...betweenClosuresProblems(def));
  return problems;
}

// --- Fixes of the shared engine that move predictions, each on only where the definition names it (`engineFixes`, from the seed) ---
// Rich, 23 Dec 2026: "launching one crossing never changes another". So a fix found at one crossing is off everywhere else until he
// agrees it for that crossing, on evidence measured there. A new crossing takes only the ones its own replayed days show it is better
// with (earlyReturn made Polegate worse: 3S93 goes back past it to Eastbourne first). Absent = off, as before the fix.
const ENGINE_FIXES = {
  aheadGone: 'a train in front counts only if it will still be there when this one reaches the point the groups read (groups/facts.js; Polegate)',
  inOrder: 'a train that crosses more than once follows its own timetable in order: each crossing ticked off, the next one expected late or up to two hours early, none left = not counted down (own-order.js; Yapton)',
  bookedMade: 'a train that has made every crossing it is booked for one way is only possible when seen on that approach again (engine.js _bookedAllMade; Wallsend, Pevensey)',
  earlyReturn: 'a train on its way back is matched to its booked return up to 8 h early once the way out is crossed (engine.js _returnLegs, link.js; Wallsend, Pevensey)',
  comingBack: 'a train that has crossed one way and stands where a route back starts is coming back once it has a new number, or is booked back under its own (engine.js _knownBack; Newhaven Town)',
  oneListing: 'a train the timetable holds several times over, minutes apart, is listed once (engine.js _spareCopy; Newhaven Town)',
  lookAhead: 'trains are worked out only as far ahead as the rows a page is sent, the whole day only when somebody asks for more (look-ahead.js; the same page, less work)'
};
function engineFixesProblems(def) {
  const f = def && def.engineFixes;
  if (f === undefined) return [];
  if (!Array.isArray(f) || new Set(f).size !== f.length || !f.every(x => Object.prototype.hasOwnProperty.call(ENGINE_FIXES, x))) return [`engineFixes must be a list of ${Object.keys(ENGINE_FIXES).join(', ')}, is ${JSON.stringify(f)}`];
  return f.length && !usesBerthFirst(def) ? ['engineFixes are read by the berth-first engine only'] : [];
}

// `skippedStops`: the directions in which a train that skips its last stop near the crossing is timed as one that passes
// (berth-first/groups.js _stopsMade; live-crossings ticket 22). Only where it was measured that the barrier comes down for such
// trains as it does for passing ones (tools/launch/skipped-stops.js), and only where passing trains have a group of their own.
function skippedStopsProblems(def) {
  const s = def && def.skippedStops;
  if (s === undefined) return [];
  const dirs = Object.keys((def && def.directions) || {}), G = ((def && def.groups) || {}).dirs || {}, st = ((def && def.schedule) || {}).tiploc_station;
  if (!Array.isArray(s) || !s.length || new Set(s).size !== s.length || !s.every(d => dirs.includes(d))) return [`skippedStops must be a list of ${dirs.join(', ')}, is ${JSON.stringify(s)}`];
  if (!usesBerthFirst(def)) return ['skippedStops is read by the berth-first engine only'];
  return s.flatMap(d => [...['stopping', 'passing'].filter(t => !((((G[d] || {}).types || {})[t] || {}).trains > 0)).map(t => `skippedStops: ${d} has no group measured for ${t} trains`),
    ...(st && (typeof st === 'string' || st[d]) ? [] : [`skippedStops: schedule.tiploc_station names no station for ${d}`])]);
}

// The measured times between closures (berth-first only): the wait after a barrier-up and the shortest closure
// (timing.afterBarrierUp, berth-first/after-up.js), and how far ahead BARRIERS DOWN stays until the train is seen at its
// trigger (timing.downGuardSecs). And until when a booked train not under way yet counts down (timing.countUnseen, engine.js). Absent: the engine's own rules. Never a default, never another crossing's.
function betweenClosuresProblems(def) {
  const t = (def && def.timing) || {}, g = t.downGuardSecs, out = [afterUpProblem(t.afterBarrierUp)].filter(Boolean);
  if (g !== undefined && !(Number.isFinite(g) && g >= 0 && g <= 120)) out.push(`timing.downGuardSecs must be seconds, 0-120, is ${JSON.stringify(g)}`);
  if (t.afterBarrierUp && !Number.isFinite(t.mergeOppositeMaxGapSecs)) out.push('timing.afterBarrierUp needs timing.mergeOppositeMaxGapSecs (which trains share a closure)');
  const u = t.countUnseen, dirs = Object.keys((def && def.directions) || {});
  if (u !== undefined && !(u && typeof u === 'object' && Object.keys(u).length && Object.entries(u).every(([d, s]) => dirs.includes(d) && Number.isFinite(s) && s >= 60 && s <= 1800))) out.push(`timing.countUnseen must be { <direction>: seconds, 60-1800 }, is ${JSON.stringify(u)}`);
  if ((g !== undefined || t.afterBarrierUp !== undefined || u !== undefined) && !usesBerthFirst(def)) out.push('timing.afterBarrierUp, timing.downGuardSecs and timing.countUnseen are read by the berth-first engine only');
  return out;
}

// `source` is the definitions folder (default config/crossings), or — for scripts that still
// take a --config file — a single JSON file in the old all-crossings shape.
function loadCrossings(source = DEFAULT_DIR, opts = {}) {
  if (source.endsWith('.json')) return JSON.parse(fs.readFileSync(source, 'utf8'));
  const out = {};
  for (const f of fs.readdirSync(source).sort()) {
    if (!f.endsWith('.json')) continue;
    const id = f.slice(0, -'.json'.length);
    if (!ID_RE.test(id)) continue;                 // e.g. portslade.timings.json
    try {
      out[id] = JSON.parse(fs.readFileSync(path.join(source, f), 'utf8'));
    } catch (e) {
      throw new Error(`crossing definition ${f}: ${e.message}`);
    }
    const problems = definitionProblems(out[id]);
    if (problems.length) throw new Error(`crossing definition ${f}: ${problems.join('; ')}`);
    // A crossing that uses berth-first without a usable routes file is refused here, at load,
    // rather than running blind.
    const routes = usesBerthFirst(out[id]) ? loadRoutes(id, source) : null;
    // Its groups (written from the logic tool; ticket 11), checked against its routes. Any problem refuses THIS crossing
    // only, with every reason in one log line: at 1000s of crossings one bad block must not take the others down.
    // Its real barrier's holds the same way (liveBarrierProblems), and whether same-way trains share a closure.
    const gp = [...groupsProblems(out[id], routes).map(p => `groups: ${p}`), ...liveBarrierProblems(out[id]),
      ...[sameWayProblem(out[id].timing)].filter(Boolean)];
    if (gp.length) {
      (opts.log || console.error)(`crossing definition ${f}: REFUSED, not loaded: ${gp.join('; ')}`);
      if (opts.refused) opts.refused[id] = gp;
      delete out[id];
    }
  }
  return out;
}

// A definition's groups block: none = no problems. Groups are read by the berth-first engine only.
function groupsProblems(def, routes) {
  if (!def || !def.groups) return [];
  if (!usesBerthFirst(def)) return ['groups need the berth-first engine (engine or shadowEngine)'];
  return compileLogic(def, routes).problems;
}

// A definition's liveBarrier block (its real barrier, where the feed reports it): none = no problems. Its two holds decide
// which trains share the closure the barrier is down for (berth-first/engine.js) and are measured for each crossing
// (crossing-launch skill; Yapton 6 Dec): never a default, never another crossing's, so a block without them is refused. Its
// numbers for the closures still to come (berth-first/still-to-come.js) may be absent: that rule is then off.
function liveBarrierProblems(def) {
  const b = def && def.liveBarrier;
  if (!b) return [];
  const h = b.holdForNextSecs;
  if (!h || typeof h !== 'object') return ['liveBarrier.holdForNextSecs { beforeUp, overdue } is missing: measured per crossing (crossing-launch skill)'];
  const chains = {};
  for (const d of Object.keys(def.directions || {})) chains[d] = ((def.td && def.td[d]) || {}).approachChain || [];
  return ['beforeUp', 'overdue'].filter(k => !(Number.isFinite(h[k]) && h[k] >= 0 && h[k] <= 600))
    .map(k => `liveBarrier.holdForNextSecs.${k} must be seconds, 0-600, is ${JSON.stringify(h[k])}`).concat(stillToComeProblems(b, chains));
}

module.exports = {
  loadCrossings, definitionProblems, liveBarrierProblems, DEFAULT_DIR,
  ENGINES, SERVABLE_ENGINES, engineOf, shadowEngineOf, usesBerthFirst,
  loadRoutes, loadRoutesFor, routesProblems, groupsProblems, betweenClosuresProblems, skippedStopsProblems, ENGINE_FIXES
};
