#!/usr/bin/env node
'use strict';
/**
 * The release check (Rich, 14 Dec 2026: once for every group of crossings released together, before its
 * "push and deploy"; crossing-launch Stage 9). Runs THIS checkout's real server (src/index.js, every crossing
 * defined in config/crossings switched on, as the deploy will have them) over a recorded stretch of a day, with nothing
 * leaving this machine, and asks it what the pages, the homepage map and the observer ask, then says PASS or STOP.
 *
 * What runs: a scratch copy of backend/src + config (so no log lands in the checkout), started by
 * tools/server-run/launch.js: every outbound connection refused and counted; the clock shifted to the recorded moment
 * and moving at real speed; the berth feed = the recorded frames of every signalling area the definitions and routes
 * name (the national berth log, td-all) plus the raw barrier messages of every area a definition reads its barrier from
 * (sclass), each at its receive time, through the real listener; TRUST and VSTP connected to nothing; the timetable
 * from --tt (SCHEDULE_FILE). Not exercised: Darwin's board (its logger is not running here: the server says "logger not
 * answering" and keeps the timetable), the station-board poll (refused), a restart's restore (it starts cold), the
 * national feed's volume (only the crossings' areas are fed).
 *
 * Asked, from the start: every 10 s each crossing's page data (/crossing/<id>), /health and /map; every 60 s /crossings
 * and each crossing's /closures, /live and /triggers; held open: each crossing's /crossing/<id>/stream and /map/stream.
 * The verdict's gates (tools/server-run/lib.js verdict): start, pages, errors, streams, log, barrier. Also printed: each
 * crossing's states, the server's memory (median of the second half), the connections refused.
 *
 * usage: node tools/server-run.js --day YYYY-MM-DD --from HH:MM --logs DIR --tt FILE
 *          [--minutes 30] [--root DIR] [--corpus FILE] [--port N] [--out FILE] [--without id,id]
 *   --day, --from  the recorded moment to start at (London time); pick a busy stretch of a day the pack has whole
 *                  (~/rc-data/pack/STATUS.md: td-all and barrier ✓)
 *   --logs   the recorded logs: td-all/td-all-<day>.jsonl[.gz], sclass/sclass-<day>.jsonl[.gz], sclass/barrier-<day>...
 *            (~/rc-data/pack, or a server's data/logs)
 *   --tt     a timetable for that day covering every crossing (the weekly full in the pack's schedule/, or one
 *            crossing's day timetable from tools/replay/day-timetables.js)
 *   --root   the checkout to run (default this one); --corpus  CORPUS file for station names (default the checkout's
 *            data/corpus/corpus-latest.json.gz if there is one; without it routes read as timetable codes)
 *   --without  also run the same stretch with these crossings' definitions taken out, side by side, and print the
 *            memory difference (their share)
 * Exit 0 = PASS, 1 = STOP (the failed gates are printed), 2 = usage. Takes --minutes + ~1 min; ~200 MB per server.
 */
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib'), readline = require('readline');
const http = require('http'), { spawn } = require('child_process');
const { framesFrom, barrierClosures, logFaults, verdict } = require('./server-run/lib');

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  return o;
}
const opt = parseArgs(process.argv.slice(2));
if (!/^\d{4}-\d\d-\d\d$/.test(opt.day || '') || !/^\d\d:\d\d$/.test(opt.from || '') || !opt.logs || !opt.tt) {
  console.error('usage: node tools/server-run.js --day YYYY-MM-DD --from HH:MM --logs DIR --tt FILE [--minutes 30] [--root DIR] [--corpus FILE] [--port N] [--out FILE] [--without id,id]');
  process.exit(2);
}
const ROOT = path.resolve(opt.root || path.join(__dirname, '..', '..'));
const MIN = Number(opt.minutes || 30), DUR = MIN * 60e3, PORT = Number(opt.port || 3900 + Math.floor(Math.random() * 90));
const STARTUP_MS = 180e3;      // after the server first answers: the timetable parse, every area heard once
const B = p => path.join(ROOT, 'backend', p);
const say = (...a) => console.log(...a);

const defsMod = require(B('src/crossing-definitions'));
const { crossingTdAreas } = require(B('src/td-paths'));
const { parseLondonWallClock } = require(B('src/time-utils'));
const defs = defsMod.loadCrossings(B('config/crossings'));
const routes = defsMod.loadRoutesFor(defs, B('config/crossings'));
const AREAS = crossingTdAreas(defs, routes);
const BARRIER_AREAS = [...new Set(Object.values(defs).map(d => d.liveBarrier && d.liveBarrier.area).filter(Boolean))];
const TARGET = parseLondonWallClock(`${opt.day}T${opt.from}:00`).getTime();

const fileOf = (dir, name) => [path.join(opt.logs, dir, name + '.gz'), path.join(opt.logs, dir, name)].find(f => fs.existsSync(f));
async function linesOf(file, keep) {
  const out = [];
  if (!file) return out;
  const input = file.endsWith('.gz') ? fs.createReadStream(file).pipe(zlib.createGunzip()) : fs.createReadStream(file);
  for await (const l of readline.createInterface({ input, crlfDelay: Infinity })) if (keep(l)) out.push(l);
  return out;
}

// A scratch copy of the checkout's server: src, config, package.json, the CORPUS file; `drop` = definitions left out.
function scratch(name, drop = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `server-run-${name}-`)), b = path.join(dir, 'backend');
  for (const p of ['src', 'config', 'package.json']) fs.cpSync(B(p), path.join(b, p), { recursive: true });
  for (const id of drop) fs.rmSync(path.join(b, 'config', 'crossings', `${id}.json`), { force: true });
  const corpus = opt.corpus || (fs.existsSync(B('data/corpus/corpus-latest.json.gz')) ? B('data/corpus/corpus-latest.json.gz') : null);
  if (corpus) { fs.mkdirSync(path.join(b, 'data', 'corpus'), { recursive: true }); fs.copyFileSync(corpus, path.join(b, 'data', 'corpus', 'corpus-latest.json.gz')); }
  return dir;
}

const get = (port, p) => new Promise(res => {
  const q = http.get({ host: '127.0.0.1', port, path: p, timeout: 15e3 }, r => {
    let b = ''; r.on('data', c => b += c);
    r.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { /* not JSON */ } res({ code: String(r.statusCode), j }); });
  });
  q.on('timeout', () => q.destroy(new Error('timeout')));
  q.on('error', e => res({ code: 'ERR:' + e.message.replace(/\s+/g, '_'), j: null }));
});

// One server: started, asked, stopped. Returns what was measured.
async function runArm(name, port, drop, framesFile, ids) {
  const dir = scratch(name, drop), log = path.join(dir, 'server.log');
  const nodeModules = B('node_modules');
  const env = { ...process.env, NODE_PATH: fs.existsSync(nodeModules) ? nodeModules : (process.env.NODE_PATH || '') };
  const out = fs.openSync(log, 'w');
  const child = spawn(process.execPath, [path.join(__dirname, 'server-run', 'launch.js'), dir, framesFile, String(TARGET), String(DUR), String(port), path.resolve(opt.tt)],
    { env, stdio: ['ignore', out, out] });
  const r = { name, dir, logFile: log, up: false, exitedEarly: null, pages: {}, codes: {}, notOffered: {}, streams: {}, polls: [], mem: [], stopping: false };
  child.on('exit', (code, sig) => { if (!r.stopping) r.exitedEarly = `exit ${code}${sig ? ' ' + sig : ''}`; });
  const count = (p, c) => { const k = `${p} ${c}`; r.codes[k] = (r.codes[k] || 0) + 1; };
  const t0 = Date.now();
  while (Date.now() - t0 < 300e3 && !r.exitedEarly) { if ((await get(port, '/health')).code === '200') { r.up = true; break; } await new Promise(z => setTimeout(z, 1000)); }
  if (!r.up) { r.stopping = true; child.kill('SIGTERM'); return r; }
  const upAt = Date.now(), end = upAt + DUR;
  // the streams
  for (const p of [...ids.map(id => `/crossing/${id}/stream`), '/map/stream']) {
    const s = r.streams[p] = { code: null, type: null, firstSnapshotMs: null, events: {}, bytes: 0, longestSilenceMs: 0, drops: 0 };
    const open = () => {
      const t = Date.now(); let last = null;
      http.get({ host: '127.0.0.1', port, path: p }, res => {
        s.code = res.statusCode; s.type = res.headers['content-type']; s.cache = res.headers['cache-control']; s.accel = res.headers['x-accel-buffering'];
        let buf = '';
        res.on('data', c => {
          s.bytes += c.length; buf += c; let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            const ev = (block.match(/^event: (.*)$/m) || [])[1] || 'message', now = Date.now();
            s.events[ev] = (s.events[ev] || 0) + 1;
            if (ev === 'snapshot' && s.firstSnapshotMs == null) s.firstSnapshotMs = now - t;
            if (last) s.longestSilenceMs = Math.max(s.longestSilenceMs, now - last);
            last = now;
          }
        });
        res.on('end', () => { if (!r.stopping && Date.now() < end) { s.drops++; setTimeout(open, 2000); } });
      }).on('error', () => { if (!r.stopping && Date.now() < end) { s.drops++; setTimeout(open, 2000); } });
    };
    open();
  }
  // the polls
  let n = 0;
  while (Date.now() < end && !r.exitedEarly) {
    const t = Date.now();
    const paths = [...ids.map(id => `/crossing/${id}`), '/health', '/map'];
    if (n % 6 === 0) paths.push('/crossings', ...ids.flatMap(id => [`/crossing/${id}/closures`, `/crossing/${id}/live`, `/crossing/${id}/triggers`]));
    const res = await Promise.all(paths.map(p => get(port, p)));
    const h = res[ids.length];
    const at = h.j && h.j.time ? Date.parse(h.j.time) : null;
    if (h.j && h.j.memory) r.mem.push({ t: t - upAt, mb: parseInt(h.j.memory, 10) });
    const row = { at, states: {} };
    paths.forEach((p, i) => {
      count(p, res[i].code);
      if (/\/(live|triggers)$/.test(p) && res[i].code === '404' && res[i].j && /^Not offered/.test(res[i].j.error || '')) r.notOffered[p] = true;
    });
    ids.forEach((id, i) => {
      const x = res[i], pg = r.pages[id] = r.pages[id] || { codes: {}, polls: 0, states: {}, unavailableAfterStart: 0 };
      pg.polls++; pg.codes[x.code] = (pg.codes[x.code] || 0) + 1;
      const st = x.j ? (x.j.unavailable ? 'UNAVAILABLE' : x.j.state) : null;
      pg.states[st] = (pg.states[st] || 0) + 1; row.states[id] = st;
      if (st === 'UNAVAILABLE' && t - upAt > STARTUP_MS) pg.unavailableAfterStart++;
    });
    r.polls.push(row); n++;
    await new Promise(z => setTimeout(z, Math.max(0, 10e3 - (Date.now() - t))));
  }
  r.stopping = true;
  child.kill('SIGTERM');
  await new Promise(z => { if (child.exitCode != null) z(); else child.on('exit', z); setTimeout(z, 10e3); });
  r.upAt = upAt;
  return r;
}

(async () => {
  const ids = Object.keys(defs);
  say(`release check: ${ids.join(', ')} (${ROOT})`);
  say(`recorded: ${opt.day} ${opt.from} London for ${MIN} min; berth feed areas ${AREAS.join(',')}; barrier areas ${BARRIER_AREAS.join(',') || 'none'}`);
  const from = TARGET - 60e3, to = TARGET + DUR + 120e3;
  const inWin = (s) => { const ms = Date.parse(s); return ms >= from && ms < to; };
  const day = opt.day;
  const tdFile = fileOf('td-all', `td-all-${day}.jsonl`), scFile = fileOf('sclass', `sclass-${day}.jsonl`);
  if (!tdFile) { console.error(`no national berth log for ${day} in ${opt.logs}/td-all`); process.exit(2); }
  const tdLines = await linesOf(tdFile, l => inWin(l.substr(7, 24)));
  const scLines = BARRIER_AREAS.length ? await linesOf(scFile, l => inWin(l.substr(7, 24))) : [];
  const { frames, berth, barrier } = framesFrom(tdLines, scLines, AREAS, BARRIER_AREAS, from, to);
  if (!berth) { console.error(`no berth messages of ${AREAS.join(',')} in ${tdFile} for that stretch`); process.exit(2); }
  const framesFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'server-run-frames-')), 'frames.jsonl');
  fs.writeFileSync(framesFile, frames.map(f => JSON.stringify(f)).join('\n') + '\n');
  say(`feed: ${frames.length} frames (${berth} berth messages, ${barrier} barrier messages)`);

  const without = opt.without && opt.without !== true ? opt.without.split(',') : [];
  for (const id of without) if (!defs[id]) { console.error(`--without ${id}: no such definition`); process.exit(2); }
  const arms = [runArm('main', PORT, [], framesFile, ids)];
  if (without.length) arms.push(runArm('without', PORT + 1, without, framesFile, ids.filter(i => !without.includes(i))));
  const [r, rw] = await Promise.all(arms);

  r.log = logFaults(fs.readFileSync(r.logFile, 'utf8').split('\n'));
  // the real barrier, where a definition reads it: the page CLOSED in every poll while it was down
  r.barrier = {};
  const bFile = fileOf('sclass', `barrier-${day}.jsonl`);
  if (bFile) {
    const bl = await linesOf(bFile, () => true);
    for (const [id, d] of Object.entries(defs)) {
      if (!d.liveBarrier || !d.liveBarrier.crossing || !r.upAt) continue;
      const polls = r.polls.filter(p => p.at != null), startAt = polls.length ? polls[0].at + STARTUP_MS : Infinity;
      const lastAt = polls.length ? polls[polls.length - 1].at : -Infinity;
      const closures = barrierClosures(bl, d.liveBarrier.crossing, polls.length ? polls[0].at : Infinity).filter(c => c.down >= startAt && c.up <= lastAt).map(c => {
        const during = polls.filter(p => p.at >= c.down + 5e3 && p.at <= c.up - 2e3);
        return { at: new Date(c.down).toISOString().slice(11, 19), up: new Date(c.up).toISOString().slice(11, 19), polls: during.length, closedPolls: during.filter(p => p.states[id] === 'CLOSED').length };
      });
      r.barrier[id] = { closures };
    }
  }
  const v = verdict(r, defs);
  const med = m => { const x = m.filter(s => s.t >= DUR / 2).map(s => s.mb).sort((a, b) => a - b); return x.length ? x[x.length >> 1] : null; };

  say('');
  for (const id of ids) say(`${id}: page ${JSON.stringify(r.pages[id] && r.pages[id].states)}` +
    (r.barrier[id] ? `; real barrier down ${r.barrier[id].closures.length} time(s), page CLOSED throughout in ${r.barrier[id].closures.filter(c => c.polls && c.closedPolls === c.polls).length}` : ''));
  for (const [p, s] of Object.entries(r.streams)) say(`${p}: ${s.code} ${s.type}; first snapshot ${s.firstSnapshotMs} ms; events ${JSON.stringify(s.events)}; longest silence ${Math.round(s.longestSilenceMs / 1000)} s; drops ${s.drops}`);
  say(`answers: ${JSON.stringify(r.codes)}`);
  say(`server log: expected noise ${JSON.stringify(r.log.expected)}; ${r.log.faults.length} fault line(s)`);
  say(`memory (median, second half): ${med(r.mem)} MB` + (rw ? `; without ${without.join(',')}: ${med(rw.mem)} MB (their share ${med(r.mem) - med(rw.mem)} MB)` : ''));
  say('');
  for (const gt of v.gates) say(`${gt.ok ? 'ok  ' : 'STOP'} ${gt.name}${gt.ok ? '' : ': ' + gt.why.join('; ')}`);
  say(v.pass ? 'PASS' : 'STOP: tell Rich which gate failed and why, before any deploy');
  if (opt.out) fs.writeFileSync(opt.out, JSON.stringify({ args: opt, ids, areas: AREAS, barrierAreas: BARRIER_AREAS, verdict: v, main: { ...r, polls: r.polls.length },
    without: rw ? { mem: rw.mem, codes: rw.codes } : null }, null, 1));
  say(`server log: ${path.join(r.dir, 'server.log')}`);
  process.exit(v.pass ? 0 : 1);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
