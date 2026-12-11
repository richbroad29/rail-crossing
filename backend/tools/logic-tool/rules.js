/*
 * rules.js — the grouping rules (.scratch/yapton-logic/grouping-rules.md, agreed with Rich 1 Dec 2026) as plain
 * functions, for any crossing. The logic tool page loads it; Node loads it for tests. No page or crossing specifics.
 *
 * An "item" is one closure of the train type being looked at: its train's strikes as seconds before the barrier event
 * (barrier down: the first train to cross, seconds from its strike to the barrier starting down; barrier up: the last
 * train, seconds from its strike to the barrier fully up), and the facts about it the app knows by its trigger berth.
 */
(function (root) {
  'use strict';
  const q = (s, p) => (s.length ? s[Math.min(s.length - 1, Math.max(0, Math.floor(p * s.length)))] : null);
  const sortN = a => a.slice().sort((x, y) => x - y);
  const DAY = 86400;

  // ---------------------------------------------------------------- facts (rule 1: known by the trigger berth)
  // The facts, how a value becomes a key and how a data file names things are defined ONCE, in the app's repo
  // (backend/src/groups/facts.js, ticket 11), and loaded here and by the app: the tool and the app can't drift. Each
  // fact's value(x) gets an item { c: closure, t: train record, f: its timetable features, s: its strike at the chosen
  // berth (seconds from the closure start; null if it didn't strike it), sPrev: its strike into the berth before that,
  // cx: per-strike context [opposite, ahead] at that strike (barrier down only), hol: Set of bank-holiday dates }.
  const F = (typeof module !== 'undefined' && module.exports) ? require(require('fs').existsSync(__dirname + '/facts.js') ? './facts.js' : '../../src/groups/facts.js') : root.GROUP_FACTS;
  const { lon, berthPos, routeKey, platformCode, BASE_FACTS, callsFact, factById } = F;
  // "Whether it stops at X", one fact per calling point that 10-90% of these trains call at, named by TIPLOC.
  function callFacts(items) {
    const n = new Map(); let linked = 0;
    for (const it of items) { if (!it.f || it.f[2] < 0) continue; linked++; for (const p of it.f[6] || []) { const t = it.D.tiplocs[p]; n.set(t, (n.get(t) || 0) + 1); } }
    const out = [];
    for (const [t, k] of n) if (linked && k / linked >= 0.1 && k / linked <= 0.9) out.push(callsFact(t));
    return out;
  }


  // ---------------------------------------------------------------- items
  // D: the data file; cx: the context file (or null); dirIdx/typeIdx; mode 'close'|'open'; berth: the chosen berth
  // (dynamic facts are read at the train's strike into it); out: Set of closure starts left out as anomalies.
  function buildItems(D, cx, dirIdx, typeIdx, mode, berth, out) {
    const hol = new Set(D.bankHolidays || []), items = [];
    D.closures.forEach((c, i) => {
      if (!c[2] || (out && out.has(c[0]))) return;
      const t = mode === 'close' ? c[3] : (c[4] || c[3]), f = mode === 'close' ? c[5] : (c[6] || c[5]);
      if (!t || t[0] !== dirIdx || t[1] !== typeIdx) return;
      const x = new Map(); let k = -1, s = null, sPrev = null;
      for (let j = 5, n = 0; j < t.length; j += 2, n++) {
        if (!x.has(t[j])) x.set(t[j], mode === 'close' ? -t[j + 1] : c[1] - t[j + 1]);
        if (t[j] === berth && k < 0) { k = n; s = t[j + 1]; sPrev = j > 5 ? t[j - 1] : null; }
      }
      const ctx = mode === 'close' && cx && cx.closures[i] && k >= 0 ? [cx.closures[i][0][k], cx.closures[i][1][k]] : null;
      items.push({ c, t, f: f || null, x, s, sPrev, cx: ctx, hol, hc: D.headcodes[t[2]], start: c[0], i, D });
    });
    return items;
  }

  // ---------------------------------------------------------------- rules 3, 4
  // Rule 3: >= 60 days of data -> judge on the last 30, fit on the rest; fewer -> alternate days.
  function markJudge(items) {
    if (!items.length) return;
    const first = Math.min(...items.map(i => i.start)), last = Math.max(...items.map(i => i.start));
    const long = (last - first) / DAY >= 60;
    for (const it of items) it.judge = long ? it.start >= last - 30 * DAY : Math.floor(it.start / DAY) % 2 === 1;
    return long ? 'fit before the last 30 days, judged on the last 30' : 'fit and judged on alternate days (under 60 days of data)';
  }
  const statsOf = xs => { const s = sortN(xs); return { n: s.length, med: q(s, 0.5), iqr: q(s, 0.75) - q(s, 0.25), p5: q(s, 0.05), s }; };
  // Rule 4: half the middle half, never under 15 s.
  const noiseOf = xs => Math.max(15, (statsOf(xs).iqr || 0) / 2);
  const seMed = st => (1.2533 * ((st.iqr || 1) / 1.349)) / Math.sqrt(Math.max(1, st.n));
  // Rules 6 and 8: two sets of trains differ if their medians are a noise level apart and more than chance would give,
  // or one's middle half is at least 1.5x the other's (both 30+ trains).
  function distinct(a, b, N) {
    if (!a.n || !b.n) return false;
    const d = Math.abs(a.med - b.med), se = Math.sqrt(seMed(a) ** 2 + seMed(b) ** 2);
    const byMedian = d >= N && d >= 2 * se;
    const bySpread = a.n >= 30 && b.n >= 30 && Math.max(a.iqr, b.iqr) >= 1.5 * Math.max(1, Math.min(a.iqr, b.iqr));
    return byMedian || bySpread;
  }

  // ---------------------------------------------------------------- berths the app times trains in (ticket 21)
  // On the direction's learned routes before the crossing, as the data file records them (dirs[].onRoute, read with the
  // engine's own route module), or the crossing itself (the lead). Only these can be a trigger: off the routes the app
  // can't time a train at all. A file built before 4 Dec doesn't record it: every berth counts, as it did then.
  const TIMED = new WeakMap();
  function timedSet(D, dirIdx) {
    let m = TIMED.get(D); if (!m) { m = new Map(); TIMED.set(D, m); }
    if (!m.has(dirIdx)) {
      const d = (D.dirs || [])[dirIdx], on = d && d.onRoute;
      m.set(dirIdx, on ? new Set(D.berths.map((b, i) => (Object.prototype.hasOwnProperty.call(on, b) || b === d.clear.to ? i : -1)).filter(i => i >= 0)) : null);
    }
    return m.get(dirIdx);
  }
  const canTime = (D, dirIdx, pos) => { const s = timedSet(D, dirIdx); return !s || s.has(pos); };
  const canTimeId = (D, dirIdx, id) => { const s = timedSet(D, dirIdx); if (!s) return true; const p = berthPos(D, id); return p != null && s.has(p); };

  // ---------------------------------------------------------------- rule 10: each group's own trigger berth
  // Barrier down: of the berths the app can time trains in, the one with the tightest middle half among those 90% of the
  // group's trains pass at least 60 s before the barrier in 95% of closures.
  function ownBerth(items, mode, clearBerth) {
    const fit = items.filter(i => !i.judge), n = fit.length; if (!n) return null;
    const by = new Map();
    for (const it of fit) for (const [b, x] of it.x) { if (!by.has(b)) by.set(b, []); by.get(b).push(x); }
    if (mode === 'open') { const xs = by.get(clearBerth); return xs && xs.length >= 0.9 * n ? { b: clearBerth, offset: statsOf(xs).med, cov: xs.length / n, iqr: statsOf(xs).iqr } : null; }
    let best = null;
    for (const [b, xs] of by) {
      if (xs.length < 0.9 * n || !canTime(fit[0].D, fit[0].t[0], b)) continue;
      const st = statsOf(xs); if (st.p5 < 60) continue;
      if (!best || st.iqr < best.iqr) best = { b, offset: st.med, cov: xs.length / n, iqr: st.iqr };
    }
    return best;
  }

  // ---------------------------------------------------------------- judging a grouping (rules 12, 13)
  // groups: [{ items }]; baseline: { b, offset }. Each group gets its own berth (rule 10) and median offset, fitted on
  // its fit items; judged on its judge items against the baseline.
  function judge(groups, baseline, mode, clearBerth, N) {
    let nb = 0, eb = 0, es = 0;
    const out = groups.map(g => {
      const own = ownBerth(g.items, mode, clearBerth) || (() => { const xs = g.items.filter(i => !i.judge).map(i => i.x.get(baseline.b)).filter(v => v != null); return xs.length ? { b: baseline.b, offset: statsOf(xs).med, fallback: true } : { ...baseline, fallback: true }; })();
      let n = 0, b0 = 0, b1 = 0;
      for (const it of g.items) { if (!it.judge) continue; const xb = it.x.get(baseline.b), xo = it.x.get(own.b); if (xb == null || xo == null) continue; n++; b0 += Math.abs(xb - baseline.offset); b1 += Math.abs(xo - own.offset); }
      nb += n; eb += b0; es += b1;
      return { ...g, own, judgeN: n, baseMiss: n ? b0 / n : null, splitMiss: n ? b1 / n : null, fitN: g.items.filter(i => !i.judge).length };
    });
    const helps = out.some(g => g.judgeN >= 10 && g.baseMiss - g.splitMiss >= N && g.baseMiss - g.splitMiss >= 0.3 * g.baseMiss);
    const harms = out.some(g => g.judgeN >= 10 && g.splitMiss - g.baseMiss > 10);
    return { groups: out, n: nb, baseMiss: nb ? eb / nb : null, splitMiss: nb ? es / nb : null, helps, harms, ok: helps && !harms };
  }
  // Rule 13: each group's rolling 30-day median at its berth, stepped weekly (weeks with 10+ trains); drift = range.
  function drift(items, b) {
    const pts = items.filter(i => i.x.has(b)).map(i => [i.start, i.x.get(b)]).sort((p, r) => p[0] - r[0]);
    if (!pts.length) return { series: [], range: 0 };
    const series = [];
    for (let end = pts[0][0] + 30 * DAY; end <= pts[pts.length - 1][0] + 7 * DAY; end += 7 * DAY) {
      const w = pts.filter(p => p[0] > end - 30 * DAY && p[0] <= end).map(p => p[1]); if (w.length >= 10) series.push([end, statsOf(w).med]); }
    const meds = series.map(p => p[1]);
    return { series, range: meds.length ? Math.max(...meds) - Math.min(...meds) : 0 };
  }

  // ---------------------------------------------------------------- one fact -> groups (rules 5-8, 11, 7's second look)
  const keyOf = (fact, it, bins) => F.keyFor(fact.value(it), bins);
  function groupFact(items, fact, ctxRun) {
    const { b, N, mode } = ctxRun;
    const fit = items.filter(i => !i.judge && i.x.has(b));
    // Continuous facts are cut into ten equal-count bins of the fitting trains first, so neighbours can merge.
    let bins = null, binLabels = null;
    if (fact.cont) {
      const vs = sortN(fit.map(i => fact.value(i)).filter(v => v != null)); if (vs.length < 60) return null;
      bins = [...new Set([1, 2, 3, 4, 5, 6, 7, 8, 9].map(k => q(vs, k / 10)))];
      binLabels = bins.length + 1;
    }
    const rows = new Map();
    for (const it of items) { const k = keyOf(fact, it, bins); if (!rows.has(k)) rows.set(k, { k, items: [] }); rows.get(k).items.push(it); }
    const stat = its => statsOf(its.filter(i => !i.judge).map(i => i.x.get(b)).filter(v => v != null));
    for (const r of rows.values()) r.st = stat(r.items);
    const none = rows.get('none'); rows.delete('none');
    let order = [...rows.values()];
    if (fact.kind === 'num' && !bins) order.sort((p, r) => Number(p.k) - Number(r.k));
    else if (bins) order.sort((p, r) => Number(p.k.slice(1)) - Number(r.k.slice(1)));
    else order = order.filter(r => r.st.n).sort((p, r) => p.st.med - r.st.med).concat(order.filter(r => !r.st.n));
    const notes = new Map();
    // Rules 6 + 8: walk along, merging neighbours that don't differ.
    const groups = [];
    for (const r of order) {
      const g = groups[groups.length - 1];
      if (g && (!r.st.n || !distinct(g.st, r.st, N))) { g.rows.push(r); g.items.push(...r.items); g.st = stat(g.items); notes.set(r.k, `merged with its neighbour: medians within the noise level (${Math.round(N)} s)`); }
      else { groups.push({ rows: [r], items: r.items.slice(), st: r.st }); notes.set(r.k, 'starts a group'); }
    }
    // Rule 7: too small -> a second look on all data on file (alternate weeks), else merge.
    const small = g => g.items.filter(i => !i.judge).length < 30 || g.items.filter(i => i.judge).length < 10;
    let changed = true;
    while (changed && groups.length > 1) {
      changed = false;
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]; if (!small(g) || g.keptAll) continue;
        const target = fact.kind === 'num' ? [groups[gi - 1], groups[gi + 1]].filter(Boolean).sort((p, r) => Math.abs(p.st.med - g.st.med) - Math.abs(r.st.med - g.st.med))[0]
          : groups.filter(o => o !== g).sort((p, r) => Math.abs(p.st.med - g.st.med) - Math.abs(r.st.med - g.st.med))[0];
        const look = secondLook(g, target, ctxRun);
        if (look.keep) { g.keptAll = look; continue; }
        target.rows.push(...g.rows); target.items.push(...g.items); target.st = stat(target.items);
        for (const r of g.rows) notes.set(r.k, `too few trains (${g.items.length}): merged; ${look.why}`);
        groups.splice(gi, 1); changed = true; break;
      }
    }
    // Rule 11: trains with no value join the largest group unless they are a distinct group of their own.
    if (none && none.items.length) {
      const largest = groups.slice().sort((p, r) => r.items.length - p.items.length)[0];
      if (largest && !(none.st.n >= 30 && none.items.filter(i => i.judge).length >= 10 && distinct(none.st, largest.st, N))) {
        largest.rows.push(none); largest.items.push(...none.items); largest.st = stat(largest.items); notes.set('none', 'no value: joins the largest group');
      } else { groups.push({ rows: [none], items: none.items.slice(), st: none.st }); notes.set('none', 'no value: a distinct group of its own'); }
    }
    return { fact, bins, binLabels, groups, notes };
  }
  // Rule 7's second look: alternate weeks across all data; distinct, survives resampling, helps (rule 12), stable (13).
  function secondLook(g, target, ctxRun) {
    const { b, N } = ctxRun;
    if (!target) return { keep: false, why: 'nothing to compare with' };
    const alt = it => Math.floor(it.start / (7 * DAY)) % 2 === 1;
    const gf = g.items.filter(i => !alt(i) && i.x.has(b)), gj = g.items.filter(i => alt(i) && i.x.has(b));
    if (gf.length < 30 || gj.length < 10) return { keep: false, why: `still too few on all data on file (${gf.length + gj.length} trains)` };
    const gs = statsOf(g.items.filter(i => i.x.has(b)).map(i => i.x.get(b))), ts = statsOf(target.items.filter(i => i.x.has(b)).map(i => i.x.get(b)));
    if (!distinct(gs, ts, N)) return { keep: false, why: 'not distinct on all data on file' };
    let ok = 0; const xs = gs.s;
    for (let r = 0; r < 200; r++) { const sample = []; for (let k = 0; k < xs.length; k++) sample.push(xs[(Math.random() * xs.length) | 0]); if (Math.abs(statsOf(sample).med - ts.med) >= N) ok++; }
    if (ok < 180) return { keep: false, why: `not stable when resampled (${Math.round(ok / 2)}% of resamples)` };
    const off = statsOf(gf.map(i => i.x.get(b))).med, tOff = ts.med;
    const base = gj.reduce((s, i) => s + Math.abs(i.x.get(b) - tOff), 0) / gj.length, own = gj.reduce((s, i) => s + Math.abs(i.x.get(b) - off), 0) / gj.length;
    if (!(base - own >= N && base - own >= 0.3 * base)) return { keep: false, why: 'its own setting does not help enough on all data on file' };
    const dr = drift(g.items, b); if (dr.range > N) return { keep: false, why: `drifts over time (${Math.round(dr.range)} s)` };
    return { keep: true, why: `kept on all data on file (${gf.length + gj.length} trains)`, n: gf.length + gj.length };
  }

  // ---------------------------------------------------------------- the order of importance (agreed 1 Dec)
  // Options are ranked level by level. At each level every option whose difference from the best is SMALL stays in; the
  // next level decides among them. Small = within chance (the judging days re-drawn at random 400 times, the 95% range
  // of the difference includes zero) or under a floor nobody would notice (percentages: under 1 closure a day; average
  // gap: under 3 s for barrier down, 1 s for barrier up). Then fewer groups, then the larger smallest group.
  // e = actual minus predicted time (s); x = seconds at the trigger.
  const LEVELS = {
    close: [
      { id: 'early30', name: 'Early by more than 30 s', pct: true, f: e => (e < -30 ? 100 : 0) },
      { id: 'gap', name: 'Average gap', floor: 3, f: e => Math.abs(e) },
      { id: 'late60', name: 'Late by more than 60 s', pct: true, f: e => (e > 60 ? 100 : 0) },
    ],
    open: [
      { id: 'late10', name: 'Still down more than 10 s after the predicted time', pct: true, f: e => (e > 10 ? 100 : 0) },
      { id: 'gap', name: 'Average gap', floor: 1, f: e => Math.abs(e) },
      { id: 'early10', name: 'Up more than 10 s before the predicted time', pct: true, f: e => (e < -10 ? 100 : 0) },
    ],
  };
  let OPT_SEQ = 0;   // every option gets one id for the whole session (comparisons are remembered per set of trains)
  // The judged closures of a set of trains, numbered, with their day; perDay = closures counted per judging day.
  function rankCtx(items, mode) {
    const judged = items.filter(i => i.judge), pos = new Map(), dayOf = [], dayIdx = new Map();
    judged.forEach((it, k) => { pos.set(it, k); const d = Math.floor(it.start / DAY); if (!dayIdx.has(d)) dayIdx.set(d, dayIdx.size); dayOf.push(dayIdx.get(d)); });
    return { mode, levels: LEVELS[mode], pos, dayOf, nDays: dayIdx.size, perDay: dayIdx.size ? judged.length / dayIdx.size : 0, memo: new Map(), seq: 0 };
  }
  // An option = { groups: [{ items, own: { b, offset } }] }; its errors on the judged closures (NaN = not counted:
  // the train never entered its trigger berth).
  function optErrors(ctx, opt) {
    if (opt._err && opt._ctx === ctx) return opt._err;
    const e = new Float64Array(ctx.dayOf.length).fill(NaN);
    for (const g of opt.groups) for (const it of g.items) { const k = ctx.pos.get(it); if (k == null) continue; const x = it.x.get(g.own.b); if (x != null) e[k] = x - g.own.offset; }
    opt._err = e; opt._ctx = ctx; if (opt._id == null) opt._id = ++OPT_SEQ; opt.nGroups = opt.groups.length; opt.smallest = Math.min(...opt.groups.map(g => g.items.length));
    return e;
  }
  function levelValue(ctx, opt, lv) { const e = optErrors(ctx, opt); let s = 0, n = 0; for (let k = 0; k < e.length; k++) if (!isNaN(e[k])) { s += lv.f(e[k]); n++; } return n ? s / n : null; }
  // B minus A at one level, on the closures counted in both: { d, small, why }.
  function compareAt(ctx, A, B, lv) {
    optErrors(ctx, A); optErrors(ctx, B);
    const key = `${A._id}|${B._id}|${lv.id}`; if (ctx.memo.has(key)) return ctx.memo.get(key);
    const ea = A._err, eb = B._err, S = new Float64Array(ctx.nDays), C = new Float64Array(ctx.nDays);
    let s = 0, n = 0;
    for (let k = 0; k < ea.length; k++) { if (isNaN(ea[k]) || isNaN(eb[k])) continue; const v = lv.f(eb[k]) - lv.f(ea[k]); S[ctx.dayOf[k]] += v; C[ctx.dayOf[k]]++; s += v; n++; }
    const d = n ? s / n : 0, floor = lv.pct ? (ctx.perDay ? 100 / ctx.perDay : 100) : lv.floor;
    let res;
    if (Math.abs(d) < floor) res = { d, small: true, why: 'floor', floor };
    else {
      let seed = 12345; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, ds = [];
      for (let r = 0; r < 400; r++) { let ss = 0, nn = 0; for (let j = 0; j < ctx.nDays; j++) { const dd = (rnd() * ctx.nDays) | 0; ss += S[dd]; nn += C[dd]; } ds.push(nn ? ss / nn : 0); }
      ds.sort((p, q) => p - q); const lo = ds[10], hi = ds[389];
      res = { d, small: lo <= 0 && hi >= 0, why: lo <= 0 && hi >= 0 ? 'chance' : 'real', range: [lo, hi], floor };
    }
    ctx.memo.set(key, res); return res;
  }
  // Which of A and B the order prefers, and at which level: { winner: 'A'|'B'|null, level, d }.
  function pairwise(ctx, A, B) {
    for (const lv of ctx.levels) { const c = compareAt(ctx, A, B, lv); if (!c.small) return { winner: c.d < 0 ? 'B' : 'A', level: lv.id, name: lv.name, d: c.d, pct: !!lv.pct }; }
    optErrors(ctx, A); optErrors(ctx, B);
    if (A.nGroups !== B.nGroups) return { winner: A.nGroups < B.nGroups ? 'A' : 'B', level: 'groups', name: 'Groups', d: B.nGroups - A.nGroups };
    if (A.smallest !== B.smallest) return { winner: A.smallest > B.smallest ? 'A' : 'B', level: 'smallest', name: 'Smallest group', d: B.smallest - A.smallest };
    return { winner: null, level: null };
  }
  // Rank options head to head. Option B beats option A when, at the first measure (in the order of importance) where
  // they differ by more than a small amount, B is better; if no measure differs, the simpler one wins (fewer groups,
  // then the larger smallest group). The top option is one that no other option beats; then the next among the rest,
  // and so on. (Rare circles, A beats B beats C beats A, are settled by the fewest head-to-head losses.) Returns the
  // order (best first, up to `upTo` places), per option how the option above it beats it, and the measure values.
  function championOf(ctx, opts, idxs, values) {
    const simp = (p, q) => opts[p].nGroups - opts[q].nGroups || opts[q].smallest - opts[p].smallest || p - q;
    const lex = idxs.slice().sort((p, q) => { for (let l = 0; l < ctx.levels.length; l++) { const x = values[p][l] ?? Infinity, y = values[q][l] ?? Infinity; if (x !== y) return x - y; } return simp(p, q); });
    const fewestLosses = () => idxs.map(i => [i, idxs.filter(j => j !== i && pairwise(ctx, opts[i], opts[j]).winner === 'B').length])
      .sort((x, y) => x[1] - y[1] || simp(x[0], y[0]))[0][0];
    let champ = idxs.slice().sort(simp)[0]; const was = new Set([champ]);
    for (let pass = 0; pass < 6; pass++) {
      let changed = false;
      for (const i of lex) {
        if (i === champ) continue;
        if (pairwise(ctx, opts[champ], opts[i]).winner === 'B') { if (was.has(i)) return fewestLosses(); champ = i; was.add(i); changed = true; }
      }
      if (!changed) return champ;
    }
    return fewestLosses();
  }
  function rankOptions(ctx, opts, upTo) {
    for (const o of opts) optErrors(ctx, o);
    const values = opts.map(o => ctx.levels.map(lv => levelValue(ctx, o, lv)));
    let remaining = opts.map((o, i) => i); const order = [], lost = new Array(opts.length).fill(null);
    while (remaining.length && order.length < (upTo || opts.length)) {
      const w = championOf(ctx, opts, remaining, values);
      if (order.length) { const pw = pairwise(ctx, opts[order[order.length - 1]], opts[w]);
        lost[w] = pw.winner === 'A' ? { level: pw.level, name: pw.name, d: pw.d, pct: !!pw.pct } : pw.winner == null ? { level: 'tie', name: 'Tied on everything', d: 0 } : { level: 'circle', name: pw.name, d: pw.d, pct: !!pw.pct }; }
      order.push(w); remaining = remaining.filter(i => i !== w);
    }
    return { order, lost, values };
  }

  function splitsInside(its, usable, used, base, env) {
    const { mode, clearBerth, N, ctxRun } = env;
    const tried = [], ctx = rankCtx(its, mode), whole = { groups: [{ items: its, own: base }] };
    for (const fact of usable) {
      if (used.has(fact.id)) continue;
      const gf = groupFact(its, fact, ctxRun); if (!gf || gf.groups.length < 2) { tried.push({ fact: fact.id, verdict: 'no groups that differ' }); continue; }
      const jr = judge(gf.groups, base, mode, clearBerth, N);
      tried.push({ fact: fact.id, verdict: jr.harms ? 'harms a group' : 'compared', groups: gf.groups.length, baseMiss: jr.baseMiss, splitMiss: jr.splitMiss, gf, jr, opt: { groups: jr.groups } });
    }
    // Ties go to timetable facts, then signalling, then the clock (the old rule 14's last step), via the input order.
    const cands = tried.filter(t => t.verdict === 'compared').sort((p, r) => p.gf.fact.cls - r.gf.fact.cls);
    for (const t of tried) if (t.opt) { t.vsWhole = pairwise(ctx, whole, t.opt); t.verdict = t.verdict === 'harms a group' ? t.verdict : t.vsWhole.winner === 'B' ? 'better than leaving them whole' : 'not better than leaving them whole'; }
    const R = rankOptions(ctx, [whole, ...cands.map(t => t.opt)], 1), w = R.order[0];
    return { best: w > 0 ? cands[w - 1] : null, tried, ctx };
  }
  // What splitting these trains again would do (for a group of an option that wasn't built by the proposal).
  function insideOf(items, facts, usedIds, base, opts) {
    const N = opts.N, ctxRun = { b: opts.b, N, mode: opts.mode };
    const r = splitsInside(items, facts.filter(f => !(f.closeOnly && opts.mode !== 'close')), new Set(usedIds), base, { mode: opts.mode, clearBerth: opts.clearBerth, N, ctxRun });
    return { tried: r.tried, best: r.best ? r.best.fact : null };
  }

  // A group's own setting before splitting it again (rule 9): its own trigger berth (rule 10), else its median at the
  // type's berth.
  function groupBase(items, mode, clearBerth, baseline) {
    const own = ownBerth(items, mode, clearBerth); if (own) return own;
    const xs = items.filter(i => !i.judge && i.x.has(baseline.b)).map(i => i.x.get(baseline.b));
    return xs.length ? { b: baseline.b, offset: statsOf(xs).med } : baseline;
  }

  // ---------------------------------------------------------------- rules 9, 12, 14: the proposal
  // facts: list of facts (BASE_FACTS + callFacts), baseline: { b, offset } (the type's own setting); returns the chosen
  // grouping as leaves with conditions, plus every fact tried.
  function propose(items, facts, opts) {
    const mode = opts.mode, clearBerth = opts.clearBerth;
    const how = markJudge(items);
    const b = opts.berth, xsAll = items.filter(i => !i.judge && i.x.has(b)).map(i => i.x.get(b));
    if (xsAll.length < 30) return { how, none: 'too few closures at this berth to look for groups' };
    const N = noiseOf(xsAll);
    const baseline = opts.baseline || { b, offset: statsOf(xsAll).med };
    const ctxRun = { b, N, mode };
    const usable = facts.filter(f => !(f.closeOnly && mode !== 'close'));
    // Rule 12 inside a group (rule 9) is judged against that group's OWN setting, not the type's: otherwise any
    // sub-split of a group that differs from the type would look like an improvement.
    const bestSplit = (its, used, depth, base) => splitsInside(its, usable, used, base, { mode, clearBerth, N, ctxRun });
    // Rule 9: split again inside each group while groups stay big enough (depth 3 at most).
    // Each leaf keeps what was tried inside it (triedInside) or why nothing was (insideNote), for the tool to show.
    function grow(its, conds, used, depth, base) {
      if (depth >= 3) return { leaves: [{ conds, items: its, triedInside: null, insideNote: 'three levels deep already (rule 9 stops there)' }], tried: [] };
      const { best, tried } = bestSplit(its, used, depth, base);
      if (!best) return { leaves: [{ conds, items: its, triedInside: tried, insideNote: null }], tried };
      const leaves = [];
      best.gf.groups.forEach((g, gi) => {
        const cond = { fact: best.fact, keys: g.rows.map(r => r.k), bins: best.gf.bins, kept: g.keptAll ? g.keptAll.why : null };
        const fitN = g.items.filter(i => !i.judge).length;
        if (fitN >= 60) {
          const sub = grow(g.items, [...conds, cond], new Set([...used, best.fact]), depth + 1, groupBase(g.items, mode, clearBerth, baseline)); leaves.push(...sub.leaves);
        }
        else leaves.push({ conds: [...conds, cond], items: g.items, triedInside: null, insideNote: `only ${fitN} trains to work from; splitting again needs 60 (rule 9)` });
      });
      return { leaves, tried, chosen: best };
    }
    const top = grow(items, [], new Set(), 0, baseline);
    const final = judge(top.leaves, baseline, mode, clearBerth, N);
    for (const g of final.groups) { g.drift = drift(g.items, g.own.b); g.drifting = g.drift.range > N; }
    return { how, N, baseline, leaves: final.groups, overall: final, tried: top.tried, chosen: top.chosen || null };
  }

  // Two-step options for the Compare table: a first fact, then inside each of its groups (60+ fitting trains) the second
  // fact that brings that group closest without making any part of it more than 10 s worse (rule 12), judged against
  // the group's own setting (rule 9). Shown whether or not they pass, so they can be weighed; steps says how each did.
  // tops: [{ fact, gf }] single-fact groupings; returns [{ fact, leaves: [{ conds, items }], steps: [{ group, fact, jr }] }].
  function twoStep(tops, facts, opts) {
    const { mode, clearBerth, b, N, baseline } = opts, ctxRun = { b, N, mode }, res = [];
    for (const t of tops) {
      const leaves = [], steps = [];
      t.gf.groups.forEach((g, k) => {
        const cond = { fact: t.fact, keys: g.rows.map(r => r.k), bins: t.gf.bins || null };
        let best = null;
        if (g.items.filter(i => !i.judge).length >= 60) {
          const base = groupBase(g.items, mode, clearBerth, baseline), cands = [];
          for (const f of facts) {
            if (f.id === t.fact || (f.closeOnly && mode !== 'close')) continue;
            const sg = groupFact(g.items, f, ctxRun); if (!sg || sg.groups.length < 2) continue;
            const jr = judge(sg.groups, base, mode, clearBerth, N);
            if (!jr.harms) cands.push({ f, sg, jr, opt: { groups: jr.groups } });
          }
          if (cands.length) { const ctx = rankCtx(g.items, mode), R = rankOptions(ctx, cands.map(c => c.opt), 1); best = cands[R.order[0]]; best.vsWhole = pairwise(ctx, { groups: [{ items: g.items, own: base }] }, best.opt); }
        }
        if (best) {
          const first = leaves.length;
          best.sg.groups.forEach(sgg => leaves.push({ conds: [cond, { fact: best.f.id, keys: sgg.rows.map(r => r.k), bins: best.sg.bins || null }], items: sgg.items }));
          steps.push({ group: k, fact: best.f.id, jr: best.jr, vsWhole: best.vsWhole, leaves: [first, leaves.length - 1] });
        } else leaves.push({ conds: [cond], items: g.items });
      });
      if (steps.length) res.push({ fact: t.fact, leaves, steps });
    }
    return res;
  }

  // ---------------------------------------------------------------- comparing options (the tool's Compare table)
  // The same measures as the stats tiles, from [seconds at the trigger, error] pairs; error = seconds the barrier came
  // down (or was fully up) after the predicted time, so negative = earlier than predicted.
  function measure(rows, mode) {
    const n = rows.length; if (!n) return null;
    let gap = 0, a = 0, b = 0, c = 0, z = 0;
    for (const [x, e] of rows) {
      gap += Math.abs(e);
      if (mode === 'close') { if (e < 0) a++; if (e > 60) b++; if (x >= 90 && e >= 0) c++; if (e < -30) z++; }
      else { if (e > 0) a++; if (Math.abs(e) <= 10) b++; if (e > 10) c++; if (e < -10) z++; }
    }
    return mode === 'close' ? { n, gap: gap / n, early: a / n, late60: b / n, full: c / n, early30: z / n } : { n, gap: gap / n, late: a / n, w10: b / n, late10: c / n, early10: z / n };
  }
  const MOVE_SECS = 15;   // a train counts as moved when its predicted time changes by at least this (rule 4's floor)
  const weekOf = t => Math.floor((t / DAY + 3) / 7);   // weeks starting Monday
  // groups: judged groups ({ items, own: { b, offset } }); baseline: the one setting ({ b, offset }).
  // Judging days only (rule 3), except `weeks`: each week on file judged with settings worked out from all the other
  // weeks (group medians at the group's own berth, the one setting's median at its berth), so it shows whether the
  // option helps steadily or only on a few days.
  function evaluate(groups, baseline, mode) {
    const before = [], after = [], movedB = [], movedA = [], days = new Set();
    for (const g of groups) for (const it of g.items) {
      if (!it.judge) continue;
      const xb = it.x.get(baseline.b), xo = it.x.get(g.own.b); if (xb == null || xo == null) continue;
      const eb = xb - baseline.offset, eo = xo - g.own.offset; days.add(Math.floor(it.start / DAY));
      before.push([xb, eb]); after.push([xo, eo]);
      if (Math.abs(eb - eo) >= MOVE_SECS) { movedB.push([xb, eb]); movedA.push([xo, eo]); }
    }
    const sorted = (its, b) => its.filter(i => i.x.has(b)).map(i => [i.x.get(b), weekOf(i.start)]).sort((p, r) => p[0] - r[0]);
    const medExcept = (arr, w) => {   // median (same definition as statsOf) of the values outside week w
      let n = 0; for (const p of arr) if (p[1] !== w) n++; if (!n) return null;
      const want = Math.floor(0.5 * n); let k = 0; for (const p of arr) { if (p[1] === w) continue; if (k++ === want) return p[0]; } return null;
    };
    const all = groups.flatMap(g => g.items), base = sorted(all, baseline.b), gs = groups.map(g => sorted(g.items, g.own.b));
    const byWeek = groups.map(g => { const m = new Map(); for (const it of g.items) { const w = weekOf(it.start); if (!m.has(w)) m.set(w, []); m.get(w).push(it); } return m; });
    let better = 0, worse = 0, total = 0;
    for (const w of [...new Set(all.map(i => weekOf(i.start)))]) {
      const mb = medExcept(base, w); if (mb == null) continue;
      let n = 0, s0 = 0, s1 = 0;
      groups.forEach((g, k) => {
        const mg = medExcept(gs[k], w);
        for (const it of byWeek[k].get(w) || []) {
          const xb = it.x.get(baseline.b), xo = it.x.get(g.own.b); if (xb == null || xo == null) continue;
          n++; s0 += Math.abs(xb - mb); s1 += mg == null ? Math.abs(xb - mb) : Math.abs(xo - mg);
        }
      });
      if (n < 10) continue;
      total++; const d = (s1 - s0) / n; if (d < -0.5) better++; else if (d > 0.5) worse++;
    }
    return { sizes: groups.map(g => g.items.length), days: days.size, all: { before: measure(before, mode), after: measure(after, mode) },
      moved: { n: movedA.length, before: measure(movedB, mode), after: measure(movedA, mode) }, weeks: { better, worse, total } };
  }

  // Berth timings (ticket 16) are calculated by the app's shared module, src/groups/timings.js (the page loads it as
  // timings.js), not here: the tool and the app's writer use the same code.

  // One closure as an item (for checking which group a closure belongs to under a saved grouping): facts.js, shared
  // with the app's tools.
  const itemOf = F.itemOf;
  const API = { FACTS: F, BASE_FACTS, callFacts, buildItems, itemOf, factById, berthPos, routeKey, platformCode, canTime, canTimeId, keyOf, markJudge, noiseOf, distinct, ownBerth, judge, drift, groupFact, propose, statsOf, lon, evaluate, MOVE_SECS, twoStep, groupBase, LEVELS, rankCtx, rankOptions, pairwise, compareAt, levelValue, insideOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.RULES = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
