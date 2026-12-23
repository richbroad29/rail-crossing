#!/usr/bin/env node
'use strict';
/**
 * Gate 13: overnight the page always lists the first trains of the morning. It never says "no more closures" with nothing listed.
 *
 * Why (22-23 Dec 2026): the list ended with the last train of the night and stayed empty until the timetable refresh just after 04:00 (Yapton
 * 01:46-04:02, Portslade up to 189 minutes a night). The scores can't see it, because no closure is near. The shared code now lists the next
 * day's trains up to 10:00 at every berth-first crossing (backend-v2 af82c4c), so a new crossing has the fix by itself. What can still leave it
 * blank is its own timetable: a morning whose first train is later than that (a quiet line, a Sunday). This looks.
 *
 * Before launch (Stage 8): replays each night to 06:01 UTC through the shipped code and looks at the page every 10 minutes from 00:00. On the
 * Mac, ~3-5 min a night, up to 3 replays at once counting any other session's. Give a weekday, a Saturday and a Sunday, plus any holiday there is.
 *   node overnight-check.js <id> --backend <backend-v2 checkout>/backend --days 2026-11-27,2026-11-28,2026-11-29 --logs ~/rc-data/pack
 *        --tt <the replay check's --out>/tt --page <main checkout>/shared --out <dir> [--def FILE] [--hist DIR] [--darwin FILE]
 * The morning after (Stage 11): the server's own record of the page, a snapshot every 15 min (tools/page-record.js writes the file).
 *   node overnight-check.js <id> --record stream-<date>.jsonl[,...]
 *
 * PASS: something listed (a closure or an "Expected around" train) every time. STOP (exit 1): the moments with nothing are named. A moment
 * with the outage message is not blank, but it isn't counted as a pass either: with none left to look at, the answer is STOP.
 */
const fs = require('fs'), path = require('path'), { spawn, execFileSync } = require('child_process');
const pos = [], opt = {};
for (let a = process.argv.slice(2), i = 0; i < a.length; i++) { if (a[i].startsWith('--')) opt[a[i].slice(2)] = a[++i]; else pos.push(a[i]); }
const id = pos[0], usage = why => { console.error(why + '\nusage: see the top of ' + path.basename(__filename)); process.exit(2); };
if (!id) usage('which crossing?');

// what one look at the page found
const look = (at, closures, forecast, unavailable) => ({ at, out: !!unavailable, n: (closures || []).length + (forecast || []).length,
  first: [...(closures || []).map(c => c.predictedStart || c.start), ...(forecast || []).map(f => f.expectedClose)].filter(Boolean).sort()[0] || null });
const hm = s => String(s).slice(11, 16);
function verdict(name, looks) {
  const seen = looks.filter(l => !l.out), blank = seen.filter(l => !l.n), ok = seen.length > 0 && !blank.length;
  const thin = seen.length ? seen.reduce((a, b) => (b.n < a.n ? b : a)) : null;
  console.log(`${ok ? 'PASS' : 'STOP'}  ${id} ${name}: nothing listed at ${blank.length} of ${seen.length} looks` + (looks.length > seen.length ? `, outage message at ${looks.length - seen.length}` : '')
    + (blank.length ? `: ${blank.map(l => hm(l.at)).join(' ')} UTC` : thin ? `; the fewest was ${thin.n} at ${hm(thin.at)}, the next at ${hm(thin.first)}` : ''));
  return ok;
}
const finish = oks => { if (oks.every(Boolean)) return;
  console.log('A blank night means no train is booked before the hour the shared code lists up to (NEXT_DAY_BEFORE_MINS in backend/src/schedule-parser.js), or the backend is older than af82c4c.'
    + '\nTake it to Rich. A later hour is for every crossing: replay it at each live one, and count what it adds to each recompute.'); process.exitCode = 1; };

if (opt.record) {
  const by = {};
  for (const f of opt.record.split(',')) for (const l of fs.readFileSync(f, 'utf8').split('\n')) { if (!l) continue; const o = JSON.parse(l); if (o.ev !== 'snapshot') continue;
    (by[o.rx.slice(0, 10)] = by[o.rx.slice(0, 10)] || []).push(look(o.rx, o.data.closures || o.data.upcomingClosures, o.data.forecast || (o.data.berthFirst || {}).forecast, o.data.unavailable)); }
  if (!Object.keys(by).length) usage('no snapshots in ' + opt.record);
  finish(Object.keys(by).sort().map(d => verdict(`${d} (server's record, all day so far)`, by[d])));
} else {
  for (const k of ['backend', 'days', 'logs', 'tt', 'page', 'out']) if (!opt[k]) usage('--' + k + ' is needed');
  const times = []; for (let m = 0; m <= 360; m += 10) times.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`);
  const running = () => execFileSync('ps', ['-axo', 'args=']).toString().split('\n').filter(l => /^(\S*\/)?node\s.*(replay-day|pld-replay|bfab6h)\.js/.test(l.trim())).length;
  const free = () => { try { return +execFileSync('memory_pressure').toString().match(/free percentage: (\d+)%/)[1]; } catch (_) { return 100; } };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  fs.mkdirSync(opt.out, { recursive: true });
  const night = async d => { const base = path.join(opt.out, d), log = fs.openSync(base + '.log', 'w');
    for (const f of fs.readdirSync(opt.out)) if (f.startsWith(d + '.page-')) fs.unlinkSync(path.join(opt.out, f));   // an earlier run's looks must not count for this one
    const a = [path.join(opt.backend, 'tools/replay/replay-day.js'), id, d, base + '.json', '--logs', opt.logs, '--tt', opt.tt, '--page', opt.page, '--stop', '06:01:00', '--page-dump', times.join(',')];
    for (const k of ['def', 'hist', 'darwin']) if (opt[k]) a.push('--' + k, opt[k]);
    const code = await new Promise(r => spawn(process.execPath, a, { stdio: ['ignore', log, log] }).on('exit', r)); fs.closeSync(log);
    const looks = times.map(t => `${base}.page-${t.replace(/:/g, '')}.json`).filter(f => fs.existsSync(f)).map(f => { const o = JSON.parse(fs.readFileSync(f, 'utf8')), s = o.stream || {};
      return look(o.at, s.upcomingClosures, (s.berthFirst || {}).forecast, s.unavailable); });
    if (code !== 0 || looks.length !== times.length) { console.log(`STOP  ${id} ${d}: the replay didn't finish (exit ${code}, ${looks.length} of ${times.length} looks), see ${base}.log`); return false; }
    return verdict(d, looks); };
  (async () => { const all = [];
    for (const d of opt.days.split(',')) { while (running() >= 3 || free() < 20) await sleep(5000); all.push(night(d)); await sleep(8000); }   // 8 s: seen by the count, and its memory taken
    finish(await Promise.all(all)); })();
}
