'use strict';
/**
 * The Mac has 8 GB, and every session shares it: at most 3 replays at once, whoever started them (a fourth makes all of them
 * wait on the disk), and none started with under 30% of the memory free (20% let the
 * Mac run out on 28 Dec 2026, with 28% showing). Reading a crossing's routes, data or timetables counts
 * towards the same 3, one of those at a time. A job waits for its place, and the gate stays shut until
 * that job shows in the process list, so two waiting jobs never take the same place.
 *   const { place } = require('./slots'); const started = await place('replay'); spawn(...); await started();
 */
const fs = require('fs'), path = require('path'), os = require('os'), { execFileSync } = require('child_process');
const KINDS = { replay: { job: /^(\S*\/)?node\s.*\b(replay-day|pld-replay|bfab6h|again|ab|seed-runs|look-check)\.js/, most: 3, free: 30 }, prepare: { job: /^(\S*\/)?node\s.*\b(learn-routes|logic-data|day-timetables|daytt)\.js/, most: 1, free: 30 },
  server: { job: /^(\S*\/)?node\s.*\bserver-run\.js/, most: 1, free: 30 } };   // the release check: the real server, run on the Mac
const MOST = 3;
const lockOf = kind => (process.env.REPLAY_LOCK || path.join(os.homedir(), 'rc-data', '.replay-place.lock')) + (kind === 'replay' ? '' : `-${kind}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const run = (c, a) => { try { return execFileSync(c, a, { stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch (e) { return ''; } };
const running = kind => run('ps', ['-axo', 'args=']).split('\n').filter(l => KINDS[kind].job.test(l.trim())).length;
function freePct() { const m = run('memory_pressure', []).match(/free percentage: (\d+)%/); return m ? +m[1] : Math.round(100 * os.freemem() / os.totalmem()); }
// a heavy job on a nearly flat Mac loses its work, and everyone else's: under 25% and unplugged, wait for the charger
const LOW = 25, flat = t => { const m = t.match(/(\d+)%/); return /Battery Power/.test(t) && m && +m[1] < LOW ? +m[1] : null; };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function take(LOCK) {
  try { fs.mkdirSync(LOCK); fs.writeFileSync(path.join(LOCK, 'pid'), String(process.pid)); return true; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const f = path.join(LOCK, 'pid'); let pid = 0; try { pid = +fs.readFileSync(f, 'utf8'); } catch (e) { /* being written */ }
  if ((pid && !alive(pid)) || (!pid && Date.now() - (fs.statSync(LOCK, { throwIfNoEntry: false }) || { mtimeMs: Date.now() }).mtimeMs > 60e3)) free(LOCK);   // its owner has gone
  return false;
}
const free = LOCK => fs.rmSync(LOCK, { recursive: true, force: true });
async function place(kind = 'replay', { onWait } = {}) {
  const { most, free: need } = KINDS[kind], LOCK = lockOf(kind); let told = ''; const tell = why => { const w = why.replace(/\d+/g, ''); if (onWait && told !== w) { told = w; onWait(why); } };
  while (!take(LOCK)) { tell('others are in the queue'); await sleep(1000); }
  try { for (;;) { const own = running(kind), n = Object.keys(KINDS).reduce((t, k) => t + running(k), 0), full = own >= most || n >= MOST, f = full ? 0 : freePct(), low = flat(run('pmset', ['-g', 'batt'])); if (!full && low == null && f >= need) break; tell(low != null ? `the Mac is on battery at ${low}%: it goes on when the charger is in` : full ? `${n} heavy jobs are running on this machine` : `only ${f}% of the memory is free`); await sleep(low != null ? 30e3 : 3000); } } catch (e) { free(LOCK); throw e; }
  const before = running(kind);   // the gate opens once the job is seen, or after 20 s if it ended at once
  return async () => { for (let i = 0; i < 20 && running(kind) <= before; i++) await sleep(1000); free(LOCK); };
}
module.exports = { place, running, freePct, flat, KINDS, MOST };
