#!/usr/bin/env node
'use strict';
// The places a group of crossings' timetable trains start and end at that are NOT stations, and the name each shows
// (src/place-names.js). Stations and a station's other entries get their National Rail names automatically; the rest
// read as CORPUS's description tidied, and some read cryptically ("Horsham Up T.C."). Run at a launch (skill Stage 10,
// once per group of crossings released together): every place nobody has reviewed is listed under REVIEW, with the
// station of its location family as a hint; Rich approves a name for each (config/place-names.json `names`) or keeps
// it as it reads (`kept`). Reviewed places never come back, so each launch shows only the places new to it.
// usage: node tools/place-names-list.js --tt <weekly full timetable .json.gz> --crossings id[,id...]
//          [--corpus FILE (default data/corpus/corpus-latest.json.gz)] [--json FILE]
// A train belongs to a crossing when its route has a timing point on each side of it (the definition's
// schedule.tiplocsBefore: one list per direction). Every schedule in the file counts, whatever days it runs
// (cancellations excepted): the list is about names, not one day's trains.
const fs = require('fs'), path = require('path'), zlib = require('zlib'), readline = require('readline');
const { buildPlaceNames } = require('../src/place-names');

const ROOT = path.join(__dirname, '..');
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));

// The two sides of a crossing: sets of TIPLOCs, from its definition.
function sidesOf(def) {
  const before = (def.schedule && def.schedule.tiplocsBefore) || {};
  const lists = Object.values(before).filter(Array.isArray);
  if (lists.length !== 2) throw new Error(`schedule.tiplocsBefore must have two direction lists (has ${lists.length})`);
  return lists.map(l => new Set(l));
}
const passes = (tiplocs, sides) => sides.every(side => tiplocs.some(t => side.has(t)));

// ends: Map TIPLOC -> { n: train ends, crossings: Set }. Returns the rows to show, most-used first.
function placeRows(ends, rows, built, cfg) {
  const byTip = new Map(rows.map(r => [String(r.TIPLOC || '').trim(), r]));
  const nlcOf = r => { const v = String(r.NLC == null ? '' : r.NLC).trim(); return /^\d+$/.test(v) ? v.padStart(6, '0') : v; };
  const stations = cfg.stations || {};
  const family = new Map();
  for (const r of rows) { const c = String(r['3ALPHA'] || '').trim(); if (c && stations[c] && !family.has(nlcOf(r).slice(0, 4))) family.set(nlcOf(r).slice(0, 4), stations[c]); }
  const kept = new Set(cfg.kept || []);
  return [...ends.entries()].map(([tip, e]) => {
    const r = byTip.get(tip);
    const how = built.how.get(tip) || 'unknown';
    const kind = how === 'tidied' && kept.has(tip) ? 'kept' : how;
    return { tip, n: e.n, crossings: [...e.crossings].sort().join(','), how: kind, name: built.map.get(tip) || tip,
      corpus: r ? String(r.NLCDESC || '').replace(/\s+/g, ' ').trim() : '', near: r ? (family.get(nlcOf(r).slice(0, 4)) || '') : '' };
  }).sort((a, b) => b.n - a.n || a.tip.localeCompare(b.tip));
}

async function main(argv) {
  const arg = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const tt = arg('--tt'), ids = (arg('--crossings') || '').split(',').filter(Boolean);
  if (!tt || !ids.length) { console.error('usage: node tools/place-names-list.js --tt <cif-full.json.gz> --crossings id[,id...] [--corpus FILE] [--json FILE]'); return 2; }
  const corpusFile = arg('--corpus') || path.join(ROOT, 'data', 'corpus', 'corpus-latest.json.gz');
  const rows = JSON.parse(zlib.gunzipSync(fs.readFileSync(corpusFile))).TIPLOCDATA || [];
  const stations = readJson(path.join(ROOT, 'config', 'station-names.json')).names || {};
  const cfg = readJson(path.join(ROOT, 'config', 'place-names.json'));
  const built = buildPlaceNames(rows, stations, cfg);
  const sides = ids.map(id => [id, sidesOf(readJson(path.join(ROOT, 'config', 'crossings', `${id}.json`)))]);

  const ends = new Map();
  let schedules = 0, trains = 0;
  const input = fs.createReadStream(tt).pipe(/\.gz$/.test(tt) ? zlib.createGunzip() : new (require('stream').PassThrough)());
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line.includes('JsonScheduleV1')) continue;
    const s = JSON.parse(line).JsonScheduleV1;
    if (!s || s.CIF_stp_indicator === 'C') continue;
    schedules++;
    const locs = ((s.schedule_segment || {}).schedule_location || []).map(l => l.tiploc_code);
    if (locs.length < 2) continue;
    const at = sides.filter(([, sd]) => passes(locs, sd)).map(([id]) => id);
    if (!at.length) continue;
    trains++;
    for (const tip of [locs[0], locs[locs.length - 1]]) {
      const e = ends.get(tip) || { n: 0, crossings: new Set() };
      e.n++; at.forEach(id => e.crossings.add(id)); ends.set(tip, e);
    }
  }
  const list = placeRows(ends, rows, built, { ...cfg, stations });
  const count = k => list.filter(x => x.how === k).length;
  console.log(`${ids.join(' + ')}: ${trains} timetable trains (of ${schedules} schedules), ${list.length} places they start or end at`);
  console.log(`  stations ${count('station')}, a station's other entries ${count('same-location')}, Rich's names ${count('approved')}, kept as they read ${count('kept')}, unknown to CORPUS ${count('unknown')}`);
  const review = list.filter(x => x.how === 'tidied' || x.how === 'unknown');
  console.log(`\nREVIEW: ${review.length} place(s) nobody has reviewed${review.length ? ' (train ends | code | crossings | CORPUS description | shows as | station nearby)' : ''}`);
  for (const x of review) console.log(`  ${String(x.n).padStart(5)}  ${x.tip.padEnd(8)} ${x.crossings.padEnd(18)} ${JSON.stringify(x.corpus).padEnd(38)} -> ${JSON.stringify(x.name).padEnd(36)} ${x.near}`);
  const other = list.filter(x => x.how === 'approved' || x.how === 'same-location');
  if (other.length) {
    console.log(`\nAlready named (Rich's names and a station's other entries):`);
    for (const x of other) console.log(`  ${String(x.n).padStart(5)}  ${x.tip.padEnd(8)} ${x.how.padEnd(13)} ${JSON.stringify(x.corpus).padEnd(38)} -> ${JSON.stringify(x.name)}`);
  }
  if (arg('--json')) fs.writeFileSync(arg('--json'), JSON.stringify(list, null, 1) + '\n');
  return 0;
}

module.exports = { sidesOf, passes, placeRows };
if (require.main === module) main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error(e.stack || e.message); process.exit(1); });
