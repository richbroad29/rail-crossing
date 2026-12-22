'use strict';
// Two trains going the same way (src/same-way.js, timing.sameDirectionShare; live-crossings ticket 07, Rich 21 Dec 2026),
// in BOTH engines (crossing-state.js, berth-first/timing.js):
//   A. "never": the second's predicted barrier-down before the first's barrier-up = two closures, the second from that
//      barrier-up, held ("queued"); "overlap": one closure, as before.
//   B. A confirmed close (struck, or its gated close has come) inside the first's closure: one closure under both.
//   C. Opposite ways, and same-way trains that don't overlap: byte for byte the same under both.
//   D. An opposite-way train between them still joins what it overlaps.
//   E. BARRIERS DOWN, random trains (some never sighted, so their gate is later than their countdown), strikes and moments:
//      "never" is DOWN only when "overlap" is, and always when any one train's own closure is.
//   G. The train that brings the barrier down first is the one ahead, whatever the timetable's order (Portslade 23 Nov 10:39:30:
//      1H23 listed before 2Y21, which was to close 3 min before it): never held behind the later one, and listed first.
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
function periods(name, share, trains, now, { trigger, strikes = [], unseen = [] } = {}) {
  return quiet(() => {
    const e = new ENGINES[name]('t', cfg(share, trigger));
    for (const t of trains) if (!unseen.includes(t.headcode)) e.tdSeenToday.set(t.headcode, new Date(BASE - 6e5));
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

  console.log('G. Listed first, closing second');
  { // 1A01 (best 600) has struck nothing and is held to a close at 700; 1A02 (best 690) struck at 480: closes 580, up 720.
    const mk = (hc, best, close) => { const t = train(hc, 'east', best); t._close = close; return t; };
    const run = share => quiet(() => { const e = new ENGINES[name]('t', cfg(share)); const real = e._closeTimeInfo.bind(e);
      e._closeTimeInfo = (t, now) => (t._close ? { at: new Date(s(t._close)), held: false } : real(t, now));
      e._openPred = t => new Date(t.bestTime.getTime() + 150e3 * (t._close === 700 ? 2 : 0) + 30e3);
      return e._computeClosures([mk('1H23', 600, 700), mk('2Y21', 690, 580)], new Date(s(0))); }).map(p => [p.trains.map(t => t.headcode).join('+'), off(p.predictedStart), off(p.end), p.closePending]);
    check('2Y21 first at its own time; 1H23 behind it from its barrier-up', run('never'), [['2Y21', 580, 720, false], ['1H23', 720, 930, true]]);
  }

  console.log('H. A train with no closure of its own left');
  { // 1H13 has run past its barrier-up (640) before the close it is still given (645): no closure to show. It stays with 6O40's
    // (600-760), as under "overlap", never a row that opens before it closes (Portslade 25 Nov 08:19:00).
    const mk = (hc, best, close, up) => { const t = train(hc, 'east', best); t._close = close; t._up = up; return t; };
    const run = share => quiet(() => { const e = new ENGINES[name]('t', cfg(share));
      e._closeTimeInfo = t => ({ at: new Date(s(t._close)), held: false }); e._openPred = t => new Date(s(t._up));
      return e._computeClosures([mk('6O40', 690, 600, 760), mk('1H13', 700, 645, 640)], new Date(s(0))); }).map(p => [p.trains.map(t => t.headcode).sort().join('+'), off(p.predictedStart), off(p.end)]);
    check('one closure, as under "overlap"', [run('never'), run('overlap')], [[['1H13+6O40', 600, 760]], [['1H13+6O40', 600, 760]]]);
  }

  console.log('I. A second closure that would open before it closes moves on whole');
  { // 2Y10 closes 600, up 775; 1B04's own closure is 650-768. Held to 775 it must open after it closes: 118 s later, as its own would
    // (Yapton 19 Dec 07:08:18 listed it 07:30:40-07:30:33). A third behind it waits for that barrier-up.
    const mk = (hc, best, close, up) => { const t = train(hc, 'east', best); t._close = close; t._up = up; return t; };
    const run = (share, ts, now = 0) => quiet(() => { const e = new ENGINES[name]('t', cfg(share));
      e._closeTimeInfo = t => ({ at: new Date(s(t._close)), held: false }); e._openPred = t => new Date(s(t._up));
      return e._computeClosures(ts, new Date(s(now))); }).map(p => [p.trains.map(t => t.headcode).join('+'), off(p.predictedStart), off(p.end)]);
    const two = () => [mk('2Y10', 700, 600, 775), mk('1B04', 705, 650, 768)];
    check('1B04: 775-893', run('never', two()), [['2Y10', 600, 775], ['1B04', 775, 893]]);
    check('a third, own closure 800-900: 1B04 stops at it', run('never', [...two(), mk('1C06', 850, 800, 900)]), [['2Y10', 600, 775], ['1B04', 775, 800], ['1C06', 800, 900]]);
    const next = train('1W02', 'west', 900); next._close = 800; next._up = 990;   // the other way, closing 800: 1B04's stops there
    check('no further than the next closure', run('never', [...two(), next]), [['2Y10', 600, 775], ['1B04', 775, 800], ['1W02', 800, 990]]);
    const west = train('1W01', 'west', 700); west._close = 580; west._up = 760;   // a closure already down: its open is left alone
    check('sharing a closure that is down now: its barrier-up unmoved', run('never', [...two(), west], 590).map(p => p[2]), run('overlap', [...two(), west], 590).map(p => p[2]));
  }

  console.log('E. BARRIERS DOWN');
  let seed = 11, n = 0, gained = 0, uncovered = 0, between = 0, split = 0, inverted = 0, disordered = 0; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let k = 0; k < 4000; k++) {
    const ts = Array.from({ length: 2 + Math.floor(rnd() * 4) }, (_, i) => train(`1A0${i}`, rnd() < 0.7 ? 'east' : 'west', Math.round(rnd() * 600)));
    const now = Math.round(rnd() * 700) - 100, trigger = rnd() < 0.6, unseen = ts.filter(() => rnd() < 0.3).map(t => t.headcode);
    const strikes = trigger ? ts.filter(t => !unseen.includes(t.headcode) && rnd() < 0.5).map(t => [t.headcode, t.direction, (t.bestTime - BASE) / 1000 - 190 + Math.round(rnd() * 60)]).filter(x => x[2] <= now) : [];
    const o = { trigger, strikes, unseen }, a = periods(name, 'never', ts, now, o), b = periods(name, 'overlap', ts, now, o);
    n++; if (a.ps.length !== b.ps.length) split++;
    if (a.down && !b.down) gained++;
    if (b.down && !a.down) { between++; if (ts.some(t => periods(name, 'overlap', [t], now, o).down)) uncovered++; }
    if (a.ps.some(p => p.closePendingReason === 'queued' && p.predictedStart >= p.end)) inverted++;
    if (a.ps.some((p, i) => a.ps.slice(0, i).some(q => q.trains.length === 1 && p.trains.length === 1 && q.trains[0].direction === p.trains[0].direction && q.predictedStart > p.predictedStart))) disordered++;
  }
  check(`${n} random moments: never DOWN alone, never missing a train's own closure (the setting acted: ${split > 200}, ${between} between two trains); same-way closures in the order they close`, [gained, uncovered, split > 200, between > 0, disordered], [0, 0, true, true, 0]);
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
