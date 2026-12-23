/*
 * facts.js — what decides a train's group, defined ONCE for the logic tool and the app (.scratch/yapton-logic ticket 11).
 *
 * Rich, 3 Dec 2026: "make sure you do this in a way that is repeatable across 1000s of crossings ... each crossing could
 * have 10s of groups". So a crossing's groups are data (the splits Rich keeps in the tool), and everything that reads
 * them comes from here: the train types, every fact a split can use, how a fact's value becomes a key, and the matching
 * rule. The tool (its page and rules.js) and the app (src/berth-first/groups.js) both load this file, so they can't
 * drift. A new fact is added here once, with both its readers, and every crossing can use it.
 *
 * Each fact has two readers:
 *   value(x)  on record: the tool's data file (an item from rules.js itemOf: a closure's train, its timetable features,
 *             its strike into the split's berth, the context at that strike);
 *   live(L,A) live: what the app knows about the train now (see LIVE CONTEXT below), for a split decided at berth A.
 * A live reading is { v, known }: known 'fact' once the thing it measures has happened, 'estimate' before (what it is
 * expected to read at A, from where the train is now), or null when it can't be estimated. Rich, 3 Dec: "make sure your
 * re-estimates take into account variables that have gone from estimates to facts because the action has happened".
 *
 * Matching (the tool's and the app's): the first group whose every condition holds. If none does (a value never seen
 * when the split was kept, or one that can't be estimated yet): of the groups whose conditions on KNOWN values hold, the
 * one with the most trains; if none, the type's largest group (Rich, 3 Dec, replacing "the rest group, else the first").
 *
 * Plain functions, no dependencies: a browser <script> (window.GROUP_FACTS) or a Node module.
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- train types (map standing decision, 25 Nov)
  // First that applies: test (headcode 1Q.., 3...); empty stock and freight (timetable category, else the headcode);
  // stopping (booked to call at the station the direction's trains leave just before the crossing, or at the crossing's
  // own station); passing (booked to pass it); none (a passenger train with no timetable entry: whether it stops can't
  // be known). A train with no timetable entry is typed by its headcode.
  const TYPES = ['stopping', 'passing', 'ecs', 'freight', 'test', 'none'];
  // Train class from the timetable category, falling back to the headcode's first digit.
  function classOf(category, headcode) {
    const c = category || '';
    if (/^(B|S)/.test(c)) return 'other';                              // bus, ship
    if (/^(O|X)/.test(c)) return 'passenger';
    if (/^E(E|L|S)$/.test(c)) return 'ecs';
    if (c) return 'freight';
    const d = (headcode || '')[0];
    if ('12 9'.includes(d)) return 'passenger';
    if (d === '5' || d === '3') return 'ecs';
    if ('04678'.includes(d)) return 'freight';
    return 'unknown';
  }
  // headcode; linked = a timetable entry is known; category = its CIF category; stops = it is booked to call at the station.
  function typeOf(headcode, linked, category, stops) {
    const hc = headcode || '';
    if (/^(1Q|3)/.test(hc)) return 'test';
    if (!linked) { if (/^5/.test(hc)) return 'ecs'; if (/^[04678]/.test(hc)) return 'freight'; return 'none'; }
    const c = classOf(category, hc);
    if (c === 'ecs') return 'ecs';
    if (c === 'freight') return 'freight';
    if (c !== 'passenger') return 'none';
    return stops ? 'stopping' : 'passing';
  }

  // ---------------------------------------------------------------- the clock (Europe/London)
  const lonParts = new Map();
  function lon(sec) {
    const h = Math.floor(sec / 3600); let r = lonParts.get(h);
    if (!r) { const d = new Date(h * 3600e3);
      r = { hour: Number(d.toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false })) % 24,
        wd: d.toLocaleString('en-GB', { timeZone: 'Europe/London', weekday: 'short' }), date: d.toLocaleString('sv-SE', { timeZone: 'Europe/London' }).slice(0, 10) };
      if (lonParts.size > 20000) lonParts.clear();
      lonParts.set(h, r); }
    return r;
  }
  const dayTypeOf = (sec, hol) => { const p = lon(sec); return hol && hol.has(p.date) ? 'bank holiday' : (p.wd === 'Sat' || p.wd === 'Sun') ? 'weekend' : 'weekday'; };

  // ---------------------------------------------------------------- how a value becomes a key
  // No value: 'none' (matched like any other key). Continuous facts are cut at the split's bins: 'b0' below the first.
  function keyFor(v, bins) {
    if (v == null) return 'none';
    if (!bins) return String(v);
    let k = 0; while (k < bins.length && v >= bins[k]) k++; return `b${k}`;
  }

  // ---------------------------------------------------------------- reading the tool's data file (ticket 20: stable names)
  // The data file numbers berths, timing points, codes and routes in the order its build met them; facts give stable
  // names: a berth by its id ("BM:BH76"), a timing point by its TIPLOC, a platform by the timetable's code ("3"), a route
  // by its berths in order. Every item carries its data file (D) to name things by.
  const POS = new WeakMap();
  function posOf(D) {
    let p = POS.get(D);
    if (!p) { p = { berth: new Map(D.berths.map((b, i) => [b, i])), routes: (D.dirs || []).map(d => (d.routes || []).map(r => r.berths.join(' '))) }; POS.set(D, p); }
    return p;
  }
  const berthPos = (D, id) => posOf(D).berth.get(id);   // undefined if this data file never saw the berth
  const routeKey = (D, dirIdx, i) => ((posOf(D).routes[dirIdx] || [])[i] ?? null);
  const tipOf = (x, i) => (x.f && i >= 0 ? x.D.tiplocs[i] : null);
  const platformCode = c => String(c).replace(/^P/, '');   // the data file keeps platforms as "P<code>" beside other codes

  // One closure as an item, the way the tool reads it (rules.js and tools/write-logic.js): its deciding train (barrier
  // down: the first to cross; barrier up: the last), every berth it struck as seconds before the barrier event (x),
  // and its strike into `berth` (a position in D.berths) with the one before it.
  function itemOf(D, cx, c, i, mode, berth) {
    const t = mode === 'close' ? c[3] : (c[4] || c[3]), f = mode === 'close' ? c[5] : (c[6] || c[5]);
    if (!t) return null;
    const x = new Map(); let k = -1, s = null, sPrev = null;
    for (let j = 5, n = 0; j < t.length; j += 2, n++) {
      if (!x.has(t[j])) x.set(t[j], mode === 'close' ? -t[j + 1] : c[1] - t[j + 1]);
      if (t[j] === berth && k < 0) { k = n; s = t[j + 1]; sPrev = j > 5 ? t[j - 1] : null; }
    }
    const ctx = mode === 'close' && cx && cx.closures[i] && k >= 0 ? [cx.closures[i][0][k], cx.closures[i][1][k]] : null;
    return { c, t, f: f || null, x, s, sPrev, cx: ctx, hol: holOf(D), hc: D.headcodes[t[2]], start: c[0], i, D };
  }
  const HOL = new WeakMap();
  const holOf = D => { let h = HOL.get(D); if (!h) { h = new Set(D.bankHolidays || []); HOL.set(D, h); } return h; };

  // ---------------------------------------------------------------- LIVE CONTEXT
  // What the app knows about one train when it (re)reads its group (src/berth-first/groups.js builds it):
  //   now        ms, the moment of reading (the train's latest step, or the event that turned an estimate into a fact)
  //   hc         its headcode
  //   tt         its timetable entry's facts, or null when none is linked: { stationMs (booked time at the station:
  //              departure, else passing time), dwellSecs (booked stand there, null if it doesn't stop), line (the timing
  //              point booked before the station), platform (code at the station), origin, dest (TIPLOCs), calls (TIPLOCs
  //              it calls at within 30 min of the crossing, not the station), crossMs (booked crossing time) }
  //   first      Map berth id -> first strike ms on its path so far;  path [[berth id, ms], ...] in order
  //   cur, curMs the berth it is in and when it entered it
  //   reach(X)   can it still reach berth X from where it is (by the crossing's routes): true / false / null (unknown)
  //   next(X)    is X the next berth after where it is, on some route (it is in the berth just before X)
  //   est        the type's estimate tables for this split (tools/write-logic.js): tau {berth: s to A}, prevT (s through
  //              the berth before A), reach {berth: {X: share going on through X}}, toDown {berth: s to barrier down}, dur
  //   atA        context read at its step into A: { opposite, ahead, sinceUp } (missing if the app wasn't running then)
  //   others     context now: { opposite: s until the nearest train the other way crosses (-1 none within 15 min),
  //              ahead: s behind the nearest train in front still to cross (-1 none) }, or null (not supplied)
  //   barrier    { lastUpMs, downSinceMs, own } from the crossing's real barrier (own: it is down for this train's own
  //              closure — nothing else is to cross before it), or null (the crossing has no barrier feed)
  //   closure    { ms, fact } its closure's start, predicted (or known)
  //   route      { key, fact } the learned route its strikes match best so far (a fact once it has crossed)
  //   holidays   Set of 'YYYY-MM-DD' bank holidays
  const FACT = v => ({ v, known: 'fact' });
  const EST = v => ({ v, known: 'estimate' });
  const UNKNOWN = { v: null, known: null };
  const atOrBefore = (L, A) => (L.first && L.first.has(A) ? L.first.get(A) : null);
  const tauOf = L => (L.est && L.est.tau ? L.est.tau[L.cur] : undefined);
  // A time read at A (booked time minus the strike into A): a fact once it has struck A, nothing once A can't be
  // reached (on record such a train has no value), else from where it is now plus the expected seconds still to A.
  function toBooked(L, A, ms) {
    if (!L.tt || ms == null) return FACT(null);
    const sA = atOrBefore(L, A);
    if (sA != null) return FACT(Math.round((ms - sA) / 1000));
    if (L.reach && L.reach(A) === false) return FACT(null);
    const tau = tauOf(L); if (tau == null) return UNKNOWN;
    return EST(Math.round((ms - (L.curMs + tau * 1000)) / 1000));
  }
  // Context read at A (the train ahead, the train the other way, time since the barrier went up): the reading taken
  // at its step into A once it has struck A; before, `before()`.
  function atAOr(L, A, k, before, enc = x => x) {
    if (atOrBefore(L, A) != null) { const s = L.atA ? L.atA[k] : undefined; return s === undefined ? UNKNOWN : FACT(enc(s)); }
    if (L.reach && L.reach(A) === false) return FACT(null);
    return before();
  }
  const enc9999 = v => (v == null ? null : v < 0 ? 9999 : v);

  // ---------------------------------------------------------------- the facts
  // cls: 0 timetable, 1 signalling, 2 clock (ties in the order of importance go to the lower). cont: cut into bins.
  // dynamic: read at the train's strike into the split's berth. closeOnly: barrier down only (on record for the first
  // train only). needs: what a crossing must supply live for it (checked at load).
  const BASE_FACTS = [
    { id: 'stand', cls: 0, kind: 'num', needs: 'timetable', value: x => (x.f && x.f[1] != null ? x.f[1] : null),
      live: L => FACT(L.tt ? (L.tt.dwellSecs ?? null) : null) },
    { id: 'line', cls: 0, kind: 'cat', needs: 'timetable', value: x => (x.f ? tipOf(x, x.f[7]) : null),
      live: L => FACT(L.tt ? (L.tt.line || null) : null) },
    { id: 'platform', cls: 0, kind: 'cat', needs: 'timetable', value: x => (x.f && x.f[8] >= 0 ? platformCode(x.D.codes[x.f[8]]) : null),
      live: L => FACT(L.tt && L.tt.platform != null ? platformCode(L.tt.platform) : null) },
    { id: 'origin', cls: 0, kind: 'cat', needs: 'timetable', value: x => (x.f ? tipOf(x, x.f[2]) : null),
      live: L => FACT(L.tt ? (L.tt.origin || null) : null) },
    { id: 'dest', cls: 0, kind: 'cat', needs: 'timetable', value: x => (x.f ? tipOf(x, x.f[3]) : null),
      live: L => FACT(L.tt ? (L.tt.dest || null) : null) },
    { id: 'service', cls: 0, kind: 'cat', value: x => x.hc.slice(0, 2),
      live: L => FACT((L.hc || '').slice(0, 2)) },
    { id: 'toBookedDep', cls: 0, kind: 'num', cont: true, dynamic: true, needs: 'timetable', value: x => (x.f && x.f[9] != null && x.s != null ? x.f[9] - x.s : null),
      live: (L, A) => toBooked(L, A, L.tt ? L.tt.stationMs : null) },
    { id: 'toBookedCross', cls: 0, kind: 'num', cont: true, dynamic: true, needs: 'timetable', value: x => (x.f && x.f[10] != null && x.s != null ? x.f[10] - x.s : null),
      live: (L, A) => toBooked(L, A, L.tt ? L.tt.crossMs : null) },
    { id: 'route', cls: 1, kind: 'cat', needs: 'routes', value: x => (x.f && x.f[0] >= 0 ? routeKey(x.D, x.t[0], x.f[0]) : null),
      live: L => (L.route ? (L.route.fact ? FACT(L.route.key) : EST(L.route.key)) : UNKNOWN) },
    // Time through the berth before A: a fact once it has left that berth for A; while in it, at least the time spent
    // so far (it grows: `growsFrom`); further out, the type's typical time.
    { id: 'prevBerthTime', cls: 1, kind: 'num', cont: true, dynamic: true, value: x => (x.s != null && x.sPrev != null ? x.s - x.sPrev : null),
      live: (L, A) => {
        const sA = atOrBefore(L, A);
        if (sA != null) { const i = L.path.findIndex(p => p[0] === A); return FACT(i > 0 ? Math.round((L.path[i][1] - L.path[i - 1][1]) / 1000) : null); }
        if (L.reach && L.reach(A) === false) return FACT(null);
        const pt = L.est ? L.est.prevT : null; if (pt == null) return UNKNOWN;
        if (L.next && L.next(A)) { const spent = Math.round((L.now - L.curMs) / 1000); return { v: Math.max(pt, spent), known: 'estimate', growsFrom: L.curMs }; }
        return EST(pt);
      } },
    { id: 'opposite', cls: 1, kind: 'num', cont: true, dynamic: true, closeOnly: true, needs: 'context', value: x => (x.cx ? (x.cx[0] < 0 ? 9999 : x.cx[0]) : null),
      live: (L, A) => atAOr(L, A, 'opposite', () => {
        if (!L.others || L.others.opposite == null) return UNKNOWN;
        const opp = L.others.opposite, tau = tauOf(L);
        return EST(enc9999(opp < 0 ? -1 : (tau != null && opp - tau < 0 ? -1 : opp - (tau || 0))));
      }, enc9999) },
    { id: 'ahead', cls: 1, kind: 'num', cont: true, dynamic: true, closeOnly: true, needs: 'context', value: x => (x.cx ? (x.cx[1] < 0 ? 9999 : x.cx[1]) : null),
      // Before A: the train in front now, unless it will have crossed by the time this one strikes A (on record it is then
      // no train ahead). Until 23 Dec 2026 any train in front counted, however far: Polegate's trains 12-20 min out were put
      // among those close behind another and shown coming down about 5 min late (22 Nov - 2 Dec, 822 readings). Only where the
      // crossing's definition has the fix (engineFixes aheadGone); elsewhere any train in front still counts.
      live: (L, A) => atAOr(L, A, 'ahead', () => {
        if (!L.others || L.others.ahead == null) return UNKNOWN;
        const { ahead, mine } = L.others, tau = tauOf(L);
        const toA = tau == null || !L.others.aheadGone ? null : Math.max(0, tau - (L.now - L.curMs) / 1000);
        return EST(enc9999(ahead >= 0 && mine != null && toA != null && mine - ahead <= toA ? -1 : ahead));
      }, enc9999) },
    // Seconds from the barrier last going up to the strike into A (-1: the barrier was down then). Before A: the
    // barrier's last up is a fact once it has gone up; while it is down, its up is estimated (the closure's start plus
    // the usual closure length, and not before now); the strike into A is estimated from where the train is.
    { id: 'sinceUp', cls: 1, kind: 'num', cont: true, dynamic: true, needs: 'barrier', value: x => { const c = x.c; if (c[7] == null || x.s == null) return null; const prevEnd = c[0] - c[7], at = c[0] + x.s; return prevEnd > at ? -1 : at - prevEnd; },
      live: (L, A) => atAOr(L, A, 'sinceUp', () => {
        const B = L.barrier, tau = tauOf(L); if (!B || tau == null) return UNKNOWN;
        const sA = L.curMs + tau * 1000;
        // Down for this train's own closure (B.own: nothing else is to cross before it): counted, as on record, from the
        // barrier's last up before it came down. Down for an earlier closure: its up is estimated.
        let upAt = B.lastUpMs;
        if (B.downSinceMs != null && !B.own) { const dur = L.est ? L.est.dur : null; if (dur == null) return UNKNOWN; upAt = Math.max(L.now + 1000, B.downSinceMs + dur * 1000); }
        if (upAt == null) return UNKNOWN;
        return EST(upAt > sA ? -1 : Math.round((sA - upAt) / 1000));
      }) },
    { id: 'hour', cls: 2, kind: 'num', value: x => lon(x.c[0]).hour,
      live: L => (L.closure && L.closure.ms != null ? { v: lon(Math.floor(L.closure.ms / 1000)).hour, known: L.closure.fact ? 'fact' : 'estimate' } : UNKNOWN) },
    { id: 'dayType', cls: 2, kind: 'cat', needs: 'holidays', value: x => dayTypeOf(x.c[0], x.hol),
      live: L => (L.closure && L.closure.ms != null ? { v: dayTypeOf(Math.floor(L.closure.ms / 1000), L.holidays), known: L.closure.fact ? 'fact' : 'estimate' } : UNKNOWN) }
  ];
  const BY_ID = new Map(BASE_FACTS.map(f => [f.id, f]));
  // "Whether it stops at X" (a TIPLOC), within 30 min of the crossing, not counting the station itself.
  function callsFact(t) {
    return { id: `calls:${t}`, param: t, cls: 0, kind: 'cat', needs: 'timetable',
      value: x => (x.f && x.f[2] >= 0 ? ((x.f[6] || []).some(p => x.D.tiplocs[p] === t) ? 1 : 0) : null),
      live: L => FACT(L.tt ? ((L.tt.calls || []).includes(t) ? 1 : 0) : null) };
  }
  // Whether the train's route takes it through berth b (1 / 0): how trains that never reach a group's trigger (or
  // barrier-up berth) are split into their own group (ticket 19). Live: a fact once it has struck b ("1") or can no
  // longer reach it ("0"); before, the likelier outcome from where it is (the share of the type's trains that went on
  // through b); unknown if no train of the type has been seen there.
  function passesFact(id, b) {
    return { id, param: b, cls: 0, kind: 'cat', needs: 'routes',
      value: x => (x.x && x.x.size ? (x.x.has(berthPos(x.D, b)) ? 1 : 0) : null),
      live: L => {
        if (L.first && L.first.has(b)) return FACT(1);
        if (L.reach && L.reach(b) === false) return FACT(0);
        const r = L.est && L.est.reach && L.est.reach[L.cur], share = r ? r[b] : undefined;
        return share == null ? UNKNOWN : EST(share >= 0.5 ? 1 : 0);
      } };
  }
  // A fact by id, including "passes:<berth id>" and "calls:<TIPLOC>". The old forms that named a position in one data
  // file ("passes:3", "calls:12", before ticket 20) are not facts: null, so they can never be read against another file.
  // Made once per id and shared (facts are never changed): 1000s of crossings name the same berths and stations.
  const MADE = new Map();
  function factById(id) {
    const f = BY_ID.get(id); if (f) return f;
    if (MADE.has(id)) return MADE.get(id);
    let made = null;
    const r = /^passes:(.+)$/.exec(id), m = /^calls:(.+)$/.exec(id);
    if (r) made = r[1].includes(':') ? passesFact(id, r[1]) : null;
    else if (m && /[A-Za-z]/.test(m[1])) made = callsFact(m[1]);
    if (MADE.size < 100000) MADE.set(id, made);
    return made;
  }
  // A condition's keys as a set, shared by every condition with the same keys (they are never changed after compiling).
  const KEYSETS = new Map();
  const BINS = new Map();
  const binsOf = b => { const k = b.join(','); let s = BINS.get(k); if (!s) { s = Object.freeze(b.slice()); if (BINS.size < 100000) BINS.set(k, s); } return s; };
  const keySet = keys => { const k = keys.join('\u0000'); let s = KEYSETS.get(k); if (!s) { s = new Set(keys); if (KEYSETS.size < 100000) KEYSETS.set(k, s); } return s; };

  // ---------------------------------------------------------------- a kept split, compiled once
  // sp: the split as the tool saves it (version 4): { kind: 'rules', atBerth, groups: [ids], conds: { id: [{ fact, keys,
  // bins }] } }, or the older one-fact form { fact|fid, atBerth, bins, assign: { key: group }, groups }. trains: { group:
  // how many closures it had on record } (for the fallback). The tool's bookkeeping (labels, title, keptAt, missOf,
  // byRoute, fromFact, rest) is never read. Returns { atBerth, groups: [{ id, trains, conds: [{ id, fact, keys: Set,
  // bins }] }], facts: [ids], problems: [text] }.
  function compileSplit(sp, trains) {
    const problems = [];
    if (!sp || typeof sp !== 'object') return { atBerth: null, groups: [], facts: [], problems: ['the split is missing'] };
    if (typeof sp.atBerth !== 'string' || !sp.atBerth.includes(':')) problems.push(`atBerth must be a berth id like "BM:BH76", is ${JSON.stringify(sp.atBerth)}`);
    let raw;
    if (sp.kind === 'rules') raw = (sp.groups || []).map(g => ({ id: g, conds: (sp.conds && sp.conds[g]) || [] }));
    else {
      const fid = sp.fact || ({ week: 'dayType' }[sp.fid] || sp.fid), assign = sp.assign || {};
      raw = (sp.groups || []).map(g => ({ id: g, conds: [{ fact: fid, keys: Object.keys(assign).filter(k => assign[k] === g), bins: sp.bins || null }] }));
    }
    if (!raw.length) problems.push('the split has no groups');
    const ids = new Set(), facts = new Set();
    const groups = raw.map(g => {
      if (typeof g.id !== 'string' || !g.id) problems.push(`group id ${JSON.stringify(g.id)} is not a name`);
      if (ids.has(g.id)) problems.push(`group ${g.id} is listed twice`); ids.add(g.id);
      const conds = g.conds.map(cd => {
        const f = factById(cd.fact);
        if (!f) problems.push(`group ${g.id}: unknown fact ${JSON.stringify(cd.fact)}`);
        if (!Array.isArray(cd.keys) || cd.keys.some(k => typeof k !== 'string')) problems.push(`group ${g.id}: ${cd.fact} keys must be a list of names`);
        const bins = cd.bins == null ? null : cd.bins;
        if (bins && (!Array.isArray(bins) || bins.some((b, i) => typeof b !== 'number' || (i && b <= bins[i - 1])))) problems.push(`group ${g.id}: ${cd.fact} bins must be increasing numbers`);
        if (f) facts.add(f.id);
        return { id: cd.fact, fact: f, keys: keySet(Array.isArray(cd.keys) ? cd.keys.filter(k => typeof k === 'string') : []), bins: Array.isArray(bins) ? binsOf(bins) : null };
      });
      return { id: g.id, trains: trains && typeof trains[g.id] === 'number' ? trains[g.id] : 0, conds };
    });
    return { atBerth: sp.atBerth, groups, facts: [...facts], problems };
  }

  // ---------------------------------------------------------------- the matching rule (tool and app)
  // read(cond) -> { key, known } for one condition. First group whose every condition holds; else, ignoring conditions
  // whose value isn't known, the matching group with the most trains; else the type's largest group (ties: the first).
  function matchGroup(cs, read) {
    for (const g of cs.groups) if (g.conds.every(c => c.keys.has(read(c).key))) return { group: g.id, how: 'match' };
    const most = list => list.reduce((a, g) => (!a || g.trains > a.trains ? g : a), null);
    const likely = most(cs.groups.filter(g => g.conds.every(c => { const r = read(c); return !r.known || c.keys.has(r.key); })));
    if (likely) return { group: likely.id, how: 'likely' };
    const big = most(cs.groups);
    return { group: big ? big.id : null, how: 'largest' };
  }
  // On record: every value the data holds is known.
  function groupOfRecord(cs, item) {
    const memo = new Map();
    return matchGroup(cs, c => {
      const k = `${c.id}|${c.bins ? c.bins.join(',') : ''}`;
      if (!memo.has(k)) memo.set(k, { key: c.fact ? keyFor(c.fact.value(item), c.bins) : null, known: true });
      return memo.get(k);
    });
  }
  // Live: each fact read once. An estimate counts as known; a value that can't be estimated reads as 'none' (as on
  // record, where a missing value is 'none') and is ignored by the fallback. Returns { group, how, read: { fact id:
  // { v, known } }, until }: until = when a growing estimate next crosses a bin edge (read again then), else Infinity.
  function groupOfLive(cs, L) {
    const read = {}, A = cs.atBerth;
    for (const g of cs.groups) for (const c of g.conds) if (c.fact && !(c.id in read)) read[c.id] = c.fact.live(L, A);
    let until = Infinity;
    const res = matchGroup(cs, c => {
      const r = read[c.id] || UNKNOWN;
      if (r.growsFrom != null && c.bins && typeof r.v === 'number') {
        const e = c.bins.find(b => b > r.v); if (e != null) until = Math.min(until, r.growsFrom + e * 1000);
      }
      return { key: r.known ? keyFor(r.v, c.bins) : 'none', known: !!r.known };
    });
    return { ...res, read, until };
  }

  const API = { TYPES, classOf, typeOf, lon, dayTypeOf, keyFor, BASE_FACTS, callsFact, passesFact, factById, berthPos, routeKey,
    platformCode, itemOf, compileSplit, matchGroup, groupOfRecord, groupOfLive };
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.GROUP_FACTS = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
