#!/usr/bin/env node
'use strict';
// Prints the lines of Darwin log files (data/logs/darwin/darwin-*.jsonl.br, src/darwin-logger.js), in the order given.
// A file cut short (the logger stopped without finishing it) is read up to its last flush, and said so on stderr.
//   node tools/darwin-cat.js data/logs/darwin/darwin-2026-12-04T0*.jsonl.br | grep '"tpl":"BRHM"'
const fs = require('fs'), zlib = require('zlib');

function catFile(file, out = process.stdout) {
  return new Promise((resolve) => {
    const d = zlib.createBrotliDecompress();   // what was decoded before an early end is already passed on
    d.on('error', (e) => { process.stderr.write(`darwin-cat: ${file}: ended early (${e.code || e.message}): read up to its last flush\n`); resolve(false); });
    d.on('end', () => resolve(true));
    d.pipe(out, { end: false });
    fs.createReadStream(file).pipe(d);
  });
}
module.exports = { catFile };
// Piped into head and the like: stop quietly when the reader goes away.
if (require.main === module) process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); throw e; });
if (require.main === module) (async () => { for (const f of process.argv.slice(2)) await catFile(f); })();
