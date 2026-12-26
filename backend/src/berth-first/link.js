'use strict';
// Linking a tracked train to its timetable or board entry (docs/berth-first-design.md §5.3; v1-plan §2).
//
// v1 has no TRUST activations (v1.1), so a link is: the same headcode, the same direction, and the entry's
// time near when the berths say the train will cross. "Near" allows lateness (a train well behind its
// booked time is common) but little earliness. Two tracked trains with one headcode take the entries
// nearest each, best match first; two entries fitting one train equally well leave it unlinked (§5.3:
// its closure still comes from the berths, only its type and stopping pattern are uncertain).
//
// A train renamed where it stands keeps its old names (1S54 re-described 2Y48 in Portslade's platform
// berth 0005 on 19 Nov, 18:34, then crossed): the link tries the current headcode first, then each earlier
// one, so the entry it had is not lost to a rename.
//
// Board (LDB) and timetable (CIF) entries are linked separately: the classic timing merges a board entry
// and its timetable twin itself, so both may point at the same tracked train.
//
// A train that has CROSSED keeps the entries it had and takes no new one (opts.had). Its earlier names are still
// on it, and once its own entry has gone, an old name can match the next train's: 1N34 stood in Brighton's F661
// on 21 Nov while the signaller wrote the next departure, 1S18, over it for 15 s; after 1N34 crossed, the board's
// 1S18 was linked to it, timed from 1N34's strikes, and held BARRIERS DOWN for a train still in Brighton.
//
// A train coming to the crossing again on a way it has already crossed links only by the names it took since (the
// engine's linkNames, Yapton ticket 28 fix 4): 2S81 (22 Nov) crossed west as 1S62, came back east, and at Littlehampton
// was linked to 1S62's entry again - a crossing it had made - and timed as a westbound train that never came.

const { londonMinsToDate } = require('../time-utils');

const LATE_MS = 120 * 60e3;      // an entry booked up to 2 h before the berths' estimate (running late)
const EARLY_MS = 30 * 60e3;      // or up to 30 min after it (running early)
// A return leg whose outward leg is made is that train's however early it runs (3S94, 27 Nov 2026, back over Wallsend 39 min
// before its booked time: listed as it crossed and again at the booked time). As timing.js CROSSED_EARLY_MS.
const EARLY_RETURN_MS = 8 * 3600e3;
const TIE_MS = 2 * 60e3;         // two entries this close to each other in fit: ambiguous

const entryTime = (rec, kind) => {
  if (kind === 'ldb') { const d = new Date(rec.bestTime); return Number.isFinite(d.getTime()) ? d.getTime() : null; }
  const d = londonMinsToDate(rec.estimatedCrossingMins, rec.serviceDate);   // the date it was parsed for (timing.js BERTH-FIRST 4)
  return d ? d.getTime() : null;
};

/**
 * @param trains  [{ id, headcode, headcodes?, linkNames?, dir, expectedMs }] — tracked trains on the approach (or just
 *                crossed); headcodes = every headcode it has carried, latest first; linkNames, where given, the
 *                only names it may be linked by
 * @param ldb     the board entries; @param cif the timetable entries (classic engine shapes)
 * @returns Map(entry record → { id, expectedMs }) — what timing.js's adapter answers for each entry
 */
// An entry's identity across board polls (the board's records are new objects every poll).
// A timetable entry's minutes count from its own date (serviceDate): the same train on two service days (tonight's
// 5S72 and tomorrow night's, both loaded since ticket 26 part 1) is two entries.
const entryKey = (rec, kind) => `${kind}|${rec.uid || ''}|${rec.headcode}|${rec.direction || ''}|` +
  (kind === 'ldb' ? String(rec.scheduledTime instanceof Date ? rec.scheduledTime.toISOString() : rec.scheduledTime) : `${rec.estimatedCrossingMins}|${rec.serviceDate || ''}`);

// opts.had: Map(train id → Set of entryKey) — the entries each train was linked to before. A train whose state is
// 'crossed' is linked only to one of those.
// opts.order: the train's own list, followed in order (own-order.js rule(entry, direction); engine fix inOrder), or absent. Its
// `usual` set is filled with the trains the rules without it have an entry for.
// opts.returns: Set of the timetable entries that are the way back of a run whose way out has been crossed (engine _returnLegs).
function linkEntries(trains, ldb, cif, opts = {}) {
  const had = opts.had || null;
  const out = new Map();
  for (const [kind, list] of [['ldb', ldb || []], ['cif', cif || []]]) {
    const pairs = [];
    const byHd = new Map();
    for (const rec of list) {
      if (!rec || !rec.headcode) continue;
      if (!byHd.has(rec.headcode)) byHd.set(rec.headcode, []);
      byHd.get(rec.headcode).push(rec);
    }
    for (const tr of trains) {
      const names = (tr.linkNames || (tr.headcodes && tr.headcodes.length ? tr.headcodes : [tr.headcode])).filter(Boolean);
      names.forEach((hc, rank) => {
      if (!byHd.has(hc)) return;
      for (const rec of byHd.get(hc)) {
        if (rec.direction && tr.dir && rec.direction !== tr.dir) continue;
        if (had && tr.state === 'crossed' && !(had.get(tr.id) || new Set()).has(entryKey(rec, kind))) continue;
        const at = entryTime(rec, kind);
        if (at === null || tr.expectedMs === null) continue;
        const late = tr.expectedMs - at;                 // + = the train is behind its entry's time
        const usual = late <= LATE_MS && late >= -(opts.returns && opts.returns.has(rec) ? EARLY_RETURN_MS : EARLY_MS);
        if (usual && opts.order && opts.order.usual && !tr.keptName) opts.order.usual.add(tr.id);
        // A train the crossing sees more than once (own-order.js): never an entry it has used; its next one however late, and up to
        // LATE_MS before it is expected (real ones: 156 of 157 within that). Earlier than that it is passing by on other work: 3S93,
        // 1 Dec 2026, was in a far-out berth of the way in at 08:33 and came over at 12:18, expected 13:20.
        let own = null;
        if (opts.order && tr.state !== 'crossed') {
          const e = kind === 'cif' ? rec : opts.order.twin(rec, tr.dir), r = e ? opts.order.rule(e, tr.dir) : undefined;
          if (r === null) continue;
          if (r && r.at - tr.expectedMs <= LATE_MS) own = r.at;
        }
        if (own !== null) { pairs.push({ tr, rec, fit: Math.min(Math.abs(tr.expectedMs - own), Math.abs(tr.expectedMs - at)) + rank * 6 * 3600e3 }); continue; }
        if (!usual) continue;
        // An earlier name fits only after every later one: rank it behind them.
        pairs.push({ tr, rec, fit: Math.abs(late) + rank * 6 * 3600e3 });
      }
      });
    }
    pairs.sort((a, b) => a.fit - b.fit);
    const usedTr = new Set(), usedRec = new Set();
    for (const p of pairs) {
      if (usedTr.has(p.tr.id) || usedRec.has(p.rec)) continue;
      // Ambiguous: another free entry fits this train almost as well.
      const rival = pairs.find(q => q !== p && q.tr === p.tr && !usedRec.has(q.rec) && q.fit - p.fit < TIE_MS && entryTime(q.rec, kind) !== entryTime(p.rec, kind));
      if (rival && !(p.rec.uid && rival.rec.uid === p.rec.uid)) { usedTr.add(p.tr.id); continue; }
      usedTr.add(p.tr.id); usedRec.add(p.rec);
      out.set(p.rec, { id: p.tr.id, expectedMs: p.tr.expectedMs, kind, ...(p.tr.overdue ? { overdue: true } : {}) });
    }
  }
  return out;
}

module.exports = { linkEntries, entryKey, LATE_MS, EARLY_MS };
