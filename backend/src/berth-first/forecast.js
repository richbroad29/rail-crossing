'use strict';
// When a FORECAST train (one the berths have not seen) will bring the barrier down and cross (Yapton ticket 25, part 4;
// map standing decisions of 2 Dec; agreed by Rich 6 Dec). Berth-first: used only before the signalling sees a train.
//
//  - The live board: Darwin's departure from the last station it calls at before the crossing (its actual once it has
//    left, else its latest forecast) + its group's board step from that station (timings.board: seconds from leaving it
//    to the group's trigger) + the group's offset = barrier down; + the group's lead = crossing. A forecast departure
//    whose time has passed, with no actual, moves on with the clock (Rich, 6 Dec: keep each train's last forecast, no
//    maximum age, moved on with the clock), and a barrier-down time is never shown in the past: both are minimums.
//  - No board (Darwin has nothing on the train, its group has no step from that station, or the feed has nothing yet):
//    the booked time at the timing point before the crossing + the group's measured share (timings.crossing) of the
//    booked run to the timing point after = crossing; - the group's lead = barrier down. Where the train's timing points
//    are not the ones the share was measured between, the parser's booked crossing estimate stands for the crossing.
//
// The last call and the timing points either side are the logic tool's own (tools/logic-data.js timetablePoints): the
// last booked stop at or before the booked crossing time; the last timed location before it, the first after (each
// location's time its pass, else departure, else arrival). The schedule parser gives them to a crossing with groups
// (entry.tt.lastCall / before / after, minutes on the entry's day).

const { minsToMs } = require('./groups');
const { londonDateStamp, shiftDateStamp } = require('../time-utils');

const DAY_MS = 864e5;

// A Darwin time "HH:MM" (London wall clock, no date) as the moment nearest refMs by Darwin's own rule (Push Port spec
// 3.3.1): within 6 h before to 18 h after the reference. null if it isn't a time.
function darwinTimeMs(hhmm, refMs) {
  if (typeof hhmm !== 'string' || !/^\d{2}:\d{2}/.test(hhmm) || !Number.isFinite(refMs)) return null;
  const mins = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  let ms = minsToMs(mins, londonDateStamp(new Date(refMs)));
  if (ms == null) return null;
  if (ms - refMs < -6 * 3600e3) ms = minsToMs(mins, shiftDateStamp(londonDateStamp(new Date(refMs)), 1));
  else if (ms - refMs >= 18 * 3600e3) ms = minsToMs(mins, shiftDateStamp(londonDateStamp(new Date(refMs)), -1));
  return ms;
}

/**
 * @param entry  the timetable entry (schedule-parser shape: uid, serviceDate, estimatedCrossingMins, tt with lastCall,
 *               before, after: { tiploc, mins })
 * @param group  its barrier-down group (berth-first/groups.js forecastGroupOf): close { offsetSecs, leadSecs }, timings
 *               { board: Map TIPLOC -> seconds, crossing: { share, before, after } }
 * @param row    Darwin's board row for it at its last call (darwin-table.js answer row), or null
 * @param nowMs
 * @returns { from: 'board' | 'timetable', closeMs, crossMs (as shown), rawCrossMs (unmoved: when it should appear),
 *            min (a minimum: a passed departure, a time held at now, or Darwin's "delayed"), slides (it moves on with the
 *            clock: the first two; a "delayed" departure still ahead stays where it is), station, depMs,
 *            depKind ('actual' | 'forecast') } or null
 */
function forecastTimes(entry, group, row, nowMs) {
  if (!entry || !group || !group.close || !Number.isFinite(group.close.leadSecs)) return null;
  const tt = entry.tt || {}, day = entry.serviceDate, lead = group.close.leadSecs * 1000, off = (group.close.offsetSecs || 0) * 1000;
  const tm = group.timings || {};
  // the live board
  const lc = tt.lastCall, step = lc && tm.board ? tm.board.get(lc.tiploc) : undefined;
  if (row && step != null) {
    const ref = minsToMs(lc.mins, day);
    const at = row.at ? darwinTimeMs(row.at, ref) : null, et = !at && row.et ? darwinTimeMs(row.et, ref) : null;
    const dep = at != null ? at : et;
    if (dep != null) {
      const moved = at == null && dep < nowMs;
      const depShown = moved ? nowMs : dep;
      const rawClose = dep + step * 1000 + off, close = Math.max(depShown + step * 1000 + off, nowMs);
      const slides = moved || close > depShown + step * 1000 + off;
      return { from: 'board', closeMs: close, crossMs: close + lead, rawCrossMs: rawClose + lead,
        min: slides || (at == null && !!row.delayed), slides,
        station: lc.tiploc, depMs: dep, depKind: at != null ? 'actual' : 'forecast' };
    }
  }
  // the timetable, with the measured crossing point
  const x = tm.crossing, b = tt.before, a = tt.after;
  let cross = null;
  if (x && b && a && b.tiploc === x.before && a.tiploc === x.after && a.mins > b.mins) {
    const bm = minsToMs(b.mins, day), am = minsToMs(a.mins, day);
    if (bm != null && am != null) cross = Math.round(bm + x.share * (am - bm));
  }
  if (cross == null) cross = minsToMs(entry.estimatedCrossingMins, day);
  if (cross == null) return null;
  return { from: 'timetable', closeMs: cross - lead, crossMs: cross, rawCrossMs: cross, min: false, slides: false };
}

module.exports = { forecastTimes, darwinTimeMs, DAY_MS };
