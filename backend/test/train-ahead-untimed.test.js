'use strict';
// A train queued behind one that is known only from the raw timetable (live-crossings ticket 14, 22 Dec 2026), in BOTH engines.
// Raw entries have estimatedCrossingMins and no bestTime: with no berth timing for it either, _openPred read bestTime.getTime()
// and threw, so nothing was worked out until the next good recompute. Now the train ahead sets no floor.
//   A. The queued train is timed: held, no sooner than now, and never at the timetable's guess for the train ahead.
//   B. The same train ahead with a time of its own (known from the merged list) still sets the floor, as before.
//   C. A raw entry the berths CAN time (it has cleared the crossing) still sets the floor, from the berths.
// usage: node test/train-ahead-untimed.test.js
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
require('../src/logger').logHeld = function () {};
const ENGINES = { classic: quiet(() => require('../src/crossing-state')), 'berth-first': quiet(() => require('../src/berth-first/timing')) };
const DEF = require('./portslade-classic')();   // Portslade as this was found on; since its switch it waits by after-up.js instead of this floor

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const NOW = Date.parse('2026-11-23T12:05:00Z'), secs = d => (d.getTime() - NOW) / 1000;
const chain = DEF.td.east.approachChain, last = chain[chain.length - 1], prev = chain[chain.length - 2];
const raw = { headcode: '5N80', uid: 'G28138', direction: 'east', trainType: 'ecs', estimatedCrossingMins: 17 * 60 };   // booked 17:00: another run
const queued = { headcode: '1A02', direction: 'east', trainType: 'passenger', source: 'ldbsv', callsAtStation: true, callsAtApproach: false, bestTime: new Date(NOW + 120e3), scheduledTime: new Date(NOW + 120e3) };

// 5N80 on the last berth before the road, 1A02 one berth behind it. No berth timings (transits: {}), so only its own time could place 5N80.
function closeOf(name, setUp) {
  return quiet(() => {
    const e = new ENGINES[name]('portslade', { ...DEF, transits: {} });
    e.scheduleTrains = [raw];
    e.liveTrains.set('5N80', { berth: last, lastSeen: NOW - 20e3 });
    e.liveTrains.set('1A02', { berth: prev, lastSeen: NOW - 5e3 });
    e.closeStrikeSeen.set(`1A02|${prev}`, { ts: NOW - 5e3, direction: 'east', headcode: '1A02', berth: prev });   // past its trigger
    if (setUp) setUp(e);
    const ahead = e._blockedByAhead(queued, new Date(NOW), Infinity);
    try { const c = e._closeTimeInfo(queued, new Date(NOW)); return { ahead: ahead && ahead.headcode, at: secs(c.at), held: c.held }; }
    catch (err) { return { ahead: ahead && ahead.headcode, threw: err.message }; }
  });
}
for (const name of Object.keys(ENGINES)) {
  console.log(`\n== ${name}`);
  const a = closeOf(name);
  check('A. behind a raw timetable entry: queued behind it, timed without an error, within 5 min, held', [a.ahead, a.threw || null, a.at >= 0 && a.at < 300, a.held], ['5N80', null, true, true]);
  const b = closeOf(name, e => e.knownTrains.set('5N80', { train: { ...raw, source: 'cif', bestTime: new Date(NOW + 400e3) }, sourceSeenMs: NOW }));
  check('B. the same train with a time of its own: the close waits for its barrier-up', [b.threw || null, b.at > 300, b.held], [null, true, true]);
  const c = quiet(() => { const e = new ENGINES[name]('portslade', { ...DEF, transits: {} }); e._freshClearStep = t => (t === raw ? { ts: NOW + 50e3 } : null); return secs(e._openPred(raw, new Date(NOW))); });
  check('C. a raw entry that has cleared: its barrier-up is the clear step plus the open lag', c >= 50 && c < 120, true);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
