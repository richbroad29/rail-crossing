'use strict';
// What each crossing's berth-first engines are given as their timetable (Yapton ticket 26): the CIF's entries (the day's
// full parse, with any newer update over it, and the next day's early trains: part 1) with the short-notice timetables
// (VSTP: part 2) laid over them by the same STP rules, every entry dated with the day it counts from, and the step 1
// facts (part 3). One implementation for the server (index.js), the run-history seed tool (tools/seed-runs.js) and the
// replays, so they cannot drift apart. The classic engine is given the CIF's entries alone (engines.js).

const { applyScheduleRecords, PARSE_DAY, timetableDays } = require('./schedule-parser');
const { londonDateStamp } = require('./time-utils');

/**
 * @param cif               a parse result (schedule-parser parseScheduleFile / applyUpdateExtract .trains)
 * @param vstpRecords       the VSTP schedules in force (vstp.js VstpStore.list()), or []
 * @param crossingsConfig   the crossings' definitions
 * @returns { day, byCrossing: { [id]: { trains, days } }, vstpEntries, withdrawn, error }
 */
function berthFirstTimetables(cif, vstpRecords, crossingsConfig) {
  const day = cif[PARSE_DAY] || londonDateStamp();
  let over = cif, vstpEntries = 0, withdrawn = '', error = null;
  if (vstpRecords && vstpRecords.length) {
    try {
      const r = applyScheduleRecords(vstpRecords, crossingsConfig, cif, { vstp: true, day });
      over = r.trains;
      vstpEntries = Object.values(over).reduce((k, list) => k + list.filter(t => t.vstp).length, 0);
      withdrawn = r.stats.withdrawnText || '';
    } catch (e) { error = `VSTP overlay failed (the CIF alone this time): ${e.message}`; over = cif; }
  }
  let days = {};
  try { days = timetableDays(over); } catch (e) { error = `${error ? error + '; ' : ''}step 1 facts failed (unlinked trains not taken off): ${e.message}`; }
  const byCrossing = {};
  for (const id of Object.keys(cif)) {
    byCrossing[id] = { trains: (over[id] || []).map(t => (t && !t.serviceDate ? { ...t, serviceDate: day } : t)), days: days[id] || null };
  }
  return { day, byCrossing, vstpEntries, withdrawn, error };
}

module.exports = { berthFirstTimetables };
