#!/usr/bin/env node
'use strict';
/**
 * Launch a crossing: one command from its desk facts to a page tested on 14 days nobody has looked at (crossing-launch;
 * Rich, 28 Dec 2026). It runs every step in order, holds each to its bar, and stops at the first that isn't met, saying what
 * failed and what to do. Run it again and it goes on from there: a step is done again only if something it reads has changed.
 * Several crossings at once is the normal way (a batch); one that stops doesn't hold up the others.
 *
 *   node tools/launch.js <id> [<id>...]            do everything up to the report (hours, unattended; nothing leaves the Mac)
 *   node tools/launch.js status [<id>...]          where each one is
 *   node tools/launch.js release <id> [<id>...]    the batch's checks before "go": the live crossings untouched, the real server, the run history
 *   node tools/launch.js report <id> [<id>...]     the batch's one report for Rich, from what the runs kept
 *   node tools/launch.js fresh-days <id>           after a failed test and its fix: new test days, all later than the last ones looked at
 *
 * needs, by hand first: config/crossings/<id>.seed.json (crossing-launch Stage 1) and the barrier's byte and bit in
 * config/sclass.json. Everything else is worked out here, the same way at every crossing:
 *   barrier      its real closures, decoded from the raw signalling days
 *   days         14 test days (the newest whole ones, never looked at before), the 7 before them to find faults on (one of each
 *                day of the week: a train that runs on Wednesdays only made Newhaven Town's page wrong), the rest to fit on
 *   routes       learned berth by berth (tools/learn-routes.js)
 *   settings     groups, triggers, leads, lags (tools/logic-data.js, tools/start-settings.js), who shares a closure
 *                (tools/closure-sharing.js), the waits (tools/launch/unseen.js), whether a train that skips its last stop is
 *                timed as a passing one (tools/launch/skipped-stops.js)
 *   definition   written and checked: app = fit (tools/check-groups.js), no booked train thrown away (tools/check-timetable.js)
 *   inputs       day timetables, run history, Darwin, the national log cut to the crossing's areas
 *   faults       the 7 fault days replayed and held to tools/launch/marks.json; a badly broken first day stops the rest
 *   look         lookAhead, the lighter server: the page the same with it as without, after every message of two of the fault days
 *                (tools/launch/look-check.js; the replays can't show it)
 *   freeze       the crossing's files committed, so what is tested is exactly what will go live
 *   test         the 14 test days replayed, once. They are never used again for another version: it gets new days
 *
 * options: --logs DIR (~/rc-data/pack)  --main DIR (a checkout of main, for the page's code; ~/rc-launch)  --work DIR (~/rc-data/launch)
 *          --until STEP   stop after it        --no-commit   leave the crossing's files uncommitted (a rehearsal: the test days are not marked used)
 *          --days FILE    { build: { from, to }, faults: [...], test: [...] } instead of choosing them
 *          --jobs N   heavy jobs of its own at once (3): 1 when another session needs the Mac; <work>/jobs changes it while it runs
 *          --page-as-is   test with the page's code in --main though the live site's is different (a page change being tried)
 *          --holidays FILE  --corpus FILE     GOV.UK bank holidays; Network Rail CORPUS
 */
const fs = require('fs'), path = require('path'), os = require('os'), zlib = require('zlib'), crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { place } = require('./launch/slots'), J = require('./launch/judge'), { checkDays, dayShift, knownFaults } = require('./replay-check');
const ROOT = path.join(__dirname, '..'), HOME = os.homedir(), T = f => path.join(ROOT, 'tools', f), CFG = f => path.join(ROOT, 'config', 'crossings', f);
const readJ = f => JSON.parse(fs.readFileSync(f, 'utf8')), writeJ = (f, o) => fs.writeFileSync(f, JSON.stringify(o, null, 2) + '\n'), exists = f => fs.existsSync(f) && (fs.statSync(f).isDirectory() || fs.statSync(f).size > 0);
const TEST_DAYS = 14, FAULT_DAYS = 7, MIN_CLOSURES = 200, ROUTES_FROM = '2026-08-23', HISTORY_DAYS = 24, NIGHT = Array.from({ length: 37 }, (_, i) => `${String(Math.floor(i / 6)).padStart(2, '0')}:${i % 6}0:00`);

// n at a time, in order; after one fails no other starts, and those running are let finish
async function pool(list, n, fn) { const todo = [...list]; let bad = null; await Promise.all(Array.from({ length: n }, async () => { while (todo.length && !bad) { try { await fn(todo.shift()); } catch (e) { bad = bad || e; } } })); if (bad) throw bad; }
// this command's own heavy jobs, over every crossing of the batch: --jobs at a time (the machine's limit of 3 is slots.js's)
function turns(n) {
  const most = () => typeof n === 'function' ? n() : n, queue = []; let on = 0, timer = null;
  const next = () => { while (queue.length && on < most()) { on++; queue.shift()(); } if (!queue.length) { clearInterval(timer); timer = null; } };
  return async () => { await new Promise(r => { queue.push(r); next(); if (queue.length && !timer) timer = setInterval(next, turns.every); }); return () => { on--; next(); }; };
}
turns.every = 5000;   // how often a changed number is noticed
// how many: <work>/jobs if it holds 0 to 3 (write it to make a running launch quieter or quicker; 0 lets the running job finish and starts no other), else --jobs, else 3
const jobsNow = (work, asked = 3) => { let n = NaN; try { n = parseInt(fs.readFileSync(path.join(work, 'jobs'), 'utf8'), 10); } catch (e) { /* no such file */ } return [0, 1, 2, 3].includes(n) ? n : asked; };
let turn = turns(3);
class Stop extends Error { constructor(why, fix) { super(why); this.fix = fix; } }
const hash = (...x) => crypto.createHash('sha1').update(x.map(v => (typeof v === 'string' ? v : JSON.stringify(v))).join('\0')).digest('hex').slice(0, 12);
const fileHash = f => hash(fs.readFileSync(f).toString('latin1'));
// a tool's own code: the file and everything it requires, so a step is redone when its code changes and only then
const codeSeen = new Map(), needs = new Map();
function reads(f) {   // the project's own files one file names in a require( ) or a join( ), however the path is put together
  if (needs.has(f)) return needs.get(f); const out = new Set(), hit = p => [p, p + '.js', p + '.json'].find(x => fs.existsSync(x) && fs.statSync(x).isFile());
  if (f.endsWith('.js')) for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:require|join|\bB|\bT)\(((?:[^()'"]|'[^']*'|"[^"]*")*)\)/g)) { const lits = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map(x => x[1]); if (!lits.length) continue;
    const p = lits.join('/').replace(/^(\.\.\/)*(?=(src|tools|config)\/)/, x => x); for (const base of [path.dirname(f), ROOT, path.join(ROOT, 'tools')]) { const h = hit(path.join(base, p)); if (h && h.startsWith(ROOT) && !/config\/crossings\//.test(h)) { out.add(h); break; } } }
  needs.set(f, [...out]); return needs.get(f);
}
const WORDS = /config\/(place-names|station-names|sclass)\.json$|package\.json$/;   // names on the page and other crossings' barriers: no prediction turns on them (its own byte and bit are read apart)
function codeFiles(...files) { const all = new Set(), walk = f => { if (!all.has(f) && !WORDS.test(f)) { all.add(f); reads(f).forEach(walk); } }; files.forEach(f => walk(path.isAbsolute(f) ? f : path.join(ROOT, f))); return [...all].sort(); }
function code(...files) { const key = files.join(); if (!codeSeen.has(key)) codeSeen.set(key, hash(codeFiles(...files).map(fileHash))); return codeSeen.get(key); }
// a definition without its notes and dates: two that predict the same are the same
const bare = o => (Array.isArray(o) ? o.map(bare) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([k]) => !/^_|^(written|provenance)$/.test(k)).map(([k, v]) => [k, bare(v)])) : o);
const link = (from, to) => { try { fs.unlinkSync(to); } catch (e) { /* not there */ } fs.symlinkSync(from, to); };
const weekday = d => new Date(d + 'T12:00:00Z').getUTCDay(), span = (a, b) => { const o = []; for (let d = a; d <= b; d = dayShift(d, 1)) o.push(d); return o; };

const contexts = new Map();
function context(id, opt) {
  if (contexts.has(id)) return contexts.get(id);
  const W = path.join(opt.work, id), stateFile = path.join(W, 'launch.json'); fs.mkdirSync(path.join(W, 'log'), { recursive: true });
  const c = { id, opt, W, w: f => path.join(W, f), pack: opt.logs, full: path.join(W, 'logs'), cut: path.join(W, 'cut'), state: exists(stateFile) ? readJ(stateFile) : { id, steps: {}, looks: [] } };
  c.save = () => { fs.writeFileSync(stateFile + '.tmp', JSON.stringify(c.state, null, 1)); fs.renameSync(stateFile + '.tmp', stateFile); };
  c.say = m => { const l = `${new Date().toISOString().slice(0, 19).replace('T', ' ')} ${id}: ${m}`; console.log(l); fs.appendFileSync(path.join(W, 'launch.log'), l + '\n'); };
  // one tool, its output kept in log/<name>.log; heavy ones wait for a place on the machine
  c.run = async (name, tool, args, { heavy = null, okExit = [0], root = ROOT } = {}) => {
    const done = heavy ? await turn() : () => {}; try {
    const logFile = c.w(`log/${name}.log`), release = heavy ? await place(heavy, { onWait: why => c.say(`${name} waits: ${why}`) }) : null, out = fs.openSync(logFile, 'w');
    const child = spawn('nice', ['-n', '5', process.execPath, '--max-old-space-size=3072', path.join(root, 'tools', tool), ...args], { cwd: root, stdio: ['ignore', out, out] }), end = new Promise(r => child.on('exit', (x, sig) => r(x == null ? sig : x)));
    if (release) await Promise.race([release(), end.then(() => release())]);
    const x = await end; fs.closeSync(out); const text = fs.readFileSync(logFile, 'utf8');
    if (!okExit.includes(x)) throw new Stop(`${tool} failed (exit ${x}): ${text.trim().split('\n').slice(-3).join(' / ').slice(0, 500)}`, `read ${logFile}`);
    return { text, exit: x }; } finally { done(); }
  };
  // one step: skipped when what it read last time is unchanged and what it made is still there
  c.step = async (name, reads, makes, fn) => {
    const key = hash(reads), was = c.state.steps[name];
    if (was && was.key === key && was.ok && makes.every(exists)) return was.note;
    delete c.state.steps[name]; c.state.now = name; c.save(); c.say(`${name}: start`); const t0 = Date.now(); let note; try { note = await fn() || 'done'; const missing = makes.find(f => !exists(f)); if (missing) throw new Stop(`${name} ended without writing ${missing}`, 'look at its log'); } catch (e) { e.step = e.step || name; throw e; }
    c.state.steps[name] = { key, ok: true, secs: Math.round((Date.now() - t0) / 1000), at: new Date().toISOString(), note }; c.save(); c.say(`${name}: ${note} (${c.state.steps[name].secs} s)`); return note;
  };
  contexts.set(id, c); return c;
}

// ---- the days: chosen once, before anything is fitted, and not moved afterwards ----
// the app takes off the trains cancelled on the day (live-crossings ticket 16): a replayed day then needs their messages for itself and the two days before.
// A file that starts late or stops early counts as missing: the server's own first one, 30 Dec 2026, starts at 09:45. So does one kept without the
// changes of start (ticket 19): tools/replay/cancellations-cut.js makes it again from the server's TRUST log.
const CANCELS = path.join(ROOT, 'src/cancellations.js'), read = new Map(), { hasStarts } = require('./replay/cancelled-rows');
function wholeDay(f, d) {
  const s = fs.statSync(f), k = `${f}|${s.size}|${s.mtimeMs}`; if (read.has(k)) return read.get(k);
  let ok = false; try { const b = fs.readFileSync(f), l = (f.endsWith('.gz') ? zlib.gunzipSync(b) : b).toString().trim().split('\n'), h = x => (JSON.parse(x).rx - Date.parse(`${d}T00:00:00Z`)) / 36e5; ok = h(l[0]) >= -1 && h(l[0]) <= 1 && h(l[l.length - 1]) >= 23 && hasStarts(l); } catch (e) { /* cut short or unreadable: not whole */ }
  read.set(k, ok); return ok;
}
const cancelsMissing = (logs, d) => [0, -1, -2].map(n => dayShift(d, n)).filter(x => !['', '.gz'].map(z => path.join(logs, 'cancellations', `cancellations-${x}.jsonl${z}`)).some(f => exists(f) && wholeDay(f, x)));
function chooseDays(c, first, cancels = exists(CANCELS)) {
  const all = fs.readdirSync(path.join(c.pack, 'manifest')).map(f => (f.match(/^(\d{4}-\d\d-\d\d)\.json$/) || [])[1]).filter(Boolean).sort(), looked = c.state.looks.flatMap(l => l.days).sort().pop() || '';
  const shuts = J.closuresOf(c.full, c.seed.barrier.crossing, all), per = d => shuts.filter(x => new Date(x.down).toISOString().slice(0, 10) === d).length, usual = all.map(per).sort((a, b) => a - b)[Math.floor(all.length / 2)];
  const { ok, refused } = checkDays(c.pack, all, false), good = ok.filter(d => per(d) >= usual / 4), quiet = ok.filter(d => !good.includes(d)), deaf = cancels ? good.filter(d => cancelsMissing(c.pack, d).length) : [], heard = good.filter(d => !deaf.includes(d));
  const fresh = heard.filter(d => d > looked), test = fresh.slice(-TEST_DAYS), before = heard.filter(d => d < test[0])   /* days once tested on may be learned from, but only later ones can test again */, notes = [...refused, ...quiet.map(d => `${d}: only ${per(d)} closures (usual ${usual}): line closure?`), ...deaf.map(d => `${d}: the cancellations of it and the two days before are not all in the log copy, whole`)];
  if (test.length < TEST_DAYS) throw new Stop(`only ${test.length} whole days nobody has looked at${looked ? ` (after ${looked})` : ''}, ${TEST_DAYS} needed${deaf.length ? `; ${deaf.length} more have no cancellations, or part of a day's, in the log copy` : ''}`, `copy the newest days (tools/pack/pack-sync.sh) or wait ${TEST_DAYS - test.length} more days`);
  const faults = []; for (let i = before.length - 1; i >= 0 && faults.length < FAULT_DAYS; i--) if (!faults.some(d => weekday(d) === weekday(before[i]))) faults.unshift(before[i]);
  if (faults.length < 5 || !faults.some(d => weekday(d) === 0)) throw new Stop(`only ${faults.length} different days of the week before the test days, a Sunday among at least 5 needed`, 'more whole days are needed in the log copy');
  return { build: { from: first, to: dayShift(faults[0], -1) }, faults, test, leftOut: notes };
}

async function launch(id, opt) {
  const c = context(id, opt), { W, w, step, run, say, full, cut, pack } = c; c.state.stopped = null; c.state.startedAt = c.state.startedAt || new Date().toISOString(); c.save();
  const old = pageBehind(opt.main); if (old.length && !opt['page-as-is'] && !c.state.steps.faults) throw new Stop(`the page's code in ${opt.main} is not the live site's: ${old.join(', ')}`, PAGE_FIX(opt.main));
  if (old.length) say(`note: the page's code in ${opt.main} is not the live site's: ${old.join(', ')}`);   // half way through a launch: finished on the page it began with; release looks again
  // 0. the desk facts, with what every new crossing starts with
  const seedFile = CFG(`${id}.seed.json`); if (!exists(seedFile)) throw new Stop(`no desk facts: ${seedFile}`, 'write the seed first (crossing-launch, "By hand first")');
  const live = (() => { try { return JSON.parse(execFileSync('git', ['-C', ROOT, 'show', `origin/backend-v2:backend/config/crossings/${id}.json`], { stdio: ['ignore', 'pipe', 'ignore'] })); } catch (e) { return null; } })();
  if (live && !opt['no-commit']) throw new Stop(`${id} is already on backend-v2`, 'a change to a live crossing is crossing-improve and tools/replay-check.js --vs-def, not a launch');
  const { _comment, ...base } = readJ(T('launch/defaults.json')), seed = c.seed = readJ(seedFile), added = Object.keys(base).filter(k => k[0] !== '_' && seed[k] === undefined);
  if (added.length) { for (const k of added) seed[k] = base[k]; writeJ(seedFile, seed); say(`desk facts: ${added.join(', ')} filled in from tools/launch/defaults.json`); }
  if (!seed.engineFixes.includes('lookAhead')) { seed.engineFixes.push('lookAhead'); writeJ(seedFile, seed); say('desk facts: lookAhead added to its own engineFixes (every new crossing has it: Rich, 31 Dec 2026)'); }
  const slots = Object.keys(seed.directions), code7 = `${seed.barrier.area || seed.area}:${seed.barrier.crossing}`, bits = ((readJ(path.join(ROOT, 'config', 'sclass.json')).areas[code7.split(':')[0]] || {}).crossings || {})[seed.barrier.crossing];
  if (!bits) throw new Stop(`its barrier ${code7} is not in config/sclass.json`, 'add its byte and bit (crossing-directory-refresh, barrier-train-check.js), then run this again');
  const needClear = slots.filter(k => !(seed.directions[k].clear || {}).to);

  // 1. the logs as every tool reads them: the pack's, with this crossing's barrier decoded from the raw days
  for (const d of [full, cut]) fs.mkdirSync(path.join(d, 'sclass'), { recursive: true });
  for (const x of ['td-all', 'vstp', 'cancellations', 'schedule', 'darwin', 'manifest', 'td', 'KNOWN-FAULTS.json']) if (fs.existsSync(path.join(pack, x))) { link(path.join(pack, x), path.join(full, x)); if (x !== 'td-all') link(path.join(pack, x), path.join(cut, x)); }
  const raw = fs.readdirSync(path.join(pack, 'sclass')), rawDays = raw.map(f => (f.match(/^sclass-(\d{4}-\d\d-\d\d)\.jsonl/) || [])[1]).filter(Boolean).sort(), newest = rawDays[rawDays.length - 1];
  for (const f of raw.filter(f => f.startsWith(`cclass-`))) if (!fs.existsSync(path.join(full, 'sclass', f))) link(path.join(pack, 'sclass', f), path.join(full, 'sclass', f));
  await step('barrier', [bits, newest, code('tools/decode-barriers.js')], [], async () => {
    for (const f of fs.readdirSync(path.join(full, 'sclass'))) if (f.startsWith('barrier-')) fs.unlinkSync(path.join(full, 'sclass', f));
    const all = span(dayShift(rawDays[0], 1), newest), n = Math.ceil(all.length / 3);
    await Promise.all([0, 1, 2].map(i => all.slice(i * n, (i + 1) * n)).filter(l => l.length).map((l, i) => run(`barrier-${i + 1}`, 'decode-barriers.js', [l[0], l[l.length - 1], '--in', path.join(pack, 'sclass'), '--out', path.join(full, 'sclass'), '--only', code7])));
    const shut = J.closuresOf(full, seed.barrier.crossing, all); if (shut.length < MIN_CLOSURES) throw new Stop(`${shut.length} real closures in the logs, ${MIN_CLOSURES} needed`, 'if it is 0 or odd, the byte or bit is wrong: check it against trains');
    c.state.firstClosure = new Date(shut[0].down).toISOString().slice(0, 10); return `${shut.length} real closures since ${c.state.firstClosure}`; });
  for (const f of fs.readdirSync(path.join(full, 'sclass'))) if (!fs.existsSync(path.join(cut, 'sclass', f))) link(path.join(full, 'sclass', f), path.join(cut, 'sclass', f));
  if (needClear.length) {
    const r = await run('clear-steps', 'learn-routes.js', [id, c.state.firstClosure, newest, '--logs', full, '--find-clear']);
    throw new Stop(`the desk facts don't say which berth step crosses the road (${needClear.join(', ')})`, `the steps the barrier goes up after:\n${r.text.split('\n').slice(0, 6).join('\n')}\nput the right one for each direction in the seed`); }

  // 2. the days
  if (opt.days && !c.state.days) c.state.days = { ...readJ(opt.days), leftOut: [], given: true };
  if (!c.state.days) c.state.days = chooseDays(c, c.state.firstClosure);
  c.save(); let { build, faults, test } = c.state.days; const lastFault = faults[faults.length - 1], fits = [build.from, build.to];
  say(`days: fit ${build.from} to ${build.to}; faults ${faults.join(' ')}; test ${test[0]} to ${test[test.length - 1]} (${test.length})`);
  const fulls = fs.readdirSync(path.join(pack, 'schedule')).map(f => f.match(/^cif-full-(\d{4}-\d\d-\d\d)-\d+\.json\.gz$/)).filter(Boolean).map(m => [m[1], path.join(pack, 'schedule', m[0])]).sort(), cif = (fulls.filter(x => x[0] <= build.to).pop() || fulls[0])[1];

  // 3. routes
  const R = CFG(`${id}.routes.json`), facts = { area: seed.area, clear: slots.map(k => seed.directions[k].clear), schedule: seed.schedule, starts: slots.map(k => bare(seed.directions[k])) }, own = raw.map(f => (f.match(new RegExp(`^cclass-${seed.area}-(\\d{4}-\\d\\d-\\d\\d)`)) || [])[1]).filter(Boolean).sort()[0];
  const routesFrom = [own || '2026-11-20', ROUTES_FROM].sort().pop();
  await step('routes', [bare(facts), routesFrom, lastFault, cif, code('tools/learn-routes.js')], [R], async () => {
    await run('routes', 'learn-routes.js', [id, routesFrom, lastFault, '--logs', full, '--cif', cif, '--out', w('routes.tmp.json')], { heavy: 'prepare' }); fs.renameSync(w('routes.tmp.json'), R);
    const r = readJ(R), a = r.aim25 || {}, loose = ((a.flags || {}).handedOverUnjoined || []); if (loose.length) throw new Stop(`trains are handed over from another area and the routes start at the boundary: ${JSON.stringify(loose).slice(0, 300)}`, 'join that hand-over in the learner, for every crossing, then run this again');
    const met = slots.map(k => `${k} ${a[k] && a[k].meets ? a[k].meets.pct : '?'}%`).join(', '); return `${slots.map(k => `${k} ${r.directions[k].routes.length} routes`).join(', ')}, areas ${r.areas.join(' ')}; seen 25 min ahead: ${met}`; });
  const routes = readJ(R), areas = c.state.areas = [...new Set([seed.area, ...routes.areas])];

  // 4. what the logic is fitted on, and the settings worked out from it
  const D = w('data.json'), CX = w('ctx.json'), SET = w('settings.json'), H = CFG(`${id}.holds.json`), DEF = CFG(`${id}.json`), darwinDays = exists(path.join(pack, 'darwin')) ? fs.readdirSync(path.join(pack, 'darwin')).map(f => (f.match(/darwin-(\d{4}-\d\d-\d\d)/) || [])[1]).filter(Boolean).sort() : [];
  const early = darwinDays.length && darwinDays[0] < dayShift(lastFault, -2);   // Darwin's own departures, once it was being logged on the days fitted
  await step('data', [bare(facts), fileHash(R), build, lastFault, cif, early, code('tools/logic-data.js')], [D, CX], async () => {
    const r = await run('data', 'logic-data.js', [id, build.from, lastFault, '--logs', full, '--fit-until', build.to, '--cif', cif, '--holidays', opt.holidays, '--corpus', opt.corpus, ...(early ? ['--darwin', path.join(pack, 'darwin')] : []), '--ctx', CX, '--out', D], { heavy: 'prepare' });
    const n = readJ(D).closures.length; if (n < MIN_CLOSURES) throw new Stop(`${n} closures with trains, ${MIN_CLOSURES} needed`, 'the clear steps in the seed may be wrong'); return `${n} closures with their trains`; });
  await step('settings', [fileHash(D), fits, code('tools/start-settings.js')], [SET], async () => {
    await run('settings', 'start-settings.js', [D, CX, '--from', build.from, '--to', build.to, '--out', SET, '--report', w('settings.txt')]); const s = readJ(SET); return `groups, triggers, leads and lags worked out (${w('settings.txt')})${s.afterBarrierUp ? '' : '; no wait after a barrier-up'}`; });
  await cutLogs(c, areas, [...span(dayShift(faults[0], -HISTORY_DAYS), test[test.length - 1])]);
  const write = (name, holds, out) => run(name, 'write-definition.js', [id, '--settings', SET, '--data', D, '--ctx', CX, '--holidays', opt.holidays, '--holds', holds, '--out', out]);
  await step('definition', [bare(seed), fileHash(R), fileHash(D), fileHash(SET), code('tools/write-definition.js', 'tools/closure-sharing.js', 'tools/check-groups.js', 'tools/launch/unseen.js', 'tools/launch/skipped-stops.js')], [H, DEF], async () => {
    writeJ(w('holds0.json'), { mergeOppositeMaxGapSecs: 0, sameDirectionShare: 'never', holdForNextSecs: { beforeUp: 0, overdue: 0 } }); await write('definition-0', w('holds0.json'), w('def0.json'));
    await run('sharing', 'closure-sharing.js', [w('def0.json'), R, D, CX, '--to', build.to, '--json', w('sharing.json')]); const x = chosen(readJ(w('sharing.json')));
    const seen = require('./launch/unseen').measure({ def: readJ(w('def0.json')), routes, days: span(dayShift(faults[0], -14), lastFault).filter(d => exists(path.join(cut, 'td-all', `td-all-${d}.jsonl.gz`))), logs: cut }), up = readJ(SET).afterBarrierUp; writeJ(w('unseen.json'), seen);
    const SK = require('./launch/skipped-stops'), skip = SK.measure({ def: readJ(w('def0.json')), routes, D: readJ(D), CX: readJ(CX), to: build.to }), skipLines = Object.entries(skip.measured).map(([k, m]) => SK.line(k, m)); writeJ(w('skipped-stops.json'), skip); skipLines.forEach(l => say(`trains that skip their last stop, ${l}`));
    writeJ(H, { _comment: "Which trains share a closure, and what the barrier's own record adds. Written by tools/launch.js, never by hand; read by tools/write-definition.js.", _provenance: `Worked out ${new Date().toISOString().slice(0, 10)} on ${build.from} to ${build.to}, no test day read: tools/closure-sharing.js (sharing), tools/start-settings.js (afterBarrierUp), tools/launch/unseen.js (countUnseen), tools/launch/skipped-stops.js (skippedStops).`,
      mergeOppositeMaxGapSecs: x.opposite, sameDirectionShare: x['same.share'], holdForNextSecs: { beforeUp: x.beforeUp, overdue: x.overdue }, ...(up ? { afterBarrierUp: up } : {}), ...(seen.countUnseen ? { countUnseen: seen.countUnseen } : {}), ...(skip.skippedStops ? { skippedStops: skip.skippedStops, _comment_skippedStops: `Timed as passing trains when they skip their last stop. ${skipLines.join('; ')}` } : {}) });
    await write('definition', H, DEF);
    const g = await run('check-groups', 'check-groups.js', [DEF, R, D, CX], { okExit: [0, 1] }), pct = +(g.text.match(/Before the barrier came down:.*\(([\d.]+)%\)/) || [0, 0])[1];
    if (pct < 99) throw new Stop(`the app puts only ${pct}% of closures in the group they were fitted in, 99% needed`, `read ${w('log/check-groups.log')}: which fact reads differently`);
    return `written; the app reads ${pct}% of closures as they were fitted; opposite ways share within ${x.opposite} s, waits ${JSON.stringify({ ...(up || {}), ...(seen.countUnseen || {}) })}`; });
  const def = readJ(DEF);

  // the places its trains start and end at that nobody has named yet, for the report
  const names = step('names', [bare(def.schedule), fulls[fulls.length - 1][0], code('tools/place-names-list.js'), fileHash(path.join(ROOT, 'config', 'place-names.json'))], [w('names.json')], async () => {
    await run('names', 'place-names-list.js', ['--tt', fulls[fulls.length - 1][1], '--crossings', id, '--corpus', opt.corpus, '--json', w('names.json')]); return `${unnamed(readJ(w('names.json'))).length} place names for Rich to agree`; }).catch(e => { say(`place names not listed (${e.message}): run tools/place-names-list.js before the report`); });

  // 5. inputs the replays read
  const tt = w('tt'), replayDays = [...faults, ...test], firstOwn = fulls[0][0], ttDays = [...new Set([...span(dayShift(faults[0], -HISTORY_DAYS), dayShift(faults[0], -1)), ...replayDays.flatMap(d => [dayShift(d, -1), d]), ...span(faults[0], test[test.length - 1])])].filter(d => d >= firstOwn).sort();
  const where = [bare(def.schedule), bare(def.td), fileHash(R)];
  await step('timetables', [where, ttDays, code('tools/replay/day-timetables.js')], ttDays.map(d => path.join(tt, `cif-${d}.json.gz`)), async () => {
    fs.rmSync(tt, { recursive: true, force: true }); fs.mkdirSync(tt); await run('timetables', 'replay/day-timetables.js', [id, tt, ...ttDays, '--arch', path.join(pack, 'schedule'), '--def', DEF], { heavy: 'prepare' });
    const pick = [faults.find(d => weekday(d) % 6), faults.find(d => weekday(d) === 6), faults.find(d => weekday(d) === 0)].filter(Boolean), r = await run('check-timetable', 'check-timetable.js', [DEF, ...pick.map(d => path.join(tt, `cif-${d}.json.gz`))], { okExit: [0, 1] });
    if (r.exit) throw new Stop(`booked trains the timetable reader throws away:\n${r.text.trim()}`, "put the points it names in the seed's schedule.between (a pair, or one each way), then run this again"); return `${ttDays.length} days; ${r.text.trim().split('\n')[0]}`; });
  const runs = w(`runs/${hash(where, bare(seed.engineFixes || []), code('tools/seed-runs.js'))}`); fs.mkdirSync(runs, { recursive: true }); c.state.runs = runs;
  const history = part => step(`history-${part.name}`, [runs, part.from, part.to], [w(`history/${part.name}`)], async () => {
    const O = w(`history/${part.name}`); fs.rmSync(O, { recursive: true, force: true }); await run(`history-${part.name}`, 'seed-runs.js', ['--crossing', id, '--from', part.first ? part.from : dayShift(part.from, -1), '--to', part.to, '--out', O, '--cif-dir', tt, '--cif', fulls[0][1], '--vstp-dir', path.join(full, 'vstp'), '--td-all-dir', path.join(cut, 'td-all'), '--sclass-dir', path.join(full, 'sclass'), '--td-dir', path.join(full, 'td'), '--def', DEF, '--routes', R], { heavy: 'replay' });
    for (const f of fs.readdirSync(O).filter(f => /^runs-/.test(f))) { const d = f.slice(5, 15); if (d >= part.from && d <= part.to) fs.copyFileSync(path.join(O, f), path.join(runs, f)); } return `run history ${part.from} to ${part.to}`; });
  const mid = test[Math.floor(test.length / 2)], histA = history({ name: 'faults', first: true, from: dayShift(faults[0], -HISTORY_DAYS), to: dayShift(test[0], -1) }), histB = Promise.allSettled([history({ name: 'test-1', from: test[0], to: dayShift(mid, -1) }), history({ name: 'test-2', from: mid, to: dayShift(test[test.length - 1], -1) })]);
  const boards = !!def.skippedStops || JSON.stringify(def.groups || {}).includes('"board":{"');
  const darwinFor = async (name, days) => { const have = days.filter(d => darwinDays.includes(d)); if (!boards || !have.length) return null; const out = w(`darwin-${name}.jsonl.gz`);
    await step(`darwin-${name}`, [have, fileHash(DEF), code('tools/replay/darwin-cut.js')], [out], async () => { await run(`darwin-${name}`, 'replay/darwin-cut.js', [path.join(pack, 'darwin'), `${dayShift(have[0], -1)}T21:00:00Z`, `${dayShift(have[have.length - 1], 1)}T01:00:00Z`, out, DEF]); return `${have.length} days of Darwin`; }); return out; };

  // 6. every replay of one version goes in its own folder: definition + routes + the server's code (its logic: what the test days judge) + the page's code
  const page = path.join(opt.main, 'shared'), logic = hash(bare(def), bits, bare(routes.directions), code('tools/replay/replay-day.js')), version = hash(logic, PAGE.map(f => fileHash(path.join(page, f)))), dir = w(`replays/${version}`); fs.mkdirSync(dir, { recursive: true });
  const judge = { dir, def, routes, logs: cut, pageDir: page, defFile: DEF, routesFile: R };
  const replay = async (d, darwin) => { const lacks = missingInputs(d, cut, tt, runs); if (lacks.length) throw new Stop(`${d} would be replayed without ${lacks.join(', ')}`, 'a replay says nothing about an input it was not given: bring it into the log copy (tools/pack/pack-sync.sh), then run this again');
    const out = path.join(dir, `${d}.json`), dump = path.join(dir, `${d}.page.jsonl.gz`); if (!(exists(out) && exists(dump))) { const t = path.join(dir, 'work', d); fs.rmSync(t, { recursive: true, force: true }); fs.mkdirSync(t, { recursive: true }); const t0 = Date.now();
      await run(`replay-${d}`, 'replay/replay-day.js', [id, d, path.join(t, `${d}.json`), '--logs', cut, '--tt', tt, '--page', page, '--def', DEF, '--routes', R, '--hist', runs, ...(darwin ? ['--darwin', darwin] : []), '--closures-dump', path.join(t, `${d}.page.jsonl.gz`), '--page-dump', NIGHT.join()], { heavy: 'replay' });
      for (const f of fs.readdirSync(t).filter(f => f !== `${d}.json`)) fs.renameSync(path.join(t, f), path.join(dir, f)); fs.renameSync(path.join(t, `${d}.json`), out); fs.rmdirSync(t); say(`${d} replayed (${Math.round((Date.now() - t0) / 1000)} s)`); }
    await J.scoreDays(judge, [d], 1); return d; };
  const figures = days => ({ ...J.figures({ ...judge, days }), blankNights: blankNights(dir, days) });
  const held = (fig, set) => { const r = J.hold(fig, set); for (const m of r) if (!m.ok) say(J.line(m)); const stop = r.filter(m => !m.ok && m.level === 'stop'); return { r, stop, look: r.filter(m => !m.ok && m.level !== 'stop') }; };

  // 7. the fault days, the busiest weekday first: a version broken on its first day isn't replayed on the other six
  await histA; const dFault = await darwinFor('faults', faults), order = [...faults].sort((a, b) => J.closuresOf(cut, seed.barrier.crossing, [b]).length - J.closuresOf(cut, seed.barrier.crossing, [a]).length);
  const back = c.state.returning = J.returning(cut, def, faults); c.save(); if (back.n) say(`trains it sees twice: ${back.aDay.toFixed(1)} a day, ${Math.round(100 * back.n / back.all)}% of its trains (${back.by.slice(0, 5).map(x => `${x.hc} ${x.n}`).join(', ')}); if the fault days stop on them, the engine rules for returning trains are what to try`);
  await step('faults', [version, faults, fileHash(T('launch/marks.json')), code('tools/launch/judge.js')], [], async () => {
    await pool(order, 3, async d => { await replay(d, dFault); const f = figures([d]);
      if (f.missed.length > 5 || f.never.length > 2 || f.reversedMin > 30) throw new Stop(`broken on its first days (${d}): ${f.missed.length} trains crossed without BARRIERS CLOSED, ${f.never.length} closures never shown, ${f.reversedMin.toFixed(0)} min opening before closing`, `look at ${dir}/${d}.json`); });
    await J.scoreDays(judge, faults); const fig = figures(faults), h = held(fig, 'faults'); writeJ(w('faults.json'), fig); if (h.stop.length) throw new Stop(`${h.stop.length} fault(s) on the fault days: ${h.stop.map(m => `${m.name}: ${typeof m.value === 'number' ? +m.value.toFixed(1) : m.value}`).join('; ')}`, [...h.stop.map(m => m.fix).filter(Boolean), 'find the cause on these days, fix it for every crossing like it, then run this again (crossing-launch, "When it stops")'].join('\n       else: '));
    return `no fault on ${faults.length} days: ${short(fig)}`; });
  if (opt.until === 'faults') return c;

  // 7b. lookAhead: the same page with it as without. The replays ask for 40 rows every second, which keeps the whole day worked out, so
  // they can't show it. The busiest weekday (one with Darwin's live forecasts, where the crossing uses them) and the Sunday
  const lookCode = code('tools/launch/look-check.js'), hasDarwin = d => !!dFault && darwinDays.includes(d), lookOut = d => path.join(dir, `${d}.look-${lookCode}.json`);
  const lookDays = [...new Set([order.find(d => weekday(d) && (!dFault || hasDarwin(d))) || order[0], faults.find(d => weekday(d) === 0) || order[order.length - 1]])];
  await step('look', [version, lookDays, lookDays.map(hasDarwin), lookCode, fileHash(T('launch/marks.json'))], [w('look.json')], async () => {
    await pool(lookDays, 2, async d => { if (!exists(lookOut(d))) await run(`look-${d}`, 'launch/look-check.js', [id, d, lookOut(d), '--logs', cut, '--tt', tt, '--page', page, '--def', DEF, '--routes', R, '--hist', runs, ...(hasDarwin(d) ? ['--darwin', dFault] : [])], { heavy: 'replay' }); });
    const fig = require('./launch/look-check').total(lookDays.map(d => readJ(lookOut(d)))), h = held(fig, 'look'); writeJ(w('look.json'), fig);
    if (h.stop.length) throw new Stop(`the page with lookAhead: ${h.stop.map(m => `${m.name}: ${+m.value.toFixed(1)}`).join('; ')}${fig.examples.length ? ` (first: ${fig.examples[0]})` : ''}`, [...h.stop.map(m => m.fix).filter(Boolean), `the differences are in ${w('look.json')}`].join('\n       else: '));
    return `the same page with lookAhead at all ${fig.looks} looks (${lookDays.join(', ')}), ${Math.round(fig.left)} or more trains left out on average${boards && !lookDays.some(hasDarwin) ? "; Darwin's live forecasts not in it: none logged on these days" : ''}`; });
  if (opt.until === 'look') return c;

  // 8. frozen, then the one look at the test days
  if (!opt['no-commit']) await freeze(c, [seedFile, R, H, DEF]);
  const last = c.state.looks[c.state.looks.length - 1]; if (last && last.logic !== logic && last.days.some(d => test.includes(d))) {
    throw new Stop(`this version is not the one the test days were looked at with (${last.at.slice(0, 10)}): they can't judge it fairly`, `run again with the days chosen afresh: node tools/launch.js fresh-days ${id}`); }
  if (!last || last.logic !== logic) { if (!opt['no-commit']) c.state.looks.push({ at: new Date().toISOString(), logic, days: test, commit: head() }); c.save(); say(`the ${test.length} test days are opened for version ${logic}`); }
  const hB = await histB; for (const x of hB) if (x.status === 'rejected') throw x.reason; const dTest = await darwinFor('test', test);
  await step('test', [version, test, fileHash(T('launch/marks.json')), code('tools/launch/judge.js')], [w('test.json')], async () => {
    await pool(test, 3, d => replay(d, dTest));
    await J.scoreDays(judge, test); const fig = figures(test), h = held(fig, 'test'); fig.gates = gates(c, { def, routes, dir, test, D, CX, cut }); writeJ(w('test.json'), { ...fig, marks: h.r });
    if (h.stop.length) throw new Stop(`the test days: ${h.stop.map(m => `${m.name}: ${typeof m.value === 'number' ? +m.value.toFixed(1) : m.value}`).join('; ')}`, 'the cause must come from other days (the fault days, or new ones); the fixed version is then tested on new days');
    return `${short(fig)}${h.look.length ? `; to look at: ${h.look.map(m => m.name).join('; ')}` : ''}`; });
  await names; const l = c.state.looks[c.state.looks.length - 1]; if (l && !l.result) l.result = c.state.steps.test.note; c.state.done = new Date().toISOString(); c.state.now = null; c.save(); say('READY for the report: node tools/launch.js report ' + id); return c;
}

// what a day's replay reads, that is not there. A replay runs on without its short-notice timetables and only lists fewer trains
// (28 Dec 2026: 3Z25 gone from Wallsend's page for an hour, found by comparing with a saved replay)
function missingInputs(d, logs, tt, runs, cancels = exists(CANCELS)) {
  const has = f => exists(f) || exists(f + '.gz'), p = dayShift(d, -1), out = [];
  for (const x of [d, p]) { if (!has(path.join(logs, 'td-all', `td-all-${x}.jsonl`))) out.push(`the berth log of ${x}`); if (!has(path.join(logs, 'vstp', `vstp-${x}.jsonl`))) out.push(`the short-notice timetables of ${x}`); if (!exists(path.join(tt, `cif-${x}.json.gz`))) out.push(`the timetable of ${x}`); }
  if (!has(path.join(logs, 'sclass', `barrier-${d}.jsonl`))) out.push(`the barrier of ${d}`); if (!exists(runs) || !fs.readdirSync(runs).some(f => f.startsWith('runs-') && f.slice(5, 15) < d)) out.push('run history before it');
  if (cancels) for (const x of cancelsMissing(logs, d)) out.push(`the cancellations of ${x}`);
  return out;
}
// tools/closure-sharing.js's chosen values, whatever level they sit at
function chosen(s) { const o = {}; (function walk(x, p) { if (x && typeof x === 'object') for (const k in x) { if (k === 'chosen' && x[k] != null) o[p] = typeof x[k] === 'object' ? x[k].x : x[k]; walk(x[k], p ? `${p}.${k}` : k); } })(s, ''); for (const k of ['opposite', 'beforeUp', 'overdue', 'same.share']) if (o[k] == null) throw new Stop(`closure sharing chose no value for ${k}`, 'read log/sharing.log'); return o; }
const unnamed = l => l.filter(x => x.how === 'tidied' || x.how === 'unknown');
const short = f => `down ${Math.round(f.down.all)}% and up ${Math.round(f.up.all)}% right in all seven windows, ${f.missed.length} trains missed, ${f.down.n} closures`;
// the page's code is tested as it is in --main: files there that are not what the live site has (30 Dec 2026: ~/rc-launch was three days old)
const PAGE = ['predict.js', 'closure-card.js', 'stream.js'];
function pageBehind(main) {
  const g = (...a) => execFileSync('git', ['-C', main, ...a], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  try { g('fetch', '-q', 'origin', 'main'); } catch (e) { /* offline: against the last known */ }
  return PAGE.filter(f => { try { return g('show', `origin/main:shared/${f}`) !== fs.readFileSync(path.join(main, 'shared', f), 'utf8'); } catch (e) { return true; } });
}
const PAGE_FIX = main => `git -C ${main} pull --ff-only (or --main with an up-to-date checkout of main)`;
const head = (root = ROOT) => execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD']).toString().trim();

// The national berth log is 40 MB a day, and a crossing needs 1 or 2 of its 100-odd areas: each day cut once to those, whole lines
// untouched, with the day's own first line kept (it says when the day's log begins). Replays read 0.3 MB instead.
async function cutLogs(c, areas, days) {
  const to = path.join(c.cut, 'td-all'), key = path.join(to, 'areas.json'); if (fs.existsSync(to) && fs.lstatSync(to).isSymbolicLink()) fs.unlinkSync(to); fs.mkdirSync(to, { recursive: true });
  if (exists(key) && JSON.stringify(readJ(key)) !== JSON.stringify(areas)) for (const f of fs.readdirSync(to)) fs.unlinkSync(path.join(to, f));
  fs.writeFileSync(key, JSON.stringify(areas)); let n = 0;
  const cut = `set -o pipefail; gzip -dc "$1" | { IFS= read -r l; printf '%s\\n' "$l"; LC_ALL=C grep -E "$2" || [ $? = 1 ]; } | gzip -1 > "$3.tmp" && mv "$3.tmp" "$3"`;
  const todo = days.map(d => [path.join(c.pack, 'td-all', `td-all-${d}.jsonl.gz`), path.join(to, `td-all-${d}.jsonl.gz`)]).filter(([src, out]) => fs.existsSync(src) && !exists(out));
  await pool(todo, 2, async ([src, out]) => { const x = await new Promise(r => spawn('bash', ['-c', cut, 'cut', src, `"area_id":"(${areas.join('|')})"`, out], { stdio: ['ignore', 'ignore', 'inherit'] }).on('exit', r)); if (x) throw new Stop(`the national log ${path.basename(src)} could not be cut (exit ${x})`, 'is the file whole?'); n++; });
  if (n) c.say(`${n} days of the national log cut to ${areas.join(' ')}`);
}
// overnight the page always lists the first trains of the morning: every replayed day looked at every 10 minutes from midnight to 6. The outage
// message is not a blank page, but a night with nothing else to look at doesn't pass (gate 13, crossing-launch scripts/overnight-check.js).
function blankNights(dir, days) {
  const out = []; for (const d of days) { let seen = 0; for (const t of NIGHT) { const f = path.join(dir, `${d}.page-${t.replace(/:/g, '')}.json`); if (!fs.existsSync(f)) { out.push(`${d} ${t.slice(0, 5)} not looked at`); continue; }
    const s = readJ(f).stream || {}; if (s.unavailable) continue; seen++; if (!((s.upcomingClosures || []).length + ((s.berthFirst || {}).forecast || []).length)) out.push(`${d} ${t.slice(0, 5)}`); } if (!seen) out.push(`${d}: only the outage message all night`); } return out;
}
// the older launch checks, beside Yapton's figures: shown in the report, no longer a stop (the fourth in a row was accepted)
function gates(c, { def, routes, dir, test, D, CX, cut }) { const r = require('./replay/score').score({ id: c.id, days: test, arm: dir, armName: 'new', logs: cut, def, routes, D: readJ(D), CX: readJ(CX), reference: readJ(T('replay/launch-reference.json')) }); fs.writeFileSync(c.w('details.md'), r.text); return r.gates.map(g => ({ name: g.name, bar: g.bar, result: g.result, met: g.verdict === 'PASS' })); }

async function freeze(c, files, root = ROOT) {
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim(), branch = git('rev-parse', '--abbrev-ref', 'HEAD'); if (['main', 'backend-v2', 'HEAD'].includes(branch)) throw new Stop(`this checkout is on ${branch}`, 'launch from a branch of its own: git switch -c claude/launch-<name>');
  const rel = files.map(f => path.relative(git('rev-parse', '--show-toplevel'), fs.realpathSync(f))), other = git('status', '--porcelain', '--untracked-files=no').split('\n').filter(Boolean).map(l => l.slice(3)).filter(f => !rel.includes(f) && !/config\/crossings\//.test(f));
  if (other.length) throw new Stop(`uncommitted changes, so what is tested would not be what goes live: ${other.join(', ')}`, 'commit them, then run this again');
  const top = git('rev-parse', '--show-toplevel'), g2 = (...a) => execFileSync('git', ['-C', top, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim(); g2('add', '--', ...rel); if (g2('diff', '--cached', '--name-only', '--', ...rel)) { g2('commit', '-q', '-m', `${c.seed.facts.name}: written by tools/launch.js, frozen before its test days`, '--', ...rel); c.say(`committed ${head(root)}: what the test days will judge`); }
}

// ---- the batch's one report ----
function report(ids, opt) {
  const L = [], C = ids.map(id => context(id, opt)), ok = C.filter(c => c.state.steps.test && c.state.steps.test.ok && exists(c.w('test.json'))), p = v => `${Math.round(v)}%`;
  if (ok.length) { L.push('| | Closures tested | Barrier down right all the way in | Barrier up right all the way in | Trains missed |', '|---|---|---|---|---|');
    for (const c of ok) { const f = readJ(c.w('test.json')); L.push(`| ${readJ(CFG(`${c.id}.seed.json`)).facts.name} | ${f.down.n} | ${p(f.down.all)} | ${p(f.up.all)} | ${f.missed.length}${f.missedNoRecord.length ? ` (${f.missedNoRecord.length} more have no barrier closure on record)` : ''} |`); }
    L.push('| Yapton, live (2,638 closures, 20 Nov-2 Dec 2026) | | 30% | 63% | |', '');
    for (const c of ok) { const f = readJ(c.w('test.json')), look = f.marks.filter(m => !m.ok), W = J.K; L.push(`**${readJ(CFG(`${c.id}.seed.json`)).facts.name}**`, '', `| When the page is checked | ${W.map(k => (k ? (k < 60 ? `${k} s before` : `${k / 60} min before`) : 'As it happens')).join(' | ')} |`, `|---|${W.map(() => '---|').join('')}`, `| Barrier down | ${W.map(k => p(f.down.at[k])).join(' | ')} |`, `| Barrier up | ${W.map(k => p(f.up.at[k])).join(' | ')} |`, `| Who shares a closure | ${W.map(k => p(f.sharing[k])).join(' | ')} |`, '');
      for (const m of look) L.push(`- To weigh: ${m.name}: ${typeof m.value === 'number' ? +m.value.toFixed(1) : m.value}${m.eg ? ` (${m.eg.join('; ')})` : ''}`); for (const g of f.gates.filter(g => !g.met)) L.push(`- Beside Yapton at its launch: ${g.name}: ${g.result}`); L.push(''); } }
  const N = new Map(); for (const c of ok) if (exists(c.w('names.json'))) for (const x of unnamed(readJ(c.w('names.json')))) N.set(x.tip, x);
  if (N.size) L.push('**Place names nobody has agreed yet** (propose one for each: crossing-launch, "Place names")', '', '| Trains | Code | Shows as | Station nearby |', '|---|---|---|---|', ...[...N.values()].sort((a, b) => b.n - a.n).map(x => `| ${x.n} | ${x.tip} | ${x.name} | ${x.near || '-'} |`), '');
  for (const c of C.filter(c => !ok.includes(c))) L.push(`**${c.id}: not ready.** ${c.state.stopped ? `Stopped at ${c.state.stopped.step}: ${c.state.stopped.why}` : `At ${c.state.now || 'the start'}.`}`, '');
  return L.join('\n');
}
function status(opt, ids) {
  const all = ids.length ? ids : fs.existsSync(opt.work) ? fs.readdirSync(opt.work).filter(d => exists(path.join(opt.work, d, 'launch.json'))) : []; if (!all.length) console.log('no launch has been started');
  for (const id of all) { const s = context(id, opt).state, mins = Object.values(s.steps).reduce((n, x) => n + x.secs, 0) / 60; console.log(`${id}: ${s.done ? 'READY' : s.stopped ? `STOPPED at ${s.stopped.step}` : s.now ? `at ${s.now}` : 'not started'}; ${Object.keys(s.steps).length} steps done, ${Math.round(mins)} min of work${s.stopped ? `\n  why: ${s.stopped.why}\n  do:  ${s.stopped.fix || ''}` : ''}`); }
}

module.exports = { pageBehind, PAGE_FIX, missingInputs, chooseDays, chosen, blankNights, bare, code, codeFiles, hash, report, Stop, cutLogs, pool, turns, jobsNow, context, freeze, status, dayShift, checkDays, ROOT };
if (require.main === module) (async () => {
  const pos = [], opt = {}, flags = ['no-commit', 'page-as-is']; for (let a = process.argv.slice(2), i = 0; i < a.length; i++) { if (a[i].startsWith('--')) { const k = a[i].slice(2); opt[k] = flags.includes(k) ? true : a[++i]; } else pos.push(a[i]); }
  Object.assign(opt, { logs: opt.logs || path.join(HOME, 'rc-data/pack'), main: opt.main || path.join(HOME, 'rc-launch'), work: opt.work || path.join(HOME, 'rc-data/launch'), holidays: opt.holidays || path.join(HOME, 'rc-data/logic-tool/ref/bank-holidays.json'), corpus: opt.corpus || path.join(HOME, 'rail-map-refdata/corpus-latest.json.gz') });
  if (!pos.length) { console.error('usage: node tools/launch.js <id> [<id>...] | status [<id>...] | release <id>... | report <id>... | fresh-days <id>   (see the top of the file)'); process.exit(2); }
  if (opt.jobs !== undefined) { if (!(+opt.jobs >= 1 && +opt.jobs <= 3)) { console.error('--jobs: 1, 2 or 3'); process.exit(2); } }
  turn = turns(() => jobsNow(opt.work, +(opt.jobs || 3)));
  if (pos[0] === 'status') return status(opt, pos.slice(1));
  if (pos[0] === 'report') return console.log(report(pos.slice(1), opt));
  if (pos[0] === 'fresh-days') { for (const id of pos.slice(1)) { const c = context(id, opt); c.state.days = null; c.state.done = null; c.save(); c.say('its days will be chosen again, only from days after the last ones looked at'); } return; }
  if (!fs.existsSync(path.join(ROOT, 'node_modules')) && !process.env.NODE_PATH) { console.error(`this checkout has no node_modules: cd ${ROOT} && npm ci`); process.exit(2); }
  for (const [k, f] of [['--logs', opt.logs], ['--main', path.join(opt.main, 'shared', 'predict.js')], ['--holidays', opt.holidays], ['--corpus', opt.corpus]]) if (!fs.existsSync(f)) { console.error(`${k}: ${f} is not there`); process.exit(2); }
  const going = pos[0] === 'release' ? [[`release-${pos.slice(1).join('+')}`, () => require('./launch/release').release(pos.slice(1), opt, module.exports)]] : pos.map(id => [id, () => launch(id, opt)]);
  const r = await Promise.all(going.map(([id, go]) => go().then(() => true, e => { const c = context(id, opt); c.state.stopped = { step: e.step || c.state.now, why: e.message, fix: e.fix, at: new Date().toISOString() }; c.save(); c.say(`STOP at ${c.state.stopped.step}: ${e.message}${e.fix ? `\n  do: ${e.fix}` : ''}${e instanceof Stop ? '' : '\n' + e.stack}`); return false; })));
  process.exitCode = r.every(Boolean) ? 0 : 1;
})();
