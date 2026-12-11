#!/usr/bin/env node
'use strict';
/**
 * The logic tool (the claude.ai page where Rich sets each crossing's groups, triggers, leads and lags; artifact
 * 2880b46f-c8b3-49c0-b00a-67d1ea069c6c) as a folder ready to publish: its page (index.html, rules.js, from here) with
 * the app's own fact and timing modules (src/groups/facts.js, timings.js: the tool and the app share them, so they
 * are copied in at every publish, never edited here) and the crossings' data files (tools/logic-data.js --out/--ctx,
 * listed in data/index.json). Publishing is Claude's step (the claude-artifacts publish_files tool, patch mode, only
 * the files that changed, after comparing with what is live: other sessions publish too).
 * usage: node tools/logic-tool/assemble.js <outDir> --data <dir of data files + index.json>
 */
const fs = require('fs'), path = require('path');
const [out, flag, dataDir] = process.argv.slice(2);
if (!out || flag !== '--data' || !dataDir) { console.error('usage: node tools/logic-tool/assemble.js <outDir> --data <dir>'); process.exit(2); }
const here = __dirname, groups = path.join(here, '..', '..', 'src', 'groups');
fs.mkdirSync(path.join(out, 'data'), { recursive: true });
for (const [from, to] of [[path.join(here, 'index.html'), 'index.html'], [path.join(here, 'rules.js'), 'rules.js'],
  [path.join(groups, 'facts.js'), 'facts.js'], [path.join(groups, 'timings.js'), 'timings.js']]) fs.copyFileSync(from, path.join(out, to));
const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.json'));
if (!files.includes('index.json')) { console.error(`${dataDir}: no index.json (the list of crossings the page offers)`); process.exit(1); }
for (const f of files) fs.copyFileSync(path.join(dataDir, f), path.join(out, 'data', f));
console.log(`${out}: index.html rules.js facts.js timings.js + data/ ${files.join(' ')}`);
