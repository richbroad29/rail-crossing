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
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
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
  check('overdue rows: any', [P.forecastOverdue(f), P.forecastOverdue(m)], [false, true]);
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

console.log(`\nAll ${pass + fail} checks: ${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
