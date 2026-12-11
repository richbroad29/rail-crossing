'use strict';
// tools/pack/pack-check.js (from ~/rc-data/pack/pack-check.js, 9 Dec 2026, replay-speed part 3): for every day in ~/rc-data/pack, what each source holds — lines, first
// and last time, the longest silence, hours missing — and whether it covers the whole London day; written to
// manifest/<day>.json (redone only when a file's size changes) and summed up in STATUS.md, one row a day, with the
// known faults of KNOWN-FAULTS.json beside them. A replay of a day that is not complete in every source it reads is
// silently short (the 12 Nov copy that stopped at 21:25): check STATUS.md first.
// usage: node tools/pack/pack-check.js [packDir]   (tools/pack/pack-sync.sh runs it)
const fs = require('fs'), path = require('path'), zlib = require('zlib'), readline = require('readline');
const P = process.argv[2] || path.join(process.env.HOME, 'rc-data/pack');
const MIN = 60e3;

const londonMidnight = d => { for (const h of [-1, 0]) { const ms = Date.parse(d + 'T00:00:00Z') + h * 3600e3;
  if (new Date(ms).toLocaleString('en-GB', { timeZone: 'Europe/London', hour12: false }).includes(', 00:00')) return ms; } throw new Error('tz ' + d); };
const nextDay = d => new Date(Date.parse(d + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
const hhmm = ms => ms == null ? '-' : new Date(ms).toLocaleString('en-GB', { timeZone: 'Europe/London', hour12: false, hour: '2-digit', minute: '2-digit' });

// Every source: where its files are, how its day is named, its time field, and the silence that counts as a gap.
const SOURCES = [
  { key: 'td-all', dir: 'td-all', re: /^td-all-(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/, gapMin: 5, what: 'national signalling (all areas + heartbeats)' },
  { key: 'td-LA', dir: 'td', re: /^td-(\d{4}-\d{2}-\d{2})\.jsonl(?:\.gz)?$/, gapMin: 60, dayOnly: true, what: 'Portslade area LA own log' },
  { key: 'td-TB', dir: 'td-TB', re: /^td-(\d{4}-\d{2}-\d{2})\.jsonl(?:\.gz)?$/, gapMin: 60, dayOnly: true, what: 'area TB own log' },
  { key: 'barrier', dir: 'sclass', re: /^barrier-(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/, gapMin: null, sporadic: true, what: 'barrier events (S-Class crossings)' },
  { key: 'cclass-BM', dir: 'sclass', re: /^cclass-BM-(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/, gapMin: 60, dayOnly: true, what: 'area BM (Yapton) own log' },
  { key: 'vstp', dir: 'vstp', re: /^vstp-(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/, gapMin: null, sporadic: true, what: 'short-notice timetables' },
  { key: 'applog', dir: 'applog', re: /^(\d{4}-\d{2}-\d{2})\.jsonl(?:\.gz)?$/, gapMin: 10, what: 'app log (board, timetable, closures shown, held)' },
  { key: 'darwin', dir: 'darwin', re: /^darwin-(\d{4}-\d{2}-\d{2})T(\d{2})Z\.jsonl\.br$/, gapMin: 10, what: 'Darwin forecasts (hourly files, UTC)' },
];
const timeOf = line => { const m = /"(?:rx|ts)":"([^"]+)"/.exec(line); return m ? Date.parse(m[1]) : NaN; };

async function scan(files, from, to) {   // lines, first/last time and the longest silence inside [from, to)
  let n = 0, first = null, last = null, gap = 0, gapAt = null, prev = null;
  files = files.filter(f => !files.includes(f + '.gz'));   // a plain copy and a .gz of the same day: read the .gz (the VPS's rotated file)
  for (const f of files) {
    const raw = fs.createReadStream(f), input = f.endsWith('.br') ? raw.pipe(zlib.createBrotliDecompress()) : f.endsWith('.gz') ? raw.pipe(zlib.createGunzip()) : raw;
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      const t = timeOf(line); if (!Number.isFinite(t)) continue;
      n++; if (first == null || t < first) first = t; if (last == null || t > last) last = t;
      // the silence inside the window (an area's own log: 05:00 to midnight London — its nights are quiet)
      if (prev != null && t > from && prev < to) { const a = Math.max(prev, from), b = Math.min(t, to); if (b - a > gap) { gap = b - a; gapAt = a; } }
      prev = t;
    }
  }
  return { lines: n, first, last, gapMin: +(gap / MIN).toFixed(1), gapFrom: gapAt };
}

(async () => {
  fs.mkdirSync(path.join(P, 'manifest'), { recursive: true });
  const known = fs.existsSync(path.join(P, 'KNOWN-FAULTS.json')) ? JSON.parse(fs.readFileSync(path.join(P, 'KNOWN-FAULTS.json'), 'utf8')) : [];
  // files per source per day
  const byDay = new Map();
  for (const S of SOURCES) { const dir = path.join(P, S.dir); if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) { const m = S.re.exec(name); if (!m) continue; const day = m[1];
      if (!byDay.has(day)) byDay.set(day, {}); const o = byDay.get(day); (o[S.key] || (o[S.key] = [])).push(path.join(dir, name)); } }
  // the timetable archive: one full a week + every daily update (cif-full-<date>-<seq>, cif-update-<date>-<seq>)
  const sched = fs.existsSync(path.join(P, 'schedule')) ? fs.readdirSync(path.join(P, 'schedule')).map(n => /^cif-(full|update)-(\d{4}-\d{2}-\d{2})-(\d+)\.json\.gz$/.exec(n)).filter(Boolean)
    .map(m => ({ kind: m[1], date: m[2], seq: +m[3] })).sort((a, b) => a.seq - b.seq) : [];
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const days = [...byDay.keys()].filter(d => d < today).sort();   // a day still running is never complete
  const rows = [];
  for (const day of days) {
    const from = londonMidnight(day), to = londonMidnight(nextDay(day));
    const mf = path.join(P, 'manifest', day + '.json');
    const old = fs.existsSync(mf) ? JSON.parse(fs.readFileSync(mf, 'utf8')) : { sources: {} };
    const man = { day, londonFrom: new Date(from).toISOString(), londonTo: new Date(to).toISOString(), sources: {}, timetable: null, known: [] };
    for (const S of SOURCES) {
      let files = (byDay.get(day)[S.key] || []).sort();
      // Darwin's files are UTC hours: the London day also needs the previous UTC day's last hour in summer (BST)
      if (S.key === 'darwin') { const all = [...(byDay.get(day).darwin || []), ...((byDay.get(new Date(from).toISOString().slice(0, 10)) || {}).darwin || [])];
        files = [...new Set(all)].filter(f => { const m = /T(\d{2})Z/.exec(f); const d = /darwin-(\d{4}-\d{2}-\d{2})/.exec(f)[1]; const h = Date.parse(`${d}T${m[1]}:00:00Z`); return h >= from - 3600e3 && h < to; }).sort(); }
      if (!files.length) { man.sources[S.key] = { status: 'missing' }; continue; }
      const sizes = files.map(f => fs.statSync(f).size);
      const prev = old.sources[S.key];
      let r;
      if (prev && prev.sizes && JSON.stringify(prev.sizes) === JSON.stringify(sizes)) r = prev;
      else { r = { files: files.map(f => path.relative(P, f)), sizes, ...(await scan(files, S.dayOnly ? from + 5 * 3600e3 : from, to)) }; }
      // complete = from the first 10 min of the London day to its last 10, and no silence longer than the source's limit;
      // a sporadic source (VSTP, barrier events) only has to be there, for a day that is over
      const covers = S.sporadic ? r.lines >= 0 : r.first != null && r.first <= from + (S.dayOnly ? 5 * 60 : 10) * MIN && r.last >= to - 10 * MIN;
      const gapBad = S.gapMin != null && r.gapMin > S.gapMin;
      let hoursMissing = null;
      if (S.key === 'darwin') { const have = new Set(files.map(f => { const m = /darwin-(\d{4}-\d{2}-\d{2})T(\d{2})Z/.exec(f); return Date.parse(`${m[1]}T${m[2]}:00:00Z`); }));
        hoursMissing = []; for (let h = Math.floor(from / 3600e3) * 3600e3; h < to; h += 3600e3) if (!have.has(h)) hoursMissing.push(new Date(h).toISOString().slice(11, 13) + 'Z'); }
      r.status = covers && !gapBad && !(hoursMissing && hoursMissing.length) ? 'complete' : 'partial';
      r.why = r.status === 'complete' ? null : [!covers ? `covers ${hhmm(r.first)}-${hhmm(r.last)} London` : null, gapBad ? `silent ${r.gapMin} min from ${hhmm(r.gapFrom)}` : null,
        hoursMissing && hoursMissing.length ? `hours missing ${hoursMissing.join(',')}` : null].filter(Boolean).join('; ');
      man.sources[S.key] = r;
    }
    // the day's timetable as the app had it: newest full on or before the day + every update after it up to the day
    const full = sched.filter(x => x.kind === 'full' && x.date <= day).pop();
    if (full) { const ups = sched.filter(x => x.kind === 'update' && x.seq > full.seq && x.date <= day);
      const missing = []; for (let s = full.seq + 1, i = 0; ups.length && s <= ups[ups.length - 1].seq; s++) if (!ups.some(u => u.seq === s)) missing.push(s);
      const lastUp = ups.length ? ups[ups.length - 1] : null;
      man.timetable = { full: `${full.date}-${full.seq}`, updates: ups.length, missingSeq: missing, lastUpdate: lastUp ? `${lastUp.date}-${lastUp.seq}` : null,
        status: missing.length ? 'partial' : (lastUp ? lastUp.date === day : full.date === day) ? 'complete' : 'partial',
        why: missing.length ? `update ${missing.join(',')} missing` : (lastUp ? lastUp.date === day : full.date === day) ? null : 'no update file dated that day' };
    } else man.timetable = { status: 'missing' };
    man.known = known.filter(k => (k.day ? k.day === day : (k.from <= day && day <= k.to))).map(k => `${k.source}: ${k.what}`);
    fs.writeFileSync(mf, JSON.stringify(man, null, 1));
    rows.push(man);
  }
  // STATUS.md
  const cell = s => !s || s.status === 'missing' ? '–' : s.status === 'complete' ? '✓' : '~';
  const cols = [...SOURCES.map(S => S.key), 'timetable'];
  const out = ['# Replay data pack — status', '', `Written by pack-check.js ${new Date().toISOString().slice(0, 16)}Z from ${P}. ✓ complete London day · ~ partial (why below) · – missing.`,
    'A replay of a day with ~ or – in a source it reads is short or blind there. Per-day detail: manifest/<day>.json.', '',
    '| day | ' + cols.join(' | ') + ' | notes |', '|' + ' --- |'.repeat(cols.length + 2)];
  for (const m of rows.slice().reverse()) {
    const notes = [...Object.entries(m.sources).filter(([, s]) => s.status === 'partial').map(([k, s]) => `${k}: ${s.why}`),
      ...(m.timetable && m.timetable.status === 'partial' ? [`timetable: ${m.timetable.why}`] : []), ...m.known.map(k => '⚠ ' + k)];
    out.push(`| ${m.day} | ${cols.map(c => cell(c === 'timetable' ? m.timetable : m.sources[c])).join(' | ')} | ${notes.join('; ')} |`);
  }
  out.push('', '## Sources', '', ...SOURCES.map(S => `- **${S.key}** (\`${S.dir}/\`): ${S.what}${S.gapMin != null ? `; gap = silent > ${S.gapMin} min${S.dayOnly ? ' between 05:00 and midnight London' : ''}` : ''}${S.sporadic ? '; sporadic: only has to be there' : ''}`),
    '- **timetable** (`schedule/`): newest weekly full on or before the day + every daily update to the day, in sequence', '');
  fs.writeFileSync(path.join(P, 'STATUS.md'), out.join('\n'));
  console.log(`${rows.length} days; STATUS.md written`);
})().catch(e => { console.error(e.stack || e); process.exit(1); });
