'use strict';
// The pass/fail counter every test file shares. End each file with done(): a file with a failed check, or one that stops
// before reaching done(), exits 1.
const { inspect } = require('util');

let pass = 0, fail = 0, finished = false;
const show = v => inspect(v, { depth: null, breakLength: Infinity, maxArrayLength: null, maxStringLength: null });
// The same value, or two lists/objects that read the same as JSON.
const isObject = v => v !== null && typeof v === 'object';
const same = (a, b) => a === b || (isObject(a) && isObject(b) && JSON.stringify(a) === JSON.stringify(b));

function check(label, actual, expected) {
  if (same(actual, expected)) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${show(actual)}\n          expected: ${show(expected)}`); fail++; }
}
function checkTruthy(label, actual) {
  if (actual) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label} (got: ${show(actual)})`); fail++; }
}
function done() {
  finished = true;
  process.exitCode = fail ? 1 : 0;
  process.stdout.write(`\n${pass} passed, ${fail} failed\n`, () => process.exit());
}
process.on('exit', code => {
  if (finished || code) return;
  console.log(`\nSTOPPED before done(): ${pass} passed, ${fail} failed`);
  process.exitCode = 1;
});

module.exports = { check, checkTruthy, done, failed: () => fail };
