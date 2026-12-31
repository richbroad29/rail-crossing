'use strict';
/**
 * The checks for a batch of tested crossings, before Rich's "go" (crossing-launch; run by: node tools/launch.js release <id>...).
 * Nothing leaves the Mac. Each is done once per batch, kept, and done again only if what it checked has changed:
 *   others    the live crossings are not touched. No shared code or settings changed = nothing to check. Otherwise each live
 *             crossing's page is replayed on two days (a weekday, a Sunday) by the version now live and by this one: every
 *             change the page was sent must be the same, byte for byte (Rich, 23 Dec 2026: launching one crossing never changes another).
 *             Done again only when the server's code or that crossing's own files change: a commit of tests or tools repeats nothing
 *   server    this commit's real server, run for 30 minutes over a recorded half hour with real closures at every crossing (tools/server-run.js)
 *   history   each new crossing's run history up to the newest whole day, ready for the server (tools/launch/merge-runs.js puts it there)
 */
const { barrierClosures } = require('../server-run/lib');
const fs = require('fs'), path = require('path'), zlib = require('zlib'), { execFileSync, spawn } = require('child_process');
const SHARED = ['backend/src', 'backend/data', 'backend/config'], OWN = /config\/crossings\/|config\/(place-names|sclass)\.json$/;   // a new crossing's own files, its barrier's address, and names on the page
// always from the top of the repository: asked from backend/, git takes 'backend/src' for backend/backend/src, finds nothing and says so as "no change"
const topOf = root => execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
const git = (root, ...a) => execFileSync('git', ['-C', topOf(root), ...a], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 }).toString();
const fileText = f => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return ''; } };
const sharedChanges = (root, from = 'origin/backend-v2') => git(root, 'diff', '--name-only', from, 'HEAD', '--', ...SHARED).split('\n').filter(f => f && !OWN.test(f));
const liveIds = (root, from = 'origin/backend-v2') => git(root, 'ls-tree', '--name-only', from, 'backend/config/crossings/').split('\n').map(f => path.basename(f)).filter(f => /^[\w-]+\.json$/.test(f)).map(f => f.slice(0, -5));
// the live crossings' own files must be what is live, whatever else the branch did
const touched = (root, ids, from = 'origin/backend-v2') => !ids.length ? [] : git(root, 'diff', '--name-only', from, 'HEAD', '--', ...ids.flatMap(id => [`backend/config/crossings/${id}.json`, `backend/config/crossings/${id}.routes.json`])).split('\n').filter(Boolean);
// what a crossing's page is made from at one commit: the shared code and settings, and that crossing's own files
const madeFrom = (root, rev, id) => git(root, 'ls-tree', '-r', rev, '--', ...SHARED).split('\n').filter(l => { const f = l.split('\t')[1]; return f && (!OWN.test(f) || [`${id}.json`, `${id}.routes.json`].includes(path.basename(f))); }).join('\n');
function same(a, b) {   // two page recordings: null when the same, else where they part
  const [x, y] = [a, b].map(f => zlib.gunzipSync(fs.readFileSync(f)).toString('utf8').split('\n')); if (x.length < 100) return `only ${x.length} lines recorded: the replay said nothing`;
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return `line ${i + 1} of ${x.length}: ${String(x[i]).slice(0, 120)} | ${String(y[i]).slice(0, 120)}`; return null;
}

// When to start the server's run, so that every crossing with a barrier has real closures in it to hold its page to: at a quiet crossing
// (Newhaven Town, one or two an hour) a fixed half hour can have none. The most for the crossing with fewest (2 is enough), then the most of all, then the earliest.
// The first closure heard is not counted (server-run/lib.js), nor what starts in the first 3 minutes or ends in the last 2.
function busyFrom(lines, codes, day, minutes) {
  const at = hm => { const u = Date.parse(`${day}T${hm}:00Z`), h = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(u); return h === hm ? u : u - 36e5; };   // that London time
  let best = null; for (let m = 7 * 60; m <= 20 * 60; m += 5) { const from = `${String(m / 60 | 0).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, s = at(from), e = s + minutes * 6e4;
    const n = codes.map(c => barrierClosures(lines, c, s).filter(x => x.down >= s + 18e4 && x.up <= e - 12e4).length), least = Math.min(2, ...n), sum = n.reduce((a, b) => a + b, 0);
    if (!best || least > best.least || (least === best.least && sum > best.sum)) best = { from, least, sum, n }; }
  return best;
}

async function release(ids, opt, L) {
  const { context, Stop, dayShift, checkDays, pool, hash, codeFiles, code, ROOT } = L, top = git(ROOT, 'rev-parse', '--show-toplevel').trim(), head = git(ROOT, 'rev-parse', '--short', 'HEAD').trim(), pack = opt.logs;
  const c = context(`release-${ids.join('+')}`, opt), { w, step, say } = c;
  for (const id of ids) { const s = context(id, opt).state; if (!s.done) throw new Stop(`${id} is not ready`, `node tools/launch.js ${id}`); }
  const dirty = git(ROOT, 'status', '--porcelain', '--untracked-files=no').trim(); if (dirty) throw new Stop(`uncommitted changes: ${dirty.split('\n').join(', ')}`, 'commit them: what is checked must be what goes live');
  try { git(ROOT, 'fetch', '-q', 'origin', 'backend-v2'); } catch (e) { say('origin could not be reached: checked against the last known backend-v2'); }
  const behind = +git(ROOT, 'rev-list', '--count', 'HEAD..origin/backend-v2'); if (behind) throw new Stop(`backend-v2 has ${behind} commit(s) this branch does not`, 'merge origin/backend-v2 into it, run the tests, then run this again');
  const old = L.pageBehind(opt.main); if (old.length && !opt['page-as-is']) throw new Stop(`the page's code in ${opt.main} is not the live site's: ${old.join(', ')}`, L.PAGE_FIX(opt.main));
  const all = fs.readdirSync(path.join(pack, 'manifest')).map(f => (f.match(/^(\d{4}-\d\d-\d\d)\.json$/) || [])[1]).filter(Boolean).sort(), whole = checkDays(pack, all, false).ok, newest = whole[whole.length - 1], wd = d => new Date(d + 'T12:00:00Z').getUTCDay();
  const fulls = fs.readdirSync(path.join(pack, 'schedule')).map(f => f.match(/^cif-full-(\d{4}-\d\d-\d\d)-\d+\.json\.gz$/)).filter(Boolean).map(m => [m[1], path.join(pack, 'schedule', m[0])]).sort(), fullFor = d => fulls.filter(x => x[0] <= d).pop()[1];
  const live = liveIds(ROOT).filter(id => !ids.includes(id)); if (!live.length) throw new Stop('no live crossing found on origin/backend-v2', 'there are some: this check is looking in the wrong place');
  const shared = sharedChanges(ROOT), edited = touched(ROOT, live);
  if (edited.length) throw new Stop(`a live crossing's own files differ from what is live: ${edited.join(', ')}`, 'that is a change at a live crossing, not a launch: take it out, or to Rich');

  const others = shared.length ? step('others', [shared, live.map(id => [id, madeFrom(ROOT, 'origin/backend-v2', id), madeFrom(ROOT, 'HEAD', id)])], [], async () => {
    const A = w('live/backend'), days = [[...whole].reverse().find(d => wd(d) % 6), [...whole].reverse().find(d => wd(d) === 0)].filter(Boolean); fs.rmSync(w('live'), { recursive: true, force: true }); fs.mkdirSync(w('live'), { recursive: true });
    execFileSync('bash', ['-c', `set -o pipefail; git -C "$1" archive origin/backend-v2 backend/src backend/config backend/data backend/package.json | tar -x -C "$2"`, 'x', top, w('live')]); fs.cpSync(path.join(ROOT, 'tools'), path.join(A, 'tools'), { recursive: true });   // the live code, replayed by the same tools
    const jobs = [], page = path.join(opt.main, 'shared');
    for (const id of live) { const def = path.join(ROOT, 'config/crossings', `${id}.json`), routes = path.join(ROOT, 'config/crossings', `${id}.routes.json`), tt = w(`tt/${id}`), R = JSON.parse(fs.readFileSync(routes)); fs.mkdirSync(tt, { recursive: true });
      const need = days.flatMap(d => [dayShift(d, -1), d]).filter(d => !fs.existsSync(path.join(tt, `cif-${d}.json.gz`))); if (need.length) await c.run(`tt-${id}`, 'replay/day-timetables.js', [id, tt, ...need, '--arch', path.join(pack, 'schedule'), '--def', def], { heavy: 'prepare' });
      const cx = { pack, cut: w(`cut/${id}`), say: () => {} }; fs.mkdirSync(path.join(cx.cut, 'sclass'), { recursive: true }); for (const x of ['vstp', 'cancellations', 'KNOWN-FAULTS.json']) try { fs.symlinkSync(path.join(pack, x), path.join(cx.cut, x)); } catch (e) { /* there already */ }
      for (const d of days.flatMap(d => [dayShift(d, -1), d])) for (const f of [`barrier-${d}.jsonl.gz`]) try { fs.symlinkSync(path.join(pack, 'sclass', f), path.join(cx.cut, 'sclass', f)); } catch (e) { /* there already */ }
      await L.cutLogs(cx, [...new Set([JSON.parse(fs.readFileSync(def)).td.area, ...(R.areas || [])])], days.flatMap(d => [dayShift(d, -1), d])); // the live boards and the trains' own past runs, when the Mac has them: the same for both
      const text = fs.readFileSync(def, 'utf8'), dw = path.join(pack, 'darwin'), hist = fs.existsSync(path.join(pack, 'runs')) ? path.join(pack, 'runs') : null;
      for (const d of days) { let darwin = null; if (/"board":\s*\{\s*"/.test(text) && fs.existsSync(dw) && fs.readdirSync(dw).some(f => f.includes(d))) { darwin = w(`darwin-${id}-${d}.jsonl.gz`); if (!fs.existsSync(darwin)) await c.run(`darwin-${id}-${d}`, 'replay/darwin-cut.js', [dw, `${dayShift(d, -1)}T21:00:00Z`, `${dayShift(d, 1)}T01:00:00Z`, darwin, def]); }
        for (const [arm, root] of [['live', A], ['new', ROOT]]) jobs.push({ id, d, arm, root, tt, logs: cx.cut, page, more: [...(JSON.parse(text).liveBarrier ? [] : ['--page-only']), ...(darwin ? ['--darwin', darwin] : []), ...(hist ? ['--hist', hist] : [])] }); } }
    const tool = code('tools/replay/replay-day.js'), pageCode = ['predict.js', 'closure-card.js', 'stream.js'].map(f => fileText(path.join(page, f)));
    await pool(jobs, 3, async j => { const O = w(`others/${j.id}/${j.arm}`), kept = path.join(O, `${j.d}.key`), key = hash([madeFrom(ROOT, j.arm === 'live' ? 'origin/backend-v2' : 'HEAD', j.id), tool, j.more, pageCode]); fs.mkdirSync(O, { recursive: true }); if (fileText(kept) === key) return;   // replayed already, by this very version
      await c.run(`others-${j.id}-${j.d}-${j.arm}`, 'replay/replay-day.js', [j.id, j.d, path.join(O, `${j.d}.json`), '--logs', j.logs, '--tt', j.tt, '--page', j.page, '--closures-dump', path.join(O, `${j.d}.page.jsonl.gz`), ...j.more], { heavy: 'replay', root: j.root }); fs.writeFileSync(kept, key); });
    const bad = live.flatMap(id => days.map(d => [id, d, same(w(`others/${id}/live/${d}.page.jsonl.gz`), w(`others/${id}/new/${d}.page.jsonl.gz`))])).filter(x => x[2]); if (bad.length) throw new Stop(`this version changes a live crossing's page: ${bad.map(x => `${x[0]} ${x[1]}, ${x[2]}`).join('; ')}`, 'switch the change on by name in the new crossing (engineFixes), never for all');
    return `${live.join(', ')}: every page the same on ${days.join(' and ')}, live and new version (shared code changed: ${shared.length} files)`; }) : Promise.resolve(say(`others: no shared code or setting changed, so ${live.join(', ')} cannot`));

  const day = [...whole].reverse().find(d => wd(d) % 6);
  const server = step('server', [head, day, code('tools/server-run.js')], [w('server.json')], async () => { const minutes = opt.minutes || '30', logs = w('logs');
    // the recorded logs, with every crossing's barrier read for that day: the server's own record has only the crossings that were live then
    fs.rmSync(logs, { recursive: true, force: true }); fs.mkdirSync(path.join(logs, 'sclass'), { recursive: true }); for (const f of fs.readdirSync(pack)) if (f !== 'sclass') fs.symlinkSync(path.join(pack, f), path.join(logs, f));
    for (const f of fs.readdirSync(path.join(pack, 'sclass')).filter(f => f.includes(day) && !f.startsWith('barrier-'))) fs.symlinkSync(path.join(pack, 'sclass', f), path.join(logs, 'sclass', f));
    await c.run('server-barriers', 'decode-barriers.js', [day, day, '--in', path.join(pack, 'sclass'), '--out', path.join(logs, 'sclass')]);
    const cfg = path.join(ROOT, 'config/crossings'), codes = fs.readdirSync(cfg).filter(f => /^[\w-]+\.json$/.test(f)).map(f => (JSON.parse(fs.readFileSync(path.join(cfg, f))).liveBarrier || {}).crossing).filter(Boolean);
    const bf = path.join(logs, 'sclass', `barrier-${day}.jsonl`), lines = (fs.existsSync(`${bf}.gz`) ? zlib.gunzipSync(fs.readFileSync(`${bf}.gz`)).toString() : fs.readFileSync(bf, 'utf8')).split('\n').filter(Boolean), pick = busyFrom(lines, codes, day, +minutes);
    say(`server: ${day} from ${pick.from}, real closures to hold the pages to: ${codes.map((x, i) => `${x} ${pick.n[i]}`).join(', ')}`); if (!pick.least) throw new Stop(`no ${minutes} minutes of ${day} has a real closure at every crossing`, 'run it for longer: --minutes 60');
    await c.run('server', 'server-run.js', ['--day', day, '--from', pick.from, '--minutes', minutes, '--logs', logs, '--tt', fullFor(day), '--corpus', opt.corpus, '--out', w('server.json')], { heavy: 'server' }); return `the real server ran ${minutes} minutes of ${day} from ${pick.from} with every crossing on: PASS`; });

  const history = pool(ids, 1, id => { const x = context(id, opt), days = x.state.days, from = dayShift(days.test[days.test.length - 1], 0), O = x.w('server-runs'), tt = x.w('tt'), def = path.join(ROOT, 'config/crossings', `${id}.json`);
    return step(`history-${id}`, [from, newest, hash(fs.readFileSync(def, 'utf8')), code('tools/seed-runs.js')], [O], async () => { const span = []; for (let d = dayShift(from, -1); d <= newest; d = dayShift(d, 1)) span.push(d); const need = span.filter(d => !fs.existsSync(path.join(tt, `cif-${d}.json.gz`)));
      if (need.length) await x.run('timetables-release', 'replay/day-timetables.js', [id, tt, ...need, '--arch', path.join(pack, 'schedule'), '--def', def], { heavy: 'prepare' });
      await L.cutLogs(x, x.state.areas, span); const R = x.w('history/release'); fs.rmSync(R, { recursive: true, force: true }); fs.rmSync(O, { recursive: true, force: true }); fs.mkdirSync(O);
      await x.run('history-release', 'seed-runs.js', ['--crossing', id, '--from', span[0], '--to', newest, '--out', R, '--cif-dir', tt, '--vstp-dir', path.join(pack, 'vstp'), '--td-all-dir', path.join(x.cut, 'td-all'), '--sclass-dir', path.join(x.full, 'sclass'), '--td-dir', path.join(pack, 'td')], { heavy: 'replay' });
      for (const [dir, ok] of [[x.state.runs, d => d < from], [R, d => d >= from && d <= newest]]) for (const f of fs.readdirSync(dir).filter(f => /^runs-\d{4}/.test(f) && ok(f.slice(5, 15)))) fs.copyFileSync(path.join(dir, f), path.join(O, f)); return `${fs.readdirSync(O).length} days of run history to ${newest}, in ${O}`; }); });
  const r = await Promise.allSettled([others, server, history]), bad = r.find(x => x.status === 'rejected'); if (bad) throw bad.reason;
  c.state.done = new Date().toISOString(); c.state.commit = head; c.save(); say(`READY for "go": ${ids.join(', ')} at ${head}`);
}
module.exports = { release, sharedChanges, liveIds, touched, madeFrom, same, busyFrom, OWN };
