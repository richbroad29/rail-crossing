'use strict';
// The release check's pieces (tools/server-run/lib.js; Rich 14 Dec 2026: run once per group of crossings released
// together). The whole check runs the real server for 30 min, so it is proved by running it (crossing-launch Stage 9),
// not here; these are the parts a fault would hide in: nothing leaves the machine, the clock, the frames as the live
// feed delivered them, the real barrier's closures, the log's fault lines, and every gate of the verdict.
// usage: node test/server-run.test.js
const net = require('net'), fs = require('fs'), os = require('os'), path = require('path');
const { guardNetwork, shiftedDate, framesFrom, barrierClosures, logFaults, verdict } = require('../tools/server-run/lib');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const connectTo = o => new Promise(res => {
  const s = net.connect(o);
  s.on('connect', () => { s.destroy(); res('connected'); });
  s.on('error', e => res(`${e.code}: ${e.message}`));
});

(async () => {
  console.log('A. nothing leaves the machine');
  {
    const srv = net.createServer(s => s.end()); await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'server-run-test-')), 's.sock');
    const usrv = net.createServer(s => s.end()); await new Promise(r => usrv.listen(sock, r));
    const seen = [];
    const g = guardNetwork(net, k => seen.push(k));
    try {
      check('this machine (127.0.0.1): let through', await connectTo({ host: '127.0.0.1', port: srv.address().port }), 'connected');
      check('a local socket file: let through', await connectTo({ path: sock }), 'connected');
      check('another host: refused, said plainly', await connectTo({ host: 'api1.raildata.org.uk', port: 443 }),
        'ECONNREFUSED: server-run: outbound connection to api1.raildata.org.uk:443 blocked');
      await connectTo({ host: 'api1.raildata.org.uk', port: 443 });
      await connectTo({ host: '10.0.0.1', port: 61618 });
      check('each refused connection counted, reported once per host', [g.blocked, seen],
        [{ 'api1.raildata.org.uk:443': 2, '10.0.0.1:61618': 1 }, ['api1.raildata.org.uk:443', '10.0.0.1:61618']]);
      const https = require('https');
      const viaHttps = await new Promise(res => https.get('https://example.com/', () => res('answered')).on('error', e => res(e.code)));
      check('https goes through the same door: refused', viaHttps, 'ECONNREFUSED');
    } finally { g.restore(); srv.close(); usrv.close(); }
  }

  console.log('B. the clock');
  {
    const target = Date.parse('2026-12-07T07:30:00Z');
    const D = shiftedDate(Date, target);
    check('now = the recorded moment (to the second)', Math.round(D.now() / 1000), target / 1000);
    check('new Date() too', Math.round(new D().getTime() / 1000), target / 1000);
    check('a given time is that time', new D(0).toISOString(), '1970-01-01T00:00:00.000Z');
    check('a Date made elsewhere still passes instanceof', new Date() instanceof D, true);
    check('parse and UTC unchanged', [D.parse('2026-12-07T07:30:00Z'), D.UTC(2026, 11, 7, 7, 30)], [target, target]);
  }

  console.log('C. the frames, as the live feed delivered them');
  {
    const ca = (rx, area, from, to, d) => JSON.stringify({ rx, type: 'CA_MSG', msg_type: 'CA', area_id: area, time: String(Date.parse(rx) - 1000), from, to, descr: d });
    const ct = (rx, area) => JSON.stringify({ rx, type: 'CT_MSG', msg_type: 'CT', area_id: area, time: String(Date.parse(rx)), report_time: '0730' });
    const sf = (ts, area, addr, data) => JSON.stringify({ ts, feedTime: ts.slice(0, 19) + '.000Z', area, msgType: 'SF', address: addr, data });
    const T = s => `2026-12-07T07:${s}Z`;
    const td = [ca(T('29:59.000'), 'BM', 'A001', 'A003', '1N08'), ca(T('30:01.100'), 'BM', 'BH72', 'BH74', '1N08'), ct(T('30:01.100'), 'LA'),
      ca(T('30:01.100'), 'SS', '0206', '0204', '2G72'), ca(T('30:05.000'), 'TB', '0857', '0859', '1C11'), '{"broken', ca(T('31:00.000'), 'BM', 'X', 'Y', 'LATE')];
    const sc = [sf(T('30:01.100'), 'BM', '09', '20'), sf(T('30:02.000'), 'X7', '1E', 'AD'), sf(T('30:03.500'), 'BM', '09', '60')];
    const { frames, berth, barrier } = framesFrom(td, sc, ['BM', 'LA', 'TB'], ['BM'], Date.parse(T('30:00.000')), Date.parse(T('31:00.000')));
    check('counts: the crossings\' areas in the stretch only (not SS, not before or at its end, not a broken line)', [berth, barrier], [3, 2]);
    check('one frame per receive time, in order', frames.map(f => new Date(f.ms).toISOString().slice(14, 23)), ['30:01.100', '30:03.500', '30:05.000']);
    check('a frame carries every message received at that moment, berth and barrier together',
      JSON.parse(frames[0].body).map(w => Object.keys(w)[0]), ['CA_MSG', 'CT_MSG', 'SF_MSG']);
    check('a berth message as the feed sent it (no rx, no type)', JSON.parse(frames[0].body)[0],
      { CA_MSG: { msg_type: 'CA', area_id: 'BM', time: String(Date.parse(T('30:00.100'))), from: 'BH72', to: 'BH74', descr: '1N08' } });
    check('a barrier message as the feed sent it (its signalling time, area, address, data)', JSON.parse(frames[1].body)[0],
      { SF_MSG: { time: String(Date.parse(T('30:03.000'))), area_id: 'BM', address: '09', data: '60', msg_type: 'SF' } });
  }

  console.log('D. the real barrier\'s closures');
  {
    const b = (ts, phase, code = 'YN') => JSON.stringify({ ts, crossing: code, phase });
    const lines = [b('2026-12-07T07:33:10Z', 'LOWER_START'), b('2026-12-07T07:33:20Z', 'CLOSED'), b('2026-12-07T07:33:15Z', 'LOWER_START', 'XX'),
      b('2026-12-07T07:35:35Z', 'RAISE_START'), b('2026-12-07T07:35:41Z', 'OPEN'), b('2026-12-07T07:36:42Z', 'LOWER_START')];
    check('down at the up bit going off, up at the raise starting; another crossing and an unfinished one left out',
      barrierClosures(lines, 'YN').map(c => [new Date(c.down).toISOString().slice(11, 19), new Date(c.up).toISOString().slice(11, 19)]), [['07:33:10', '07:35:35']]);
    const two = [...lines, b('2026-12-07T07:36:50Z', 'CLOSED'), b('2026-12-07T07:38:00Z', 'RAISE_START'), b('2026-12-07T07:40:00Z', 'LOWER_START'), b('2026-12-07T07:40:09Z', 'CLOSED'), b('2026-12-07T07:42:00Z', 'RAISE_START')], at = since => barrierClosures(two, 'YN', Date.parse(since)).map(c => new Date(c.down).toISOString().slice(11, 19));
    check('a server listening from 07:36 first trusts the signal in that closure: only the next one is held to it', at('2026-12-07T07:36:00Z'), ['07:40:00']);
    check('started while the barrier was already down: the same', at('2026-12-07T07:36:55Z'), []);
  }

  console.log('E. the server log');
  {
    const l = logFaults(['  LDB poll failed for PLD: server-run: outbound connection to api1.raildata.org.uk:443 blocked', 'Darwin board: logger not answering (x)',
      'API error: TypeError: state.getLiveTrains is not a function', 'Crossing registered: yapton', '[yapton] shadow berth-first fault in berth (#1): Error: x',
      'CIF update failed (keeping current predictions): e2e']);
    check('faults found, the run\'s own noise counted apart', [l.faults.length, l.expected],
      [2, { 'LDB poll failed': 1, 'logger not answering': 1, 'CIF update failed': 1 }]);
  }

  console.log('F. the verdict');
  {
    const defs = { yapton: { liveBarrier: { crossing: 'YN' } }, portslade: {} };
    const good = () => ({ up: true, exitedEarly: null,
      pages: { yapton: { codes: { 200: 180 }, polls: 180, unavailableAfterStart: 0 }, portslade: { codes: { 200: 180 }, polls: 180, unavailableAfterStart: 0 } },
      codes: { '/crossing/yapton 200': 180, '/crossing/yapton/live 404': 30, '/crossing/portslade/live 200': 30, '/map 200': 180 },
      notOffered: { '/crossing/yapton/live': true },
      streams: { '/crossing/yapton/stream': { code: 200, type: 'text/event-stream', firstSnapshotMs: 3, longestSilenceMs: 11e3, drops: 0 },
        '/map/stream': { code: 200, type: 'text/event-stream', firstSnapshotMs: 4, longestSilenceMs: 45e3, drops: 0 } },
      log: { faults: [], expected: {} }, barrier: { yapton: { closures: [{ at: '07:33:10', polls: 14, closedPolls: 14 }] } } });
    const failed = r => verdict(r, defs).gates.filter(g => !g.ok).map(g => g.name);
    check('the 30-minute Yapton run\'s figures: PASS', verdict(good(), defs).pass, true);
    const cases = [
      ['the server stopped by itself', r => { r.exitedEarly = 'exit 1'; }, ['start']],
      ['a page answered 500', r => { r.pages.yapton.codes = { 200: 179, 500: 1 }; }, ['pages']],
      ['"unavailable" after start-up', r => { r.pages.portslade.unavailableAfterStart = 2; }, ['pages']],
      ['/live 404 without "Not offered" (a missing route, not a decision)', r => { delete r.notOffered['/crossing/yapton/live']; }, ['errors']],
      ['/live 500', r => { r.codes['/crossing/yapton/live 500'] = 1; }, ['errors']],
      ['a failed request', r => { r.codes['/health ERR:timeout'] = 1; }, ['errors']],
      ['a crossing stream silent 31 s', r => { r.streams['/crossing/yapton/stream'].longestSilenceMs = 31e3; }, ['streams']],
      ['the map stream silent 89 s: fine', r => { r.streams['/map/stream'].longestSilenceMs = 89e3; }, []],
      ['the map stream silent 91 s', r => { r.streams['/map/stream'].longestSilenceMs = 91e3; }, ['streams']],
      ['no snapshot', r => { r.streams['/map/stream'].firstSnapshotMs = null; }, ['streams']],
      ['a stream dropped', r => { r.streams['/crossing/yapton/stream'].drops = 1; }, ['streams']],
      ['a fault line in the log', r => { r.log.faults = ['API error: TypeError: x']; }, ['log']],
      ['the page not CLOSED in one poll while the barrier was down', r => { r.barrier.yapton.closures[0].closedPolls = 13; }, ['barrier']],
      ['no real closure to check (a short or quiet stretch): not a pass', r => { r.barrier.yapton.closures = []; }, ['barrier']]
    ];
    for (const [label, f, want] of cases) { const r = good(); f(r); check(label, failed(r), want); }
  }

  console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nAll ${pass} checks passed.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
