#!/usr/bin/env node
'use strict';
/**
 * The server's record of what a crossing's page was told (live-crossings ticket 03; src/push.js PageRecorder), turned back
 * into the two files the Mac recorder wrote for Yapton's launch (~/rc-data/yapton/live/record.mjs), so the audit scripts
 * (crossing-audit; ~/rc-data/yapton/audit-day1/score-live.js) read either:
 *   stream-<UTC date>.jsonl  { rx, ev, data }   every snapshot and change the page was sent, rx = when the server sent it
 *   state-<UTC date>.jsonl   { rx, state, nextClose, nextOpen, why }   the API's state, on every change
 * One difference from the Mac recorder: no "connected"/"dropped" lines (the server needs no connection to itself), and its
 * own snapshots come every 15 min, not 60 s (each change applies exactly as on the page, so none is needed in between).
 *
 * usage: node tools/page-record.js --crossing yapton --out DIR <daily log files: data/logs/<date>.jsonl[.gz] ...>
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');

// lines: the daily log's lines (strings). Returns { stream: { date: [line] }, state: { date: [line] } }.
function convert(lines, crossing) {
  const out = { stream: {}, state: {} };
  for (const l of lines) {
    if (!l || l.indexOf('"cat":"page"') < 0) continue;
    let o;
    try { o = JSON.parse(l); } catch (_) { continue; }
    if (o.cat !== 'page' || o.crossing !== crossing || !o.ts) continue;
    const day = o.ts.slice(0, 10);
    if (o.ev === 'state') (out.state[day] = out.state[day] || []).push(JSON.stringify({ rx: o.ts, ...o.data }));
    else if (o.ev === 'snapshot' || o.ev === 'change') (out.stream[day] = out.stream[day] || []).push(JSON.stringify({ rx: o.ts, ev: o.ev, data: o.data }));
  }
  return out;
}

function readLines(f) {
  const buf = fs.readFileSync(f);
  return (f.endsWith('.gz') ? zlib.gunzipSync(buf) : buf).toString('utf8').split('\n');
}

if (require.main === module) {
  const a = process.argv.slice(2), files = [];
  let crossing = null, outDir = null;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--crossing') crossing = a[++i];
    else if (a[i] === '--out') outDir = a[++i];
    else files.push(a[i]);
  }
  if (!crossing || !outDir || !files.length) {
    console.error('usage: node tools/page-record.js --crossing <id> --out DIR <daily log files ...>');
    process.exit(2);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const all = { stream: {}, state: {} };
  for (const f of files.sort()) {
    const r = convert(readLines(f), crossing);
    for (const k of ['stream', 'state']) for (const [d, ls] of Object.entries(r[k])) (all[k][d] = all[k][d] || []).push(...ls);
  }
  for (const k of ['stream', 'state']) {
    for (const [d, ls] of Object.entries(all[k])) {
      const f = path.join(outDir, `${k}-${d}.jsonl`);
      fs.writeFileSync(f, ls.join('\n') + '\n');
      console.log(`${f}: ${ls.length} lines`);
    }
  }
}

module.exports = { convert };
