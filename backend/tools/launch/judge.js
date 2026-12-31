'use strict';
/**
 * What the page showed on replayed days, judged one way for every crossing (crossing-launch; Rich, 28 Dec 2026):
 *   figures   the share of real closures whose time was within Rich's limits, by how far ahead the page was read
 *             (schedule-score.js scoreDay: the locked schedule, never a copy of it), and what a visitor would call broken
 *   marks     tools/launch/marks.json: the bar each figure is held to, the same at every crossing
 *
 * usage: node tools/launch/judge.js <definition.json> <routes.json> --dir <replayed days> --days a,b,... --logs DIR --page DIR [--set faults|test] [--json FILE] [--jobs 3]
 *   --dir   <day>.json + <day>.page.jsonl.gz, as tools/replay/replay-day.js writes them (--closures-dump)
 *   --logs  sclass/barrier-<day> (the real barrier), sclass/cclass-<area>-<day> or td-all/ (the trains crossing)
 *   --set   which marks to hold it to: faults (the fault days) or test (the unseen days). Exit 1 if any is not met.
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const S = require('../replay/schedule-score'), PD = require('../replay/page-dump'), SC = require('../replay/score');
const K = [0, 30, 60, 120, 180, 240, 300];
const readJ = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const shift = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const text = f => (fs.existsSync(f + '.gz') ? zlib.gunzipSync(fs.readFileSync(f + '.gz')).toString('utf8') : fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
const rows = f => { const t = text(f); return t == null ? null : t.split('\n').filter(Boolean).map(l => JSON.parse(l)); };
const slots = def => Object.keys(def.directions).filter(k => k[0] !== '_');

// ---- what really happened: the barrier's own record, and the trains over each clear step ----
function closuresOf(logs, code, days) {
  const ev = []; for (const d of days) for (const x of rows(path.join(logs, 'sclass', `barrier-${d}.jsonl`)) || []) if (x.crossing === code && (x.phase === 'LOWER_START' || x.phase === 'RAISE_START')) ev.push([Date.parse(x.feedTime || x.ts), x.phase]);
  ev.sort((a, b) => a[0] - b[0]); const out = []; let s = null;
  for (const [ms, p] of ev) { if (p === 'LOWER_START') { if (s == null) s = ms; } else if (s != null) { out.push({ down: s, up: ms }); s = null; } }
  return out;
}
const stepCache = new Map();
function stepsOver(logs, def, day) {   // [{ hc, dir, ms }], or null when no log covers the day
  const area = def.td.area, clear = Object.fromEntries(slots(def).map(k => [`${def.td[k].clear.from}>${def.td[k].clear.to}`, k])), key = `${logs}|${area}|${JSON.stringify(clear)}|${day}`;
  if (stepCache.has(key)) return stepCache.get(key);
  const own = rows(path.join(logs, 'sclass', `cclass-${area}-${day}.jsonl`)), out = [];
  if (own) { for (const x of own) { const dir = x.event === 'CA' && (!x.area || x.area === area) && clear[`${x.from}>${x.to}`]; if (dir) out.push({ hc: x.desc, dir, ms: Date.parse(x.ts) }); } }
  else { const t = text(path.join(logs, 'td-all', `td-all-${day}.jsonl`)); if (t == null) { stepCache.set(key, null); return null; }
    for (const l of t.split('\n')) { if (!l.includes(`"area_id":"${area}"`) || !l.includes('"CA_MSG"')) continue; const x = JSON.parse(l), dir = clear[`${x.from}>${x.to}`]; if (dir) out.push({ hc: x.descr, dir, ms: +x.time }); } }
  stepCache.set(key, out); return out;
}
function real(logs, def, day) {
  const ds = [shift(day, -1), day, shift(day, 1)]; if (!stepsOver(logs, def, day)) throw new Error(`${day}: no berth log for area ${def.td.area}`);
  return { closures: closuresOf(logs, def.liveBarrier.crossing, ds), crossings: ds.flatMap(d => stepsOver(logs, def, d) || []).sort((a, b) => a.ms - b.ms) };
}

// Trains this crossing sees twice: the same number over it again, 2 minutes to 8 hours after its last time (crossing-improve's returns.js counts the
// same way). Known before anything is replayed, and the engine rules for them (earlyReturn, inOrder) are worth trying only where there are some.
function returning(logs, def, days) {
  const deaf = days.filter(d => !stepsOver(logs, def, d)); if (deaf.length) throw new Error(`${deaf.join(', ')}: no berth log for area ${def.td.area}`);   // never "none" for a day not looked at
  const X = [...new Set(days.flatMap(d => [shift(d, -1), d]))].flatMap(d => stepsOver(logs, def, d) || []).sort((a, b) => a.ms - b.ms), last = new Map(), by = new Map(); let all = 0, n = 0;
  for (const { hc, dir, ms } of X) { const l = last.get(hc), day = new Date(ms).toISOString().slice(0, 10); if (l && ms - l.ms < 120e3) continue; last.set(hc, { ms, dir }); if (!days.includes(day)) continue; all++;
    if (l && ms - l.ms <= 8 * 36e5) { n++; const e = by.get(hc) || { hc, n: 0, back: 0 }; e.n++; if (l.dir !== dir) e.back++; by.set(hc, e); } }
  return { n, all, aDay: n / days.length, by: [...by.values()].sort((a, b) => b.n - a.n) };
}

// ---- one day scored by the schedule, kept beside the replay ----
function scoreDay({ dir, day, def, routes, logs, pageDir }) {
  const src = path.join(dir, `${day}.page.jsonl.gz`), out = path.join(dir, 'judge', `${day}.json.gz`);
  const at = f => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0);   // scored again when the day, or the day after it (its closures over midnight), was replayed since
  const rules = [__filename, ...['schedule-score', 'page-dump', 'score'].map(f => path.join(__dirname, '../replay', `${f}.js`))];   // or when the scoring itself has changed
  if (at(out) > Math.max(at(src), at(path.join(dir, `${shift(day, 1)}.page.jsonl.gz`)), ...rules.map(at))) return JSON.parse(zlib.gunzipSync(fs.readFileSync(out)));
  require('../lib/remember-labels')(); if (!globalThis.PREDICT) require(path.resolve(pageDir, 'predict.js'));
  const read = d => { const f = path.join(dir, `${d}.page.jsonl.gz`); return fs.existsSync(f) ? PD.read(f) : null; };
  const dump = read(day), R = real(logs, def, day), day0 = Date.parse(day + 'T00:00:00Z');
  const from = Math.max(day0, Math.ceil(dump.rows[0][0] / 1000) * 1000), to = Math.min(day0 + 864e5, dump.end + 60e3);
  const args = { PREDICT: globalThis.PREDICT, dump, next: to % 864e5 === 0 ? read(shift(day, 1)) : null, ...R, from, to, truthEnd: Infinity };
  let r = S.scoreDay(args); const tmp = path.join(dir, 'judge', `work-${day}`); fs.mkdirSync(tmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, `${day}.json`), JSON.stringify({ day, eps: r.eps, near: r.near, timeline: r.timeline }));
  const fw = SC.falseWarnings({ dir: tmp }, [day], { logs, routes, area: def.td.area });
  const joined = new Set(fw.joined.map(x => { const [, i] = x.match(/^\S+ (\S+?):/); return `${i.slice(0, 4)}|${slots(def).find(z => z[0] === i.slice(4))}`; }));
  if (joined.size) r = S.scoreDay({ ...args, joined });
  const o = { day, entries: r.entries.filter(e => e.w), closures: r.closures, missed: r.missed, never: r.never, falseDown: r.falseDown, warned: fw.ex, wrongWay: fw.wrongWayEx, faults: pageFaults(dump.rows) };
  fs.writeFileSync(out, zlib.gzipSync(JSON.stringify(o))); fs.rmSync(tmp, { recursive: true, force: true });
  return o;
}

// ---- what a visitor would call broken, whatever the score says: seconds of each on one day, the page looked at every 10 s ----
// (the same four faults as crossing-improve's sanity.js, which compares two versions; here each is held to a mark)
function pageFaults(lines) {
  const n = { order: 0, overlap: 0, reversed: 0, twice: 0, empty: 0, listed: 0, looks: 0 }; let j = 0;
  for (let ms = lines[0][0], z = lines[lines.length - 1][0]; ms <= z; ms += 1e4) {
    while (j + 1 < lines.length && lines[j + 1][0] <= ms) j++;
    const c = lines[j][1], up = c.filter(x => x[2] > ms), next = up.filter(x => x[1] > ms), seen = new Set(); let twice = false, over = false;
    if (next.length > 1 && next.some(x => x[1] < next[0][1] - 1)) n.order += 10;
    for (let q = 0; q + 1 < Math.min(3, up.length); q++) if (up[q + 1][1] > ms && up[q][2] - up[q + 1][1] > 30e3) over = true;
    if (over) n.overlap += 10;
    if (up.slice(0, 3).some(x => x[1] >= x[2] && x[1] > ms)) n.reversed += 10;
    for (const x of up.slice(0, 6)) for (const t of x[4]) { const k = `${t[0]}|${t[1]}`; if (seen.has(k)) twice = true; seen.add(k); }
    if (twice) n.twice += 10; if (!c.length) n.empty += 10; n.listed += up.length; n.looks++;
  }
  return n;
}

// ---- the figures over some days ----
// A closure is judged on the train the barrier came down for (barrier up: on the last to cross), as Rich's tables are.
function byClosure(E, kind) {
  const m = new Map();
  for (const x of E) { if (x.kind !== kind || x.false) continue; const t = `${x.hc}|${x.dir}|${x.cross}`, k = `${x.day}|${x.cl}`; let o = m.get(k);
    if (!o || (o.t !== t && (kind === 'down' ? x.cross < o.cross : x.cross > o.cross))) m.set(k, o = { t, cross: x.cross, h: {}, shown: {} });
    if (o.t === t) { o.h[x.k] = x.hit; o.shown[x.k] = x.e != null; } }
  return [...m.values()];
}
const share = (l, f) => (l.length ? 100 * l.filter(f).length / l.length : null);
function figures({ dir, days, def, routes, logs, pageDir }) {
  const D = days.map(day => scoreDay({ dir, day, def, routes, logs, pageDir })), E = D.flatMap(o => o.entries.map(e => ({ day: o.day, ...e }))), n = days.length;
  const recs = days.map(d => readJ(path.join(dir, `${d}.json`))), sum = f => D.reduce((s, o) => s + f(o), 0), real = x => !/no real closure/.test(x);
  const side = kind => { const U = byClosure(E, kind); return { at: Object.fromEntries(K.map(k => [k, share(U, u => u.h[k])])), all: share(U, u => K.every(k => u.h[k])), n: U.length }; };
  // trains still listed after they were cancelled (launch check 14, live-crossings ticket 16): its own rule, read from the replay's record
  const off = SC.cancelledTrains ? SC.cancelledTrains({ dir }, days) : null;
  // trains the signalling has standing still on their way in (launch check 15, live-crossings ticket 20), as the replay recorded them; under 5 minutes of "Delayed" is too little to judge: null
  const stood = k => recs.reduce((s, o) => s + ((o.standing || {})[k] || 0), 0), standing = { standingUnrecorded: days.filter((d, i) => !recs[i].standing), standingNotSeen: stood('notSeen'), delayedSecs: stood('delayed'), delayedRight: stood('delayedScored') >= 300 ? 100 * stood('delayedRight') / stood('delayedScored') : null };
  const merge = E.filter(e => e.kind === 'merge'), first = byClosure(E, 'down'), min = k => sum(o => o.faults[k]) / 60 / n, at = l => l.map(([d, x]) => `${d} ${x}`);
  return { ...(off && { cancelledListed: off.listed, cancelledUnheard: off.without, cancelledRan: off.ran, cancelled: off.trains.length }), ...standing, days, closures: sum(o => o.closures), down: side('down'), up: side('up'), sharing: Object.fromEntries(K.map(k => [k, share(merge.filter(e => e.k === k), e => e.hit)])),
    // trains crossing while the page did not say BARRIERS CLOSED; "no real closure" = the barrier's own record has none for it either (the feed's gap, not the page's)
    missed: at(D.flatMap(o => o.missed.filter(real).map(x => [o.day, x]))), missedNoRecord: at(D.flatMap(o => o.missed.filter(x => !real(x)).map(x => [o.day, x]))),
    never: at(D.flatMap(o => o.never.map(x => [o.day, x]))), falseDown: at(D.flatMap(o => o.falseDown.map(x => [o.day, x]))),
    pageNotServerSecs: recs.reduce((s, o) => s + ((o.ship && o.ship.mismatch) || 0), 0),
    warnedADay: sum(o => o.warned.length) / n, warned: D.flatMap(o => o.warned), wrongWayADay: sum(o => o.wrongWay.length) / n, wrongWay: D.flatMap(o => o.wrongWay),
    notListed2min: 100 - share(first, u => u.shown[120]), notListed5min: 100 - share(first, u => u.shown[300]),
    orderMin: min('order'), overlapMin: min('overlap'), reversedMin: min('reversed'), twiceMin: min('twice'), emptyMin: min('empty'), listed: sum(o => o.faults.listed) / sum(o => o.faults.looks) };
}

// ---- held to the marks ----
const get = (o, p) => p.split('.').reduce((x, k) => (x == null ? x : x[k]), o), val = x => (Array.isArray(x) ? x.length : x);
// a mark with "needs" is held only where the app has that file: the check arrives with what it checks. One with "few" passes when there
// was too little of it to judge (null); a figure nobody measured (undefined) never passes
function hold(fig, set, marks = readJ(path.join(__dirname, 'marks.json')), has = f => fs.existsSync(path.join(__dirname, '../..', f))) {
  return marks[set].filter(m => !m.needs || has(m.needs)).map(m => { const v = val(get(fig, m.figure)), ok = m.few && v === null ? true : v != null && (m.most === undefined || v <= m.most) && (m.least === undefined || v >= m.least), list = get(fig, m.figure);
    return { ...m, value: v, ok, eg: !ok && Array.isArray(list) ? list.slice(0, 5) : undefined }; });
}
const num = v => (v == null ? 'nothing to measure' : Number.isInteger(v) ? String(v) : v.toFixed(1));
const line = m => `${m.ok ? 'PASS' : m.level === 'look' ? 'LOOK' : 'STOP'}  ${m.name}: ${m.few && m.value === null ? 'too little to judge' : num(m.value)} (${m.most !== undefined ? 'at most' : 'at least'} ${m.most !== undefined ? m.most : m.least})${m.eg ? ` e.g. ${m.eg.join('; ')}` : ''}`;

// every day scored, a few at once, each in its own process (a day is ~20-40 s of work); figures() then reads what they kept
async function scoreDays(args, days, jobs = 3) {
  const todo = [...days], { spawn } = require('child_process');
  const one = async () => { while (todo.length) { const d = todo.shift(), a = [__filename, args.defFile, args.routesFile, '--dir', args.dir, '--days', d, '--logs', args.logs, '--page', args.pageDir, '--score-only'];
    const code = await new Promise(r => spawn(process.execPath, a, { stdio: ['ignore', 'ignore', 'inherit'] }).on('exit', r)); if (code !== 0) throw new Error(`${d}: scoring failed (exit ${code})`); } };
  await Promise.all(Array.from({ length: Math.min(jobs, days.length) }, one));
}

module.exports = { scoreDays, scoreDay, figures, hold, line, byClosure, pageFaults, closuresOf, stepsOver, real, returning, K };
if (require.main === module) (async () => {
  const pos = [], opt = {}; for (let a = process.argv.slice(2), i = 0; i < a.length; i++) { if (a[i].startsWith('--')) opt[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; else pos.push(a[i]); }
  if (pos.length !== 2 || !opt.dir || !opt.days || !opt.logs || !opt.page) { console.error('usage: see the top of tools/launch/judge.js'); process.exit(2); }
  const days = opt.days.split(','), a = { dir: opt.dir, def: readJ(pos[0]), routes: readJ(pos[1]), logs: opt.logs, pageDir: opt.page };
  if (opt['score-only']) { for (const day of days) scoreDay({ ...a, day }); return; }
  await scoreDays({ ...a, defFile: pos[0], routesFile: pos[1] }, days, Number(opt.jobs || 3)); const fig = figures({ ...a, days });
  if (opt.json) fs.writeFileSync(opt.json, JSON.stringify(fig, null, 1));
  const p = o => K.map(k => Math.round(o[k])).join('/');
  console.log(`${fig.closures} closures, ${fig.days.length} days. Down ${p(fig.down.at)} all ${Math.round(fig.down.all)} | up ${p(fig.up.at)} all ${Math.round(fig.up.all)} | sharing ${p(fig.sharing)}`);
  if (opt.set) { const r = hold(fig, opt.set); for (const m of r) console.log(line(m)); if (r.some(m => !m.ok)) process.exitCode = 1; }
  else for (const k of ['missed', 'missedNoRecord', 'never', 'falseDown', 'pageNotServerSecs', 'warnedADay', 'wrongWayADay', 'notListed2min', 'notListed5min', 'orderMin', 'overlapMin', 'reversedMin', 'twiceMin', 'emptyMin', 'listed']) console.log(`  ${k.padEnd(18)} ${num(val(fig[k]))}`);
})().catch(e => { console.error(e.message); process.exit(1); });
