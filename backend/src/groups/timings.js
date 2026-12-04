/*
 * Berth timings per train type and group (logic tool ticket 16; map standing decisions of 2 Dec), calculated by code
 * from a crossing's data file: no one locks them in (Rich, 4 Dec: "there's no way for the user to validate they're
 * correct, so they just need to be calculated by the code"). ONE module for the logic tool, which shows them, and the
 * app's writer (tools/write-logic.js), which writes them: the two can't differ. No page or crossing specifics.
 *
 *  - From every berth a train enters: predicted barrier down = that moment + the group's median seconds STRAIGHT from
 *    this berth to its trigger + the offset (barrier up: to the barrier-up berth + the lag).
 *  - Before the signalling sees the train: the live board of the last station it calls at before the crossing, its
 *    departure + the group's median seconds from leaving that station to the trigger + the offset.
 *  - No board: booked time at the timing point before the crossing + the crossing's measured (median) share of the
 *    booked run to the next timing point - the lead (Rich, 4 Dec: the median).
 *
 * Dates: the last WINDOW_DAYS of the data file. Too few trains (MIN_TRAINS) in a population on those days: the same
 * population on all days, then the next population (this group -> the train type -> all trains this way; the all-days
 * steps agreed by Rich 4 Dec).
 *
 * The check that stands in for a person (the grouping rules' 3 and 12 applied to timings): every timing taken from
 * this group's own trains is measured again on the days before the last WINDOW_DAYS and used to predict the last
 * WINDOW_DAYS; if it predicts this group's closures there more than HARMS_SECS further off on average than the train
 * type's timing measured the same way, the type's timing is used instead, and the berth says so.
 *
 * Closures: the data file's (tools/logic-data.js). A closure's train is its first to cross (barrier down) or its last
 * (barrier up); times are seconds from the closure's start. Populations are lists of closure indices.
 */
(function (root) {
  'use strict';
  const MIN_TRAINS = 10;        // rule 7's judging minimum
  const WINDOW_DAYS = 30;       // rule 3: the last 30 days
  const HARMS_SECS = 10;        // rule 12: no more than 10 s further off on average than one setting
  const DAY = 86400;

  const sortN = a => a.slice().sort((x, y) => x - y);
  const q = (s, p) => (s.length ? s[Math.min(s.length - 1, Math.max(0, Math.floor(p * s.length)))] : null);
  const quart = xs => { const s = sortN(xs); return { n: s.length, med: q(s, 0.5), p25: q(s, 0.25), p75: q(s, 0.75) }; };
  const strikesOf = t => { const m = new Map(); for (let j = 5; j < t.length; j += 2) if (!m.has(t[j])) m.set(t[j], t[j + 1]); return m; };
  // Seconds a train spent in each berth on its first visit: from its strike into the berth to its next strike (into
  // another berth). The engine's "sits longer than usual" rule (ticket 17) reads the median of these.
  const staysOf = t => { const m = new Map();
    for (let j = 5; j < t.length; j += 2) { if (m.has(t[j])) continue; let k = j + 2; while (k < t.length && t[k] === t[j]) k += 2; if (k < t.length) m.set(t[j], t[k + 1] - t[j + 1]); }
    return m; };
  const trainOf = (c, mode) => (mode === 'close' ? c[3] : (c[4] || c[3]));
  const toEvent = (c, mode, s) => (mode === 'close' ? -s : c[1] - s);       // seconds from a strike to the barrier event

  // The measures in Rich's order of importance (grouping rule 14), from [seconds before the event, error] pairs, error =
  // real minus predicted time (s). Barrier down: early by more than 30 s, average gap, late by more than 60 s; barrier
  // up: still down more than 10 s after the predicted time, average gap, up more than 10 s before it.
  function measure(rows, mode) {
    const n = rows.length; if (!n) return null;
    let gap = 0, a = 0, b = 0;
    for (const [, e] of rows) { gap += Math.abs(e); if (mode === 'close') { if (e < -30) a++; if (e > 60) b++; } else { if (e > 10) a++; if (e < -10) b++; } }
    return mode === 'close' ? { n, early30: a / n, gap: gap / n, late60: b / n } : { n, late10: a / n, gap: gap / n, early10: b / n };
  }

  // The closures each timing is measured on, for one direction, train type and group (inGroup(c, ci) -> bool; null =
  // the whole type): on the last WINDOW_DAYS and on all days, for the group, the type and all trains this way, plus the
  // group's and type's closures before the last WINDOW_DAYS (for the check). `skip`: start times of closures left out
  // (anomalies, rule 2).
  function populations(D, { dirIdx, typeIdx, mode, inGroup, skip }) {
    const last = D.closures.reduce((m, c) => Math.max(m, c[0]), 0), cut = last - WINDOW_DAYS * DAY;
    const P = { group: [], type: [], all: [], groupAll: [], typeAll: [], allAll: [], cut };
    for (let ci = 0; ci < D.closures.length; ci++) {
      const c = D.closures[ci]; if (!c[2] || (skip && skip.has(c[0]))) continue;
      const t = trainOf(c, mode); if (!t || t[0] !== dirIdx) continue;
      const recent = c[0] >= cut; P.allAll.push(ci); if (recent) P.all.push(ci);
      if (t[1] !== typeIdx) continue; P.typeAll.push(ci); if (recent) P.type.push(ci);
      if (inGroup && !inGroup(c, ci)) continue; P.groupAll.push(ci); if (recent) P.group.push(ci);
    }
    return P;
  }
  const SOURCES = [['group', 'group'], ['groupAll', 'group, all days'], ['type', 'type'], ['typeAll', 'type, all days'], ['all', 'all'], ['allAll', 'all, all days']];
  const pickSource = (minN, src) => { for (const [name, xs] of src) if (xs && xs.length >= minN) return [name, xs]; return [null, null]; };
  const before = (D, list, cut) => list.filter(ci => D.closures[ci][0] < cut);

  // The berth ladder. o: { mode, target (berth position: trigger or barrier-up berth), add (offset or lag),
  // canTime(pos), grey(pos) (optional: shown, not used) }. Rows (`stay`: the usual seconds in the berth, from the same
  // trains as its timing): every berth the app can time trains in from which a
  // population reached the target; each with its timing (seconds to the target), where it came from, the check, and how
  // this group's closures on the last WINDOW_DAYS would have been predicted from it. A train counts from its first strike
  // of a berth; barrier down, only trains that reached the trigger before crossing.
  function berthLadder(D, pops, o) {
    const T = o.target, mode = o.mode;
    const reached = (c, st) => { const t = trainOf(c, mode), sT = st.get(T); return sT != null && !(mode === 'close' && sT > t[3]) ? sT : null; };
    // per berth, the seconds straight to the target; alongside (stays), the same trains' seconds in the berth
    const collect = list => { const by = new Map(); by.stays = new Map();
      for (const ci of list) { const c = D.closures[ci], t = trainOf(c, mode), st = strikesOf(t), sT = reached(c, st); if (sT == null) continue;
        const sy = staysOf(t);
        for (const [b, s] of st) if (b !== T && s < sT) { let a = by.get(b); if (!a) { by.set(b, a = []); by.stays.set(b, []); } a.push(sT - s); by.stays.get(b).push(sy.has(b) ? sy.get(b) : sT - s); } }
      return by; };
    const chain = SOURCES.filter(([k]) => pops[k]).map(([k, name]) => [name, collect(pops[k])]), G = chain[0][1];
    // the check: group and type medians on the days before the last WINDOW_DAYS, judged on this group's recent closures
    const fitG = collect(before(D, pops.groupAll || [], pops.cut)), fitT = collect(before(D, pops.typeAll || [], pops.cut));
    const judge = new Map();     // berth -> [[x, sT - s]] for this group's recent closures
    for (const ci of pops.group) { const c = D.closures[ci], st = strikesOf(trainOf(c, mode)), sT = reached(c, st); if (sT == null) continue;
      for (const [b, s] of st) { if (s >= sT) continue; const x = toEvent(c, mode, s); if (x <= 0) continue; let a = judge.get(b); if (!a) judge.set(b, a = []); a.push([x, sT - s]); } }
    const gapOf = (pairs, secs) => pairs.reduce((sum, [x, v]) => sum + Math.abs(x - (secs + o.add)), 0) / pairs.length;
    const rows = [];
    for (const b of new Set(chain.flatMap(([, m]) => [...m.keys()]))) {
      if (o.canTime && !o.canTime(b)) continue;
      const stays = name => { const m = (chain.find(([n]) => n === name) || [])[1]; return m ? m.stays.get(b) : null; };
      let [source, xs] = pickSource(MIN_TRAINS, chain.map(([name, m]) => [name, m.get(b)])), st = xs ? quart(xs) : null, check = null;
      if (source === 'group' || source === 'group, all days') {
        const fg = fitG.get(b), ft = fitT.get(b), jd = judge.get(b);
        if (fg && ft && jd && fg.length >= MIN_TRAINS && ft.length >= MIN_TRAINS && jd.length >= MIN_TRAINS) {
          const own = gapOf(jd, quart(fg).med), typ = gapOf(jd, quart(ft).med);
          check = { own, type: typ, n: jd.length, harms: own - typ > HARMS_SECS };
          if (check.harms) { const alt = pickSource(MIN_TRAINS, chain.filter(([name]) => name.startsWith('type') || name.startsWith('all')).map(([name, m]) => [name, m.get(b)]));
            if (alt[0]) { [source, xs] = alt; st = quart(xs); } }
        }
      }
      // the usual time in the berth: the median stay of the same trains the timing came from
      const sy = source ? stays(source) : null, stay = sy && sy.length ? quart(sy).med : null;
      rows.push({ b, nGroup: (G.get(b) || []).length, source, n: st ? st.n : 0, secs: st ? st.med : null, p25: st ? st.p25 : null, p75: st ? st.p75 : null, stay, check, grey: !!(o.grey && o.grey(b)) });
    }
    const timing = new Map(rows.filter(r => r.secs != null).map(r => [r.b, r.secs])), errs = new Map(), trig = [];
    let nReached = 0;
    for (const ci of pops.group) {
      const c = D.closures[ci], st = strikesOf(trainOf(c, mode)), sT = reached(c, st); if (sT == null) continue;
      nReached++;
      for (const [b, s] of st) { if (s >= sT || !timing.has(b)) continue; const x = toEvent(c, mode, s); if (x <= 0) continue;
        let a = errs.get(b); if (!a) errs.set(b, a = []); a.push([x, x - (timing.get(b) + o.add)]); }
      const xT = toEvent(c, mode, sT); if (xT > 0) trig.push([xT, xT - o.add]);
    }
    for (const r of rows) r.meas = measure(errs.get(r.b) || [], mode);
    rows.sort((x, y) => (y.secs ?? -Infinity) - (x.secs ?? -Infinity) || y.nGroup - x.nGroup);
    return { rows, nGroup: pops.group.length, nReached, atTarget: measure(trig, mode), switched: rows.filter(r => r.check && r.check.harms).length };
  }

  // When the closure's first train left the last station it called at before the crossing: the strike after its last
  // strike of one of that station's platform berths before it crossed, or null. platforms: Map(TIPLOC position ->
  // Set(berth positions)), from the data file's dirs[].platforms (learned routes).
  function departureOf(c, platforms) {
    const t = c[3], f = c[5]; if (!t || !f || f[11] == null || f[11] < 0) return null;
    const plats = platforms.get(f[11]); if (!plats) return null;
    let dep = null;
    for (let j = 5; j + 2 < t.length; j += 2) { if (t[j + 1] >= t[3]) break; if (plats.has(t[j]) && t[j + 2] !== t[j]) dep = t[j + 3]; }
    return dep != null && dep <= t[3] ? { dep, station: f[11] } : null;
  }
  function platformMap(D, dirIdx) {
    const m = new Map();
    for (const p of (D.dirs[dirIdx] || {}).platforms || []) { const si = D.tiplocs.indexOf(p.station), bi = D.berths.indexOf(p.berth); if (si < 0 || bi < 0) continue; if (!m.has(si)) m.set(si, new Set()); m.get(si).add(bi); }
    return m;
  }
  // The board step (barrier down): per station the trains last called at, the median seconds from leaving it to the
  // trigger; and how this group's recent closures would have been predicted by a board that knew the real departure.
  function boardStep(D, pops, o) {
    const T = o.target;
    const collect = list => { const by = new Map();
      for (const ci of list) { const c = D.closures[ci], d = departureOf(c, o.platforms); if (!d) continue;
        const sT = strikesOf(c[3]).get(T); if (sT == null || sT > c[3][3]) continue;
        let a = by.get(d.station); if (!a) by.set(d.station, a = []); a.push({ v: sT - d.dep, dep: d.dep }); }
      return by; };
    const chain = SOURCES.filter(([k]) => pops[k]).map(([k, name]) => [name, collect(pops[k])]), G = chain[0][1], rows = [];
    for (const stn of new Set(chain.flatMap(([, m]) => [...m.keys()]))) {
      const [source, xs] = pickSource(MIN_TRAINS, chain.map(([name, m]) => [name, m.get(stn) ? m.get(stn).map(r => r.v) : null])), st = xs ? quart(xs) : null;
      const own = G.get(stn) || [];
      rows.push({ station: stn, nGroup: own.length, source, n: st ? st.n : 0, secs: st ? st.med : null, p25: st ? st.p25 : null, p75: st ? st.p75 : null,
        meas: st ? measure(own.map(r => [-r.dep, -r.dep - (st.med + o.add)]), 'close') : null });
    }
    rows.sort((x, y) => y.nGroup - x.nGroup || y.n - x.n);
    // this group's trains whose last call's departure isn't in the signalling data (outside the areas read, or before
    // the strikes kept): per station
    const unseen = new Map();
    for (const ci of pops.group) { const c = D.closures[ci], f = c[5]; if (!f || f[11] == null || f[11] < 0 || departureOf(c, o.platforms)) continue; unseen.set(f[11], (unseen.get(f[11]) || 0) + 1); }
    return { rows, nGroup: pops.group.length, nWithDeparture: [...G.values()].reduce((s, a) => s + a.length, 0), unseen: [...unseen].sort((a, b) => b[1] - a[1]) };
  }

  // Where the crossing lies between the timing points booked either side of it, for trains known only from the
  // timetable: share = (crossed - booked at the timing point before) / booked run to the one after (lateness included);
  // the median is used. Predicted barrier down = booked before + share x run - lead.
  function crossingPoint(D, pops, o) {
    const rowsOf = list => list.map(ci => { const c = D.closures[ci], t = c[3], f = c[5];
      if (!t || !f || f[13] == null || f[13] < 0 || f[15] == null || f[15] < 0 || f[14] == null || f[16] == null) return null;
      const run = f[16] - f[14]; if (!(run > 0)) return null;
      return { before: f[14], run, share: (t[3] - f[14]) / run, tpB: f[13], tpA: f[15] }; }).filter(Boolean);
    const [source, rows] = pickSource(MIN_TRAINS, SOURCES.filter(([k]) => pops[k]).map(([k, name]) => [name, rowsOf(pops[k])]));
    if (!rows) return { source: null, n: 0 };
    const most = key => { const m = new Map(); for (const r of rows) m.set(r[key], (m.get(r[key]) || 0) + 1); return [...m].sort((a, b) => b[1] - a[1])[0][0]; };
    const st = quart(rows.map(r => r.share)), measureAt = s => measure(rows.map(r => [0, o.lead - r.before - s * r.run]), 'close');
    return { source, n: rows.length, share: st.med, p25: st.p25, p75: st.p75, tpBefore: most('tpB'), tpAfter: most('tpA'), runSecs: quart(rows.map(r => r.run)).med,
      meas: measureAt(st.med), halfway: measureAt(0.5) };
  }

  const API = { MIN_TRAINS, WINDOW_DAYS, HARMS_SECS, measure, populations, berthLadder, departureOf, platformMap, boardStep, crossingPoint };
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.GROUP_TIMINGS = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
