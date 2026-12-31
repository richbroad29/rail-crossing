#!/usr/bin/env node
'use strict';
/**
 * Darwin input for a replay (tools/replay/replay-day.js --darwin): every message the Darwin logger wrote ({rx, d}) that
 * names a train which, at any time in the window, has a location at one of the crossing's board stations (the
 * stations its groups block times boards from), or at one whose cancelled stops it reads (skippedStops). Messages about other trains can't touch those stations' rows (a
 * message's every train is kept with it), so the logger's table, fed these at their receive times, answers for these
 * stations exactly as the real one did. Lines in receive order. From ~/rc-data/yapton/t25/mkdarwin.js (ticket 25).
 * usage: node tools/replay/darwin-cut.js <darwin logs dir> <fromISO> <toISO> <out.jsonl.gz> <definition.json>...
 *   darwin logs dir: the logger's hourly files (the server's data/logs/darwin, or the Mac's copy ~/rc-data/pack/darwin)
 */
const fs = require('fs'), zlib = require('zlib'), path = require('path');
const { logFiles, readLines } = require(path.join(__dirname, '..', '..', 'src', 'darwin-table'));
const [dir, from, to, out, ...defs] = process.argv.slice(2);
if (!dir || !from || !to || !out || !defs.length) { console.error('usage: node tools/replay/darwin-cut.js <darwin logs dir> <fromISO> <toISO> <out.jsonl.gz> <definition.json>...'); process.exit(2); }
const st = new Set();
const walk = x => { if (!x || typeof x !== 'object') return; for (const [k, v] of Object.entries(x)) { if (k === 'board' && v && typeof v === 'object' && !Array.isArray(v)) Object.keys(v).forEach(t => st.add(t)); else walk(v); } };
// and the stations whose cancelled stops the engine reads (definition skippedStops; engine.js cancelledStations)
const skipStations = def => { const s = def.schedule || {}, own = s.tiploc_station; return (def.skippedStops || []).flatMap(d => [typeof own === 'object' && own ? own[d] : own, ...((s.tiplocsBefore || {})[d] || [])]).filter(Boolean); };
for (const f of defs) { const def = JSON.parse(fs.readFileSync(f, 'utf8')); walk(def.groups); skipStations(def).forEach(t => st.add(t)); }
if (!st.size) { console.error('no board stations in the definitions\' groups blocks, and no skippedStops: nothing to cut'); process.exit(1); }
const tplRe = new RegExp(`"tpl":"(${[...st].join('|')})"`), ridRe = /"rid":"(\d+)"/g;
(async () => {
  const files = logFiles(dir, Date.parse(from), Date.parse(to)), rids = new Set();
  for (const f of files) await readLines(f, l => { if (!tplRe.test(l)) return; for (const m of l.matchAll(ridRe)) rids.add(m[1]); });
  const z = zlib.createGzip(), w = fs.createWriteStream(out); z.pipe(w);
  let n = 0, all = 0, lastRx = '';
  const t0 = Date.parse(from), t1 = Date.parse(to);
  for (const f of files) await readLines(f, l => { all++; let keep = false; for (const m of l.matchAll(ridRe)) if (rids.has(m[1])) { keep = true; break; } if (!keep) return;
    const j = JSON.parse(l), rx = Date.parse(j.rx); if (rx < t0 || rx >= t1) return; if (j.rx < lastRx) process.stderr.write(`out of order ${j.rx} < ${lastRx}\n`); lastRx = j.rx;
    z.write(JSON.stringify({ rx: j.rx, d: j.d }) + '\n'); n++; });
  z.end(); await new Promise(r => w.on('finish', r));
  console.log(`stations ${[...st].sort().join(' ')}; ${files.length} files; ${rids.size} trains; ${n} of ${all} messages -> ${out}`);
})();
