#!/usr/bin/env node
'use strict';
// Puts a new crossing's run history (work folder server-runs/) into the server's, on the server, before its first start. usage:
// node tools/launch/merge-runs.js <server runs dir> <new crossing's runs dir> <crossing> <backup dir> [--write]
// The run history is one file a day for EVERY crossing (data/logs/runs/runs-<date>.jsonl[.gz]). A plain file dropped beside a day's .gz
// would be zipped over it at 03:20 (feed-logger.js gzipFile) and lose the other crossings' records, so: add the lines to the day's own .gz.
// Without --write it only says what it would do. Today's file (plain, being written) is never touched. A day that already has the crossing stops the run.
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const [dir, from, id, backup] = process.argv.slice(2), write = process.argv.includes('--write');
if (!backup || backup.startsWith('--')) { console.error('usage: merge-runs.js <server runs dir> <new runs dir> <crossing> <backup dir> [--write]'); process.exit(2); }
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
const lines = t => t.split('\n').filter(Boolean), plan = [];
for (const f of fs.readdirSync(from).filter(f => /^runs-\d{4}-\d\d-\d\d\.jsonl$/.test(f)).sort()) {
  const day = f.slice(5, 15), gz = path.join(dir, f + '.gz'), plain = path.join(dir, f);
  if (day >= today || fs.existsSync(plain)) throw new Error(`${f}: today's or a plain file on the server: not touched, stop`);
  const add = lines(fs.readFileSync(path.join(from, f), 'utf8')); for (const l of add) if (JSON.parse(l).crossing !== id) throw new Error(`${f}: a line that is not ${id}`);
  const old = fs.existsSync(gz) ? lines(zlib.gunzipSync(fs.readFileSync(gz)).toString('utf8')) : [];
  if (old.some(l => l.includes(`"crossing":"${id}"`))) throw new Error(`${f}: already has ${id}, stop`);
  plan.push({ gz, old, add, had: fs.existsSync(gz) }); }
console.log(`${plan.length} days, ${plan.filter(p => p.had).length} already on the server; ${plan.reduce((n, p) => n + p.old.length, 0)} lines kept, ${plan.reduce((n, p) => n + p.add.length, 0)} added`);
if (!write) process.exit(0);
fs.mkdirSync(backup, { recursive: true });
for (const p of plan) {
  if (p.had) fs.copyFileSync(p.gz, path.join(backup, path.basename(p.gz)), fs.constants.COPYFILE_EXCL);
  const tmp = p.gz + '.new', body = [...p.old, ...p.add].join('\n') + '\n'; fs.writeFileSync(tmp, zlib.gzipSync(body));
  if (zlib.gunzipSync(fs.readFileSync(tmp)).toString('utf8') !== body) throw new Error(`${tmp}: reads back wrong, stop`);
  fs.renameSync(tmp, p.gz); }
console.log('written; originals in ' + backup);
