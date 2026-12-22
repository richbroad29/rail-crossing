#!/usr/bin/env node
'use strict';
/**
 * Writes the logic Rich set in the logic tool into a crossing definition's `groups` block (.scratch/yapton-logic tickets
 * 11 and 07). Groups are data, never code, and never hand-edited (Rich, 3 Dec: 1000s of crossings x 10s of groups): this
 * script is the only way a definition gets them, the same for every crossing.
 *
 * usage: node tools/write-logic.js <settings.json> <data.json> <ctx.json> --def <definition.json> --out <file>
 *          [--berths DATA2 --berths-ctx CTX2]   see `--berths` below
 *          [--holidays FILE]   GOV.UK bank-holidays.json (England and Wales): the day-type fact's holidays
 *
 *   settings.json  the tool's saved settings (db settings/<crossing>, version 4 or later: berths by id)
 *   data.json      the tool's data file for the crossing (tools/logic-data.js) — what the estimate tables and each
 *                  group's size are measured on
 *   ctx.json       its context file (--ctx of the same build): the seconds-to-cross table the train-ahead / other-way
 *                  facts are read with
 *   --def          the definition to add the block to; --out where to write the result (the definition is not changed
 *                  in place unless --out names it)
 *
 * Written per direction and train type: the type's own trigger, offset, lead and barrier-up lag (to the moment the
 * barrier STARTS rising: the tool's lag minus the crossing's measured rise, ticket 07; openAtRaise); each kept split
 * (barrier down: `down`, barrier up: `up`) as saved, each group's settings and size (closures on record whose every
 * condition it holds: the fallback ranks by it), and the estimate tables for reading a train's group before it reaches
 * the split's berth (src/groups/facts.js LIVE CONTEXT), measured on the data file's closures (anomalies left out, as
 * the tool leaves them out):
 *   tau     median seconds from entering each berth to entering the split's berth
 *   prevT   median seconds through the berth before the split's berth
 *   reach   from each berth, the share of trains that went on through each berth a condition names
 *   toDown  median seconds from entering each berth to the barrier coming down
 * And each group's TIMINGS (ticket 17; calculated by src/groups/timings.js, the module the logic tool shows them with —
 * nobody locks them, Rich 4 Dec), on the data file's last 30 days with its fallbacks and check, for every group whose
 * trigger + lead (barrier up: berth + lag) are locked, as the tool shows them:
 *   timings.to       the berth they are measured to: the group's trigger (barrier down) or barrier-up berth
 *   timings.berths   { berth id: [seconds straight from entering it to `to`, the usual seconds spent in it] } — every
 *                    berth the app can time a train in from which the group's trains (or, too few, the type's, then all
 *                    trains') reached `to`, worked out the same for every type (no-timetable trains' too, before the last
 *                    junction as anywhere: ticket 26 times them there); a third item where the timetable says which way a train goes at a junction
 *                    ahead: { fact: "calls:<TIPLOC>", yes: [seconds, stay], no: [seconds, stay] } (the app takes the side
 *                    its timetable entry says; no entry: the first two); barrier up, also { down: seconds from the
 *                    barrier starting down to the clear step, for a train in this berth at that moment }
 *   timings.board    barrier down: { TIPLOC: seconds from leaving that station (its last call before the crossing) to
 *                    `to` } — the live departure board's step
 *   timings.crossing barrier down: { share, before, after } — where the train crosses between the timing points booked
 *                    either side (TIPLOCs): booked(before) + share x (booked(after) - booked(before)) is its crossing
 *   timings.after    barrier down: { berth id: seconds from entering it to the barrier coming down } for berths entered
 *                    AFTER the trigger, before crossing (may be negative): a train's close is never later than the newest
 *                    one it has entered says (timings.js pastTrigger; the engine's guard, Portslade 11 Dec)
 *   timings.from    what they were measured on: the group's closures in the window, how many berths came from where,
 *                    how many the check switched to the type's
 * A split's groups carry their own; a type without a split carries its own under the type (`timings.down` / `.up`).
 * A group's saved setting may say `timedAs: { group, berths: [id, ...] }` (Portslade, 22 Dec 2026): from those berths its
 * trains are timed as that other group's of the same split and trigger. For a station whose stop is made in the berth
 * before the trigger: the signaller can bring the barrier down while the train still stands there, so its stop is not
 * waited for (Aldrington: the stopping group's trains take the non-stopping group's timing, and it slides while they stand).
 * --berths FILE --berths-ctx FILE: berth timings for berths no train of the data file was seen in, from a
 * second data file of the same crossing: the same calculation, on days with no barrier record or with an area the first
 * file's logs lack. A berth timing is seconds between two berths, so it needs no barrier times.
 * Refuses (exit 1) settings that are not complete and locked, or that name what the data file doesn't have.
 */
const fs = require('fs');
const path = require('path');
const F = require('../src/groups/facts');
const TM = require('../src/groups/timings');

const MIN_N = 5;   // a median or share from fewer trains is not written (the app then treats the estimate as unknown)

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else pos.push(argv[i]); }
  return { pos, opt };
}
const med = a => { if (!a || a.length < MIN_N) return null; const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const push = (m, k, v) => { let a = m.get(k); if (!a) m.set(k, a = []); a.push(v); };

// The closures whose deciding train is of direction di and type ti: barrier down by the first train, barrier up by the last.
function closuresOf(D, di, ti, mode, skipAnomalies) {
  const out = [];
  D.closures.forEach((c, ci) => {
    if (!c[2] || (skipAnomalies && (c[8] & 5))) return;
    const by = mode === 'open' && c[4] ? 'open' : 'close', t = by === 'open' ? c[4] : c[3];
    if (t && t[0] === di && t[1] === ti) out.push({ c, ci, by, t });
  });
  return out;
}
const firstStrikes = t => { const m = new Map(); for (let j = 5; j < t.length; j += 2) if (!m.has(t[j])) m.set(t[j], t[j + 1]); return m; };

// The estimate tables for one split (see the header), from its type's closures.
function estimatesFor(D, list, sp) {
  const A = F.berthPos(D, sp.atBerth);
  const Xs = [...new Set(Object.values(sp.kind === 'rules' ? sp.conds : {}).flat().map(cd => cd.fact).filter(f => /^passes:/.test(f)).map(f => f.slice(7)))];
  const Xp = Xs.map(x => [x, F.berthPos(D, x)]).filter(([, p]) => p != null);
  const tau = new Map(), toDown = new Map(), reachN = new Map(), prev = [];
  for (const { t } of list) {
    const fs1 = firstStrikes(t);
    for (const [b, s] of fs1) if (s < 0) push(toDown, b, -s);
    if (A != null && fs1.has(A)) {
      const sA = fs1.get(A);
      for (const [b, s] of fs1) if (s < sA) push(tau, b, sA - s);
      for (let j = 5; j < t.length; j += 2) if (t[j] === A) { if (j > 5) prev.push(sA - t[j - 1]); break; }
    }
    for (const [x, p] of Xp) for (const [b, s] of fs1) {
      const k = `${b}|${x}`, r = reachN.get(k) || [0, 0]; r[0]++; if (fs1.has(p) && fs1.get(p) > s) r[1]++; reachN.set(k, r);
    }
  }
  const byId = m => { const o = {}; for (const [b, a] of m) { const v = med(a); if (v != null) o[D.berths[b]] = v; } return o; };
  const reach = {};
  for (const [k, [n, y]] of reachN) {
    if (n < MIN_N) continue;
    const [b, x] = [Number(k.slice(0, k.indexOf('|'))), k.slice(k.indexOf('|') + 1)], id = D.berths[b];
    (reach[id] || (reach[id] = {}))[x] = Math.round((y / n) * 1000) / 1000;
  }
  return { tau: byId(tau), prevT: med(prev), reach, toDown: byId(toDown) };
}

// Each group's size: the type's closures (every one on record, as the tool counts them) whose every condition it holds.
function sizesFor(D, CX, list, sp) {
  const cs = F.compileSplit(sp, null), A = F.berthPos(D, sp.atBerth) ?? -1, n = {};
  for (const { c, ci, by } of list) {
    const it = F.itemOf(D, CX, c, ci, by, A);
    const g = cs.groups.find(gg => gg.conds.every(cd => cd.fact && cd.keys.has(F.keyFor(cd.fact.value(it), cd.bins))));
    if (g) n[g.id] = (n[g.id] || 0) + 1;
  }
  return n;
}

// The tool's membership of a closure in a kept split's groups (logic tool index.html groupOf, ticket 11): facts.js's own
// matching — the first group whose every condition holds, else the group with the most trains of the type on record.
function membership(D, CX, sp, all) {
  const cs = F.compileSplit(sp, null), A = F.berthPos(D, sp.atBerth) ?? -1, trains = sizesFor(D, CX, all, sp);
  for (const g of cs.groups) g.trains = trains[g.id] || 0;
  const of = new Map();
  for (const { c, ci, by } of all) of.set(ci, cs.groups.length ? F.groupOfRecord(cs, F.itemOf(D, CX, c, ci, by, A)).group : (sp.groups || [])[0]);
  return of;
}

// Berths the app can time trains in on direction di (on its learned routes, or the clear step's), as the tool reads them
// (rules.js canTime: the data file's onRoute). The same for every type: trains with no timetable entry are timed from
// any berth outside the last junction where their past runs or their type's share say they cross (ticket 26), so their
// berths before it are no longer left out (the tool's grey, retired 7 Dec).
function berthTests(D, di) {
  const d = D.dirs[di], on = d.onRoute || null, ct = D.berths.indexOf(d.clear.to);
  const canTime = b => !on || Object.prototype.hasOwnProperty.call(on, D.berths[b]) || b === ct;
  return { canTime };
}

// One group's timings (see the header), or null when its settings aren't locked or name a berth the data doesn't have.
// D: the data file as the timings are fitted (timings.js fitView); full: the whole file, for Darwin's board steps.
function timingsFor(D, { di, ti, mode, inGroup, skip, set, full = null }) {
  const lk = set.locked || {}, tgt = mode === 'close' ? set.close : set.open;
  if (!(mode === 'close' ? lk.close && lk.lead && tgt && set.lead != null : lk.open && tgt && tgt.lag != null)) return null;
  const T = D.berths.indexOf(tgt.berth); if (T < 0) return null;
  const add = mode === 'close' ? tgt.offset : tgt.lag, { canTime } = berthTests(D, di);
  const pops = TM.populations(D, { dirIdx: di, typeIdx: ti, mode, inGroup, skip });
  const L = TM.berthLadder(D, pops, { mode, target: T, add, canTime });
  const berths = {}, sources = {};
  let routes = 0;
  for (const r of L.rows) {
    if (r.secs == null) continue;
    berths[D.berths[r.b]] = [r.secs, r.stay != null ? r.stay : 0];
    // where the timetable says which way it goes at a junction ahead: each way's timing (ticket 17, Rich 5 Dec)
    // and (barrier up) for a train in the berth when the barrier started down, the seconds from then to the clear step
    const extra = {};
    if (r.route) { Object.assign(extra, { fact: r.route.fact, yes: [r.route.yes.secs, r.route.yes.stay], no: [r.route.no.secs, r.route.no.stay] }); routes++; }
    if (r.fromDown && r.fromDown.med != null) extra.down = r.fromDown.med;
    if (Object.keys(extra).length) berths[D.berths[r.b]].push(extra);
    sources[r.source] = (sources[r.source] || 0) + 1;
  }
  const out = { to: tgt.berth, berths };
  if (mode === 'close') {
    const darwin = full ? TM.darwinPopulations(full, { dirIdx: di, typeIdx: ti, mode, inGroup }) : null;
    const B = TM.boardStep(D, pops, { target: T, add, platforms: TM.platformMap(D, di), ...(darwin ? { darwin, full } : {}) }), board = {}, how = {};
    for (const r of B.rows) if (r.secs != null) { board[D.tiplocs[r.station]] = r.secs; how[D.tiplocs[r.station]] = r.source; }
    out.board = board;
    if (darwin) out.boardFrom = how;
    const X = TM.crossingPoint(D, pops, { lead: set.lead });
    out.crossing = X.source ? { share: Math.round(X.share * 1000) / 1000, before: D.tiplocs[X.tpBefore], after: D.tiplocs[X.tpAfter] } : null;
    // berths past the trigger: the latest a train's close may be once it has entered one (timings.js pastTrigger)
    const after = {};
    for (const r of TM.pastTrigger(D, pops, { target: T, canTime })) after[D.berths[r.b]] = r.secs;
    out.after = after;
  }
  out.from = { closures: pops.group.length, days: TM.WINDOW_DAYS, berths: sources, switched: L.switched, ...(routes ? { byRoute: routes } : {}) };
  return out;
}

// A barrier-up setting as written: the tool's lag is measured to the barrier FULLY up; the page says Crossing clear when
// it STARTS rising (Rich, 4 Dec), so the lag is written minus the crossing's measured rise (the data file's
// generated.barrierRise, tools/logic-data.js), never below 0, the tool's own value kept as toolLag (Yapton ticket 07).
// The berth timings are untouched: they are seconds to the barrier-up berth and are checked against fully up with the
// tool's lag, as the tool shows them. No rise measured (a closures file without raise times): written as the tool has it.
function openAtRaise(open, rise) {
  if (!open || typeof open.lag !== 'number' || !rise) return open;
  return { ...open, lag: Math.max(0, open.lag - rise.secs), toolLag: open.lag };
}

// Every berth a train of the data file was logged entering.
function berthsSeen(D) {
  const seen = new Set();
  for (const c of D.closures) for (const t of [c[3], c[4]]) if (t) for (let i = 5; i < t.length; i += 2) seen.add(D.berths[t[i]]);
  return seen;
}

// Berth timings from a second data file (see the header, --berths), into a set already written: only for berths no train of
// the first file was logged in (`seen`): one it saw but gives no timing for has a reason not to have one; and no further out than
// that file reaches (`reachSecs`, its strikesKept): past it the second file's own window starts to cut its slower trains off. Never what is measured against the barrier (`down`, `after`): that file may hold no barrier times.
function fillBerths(tm, more, seen, reachSecs = Infinity) {
  if (!tm || !more) return 0;
  let n = 0;
  for (const [b, [secs, stay, extra]] of Object.entries(more.berths)) {
    if (b === tm.to || tm.berths[b] || seen.has(b) || secs > reachSecs) continue;
    tm.berths[b] = [secs, stay, ...(extra && extra.fact ? [{ fact: extra.fact, yes: extra.yes, no: extra.no }] : [])]; n++;
  }
  tm.from.more = { closures: more.from.closures, berths: n };
  return n;
}

// A group's `timedAs` (see the header): from those berths, the other group's timings.
function applyTimedAs(groups, gs, bad) {
  for (const [g, v] of Object.entries(gs)) {
    const as = v && v.timedAs; if (!as || !groups[g]) continue;
    const src = groups[as.group];
    if (!src || !src.timings || !groups[g].timings) { bad(`group ${g}: timedAs names group ${as.group}, which has no timings`); continue; }
    if (src.close.berth !== groups[g].close.berth) { bad(`group ${g}: timedAs group ${as.group} has another trigger (${src.close.berth}, not ${groups[g].close.berth})`); continue; }
    for (const b of as.berths || []) {
      if (!src.timings.berths[b]) { bad(`group ${g}: timedAs berth ${b} has no timing in group ${as.group}`); continue; }
      groups[g].timings.berths[b] = src.timings.berths[b].slice();
    }
    groups[g].timedAs = { group: as.group, berths: as.berths };
  }
}

function buildBlock({ saved, D: full, CX, holidays, more = null }) {
  if (!(saved.version >= 4)) throw new Error(`settings version ${saved.version}: they name positions in one data file (translate them first)`);
  // Fitted up to a date (logic-data --fit-until): everything on the closures before it, as if the file ended there;
  // the later closures only give Darwin's board steps (Yapton ticket 25 part 5). A file without the date: all of it.
  const D = TM.fitView(full), fitted = D !== full;
  const S = saved.logic, problems = [], notes = [];
  const anomaliesOut = c => (c[8] & 5) && !(saved.anomaliesIn || {})[c[0]];
  const skip = new Set(D.closures.filter(anomaliesOut).map(c => c[0]));   // left out of the timings, as the tool leaves them
  const durs = D.closures.filter(c => c[2] && !anomaliesOut(c)).map(c => c[1]);
  const rise = (full.generated && full.generated.barrierRise) || null;
  const block = {
    _comment: 'Written by tools/write-logic.js from the logic tool\'s saved settings and data file — never edit by hand (rerun it). Read by src/groups/logic.js (checks) and src/berth-first/groups.js (each train\'s group, at every berth).',
    format: 2,
    written: { at: new Date().toISOString(), by: 'tools/write-logic.js',
      settings: { crossing: saved.crossing, version: saved.version, savedAt: saved.savedAt, data: saved.data || null },
      data: { crossing: D.crossing, from: D.generated.from, to: D.generated.to, contentSha256: D.generated.contentSha256 || null, routesLearned: D.generated.routesLearned || null } },
    closureSecs: med(durs),
    // barrier-up lags are written to the moment the barrier starts rising: the tool's lag (to fully up) minus this
    barrierRise: rise,
    holidays: holidays || [],
    dirs: {}
  };
  if (more) block.written.berths = { from: more.D.generated.from, to: more.D.generated.to, closuresFrom: more.D.generated.closuresFrom, contentSha256: more.D.generated.contentSha256 || null };
  const seen = more ? berthsSeen(full) : null, reach = ((full.generated || {}).strikesKept || {}).beforeStartSecs;
  // The same type's (or group's) timings on the second data file, or null.
  const moreFor = (k, type, mode, split, set) => {
    if (!more) return null;
    const M = more.D, di = M.dirs.findIndex(d => d.key === k), ti = M.types.indexOf(type);
    if (di < 0 || ti < 0) return null;
    let inGroup = null;
    if (split) { const of = membership(M, more.CX, split.sp, closuresOf(M, di, ti, mode, false)); inGroup = (c, ci) => of.get(ci) === split.g; }
    return timingsFor(M, { di, ti, mode, inGroup, skip: new Set(), set });
  };
  for (const [k, types] of Object.entries(S)) {
    const di = D.dirs.findIndex(d => d.key === k);
    if (di < 0) { problems.push(`${k}: not a direction in the data file`); continue; }
    const out = { toClearMs: (CX && CX.toClearMs && CX.toClearMs[k]) || {}, types: {} };
    block.dirs[k] = out;
    for (const [type, n] of Object.entries(types)) {
      const ti = D.types.indexOf(type), where = `${k} ${type}`;
      if (ti < 0) { problems.push(`${where}: not a train type in the data file`); continue; }
      // Locked as the tool's final check reads it: where a type is split, each group; else the type itself. A type with
      // no trains on record keeps its starting values (nothing to lock them on).
      const lk = n.locked || {}, nClose = closuresOf(D, di, ti, 'close', false).length, nOpen = closuresOf(D, di, ti, 'open', false).length;
      const darwinFull = fitted || (full.generated && full.generated.darwin) ? full : null;
      if (nClose && !(n.split && n.groups) && !(lk.close && lk.lead)) problems.push(`${where}: the type's trigger and lead are not locked`);
      if (nOpen && !(n.openSplit && n.openGroups) && !lk.open) problems.push(`${where}: the type's barrier-up lag is not locked`);
      if (!nClose && !nOpen) notes.push(`${where}: no trains on record: its starting values are written as they are`);
      const T = { close: n.close, lead: n.lead, open: openAtRaise(n.open, rise), trains: nClose };
      for (const [mode, sk, gk, name] of [['close', 'split', 'groups', 'down'], ['open', 'openSplit', 'openGroups', 'up']]) {
        const sp = n[sk], gs = n[gk];
        if (!sp || !gs) {
          const tm = timingsFor(D, { di, ti, mode, inGroup: null, skip, set: n, full: darwinFull });
          fillBerths(tm, moreFor(k, type, mode, null, n), seen, reach);
          if (tm) (T.timings || (T.timings = {}))[name] = tm;
          continue;
        }
        const all = closuresOf(D, di, ti, mode, false), fit = all.filter(x => !anomaliesOut(x.c));
        // membership: the fitted closures' sizes decide the fallback group, as before; the later closures (Darwin's) are
        // put in groups by the same rule, so their board steps are measured per group
        const sizes = sizesFor(D, CX, all, sp), groups = {}, of = membership(D, CX, sp, all);
        if (darwinFull && fitted) { const cs = F.compileSplit(sp, sizes), A = F.berthPos(full, sp.atBerth) ?? -1;
          for (const { c, ci, by } of closuresOf(full, di, ti, mode, false)) if (!of.has(ci)) of.set(ci, cs.groups.length ? F.groupOfRecord(cs, F.itemOf(full, CX, c, ci, by, A)).group : (sp.groups || [])[0]); }
        for (const g of sp.groups) {
          const v = gs[g], glk = (v && v.locked) || {};
          if (!v) { problems.push(`${where} ${name}: group ${g} has no settings`); continue; }
          if (mode === 'close' ? !(glk.close && glk.lead) : !glk.open) problems.push(`${where} ${name}: group ${g} is not locked`);
          groups[g] = mode === 'close' ? { close: v.close, lead: v.lead, trains: sizes[g] || 0 } : { open: openAtRaise(v.open, rise), trains: sizes[g] || 0 };
          const tm = timingsFor(D, { di, ti, mode, inGroup: (c, ci) => of.get(ci) === g, skip, set: v, full: darwinFull });
          fillBerths(tm, moreFor(k, type, mode, { sp, g }, v), seen, reach);
          if (tm) groups[g].timings = tm;
        }
        if (mode === 'close') applyTimedAs(groups, gs, msg => problems.push(`${where} ${name}: ${msg}`));
        if (F.berthPos(D, sp.atBerth) == null) problems.push(`${where} ${name}: the split's berth ${sp.atBerth} is not in the data file`);
        T[name] = { split: sp, groups, est: estimatesFor(D, fit, sp) };
      }
      out.types[type] = T;
    }
    // A type-wide lead the app requires (src/groups/logic.js) but the tool leaves unset (Portslade, 11 Dec): a type that
    // is split (every train gets a group, so its own trigger and lead are never read) takes its largest group's; a type
    // with no trains on record (nothing to set it on) takes the lead of this direction's busiest type. Said in a note.
    const leadOf = T => (typeof T.lead === 'number' ? T.lead : null);
    for (const [type, T] of Object.entries(out.types)) {
      if (leadOf(T) != null || !T.down || !T.down.groups) continue;
      const big = Object.values(T.down.groups).filter(g => typeof g.lead === 'number').sort((a, b) => (b.trains || 0) - (a.trains || 0))[0];
      if (big) { T.lead = big.lead; notes.push(`${k} ${type}: no lead of its own (split): its largest group's, ${big.lead} s, written (never read while every train gets a group)`); }
    }
    const busiest = Object.entries(out.types).filter(([, T]) => leadOf(T) != null && T.trains).sort((a, b) => b[1].trains - a[1].trains)[0];
    for (const [type, T] of Object.entries(out.types)) {
      if (leadOf(T) != null || T.trains || !busiest) continue;
      T.lead = busiest[1].lead; notes.push(`${k} ${type}: no lead and no trains on record: ${busiest[0]}'s, ${T.lead} s, written`);
    }
  }
  return { block, problems, notes };
}

function holidaysFrom(file, from) {
  if (!file) return [];
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return ((j['england-and-wales'] || {}).events || []).map(e => e.date).filter(d => d >= from).sort();
}

if (require.main === module) {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  if (pos.length < 3 || !opt.def || !opt.out) { console.error('usage: node tools/write-logic.js <settings.json> <data.json> <ctx.json> --def <definition.json> --out <file> [--holidays FILE]'); process.exit(2); }
  const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
  const saved = read(pos[0]), D = read(pos[1]), CX = read(pos[2]);
  if (!CX.toClearMs) { console.error(`${pos[2]}: no toClearMs table (rebuild the data with tools/logic-data.js --ctx)`); process.exit(1); }
  if (opt.berths && !opt['berths-ctx']) { console.error('--berths needs --berths-ctx, the context file of the same build'); process.exit(2); }
  const more = opt.berths ? { D: read(opt.berths), CX: read(opt['berths-ctx']) } : null;
  const { block, problems, notes } = buildBlock({ saved, D, CX, holidays: holidaysFrom(opt.holidays, D.generated.from), more });
  for (const n of notes) console.log(`note: ${n}`);
  if (problems.length) { console.error('Not written:\n  ' + problems.join('\n  ')); process.exit(1); }
  const def = read(opt.def);
  def.groups = block;
  fs.writeFileSync(opt.out, JSON.stringify(def, null, 2) + '\n');
  const n = Object.values(block.dirs).reduce((a, d) => a + Object.values(d.types).reduce((b, t) => b + (t.down ? Object.keys(t.down.groups).length : 0) + (t.up ? Object.keys(t.up.groups).length : 0), 0), 0);
  console.log(`${path.basename(opt.out)}: groups block written (${Object.keys(block.dirs).length} directions, ${n} groups) from settings v${saved.version} saved ${saved.savedAt} and data ${D.generated.contentSha256 || '?'}`);
}

module.exports = { buildBlock, fillBerths, applyTimedAs, estimatesFor, sizesFor, holidaysFrom, timingsFor, membership, openAtRaise };
