#!/usr/bin/env node
'use strict';
/**
 * Measures the groups at scale (.scratch/yapton-logic ticket 11, requirement 8; Rich, 3 Dec: "1000s of crossings ... 10s
 * of groups"): N synthetic crossings, each with G groups per train type (2 directions x 6 types, conditions on 2-4 facts
 * each), loaded and read the way the app does. Reports load time, memory and the time to read a train's group.
 * Every synthetic crossing uses Yapton's definition and learned routes (real berths, real route sizes) and its own copy
 * of everything, as N real crossings would.
 *
 * usage: node --expose-gc tools/scale-groups.js [N=1000] [G=50] [trainsPerCrossing=10] [stepsPerTrain=20]
 * Run on an idle machine: the times are wall-clock.
 */
const fs = require('fs');
const path = require('path');
const { compileLogic } = require('../src/groups/logic');
const { compileRoutes } = require('../src/berth-first/routes');
const { TrainGroups } = require('../src/berth-first/groups');

const [N = 1000, G = 50, TRAINS = 10, STEPS = 20] = process.argv.slice(2).map(Number);
const cfg = path.join(__dirname, '..', 'config', 'crossings');
const draft = JSON.parse(fs.readFileSync(path.join(cfg, 'yapton.draft.json'), 'utf8'));
const routesText = fs.readFileSync(path.join(cfg, 'yapton.routes.json'), 'utf8');
const routes0 = JSON.parse(routesText);
const TYPES = ['stopping', 'passing', 'ecs', 'freight', 'test', 'none'];
const gc = () => { if (global.gc) { global.gc(); global.gc(); } };
const heapMB = () => process.memoryUsage().heapUsed / 1048576;

// One type's barrier-down split with G groups: each group a cell of toBookedDep x sinceUp x hour, the last few split
// off by passes (as trains that miss a trigger are), so matching walks real condition lists.
function splitFor(dir) {
  const A = dir === 'up' ? 'BM:BH76' : 'BM:BH71', T = dir === 'up' ? ['BM:BH76', 'BM:BH74'] : ['BM:BH71', 'BM:A007'];
  const ids = Array.from({ length: G }, (_, i) => `G${i}`), conds = {}, groups = {};
  const bins = [-300, -100, 0, 60, 120, 180, 240, 400, 600];
  ids.forEach((g, i) => {
    conds[g] = [{ fact: 'toBookedDep', keys: [`b${i % 10}`, ...(i === 0 ? ['none'] : [])], bins },
      { fact: 'sinceUp', keys: [`b${Math.floor(i / 10) % 5}`, ...(i < 10 ? ['none'] : [])], bins: [60, 120, 240, 480] }];
    if (i % 3 === 0) conds[g].push({ fact: 'hour', keys: Array.from({ length: 24 }, (_, h) => String(h)) });
    if (i >= G - 3) conds[g].push({ fact: `passes:${A}`, keys: [i === G - 1 ? '0' : '1'] });
    groups[g] = { close: { berth: T[i % 2], offset: 60 + i }, lead: 100 + (i % 20), trains: 100 - i };
  });
  return { split: { kind: 'rules', atBerth: A, groups: ids, conds }, groups,
    est: { tau: { [dir === 'up' ? 'BM:BH80' : 'BM:A007']: 90 }, prevT: 60, reach: {}, toDown: {} } };
}
function defFor(i) {
  const dirs = {};
  for (const d of ['up', 'down']) {
    const types = {};
    for (const t of TYPES) types[t] = { close: { berth: d === 'up' ? 'BM:BH76' : 'BM:BH71', offset: 50 }, lead: 100, open: { berth: d === 'up' ? 'BM:AR12' : 'BM:BH75', lag: 20 }, trains: 1000, down: splitFor(d) };
    dirs[d] = { toClearMs: { 'BM:BH76': 150000, 'BM:BH80': 240000, 'BM:BH71': 90000, 'BM:A007': 150000 }, types };
  }
  return { ...JSON.parse(JSON.stringify(draft)), name: `synthetic ${i}`, groups: { format: 1, closureSecs: 150, holidays: [], dirs } };
}

// ---- load: first what every berth-first crossing holds anyway (its definition and learned routes), then the groups
gc(); const mA = heapMB();
const base = [];
for (let i = 0; i < N; i++) { const routesFile = JSON.parse(routesText); base.push({ def: defFor(i), routesFile, routes: compileRoutes(routesFile) }); }
gc(); const m0 = heapMB(), t0 = process.hrtime.bigint();
const crossings = [];
for (const b of base) {
  const { logic, problems } = compileLogic(b.def, b.routesFile);
  if (!logic) throw new Error(problems.join('; '));
  crossings.push(new TrainGroups(logic, b.routes, b.routesFile));
}
const loadMs = Number(process.hrtime.bigint() - t0) / 1e6; gc(); const m1 = heapMB();

// ---- reading: each crossing has TRAINS trains; each train makes STEPS berth steps (a reading each, every fact
// worked out from scratch: a cache miss every time, the worst case)
const upPath = routes0.directions.up.routes[0].berths, downPath = routes0.directions.down.routes[0].berths;
const T0 = Date.parse('2026-11-11T10:00:00Z');
const barrier = { history: [{ ms: T0 - 300e3, up: true }] };
let reads = 0;
const t1 = process.hrtime.bigint();
for (const X of crossings) {
  const view = [];
  for (let k = 0; k < TRAINS; k++) {
    const dir = k % 2 ? 'down' : 'up', p = dir === 'up' ? upPath : downPath;
    view.push({ id: k, dir, headcode: `1N${10 + k}`, state: 'approaching', entry: { path: [], key: null, enteredAt: 0 }, berth: null, p });
  }
  for (let s = 0; s < STEPS; s++) {
    for (const v of view) {
      const b = v.p[Math.min(s, v.p.length - 1)], ms = T0 + s * 30e3;
      v.entry = { path: [...v.entry.path, [b, ms]], key: b, enteredAt: ms }; v.berth = b;
      const cif = { uid: `U${v.id}`, category: 'OO', callsAtStation: true, serviceDate: '2026-11-11', estimatedCrossingMins: 620,
        tt: { stationMins: 615, dwellSecs: 60, line: 'X', platform: '1', origin: 'O', dest: 'D', calls: [], crossMins: 620 } };
      X.groupOf(v, cif, { now: ms, view, barrier }); reads++;
    }
  }
}
const readMs = Number(process.hrtime.bigint() - t1) / 1e6;

console.log(`${N} crossings x 12 train types x ${G} groups (${N * 12 * G} groups), each with Yapton's routes:`);
console.log(`  load (check + compile the groups): ${loadMs.toFixed(0)} ms in all, ${(loadMs / N).toFixed(2)} ms a crossing`);
console.log(`  memory the groups add: ${(m1 - m0).toFixed(0)} MB (${((m1 - m0) * 1024 / N).toFixed(0)} KB a crossing); the definitions and routes every berth-first crossing holds anyway: ${(m0 - mA).toFixed(0)} MB${global.gc ? '' : ' (run with --expose-gc for a clean figure)'}`);
console.log(`  readings (${TRAINS} trains a crossing, ${STEPS} steps each, every one read from scratch): ${reads} in ${readMs.toFixed(0)} ms = ${(1000 * readMs / reads).toFixed(1)} us a reading`);
