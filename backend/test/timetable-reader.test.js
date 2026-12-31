'use strict';
// How the timetable is read (src/schedule-parser.js, with train-type.js and service-kind.js): which records become
// closures, which way, when, and what kind of train. One section per rule; each began as a real fault.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { parseScheduleFile, applyUpdateExtract, getLastParseStats, analyseRoute, estimateCrossingTime } = require('../src/schedule-parser');
const { definitionProblems, loadCrossings } = require('../src/crossing-definitions');
const { londonMinsToDate, londonDateStamp, shiftDateStamp } = require('../src/time-utils');
const { trainTypeOf } = require('../src/train-type');
const { isNonRailService } = require('../src/service-kind');
const { parseRdmJson } = require('../src/ldb-poller');
const { check, done } = require('./check');

const PORTSLADE = loadCrossings().portslade;

// ---- records as Network Rail sends them -----------------------------------------------------
const ALWAYS = { schedule_start_date: '2020-01-01', schedule_end_date: '2035-12-31', schedule_days_runs: '1111111' };
const FUTURE = { ...ALWAYS, schedule_start_date: '2035-01-01' };
const record = (uid, headcode, locations, { stp = 'P', category = 'OO', status = 'P', dates = ALWAYS } = {}) => ({ JsonScheduleV1: {
  transaction_type: 'Create', CIF_train_uid: uid, CIF_stp_indicator: stp, train_status: status, ...dates, atoc_code: 'SN',
  schedule_segment: { signalling_id: headcode, CIF_train_category: category, CIF_power_type: 'EMU',
    CIF_operating_characteristics: '', schedule_location: locations } } });
// One place on a route: arrival, departure, or a passing time.
const L = (tiploc_code, arrival, departure, pass) => ({ tiploc_code, arrival: arrival || undefined, departure: departure || undefined, pass: pass || undefined });

// Reads the records from a file, as the app does (gzipped or plain), and keeps what the reader logged in `said`.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'timetable-reader-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
let files = 0, said = '';
async function read(records, fn, gz) {
  const file = path.join(TMP, `${++files}.jsonl${gz ? '.gz' : ''}`), text = records.map(r => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(file, gz ? zlib.gzipSync(text) : text);
  const log = console.log; said = ''; console.log = (...a) => { said += a.join(' ') + '\n'; };
  try { return await fn(file); } finally { console.log = log; }
}
const parse = (records, config, gz) => read(records, f => parseScheduleFile(f, config), gz);
const update = (records, config, base) => read(records, f => applyUpdateExtract(f, config, base));

(async () => {
  console.log('\nThe kind of train, from its headcode (board and timetable alike)');
  for (const [hc, want] of [['0Z12', 'freight'], ['4O27', 'freight'], ['6M40', 'freight'], ['7Y31', 'freight'],
    ['8Y91', 'freight'], ['5H97', 'ecs'], ['3S93', 'test'], ['1H96', 'passenger'], ['2T94', 'passenger'],
    ['9O12', 'passenger'], ['', 'passenger'], [null, 'passenger'], [undefined, 'passenger']]) {
    check(`${hc} -> ${want}`, trainTypeOf(hc), want);
  }
  check('CIF category EE is ecs whatever the headcode', trainTypeOf('2T94', 'EE'), 'ecs');
  check('category DD (departmental) is read by headcode', trainTypeOf('8Y91', 'DD'), 'freight');
  {
    const route = [L('SHRHMBS', null, null, '1000'), L('HOVE', null, null, '1010')];
    const out = await parse(['8Y91', '0Z12', '4O27'].map((hc, i) => record(`T0000${i}`, hc, route, { category: 'DD' })), { portslade: PORTSLADE }, true);
    const kind = Object.fromEntries(out.portslade.map(t => [t.headcode, t.trainType]));
    for (const hc of ['8Y91', '0Z12', '4O27']) check(`timetable: ${hc} parsed as freight`, kind[hc], 'freight');
  }

  // Rail-replacement buses (category BR, headcode 0B00) were predicted as barrier closures: 237 on Saturday 7 Nov 2026.
  console.log('\nBuses and ships are never closures');
  for (const [what, service, want] of [['category BR (replacement bus)', { category: 'BR' }, true], ['category BS (timetabled bus)', { category: 'BS' }, true],
    ['category SS (ship)', { category: 'SS' }, true], ['status 5 (short-term bus)', { status: '5' }, true], ['status B (permanent bus)', { status: 'B' }, true],
    ['status 4 (ship)', { status: '4' }, true], ['status S (ship)', { status: 'S' }, true], ["board serviceType 'bus'", { serviceType: 'bus' }, true],
    ['ordinary passenger train (OO, P)', { category: 'OO', status: 'P' }, false], ['freight (EN, F)', { category: 'EN', status: 'F' }, false],
    ['empty stock (EE)', { category: 'EE' }, false], ['nothing known: a train', {}, false]]) check(what, isNonRailService(service), want);
  {
    const route = [L('LTLHMPT', null, '0900'), L('SHRHMBS', null, '0930'), L('HOVE', '0940', '0941'), L('BRGHTN', '0950')];
    const bus = { category: 'BR', status: '5' }, config = { portslade: PORTSLADE };
    const base = await parse([
      record('T00001', '1N01', route),                                       // a train
      record('B00001', '0B00', route, { ...bus, stp: 'N' }),                 // replacement bus
      record('B00002', '0B00', route, { category: 'BS', status: 'B' }),      // timetabled bus
      // A train whose day is taken over by a bus OVERLAY of the same UID. The overlay must
      // still win (so the train does not run) and then be dropped (so the bus is not a closure).
      record('T00002', '1N02', route),
      record('T00002', '0B00', route, { ...bus, stp: 'O' })
    ], config);
    // The day's own trains: these run every day, so a parse also keeps the next day's before 10:00 (dated with serviceDate).
    check('only the train survives', base.portslade.filter(t => !t.serviceDate).map(t => t.uid), ['T00001']);
    check('the bus-replaced train is gone too (overlay won, then dropped)', base.portslade.some(t => t.uid === 'T00002'), false);
    check('the drop is logged (three, on the day and on the next)', /dropped 6 bus\/ship/.test(said), true);

    const { trains: after } = await update([
      record('B00003', '0B00', route, { ...bus, stp: 'N' }),                 // new bus
      record('T00001', '0B00', route, { ...bus, stp: 'O' })                  // T00001 bussed
    ], config, base);
    check('a bus added by the update is not a closure', after.portslade.some(t => t.uid === 'B00003'), false);
    check('a train replaced by a bus in the update is gone', after.portslade.some(t => t.uid === 'T00001'), false);

    const svc = o => ({ trainid: '1N03', uid: 'T00003', sta: '2026-11-07T09:35:00', std: '2026-11-07T09:36:00',
      origin: [{ locationName: 'Littlehampton' }], destination: [{ locationName: 'Brighton' }], operator: 'SN', ...o });
    const board = parseRdmJson({ trainServices: [svc(), svc({ trainid: '0B00', uid: 'B1', category: 'BR' }),
      svc({ trainid: '0B00', uid: 'B2', serviceType: 'bus' }), svc({ trainid: '0B00', uid: 'B3', category: 'BS' })] });
    check('board keeps the train, drops all three buses', board.map(t => t.headcode), ['1N03']);
  }

  // TIPLOC records (TI, TA) and Change-en-Route places (CR) are counted, not applied: they change no prediction.
  console.log('\nRecords that are counted, not applied');
  {
    const tiploc = (transaction_type, tiploc_code, tps_description) => ({ TiplocV1: { transaction_type, tiploc_code, tps_description } });
    const out = await parse([
      tiploc('Create', 'NEWTIP1', 'NEW PLACE'),
      record('X12345', '1X12', [L('SOTON', null, '1000'), { ...L('SHRHMBS', null, null, '1030'), location_type: 'LI' },
        { tiploc_code: 'SHRHMBS', location_type: 'CR' }, L('HOVE', '1040')], { category: '' }),
      tiploc('Update', 'HOVE', 'HOVE')
    ], { portslade: PORTSLADE });
    const stats = getLastParseStats();
    check('a train with a CR is still predicted, at the time its other places give',
      out.portslade.filter(t => t.uid === 'X12345').map(t => t.estimatedCrossingTime), ['10:37']);
    check('counted: TI, TA, CR, CR on a train that crosses', [stats.tiInsert, stats.taAmend, stats.crLocations, stats.crOnTraversing], [1, 1, 1, 1]);
  }

  // A station ABSENT from a CIF schedule means the train does not call there. Absence was once reported as "unknown", which
  // gave every Littlehampton–Victoria service the wrong eastbound timing (they carry PSLDAWH but no STHWICK entry at all).
  console.log('\nWhich stations a train calls at');
  {
    const out = await parse([
      record('AAA', 'AAA', [L('SHRHMBS', '0843', '0844'), L('PSLDAWH', '0848', '0848H'), L('HOVE', '0851', '0852')]),
      record('BBB', 'BBB', [L('SHRHMBS', '0843', '0844'), L('STHWICK', '0846', '0846H'), L('PSLDAWH', '0848', '0848H'), L('HOVE', '0851', '0852')]),
      record('CCC', 'CCC', [L('SHRHMBS', '0843', '0844'), L('PSLDAWH', null, null, '0848'), L('HOVE', '0851', '0852')])
    ], { portslade: PORTSLADE }, true);
    const by = Object.fromEntries(out.portslade.map(t => [t.headcode, t]));
    check('calls Portslade (arr/dep present)', by.AAA.callsAtStation, true);
    check('Southwick ABSENT ⇒ does not call there (not unknown)', by.AAA.callsAtApproach, false);
    check('calls both', by.BBB.callsAtApproach, true);
    check('passes Portslade (pass only) ⇒ does not call', by.CCC.callsAtStation, false);

    // A station per direction (Yapton: no station at the crossing; up trains leave Barnham, down trains Ford).
    const yapton = { name: 'Y', road: 'R', timing: {}, schedule: {
      tiploc_station: { up: 'BRHM', down: 'FORD' }, tiplocsBefore: { up: ['BRHM'], down: ['FORD'] },
      interpolation: { up: { from: 'BRHM', to: 'FORD', fraction: 0.5 }, down: { from: 'FORD', to: 'BRHM', fraction: 0.5 } } } };
    const y = await parse([
      record('1U01', '1U01', [L('BRHM', '1000', '1002'), L('FORD', '1006', '1007')]),
      record('1U02', '1U02', [L('BRHM', null, null, '1000'), L('FORD', '1004', '1005')]),
      record('1D01', '1D01', [L('FORD', '1000', '1001'), L('BRHM', '1005', '1007')]),
      record('1D02', '1D02', [L('FORD', null, null, '1000'), L('BRHM', '1004', '1006')])
    ], { yapton }, true);
    const stops = hc => y.yapton.filter(t => t.headcode === hc).map(t => `${t.direction} ${t.callsAtStation}`).join();
    check('per-direction station: up calls Barnham ⇒ stopping', stops('1U01'), 'up true');
    check('per-direction station: up passes Barnham (calls Ford, the OTHER direction\'s station) ⇒ not stopping', stops('1U02'), 'up false');
    check('per-direction station: down calls Ford ⇒ stopping', stops('1D01'), 'down true');
    check('per-direction station: down passes Ford (calls Barnham) ⇒ not stopping', stops('1D02'), 'down false');
  }

  // A train that starts or terminates at the crossing's own station, crossing on its way, has no timing point on that
  // side and used to be dropped (schedule.stationSide, 12 Nov 2026).
  console.log('\nTrains that start or end at the crossing\'s own station');
  const sched = PORTSLADE.schedule, { stationSide, ...without } = sched;
  const legs = (locs, s = sched) => analyseRoute(locs, s).legs.map(l => `${l.direction} ${l.from.tiploc}>${l.to.tiploc} @${estimateCrossingTime(l, s.interpolation)}`).join();
  {
    check('Portslade definition says stationSide west', stationSide, 'west');
    check('starts at Portslade, goes west: crosses, at its departure time',
      legs([L('PSLDAWH', null, '1000'), L('FSHRSGT', '1002', '1002H'), L('SHRHMBS', '1006', '1007'), L('WORTHNG', '1015')]), 'west PSLDAWH>FSHRSGT @600');
    check('arrives from the west, terminates at Portslade: crosses, at its arrival time',
      legs([L('WORTHNG', null, '1000'), L('SHRHMBS', '1008', '1009'), L('STHWICK', '1012', '1012H'), L('PSLDAWH', '1016')]), 'east STHWICK>PSLDAWH @616');
    check('starts at Portslade, goes east: does not cross',
      analyseRoute([L('PSLDAWH', null, '1000'), L('ALDTON', '1002', '1002H'), L('HOVE', '1005')], sched).traverses, false);
    check('arrives from the east, terminates at Portslade: does not cross',
      analyseRoute([L('BRGHTN', null, '1000'), L('HOVE', '1004', '1005'), L('PSLDAWH', '1008')], sched).traverses, false);
    // The station is consulted only when the lists alone find nothing: a through train is unchanged.
    const through = [L('BRGHTN', null, '1000'), L('HOVE', '1004', '1005'), L('PSLDAWH', '1008', '1008H'), L('FSHRSGT', '1010', '1010H'), L('SHRHMBS', '1014', '1015')];
    check('a through train calling at Portslade is untouched', legs(through), legs(through, without));
    check('...and still brackets on HOVE', /^west HOVE>/.test(legs(through)), true);
    check('without stationSide the starter is still dropped (the old behaviour)',
      analyseRoute([L('PSLDAWH', null, '1000'), L('FSHRSGT', '1002'), L('SHRHMBS', '1006')], without).traverses, false);
    check('a stationSide that is not a slot is a definition problem',
      definitionProblems({ ...PORTSLADE, schedule: { ...sched, stationSide: 'north' } }).some(p => /stationSide/.test(p)), true);
  }

  // A train that leaves late in the evening and crosses just after midnight lands on the NEXT day; it is neither dropped
  // nor folded back onto today.
  console.log('\nTrains that cross just after midnight');
  {
    const cfg = { tiplocsBefore: { east: ['SHRHMBS'], west: ['HOVE'] },
      interpolation: { east: { from: 'SHRHMBS', to: 'HOVE', fraction: 0.7 }, west: { from: 'HOVE', to: 'SHRHMBS', fraction: 0.3 } } };
    const run = (from, dep, to, arr) => { const r = analyseRoute([L(from, null, dep), L(to, arr)], cfg); return [r.traverses && r.direction, estimateCrossingTime(r, cfg.interpolation)]; };
    const [dir, mins] = run('SHRHMBS', '2355', 'HOVE', '0010');
    check('eastbound 23:55 -> 00:10: crosses east, 1,445.5 minutes into the day', [dir, mins], ['east', 1445.5]);
    const at = londonMinsToDate(mins), london = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' });
    const p = Object.fromEntries(london.formatToParts(at).map(x => [x.type, x.value]));
    check('...which is hour 00 of the next calendar day', [`${p.year}-${p.month}-${p.day}`, p.hour], [shiftDateStamp(londonDateStamp(), 1), '00']);
    check('1,440 minutes is midnight at the START of the next day', londonMinsToDate(1440, '2026-11-17').toISOString(), '2026-11-18T00:00:00.000Z');
    check('a daytime train is unaffected', run('SHRHMBS', '1000', 'HOVE', '1010'), ['east', 607]);
    check('westbound 23:55 -> 00:10: crosses west, 1,439.5', run('HOVE', '2355', 'SHRHMBS', '0010'), ['west', 1439.5]);
  }

  // Which version of a train runs today is decided per TRAIN, before any crossing is consulted (noteRank / collectWinners).
  // Two made-up crossings on different stretches of line, so the rule is shown to be crossing-neutral:
  //   alpha — Portslade's own definition (between HOVE and SHRHMBS)
  //   beta  — the same definition moved to between BRHM and FORD, with no station settings
  // Regression for 12 Nov 2026: a location-less STP cancellation and a replacement that did not cross were both discarded
  // before the STP contest, so the permanent schedule won by default.
  console.log('\nThe version of a train that runs today is decided before any crossing');
  {
    const beta = { ...PORTSLADE, schedule: {
      tiplocsBefore: { east: ['BRHM', 'CHCHSTR', 'SBOURNE', 'EMSWTH', 'HAVANT'], west: ['FORD', 'LTLHMJN', 'LTLHMPT', 'WORTHNG', 'SHRHMBS', 'FSHRSGT', 'PSLDAWH', 'HOVE', 'BRGHTN'] },
      interpolation: { east: { from: 'BRHM', to: 'FORD', fraction: 0.5 }, west: { from: 'FORD', to: 'BRHM', fraction: 0.5 } } } };
    const config = { alpha: PORTSLADE, beta };
    // `h` = start hour. Brighton → Havant crosses alpha then beta; Littlehampton → Havant beta only; Brighton → Lewes neither.
    const brightonHavant = h => [L('BRGHTN', null, `${h}00`), L('HOVE', `${h}03`, `${h}04`), L('SHRHMBS', `${h}12`, `${h}13`), L('FORD', `${h}30`, `${h}31`), L('BRHM', `${h}35`, `${h}36`), L('HAVANT', `${h}55`)];
    const littlehamptonHavant = h => [L('LTLHMPT', null, `${h}10`), L('FORD', `${h}14`, `${h}15`), L('BRHM', `${h}19`, `${h}20`), L('HAVANT', `${h}40`)];
    const brightonLewes = h => [L('BRGHTN', null, `${h}00`), L('FALMER', `${h}06`, `${h}07`), L('LEWES', `${h}14`)];
    const O = { stp: 'O' }, cancel = (uid, hc, dates = ALWAYS) => record(uid, hc, [], { stp: 'C', dates });   // as CIF issues them: no locations
    const at = (trains, crossing, uid) => (trains[crossing] || []).filter(t => t.uid === uid).map(t => `${t.stp}@${t.estimatedCrossingTime}`).join(',') || 'none';

    const base = await parse([
      cancel('U00001', '1A01'),                                        // the cancellation comes FIRST in the file
      record('U00001', '1A01', brightonHavant('10')),
      record('U00002', '1A02', brightonHavant('11')),
      record('U00002', '1A02', littlehamptonHavant('11'), O),          // replacement: beta only
      record('U00003', '1A03', brightonHavant('12')),
      record('U00003', '1A03', brightonHavant('13'), O),               // replacement: both, retimed
      record('U00004', '1A04', brightonHavant('14')),                  // control: untouched
      record('U00005', '1A05', brightonHavant('15')),
      record('U00005', '1A05', brightonLewes('15'), { ...O, dates: FUTURE }),   // not active today: no effect
      cancel('U00006', '1A06', FUTURE),                                // future cancellation: no effect today
      record('U00006', '1A06', brightonHavant('16')),
      record('U00007', '1A07', brightonHavant('17')),                  // withdrawn later, by the update
      record('U00008', '1A08', brightonHavant('18')),
      record('U00008', '1A08', brightonLewes('18'), O)                 // replacement: crosses neither
    ], config);
    const stats = getLastParseStats();
    for (const [what, crossing, uid, want] of [
      ['cancelled (C listed before P): gone from alpha', 'alpha', 'U00001', 'none'],
      ['cancelled (C listed before P): gone from beta', 'beta', 'U00001', 'none'],
      ['replaced via Littlehampton: gone from alpha, which it no longer crosses', 'alpha', 'U00002', 'none'],
      ['replaced via Littlehampton: beta has the REPLACEMENT', 'beta', 'U00002', 'O@11:18'],
      ['replaced on the same route, retimed: alpha has the replacement', 'alpha', 'U00003', 'O@13:07'],
      ['replaced on the same route, retimed: beta has the replacement', 'beta', 'U00003', 'O@13:34'],
      ['control: alpha keeps it', 'alpha', 'U00004', 'P@14:07'],
      ['control: beta keeps it', 'beta', 'U00004', 'P@14:34'],
      ['a replacement not active today changes nothing (alpha)', 'alpha', 'U00005', 'P@15:07'],
      ['a cancellation not active today changes nothing (beta)', 'beta', 'U00006', 'P@16:34'],
      ['replaced by a route crossing neither: gone from alpha', 'alpha', 'U00008', 'none'],
      ['replaced by a route crossing neither: gone from beta', 'beta', 'U00008', 'none']]) check(what, at(base, crossing, uid), want);
    check('withdrawn traversals counted: 1A01×2, 1A02×1, 1A08×2', stats.withdrawnCount, 5);
    check('reasons recorded', stats.withdrawn.map(w => `${w.headcode}:${w.crossingId}:${w.by}`).sort().join(' '),
      '1A01:alpha:cancelled 1A01:beta:cancelled 1A02:alpha:replaced 1A08:alpha:replaced 1A08:beta:replaced');
    check('the results object still has exactly the two crossings as keys', Object.keys(base), ['alpha', 'beta']);

    // The update extract follows the same rule, starting from the full parse's winners.
    const { trains: after, stats: u } = await update([
      record('U00007', '1A07', brightonLewes('17'), O),                // replacement crossing neither → withdraw
      record('U00002', '1A02', brightonHavant('11')),                  // lower than the base's O → no resurrection
      cancel('U00004', '1A04')                                         // a plain cancellation, as before
    ], config, base);
    for (const [what, trains, crossing, uid, want] of [
      ['update: non-crossing replacement withdraws it from alpha', after, 'alpha', 'U00007', 'none'],
      ['update: ...and from beta', after, 'beta', 'U00007', 'none'],
      ['update: a lower-ranked P does not bring back 1A02 at alpha', after, 'alpha', 'U00002', 'none'],
      ['update: 1A02 at beta is still the replacement', after, 'beta', 'U00002', 'O@11:18'],
      ['update: cancellation still works (alpha)', after, 'alpha', 'U00004', 'none'],
      ['update: cancellation still works (beta)', after, 'beta', 'U00004', 'none'],
      ['update: untouched trains survive', after, 'alpha', 'U00003', 'O@13:07'],
      ['base is not mutated by the update', base, 'alpha', 'U00007', 'P@17:07']]) check(what, at(trains, crossing, uid), want);
    check('update: stats count trains, not traversals', [u.cancelled, u.replaced], [1, 1]);
  }

  done();
})().catch(e => { console.error(e); process.exit(1); });
