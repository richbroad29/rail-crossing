'use strict';
// Log lines gathered and written once a second, for the national logs that only research reads (Rich 30 Dec 2026, "trim the
// base"): the nationwide signalling log wrote each message on its own, about 60 file openings a second all day, whatever the
// number of crossings. The files are the same, line for line; what changes is that up to a second of them is still in memory.
// It is written out when the process ends for any reason it can see ('exit': a restart, a crash); only a power cut or a
// kill -9 loses it. So NOT for a log the app reads back at startup (each crossing's own berth steps, the barrier events).
const fs = require('fs');
const path = require('path');

const EVERY_MS = 1000;
const waiting = new Map();   // file -> { lines, label }
let timer = null;

function append(file, line, label = 'Log') {
  let w = waiting.get(file);
  if (!w) waiting.set(file, (w = { lines: [], label }));
  w.lines.push(line);
  if (!timer) { timer = setTimeout(flush, EVERY_MS); if (timer.unref) timer.unref(); }
}

function take() {
  if (timer) { clearTimeout(timer); timer = null; }
  const out = [...waiting].map(([file, { lines, label }]) => ({ file, label, text: lines.join('\n') + '\n' }));
  waiting.clear();
  return out;
}

function flush() {
  for (const { file, label, text } of take()) {
    fs.mkdir(path.dirname(file), { recursive: true }, () => fs.appendFile(file, text, err => { if (err) console.error(`${label} write failed:`, err.message); }));
  }
}

// At the end of the process nothing asynchronous runs any more.
function flushNow() {
  for (const { file, label, text } of take()) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, text); }
    catch (err) { console.error(`${label} write failed:`, err.message); }
  }
}
process.on('exit', flushNow);

module.exports = { append, flush, flushNow, EVERY_MS };
