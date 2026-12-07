'use strict';
// Seed a crossing's run records (Yapton ticket 26, part 4) from the logs, for a crossing with no run log yet (a launch),
// or for a replay that must give the engine the history production would have had.
//
// The berth-first engine itself is replayed over the berth logs, day after day as one process would run, each day's
// timetable loaded at 04:02 as the server loads it (src/timetable-publish.js: the CIF, the next day's early trains, VSTP
// laid over it and re-published 15 s after each message, the step 1 facts), and every run it ends is written as the
// server writes it (src/run-log.js) into <out>/runs-<London date>.jsonl. No closure is timed for the records: what they
// hold is the tracker's (berths, labels, the crossing) and the link's (linked, taken off by step 1).
//
// usage: node tools/seed-runs.js --crossing <id> --from <YYYY-MM-DD> --to <YYYY-MM-DD> --out <dir>
//          --cif-dir <dir>      a timetable per day, cif-<day>.json(.gz) (the day's full with its updates; see ticket 10)
//          [--cif <file>]       for a day with none in --cif-dir; its runs are written linkKnown: false (left out of the
//                               type share: the day was linked against another day's timetable)
//          [--vstp-dir <dir>]   vstp-<day>.jsonl(.gz) (the server's data/logs/vstp)
//          [--td-all-dir <dir>] [--sclass-dir <dir>] [--td-dir <dir>]   the berth logs (tools/lib/td-sources.js)
//          [--def <file>] [--routes <file>]   default config/crossings/<id>.json (or .draft.json) and <id>.routes.json
const fs = require('fs');
const path = require('path');

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
for (const k of ['crossing', 'from', 'to', 'out', 'cif-dir']) if (!args[k]) { console.error(`--${k} is required`); process.exit(2); }

// The engine reads the clock; run it on the logs' time.
const RealDate = Date; let NOW = RealDate.parse(`${args.from}T00:00:00Z`);
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
fs.appendFile = (f, d, o, cb) => { const c = typeof o === 'function' ? o : cb; if (c) c(null); };   // the listener's own logs: off
const quiet = fn => { const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; console.error = e; } };
const quietA = async fn => { const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {}; try { return await fn(); } finally { console.warn = w; console.log = l; console.error = e; } };

const ROOT = path.join(__dirname, '..');
const cfgDir = path.join(ROOT, 'config', 'crossings');
const id = args.crossing;
const defFile = args.def || [path.join(cfgDir, `${id}.json`), path.join(cfgDir, `${id}.draft.json`)].find(f => fs.existsSync(f));
const def = JSON.parse(fs.readFileSync(defFile, 'utf8'));
const routes = JSON.parse(fs.readFileSync(args.routes || path.join(cfgDir, `${id}.routes.json`), 'utf8'));
{ const lg = require('../src/logger'); for (const k of Object.keys(lg)) if (typeof lg[k] === 'function') lg[k] = () => {}; }
const td = quiet(() => require('../src/td-listener'));
td._setCrossingAreasForTest(routes.areas);
{ const T = require('../src/berth-first/timing'); T.prototype._markDirty = function () {}; }
const { BerthFirstEngine } = require('../src/berth-first/engine');
const { parseScheduleFile } = require('../src/schedule-parser');
const { berthFirstTimetables } = require('../src/timetable-publish');
const { VstpStore, readVstpLogs } = require('../src/vstp');
const runLog = require('../src/run-log');
const { catalogue, datesBetween } = require('./lib/td-sources');
const { dayFrames } = require('./lib/replay-feed');
const { parseLondonWallClock, shiftDateStamp } = require('../src/time-utils');

const TICK_MS = 5000, HEARTBEAT_MS = 30e3, LOAD_AT = '04:02:00', VSTP_SETTLE_MS = 15e3;
const midnight = d => parseLondonWallClock(`${d}T00:00:00`).getTime();
const cifFor = d => { for (const f of [`cif-${d}.json.gz`, `cif-${d}.json`]) { const p = path.join(args['cif-dir'], f); if (fs.existsSync(p)) return { file: p, own: true }; }
  return args.cif ? { file: args.cif, own: false } : null; };

(async () => {
  fs.mkdirSync(args.out, { recursive: true });
  const cat = catalogue({ tdAllDir: args['td-all-dir'], sclassDir: args['sclass-dir'], tdDir: args['td-dir'] });
  const vstp = new VstpStore();
  // The day's VSTP log lines, { rx, msg }, in the order they came.
  const vstpMsgs = d => {
    if (!args['vstp-dir']) return [];
    const out = [];
    for (const f of [`vstp-${d}.jsonl.gz`, `vstp-${d}.jsonl`]) {
      const p = path.join(args['vstp-dir'], f);
      if (!fs.existsSync(p)) continue;
      const text = f.endsWith('.gz') ? require('zlib').gunzipSync(fs.readFileSync(p)).toString('utf8') : fs.readFileSync(p, 'utf8');
      for (const l of text.split('\n')) { if (!l) continue; try { const r = JSON.parse(l); if (r.msg && r.rx) out.push({ ms: RealDate.parse(r.rx), msg: r.msg }); } catch (e) { /* half line */ } }
    }
    return out.sort((a, b) => a.ms - b.ms);
  };
  const eng = quiet(() => new BerthFirstEngine(id, JSON.parse(JSON.stringify(def)), routes));
  quiet(() => eng.restoreFromLog([]));
  let ownTimetable = true, written = 0, notOwn = 0;
  eng.runLog = rec => { const r = ownTimetable ? rec : { ...rec, linkKnown: false }; if (!ownTimetable) notOwn++; runLog.append(args.out, r, new RealDate(NOW)); written++; };
  td.on('berth', ev => quiet(() => eng.recordTdEvent(ev)));
  td.on('heartbeat', hb => quiet(() => eng.recordTdHeartbeat(hb)));
  let base = null, republishAt = null;
  const publish = () => { const bf = quiet(() => berthFirstTimetables(base, vstp.list(), { [id]: def })); quiet(() => eng.updateScheduleTrains(bf.byCrossing[id].trains, bf.byCrossing[id].days)); };
  // VSTP of the days before the first (a VSTP is sent up to a few days ahead)
  if (args['vstp-dir']) for (const m of readVstpLogs(args['vstp-dir'], midnight(args.from) - 1, 3)) vstp.add(m);
  const days = datesBetween(args.from, args.to);
  for (const d of days) {
    const t0 = RealDate.now();
    const c = cifFor(d);
    if (!c) { console.error(`${d}: no timetable (--cif-dir has none, no --cif): skipped`); continue; }
    NOW = parseLondonWallClock(`${d}T04:00:00`).getTime();
    const parsed = await quietA(() => parseScheduleFile(c.file, { [id]: def }));
    const loadAt = parseLondonWallClock(`${d}T${LOAD_AT}`).getTime();
    const { frames, used } = await dayFrames(cat, d, routes.areas);
    const vm = vstpMsgs(d);
    const start = midnight(d), end = midnight(shiftDateStamp(d, 1));
    let fi = 0, vi = 0, nextHb = start + 15e3, loaded = false;
    for (let t = start; t < end; t += TICK_MS) {
      while (fi < frames.length && frames[fi].ms <= t) { NOW = frames[fi].ms; quiet(() => td._processMessageForTest(frames[fi].body)); fi++; }
      while (vi < vm.length && vm[vi].ms <= t) { if (vstp.add(vm[vi].msg) && base && republishAt == null) republishAt = vm[vi].ms + VSTP_SETTLE_MS; vi++; }
      while (nextHb <= t) { NOW = nextHb; for (const a of routes.areas) quiet(() => eng.recordTdHeartbeat({ area: a, ts: new RealDate(nextHb).toISOString(), event: 'CT' })); nextHb += HEARTBEAT_MS; }
      NOW = t;
      if (!loaded && t >= loadAt) { loaded = true; base = parsed; ownTimetable = c.own; vstp.prune(d); publish(); republishAt = null; }
      if (republishAt != null && t >= republishAt) { republishAt = null; publish(); }
      if (!base) { base = parsed; ownTimetable = c.own; publish(); }   // the first day: its own timetable from the start
      quiet(() => eng._recompute());
    }
    console.log(`${d}: ${frames.length} frames (${Object.entries(used).map(([a, s]) => `${a} ${s || 'none'}`).join(', ')}), timetable ${path.basename(c.file)}${c.own ? '' : ' (not its own)'}, ` +
      `${written} run(s) written so far (${notOwn} linkKnown false), ${((RealDate.now() - t0) / 1000).toFixed(0)} s`);
  }
  NOW = midnight(shiftDateStamp(args.to, 1));
  eng.flushRuns(NOW, true);
  console.log(`done: ${written} run record(s) in ${args.out}`);
})().catch(e => { console.error(e); process.exit(1); });
