#!/usr/bin/env node
'use strict';
/**
 * Booked trains a crossing's timetable reader throws away (src/schedule-parser.js analyseRoute): they have timing points on
 * both sides of it, but pass more than once in one timetable entry and not between exactly the definition's pair
 * (schedule.interpolation). The engine then holds that their timetable goes elsewhere and lists them only as they cross:
 * Wallsend, 23 Dec 2026, four closures a day by the rail-cleaning trains 3S93 and 3S94. Each line names the points they do
 * use: put them in the seed's schedule.between (one pair, or one each way), unless the train really goes another way round.
 *
 * usage: node tools/check-timetable.js <definition.json> <day timetable cif-YYYY-MM-DD.json.gz> [...]
 *        a weekday, a Saturday and a Sunday (tools/replay/day-timetables.js writes them). Exit 1 if any train is thrown away.
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const { analyseRoute } = require('../src/schedule-parser');

// { kept, twice, lost: Map('3S93 PVNSYAW>BEXHILL BEXHILL>PVNSYAW' -> times) } over the schedules running on `day` (YYYY-MM-DD).
function readDay(lines, day, schedule, out = { kept: 0, twice: 0, lost: new Map() }) {
  const wd = (new Date(day).getUTCDay() + 6) % 7;
  for (const l of lines) {
    if (!l) continue;
    const s = JSON.parse(l).JsonScheduleV1, seg = s && s.schedule_segment;
    if (!seg || !seg.schedule_location || s.schedule_start_date > day || s.schedule_end_date < day || (s.schedule_days_runs || '')[wd] !== '1') continue;
    const r = analyseRoute(seg.schedule_location, schedule);
    if (r && r.traverses) { out.kept++; if (r.multi) out.twice++; }
    else if (r && r.ambiguous) { const k = `${seg.signalling_id} ${r.transitions.map(t => `${t.from}>${t.to}`).join(' ')}`; out.lost.set(k, (out.lost.get(k) || 0) + 1); }
  }
  return out;
}
module.exports = { readDay };

if (require.main === module) {
  const [def, ...files] = process.argv.slice(2);
  if (!def || !files.length) { console.error('usage: node tools/check-timetable.js <definition.json> <cif-YYYY-MM-DD.json.gz> [...]'); process.exit(2); }
  const schedule = JSON.parse(fs.readFileSync(def, 'utf8')).schedule; let out;
  for (const f of files) {
    const day = (path.basename(f).match(/\d{4}-\d{2}-\d{2}/) || [])[0], raw = fs.readFileSync(f);
    if (!day) { console.error(`${f}: no day in its name`); process.exit(2); }
    out = readDay((f.endsWith('.gz') ? zlib.gunzipSync(raw) : raw).toString('utf8').split('\n'), day, schedule, out);
  }
  console.log(`${out.kept} booked trains read (${out.twice} of them passing twice), ${[...out.lost.values()].reduce((a, b) => a + b, 0)} thrown away${out.lost.size ? ':' : ''}`);
  for (const [k, n] of [...out.lost].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${k}`);
  process.exitCode = out.lost.size ? 1 : 0;
}
