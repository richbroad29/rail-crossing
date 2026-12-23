#!/usr/bin/env node
'use strict';
/**
 * Day timetables for a replay (tools/replay/replay-day.js --tt): each day's timetable as the server's 04:00 load would
 * have had it, cut to the trains near one crossing. Day D = the newest weekly full on or before D + every daily update
 * whose header date is before D, in sequence order (Create adds a schedule version, Delete removes it; key
 * uid|start|stp); the parser decides each day's STP winners itself, as the server does. Kept: every schedule version
 * (any STP, cancellations too) of a train with any version visiting a place the crossing's trains pass in the
 * PLACE_MINS (20) min before it, from the side they come from (a pass over the full, written once to places.json),
 * plus the timing points either side. From ~/rc-data/pack/derive/daytt.js (ticket 26 / replay-speed part 3), the
 * crossing read from its definition.
 * usage: node tools/replay/day-timetables.js <crossing> <outDir> <YYYY-MM-DD>... --arch DIR [--def FILE]
 *   --arch  the timetable archive: cif-full-<date>-<seq>.json.gz + cif-update-<date>-<seq>.json.gz (the server's
 *           data/schedule/archive, or the Mac's copy ~/rc-data/pack/schedule)
 *   -> <outDir>/cif-<day>.json.gz, <outDir>/places.json, <outDir>/daytt.log (update sequences missing are listed)
 */
const fs = require('fs'), zlib = require('zlib'), path = require('path'), readline = require('readline');
const ROOT = path.join(__dirname, '..', '..');
const { analyseRoute, cifTimeToMins } = require(path.join(ROOT, 'src', 'schedule-parser'));
const argv = process.argv.slice(2), opt = {}, pos = [];
for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i]; else pos.push(argv[i]); }
const [id, outDir, ...days] = pos;
if (!id || !outDir || !days.length || !opt.arch) { console.error('usage: node tools/replay/day-timetables.js <crossing> <outDir> <YYYY-MM-DD>... --arch DIR [--def FILE]'); process.exit(2); }
const ARCH = opt.arch;
const cfg = f => path.join(ROOT, 'config', 'crossings', f);
const def = JSON.parse(fs.readFileSync(opt.def || (fs.existsSync(cfg(`${id}.json`)) ? cfg(`${id}.json`) : cfg(`${id}.draft.json`)), 'utf8'));
const SLOTS = Object.keys(def.directions).filter(k => !k.startsWith('_'));
const FULLS = fs.readdirSync(ARCH).map(f => f.match(/^cif-full-(\d{4}-\d{2}-\d{2})-(\d+)\.json\.gz$/)).filter(Boolean).map(m => ({ f: m[0], date: m[1], seq: +m[2] })).sort((a, b) => a.seq - b.seq);
const fullFor = d => FULLS.filter(x => x.date <= d).pop();
let FULL = null, FULLSEQ0 = null;
fs.mkdirSync(outDir, { recursive: true });
const lines = f => readline.createInterface({ input: fs.createReadStream(f).pipe(zlib.createGunzip()), crlfDelay: Infinity });
const locsOf = s => ((s.schedule_segment || {}).schedule_location || []).map(l => ({ tiploc_code: l.tiploc_code, departure: l.departure, pass: l.pass, arrival: l.arrival }));

async function placesPass() {
  const pf = path.join(outDir, 'places.json');
  if (fs.existsSync(pf)) return JSON.parse(fs.readFileSync(pf, 'utf8'));
  const stations = [...new Set(Object.values(def.schedule.tiplocsBefore).flat())];
  const places = Object.fromEntries(SLOTS.map(d => [d, new Set(stations)]));
  for await (const l of lines(FULL)) {
    if (!l.startsWith('{"JsonScheduleV1"') || !stations.some(t => l.includes(`"${t}"`))) continue;
    const s = JSON.parse(l).JsonScheduleV1;
    const locs = locsOf(s); if (locs.length < 2) continue;
    const r = analyseRoute(locs, def.schedule);
    if (!r.traverses) continue;
    for (const leg of r.legs) {
      // times along the schedule, unwrapped across midnight as analyseSides does
      let prev = null, off = 0;
      for (const loc of locs) {
        const raw = cifTimeToMins(loc.departure || loc.pass || loc.arrival); if (raw === null) continue;
        if (prev !== null && raw + off < prev - 720) off += 1440;
        const t = raw + off; prev = t;
        if (t <= leg.from.time && t >= leg.from.time - Number(process.env.PLACE_MINS || 20)) places[leg.direction].add(loc.tiploc_code);
      }
    }
  }
  const out = { ...Object.fromEntries(SLOTS.map(d => [d, [...places[d]].sort()])), from: path.basename(FULL), rule: `TIPLOCs ${id}-crossing schedules visit in the PLACE_MINS (20) min before the crossing, from the side they come from, + the timing points either side` };
  fs.writeFileSync(pf, JSON.stringify(out, null, 1));
  return out;
}

const runFor = async (full, days) => {
  FULL = path.join(ARCH, full.f); FULLSEQ0 = full.seq;
  const P = await placesPass();
  const all = new Set(SLOTS.flatMap(d => P[d]));
  const re = new RegExp(`"tiploc_code":"(${[...all].join('|')})"`);
  const updates = fs.readdirSync(ARCH).map(f => f.match(/^cif-update-(\d{4}-\d{2}-\d{2})-(\d+)\.json\.gz$/)).filter(Boolean)
    .map(m => ({ f: m[0], date: m[1], seq: +m[2] })).filter(u => u.seq > FULLSEQ0).sort((a, b) => a.seq - b.seq);
  // One pass over the full and every update: the record store after each update, kept only for UIDs touching PLACES.
  const store = new Map();   // uid|start|stp -> raw line
  const touch = new Set();   // UIDs with any version visiting a place
  const keyOf = s => `${s.CIF_train_uid}|${String(s.schedule_start_date).slice(0, 10)}|${s.CIF_stp_indicator}`;
  let header = null;
  const take = async (f) => {
    let n = 0;
    for await (const l of lines(path.join(ARCH, f))) {
      if (l.includes('JsonTimetableV1')) { if (!header) header = l; continue; }
      if (!l.startsWith('{"JsonScheduleV1"')) continue;
      const s = JSON.parse(l).JsonScheduleV1;
      if (!touch.has(s.CIF_train_uid)) continue;   // `touch` is complete before the first update is taken; only these are written
      const k = keyOf(s);
      if (s.transaction_type === 'Delete') { if (store.delete(k)) n++; continue; }
      store.set(k, l); n++;
    }
    return n;
  };
  // The full is large: two passes, keeping every version (cancellations too) of the UIDs touching places. Updates may
  // add a touching version to a UID the full had only elsewhere: those UIDs are found by a first look at the updates.
  const uidOf = l => (l.match(/"CIF_train_uid":"([^"]+)"/) || [])[1];
  for (const u of updates) for await (const l of lines(path.join(ARCH, u.f))) if (l.startsWith('{"JsonScheduleV1"') && re.test(l)) touch.add(uidOf(l));
  for await (const l of lines(FULL)) if (l.startsWith('{"JsonScheduleV1"') && re.test(l)) touch.add(uidOf(l));
  for await (const l of lines(FULL)) {
    if (l.includes('JsonTimetableV1')) { header = l; continue; }
    if (!l.startsWith('{"JsonScheduleV1"') || !touch.has(uidOf(l))) continue;
    store.set(keyOf(JSON.parse(l).JsonScheduleV1), l);
  }
  const log = [];
  const writeDay = d => {
    let n = 0; const z = zlib.createGzip(), f = fs.createWriteStream(path.join(outDir, `cif-${d}.json.gz`)); z.pipe(f);
    z.write(header + '\n');
    for (const [k, l] of store) if (touch.has(k.split('|')[0])) { z.write(l + '\n'); n++; }
    z.end();
    log.push(`${d}: ${n} records`);
    return new Promise(r => f.on('finish', r));
  };
  const pending = days.slice().sort();
  for (const u of updates) {
    while (pending.length && pending[0] < u.date) await writeDay(pending.shift());
    if (!pending.length) break;                    // the last day asked for is written
    const n = await take(u.f); log.push(`applied ${u.f} (${n})`);
  }
  while (pending.length) await writeDay(pending.shift());
  const missing = []; for (let q = FULLSEQ0 + 1; updates.length && q <= updates[updates.length - 1].seq; q++) if (!updates.some(u => u.seq === q)) missing.push(q);
  fs.appendFileSync(path.join(outDir, 'daytt.log'), `full ${full.f} for ${days.join(',')}\n` + log.join('\n') + `\nupdate sequences missing after this full: ${missing.join(',') || 'none'}\n`);
  console.log(`full ${full.f}: ${days.length} days; missing updates ${missing.join(',') || 'none'}`);
};
(async () => {
  const groups = new Map(); for (const d of days) { const f = fullFor(d); if (!f) { console.log(`${d}: no full on or before it`); continue; } if (!groups.has(f.f)) groups.set(f.f, { full: f, days: [] }); groups.get(f.f).days.push(d); }
  for (const { full, days: ds } of groups.values()) await runFor(full, ds);
})();
