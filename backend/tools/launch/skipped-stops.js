'use strict';
/**
 * Is a train that skips its last stop near the crossing to be timed as one that passes (definition skippedStops,
 * src/berth-first/groups.js _stopsMade; live-crossings ticket 22, Rich agreed 31 Dec 2026)? Per direction, from the crossing's
 * own closures (tools/logic-data.js): the booked stoppers that ran straight through, and what the real barrier did for them.
 *   - the station: each direction's own (schedule.tiploc_station), whichever side of the road it stands. The berth trains stop in
 *     and the time that tells a stop from a run through come from the routes file (before the road); beyond the road, from the
 *     berth where stopping and passing trains differ most, by the same rule (midway between the slow passers and quick stoppers).
 *   - the closures: those the train brought down (the first to cross in it), so no other train explains the barrier's time.
 *   - the two answers for each: when the barrier would have come down by the settings of its booked group (stopping), and by
 *     those of a passing train, each from the train's own strike into that group's berth, as the app does it. ON where at least
 *     MIN_RAN ran through, the passing settings are nearer the real barrier for at least NEARER of them, and by GAIN seconds in
 *     the middle case. Then the rule does for them what it is for.
 * It is OFF anywhere else, and a crossing is then as it was before: such a train keeps its booked group.
 * What it gives where the answer is known (the full replays of 31 Dec 2026, 20 Nov-27 Dec): test/skipped-stops.test.js.
 *
 * usage: node tools/launch/skipped-stops.js <definition.json> <routes.json> <data.json> <ctx.json> [--from DATE] [--to DATE]
 */
const fs = require('fs');
const F = require('../../src/groups/facts'), { TYPES } = F, { compileLogic } = require('../../src/groups/logic');
const { stationFor } = require('../../src/schedule-parser');
const MIN_RAN = 10, NEARER = 2 / 3, GAIN = 5, LONGEST = 20 * 60;
const at = (l, p) => { const s = [...l].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const middle = l => (l.length ? at(l, 0.5) : null);

// one direction's closures it brought down: { type, lead (s from barrier down to its crossing), berths: Map position -> s in it }
function trainsOf(D, CX, dir, from = null, to = null) {
  const out = [], day = s => new Date(s * 1000).toISOString().slice(0, 10), di = D.dirs.findIndex(d => d.key === dir);
  for (const [i, c] of D.closures.entries()) {
    const t = c[3]; if (!t || t[0] !== di || !t[4]) continue;
    if ((from && day(c[0]) < from) || (to && day(c[0]) > to)) continue;
    const berths = new Map(); for (let i = 5; i + 3 < t.length; i += 2) if (!berths.has(t[i])) berths.set(t[i], t[i + 3] - t[i + 1]);
    out.push({ i, c, type: TYPES[t[1]], lead: t[3], berths, after: new Set(t.slice(5).flatMap((x, i, a) => (i % 2 === 0 && a[i + 1] >= t[3] ? [x] : []))) });
  }
  return out;
}
// the berth beyond the road where the station's trains stop: the biggest clear gap between passing and stopping trains
function berthBeyond(T) {
  let best = null; const seen = new Set(T.flatMap(x => [...x.after]));
  for (const b of seen) {
    const secs = k => T.filter(x => x.type === k && x.after.has(b) && x.berths.has(b) && x.berths.get(b) <= LONGEST).map(x => x.berths.get(b)), stop = secs('stopping'), pass = secs('passing');
    if (stop.length < 100 || pass.length < 50) continue;
    const quick = at(stop, 0.1), slow = at(pass, 0.9); if (quick > slow && (!best || quick - slow > best.gap)) best = { berth: b, secs: Math.round((quick + slow) / 2), gap: quick - slow };
  }
  return best;
}
// when the barrier comes down for closure x by train type `type`'s settings, in seconds from when it really did (null: it never struck the berth)
function byType(D, CX, T, x) {
  const S = T.down, g = S ? F.groupOfRecord(S.cs, F.itemOf(D, CX, x.c, x.i, 'close', F.berthPos(D, S.cs.atBerth) ?? -1)).group : null;
  const close = (S && g && S.groups[g] && S.groups[g].close) || T.close, k = close ? D.berths.indexOf(close.id) : -1, t = x.c[3];
  for (let j = 5; k >= 0 && j < t.length; j += 2) if (t[j] === k) return t[j + 1] + close.offsetSecs;
  return null;
}
function direction({ def, routes, D, CX, logic, dir, from, to }) {
  const G = (logic.dirs[dir] || { types: {} }).types, n = t => ((((def.groups.dirs[dir] || {}).types || {})[t]) || {}).trains || 0, station = stationFor((def.schedule || {}).tiploc_station, dir), base = { station, ran: 0, on: false };
  if (!n('passing') || !n('stopping')) return { ...base, why: 'no trains pass its station: no group for them to join' };
  const T = trainsOf(D, CX, dir, from, to), rt = ((routes.directions[dir] || {}).runThrough || []).find(r => r.station === station), here = rt ? { berth: D.berths.indexOf(rt.berth), secs: rt.thresholdSecs } : berthBeyond(T);
  if (!here || here.berth < 0 || !here.secs) return { ...base, why: "no berth's time tells a stop from a run through" };
  const at0 = T.filter(x => x.type === 'stopping' && x.berths.get(here.berth) != null), ran = at0.filter(x => x.berths.get(here.berth) < here.secs), booked = at0.length;
  const both = ran.map(x => ['stopping', 'passing'].map(t => byType(D, CX, G[t], x))).filter(p => p.every(v => v != null)), err = k => middle(both.map(p => Math.abs(p[k]))), nearer = both.filter(p => Math.abs(p[1]) < Math.abs(p[0])).length;
  const out = { ...base, berth: D.berths[here.berth], side: rt ? 'before the road' : 'beyond it', secs: here.secs, booked, ran: ran.length, judged: both.length, nearer, errStopping: err(0), errPassing: err(1), sideStopping: middle(both.map(p => p[0])), sidePassing: middle(both.map(p => p[1])) };
  if (both.length < MIN_RAN) return { ...out, why: `only ${both.length} booked stoppers ran through` };
  const on = nearer / both.length >= NEARER && out.errStopping - out.errPassing >= GAIN;
  return { ...out, on, why: on ? "a passing train's settings are nearer the real barrier" : "a passing train's settings are not clearly nearer the real barrier" };
}
function measure({ def, routes, D, CX, from = null, to = null }) {
  const { logic, problems } = compileLogic(def, routes); if (!logic) throw new Error(`the groups are refused: ${problems.join('; ')}`);
  const measured = Object.fromEntries(Object.keys(def.directions).filter(k => k[0] !== '_').map(dir => [dir, direction({ def, routes, D, CX, logic, dir, from, to })])), on = Object.keys(measured).filter(d => measured[d].on);
  return { measured, skippedStops: on.length ? on : null };
}
const line = (dir, m) => `${dir}: ${m.on ? 'ON' : 'off'}, ${m.why}${m.berth ? ` (${m.station}, ${m.berth} ${m.side}, under ${m.secs} s: ${m.ran} of ${m.booked} ran through; nearer as passing ${m.nearer} of ${m.judged}; out by ${m.errStopping} s as stopping, ${m.errPassing} s as passing)` : ''}`;
module.exports = { measure, direction, berthBeyond, trainsOf, line };
if (require.main === module) {
  const pos = [], opt = {}; for (let a = process.argv.slice(2), i = 0; i < a.length; i++) { if (a[i].startsWith('--')) opt[a[i].slice(2)] = a[++i]; else pos.push(a[i]); }
  if (pos.length !== 4) { console.error('usage: node tools/launch/skipped-stops.js <definition.json> <routes.json> <data.json> <ctx.json> [--from DATE] [--to DATE]'); process.exit(2); }
  const [def, routes, D, CX] = pos.map(f => JSON.parse(fs.readFileSync(f, 'utf8'))), r = measure({ def, routes, D, CX, from: opt.from, to: opt.to });
  for (const [d, m] of Object.entries(r.measured)) console.log(line(d, m)); console.log(`skippedStops: ${JSON.stringify(r.skippedStops)}`);
}
