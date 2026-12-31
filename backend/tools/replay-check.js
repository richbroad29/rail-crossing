#!/usr/bin/env node
'use strict';
/**
 * The replay check (crossing-launch; Yapton ticket 10): replays a crossing's days through the shipped code against its
 * real barrier and writes one report in Rich's order of importance with the launch checks it decides. One command:
 *   1. the days: each must be whole in the log copy (its manifest: national berth log, barrier log, short-notice
 *      timetables, timetable), else it is refused, with why; known faults on those days are listed
 *   2. inputs: day timetables (tools/replay/day-timetables.js) and Darwin's messages for the crossing's board stations
 *      (tools/replay/darwin-cut.js), into <out>/
 *   3. every day replayed (tools/replay/replay-day.js), at most --jobs (3) replays at once on the machine (counting any
 *      other session's), each started only with enough memory free; each must run to the end of its day
 *   4. scored (tools/replay/score.js) -> <out>/report.md and <out>/summary.json; the exit status is 1 if a launch
 *      check fails or stops
 * A launch: one definition, held to the reference crossing's launch figures. A change: --vs-def, the old definition,
 * replayed on the same days, and every measure paired by real closure with 95% ranges.
 * Runs on the Mac (each replay needs ~1-1.5 GB): run it detached, e.g. (nohup caffeinate -ims node tools/replay-check.js ... &).
 * A day already replayed in <out> is not replayed again (delete it to redo it).
 *
 * usage: node tools/replay-check.js <crossing> (--days YYYY-MM-DD,... | --last N) --logs DIR --page DIR --out DIR
 *          [--def FILE] [--vs-def FILE] [--hist DIR] [--data FILE --ctx FILE] [--reference FILE] [--jobs 3] [--allow-partial]
 *   --logs  the Mac's log copy (~/rc-data/pack, kept up to date by tools/pack/pack-sync.sh; its manifest/ says which days
 *           are whole) — td-all/, sclass/, vstp/, darwin/, schedule/
 *   --page  the page's code (main's shared/: predict.js, closure-card.js, stream.js)
 *   --last N  the N newest whole days in the manifest
 *   --hist  run records for the engine's history (tools/seed-runs.js; a new crossing has none until seeded)
 *   --data/--ctx  the logic tool's data + context files: the group check (app vs tool, same closure)
 *   --reference   default tools/replay/launch-reference.json
 *   --allow-partial  replay a day whose logs stop early, up to where they stop
 */
const fs = require('fs'), path = require('path'), os = require('os');
const { spawn, execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const NEEDED = ['td-all', 'barrier', 'vstp', 'timetable'];

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else pos.push(argv[i]); }
  return { pos, opt };
}
const readJ = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const dayShift = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Which days can be replayed: whole in the manifest for every source the replay reads.
function checkDays(logs, days, allowPartial) {
  const ok = [], refused = [], stops = {};
  for (const d of days) {
    const mf = path.join(logs, 'manifest', `${d}.json`);
    if (!fs.existsSync(mf)) { refused.push(`${d}: no manifest (run the log copy's check)`); continue; }
    const m = readJ(mf), bad = [];
    for (const s of NEEDED) { const x = s === 'timetable' ? m.timetable : (m.sources || {})[s]; if (!x || x.status === 'missing') bad.push(`${s} missing`); else if (x.status !== 'complete') bad.push(`${s} ${x.why || x.status}`); }
    const prev = path.join(logs, 'manifest', `${dayShift(d, -1)}.json`);
    if (fs.existsSync(prev)) { const p = readJ(prev).sources || {}; if (!p['td-all'] || p['td-all'].status === 'missing') bad.push('the day before has no national berth log (warm-up)'); }
    const partialOnly = bad.length && bad.every(b => /covers 00:00-/.test(b));
    if (!bad.length) ok.push(d);
    else if (allowPartial && partialOnly) { ok.push(d); stops[d] = new Date(m.sources['td-all'].last).toISOString().slice(11, 19); }
    else refused.push(`${d}: ${bad.join('; ')}`);
  }
  return { ok, refused, stops };
}

function lastWholeDays(logs, n) {
  const all = fs.readdirSync(path.join(logs, 'manifest')).map(f => (f.match(/^(\d{4}-\d{2}-\d{2})\.json$/) || [])[1]).filter(Boolean).sort();
  const { ok } = checkDays(logs, all, false);
  return ok.slice(-n);
}

function knownFaults(logs, days) {
  const f = path.join(logs, 'KNOWN-FAULTS.json'); if (!fs.existsSync(f)) return [];
  return readJ(f).filter(x => days.some(d => (x.day ? x.day === d : (x.from <= d && d <= (x.to || x.from))))).map(x => `${x.day || x.from}${x.to && x.to !== x.from ? '..' + x.to : ''} ${x.source}: ${x.what}`);
}

const running = () => { try { return execFileSync('ps', ['-axo', 'args=']).toString().split('\n').filter(l => /^(\S*\/)?node\s.*(replay-day\.js|pld-replay|yrep-p6)/.test(l.trim())).length; } catch (e) { return 0; } };
const memFreePct = () => { try { const m = execFileSync('memory_pressure').toString().match(/free percentage: (\d+)%/); return m ? +m[1] : 100; } catch (e) { return Math.round(100 * os.freemem() / os.totalmem()); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function runDay(args, logFile) {
  return new Promise(resolve => {
    const out = fs.openSync(logFile, 'w');
    const p = spawn(process.execPath, [path.join(__dirname, 'replay', 'replay-day.js'), ...args], { stdio: ['ignore', out, out], env: process.env });
    p.on('exit', code => { fs.closeSync(out); resolve(code); });
  });
}

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const id = pos[0];
  if (!id || !(opt.days || opt.last) || !opt.logs || !opt.page || !opt.out) {
    console.error('usage: node tools/replay-check.js <crossing> (--days a,b,... | --last N) --logs DIR --page DIR --out DIR [--def FILE] [--vs-def FILE] [--hist DIR] [--data FILE --ctx FILE] [--reference FILE] [--jobs 3] [--allow-partial]');
    process.exit(2);
  }
  const cfg = f => path.join(ROOT, 'config', 'crossings', f);
  const defFile = path.resolve(opt.def || (fs.existsSync(cfg(`${id}.json`)) ? cfg(`${id}.json`) : cfg(`${id}.draft.json`)));
  const def = readJ(defFile);
  if (!def.liveBarrier) { console.error(`${id}: no liveBarrier in ${defFile}: the replay check needs the crossing's real barrier from the feed`); process.exit(1); }
  const OUT = path.resolve(opt.out), JOBS = Number(opt.jobs || 3);
  fs.mkdirSync(OUT, { recursive: true });

  // 1. the days
  const asked = opt.days ? String(opt.days).split(',') : lastWholeDays(opt.logs, Number(opt.last));
  const { ok: days, refused, stops } = checkDays(opt.logs, asked, !!opt['allow-partial']);
  for (const r of refused) log('refused', r);
  if (!days.length) { console.error('no day can be replayed'); process.exit(1); }
  const faults = knownFaults(opt.logs, days);
  log(`days: ${days.join(' ')}${Object.keys(stops).length ? ` (cut: ${Object.entries(stops).map(([d, s]) => `${d} at ${s} UTC`).join(', ')})` : ''}`);
  for (const f of faults) log('known fault:', f);

  // 2. inputs
  const ttDir = path.join(OUT, 'tt'), need = [...new Set(days.flatMap(d => [dayShift(d, -1), d]))].filter(d => !fs.existsSync(path.join(ttDir, `cif-${d}.json.gz`)));
  const arch = fs.existsSync(path.join(opt.logs, 'schedule', 'archive')) ? path.join(opt.logs, 'schedule', 'archive') : path.join(opt.logs, 'schedule');
  if (need.length) { log(`day timetables: ${need.join(' ')}`);
    execFileSync(process.execPath, [path.join(__dirname, 'replay', 'day-timetables.js'), id, ttDir, ...need, '--arch', arch, '--def', defFile], { stdio: 'inherit' }); }
  const defs = [defFile, opt['vs-def'] && path.resolve(opt['vs-def'])].filter(Boolean);
  let darwin = null;
  const hasBoards = defs.some(f => JSON.stringify(readJ(f).groups || {}).includes('"board":{"'));
  if (hasBoards && fs.existsSync(path.join(opt.logs, 'darwin'))) {
    darwin = path.join(OUT, 'darwin.jsonl.gz');
    const from = new Date(Date.parse(days[0] + 'T00:00:00Z') - 2 * 864e5).toISOString(), to = new Date(Date.parse(days[days.length - 1] + 'T00:00:00Z') + 2 * 864e5).toISOString();
    if (!fs.existsSync(darwin)) { log('Darwin messages for the board stations');
      execFileSync(process.execPath, [path.join(__dirname, 'replay', 'darwin-cut.js'), path.join(opt.logs, 'darwin'), from, to, darwin, ...defs], { stdio: 'inherit' }); }
    if (!require('zlib').gunzipSync(fs.readFileSync(darwin)).length) { darwin = null; log('NOTE: no Darwin messages on these days: board steps unused, forecast trains from the timetable only'); }
  } else if (hasBoards) log('NOTE: no darwin/ in the logs: board steps unused, forecast trains from the timetable only');
  // The trains cancelled on the day: a replay of D reads D-2 to D. Launch check 14 can't pass a day replayed without them.
  const noCx = days.filter(d => [-2, -1, 0].some(k => !['.gz', ''].some(z => fs.existsSync(path.join(opt.logs, 'cancellations', `cancellations-${dayShift(d, k)}.jsonl${z}`)))));
  if (noCx.length) log(`NOTE: no cancellations/ in the logs for ${noCx.join(' ')} (each needs its day and the two before): launch check 14 will FAIL. Make them from the server's TRUST log with tools/replay/cancellations-cut.js`);
  if (!opt.hist) log('NOTE: no --hist: trains with no timetable entry are timed without their own past runs (seed them with tools/seed-runs.js)');

  // 3. replays
  const arms = [{ name: 'new', def: defFile }]; if (opt['vs-def']) arms.unshift({ name: 'old', def: path.resolve(opt['vs-def']) });
  const jobs = [];
  for (const a of arms) for (const d of days) {
    const dir = path.join(OUT, a.name); fs.mkdirSync(dir, { recursive: true });
    const outFile = path.join(dir, `${d}.json`);
    if (fs.existsSync(outFile) && fs.existsSync(outFile.replace(/\.json$/, '.d3.json'))) { log(`${a.name} ${d}: already replayed`); continue; }
    const args = [id, d, outFile, '--logs', opt.logs, '--tt', ttDir, '--page', opt.page, '--def', a.def];
    if (opt.routes) args.push('--routes', opt.routes);
    if (opt.hist) args.push('--hist', opt.hist);
    if (darwin) args.push('--darwin', darwin);
    if (stops[d]) args.push('--stop', stops[d]);
    jobs.push({ a, d, args, outFile });
  }
  const failed = []; let live = 0;
  const started = [];
  for (const j of jobs) {
    while (running() >= JOBS || memFreePct() < 20) await sleep(30e3);
    live++; log(`start ${j.a.name} ${j.d} (${running() + 1} replaying)`);
    started.push(runDay(j.args, j.outFile.replace(/\.json$/, '.log')).then(code => { live--;
      const done = code === 0 && fs.existsSync(j.outFile) && fs.existsSync(j.outFile.replace(/\.json$/, '.d3.json'));
      log(`${j.a.name} ${j.d}: exit ${code}${done ? '' : ' NOT FINISHED'}`); if (!done) failed.push(`${j.a.name} ${j.d}`); }));
    await sleep(60e3);   // let it load before counting again
  }
  await Promise.all(started);
  // ran to the end: the scored window reaches the day's end (or its cut)
  for (const a of arms) for (const d of days) { const f = path.join(OUT, a.name, `${d}.json`); if (!fs.existsSync(f)) continue;
    const o = readJ(f), endMs = stops[d] ? Date.parse(`${d}T${stops[d]}Z`) : Date.parse(dayShift(d, 1) + 'T00:00:00Z') - 3600e3;
    if (o.to < endMs - 120e3) failed.push(`${a.name} ${d}: stopped at ${new Date(o.to).toISOString()}`); }
  if (failed.length) { console.error('replays that did not finish:\n  ' + failed.join('\n  ')); process.exit(1); }

  // 4. score
  const { score } = require('./replay/score');
  const routes = readJ(opt.routes || cfg(`${id}.routes.json`));
  const reference = opt['vs-def'] ? null : readJ(opt.reference || path.join(__dirname, 'replay', 'launch-reference.json'));
  const res = score({ id, days, arm: path.join(OUT, 'new'), armName: 'new', vs: opt['vs-def'] ? path.join(OUT, 'old') : null, vsName: 'old', logs: opt.logs, def, routes,
    D: opt.data ? readJ(opt.data) : null, CX: opt.ctx ? readJ(opt.ctx) : null, reference });
  const head = [`Definition: ${defFile}${opt['vs-def'] ? ` vs ${path.resolve(opt['vs-def'])}` : ''}.`, refused.length ? `Days refused: ${refused.join('; ')}.` : '', faults.length ? `Known faults on these days: ${faults.join('; ')}.` : ''].filter(Boolean).join('\n\n');
  fs.writeFileSync(path.join(OUT, 'report.md'), res.text.replace(/\n/, `\n\n${head}\n`));
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ crossing: id, days, refused, faults, definition: defFile, vs: opt['vs-def'] || null, gates: res.gates, down: res.down, up: res.up, page: res.pg, falseWarnings: res.fw, groups: res.groups }, null, 1));
  log(`report: ${path.join(OUT, 'report.md')}`);
  if (res.gates) for (const g of res.gates) log(`${g.verdict.padEnd(8)} ${g.name}: ${g.result}`);
  if (res.gates && res.gates.some(g => g.verdict !== 'PASS')) process.exitCode = 1;
}

if (require.main === module) main().catch(e => { console.error(e && e.stack || e); process.exit(1); });

module.exports = { checkDays, lastWholeDays, knownFaults, dayShift };
