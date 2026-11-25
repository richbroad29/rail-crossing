'use strict';
// callsAt(): a station ABSENT from a CIF schedule means the train does not call there.
// Absence was previously reported as "unknown", which made every Littlehampton–Victoria
// service fall back to the wrong eastbound timing class (they carry PSLDAWH but no
// STHWICK entry at all). Shapes below are taken from the real extract.
const { parseScheduleFile } = require('../src/schedule-parser');
const path = require('path');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  if (actual === expected) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${actual}\n          expected: ${expected}`); fail++; }
}

// callsAt is internal; exercise it through buildCrossingEntry via a tiny synthetic feed.
const os = require('os'), fs = require('fs'), zlib = require('zlib');
const cfg = {
  t: {
    name: 'T', road: 'R',
    schedule: {
      tiploc_station: 'PSLDAWH',
      tiploc_approach_call: 'STHWICK',
      tiplocsBefore: { east: ['SHRHMBS'], west: ['HOVE'] },
      interpolation: { east: { from: 'SHRHMBS', to: 'HOVE', fraction: 0.7 },
                       west: { from: 'HOVE', to: 'SHRHMBS', fraction: 0.3 } }
    },
    timing: {}
  }
};
const sched = (id, locs) => JSON.stringify({ JsonScheduleV1: {
  CIF_train_uid: id, schedule_start_date: '2000-01-01', schedule_end_date: '2099-01-01',
  schedule_days_runs: '1111111', transaction_type: 'Create', CIF_stp_indicator: 'P',
  train_status: 'P', schedule_segment: { signalling_id: id, CIF_train_category: 'OO',
    schedule_location: locs } } });
const L = (tiploc, arr, dep, pas) => ({ tiploc_code: tiploc, record_identity: 'LI',
  arrival: arr || undefined, departure: dep || undefined, pass: pas || undefined });

(async () => {
  const file = path.join(os.tmpdir(), `cp-test-${process.pid}.json.gz`);
  fs.writeFileSync(file, zlib.gzipSync([
    // calls Portslade, Southwick absent entirely  → the 1H Victoria pattern
    sched('AAA', [L('SHRHMBS','0843','0844'), L('PSLDAWH','0848','0848H'), L('HOVE','0851','0852')]),
    // calls both                                     → the 2Y local pattern
    sched('BBB', [L('SHRHMBS','0843','0844'), L('STHWICK','0846','0846H'),
                  L('PSLDAWH','0848','0848H'), L('HOVE','0851','0852')]),
    // passes Portslade without calling
    sched('CCC', [L('SHRHMBS','0843','0844'), L('PSLDAWH',null,null,'0848'), L('HOVE','0851','0852')]),
  ].join('\n')));

  const out = await parseScheduleFile(file, cfg);
  const by = Object.fromEntries((out.t || []).map(t => [t.headcode, t]));
  fs.unlinkSync(file);

  check('calls Portslade (arr/dep present)', by.AAA && by.AAA.callsAtStation, true);
  check('Southwick ABSENT ⇒ does not call there (not unknown)', by.AAA && by.AAA.callsAtApproach, false);
  check('calls both', by.BBB && by.BBB.callsAtApproach, true);
  check('passes Portslade (pass only) ⇒ does not call', by.CCC && by.CCC.callsAtStation, false);

  // A station per direction (Yapton: no station at the crossing; up trains leave Barnham, down trains Ford).
  const ycfg = { y: { name: 'Y', road: 'R', timing: {}, schedule: {
    tiploc_station: { up: 'BRHM', down: 'FORD' },
    tiplocsBefore: { up: ['BRHM'], down: ['FORD'] },
    interpolation: { up: { from: 'BRHM', to: 'FORD', fraction: 0.5 }, down: { from: 'FORD', to: 'BRHM', fraction: 0.5 } } } } };
  const yfile = path.join(os.tmpdir(), `cp-test-y-${process.pid}.json.gz`);
  fs.writeFileSync(yfile, zlib.gzipSync([
    sched('1U01', [L('BRHM','1000','1002'), L('FORD','1006','1007')]),          // up, calls Barnham
    sched('1U02', [L('BRHM',null,null,'1000'), L('FORD','1004','1005')]),       // up, passes Barnham, calls Ford
    sched('1D01', [L('FORD','1000','1001'), L('BRHM','1005','1007')]),          // down, calls Ford
    sched('1D02', [L('FORD',null,null,'1000'), L('BRHM','1004','1006')]),       // down, passes Ford, calls Barnham
  ].join('\n')));
  const yout = await parseScheduleFile(yfile, ycfg);
  const yby = Object.fromEntries((yout.y || []).map(t => [t.headcode, t]));
  fs.unlinkSync(yfile);
  check('per-direction station: up calls Barnham ⇒ stopping', yby['1U01'] && yby['1U01'].direction + ' ' + yby['1U01'].callsAtStation, 'up true');
  check('per-direction station: up passes Barnham (calls Ford, the OTHER direction\'s station) ⇒ not stopping', yby['1U02'] && yby['1U02'].callsAtStation, false);
  check('per-direction station: down calls Ford ⇒ stopping', yby['1D01'] && yby['1D01'].direction + ' ' + yby['1D01'].callsAtStation, 'down true');
  check('per-direction station: down passes Ford (calls Barnham) ⇒ not stopping', yby['1D02'] && yby['1D02'].callsAtStation, false);

  console.log();
  if (fail > 0) { console.error(`${fail} FAILED, ${pass} passed`); process.exit(1); }
  else { console.log(`All ${pass} tests passed.`); }
})().catch(e => { console.error('Test runner error:', e); process.exit(1); });
