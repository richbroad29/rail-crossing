'use strict';
// The names the pages show for where a timetable train starts and ends (src/place-names.js; Rich 14 Dec 2026). Real
// CORPUS rows (13 Dec copy) and the real station list (config/station-names.json): before this, every one of these read
// in CORPUS's capitals, and Victoria's platform-side entry and London Bridge's read "VICTORIA" and "CENTRAL".
// usage: node test/place-names.test.js
const { buildPlaceNames, tidyName } = require('../src/place-names');
const stations = require('../config/station-names.json').names;
const cfg = require('../config/place-names.json');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const rows = [
  { TIPLOC: 'VICTRIA', '3ALPHA': 'VIC', STANOX: '87201', NLC: 542600, NLCDESC: 'VICTORIA LONDON' },
  { TIPLOC: 'VICTRIC', '3ALPHA': ' ', STANOX: '87201', NLC: 542603, NLCDESC: 'VICTORIA (C) (TPS INDIC. ONLY)' },
  { TIPLOC: 'LNDNBDG', '3ALPHA': 'LBG', STANOX: '87601', NLC: 514800, NLCDESC: 'LONDON BRIDGE' },
  { TIPLOC: 'LNDNBDC', '3ALPHA': ' ', STANOX: '87601', NLC: 514802, NLCDESC: 'CENTRAL' },
  { TIPLOC: 'SOTON', '3ALPHA': 'SOU', STANOX: '86520', NLC: 593200, NLCDESC: 'SOUTHAMPTON CENTRAL' },
  { TIPLOC: 'BRHM', '3ALPHA': 'BAA', STANOX: '86451', NLC: 525200, NLCDESC: 'BARNHAM' },
  { TIPLOC: 'BRHMUS', '3ALPHA': ' ', STANOX: '86450', NLC: 525213, NLCDESC: 'BARNHAM UP SIDINGS' },
  { TIPLOC: 'LTLHOSH', '3ALPHA': ' ', STANOX: '86472', NLC: 526017, NLCDESC: 'LITTLEHAMPTON  OUTSDE SHED TPS' },
  { TIPLOC: 'CRAWFHH', '3ALPHA': ' ', STANOX: '88021', NLC: 548502, NLCDESC: 'CRAWLEY F.Y.(FLHH)' },
  { TIPLOC: 'MERHFHH', '3ALPHA': ' ', STANOX: '82249', NLC: 329402, NLCDESC: 'MEREHEAD QUARRY (FHH)' },
  { TIPLOC: 'HORSHUS', '3ALPHA': ' ', STANOX: '87945', NLC: 530914, NLCDESC: 'HORSHAM  UP T.C.' },
  { TIPLOC: 'BOGNSID', '3ALPHA': ' ', STANOX: '86443', NLC: 525315, NLCDESC: 'BOGNOR REGIS  SIDINGS    (TPS)' },
  { TIPLOC: 'TATNCHS', '3ALPHA': ' ', STANOX: '87714', NLC: 538760, NLCDESC: 'TATTENHAM CORNER C.H.S.' },
  { TIPLOC: 'FENTON', '3ALPHA': 'FMA', STANOX: '43423', NLC: 700, NLCDESC: 'FENTON MANOR' },
  { TIPLOC: 'NODESC', '3ALPHA': 'ZZQ', STANOX: '', NLC: '', NLCDESC: ' ' },
  { TIPLOC: '', '3ALPHA': 'XXX', NLCDESC: 'NOTHING' }
];
// The tidying rules on their own (Rich's approved names are checked below, separately).
const { map, how, skipped } = buildPlaceNames(rows, stations, { ...cfg, names: {} });
const name = t => [map.get(t), how.get(t)];

console.log('stations: National Rail\'s names, from the station list');
check('SOTON', name('SOTON'), ['Southampton Central', 'station']);
check('VICTRIA', name('VICTRIA'), ['London Victoria', 'station']);
check('BRHM', name('BRHM'), ['Barnham', 'station']);
console.log('a station\'s other entries: same signalling location and location family');
check('VICTRIC ("VICTORIA (C)", 75 Yapton train ends on Mon 7 Dec)', name('VICTRIC'), ['London Victoria', 'same-location']);
check('LNDNBDC ("CENTRAL")', name('LNDNBDC'), ['London Bridge', 'same-location']);
check('sidings at Barnham have a location of their own: not called "Barnham"', name('BRHMUS'), ['Barnham Up Sidings', 'tidied']);
console.log('everything else: tidied');
check('LTLHOSH: OUTSDE written out, the TPS marker dropped', name('LTLHOSH'), ['Littlehampton Outside Shed', 'tidied']);
check('CRAWFHH: bracket marker dropped, F.Y. written out', name('CRAWFHH'), ['Crawley Freight Yard', 'tidied']);
check('MERHFHH', name('MERHFHH'), ['Merehead Quarry', 'tidied']);
check('BOGNSID: spaces and (TPS) tidied', name('BOGNSID'), ['Bognor Regis Sidings', 'tidied']);
check('TATNCHS: C.H.S. written out', name('TATNCHS'), ['Tattenham Corner Carriage Holding Sidings', 'tidied']);
check('HORSHUS: an abbreviation nobody has written out stays in capitals (shown to Rich, not guessed)', name('HORSHUS'), ['Horsham Up T.C.', 'tidied']);
check('FENTON: a closed station not in the list; its NLC 700 = 000700 (no false family match)', name('FENTON'), ['Fenton Manor', 'tidied']);
check('no description: the 3-letter code, as before', name('NODESC'), ['ZZQ', 'tidied']);
check('a row with no TIPLOC is skipped', skipped, 1);
console.log('Rich\'s approved name comes first');
const appr = buildPlaceNames(rows, stations, { ...cfg, names: { HORSHUS: 'Horsham sidings', VICTRIC: 'London Victoria (Central)' } });
check('approved names win', [appr.map.get('HORSHUS'), appr.how.get('HORSHUS'), appr.map.get('VICTRIC')], ['Horsham sidings', 'approved', 'London Victoria (Central)']);
console.log('the names Rich approved on 14 Dec (config/place-names.json)');
const shipped = buildPlaceNames(rows, stations, cfg);
check('HORSHUS', [shipped.map.get('HORSHUS'), shipped.how.get('HORSHUS')], ['Horsham', 'approved']);
check('LTLHOSH', shipped.map.get('LTLHOSH'), 'Littlehampton Depot');
check('TATNCHS', shipped.map.get('TATNCHS'), 'Tattenham Corner Sidings');
check('names he did not change keep the rules: BOGNSID, VICTRIC', [shipped.map.get('BOGNSID'), shipped.map.get('VICTRIC')], ['Bognor Regis Sidings', 'London Victoria']);
console.log('tidyName');
check('small words lower inside a name', tidyName('ISLE OF GRAIN'), 'Isle of Grain');
check('hyphens and apostrophes', tidyName("STRATFORD-UPON-AVON KING'S"), "Stratford-upon-Avon King's");
check('& kept', tidyName('PORTSMOUTH & SOUTHSEA'), 'Portsmouth & Southsea');
console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nAll ${pass} checks passed.`);
process.exit(fail ? 1 : 0);
