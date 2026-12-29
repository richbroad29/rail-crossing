'use strict';
// Trains cancelled on the day leave the page (live-crossings ticket 16; Rich agreed 28 Dec 2026): src/cancellations.js.
//
// Real messages (test/fixtures/berth-first/cancellations-messages.jsonl, the TRUST log's lines unchanged) and the trains'
// own timetable entries (cancellations-entries.json, as the parser gives them):
//   2U53 27 Dec, Eastbourne 18:45, Polegate 18:54: cancelled at its origin 14:52:04; the page counted down to it from 17:10
//   1U55 24 Nov, Polegate 19:38: cancelled 19:27:54, reinstated 19:39:27, crossed 19:51:49
//   1U62 24 Nov, Polegate 19:53: cancelled 19:58:51, reinstated 19:59:07, cancelled from Eastbourne 20:29:01
//   1F24 21 Nov, Polegate 13:08: cancelled 14:15:52 from Hastings (14:00) on: beyond Polegate, which it had crossed
//   1C67 19 Dec, Yapton 21:19:15: cancelled at its origin 20:57:41 and ran all the same: moved 21:10:33, crossed 21:19:33
//      (cancellations-run-1C67-2026-12-19.jsonl: every message of its number in Yapton's areas, from the national log)
//
// Part D runs over every crossing definition in config/crossings: a new crossing is covered the moment its file is there.
// usage: node test/cancellations.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const RealDate = Date; let NOW = RealDate.parse('2026-12-27T14:00:00Z');
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; console.error = e; } };

const { Cancellations, trustRecord, keep, restore, follow } = require('../src/cancellations');
const { CrossingEngines } = require('../src/engines');
const { usesBerthFirst } = require('../src/crossing-definitions');
const { gzipSync } = zlib;
const td = require('../src/td-listener');
const { framesFromLines } = require('../tools/lib/replay-feed');
const FIX = path.join(__dirname, 'fixtures', 'berth-first'), CFG = path.join(__dirname, '..', 'config', 'crossings');
const copy = x => JSON.parse(JSON.stringify(x));

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const at = s => RealDate.parse(s);
const lines = fs.readFileSync(path.join(FIX, 'cancellations-messages.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const entries = JSON.parse(fs.readFileSync(path.join(FIX, 'cancellations-entries.json'), 'utf8'));
const entryOf = (crossing, hc) => { const { crossing: c, ...e } = entries.find(x => x.crossing === crossing && x.headcode === hc); return e; };
const messagesOf = hc => lines.filter(l => l.msg.body.train_id.slice(2, 6) === hc);
// The real messages of `hc`, up to `until`, into a store.
const feed = (store, hc, until = '9999') => { for (const l of messagesOf(hc)) if (l.rx <= until) { const r = trustRecord(l.msg); if (r) store.apply(r, at(l.rx)); } return store; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cancellations-'));

console.log('A. Real messages, cut to what is read');
{
  const [named, off] = messagesOf('2U53').map(l => trustRecord(l.msg));
  check('activation: its uid, day and booked departure', [named.t, named.uid, named.day, named.id === off.id], ['named', 'P91782', '2026-12-27', true]);
  check('cancellation at its origin: the same departure', [off.t, off.at === named.dep], ['cancelled', true]);
  check('reinstatement; a change of origin is not read', messagesOf('1U55').map(l => (trustRecord(l.msg) || {}).t || null), ['named', 'cancelled', 'reinstated', null]);
  check('a movement, an empty message, nothing at all: not read', [{ header: { msg_type: '0003' }, body: { train_id: 'x' } }, {}, null].map(trustRecord), [null, null, null]);
}

console.log('\nB. Is this train cancelled at this crossing?');
{
  const e = entryOf('polegate', '2U53'), s = new Cancellations();
  feed(s, '2U53', '2026-12-27T14:52:00Z');
  check('named, not cancelled: no', s.covers(e), false);
  feed(s, '2U53');
  check('cancelled 14:52:04: yes', s.covers(e), true);
  check('the same uid the next day: no', s.covers({ ...e, serviceDate: '2026-12-28' }), false);
  check('another train of the same number: no', s.covers({ ...e, uid: 'P00000' }), false);
  const u = entryOf('polegate', '1U55'), w = entryOf('polegate', '1U62');
  check('1U55 at 19:30 yes; reinstated 19:39:27, at 19:40 no', ['2026-11-24T19:30', '2026-11-24T19:40'].map(t => feed(new Cancellations(), '1U55', t).covers(u)), [true, false]);
  check('1U62: 19:59 yes, 20:00 no; cancelled from Eastbourne, beyond Polegate, 20:30: still no here',
    ['2026-11-24T19:59:00', '2026-11-24T20:00', '2026-11-24T20:30'].map(t => feed(new Cancellations(), '1U62', t).covers(w)), [true, false, false]);
  check('1F24, cancelled from Hastings on: not at Polegate, which comes before it', [feed(new Cancellations(), '1F24').counts.cancelled, feed(new Cancellations(), '1F24').covers(entryOf('polegate', '1F24'))], [1, false]);
  // the same journeys with every TRUST clock time an hour on, as they may be in summer: the same answers
  const hourOn = m => { const c = copy(m); for (const k of ['origin_dep_timestamp', 'dep_timestamp']) if (c.body[k]) c.body[k] = String(Number(c.body[k]) + 3600e3); return c; };
  const summer = hc => { const x = new Cancellations(); for (const l of messagesOf(hc)) { const r = trustRecord(hourOn(l.msg)); if (r) x.apply(r, at(l.rx)); } return x; };
  check('TRUST an hour out: 2U53 yes, 1F24 no, as before', [summer('2U53').covers(e), summer('1F24').covers(entryOf('polegate', '1F24'))], [true, false]);
  // cancelled part-way: from a point 5 min before, at, and 5 min after the crossing
  const part = d => { const x = new Cancellations(), dep = 29800000; x.apply({ t: 'named', id: 'i', uid: 'U', day: '2026-12-27', dep }, NOW); x.apply({ t: 'cancelled', id: 'i', at: dep + 20 + d }, NOW);
    return x.covers({ uid: 'U', serviceDate: '2026-12-27', originMins: 1430, estimatedCrossingMins: 1450 }); };
  check('cancelled from 5 min before the crossing, at it, 5 min after it (crossing after midnight)', [-5, 0, 5].map(part), [true, true, false]);
  const noOrigin = new Cancellations(); noOrigin.apply({ t: 'named', id: 'i', uid: 'U', day: '2026-12-27', dep: 100 }, NOW);
  noOrigin.apply({ t: 'cancelled', id: 'i', at: 110 }, NOW); const bare = { uid: 'U', serviceDate: '2026-12-27', estimatedCrossingMins: 700 };
  const part1 = noOrigin.covers(bare); noOrigin.apply({ t: 'cancelled', id: 'i', at: 100 }, NOW);
  check('an entry with no booked start: hidden only if its whole journey is cancelled', [part1, noOrigin.covers(bare)], [false, true]);
}

console.log('\nC. Names: a train never named, one given a new name, two dates kept');
{
  const s = new Cancellations(), day = '2026-12-27', e = { uid: 'U', serviceDate: day, originMins: 600, estimatedCrossingMins: 620 };
  check('cancelled before it was ever named: nothing changes', [s.apply({ t: 'cancelled', id: 'a', at: 1 }, NOW), s.counts], [null, { named: 0, cancelled: 0 }]);
  s.apply({ t: 'named', id: 'a', uid: 'U', day, dep: 1 }, NOW);
  s.apply({ t: 'renamed', id: 'a', to: 'b' }, NOW);
  check('cancelled under its new name', [s.apply({ t: 'cancelled', id: 'b', at: 1 }, NOW), s.covers(e)], [{ uid: 'U', day, cancelled: true }, true]);
  check('... said twice (11 Dec: the log is doubled), counted once', [s.apply({ t: 'cancelled', id: 'a', at: 1 }, NOW).cancelled, s.counts.cancelled], [true, 1]);
  s.apply({ t: 'named', id: 'c', uid: 'V', day: '2026-12-28', dep: 1 }, NOW + 864e5);
  check('the next day: still known', [s.covers(e), s.counts], [true, { named: 3, cancelled: 1 }]);
  s.apply({ t: 'reinstated', id: 'b' }, NOW + 864e5);
  check('... and reinstated by a message after midnight', [s.covers(e), s.counts.cancelled], [false, 0]);
  s.apply({ t: 'cancelled', id: 'b', at: 1 }, NOW); s.apply({ t: 'named', id: 'd', uid: 'W', day: '2026-12-29', dep: 1 }, NOW + 2 * 864e5);
  check('two days on: forgotten', s.counts, { named: 2, cancelled: 1 });
  s.apply({ t: 'named', id: 'e', uid: 'X', day: '2026-12-30', dep: 1 }, NOW + 3 * 864e5);
  check('three days on', s.counts, { named: 2, cancelled: 0 });
}

console.log('\nD. Every crossing: a cancelled train leaves the list, whatever its definition says, and comes back');
{
  const files = fs.readdirSync(CFG).filter(f => /\.json$/.test(f) && !/\.(routes|seed|holds)\.json$/.test(f)).sort();
  const defs = files.map(f => [f, JSON.parse(fs.readFileSync(path.join(CFG, f), 'utf8'))]).filter(([, d]) => usesBerthFirst(d));
  check('at least the three live crossings are here', ['polegate.json', 'portslade.json', 'yapton.json'].every(f => defs.some(([g]) => g === f)), true);
  for (const [f, def] of defs) {
    const id = f.replace(/(\.draft)?\.json$/, ''), routes = JSON.parse(fs.readFileSync(path.join(CFG, `${id}.routes.json`), 'utf8'));
    NOW = at('2026-12-27T12:00:00Z');
    const logged = [], E = quiet(() => new CrossingEngines({ [id]: def }, { [id]: routes }, { log: (cat, r) => logged.push([cat, r.crossing, r.uid, r.change, r.here]) }));
    const store = new Cancellations(); E.useCancellations(store);
    const eng = E.serving[id]; quiet(() => eng.restoreFromLog([]));
    const ways = Object.keys(def.directions).filter(k => !k.startsWith('_')), day = '2026-12-27';
    // each way, two trains 40 min off (inside every countdown window) and one 90 min off: the first and last are cancelled
    const list = ways.flatMap((d, i) => [[0, 'OFF'], [6, 'RUN'], [50, 'LTR']].map(([m, k], j) => ({ uid: `${k}${i}`, headcode: `2${'ABC'[j]}0${i}`, direction: d, trainType: 'passenger',
      serviceDate: day, stp: 'P', originMins: 720, estimatedCrossingMins: 760 + m + i * 2, estimatedCrossingTime: 'x', callsAtStation: true, callsAtApproach: false, origin: 'A', destination: 'B', source: 'schedule' })));
    quiet(() => E.schedule(id, list, { trains: list, days: null }));
    const shown = () => { for (const a of routes.areas) eng.recordTdHeartbeat({ area: a, ts: new FakeDate().toISOString(), event: 'CT' }); quiet(() => eng._recompute());
      const s = eng.getApiState(), u = new Set([...s.upcomingClosures.flatMap(c => c.trains.map(t => t.uid)), ...s.berthFirst.forecast.map(t => t.uid)]); return list.map(t => t.uid).filter(x => u.has(x)).sort(); };
    const all = list.map(t => t.uid).sort(), runs = all.filter(u => u.startsWith('RUN'));
    const before = shown();
    for (const t of list) store.apply({ t: 'named', id: t.uid, uid: t.uid, day, dep: 720 }, NOW);
    const off = list.filter(t => !t.uid.startsWith('RUN')), say = (t, x) => quiet(() => E.cancellationChanged(store.apply({ t: x, id: t.uid, at: 720 }, NOW)));
    for (const t of off) say(t, 'cancelled');
    const during = shown(); say(off[0], 'reinstated'); const after = shown();
    check(`${f}: all listed; only those running; the reinstated one back`, [before, during, after], [all, runs, [off[0].uid, ...runs].sort()]);
    check(`${f}: each change in the daily log`, [logged.length, logged[0], logged[logged.length - 1]], [off.length + 1, ['cancelled', id, off[0].uid, 'cancelled', true], ['cancelled', id, off[0].uid, 'reinstated', false]]);
  }
}

console.log('\nE. The signalling wins: 1C67, 19 Dec, cancelled 20:57:41 and ran all the same');
{
  const def = JSON.parse(fs.readFileSync(path.join(CFG, 'yapton.json'), 'utf8'));
  const routes = JSON.parse(fs.readFileSync(path.join(CFG, 'yapton.routes.json'), 'utf8'));
  const run = fs.readFileSync(path.join(FIX, 'cancellations-run-1C67-2026-12-19.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`), survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
  td._setCrossingAreasForTest(routes.areas);
  let to1 = null; td.on('berth', ev => quiet(() => to1.recordTdEvent(ev)));   // the listener keeps its readers: one, handed on to the engine being run
  const play = withCancellations => {
    const frames = framesFromLines(run), msgs = withCancellations ? messagesOf('1C67') : [], from = at('2026-12-19T20:20:00Z'), to = at('2026-12-19T21:19:40Z');
    NOW = from; const E = quiet(() => new CrossingEngines({ yapton: def }, { yapton: routes }, { log: () => {} })), eng = E.serving.yapton, store = new Cancellations();
    E.useCancellations(store); quiet(() => eng.restoreFromLog([])); quiet(() => E.schedule('yapton', [entryOf('yapton', '1C67')], { trains: [entryOf('yapton', '1C67')], days: null }));
    for (const l of messagesOf('1C67')) if (at(l.rx) < from && withCancellations) store.apply(trustRecord(l.msg), at(l.rx));
    to1 = eng;
    const out = {}, down = []; let i = 0, k = 0, hb = from - 30e3;
    for (let t = from; t <= to; t += 1000) {
      while (hb + 30e3 <= t) { hb += 30e3; NOW = hb; for (const a of routes.areas) quiet(() => eng.recordTdHeartbeat({ area: a, ts: new RealDate(hb).toISOString(), event: 'CT' })); }
      NOW = t;
      while (k < msgs.length && at(msgs[k].rx) <= t) { const l = msgs[k++]; if (at(l.rx) >= from) quiet(() => E.cancellationChanged(store.apply(trustRecord(l.msg), at(l.rx)))); }
      while (i < frames.length && frames[i].ms <= t) quiet(() => td._processMessageForTest(frames[i++].body));
      quiet(() => eng._recompute());
      const s = quiet(() => eng.getApiState(10)), hms = new RealDate(t).toISOString().slice(11, 19), tr = s.upcomingClosures.flatMap(c => c.trains).find(x => x.headcode === '1C67');
      out[hms] = tr ? (tr.uid && tr.destination ? 'closure' : 'closure, train not known') : s.berthFirst.forecast.some(x => x.headcode === '1C67') ? 'expected' : null;
      if (s.state === 'CLOSED') down.push(hms);
    }
    return { out, down };
  };
  const now = play(true), before = play(false), times = ['20:57:00', '20:58:00', '21:10:00', '21:10:40', '21:19:00'];
  check('without the cancellation read: expected, then a closure once it moves', times.map(t => before.out[t]), ['expected', 'expected', 'expected', 'closure', 'closure']);
  check('with it: gone at 20:58, back as a closure the moment it moves (21:10:33), 9 min before it crosses', times.map(t => now.out[t]), ['expected', null, null, 'closure', 'closure']);
  check('BARRIERS DOWN at exactly the same seconds', [now.down.length > 60, now.down], [true, before.down]);
}

console.log('\nF. A restart remembers; the feed logger hands the messages on');
{
  const dir = path.join(tmp, 'cancellations');
  for (const l of [...messagesOf('2U53'), ...messagesOf('1C67')]) { const r = trustRecord(l.msg); if (r) keep(dir, r, at(l.rx)); }
  fs.appendFileSync(path.join(dir, 'cancellations-2026-12-27.jsonl'), '{"rx":17');          // cut off mid-line
  const again = (now, d = dir) => { const s = new Cancellations(); const n = quiet(() => restore(s, d, at(now))); return [n, s.covers(entryOf('polegate', '2U53')), s.counts]; };
  check('restarted the same evening: 2U53 still cancelled; 19 Dec not read', again('2026-12-27T17:00:00Z'), [2, true, { named: 1, cancelled: 1 }]);
  const f = path.join(dir, 'cancellations-2026-12-27.jsonl'); fs.writeFileSync(`${f}.gz`, gzipSync(fs.readFileSync(f))); fs.unlinkSync(f);
  check('... after midnight, from the gzipped file', again('2026-12-28T04:00:00Z')[1], true);
  check('... with no files at all (the first start): nothing known, no fault', again('2026-12-27T17:00:00Z', path.join(tmp, 'none')), [0, false, { named: 0, cancelled: 0 }]);

  // Only trains booked at our crossings are held; a timetable that brings one in later finds what was said before it came.
  const e = entryOf('polegate', '2U53'), other = { ...entryOf('yapton', '1C67') }, tt = (...x) => ({ polegate: { trains: x }, yapton: { trains: [other] } });
  const live = new Cancellations(new Set()), d2 = path.join(tmp, 'follow'), says = [];
  const hear = l => { const r = trustRecord(l.msg); says.push(live.apply(r, at(l.rx))); keep(d2, r, at(l.rx)); };
  check('the first timetable, no files yet', [quiet(() => follow(live, tt(), d2, at('2026-12-27T04:05:00Z'))), [...live.booked]], [0, [other.uid]]);
  messagesOf('2U53').forEach(hear);
  check('2U53 not in the timetable: heard, kept in the file, not held', [says, live.counts, fs.readFileSync(path.join(d2, 'cancellations-2026-12-27.jsonl'), 'utf8').trim().split('\n').length], [[null, null], { named: 0, cancelled: 0 }, 2]);
  check('the same timetable again: the files are not read', follow(live, tt(), path.join(tmp, 'none'), at('2026-12-27T15:00:00Z')), null);
  check('a timetable with 2U53 in it, before its cancellation: named, running', [follow(live, tt(e), d2, at('2026-12-27T14:52:03Z')), live.covers(e)], [1, false]);
  follow(live, tt(), d2, at('2026-12-27T14:53:00Z'));
  check('... and after it: cancelled, though said before the timetable came', [follow(live, tt(e), d2, at('2026-12-27T14:53:00Z')), live.covers(e), live.counts], [2, true, { named: 1, cancelled: 1 }]);
  fs.mkdirSync(path.join(tmp, 'bad', 'cancellations-2026-12-27.jsonl'), { recursive: true });
  check('a file that cannot be read: what is held stays', [quiet(() => follow(live, tt(e, { ...e, uid: 'NEW' }), path.join(tmp, 'bad'), at('2026-12-27T15:00:00Z'))), live.covers(e)], [0, true]);

  const fl = require('../src/feed-logger'), got = [];
  fl._setLogRootForTest(path.join(tmp, 'logs')); fl._initStateForTest('trust');
  fl._setReadersForTest({ trust: (m, ms) => { if (m.header.msg_type === '0002') throw new Error('a fault in the reader'); got.push([m.header.msg_type, ms]); } });
  const body = JSON.stringify([messagesOf('2U53')[1].msg, messagesOf('2U53')[0].msg]);
  quiet(() => { fl._recordForTest('trust', body, new RealDate('2026-12-27T14:52:04Z')); fl._recordForTest('trust', 'not json', new RealDate('2026-12-27T14:52:05Z')); });
  const log = fs.readFileSync(path.join(tmp, 'logs', 'trust', 'trust-2026-12-27.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  check('each read with its time; a fault in the reader loses neither the log nor the next message', [got, log.length, log[0].msg.header.msg_type, log[2].raw], [[['0001', at('2026-12-27T14:52:04Z')]], 3, '0002', 'not json']);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
