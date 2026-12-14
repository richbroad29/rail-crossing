#!/usr/bin/env node
'use strict';
// Writes config/station-names.json (each station's 3-letter code -> its name) from the site's station list on main,
// scripts/data/stations.json (NaPTAN rail stations, DfT, OGL v3; the names National Rail's boards use). Read by
// src/place-names.js for the names the pages show for where timetable trains start and end. Re-run when main's list
// changes. usage: node tools/station-names.js <main checkout>/scripts/data/stations.json [out]
const fs = require('fs'), path = require('path');
const [src, out = path.join(__dirname, '..', 'config', 'station-names.json')] = process.argv.slice(2);
if (!src) { console.error('usage: node tools/station-names.js <main>/scripts/data/stations.json [out]'); process.exit(2); }
const j = JSON.parse(fs.readFileSync(src, 'utf8'));
const names = {};
for (const s of j.stations || []) if (/^[A-Z]{3}$/.test(s.crs || '') && s.name) names[s.crs] = s.name;
const keys = Object.keys(names).sort();
fs.writeFileSync(out, JSON.stringify({
  _source: `From main's scripts/data/stations.json by tools/station-names.js: ${j._source || 'NaPTAN rail stations'}`,
  names: Object.fromEntries(keys.map(k => [k, names[k]]))
}, null, 1) + '\n');
console.log(`${keys.length} stations -> ${out}`);
