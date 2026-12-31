#!/usr/bin/env node
'use strict';
/**
 * Writes a crossing's whole definition (config/crossings/<id>.json) from what its launch decided, so nobody copies another
 * crossing's file or types a number into one (Yapton ticket 10; Rich 4 Dec: launching the next crossing should need only
 * the groups, triggers and lags in the logic tool, plus the go words). Four inputs, each with one owner:
 *
 *   desk facts  config/crossings/<id>.seed.json, filled once (crossing-launch Stages 1-4): name, road, crossing number and
 *               type, the signalling area, each direction's clear step, Up/Down line, board time and places beyond, the
 *               timing points either side, the barrier's code in the feed, the page's words. The same file
 *               tools/learn-routes.js starts from.
 *   routes      config/crossings/<id>.routes.json (tools/learn-routes.js)
 *   the tool    Rich's saved settings + the tool's data and context files -> the groups block (tools/write-logic.js)
 *   the holds   config/crossings/<id>.holds.json: which trains share a closure, Rich's pick from data Claude presents
 *               (crossing-launch CLOSURE-SHARING.md); also, where measured, afterBarrierUp, downGuardSecs and countUnseen
 *
 * Every other setting the engine still reads is worked out here, the same way for every crossing, from those four
 * (each says how in its _comment). They are what the engine falls back on for a train it has no group for yet, so
 * they come from the settings Rich locked for each train TYPE in the tool:
 *   timing.closeTrigger.<d>.classes   the engine's four classes from the tool's types: stopping <- stopping,
 *                                     fast <- passing (and trains with no timetable entry, as the engine classes them),
 *                                     freight <- freight, ecs <- ecs; each the type's trigger berth and offset
 *   timing.closeTrigger.<d>.crossingLeadSecs   the lead of the direction's busiest type; safetyNetSecs the same
 *   timing.openLagSecs / openAfterSecs         barrier-up lags (to the raise start) of the busiest passenger type and freight
 *   timing.closeBefore / openAfter             the same two in minutes (the oldest fallback)
 *   td.<d>.approach                   the busiest type's trigger and the berth after it on its busiest route
 *   td.<d>.approachChain              the busiest route's berths in the signalling area, from the last place trains pass each
 *                                     other (lastPassing) up to the clear step, with each
 *                                     type trigger off that route (and the berth before it) put in before the berth
 *                                     where its route joins
 *   td.<d>.oneLineFrom                the first berth of the chain from which every train is on the one line (oneLineFrom): only
 *                                     from there does a place on it say which train is in front. Left out when that is all of it
 *   schedule                          the station before the crossing and the timing points, from the seed; the
 *                                     timetable-matching fraction from the seed (a map GUESS, used only to pick the
 *                                     timetable entry: the timing uses each group's measured crossing point)
 * Anything missing is refused (exit 1, every reason listed): never a default, never another crossing's number.
 *
 * usage: node tools/write-definition.js <id> --settings FILE --data FILE --ctx FILE --out FILE
 *          [--holidays FILE]  GOV.UK bank-holidays.json, as tools/write-logic.js
 *          [--seed FILE] [--routes FILE] [--holds FILE]   default config/crossings/<id>.seed.json / .routes.json / .holds.json
 *          [--compare FILE]   print every setting that differs from FILE (another definition of the same crossing)
 */
const fs = require('fs');
const path = require('path');
const { SHARES } = require('../src/same-way');
const { buildBlock, holidaysFrom } = require('./write-logic');
const { definitionProblems, liveBarrierProblems } = require('../src/crossing-definitions');
const { compileLogic } = require('../src/groups/logic');

const CFG = path.join(__dirname, '..', 'config', 'crossings');
const ENGINE_CLASS = { stopping: 'stopping', fast: 'passing', freight: 'freight', ecs: 'ecs' };   // engine class <- tool type
const PASSENGER = ['stopping', 'passing', 'none', 'test', 'ecs'];
const MIN_AFTER_STRIKE_SECS = 10;   // the classic engine's guard; groups don't use it (ticket 07 fix 2)

const bare = (id, area) => { const i = id.indexOf(':'); return i < 0 ? id : (id.slice(0, i) === area ? id.slice(i + 1) : null); };
const round1 = x => Math.round(x * 10) / 10;
const ceil1 = x => Math.ceil(x * 10 - 1e-9) / 10;
const slotsOf = o => Object.keys(o || {}).filter(k => !k.startsWith('_'));

// The direction's tool types, busiest first (closures on record), with their locked settings.
function typesOf(groups, d) {
  const T = (((groups || {}).dirs || {})[d] || {}).types || {};
  return Object.entries(T).map(([type, t]) => ({ type, ...t })).sort((a, b) => (b.trains || 0) - (a.trains || 0) || (a.type < b.type ? -1 : 1));
}

// The direction's busiest learned route, as a list of berth ids.
function busiestRoute(routes, d, having) {
  const rs = (((routes || {}).directions || {})[d] || {}).routes || [];
  const ok = rs.filter(r => Array.isArray(r.berths) && (!having || r.berths.includes(having)));
  ok.sort((a, b) => (b.share || 0) - (a.share || 0) || (a.id < b.id ? -1 : 1));
  return ok[0] || null;
}

// Where on a route the order of two trains is settled: the berth the tracks have rejoined by after the last place trains were
// seen passing each other (learn-routes.js overtaking, PASSED_MIN times or more at one split). The engine takes a train further
// along the approach chain to be in front for good, and any train off it to be behind (timing.js _chainIndex, after-up.js), so
// a chain running back through a station with several platforms gets the order wrong: Polegate's went through Eastbourne, and
// in 26 Oct - 19 Nov 2026 the train taken to be in front was the later one 17% of the time (from X7:0106 on: never).
const PASSED_MIN = 3;
function lastPassing(routes, d, berths, notes) {
  const D = routes.directions[d], o = D.overtaking, joins = new Set((D.merges || []).map(m => m.berth)), at = new Map();
  for (const w of (o && o.differentTracks && o.differentTracks.where) || []) { const b = String(w.split).split(' | ')[0]; at.set(b, (at.get(b) || 0) + w.n); }
  let from = 0;
  for (const [b, n] of at) {
    const i = berths.indexOf(b);
    if (i < 0 || n < PASSED_MIN) continue;
    let j = i + 1; while (j < berths.length && !joins.has(berths[j])) j++;
    while (j + 1 < berths.length && joins.has(berths[j + 1])) j++;
    if (j < berths.length && j > from) { from = j; notes.push(`${d}: approach chain starts at ${berths[j]}: ${n} trains passed another after ${b}`); }
  }
  return from;
}

// td.<d>.oneLineFrom: the first berth of the chain that LINE_SHARE of the trains reaching the crossing pass, as they do every
// berth after it. null: the whole chain is one line. A trigger on another line brings that line's berths into the chain, and a
// chain can hold a station's platforms, so a place before the lines join says nothing about which train is in front: Hampden
// Park's (41-57% of the trains at each berth before the join, 100% after) held trains behind ones on the other line. At the
// other four of 23 Dec 2026 every berth has 95% or more.
const LINE_SHARE = 0.9;
function oneLineFrom(routes, d, area, chain) {
  const clear = `${area}:${chain[chain.length - 1]}`, n = r => r.n || r.share || 0;
  const rs = ((((routes || {}).directions || {})[d] || {}).routes || []).filter(r => Array.isArray(r.berths) && r.berths.includes(clear));
  const all = rs.reduce((s, r) => s + n(r), 0), used = b => rs.reduce((s, r) => s + (r.berths.includes(`${area}:${b}`) ? n(r) : 0), 0);
  let i = chain.length - 1; while (i > 0 && used(chain[i - 1]) >= LINE_SHARE * all) i--;
  return i > 0 ? chain[i] : null;
}

// td.<d>.approachChain: see the header.
function approachChain(routes, d, area, clearFrom, triggers, notes, whole = false) {
  const r1 = busiestRoute(routes, d);
  if (!r1) return { problem: `routes: no route for direction ${d}` };
  const cut = r1.berths.indexOf(`${area}:${clearFrom}`);
  if (cut < 0) return { problem: `routes: the busiest ${d} route ${r1.id} does not reach the clear step's berth ${area}:${clearFrom}` };
  const from = whole ? 0 : Math.min(cut, lastPassing(routes, d, r1.berths, notes));
  const chain = r1.berths.slice(from, cut + 1).map(b => bare(b, area)).filter(Boolean);
  for (const trig of triggers) {
    const tb = bare(trig, area);
    if (!tb) { notes.push(`${d}: trigger ${trig} is outside area ${area}: not on the approach chain (the group still records it)`); continue; }
    if (chain.includes(tb)) continue;
    const r = busiestRoute(routes, d, trig);
    if (!r) { notes.push(`${d}: trigger ${trig} is on no learned route: not on the approach chain`); continue; }
    const i = r.berths.indexOf(trig);
    let j = i + 1; while (j < r.berths.length && !chain.includes(bare(r.berths[j], area))) j++;
    if (j >= r.berths.length) { notes.push(`${d}: ${r.id} through ${trig} never joins the approach chain`); continue; }
    const branch = r.berths.slice(Math.max(0, i - 1), j).map(b => bare(b, area)).filter(b => b && !chain.includes(b));
    const join = chain.indexOf(bare(r.berths[j], area));
    chain.splice(Math.max(0, join - 1), 0, ...branch);
    notes.push(`${d}: approach chain takes ${branch.join(', ')} from ${r.id} (trigger ${tb}), before ${chain[join - 1 + branch.length] || 'the join'}`);
  }
  return { chain, route: r1.id };
}

// The definition from the four inputs: { def, problems, notes }. Pure: reads nothing.
function composeDefinition({ id, seed, routes, groups, holds, sources = {} }) {
  const problems = [], notes = [];
  const need = (cond, msg) => { if (!cond) problems.push(msg); return cond; };
  const S = seed || {}, F = S.facts || {}, area = S.area;
  const slots = slotsOf(S.directions);
  need(slots.length === 2, `seed: directions must name two slots, has ${slots.length}`);
  for (const k of ['name', 'road', 'crossingNumber', 'crossingType']) need(F[k] != null, `seed: facts.${k} is missing`);
  need(typeof area === 'string' && area, 'seed: area is missing');
  need(S.presentation && typeof S.presentation === 'object', 'seed: presentation is missing');
  need(groups && groups.dirs, 'the tool: no groups block');
  const H = holds || {};
  need(Number.isFinite(H.mergeOppositeMaxGapSecs), 'holds: mergeOppositeMaxGapSecs is missing (Rich\'s pick: crossing-launch CLOSURE-SHARING.md)');
  need(SHARES.includes(H.sameDirectionShare), `holds: sameDirectionShare must be ${SHARES.join('/')} (Rich's pick: crossing-launch CLOSURE-SHARING.md), is ${JSON.stringify(H.sameDirectionShare)}`);
  if (S.barrier) for (const k of ['beforeUp', 'overdue'])
    need(Number.isFinite((H.holdForNextSecs || {})[k]), `holds: holdForNextSecs.${k} is missing (the barrier is in the feed: Rich's pick, CLOSURE-SHARING.md)`);
  if (problems.length) return { def: null, problems, notes };

  const sched = S.schedule || {}, before = sched.before || {}, between = sched.between || [];
  const def = {
    _comment: `Written by tools/write-definition.js from ${sources.seed || `${id}.seed.json`} (desk facts), ${sources.routes || `${id}.routes.json`}, ` +
      `the logic tool (${sources.settings || 'settings'}) and ${sources.holds || `${id}.holds.json`} (Rich's holds). Never edit by hand: change the input and rerun it.`,
    name: F.name, road: F.road, crossingNumber: F.crossingNumber, crossingType: F.crossingType,
    engine: 'berth-first',
    directions: {}, td: { area }, schedule: {}, timing: {},
  };
  if (F._provenance) def._comment_facts = F._provenance;

  const timing = def.timing;
  timing._comment = 'The fallbacks for a train with no group yet, from the settings Rich locked per train TYPE in the logic tool ' +
    '(classes: stopping <- stopping, fast <- passing, freight <- freight, ecs <- ecs; lead and lags from the busiest types). Every grouped train uses its group\'s own.';
  timing.closeBefore = {}; timing.openAfter = {};
  timing.openAfterSecs = { _comment: 'bestTime + these when no clear step yet: the passenger barrier-up lag.', crossingAnchored: {}, stationAnchored: {} };
  timing.openLagSecs = { _comment: 'Barrier up (the barrier STARTS rising) after the last train\'s clear step: the busiest passenger type\'s lag and the freight type\'s, as written into the groups block.' };
  timing.closeTrigger = {};

  for (const d of slots) {
    const sd = S.directions[d] || {};
    need(sd.clear && sd.clear.from && sd.clear.to, `seed: directions.${d}.clear { from, to } is missing`);
    for (const k of ['line', 'boardTime']) need(sd[k] != null, `seed: directions.${d}.${k} is missing`);
    def.directions[d] = { line: sd.line, boardTime: sd.boardTime };
    if (sd.placesBeyond) def.directions[d].placesBeyond = sd.placesBeyond;
    if (!sd.clear) continue;

    const types = typesOf(groups, d);
    if (!need(types.length, `the tool: no types for direction ${d}`)) continue;
    const byType = Object.fromEntries(types.map(t => [t.type, t]));
    const main = types[0];
    const trigB = t => t && t.close && t.close.berth;

    // The legacy per-class triggers, in the area's bare berth names.
    const classes = {};
    for (const [cls, type] of Object.entries(ENGINE_CLASS)) {
      const t = byType[type];
      if (!t || !t.close) { notes.push(`${d}: no tool type "${type}": the engine's ${cls} class has no trigger of its own (falls back to the approach berth)`); continue; }
      const b = bare(t.close.berth, area);
      if (!b) { notes.push(`${d}: ${type}'s trigger ${t.close.berth} is outside area ${area}: no ${cls} class trigger`); continue; }
      classes[cls] = { berth: b, offsetSecs: t.close.offset, _from: `tool type ${type} (${t.trains || 0} closures)` };
    }
    const lead = main.lead;
    need(Number.isFinite(lead), `the tool: ${d} ${main.type} has no lead`);
    const passenger = types.find(t => PASSENGER.includes(t.type) && t.open && Number.isFinite(t.open.lag));
    const freight = byType.freight && byType.freight.open && Number.isFinite(byType.freight.open.lag) ? byType.freight : passenger;
    if (!need(passenger, `the tool: ${d} has no passenger type with a barrier-up lag`)) continue;
    if (freight === passenger) notes.push(`${d}: no freight barrier-up lag in the tool: freight uses ${passenger.type}'s`);

    timing.closeTrigger[d] = {
      _comment: `crossingLeadSecs = the lead of ${d}'s busiest type (${main.type}, ${main.trains || 0} closures), used before a train with no group strikes its trigger; ` +
        'safetyNetSecs the same: the backstop for a train that never strikes it (the engine clamps it to the predicted close).',
      classes, crossingLeadSecs: lead, minAfterStrikeSecs: MIN_AFTER_STRIKE_SECS, safetyNetSecs: lead,
    };
    timing.openLagSecs[d] = { passenger: passenger.open.lag, freight: freight.open.lag };
    timing.openAfterSecs.crossingAnchored[d] = passenger.open.lag;
    timing.openAfterSecs.stationAnchored[d] = passenger.open.lag;
    timing.closeBefore[d] = round1(lead / 60);
    timing.openAfter[d] = ceil1(passenger.open.lag / 60);

    // td: the approach berth, the chain, the clear step.
    const mainTrig = trigB(main);
    const r = busiestRoute(routes, d, mainTrig);
    const k = r ? r.berths.indexOf(mainTrig) : -1;
    const ap = bare(mainTrig, area), apTo = r && k >= 0 && k + 1 < r.berths.length ? bare(r.berths[k + 1], area) : null;
    need(ap && apTo, `${d}: the busiest type's trigger ${mainTrig} is not followed by a berth in area ${area} on any learned route`);
    const ch = approachChain(routes, d, area, sd.clear.from, [...new Set(types.map(trigB).filter(Boolean))], notes, S.approachChainWhole === true);
    if (ch.problem) { problems.push(ch.problem); continue; }
    def.td[d] = {
      classRule: sd.classRule || 'stopping',
      approach: { from: ap, to: apTo },
      clear: { from: sd.clear.from, to: sd.clear.to },
      approachChain: ch.chain,
    };
    const line = S.approachChainWhole === true ? null : oneLineFrom(routes, d, area, ch.chain);   // Yapton: live as it is
    if (line) { def.td[d].oneLineFrom = line; notes.push(`${d}: every train is on the one line only from ${line}: before it a place on the approach chain does not say which train is in front`); }
    def.td._comment_chain = 'approachChain: the busiest learned route\'s berths in the area up to the clear step, nearest last, with each type ' +
      'trigger off that route put in before its route joins (tools/write-definition.js). approach: the busiest type\'s trigger and the berth after it.';

    need((before[d] || []).length, `seed: schedule.before.${d} is missing (the timing points a train going ${d} passes before the crossing)`);
  }
  timing.mergeOppositeMaxGapSecs = H.mergeOppositeMaxGapSecs;
  timing.sameDirectionShare = H.sameDirectionShare;
  if (H._provenance) timing._comment_mergeOppositeMaxGapSecs = H._provenance;
  // The measured times between closures, where the holds file has them (the loader checks their shape): how soon the barrier comes
  // down again (tools/start-settings.js), and until when a booked train not moving yet counts down (crossing-improve measure.js).
  for (const k of ['afterBarrierUp', 'downGuardSecs', 'countUnseen']) if (H[k] !== undefined) timing[k] = H[k];

  // schedule: the station just before the crossing each way, the timing points before it, and the timetable-matching point.
  const station = {}, interp = { _comment: `GUESS (desk fact, seed): ${sched._comment_fraction || 'where the crossing lies between the two timing points'}. ` +
    'Used only to pick the timetable entry nearest the clear step; the timing uses each group\'s measured crossing point.' };
  for (const d of slots) {
    const b = before[d] || [];
    station[d] = b[b.length - 1];
    // One pair for both ways, or { <direction>: [from, to] } with a fraction each, where trains that pass twice in one timetable
    // entry are timed at other points each way (Newhaven Town). tools/check-timetable.js says which trains a pair loses.
    if (!Array.isArray(between)) {
      const p = between[d], f = (sched.fraction || {})[d];
      if (need(Array.isArray(p) && p.length === 2 && Number.isFinite(f), `seed: schedule.between.${d} must be [from, to] with schedule.fraction.${d}`)) interp[d] = { from: p[0], to: p[1], fraction: f };
    } else if (between.length === 2 && Number.isFinite(sched.fraction)) {
      const fwd = b.includes(between[0]);
      interp[d] = fwd ? { from: between[0], to: between[1], fraction: sched.fraction } : { from: between[1], to: between[0], fraction: round1(1 - sched.fraction) };
    }
  }
  // A crossing at the end of its own station's platform (seed schedule.station) has that one station both ways: trains one
  // way leave it just before the road, the other way call at it just after.
  if (sched.station) need(slots.some(d => (before[d] || []).includes(sched.station)), `seed: schedule.station ${sched.station} is in neither schedule.before list (put it on the side it stands)`);
  def.schedule = { tiploc_station: sched.station || station, tiplocsBefore: before };
  if (slots.every(d => interp[d])) def.schedule.interpolation = interp;
  else notes.push('seed: no schedule.between + fraction: no timetable interpolation written');

  if (S.barrier) {
    def.liveBarrier = { area: S.barrier.area || area, crossing: S.barrier.crossing };
    if (S.barrier.downBit === false) def.liveBarrier.downBit = false;
    def.liveBarrier.holdForNextSecs = { beforeUp: H.holdForNextSecs.beforeUp, overdue: H.holdForNextSecs.overdue };
    if (H._provenance) def.liveBarrier._comment_holdForNextSecs = H._provenance;
    // The closures still to come (src/berth-first/still-to-come.js): measured per crossing once it has its own record; off until then.
    for (const [k, off] of [['whenTimePasses', 'the page says "Overdue" once a barrier-down time runs out'], ['shortestAheadSecs', 'a closure still to come may be shown shorter than any real one']]) {
      if (H[k] === undefined) { notes.push(`holds: no ${k}: ${off}`); continue; }
      def.liveBarrier[k] = H[k];
      if (H[`_comment_${k}`]) def.liveBarrier[`_comment_${k}`] = H[`_comment_${k}`];
    }
  }
  if (S.push !== undefined) def.push = S.push;
  if (S.live) def.live = S.live;
  // The feedback Sheet's address and the confidence windows: shared by every crossing unless its seed sets its own
  // (config/page-defaults.json; Rich 15 Dec 2026). Main's page builder refuses a crossing without either.
  const PD = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'page-defaults.json'), 'utf8'));
  def.feedbackUrl = S.feedbackUrl || PD.feedbackUrl;
  if (!S.feedbackUrl) notes.push('feedbackUrl: the shared feedback Sheet (config/page-defaults.json)');
  def.presentation = { ...S.presentation };
  if (!def.presentation.confidenceWindows) {
    def.presentation.confidenceWindows = { ...PD.confidenceWindows };
    notes.push('presentation.confidenceWindows: the shared defaults (config/page-defaults.json)');
  }
  def.groups = groups;
  // The directions in which a train that skips its last stop is timed as a passing one (tools/launch/skipped-stops.js); none = off.
  if (H.skippedStops) { def.skippedStops = H.skippedStops.slice(); if (H._comment_skippedStops) def._comment_skippedStops = H._comment_skippedStops; }
  // Fixes of the shared engine this crossing has (crossing-definitions.js ENGINE_FIXES): the seed names them; none = off.
  if (S.engineFixes) def.engineFixes = S.engineFixes.slice(); else notes.push('seed: no engineFixes: the engine runs without the fixes crossings opt into (crossing-definitions.js ENGINE_FIXES)');
  return { def, problems, notes };
}

// The loader's own checks on the written file, except that berth-first may not serve yet (the server's call, at load).
function validate(def, routes) {
  const p = definitionProblems(def).filter(x => !/cannot serve a page yet/.test(x));
  p.push(...liveBarrierProblems(def));
  p.push(...compileLogic(def, routes).problems.map(x => `groups: ${x}`));
  return p;
}

// Every leaf that differs, comments and the written stamps aside: [path, old, new].
function differences(a, b, at = '', out = []) {
  const skip = k => k.startsWith('_') || k === 'written';
  const isObj = v => v && typeof v === 'object';
  if (isObj(a) && isObj(b) && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter(k => !skip(k)));
    for (const k of keys) differences(a[k], b[k], at ? `${at}.${k}` : k, out);
  } else if (JSON.stringify(a) !== JSON.stringify(b)) out.push([at, a, b]);
  return out;
}

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else pos.push(argv[i]); }
  return { pos, opt };
}

if (require.main === module) {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const id = pos[0];
  if (!id || !opt.settings || !opt.data || !opt.ctx || !opt.out) {
    console.error('usage: node tools/write-definition.js <id> --settings FILE --data FILE --ctx FILE --out FILE [--holidays FILE] [--seed FILE] [--routes FILE] [--holds FILE] [--compare FILE]');
    process.exit(2);
  }
  const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
  const files = { seed: opt.seed || path.join(CFG, `${id}.seed.json`), routes: opt.routes || path.join(CFG, `${id}.routes.json`),
    holds: opt.holds || path.join(CFG, `${id}.holds.json`) };
  for (const [k, f] of Object.entries(files)) if (!fs.existsSync(f)) { console.error(`${k}: ${f} not found`); process.exit(1); }
  const saved = read(opt.settings), D = read(opt.data), CX = read(opt.ctx);
  if (!CX.toClearMs) { console.error(`${opt.ctx}: no toClearMs table (rebuild the data with tools/logic-data.js --ctx)`); process.exit(1); }
  const built = buildBlock({ saved, D, CX, holidays: holidaysFrom(opt.holidays, D.generated.from) });
  for (const n of built.notes) console.log(`note: ${n}`);
  if (built.problems.length) { console.error('Not written (the tool\'s settings):\n  ' + built.problems.join('\n  ')); process.exit(1); }
  const routes = read(files.routes);
  const sources = { seed: path.basename(files.seed), routes: path.basename(files.routes), holds: path.basename(files.holds),
    settings: `settings v${saved.version} saved ${saved.savedAt}, data ${D.generated.contentSha256 || '?'}` };
  const { def, problems, notes } = composeDefinition({ id, seed: read(files.seed), routes, groups: built.block, holds: read(files.holds), sources });
  for (const n of notes) console.log(`note: ${n}`);
  const all = def ? [...problems, ...validate(def, routes)] : problems;
  if (all.length) { console.error('Not written:\n  ' + all.join('\n  ')); process.exit(1); }
  fs.writeFileSync(opt.out, JSON.stringify(def, null, 2) + '\n');
  console.log(`${path.basename(opt.out)}: ${id} written (${slotsOf(def.directions).join(' / ')}, engine ${def.engine}${def.liveBarrier ? ', live barrier' : ''})`);
  if (opt.compare) {
    const diff = differences(read(opt.compare), def);
    console.log(`compared with ${opt.compare}: ${diff.length} setting(s) differ (comments and written stamps aside)`);
    for (const [p, a, b] of diff) console.log(`  ${p}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
  }
}

module.exports = { lastPassing, oneLineFrom, composeDefinition, validate, differences, approachChain, busiestRoute, ENGINE_CLASS };
