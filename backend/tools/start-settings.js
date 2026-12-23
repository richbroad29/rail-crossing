#!/usr/bin/env node
'use strict';
/**
 * A new crossing's STARTING settings, worked out from its own closures (crossing-launch Stage 5 step 2): per direction and
 * train type, the trigger berth, the groups, each group's delay and lead, and the barrier-up lag. Writes the settings file
 * tools/write-logic.js reads (the logic tool's own format, version 4). No crossing, area or berth is named here.
 *
 * usage: node tools/start-settings.js <data.json> <ctx.json> --out <settings.json> [--from DATE] [--to DATE] [--report FILE]
 *        node tools/start-settings.js <data.json> <ctx.json> --judge <settings.json>[,<settings.json>...] --from DATE --to DATE
 *
 *   data.json, ctx.json   the crossing's data file and context (tools/logic-data.js)
 *   --from, --to          fit on closures of these days only (the build days), both included; --judge: score on them
 *
 * How it decides. Every choice is scored on WHAT THE PAGE WOULD HAVE SAID at the locked checkpoints (improvement SCHEDULE.md
 * section 3: 300 to 0 s before the real event): from the berth the train was in at that moment, its usual time on to the
 * trigger (never before now), plus the delay; from the trigger itself once struck. No berth heard yet = a miss.
 *   trigger   of the berths the app can time trains in, before the road, that half the trains strike, usually before the
 *             barrier starts down: the one that scores
 *             best (within half a point: the one struck earliest); trains that miss it (MIN_ROUTE or more) get the next one the same way ("passes:<berth>")
 *   groups    one fact at a time (rules.js groupFact cuts it), from FACTS below: only what has a reason on the ground.
 *             Never the train number, the hour or the day (Portslade, 22 Dec 2026: groups by number were 5.4 points
 *             worse on a Sunday). A split stays only if every group has MIN_GROUP closures and, fitted on every other
 *             week and scored on the weeks between, it wins by GAIN points, wins again the other way round, and is no
 *             worse on Sundays; groups within TWIN seconds of each other from one berth are one.
 *             A measured fact (speed, a gap) makes at most MAX_CUTS groups, and the gain per closure is SURE or more times its
 *             standard error (23 Dec 2026, fitted to 21 Oct, scored 22 Oct-19 Nov: 3 cuts lost a real split at Yapton,
 *             55.2 -> 54.8; SURE 3 lost one at Pevensey, 89.3 -> 88.8).
 *             (A point for EVERY group added was tried at Yapton: worse on unseen days, 55.4 -> 54.9.)
 *   delay     the middle of the delays within 1 point of the best score, on closures whose barrier had been up for
 *             CLEAR_SECS or more (sooner, the last closure decides when it can come down, not the train)
 *   lead      the usual seconds from barrier down to the train crossing, on the same closures
 *   lag       the same way, from the last train's clear step to the barrier fully up; grouped on its own (the last train
 *             decides), or by the barrier-down groups the timetable tells apart (sameTrains)
 *   afterBarrierUp   how soon the barrier comes down again (afterUp below), if it gains; the holds file takes it
 * It is a stand-in to compare settings with. The page's own score comes from a replay (crossing-launch Stage 8).
 */
const fs = require('fs');
const R = require('./logic-tool/rules.js');
const F = require('../src/groups/facts.js');
const WL = require('./write-logic.js');

const WEIGHT = { 0: 7, 30: 6, 60: 5, 120: 4, 180: 3, 240: 2, 300: 1 };
const WINDOWS = {   // seconds the prediction may be [early, late] at each checkpoint
  close: { 0: [15, 30], 30: [20, 40], 60: [30, 50], 120: [40, 60], 180: [60, 80], 240: [80, 100], 300: [100, 120] },
  open: { 0: [10, 10], 30: [20, 20], 60: [30, 30], 120: [40, 40], 180: [60, 60], 240: [80, 80], 300: [100, 100] },
};
const FACTS = {
  close: { stand: 'how long it is booked to stand at the station', line: 'the line it comes in on', platform: 'its platform', calls: 'whether it stops at a station on the way',
    toBookedDep: 'how long before its booked departure it arrives', prevBerthTime: 'how fast it is running', sinceUp: 'how long the barrier has been up', opposite: 'a train coming the other way', ahead: 'a train just in front' },
  open: { stand: 'how long it is booked to stand at the station', line: 'the line it comes in on', platform: 'its platform', calls: 'whether it stops at a station on the way' },
};
const MIN_GROUP = 40, MIN_ROUTE = 8, MIN_TYPE = 8, GAIN = 1, SUNDAY_SLACK = 0.5, CLEAR_SECS = 100, MAX_DEPTH = 2, MAX_AHEAD = 900, TIE = 0.5, TWIN = 5, MAX_CUTS = 4, SURE = 2, SAME_COST = 0.2;
const TOTAL = Object.values(WEIGHT).reduce((a, b) => a + b, 0);
const WEEK = 7 * 86400;

const med = a => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); return s[Math.floor((s.length - 1) / 2)]; };
const q = (s, p) => s[Math.min(s.length - 1, Math.max(0, Math.floor(p * s.length)))];
const londonDay = sec => F.lon(sec).date;
const isSunday = sec => F.lon(sec).wd === 'Sun';
const KS = Object.keys(WEIGHT).map(Number);
// Per checkpoint: the last berth struck by then, [berth, seconds before the event]; none = not on the page yet.
function lastAt(it) {
  if (it.last) return it.last;
  const l = [...it.x].filter(([b]) => R.canTime(it.D, it.t[0], b)).sort((p, r) => r[1] - p[1]);
  return (it.last = KS.map(k => { let z = null; for (const e of l) if (e[1] >= k) z = e; else break; return z; }));
}
// Usual seconds from each berth on to berth b, for these trains (5 or more), else `spare`'s.
function timesTo(items, b, spare) {
  const by = new Map(); for (const it of items) { const xb = it.x.get(b); if (xb == null) continue; for (const [a, x] of it.x) if (x >= xb) { if (!by.has(a)) by.set(a, []); by.get(a).push(x - xb); } }
  const out = new Map(spare || []); for (const [a, l] of by) if (l.length >= 5 || !out.has(a)) out.set(a, med(l)); return out;
}
// For one train: per checkpoint, how long before the event the page would put its strike of berth b (null: a miss).
function strikesSaid(it, b, to) {
  const xb = it.x.get(b), last = lastAt(it);
  return KS.map((k, i) => { if (xb != null && xb >= k) return xb; const l = last[i]; if (!l || !to.has(l[0])) return null; return Math.min(k, l[1] - to.get(l[0])); });
}
// What the page would be out by at each checkpoint, with a group's settings. A fact read at the berth `at` (how fast it runs,
// how late it is) isn't known until the train is there: until then `pre`, the settings it has without that fact.
function errors(it, set, pre, at) {
  const own = set ? strikesSaid(it, set.b, set.to).map(v => (v == null ? null : set.offset - v)) : KS.map(() => null); if (!pre) return own;
  const xa = it.x.get(at), early = strikesSaid(it, pre.b, pre.to).map(v => (v == null ? null : pre.offset - v));
  return KS.map((k, i) => (xa != null && xa >= k ? own[i] : early[i]));
}
const hits = (es, mode) => es.reduce((p, e, i) => { const [early, late] = WINDOWS[mode][KS[i]]; return p + (e != null && e >= -early && e <= late ? WEIGHT[KS[i]] : 0); }, 0);
const points = (list, mode) => (list.length ? 100 * list.reduce((a, z) => a + hits(z.es, mode), 0) / (TOTAL * list.length) : null);
const isDynamic = conds => conds.some(c => (F.factById(c.fact) || {}).dynamic);
// The best delay: of those within 1 point of the best, barrier down: the nearest to the usual real time (no lean at the event
// itself), barrier up: the middle. Until 23 Dec 2026 down took the middle too, and the limits allow twice as much late as early
// (30 s v 15 s), so a crossing with little variation was shown coming down late every time (Polegate: 13 s, half of closures
// 9-15 s, and the page's 90 s of "Closing soon" whole before only 17% of them, against 54-62% at Yapton). Returns { offset, points }.
function bestDelay(saids, mode) {
  const cols = KS.map((k, i) => saids.map(s => s[i]).filter(v => v != null).sort((a, b) => a - b)), flat = cols.flat().sort((a, b) => a - b); if (!flat.length) return null;
  const lo = Math.floor(q(flat, 0.02)) - 40, hi = Math.min(lo + 3000, Math.ceil(q(flat, 0.98)) + 40), at = []; let top = -1;
  const below = (s, v) => { let a = 0, b = s.length; while (a < b) { const m = (a + b) >> 1; if (s[m] < v) a = m + 1; else b = m; } return a; };   // how many are < v
  for (let v = lo; v <= hi; v++) { let p = 0; KS.forEach((k, i) => { const [early, late] = WINDOWS[mode][k]; p += WEIGHT[k] * (below(cols[i], v + early + 1e-6) - below(cols[i], v - late)); }); p = 100 * p / (TOTAL * saids.length); at.push([v, p]); if (p > top) top = p; }
  const ok = at.filter(z => z[1] >= top - 1);
  const from = ok[0][0], to = ok[ok.length - 1][0], usual = mode === 'close' ? med(cols[KS.indexOf(0)]) : null;
  return { offset: Math.round(usual == null ? (from + to) / 2 : Math.min(to, Math.max(from, usual))), points: top };
}
const clean = it => it.c[7] == null || it.c[7] >= CLEAR_SECS;

// One group's own settings from its trains at berth b: { b, offset, lead, to, n, points }.
function settle(items, mode, b) {
  const on = items.filter(i => i.x.has(b)); if (!on.length) return null;
  let use = on.filter(i => mode === 'open' || clean(i)); if (use.length < MIN_TYPE) use = on;
  const to = timesTo(on, b), d = bestDelay(use.map(i => strikesSaid(i, b, to)), mode); if (!d) return null;
  const set = { b, offset: d.offset, to, n: items.length, points: d.points * on.length / items.length };
  if (mode === 'close') set.lead = Math.round(med(use.map(i => i.t[3])) + med(use.map(i => i.x.get(b))) - d.offset);
  return set;
}
// The trigger and settings for these trains (header). Barrier up is always from the clear step's berth.
function choose(items, mode, clear) {
  if (mode === 'open') return settle(items, mode, clear);
  const n = new Map(); for (const it of items) for (const b of it.x.keys()) n.set(b, (n.get(b) || 0) + 1);
  const l = [...n].filter(([b]) => b !== clear && R.canTime(items[0].D, items[0].t[0], b)), most = l.filter(([, k]) => k >= items.length / 2); let sets = [];
  for (const [b] of most.length ? most : l) { const ahead = med(items.filter(i => i.x.has(b)).map(i => i.x.get(b))); if (ahead > MAX_AHEAD) continue; const s = settle(items, mode, b); if (s) sets.push({ ...s, ahead }); }
  // Struck before the barrier in half the closures or more, where any berth is: one struck after it can't warn of anything.
  const early = sets.filter(s => s.ahead >= 0); if (early.length) sets = early;
  const top = Math.max(...sets.map(s => s.points));   // as good as the best: the one struck earliest, so the page knows sooner
  return sets.filter(s => s.points >= top - TIE).sort((x, y) => y.ahead - x.ahead)[0] || null;
}
// The steadiest berth: 90% of the trains strike it, 60 s or more before the barrier in 95% of closures (rule 10).
function steady(items, clear) {
  let best = null; const by = new Map(); for (const it of items) for (const [b, x] of it.x) { if (!by.has(b)) by.set(b, []); by.get(b).push(x); }
  for (const [b, xs] of by) { if (b === clear || xs.length < 0.9 * items.length || !R.canTime(items[0].D, items[0].t[0], b)) continue; const s = xs.sort((x, y) => x - y), iqr = q(s, 0.75) - q(s, 0.25); if (q(s, 0.05) >= 60 && (!best || iqr < best.iqr)) best = { b, iqr }; }
  return best && best.b;
}
// Trains that never strike the trigger get the next berth most of them do: [{ conds, items, set }].
function byRoute(items, mode, clear, conds) {
  const out = []; let rest = items, c = conds;
  while (rest.length) {
    const set = choose(rest, mode, clear); if (!set) break;
    const id = rest[0].D.berths[set.b], miss = rest.filter(i => !i.x.has(set.b));
    if (mode === 'open' || miss.length < MIN_ROUTE || out.length >= 3) { out.push({ conds: c, items: rest, set }); break; }
    const hit = rest.filter(i => i.x.has(set.b));
    out.push({ conds: [...c, { bins: null, fact: `passes:${id}`, keys: ['1', 'none'] }], items: hit, set: settle(hit, mode, set.b) });
    c = [...c, { bins: null, fact: `passes:${id}`, keys: ['0'] }]; rest = miss;
  }
  return out;
}
// Groups of trains, fitted on one half of the weeks and scored on the other: { all, sunday }. A group's `pre` = the trains
// it can't yet be told from before the berth `at` (null: it is known from the timetable all along).
function crossScore(groups, mode, clear, fold, at) {
  const list = [], fitted = new Map();
  const partsOf = l => { if (!fitted.has(l)) { const fit = l.filter(i => i.judge === fold); fitted.set(l, byRoute(fit.length >= MIN_TYPE ? fit : l, mode, clear, [])); } return fitted.get(l); };
  const setFor = (it, l) => { const ps = partsOf(l), p = ps.find(z => it.x.has(z.set.b)) || ps[ps.length - 1]; return p && p.set; };
  for (const g of groups) for (const it of g.items) if (it.judge !== fold) list.push({ it, es: errors(it, setFor(it, g.items), g.pre && setFor(it, g.pre), at) });
  return { all: points(list, mode), sunday: points(list.filter(z => isSunday(z.it.start)), mode), by: new Map(list.map(z => [z.it.i, hits(z.es, mode)])) };
}
function factsFor(items, mode) {
  const l = []; for (const id of Object.keys(FACTS[mode])) if (id !== 'calls') l.push(F.factById(id));
  return l.concat(R.callFacts(items)).filter(f => f && !(f.closeOnly && mode === 'open'));
}
const reasonOf = (id, mode) => FACTS[mode][id.startsWith('calls:') ? 'calls' : id];
// The best split of these trains by one fact, or null: every condition in the header must hold.
// How far a split's gain is beyond luck: the mean change per closure over its standard error, closure against closure.
function beyondLuck(after, before) {
  const d = after.flatMap((z, k) => [...z.by].map(([i, p]) => p - (before[k].by.get(i) || 0))), m = d.reduce((x, y) => x + y, 0) / d.length;
  const sd = Math.sqrt(d.reduce((x, y) => x + (y - m) ** 2, 0) / d.length); return sd ? m / (sd / Math.sqrt(d.length)) : 0;
}
function split(items, pre, mode, clear, at, used, log) {
  if (items.length < 2 * MIN_GROUP) return null;
  const b = at;
  const xs = items.filter(i => !i.judge && i.x.has(b)).map(i => i.x.get(b)); if (xs.length < MIN_GROUP) return null;
  const whole = [0, 1].map(k => crossScore([{ items, pre }], mode, clear, !!k, at)); let best = null;
  for (const fact of factsFor(items, mode)) {
    if (used.has(fact.id)) continue;
    const gf = R.groupFact(items, fact, { b, N: R.noiseOf(xs), mode }); if (!gf || gf.groups.length < 2) continue;
    if (gf.bins && gf.groups.length > MAX_CUTS) { log.push(`${fact.id}: cut into ${gf.groups.length}, more than ${MAX_CUTS}`); continue; }
    if (gf.groups.some(g => g.items.length < MIN_GROUP)) { log.push(`${fact.id}: a group under ${MIN_GROUP}`); continue; }
    const was = pre || (fact.dynamic ? items : null), s = [0, 1].map(k => crossScore(gf.groups.map(g => ({ items: g.items, pre: was })), mode, clear, !!k, at)), gain = s.map((z, k) => z.all - whole[k].all), sun = s.map((z, k) => (z.sunday == null || whole[k].sunday == null ? 0 : z.sunday - whole[k].sunday));
    const mean = (gain[0] + gain[1]) / 2, sunday = (sun[0] + sun[1]) / 2, sure = beyondLuck(s, whole), ok = mean >= GAIN && gain[0] > 0 && gain[1] > 0 && sunday >= -SUNDAY_SLACK && sure >= SURE;
    log.push(`${fact.id}: ${gf.groups.length} groups, ${mean >= 0 ? '+' : ''}${mean.toFixed(1)} (Sundays ${sunday >= 0 ? '+' : ''}${sunday.toFixed(1)}, ${sure.toFixed(1)} x luck)${ok ? '' : ' no'}`);
    if (ok && (!best || mean > best.mean)) best = { fact, gf, mean, sunday, pre: was };
  }
  return best;
}
// Groups of one split that come out with the same trigger and practically the same delay and lead are one group.
function twins(groups, mode, clear) {
  const out = groups.map(g => ({ ...g, set: choose(g.items, mode, clear) }));
  for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
    const a = out[i].set, b = out[j].set; if (!a || !b || a.b !== b.b || Math.abs(a.offset - b.offset) > TWIN || Math.abs((a.lead || 0) - (b.lead || 0)) > 2 * TWIN) continue;
    const items = [...out[i].items, ...out[j].items]; out[i] = { ...out[i], items, rows: [...out[i].rows, ...out[j].rows], set: choose(items, mode, clear) }; out.splice(j, 1); j = i;
  }
  return out;
}
function grow(items, pre, mode, clear, at, conds, used, depth, log, kept) {
  const s = depth < MAX_DEPTH ? split(items, pre, mode, clear, at, used, log) : null;
  if (s) s.gf.groups = twins(s.gf.groups, mode, clear);
  if (!s || s.gf.groups.length < 2) return [{ conds, items, pre }];
  kept.push({ fact: s.fact.id, reason: reasonOf(s.fact.id, mode), gain: s.mean, sunday: s.sunday, sizes: s.gf.groups.map(g => g.items.length), depth });
  return s.gf.groups.flatMap(g => grow(g.items, s.pre, mode, clear, at, [...conds, { bins: s.gf.bins, fact: s.fact.id, keys: g.rows.map(r => r.k) }], new Set([...used, s.fact.id]), depth + 1, log, kept));
}

// A barrier can't come down for a train that has already crossed. A handful of trains whose closures say so were read against
// another train's closure (Hampden Park, 20 freights: trigger + 1,812 s, 1,291 s after they crossed). Such a group keeps its
// trigger, and comes down as long before its trains cross as the type's largest group does, at the trigger at the earliest.
function possible(leaves, log) {
  const sound = leaves.filter(l => l.set.lead >= 0).sort((a, b) => b.items.length - a.items.length)[0];
  for (const l of leaves) {
    if (l.set.lead >= 0 || !sound) continue;
    const run = l.set.offset + l.set.lead, offset = Math.max(0, run - sound.set.lead);
    log.push(`${l.items.length} trains came out coming down ${-l.set.lead} s after they cross: not theirs, taken ${run - offset} s before instead`);
    l.set = { ...l.set, offset, lead: run - offset };
  }
}

// Barrier up with no split of its own takes the barrier-down groups the timetable tells apart (a stop on the way, the line),
// unless that costs points: else a closure's down is timed on its own trains and its up on all of them, and far out it is
// shown 40 s long, or starting after its train has crossed (Polegate 22 Nov 2026, trains that stop at Berwick).
function sameTrains(D, CX, leaves, ups, clear, log) {
  const booked = c => FACTS.open[c.fact.split(':')[0]] && !(F.factById(c.fact) || {}).dynamic, by = new Map();
  for (const l of leaves) { const conds = l.conds.filter(booked); if (conds.length) by.set(JSON.stringify(conds), conds); else return null; }
  if (by.size < 2) return null;
  const sets = [...by.values()], ids = sets.map((_, i) => String.fromCharCode(65 + i));
  const of = WL.membership(D, CX, { kind: 'rules', atBerth: D.berths[clear], groups: ids, conds: Object.fromEntries(sets.map((c, i) => [ids[i], c])) }, ups.map(it => ({ c: it.c, ci: it.i, by: it.c[4] ? 'open' : 'close', t: it.t })));
  const out = sets.map((conds, i) => ({ conds, items: ups.filter(it => of.get(it.i) === ids[i]), pre: null })), n = out.reduce((a, l) => a + l.items.length, 0);
  if (n < ups.length || out.some(l => l.items.length < MIN_GROUP)) { log.push(`the barrier-down groups: ${n} of ${ups.length} trains placed, ${out.map(l => l.items.length).join('/')}: no`); return null; }
  const s = [0, 1].map(k => [crossScore(out, 'open', clear, !!k, clear), crossScore([{ items: ups, pre: null }], 'open', clear, !!k, clear)]);
  out.gain = (s[0][0].all - s[0][1].all + s[1][0].all - s[1][1].all) / 2; out.sunday = (s[0][0].sunday - s[0][1].sunday + s[1][0].sunday - s[1][1].sunday) / 2;
  log.push(`the barrier-down groups: ${out.gain >= 0 ? '+' : ''}${out.gain.toFixed(1)} (Sundays ${out.sunday >= 0 ? '+' : ''}${out.sunday.toFixed(1)})${out.gain >= -SAME_COST ? '' : ' no'}`);
  return out.gain >= -SAME_COST ? out : null;
}

function start(D, CX, { from = null, to = null } = {}) {
  const inDays = c => { const d = londonDay(c[0]); return (!from || d >= from) && (!to || d <= to); };
  const out = { crossing: D.crossing, version: 4, savedAt: new Date().toISOString(), by: `tools/start-settings.js, closures ${from || D.generated.from} to ${to || D.generated.to}`, anomaliesIn: [],
    data: { builtAt: D.generated.at, contentSha256: D.generated.contentSha256, from: D.generated.from, to: D.generated.to }, logic: {} }, report = [];
  D.dirs.forEach((dir, di) => {
    const clear = F.berthPos(D, dir.clear.to), types = out.logic[dir.key] = {}, short = [];
    D.types.forEach((type, ti) => {
      // dynamic facts are read at the trigger, so the items are built twice: once to find it, once with it
      const items = (mode, b) => R.buildItems(D, CX, di, ti, mode, b).filter(it => inDays(it.c) && !(it.c[8] & 5)).map(it => { it.judge = Math.floor(it.start / WEEK) % 2 === 1; return it; });
      const raw = items('close', -1);
      if (raw.length < MIN_TYPE) { short.push(type); return; }
      const T = types[type] = { locked: { close: true, lead: true, open: true } };
      // Groups are looked for from the best trigger and from the steadiest berth a minute or more out (rules.js rule 10):
      // close to the road slow and fast trains look alike, so a split worth having can be invisible there.
      const b = choose(raw, 'close', clear).b, seen = [b, steady(raw, clear)].filter((v, i, l) => v != null && l.indexOf(v) === i).map(at => {
        const its = items('close', at), log = [], kept = [], tops = grow(its, null, 'close', clear, at, [], new Set(), 0, log, kept), cs = [true, false].map(k => crossScore(tops, 'close', clear, k, at).all);
        return { at, its, log, kept, tops, points: (cs[0] + cs[1]) / 2 };
      });
      const pickd = seen.reduce((x, y) => (y.points > x.points + (y.tops.length > x.tops.length ? GAIN / 2 : 0) ? y : x)), { at: atB, its, log, kept } = pickd, leaves = pickd.tops.flatMap(l => byRoute(l.items, 'close', clear, l.conds)); possible(leaves, log);
      const whole = settle(its, 'close', b); T.close = { berth: D.berths[whole.b], offset: whole.offset }; T.lead = whole.lead;
      if (leaves.length > 1) {
        const ids = leaves.map((_, i) => String.fromCharCode(65 + i)), at = kept.length ? D.berths[atB] : D.berths[leaves[0].set.b];
        T.split = { kind: 'rules', atBerth: at, groups: ids, conds: Object.fromEntries(leaves.map((l, i) => [ids[i], l.conds])) };
        T.groups = Object.fromEntries(leaves.map((l, i) => [ids[i], { close: { berth: D.berths[l.set.b], offset: l.set.offset }, lead: l.set.lead, locked: { close: true, lead: true } }]));
      }
      const ups = items('open', clear).filter(i => i.x.has(clear)), ulog = [], ukept = []; let uleaves = ups.length >= MIN_TYPE ? grow(ups, null, 'open', clear, clear, [], new Set(), 0, ulog, ukept) : [];
      if (uleaves.length === 1) { const same = sameTrains(D, CX, leaves, ups, clear, ulog); if (same) { uleaves = same; ukept.push({ fact: 'the barrier-down groups', reason: 'so both ends of a closure are timed on the same trains', gain: same.gain, sunday: same.sunday, sizes: same.map(l => l.items.length) }); } }
      const uw = ups.length ? settle(ups, 'open', clear) : null; T.open = { berth: D.berths[clear], lag: uw ? uw.offset : null };
      if (uleaves.length > 1) {
        const ids = uleaves.map((_, i) => String.fromCharCode(65 + i));
        T.openSplit = { kind: 'rules', atBerth: D.berths[clear], groups: ids, conds: Object.fromEntries(uleaves.map((l, i) => [ids[i], l.conds])) };
        T.openGroups = Object.fromEntries(uleaves.map((l, i) => [ids[i], { open: { berth: D.berths[clear], lag: settle(l.items, 'open', clear).offset }, locked: { open: true } }]));
      }
      report.push({ dir: dir.key, type, n: its.length, kept, log, ukept, ulog, leaves: leaves.map(l => ({ n: l.items.length, berth: D.berths[l.set.b], offset: l.set.offset, lead: l.set.lead, conds: l.conds })), ups: uleaves.map(l => ({ n: l.items.length, lag: settle(l.items, 'open', clear).offset, conds: l.conds })) });
    });
    // Too few closures to fit: the direction's busiest type's own trigger, delay, lead and lag (no groups), and say so.
    const n = t => report.filter(r => r.dir === dir.key && r.type === t).map(r => r.n)[0] || 0, busy = Object.keys(types).sort((a, b) => n(b) - n(a))[0];
    if (!busy) throw new Error(`${dir.key}: no train type has ${MIN_TYPE} closures`);
    const spare = l => l != null ? l : types[busy].open.lag;
    for (const t of Object.keys(types)) types[t].open.lag = spare(types[t].open.lag);
    for (const t of short) { types[t] = { close: { ...types[busy].close }, lead: types[busy].lead, open: { ...types[busy].open }, locked: { close: true, lead: true, open: true } }; report.push({ dir: dir.key, type: t, borrowed: busy }); }
  });
  return { settings: out, report };
}

// What a settings file would have shown for these days' closures (header), its berth timings measured on the days before.
function judge(D, CX, saved, { from, to }) {
  const rows = [];
  D.dirs.forEach((dir, di) => D.types.forEach((type, ti) => { const S = saved.logic[dir.key] && saved.logic[dir.key][type]; if (!S) return;
    for (const [mode, sk, gk] of [['close', 'split', 'groups'], ['open', 'openSplit', 'openGroups']]) {
      const items = R.buildItems(D, CX, di, ti, mode, -1).filter(it => !(it.c[8] & 5)), all = items.map(it => ({ c: it.c, ci: it.i, by: mode === 'open' && it.c[4] ? 'open' : 'close', t: it.t }));
      const of = S[sk] && S[gk] ? WL.membership(D, CX, S[sk], all) : null, by = new Map();
      for (const it of items) { const g = of ? of.get(it.i) : ''; if (!by.has(g)) by.set(g, []); by.get(g).push(it); }
      const before = l => l.filter(it => londonDay(it.start) < from), setOf = (v, l) => { const w = mode === 'close' ? v.close : v.open, b = F.berthPos(D, w.berth); return { b, offset: mode === 'close' ? w.offset : w.lag, to: timesTo(before(l), b, timesTo(before(items), b)) }; };
      const plain = setOf(S, items), at = of ? F.berthPos(D, S[sk].atBerth) : null;
      for (const [g, l] of by) { const v = (of && S[gk][g]) || S, set = of ? setOf(v, l) : plain, pre = of && isDynamic(S[sk].conds ? S[sk].conds[g] : [{ fact: S[sk].fact }]) ? plain : null;
        for (const it of l) { const d = londonDay(it.start); if (d >= from && d <= to) rows.push({ it, mode, dir: dir.key, type, sunday: isSunday(it.start), es: errors(it, set, pre, at) }); } }
    } }));
  const pick = (mode, f) => { const r = rows.filter(z => z.mode === mode && f(z)); return { n: r.length, score: points(r, mode) }; };
  return { rows, pick };
}

// How soon the barrier comes down again (timing.afterBarrierUp, src/berth-first/after-up.js), from judge()'s rows: the wait
// after a barrier-up whose score is best (the middle of those within WAIT_TIE), if it gains in both halves of the weeks and on
// Sundays; else null. Both numbers count from the barrier STARTING up, as the engine does. shortestSecs: one in ten
// one-train closures is shorter.
const WAIT_TIE = 0.1, WAIT_MAX = 200;
function afterUp(D, rows) {
  const rise = (D.generated.barrierRise || {}).secs || 0, cl = rows.filter(r => r.mode === 'close');
  const at = (l, w) => points(l.map(r => { const gap = r.it.c[7]; return { es: gap == null || gap > 2 * WAIT_MAX ? r.es : r.es.map(e => (e == null ? null : Math.max(e, w - gap))) }; }), 'close');
  const all = []; for (let w = 0; w <= WAIT_MAX; w++) all.push([w, at(cl, w)]);
  const top = Math.max(...all.map(z => z[1])), ok = all.filter(z => z[1] >= top - WAIT_TIE), wait = Math.round((ok[0][0] + ok[ok.length - 1][0]) / 2);
  const gains = [() => true, r => Math.floor(r.it.start / WEEK) % 2 === 0, r => Math.floor(r.it.start / WEEK) % 2 === 1, r => r.sunday].map(f => { const l = cl.filter(f); return l.length ? at(l, wait) - points(l, 'close') : 0; });
  const one = D.closures.filter(c => c[2] === 1 && !(c[8] & 5)).map(c => c[1] - rise).sort((x, y) => x - y);
  return { gains, set: gains.every(g => g > 0) ? { waitSecs: wait + rise, shortestSecs: Math.round(q(one, 0.1)) } : null };
}
module.exports = { possible, start, judge, afterUp, score: (list, mode) => points(list, mode), bestDelay, choose, settle, byRoute, twins, strikesSaid, timesTo };
if (require.main === module) {
  const pos = [], opt = {}, a = process.argv.slice(2); for (let i = 0; i < a.length; i++) a[i].startsWith('--') ? opt[a[i].slice(2)] = a[++i] : pos.push(a[i]);
  if (pos.length !== 2 || (!opt.out && !opt.judge)) { console.error('usage: node tools/start-settings.js <data.json> <ctx.json> --out <settings.json> | --judge <settings.json,...>  [--from DATE] [--to DATE] [--report FILE]'); process.exit(2); }
  const rd = f => JSON.parse(fs.readFileSync(f, 'utf8')), D = rd(pos[0]), CX = rd(pos[1]), f1 = v => (v == null ? '-' : v.toFixed(1));
  if (opt.judge) {
    if (!opt.from || !opt.to) { console.error('--judge needs --from and --to'); process.exit(2); }
    const files = opt.judge.split(','), J = files.map(f => judge(D, CX, rd(f), opt));
    console.log(`closures ${opt.from} to ${opt.to}, points out of 100 for what the page would have said: ${files.map(f => f.split('/').pop()).join(' | ')}`);
    const line = (name, mode, f) => { const p = J.map(j => j.pick(mode, f)); if (p[0].n) console.log(`  ${(mode === 'close' ? 'down ' : 'up   ') + name}`.padEnd(30), String(p[0].n).padStart(5), p.map(z => f1(z.score).padStart(6)).join(' |')); };
    for (const mode of ['close', 'open']) { line('all', mode, () => true); line('Sundays', mode, r => r.sunday); for (const d of D.dirs) for (const t of D.types) line(`${d.key} ${t}`, mode, r => r.dir === d.key && r.type === t); }
  } else {
    const { settings, report } = start(D, CX, opt);
    const days = D.closures.map(c => londonDay(c[0])), up = afterUp(D, judge(D, CX, settings, { from: opt.from || days[0], to: opt.to || days[days.length - 1] }).rows);
    if (up.set) settings.afterBarrierUp = up.set;
    fs.writeFileSync(opt.out, JSON.stringify(settings, null, 1)); const lines = [];
    const cond = c => `${c.fact} ${c.bins ? `cut at ${c.bins.join('/')} ` : ''}[${c.keys.slice(0, 6).join(',')}${c.keys.length > 6 ? ',...' : ''}]`;
    for (const r of report) {
      if (r.borrowed) { lines.push(`${r.dir} ${r.type}: under ${MIN_TYPE} closures, takes ${r.borrowed}'s settings`); continue; }
      lines.push(`${r.dir} ${r.type}: ${r.n} closures`); for (const k of r.kept) lines.push(`   split by ${k.fact} (${k.reason}): +${k.gain.toFixed(1)}, Sundays ${k.sunday.toFixed(1)}, groups of ${k.sizes.join('/')}`);
      for (const l of r.leaves) lines.push(`   ${String(l.n).padStart(5)}  ${l.berth} + ${l.offset} s, crosses ${l.lead} s after down   ${l.conds.map(cond).join(' & ')}`);
      for (const k of r.ukept) lines.push(`   up split by ${k.fact} (${k.reason}): +${k.gain.toFixed(1)}, Sundays ${k.sunday.toFixed(1)}, groups of ${k.sizes.join('/')}`);
      for (const l of r.ups) lines.push(`   ${String(l.n).padStart(5)}  up ${l.lag} s after its clear step   ${l.conds.map(cond).join(' & ')}`);
      lines.push(`      tried: ${r.log.join('; ') || 'nothing'}${r.ulog.length ? ` || up: ${r.ulog.join('; ')}` : ''}`);
    }
    lines.push(`down again after a barrier-up: ${up.set ? `not within ${up.set.waitSecs} s, and for ${up.set.shortestSecs} s or more` : 'no wait kept'} (all, two halves, Sundays: ${up.gains.map(g => (g >= 0 ? '+' : '') + g.toFixed(1)).join(', ')})`);
    if (opt.report) fs.writeFileSync(opt.report, lines.join('\n') + '\n'); console.log(lines.join('\n'));
  }
}
