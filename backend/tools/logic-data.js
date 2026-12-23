#!/usr/bin/env node
'use strict';
/**
 * The logic tool's data file for one crossing (.scratch/yapton-logic, ticket "Data for the logic tool").
 *
 * For every real closure of the crossing (lights on .. barrier fully up), the first train to cross and the last, each
 * with its train type and every berth strike on its way in and out, in seconds from the closure's start. The page
 * plots a chosen berth's strikes against the closure start (close views, first train) or end (open views, last train).
 * Nothing here is crossing-specific: the crossing comes from its definition (config/crossings/<id>.json) or seed
 * (<id>.seed.json), its learned routes (<id>.routes.json), and a list of real closures from any source.
 *
 * usage: node tools/logic-data.js <crossing> <from-date> <to-date> --out FILE
 *          [--barrier CODE]      closures from the decoded barrier log (logs/sclass/barrier-*): "up" bit off .. "up" bit on
 *          [--closures FILE]     or from any source: JSONL lines {start, end} (ISO or epoch ms), optionally `raise` (when
 *                                the barrier started rising): generated.barrierRise, which write-logic takes off the lags
 *          [--every-crossing]    or every train's own clear step, as a closure of its own: for berth timings only (seconds
 *                                between two berths), on days with no barrier record (write-logic.js --berths). Never for
 *                                triggers, leads or lags: its closures are not the barrier's
 *          [--logs DIR]          root holding td-all/, sclass/, td/ (default backend/data/logs)
 *          [--cif FILE]          a full CIF extract for train types (default: newest data/schedule/archive/cif-full-*)
 *          [--def FILE]          the definition whose current settings are shown (default <id>.json, else <id>.draft.json)
 *          [--corpus FILE]       Network Rail CORPUS (default data/corpus/corpus-latest.json.gz): plain names for timing points
 *          [--holidays FILE]     GOV.UK bank-holidays.json: England and Wales bank holidays in the window
 *          [--ctx FILE]          also write the per-strike context file (other trains around each strike; grouping rules)
 *          [--darwin DIR]        Darwin logger's hourly files (data/logs/darwin): each train's ACTUAL departure from the last
 *                                station it calls at before the crossing, Darwin's own (Yapton ticket 25 part 5: board steps)
 *          [--fit-until DATE]    the timings are fitted on closures up to this London date (the file keeps later ones; the
 *                                board steps also read Darwin's departures after it): generated.fitUntil
 *
 * Train types (map standing decision, 25 Nov), first that applies: test (headcode 1Q.., 3...); ecs and freight (timetable
 * category, else the headcode); stopping (booked to call at the station each direction leaves just before the crossing,
 * or at the crossing's own station); passing (booked to pass it); none (a passenger train with no timetable entry, so
 * whether it stops can't be known). Each train also says whether a timetable entry linked.
 * Strikes kept: those from 20 min before the closure starts to 3 min after it ends.
 * Berths: every berth on the crossing's learned routes first, struck or not, then any other berth struck (ticket 21).
 * Each direction says which berths the app times trains in (dirs[].onRoute, read as the engine reads the routes): the
 * tool offers only those as a trigger, so every setting is one the app can act on.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { catalogue, datesBetween } = require('./lib/td-sources');
const { loadSpec, trackPass } = require('./learn-routes');
const { loadCif, link } = require('./lib/cif-link');
const FACTS = require('../src/groups/facts');   // train types, defined once for the tool and the app (ticket 11)
const { compileRoutes } = require('../src/berth-first/routes');
const { logFiles, readLines } = require('../src/darwin-table');
const { darwinTimeMs } = require('../src/berth-first/forecast');
const { parseLondonWallClock, shiftDateStamp } = require('../src/time-utils');

const ROOT = path.join(__dirname, '..');
// Strikes are kept this long before the closure (or the crossing): long enough for the furthest signal's slow trains. At 20 min
// (until 23 Dec 2026) only the fast ones reached the furthest signals' figures: Polegate X7:T701, 1,885 s to the crossing, was
// written as 1,298, and Yapton's live page had trains 20-25 min ahead about 5 min too early (25 and 29 Nov 2026).
const BEFORE_MS = 60 * 60e3, AFTER_MS = 3 * 60e3, CLEAR_SLACK_MS = 5e3;
const TYPES = FACTS.TYPES;

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else pos.push(argv[i]); }
  return { pos, opt };
}
const readMaybeGz = p => (p.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(p)).toString() : fs.readFileSync(p, 'utf8')).split('\n').filter(Boolean);
const toMs = v => (typeof v === 'number' ? v : Date.parse(v));

// Real closures from the decoded barrier log: LOWER_START ("up" bit off = lights on) .. OPEN ("up" bit on), each with
// the moment the barrier started rising (RAISE_START, "down" bit off) when the log has it: `raise` (Yapton ticket 07).
function closuresFromBarrier(sclassDir, code, dates) {
  const ev = [];
  for (const d of dates) {
    const f = [`barrier-${d}.jsonl.gz`, `barrier-${d}.jsonl`].map(x => path.join(sclassDir, x)).find(fs.existsSync);
    if (!f) continue;
    for (const l of readMaybeGz(f)) { let o; try { o = JSON.parse(l); } catch (e) { continue; }
      if (o.crossing === code && (o.phase === 'LOWER_START' || o.phase === 'RAISE_START' || o.phase === 'OPEN')) ev.push({ t: Date.parse(o.feedTime || o.ts), phase: o.phase }); }
  }
  ev.sort((a, b) => a.t - b.t);
  const out = []; let open = null, raise = null;
  for (const e of ev) {
    if (e.phase === 'LOWER_START') { open = e.t; raise = null; }
    else if (e.phase === 'RAISE_START') { if (open !== null) raise = e.t; }
    else if (open !== null) { out.push(raise !== null ? { start: open, end: e.t, raise } : { start: open, end: e.t }); open = null; raise = null; }
  }
  return out;
}

// Closures from any source: JSONL {start, end} (+ optional `raise`, when the barrier started rising), ISO or epoch ms.
function closuresFromFile(file) {
  return readMaybeGz(file).map(l => JSON.parse(l)).map(o => {
    const c = { start: toMs(o.start), end: toMs(o.end) };
    if (o.raise != null && Number.isFinite(toMs(o.raise))) c.raise = toMs(o.raise);
    return c;
  }).filter(c => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start).sort((a, b) => a.start - b.start);
}

// The barrier's rise: seconds from starting to rise to fully up, over the closures that say when it started rising (and
// start before `untilMs`, the fit date's end): { secs (median, nearest rank), p05, p95, n }, or null when none do.
// The page says Crossing clear when the barrier STARTS rising (Rich, 4 Dec); the tool's barrier-up lags are measured to
// fully up, so tools/write-logic.js writes each lag minus this (Yapton ticket 07: 6 s, 5-7 s in 95%).
function barrierRise(closures, untilMs = Infinity) {
  const r = closures.filter(c => c.raise != null && c.start < untilMs && c.end >= c.raise).map(c => (c.end - c.raise) / 1000).sort((a, b) => a - b);
  if (!r.length) return null;
  const q = p => Math.round(r[Math.max(0, Math.ceil(p * r.length) - 1)]);
  return { secs: q(0.5), p05: q(0.05), p95: q(0.95), n: r.length };
}

// The station a direction's stopping trains call at: the crossing's own (one TIPLOC, or one per direction), else the
// station a seed names just before the crossing in that direction.
function stationOf(defOrSeed, dir) {
  const sch = (defOrSeed && defOrSeed.schedule) || {};
  if (typeof sch.tiploc_station === 'string') return sch.tiploc_station;
  if (sch.tiploc_station && sch.tiploc_station[dir]) return sch.tiploc_station[dir];
  if (sch.station) return sch.station;
  const b = sch.before && sch.before[dir];
  return b && b.length === 1 ? b[0] : null;
}

// Freight and empty stock are told by the headcode when no timetable entry links (as the engine does: runs-as-required
// freight paths often don't link); "none" is then a passenger-headcode train whose stopping pattern can't be known.
// Whether a train linked is kept separately (the engine predicts an unlinked train of ANY type only from the last junction).
function typeOf(descr, lk, station) {
  const loc = lk && station ? lk.locs.find(l => l.tiploc === station) : null;
  return FACTS.typeOf(descr, !!lk, lk ? lk.sched.category : null, !!(loc && loc.stop));
}

// A run's berths [[key, enteredAt], ...]: its way in is where its route-learning walk-back went - from where it was first
// seen, an earlier crossing, a loop, a turn-round, or an hour before it crossed - not the tracked train's whole history.
// That history can hold the earlier crossing the other way: a train that crossed eastbound and comes back westbound from
// Littlehampton would put the eastbound approach (BH76, BH74, AR12) and the way out (A010, A035) among its westbound
// berths, and count as a westbound train due while it was still approaching eastbound (Yapton ticket 28). And it can hold
// hours of standing: 1N47/1N56 stood at Littlehampton's FL33 from 13:30 on 23 Jun and counted as "a train ahead" for 657
// westbound closures (ticket 28, decision 2, Rich 6 Dec). After the clear step: wherever it went.
function wayOf(pass, r) {
  const full = (pass.ended.get(r.entryId) || {}).path || [];
  let ci = -1; for (let q = full.length - 1; q >= 0; q--) if (full[q][0] === r.toKey && full[q][1] === r.t) { ci = q; break; }
  return [...r.seg, [r.toKey, r.t], ...(ci >= 0 ? full.slice(ci + 1) : full.filter(([, t]) => t > r.t))];
}

// Other trains around each strike of each closure's first train (grouping rules: facts known by the trigger berth).
// A train's expected seconds to cross from a berth = the median, over all tracked runs, of (its clear step - its strike
// into that berth), minus the time it has already spent there. Opposite: the nearest train the other way expected to
// cross within 15 min. Ahead: how many seconds behind the nearest same-direction train still to cross it is.
// Returns one entry per closure (null where it had no train), aligned with the first train's kept strikes.
function contextFor(firstRuns, pass, dirs, nClosures, fitUntilMs = Infinity, beforeMs = BEFORE_MS) {
  // Seconds to cross from a berth, and where another train is at a time, up to each run's clear step (wayOf). The
  // medians (toClearMs, which the app reads live) come from runs before fitUntilMs only (--fit-until), as the timings do.
  const pathOf = r => wayOf(pass, r).filter(([, t]) => t <= r.t);
  const toClear = Object.fromEntries(dirs.map(d => [d, new Map()]));
  const runs = Object.fromEntries(dirs.map(d => [d, []]));
  for (const r of pass.runs) {
    if (!toClear[r.dir]) continue;
    const p = pathOf(r);
    if (r.t < fitUntilMs) for (const [k, t] of p) if (r.t - t <= 3600e3) { const m = toClear[r.dir]; if (!m.has(k)) m.set(k, []); m.get(k).push(r.t - t); }
    runs[r.dir].push({ id: r.entryId, t: r.t, keys: p.map(x => x[0]), times: p.map(x => x[1]) });
  }
  const med = {}; for (const d of dirs) { med[d] = new Map(); for (const [k, a] of toClear[d]) { if (a.length < 5) continue; a.sort((x, y) => x - y); med[d].set(k, a[Math.floor(a.length / 2)]); } }
  for (const d of dirs) runs[d].sort((a, b) => a.t - b.t);
  const firstAfter = (arr, T) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m].t <= T) lo = m + 1; else hi = m; } return lo; };
  const remaining = (d, run, T) => { // expected ms to cross at T, from where the run is at T; null if not on its way yet
    let lo = 0, hi = run.times.length - 1, at = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (run.times[m] <= T) { at = m; lo = m + 1; } else hi = m - 1; }
    if (at < 0) return null; const mm = med[d].get(run.keys[at]); if (mm == null) return null; return Math.max(0, mm - (T - run.times[at]));
  };
  const out = new Array(nClosures).fill(null);
  for (const { i, run, c } of firstRuns) {
    const d = run.dir, other = dirs.find(x => x !== d), opp = [], ahead = [];
    const self = runs[d].find(x => x.id === run.entryId && x.t === run.t);
    for (const [, t] of wayOf(pass, run)) {
      if (t < c.start - beforeMs || t > c.end + AFTER_MS) continue;
      let best = null;
      if (other) for (let k = firstAfter(runs[other], t); k < runs[other].length && runs[other][k].t <= t + 30 * 60e3; k++) {
        const rem = remaining(other, runs[other][k], t); if (rem != null && rem <= 15 * 60e3 && (best == null || rem < best)) best = rem; }
      opp.push(best == null ? -1 : Math.round(best / 1000));
      const mine = self ? remaining(d, self, t) : null; let gap = null;
      if (mine != null) for (let k = firstAfter(runs[d], t); k < runs[d].length && runs[d][k].t <= t + 30 * 60e3; k++) {
        const o = runs[d][k]; if (o === self) continue; const rem = remaining(d, o, t); if (rem != null && rem < mine && (gap == null || mine - rem < gap)) gap = mine - rem; }
      ahead.push(gap == null ? -1 : Math.round(gap / 1000));
    }
    out[i] = [opp, ahead];
  }
  // The table the context was read with (the app reads the same facts live from it: tools/write-logic.js copies it).
  out.toClearMs = Object.fromEntries(dirs.map(d => [d, Object.fromEntries(med[d])]));
  return out;
}

// The definition's current logic, in the tool's terms (engine class fast = the tool's "passing").
function currentLogic(def) {
  if (!def || !def.timing) return null;
  const out = {};
  for (const d of Object.keys(def.directions || {})) {
    const ct = (def.timing.closeTrigger || {})[d] || {};
    const lag = ((def.timing.openLagSecs || {})[d]) || {};
    const area = def.td && def.td.area;
    const k = b => (b && area ? `${area}:${b}` : null);
    const cls = ct.classes || {};
    const close = {};
    for (const [t, c] of [['stopping', 'stopping'], ['passing', 'fast'], ['ecs', 'ecs'], ['freight', 'freight']]) {
      if (cls[c] && cls[c].berth && typeof cls[c].offsetSecs === 'number') close[t] = { berth: k(cls[c].berth), offset: cls[c].offsetSecs };
    }
    out[d] = { close, leadSecs: ct.crossingLeadSecs ?? null, openLagSecs: { passenger: lag.passenger ?? null, freight: lag.freight ?? null } };
  }
  return out;
}

// The crossing's own berths (ticket 21): every berth on its learned routes (and where trains are first seen part-way
// along one), named as the engine names them. They come first in the data file, struck in the window or not, so a build
// over any dates holds every berth the app can time trains in, and settings that name one always find it.
function routeBerths(routes) {
  const C = compileRoutes(routes), out = new Set();
  for (const x of Object.values(routes.directions || {})) {
    for (const rt of x.routes || []) for (const k of rt.berths) out.add(C.canon(k));
    for (const st of x.startsPartWayIn || []) out.add(C.canon(st.berth));
  }
  return [...out];
}
// The berths of direction d the app times trains in, with how many berths each is from the clear step: on the
// direction's routes before the crossing (the engine's own reading, src/berth-first/routes.js onRoute).
function onRouteOf(routes, d, berths) {
  const C = compileRoutes(routes), out = {};
  for (const k of berths) { const n = C.onRoute(k)[d]; if (n !== undefined && n >= 0) out[k] = n; }
  return out;
}

// Plain names for timing points ("LTLHMPT" -> "Littlehampton"), from CORPUS, cleaned as the backend cleans them.
function tiplocNames(corpusFile, tiplocs) {
  const out = {};
  if (!corpusFile || !fs.existsSync(corpusFile) || !tiplocs.length) return out;
  const { _cleanDisplayName } = require('../src/corpus-fetcher');
  const want = new Set(tiplocs);
  const rows = JSON.parse(zlib.gunzipSync(fs.readFileSync(corpusFile)).toString()).TIPLOCDATA || [];
  const title = x => x.toLowerCase().replace(/(^|[\s(\-\/&])([a-z])/g, (m, a, b) => a + b.toUpperCase());
  for (const r of rows) if (want.has(r.TIPLOC) && !out[r.TIPLOC]) { const n = _cleanDisplayName(r.NLCDESC || ''); if (n) out[r.TIPLOC] = title(n); }
  return out;
}

// Darwin's actual departures (dep.at) for the wanted trains and stations, from the Darwin logger's hourly files between
// fromMs and toMs: Map "uid|ssd|TIPLOC" -> "HH:MM" (Darwin's London wall clock; the caller dates it). An actual Darwin
// later takes back (atRemoved) is dropped.
async function darwinActuals(dir, fromMs, toMs, wanted) {
  const trains = new Set([...wanted].map(k => k.split('|').slice(0, 2).join('|'))), out = new Map();
  const arr = x => (x == null ? [] : Array.isArray(x) ? x : [x]);
  for (const f of logFiles(dir, fromMs, toMs)) {
    await readLines(f, l => {
      if (!l.includes('"at"') && !l.includes('atRemoved')) return;
      const j = JSON.parse(l), d = j && j.d;
      if (!d) return;
      for (const part of [d.uR, d.sR]) for (const ts of arr(part && part.TS)) {
        if (!ts || !trains.has(`${ts.uid}|${ts.ssd}`)) continue;
        for (const L of arr(ts.Location)) {
          const k = `${ts.uid}|${ts.ssd}|${L && L.tpl}`;
          if (!L || !L.dep || !wanted.has(k)) continue;
          if (L.dep.at) out.set(k, L.dep.at); else if (L.dep.atRemoved === 'true') out.delete(k);
        }
      }
    });
  }
  return out;
}

async function build({ id, from, to, logs, cifFile, barrier, closuresFile, everyCrossing = false, defFile, holidaysFile = null, ctxFile = null, corpusFile = path.join(ROOT, 'data', 'corpus', 'corpus-latest.json.gz'), configDir = path.join(ROOT, 'config', 'crossings'), darwinDir = null, fitUntil = null }) {
  const spec = loadSpec(id, configDir);
  const routesFile = path.join(configDir, `${id}.routes.json`);
  if (!fs.existsSync(routesFile)) throw new Error(`no learned routes: ${routesFile} (run tools/learn-routes.js first)`);
  const routes = JSON.parse(fs.readFileSync(routesFile, 'utf8'));
  const seedOrDef = JSON.parse(fs.readFileSync(path.join(configDir, spec.source.split('/').pop()), 'utf8'));
  const defPath = defFile || [`${id}.json`, `${id}.draft.json`].map(f => path.join(configDir, f)).find(fs.existsSync);
  const def = defPath ? JSON.parse(fs.readFileSync(defPath, 'utf8')) : null;
  const dates = datesBetween(from, to);

  // Real closures.
  const beforeMs = BEFORE_MS;
  let closures;
  if (everyCrossing) closures = [];   // made from the crossing trains, once tracked (below)
  else if (closuresFile) closures = closuresFromFile(closuresFile);
  else {
    const code = barrier || (spec.barrier && spec.barrier.crossing);
    if (!code) throw new Error('no closures: give --barrier CODE or --closures FILE');
    closures = closuresFromBarrier(path.join(logs, 'sclass'), code, dates);
  }
  const lo = Date.parse(`${from}T00:00:00Z`) - 3600e3, hi = Date.parse(`${to}T23:59:59Z`) + 3600e3;
  closures = closures.filter(c => c.start >= lo && c.start <= hi);
  if (!closures.length && !everyCrossing) throw new Error('no closures in the window');
  if (closures.length) process.stderr.write(`${closures.length} closures ${new Date(closures[0].start).toISOString()} .. ${new Date(closures[closures.length - 1].start).toISOString()}\n`);

  // Every crossing train, tracked over the routes' areas (the route tracker: hand-overs, renames, same berths).
  const cat = catalogue({ tdAllDir: path.join(logs, 'td-all'), sclassDir: path.join(logs, 'sclass'), tdDir: path.join(logs, 'td') });
  const trackDates = datesBetween(new Date(Date.parse(`${from}T12:00:00Z`) - 864e5).toISOString().slice(0, 10), to);
  // The routes file keeps same-berth groups as [canonical, [others]]; the tracker takes pairs.
  const samePairs = [];
  for (const [a, others] of ((routes.sameBerths || {}).list || [])) for (const b of others) samePairs.push([a, b]);
  const pass = await trackPass(spec, cat, trackDates, routes.areas, samePairs);
  process.stderr.write(`${pass.runs.length} crossing trains tracked\n`);
  if (everyCrossing) {
    closures = pass.runs.filter(r => r.t >= lo && r.t <= hi).map(r => ({ start: r.t - 1e3, end: r.t })).sort((a, b) => a.start - b.start);
    if (!closures.length) throw new Error('no train crossed in the window');
  }

  let cif = null;
  if (cifFile) { process.stderr.write(`reading timetable ${cifFile}\n`); cif = await loadCif(cifFile, { point: spec.point, before: spec.before }); }

  // Trains into closures: first and last clear step inside [start, end + slack].
  const runs = pass.runs.slice().sort((a, b) => a.t - b.t);
  const berthIdx = new Map(), berths = [], hcIdx = new Map(), hcs = [];
  const bi = k => { if (!berthIdx.has(k)) { berthIdx.set(k, berths.length); berths.push(k); } return berthIdx.get(k); };
  const hi_ = h => { if (!hcIdx.has(h)) { hcIdx.set(h, hcs.length); hcs.push(h); } return hcIdx.get(h); };
  for (const k of routeBerths(routes)) bi(k);
  const dirs = spec.dirs;
  const counts = { closures: 0, noTrain: 0, trains: 0, byType: {}, linked: 0 };
  const darwinJoins = [];   // [17]: Darwin's actual departure from the last call, joined after every closure is read
  // String tables for the features (ticket "Candidate splits"): timing points and timetable codes.
  const tipIdx = new Map(), tiplocs = [], codeIdx = new Map(), codes = [];
  const ti_ = x => { if (x == null) return -1; if (!tipIdx.has(x)) { tipIdx.set(x, tiplocs.length); tiplocs.push(x); } return tipIdx.get(x); };
  const co_ = x => { if (x == null) return -1; if (!codeIdx.has(x)) { codeIdx.set(x, codes.length); codes.push(x); } return codeIdx.get(x); };
  const routeSets = Object.fromEntries(dirs.map(d => [d, ((routes.directions || {})[d] || {}).routes ? routes.directions[d].routes.map(rt => new Set(rt.berths)) : []]));
  const trainRec = (r, c) => {
    const lk = cif ? link(cif, { descr: r.descr, dir: r.dir, t: r.t }) : null;
    if (lk) counts.linked++;
    const station = stationOf(seedOrDef, r.dir) || stationOf(def, r.dir);
    const type = typeOf(r.descr, lk, station);
    counts.byType[`${r.dir} ${type}`] = (counts.byType[`${r.dir} ${type}`] || 0) + 1;
    const way = wayOf(pass, r);
    const strikes = [], keys = [];
    for (const [key, t] of way) if (t >= c.start - beforeMs && t <= c.end + AFTER_MS) { strikes.push(bi(key), Math.round((t - c.start) / 1000)); if (t <= r.t) keys.push(key); }
    // Features a split could use, all known before the train reaches the crossing:
    //   [routeIdx (learned route its strikes match best, -1 none), booked dwell s at the station before the crossing,
    //    origin, destination (timing-point idx), power type, timing load (code idx), [calls within 30 min either side],
    //    the timing point booked just before that station (the line it comes in on), its booked platform there (code idx),
    //    booked time at that station, booked crossing time (both seconds from the closure start),
    //    the LAST station it is booked to call at before the crossing (timing-point idx) and its booked departure there,
    //    the timing points booked either side of the crossing (idx) and their booked times] (ticket 16: the board step,
    //    from leaving the last station it calls at, and where the crossing really lies between the timing points)
    let route = -1, best = 0;
    routeSets[r.dir].forEach((set, i) => { let k = 0; for (const x of keys) if (set.has(x)) k++; if (k > best) { best = k; route = i; } });
    let feat = [route, null, -1, -1, -1, -1, [], -1, -1, null, null, null, null, null, null, null, null, null];   // 11, 13, 15 numbered below
    if (lk) {
      const si = station ? lk.locs.findIndex(l => l.tiploc === station) : -1, st = si >= 0 ? lk.locs[si] : null;
      const calls = lk.locs.filter(l => l.stop && Math.abs(l.ms - lk.xMs) <= 30 * 60e3 && l.tiploc !== station).map(l => ti_(l.tiploc));
      feat = [route, st && st.stop ? st.dwellSecs : null, ti_(lk.locs[0].tiploc), ti_(lk.locs[lk.locs.length - 1].tiploc),
        co_(lk.sched.power), co_(lk.sched.load), calls, si > 0 ? ti_(lk.locs[si - 1].tiploc) : -1, st && st.platform ? co_(`P${st.platform}`) : -1,
        st && st.ms != null ? Math.round((st.ms - c.start) / 1000) : null, Math.round((lk.xMs - c.start) / 1000)];
      // TIPLOCs numbered after every closure is read (below), so the older fields keep the numbers they had
      const p = timetablePoints(lk, c.start);
      feat.push(p.lastCall, p.lastCallSecs, p.before, p.beforeSecs, p.after, p.afterSecs, null);
      // [17] Darwin's actual departure from that last call (seconds from the closure start), filled in below (--darwin)
      if (darwinDir && p.lastCall && p.lastCallSecs != null) darwinJoins.push({ feat, key: `${lk.sched.uid}|${lk.date}|${p.lastCall}`, bookedMs: c.start + p.lastCallSecs * 1000, startMs: c.start });
    }
    return { rec: [dirs.indexOf(r.dir), TYPES.indexOf(type), hi_(r.descr), Math.round((r.t - c.start) / 1000), lk ? 1 : 0, ...strikes], feat };
  };
  const out = [], firstRuns = [];
  let j = 0;
  for (const c of closures) {
    while (j < runs.length && runs[j].t < c.start) j++;
    const inside = [];
    for (let k = j; k < runs.length && runs[k].t <= c.end + CLEAR_SLACK_MS; k++) inside.push(runs[k]);
    counts.closures++;
    if (!inside.length) { counts.noTrain++; out.push([Math.round(c.start / 1000), Math.round((c.end - c.start) / 1000), 0, 0, 0, 0, 0]); continue; }
    counts.trains += inside.length;
    const first = trainRec(inside[0], c);
    const last = inside.length > 1 ? trainRec(inside[inside.length - 1], c) : null;
    out.push([Math.round(c.start / 1000), Math.round((c.end - c.start) / 1000), inside.length, first.rec, last ? last.rec : 0, first.feat, last ? last.feat : 0]);
    firstRuns.push({ i: out.length - 1, run: inside[0], c });
  }

  for (const c of out) for (const f of [c[5], c[6]]) if (f) for (const j of [11, 13, 15]) f[j] = ti_(f[j]);
  if (darwinDir) {
    const t0 = parseLondonWallClock(`${shiftDateStamp(from, -1)}T00:00:00`).getTime(), t1 = parseLondonWallClock(`${shiftDateStamp(to, 2)}T00:00:00`).getTime();
    const got = await darwinActuals(darwinDir, t0, t1, new Set(darwinJoins.map(x => x.key)));
    for (const x of darwinJoins) { const at = got.get(x.key), ms = at ? darwinTimeMs(at, x.bookedMs) : null; x.feat[17] = ms == null ? null : Math.round((ms - x.startMs) / 1000); }
    counts.darwinDepartures = darwinJoins.filter(x => x.feat[17] != null).length;
    process.stderr.write(`Darwin: ${counts.darwinDepartures} of ${darwinJoins.length} linked trains have Darwin's actual departure from their last call\n`);
  }

  // Per closure: [7] seconds since the barrier last went up (null for the first); [8] anomaly flags (grouping rule 2):
  // 1 = barrier down far longer than usual (> 15 min, or > 3x the 95th percentile for its first train's direction and
  // type), 2 = no train crossed, 4 = a signalling-data gap (the crossing's area missing that day, or 3+ closures in a
  // row with no train).
  for (let i = 0; i < out.length; i++) out[i][7] = i ? out[i][0] - (out[i - 1][0] + out[i - 1][1]) : null;
  const durBy = new Map();
  for (const c of out) if (c[3]) { const k = `${c[3][0]}|${c[3][1]}`; if (!durBy.has(k)) durBy.set(k, []); durBy.get(k).push(c[1]); }
  const p95 = new Map([...durBy].map(([k, a]) => { a.sort((x, y) => x - y); return [k, a[Math.floor(a.length * 0.95)]]; }));
  const missing = new Set(((pass.coverage || {})[spec.area] || {}).missing || []);
  const lday = sec => new Date(sec * 1000).toLocaleString('sv-SE', { timeZone: 'Europe/London' }).slice(0, 10);
  for (let i = 0; i < out.length; i++) {
    const c = out[i]; let f = 0;
    if (c[1] > 900 || (c[3] && c[1] > 3 * (p95.get(`${c[3][0]}|${c[3][1]}`) || Infinity))) f |= 1;
    if (!c[2]) f |= 2;
    if (missing.has(lday(c[0]))) f |= 4;
    if (!c[2] && ((i >= 2 && !out[i - 1][2] && !out[i - 2][2]) || (i >= 1 && i + 1 < out.length && !out[i - 1][2] && !out[i + 1][2]) || (i + 2 < out.length && !out[i + 1][2] && !out[i + 2][2]))) f |= 4;
    c[8] = f;
  }
  counts.anomalies = { long: out.filter(c => c[8] & 1).length, noTrain: out.filter(c => c[8] & 2).length, gap: out.filter(c => c[8] & 4).length };
  let bankHolidays = [];
  if (holidaysFile && fs.existsSync(holidaysFile)) {
    const ev = ((JSON.parse(fs.readFileSync(holidaysFile, 'utf8'))['england-and-wales'] || {}).events) || [];
    bankHolidays = ev.map(e => e.date).filter(d => d >= from && d <= to);
  }
  if (ctxFile) {
    const cx = contextFor(firstRuns, pass, dirs, out.length, fitUntil ? parseLondonWallClock(`${shiftDateStamp(fitUntil, 1)}T00:00:00`).getTime() : Infinity, beforeMs);
    fs.writeFileSync(ctxFile, JSON.stringify({ format: 1, crossing: id, note: 'per closure, aligned with its first train\'s strikes: [opposite-direction expected seconds to cross at each strike (-1 none within 15 min)], [seconds behind the nearest same-direction train still to cross, at each strike (-1 none)]; toClearMs: per direction, the median ms from entering each berth to the clear step (minus the time already spent in the berth = expected time to cross)', toClearMs: cx.toClearMs, closures: [...cx] }));
  }

  const dirInfo = dirs.map(d => {
    const rd = (routes.directions || {})[d] || {};
    const clear = spec.clears.find(x => x.dir === d);
    return {
      key: d, station: stationOf(seedOrDef, d) || stationOf(def, d),
      clear: { from: `${clear.area}:${clear.from}`, to: `${clear.area}:${clear.to}` },
      routes: (rd.routes || []).map(r => ({ id: r.id, share: r.share, berths: r.berths, lastJunction: r.lastJunction ? r.lastJunction.certainFrom : null })),
      onRoute: onRouteOf(routes, d, berths),
      // the berths trains stand in at the last station they call at before the crossing (learned routes; ticket 16)
      platforms: (rd.platforms || []).map(p => ({ station: p.station, berth: p.berth }))
    };
  });
  const data = {
    format: 1,
    crossing: { id, name: (def && def.name) || id, road: (def && def.road) || null },
    generated: { at: new Date().toISOString(), by: 'tools/logic-data.js', from, to, closuresFrom: everyCrossing ? 'every crossing (no barrier times)' : closuresFile ? path.basename(closuresFile) : `barrier log ${barrier || (spec.barrier && spec.barrier.crossing)}`,
      timetable: cif ? path.basename(cifFile) : null, routes: path.basename(routesFile),
      routesLearned: routes.generated ? { at: routes.generated.at, commit: routes.generated.commit, window: routes.generated.window } : null, definition: defPath ? path.basename(defPath) : null,
      strikesKept: { beforeStartSecs: beforeMs / 1000, afterEndSecs: AFTER_MS / 1000 }, counts,
      // the timings are fitted on closures before this moment (epoch s: the London midnight after --fit-until); later
      // closures are kept for Darwin's board steps (src/groups/timings.js fitView)
      ...(fitUntil ? { fitUntil: Math.round(parseLondonWallClock(`${shiftDateStamp(fitUntil, 1)}T00:00:00`).getTime() / 1000) } : {}),
      ...(darwinDir ? { darwin: path.basename(darwinDir) } : {}),
      // seconds from the barrier starting to rise to fully up (closures to the fit date): write-logic takes it off the lags
      barrierRise: barrierRise(closures, fitUntil ? parseLondonWallClock(`${shiftDateStamp(fitUntil, 1)}T00:00:00`).getTime() : Infinity) },
    types: TYPES, dirs: dirInfo, berths, headcodes: hcs, tiplocs, codes, current: currentLogic(def),
    tiplocNames: tiplocNames(corpusFile, [...tiplocs, ...dirInfo.map(d => d.station).filter(Boolean), ...dirInfo.flatMap(d => d.platforms.map(p => p.station))]),
    bankHolidays,
    featureFields: ['route', 'bookedDwellSecs', 'origin', 'destination', 'power', 'timingLoad', 'callsWithin30min', 'comesInFrom', 'platform', 'bookedAtStationSecs', 'bookedCrossingSecs',
      'lastCallBefore', 'lastCallBookedSecs', 'timingPointBefore', 'timingPointBeforeSecs', 'timingPointAfter', 'timingPointAfterSecs', 'lastCallDarwinDepSecs'],
    closureFields: ['startEpochSecs', 'durationSecs', 'nTrains', 'first', 'last', 'firstFeatures', 'lastFeatures', 'secsSinceLastUp', 'anomalyFlags'],
    // closure: [startEpochSecs, durationSecs, nTrains, first, last|0, firstFeatures, lastFeatures|0] (features: featureFields,
    //   indices into tiplocs/codes, route into dirs[].routes); train: [dirIdx, typeIdx, headcodeIdx,
    //   clearSecs (its clear step, from the closure start), linked (1 = a timetable entry linked, 0 = none),
    //   berthIdx, secsFromStart, berthIdx, secsFromStart, ...]
    closures: out
  };
  data.generated.contentSha256 = contentHash(data);
  return data;
}

// From a linked timetable entry: the last station it is booked to call at before its booked crossing time and its
// booked departure there, and the timing points booked just before and just after the crossing (any timing point, a
// station or not) with their booked times; times in seconds from `startMs`, TIPLOCs null where there is none.
function timetablePoints(lk, startMs) {
  const rel = l => (l ? Math.round((l.ms - startMs) / 1000) : null);
  const timed = lk.locs.filter(l => l.ms != null);
  const lastCall = timed.filter(l => l.stop && l.ms <= lk.xMs).pop() || null;
  const before = timed.filter(l => l.ms < lk.xMs).pop() || null, after = timed.find(l => l.ms > lk.xMs) || null;
  return { lastCall: lastCall && lastCall.tiploc, lastCallSecs: rel(lastCall), before: before && before.tiploc, beforeSecs: rel(before), after: after && after.tiploc, afterSecs: rel(after) };
}

// What every position in the file refers to (ticket 20): a hash of the tables and closures, so anything that ever
// names a berth, timing point, code or route by its position here can say which build it means. Saved settings name
// them by id instead; the hash records which data a crossing's settings were decided on.
function contentHash(d) {
  return crypto.createHash('sha256').update(JSON.stringify([d.types, d.dirs, d.berths, d.headcodes, d.tiplocs, d.codes, d.closures])).digest('hex');
}

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const [id, from, to] = pos;
  if (!id || !from || !to || !opt.out) { console.error('usage: node tools/logic-data.js <crossing> <from> <to> --out FILE [--barrier CODE | --closures FILE] [--logs DIR] [--cif FILE] [--def FILE]'); process.exit(2); }
  let cif = opt.cif || null;
  if (!cif) { const arch = path.join(ROOT, 'data', 'schedule', 'archive'); if (fs.existsSync(arch)) { const f = fs.readdirSync(arch).filter(x => /^cif-full-.*\.json\.gz$/.test(x)).sort().pop(); if (f) cif = path.join(arch, f); } }
  const data = await build({ id, from, to, logs: opt.logs || path.join(ROOT, 'data', 'logs'), cifFile: cif, barrier: opt.barrier, closuresFile: opt.closures, everyCrossing: !!opt['every-crossing'], defFile: opt.def,
    darwinDir: opt.darwin || null, fitUntil: opt['fit-until'] || null,
    ...(opt.corpus ? { corpusFile: opt.corpus } : {}), holidaysFile: opt.holidays || null, ctxFile: opt.ctx || null });
  fs.writeFileSync(opt.out, JSON.stringify(data));
  const c = data.generated.counts;
  console.log(`${id}: ${c.closures} closures (${c.noTrain} with no train), ${c.trains} trains (${c.linked} linked to the timetable), ${data.berths.length} berths, ${(fs.statSync(opt.out).size / 1e6).toFixed(1)} MB -> ${opt.out}`);
  console.log(JSON.stringify(c.byType));
}

module.exports = { build, darwinActuals, timetablePoints, routeBerths, onRouteOf, closuresFromBarrier, closuresFromFile, barrierRise, typeOf, stationOf, currentLogic, contentHash, TYPES };
if (require.main === module) main().catch(e => { console.error(e.stack || e.message); process.exit(1); });
