'use strict';
// The train records held packed (Rich, 30 Dec 2026: "pack the train records"; src/berth-first/packed-lists.js, unlinked.js
// RunHistory). The store must answer exactly as a plain Map of lists does, whatever is packed, loose or forgotten.
// (Every real record of the three live crossings asked both ways, 1.3 million questions, none different:
// ~/rc-data/capacity/lighter-2026-12-30/hist-cmp.js on Rich's Mac.)
// usage: node test/packed-lists.test.js
const { PackedLists } = require('../src/berth-first/packed-lists');
const { RunHistory, KEEP_DAYS, londonDayMin } = require('../src/berth-first/unlinked');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
let seed = 7; const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed >>> 9) % n; };
const all = p => { const o = {}; for (let i = 0; i < p.size; i++) o[p.name(i)] = [...p.list(i)]; return o; };
const sorted = m => Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)));

console.log('\nA. The lists themselves');
{
  const empty = PackedLists.EMPTY;
  check('empty: nothing under any name', [empty.size, empty.get('x'), empty.get('')], [0, null, null]);
  // Names that begin alike, or are each other's beginnings, are told apart; lists of every length.
  const plain = new Map([['up|A|1A0', [3]], ['up|A|1A01', [1, 2]], ['up|A|1A', [9]], ['down|B|*', [4, 5, 6]]]);
  const p = empty.merged(plain);
  check('each list under its own name', [...plain.keys()].map(k => [...p.get(k)]), [...plain.values()]);
  check('no list under a name that is not there', ['up|A|1A0x', 'up|A|', 'a', 'z', ''].map(k => p.get(k)), [null, null, null, null, null]);
  // Twenty rounds of additions, uneven, against a plain Map; numbers as big as a visit gets (year 2100).
  const model = new Map(); let store = empty;
  for (let r = 0; r < 20; r++) {
    const add = new Map();
    for (let k = rnd(60); k > 0; k--) { const n = `d|${rnd(40)}|${rnd(9)}`, l = add.get(n) || []; for (let j = 1 + rnd(5); j > 0; j--) l.push(rnd(273000000)); add.set(n, l); }
    for (const [n, l] of add) model.set(n, [...(model.get(n) || []), ...l]);
    store = store.merged(add);
  }
  check('twenty rounds of additions: the same as a plain Map, in order of name', all(store), sorted(model));
  const even = store.merged(new Map(), l => l.filter(v => v % 2 === 0));
  check('what is kept of each list is kept, and an emptied name goes', all(even), sorted([...model].map(([k, l]) => [k, l.filter(v => v % 2 === 0)]).filter(([, l]) => l.length)));
}

console.log('\nB. The records: packed, loose or some of each, the same answers');
{
  const day = n => new Date(Date.UTC(2026, 9, 1 + n)).toISOString().slice(0, 10);
  const recs = [];
  for (let n = 0; n < 75; n++) for (let k = 0; k < 12; k++) {
    if (rnd(5) === 0) continue;                                             // not every train runs every day
    const hc = `${1 + (k % 6)}A${10 + k}`, ms = Date.parse(`${day(n)}T${String(6 + k).padStart(2, '0')}:${String(rnd(60)).padStart(2, '0')}:00Z`), crossed = rnd(3) > 0;
    recs.push({ crossing: 'x', day: day(n), dir: k % 2 ? 'up' : 'down', berths: [['Z1:0001', ms, hc], ['Z1:0002', ms + 240e3, hc]],
      crossedAt: crossed ? ms + 600e3 : null, crossedAs: crossed ? (rnd(8) ? hc : '2Z99') : null, linked: rnd(4) === 0, off: rnd(9) === 0 });
  }
  const loose = new RunHistory(); for (const r of recs) loose.add(r);
  const packed = new RunHistory().addAll(recs), some = new RunHistory().addAll(recs.slice(0, 400)); for (const r of recs.slice(400)) some.add(r);
  const ask = (h, nowDay) => { const out = []; for (let k = 0; k < 12; k++) for (const b of ['Z1:0001', 'Z1:0002', 'Z1:0003']) for (const any of [false, true])
    out.push(h.decide(k % 2 ? 'up' : 'down', b, k === 11 ? '7Q00' : `${1 + (k % 6)}A${10 + k}`, Date.parse(`${day(nowDay)}T${String(6 + k).padStart(2, '0')}:30:00Z`), { anyName: any })); return out; };
  check('nothing packed, all packed and part packed are held as such', [loose.past.size, packed.loose, some.loose > 0 && some.past.size > 0], [0, 0, true]);
  const want = ask(loose, 74);
  check('the same answers', [ask(packed, 74), ask(some, 74)].map(a => JSON.stringify(a) === JSON.stringify(want)), [true, true]);
  check('...of every kind', ['past runs', 'type share', 'no data'].map(by => want.some(w => w.by === by)), [true, true, true]);
  check('the same counts', [packed.records, packed.visits, some.records, some.visits], [loose.records, loose.visits, loose.records, loose.visits]);
  // Forgetting: what is older than KEEP_DAYS goes; it was already left out of every answer.
  const now = Date.parse(`${day(74)}T12:00:00Z`), first = londonDayMin(now).n - KEEP_DAYS;
  some.prune(now);
  const days = Object.values(all(some.past)).flat().map(v => Math.floor(v / 5760)), shareDays = Object.values(all(some.share)).flatMap(l => l.filter((_, i) => i % 3 === 0));
  check(`after forgetting: nothing older than ${KEEP_DAYS} days, the oldest day that counts still there`, [Math.min(...days), Math.min(...shareDays)], [first, first]);
  check('...and the same answers', JSON.stringify(ask(some, 74)) === JSON.stringify(want), true);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
