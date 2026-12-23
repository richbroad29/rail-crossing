'use strict';
// src/groups/facts.js — the one definition of train types, facts and matching for the logic tool and the app (ticket 11).
//   A. Keys and types: a value becomes a key as the tool keys it; trains are typed as the tool's data builder types them.
//   B. Matching: the first group whose every condition holds; else, ignoring unknown values, the matching group with the
//      most trains; else the type's largest (Rich, 3 Dec). On record every value is known.
//   C. Live readings: each fact a FACT once its event has happened, an ESTIMATE before, unknown when it can't be estimated.
//   D. A kept split compiled once: unknown facts, positional ids and bad bins are problems.
// usage: node test/groups-facts.test.js
const F = require('../src/groups/facts');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}

console.log('A. Keys and types');
check('no value is "none"; a number is cut at the bins', [F.keyFor(null, [10]), F.keyFor(5, [10, 20]), F.keyFor(10, [10, 20]), F.keyFor(25, [10, 20]), F.keyFor('3', null)], ['none', 'b0', 'b1', 'b2', '3']);
check('types: test by headcode first; unlinked by headcode; linked by category and the station stop',
  [F.typeOf('1Q23', true, 'OO', true), F.typeOf('5G10', false), F.typeOf('6M20', false), F.typeOf('1N10', false), F.typeOf('1N10', true, 'OO', true), F.typeOf('1N10', true, 'OO', false), F.typeOf('5N10', true, 'EE', true), F.typeOf('1N10', true, 'BR', true)],
  ['test', 'ecs', 'freight', 'none', 'stopping', 'passing', 'ecs', 'none']);
check('every fact the tool offers has a live reader', F.BASE_FACTS.filter(f => typeof f.live !== 'function').map(f => f.id), []);
check('passes:<berth id> and calls:<TIPLOC> are facts; positions in one data file are not',
  [!!F.factById('passes:BM:BH76'), !!F.factById('calls:BRHM'), F.factById('passes:3'), F.factById('calls:12'), F.factById('nonsense')], [true, true, null, null, null]);

console.log('B. Matching');
const split = (groups, trains) => F.compileSplit({ kind: 'rules', atBerth: 'BM:BH76', groups: Object.keys(groups), conds: groups }, trains);
const cs = split({
  A: [{ fact: 'passes:BM:BH76', keys: ['1', 'none'] }, { fact: 'service', keys: ['1N'] }],
  B: [{ fact: 'passes:BM:BH76', keys: ['1', 'none'] }, { fact: 'service', keys: ['1S'] }],
  C: [{ fact: 'passes:BM:BH76', keys: ['0'] }]
}, { A: 50, B: 900, C: 20 });
const reader = vals => c => ({ key: vals[c.id] === undefined ? 'none' : vals[c.id], known: vals[c.id] !== undefined });
check('first group whose every condition holds', F.matchGroup(cs, reader({ 'passes:BM:BH76': '1', service: '1S' })), { group: 'B', how: 'match' });
check('a known value no group holds: the type\'s largest group', F.matchGroup(cs, reader({ 'passes:BM:BH76': '1', service: '2H' })), { group: 'B', how: 'largest' });
check('a value not known yet: the most trains among the groups whose KNOWN conditions hold (C, not the larger B)', F.matchGroup(cs, reader({ 'passes:BM:BH76': '0' })), { group: 'C', how: 'match' });
check('...(passes known 1, service unknown: A or B, B has more trains)', F.matchGroup(cs, c => (c.id === 'service' ? { key: 'none', known: false } : { key: '1', known: true })), { group: 'B', how: 'likely' });
check('...an unknown value rules nothing out (A, B and C all possible: B has the most trains)', F.matchGroup(cs, c => ({ key: 'zz', known: false })), { group: 'B', how: 'likely' });
check('nothing can hold: the type\'s largest group', F.matchGroup(cs, reader({ 'passes:BM:BH76': '7', service: '9X' })), { group: 'B', how: 'largest' });

console.log('C. Live readings');
const A = 'BM:BH76', T0 = Date.parse('2026-11-11T10:00:00Z');
const base = over => ({ now: T0, hc: '1N10', tt: null, first: new Map([['BM:BH80', T0]]), path: [['BM:BH80', T0]], cur: 'BM:BH80', curMs: T0,
  reach: () => true, next: () => false, est: { tau: { 'BM:BH80': 100 }, prevT: 60, reach: { 'BM:BH80': { 'BM:BH76': 0.9, 'BM:BH20': 0.08 } }, toDown: {}, dur: 150 }, atA: null, others: null, barrier: null, holidays: new Set(), ...over });
const live = (id, L) => F.factById(id).live(L, A);
const tt = { stationMs: T0 + 300e3, dwellSecs: 60, line: 'FSHBORN', platform: '2', origin: 'PORTSMH', dest: 'VICTRIC', calls: ['CHCHSTR'], crossMs: T0 + 330e3 };
check('time to the booked departure: estimated from here (300 s booked - 100 s still to go)', live('toBookedDep', base({ tt })), { v: 200, known: 'estimate' });
check('...a fact once it has struck A', live('toBookedDep', base({ tt, first: new Map([['BM:BH80', T0], [A, T0 + 120e3]]), cur: A, curMs: T0 + 120e3 })), { v: 180, known: 'fact' });
check('...nothing (as on record) once A can\'t be reached; nothing without a timetable entry',
  [live('toBookedDep', base({ tt, reach: X => X !== A })), live('toBookedDep', base({}))], [{ v: null, known: 'fact' }, { v: null, known: 'fact' }]);
check('...unknown with no typical time from here to A', live('toBookedDep', base({ tt, est: { tau: {} } })), { v: null, known: null });
check('passes X: the likelier outcome from here; fact once struck or out of reach',
  [live('passes:BM:BH76', base({})), live('passes:BM:BH20', base({})), live('passes:BM:BH20', base({ first: new Map([['BM:BH20', T0]]) })), live('passes:BM:BH76', base({ reach: X => X !== A }))],
  [{ v: 1, known: 'estimate' }, { v: 0, known: 'estimate' }, { v: 1, known: 'fact' }, { v: 0, known: 'fact' }]);
const inPrev = base({ now: T0 + 90e3, next: X => X === A });
check('time through the berth before A: typical further out; at least the time spent while in it (and growing)',
  [live('prevBerthTime', base({})), live('prevBerthTime', inPrev)], [{ v: 60, known: 'estimate' }, { v: 90, known: 'estimate', growsFrom: T0 }]);
const csP = F.compileSplit({ kind: 'rules', atBerth: A, groups: ['Q', 'S'], conds: { Q: [{ fact: 'prevBerthTime', keys: ['b0', 'none'], bins: [120] }], S: [{ fact: 'prevBerthTime', keys: ['b1'], bins: [120] }] } }, { Q: 10, S: 5 });
const gp = F.groupOfLive(csP, inPrev);
check('...read again when it would cross the 120 s bin edge', [gp.group, gp.until - T0], ['Q', 120e3]);
check('since the barrier went up: from its last up to the expected strike into A; -1 if still down then',
  [live('sinceUp', base({ barrier: { lastUpMs: T0 - 50e3, downSinceMs: null } })), live('sinceUp', base({ barrier: { lastUpMs: T0 - 500e3, downSinceMs: T0 - 30e3 } })),
    live('sinceUp', base({ now: T0, barrier: { lastUpMs: null, downSinceMs: T0 - 140e3 }, est: { tau: { 'BM:BH80': 5 }, dur: 150 } }))],
  [{ v: 150, known: 'estimate' }, { v: -1, known: 'estimate' }, { v: -1, known: 'estimate' }]);
check('...the reading taken at A, once struck (no reading: unknown)',
  [live('sinceUp', base({ first: new Map([[A, T0]]), atA: { sinceUp: 42 } })), live('sinceUp', base({ first: new Map([[A, T0]]) }))], [{ v: 42, known: 'fact' }, { v: null, known: null }]);
check('the train the other way: crossing before A reads as none (9999); the train ahead as it is now',
  [live('opposite', base({ others: { opposite: 60, ahead: -1 } })), live('opposite', base({ others: { opposite: 300, ahead: 40 } })), live('ahead', base({ others: { opposite: 300, ahead: 40 } }))],
  [{ v: 9999, known: 'estimate' }, { v: 200, known: 'estimate' }, { v: 40, known: 'estimate' }]);
check('the train in front: none if it will have crossed before this one strikes A (100 s from now), else its gap as now',
  [live('ahead', base({ others: { opposite: -1, ahead: 480, mine: 560, aheadGone: true } })), live('ahead', base({ others: { opposite: -1, ahead: 300, mine: 560, aheadGone: true } })), live('ahead', base({ others: { opposite: -1, ahead: -1, mine: 560, aheadGone: true } })),
    live('ahead', base({ now: T0 + 40e3, others: { opposite: -1, ahead: 300, mine: 350, aheadGone: true } })), live('ahead', base({ others: { opposite: -1, ahead: 480, mine: 560, aheadGone: true }, est: { tau: {} } }))].map(r => r.v),
  [9999, 300, 9999, 9999, 480]);
check('...only where the crossing has that fix: elsewhere the train in front counts however far off it is',
  [live('ahead', base({ others: { opposite: -1, ahead: 480, mine: 560 } })), live('ahead', base({ others: { opposite: -1, ahead: 480, mine: 560, aheadGone: false } }))].map(r => r.v), [480, 480]);
check('timetable facts are facts from the start',
  [live('stand', base({ tt })), live('line', base({ tt })), live('platform', base({ tt })), live('origin', base({ tt })), live('calls:CHCHSTR', base({ tt })), live('calls:BRHM', base({ tt })), live('service', base({}))].map(r => `${r.v}/${r.known}`),
  ['60/fact', 'FSHBORN/fact', '2/fact', 'PORTSMH/fact', '1/fact', '0/fact', '1N/fact']);
check('hour and day type of the predicted closure', [live('hour', base({ closure: { ms: T0, fact: false } })), live('dayType', base({ closure: { ms: T0, fact: false } }))],
  [{ v: 10, known: 'estimate' }, { v: 'weekday', known: 'estimate' }]);

console.log('D. Compiling a kept split');
const bad = F.compileSplit({ kind: 'rules', atBerth: 'BH76', groups: ['A', 'A'], conds: { A: [{ fact: 'passes:3', keys: ['1'] }, { fact: 'stand', keys: ['b0'], bins: [20, 10] }] } });
check('problems: positional berth, group twice, unknown fact, bins out of order', new Set(bad.problems).size, 4);
const one = F.compileSplit({ fact: 'service', atBerth: 'BM:BH76', groups: ['X', 'Y'], assign: { '1N': 'X', '1S': 'Y', '2H': 'Y' } }, { X: 3, Y: 4 });
check('the older one-fact form compiles to the same shape', one.groups.map(g => [g.id, [...g.conds[0].keys], g.trains]), [['X', ['1N'], 3], ['Y', ['1S', '2H'], 4]]);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
