#!/usr/bin/env node
'use strict';
/**
 * Decodes the barrier logs of past days again from the raw signalling-state (S-Class) logs, with today's
 * config/sclass.json, through the server's own decoder (src/sclass-decoder.js). The server decodes a barrier only from
 * the day its byte:bits are in the config; a new crossing's raw messages were banked long before that (crossing-launch
 * Stage 2). Output has the server's own format and file names, so every tool that reads barrier-<date> reads it.
 *
 * usage: node tools/decode-barriers.js <from> <to> --in <dir with sclass-<date>.jsonl[.gz]> --out <dir> [--only <area>:<code>]
 *   --only  one crossing (X7:WAL): several times quicker, and all a launch needs
 *   Each day starts from the state the day before ended in; the first day's first message per byte only sets the state.
 *   Against the server's own record the only differences are its restarts: it forgets the state there and misses the next
 *   change; this keeps it (Yapton, 16-17 Dec 2026). Where raised goes off and lowered comes on in ONE message the lowering
 *   itself was not heard (a restart in the middle of it): both are marked recovered, and counted, as their time is late.
 *   A day with no raw log is reported, and the state is forgotten there (a change across a gap has no true time).
 *   Never writes into --in, and refuses to replace a file.
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib'), readline = require('readline');
const { SClassDecoder } = require('../src/sclass-decoder');

const shift = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const fileOf = (dir, d) => [`sclass-${d}.jsonl.gz`, `sclass-${d}.jsonl`].map(f => path.join(dir, f)).find(f => fs.existsSync(f)) || null;

async function applyDay(decoder, areas, file, onEvent) {
  let input = fs.createReadStream(file); if (file.endsWith('.gz')) input = input.pipe(zlib.createGunzip());
  for await (const l of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!areas.some(a => l.includes(`"area":"${a}"`))) continue;
    let o; try { o = JSON.parse(l); } catch (e) { continue; }
    for (const ev of decoder.apply(o.area, o.msgType, o.address, o.data, { ts: o.ts, feedTime: o.feedTime })) if (onEvent) onEvent(ev);
  }
}

async function decode({ from, to, inDir, outDir, config }) {
  if (path.resolve(inDir) === path.resolve(outDir)) throw new Error('--out must not be --in');
  const areas = Object.keys(config.areas).filter(a => Object.keys(config.areas[a].crossings || {}).length);
  const fresh = () => new SClassDecoder({ areas: Object.fromEntries(areas.map(a => [a, config.areas[a]])) });
  fs.mkdirSync(outDir, { recursive: true });
  let decoder = fresh(); const report = [];
  const before = fileOf(inDir, shift(from, -1)); if (before) await applyDay(decoder, areas, before, null);
  for (let d = from; d <= to; d = shift(d, 1)) {
    const f = fileOf(inDir, d); if (!f) { report.push({ day: d, missing: true }); decoder = fresh(); continue; }
    const out = path.join(outDir, `barrier-${d}.jsonl.gz`); if (fs.existsSync(out)) throw new Error(`${out} exists: move it first`);
    const rows = [], n = {};
    await applyDay(decoder, areas, f, ev => { rows.push(ev); if (ev.phase === 'LOWER_START') n[ev.crossing] = (n[ev.crossing] || 0) + 1; });
    let unheard = 0;
    rows.forEach((ev, i) => { const p = rows[i - 1]; if (p && ev.phase === 'CLOSED' && p.phase === 'LOWER_START' && p.crossing === ev.crossing && p.ts === ev.ts) { p.recovered = ev.recovered = true; unheard++; } });
    fs.writeFileSync(out + '.tmp', zlib.gzipSync(rows.map(r => JSON.stringify(r) + '\n').join(''))); fs.renameSync(out + '.tmp', out);
    report.push({ day: d, closures: n, ...(unheard ? { unheard } : {}) });
  }
  return report;
}

module.exports = { decode };
if (require.main === module) {
  const a = process.argv.slice(2), opt = n => { const i = a.indexOf('--' + n); return i < 0 ? null : a[i + 1]; }, day = /^\d{4}-\d\d-\d\d$/;
  if (!day.test(a[0]) || !day.test(a[1]) || !opt('in') || !opt('out')) { console.error('usage: node tools/decode-barriers.js <from> <to> --in <dir> --out <dir>'); process.exit(2); }
  let config = require('../config/sclass.json'); const only = opt('only');
  if (only) { const [ar, c] = only.split(':'), x = (config.areas[ar] || {}).crossings || {}; if (!x[c]) { console.error(`${only} is not in config/sclass.json`); process.exit(2); } config = { areas: { [ar]: { ...config.areas[ar], crossings: { [c]: x[c] } } } }; }
  decode({ from: a[0], to: a[1], inDir: opt('in'), outDir: opt('out'), config })
    .then(r => { for (const x of r) console.log(x.day, x.missing ? 'NO RAW LOG' : JSON.stringify(x.closures), x.unheard ? `lowering not heard: ${x.unheard}` : ''); }, e => { console.error(e.message); process.exit(1); });
}
