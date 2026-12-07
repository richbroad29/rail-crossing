'use strict';
// Yapton ticket 26, part 5: berth timings for trains with no timetable entry are worked out like any other train's.
//
// Until now a no-timetable ("none") type's barrier-down timings left out every berth before the last junction (the
// logic tool greyed them: the engine only timed such trains from the junction on, ticket 06's first answer). Parts
// 3-4 time them from every berth outside the junction where their own past runs or their type's share say they cross,
// so those berths need timings like any other. Real case: eastbound (up) Yapton, last junction BH72, every barrier-down
// group's trigger BH76 BEFORE it, so the definition written on 7 Dec (t2829) gave the eastbound no-timetable groups A,
// A2 and B no berth timings at all; a train timed by its past runs (3S93 at BH80/BH78, 24 Nov) fell back to the
// routes' typical times.
//
// Data: the logic tool's real data file (t2829 build, 23 Jun-24 Nov) cut to the eastbound closures whose closing train
// had no timetable entry, last 60 days (t26/p5/mkfix.js); group A's saved settings (settings v135: BH76, offset 114 s,
// lead 112 s), measured on the whole type.
// usage: node test/unlinked-timings.test.js
const fs = require('fs');
const path = require('path');
const { timingsFor } = require('../tools/write-logic');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}

const D = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'berth-first', 'logic-data-up-none-2026-11.json'), 'utf8'));
const ti = D.types.indexOf('none');
const groupA = { close: { berth: 'BM:BH76', offset: 114 }, lead: 112, locked: { close: true, lead: true } };
const none = timingsFor(D, { di: 0, ti, mode: 'close', inGroup: null, skip: new Set(), set: groupA });

console.log('Eastbound no-timetable trains to BH76 (before the last junction BH72)');
const before = ['BM:BH82', 'BM:BH80', 'BM:BH78'];
check('timed from the berths before BH76 the app can time them in: BH82, BH80, BH78 [seconds to BH76, usual stay]',
  before.map(b => none.berths[b] || null), [[219, 80], [137, 71], [64, 64]]);
check('...and from every other berth these trains reached BH76 from (21, out to H394 at 1046 s), as for any other type',
  [Object.keys(none.berths).length, none.berths['BM:H394']], [21, [1046, 46]]);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
