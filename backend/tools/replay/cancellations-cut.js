#!/usr/bin/env node
'use strict';
// The trains cancelled on the day, or changed to start further on, for a replay (live-crossings tickets 16 and 19): TRUST's own log (trust-<day>.jsonl.gz, every
// movement in the country, ~670 MB a day unpacked) cut to the files src/cancellations.js keeps as it runs
// (cancellations-<day>.jsonl.gz, ~0.5 MB), by the same code. Needed for days before that code was live (30 Dec 2026), and for
// the days after it whose files were kept without the changes of start (before ticket 19); since then the server writes them
// itself and tools/pack/pack-sync.sh fetches them.
// A replay of day D reads D-2, D-1 and D (a train is named up to 8 h before it starts).
// usage: node tools/replay/cancellations-cut.js <out dir> <trust log...>        (.jsonl or .jsonl.gz, any that hold its lines)
const fs = require('fs'), path = require('path'), zlib = require('zlib'), readline = require('readline');
const { trustRecord } = require('../../src/cancellations');

async function cut(file, out) {
  const src = fs.createReadStream(file), day = (path.basename(file).match(/\d{4}-\d{2}-\d{2}/) || [])[0];
  if (!day) throw new Error(`${file}: no date in its name`);
  const to = path.join(out, `cancellations-${day}.jsonl.gz`), gz = zlib.createGzip(), w = fs.createWriteStream(`${to}.part`);
  gz.pipe(w);
  let n = 0;
  for await (const l of readline.createInterface({ input: file.endsWith('.gz') ? src.pipe(zlib.createGunzip()) : src, crlfDelay: Infinity })) {
    if (!/"msg_type":"000[12567]"/.test(l)) continue;
    let r; try { r = JSON.parse(l); } catch (e) { continue; }
    const rec = trustRecord(r.msg);
    if (rec) { gz.write(JSON.stringify({ rx: Date.parse(r.rx), ...rec }) + '\n'); n++; }
  }
  gz.end();
  await new Promise((ok, no) => { w.on('finish', ok); w.on('error', no); });
  fs.renameSync(`${to}.part`, to);
  return { day, n };
}

if (require.main === module) (async () => {
  const [out, ...files] = process.argv.slice(2);
  if (!out || !files.length) { console.error('usage: node tools/replay/cancellations-cut.js <out dir> <trust log...>'); process.exit(2); }
  fs.mkdirSync(out, { recursive: true });
  for (const f of files) { const { day, n } = await cut(f, out); console.log(`${day}: ${n} messages kept`); }
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });

module.exports = { cut };
