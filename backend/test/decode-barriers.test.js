'use strict';
// tools/decode-barriers.js: past barrier logs from raw signalling-state logs. Run: node test/decode-barriers.test.js
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const { decode } = require('../tools/decode-barriers');
let bad = 0; const check = (n, a, e) => { const x = JSON.stringify(a), y = JSON.stringify(e); if (x === y) console.log('  PASS ', n); else { bad++; console.log(`  FAIL  ${n}\n    got ${x}\n    expected ${y}`); } };
const config = { areas: { ZZ: { name: 'Z', logRaw: 'all', crossings: { AA: { name: 'A', type: 'T', bits: { raised: { byte: '09', bit: 0 }, lowered: { byte: '09', bit: 7 } } } } }, YY: { name: 'Y', logRaw: 'all', crossings: {} } } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dec-')), raw = path.join(dir, 'raw'); fs.mkdirSync(raw);
const m = (t, data, area = 'ZZ', msgType = 'SF') => JSON.stringify({ ts: t, feedTime: t, area, msgType, address: '09', data });
const put = (d, l) => fs.writeFileSync(path.join(raw, `sclass-${d}.jsonl.gz`), zlib.gzipSync(l.join('\n') + '\n'));
const read = (o, d) => zlib.gunzipSync(fs.readFileSync(path.join(o, `barrier-${d}.jsonl.gz`))).toString().split('\n').filter(Boolean).map(l => JSON.parse(l));
put('2026-01-01', [m('2026-01-01T23:59:00Z', '01')]);
put('2026-01-02', [m('2026-01-02T00:00:10Z', '00'), m('2026-01-02T00:00:15Z', '80', 'YY'), m('2026-01-02T00:00:30Z', '80'), m('2026-01-02T00:02:00Z', '00'), m('2026-01-02T00:02:08Z', '01'), m('2026-01-02T10:00:00Z', '80'), m('2026-01-02T10:02:00Z', '01')]);
put('2026-01-04', [m('2026-01-04T08:00:00Z', '80'), m('2026-01-04T08:01:00Z', '01')]);
(async () => {
  const out = path.join(dir, 'out'), r = await decode({ from: '2026-01-02', to: '2026-01-04', inDir: raw, outDir: out, config });
  const d2 = read(out, '2026-01-02');
  check('the state carries over from the day before: the first closure is heard', d2.slice(0, 4).map(e => [e.phase, e.feedTime.slice(11, 19), !!e.recovered]), [['LOWER_START', '00:00:10', false], ['CLOSED', '00:00:30', false], ['RAISE_START', '00:02:00', false], ['OPEN', '00:02:08', false]]);
  check('raised off and lowered on in one message: marked, its start time is late', d2.slice(4, 6).map(e => [e.phase, e.recovered]), [['LOWER_START', true], ['CLOSED', true]]);
  check('the report counts them, and names the day with no raw log', r.map(x => [x.day, x.missing ? 'missing' : x.closures.AA || 0, x.unheard || 0]), [['2026-01-02', 2, 1], ['2026-01-03', 'missing', 0], ['2026-01-04', 0, 0]]);
  check('after a missing day the state is forgotten: no lowering invented', read(out, '2026-01-04').map(e => e.phase), ['RAISE_START', 'OPEN']);
  let e1 = null; try { await decode({ from: '2026-01-02', to: '2026-01-02', inDir: raw, outDir: out, config }); } catch (e) { e1 = /exists/.test(e.message); } check('refuses to replace a file', e1, true);
  let e2 = null; try { await decode({ from: '2026-01-02', to: '2026-01-02', inDir: raw, outDir: raw, config }); } catch (e) { e2 = /must not be/.test(e.message); } check('refuses to write beside the raw logs', e2, true);
  fs.rmSync(dir, { recursive: true, force: true }); console.log(bad ? `${bad} FAILED` : 'all passed'); process.exit(bad ? 1 : 0);
})();
