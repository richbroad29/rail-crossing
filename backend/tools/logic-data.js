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
 *          [--closures FILE]     or from any source: JSONL lines {start, end} (ISO or epoch ms)
 *          [--logs DIR]          root holding td-all/, sclass/, td/ (default backend/data/logs)
 *          [--cif FILE]          a full CIF extract for train types (default: newest data/schedule/archive/cif-full-*)
 *          [--def FILE]          the definition whose current settings are shown (default <id>.json, else <id>.draft.json)
 *          [--corpus FILE]       Network Rail CORPUS (default data/corpus/corpus-latest.json.gz): plain names for timing points
 *
 * Train types (map standing decision, 25 Nov), first that applies: test (headcode 1Q.., 3...); ecs and freight (timetable
 * category, else the headcode); stopping (booked to call at the station each direction leaves just before the crossing,
 * or at the crossing's own station); passing (booked to pass it); none (a passenger train with no timetable entry, so
 * whether it stops can't be known). Each train also says whether a timetable entry linked.
 * Strikes kept: those from 20 min before the closure starts to 3 min after it ends (the berths that can matter).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { catalogue, datesBetween } = require('./lib/td-sources');
const { loadSpec, trackPass } = require('./learn-routes');
const { loadCif, link, classOf } = require('./lib/cif-link');

const ROOT = path.join(__dirname, '..');
const BEFORE_MS = 20 * 60e3, AFTER_MS = 3 * 60e3, CLEAR_SLACK_MS = 5e3;
const TYPES = ['stopping', 'passing', 'ecs', 'freight', 'test', 'none'];

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else pos.push(argv[i]); }
  return { pos, opt };
}
const readMaybeGz = p => (p.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(p)).toString() : fs.readFileSync(p, 'utf8')).split('\n').filter(Boolean);
const toMs = v => (typeof v === 'number' ? v : Date.parse(v));

// Real closures from the decoded barrier log: LOWER_START ("up" bit off = lights on) .. OPEN ("up" bit on).
function closuresFromBarrier(sclassDir, code, dates) {
  const ev = [];
  for (const d of dates) {
    const f = [`barrier-${d}.jsonl.gz`, `barrier-${d}.jsonl`].map(x => path.join(sclassDir, x)).find(fs.existsSync);
    if (!f) continue;
    for (const l of readMaybeGz(f)) { let o; try { o = JSON.parse(l); } catch (e) { continue; }
      if (o.crossing === code && (o.phase === 'LOWER_START' || o.phase === 'OPEN')) ev.push({ t: Date.parse(o.feedTime || o.ts), phase: o.phase }); }
  }
  ev.sort((a, b) => a.t - b.t);
  const out = []; let open = null;
  for (const e of ev) {
    if (e.phase === 'LOWER_START') open = e.t;
    else if (open !== null) { out.push({ start: open, end: e.t }); open = null; }
  }
  return out;
}

function closuresFromFile(file) {
  return readMaybeGz(file).map(l => JSON.parse(l)).map(o => ({ start: toMs(o.start), end: toMs(o.end) }))
    .filter(c => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start).sort((a, b) => a.start - b.start);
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
  if (/^(1Q|3)/.test(descr)) return 'test';
  if (!lk) { if (/^5/.test(descr)) return 'ecs'; if (/^[04678]/.test(descr)) return 'freight'; return 'none'; }
  const c = classOf(lk.sched.category, descr);
  if (c === 'ecs') return 'ecs';
  if (c === 'freight') return 'freight';
  if (c !== 'passenger') return 'none';
  const loc = station && lk.locs.find(l => l.tiploc === station);
  return loc && loc.stop ? 'stopping' : 'passing';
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

async function build({ id, from, to, logs, cifFile, barrier, closuresFile, defFile, corpusFile = path.join(ROOT, 'data', 'corpus', 'corpus-latest.json.gz'), configDir = path.join(ROOT, 'config', 'crossings') }) {
  const spec = loadSpec(id, configDir);
  const routesFile = path.join(configDir, `${id}.routes.json`);
  if (!fs.existsSync(routesFile)) throw new Error(`no learned routes: ${routesFile} (run tools/learn-routes.js first)`);
  const routes = JSON.parse(fs.readFileSync(routesFile, 'utf8'));
  const seedOrDef = JSON.parse(fs.readFileSync(path.join(configDir, spec.source.split('/').pop()), 'utf8'));
  const defPath = defFile || [`${id}.json`, `${id}.draft.json`].map(f => path.join(configDir, f)).find(fs.existsSync);
  const def = defPath ? JSON.parse(fs.readFileSync(defPath, 'utf8')) : null;
  const dates = datesBetween(from, to);

  // Real closures.
  let closures;
  if (closuresFile) closures = closuresFromFile(closuresFile);
  else {
    const code = barrier || (spec.barrier && spec.barrier.crossing);
    if (!code) throw new Error('no closures: give --barrier CODE or --closures FILE');
    closures = closuresFromBarrier(path.join(logs, 'sclass'), code, dates);
  }
  const lo = Date.parse(`${from}T00:00:00Z`) - 3600e3, hi = Date.parse(`${to}T23:59:59Z`) + 3600e3;
  closures = closures.filter(c => c.start >= lo && c.start <= hi);
  if (!closures.length) throw new Error('no closures in the window');
  process.stderr.write(`${closures.length} closures ${new Date(closures[0].start).toISOString()} .. ${new Date(closures[closures.length - 1].start).toISOString()}\n`);

  // Every crossing train, tracked over the routes' areas (the route tracker: hand-overs, renames, same berths).
  const cat = catalogue({ tdAllDir: path.join(logs, 'td-all'), sclassDir: path.join(logs, 'sclass'), tdDir: path.join(logs, 'td') });
  const trackDates = datesBetween(new Date(Date.parse(`${from}T12:00:00Z`) - 864e5).toISOString().slice(0, 10), to);
  // The routes file keeps same-berth groups as [canonical, [others]]; the tracker takes pairs.
  const samePairs = [];
  for (const [a, others] of ((routes.sameBerths || {}).list || [])) for (const b of others) samePairs.push([a, b]);
  const pass = await trackPass(spec, cat, trackDates, routes.areas, samePairs);
  process.stderr.write(`${pass.runs.length} crossing trains tracked\n`);

  let cif = null;
  if (cifFile) { process.stderr.write(`reading timetable ${cifFile}\n`); cif = await loadCif(cifFile, { point: spec.point, before: spec.before }); }

  // Trains into closures: first and last clear step inside [start, end + slack].
  const runs = pass.runs.slice().sort((a, b) => a.t - b.t);
  const berthIdx = new Map(), berths = [], hcIdx = new Map(), hcs = [];
  const bi = k => { if (!berthIdx.has(k)) { berthIdx.set(k, berths.length); berths.push(k); } return berthIdx.get(k); };
  const hi_ = h => { if (!hcIdx.has(h)) { hcIdx.set(h, hcs.length); hcs.push(h); } return hcIdx.get(h); };
  const dirs = spec.dirs;
  const counts = { closures: 0, noTrain: 0, trains: 0, byType: {}, linked: 0 };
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
    const full = (pass.ended.get(r.entryId) || {}).path || [...r.seg, [r.toKey, r.t]];
    const strikes = [], keys = [];
    for (const [key, t] of full) if (t >= c.start - BEFORE_MS && t <= c.end + AFTER_MS) { strikes.push(bi(key), Math.round((t - c.start) / 1000)); if (t <= r.t) keys.push(key); }
    // Features a split could use, all known before the train reaches the crossing:
    //   [routeIdx (learned route its strikes match best, -1 none), booked dwell s at the station before the crossing,
    //    origin, destination (timing-point idx), power type, timing load (code idx), [calls within 30 min either side],
    //    the timing point booked just before that station (the line it comes in on), its booked platform there (code idx)]
    let route = -1, best = 0;
    routeSets[r.dir].forEach((set, i) => { let k = 0; for (const x of keys) if (set.has(x)) k++; if (k > best) { best = k; route = i; } });
    let feat = [route, null, -1, -1, -1, -1, [], -1, -1];
    if (lk) {
      const si = station ? lk.locs.findIndex(l => l.tiploc === station) : -1, st = si >= 0 ? lk.locs[si] : null;
      const calls = lk.locs.filter(l => l.stop && Math.abs(l.ms - lk.xMs) <= 30 * 60e3 && l.tiploc !== station).map(l => ti_(l.tiploc));
      feat = [route, st && st.stop ? st.dwellSecs : null, ti_(lk.locs[0].tiploc), ti_(lk.locs[lk.locs.length - 1].tiploc),
        co_(lk.sched.power), co_(lk.sched.load), calls, si > 0 ? ti_(lk.locs[si - 1].tiploc) : -1, st && st.platform ? co_(`P${st.platform}`) : -1];
    }
    return { rec: [dirs.indexOf(r.dir), TYPES.indexOf(type), hi_(r.descr), Math.round((r.t - c.start) / 1000), lk ? 1 : 0, ...strikes], feat };
  };
  const out = [];
  let j = 0;
  for (const c of closures) {
    while (j < runs.length && runs[j].t < c.start) j++;
    const inside = [];
    for (let k = j; k < runs.length && runs[k].t <= c.end + CLEAR_SLACK_MS; k++) inside.push(runs[k]);
    counts.closures++;
    if (!inside.length) { counts.noTrain++; out.push([Math.round(c.start / 1000), Math.round((c.end - c.start) / 1000), 0]); continue; }
    counts.trains += inside.length;
    const first = trainRec(inside[0], c);
    const last = inside.length > 1 ? trainRec(inside[inside.length - 1], c) : null;
    out.push([Math.round(c.start / 1000), Math.round((c.end - c.start) / 1000), inside.length, first.rec, last ? last.rec : 0, first.feat, last ? last.feat : 0]);
  }

  const dirInfo = dirs.map(d => {
    const rd = (routes.directions || {})[d] || {};
    const clear = spec.clears.find(x => x.dir === d);
    return {
      key: d, station: stationOf(seedOrDef, d) || stationOf(def, d),
      clear: { from: `${clear.area}:${clear.from}`, to: `${clear.area}:${clear.to}` },
      routes: (rd.routes || []).map(r => ({ id: r.id, share: r.share, berths: r.berths, lastJunction: r.lastJunction ? r.lastJunction.certainFrom : null }))
    };
  });
  return {
    format: 1,
    crossing: { id, name: (def && def.name) || id, road: (def && def.road) || null },
    generated: { at: new Date().toISOString(), by: 'tools/logic-data.js', from, to, closuresFrom: closuresFile ? path.basename(closuresFile) : `barrier log ${barrier || (spec.barrier && spec.barrier.crossing)}`,
      timetable: cif ? path.basename(cifFile) : null, routes: path.basename(routesFile), definition: defPath ? path.basename(defPath) : null,
      strikesKept: { beforeStartSecs: BEFORE_MS / 1000, afterEndSecs: AFTER_MS / 1000 }, counts },
    types: TYPES, dirs: dirInfo, berths, headcodes: hcs, tiplocs, codes, current: currentLogic(def),
    tiplocNames: tiplocNames(corpusFile, [...tiplocs, ...dirInfo.map(d => d.station).filter(Boolean)]),
    featureFields: ['route', 'bookedDwellSecs', 'origin', 'destination', 'power', 'timingLoad', 'callsWithin30min', 'comesInFrom', 'platform'],
    // closure: [startEpochSecs, durationSecs, nTrains, first, last|0, firstFeatures, lastFeatures|0] (features: featureFields,
    //   indices into tiplocs/codes, route into dirs[].routes); train: [dirIdx, typeIdx, headcodeIdx,
    //   clearSecs (its clear step, from the closure start), linked (1 = a timetable entry linked, 0 = none),
    //   berthIdx, secsFromStart, berthIdx, secsFromStart, ...]
    closures: out
  };
}

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const [id, from, to] = pos;
  if (!id || !from || !to || !opt.out) { console.error('usage: node tools/logic-data.js <crossing> <from> <to> --out FILE [--barrier CODE | --closures FILE] [--logs DIR] [--cif FILE] [--def FILE]'); process.exit(2); }
  let cif = opt.cif || null;
  if (!cif) { const arch = path.join(ROOT, 'data', 'schedule', 'archive'); if (fs.existsSync(arch)) { const f = fs.readdirSync(arch).filter(x => /^cif-full-.*\.json\.gz$/.test(x)).sort().pop(); if (f) cif = path.join(arch, f); } }
  const data = await build({ id, from, to, logs: opt.logs || path.join(ROOT, 'data', 'logs'), cifFile: cif, barrier: opt.barrier, closuresFile: opt.closures, defFile: opt.def,
    ...(opt.corpus ? { corpusFile: opt.corpus } : {}) });
  fs.writeFileSync(opt.out, JSON.stringify(data));
  const c = data.generated.counts;
  console.log(`${id}: ${c.closures} closures (${c.noTrain} with no train), ${c.trains} trains (${c.linked} linked to the timetable), ${data.berths.length} berths, ${(fs.statSync(opt.out).size / 1e6).toFixed(1)} MB -> ${opt.out}`);
  console.log(JSON.stringify(c.byType));
}

module.exports = { build, closuresFromBarrier, closuresFromFile, typeOf, stationOf, currentLogic, TYPES };
if (require.main === module) main().catch(e => { console.error(e.stack || e.message); process.exit(1); });
