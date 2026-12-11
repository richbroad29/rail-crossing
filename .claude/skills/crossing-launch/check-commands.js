#!/usr/bin/env node
'use strict';
// Every command and file this skill names must exist (Rich, 25 Nov: the skill never names a command that isn't in the
// repo). Run it before landing a change to the skill, against the backend-v2 checkout it will ship with:
//   node .claude/skills/crossing-launch/check-commands.js <backend-v2 checkout>
// Paths are read from the skill's .md files: `tools/...` and `src/...` and `config/...` and `test/...` resolve in
// <checkout>/backend, `backend/...` in <checkout>, `scripts/...`, `docs/...` and `.claude/...` in this checkout of main.
// <id> / <...> placeholders and ~/ paths (the Mac's data) are skipped. Exit 1 if anything is missing.
const fs = require('fs'), path = require('path');
const bv2 = process.argv[2];
if (!bv2) { console.error('usage: node .claude/skills/crossing-launch/check-commands.js <backend-v2 checkout>'); process.exit(2); }
const here = __dirname, main = path.join(here, '..', '..', '..');
const seen = new Map();
for (const f of fs.readdirSync(here).filter(f => f.endsWith('.md'))) {
  const text = fs.readFileSync(path.join(here, f), 'utf8');
  for (const m of text.matchAll(/(?<![\w~\/.<-])((?:tools|src|config|test|backend|scripts|docs|\.claude)\/[\w.\/-]+\.(?:json|mjs|js|sh|md|csv|html))(?![\w])/g)) {
    const p = m[1]; if (/[<>]/.test(p) || p.includes('<id>')) continue;
    if (!seen.has(p)) seen.set(p, f);
  }
}
let missing = 0;
for (const [p, f] of [...seen].sort()) {
  const base = /^(tools|src|config|test)\//.test(p) ? path.join(bv2, 'backend') : /^backend\//.test(p) ? bv2 : main;
  const ok = fs.existsSync(path.join(base, p));
  if (!ok) { missing++; console.log(`MISSING  ${p}  (named in ${f}; looked in ${base})`); }
}
console.log(`${seen.size} paths named, ${missing} missing`);
process.exit(missing ? 1 : 0);
