#!/usr/bin/env node
'use strict';
// A crossing's published figures (its page's About questions), from the best record of its closures
// (Rich, 13-14 Dec 2026). Prints the block to paste into scripts/data/crossing-figures.json on main,
// under the crossing's Network Rail crossing number; scripts/build-crossings.js turns it into words.
// Live and coming-soon crossings alike: a coming-soon crossing gets figures from a barrier record.
//
// Sources, best first:
//   --barrier-csv <file>  the crossing's real barrier record as Network Rail releases it under EIR
//                         (Site,Channel,Date (UTC),Time,Up/Dn,Level crossing; "Road closed" then
//                         "Road Open"): one closure = road closed until road open. source "network-rail".
//   --barrier-sclass <dir> --code <code>
//                         the crossing's barrier signals in Network Rail's S-Class feed, as this app logs
//                         them (logs/sclass/barrier-<UTC day>.jsonl.gz; the pack's sclass/ on the Mac): one
//                         closure = CLOSED (barriers proven down) until RAISE_START, the same span as the EIR
//                         log, on the TD clock (feedTime). <code> is the crossing's code in that log (Yapton YN).
//                         source "network-rail-signalling".
//   (default)             this app's own record: the daily log's `cat:"state"` lines, CLOSED until it
//                         leaves CLOSED. A closure that spans a restart (`cat:"startup"`) or lasts over
//                         30 min (a feed outage) is left out. source "app". Use only days made by the
//                         current prediction rules (the last 4 weeks): older days were made by older rules.
//
// What it measures, over the UK days --from..--to (whole days, both included):
//   days the line was closed  a day with under a quarter of the median day's closures (engineering
//                             work) is left out of everything, so "an average day" is a day trains ran.
//   --no-data <d,d>           days the record itself is missing or broken (a feed outage): left out too.
//   downP25Secs/downP75Secs   the middle half of closure lengths ("50% of closures last between ...")
//   perDay                    closures a day, the mean over the days counted
//   closedSecsPerDay          the sum of closure lengths a day, the mean (a closure counts on the day it starts)
//   busiestHour               the clock hour (UK time) with the most closures on average
//   busyFrom..busyTo          the run of hours around it that are each at least 85% as busy (busyTo is
//                             the hour it ends): at a crossing with trains every 15 minutes all day the
//                             busiest single hour changes from month to month, while this run does not
//   busyPerHour               the mean closures an hour over that run
//
// Usage:
//   node scripts/crossing-figures.js --from 2026-11-01 --to 2026-11-30 \
//        --barrier-csv ~/rc-data/eir-portslade/raw/portslade-barrier.csv              (any crossing, any machine)
//   node scripts/crossing-figures.js --crossing yapton --from <4 weeks ago> --to <yesterday>   (on the VPS)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BUSY_SHARE = 0.85, LINE_CLOSED_SHARE = 0.25, MAX_APP_CLOSURE_SECS = 1800;

const ukDate = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });          // YYYY-MM-DD
const ukHour = t => Number(new Date(t).toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false })) % 24;
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(p * (s.length - 1))]; };
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
const round1 = x => Math.round(x * 10) / 10;
function shift(d, n) { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); }
function daysFromTo(from, to) { const out = []; for (let d = from; d <= to; d = shift(d, 1)) out.push(d); return out; }

// closures: [{start, end}] in ms. Returns the figures block (without `source`).
function measure(closures, { from, to, noData = [] }) {
  const byDay = new Map(daysFromTo(from, to).filter(d => !noData.includes(d)).map(d => [d, []]));
  for (const c of closures) { const d = ukDate(c.start); if (byDay.has(d)) byDay.get(d).push(c); }
  if (![...byDay.values()].some(cs => cs.length)) throw new Error('no closures in that window');
  const medianDay = q([...byDay.values()].map(cs => cs.length), 0.5);
  const lineClosed = [...byDay].filter(([, cs]) => cs.length < LINE_CLOSED_SHARE * medianDay).map(([d]) => d);
  const days = [...byDay].filter(([d]) => !lineClosed.includes(d));
  const all = days.flatMap(([, cs]) => cs), lengths = all.map(c => (c.end - c.start) / 1000);

  const hourMeans = Array.from({ length: 24 }, () => 0);
  for (const c of all) hourMeans[ukHour(c.start)] += 1 / days.length;
  const top = hourMeans.indexOf(Math.max(...hourMeans));       // the earliest, on a tie
  let lo = top, hi = top;
  while (lo > 0 && hourMeans[lo - 1] >= BUSY_SHARE * hourMeans[top]) lo--;
  while (hi < 23 && hourMeans[hi + 1] >= BUSY_SHARE * hourMeans[top]) hi++;

  return {
    from, to,
    days: days.length,
    daysLineClosed: lineClosed.length,
    daysNoData: noData.filter(d => d >= from && d <= to).length,
    closures: all.length,
    downP25Secs: Math.round(q(lengths, 0.25)),
    downP75Secs: Math.round(q(lengths, 0.75)),
    perDay: round1(all.length / days.length),
    closedSecsPerDay: Math.round(mean(days.map(([, cs]) => cs.reduce((s, c) => s + (c.end - c.start) / 1000, 0)))),
    busiestHour: top,
    busiestHourPerHour: round1(hourMeans[top]),
    busyFrom: lo,
    busyTo: hi + 1,
    busyPerHour: round1(mean(hourMeans.slice(lo, hi + 1))),
    _lineClosed: lineClosed
  };
}

// Network Rail's EIR barrier log: "Road closed" (DN to UP) then "Road Open" (UP to DN), UTC.
function readBarrierCsv(text) {
  const out = []; let closed = null;
  for (const row of text.replace(/\r/g, '').trim().split('\n').slice(1)) {
    const c = row.split(','); if (c.length < 6) continue;
    const [dd, mm, yyyy] = c[2].split('/'), t = Date.parse(`${yyyy}-${mm}-${dd}T${c[3]}Z`);
    if (/^road closed/i.test(c[5])) closed = t;
    else if (/^road open/i.test(c[5]) && closed != null) { out.push({ start: closed, end: t }); closed = null; }
  }
  return out;
}

// Network Rail's S-Class barrier signals for one crossing: CLOSED until RAISE_START. A line logged twice
// (11 Dec 2026: two feed connections) is counted once; a CLOSED with no RAISE_START before the next CLOSED
// (a lost message) is dropped rather than stretched.
function readSclassDir(dir, code, from, to) {
  const files = fs.readdirSync(dir).filter(f => /^barrier-\d{4}-\d{2}-\d{2}\.jsonl(\.gz)?$/.test(f)).sort()
    .filter(f => { const d = f.slice(8, 18); return d >= shift(from, -1) && d <= shift(to, 1); });   // UTC files
  const ev = [], seen = new Set();
  for (const f of files) {
    let buf = fs.readFileSync(path.join(dir, f)); if (f.endsWith('.gz')) buf = zlib.gunzipSync(buf);
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes(`"crossing":"${code}"`)) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.crossing !== code || (e.phase !== 'CLOSED' && e.phase !== 'RAISE_START')) continue;
      const t = Date.parse(e.feedTime || e.ts), k = e.phase + t;
      if (seen.has(k)) continue;
      seen.add(k); ev.push({ phase: e.phase, t });
    }
  }
  ev.sort((a, b) => a.t - b.t);
  const out = []; let start = null;
  for (const e of ev) {
    if (e.phase === 'CLOSED') start = e.t;
    else if (start != null) { out.push({ start, end: e.t }); start = null; }
  }
  return out;
}

// This app's own record: CLOSED until it leaves CLOSED, per crossing.
function readAppLog(dir, id, from, to) {
  const files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort()
    .filter(f => { const d = f.slice(0, 10); return d >= shift(from, -1) && d <= shift(to, 1); });  // UTC files
  const out = []; let start = null;
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.includes('"cat":"state"') && !line.includes('"cat":"startup"')) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.cat === 'startup') { start = null; continue; }
      if (e.crossing !== id) continue;
      const t = Date.parse(e.ts);
      if (e.to === 'CLOSED') start = t;
      else if (e.from === 'CLOSED' && start != null) {
        if ((t - start) / 1000 <= MAX_APP_CLOSURE_SECS) out.push({ start, end: t });
        start = null;
      }
    }
  }
  return out;
}

module.exports = { measure, readBarrierCsv, readSclassDir, readAppLog };

if (require.main === module) {
  const args = process.argv.slice(2);
  const val = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
  const ID = val('--crossing'), FROM = val('--from'), TO = val('--to'), CSV = val('--barrier-csv');
  const SCLASS = val('--barrier-sclass'), CODE = val('--code');
  const DIR = val('--dir') || path.join(__dirname, '..', 'data', 'logs');
  const noData = (val('--no-data') || '').split(',').filter(Boolean);
  if ((!ID && !CSV && !(SCLASS && CODE)) || !FROM || !TO) { console.error('usage: --from YYYY-MM-DD --to YYYY-MM-DD (--barrier-csv <file> | --barrier-sclass <dir> --code <code> | --crossing <id>) [--no-data d,d]'); process.exit(2); }
  const source = CSV ? 'network-rail' : SCLASS ? 'network-rail-signalling' : 'app';
  const closures = CSV ? readBarrierCsv(fs.readFileSync(CSV, 'utf8'))
    : SCLASS ? readSclassDir(SCLASS, CODE, FROM, TO) : readAppLog(DIR, ID, FROM, TO);
  const { _lineClosed, ...f } = measure(closures, { from: FROM, to: TO, noData });
  console.error(`${source}: ${f.days} days counted, ${f.closures} closures; left out as line closed: ${_lineClosed.join(', ') || 'none'}` +
    ` (check each WAS a line closure; a broken record goes in --no-data instead); no data: ${noData.join(', ') || 'none'}`);
  console.log(JSON.stringify({ source, ...f }));
}
