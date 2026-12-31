// Forecast trains on the page (Yapton ticket 25, part 6; design §6, D12), checked without a browser: trains the
// signalling has not seen yet, sent by the backend (berth-first engine.js forecast rows; push.js sends the earliest 6).
//
//   node .claude/skills/crossing-audit/scripts/forecast-test.js
//
//   A. predict.js: the rows as the page uses them; "around" a time, or "Not yet seen" (within 90 s of it, or overdue).
//   B. predict.js forecastFirst: when a forecast train is the next close — before the next closure, while clear, or
//      after this closure while down; never while CLOSING SOON; a "Not yet seen" train never takes the place of a time
//      (Rich, 11 Dec), B2 the real case that decided it.
//   C. closure-card.js: a forecast train's row; listed among the closures by time, one per row; the observer's cards and
//      a crossing with no forecast trains unchanged.
//   E. a train standing still on its way in (live-crossings ticket 20, 30 Dec): "Delayed" or its time, never "Not yet seen"; where
//      rows with no time go in the list. Portslade, 30 Dec 2026, 20:13:30 and 20:30:13 (Rich's two screenshots).
//   D. stream.js: the forecast trains from a snapshot and a change; a minimum moved on with the clock.
// Real case throughout: 1N16, Fri 4 Dec (booked Ford 09:21; Darwin 09:31 at 09:05; real barrier down 09:30:54).

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..', '..');

eval(fs.readFileSync(path.join(ROOT, 'shared/predict.js'), 'utf8'));
eval(fs.readFileSync(path.join(ROOT, 'shared/closure-card.js'), 'utf8'));
eval(fs.readFileSync(path.join(ROOT, 'shared/stream.js'), 'utf8'));
const P = globalThis.PREDICT, C = globalThis.CLOSURE_CARD, S = globalThis.STREAM;
P.setDirections(JSON.parse(fs.readFileSync(path.join(ROOT, 'shared/crossings.json'), 'utf8')).portslade.directions);

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}  (${a})`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const at = s => new Date(`2026-12-04T${s}Z`);   // GMT: London = UTC
const ms = s => at(s).getTime();
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
// As the backend sends them (push.js FORECAST_FIELDS)
const row = (close, extra) => ({ direction: 'west', origin: 'London Victoria', destination: 'Bognor Regis', trainType: 'passenger',
  expectedClose: at(close).toISOString(), state: 'forecast', ...extra });
const N16 = row('09:30:24');                                  // 1N16 off Darwin's board at 09:05
const C13 = row('09:48:10', { direction: 'east', origin: 'Bognor Regis', destination: 'London Victoria' });
const train = { headcode: '1S14', direction: 'west', origin: 'Brighton', destination: 'Portsmouth Harbour', trainType: 'passenger', source: 'cif', bestTime: at('09:13:00').toISOString() };
const closure = (s, e, extra) => ({ start: at(s).toISOString(), predictedStart: at(s).toISOString(), end: at(e).toISOString(), trains: [train], ...extra });
const derive = (cs, s) => P.derive(P.buildClosures(cs, {}), at(s), 2000);

console.log('A. The rows as the page uses them');
{
  const f = P.parseForecast([C13, row('09:40:00', { expectedClose: null }), N16]);
  check('earliest first; a row with no barrier-down time left out', f.map(x => P.fmtShort(x.at)), ['09:30', '09:48']);
  check('a forecast row says its route and type', [f[0].origin, f[0].destination, f[0].trainType, f[0].state], ['London Victoria', 'Bognor Regis', 'passenger', 'forecast']);
  check('09:05: "around" (25 min out)', P.forecastLook(f[0], ms('09:05:00')), 'forecast');
  check('09:28:53, 91 s out: still "around"', P.forecastLook(f[0], ms('09:28:53')), 'forecast');
  check('09:28:54, 90 s out and not on the signalling: Not yet seen', P.forecastLook(f[0], ms('09:28:54')), 'notYetSeen');
  check('overdue by the backend (state notYetSeen) 10 min out: Not yet seen', P.forecastLook(P.parseForecast([row('09:40:00', { state: 'notYetSeen' })])[0], ms('09:30:00')), 'notYetSeen');
  const m = P.parseForecast([row('09:32:20', { closeMin: true, state: 'notYetSeen' }), C13]);
  check('a minimum (a passed Darwin departure) moves on with the payload\'s age; the rest do not', P.slideForecast(m, 6000).map(x => x.at.toISOString().slice(11, 19)), ['09:32:26', '09:48:10']);
  check('...the same array when none is a minimum', P.slideForecast(f, 6000) === f, true);
  check('the next after 09:31: 1C13 (1N16\'s time has passed)', P.forecastNext(f, ms('09:31:00'), ms('09:31:00'), null).f.at.toISOString().slice(11, 19), '09:48:10');
  check('...none before a closure at 09:40', P.forecastNext(f, ms('09:31:00'), ms('09:31:00'), ms('09:40:00')), null);
  check('overdue rows: the first, and how it is shown', [P.forecastOverdue(f, ms('09:31:00')), P.forecastOverdue(m, ms('09:31:00')).look], [null, 'notYetSeen']);
}

console.log('B. When a forecast train is the next close');
{
  const f = P.parseForecast([N16, C13]);
  const first = (cs, s) => { const x = P.forecastFirst(derive(cs, s), f, ms(s)); return x && [P.fmtShort(x.f.at), x.look]; };
  check('09:05, no closure: 1N16, around 09:30', first([], '09:05:00'), ['09:30', 'forecast']);
  check('09:05, a closure at 09:12 (1S14 on the signalling): the closure, not the forecast', first([closure('09:12:21', '09:14:40')], '09:05:00'), null);
  check('09:05, a closure at 09:40: 1N16 comes first', first([closure('09:40:00', '09:42:00')], '09:05:00'), ['09:30', 'forecast']);
  check('09:29:00, 84 s out, not on the signalling, and 1C13 around 09:48: 1C13 (Rich, 11 Dec: a "Not yet seen" train never takes the place of a time)',
    first([], '09:29:00'), ['09:48', 'forecast']);
  const only16 = (cs, s) => { const x = P.forecastFirst(derive(cs, s), P.parseForecast([N16]), ms(s)); return x && [P.fmtShort(x.f.at), x.look]; };
  check('...with no other time ahead: Not yet seen', only16([], '09:29:00'), ['09:30', 'notYetSeen']);
  check('...with a closure from trains on the signalling at 09:40: the closure, 1N16 stays a row', only16([closure('09:40:00', '09:42:00')], '09:29:00'), null);
  check('CLOSING SOON for a closure at 09:12:21: never a forecast', [derive([closure('09:12:21', '09:14:40')], '09:11:30').status,
    P.forecastFirst(derive([closure('09:12:21', '09:14:40')], '09:11:30'), P.parseForecast([row('09:12:00')]), ms('09:11:30'))], ['CLOSING_SOON', null]);
  check('BARRIERS CLOSED until 09:31:30: the next close is 1C13 (1N16 is before the open)', first([closure('09:28:00', '09:31:30')], '09:29:00'), ['09:48', 'forecast']);
  check('...not while the open is held (the train has not cleared)', first([closure('09:28:00', '09:31:30', { holdingOpen: true, closeConfirmed: true })], '09:29:00'), null);
}

console.log('B2. Mon 7 Dec 22:40 (1B64 never came; trains on the signalling closed the barrier at 22:48:29)');
{
  const d7 = s => new Date(`2026-12-07T${s}Z`);
  const r7 = (s, extra) => row(s, { expectedClose: d7(s).toISOString(), ...extra });
  const fc7 = P.parseForecast([r7('22:41:10', { state: 'notYetSeen', closeMin: true, origin: 'Horsham', destination: 'Bognor Regis' }),
    r7('22:47:20', { origin: 'Littlehampton', destination: 'Bognor Regis' }), r7('22:47:50', { direction: 'east', origin: 'Bognor Regis', destination: 'Brighton' })]);
  const cs7 = [{ start: d7('22:48:19').toISOString(), predictedStart: d7('22:48:19').toISOString(), end: d7('22:51:00').toISOString(), trains: [train] }];
  const pr = P.derive(P.buildClosures(cs7, {}), d7('22:40:00'), 2000), x = P.forecastFirst(pr, fc7, d7('22:40:00').getTime());
  check('the header: "Next closure around 22:47", not "Not yet seen"', x && [P.fmtShort(x.f.at), x.look], ['22:47', 'forecast']);
  check('...and 1B64 is still the list\'s first row, "Not yet seen"', text(C.listHtml(P.buildClosures(cs7, {}), d7('22:40:00'), 1, d7('22:40:00').getTime(), { layout: 'rows', forecast: fc7 })),
    '— Horsham → Bognor Regis Not yet seen Time not known yet');
}

console.log('C. Rows');
{
  const [f16] = P.parseForecast([N16]);
  check('1N16 at 09:05: "09:30", its route, "Expected around 09:30"; no pill, no countdown, no "Closed for"',
    text(C.forecastRowHtml(f16, at('09:05:00'))), '09:30 London Victoria → Bognor Regis Expected around 09:30');
  check('...at 09:29:00: no time, "Not yet seen"', text(C.forecastRowHtml(f16, at('09:29:00'))), '— London Victoria → Bognor Regis Not yet seen Time not known yet');
  const [q] = P.parseForecast([row('09:36:00', { trainType: 'freight', runsAsRequired: true, recentRunRate: 0.2, origin: 'Hamworthy', destination: 'Eastleigh' })]);
  check('a freight that seldom runs says so, as on a closure', text(C.forecastRowHtml(q, at('09:05:00'))), '09:36 Hamworthy → Eastleigh (freight — usually doesn’t run) Expected around 09:36');
  const cs = P.buildClosures([closure('09:12:21', '09:14:40'), closure('09:40:00', '09:42:00')], {});
  const list = C.listHtml(cs, at('09:05:00'), 6, ms('09:05:00'), { layout: 'rows', forecast: P.parseForecast([N16, C13]) });
  check('listed by time among the closures, each forecast on its own row', (list.match(/class="cr-row[^"]*"/g) || []).map(x => x.replace(/class="|"/g, '')),
    ['cr-row', 'cr-row cr-forecast', 'cr-row', 'cr-row cr-forecast']);
  check('...the first 3 when 3 are asked for', (C.listHtml(cs, at('09:05:00'), 3, ms('09:05:00'), { layout: 'rows', forecast: P.parseForecast([N16, C13]) }).match(/class="cr-row/g) || []).length, 3);
  check('only forecast trains: they are the list', /No upcoming closures/.test(C.listHtml([], at('09:05:00'), 3, ms('09:05:00'), { layout: 'rows', forecast: P.parseForecast([N16]) })), false);
  check('no forecast trains: the list exactly as before', C.listHtml(cs, at('09:05:00'), 3, ms('09:05:00'), { layout: 'rows', forecast: [] }),
    C.listHtml(cs, at('09:05:00'), 3, ms('09:05:00'), { layout: 'rows' }));
  check('the observer\'s cards: no forecast rows', /cr-forecast/.test(C.listHtml(cs, at('09:05:00'), 6, ms('09:05:00'), { forecast: P.parseForecast([N16]) })), false);
}

console.log('D. The stream');
{
  const st = S.create();
  const T = ms('09:31:00');
  S.apply(st, 'snapshot', { t: T, age: 2000, closures: [], count: 0, positions: [], unavailable: null,
    forecast: [row('09:32:20', { closeMin: true, state: 'notYetSeen' }), C13], fcount: 5 }, T);
  check('snapshot: the forecast trains, a minimum placed `age` on; the count', [S.data(st).berthFirst.forecast.map(x => x.expectedClose.slice(11, 19)), S.data(st).berthFirst.forecastCount],
    [['09:32:22', '09:48:10'], 5]);
  S.apply(st, 'hb', { t: T + 5000 }, T + 5000);
  check('heartbeat 5 s on: the minimum moved on with the clock, the rest still', S.data(st).berthFirst.forecast.map(x => x.expectedClose.slice(11, 19)), ['09:32:27', '09:48:10']);
  S.apply(st, 'change', { t: T + 9000, age: 1000, forecast: [C13], fcount: 4 }, T + 9000);
  check('a change: the whole list replaced, and the count', [S.data(st).berthFirst.forecast.map(x => x.expectedClose.slice(11, 19)), S.data(st).berthFirst.forecastCount], [['09:48:10'], 4]);
  S.apply(st, 'change', { t: T + 10000, age: 0, c: [], count: 0 }, T + 10000);
  check('a change without them: kept as they were', S.data(st).berthFirst.forecast.length, 1);
  const old = S.create();
  S.apply(old, 'snapshot', { t: T, age: 0, closures: [], count: 0, positions: [], unavailable: null }, T);
  check('a server that sends none (Portslade): none', [S.data(old).berthFirst.forecast, S.data(old).berthFirst.forecastCount], [[], 0]);
}

console.log('E. Standing still (30 Dec, Portslade)');
{
  const d = s => Date.parse(`2026-12-30T${s}Z`), D = s => new Date(d(s));
  const fr = (hc, from, close, extra) => ({ headcode: hc, direction: 'east', origin: from, destination: 'Brighton', trainType: 'passenger', expectedClose: D(close).toISOString(), state: 'notYetSeen', standing: true, ...extra });
  const cl = (s, e, ts) => ({ start: D(s).toISOString(), predictedStart: D(s).toISOString(), end: D(e).toISOString(), closeConfirmed: true,
    trains: ts.map(([headcode, direction, origin, destination]) => ({ headcode, direction, origin, destination, trainType: 'passenger', source: 'ldbsv', bestTime: D(e).toISOString() })) });
  const names = html => (html.match(/<div class="cr-row[\s\S]*?(?=<div class="cr-row|$)/g) || []).map(text);
  const list = (cs, rows, s, n) => names(C.listHtml(P.buildClosures(cs, {}), D(s), n || 6, d(s), { layout: 'rows', forecast: P.parseForecast(rows) }));
  // 20:13:30. 1S27 has stood in 0010 since 20:05; its time says 20:14:18; from there the barrier is 154 s away at the soonest.
  const S27 = fr('1S27', 'Portsmouth & Southsea', '20:14:18', { runSecs: 154, behind: ['1N55', '2E61'] });
  const look = (r, s) => P.forecastLook(P.parseForecast([r])[0], d(s));
  check('20:13:30, 1S27 can make 20:16:04 at the soonest, 106 s after its time: Delayed', look(S27, '20:13:30'), 'delayed');
  check('...its row: no time, "Delayed"', text(C.forecastRowHtml(P.parseForecast([S27])[0], D('20:13:30'))), '— Portsmouth & Southsea → Brighton Delayed Time not known yet');
  check('...a time 90 s away that it would miss by 50 s: it keeps it', look({ ...S27, expectedClose: D('20:15:05').toISOString(), runSecs: 140 }, '20:13:35'), 'forecast');
  check('...59 s late keeps it, 60 s late is Delayed', [look({ ...S27, expectedClose: D('20:15:05').toISOString() }, '20:13:30'), look({ ...S27, expectedClose: D('20:15:04').toISOString() }, '20:13:30')], ['forecast', 'delayed']);
  check('...more than 90 s from its time and not overdue: "around", standing or not', look({ ...S27, state: 'forecast', expectedClose: D('20:15:01').toISOString(), runSecs: 600 }, '20:13:30'), 'forecast');
  check('...a train the signalling has not seen: Not yet seen, whatever its runSecs', look({ ...S27, standing: undefined }, '20:13:30'), 'notYetSeen');
  check('...an older server (no runSecs): as before', look({ ...S27, runSecs: undefined }, '20:13:30'), 'notYetSeen');
  // 20:30:13. 1S27 has moved and is a closure with 1H54; 2E61 stands in 0012 and 1N55 in 0016, both behind it; 2T59 is behind them.
  const now = '20:30:13', shared = cl('20:32:25', '20:36:55', [['1S27', 'east', 'Portsmouth & Southsea', 'Brighton'], ['1H54', 'west', 'London Victoria', 'Littlehampton']]);
  const T59 = cl('20:39:10', '20:41:40', [['2T59', 'east', 'West Worthing', 'Brighton']]);
  const E61 = fr('2E61', 'Littlehampton', '20:30:12', { closeMin: true, runSecs: 301, ahead: ['1S27'], behind: ['1N55', '2T59'] });
  const N55 = fr('1N55', 'Southampton Central', '20:31:00', { closeMin: true, runSecs: 411, ahead: ['1S27', '2E61'], behind: ['2T59'] });
  const first = l => l.map(x => x.replace(/ (Expected|Closed|Time|In ).*/, ''));
  check('20:30:13: the 20:32 first, then the two behind it, Delayed, then the one behind them', first(list([shared, T59], [E61, N55], now)),
    ['20:32 Portsmouth & Southsea → Brighton London Victoria → Littlehampton', '— Littlehampton → Brighton Delayed', '— Southampton Central → Brighton Delayed', '20:39 West Worthing → Brighton']);
  check('...the first 3 are the first 3 of that order', first(list([shared, T59], [E61, N55], now, 3)).length, 3);
  check('...a time ahead of it on its line that is later than it could come: still after it', first(list([cl('20:37:00', '20:39:00', [['1S27', 'east', 'Portsmouth & Southsea', 'Brighton']])], [E61], now))[0].slice(0, 5), '20:37');
  check('...a time behind it on its line that is sooner than it could come: before it', first(list([cl('20:33:00', '20:35:00', [['2T59', 'east', 'West Worthing', 'Brighton']])], [E61], now)).map(x => x.slice(0, 5)), ['— Lit', '20:33']);
  check('...a train of that number going the other way is not on its line', first(list([cl('20:36:00', '20:38:00', [['1S27', 'west', 'Brighton', 'Portsmouth']])], [E61], now))[0].slice(0, 5), '— Lit');
  check('not seen: no sooner than runSecs from now', first(list([shared], [fr('1N55', 'Southampton Central', '20:31:00', { standing: undefined, runSecs: 301 })], now)).map(x => x.slice(0, 5)), ['20:32', '— Sou']);
  check('not seen, an older server: at its time, as before', first(list([shared], [fr('1N55', 'Southampton Central', '20:31:00', { standing: undefined })], now)).map(x => x.slice(0, 5)), ['— Sou', '20:32']);
  check('rows with a time stay at it', first(list([shared], [{ ...E61, state: 'forecast', expectedClose: D('20:33:00').toISOString(), runSecs: 160 }], now)).map(x => x.slice(0, 5)), ['20:32', '20:33']);
  check('the closure happening now stays first', first(list([cl('20:29:00', '20:31:00', [['1N62', 'west', 'Brighton', 'Chichester']]), shared], [{ ...E61, ahead: [], runSecs: 0 }], now))[0].slice(0, 3), 'Now');
  // The top of the page: a Delayed train never takes the place of a time; with nothing else ahead it is named as delayed.
  const der = (cs, s) => P.derive(P.buildClosures(cs, {}), D(s), 2000);
  check('a Delayed train never takes the place of a time', P.forecastFirst(der([shared], now), P.parseForecast([E61, N55]), d(now)), null);
  check('...with nothing else ahead', P.forecastFirst(der([], now), P.parseForecast([N55]), d(now)).look, 'delayed');
  check('...once its time has passed', [P.forecastFirst(der([], now), P.parseForecast([E61]), d(now)), P.forecastOverdue(P.parseForecast([E61]), d(now)).look], [null, 'delayed']);
}

console.log(`\nAll ${pass + fail} checks: ${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
