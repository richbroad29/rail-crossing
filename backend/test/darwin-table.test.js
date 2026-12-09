'use strict';
// darwin-table.js (Yapton ticket 25, part 1): the Darwin logger's table of every station's latest forecast and actual
// departure, per train, rebuilt from the logger's own hourly files when it restarts, and the answer it gives the app.
// Real case: 1N16 on Fri 4 Dec 2026, booked to leave Ford 09:20:30 (working time), 10 min late; Darwin's messages about
// it as the logger wrote them (test/fixtures/darwin-1n16-2026-12-04.jsonl.gz, 133 lines, 04:25 to 09:31 UTC = London).
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib'), http = require('http');
const T = require('../src/darwin-table');
const L = require('../src/darwin-logger');

let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`); }
}
console.log('\ndarwin-table\n');

const RID = '202612047188585';
const lines = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'darwin-1n16-2026-12-04.jsonl.gz'))).toString().trim().split('\n');
const upTo = iso => lines.filter(l => JSON.parse(l).rx <= iso);
const feed = (table, ls) => { for (const l of ls) { const j = JSON.parse(l); table.apply(j.d, Date.parse(j.rx)); } };
const fordRow = (a) => ((a.stations.FORD || []).find(r => r.rid === RID) || null);
const AT_0915 = Date.parse('2026-12-04T09:15:30Z');

(async () => {
  // ---- the table, fed live ----
  {
    const t = new T.DarwinTable();
    feed(t, upTo('2026-12-04T09:15:30Z'));
    const r = fordRow(t.answer(['FORD'], 0));
    check('1N16 at 09:15: its Ford row is Darwin\'s latest forecast (09:30), booked 09:20:30 working / 09:20 public',
      r && { uid: r.uid, ssd: r.ssd, booked: r.booked, ptd: r.ptd, et: r.et, at: r.at, delayed: r.delayed },
      { uid: 'G88585', ssd: '2026-12-04', booked: '09:20:30', ptd: '09:20', et: '09:30', at: null, delayed: false });
    feed(t, lines.filter(l => JSON.parse(l).rx > '2026-12-04T09:15:30Z'));
    const r2 = fordRow(t.answer(['FORD'], 0));
    check('  ...then its actual departure (09:30, TRUST at 09:31:30) arrives beside the last forecast', r2 && [r2.et, r2.at], ['09:29', '09:30']);
    check('  ...its first stop (Brighton, 08:43) has a row too; Littlehampton, where it does not call, has none',
      [((t.answer(['BRGHTN'], 0).stations.BRGHTN || []).find(r => r.rid === RID) || {}).booked, (t.answer(['LTLHMPT'], 0).stations.LTLHMPT || []).some(r => r.rid === RID)], ['08:43', false]);
  }

  // ---- a restart: the table rebuilt from the logger's own hourly files gives the same answer ----
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'darwintab-'));
    const ls = upTo('2026-12-04T09:15:30Z');
    // As the logger writes them: one file per UTC hour; a restart in the 08Z hour makes a second file (-2) for it.
    const w1 = new L.HourlyWriter(dir), w2 = new L.HourlyWriter(dir);
    const cut = ls.findIndex(l => JSON.parse(l).rx > '2026-12-04T08:30:00Z');
    for (const l of ls.slice(0, cut)) w1.write(l + '\n', Date.parse(JSON.parse(l).rx));
    await w1.close();
    for (const l of ls.slice(cut)) w2.write(l + '\n', Date.parse(JSON.parse(l).rx));
    await w2.close();
    check('the fixture is written as the logger would: hourly files, the restart hour twice', fs.readdirSync(dir).filter(f => f.includes('T08Z')).sort(),
      ['darwin-2026-12-04T08Z-2.jsonl.br', 'darwin-2026-12-04T08Z.jsonl.br']);
    check('files are read hour by hour, the base file of an hour before its -2', T.logFiles(dir, Date.parse('2026-12-04T07:00:00Z')).map(f => path.basename(f)),
      ['darwin-2026-12-04T07Z.jsonl.br', 'darwin-2026-12-04T08Z.jsonl.br', 'darwin-2026-12-04T08Z-2.jsonl.br', 'darwin-2026-12-04T09Z.jsonl.br']);
    const live = new T.DarwinTable(); feed(live, ls);
    const re = new T.DarwinTable();
    const got = await T.rebuild(re, dir, AT_0915);
    check('rebuilt: every line read back', got.lines, ls.length);
    check('rebuilt: 1N16\'s Ford row is what the live table held at 09:15 (forecast 09:30)', fordRow(re.answer(['FORD'], 0)), fordRow(live.answer(['FORD'], 0)));
    check('rebuilt: every station\'s rows are the same as the live table\'s', JSON.stringify(re.answer(re.tpls(), 0).stations), JSON.stringify(live.answer(live.tpls(), 0).stations));
    // A file the logger was still writing when it stopped ends at its last flush: read up to there, no failure.
    const last = path.join(dir, 'darwin-2026-12-04T09Z.jsonl.br'), buf = fs.readFileSync(last);
    fs.writeFileSync(last, buf.subarray(0, Math.floor(buf.length / 2)));
    const cutT = new T.DarwinTable(), got2 = await T.rebuild(cutT, dir, AT_0915);
    check('a file cut short is read up to where it ends (fewer lines, no failure)', got2.lines > 0 && got2.lines < ls.length, true);
    check('files older than the rebuild window are not read', (await T.rebuild(new T.DarwinTable(), dir, Date.parse('2026-12-05T20:00:00Z'), 30)).files, 0);
    const early = await T.rebuild(new T.DarwinTable(), dir, Date.parse('2026-12-04T08:10:00Z'));
    check('nor hours or lines after the moment rebuilt for (a replay holds later ones): 04Z-08Z, the 08Z hour\'s two files', [early.files, early.lines], [6, ls.filter(l => JSON.parse(l).rx <= '2026-12-04T08:10:00Z').length]);
  }

  // ---- what changed since the app last asked ----
  {
    const t = new T.DarwinTable(), ls = upTo('2026-12-04T09:15:30Z');
    feed(t, ls.slice(0, 60));
    const a1 = t.answer(['FORD', 'BRHM', 'NOWHERE'], 0);
    check('first ask (since 0): every asked station that has rows; a station with none is left out', Object.keys(a1.stations).sort(), ['BRHM', 'FORD']);
    const a2 = t.answer(['FORD', 'BRHM'], a1.seq);
    check('asked again with nothing new: no stations', Object.keys(a2.stations), []);
    feed(t, ls.slice(60));
    const a3 = t.answer(['FORD', 'BRHM'], a1.seq);
    check('after new messages: the stations whose rows changed, in full', 'FORD' in a3.stations && a3.stations.FORD.length >= 1, true);
    check('every answer names the logger run (a restarted logger: the app asks from 0 again)', typeof a1.run === 'string' && a1.run === a3.run, true);
  }

  // ---- the forecast fields ----
  {
    const t = new T.DarwinTable();
    const msg = (dep, ts = '2026-12-04T10:00:00+00:00') => ({ ts, uR: { TS: { rid: 'R1', uid: 'U1', ssd: '2026-12-04', Location: { tpl: 'BRHM', wtd: '10:05', ptd: '10:05', dep } } } });
    const row = () => t.answer(['BRHM'], 0).stations.BRHM[0];
    t.apply(msg({ et: '10:12', delayed: 'true' }), 1);
    check('"delayed" (Darwin: unknown delay) is kept with its forecast', [row().et, row().delayed], ['10:12', true]);
    t.apply(msg({ at: '10:13' }), 2);
    check('an actual keeps the last forecast beside it', [row().et, row().at, row().delayed], ['10:12', '10:13', false]);
    t.apply(msg({ et: '10:14', atRemoved: 'true' }), 3);
    check('atRemoved: the actual is taken back, the new forecast stands', [row().et, row().at], ['10:14', null]);
    t.apply({ ts: 'x', uR: { TS: { rid: 'R2', uid: 'U2', ssd: '2026-12-04', Location: { tpl: 'BRHM', wtp: '10:07', pass: { et: '10:07' } } } } }, 4);
    check('a passing point is not a departure: no row', t.answer(['BRHM'], 0).stations.BRHM.length, 1);
    t.apply({ ts: 'x', sR: { TS: { rid: 'R3', uid: 'U3', ssd: '2026-12-04', Location: [{ tpl: 'BRHM', wtd: '23:59:30', dep: { et: '00:02' } }] } } }, 5);
    check('a snapshot (sR) is read like an update; times are kept as Darwin wrote them (the app dates them)', t.answer(['BRHM'], 0).stations.BRHM.find(r => r.rid === 'R3'), { rid: 'R3', uid: 'U3', ssd: '2026-12-04', booked: '23:59:30', ptd: null, et: '00:02', at: null, delayed: false });
  }

  // ---- keeping only today's and the next service day's trains ----
  {
    const t = new T.DarwinTable();
    const m = (rid, ssd) => ({ ts: 'x', uR: { TS: { rid, uid: rid, ssd, Location: { tpl: 'FORD', wtd: '23:50', dep: { et: '23:50' } } } } });
    const day = Date.parse('2026-12-05T01:00:00Z');
    t.apply(m('old', '2026-12-03'), day - 20 * 3600e3);
    t.apply(m('lateYday', '2026-12-04'), day - 30 * 60e3);
    t.apply(m('doneYday', '2026-12-04'), day - 3 * 3600e3);
    t.apply(m('today', '2026-12-05'), day - 10 * 3600e3);
    t.apply(m('tomorrow', '2026-12-06'), day - 60e3);
    const before = t.answer(['FORD'], 0).seq;
    check('prune: drops trains of an earlier service day not heard of for 2 h; keeps yesterday\'s still running, today\'s and tomorrow\'s',
      [t.prune(day), t.answer(['FORD'], 0).stations.FORD.map(r => r.rid).sort()], [2, ['lateYday', 'today', 'tomorrow']]);
    check('  ...and the app hears that the station changed', 'FORD' in t.answer(['FORD'], before).stations, true);
  }

  // ---- feed health: "quiet" (Rich, 6 Dec: no message for 30 s, or the newest message over 60 s behind Darwin's clock) ----
  {
    const t = new T.DarwinTable(), at = Date.parse('2026-12-05T02:07:38Z');
    t.apply({ ts: '2026-12-05T02:07:37.9+00:00', uR: {} }, at);
    check('a message 10 s ago, 0.1 s behind: not quiet', t.health(at + 10e3).quiet, false);
    check('no message for 31 s: quiet', [t.health(at + 31e3).quiet, t.health(at + 31e3).quietWhy], [true, 'no message for 31 s']);
    t.apply({ ts: '2026-12-05T10:55:00+00:00', uR: {} }, Date.parse('2026-12-05T11:57:51Z'));   // 5 Dec: the late burst
    check('a burst arriving an hour behind Darwin\'s clock: quiet', [t.health(Date.parse('2026-12-05T11:57:52Z')).quiet, t.health(Date.parse('2026-12-05T11:57:52Z')).quietWhy], [true, 'newest message 3771 s behind Darwin']);
    const h = new T.DarwinTable().health(0);
    check('a table that has heard nothing is quiet', h.quiet, true);
  }

  // ---- PushPortSequence (logged since part 1; the logger dropped the envelope before) ----
  {
    const pp = { ts: '2026-12-03T22:09:16.31+00:00', uR: { updateOrigin: 'TD' } };
    const env = props => JSON.stringify({ messageID: 'ID:x', bytes: JSON.stringify(pp), ...props });
    check('the envelope\'s PushPortSequence, as a property', L.seqOf(JSON.parse(env({ properties: { PushPortSequence: { string: '4567' } } }))), '4567');
    check('  ...or at the top level', L.seqOf(JSON.parse(env({ PushPortSequence: 4568 }))), '4568');
    check('  ...or missing', L.seqOf(JSON.parse(env({ properties: {} }))), null);
    const out = L.lineAndPayload(env({ properties: { PushPortSequence: { string: '4567' } } }), 'R', '9');
    check('the line keeps it as "s", and hands the logger the parsed Push Port JSON for its table', [JSON.parse(out.line).s, out.d && out.d.ts], ['4567', pp.ts]);
    check('a gap in the sequence is counted (it wraps at 10,000,000)', [L.seqGap('9999999', '0'), L.seqGap('5', '6'), L.seqGap('5', '9'), L.seqGap(null, '3')], [0, 0, 3, 0]);
  }

  // ---- the answer on the local socket ----
  {
    const t = new T.DarwinTable(); feed(t, upTo('2026-12-04T09:15:30Z'));
    const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'darwinsock-')), 'board.sock');
    const srv = await T.serve(t, sock, () => ({ logger: { lines: 1 } }));
    const get = p => new Promise((res, rej) => http.get({ socketPath: sock, path: p }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res({ status: r.statusCode, body: b })); }).on('error', rej));
    const b = await get('/board?tpl=FORD,BRHM&since=0');
    check('GET /board on the socket: 1N16 at Ford, forecast 09:30', JSON.parse(b.body).stations.FORD.find(r => r.rid === RID).et, '09:30');
    const h = await get('/health');
    check('GET /health: the table\'s counts and the logger\'s own', [JSON.parse(h.body).rows > 0, JSON.parse(h.body).logger.lines], [true, 1]);
    check('anything else: 404', (await get('/other')).status, 404);
    check('the socket can be read by its owner only', (fs.statSync(sock).mode & 0o777).toString(8), '600');
    await new Promise(r => srv.close(r));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
