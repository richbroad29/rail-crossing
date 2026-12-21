'use strict';
// Two trains going the same way (src/same-way.js, timing.sameDirectionShare; live-crossings ticket 07, Rich 21 Dec 2026),
// in BOTH engines (crossing-state.js, berth-first/timing.js):
//   A. "never": the second's predicted barrier-down before the first's barrier-up = two closures, the second from that
//      barrier-up, held ("queued"); "overlap": one closure, as before.
//   B. A confirmed close (struck, or its gated close has come) inside the first's closure: one closure under both.
//   C. Opposite ways, and same-way trains that don't overlap: byte for byte the same under both.
//   D. An opposite-way train between them still joins what it overlaps.
//   E. BARRIERS DOWN never differs: random trains, strikes and moments, "never" against "overlap".
//   F. A missing or unknown setting is refused: by each engine, and by the loader for that crossing alone.
// usage: node test/same-way.test.js
const fs = require('fs'), os = require('os'), path = require('path');
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };
require('../src/logger').logHeld = function () {};
const ENGINES = { classic: quiet(() => require('../src/crossing-state')), 'berth-first': quiet(() => require('../src/berth-first/timing')) };
const { loadCrossings } = require('../src/crossing-definitions');
const cfgDir = path.join(__dirname, '..', 'config', 'crossings');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const BASE = Date.parse('2026-12-16T18:00:00Z');
const s = x => BASE + x * 1000, off = isoT => (Date.parse(isoT) - BASE) / 1000;
// close = best - 90 s east, - 150 s west (no trigger); struck: strike + 100 s east / + 61 s west. open = best + 30 s.
const cfg = (share, trigger) => ({ name: 'T', directions: { east: { boardTime: 'arrival' }, west: { boardTime: 'departure' } },
  td: { area: 'LA', east: { approach: { from: '0006', to: '0004' }, clear: { from: '0004', to: '0002' } }, west: { approach: { from: '0003', to: '0005' }, clear: { from: '0005', to: '0007' } } },
  transits: {}, schedule: {},
  timing: { closeBefore: { east: 1.5, west: 2.5 }, openAfter: { east: 0.5, west: 0.5 }, mergeOppositeMaxGapSecs: 0, ...(share ? { sameDirectionShare: share } : {}),
    ...(trigger ? { closeTrigger: { east: { freightSecs: 100, stoppingSecs: 100, otherSecs: 100, predictedLeadSecs: 90, safetyNetSecs: 60 }, west: { freightSecs: 61, stoppingSecs: 61, otherSecs: 61, predictedLeadSecs: 150, safetyNetSecs: 60 } } } : {}) } });
const train = (headcode, direction, best) => ({ headcode, direction, trainType: 'passenger', bestTime: new Date(s(best)), scheduledTime: new Date(s(best)), origin: 'A', destination: 'B', operator: 'Z', etaText: '', confidence: 'high', source: 'ldb' });
function periods(name, share, trains, now, { trigger, strikes = [] } = {}) {
  return quiet(() => {
    const e = new ENGINES[name]('t', cfg(share, trigger));
    for (const t of trains) e.tdSeenToday.set(t.headcode, new Date(BASE - 6e5));
    for (const [hc, dir, at] of strikes) { const b = dir === 'east' ? '0006' : '0003'; e.closeStrikeSeen.set(`${hc}|${b}`, { ts: s(at), direction: dir, headcode: hc, berth: b }); }
    const ps = e._computeClosures(trains.slice().sort((a, b) => a.bestTime - b.bestTime), new Date(s(now)));
    return { ps, down: ps.some(p => e._isCurrent(p, s(now))) };
  });
}
const show = r => r.ps.map(p => [p.trains.map(t => t.headcode).join('+'), off(p.start), off(p.predictedStart), off(p.end), p.closePending, p.closePendingReason || null]);

for (const name of Object.keys(ENGINES)) {
  console.log(`\n== ${name}`);
  const two = [train('1A01', 'east', 600), train('1A02', 'east', 690)];     // closes 510 and 600, first up 630
  console.log('A. The second predicted down before the first is up');
  check('never: two closures, the second from the first\'s barrier-up, held behind it; its gated close untouched', show(periods(name, 'never', two, 0)),
    [['1A01', 510, 510, 630, false, null], ['1A02', 600, 630, 720, true, 'queued']]);
  check('overlap: one closure', show(periods(name, 'overlap', two, 0)), [['1A01+1A02', 510, 510, 720, false, null]]);
  const three = [...two, train('1A03', 'east', 750)];                       // closes 660, second up 720
  check('never: each of three waits for the one ahead of it', show(periods(name, 'never', three, 0)).map(x => [x[0], x[2], x[4]]), [['1A01', 510, false], ['1A02', 630, true], ['1A03', 720, true]]);

  console.log('B. The second\'s close confirmed inside the first\'s closure');
  check('its gated close has come: one closure, down', [show(periods(name, 'never', two, 605)).map(x => x[0]), periods(name, 'never', two, 605).down], [['1A01+1A02'], true]);
  const struck = { trigger: true, strikes: [['1A01', 'east', 410], ['1A02', 'east', 500]] };   // closes 510 and 600
  check('struck its trigger berth: one closure, as under "overlap"', [show(periods(name, 'never', two, 505, struck)), show(periods(name, 'never', two, 505, struck)).length],
    [show(periods(name, 'overlap', two, 505, struck)), 1]);

  console.log('C. Unchanged');
  const same = (label, ts, now, o) => check(label, periods(name, 'never', ts, now, o), periods(name, 'overlap', ts, now, o));
  same('opposite ways, overlapping', [train('1A01', 'east', 600), train('1B01', 'west', 660)], 0);
  same('opposite ways, apart', [train('1A01', 'east', 600), train('1B01', 'west', 900)], 0);
  same('the same way, 60 s apart', [train('1A01', 'east', 600), train('1A02', 'east', 780)], 0);

  console.log('D. An opposite-way train between them');
  check('1A02 overlaps the westbound, which overlaps 1A01: one closure under both',
    ['never', 'overlap'].map(x => show(periods(name, x, [train('1A01', 'east', 600), train('1B01', 'west', 650), train('1A02', 'east', 700)], 0)).map(y => y[0])), [['1A01+1B01+1A02'], ['1A01+1B01+1A02']]);

  console.log('E. BARRIERS DOWN never differs');
  let seed = 11, n = 0, differ = 0, split = 0, inverted = 0; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let k = 0; k < 4000; k++) {
    const ts = Array.from({ length: 2 + Math.floor(rnd() * 4) }, (_, i) => train(`1A0${i}`, rnd() < 0.7 ? 'east' : 'west', Math.round(rnd() * 600)));
    const now = Math.round(rnd() * 700) - 100, trigger = rnd() < 0.6;
    const strikes = trigger ? ts.filter(() => rnd() < 0.5).map(t => [t.headcode, t.direction, (t.bestTime - BASE) / 1000 - 190 + Math.round(rnd() * 60)]).filter(x => x[2] <= now) : [];
    const a = periods(name, 'never', ts, now, { trigger, strikes }), b = periods(name, 'overlap', ts, now, { trigger, strikes });
    n++; if (a.down !== b.down) differ++; if (a.ps.length !== b.ps.length) split++;
    if (a.ps.some(p => p.closePendingReason === 'queued' && p.predictedStart > p.end)) inverted++;
  }
  check(`${n} random moments: none differs (and the setting did act: ${split > 200})`, [differ, split > 200], [0, true]);
  console.log(`        (split in ${split}; a held second whose own barrier-up is before the first's: ${inverted})`);

  console.log('F. Refused without the setting');
  for (const bad of [undefined, 'sometimes']) { let m = null; try { periods(name, bad, two, 0); } catch (e) { m = e.message; } check(`${bad}: the engine throws, naming it`, /sameDirectionShare must be one of never\/overlap/.test(m || ''), true); }
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sameway-'));
  for (const f of ['portslade.json', 'yapton.json', 'yapton.routes.json', 'portslade.routes.json']) fs.copyFileSync(path.join(cfgDir, f), path.join(dir, f));
  const y = JSON.parse(fs.readFileSync(path.join(dir, 'yapton.json'))); delete y.timing.sameDirectionShare; fs.writeFileSync(path.join(dir, 'yapton.json'), JSON.stringify(y));
  const refused = {}, log = []; const got = loadCrossings(dir, { log: m => log.push(m), refused });
  fs.rmSync(dir, { recursive: true });
  console.log('\n== loader');
  check('that crossing alone is refused, with why; the other loads', [Object.keys(got), Object.keys(refused), log.length, /sameDirectionShare/.test(log[0])], [['portslade'], ['yapton'], 1, true]);
  const live = loadCrossings(cfgDir);
  check('both live definitions carry it', Object.values(live).every(d => ['never', 'overlap'].includes(d.timing.sameDirectionShare)), true);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
