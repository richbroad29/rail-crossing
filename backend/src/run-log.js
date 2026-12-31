'use strict';
// The berth-first engines' run records (Yapton ticket 26, part 4): the evidence for unlinked trains' steps 2 and 3
// (berth-first/unlinked.js RunHistory). One line per train and direction when its run ends, every crossing in one file
// a day, data/logs/runs/runs-<London date>.jsonl (gzipped the next day and kept KEEP_DAYS, feed-logger.js rotate);
// read back at startup, the last KEEP_DAYS, grouped by crossing.
// Size at Yapton: ~700 runs a day; a day's file ~0.3 MB plain. Read: one pass over <= KEEP_DAYS small files.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { londonDateStamp, shiftDateStamp } = require('./time-utils');
const { KEEP_DAYS } = require('./retention');

function append(dir, rec, now = new Date()) {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `runs-${londonDateStamp(now)}.jsonl`), JSON.stringify(rec) + '\n');
}

// Each record of the last `days` London dates up to today, oldest first, handed to `each` one at a time (so that a start
// never holds every crossing's records at once). How many there were.
function eachRecent(dir, each, nowMs = Date.now(), days = KEEP_DAYS) {
  let n = 0;
  if (!dir || !fs.existsSync(dir)) return n;
  const today = londonDateStamp(new Date(nowMs));
  for (let k = days; k >= 0; k--) {
    const d = shiftDateStamp(today, -k);
    for (const f of [`runs-${d}.jsonl.gz`, `runs-${d}.jsonl`]) {
      const p = path.join(dir, f);
      if (!fs.existsSync(p)) continue;
      let text;
      try { text = f.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(p)).toString('utf8') : fs.readFileSync(p, 'utf8'); }
      catch (e) { console.error(`run log: could not read ${f}: ${e.message}`); continue; }
      for (const line of text.split('\n')) {
        if (!line) continue;
        let r; try { r = JSON.parse(line); } catch (e) { continue; }   // a half-written last line
        if (!r || !r.crossing) continue;
        each(r); n++;
      }
    }
  }
  return n;
}

// The same as Map(crossing -> [records]).
function readRecent(dir, nowMs = Date.now(), days = KEEP_DAYS) {
  const out = new Map();
  eachRecent(dir, r => { if (!out.has(r.crossing)) out.set(r.crossing, []); out.get(r.crossing).push(r); }, nowMs, days);
  return out;
}

module.exports = { append, eachRecent, readRecent, KEEP_DAYS };
