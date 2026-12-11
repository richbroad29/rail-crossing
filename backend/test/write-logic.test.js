'use strict';
// tools/write-logic.js (Yapton ticket 07): barrier-up lags written to the moment the barrier STARTS rising (Rich, 4 Dec:
// the page says clear then), the tool's lag (to fully up) minus the crossing's measured rise; the tool's value kept beside it.
const { openAtRaise } = require('../tools/write-logic');
let pass = 0, fail = 0;
const check = (label, got, want) => { const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { console.log(`  PASS  ${label}`); pass++; } else { console.log(`  FAIL  ${label}\n          got:      ${g}\n          expected: ${w}`); fail++; } };
const rise = { secs: 6, p05: 5, p95: 7, n: 8829 };
check('up stopping: the tool\'s 27 s to fully up -> 21 s to the raise start, 27 kept as toolLag', openAtRaise({ berth: 'BM:AR12', lag: 27 }, rise), { berth: 'BM:AR12', lag: 21, toolLag: 27 });
check('no rise measured: written as the tool has it', openAtRaise({ berth: 'BM:BH75', lag: 24 }, null), { berth: 'BM:BH75', lag: 24 });
check('never below 0', openAtRaise({ berth: 'BM:BH75', lag: 4 }, rise), { berth: 'BM:BH75', lag: 0, toolLag: 4 });
check('no open settings: none written', openAtRaise(undefined, rise), undefined);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
