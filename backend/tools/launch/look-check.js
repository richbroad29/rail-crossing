#!/usr/bin/env node
'use strict';
/**
 * Is the page the same with lookAhead (src/berth-first/look-ahead.js: trains worked out only as far ahead as the page's rows)
 * as with the whole day worked out? One recorded day, two engines of the same crossing side by side in one process, one with
 * the setting and one without, fed exactly the same. After every message and every 10 seconds:
 *   differ       what the server sends a page (6 rows) is not the same
 *   pageDiffer   the page's own copy, kept by the real stream (src/push.js, shared/stream.js), would not show the same
 *   wholeDiffer  the whole day asked for ("Show more"), every 15 minutes, is not the same
 *   listed       looks with something on the page: two empty pages are the same and prove nothing (a feed without its
 *                heartbeats gives "unavailable" all day)
 *   left         trains left out, a look: none, and the setting did nothing
 * tools/launch.js runs it on two of the fault days and holds it to tools/launch/marks.json ("look"). The replays can't show
 * it: replay-day.js asks for 40 rows every second, which keeps the whole day worked out. Cut down from the check the live
 * crossings had (Rich, 30 Dec 2026; ~/rc-data/capacity/lighter-2026-12-30/look.js, which compared two versions of the code).
 *
 * Not counted as different: since when a closure held BEHIND THE TRAIN AHEAD has been held, which no page shows
 * (shared/closure-card.js), and clock times up to 2 s apart in the two pages' own copies (each is as old as its last message).
 *
 * usage: node tools/launch/look-check.js <crossing> <YYYY-MM-DD> <out.json> --logs DIR --tt DIR --page DIR --def FILE --routes FILE [--hist DIR] [--darwin FILE]
 *        (the same inputs as tools/replay/replay-day.js)
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const ROOT = path.join(__dirname, '..', '..'), B = p => path.join(ROOT, p);
const TICK = 10e3, WHOLE_EVERY = 15 * 60e3, ROWS = 6, EXAMPLES = 10;
const readJ = f => JSON.parse(fs.readFileSync(f, 'utf8'));

// The days together, as the marks read them. Every day must have had something on the page and trains left out: the worst day counts.
function total(days) {
  const sum = k => days.reduce((s, r) => s + r[k], 0);
  return { days: days.map(r => r.day), looks: sum('looks'), differ: sum('differ'), pageDiffer: sum('pageDiffer'), whole: sum('whole'), wholeDiffer: sum('wholeDiffer'),
    listed: Math.min(...days.map(r => 100 * r.listed / r.looks)), left: Math.min(...days.map(r => r.left / r.looks)), examples: days.flatMap(r => r.examples.map(x => `${r.day} ${x}`)) };
}

// ---- comparing ----
const hidden = c => { if (!(c && c.closeBehind && c.closePendingSince)) return c; const { closePendingSince, ...rest } = c; return rest; };
const shown = s => ({ ...s, upcomingClosures: (s.upcomingClosures || []).map(hidden), currentClosure: hidden(s.currentClosure), nextClosure: hidden(s.nextClosure) });
const more = n => n > 3;   // all the page asks of the totals: are there more rows than the three it opens with
const isTime = x => typeof x === 'string' && /^\d{4}-.*Z$/.test(x);
function nearly(x, y) {
  if (x === y) return true;
  if (isTime(x) && isTime(y)) return Math.abs(Date.parse(x) - Date.parse(y)) <= 2000;
  if (!x || !y || typeof x !== 'object' || typeof y !== 'object') return false;
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every(k => nearly(x[k], y[k]));
}
function firstDifference(x, y, at = '') {
  if (x && y && typeof x === 'object' && typeof y === 'object') for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) if (JSON.stringify(x[k]) !== JSON.stringify(y[k])) return firstDifference(x[k], y[k], `${at}.${k}`);
  return `${at}: without ${JSON.stringify(x)} with ${JSON.stringify(y)}`.slice(0, 300);
}

async function main() {
  const pos = [], opt = {}; for (let a = process.argv.slice(2), i = 0; i < a.length; i++) { if (a[i].startsWith('--')) opt[a[i].slice(2)] = a[++i]; else pos.push(a[i]); }
  const [id, day, outFile] = pos;
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(day || '') || !outFile || ['logs', 'tt', 'page', 'def', 'routes'].some(k => !opt[k])) { console.error('usage: see the top of tools/launch/look-check.js'); process.exit(2); }
  for (const f of ['predict.js', 'closure-card.js', 'stream.js']) require(path.join(path.resolve(opt.page), f));
  const { PREDICT, STREAM } = globalThis; require('../lib/remember-labels')();
  const RealDate = Date, began = process.hrtime.bigint(); let NOW = 0;
  class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
  global.Date = FakeDate;
  const silence = fn => { const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; console.error = e; } };
  // nothing the listener or the engines would log is written
  fs.appendFile = (f, d, o, cb) => { const c = typeof o === 'function' ? o : cb; if (c) c(null); };
  require(B('src/log-gather')).append = () => {};
  { const lg = require(B('src/logger')); for (const k of Object.keys(lg)) if (typeof lg[k] === 'function') lg[k] = () => {}; }

  // ---- the day (as replay-day.js has it: from 21:00 London the evening before, looked at from midnight) ----
  const def = readJ(opt.def), routes = readJ(opt.routes), areas = new Set(routes.areas), barrier = (def.liveBarrier || {}).crossing;
  const dayShift = (d, n) => new RealDate(RealDate.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10), prev = dayShift(day, -1);
  const midnightOf = d => { for (const h of [-1, 0]) { const ms = RealDate.parse(d + 'T00:00:00Z') + h * 3600e3; if (new RealDate(ms).toLocaleString('en-GB', { timeZone: 'Europe/London', hour12: false }).includes(', 00:00')) return ms; } throw new Error(`no London midnight for ${d}`); };
  const from = midnightOf(day), dayEnd = midnightOf(dayShift(day, 1)), warm = from - 3 * 3600e3;
  const lines = f => (fs.existsSync(`${f}.gz`) ? zlib.gunzipSync(fs.readFileSync(`${f}.gz`)).toString('utf8') : fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '').split('\n').filter(Boolean);
  const log = (dir, name, d) => lines(path.join(opt.logs, dir, `${name}-${d}.jsonl`)), parsed = l => { try { return JSON.parse(l); } catch (e) { return null; } };   // a half-written last line is passed over

  let feed = [];
  for (const d of [prev, day]) {
    const byRx = new Map();
    for (const l of log('td-all', 'td-all', d)) { const i = l.indexOf('"area_id":"'); if (i < 0 || !areas.has(l.substr(i + 11, 2))) continue;
      const r = parsed(l); if (!r) continue; const { rx, type, ...msg } = r; if (!byRx.has(rx)) byRx.set(rx, []); byRx.get(rx).push({ [type]: msg }); }
    if (!byRx.size) throw new Error(`no berth log for ${d} in ${opt.logs}`);
    for (const [rx, w] of byRx) feed.push({ ms: RealDate.parse(rx), td: JSON.stringify(w) });
    for (const x of log('sclass', 'barrier', d).map(parsed)) if (x && barrier && x.crossing === barrier) feed.push({ ms: RealDate.parse(x.ts), bar: x });
  }
  feed = feed.filter(e => e.ms >= warm && e.ms < dayEnd).sort((a, b) => a.ms - b.ms);
  if (!feed.length) throw new Error(`nothing in the logs of ${day}`);
  const end = Math.min(dayEnd - TICK, feed[feed.length - 1].ms + 60e3);
  const shortNotice = [-3, -2, -1, 0].flatMap(n => log('vstp', 'vstp', dayShift(day, n)).map(parsed)).filter(r => r && r.msg && r.rx).map(r => ({ ms: RealDate.parse(r.rx), msg: r.msg })).sort((a, b) => a.ms - b.ms);
  const cancelled = [-2, -1, 0].flatMap(n => log('cancellations', 'cancellations', dayShift(day, n)).map(parsed)).filter(Boolean).sort((a, b) => a.rx - b.rx);

  // ---- the two engines, each with its stream and its page ----
  const L = silence(() => require(B('src/td-listener'))); L._setCrossingAreasForTest(routes.areas);
  require(B('src/berth-first/timing')).prototype._markDirty = function () {};   // worked out again when this loop says so, both at the same moments
  const { BerthFirstEngine } = require(B('src/berth-first/engine')), { CrossingStream } = require(B('src/push')), { Cancellations, follow } = require(B('src/cancellations')), runLog = require(B('src/run-log'));
  const store = new Cancellations(new Set()); NOW = warm;
  const arm = on => {
    const d = JSON.parse(JSON.stringify(def)); d.engineFixes = (d.engineFixes || []).filter(f => f !== 'lookAhead').concat(on ? ['lookAhead'] : []);
    const eng = silence(() => new BerthFirstEngine(id, d, JSON.parse(JSON.stringify(routes)))); silence(() => eng.restoreFromLog([])); eng.cancellations = store;
    const a = { eng, held: STREAM.create(), page: null, at: 0, stream: new CrossingStream(id, { getApiState: n => silence(() => eng.getApiState(n)) }) };
    a.res = { writableLength: 0, end() {}, write(text) {
      for (const block of text.split('\n\n')) { const m = block.match(/^event: (\w+)\ndata: (.*)$/s); if (m && STREAM.apply(a.held, m[1], JSON.parse(m[2]), NOW)) { a.page = STREAM.data(a.held); a.at = NOW; } }
      return true; } };
    return a;
  };
  const without = arm(false), withIt = arm(true), arms = [without, withIt];

  // ---- the timetables: the day before's until the 04:00 refresh, short notice over them, the day's cancellations ----
  const { parseScheduleFile } = require(B('src/schedule-parser')), { berthFirstTimetables } = require(B('src/timetable-publish')), { VstpStore } = require(B('src/vstp')), vstp = new VstpStore();
  const parse = async d => { const f = path.join(opt.tt, `cif-${d}.json.gz`); if (!fs.existsSync(f)) return null; NOW = midnightOf(d) + 4 * 3600e3;
    const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {}; try { return await parseScheduleFile(f, { [id]: def }); } finally { console.warn = w; console.log = l; console.error = e; } };
  const ttPrev = await parse(prev), ttDay = await parse(day); if (!ttDay) throw new Error(`no timetable ${opt.tt}/cif-${day}.json.gz`);
  let base = ttPrev || ttDay, refreshed = !ttPrev, republishAt = null, vi = 0, ci = 0, fi = 0; const refreshAt = from + 4 * 3600e3 + 120e3;
  const publish = () => {
    const x = silence(() => berthFirstTimetables(base, vstp.list(), { [id]: def })).byCrossing[id] || { trains: [], days: null };
    silence(() => follow(store, { [id]: x }, path.join(opt.logs, 'cancellations'), NOW));
    for (const a of arms) silence(() => a.eng.updateScheduleTrains(JSON.parse(JSON.stringify(x.trains)), x.days));   // each its own copy of the trains
  };
  const hearCancellations = t => { while (ci < cancelled.length && cancelled[ci].rx <= t) { const { rx, ...rec } = cancelled[ci++], ch = store.apply(rec, rx); if (ch && ch.uid) for (const a of arms) silence(() => a.eng.cancellationChanged(ch.uid)); } };
  NOW = warm; while (vi < shortNotice.length && shortNotice[vi].ms <= warm) vstp.add(shortNotice[vi++].msg);
  publish(); hearCancellations(warm);
  if (opt.hist) for (const a of arms) { const recs = (runLog.readRecent(opt.hist, warm).get(id) || []).filter(r => Math.max(0, r.crossedAt || 0, ...(r.berths || []).map(b => b[1])) + 30 * 60e3 < warm); silence(() => a.eng.loadRunHistory(recs)); }

  // ---- Darwin's live forecasts, where the crossing uses them and the day has them ----
  let darwin = null;
  if (opt.darwin) {
    const DT = require(B('src/darwin-table')), { DarwinBoard } = require(B('src/darwin-board')), table = new DT.DarwinTable(), wants = without.eng.boardStations(), stops = without.eng.cancelledStations();
    const list = lines(opt.darwin.replace(/\.gz$/, '')).map(l => JSON.parse(l)).map(j => ({ ms: RealDate.parse(j.rx), d: j.d })).filter(x => x.ms >= warm - DT.REBUILD_HOURS * 3600e3 && x.ms <= end);
    const get = p => { const u = new URL(p, 'http://local'); return Promise.resolve(JSON.parse(JSON.stringify(table.answer(DT.tplList(u, 'tpl'), Number(u.searchParams.get('since')) || 0, NOW, DT.tplList(u, 'can'))))); };
    const board = new DarwinBoard({ get, log: () => {} }); board.setStations(wants, stops);
    let di = 0, nextPrune = warm; darwin = { given: 0 };
    darwin.upTo = async t => {
      while (di < list.length && list[di].ms <= t) { table.apply(list[di].d, list[di].ms); di++; }
      if (t >= nextPrune) { table.prune(t); nextPrune += 3600e3; }
      const { changed, cancelled } = await board.poll(t);
      if (cancelled.length) { const l = board.cancelledFor(stops); for (const a of arms) silence(() => a.eng.updateCancelledStops(l)); }
      if (wants.some(x => changed.includes(x))) { const rows = board.rowsFor(wants); darwin.given++; for (const a of arms) silence(() => a.eng.updateDarwinBoard(rows)); }
    };
  }
  for (const ch of ['sighting', 'berth']) L.on(ch, s => { for (const a of arms) a.eng.recordTdEvent(s); });
  L.on('heartbeat', h => { for (const a of arms) a.eng.recordTdHeartbeat(h); });

  // ---- the looks ----
  const r = { crossing: id, day, looks: 0, differ: 0, pageDiffer: 0, whole: 0, wholeDiffer: 0, listed: 0, left: 0, examples: [] };
  const example = (what, t, x, y) => { if (r.examples.length < EXAMPLES) r.examples.push(`${new RealDate(t).toISOString().slice(11, 19)} ${what} ${firstDifference(x, y)}`); };
  const ask = (a, n) => silence(() => a.eng.getApiState(n));
  const sent = a => { const { closureCount, lastRefresh, ...s } = ask(a, ROWS), { forecastCount, ...bf } = s.berthFirst || {}; return { ...shown(s), berthFirst: bf, more: more(closureCount + (forecastCount || 0)) }; };
  // the page's copy as it would show it at t: closures and forecast rows moved on by the page's own rules
  const copy = (a, t) => { if (!a.page) return null; const { closureCount, berthFirst, upcomingClosures, currentClosure, nextClosure, ...x } = shown(a.page), { forecastCount, forecast, ...bf } = berthFirst || {}, d = t - a.at;
    return { ...x, bf, closures: PREDICT.slideMinimums(PREDICT.buildClosures(upcomingClosures, {}), d), more: more(closureCount + (forecastCount || 0)),
      forecast: (forecast || []).map(f => (f.closeMin && f.expectedClose ? { ...f, expectedClose: new RealDate(RealDate.parse(f.expectedClose) + d).toISOString() } : f)) }; };
  const look = t => {
    const [x, y] = arms.map(sent); r.looks++;
    if (JSON.stringify(x) !== JSON.stringify(y)) { r.differ++; example('sent', t, x, y); }
    if (!x.unavailable && (x.upcomingClosures.length || (x.berthFirst.forecast || []).length)) r.listed++;
    r.left += withIt.eng.timing.ahead.leftOut;
    const [p, q] = arms.map(a => JSON.stringify(copy(a, t))); if (p !== q && !nearly(JSON.parse(p), JSON.parse(q))) { r.pageDiffer++; example('page', t, JSON.parse(p), JSON.parse(q)); }
  };
  const lookWhole = t => { const [x, y] = arms.map(a => { const { computedAt, lastRefresh, ...s } = ask(a, 500); return shown(s); }); r.whole++; if (JSON.stringify(x) !== JSON.stringify(y)) { r.wholeDiffer++; example('whole day', t, x, y); } };

  // ---- run ----
  for (let t = warm; t <= end; t += TICK) {
    while (fi < feed.length && feed[fi].ms <= t) { const e = feed[fi++]; NOW = e.ms;
      if (e.bar) for (const a of arms) silence(() => a.eng.recordBarrierEvent({ ...e.bar })); else silence(() => L._processMessageForTest(e.td));   // the listener hands each berth event to both
      if (!without.stream.clients.size) continue;
      for (const a of arms) { silence(() => a.eng._recompute()); a.stream.check(e.ms); }
      if (e.ms >= from) look(e.ms); }
    NOW = t;
    while (vi < shortNotice.length && shortNotice[vi].ms <= t) { const v = shortNotice[vi++]; if (vstp.add(v.msg) && republishAt == null) republishAt = v.ms + 15e3; }
    hearCancellations(t);
    if (!refreshed && t >= refreshAt) { refreshed = true; base = ttDay; vstp.prune(day); publish(); }
    if (republishAt != null && t >= republishAt) { republishAt = null; publish(); }
    if (darwin) await darwin.upTo(t);
    for (const a of arms) { silence(() => a.eng._recompute()); if (a.stream.clients.size) a.stream.check(t); else if (t >= from - 60e3) a.stream.add(a.res, t); }
    if (t < from) continue;
    look(t); if ((t - from) % WHOLE_EVERY === 0) lookWhole(t);
  }
  global.Date = RealDate;
  Object.assign(r, { darwin: darwin ? darwin.given : null, secs: Math.round(Number(process.hrtime.bigint() - began) / 1e9) });
  fs.writeFileSync(outFile, JSON.stringify(r, null, 1));
  console.log(`${id} ${day}: ${r.looks} looks, different ${r.differ}; the page's own copy different ${r.pageDiffer}; the whole day asked for ${r.whole} times, different ${r.wholeDiffer}; something listed at ${(100 * r.listed / r.looks).toFixed(0)}%; ${(r.left / r.looks).toFixed(0)} trains left out on average${darwin ? `; ${darwin.given} live forecast updates` : ''}; ${r.secs} s`);
  for (const x of r.examples) console.log('  ' + x);
}

module.exports = { total, nearly, firstDifference };
if (require.main === module) main().catch(e => { console.error((e && e.stack) || e); process.exit(1); });
