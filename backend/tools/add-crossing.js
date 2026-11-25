#!/usr/bin/env node
'use strict';
/**
 * Add a crossing to the logic tool (.scratch/yapton-logic, ticket "Data for the logic tool"; Rich, 25 Nov).
 *
 * Runs the checks a new crossing needs, in order, and builds its data file if they pass. It stops at the first that
 * fails and says why in words the tool page shows on the request. Claude runs it for each request the page saved, when
 * Rich says "build requested crossings", then writes the result back to the request and publishes the file. Nothing
 * runs unattended.
 *
 *   1. Settings:  config/crossings/<id>.json or <id>.seed.json — its signalling area, the berth step that means a train
 *                 has crossed (each direction), and the stations either side (crossing-launch Stages 1-3).
 *   2. Closures:  real barrier times — the decoded barrier log for its signalling-feed code (--barrier, or the seed's
 *                 barrier.crossing), or a file from any other source (--closures: JSONL {start, end}). At least 200
 *                 (ship gate 1).
 *   3. Routes:    config/crossings/<id>.routes.json, learned from at least 14 days of berth logs (learned here if absent).
 *   4. Data file: tools/logic-data.js.
 *
 * usage: node tools/add-crossing.js <id> --out DIR [--barrier CODE | --closures FILE] [--from DATE] [--to DATE]
 *          [--logs DIR] [--cif FILE]
 * Prints one JSON line: { id, ok, file?, steps: [{check, ok, detail}], failed?: {check, why} }.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { catalogue, datesBetween, sourceFor } = require('./lib/td-sources');
const { loadSpec } = require('./learn-routes');
const { build, closuresFromBarrier, closuresFromFile } = require('./logic-data');

const ROOT = path.join(__dirname, '..');
const CONFIG = path.join(ROOT, 'config', 'crossings');
const MIN_CLOSURES = 200, MIN_ROUTE_DAYS = 14;

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else pos.push(argv[i]); }
  return { pos, opt };
}
const day = ms => new Date(ms).toISOString().slice(0, 10);

async function addCrossing({ id, out, barrier, closuresFile, from, to, logs, cif }) {
  const steps = [];
  const fail = (check, why) => ({ id, ok: false, steps, failed: { check, why } });
  const pass = (check, detail) => steps.push({ check, ok: true, detail });

  // 1. Settings
  let spec;
  try { spec = loadSpec(id, CONFIG); } catch (e) {
    return fail('settings', `No settings for "${id}" yet: it needs its signalling area, the berth step that shows a train has crossed in each direction, and the stations either side, before anything can be measured.`);
  }
  pass('settings', `${spec.source}: area ${spec.area}, clear steps ${spec.clears.map(c => `${c.dir} ${c.from}>${c.to}`).join(', ')}`);

  // 2. Closures
  to = to || day(Date.now() - 864e5);
  from = from || day(Date.parse(`${to}T12:00:00Z`) - 180 * 864e5);
  let closures;
  const code = barrier || (spec.barrier && spec.barrier.crossing);
  if (closuresFile) {
    if (!fs.existsSync(closuresFile)) return fail('closures', `The barrier-times file ${path.basename(closuresFile)} was not found.`);
    try { closures = closuresFromFile(closuresFile); } catch (e) { return fail('closures', `The barrier-times file could not be read: each line must have a start and an end time (${e.message}).`); }
  } else if (code) {
    closures = closuresFromBarrier(path.join(logs, 'sclass'), code, datesBetween(from, to));
  } else {
    return fail('closures', 'No barrier times: its barrier signal is not in the signalling feed\'s decoded list, and no file of barrier times was given.');
  }
  closures = closures.filter(c => c.start >= Date.parse(`${from}T00:00:00Z`) && c.start <= Date.parse(`${to}T23:59:59Z`));
  if (closures.length < MIN_CLOSURES) {
    return fail('closures', code && !closuresFile
      ? `Only ${closures.length} closure${closures.length === 1 ? "" : "s"} found for barrier signal ${code} between ${from} and ${to}; at least ${MIN_CLOSURES} are needed. If it is 0, the signal is not being decoded yet (it must be confirmed by the barrier check and added to the feed's decoded list).`
      : `Only ${closures.length} closure${closures.length === 1 ? "" : "s"} in the file between ${from} and ${to}; at least ${MIN_CLOSURES} are needed.`);
  }
  const cFrom = day(closures[0].start), cTo = day(closures[closures.length - 1].start);
  pass('closures', `${closures.length} closures ${cFrom}..${cTo} (${closuresFile ? path.basename(closuresFile) : `barrier signal ${code}`})`);

  // 3. Routes
  const routesFile = path.join(CONFIG, `${id}.routes.json`);
  if (!fs.existsSync(routesFile)) {
    const cat = catalogue({ tdAllDir: path.join(logs, 'td-all'), sclassDir: path.join(logs, 'sclass'), tdDir: path.join(logs, 'td') });
    const days = datesBetween(cFrom, cTo).filter(d => sourceFor(cat, spec.area, d));
    if (days.length < MIN_ROUTE_DAYS) {
      return fail('routes', `Its routes can't be learned yet: area ${spec.area} has ${days.length} days of berth logs where its barrier was recorded, and ${MIN_ROUTE_DAYS} are needed.`);
    }
    const args = [path.join(__dirname, 'learn-routes.js'), id, days[0], days[days.length - 1], '--logs', logs, '--out', routesFile];
    if (cif) args.push('--cif', cif);
    try { execFileSync(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 1 << 26 }); } catch (e) {
      return fail('routes', `Learning its routes failed: ${String(e.stderr || e.message).trim().split('\n').pop()}`);
    }
    pass('routes', `learned from ${days.length} days -> ${path.basename(routesFile)}`);
  } else pass('routes', `${path.basename(routesFile)} (already learned)`);

  // 4. Data file
  let tmp = null;
  if (!closuresFile) { tmp = path.join(require('os').tmpdir(), `closures-${id}-${process.pid}.jsonl`); fs.writeFileSync(tmp, closures.map(c => JSON.stringify(c)).join('\n') + '\n'); }
  try {
    const data = await build({ id, from: cFrom, to: cTo, logs, cifFile: cif || null, closuresFile: closuresFile || tmp });
    if (!data.generated.counts.trains) return fail('data', 'No trains were seen crossing during its closures: the clear steps in its settings may be wrong.');
    fs.mkdirSync(out, { recursive: true });
    const file = path.join(out, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify(data));
    const c = data.generated.counts;
    pass('data', `${c.closures} closures, ${c.trains} trains, ${(fs.statSync(file).size / 1e6).toFixed(1)} MB`);
    return { id, ok: true, file, steps };
  } finally { if (tmp) fs.rmSync(tmp, { force: true }); }
}

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const [id] = pos;
  if (!id || !opt.out) { console.error('usage: node tools/add-crossing.js <id> --out DIR [--barrier CODE | --closures FILE] [--from DATE] [--to DATE] [--logs DIR] [--cif FILE]'); process.exit(2); }
  const res = await addCrossing({ id, out: opt.out, barrier: opt.barrier, closuresFile: opt.closures, from: opt.from, to: opt.to,
    logs: opt.logs || path.join(ROOT, 'data', 'logs'), cif: opt.cif });
  console.log(JSON.stringify(res));
  process.exit(res.ok ? 0 : 1);
}

module.exports = { addCrossing };
if (require.main === module) main().catch(e => { console.error(e.stack || e.message); process.exit(1); });
