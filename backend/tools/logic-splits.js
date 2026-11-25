#!/usr/bin/env node
'use strict';
/**
 * Candidate splits of a crossing's train types (.scratch/yapton-logic, ticket "Candidate splits for each train type").
 *
 * For each direction and train type (barrier down, the first train of each closure), tries every way of splitting the
 * trains into groups that the app could know BEFORE the train reaches its trigger berth, two ways:
 *   same berth   - the type's current trigger berth, each group its own offset (median);
 *   own berth    - each group its own trigger berth (the suggestion rule inside the group: struck in >= half its
 *                  closures, >= 60 s before the barrier in 95%, tightest middle half) and offset (median).
 * Fitted on every day before the last TEST_DAYS, scored on the last TEST_DAYS against the type's current berth with a
 * refitted single offset (so the comparison is the split itself, not a stale number). Groups need MIN_GROUP closures
 * in the fitting days; smaller ones are pooled as "other".
 *
 * Splits: route in (learned route), headcode family, origin, destination, calls at X (each calling point within 30 min
 * that 10-90% of the type call at), booked dwell at the station before the crossing (best threshold), time of day,
 * weekday/weekend, closure shared with another train. Power type and timing load are in the data file but left out
 * when they don't vary.
 *
 * usage: node tools/logic-splits.js <data.json> [--out FILE.json] [--test-days 30]
 */
const fs = require('fs');

const MIN_GROUP = 30, MIN_TYPE = 150;
const q = (s, p) => (s.length ? s[Math.min(s.length - 1, Math.max(0, Math.floor(p * s.length)))] : null);
const sortN = a => a.slice().sort((x, y) => x - y);
const median = a => q(sortN(a), 0.5);

function args(argv) { const o = { pos: [] }; for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i]; else o.pos.push(argv[i]); } return o; }

function londonHour(sec) { return Number(new Date(sec * 1000).toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false })) % 24; }
function londonWeekend(sec) { const d = new Date(sec * 1000).toLocaleString('en-GB', { timeZone: 'Europe/London', weekday: 'short' }); return d === 'Sat' || d === 'Sun'; }

// One row per closure of a direction/type: its train's strikes as Map(berth -> seconds before the barrier) and features.
function rowsOf(D, di, ti) {
  const out = [];
  for (const c of D.closures) {
    if (!c[2] || c[3][0] !== di || c[3][1] !== ti) continue;
    const t = c[3], f = c[5] || [-1, null, -1, -1, -1, -1, []], x = new Map();
    for (let i = 5; i < t.length; i += 2) if (!x.has(t[i])) x.set(t[i], -t[i + 1]);
    out.push({ start: c[0], x, f, hc: D.headcodes[t[2]], shared: c[2] > 1 });
  }
  return out;
}

// The candidate splits for a set of rows: [{ name, key(row) -> group label }].
function candidates(D, rows, dirInfo) {
  const out = [];
  const routeName = i => (i < 0 ? 'no route' : dirInfo.routes[i] ? `${dirInfo.routes[i].id} (via ${dirInfo.routes[i].berths.slice(-6, -3).map(k => k.split(':')[1]).join('>')})` : `route ${i}`);
  out.push({ name: 'route in', key: r => routeName(r.f[0]) });
  out.push({ name: 'headcode family', key: r => r.hc.slice(0, 2) });
  out.push({ name: 'origin', key: r => (r.f[2] >= 0 ? D.tiplocs[r.f[2]] : 'no timetable') });
  out.push({ name: 'destination', key: r => (r.f[3] >= 0 ? D.tiplocs[r.f[3]] : 'no timetable') });
  const callN = new Map();
  for (const r of rows) for (const c of r.f[6] || []) callN.set(c, (callN.get(c) || 0) + 1);
  for (const [c, n] of callN) { const sh = n / rows.length; if (sh >= 0.1 && sh <= 0.9) out.push({ name: `calls at ${D.tiplocs[c]}`, key: r => ((r.f[6] || []).includes(c) ? 'calls' : 'does not call') }); }
  const dw = [...new Set(rows.map(r => r.f[1]).filter(v => v != null))].sort((a, b) => a - b);
  for (const th of dw.slice(1)) out.push({ name: `booked dwell >= ${th} s`, key: r => (r.f[1] == null ? 'unknown' : r.f[1] >= th ? `>= ${th} s` : `< ${th} s`) });
  out.push({ name: 'time of day', key: r => { const h = londonHour(r.start); return h < 7 ? '00-07' : h < 10 ? '07-10' : h < 16 ? '10-16' : h < 19 ? '16-19' : '19-24'; } });
  out.push({ name: 'weekday / weekend', key: r => (londonWeekend(r.start) ? 'weekend' : 'weekday') });
  out.push({ name: 'shared closure', key: r => (r.shared ? 'with another train' : 'alone') });
  for (const [i, nm] of [[4, 'power type'], [5, 'timing load']]) {
    const vals = new Set(rows.map(r => r.f[i])); if (vals.size > 1) out.push({ name: nm, key: r => (r.f[i] >= 0 ? String(D.codes[r.f[i]]) : 'unknown') });
  }
  return out;
}

// The suggestion rule inside a set of rows: berth + median offset, or null.
function suggest(rows) {
  const by = new Map();
  for (const r of rows) for (const [b, x] of r.x) { if (!by.has(b)) by.set(b, []); by.get(b).push(x); }
  let best = null;
  for (const [b, xs] of by) {
    if (xs.length < Math.max(MIN_GROUP, rows.length * 0.5)) continue;
    const s = sortN(xs); if (q(s, 0.05) < 60) continue;
    const iqr = q(s, 0.75) - q(s, 0.25);
    if (!best || iqr < best.iqr) best = { b, offset: q(s, 0.5), iqr };
  }
  return best;
}

function score(rows, pick) {
  let covered = 0, abs = 0, full = 0, early = 0;
  for (const r of rows) {
    const p = pick(r); if (!p) continue;
    const x = r.x.get(p.b); if (x == null) continue;
    covered++; const e = x - p.offset; abs += Math.abs(e); if (e < 0) early++; if (x >= 90 && e >= 0) full++;
  }
  const n = rows.length;
  return { n, covered: covered / n, meanAbs: covered ? abs / covered : null, full: full / n, early: covered ? early / covered : null };
}

function analyse(D, testDays) {
  const lastStart = D.closures.reduce((m, c) => Math.max(m, c[0]), 0), cut = lastStart - testDays * 86400;
  const cur = D.current || {};
  const curClass = t => (t === 'test' ? 'ecs' : t === 'none' ? 'passing' : t);
  const results = [];
  for (const [di, dirInfo] of D.dirs.entries()) for (const [ti, type] of D.types.entries()) {
    const rows = rowsOf(D, di, ti); if (rows.length < MIN_TYPE) continue;
    const fit = rows.filter(r => r.start < cut), test = rows.filter(r => r.start >= cut);
    if (fit.length < MIN_GROUP * 2 || test.length < MIN_GROUP) continue;
    const curSet = ((cur[dirInfo.key] || {}).close || {})[curClass(type)];
    const baseB = curSet ? D.berths.indexOf(curSet.berth) : (suggest(fit) || {}).b;
    if (baseB == null || baseB < 0) continue;
    const baseXs = fit.map(r => r.x.get(baseB)).filter(v => v != null);
    const base = { b: baseB, offset: median(baseXs) };
    const baseScore = score(test, () => base);
    const splits = [];
    for (const cand of candidates(D, rows, dirInfo)) {
      const groups = new Map();
      for (const r of fit) { const k = cand.key(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
      const big = [...groups].filter(([, g]) => g.length >= MIN_GROUP);
      if (big.length < 2) continue;
      const bigKeys = new Set(big.map(([k]) => k));
      const other = fit.filter(r => !bigKeys.has(cand.key(r)));
      const gk = r => (bigKeys.has(cand.key(r)) ? cand.key(r) : 'other');
      const all = new Map(big); if (other.length >= MIN_GROUP) all.set('other', other);
      // same berth, own offsets
      const same = new Map([...all].map(([k, g]) => { const xs = g.map(r => r.x.get(baseB)).filter(v => v != null); return [k, xs.length >= MIN_GROUP ? { b: baseB, offset: median(xs) } : base]; }));
      // own berth, own offsets
      const own = new Map([...all].map(([k, g]) => [k, suggest(g) || same.get(k)]));
      const sSame = score(test, r => same.get(gk(r)) || base), sOwn = score(test, r => own.get(gk(r)) || same.get(gk(r)) || base);
      // Per group, on its own test closures: the baseline's miss and full-warning share vs the split's (a small group
      // the single setting serves badly barely moves the overall average, so it shows here).
      const groupInfo = [...all].map(([k, g]) => { const tg = test.filter(r => gk(r) === k), b0 = score(tg, () => base), b1 = score(tg, () => same.get(k)), b2 = score(tg, () => own.get(k));
        return { group: k, fitN: g.length, testN: tg.length, sameOffset: Math.round(same.get(k).offset), ownBerth: D.berths[own.get(k).b], ownOffset: Math.round(own.get(k).offset),
          baseMiss: b0.meanAbs, sameMiss: b1.meanAbs, ownMiss: b2.meanAbs, baseFull: b0.full, ownFull: b2.full }; });
      const worst = groupInfo.filter(g => g.testN >= 10 && g.baseMiss != null && g.sameMiss != null).map(g => g.baseMiss - g.sameMiss).reduce((m, v) => Math.max(m, v), 0);
      splits.push({ split: cand.name, groups: groupInfo, sameBerth: sSame, ownBerth: sOwn,
        gainSame: baseScore.meanAbs - sSame.meanAbs, gainOwn: baseScore.meanAbs - sOwn.meanAbs, fullGainOwn: sOwn.full - baseScore.full, groupGain: worst });
    }
    // Ranked by the best of: overall miss saved (same or own berth), full-warning points gained, and the miss saved
    // for the one group (>= 10 test closures) the single setting serves worst, discounted by its share of the trains.
    const rank = x => Math.max(x.gainSame, x.gainOwn, x.fullGainOwn * 100, x.groupGain / 4);
    splits.sort((a, b) => rank(b) - rank(a));
    results.push({ dir: dirInfo.key, type, closures: rows.length, fitDays: `before ${new Date(cut * 1000).toISOString().slice(0, 10)}`, testClosures: test.length,
      baseline: { berth: D.berths[baseB], offset: Math.round(base.offset), ...baseScore }, splits });
  }
  return { generated: new Date().toISOString(), testDays, minGroup: MIN_GROUP, results };
}

function report(out) {
  const r1 = v => (v == null ? '-' : Math.round(v)), p = v => (v == null ? '-' : `${Math.round(v * 100)}%`);
  const lines = [];
  for (const r of out.results) {
    lines.push(`\n== ${r.dir} ${r.type}: ${r.closures} closures (test ${r.testClosures}); baseline ${r.baseline.berth} +${r.baseline.offset}: miss ±${r1(r.baseline.meanAbs)} s, covered ${p(r.baseline.covered)}, full 90 s ${p(r.baseline.full)}`);
    for (const s of r.splits.slice(0, 6)) {
      lines.push(`   ${s.split.padEnd(30)} same berth ±${r1(s.sameBerth.meanAbs)} (${s.gainSame >= 0 ? '-' : '+'}${r1(Math.abs(s.gainSame))}) full ${p(s.sameBerth.full)} | own berth ±${r1(s.ownBerth.meanAbs)} covered ${p(s.ownBerth.covered)} full ${p(s.ownBerth.full)}`);
      lines.push(`      ${s.groups.map(g => `${g.group} [${g.fitN}/${g.testN}]: +${g.sameOffset} (miss ±${r1(g.baseMiss)}→±${r1(g.sameMiss)}) | ${g.ownBerth.split(':').pop()} +${g.ownOffset} (±${r1(g.ownMiss)}, full ${p(g.baseFull)}→${p(g.ownFull)})`).join('; ')}`);
    }
  }
  return lines.join('\n');
}

if (require.main === module) {
  const a = args(process.argv.slice(2));
  const D = JSON.parse(fs.readFileSync(a.pos[0], 'utf8'));
  const out = analyse(D, Number(a['test-days'] || 30));
  if (a.out) fs.writeFileSync(a.out, JSON.stringify(out));
  console.log(report(out));
}
module.exports = { analyse, report, suggest, score };
