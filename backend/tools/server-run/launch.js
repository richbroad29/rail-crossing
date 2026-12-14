'use strict';
// Runs a copy of the REAL server (<root>/backend/src/index.js) for tools/server-run.js, with nothing leaving this
// machine: every outbound connection refused (lib.guardNetwork), the clock shifted to the recorded moment
// (lib.shiftedDate), the berth feed answered from the recorded frames through the listener's STOMP seam, the log-only
// feeds (TRUST, VSTP) connected to nothing, dummy credentials (no .env is read).
// usage (by tools/server-run.js): node launch.js <root> <frames.jsonl> <targetMs> <durationMs> <port> <timetable file>
const fs = require('fs'), path = require('path'), net = require('net');
const { guardNetwork, shiftedDate } = require('./lib');
const [root, framesFile, targetArg, durArg, port, ttFile] = process.argv.slice(2);
const TARGET = Number(targetArg), DUR = Number(durArg);
const say = (...a) => console.log('[server-run]', ...a);

const guard = guardNetwork(net, k => say(`blocked an outbound connection to ${k}`));
const RealDate = Date;
global.Date = shiftedDate(RealDate, TARGET);
say(`clock at ${new Date().toISOString()}`);

const frames = fs.readFileSync(framesFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
let delivered = 0;
const tdStomp = {
  connect(opts, cb) {
    const client = {
      subscribe(dest, onMsg) {
        let i = 0; while (i < frames.length && frames[i].ms < Date.now()) i++;   // what passed while the server started is not replayed
        say(`berth feed subscribed at ${new Date().toISOString()}: ${frames.length - i} of ${frames.length} frames to come`);
        const t = setInterval(() => {
          const now = Date.now();
          while (i < frames.length && frames[i].ms <= now) { const body = frames[i++].body; delivered++; onMsg(null, { readString: (enc, f) => f(null, body) }); }
          if (i >= frames.length) clearInterval(t);
        }, 100);
      },
      on() {}, destroy() {}, disconnect() {}
    };
    setImmediate(() => cb(null, client));
    return {};
  }
};
const quietStomp = { connect(opts, cb) { setImmediate(() => cb(null, { subscribe() {}, on() {}, destroy() {}, disconnect() {} })); return {}; } };

Object.assign(process.env, { NR_FEED_USER: 'server-run', NR_FEED_PASS: 'server-run', RDM_API_KEY: 'server-run', PORT: String(port), SCHEDULE_FILE: ttFile });
delete process.env.NR_TOKEN_SV;
const B = p => path.join(root, 'backend', p);
require(B('src/td-listener'))._setStompitForTest(tdStomp);
require(B('src/feed-logger'))._setStompitForTest(quietStomp);
process.on('exit', () => say(`end: ${delivered} frames delivered; outbound connections blocked ${JSON.stringify(guard.blocked)}`));
setTimeout(() => process.exit(0), DUR + 60e3).unref();
require(B('src/index.js'));
