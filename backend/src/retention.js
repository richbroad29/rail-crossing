'use strict';

// How long every log is kept on the VPS — ONE policy for all of them (Rich, 2026-11-19; 120 days
// from 2026-12-01, was 90).
//
// Measured 2026-12-01 (week of 24-30 Nov, compressed, weekends included), per day: nationwide
// S-Class 44 MB, national C-Class 35, TRUST 30, timetable archive 27, everything else ~1 once the
// daily app log is gzipped too (feed-logger; 17 MB a day plain, 0.4 gzipped) — ~137 MB a day, so
// 120 days is ~16.4 GB. With the ~9 GB the system and code need, the system journal kept 120 days
// too (~1.3 GB; a server setting, see README "Logs") and the day's raw files (~2 GB by midnight),
// that is ~28.3 GB of the 45 GB disk (~62%), leaving room for more crossings.
// Anything older that should be kept goes to the Mac (~/rc-data/archive), not here.
//
// Read by: td-rotation (berth steps of every crossing area), sclass-rotation (S-Class, barrier
// events, the regional C-Class and the nationwide S-Class), feed-logger (TRUST, VSTP, national
// C-Class and the daily app log: LDB lateness, state, held, closures) and cif-archive (timetables).
const KEEP_DAYS = 120;

module.exports = { KEEP_DAYS };
