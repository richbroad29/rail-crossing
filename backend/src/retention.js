'use strict';

// How long every log is kept on the VPS — ONE policy for all of them (Rich: 45 days, 2026-12-30; 120
// from 2026-12-01, 90 before that).
//
// 45 is what the continuous improvement work needs to hand (Rich), and what the unlinked trains'
// records need: the last 30 days, else every day held (berth-first/unlinked.js; measured 2026-12-30, 45
// days against 66 at the three live crossings: none of 23,449 decisions changed). ~230 MB a weekday
// compressed (Darwin ~100, nationwide S-Class ~40, national C-Class ~34, TRUST ~29, timetables ~27), so
// ~10 GB of the 45 GB disk.
// Anything older that should be kept goes to the Mac (~/rc-data/archive, ~/rc-data/pack), not here:
// copy BEFORE lowering this number, because the next night's rotation deletes what is older.
//
// Read by: td-rotation (berth steps of every crossing area), sclass-rotation (S-Class, barrier
// events, the regional C-Class and the nationwide S-Class), feed-logger (TRUST, VSTP, national
// C-Class and the daily app log: LDB lateness, state, held, closures) and cif-archive (timetables).
const KEEP_DAYS = 45;

module.exports = { KEEP_DAYS };
