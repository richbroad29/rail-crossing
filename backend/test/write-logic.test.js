'use strict';
// tools/write-logic.js: the settings from the logic tool, as the crossing's definition has them.
//
// 1. (Yapton ticket 07) barrier-up lags written to the moment the barrier STARTS rising (Rich, 4 Dec:
// the page says clear then), the tool's lag (to fully up) minus the crossing's measured rise; the tool's value kept beside it.
const fs = require('fs');
const path = require('path');
const { openAtRaise, timingsFor } = require('../tools/write-logic');
const { check, done } = require('./check');
const rise = { secs: 6, p05: 5, p95: 7, n: 8829 };
check('up stopping: the tool\'s 27 s to fully up -> 21 s to the raise start, 27 kept as toolLag', openAtRaise({ berth: 'BM:AR12', lag: 27 }, rise), { berth: 'BM:AR12', lag: 21, toolLag: 27 });
check('no rise measured: written as the tool has it', openAtRaise({ berth: 'BM:BH75', lag: 24 }, null), { berth: 'BM:BH75', lag: 24 });
check('never below 0', openAtRaise({ berth: 'BM:BH75', lag: 4 }, rise), { berth: 'BM:BH75', lag: 0, toolLag: 4 });
check('no open settings: none written', openAtRaise(undefined, rise), undefined);

// 2. (Yapton ticket 26) Trains with no timetable entry ("none") get berth timings like any other train's, from every berth
// where they are timed, not only from the last junction on. Eastbound at Yapton that junction is BH72 and every
// barrier-down group's trigger is BH76 BEFORE it, so the definition once gave the eastbound groups no berth timings at all.
// Data: the logic tool's real data file (23 Jun-24 Nov 2026) cut to the eastbound closures whose closing train had no
// timetable entry, last 60 days; group A's saved settings (BH76, offset 114 s, lead 112 s), measured on the whole type.
const D = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'berth-first', 'logic-data-up-none-2026-11.json'), 'utf8'));
const none = timingsFor(D, { di: 0, ti: D.types.indexOf('none'), mode: 'close', inGroup: null, skip: new Set(),
  set: { close: { berth: 'BM:BH76', offset: 114 }, lead: 112, locked: { close: true, lead: true } } });
check('eastbound, no timetable entry: timed from the berths before BH76 the app can time them in: BH82, BH80, BH78 [seconds to BH76, usual stay]',
  ['BM:BH82', 'BM:BH80', 'BM:BH78'].map(b => none.berths[b] || null), [[219, 80], [137, 71], [64, 64]]);
check('...and from every other berth these trains reached BH76 from (21, out to H394 at 1046 s), as for any other type',
  [Object.keys(none.berths).length, none.berths['BM:H394']], [21, [1046, 46]]);
done();
