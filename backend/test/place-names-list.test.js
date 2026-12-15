'use strict';
// tools/place-names-list.js: which trains belong to a crossing, and which of their start/end places go to Rich to
// review. Real definitions (Yapton, Portslade) and real CORPUS rows; the full run on the weekly timetable of 10 Dec gave
// the same 61 places as the hand count of 14 Dec (28 stations, 3 station entries, 15 Rich's names, 15 to review).
const { sidesOf, passes, placeRows } = require('../tools/place-names-list');
const { buildPlaceNames } = require('../src/place-names');
const stations = require('../config/station-names.json').names;

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
console.log('a train belongs to a crossing when its route has a timing point on each side');
const yap = sidesOf(require('../config/crossings/yapton.json'));
const pld = sidesOf(require('../config/crossings/portslade.json'));
check('Yapton: Barnham -> Ford passes', passes(['BOGNORR', 'BRHM', 'FORD', 'ARUNDEL'], yap), true);
check('Yapton: Bognor -> Barnham only does not', passes(['BOGNORR', 'BRHM'], yap), false);
check('Portslade: Southampton -> Brighton passes', passes(['SOTON', 'WORTHNG', 'SHRHMBS', 'HOVE', 'BRGHTN'], pld), true);
check('Portslade: Littlehampton -> Southampton (one side only) does not', passes(['LTLHMPT', 'FORD', 'SOTON'], pld), false);
let threw = ''; try { sidesOf({ schedule: { tiplocsBefore: { up: ['A'] } } }); } catch (e) { threw = e.message; }
check('a definition without two side lists is refused', /two direction lists/.test(threw), true);

console.log('what goes to review');
const rows = [
  { TIPLOC: 'BRHM', '3ALPHA': 'BAA', STANOX: '86451', NLC: 525200, NLCDESC: 'BARNHAM' },
  { TIPLOC: 'BRHMUS', '3ALPHA': ' ', STANOX: '86450', NLC: 525213, NLCDESC: 'BARNHAM UP SIDINGS' },
  { TIPLOC: 'BRHM122', '3ALPHA': ' ', STANOX: '86451', NLC: 525206, NLCDESC: 'BARNHAM SIGNAL BH122' },
  { TIPLOC: 'VICTRIA', '3ALPHA': 'VIC', STANOX: '87201', NLC: 542600, NLCDESC: 'VICTORIA LONDON' },
  { TIPLOC: 'VICTRIC', '3ALPHA': ' ', STANOX: '87201', NLC: 542603, NLCDESC: 'VICTORIA (C) (TPS INDIC. ONLY)' },
  { TIPLOC: 'MERHFHH', '3ALPHA': ' ', STANOX: '82249', NLC: 329402, NLCDESC: 'MEREHEAD QUARRY (FHH)' }
];
const cfg = { words: {}, drop: ['TPS'], names: { BRHM122: 'Barnham' }, kept: ['MERHFHH'] };
const built = buildPlaceNames(rows, stations, cfg);
const ends = new Map([['BRHM', 5], ['BRHMUS', 3], ['BRHM122', 1], ['VICTRIC', 9], ['MERHFHH', 2], ['NOSUCH', 1]]
  .map(([t, n]) => [t, { n, crossings: new Set(['yapton']) }]));
const out = placeRows(ends, rows, built, { ...cfg, stations });
const row = t => { const x = out.find(r => r.tip === t); return [x.how, x.name, x.near]; };
check('most-used first', out.map(r => r.tip), ['VICTRIC', 'BRHM', 'BRHMUS', 'MERHFHH', 'BRHM122', 'NOSUCH']);
check('a station', row('BRHM'), ['station', 'Barnham', 'Barnham']);
check('a station\'s other entry', row('VICTRIC'), ['same-location', 'London Victoria', 'London Victoria']);
check('never reviewed: to review, with the station of its location family as a hint', row('BRHMUS'), ['tidied', 'Barnham Up Sidings', 'Barnham']);
check('Rich\'s name', row('BRHM122'), ['approved', 'Barnham', 'Barnham']);
check('kept as it reads: not reviewed again', row('MERHFHH'), ['kept', 'Merehead Quarry', '']);
check('a code CORPUS lacks: to review, shown as its code', row('NOSUCH'), ['unknown', 'NOSUCH', '']);
console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nAll ${pass} checks passed.`);
process.exit(fail ? 1 : 0);
