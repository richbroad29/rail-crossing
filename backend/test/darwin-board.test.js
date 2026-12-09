'use strict';
// darwin-board.js (Yapton ticket 25, part 2): the app asks the Darwin logger every 10 s for its crossings' board
// stations and keeps each station's rows; the logger down, rebuilding or the feed quiet leave the last rows as they were
// (Rich, 6 Dec) and say so. Only berth-first engines with groups ask; Portslade asks for nothing.
// Real case: 1N16 on Fri 4 Dec 2026 at Ford (booked 09:20:30, Darwin 09:30 at 09:15, left 09:30), from the logger's own
// lines (test/fixtures/darwin-1n16-2026-12-04.jsonl.gz); Yapton's groups as written on 7 Dec (a slice:
// test/fixtures/berth-first/yapton-groups-2026-12-07.json).
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const T = require('../src/darwin-table');
const { DarwinBoard } = require('../src/darwin-board');

let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`); }
}
const quiet = fn => { const l = console.log, w = console.warn, e = console.error; console.log = console.warn = console.error = () => {}; try { return fn(); } finally { console.log = l; console.warn = w; console.error = e; } };
console.log('\ndarwin-board\n');
require('../src/logger').logHeld = function () {};

const RID = '202612047188585';
const lines = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'darwin-1n16-2026-12-04.jsonl.gz'))).toString().trim().split('\n');
const feed = (t, ls) => { for (const l of ls) { const j = JSON.parse(l); t.apply(j.d, Date.parse(j.rx)); } };
const to0915 = lines.filter(l => JSON.parse(l).rx <= '2026-12-04T09:15:30Z'), after = lines.filter(l => JSON.parse(l).rx > '2026-12-04T09:15:30Z');
const n16 = b => ((b.rowsFor(['FORD']).FORD || []).find(r => r.rid === RID) || null);

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'darwinboard-')), sock = path.join(dir, 'b.sock');
  const said = [];
  const board = new DarwinBoard({ socketPath: sock, log: m => said.push(m) });
  check('no stations wanted: nothing asked, nothing changed', [await board.poll(), board.status().asks], [{ changed: [] }, 0]);
  board.setStations(['FORD', 'BRHM', 'FORD']);

  // ---- the logger answering ----
  let t = new T.DarwinTable(); feed(t, to0915);
  let srv = await T.serve(t, sock);
  const p1 = await board.poll();
  check('first ask: both stations, 1N16 at Ford forecast 09:30 (booked 09:20:30)', [p1.changed, n16(board) && [n16(board).et, n16(board).booked, n16(board).ssd, n16(board).uid]], [['BRHM', 'FORD'], ['09:30', '09:20:30', '2026-12-04', 'G88585']]);
  check('asked again with nothing new: nothing changed', (await board.poll()).changed, []);
  feed(t, after);
  const p3 = await board.poll();
  check('after more of the feed: Ford\'s rows replaced; 1N16 left at 09:30', [p3.changed.includes('FORD'), n16(board).at], [true, '09:30']);
  check('the feed\'s times are from 4 Dec, so the logger calls it quiet: said once, kept on the status', [board.status().quiet, /^no message for \d+ s$/.test(board.status().quietWhy), said.filter(m => /feed quiet/.test(m)).length], [true, true, 1]);

  // ---- the logger down: the last rows stay ----
  await new Promise(r => srv.close(r));
  const p4 = await board.poll();
  check('logger not answering: nothing changed, the last rows kept, said once', [p4.changed, n16(board).at, board.status().error != null, said.filter(m => /not answering/.test(m)).length], [[], '09:30', true, 1]);
  await board.poll();
  check('  ...still down: not said again', said.filter(m => /not answering/.test(m)).length, 1);

  // ---- a restarted logger, still rebuilding: the last rows stay ----
  t = new T.DarwinTable(); t.rebuilding = true;
  srv = await T.serve(t, sock);
  const p5 = await board.poll();
  check('restarted logger rebuilding: nothing changed, the last rows kept', [p5.changed, n16(board).at, board.status().rebuilding], [[], '09:30', true]);
  // ...rebuilt from its files up to 09:15 (as if restarted then): asked from 0, every station replaced
  feed(t, to0915); t.rebuilding = false;
  const p6 = await board.poll();
  check('restarted logger rebuilt: asked from 0 (a new run), both stations replaced: 1N16 back to its 09:15 forecast', [p6.changed, n16(board).et, n16(board).at, board.status().error, board.status().rebuilding], [['BRHM', 'FORD'], '09:30', null, null, false]);
  check('  ...the log says each step', said.filter(m => /answering again|rebuilding|rebuilt/.test(m)).length, 3);
  await new Promise(r => srv.close(r));

  // ---- a station emptied: the run is new and the station is absent ----
  {
    const b = new DarwinBoard({ get: async () => ({ run: 'r1', seq: 5, stations: { FORD: [{ rid: 'x', uid: 'U', ssd: 'd' }], BRHM: [] } }), log: () => {} });
    b.setStations(['FORD', 'BRHM']); await b.poll();
    b.get = async () => ({ run: 'r2', seq: 1, stations: { BRHM: [] } });
    check('a new logger run without a station\'s rows: that station emptied', [(await b.poll()).changed, b.rowsFor(['FORD', 'BRHM'])], [['BRHM', 'FORD'], { BRHM: [] }]);
    b.get = async () => { throw new Error('boom'); };
    check('a transport failure never rejects', await b.poll(), { changed: [] });
    b.get = async () => ({ nonsense: true });
    check('an answer without run/seq counts as not answering', [(await b.poll()).changed, b.status().error], [[], 'logger answer has no run/seq']);
  }

  // ---- the engines: who asks, and who gets the rows ----
  {
    const { BerthFirstEngine } = quiet(() => require('../src/berth-first/engine'));
    const { CrossingEngines } = require('../src/engines');
    const cfg = path.join(__dirname, '..', 'config', 'crossings');
    const draft = JSON.parse(fs.readFileSync(path.join(cfg, 'yapton.draft.json'), 'utf8'));
    const routes = JSON.parse(fs.readFileSync(path.join(cfg, 'yapton.routes.json'), 'utf8'));
    const groups = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'berth-first', 'yapton-groups-2026-12-07.json'), 'utf8'));
    delete groups._comment;
    const pld = JSON.parse(fs.readFileSync(path.join(cfg, 'portslade.json'), 'utf8'));
    const pldRoutes = JSON.parse(fs.readFileSync(path.join(cfg, 'portslade.routes.json'), 'utf8'));
    const e = quiet(() => new CrossingEngines({ yapton: { ...draft, groups, engine: 'berth-first', shadowEngine: 'berth-first' }, portslade: pld },
      { yapton: routes, portslade: pldRoutes }, { log: () => {} }));
    check('board stations: Yapton\'s groups\' (westbound Angmering, Ford, Littlehampton; eastbound Barnham); Portslade none',
      e.boardStations(), { yapton: ['ANGMRNG', 'BRHM', 'FORD', 'LTLHMPT'] });
    check('a berth-first engine without groups asks for nothing', quiet(() => new BerthFirstEngine('yapton', JSON.parse(JSON.stringify(draft)), routes)).boardStations(), []);
    quiet(() => e.darwinBoard('yapton', board.rowsFor(['FORD', 'BRHM'])));
    const row = e.serving.yapton.darwinRow('G88585', '2026-12-04', 'FORD'), shRow = e.shadows.yapton.darwinRow('G88585', '2026-12-04', 'FORD');
    check('the serving engine finds 1N16\'s Ford row by its uid and schedule date; the shadow has its own copy', [row && row.et, shRow && shRow.et, row !== shRow], ['09:30', '09:30', true]);
    check('  ...not another day\'s train with the same uid, nor another station', [e.serving.yapton.darwinRow('G88585', '2026-12-05', 'FORD'), e.serving.yapton.darwinRow('G88585', '2026-12-04', 'ANGMRNG')], [null, null]);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
