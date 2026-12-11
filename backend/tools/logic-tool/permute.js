// A copy of a logic-tool data file with every table in another order (berths, timing points, codes, headcodes,
// routes, directions, train types) and every position in the closures re-pointed to match: what a rebuild over other
// dates can do to the numbering (ticket 20). Optionally drops the first `drop` closures (and their context rows), as a
// rebuild starting later would. The trains, strikes and facts are unchanged, so anything named by stable id must give
// the same answer on both files.
// Module: permute(D, cx, { seed, drop }) -> { D, cx }.  CLI: node permute.js <data.json> <ctx.json> <out-data> <out-ctx> [seed] [drop]
'use strict';
function shuffled(n, rnd) { const a = [...Array(n).keys()]; for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function permute(D0, cx0, { seed = 7, drop = 0 } = {}) {
  let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const D = JSON.parse(JSON.stringify(D0));
  // order[newPos] = oldPos; to[oldPos] = newPos
  const perm = n => { const order = shuffled(n, rnd), to = new Array(n); order.forEach((o, k) => { to[o] = k; }); return { order, to }; };
  const pb = perm(D.berths.length), pt = perm(D.tiplocs.length), pc = perm(D.codes.length), ph = perm(D.headcodes.length);
  const pd = perm(D.dirs.length), py = perm(D.types.length), pr = D.dirs.map(d => perm((d.routes || []).length));
  D.berths = pb.order.map(o => D0.berths[o]); D.tiplocs = pt.order.map(o => D0.tiplocs[o]); D.codes = pc.order.map(o => D0.codes[o]);
  D.headcodes = ph.order.map(o => D0.headcodes[o]); D.types = py.order.map(o => D0.types[o]);
  D.dirs = pd.order.map(o => ({ ...D0.dirs[o], routes: pr[o].order.map(r => D0.dirs[o].routes[r]) }));
  const train = t => { if (!t) return t; const u = t.slice(); u[0] = pd.to[t[0]]; u[1] = py.to[t[1]]; u[2] = ph.to[t[2]]; for (let j = 5; j < u.length; j += 2) u[j] = pb.to[t[j]]; return u; };
  const tip = i => (i >= 0 ? pt.to[i] : i), code = i => (i >= 0 ? pc.to[i] : i);
  const feat = (f, t) => { if (!f) return f; const g = f.slice(); g[0] = f[0] >= 0 ? pr[t[0]].to[f[0]] : f[0]; g[2] = tip(f[2]); g[3] = tip(f[3]);
    g[4] = code(f[4]); g[5] = code(f[5]); g[6] = (f[6] || []).map(tip); g[7] = tip(f[7]); g[8] = code(f[8]); return g; };
  D.closures = D0.closures.slice(drop).map(c => { const d = c.slice(); d[3] = c[3] ? train(c[3]) : c[3]; d[4] = c[4] ? train(c[4]) : c[4];
    d[5] = c[5] ? feat(c[5], c[3]) : c[5]; d[6] = c[6] ? feat(c[6], c[4] || c[3]) : c[6]; return d; });
  if (D.generated) D.generated = { ...D.generated, at: new Date().toISOString(), contentSha256: null, permutedFrom: { seed, drop } };
  const cx = cx0 ? { ...cx0, closures: cx0.closures.slice(drop) } : null;
  return { D, cx };
}
module.exports = { permute };
if (require.main === module) {
  const fs = require('fs'), [a, b, oa, ob, seed, drop] = process.argv.slice(2);
  const r = permute(JSON.parse(fs.readFileSync(a, 'utf8')), b && b !== '-' ? JSON.parse(fs.readFileSync(b, 'utf8')) : null, { seed: Number(seed || 7), drop: Number(drop || 0) });
  fs.writeFileSync(oa, JSON.stringify(r.D)); if (ob && r.cx) fs.writeFileSync(ob, JSON.stringify(r.cx));
  console.log(`permuted ${a} -> ${oa}${drop ? ` (first ${drop} closures dropped)` : ''}`);
}
