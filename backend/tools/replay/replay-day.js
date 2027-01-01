'use strict';
/**
 * One London day of one crossing, replayed through the SHIPPED code end to end and scored against its REAL barrier
 * (crossing-launch: the replay check; Yapton ticket 10, from ticket 07's harness ~/rc-data/yapton/t07/yrep-p6g.js with
 * its experiment switches taken out and the crossing read from its definition instead of written in).
 *
 * What runs, as production runs it: the crossing's berth-first engine (this checkout's backend/src) with the definition
 * given; the national berth log (td-all) for the crossing's routes' areas, each message at its receive time, through the
 * listener; the real barrier's events from the decoded barrier log at their receive time (definition liveBarrier); the
 * day timetables as the server loads them (the previous day's until the 04:00 London refresh + 2 min, then the day's),
 * with the short-notice timetables (VSTP) laid over them and re-published 15 s after each burst; the trains cancelled on
 * the day, each message at its receive time (src/cancellations.js; optional input); the engine's run history
 * up to the warm-up; Darwin's board as the logger and the app's client give it (optional input); the server's push
 * stream (src/push.js) writing to one page whose side is the frontend's stream.js, and the page's predict.js deriving
 * what it shows every second. Warm-up from 21:00 London the evening before; scored from London midnight.
 *
 * Scored, every second, against the real barrier (down = the "up" bit going off, up = the barrier starting to rise):
 * the next close the page shows (incl. forecast trains) and the barrier-up time, by how far ahead (bands); the page
 * DOWN / not DOWN against the barrier; trains missed; how trains standing still are shown (check 15); the Closing soon lead; page = server every second (ship.mismatch).
 * Writes <out>.json (the day's record), <out>.d3.json (every scored second of the barrier-down measure),
 * <out>.glast.json (each tracked train's latest barrier-down group), <out>.gclear.json (each crossing train's groups
 * when it crossed: [headcode, dir, sec, type, barrier-down group, barrier-up group]) and <out>.gdown.json (at each real
 * barrier-down: [sec, [[label, dir, type, barrier-down group, other names]...]] for every train in view). Read by
 * tools/replay/score.js.
 *
 * usage: node tools/replay/replay-day.js <crossing> <YYYY-MM-DD> <out.json>
 *          --logs DIR    the logs (the server's data/logs layout, or the Mac's copy ~/rc-data/pack): td-all/, sclass/, vstp/,
 *                        and cancellations/ (days before the server kept it: tools/replay/cancellations-cut.js)
 *          --tt DIR      day timetables cif-<day>.json.gz (tools/replay/day-timetables.js)
 *          --page DIR    the page's code: predict.js, closure-card.js, stream.js (a checkout of main's shared/)
 *          [--def FILE] [--routes FILE]   default config/crossings/<id>.json (else .draft.json) and <id>.routes.json
 *          [--hist DIR]  run records (tools/seed-runs.js output): the engine's history at the warm-up
 *          [--darwin FILE]  Darwin messages for the crossing's board stations (tools/replay/darwin-cut.js)
 *          [--stop HH:MM:SS]  end early (UTC, the replay day): a day whose logs stop short
 *          [--no-cancellations]  without the trains cancelled on the day (what the page was before 28 Dec 2026)
 *          [--page-dump HH:MM:SS,...]  also write the page's data at those moments (<out>.page-HHMMSS.json)
 *          [--closures-dump FILE]  also write the page's closures at every change (page-dump.js; schedule-score.js reads it)
 * Run with ~1.5 GB free; at most 3 at once on an 8 GB Mac (tools/replay-check.js keeps to that).
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const ROOT = path.join(__dirname, '..', '..');
const B = p => path.join(ROOT, p);

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else pos.push(argv[i]); }
  return { pos, opt };
}
const { pos, opt } = parseArgs(process.argv.slice(2));
const [id, day, outFile] = pos;
if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(day || '') || !outFile || !opt.logs || !opt.tt || !opt.page) {
  console.error('usage: node tools/replay/replay-day.js <crossing> <YYYY-MM-DD> <out.json> --logs DIR --tt DIR --page DIR [--def FILE] [--routes FILE] [--hist DIR] [--darwin FILE] [--stop HH:MM:SS] [--page-dump HH:MM:SS,...]');
  process.exit(2);
}
(async () => {
const TICK = 1000;
const TDALL = path.join(opt.logs, 'td-all'), SCLASS = path.join(opt.logs, 'sclass');
const VSTP_DIR = path.join(opt.logs, 'vstp'), TT_DIR = opt.tt, HIST_DIR = opt.hist || null, DARWIN = opt.darwin || null;
require(path.join(opt.page, 'predict.js'));
const PREDICT = globalThis.PREDICT;
require(path.join(opt.page, 'closure-card.js'));
require(path.join(opt.page, 'stream.js'));
const STREAM = globalThis.STREAM;
require('../lib/remember-labels')();   // the page's clock labels, asked for once each: same answers, less than half the time in the page's code
const RealDate = Date; let NOW = 0;
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
fs.appendFile = (f, d, o, cb) => { const c = typeof o === 'function' ? o : cb; if (c) c(null); };   // listener log writes: off
const silence = fn => { const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; console.error = e; } };

// ---- the crossing ----
const cfg = f => B(path.join('config', 'crossings', f));
const defFile = opt.def || (fs.existsSync(cfg(`${id}.json`)) ? cfg(`${id}.json`) : cfg(`${id}.draft.json`));
const def = JSON.parse(fs.readFileSync(defFile, 'utf8'));
const routesFile = JSON.parse(fs.readFileSync(opt.routes || cfg(`${id}.routes.json`), 'utf8'));
const LB = def.liveBarrier || (opt['page-only'] ? {} : null);   // --page-only: what the page showed, nothing scored (Portslade: no barrier in the feed)
if (!LB || (!LB.crossing && !opt['page-only'])) throw new Error(`${id}: no liveBarrier in the definition: the replay check needs the crossing's real barrier from the feed`);
const slots = Object.keys(def.directions).filter(k => !k.startsWith('_'));
const CLEAR = {};
for (const d of slots) { const c = def.td[d].clear; CLEAR[`${c.area || def.td.area}:${c.from}>${c.to}`] = d; }
{ const lg = require(B('src/logger')); for (const k of Object.keys(lg)) if (typeof lg[k] === 'function') lg[k] = () => {}; }
const L = silence(() => require(B('src/td-listener')));
L._setCrossingAreasForTest(routesFile.areas);
{ const T = require(B('src/berth-first/timing')); T.prototype._markDirty = function () {}; }
const { BerthFirstEngine } = require(B('src/berth-first/engine'));
const areas = new Set(routesFile.areas);

// ---- days ----
const dayShift = (d, n) => new RealDate(RealDate.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const prevDay = dayShift(day, -1), nextDay = dayShift(day, 1);
const londonMidnightOf = dd => { for (const h of [-1, 0]) { const ms = RealDate.parse(dd + 'T00:00:00Z') + h * 3600e3;
  const s = new RealDate(ms).toLocaleString('en-GB', { timeZone: 'Europe/London', hour12: false }); if (s.includes(', 00:00')) return ms; } throw new Error('tz'); };
const londonMidnight = londonMidnightOf(day), dayEnd = londonMidnightOf(nextDay);
const warm = londonMidnight - 3 * 3600e3;
const gz = f => fs.existsSync(f) ? zlib.gunzipSync(fs.readFileSync(f)).toString('utf8').split('\n').filter(Boolean) : null;
const plain = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : null;

// ---- the feed: the national berth log, the crossing's areas, by receive time ----
const srcs = new Set();
const framesOf = (d, need) => {
  const nat = gz(path.join(TDALL, `td-all-${d}.jsonl.gz`)) || plain(path.join(TDALL, `td-all-${d}.jsonl`));
  if (!nat || !nat.length || +JSON.parse(nat[0]).time > RealDate.parse(d + 'T00:10:00Z')) {
    if (need) throw new Error(`no national berth log for ${d} from its start in ${TDALL}`);
    srcs.add('NO national ' + d); return [];
  }
  srcs.add('national ' + d);
  const byRx = new Map();
  for (const l of nat) { const i = l.indexOf('"area_id":"'); if (i < 0 || !areas.has(l.substr(i + 11, 2))) continue;
    let r; try { r = JSON.parse(l); } catch (e) { continue; }
    const { rx, type, ...msg } = r; if (!byRx.has(rx)) byRx.set(rx, []); byRx.get(rx).push({ [type]: msg }); }
  return [...byRx.entries()].map(([rx, w]) => ({ ms: RealDate.parse(rx), body: JSON.stringify(w) }));
};
const td = [...framesOf(prevDay, false), ...framesOf(day, true)].filter(e => e.ms >= warm && e.ms < dayEnd).sort((a, b) => a.ms - b.ms);
const end = Math.min(dayEnd, td.length ? td[td.length - 1].ms + 60e3 : dayEnd, opt.stop ? RealDate.parse(day + 'T' + opt.stop + 'Z') : Infinity);
const scoreFrom = londonMidnight;

// ---- truth: the real barrier, and the trains that crossed ----
const bevAll = [];
for (const d of [prevDay, day, nextDay]) {
  const lines = gz(path.join(SCLASS, `barrier-${d}.jsonl.gz`)) || plain(path.join(SCLASS, `barrier-${d}.jsonl`)); if (!lines) continue;
  for (const l of lines) { const x = JSON.parse(l); if (x.crossing === LB.crossing) bevAll.push(x); }
}
bevAll.sort((a, b) => RealDate.parse(a.feedTime || a.ts) - RealDate.parse(b.feedTime || b.ts));
const eps = [];
{ let ph = null, cur = null;
  for (const x of bevAll) { const ms = RealDate.parse(x.feedTime || x.ts), up = !!x.raised, dn = !!x.lowered;
    const nph = up ? 'up' : dn ? 'down' : (ph === 'down' || ph === 'raising') ? 'raising' : 'lowering';
    const isDown = nph === 'down' || nph === 'lowering';
    if (isDown && !cur) cur = { lower: ms };
    if (!isDown && cur) { cur.up = ms; eps.push(cur); cur = null; }
    ph = nph; } }
eps.sort((a, b) => a.lower - b.lower);
const truthDays = new Set([prevDay, day, nextDay].filter(d => fs.existsSync(path.join(SCLASS, `barrier-${d}.jsonl.gz`)) || fs.existsSync(path.join(SCLASS, `barrier-${d}.jsonl`))));
if (!truthDays.has(day) && LB.crossing) throw new Error(`no barrier log for ${day} in ${SCLASS}`);
const clears = [];
for (const f of td) { if (!f.body.includes('"CA_MSG"')) continue;
  for (const w of JSON.parse(f.body)) { const m = w.CA_MSG; if (!m) continue; const dir = CLEAR[`${m.area_id}:${m.from}>${m.to}`];
    if (dir) clears.push({ hc: m.descr, dir, ms: Number(m.time) }); } }
for (const c of clears) c.ep = eps.find(e => c.ms >= e.lower && c.ms <= e.up) || null;
for (const e of eps) e.trains = clears.filter(c => c.ep === e);
for (const x of bevAll) { const ms = RealDate.parse(x.ts); if (ms >= warm && ms < dayEnd) td.push({ ms, bar: x }); }
td.sort((a, b) => a.ms - b.ms);

// ---- the engine ----
const eng = new BerthFirstEngine(id, def, routesFile);
silence(() => eng.restoreFromLog([]));
// Timetables as production loads them: the previous day's parse until the 04:00 London refresh (+2 min to parse and
// load), then the day's. The engine stamps each entry with the date it is loaded on (= the date it was parsed for).
const SCHED_SWITCH = londonMidnight + 4 * 3600e3 + 120e3;
let republishAt = null, vi = 0;
const vstpFeed = [], tt = { publishes: 0, vstpMsgs: 0, vstpEntries: 0, error: null, history: null };
const { parseScheduleFile } = require(B('src/schedule-parser'));
const { berthFirstTimetables } = require(B('src/timetable-publish'));
const { VstpStore } = require(B('src/vstp'));
const { stillListed, hasStarts } = require('./cancelled-rows');
const parseFor = async d => { const f = path.join(TT_DIR, `cif-${d}.json.gz`); if (!fs.existsSync(f)) return null;
  NOW = londonMidnightOf(d) + 4 * 3600e3; const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {};
  try { return await parseScheduleFile(f, { [id]: def }); } finally { console.warn = w; console.log = l; console.error = e; } };
const schedPrev = await parseFor(prevDay), sched = await parseFor(day);
if (!sched) throw new Error(`no timetable ${TT_DIR}/cif-${day}.json.gz`);
const vstpStore = new VstpStore();
for (const d of [dayShift(day, -3), dayShift(day, -2), prevDay, day]) {
  const lines = gz(path.join(VSTP_DIR, `vstp-${d}.jsonl.gz`)) || plain(path.join(VSTP_DIR, `vstp-${d}.jsonl`)) || [];
  for (const l of lines) { try { const r = JSON.parse(l); if (r && r.msg && r.rx) vstpFeed.push({ ms: RealDate.parse(r.rx), msg: r.msg }); } catch (e) { /* half line */ } }
}
vstpFeed.sort((a, b) => a.ms - b.ms);
while (vi < vstpFeed.length && vstpFeed[vi].ms <= warm) vstpStore.add(vstpFeed[vi++].msg);
// The trains cancelled on the day, or changed to start beyond the crossing, as the server hears of them; the ones booked here are followed (cx.trains) for the
// record's `cancelled`: how long each was still on the page once it was cancelled and the berths did not have it.
const cx = { feed: [], i: 0, store: null, trains: new Map(), looked: new Set(), days: 0 };
if (!opt['no-cancellations']) {
  for (const d of [dayShift(day, -2), prevDay, day]) {
    const f = path.join(opt.logs, 'cancellations', `cancellations-${d}.jsonl`), lines = gz(`${f}.gz`) || plain(f);
    if (lines) { if (hasStarts(lines)) cx.days++; for (const l of lines) { try { cx.feed.push(JSON.parse(l)); } catch (e) { /* half line */ } } }
  }
  cx.feed.sort((a, b) => a.rx - b.rx);
  const { Cancellations } = require(B('src/cancellations'));
  cx.store = new Cancellations(new Set()); eng.cancellations = cx.store;
}
const hearCancellations = t => {
  while (cx.i < cx.feed.length && cx.feed[cx.i].rx <= t) {
    const { rx, ...rec } = cx.feed[cx.i++], ch = cx.store.apply(rec, rx);
    if (ch && ch.uid) for (const e of silence(() => eng.cancellationChanged(ch.uid))) {
      if (e.serviceDate !== ch.day) continue;
      const k = `${ch.uid}|${ch.day}|${e.legIndex || 0}`, off = cx.store.covers(e);
      if (off && !cx.trains.has(k)) cx.trains.set(k, { headcode: e.headcode, uid: ch.uid, direction: e.direction, booked: londonMidnightOf(ch.day) + e.estimatedCrossingMins * 60e3, cancelled: rx, ...(ch.starts !== undefined ? { starts: true } : {}), reinstated: null, listedSecs: 0 });
      else if (!off && cx.trains.has(k)) cx.trains.get(k).reinstated = rx;
      else if (off) cx.trains.get(k).reinstated = null;
    }
  }
};
let base = schedPrev || sched;
const publishTT = b => { if (b) base = b; const bf = silence(() => berthFirstTimetables(base, vstpStore.list(), { [id]: def })); const x = bf.byCrossing[id] || { trains: [], days: null };
  if (cx.store) silence(() => require(B('src/cancellations')).follow(cx.store, { [id]: x }, path.join(opt.logs, 'cancellations'), NOW));
  silence(() => eng.updateScheduleTrains(x.trains, x.days)); tt.publishes++; tt.vstpEntries = bf.vstpEntries; if (bf.error) tt.error = bf.error; };
NOW = warm; publishTT();
hearCancellations(warm);
let schedSwitched = !schedPrev;
if (HIST_DIR) {
  const runLog = require(B('src/run-log'));
  const recs = (runLog.readRecent(HIST_DIR, warm).get(id) || []).filter(r => Math.max(0, r.crossedAt || 0, ...(r.berths || []).map(b => b[1])) + 30 * 60e3 < warm);
  silence(() => eng.loadRunHistory(recs));
  tt.history = { records: recs.length, visits: eng.history.visits };
}
// ---- Darwin's board ----
let dw = null;
if (DARWIN) {
  const DT = require(B('src/darwin-table')), { DarwinBoard } = require(B('src/darwin-board'));
  const from = warm - DT.REBUILD_HOURS * 3600e3;
  const lines = gz(DARWIN).map(l => JSON.parse(l)).map(j => ({ ms: RealDate.parse(j.rx), d: j.d })).filter(x => x.ms >= from && x.ms <= end);
  const table = new DT.DarwinTable();
  let di = 0;
  NOW = warm; while (di < lines.length && lines[di].ms <= warm) { table.apply(lines[di].d, lines[di].ms); di++; }
  table.prune(warm);
  const get = p => { const u = new URL(p, 'http://local');
    const tpls = (u.searchParams.get('tpl') || '').split(',').filter(t => /^[A-Z0-9]{1,8}$/.test(t)).slice(0, 5000);
    return Promise.resolve(JSON.parse(JSON.stringify(table.answer(tpls, Number(u.searchParams.get('since')) || 0, NOW)))); };
  const board = new DarwinBoard({ get, log: () => {} });
  const wants = typeof eng.boardStations === 'function' ? eng.boardStations() : [];
  board.setStations(wants);
  dw = { table, lines, di, board, wants, nextPoll: warm, nextPrune: Math.ceil(warm / 3600e3) * 3600e3, polls: 0, deliveries: 0, warmApplied: di };
}
const emitted = {};
for (const ch of ['sighting', 'berth']) L.on(ch, s => { const k = ch + ':' + (s.event || '?'); emitted[k] = (emitted[k] || 0) + 1; eng.recordTdEvent(s); });
L.on('heartbeat', hb => { emitted.heartbeat = (emitted.heartbeat || 0) + 1; if (typeof eng.recordTdHeartbeat === 'function') eng.recordTdHeartbeat(hb); });

const BANDS = [[-Infinity, 0, 'now'], [0, 60, '0-1m'], [60, 120, '1-2m'], [120, 300, '2-5m'], [300, 480, '5-8m'], [480, 600, '8-10m'], [600, 1200, '10-20m'], [1200, 3600, '20-60m']];
const band = s => { for (const [a, b, n] of BANDS) if (s >= a && s < b) return n; return null; };
const r = { nextCloseCby: {}, fcRows: {}, nextClose: {}, nextCloseC: {}, nextOpen: {}, pageClosed1: [], pageNotOpen1: [], c1: null, n1: null, tl: [], unavail: [], uCur: null, invTicks: 0, stood: [] };
// Rich's order of importance per band (grouping rule 14; e = shown - real, s):
//   close: m1 = barrier down more than 30 s BEFORE the time shown (e > 30), m3 = more than 60 s after it (e < -60);
//   open:  m1 = still down more than 10 s after the time shown (e < -10), m3 = up more than 10 s before it (e > 10).
const acc = (o, bn, e, lateIsPositive) => { const x = o[bn] || (o[bn] = { n: 0, abs: 0, bias: 0, w30: 0, late60: 0, m1: 0, m3: 0 }); x.n++; x.abs += Math.abs(e); x.bias += e; if (Math.abs(e) <= 30) x.w30++; if (lateIsPositive ? e > 60 : e < -60) x.late60++;
  if (lateIsPositive) { if (e > 30) x.m1++; if (e < -60) x.m3++; } else { if (e < -10) x.m1++; if (e > 10) x.m3++; } };
let ti = 0, pageP = null, pageAt = -Infinity;
const d3 = [], glast = new Map(), gclear = [], gdown = [], clearsByMs = clears.slice().sort((x, y) => x.ms - y.ms); let gci = 0, gdi = 0;

// ---- the server's stream and the page's side ----
const ship = { msgs: { snapshot: 0, change: 0, hb: 0 }, bytes: 0, checks: 0, checkMs: 0, apiMs: 0, mismatch: 0, mismatchEx: [] };
const { CrossingStream, pageView: PV } = require(B('src/push'));
const stream = new CrossingStream(id, { getApiState: lim => { const w0 = process.hrtime.bigint(); const res = silence(() => eng.getApiState(lim)); ship.apiMs += Number(process.hrtime.bigint() - w0) / 1e6; return res; } });
const pst = STREAM.create();
const closuresDump = opt['closures-dump'] ? require('./page-dump').writer(opt['closures-dump']) : null;
const shipRes = { writableLength: 0, end() {}, write(text) {
  ship.bytes += text.length;
  for (const block of text.split('\n\n')) { const m = block.match(/^event: (\w+)\ndata: (.*)$/s); if (!m) continue;
    ship.msgs[m[1]]++; if (m[1] === 'change') tallyWhy(JSON.parse(m[2]));
    if (STREAM.apply(pst, m[1], JSON.parse(m[2]), NOW)) { pageP = PREDICT.buildClosures(STREAM.data(pst).upcomingClosures, {}); pageAt = NOW; if (closuresDump) closuresDump.page(NOW, pageP); } }
  return true; } };
// What each change message carried: the closure fields (or whole), moved/gone trains, count, n.
ship.why = {}; ship.whyMsg = {}; ship.fieldMoves = {};
function tallyWhy(msg) {
  const keys = new Set();
  for (const e of msg.c || []) { if (e.trains) { keys.add('whole'); continue; }
    for (const k of Object.keys(e)) if (k !== 'i') { keys.add(k);
      if (['start', 'predictedStart', 'end'].includes(k) && pst.closures[e.i] && pst.closures[e.i][k] && e[k]) {
        const d = Math.round((RealDate.parse(e[k]) - RealDate.parse(pst.closures[e.i][k])) / 1000) - Math.round((NOW - pst.at) / 1000);
        const fl = pst.closures[e.i]; const tag = `${k} ${d > 0 ? '+' : ''}${Math.max(-5, Math.min(5, d))}s ${fl.closeConfirmed ? 'conf' : ''}${fl.barrier || ''}`;
        ship.fieldMoves[tag] = (ship.fieldMoves[tag] || 0) + 1; } } }
  for (const k of ['p', 'gone', 'count', 'n', 'unavailable']) if (k in msg) keys.add(k);
  for (const k of keys) ship.why[k] = (ship.why[k] || 0) + 1;
  const sig = [...keys].sort().join('+'); ship.whyMsg[sig] = (ship.whyMsg[sig] || 0) + 1;
}
const shipCheck = ms => { const w0 = process.hrtime.bigint(); stream.check(ms); ship.checkMs += Number(process.hrtime.bigint() - w0) / 1e6; ship.checks++; };
// Does the page hold what the server has, at ms? Times to within 1 s, each clock-bound one moved on to ms.
function shipSame(ms) {
  const sv = PV(silence(() => eng.getApiState(6))), d = STREAM.data(pst);
  const sAge = sv.ref != null ? ms - sv.ref : 0, pAge = ms - pst.at;
  const tm = (c, f, age) => { const v = c[f]; if (!v) return null; const sl = f === 'start' ? c.startMin : f === 'predictedStart' ? (c.closeMin || (c.closePending && !c.closeBehind)) : f === 'end' ? ((c.openMin || c.holdingOpen) && !c.openUnknown) : false;
    if (f === 'end' && c.openUnknown) return 'U'; return RealDate.parse(v) + (sl ? age : 0); };
  if (sv.closures.length !== d.upcomingClosures.length) return 'n ' + sv.closures.length + '/' + d.upcomingClosures.length;
  if (sv.closureCount !== d.closureCount) return 'count';
  if (JSON.stringify(sv.unavailable) !== JSON.stringify(d.unavailable)) return 'unavailable';
  for (let i = 0; i < sv.closures.length; i++) { const a = sv.closures[i], b = d.upcomingClosures[i];
    for (const f of ['start', 'predictedStart', 'end']) { const x = tm(a, f, sAge), y = tm(b, f, pAge);
      if (x === 'U' || y === 'U' ? x !== y : (x == null) !== (y == null) || Math.abs(x - y) > 1000) return `${i}.${f} ${x === 'U' ? x : new RealDate(x).toISOString().slice(11, 19)} vs ${y === 'U' ? y : new RealDate(y).toISOString().slice(11, 19)}`; }
    for (const f of ['closeConfirmed', 'closePending', 'holdingOpen', 'barrier', 'openUnknown', 'startMin', 'closeMin', 'openMin', 'closeBehind', 'closePendingReason']) if ((a[f] || null) !== (b[f] || null)) return `${i}.${f}`;
    const tk = c => JSON.stringify((c.trains || []).map(t => { const { bestTime, tdSeenAt, ...rest } = t; return rest; }));
    if (tk(a) !== tk(b)) return `${i}.trains`; }
  const pk = x => JSON.stringify(x.map(p => [p.id, p.berth, p.state, p.label]).sort());
  if (pk(sv.positions) !== pk(d.positions)) return 'positions';
  return null;
}
const pageDump = opt['page-dump'] ? String(opt['page-dump']).split(',') : [];

// ---- run ----
for (let t = warm; t <= end; t += TICK) {
  NOW = t;
  while (ti < td.length && td[ti].ms <= t) { const f = td[ti++]; NOW = f.ms; if (f.bar) silence(() => eng.recordBarrierEvent(f.bar)); else silence(() => L._processMessageForTest(f.body));
    if (stream.clients.size) { silence(() => eng._recompute()); shipCheck(f.ms); }
    NOW = t; }
  while (vi < vstpFeed.length && vstpFeed[vi].ms <= t) { const v = vstpFeed[vi++]; tt.vstpMsgs++; if (vstpStore.add(v.msg) && republishAt == null) republishAt = v.ms + 15e3; }
  hearCancellations(t);
  if (!schedSwitched && t >= SCHED_SWITCH) { schedSwitched = true; vstpStore.prune(day); publishTT(sched); }
  if (republishAt != null && t >= republishAt) { republishAt = null; publishTT(); }
  if (dw) {
    while (dw.di < dw.lines.length && dw.lines[dw.di].ms <= t) { const x = dw.lines[dw.di++]; dw.table.apply(x.d, x.ms); }
    if (t >= dw.nextPrune) { dw.table.prune(t); dw.nextPrune += 3600e3; }
    if (t >= dw.nextPoll) { dw.nextPoll += 10e3; dw.polls++;
      const { changed } = await dw.board.poll(t);
      if (changed.length && dw.wants.some(x => changed.includes(x))) { const rows = dw.board.rowsFor(dw.wants); silence(() => eng.updateDarwinBoard(rows)); dw.deliveries++; } }
  }
  silence(() => eng._recompute());
  if (!stream.clients.size && t >= scoreFrom - 600e3) stream.add(shipRes, t);
  else if (stream.clients.size) shipCheck(t);
  if (t < scoreFrom) continue;
  if (pageDump.length) { const hhmmss = new RealDate(t).toISOString().slice(11, 19);
    if (pageDump.includes(hhmmss)) { const api6 = silence(() => eng.getApiState(6));
      fs.writeFileSync(outFile.replace(/\.json$/, '') + '.page-' + hhmmss.replace(/:/g, '') + '.json',
        JSON.stringify({ at: new RealDate(t).toISOString(), api: api6, view: PV(api6), stream: STREAM.data(pst) }, null, 1)); } }
  { const why = shipSame(t); if (why) { ship.mismatch++; if (ship.mismatchEx.length < 20) ship.mismatchEx.push(new RealDate(t).toISOString().slice(11, 19) + ' ' + why); } }
  const st = silence(() => eng.getApiState(6));   // the page's six rows, as it is served: asking for more has the whole day worked out every second (lookAhead)
  if (cx.trains.size) {
    const rows = l => [...l.upcomingClosures.flatMap(c => c.trains), ...((l.berthFirst && l.berthFirst.forecast) || [])];
    const linked = new Set([...eng.links.keys()].map(x => x.uid));   // the timetable entries of the trains the berths have
    const off = [...cx.trains.values()].filter(c => !c.reinstated && !linked.has(c.uid)), onPage = rows(st);
    for (const c of off) if (stillListed(c, onPage)) c.listedSecs += TICK / 1000;
    // once for each, 10 s after it was cancelled: nor may it be further down, on the list behind "Show more"
    const due = off.filter(c => !cx.looked.has(c) && t >= c.cancelled + 10e3); if (due.length) {
      const all = rows(silence(() => eng.getApiState(40))); for (const c of due) { cx.looked.add(c); if (stillListed(c, all)) c.listedSecs = Math.max(c.listedSecs, 10); } }
  }
  // trains standing still on their way in, near or past their time: how the page shows each (launch check 15)
  for (const x of (st.berthFirst && st.berthFirst.forecast) || []) { if (!x.standing || x.runSecs == null || !x.expectedClose) continue;
    const [f] = PREDICT.parseForecast([x]), look = PREDICT.forecastLook(f, t);
    if (x.state === 'notYetSeen' || f.at.getTime() - t <= PREDICT.NOT_SEEN_MS) r.stood.push([t, x.headcode, x.direction, look, f.at.getTime()]); }
  const u = st.unavailable ? st.unavailable.reason : null;
  if (u !== (r.uCur ? r.uCur[2] : null)) { if (r.uCur) { r.uCur[1] = t; r.unavail.push(r.uCur); } r.uCur = u ? [t, null, u] : null; }
  const P = pageP, SL = (x, age) => PREDICT.slideMinimums ? PREDICT.slideMinimums(x, age) : x;
  const pg = PREDICT.derive(SL(P, t - pageAt), new Date(), t - pageAt);
  for (let s1 = t; s1 < t + TICK; s1 += 1000) { const q = PREDICT.derive(SL(P, s1 - pageAt), new RealDate(s1), s1 - pageAt);
    const pc = q.status === 'CLOSED', pn = q.status !== 'OPEN';
    if (pc && r.c1 === null) r.c1 = s1; if (!pc && r.c1 !== null) { r.pageClosed1.push([r.c1, s1]); r.c1 = null; }
    if (pn && r.n1 === null) r.n1 = s1; if (!pn && r.n1 !== null) { r.pageNotOpen1.push([r.n1, s1]); r.n1 = null; } }
  const ms2 = x => x ? Math.round(x.getTime() / 1000) : 0;
  r.tl.push([Math.round(t / 1000), u ? 'U' + u[0] : pg.status[0] + pg.status.slice(-1), ms2(pg.nextCloseTime), ms2(pg.nextOpenTime),
    st.upcomingClosures.slice(0, 2).map(p => [Math.round(RealDate.parse(p.predictedStart || p.start) / 1000), Math.round(RealDate.parse(p.end) / 1000),
      (p.closeConfirmed ? 1 : 0) + (p.holdingOpen ? 2 : 0), p.trains.map(x => `${x.headcode}${(x.direction || '?')[0]}/${x.source}`).join(',')])]);
  { const ps = st.upcomingClosures; for (let i = 1; i < ps.length; i++) if (RealDate.parse(ps[i].predictedStart || ps[i].start) < RealDate.parse(ps[i - 1].end)) { r.invTicks++; break; } }
  if (eng.groupOfId) for (const v of eng.view || []) { const g = eng.groupOfId.get(v.id); if (g) glast.set(v.id, [v.headcode, g.dir, g.type, g.down ? g.down.group : null, g.close ? g.close.berth : null, g.close ? g.close.offsetSecs : null, Math.round(t / 1000)]); }
  // The groups every train had at the moment the real barrier came down for a closure (read only): the barrier-down
  // group that decided the close shown until then. Barrier up: each crossing train's groups when it crossed. The live
  // side of the group check (tools/replay/score.js compares them with the tool's group for the same closure).
  while (gdi < eps.length && eps[gdi].lower <= t + TICK) { const e = eps[gdi++];   // the last second before the barrier event if (e.lower < scoreFrom || !eng.groupOfId) continue;
    const rows = [];
    for (const v of eng.view || []) { const g = eng.groupOfId.get(v.id); if (!g || !v.dir) continue;
      rows.push([v.label || v.headcode || '', v.dir, g.type, g.down ? g.down.group : null, (v.headcodes || []).join('/')]); }
    gdown.push([Math.round(e.lower / 1000), rows]); }
  while (gci < clearsByMs.length && clearsByMs[gci].ms <= t) { const c = clearsByMs[gci++]; if (c.ms < scoreFrom || !eng.groupOfId) continue;
    const v = (eng.view || []).find(x => x.dir === c.dir && (x.label === c.hc || x.headcode === c.hc || (x.headcodes || []).includes(c.hc)) && eng.groupOfId.get(x.id));
    const g = v ? eng.groupOfId.get(v.id) : null;
    gclear.push([c.hc, c.dir, Math.round(c.ms / 1000), g ? g.type : null, g && g.down ? g.down.group : null, g && g.up ? g.up.group : null]); }
  // next close / next open vs the real barrier (next close only when neither the page's engine nor the barrier is mid-closure)
  const truthCur = eps.find(e => e.lower <= t && t < e.up), truthNext = eps.find(e => e.lower > t);
  const cur = st.currentClosure, nxt = st.nextClosure;
  if (!cur && !truthCur && truthNext && nxt) { const bn = band((truthNext.lower - t) / 1000); if (bn) acc(r.nextClose, bn, (RealDate.parse(nxt.predictedStart || nxt.start) - truthNext.lower) / 1000, true); }
  if (!cur && !truthCur && truthNext) {
    const nb = nxt ? RealDate.parse(nxt.predictedStart || nxt.start) : Infinity;
    const fc = ((st.berthFirst && st.berthFirst.forecast) || []).map(f => f.expectedClose && RealDate.parse(f.expectedClose)).filter(x => x && x > t);
    const best = Math.min(nb, ...fc); const bn = band((truthNext.lower - t) / 1000);
    // every scored second: [sec, band, closure err, shown err, real down, its trains, next closure's trains, forecast row]
    if (Number.isFinite(best) && bn) { const fr3 = best === nb ? null : ((st.berthFirst && st.berthFirst.forecast) || []).find(x => x.expectedClose && RealDate.parse(x.expectedClose) === best);
      d3.push([Math.round(t / 1000), bn, Number.isFinite(nb) ? Math.round((nb - truthNext.lower) / 1000) : null, Math.round((best - truthNext.lower) / 1000),
        new RealDate(truthNext.lower).toISOString().slice(11, 19), (truthNext.trains || []).map(c => c.hc + c.dir[0]).join('+'), nxt ? nxt.trains.map(x => x.headcode + (x.direction || '?')[0]).join('+') : null,
        fr3 ? [fr3.headcode, fr3.direction, fr3.timeFrom || null, fr3.boardStation || null, fr3.boardDeparture ? fr3.boardDeparture.slice(11, 19) : null, fr3.boardKind || null,
          fr3.expectedClose.slice(11, 19), fr3.closeMin ? 1 : 0, fr3.state, fr3.group || null, fr3.uid || null, fr3.source || null] : null]); }
    if (Number.isFinite(best) && bn) acc(r.nextCloseC, bn, (best - truthNext.lower) / 1000, true);
    if (Number.isFinite(best) && bn) { const fr = best === nb ? null : ((st.berthFirst && st.berthFirst.forecast) || []).find(x => x.expectedClose && RealDate.parse(x.expectedClose) === best);
      const src = !fr ? 'closure' : fr.timeFrom === 'board' ? 'board' : fr.timeFrom === 'timetable' ? 'timetable' : 'forecast';
      acc(r.nextCloseCby[src] || (r.nextCloseCby[src] = {}), bn, (best - truthNext.lower) / 1000, true); } }
  for (const x of (st.berthFirst && st.berthFirst.forecast) || []) { const k = x.timeFrom || 'none'; r.fcRows[k] = (r.fcRows[k] || 0) + TICK / 1000; }
  const tg = truthCur || truthNext, sp = cur || nxt;
  if (tg && sp) { const bn = band((tg.up - t) / 1000); if (bn) acc(r.nextOpen, bn, (RealDate.parse(sp.end) - tg.up) / 1000, false); }
}
if (r.uCur) { r.uCur[1] = end; r.unavail.push(r.uCur); }
if (r.c1 !== null) r.pageClosed1.push([r.c1, end]); if (r.n1 !== null) r.pageNotOpen1.push([r.n1, end]);
global.Date = RealDate;
if (closuresDump) closuresDump.close(end);
if (!Object.keys(emitted).some(k => k.startsWith('berth'))) throw new Error('no berth events from the listener');

// ---- scoring ----
const inSp = (ms, sp) => sp.some(([a, b]) => ms >= a && ms < b);
const overlap = (a, b, sp) => { let s = 0; for (const [x, y] of sp) { const lo = Math.max(a, x), hi = Math.min(b, y); if (hi > lo) s += hi - lo; } return s; };
const W = [scoreFrom, end];
const dayEps = eps.filter(e => e.lower >= W[0] && e.lower < W[1]);
const dayClears = clears.filter(c => c.ms >= W[0] && c.ms < W[1]);
const ALLOW = 1000;   // feed-time seconds are whole
const downSp = eps.map(e => [Math.max(e.lower, W[0]), Math.min(e.up, W[1])]).filter(([a, b]) => b > a);
const pc = r.pageClosed1.map(([a, b]) => [Math.max(a, W[0]), Math.min(b, W[1])]).filter(([a, b]) => b > a);
const total = sp => sp.reduce((s, [a, b]) => s + b - a, 0);
// page DOWN while the barrier was up, by where: before a closure (early), after one (late open), or neither (phantom)
const downWhileUp = { early: 0, late: 0, phantom: 0, ex: [] };
for (const [a, b] of pc) {
  let s = a; const cuts = eps.filter(e => e.up + ALLOW > a && e.lower - ALLOW < b).sort((x, y) => x.lower - y.lower);
  const pieces = []; for (const e of cuts) { if (e.lower - ALLOW > s) pieces.push([s, e.lower - ALLOW, 'before', e]); s = Math.max(s, e.up + ALLOW); }
  if (s < b) pieces.push([s, b, 'after', null]);
  for (const [x, y, where, e] of pieces) {
    const prev = eps.filter(q => q.up <= x + ALLOW).pop(), nxtE = eps.find(q => q.lower >= y - ALLOW);
    const kind = where === 'before' && e && e.lower - y < 600e3 ? 'early' : prev && x - prev.up < 600e3 && Math.abs(x - (prev.up + ALLOW)) < 2000 ? 'late' : nxtE && nxtE.lower - y < 2000 ? 'early' : 'phantom';
    downWhileUp[kind] += y - x; if (y - x >= 30e3 && downWhileUp.ex.length < 30) downWhileUp.ex.push(`${new RealDate(x).toISOString().slice(11, 19)}+${Math.round((y - x) / 1000)}s ${kind}`); }
}
// barrier down while the page was not DOWN: at the start of a closure (page late), at its end (page opened early), in between
const notShown = { start: 0, end: 0, mid: 0, notSoonEither: 0 };
const pn = r.pageNotOpen1;
for (const [a, b] of downSp) {
  const inner = overlap(a, b, pc);
  if (inner >= b - a) continue;
  const ins = pc.filter(([x, y]) => y > a && x < b).map(([x, y]) => [Math.max(x, a), Math.min(y, b)]);
  if (!ins.length) { notShown.start += b - a; notShown.notSoonEither += (b - a) - overlap(a, b, pn); continue; }
  notShown.start += Math.max(0, ins[0][0] - a - ALLOW); notShown.end += Math.max(0, b - ins[ins.length - 1][1] - ALLOW);
  notShown.mid += (ins[ins.length - 1][1] - ins[0][0]) - total(ins);
  notShown.notSoonEither += Math.max(0, (b - a) - overlap(a, b, pn) - 2 * ALLOW);
}
// missed: a crossing train with the page not DOWN 20 s before its clear step (Portslade's measure), and whole closures the page never showed DOWN
const missedTrains = dayClears.filter(c => !inSp(c.ms - 20e3, r.pageClosed1)).map(c => `${c.hc}${c.dir[0]}@${new RealDate(c.ms).toISOString().slice(11, 19)}${c.ep ? '' : '(no barrier)'}`);
const missedEps = dayEps.filter(e => e.trains.length && overlap(e.lower, e.up, r.pageClosed1) === 0).map(e => `${new RealDate(e.lower).toISOString().slice(11, 19)} ${e.trains.map(c => c.hc + c.dir[0]).join('+')}`);
// Closing soon: page not OPEN for every second of [lower - X, lower]
const soon = { n: 0 }; for (const X of [0, 30, 60, 90]) soon['s' + X] = 0; const soonShort = [];
for (const e of dayEps) { if (e.lower - 90e3 < W[0] + 0) continue; soon.n++;
  for (const X of [0, 30, 60, 90]) if (pn.some(([x, y]) => x <= e.lower - X * 1000 && y >= e.lower - ALLOW)) soon['s' + X]++;
  if (!pn.some(([x, y]) => x <= e.lower - 90e3 && y >= e.lower - ALLOW) && soonShort.length < 40) { const g = pn.find(([x, y]) => y >= e.lower - ALLOW && x <= e.lower + 30e3);
    soonShort.push(`${new RealDate(e.lower).toISOString().slice(11, 19)} ${e.trains.map(c => c.hc + c.dir[0]).join('+') || '-'} lead ${g ? Math.round((e.lower - g[0]) / 1000) : 'none'}s`); } }
// The trains cancelled on the day that were booked here: when, whether they ran all the same, how long still on the page.
const cancelledOut = !cx.store ? null : { days: cx.days, messages: cx.feed.length, trains: [...cx.trains.values()].filter(c => c.booked >= W[0] && c.booked < W[1]).map(c => {
  const x = clears.filter(k => k.hc === c.headcode && k.dir === c.direction && k.ms - c.booked >= -40 * 60e3 && k.ms - c.booked <= 150 * 60e3).sort((a, b) => Math.abs(a.ms - c.booked) - Math.abs(b.ms - c.booked))[0];
  return { ...c, crossed: x ? x.ms : null }; }) };
// Standing trains: seconds shown each way, and against the real barrier for the train (its next crossing within 2 h): "Delayed"
// right = down 1 min or more after the time shown; a time kept, right = down within 2 min of it.
const standing = { delayed: 0, kept: 0, notSeen: 0, delayedScored: 0, delayedRight: 0, keptScored: 0, keptRight: 0 };
for (const [t, hc, dir, look, at] of r.stood) {
  const k = look === 'delayed' ? 'delayed' : look === 'forecast' ? 'kept' : 'notSeen'; standing[k] += TICK / 1000;
  const c = k === 'notSeen' ? null : clears.filter(q => q.hc === hc && q.dir === dir && q.ms > t && q.ms < t + 7200e3).sort((a, b) => a.ms - b.ms)[0];
  if (!c || !c.ep) continue;
  const late = (c.ep.lower - at) / 1000; standing[k + 'Scored'] += TICK / 1000; if (k === 'delayed' ? late >= 60 : Math.abs(late) <= 120) standing[k + 'Right'] += TICK / 1000;
}
const out = { crossing: id, day, definition: defFile, standing, cancelled: cancelledOut, tt26: tt, darwin: dw ? { file: DARWIN, lines: dw.lines.length, applied: dw.di, atWarm: dw.warmApplied, polls: dw.polls, deliveries: dw.deliveries, wants: dw.wants, board: dw.board.status(end) } : null,
  nextCloseCby: r.nextCloseCby, fcRows: r.fcRows, ship: { ...ship, hours: (end - scoreFrom) / 3600e3, stream: stream.stats }, live: true,
  barrierDistrusts: eng.barrierDistrusts || [], from: W[0], to: W[1], srcs: [...srcs], schedPrev: !!schedPrev, truthDays: [...truthDays], emitted, episodes: dayEps.length, trains: dayClears.length,
  clearsOutsideBarrier: dayClears.filter(c => !c.ep).length, barrierDownMin: +(total(downSp) / 60e3).toFixed(1),
  pageDownMin: +(total(pc) / 60e3).toFixed(1),
  downWhileUpSecs: { early: Math.round(downWhileUp.early / 1000), late: Math.round(downWhileUp.late / 1000), phantom: Math.round(downWhileUp.phantom / 1000) }, downWhileUpEx: downWhileUp.ex,
  notShownSecs: { start: Math.round(notShown.start / 1000), end: Math.round(notShown.end / 1000), mid: Math.round(notShown.mid / 1000), notSoonEither: Math.round(notShown.notSoonEither / 1000) },
  missedTrains, missedEps, soon, soonShort, invTicks: r.invTicks,
  nextClose: r.nextClose, nextCloseC: r.nextCloseC, nextOpen: r.nextOpen,
  unavail: r.unavail, unavailMin: +(r.unavail.reduce((x, [a, b]) => x + b - a, 0) / 60e3).toFixed(1),
  eps: dayEps.map(e => [Math.round(e.lower / 1000), Math.round(e.up / 1000), e.trains.map(c => `${c.hc}${c.dir[0]}@${Math.round(c.ms / 1000)}`).join(',')]),
  pageClosed1: r.pageClosed1.map(([a, b]) => [Math.round(a / 1000), Math.round(b / 1000)]), pageNotOpen1: r.pageNotOpen1.map(([a, b]) => [Math.round(a / 1000), Math.round(b / 1000)]),
  timeline: r.tl };
fs.writeFileSync(outFile, JSON.stringify(out));
fs.writeFileSync(outFile.replace(/\.json$/, '.d3.json'), JSON.stringify(d3));
fs.writeFileSync(outFile.replace(/\.json$/, '.glast.json'), JSON.stringify([...glast.values()]));
fs.writeFileSync(outFile.replace(/\.json$/, '.gclear.json'), JSON.stringify(gclear));
fs.writeFileSync(outFile.replace(/\.json$/, '.gdown.json'), JSON.stringify(gdown));
console.log(id, day, 'eps', out.episodes, 'trains', out.trains, 'missed', missedTrains.length, '/', missedEps.length, 'downWhileUp', JSON.stringify(out.downWhileUpSecs), 'notShown', JSON.stringify(out.notShownSecs),
  'soon0/30/60/90', [0, 30, 60, 90].map(X => (100 * soon['s' + X] / soon.n).toFixed(1)).join('/'), 'unavail', out.unavailMin, 'mismatch', ship.mismatch);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
