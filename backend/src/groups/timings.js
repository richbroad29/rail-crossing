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
  const ROUTE_SHARE = 0.9;      // a route choice: one side nearly all (>= 90%) through a berth the other nearly never (<= 10%) uses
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
    const last = D.fitLast != null ? D.fitLast : D.closures.reduce((m, c) => Math.max(m, c[0]), 0), cut = last - WINDOW_DAYS * DAY;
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
  // A data file whose timings are fitted up to a date (tools/logic-data.js --fit-until: generated.fitUntil) also holds the
  // closures after it, for Darwin's board steps (Darwin is logged only from 3 Dec 2026; Yapton ticket 25 part 5). Every
  // timing is worked out on this view of it: those later closures read as closures with no train (indices unchanged), and
  // the last 30 days end at the last closure before the date, as if the file ended there. A file without the date is
  // returned as it is. One view per data file.
  const FIT = new WeakMap();
  function fitView(D) {
    const fu = D && D.generated && D.generated.fitUntil;
    if (!fu) return D;
    let v = FIT.get(D);
    if (!v) {
      let last = 0;
      const closures = D.closures.map(c => { if (c[0] < fu) { if (c[0] > last) last = c[0]; return c; } return [c[0], c[1], 0, 0, 0, 0, 0]; });
      v = { ...D, closures, fitLast: last };
      FIT.set(D, v);
    }
    return v;
  }
  // The closures of the last WINDOW_DAYS of the WHOLE file (not the fitted view) whose deciding train has Darwin's
  // actual departure from its last call (feature 17), for one direction, type and group: { group, type, all }.
  function darwinPopulations(D, { dirIdx, typeIdx, mode, inGroup }) {
    const last = D.closures.reduce((m, c) => Math.max(m, c[0]), 0), cut = last - WINDOW_DAYS * DAY;
    const P = { group: [], type: [], all: [] };
    for (let ci = 0; ci < D.closures.length; ci++) {
      const c = D.closures[ci]; if (!c[2] || c[0] < cut) continue;
      const t = trainOf(c, mode), f = mode === 'close' ? c[5] : (c[6] || c[5]);
      if (!t || t[0] !== dirIdx || !f || f[17] == null) continue;
      P.all.push(ci);
      if (t[1] !== typeIdx) continue; P.type.push(ci);
      if (inGroup && !inGroup(c, ci)) continue; P.group.push(ci);
    }
    return P;
  }

  const SOURCES = [['group', 'group'], ['groupAll', 'group, all days'], ['type', 'type'], ['typeAll', 'type, all days'], ['all', 'all'], ['allAll', 'all, all days']];
  const pickSource = (minN, src) => { for (const [name, xs] of src) if (xs && xs.length >= minN) return [name, xs]; return [null, null]; };
  const before = (D, list, cut) => list.filter(ci => D.closures[ci][0] < cut);

  // The berth ladder. o: { mode, target (berth position: trigger or barrier-up berth), add (offset or lag),
  // canTime(pos) }. Rows (`stay`: the usual seconds in the berth, from the same
  // trains as its timing): every berth the app can time trains in from which a
  // population reached the target; each with its timing (seconds to the target), where it came from, the check, and how
  // this group's closures on the last WINDOW_DAYS would have been predicted from it. A train counts from its first strike
  // of a berth; barrier down, only trains that reached the trigger before crossing.
  function berthLadder(D, pops, o) {
    const T = o.target, mode = o.mode;
    const reached = (c, st) => { const t = trainOf(c, mode), sT = st.get(T); return sT != null && !(mode === 'close' && sT > t[3]) ? sT : null; };
    // per berth, the seconds straight to the target; alongside (stays), the same trains' seconds in the berth, and (cis)
    // which closure each came from
    const collect = list => { const by = new Map(); by.stays = new Map(); by.cis = new Map();
      for (const ci of list) { const c = D.closures[ci], t = trainOf(c, mode), st = strikesOf(t), sT = reached(c, st); if (sT == null) continue;
        const sy = staysOf(t);
        for (const [b, s] of st) if (b !== T && s < sT) { let a = by.get(b); if (!a) { by.set(b, a = []); by.stays.set(b, []); by.cis.set(b, []); } a.push(sT - s); by.stays.get(b).push(sy.has(b) ? sy.get(b) : sT - s); by.cis.get(b).push(ci); } }
      return by; };
    const chain = SOURCES.filter(([k]) => pops[k]).map(([k, name]) => [name, collect(pops[k])]), G = chain[0][1];
    // Barrier up only: per berth, for trains that were IN it when the barrier started down (closure start = 0), the
    // seconds from then to the strike past the crossing (ticket 17, Rich 5 Dec, "happy with 3"). Where the signal before
    // the crossing clears only once it is down, a train waiting in that berth goes when the barrier is down, not when it
    // has "stayed its usual time": Yapton westbound BH73 median 60 s (44-79), eastbound BH74 83 s (70-100).
    const collectDown = list => { const by = new Map();
      for (const ci of list) { const c = D.closures[ci], t = trainOf(c, mode), st = strikesOf(t), sT = reached(c, st); if (sT == null || sT <= 0) continue;
        let at = null; for (let j = 5; j < t.length; j += 2) { if (t[j + 1] > 0) break; at = t[j]; }
        if (at == null || at === T) continue; let a = by.get(at); if (!a) by.set(at, a = []); a.push(sT); }
      return by; };
    const downChain = mode === 'open' ? SOURCES.filter(([k]) => pops[k]).map(([k, name]) => [name, collectDown(pops[k])]) : null;
    // the check: group and type medians on the days before the last WINDOW_DAYS, judged on this group's recent closures
    const fitG = collect(before(D, pops.groupAll || [], pops.cut)), fitT = collect(before(D, pops.typeAll || [], pops.cut));
    const judge = new Map();     // berth -> [[x, sT - s]] for this group's recent closures
    for (const ci of pops.group) { const c = D.closures[ci], st = strikesOf(trainOf(c, mode)), sT = reached(c, st); if (sT == null) continue;
      for (const [b, s] of st) { if (s >= sT) continue; const x = toEvent(c, mode, s); if (x <= 0) continue; let a = judge.get(b); if (!a) judge.set(b, a = []); a.push([x, sT - s]); } }
    const gapOf = (pairs, secs) => pairs.reduce((sum, [x, v]) => sum + Math.abs(x - (secs + o.add)), 0) / pairs.length;
    // The way a train goes at a junction ahead, where its timetable says it (ticket 17; Rich, 5 Dec). Of the trains a
    // berth's timing came from, those whose timetable calls at a station (within 30 min of the crossing: facts.js
    // calls:<TIPLOC>) and those whose doesn't, where that splits them into two clearly different timings (Yapton:
    // westbound from A027-A031, straight on to Ford ~155 s from A031, round via Littlehampton ~1,050 s). The app takes the
    // side its timetable says; a train with no timetable entry keeps the berth's own timing, as before, and once it has
    // turned, the berths it is in say which way it went. Kept only where it cuts the average gap by more than HARMS_SECS
    // on those trains and, the check in place of a person, still does on the last WINDOW_DAYS when fitted on the days
    // before (where there are enough of both).
    const featOf = c => (mode === 'close' ? c[5] : (c[6] || c[5]));
    const callsOf = ci => { const f = featOf(D.closures[ci]); return f && f[2] >= 0 ? (f[6] || []) : null; };   // null: no timetable entry
    const entriesOf = (m, b) => { const v = m && m.get(b); if (!v) return []; const s = m.stays.get(b), cs = m.cis.get(b), out = [];
      for (let i = 0; i < v.length; i++) { const calls = callsOf(cs[i]); if (calls) out.push({ v: v[i], s: s[i], calls, ci: cs[i], recent: D.closures[cs[i]][0] >= pops.cut }); }
      return out; };
    // the berths a train struck after leaving b, on its way to the target
    const onwardOf = (x, b) => { if (x.on) return x.on; const c = D.closures[x.ci], st = strikesOf(trainOf(c, mode)), sb = st.get(b), sT = reached(c, st), on = new Set();
      for (const [k, t] of st) if (t > sb && t < sT) on.add(k); return (x.on = on); };
    // a ROUTE choice, not a calling pattern: the two sides go on through different berths (one side nearly all through a
    // berth the other nearly never uses: Littlehampton's A033); trains that only stop more on the same line don't count
    const diverges = (b, yes, no) => {
      const share = xs => { const m = new Map(); for (const x of xs) for (const k of onwardOf(x, b)) m.set(k, (m.get(k) || 0) + 1); return m; };
      const sy = share(yes), sn = share(no);
      for (const k of new Set([...sy.keys(), ...sn.keys()])) { const py = (sy.get(k) || 0) / yes.length, pn = (sn.get(k) || 0) / no.length;
        if ((py >= ROUTE_SHARE && pn <= 1 - ROUTE_SHARE) || (pn >= ROUTE_SHARE && py <= 1 - ROUTE_SHARE)) return true; }
      return false; };
    const medOf = xs => quart(xs.map(x => x.v)).med;
    const sideGap = (xs, p, yes, no) => xs.reduce((sum, x) => sum + Math.abs(x.v - (x.calls.includes(p) ? yes : no)), 0) / xs.length;
    const routeSplit = (b, source) => {
      const L = entriesOf((chain.find(([n]) => n === source) || [])[1], b);
      if (L.length < 2 * MIN_TRAINS) return null;
      const cnt = new Map(); for (const x of L) for (const p of new Set(x.calls)) cnt.set(p, (cnt.get(p) || 0) + 1);
      const one = medOf(L), base = L.reduce((sum, x) => sum + Math.abs(x.v - one), 0) / L.length;
      const cands = [];
      for (const [p, n] of cnt) {
        if (n < MIN_TRAINS || L.length - n < MIN_TRAINS) continue;
        const yes = L.filter(x => x.calls.includes(p)), no = L.filter(x => !x.calls.includes(p)), my = medOf(yes), mn = medOf(no);
        const g = sideGap(L, p, my, mn); if (base - g > HARMS_SECS) cands.push({ p, g, yes, no, my, mn });
      }
      cands.sort((x, y) => x.g - y.g || (D.tiplocs[x.p] < D.tiplocs[y.p] ? -1 : 1));
      const best = cands.find(x => diverges(b, x.yes, x.no));
      if (!best) return null;
      // the check: fitted on the same population's days before the last WINDOW_DAYS, judged on its last WINDOW_DAYS
      const allName = source.includes('all days') ? source : `${source}, all days`;
      const fit = entriesOf((chain.find(([n]) => n === allName) || [])[1], b).filter(x => !x.recent), judge = L.filter(x => x.recent);
      const fy = fit.filter(x => x.calls.includes(best.p)), fnn = fit.filter(x => !x.calls.includes(best.p));
      let check = null;
      if (fy.length >= MIN_TRAINS && fnn.length >= MIN_TRAINS && judge.length >= MIN_TRAINS) {
        const fo = medOf(fit);
        check = { split: sideGap(judge, best.p, medOf(fy), medOf(fnn)), one: judge.reduce((sum, x) => sum + Math.abs(x.v - fo), 0) / judge.length, n: judge.length };
        check.helps = check.one - check.split > HARMS_SECS;
        if (!check.helps) return null;
      }
      const side = xs => ({ secs: medOf(xs), stay: quart(xs.map(x => x.s)).med, n: xs.length });
      return { fact: `calls:${D.tiplocs[best.p]}`, tiploc: best.p, yes: side(best.yes), no: side(best.no), gain: base - best.g, check };
    };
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
      const route = source && o.routes !== false ? routeSplit(b, source) : null;
      let fromDown = null;
      if (downChain) { const [ds, dx] = pickSource(MIN_TRAINS, downChain.map(([name, m]) => [name, m.get(b)])); if (ds) fromDown = { ...quart(dx), source: ds }; }
      rows.push({ b, nGroup: (G.get(b) || []).length, source, n: st ? st.n : 0, secs: st ? st.med : null, p25: st ? st.p25 : null, p75: st ? st.p75 : null, stay, check, route, fromDown });
    }
    const timing = new Map(rows.filter(r => r.secs != null).map(r => [r.b, r])), errs = new Map(), trig = [];
    // the timing a train is given from berth b: its route's, where the berth has one and its timetable says which
    const secsFor = (r, ci) => { if (!r.route) return r.secs; const calls = callsOf(ci); return calls ? (calls.includes(r.route.tiploc) ? r.route.yes.secs : r.route.no.secs) : r.secs; };
    let nReached = 0;
    for (const ci of pops.group) {
      const c = D.closures[ci], st = strikesOf(trainOf(c, mode)), sT = reached(c, st); if (sT == null) continue;
      nReached++;
      for (const [b, s] of st) { if (s >= sT || !timing.has(b)) continue; const x = toEvent(c, mode, s); if (x <= 0) continue;
        let a = errs.get(b); if (!a) errs.set(b, a = []); a.push([x, x - (secsFor(timing.get(b), ci) + o.add)]); }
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
  // Measured in Darwin's own times where there are enough (Yapton ticket 25 part 5; Rich 6 Dec: the board gives
  // Darwin's expected departure, so the step is from Darwin's actual departure; Darwin's sits 50-82 s before the
  // signalling's at Yapton's stations): o.darwin (darwinPopulations of the whole file), per station, in this order:
  //   1. this group's own trains with Darwin's departure in the last 30 days, if MIN_TRAINS or more;
  //   2. else the signalling's step (the chain below, on the fitted window) + the station's measured Darwin offset (the
  //      signalling's departure minus Darwin's, median over every train this way with both, MIN_TRAINS or more; 2b: with
  //      too few to measure the offset, the signalling's step alone, as before);
  //   3. else (a station whose departures the signalling doesn't show: Horsham) Darwin's type, then all trains this way.
  // Without o.darwin: the signalling's step, as before.
  function boardStep(D, pops, o) {
    const T = o.target;
    const collect = list => { const by = new Map();
      for (const ci of list) { const c = D.closures[ci], d = departureOf(c, o.platforms); if (!d) continue;
        const sT = strikesOf(c[3]).get(T); if (sT == null || sT > c[3][3]) continue;
        let a = by.get(d.station); if (!a) by.set(d.station, a = []); a.push({ v: sT - d.dep, dep: d.dep }); }
      return by; };
    const chain = SOURCES.filter(([k]) => pops[k]).map(([k, name]) => [name, collect(pops[k])]), G = chain[0][1], rows = [];
    // Darwin's (o.darwin: closures of the whole file, o.full)
    const DD = o.full || D, dz = o.darwin || null;
    const collectD = list => { const by = new Map();
      for (const ci of list || []) { const c = DD.closures[ci], f = c[5]; if (!f || f[17] == null || f[11] == null || f[11] < 0) continue;
        const sT = strikesOf(c[3]).get(T); if (sT == null || sT > c[3][3]) continue;
        const sig = departureOf(c, o.platforms);
        let a = by.get(f[11]); if (!a) by.set(f[11], a = []); a.push({ v: sT - f[17], dep: f[17], sigDep: sig && sig.station === f[11] ? sig.dep : null }); }
      return by; };
    const dG = dz ? collectD(dz.group) : new Map(), dT = dz ? collectD(dz.type) : new Map(), dA = dz ? collectD(dz.all) : new Map();
    const offsetOf = stn => { const xs = (dA.get(stn) || []).filter(r => r.sigDep != null).map(r => r.sigDep - r.dep); return xs.length >= MIN_TRAINS ? { ...quart(xs) } : (xs.length ? { n: xs.length, med: null } : null); };
    for (const stn of new Set([...chain.flatMap(([, m]) => [...m.keys()]), ...dG.keys(), ...dT.keys(), ...dA.keys()])) {
      const [sigSource, xs] = pickSource(MIN_TRAINS, chain.map(([name, m]) => [name, m.get(stn) ? m.get(stn).map(r => r.v) : null])), sig = xs ? quart(xs) : null;
      const own = G.get(stn) || [], dOwn = dG.get(stn) || [];
      let source = null, st = null, how = null, offset = null;
      if (dz && dOwn.length >= MIN_TRAINS) { source = 'group (Darwin)'; st = quart(dOwn.map(r => r.v)); how = 'darwin'; }
      else if (sig) {
        offset = dz ? offsetOf(stn) : null;
        if (offset && offset.med != null) { source = `${sigSource} + Darwin offset`; st = { ...sig, med: sig.med + offset.med, p25: sig.p25 + offset.med, p75: sig.p75 + offset.med }; how = 'signalling+offset'; }
        else { source = sigSource; st = sig; how = 'signalling'; }
      } else if (dz) {
        const [dn, dx] = pickSource(MIN_TRAINS, [['type (Darwin)', dT.get(stn) ? dT.get(stn).map(r => r.v) : null], ['all (Darwin)', dA.get(stn) ? dA.get(stn).map(r => r.v) : null]]);
        if (dn) { source = dn; st = quart(dx); how = 'darwin'; }
      }
      rows.push({ station: stn, nGroup: own.length, source, how, n: st ? st.n : 0, secs: st ? st.med : null, p25: st ? st.p25 : null, p75: st ? st.p75 : null,
        signalling: sig ? { source: sigSource, n: sig.n, secs: sig.med } : null, darwinGroup: dOwn.length ? { n: dOwn.length, secs: quart(dOwn.map(r => r.v)).med } : null, offset,
        meas: st ? (how === 'darwin' || how === 'signalling+offset'
          ? (dOwn.length ? measure(dOwn.map(r => [-r.dep, -r.dep - (st.med + o.add)]), 'close') : null)
          : measure(own.map(r => [-r.dep, -r.dep - (st.med + o.add)]), 'close')) : null });
    }
    rows.sort((x, y) => y.nGroup - x.nGroup || y.n - x.n || (y.darwinGroup ? y.darwinGroup.n : 0) - (x.darwinGroup ? x.darwinGroup.n : 0));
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

  // Past the trigger (barrier down; Portslade, 11 Dec): every berth the app can time trains in that the population's
  // trains entered AFTER their first strike of the trigger and before crossing, with the seconds from entering it to the
  // barrier coming down that 90% of them beat (negative: it had come down before): a "no later than", so the cap moves
  // only a train well ahead of its group, not the half of every group that runs a little quicker than its median
  // (measured 12 Dec: the median cap moved 64 Yapton closures in 3 days, 53 of them further from the barrier, 11 closer;
  // Portslade 146 closer, 140 further). The engine never lets a train's close be
  // later than the newest such berth it has entered says, so a train that leaves its trigger sooner than usual is not
  // timed as if it were still standing there (Portslade 22 Nov-1 Dec: four eastbound trains through Southwick's berth in
  // 46-48 s against a group's 113-168 s, closed after they had crossed). Same population steps as the berth timings
  // (this group's last WINDOW_DAYS, all days, then the type's, then all trains'), at least MIN_TRAINS a berth.
  // o: { target (the trigger's position), canTime(pos) }. Rows: [{ b, secs, n, source }].
  const AFTER_PCT = 0.9;
  function pastTrigger(D, pops, o) {
    const T = o.target, per = new Map();
    for (const [k] of SOURCES) for (const ci of pops[k] || []) {
      const c = D.closures[ci], t = c[3]; if (!t) continue;
      const st = strikesOf(t), sT = st.get(T); if (sT == null || sT > t[3]) continue;
      for (const [b, s] of st) {
        if (b === T || s <= sT || s >= t[3] || !o.canTime(b)) continue;
        let m = per.get(b); if (!m) per.set(b, m = {});
        (m[k] || (m[k] = [])).push(-s);
      }
    }
    const rows = [];
    for (const [b, m] of per) {
      const [source, xs] = pickSource(MIN_TRAINS, SOURCES.filter(([k]) => m[k]).map(([k, name]) => [name, m[k]]));
      if (xs) rows.push({ b, secs: q(sortN(xs), AFTER_PCT), n: xs.length, source });
    }
    return rows.sort((a, b) => a.b - b.b);
  }

  const API = { MIN_TRAINS, WINDOW_DAYS, HARMS_SECS, measure, populations, fitView, darwinPopulations, berthLadder, departureOf, platformMap, boardStep, crossingPoint, pastTrigger };
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.GROUP_TIMINGS = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
