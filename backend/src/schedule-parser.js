const { isNonRailService } = require('./service-kind');
const fs = require('fs');
const zlib = require('zlib');
const readline = require('readline');
const path = require('path');
const logger = require('./logger');
const { londonMinsToDate, londonDateStamp, shiftDateStamp } = require('./time-utils');
const { trainTypeOf } = require('./train-type');
const { resolveTiploc } = require('./corpus-fetcher');

// Parse CIF time "HHMM" or "HHMMH" (H = half-minute) into minutes since midnight
function cifTimeToMins(t) {
  if (!t) return null;
  const h = parseInt(t.slice(0, 2));
  const m = parseInt(t.slice(2, 4));
  const half = t.endsWith('H') ? 0.5 : 0;
  return h * 60 + m + half;
}

// Convert minutes since midnight to "HH:MM" string. Display-only: the "% 24"
// intentionally drops the day for a post-midnight (>= 1440) value so the label
// reads as a 24h wall clock (e.g. 00:05). The calendar day is carried by the
// Date from londonMinsToDate, never by this string.
function minsToTimeStr(mins) {
  // Round to the whole minute FIRST. CIF carries half-minutes, so an interpolated
  // estimate is routinely fractional, and rounding the minutes field on its own took
  // 479.7 to "07:60" — the carry has to reach the hour. (Seen on a real extract once
  // out-and-back legs started being interpolated at 07:59.7.)
  const total = Math.round(mins);
  const h = Math.floor(total / 60) % 24;
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// Check if a schedule runs on a given day of week (0=Mon, 6=Sun)
// schedule_days_runs is "1111100" (Mon-Sun)
function runsOnDay(daysStr, dayOfWeek) {
  if (!daysStr || daysStr.length !== 7) return false;
  return daysStr[dayOfWeek] === '1';
}

// Check if a London date ("YYYY-MM-DD", default today) is within the schedule's date range and days
function isActiveOn(schedule, day) {
  const start = schedule.schedule_start_date?.slice(0, 10);
  const end = schedule.schedule_end_date?.slice(0, 10);
  if (start && day < start) return false;
  if (end && day > end) return false;
  // Day of week from the London date — avoids wrong day during BST 00:00–01:00
  const jsDay = new Date(day + 'T00:00:00Z').getUTCDay(); // 0=Sun
  const cifDay = jsDay === 0 ? 6 : jsDay - 1; // Convert to CIF Mon=0
  return runsOnDay(schedule.schedule_days_runs, cifDay);
}
function isActiveToday(schedule) { return isActiveOn(schedule, londonDateStamp()); }

// THE NEXT DAY'S EARLY TRAINS (Yapton ticket 26, part 1). The app parses a day's timetable at its 04:00 refresh, so a
// day's trains booked to cross between 00:00 and 04:00 were in no timetable it held: the day before's parse has only
// the day before's trains (22 crossed Yapton unlinked in 15 days; ~7 a night at Portslade). So each parse also keeps
// the NEXT day's entries booked to cross before NEXT_DAY_BEFORE_MINS, by that day's own STP winners (a train running
// tonight can be cancelled tomorrow: 5C01, Mon 30 Nov / 1 Dec), each stamped with `serviceDate` = that day. They are
// the only entries the parser dates; a day's own entries are dated by the engine that loads them.
// Until 10:00, so that overnight the page lists the first trains of the morning (22 Dec 2026). It was 04:30, enough for the
// trains that cross before the next load, but after the last train of the night there was nothing left to list: "No
// upcoming closures" from 01:46 to 04:02 at Yapton with a closure due at 04:44. By 10:00 the thinnest Sunday has 20
// crossings booked at Portslade and 27 at Yapton (weekdays 55 and 81 or more), more than a page shows. Not the whole day:
// every extra entry is read again on each recompute, all day, at every crossing.
// Only berth-first engines read them (engines.js): the classic engine maps every entry's minutes to today's date, so
// after midnight it already reads the day before's list as today's and would count them twice.
const NEXT_DAY_BEFORE_MINS = 10 * 60;
const nextDayOf = day => shiftDateStamp(day, 1);
// A uid's key for STP ranks and the schedule map: the uid alone for the parse day, uid|day for the next day's.
const dayKey = (uid, serviceDate) => (serviceDate ? `${uid}|${serviceDate}` : uid);

// STEP 1 FACTS (Yapton ticket 26, part 3; Rich's step 1, ticket 06): an unlinked train whose timetable ON THE DAY has
// an entry for its headcode that visits the crossing's area and doesn't cross here, and none crossing here its way, is
// taken off (berth-first/unlinked.js). The parse keeps, per crossing and for the day before, the day and the next day:
//   cross  headcode -> the directions it crosses here that day (any time; CIF, and VSTP laid over it)
//   else   headcode -> how many of its entries that day visit the area and cross here neither way
// "The area" = the places the crossing's own trains visit in the STEP1_PLACE_MINS before it, from the side they come
// from, plus its stations (measured 21 Nov-5 Dec at Yapton, t26/elsewhere.js: taken off 4,230 trains that never crossed,
// none that did; the stations alone 567, + the routes' platforms 1,609). Each day by its own STP winners; a cancelled
// train or a bus is no entry. One summary per train and day ({ uid, stp, hc, tips, cross }), kept after the parse only
// where it bears on some crossing, so the update extract and VSTP can be laid over them (overlayOn).
const STEP1_PLACE_MINS = 20;
const STEP1_DAYS = day => [shiftDateStamp(day, -1), day, nextDayOf(day)];
// Compact, because a summary is kept for EVERY train in the country running on those days until the parse has seen
// all the crossing trains that make each crossing's area (~96,000 over the three days on the 19 Nov full; ~5,000 kept).
// A summary's TIPLOCs are one short string of numbers (a table for the process); its other strings are copied out of
// the parsed line; a rank is kept only for a version with no summary (a cancellation). Measured (t26/p3/parsecost.js,
// 19 Nov full, Mac): see ticket 26's build log. A first pass to learn the areas first, so only those trains are
// summarised, cost MORE (peak RSS 245 MB, +7 s).
const tipId = new Map(), tipName = [];
const tidOf = t => { let i = tipId.get(t); if (i === undefined) { i = tipName.length; tipName.push(own(t)); tipId.set(tipName[i], i); } return i; };
const hcIntern = new Map();
const own = x => (x == null ? '' : (' ' + x).slice(1));   // a copy of a short string, holding nothing of the line it came from
const hcOf = h => { let v = hcIntern.get(h); if (v === undefined) { v = own(h); hcIntern.set(v, v); } return v; };

// One record's summary for the step 1 facts, or null (no locations: a cancellation is ranked, never summarised).
function stepOneSummary(fields, locations, crossDirs) {
  if (!locations || locations.length < 2 || fields.stp === 'C') return null;
  const ids = new Set();
  for (const l of locations) if (l.tiploc_code) ids.add(tidOf(l.tiploc_code));
  return { stp: fields.stp, hc: hcOf(fields.headcode || ''), nonRail: !!fields.nonRail, tips: String.fromCharCode(...ids),
    cross: Object.keys(crossDirs).length ? crossDirs : null };
}

// Higher STP replaces lower; equal replaces too (as mergeByStp). `map`: uid -> summary, one map per day.
function mergeSummary(map, uid, sum) {
  if (!sum) return;
  const cur = map.get(uid);
  if (!cur || stpRank(sum.stp) >= stpRank(cur.stp)) map.set(cur ? uid : own(uid), sum);
}
const visitsAny = (sum, idSet) => { const t = sum.tips; for (let j = 0; j < t.length; j++) if (idSet.has(t.charCodeAt(j))) return true; return false; };

// The TIPLOCs a crossing record visits in the STEP1_PLACE_MINS before each of its traversals, from the side it comes
// from (minutes unwrapped past midnight as analyseSides does), added to `into`.
function addPlaces(locations, schedCfg, into) {
  const route = analyseRoute(locations, schedCfg);
  if (!route.traverses) return;
  let prev = null, off = 0;
  for (const L of locations) {
    const raw = cifTimeToMins(L.departure || L.pass || L.arrival);
    if (raw === null) continue;
    if (prev !== null && raw + off < prev - MIDNIGHT_WRAP_THRESHOLD_MINS) off += 1440;
    const t = raw + off; prev = t;
    if (route.legs.some(leg => t <= leg.from.time && t >= leg.from.time - STEP1_PLACE_MINS)) into.add(tidOf(L.tiploc_code));
  }
}

// A crossing's stations (the timing points either side, tiplocsBefore): part of its area whatever its trains do.
const stationsOf = cfg => Object.values((cfg.schedule && cfg.schedule.tiplocsBefore) || {}).flat();

// From the summaries, the step 1 facts of every crossing: { [crossingId]: { places, days: { [day]: { cross, else } } } }.
function stepOneFacts(dr, crossingIds) {
  const out = {};
  for (const id of crossingIds) {
    const days = {};
    for (const d of dr.days) days[d] = { cross: {}, else: {} };
    out[id] = { places: [...(dr.placeSets[id] || [])].map(i => tipName[i]).sort(), days };
  }
  dr.days.forEach((d, k) => {
    const ranks = dr.ranks[k];
    for (const [uid, sum] of dr.sums[k]) {
      const best = ranks.get(uid);
      if (best !== undefined && stpRank(sum.stp) < best) continue;   // outranked that day (a cancellation, an overlay)
      if (sum.nonRail || !sum.hc) continue;
      for (const id of crossingIds) {
        const f = out[id].days[d];
        const dirs = sum.cross && sum.cross[id];
        if (dirs && dirs.length) { const c = f.cross[sum.hc] || (f.cross[sum.hc] = []); for (const x of dirs) if (!c.includes(x)) c.push(x); continue; }
        const P = dr.placeSets[id];
        if (P && visitsAny(sum, P)) f.else[sum.hc] = (f.else[sum.hc] || 0) + 1;
      }
    }
  });
  for (const id of crossingIds) for (const f of Object.values(out[id].days)) for (const c of Object.values(f.cross)) c.sort();
  return out;
}

// The step 1 facts of a parse or an overlay's result (one per crossing), or {} for a result without them.
function timetableDays(results) {
  const dr = results && results[DAY_RECORDS];
  return dr ? stepOneFacts(dr, Object.keys(results)) : {};
}

// A backward jump in the wall clock larger than this (minutes) means the
// service crossed midnight, not that timing points are out of order.
const MIDNIGHT_WRAP_THRESHOLD_MINS = 720;

// Determine if a schedule traverses a crossing based on TIPLOC sets.
// `crossingConfig.tiplocsBefore.<dir>` lists the timing points a train travelling in direction
// <dir> passes BEFORE the crossing, i.e. those on the side it comes from; the two lists are the
// two sides of the crossing. Keyed by the crossing's own direction slots (Portslade: east lists
// the places west of the crossing, west the places east of it).
// Returns { traverses: true, legs: [{ direction, from, to }, ...] } when it does, otherwise
// { traverses: false }. `from` is the last timing point before the crossing and `to` the first
// after it, each { tiploc, time }. `legs` has one entry per traversal and is almost always
// length 1 — an out-and-back working gives more (see the interleaved branch below). The
// single-traversal case also keeps direction/from/to at the top level, which is what callers
// read when they know there is only one.
//
// A train that STARTS or TERMINATES at the crossing's own station has no timing point on that
// side of the crossing, so on the lists alone it is not a traversal and was dropped. Portslade
// is the case: the crossing is at the west end of the platform, so a train starting there and
// going west, or arriving from the west to terminate, crosses the road. `schedule.stationSide`
// names the direction slot whose tiplocsBefore list the station counts as one of (Portslade:
// 'west' — the station is on the side a westbound train comes from). It is consulted ONLY for
// such a schedule, after the lists alone have found no traversal, so no through train's legs or
// times can change. The crossing is then put at the station's own time (the leg's `atStation`),
// since it sits at the platform end — not interpolated across the next timing point.
function analyseRoute(locations, crossingConfig) {
  const route = analyseSides(locations, crossingConfig, null);
  if (route.traverses || route.ambiguous) return route;
  // Only a crossing with ONE station for both directions has a station-side rule (a per-direction map, below,
  // names the station each direction's trains leave before crossing; none of them sits at the crossing).
  const station = typeof crossingConfig.tiploc_station === 'string' ? crossingConfig.tiploc_station : null;
  const side = crossingConfig.stationSide;
  if (!station || !side || !locations.length) return route;
  const ends = [locations[0].tiploc_code, locations[locations.length - 1].tiploc_code];
  if (!ends.includes(station)) return route;
  const viaStation = analyseSides(locations, crossingConfig, { side, tiploc: station });
  if (!viaStation.traverses) return route;
  for (const leg of viaStation.legs) {
    leg.atStation = leg.from.tiploc === station ? leg.from : leg.to.tiploc === station ? leg.to : null;
  }
  return viaStation;
}

// analyseRoute on the two lists, plus `extra` = { side, tiploc } counted on list `side`.
function analyseSides(locations, crossingConfig, extra) {
  const before = crossingConfig.tiplocsBefore || {};
  const [dirA, dirB] = Object.keys(before);
  const setA = new Set(before[dirA] || []);    // the side a dirA train comes from
  const setB = new Set(before[dirB] || []);
  if (extra) (extra.side === dirA ? setA : setB).add(extra.tiploc);

  let firstA = null, lastA = null;
  let firstB = null, lastB = null;

  // Midnight unwrap (intended behaviour): CIF times are wall-clock HHMM within
  // a single service day, so a service departing late evening and continuing
  // past 00:00 has later locations with *smaller* HHMM values. Walk the
  // locations in order and add 1440 whenever the clock jumps backwards by more
  // than MIDNIGHT_WRAP_THRESHOLD_MINS, producing a monotonic minutes scale on
  // which post-midnight times are >= 1440. estimateCrossingTime then yields an
  // estimate >= 1440 and londonMinsToDate places it on the correct next day —
  // so a ~00:05 traversal appears at 00:05 instead of being dropped or folded
  // back onto the wrong day. (This covers the service whose own day spans
  // midnight; the daily parse that captures it runs while that day is "today",
  // and the in-memory schedule persists across the crossing.)
  let prevTime = null;
  let offset = 0;
  // Every call that lands on one side or the other, in route order. Only read on the
  // ambiguous path below, to describe WHY a schedule was dropped.
  const marks = [];

  for (const loc of locations) {
    const tip = loc.tiploc_code;
    const raw = cifTimeToMins(loc.departure || loc.pass || loc.arrival);
    if (raw === null) continue;

    if (prevTime !== null && raw + offset < prevTime - MIDNIGHT_WRAP_THRESHOLD_MINS) {
      offset += 1440;
    }
    const time = raw + offset;
    prevTime = time;

    const inA = setA.has(tip);
    const inB = setB.has(tip);
    if (inA) {
      if (!firstA) firstA = { tiploc: tip, time };
      lastA = { tiploc: tip, time };
    }
    if (inB) {
      if (!firstB) firstB = { tiploc: tip, time };
      lastB = { tiploc: tip, time };
    }
    // `side` names the direction a train is travelling when it LEAVES that side.
    if (inA || inB) marks.push({ side: inA ? dirA : dirB, tiploc: tip, time });
  }

  // Train must have calls on BOTH sides of the crossing
  if (!lastA || !firstB || !firstA || !lastB) {
    return { traverses: false };
  }

  // Determine direction: side A's calls all before side B's means travelling dirA
  if (lastA.time < firstB.time) {
    const leg = { direction: dirA, from: lastA, to: firstB };
    return { traverses: true, ...leg, legs: [leg] };
  } else if (lastB.time < firstA.time) {
    const leg = { direction: dirB, from: lastB, to: firstA };
    return { traverses: true, ...leg, legs: [leg] };
  }

  // The two sides' timing points INTERLEAVE. Two different things look like this, and
  // `transitions` — each west<->east change of side — is what tells them apart. A
  // transition is `bracketPair` when it is exactly the configured interpolation pair,
  // i.e. the two timing points that actually bracket this crossing.
  //
  //   every transition is the bracket pair  -> a genuine out-and-back over OUR road.
  //        Measured on the 2026-07-30 extract: 3 of the 4 schedules here, SHRHMBS<->HOVE
  //        7-11.5 min apart. Emitted below as one leg per traversal.
  //   anything else                         -> not our crossing. 1Q76 touches Arundel Jn
  //        and Preston Park 81 and 228 min apart via the Arun valley and never comes near
  //        Portslade; calling that a traversal would invent two closures a week. Still
  //        dropped, and still logged so the drop is visible.
  //
  // This branch used to drop BOTH, on the reasoning that the pipeline assumed one crossing
  // per train per day, with the note "revisit only if TD sights one of these headcodes".
  // TD has: over 2026-10-18..24 the railhead-treatment workings 3S93 and 3S97 were dropped
  // here every morning and crossed Boundary Road 26 times between them. Checked against the
  // backend state log for 24 Oct, the app read OPEN or CLOSING_SOON — never CLOSED — across
  // all four of that day's crossings, twice flipping to OPEN under a minute before the train
  // reached the road. That is a closure a day and a half, invisible, in RHTT season.
  //
  // The downstream assumption was real but narrower than "one crossing per train": what is
  // keyed per train is the UID (schedule map, now a group of legs) and the headcode (sighting
  // and strike maps). Strikes are already direction-matched, and the two directions use
  // disjoint berth chains, so each leg projects only off its own side of the railway. The one
  // place that genuinely cannot tell the legs apart is the day's FIRST sighting — see
  // `legIndex` in crossing-state._mergeTrains.
  const interp = crossingConfig.interpolation || {};
  const transitions = [];
  const legs = [];
  for (let i = 1; i < marks.length; i++) {
    if (marks[i].side === marks[i - 1].side) continue;
    const from = marks[i - 1], to = marks[i];
    const direction = from.side;
    const pair = interp[direction] || {};
    const bracketPair = from.tiploc === pair.from && to.tiploc === pair.to;
    transitions.push({
      direction,
      from: from.tiploc,
      to: to.tiploc,
      gapMins: Math.round((to.time - from.time) * 10) / 10,
      bracketPair
    });
    // A transition runs from the side the train is LEAVING to the side it is joining.
    legs.push({ direction, from, to });
  }

  if (transitions.length > 1 && transitions.every(t => t.bracketPair)) {
    return { traverses: true, multi: true, legs, transitions };
  }
  return { traverses: false, ambiguous: true, transitions };
}

// Estimate crossing time by interpolation between two timing points: the crossing is
// `fraction` of the way from the leg's `from` timing point to its `to`, per direction
// (interpolation.<dir>).
function estimateCrossingTime(leg, interpolation) {
  if (leg.atStation) return leg.atStation.time;    // starts/terminates at the station: see analyseRoute
  const interpConfig = interpolation[leg.direction];
  if (!interpConfig) return null;

  const fraction = interpConfig.fraction;
  const duration = leg.to.time - leg.from.time;
  return leg.from.time + duration * fraction;
}

// STP indicator priority — higher replaces lower. C (cancel) > N (new STP) >
// O (overlay) > P (permanent / base WTT). Shared by the full parse and the
// daily-update overlay so the two paths agree.
const STP_PRIORITY = { P: 0, O: 1, N: 2, C: 3 };

function stpRank(stp) {
  return STP_PRIORITY[stp] || 0;
}

// WHICH VERSION OF A TRAIN RUNS TODAY is a fact about the train, not about any crossing, so
// it is decided per uid over EVERY record active today — whatever its route, and before any
// crossing is consulted. Only then does a crossing get the winning version's traversals.
//
// The order matters. Asking "does this record cross?" first threw away exactly the records
// that should overrule everything: a cancellation carries no locations, and a replacement on
// another route (1S74 Littlehampton 23:18 → Havant, 9–12 Nov 2026) crosses nothing. Either
// way the permanent schedule through the crossing won by default, and the app counted down
// to trains Network Rail had withdrawn — 28 a night that week, 211 of 215 on Sat 7 Nov.
//
// Needs no crossing settings, so every crossing inherits it. Same rule as the bus case
// (extractTrainFields): a replacement suppresses what it replaces. A record only withdraws
// LOWER-ranked versions — two of equal rank both stay, the catch-every-closure choice.
function noteRank(rankByUid, uid, stp) {
  const r = stpRank(stp);
  if (!rankByUid.has(uid) || r > rankByUid.get(uid)) rankByUid.set(uid, r);
}
// The same, keeping its own copy of a new key (step 1's maps outlive the parsed line the uid came from).
function noteRankOwn(map, uid, stp) {
  const r = stpRank(stp), cur = map.get(uid);
  if (cur === undefined) map.set(own(uid), r); else if (r > cur) map.set(uid, r);
}

// The rank map travels with a full parse's results so the update extract (applyUpdateExtract)
// starts from the same winners — a lower-ranked update record must not resurrect a train the
// base already withdrew. A Symbol key, so it is invisible to Object.keys/entries over results.
const STP_RANKS = Symbol('stpRankByUid');
// The London date a parse (and any overlay laid over it) is for: its undated entries count from it. A Symbol key too.
const PARSE_DAY = Symbol('parseDay');
// The step 1 summaries a parse (and any overlay laid over it) carries: { days, sums, ranks, places, placeSets }.
const DAY_RECORDS = Symbol('dayRecords');
// The next day's STP ranks (uid -> rank), for its early entries (part 1). A Symbol key too.
const NEXT_RANKS = Symbol('nextRanks');

// Collect a uid-keyed map into per-crossing results, keeping only each train's winning version.
// `withdrawn` receives one item per dropped traversal. Cancellations and buses/ships are dropped
// here too, after the merge, so a bus overlay still suppresses the train it replaces.
function collectWinners(schedulesByUid, rankByUid, results, withdrawn, nextRanks) {
  let nonRail = 0;
  for (const [key, entries] of schedulesByUid) {
    const crossingId = key.split('|')[0];
    if (!results[crossingId]) continue;
    const best = entries[0].serviceDate ? (nextRanks ? nextRanks.get(entries[0].uid) : undefined) : rankByUid.get(entries[0].uid);
    if (best !== undefined && stpRank(entries[0].stp) < best) {
      for (const e of entries) {
        withdrawn.push({
          crossingId, uid: e.uid, headcode: e.headcode || null, ...(e.serviceDate ? { serviceDate: e.serviceDate } : {}),
          direction: e.direction, estimatedCrossingTime: e.estimatedCrossingTime || null,
          by: best === STP_PRIORITY.C ? 'cancelled' : 'replaced'
        });
      }
      continue;
    }
    const kept = entries.filter(e => e.stp !== 'C' && !e.nonRail);
    nonRail += entries.filter(e => e.stp !== 'C' && e.nonRail).length;
    for (const entry of kept) results[crossingId].push(entry);
  }
  return { nonRail };
}

// One greppable line naming what was withdrawn. Capped: a weekend blockade withdraws ~200.
function describeWithdrawn(withdrawn) {
  const CAP = 40;
  const parts = withdrawn.slice(0, CAP).map(w =>
    `${w.headcode || w.uid} (${w.crossingId} ${w.direction || '?'} ~${w.estimatedCrossingTime || '?'}${w.serviceDate ? ` on ${w.serviceDate}` : ''}, ${w.by})`);
  if (withdrawn.length > CAP) parts.push(`+${withdrawn.length - CAP} more`);
  return parts.join(', ');
}

// Pull the common train-level fields out of a JsonScheduleV1 record.
function extractTrainFields(sched) {
  const segment = sched.schedule_segment || {};
  const headcode = segment.signalling_id || '';
  const category = segment.CIF_train_category || '';
  const opChars = segment.CIF_operating_characteristics || '';
  // Q in CIF_operating_characteristics = "runs as required". Path is in the
  // WTT but the train only runs on demand — common for freight aggregate
  // flows. Significant false-positive source unless we filter or downgrade.
  const runsAsRequired = opChars.includes('Q');

  const trainType = trainTypeOf(headcode, category);

  return {
    uid: sched.CIF_train_uid,
    stp: sched.CIF_stp_indicator || 'P',
    headcode, category, trainType,
    // A bus or ship (src/service-kind.js). Kept through the STP merge rather than dropped on
    // read, because a bus OVERLAY of a train's UID must still win over that train's permanent
    // schedule — dropping it early would let the replaced train back in as a phantom closure.
    // Dropped where cancellations are: when the results are collected.
    nonRail: isNonRailService({ status: sched.train_status, category }),
    operator: sched.atoc_code || '',
    power: segment.CIF_power_type || '',
    runsAsRequired,
    daysPattern: sched.schedule_days_runs || ''
  };
}

// Does this schedule CALL at `tiploc`? A calling location carries an arrival and/or
// departure; a location the train merely runs through carries only `pass`.
//
// ABSENT ⇒ FALSE, not unknown. A CIF schedule lists every location the train calls at,
// plus passing locations that happen to be timing points — so a station that does not
// appear is one the train does not call at. Verified against the real extract: the
// Littlehampton–Victoria services carry PSLDAWH with arr/dep and no STHWICK entry at
// all, which is exactly "calls Portslade, not Southwick". Treating absent as unknown
// made every one of them fall back to the wrong timing class.
//
// null is reserved for "not configured" — the only genuine don't-know.
// The crossing's station for a direction. `schedule.tiploc_station` is one TIPLOC for both directions (Portslade:
// the crossing is at the end of its platform), or a map { <direction slot>: TIPLOC } where each direction's trains
// leave a different station just before the crossing (Yapton: up from Barnham, down from Ford).
function stationFor(setting, direction) {
  if (typeof setting === 'string') return setting;
  if (setting && typeof setting === 'object') return setting[direction] || null;
  return null;
}

function callsAt(locations, tiploc) {
  if (!tiploc) return null;
  for (const loc of locations) {
    if (loc.tiploc_code !== tiploc) continue;
    if (loc.arrival || loc.departure || loc.public_arrival || loc.public_departure) return true;
  }
  return false;
}

// Build the per-crossing train entries for a record that traverses: ONE PER TRAVERSAL,
// in time order. Almost always a single entry; an out-and-back working (see analyseRoute)
// yields one per leg. Returns [] for a record that does not traverse.
function buildCrossingEntries(fields, locations, crossingCfg, ambiguousOut) {
  const schedCfg = crossingCfg.schedule;
  if (!schedCfg) return [];

  const route = analyseRoute(locations, schedCfg);
  if (!route.traverses) {
    // Still dropped — this only records WHY, for the parse summary.
    if (route.ambiguous && Array.isArray(ambiguousOut)) {
      ambiguousOut.push({
        headcode: fields.headcode || '----', uid: fields.uid,
        runsAsRequired: !!fields.runsAsRequired, daysPattern: fields.daysPattern,
        transitions: route.transitions || []
      });
    }
    return [];
  }

  const built = [];
  for (const leg of route.legs) {
    const entry = buildLegEntry(fields, locations, schedCfg, leg);
    // A crossing with groups (ticket 11) reads facts about the timetable entry live: only there, so every other
    // crossing's entries are exactly as before.
    if (entry && crossingCfg.groups) entry.tt = timetableFacts(locations, stationFor(schedCfg.tiploc_station, leg.direction), entry.estimatedCrossingMins, !!crossingCfg.skippedStops);
    if (entry) built.push(entry);
  }
  built.sort((a, b) => a.estimatedCrossingMins - b.estimatedCrossingMins);
  // Stamped after the sort so legIndex is always "which traversal of the day is this",
  // counting from 0 in the order they happen. Read by crossing-state._mergeTrains, which
  // must not hand a later leg the day's first TD sighting — that sighting belongs to an
  // earlier one. Always present, 0/1 for the ordinary single-traversal case, so nothing
  // downstream has to tell "no legs" from "leg absent".
  built.forEach((e, i) => { e.legIndex = i; e.legCount = built.length; });
  return built;
}

// What a crossing's groups can read from a timetable entry (src/groups/facts.js, the facts with needs 'timetable'),
// the way the logic tool's data builder reads them (tools/lib/cif-link.js): the station the direction's trains leave
// just before the crossing — booked time there (passing time, else departure, else arrival) and booked stand (a call
// with both an arrival and a departure), the timing point booked before it (the line it comes in on), its platform
// there — origin and destination, and the other stations it calls at within 30 min of the crossing. Minutes on the
// entry's own day (unwrapped past midnight as analyseSides does); the engine turns them into times with serviceDate.
// And, for a forecast train's board and timetable times (Yapton ticket 25, part 4), as the tool reads them
// (tools/logic-data.js timetablePoints): lastCall, the last booked stop at or before the booked crossing time; before /
// after, the last timed location before it and the first after; each { tiploc, mins }.
// cameBy (only where the crossing reads skipped stops): the places before the station, nearest first, as far back as the first it
// isn't booked to stop at.
function timetableFacts(locations, station, crossMins, withCameBy = false) {
  const locs = [];
  let prev = null, offset = 0;
  for (const L of locations) {
    const raw = cifTimeToMins(L.pass || L.departure || L.arrival);
    if (raw === null) continue;
    if (prev !== null && raw + offset < prev - MIDNIGHT_WRAP_THRESHOLD_MINS) offset += 1440;
    const mins = raw + offset; prev = mins;
    const at = x => { const v = cifTimeToMins(x); return v === null ? null : (v + offset < mins - MIDNIGHT_WRAP_THRESHOLD_MINS ? v + offset + 1440 : v + offset); };
    locs.push({ tiploc: L.tiploc_code, mins, stop: !L.pass, arr: at(L.arrival), dep: at(L.departure), platform: L.platform || null });
  }
  if (!locs.length) return null;
  // The station's visit nearest the crossing (an out-and-back working passes it twice).
  let si = -1;
  for (let i = 0; i < locs.length; i++) {
    if (locs[i].tiploc !== station) continue;
    if (si < 0 || (crossMins != null && Math.abs(locs[i].mins - crossMins) < Math.abs(locs[si].mins - crossMins))) si = i;
  }
  const st = si >= 0 ? locs[si] : null;
  return {
    stationMins: st ? st.mins : null,
    dwellSecs: st && st.stop && st.arr != null && st.dep != null ? Math.round((st.dep - st.arr) * 60) : null,
    line: si > 0 ? locs[si - 1].tiploc : null,
    ...(withCameBy ? { cameBy: (() => { const out = []; for (let i = si - 1; i >= 0; i--) { out.push(locs[i].tiploc); if (!locs[i].stop) break; } return out; })() } : {}),
    platform: st && st.platform ? st.platform : null,
    origin: locs[0].tiploc,
    dest: locs[locs.length - 1].tiploc,
    calls: crossMins == null ? [] : locs.filter(l => l.stop && Math.abs(l.mins - crossMins) <= 30 && l.tiploc !== station).map(l => l.tiploc),
    crossMins: crossMins == null ? null : crossMins,
    ...(crossMins == null ? {} : (() => {
      const pt = l => (l ? { tiploc: l.tiploc, mins: l.mins } : null);
      return { lastCall: pt(locs.filter(l => l.stop && l.mins <= crossMins).pop()), before: pt(locs.filter(l => l.mins < crossMins).pop()),
        after: pt(locs.find(l => l.mins > crossMins)) };
    })())
  };
}

// One traversal -> one schedule entry, or null when its crossing time cannot be estimated.
function buildLegEntry(fields, locations, schedCfg, leg) {
  const estMins = estimateCrossingTime(leg, schedCfg.interpolation);
  if (estMins === null) return null;

  return {
    uid: fields.uid,
    headcode: fields.headcode,
    category: fields.category,
    operator: fields.operator,
    trainType: fields.trainType,
    power: fields.power,
    direction: leg.direction,
    // true/false when the schedule says whether it calls at the crossing station,
    // null when unknowable. Lets crossing-state classify a CIF train beyond the LDB
    // window instead of silently treating every CIF entry as non-stopping.
    callsAtStation: callsAt(locations, stationFor(schedCfg.tiploc_station, leg.direction)),
    // Whether it also calls at the station sitting INSIDE the approach berth
    // (schedule.tiploc_approach_call — Southwick, inside eastbound berth 0006).
    // That stop roughly doubles the approach-berth transit, so it selects which
    // close anchor applies. See timing.closeTrigger._comment.
    callsAtApproach: callsAt(locations, schedCfg.tiploc_approach_call),
    stp: fields.stp,
    runsAsRequired: fields.runsAsRequired,
    daysPattern: fields.daysPattern,
    nonRail: !!fields.nonRail,
    estimatedCrossingTime: minsToTimeStr(estMins),
    estimatedCrossingMins: estMins,
    // Its booked start, on the same clock: how far into its journey the crossing is (src/cancellations.js).
    originMins: cifTimeToMins(locations[0].departure || locations[0].pass || locations[0].arrival),
    nearFromTiploc: leg.from.tiploc,
    nearFromTime: minsToTimeStr(leg.from.time),
    nearToTiploc: leg.to.tiploc,
    nearToTime: minsToTimeStr(leg.to.time),
    origin: resolveTiploc(locations[0].tiploc_code),
    destination: resolveTiploc(locations[locations.length - 1].tiploc_code),
    source: 'schedule'
  };
}

// Insert/replace a uid's ENTRIES into the uid-keyed map under STP priority. The value is
// a group — one entry per traversal — and it is replaced WHOLESALE, never entry by entry:
// an overlay is a different schedule for the same uid, so it decides how many times that
// train crosses, and merging leg-by-leg could leave a leg behind from the version it
// replaced. Every entry in a group comes off the same schedule record and so shares its stp.
function mergeByStp(schedulesByUid, key, entries) {
  if (!entries || !entries.length) return;
  const existing = schedulesByUid.get(key);
  if (!existing || stpRank(entries[0].stp) >= stpRank(existing[0].stp)) {
    schedulesByUid.set(key, entries);
  }
}

// The next day's entries of a schedule that cross before NEXT_DAY_BEFORE_MINS, dated that day (copies).
function earlyOf(entries, serviceDate) {
  return entries.filter(e => e.estimatedCrossingMins < NEXT_DAY_BEFORE_MINS).map(e => ({ ...e, serviceDate }));
}

// Stream a CIF JSON file line-by-line (gzip-aware) and invoke onRecord(sched,
// obj) for each line: `sched` is obj.JsonScheduleV1 when present, else null
// (so callers can also see TIPLOC/association records). Returns the line count.
async function streamScheduleRecords(filePath, onRecord) {
  const isGzip = filePath.endsWith('.gz');
  let inputStream = fs.createReadStream(filePath);
  if (isGzip) inputStream = inputStream.pipe(zlib.createGunzip());

  const rl = readline.createInterface({ input: inputStream, crlfDelay: Infinity });
  let lineCount = 0;

  for await (const line of rl) {
    lineCount++;
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    onRecord(obj.JsonScheduleV1 || null, obj);
  }
  return lineCount;
}

// Parse the CIF file and extract trains for configured crossings
// Uses streaming to stay within memory limits
async function parseScheduleFile(filePath, crossingsConfig) {
  const results = {}; // crossingId → array of trains

  for (const id of Object.keys(crossingsConfig)) {
    results[id] = [];
  }

  // STP overlay tracking: crossingId|uid → highest-priority schedule
  const schedulesByUid = new Map();
  // uid → rank of the version that runs today, over every record whatever its route; the next day's, the same.
  const stpRankByUid = new Map(), nextRanks = new Map();

  let scheduleCount = 0;
  // The day this parse is for, and the next day, whose trains booked before NEXT_DAY_BEFORE_MINS it keeps too.
  const day = londonDateStamp(), next = nextDayOf(day);
  // Step 1 facts (part 3): every train's summary on the day before, the day and the next day, and each crossing's places.
  const sDays = STEP1_DAYS(day);
  // Per day: uid -> its highest-ranked summary; uid -> the rank of a version with none (a cancellation) where it outranks.
  const sums = sDays.map(() => new Map()), sRanks = sDays.map(() => new Map());
  const placeSets = {};
  for (const [id, cfg] of Object.entries(crossingsConfig)) placeSets[id] = new Set(stationsOf(cfg).map(tidOf));

  // FINDING (Fix 4) — CR / TI / TA records are counted, not applied.
  //
  // Assessment for Portslade (ELR BLI1):
  //   * Change-en-Route (CR) locations alter a train's category/power/timing
  //     part-way through its journey. They do NOT add or remove calling points,
  //     so they cannot change WHETHER a service traverses the crossing, and the
  //     crossing time is interpolated from the LI arrival/pass/departure times
  //     (unaffected by a CR). The only thing a CR could touch is the train-type
  //     label, and our classification keys off the base signalling_id headcode,
  //     not a mid-route category change — West Coastway services through this
  //     crossing do not change category at Portslade. → immaterial to closures.
  //   * TIPLOC Insert/Amend (TI/TA = TiplocV1 Create/Update) are reference
  //     records mapping TIPLOC→name. Name resolution is done from CORPUS
  //     (see corpus-fetcher.resolveTiploc), and traversal/timing key off the
  //     hard-coded TIPLOC codes in config, not these records. → immaterial.
  // So we deliberately do NOT apply them (that would add complexity without
  // changing a single Portslade prediction). Instead we COUNT and LOG them so
  // they are visible rather than silently dropped, per the catch-every-closure
  // posture (if this assumption ever breaks, the counts make it obvious).
  const skipped = { tiInsert: 0, taAmend: 0, tiplocOther: 0, crLocations: 0, crOnTraversing: 0, nonRail: 0 };
  // Schedules dropped by analyseRoute's ambiguous branch — interleaved west/east calls we
  // cannot express as a single traversal. Collected so the drop is visible in the log
  // instead of silent; see the comment at that branch for why they stay dropped.
  const ambiguous = [];
  // Schedules that cross more than once and were EXPANDED into one entry per traversal
  // (analyseRoute's every-transition-is-the-bracket-pair case). Logged for the same reason
  // the drops are: this used to be a silent drop, and the fix should not be silent either.
  const multiLeg = [];

  const lineCount = await streamScheduleRecords(filePath, (sched, obj) => {
    if (!sched) {
      // Non-schedule line. Count TIPLOC reference records (TI/TA) for visibility.
      const tip = obj && obj.TiplocV1;
      if (tip) {
        const tt = tip.transaction_type;
        if (tt === 'Create') skipped.tiInsert++;           // TI — insert
        else if (tt === 'Update' || tt === 'Delete') skipped.taAmend++; // TA — amend/delete
        else skipped.tiplocOther++;
      }
      return;
    }
    scheduleCount++;

    // The full snapshot carries Create records only. Overlays AND cancellations are Create
    // records with a non-P stp; a cancellation has a segment but no locations.
    if (sched.transaction_type !== 'Create') return;
    const onDay = isActiveOn(sched, day), onNext = isActiveOn(sched, next);
    const sOn = [];
    for (let k = 0; k < sDays.length; k++) if (isActiveOn(sched, sDays[k])) sOn.push(k);
    if (!onDay && !onNext && !sOn.length) return;

    // Before the location checks below, which a cancellation never passes (see noteRank). Each day its own winners.
    if (onDay) noteRank(stpRankByUid, sched.CIF_train_uid, sched.CIF_stp_indicator || 'P');
    if (onNext) noteRankOwn(nextRanks, sched.CIF_train_uid, sched.CIF_stp_indicator || 'P');
    // A version with no summary (a cancellation, no locations) still outranks the others that day (step 1).
    const stpHere = sched.CIF_stp_indicator || 'P';
    if (sOn.length && (stpHere === 'C' || !sched.schedule_segment || ((sched.schedule_segment.schedule_location || []).length < 2))) {
      for (const k of sOn) noteRankOwn(sRanks[k], sched.CIF_train_uid, stpHere);
    }

    const segment = sched.schedule_segment;
    if (!segment) return;

    const locations = segment.schedule_location || [];
    if (locations.length < 2) return;

    // Count Change-en-Route locations (visibility only — see FINDING above).
    let crHere = 0;
    for (const loc of locations) if (loc.location_type === 'CR') crHere++;
    if (onDay) skipped.crLocations += crHere;

    const fields = extractTrainFields(sched);

    // Check each crossing
    let traversed = false;
    const crossDirs = {};
    for (const [crossingId, crossingCfg] of Object.entries(crossingsConfig)) {
      const entries = buildCrossingEntries(fields, locations, crossingCfg, onDay ? ambiguous : null);
      if (!entries.length) continue;
      crossDirs[crossingId] = [...new Set(entries.map(e => e.direction))];
      if (sOn.length) addPlaces(locations, crossingCfg.schedule, placeSets[crossingId]);
      if (onDay) { traversed = true; mergeByStp(schedulesByUid, `${crossingId}|${fields.uid}`, entries); }
      if (onNext) mergeByStp(schedulesByUid, `${crossingId}|${dayKey(fields.uid, next)}`, earlyOf(entries, next));
    }
    if (traversed && crHere) skipped.crOnTraversing += crHere;
    const sum = sOn.length ? stepOneSummary(fields, locations, crossDirs) : null;
    for (const k of sOn) mergeSummary(sums[k], fields.uid, sum);
  });

  // Collect final results: only each train's winning version, no cancellations, no buses.
  const withdrawn = [];
  skipped.nonRail += collectWinners(schedulesByUid, stpRankByUid, results, withdrawn, nextRanks).nonRail;

  // Multi-leg groups are tallied HERE, off the surviving entries, not where they were
  // built: a uid can appear as several schedule versions and only the STP winner reaches
  // the results, so counting at build time over-reported the expansion.
  for (const [crossingId, trains] of Object.entries(results)) {
    const byUid = new Map();
    for (const t of trains) {
      const k = dayKey(t.uid, t.serviceDate);
      if (!byUid.has(k)) byUid.set(k, []);
      byUid.get(k).push(t);
    }
    for (const kept of byUid.values()) {
      if (kept.length < 2) continue;
      multiLeg.push({
        crossingId, uid: kept[0].uid, headcode: kept[0].headcode || '----',
        runsAsRequired: !!kept[0].runsAsRequired,
        legs: kept.map(e => `${e.direction} ~${e.estimatedCrossingTime}`)
      });
    }
  }

  // Sort each crossing's trains by estimated time
  for (const id of Object.keys(results)) {
    results[id].sort((a, b) => a.estimatedCrossingMins - b.estimatedCrossingMins);
    logger.logSchedule(id, results[id]);
  }

  console.log(`Schedule: parsed ${scheduleCount} schedules from ${lineCount} lines (for ${day}, and ${next} before ${minsToTimeStr(NEXT_DAY_BEFORE_MINS)})`);
  for (const [id, trains] of Object.entries(results)) {
    const types = {};
    let early = 0;
    for (const t of trains) { if (t.serviceDate) { early++; continue; } types[t.trainType] = (types[t.trainType] || 0) + 1; }
    console.log(`  ${id}: ${trains.length - early} trains (${JSON.stringify(types)}), + ${early} on ${next} before ${minsToTimeStr(NEXT_DAY_BEFORE_MINS)}`);
  }

  // Buses and ships that crossed a crossing's timing points and were dropped (service-kind.js).
  if (skipped.nonRail) console.log(`Schedule: dropped ${skipped.nonRail} bus/ship service(s) — not trains, never a closure`);

  // Timetabled traversals outranked by a cancellation or a replacement that does not cross.
  if (withdrawn.length) {
    console.log(
      `Schedule: withdrew ${withdrawn.length} traversal(s) — cancelled, or replaced by a ` +
      `version that does not cross — ${describeWithdrawn(withdrawn)}`
    );
  }

  // Visibility for the deliberately-unapplied CR/TI/TA records (see FINDING).
  console.log(
    `Schedule: skipped reference/CR records (not applied — immaterial to Portslade): ` +
    `TIPLOC insert(TI)=${skipped.tiInsert}, amend/delete(TA)=${skipped.taAmend}, ` +
    `CR-en-route locations=${skipped.crLocations} (on traversing trains=${skipped.crOnTraversing})`
  );

  // One line per parse. `bracket` counts side-changes that ARE the configured
  // interpolation pair, i.e. the ones that plausibly cross; a schedule with 0 of those is
  // almost certainly on another route and would be a phantom if it were ever re-added.
  if (ambiguous.length) {
    const detail = ambiguous.map(a => {
      const b = a.transitions.filter(t => t.bracketPair).length;
      return `${a.headcode}(${a.transitions.length} transition(s), ${b} bracket-pair` +
             `${a.runsAsRequired ? ', Q' : ''})`;
    }).join(', ');
    console.log(
      `Schedule: dropped ${ambiguous.length} ambiguous multi-traversal/reversing ` +
      `schedule(s) — ${detail}. Register #1: these are the ones NOT over our road — every ` +
      `side-change would have to be the bracket pair to be kept (see the expansion line). ` +
      `Revisit only if TD sights one of these headcodes.`
    );
  }
  if (multiLeg.length) {
    const detail = multiLeg
      .map(m => `${m.headcode} [${m.legs.join(', ')}]${m.runsAsRequired ? ' Q' : ''}`)
      .join(', ');
    console.log(
      `Schedule: expanded ${multiLeg.length} out-and-back schedule(s) into ` +
      `${multiLeg.reduce((n, m) => n + m.legs.length, 0)} traversals — ${detail}`
    );
  }
  lastParseStats = {
    ...skipped, lineCount, scheduleCount,
    ambiguousDropped: ambiguous.length, ambiguous,
    multiLegKept: multiLeg.length, multiLeg,
    withdrawnCount: withdrawn.length, withdrawn
  };
  Object.defineProperty(results, STP_RANKS, { value: stpRankByUid });
  // The next day's ranks kept with the result (an overlay reads them): only for its early trains, and cancellations.
  const early = new Set(); for (const list of Object.values(results)) for (const t of list) if (t.serviceDate) early.add(t.uid);
  for (const [uid, r] of nextRanks) if (r !== STP_PRIORITY.C && !early.has(uid)) nextRanks.delete(uid);
  Object.defineProperty(results, NEXT_RANKS, { value: nextRanks });
  Object.defineProperty(results, PARSE_DAY, { value: day });
  // Now the areas are known: keep only the summaries that bear on some crossing (crossing it, or visiting its area).
  const anyPlace = new Set(); for (const P of Object.values(placeSets)) for (const i of P) anyPlace.add(i);
  // A version dropped here that outranks a timetabled one (an overlay, a new train) keeps its rank, so a lower one laid
  // over later can't stand in for it (1P19, 22 Nov: its permanent path reaches Havant, that day's overlay ends at
  // Petersfield).
  sums.forEach((m, k) => {
    for (const [uid, sm] of m) if (!sm.cross && !visitsAny(sm, anyPlace)) { m.delete(uid); if (sm.stp !== 'P') noteRank(sRanks[k], uid, sm.stp); }
  });
  // The ranks kept: a version's with no summary (a cancellation, an overlay outside every area), and any that outranks
  // a summary; not one a kept summary already carries.
  sDays.forEach((d, k) => {
    for (const [uid, r] of sRanks[k]) if (sums[k].has(uid) && r <= stpRank(sums[k].get(uid).stp)) sRanks[k].delete(uid);
  });
  Object.defineProperty(results, DAY_RECORDS, { value: { days: sDays, sums, ranks: sRanks, placeSets } });
  return results;
}

// Counts from the most recent parseScheduleFile run (TI/TA/CR skip tallies +
// line/schedule counts). Exposed for diagnostics and tests.
let lastParseStats = null;
function getLastParseStats() {
  return lastParseStats;
}

// Apply a daily UPDATE extract on top of an already-parsed full schedule,
// WITHOUT a full re-download — so a same-day STP=C cancellation can suppress a
// train within the hour instead of waiting for the next 04:00 full reparse.
//
// Start from the full-parse result (`baseByCrossing`) and overlay the update's
// transactions, preserving STP priority (C > N > O > P) by the same rule as the
// full parse (noteRank / collectWinners — the version that runs is decided per train,
// before any crossing):
//   - STP=C cancellation → remove the uid from predictions at every crossing.
//       CIF cancellations carry no schedule_location, so this works by uid.
//   - N/O/P overlay that traverses → add or replace under STP priority,
//       extending same-day coverage (a new short-term path appears within the hour).
//   - N/O overlay that does NOT traverse a crossing → withdraws that train there,
//       when it outranks the version the base predicted.
//   - Delete transaction → counted and logged, but the train is NOT removed.
//       A bare Delete withdraws a specific prior schedule version; dropping a
//       train on it risks a false negative (a missed closure). Full schedule-
//       version tracking is out of scope, so the conservative choice favours
//       false positives, per the catch-every-closure priority.
//
// The base is never mutated and a fresh result is returned, so re-applying the
// (latest) update each hour is idempotent from a clean baseline.
async function applyUpdateExtract(updateFilePath, crossingsConfig, baseByCrossing) {
  const ov = overlayOn(crossingsConfig, baseByCrossing);
  await streamScheduleRecords(updateFilePath, sched => ov.add(sched));
  return ov.finish();
}

// The same overlay from records already in memory (JsonScheduleV1 shape): short-notice timetables (VSTP, src/vstp.js;
// Yapton ticket 26, part 2), laid over the day's CIF by the same STP rules. opts.vstp marks the entries they make
// (`vstp: true`) and keeps the summary lines out of the journal (the caller logs one); opts.label names them.
function applyScheduleRecords(records, crossingsConfig, baseByCrossing, opts = {}) {
  const ov = overlayOn(crossingsConfig, baseByCrossing, opts);
  for (const sched of records || []) ov.add(sched);
  return ov.finish();
}

// The overlay itself: add(record) for each record, then finish() -> { trains, stats }. The result carries the ranks it
// decided by (STP_RANKS), so another overlay can be laid over it (VSTP over the update over the full).
function overlayOn(crossingsConfig, baseByCrossing, opts = {}) {
  const stats = {
    records: 0, cancelled: 0, overlays: 0, deletes: 0, deleteUids: [], cancelledIds: [],
    replaced: 0, replacedIds: []
  };
  const crossingIds = Object.keys(crossingsConfig);
  const label = opts.label || (opts.vstp ? 'VSTP' : 'CIF update');

  // Rebuild the uid-keyed map from the base predictions (these are already only
  // each train's winning version). Clone so the caller's base array is never mutated.
  // Grouped by uid, because a uid can carry more than one traversal (an out-and-back
  // working — see analyseRoute). The base array is already in time order, so each group
  // keeps its legs in order too.
  const schedulesByUid = new Map();
  // Start from the full parse's winners (STP_RANKS), so a lower-ranked update record cannot
  // bring back a train the base withdrew. A base without them (a hand-built one) falls back
  // to the ranks of the entries it holds.
  const rankByUid = new Map((baseByCrossing && baseByCrossing[STP_RANKS]) || []);
  const nextRanks = new Map((baseByCrossing && baseByCrossing[NEXT_RANKS]) || []);
  // Each service day apart (part 1 of ticket 26: the next day's early entries carry their serviceDate).
  for (const [crossingId, trains] of Object.entries(baseByCrossing || {})) {
    for (const t of trains) {
      if (!t || !t.uid) continue;
      const key = `${crossingId}|${dayKey(t.uid, t.serviceDate)}`;
      if (!schedulesByUid.has(key)) schedulesByUid.set(key, []);
      schedulesByUid.get(key).push({ ...t });
      noteRank(t.serviceDate ? nextRanks : rankByUid, t.uid, t.stp || 'P');
    }
  }
  // The day the records are judged for: today (the update extract, as before), or the base's own day (opts.day: VSTP,
  // laid over the day's timetable at any hour, after midnight too, judged for the day that timetable is for).
  const day = opts.day || londonDateStamp(), next = nextDayOf(day);
  // The step 1 summaries, carried over and laid over the same way (part 3). The base's places stay: they are the day's.
  const dr0 = baseByCrossing && baseByCrossing[DAY_RECORDS];
  const dr = dr0 ? { days: dr0.days, sums: dr0.sums.map(m => new Map(m)), ranks: dr0.ranks.map(m => new Map(m)), placeSets: dr0.placeSets } : null;

  function add(sched) {
    if (!sched || !sched.CIF_train_uid) return;
    stats.records++;
    const uid = sched.CIF_train_uid;
    const tt = sched.transaction_type || 'Create';
    const stp = sched.CIF_stp_indicator || 'P';

    // Only records effective today (or on the next day, for its early entries) affect the predictions.
    const onDay = isActiveOn(sched, day), onNext = isActiveOn(sched, next);
    const sOn = [];
    if (dr && tt !== 'Delete') for (let k = 0; k < dr.days.length; k++) if (isActiveOn(sched, dr.days[k])) sOn.push(k);
    if (!onDay && !onNext && !sOn.length) return;

    if (tt === 'Delete') {
      stats.deletes++;
      if (stats.deleteUids.length < 50) stats.deleteUids.push(uid);
      return; // conservative: never remove a train on a bare Delete
    }

    // Every active record competes for "the version that runs", whatever its route, on each day it runs.
    // A cancellation has nothing more to contribute: collectWinners does the removal.
    if (onDay) noteRank(rankByUid, uid, stp);
    if (onNext) noteRank(nextRanks, uid, stp);
    const segment0 = sched.schedule_segment, n0 = ((segment0 && segment0.schedule_location) || []).length;
    if (stp === 'C' || n0 < 2) for (const k of sOn) noteRankOwn(dr.ranks[k], uid, stp);
    if (stp === 'C') return;

    // N/O/P overlay carrying locations → add or replace under STP priority.
    const segment = sched.schedule_segment;
    const locations = (segment && segment.schedule_location) || [];
    if (locations.length < 2) return;
    const fields = extractTrainFields(sched);
    let didOverlay = false;
    const crossDirs = {};
    for (const crossingId of crossingIds) {
      const entries = buildCrossingEntries(fields, locations, crossingsConfig[crossingId]);
      if (!entries.length) continue;
      crossDirs[crossingId] = [...new Set(entries.map(e => e.direction))];
      if (opts.vstp) for (const e of entries) e.vstp = true;
      if (onDay) { mergeByStp(schedulesByUid, `${crossingId}|${uid}`, entries); didOverlay = true; }
      const early = onNext ? earlyOf(entries, next) : [];
      if (early.length) { mergeByStp(schedulesByUid, `${crossingId}|${dayKey(uid, next)}`, early); didOverlay = true; }
    }
    if (didOverlay) stats.overlays++;
    // Every version (not only those visiting an area): a higher-ranked one that goes elsewhere must replace one that visits.
    if (sOn.length) { const sum = stepOneSummary(fields, locations, crossDirs); for (const k of sOn) mergeSummary(dr.sums[k], uid, sum); }
  }

  function finish() {
    // Rebuild per-crossing results by the full parse's rule, sorted by time.
    const results = {};
    for (const id of crossingIds) results[id] = [];
    const withdrawn = [];
    collectWinners(schedulesByUid, rankByUid, results, withdrawn, nextRanks);
    for (const id of crossingIds) {
      results[id].sort((a, b) => a.estimatedCrossingMins - b.estimatedCrossingMins);
    }

    // Report only what the BASE predicted and the update took away. A lower-ranked update record
    // that lost to the base's winner was never shown, so dropping it again withdraws nothing.
    // `cancelled` / `replaced` count trains (uids); the *Ids lists have one item per traversal.
    const inBase = new Set();
    for (const [crossingId, trains] of Object.entries(baseByCrossing || {})) {
      for (const t of trains) if (t && t.uid) inBase.add(`${crossingId}|${dayKey(t.uid, t.serviceDate)}`);
    }
    withdrawn.splice(0, withdrawn.length, ...withdrawn.filter(w => inBase.has(`${w.crossingId}|${dayKey(w.uid, w.serviceDate)}`)));
    const cancelledUids = new Set(), replacedUids = new Set();
    for (const w of withdrawn) {
      const item = { uid: w.uid, crossingId: w.crossingId, headcode: w.headcode, estimatedCrossingTime: w.estimatedCrossingTime };
      if (w.by === 'cancelled') { stats.cancelledIds.push(item); cancelledUids.add(w.uid); }
      else { stats.replacedIds.push(item); replacedUids.add(w.uid); }
    }
    stats.cancelled = cancelledUids.size;
    stats.replaced = replacedUids.size;
    stats.withdrawnText = withdrawn.length ? describeWithdrawn(withdrawn) : '';

    // Passive confirmation: one greppable line whenever the update withdraws a train,
    // naming them so the live behaviour can be eyeballed in the logs.
    if (!opts.vstp) {
      if (withdrawn.length) {
        console.log(`${label}: withdrew ${withdrawn.length} traversal(s) from update extract — ${stats.withdrawnText}`);
      }
      console.log(`${label} applied: ${stats.cancelled} cancellation(s), ${stats.replaced} replaced by a non-crossing version, ${stats.overlays} overlay(s), ${stats.deletes} delete(s) over ${stats.records} update record(s)`);
    }
    Object.defineProperty(results, STP_RANKS, { value: rankByUid });
    Object.defineProperty(results, NEXT_RANKS, { value: nextRanks });
    Object.defineProperty(results, PARSE_DAY, { value: day });
    if (dr) Object.defineProperty(results, DAY_RECORDS, { value: dr });
    return { trains: results, stats };
  }

  return { add, finish };
}

module.exports = {
  parseScheduleFile, applyUpdateExtract, applyScheduleRecords, getLastParseStats,
  cifTimeToMins, minsToTimeStr,
  analyseRoute, estimateCrossingTime, STP_RANKS, PARSE_DAY, DAY_RECORDS, stationFor, timetableFacts, isActiveOn, NEXT_DAY_BEFORE_MINS,
  timetableDays, STEP1_PLACE_MINS
};
