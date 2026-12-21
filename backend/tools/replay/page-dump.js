'use strict';
/**
 * The page's closures over time, one gzipped JSON line per change: [ms, [closure, ...]], closure =
 * [start, predictedStart, end, flags, [[headcode, direction, bestTime], ...]] (ms), as shared/predict.js buildClosures
 * holds them. A line is left out when the page would hold the same after moving its minimums on by the time passed
 * (PREDICT.slideMinimums), so a reader rebuilds any second exactly: at(ms) of read().
 * Written by replay-day.js (--closures-dump), read by schedule-score.js.
 */
const fs = require('fs'), zlib = require('zlib');
const FLAGS = [['closeConfirmed', 'K'], ['closePending', 'P'], ['closeBehind', 'B'], ['holdingOpen', 'H'], ['openUnknown', 'U'], ['startMin', 's'], ['closeMin', 'c'], ['openMin', 'o']];
const BARRIER = { down: 'D', up: 'R', awaiting: 'A' }, BACK = { D: 'down', R: 'up', A: 'awaiting' };

const pack = p => [p.start.getTime(), (p.predictedStart || p.start).getTime(), p.end.getTime(),
  FLAGS.filter(([k]) => p[k]).map(([, c]) => c).join('') + (p.barrier ? BARRIER[p.barrier] || '?' : ''),
  p.trains.map(t => [t.headcode || '', t.direction || '', t.bestTime ? t.bestTime.getTime() : null])];
const slid = (c, age) => [c[3].includes('s') ? c[0] + age : c[0], c[3].includes('c') ? c[1] + age : c[1], c[3].includes('o') ? c[2] + age : c[2], c[3], c[4]];

function writer(file) {
  const fd = fs.openSync(file, 'w'); let buf = [], last = null, lastMs = 0, lines = 0;
  const flush = () => { if (buf.length) fs.writeSync(fd, zlib.gzipSync(buf.join('\n') + '\n')); buf = []; };
  return {
    page(ms, periods) { const c = periods.map(pack);
      if (last && JSON.stringify(last.map(x => slid(x, ms - lastMs))) === JSON.stringify(c)) return;
      last = c; lastMs = ms; lines++; buf.push(JSON.stringify([ms, c])); if (buf.length >= 2000) flush(); },
    close(endMs) { buf.push(JSON.stringify([endMs, 'end'])); flush(); fs.closeSync(fd); return lines; } };
}
const unpack = c => { const p = { start: new Date(c[0]), predictedStart: new Date(c[1]), end: new Date(c[2]), barrier: null, trains: c[4].map(([headcode, direction, b]) => ({ headcode, direction, bestTime: b })) };
  for (const [k, ch] of FLAGS) p[k] = c[3].includes(ch);
  for (const ch of 'DRA') if (c[3].includes(ch)) p.barrier = BACK[ch];
  return p; };
// { rows: [[ms, closures]], end }; a dump without its end line stopped part-way and is refused.
function read(file) {
  const rows = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  const e = rows.pop(); if (!e || e[1] !== 'end') throw new Error(`${file}: no end line (the replay did not finish)`);
  return { rows, end: e[0] };
}
module.exports = { writer, read, unpack, pack };
