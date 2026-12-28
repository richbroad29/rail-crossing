'use strict';
/**
 * Until when a booked train that has not moved yet keeps its countdown (timing.countUnseen, src/berth-first/engine.js), per
 * direction, from the crossing's own trains. The figure: a train is moving in the signalling at least this long before it
 * crosses, in 98 of every 100. The rule for using it (28 Dec 2026), which gives the values agreed for all four of Polegate,
 * Pevensey, Wallsend and Newhaven Town:
 *   - the 98 figure, when it reaches back to the first checkpoint (5 minutes before the barrier comes down);
 *   - short of that, but 95 in 100 trains are moving by then: the checkpoint itself (Pevensey, eastbound: with the 98 figure
 *     a closure was listed, then dropped at "4:43 to go");
 *   - else left out: too many trains start close by, and booked freight that doesn't run stays listed (Newhaven Town, up).
 *
 * usage: node tools/launch/unseen.js <definition.json> <routes.json> --days a,b,... --logs DIR [--out FILE]
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const readJ = f => JSON.parse(fs.readFileSync(f, 'utf8')), CHECK = 300, GAP = 900;
const slots = def => Object.keys(def.directions).filter(k => k[0] !== '_');

function movesOf(text, areas, area, clear) {   // [direction, seconds between its first move and its crossing] for each train of a day
  const steps = new Map(), X = [], want = areas.map(a => `"area_id":"${a}"`);
  for (const l of text.split('\n')) { if (!l.includes('"CA_MSG"') || !want.some(a => l.includes(a))) continue; const m = JSON.parse(l), t = +m.time / 1e3;
    (steps.get(m.descr) || steps.set(m.descr, []).get(m.descr)).push(t); const dir = m.area_id === area && clear[`${m.from}>${m.to}`]; if (dir) X.push([m.descr, dir, t]); }
  return X.map(([k, dir, t]) => { let s = steps.get(k).filter(x => x <= t && x > t - 3600).sort((a, b) => a - b); for (let i = s.length - 1; i > 0; i--) if (s[i] - s[i - 1] > GAP) { s = s.slice(i); break; } return [dir, t - s[0]]; });
}
const at = (l, p) => { const s = [...l].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
function pick(secs, lead) {   // secs: every train's; lead: usual seconds from barrier down to its crossing
  const p98 = Math.round(at(secs, 0.02)), p95 = Math.round(at(secs, 0.05)), need = lead + CHECK, base = { trains: secs.length, p98, p95, need };
  if (p98 >= need) return { ...base, use: p98, why: '98 in 100 trains are moving by the first checkpoint' };
  if (p95 >= need) return { ...base, use: Math.ceil(need / 10) * 10, why: '95 in 100 are: the checkpoint itself' };
  return { ...base, use: null, why: 'left out: too many trains start close by' };
}
function measure({ def, routes, days, logs }) {
  const area = def.td.area, clear = Object.fromEntries(slots(def).map(k => [`${def.td[k].clear.from}>${def.td[k].clear.to}`, k])), by = {}, areas = [...new Set([area, ...routes.areas])];
  for (const d of days) { const f = path.join(logs, 'td-all', `td-all-${d}.jsonl.gz`); if (!fs.existsSync(f)) continue; for (const [dir, s] of movesOf(zlib.gunzipSync(fs.readFileSync(f)).toString('utf8'), areas, area, clear)) (by[dir] = by[dir] || []).push(s); }
  const out = Object.fromEntries(Object.entries(by).map(([k, l]) => [k, pick(l, def.timing.closeTrigger[k].crossingLeadSecs)])), use = Object.fromEntries(Object.entries(out).filter(([, v]) => v.use).map(([k, v]) => [k, v.use]));
  return { days, measured: out, countUnseen: Object.keys(use).length ? use : null };
}
module.exports = { movesOf, pick, measure };
if (require.main === module) {
  const pos = [], opt = {}; for (let a = process.argv.slice(2), i = 0; i < a.length; i++) { if (a[i].startsWith('--')) opt[a[i].slice(2)] = a[++i]; else pos.push(a[i]); }
  if (pos.length !== 2 || !opt.days || !opt.logs) { console.error('usage: see the top of tools/launch/unseen.js'); process.exit(2); }
  const r = measure({ def: readJ(pos[0]), routes: readJ(pos[1]), days: opt.days.split(','), logs: opt.logs });
  if (opt.out) fs.writeFileSync(opt.out, JSON.stringify(r, null, 1)); for (const [k, v] of Object.entries(r.measured)) console.log(`${k}: ${v.use == null ? '-' : v.use + ' s'}  (98 in 100: ${v.p98} s, 95: ${v.p95} s, checkpoint ${v.need} s, ${v.trains} trains) ${v.why}`);
}
