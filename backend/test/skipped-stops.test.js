'use strict';
// A train that skips its last stop near the crossing is timed as one that passes (definition skippedStops; live-crossings
// ticket 22, Rich agreed 31 Dec 2026): src/berth-first/groups.js _stopsMade. The signalling wins over the station boards.
//
// Real trains (fixtures/berth-first/skipped-stops-runs.jsonl: their signalling messages, the real barrier's moves and Darwin's
// schedule messages about them, unchanged; skipped-stops-entries.json: their timetable entries), all booked to stop at
// Pevensey & Westham:
//   2D59 20 Nov, Pevensey up: ran through; nothing from Darwin on disk; barrier down 21:35:21, crossed 21:37:23
//   2D47 16 Dec, Pevensey up: Darwin dropped the stop, ran through; barrier down 18:45:05, crossed 18:47:18
//   2D43 16 Dec, Pevensey up: Darwin dropped the stop, looked like running through, and stopped; barrier down 17:47:31, crossed 17:48:32
//   1F37 11 Dec, Pevensey up: Darwin dropped the stop (12:43:05), and it stopped; barrier down 13:49:55, crossed 13:51:33
//   2D30 15 Dec, Wallsend down: Darwin dropped the stop (last 11:44:07), ran through; barrier down 12:05:06, crossed 12:07:16
// usage: node test/skipped-stops.test.js
const fs = require('fs'), os = require('os'), path = require('path');
const RealDate = Date; let NOW = RealDate.parse('2026-12-16T12:00:00Z');
class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(NOW); else super(...a); } static now() { return NOW; } }
global.Date = FakeDate;
const quiet = fn => { const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; console.error = e; } };

const { DarwinTable, tplList, rebuild } = require('../src/darwin-table'), { DarwinBoard } = require('../src/darwin-board'), { HourlyWriter } = require('../src/darwin-logger');
const { CrossingEngines } = require('../src/engines'), defs = require('../src/crossing-definitions'), { timetableFacts } = require('../src/schedule-parser');
const { compileRoutes } = require('../src/berth-first/routes');
const td = require('../src/td-listener'), { framesFromLines } = require('../tools/lib/replay-feed'), SKIP = require('../tools/launch/skipped-stops');
const { check, done } = require('./check');
const FIX = path.join(__dirname, 'fixtures', 'berth-first'), CFG = path.join(__dirname, '..', 'config', 'crossings');
const readJ = f => JSON.parse(fs.readFileSync(f, 'utf8')), cfg = f => readJ(path.join(CFG, f)), at = s => RealDate.parse(s), hms = ms => new RealDate(ms).toISOString().slice(11, 19);
const runs = fs.readFileSync(path.join(FIX, 'skipped-stops-runs.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)), entries = readJ(path.join(FIX, 'skipped-stops-entries.json'));
const of = (train, k) => runs.filter(r => r.train === train && r[k]).map(r => r[k]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skipped-'));
const darwin = [...of('pevensey 2D43 2026-12-16', 'darwin'), ...of('pevensey 2D47 2026-12-16', 'darwin')].sort((a, b) => (a.rx < b.rx ? -1 : 1));
const fed = (l, until = '9') => { const t = new DarwinTable(); for (const m of l) if (m.rx <= until) t.apply(m.d, at(m.rx)); return t; };
const PW = 'PVNSYAW';

(async () => {
  console.log('A. The logger\'s table: a stop cancelled, and put back');
  {
    const said = u => (fed(darwin, u).answer([], 0, null, [PW]).cancelled[PW] || []).map(x => x.join(' ')).sort();
    const A = said('2026-12-16T16:30'), B = said('2026-12-16T18:15');
    check('2D43 (P58859) and 2D47 (L32600), 16 Dec, by 18:15: both dropped Pevensey & Westham', B, ['L32600 2026-12-16', 'P58859 2026-12-16']);
    check('...at 16:30 only what had been said by then', A.length < B.length || JSON.stringify(A) !== JSON.stringify(B), true);
    const t = fed(darwin), whole = JSON.stringify(t.answer(t.tpls(), 0).stations), a = t.answer([PW], 0);
    check('not asked for: not in the answer, whose stations are as before', ['cancelled' in a, JSON.stringify(t.answer(t.tpls(), 0, null, [PW]).stations) === whole], [false, true]);
    const seq = t.seq; check('asked again with nothing new: nothing', t.answer([], seq, null, [PW]).cancelled, {});
    const m = JSON.parse(JSON.stringify(darwin.filter(x => JSON.stringify(x).includes('L32600')).pop())), S = [].concat((m.d.uR || m.d.sR).schedule).find(s => s.uid === 'L32600');
    for (const k of ['OR', 'IP', 'DT', 'OPIP']) for (const L of [].concat(S[k] || [])) if (L.tpl === PW) delete L.can;
    t.apply(m.d, at('2026-12-16T18:20:00Z'));
    check('a later schedule message with the stop in it: put back, and that is a change', t.answer([], seq, null, [PW]).cancelled, { [PW]: [['P58859', '2026-12-16']] });
    const twice = new DarwinTable(), call = can => ({ tpl: 'X', wta: '10:00', wtd: '10:01', ...(can ? { can: 'true' } : {}) });
    twice.apply({ uR: { schedule: { rid: 'r', uid: 'U', ssd: 'd', IP: [call(true), call(false)] } } }, NOW);
    check('a station called at twice, one of them cancelled: it still stops there', twice.answer([], 0, null, ['X']).cancelled, {});
    twice.apply({ uR: { schedule: { rid: 'r', uid: 'U', ssd: 'd', IP: [call(true)], PP: { tpl: 'X' } } } }, NOW);
    check('all its calls there: cancelled', twice.answer([], 0, null, ['X']).cancelled, { X: [['U', 'd']] });
    const w = new HourlyWriter(path.join(tmp, 'darwin')); for (const l of darwin) w.write(JSON.stringify(l) + '\n', at(l.rx)); await w.close();
    const r = new DarwinTable(); await rebuild(r, path.join(tmp, 'darwin'), at('2026-12-16T18:15:00Z'));
    check('a restarted logger has them back from its own files', r.answer([], 0, null, [PW]).cancelled[PW].map(x => x[0]).sort(), ['L32600', 'P58859']);
    r.prune(at('2026-12-17T12:00:00Z'));
    check('the next day\'s tidying takes them out, and says so', [r.answer([], r.seq - 1, null, [PW]).cancelled, r.health(NOW).cancelledStops], [{ [PW]: [] }, 0]);
  }

  console.log('\nB. The app asks for them, apart from the forecasts');
  {
    const said = []; let table = fed(darwin), asked = null;
    const get = p => { asked = p; const u = new URL(p, 'http://x'); return Promise.resolve(JSON.parse(JSON.stringify(table.answer(tplList(u, 'tpl'), Number(u.searchParams.get('since')) || 0, NOW, tplList(u, 'can'))))); };
    const b = new DarwinBoard({ get, log: m => said.push(m) }); b.setStations(['BRHM'], [PW]);
    const p = await b.poll(NOW);
    check('asked with can=, answered', [/&can=PVNSYAW$/.test(asked), p, b.cancelledFor([PW, 'FORD'])[PW].length, b.status(NOW).cancelledStops], [true, { changed: [], cancelled: [PW] }, 2, 2]);
    check('nothing new: nothing changed', (await b.poll(NOW)).cancelled, []);
    table = new DarwinTable(); table.run = 'another'; check('a restarted logger that has none: emptied', [(await b.poll(NOW)).cancelled, b.cancelledFor([PW])], [[PW], {}]);
    const o = new DarwinBoard({ get: async () => ({ run: 'r', seq: 1, stations: {} }), log: m => said.push(m) }); o.setStations([], [PW]); await o.poll(NOW); await o.poll(NOW);
    check('a logger from before this (it says nothing of them): none, said once, seen on /health', [o.cancelledFor([PW]), said.filter(m => /does not say/.test(m)).length, o.status(NOW).cancelledStops], [{}, 1, null]);
    const n = new DarwinBoard({ get, log: () => {} }); n.setStations(['BRHM']); await n.poll(NOW);
    check('a crossing that reads none: the ask is as it was', [asked, 'cancelledStops' in n.status(NOW)], ['/board?tpl=BRHM&since=0', false]);
  }

  console.log('\nC. The real trains, message by message, with the setting and without');
  {
    td._setLogFilesForTest({ td: a => path.join(tmp, `td-${a}.jsonl`), cclass: a => path.join(tmp, `cc-${a}.jsonl`), survey: () => path.join(tmp, 'survey.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl') });
    let engine = null; td.on('berth', ev => quiet(() => engine.recordTdEvent(ev)));
    // group and barrier-down time of the train at each asked moment
    const play = (train, moments, { on = true, boards = true, seenAt = null } = {}) => {
      const [own, hc, day] = train.split(' '), id = seenAt || own, def = cfg(`${id}.json`), routes = cfg(`${id}.routes.json`); if (!on) delete def.skippedStops;
      const e = entries.find(x => x.crossing === id && x.headcode === hc), frames = framesFromLines(of(train, 'td')), bars = of(train, 'bar'), said = of(train, 'darwin'), table = new DarwinTable();
      const T = moments.map(m => at(`${day}T${m}Z`)), from = Math.floor(Math.min(frames[0].ms, at(bars[0].ts)) / 1000) * 1000 - 60e3, to = T[T.length - 1]; td._setCrossingAreasForTest(routes.areas);
      NOW = from; const E = quiet(() => new CrossingEngines({ [id]: def }, { [id]: routes }, { log: () => {} })), eng = engine = E.serving[id], ask = E.cancelledStations()[id] || [];
      quiet(() => eng.restoreFromLog([])); quiet(() => E.schedule(id, [e], { trains: [e], days: null }));
      const out = []; let i = 0, j = 0, k = 0, seq = 0, hb = from - 30e3;
      for (let t = from; t <= to; t += 1000) {
        while (hb + 30e3 <= t) { hb += 30e3; NOW = hb; for (const a of routes.areas) quiet(() => eng.recordTdHeartbeat({ area: a, ts: new RealDate(hb).toISOString(), event: 'CT' })); }
        while (boards && k < said.length && at(said[k].rx) <= t) { table.apply(said[k].d, at(said[k].rx)); k++; const c = table.answer([], seq, null, id === own ? ask : [PW]).cancelled; seq = table.seq; if (c && Object.keys(c).length) quiet(() => E.cancelledStops(id, c)); }
        while (j < bars.length && at(bars[j].ts) <= t) { NOW = at(bars[j].ts); const b = bars[j++]; quiet(() => eng.recordBarrierEvent(b)); }
        while (i < frames.length && frames[i].ms <= t) { NOW = frames[i].ms; const f = frames[i++]; quiet(() => td._processMessageForTest(f.body)); }
        NOW = t; quiet(() => eng._recompute());
        if (!T.includes(t)) continue;
        const v = eng.view.find(x => x.headcode === hc), g = v && eng.groupOfId.get(v.id), c = eng.getApiState().upcomingClosures.find(x => x.trains.some(y => y.headcode === hc));
        out.push([hms(t), g ? g.type : null, c ? hms(at(c.start || c.predictedStart)) : null]);
      }
      return out;
    };
    const near = (rows, real, by) => rows.map(r => (r[2] ? Math.abs(at(`2026-01-01T${r[2]}Z`) - at(`2026-01-01T${real}Z`)) / 1000 <= by : null));
    {
      const w = play('pevensey 2D59 2026-11-20', ['21:33:20', '21:33:40', '21:34:40', '21:35:15']), o = play('pevensey 2D59 2026-11-20', ['21:33:20', '21:33:40', '21:34:40', '21:35:15'], { on: false });
      check('2D59: stopping until it leaves the berth before Normans Bay too soon for a stopper (21:33:25), then passing', w.map(r => r[1]), ['stopping', 'passing', 'passing', 'passing']);
      check('...the time shown is then within 20 s of the real barrier (21:35:21)', near(w, '21:35:21', 20), [false, true, true, true]);
      check('without the setting: stopping all the way, more than 2 min late', [o.map(r => r[1]), near(o, '21:35:21', 120)], [['stopping', 'stopping', 'stopping', 'stopping'], [false, false, false, false]]);
    }
    {
      const w = play('pevensey 2D47 2026-12-16', ['18:41:00', '18:42:50', '18:44:30']);
      check('2D47: Darwin said so before the signalling could: passing before 18:43:05, when it left that berth', w.map(r => r[1]), ['passing', 'passing', 'passing']);
      check('...within 20 s of the real barrier (18:45:05) 35 s before', near(w, '18:45:05', 20)[2], true);
      check('...without the boards, only once the signalling shows it', play('pevensey 2D47 2026-12-16', ['18:42:50', '18:44:30'], { boards: false }).map(r => r[1]), ['stopping', 'passing']);
    }
    {
      const w = play('pevensey 2D43 2026-12-16', ['17:44:30', '17:46:50', '17:47:25']);
      check('2D43: both signs said passing; in the station\'s berth with the barrier still up it is stopping after all', w.map(r => r[1]), ['passing', 'stopping', 'stopping']);
      check('...and the time is right again, within 30 s of the real barrier (17:47:31)', near(w.slice(1), '17:47:31', 30), [true, true]);
    }
    {
      const w = play('pevensey 1F37 2026-12-11', ['13:41:00', '13:41:20', '13:49:30']);
      check('1F37: the boards say it skips the stop; the signalling sees it stand at the earlier signal from 13:41:14, and wins', w.map(r => r[1]), ['passing', 'stopping', 'stopping']);
    }
    {
      const w = play('wallsend 2D30 2026-12-15', ['12:01:10', '12:04:30']), o = play('wallsend 2D30 2026-12-15', ['12:01:10', '12:04:30'], { on: false }), n = play('wallsend 2D30 2026-12-15', ['12:04:30'], { boards: false });
      check('2D30 at Wallsend, where only the boards can say in time: passing; without them stopping', [w.map(r => r[1]), n.map(r => r[1])], [['passing', 'passing'], ['stopping']]);
      check('...at 12:04:30 within 20 s of the real barrier (12:05:06); before this 2 min late', [near(w, '12:05:06', 20)[1], near(o, '12:05:06', 120)[1]], [true, false]);
    }
    {
      const ms = ['12:01:10', '12:04:30'], w = play('wallsend 2D30 2026-12-15', ms, { seenAt: 'pevensey' }), o = play('wallsend 2D30 2026-12-15', ms, { seenAt: 'pevensey', on: false });
      check('the same 2D30 at Pevensey, going down, where the setting is off: a stopping train as before, to the second', [w.map(r => r[1]), w], [['stopping', 'stopping'], o]);
    }
  }

  console.log('\nD. The parts: what the path shows, and the place it comes in by');
  {
    const R = compileRoutes(cfg('pevensey.routes.json')), t0 = NOW, path_ = (...x) => x.map(([b, s]) => [`X7:${b}`, t0 + s * 1000]);
    check('in the berth that tells (X7:1430, 74 s) for 60 s so far: neither; for 80 s: stopping, and it need not have left', [60, 80].map(s => [...R.stoodAt('up', path_(['1432', 0], ['1430', 100]), t0 + (100 + s) * 1000)].includes(PW)), [false, true]);
    check('left it after 60 s: running through, not standing', [R.ranThrough('up', path_(['1432', 0], ['1430', 100], ['1428', 160])).has(PW), R.stoodAt('up', path_(['1432', 0], ['1430', 100], ['1428', 160]), t0 + 170e3).has(PW)], [true, false]);
    check('the station\'s own berth, and one that isn\'t', ['X7:1418', 'X7:1430'].map(b => R.inStationBerth('up', b, PW)), [true, false]);
    const L = [['BEXHILL', 0], ['CTNG', 1], ['CODNBCH', 1], [PW, 1], ['PLACE', 0]].map(([tiploc_code, stop], i) => (stop ? { tiploc_code, arrival: `100${i}`, departure: `100${i}` } : { tiploc_code, pass: `100${i}` }));
    check('the places before the station, back to the first it passes; only where asked for', [timetableFacts(L, PW, 604, true).cameBy, 'cameBy' in timetableFacts(L, PW, 604)], [['CODNBCH', 'CTNG', 'BEXHILL'], false]);
  }

  console.log('\nE. Which crossings have it');
  {
    const live = defs.loadCrossings(), E = quiet(() => new CrossingEngines(live, defs.loadRoutesFor(live), { log: () => {} }));
    check('Pevensey going up, Wallsend both ways, nobody else', Object.fromEntries(Object.entries(live).filter(([, d]) => d.skippedStops).map(([k, d]) => [k, d.skippedStops])), { pevensey: ['up'], wallsend: ['down', 'up'] });
    check('only they ask the boards for cancelled stops', Object.keys(E.cancelledStations()).sort(), ['pevensey', 'wallsend']);
    check('...and the holds files say the same', ['pevensey', 'wallsend', 'polegate', 'yapton', 'newhaven-town'].map(c => JSON.stringify(cfg(`${c}.holds.json`).skippedStops) === JSON.stringify(live[c].skippedStops)), [true, true, true, true, true]);
    const p = (c, s) => defs.definitionProblems({ ...live[c], skippedStops: s }).filter(x => /skippedStops/.test(x)).length;
    check('refused: a direction it hasn\'t, one twice, an empty list, not a list; Polegate, where no train passes the station; accepted: one it has', [p('pevensey', ['west']), p('pevensey', ['up', 'up']), p('pevensey', []), p('pevensey', 'up'), p('polegate', ['up']), p('pevensey', ['up'])], [1, 1, 1, 1, 1, 0]);
  }

  console.log('\nF. The launch check, on Pevensey\'s own closures (a slice: test/fixtures/skipped-stops-closures.json)');
  {
    const def = cfg('pevensey.json'), routes = cfg('pevensey.routes.json'), D = readJ(path.join(__dirname, 'fixtures', 'skipped-stops-closures.json')), CX = { closures: [] }, r = SKIP.measure({ def, routes, D, CX });
    check('going up it helps, going down (the station beyond the road) it would not', [r.skippedStops, r.measured.up.on, r.measured.down.on], [['up'], true, false]);
    check('...up: every one nearer as a passing train; the berth from the routes file', [r.measured.up.nearer === r.measured.up.judged, r.measured.up.berth, r.measured.up.errStopping > 100, r.measured.up.errPassing < 25], [true, 'X7:1418', true, true]);
    check('...down: the berth found beyond the road; the booked settings are right already', [r.measured.down.berth, r.measured.down.side, r.measured.down.errStopping < 5], ['X7:1423', 'beyond it', true]);
    const few = { ...D, closures: D.closures.filter((c, i) => i % 3) }; check('too few that ran through: off', SKIP.measure({ def, routes, D: few, CX }).measured.up.ran < 10 ? SKIP.measure({ def, routes, D: few, CX }).skippedStops : null, null);
    const none = JSON.parse(JSON.stringify(def)); none.groups.dirs.up.types.passing.trains = 0; check('no trains that pass: off', SKIP.measure({ def: none, routes, D, CX }).measured.up.on, false);
  }

  console.log('\nG. The launch: written into the definition from the holds file; Darwin cut for it');
  {
    const { composeDefinition } = require('../tools/write-definition'), written = c => { const d = cfg(`${c}.json`), h = cfg(`${c}.holds.json`), make = holds => quiet(() => composeDefinition({ id: c, seed: cfg(`${c}.seed.json`), routes: cfg(`${c}.routes.json`), groups: d.groups, holds })).def; const bare = { ...h }; delete bare.skippedStops; return [make(h).skippedStops, 'skippedStops' in make(bare)]; };
    check('Pevensey and Wallsend, written again: as live here; without it in the holds file, not there', ['pevensey', 'wallsend'].map(written), [[['up'], false], [['down', 'up'], false]]);
    const { spawnSync } = require('child_process'), zlib = require('zlib'), cut = (def, n) => { const f = path.join(tmp, `${n}.json`), o = path.join(tmp, `${n}.jsonl.gz`); fs.writeFileSync(f, JSON.stringify(def));
      const p = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'replay', 'darwin-cut.js'), path.join(tmp, 'darwin'), '2026-12-16T00:00:00Z', '2026-12-16T18:15:00Z', o, f]); return [p.status, p.status ? null : zlib.gunzipSync(fs.readFileSync(o)).toString().split('\n').filter(Boolean).length]; };
    const def = { schedule: { tiploc_station: PW } }, all = new Set(darwin.filter(l => l.rx <= '2026-12-16T18:15').map(l => JSON.stringify(l))).size;
    check('the Darwin cut: a crossing with no board times but this setting gets its trains\' messages; with neither, nothing to cut', [cut({ ...def, skippedStops: ['up'] }, 'on'), cut(def, 'off')], [[0, all], [1, null]]);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  done();
})();
