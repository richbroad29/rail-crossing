'use strict';
// Trains Network Rail changes on the day to start from a station beyond the crossing leave the page (live-crossings ticket 19;
// Rich agreed 31 Dec 2026): src/cancellations.js. Cancelled trains: cancellations.test.js.
//
// Real messages (fixtures/berth-first/starts-beyond-messages.jsonl, the TRUST log's lines unchanged) and the trains' own
// timetable entries (starts-beyond-entries.json, as the parser gives them):
//   1F17 14 Dec, Ore 08:22, Pevensey 08:49: changed 07:21:53 to start at Eastbourne, 09:05; the page counted down to it
//   1F57 24 Nov, Ore 18:21, Pevensey 18:49, Polegate 19:13: changed 17:46:34 to start at Eastbourne 19:05 (beyond Pevensey, not
//      beyond Polegate), and 18:40:05 at 19:25 (beyond both)
//   1B20 2 Dec, Yapton 11:45: changed 10:57:19, put back to its own origin 10:59:31, crossed 11:47:34
//   1H57 2 Dec, Portslade 19:17: changed 17:08:41, put back 17:17:06, changed again 17:33:42, never came
//   2D54 21 Dec, Eastbourne 17:50, Pevensey 18:00: changed 16:23:49 to start at 18:25, and came all the same: in Eastbourne's
//      platform as 2D43 17:47:02, given its number 17:48:10, left 17:52:08, crossed 18:01:26
//      (starts-beyond-run-2D54-2026-12-21.jsonl: the messages of both numbers in area X7, national log)
//
// Part D runs over every crossing definition in config/crossings: a new crossing is covered the moment its file is there.
// usage: node test/starts-beyond.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const RealDate = Date; let NOW = RealDate.parse('2026-12-14T08:00:00Z');
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; console.error = e; } };

const { Cancellations, trustRecord, keep, restore, follow } = require('../src/cancellations');
const { CrossingEngines } = require('../src/engines');
const { usesBerthFirst } = require('../src/crossing-definitions');
const { hasStarts } = require('../tools/replay/cancelled-rows');
const td = require('../src/td-listener');
const { framesFromLines } = require('../tools/lib/replay-feed');
const { check, done } = require('./check');
const FIX = path.join(__dirname, 'fixtures', 'berth-first'), CFG = path.join(__dirname, '..', 'config', 'crossings');
const at = s => RealDate.parse(s);
const jsonLines = f => fs.readFileSync(path.join(FIX, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const lines = jsonLines('starts-beyond-messages.jsonl'), entries = JSON.parse(fs.readFileSync(path.join(FIX, 'starts-beyond-entries.json'), 'utf8'));
const entryOf = (crossing, hc) => { const { crossing: c, ...e } = entries.find(x => x.crossing === crossing && x.headcode === hc); return e; };
const messagesOf = hc => lines.filter(l => l.msg.body.train_id.slice(2, 6) === hc);
const feed = (store, hc, until = '9999') => { for (const l of messagesOf(hc)) if (l.rx <= until) { const r = trustRecord(l.msg); if (r) store.apply(r, at(l.rx)); } return store; };
const offAt = (crossing, hc, ...times) => times.map(t => feed(new Cancellations(), hc, t).covers(entryOf(crossing, hc)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starts-'));

console.log('A. The message, cut to what is read');
{
  const [named, moved] = messagesOf('1F17').map(l => trustRecord(l.msg));
  check('its train and the new start\'s booked departure, 43 min after its own', [moved.t, moved.train === named.id, moved.at - named.dep], ['starts', true, 43]);
  check('no `id` in it: the code before this passes over the line, and does not take it for a reinstatement', Object.keys(moved), ['t', 'train', 'at']);
  check('one with no time says nothing', [undefined, null, '', 'x'].map(v => trustRecord({ header: { msg_type: '0006' }, body: { train_id: 'i', dep_timestamp: v } })), [null, null, null, null]);
}

console.log('\nB. Is it off the page at this crossing?');
{
  check('1F17 at Pevensey: named, no; changed 07:21:53, yes', offAt('pevensey', '1F17', '2026-12-14T07:21:50Z', '2026-12-14T07:22:00Z'), [false, true]);
  check('1F57, first start: beyond Pevensey, not beyond Polegate, which comes after it', [offAt('pevensey', '1F57', '2026-11-24T18:00Z'), offAt('polegate', '1F57', '2026-11-24T18:00Z')], [[true], [false]]);
  check('... second start, later still: beyond both', [offAt('pevensey', '1F57', '2026-11-24T18:41Z'), offAt('polegate', '1F57', '2026-11-24T18:41Z')], [[true], [true]]);
  check('1B20 at Yapton: off 10:57:19, back 10:59:31', offAt('yapton', '1B20', '2026-12-02T10:57:00Z', '2026-12-02T10:58:00Z', '2026-12-02T11:00:00Z'), [false, true, false]);
  check('1H57 at Portslade: off, back, off again: the latest counts', offAt('portslade', '1H57', '2026-12-02T17:10Z', '2026-12-02T17:20Z', '2026-12-02T17:40Z'), [true, false, true]);
  const s = feed(new Cancellations(), '1F17'), e = entryOf('pevensey', '1F17');
  check('the same uid the next day, and another train of the same number: no', [{ ...e, serviceDate: '2026-12-15' }, { ...e, uid: 'P00000' }].map(x => s.covers(x)), [false, false]);
  // TRUST's clock an hour out, as it may be in summer: the same answers
  const x = new Cancellations(); for (const l of messagesOf('1F57').slice(0, 2)) { const m = JSON.parse(JSON.stringify(l.msg)); for (const k of ['origin_dep_timestamp', 'dep_timestamp']) if (m.body[k]) m.body[k] = String(Number(m.body[k]) + 3600e3); x.apply(trustRecord(m), at(l.rx)); }
  check('TRUST an hour out: Pevensey yes, Polegate no, as before', ['pevensey', 'polegate'].map(c => x.covers(entryOf(c, '1F57'))), [true, false]);
  // where the new start is: earlier than the booked one, at it, before the crossing, at the crossing's own minute, 1 min beyond (crossing after midnight)
  const part = d => { const y = new Cancellations(); y.apply({ t: 'named', id: 'i', uid: 'U', day: '2026-12-13', dep: 100 }, NOW); y.apply({ t: 'starts', train: 'i', at: 100 + d }, NOW); return y.covers({ uid: 'U', serviceDate: '2026-12-13', originMins: 1430, estimatedCrossingMins: 1450 }); };
  check('new start 5 min early, at the booked one, 19, 20 and 21 min on; the crossing is 20 min on', [-5, 0, 19, 20, 21].map(part), [false, false, false, false, true]);
  const z = new Cancellations(); z.apply({ t: 'named', id: 'i', uid: 'U', day: '2026-12-13', dep: 100 }, NOW); z.apply({ t: 'starts', train: 'i', at: 900 }, NOW);
  check('an entry with no booked start: can\'t be known, stays', z.covers({ uid: 'U', serviceDate: '2026-12-13', estimatedCrossingMins: 700 }), false);
}

console.log('\nC. With cancellations; two dates; a restart; a later timetable');
{
  const day = '2026-12-14', e = { uid: 'U', serviceDate: day, originMins: 600, estimatedCrossingMins: 620 };
  const s = new Cancellations(), say = (t, x = {}) => { s.apply({ t, id: 'i', ...x }, NOW); return s.covers(e); };
  check('never named: nothing changes', s.apply({ t: 'starts', train: 'i', at: 999 }, NOW), null);
  s.apply({ t: 'named', id: 'i', uid: 'U', day, dep: 0 }, NOW);
  check('what it changed', [s.apply({ t: 'starts', train: 'i', at: 30 }, NOW), s.apply({ t: 'cancelled', id: 'i', at: 0 }, NOW)], [{ uid: 'U', day, starts: 30 }, { uid: 'U', day, cancelled: true }]);
  check('a reinstatement ends the cancellation, not the new start (2Y41, Yapton, 15 Dec); its own origin again ends that', [say('reinstated'), say('starts', { id: undefined, train: 'i', at: 0 })], [true, false]);
  say('cancelled', { at: 0 });
  check('a new start before the crossing does not undo a cancellation', say('starts', { id: undefined, train: 'i', at: 5 }), true);
  const t = new Cancellations(); t.apply({ t: 'named', id: 'i', uid: 'U', day, dep: 0 }, NOW); t.apply({ t: 'renamed', id: 'i', to: 'j' }, NOW); t.apply({ t: 'starts', train: 'j', at: 30 }, NOW);
  const y = [t.covers(e)]; t.apply({ t: 'named', id: 'k', uid: 'V', day: '2026-12-15', dep: 0 }, NOW + 864e5); y.push(t.covers(e)); t.apply({ t: 'starts', train: 'i', at: 0 }, NOW + 864e5); y.push(t.covers(e));
  check('under a new name; still known the next day; put back after midnight', y, [true, true, false]);

  const dir = path.join(tmp, 'kept'); for (const l of messagesOf('1H57')) keep(dir, trustRecord(l.msg), at(l.rx));
  const again = now => { const r = new Cancellations(); quiet(() => restore(r, dir, at(now))); return r.covers(entryOf('portslade', '1H57')); };
  check('restarted at 17:10, 17:20, 17:40: as it was', ['2026-12-02T17:10:00Z', '2026-12-02T17:20:00Z', '2026-12-02T17:40:00Z'].map(again), [true, false, true]);
  const h = entryOf('portslade', '1H57'), live = new Cancellations(new Set(['other']));
  follow(live, { portslade: { trains: [h] } }, dir, at('2026-12-02T17:40:00Z'));
  check('a timetable that brings the train in after the message', live.covers(h), true);
  const old = fs.readFileSync(path.join(dir, 'cancellations-2026-12-02.jsonl'), 'utf8').split('\n').filter(Boolean), many = Array.from({ length: 6000 }, () => '{"rx":1,"t":"named"}');
  check('launch check 14: a day\'s file with changes of start; one kept without them; a day hardly a train ran (Christmas)', [[...many, ...old], many, [...many, ...many.map(() => '{"rx":1,"t":"cancelled"}')]].map(hasStarts), [true, false, true]);
}

console.log('\nD. Every crossing: a train changed to start beyond it leaves the list, whatever its definition says, and comes back');
{
  const files = fs.readdirSync(CFG).filter(f => /\.json$/.test(f) && !/\.(routes|seed|holds)\.json$/.test(f)).sort();
  const defs = files.map(f => [f, JSON.parse(fs.readFileSync(path.join(CFG, f), 'utf8'))]).filter(([, d]) => usesBerthFirst(d));
  check('the six live crossings are here', ['newhaven-town', 'pevensey', 'polegate', 'portslade', 'wallsend', 'yapton'].every(c => defs.some(([g]) => g === `${c}.json`)), true);
  for (const [f, def] of defs) {
    const id = f.replace(/(\.draft)?\.json$/, ''), routes = JSON.parse(fs.readFileSync(path.join(CFG, `${id}.routes.json`), 'utf8'));
    NOW = at('2026-12-14T12:00:00Z');
    const logged = [], E = quiet(() => new CrossingEngines({ [id]: def }, { [id]: routes }, { log: (cat, r) => logged.push([cat, r.crossing, r.uid, r.change, r.here]) }));
    const store = new Cancellations(); E.useCancellations(store);
    const eng = E.serving[id]; quiet(() => eng.restoreFromLog([]));
    const ways = Object.keys(def.directions).filter(k => !k.startsWith('_')), day = '2026-12-14';
    // each way: one changed to start beyond the crossing, one to start before it, one left alone
    const list = ways.flatMap((d, i) => ['BEYOND', 'BEFORE', 'SAME'].map((k, j) => ({ uid: `${k}${i}`, headcode: `2${'ABC'[j]}0${i}`, direction: d, trainType: 'passenger',
      serviceDate: day, stp: 'P', originMins: 720, estimatedCrossingMins: 760 + j * 6 + i * 2, estimatedCrossingTime: 'x', callsAtStation: true, callsAtApproach: false, origin: 'A', destination: 'B', source: 'schedule' })));
    quiet(() => E.schedule(id, list, { trains: list, days: null }));
    const shown = () => { for (const a of routes.areas) eng.recordTdHeartbeat({ area: a, ts: new FakeDate().toISOString(), event: 'CT' }); quiet(() => eng._recompute());
      const s = eng.getApiState(), u = new Set([...s.upcomingClosures.flatMap(c => c.trains.map(t => t.uid)), ...s.berthFirst.forecast.map(t => t.uid)]); return list.map(t => t.uid).filter(x => u.has(x)).sort(); };
    const all = list.map(t => t.uid).sort(), before = shown();
    for (const t of list) store.apply({ t: 'named', id: t.uid, uid: t.uid, day, dep: 720 }, NOW);
    const starts = (u, mins) => quiet(() => E.cancellationChanged(store.apply({ t: 'starts', train: u, at: 720 + mins }, NOW)));
    for (const t of list) if (!t.uid.startsWith('SAME')) starts(t.uid, t.uid.startsWith('BEYOND') ? 70 : 20);
    const during = shown(); starts('BEYOND0', 0); const after = shown(), rest = all.filter(u => !u.startsWith('BEYOND'));
    check(`${f}: all listed; without those that start beyond; the one put back`, [before, during, after], [all, rest, ['BEYOND0', ...rest].sort()]);
    check(`${f}: each change in the daily log, and whether it is off the page here`, [logged.length, logged[0], logged[1], logged[logged.length - 1]],
      [ways.length * 2 + 1, ['cancelled', id, 'BEYOND0', 'starts', true], ['cancelled', id, 'BEFORE0', 'starts', false], ['cancelled', id, 'BEYOND0', 'starts', false]]);
  }
}

console.log('\nE. The signalling wins: 2D54, 21 Dec, changed 16:23:49 to start beyond Pevensey, and came all the same');
{
  const def = JSON.parse(fs.readFileSync(path.join(CFG, 'pevensey.json'), 'utf8')), routes = JSON.parse(fs.readFileSync(path.join(CFG, 'pevensey.routes.json'), 'utf8')), run = jsonLines('starts-beyond-run-2D54-2026-12-21.jsonl');
  td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`), survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
  td._setCrossingAreasForTest(routes.areas);
  let to1 = null; td.on('berth', ev => quiet(() => to1.recordTdEvent(ev)));
  const play = (heard, lines = run) => {
    const frames = framesFromLines(lines), msgs = heard ? messagesOf('2D54') : [], from = at('2026-12-21T16:20:00Z'), to = at('2026-12-21T18:01:40Z'), e = entryOf('pevensey', '2D54');
    NOW = from; const E = quiet(() => new CrossingEngines({ pevensey: def }, { pevensey: routes }, { log: () => {} })), eng = E.serving.pevensey, store = new Cancellations();
    E.useCancellations(store); quiet(() => eng.restoreFromLog([])); quiet(() => E.schedule('pevensey', [e], { trains: [e], days: null })); to1 = eng;
    const out = {}, down = []; let i = 0, k = 0, hb = from - 30e3;
    for (let t = from; t <= to; t += 1000) {
      while (hb + 30e3 <= t) { hb += 30e3; NOW = hb; for (const a of routes.areas) quiet(() => eng.recordTdHeartbeat({ area: a, ts: new RealDate(hb).toISOString(), event: 'CT' })); }
      NOW = t;
      while (k < msgs.length && at(msgs[k].rx) <= t) { const l = msgs[k++], ch = store.apply(trustRecord(l.msg), at(l.rx)); if (ch && ch.uid) quiet(() => E.cancellationChanged(ch)); }
      while (i < frames.length && frames[i].ms <= t) quiet(() => td._processMessageForTest(frames[i++].body));
      quiet(() => eng._recompute());
      const s = quiet(() => eng.getApiState(10)), hms = new RealDate(t).toISOString().slice(11, 19), on = s.upcomingClosures.flatMap(c => c.trains).some(x => x.headcode === '2D54' && x.uid && x.destination);
      out[hms] = on ? 'closure' : s.berthFirst.forecast.some(x => x.headcode === '2D54') ? 'expected' : null;
      if (s.state === 'CLOSED') down.push(hms);
    }
    return { out, down };
  };
  const now = play(true), before = play(false), listed = p => ['16:23:30', '16:24:30', '17:30:00', '17:48:00', '17:49:00', '18:00:00'].map(t => p.out[t] !== null);
  check('without the message read: listed all along', listed(before), [true, true, true, true, true, true]);
  check('with it: off the page at 16:24:30, back once it is in the platform (17:48:10), 13 min before it crosses', listed(now), [true, false, false, false, true, true]);
  check('... and from then on second for second as before', Object.keys(now.out).filter(t => t >= '17:49:00' && now.out[t] !== before.out[t]), []);
  check('BARRIERS DOWN at exactly the same seconds', [now.down.length > 60, now.down], [true, before.down]);
  // a number put on a platform where no train has been seen to arrive is not a train yet: back when it moves off (17:52:08)
  const blind = play(true, run.filter(r => r.descr === '2D54'));
  check('its arrival not seen: back when it leaves, 9 min before it crosses; BARRIERS DOWN the same', [['17:52:00', '17:52:10', '18:00:00'].map(t => blind.out[t]), blind.down], [[null, 'closure', 'closure'], before.down]);
}

fs.rmSync(tmp, { recursive: true, force: true });
done();
