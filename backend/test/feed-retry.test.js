'use strict';

// 9-11 Dec 2026: one retry loop per feed, however long the feed is refused, and never two connections.
//
// What happened. The app restarted at 22:03:58 UTC on 9 Dec and NROD's broker refused every new session
// ("AMQ339009 Exception getting session") until it was itself restarted at 06:09 UTC on 11 Dec. Every
// refusal scheduled the next retry, as it should. But every 5 minutes of silence the watchdog ALSO
// started a reconnect, without stopping the retry already waiting, so each watchdog firing added one more
// retry loop: by 02:00 the journal shows 30-40 attempts a minute. When the broker came back, more than one
// loop connected, and each connection was kept. From 06:10 every TD and TRUST message arrived twice (the
// TD log 3,000 lines = 1,500 different), so both crossing engines saw every berth step twice, until the
// app was restarted at 12:44:50.
//
// This replays that outage on a fake clock against a fake broker, through each module's own connect()
// and watchdog, for the TD listener and for the TRUST logger (the same code shape, the same bug).

// ---- a fake clock: the real outage lasted 32 hours ----------------------------------------------------
let now = Date.parse('2026-12-09T22:03:58Z');
const timers = new Map();
let nextTimerId = 1;
global.setTimeout = (fn, ms, ...args) => {
  const id = nextTimerId++;
  timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), fn: () => fn(...args) });
  return { id, unref() { return this; }, ref() { return this; } };
};
global.clearTimeout = t => { if (t != null) timers.delete(typeof t === 'object' ? t.id : t); };
Date.now = () => now;
function advance(ms) {
  const end = now + ms;
  for (;;) {
    let next = null;
    for (const t of timers.values()) if (t.at <= end && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
    if (!next) break;
    timers.delete(next.id);
    now = next.at;
    next.fn();
  }
  now = end;
}

// ---- a fake broker -------------------------------------------------------------------------------------
// Answers each CONNECT 50 ms later: refused while down, a client while up. A client delivers whatever the
// broker broadcasts to every subscription it holds, until it is destroyed.
function makeBroker() {
  const b = { up: false, attempts: [], clients: [] };
  b.stompit = {
    connect(opts, cb) {
      b.attempts.push(now);
      setTimeout(() => {
        if (!b.up) return cb(new Error('AMQ339009 Exception getting session'));
        const c = { alive: true, subs: [], handlers: {},
          subscribe(o, s) { this.subs.push(s); },
          on(ev, fn) { this.handlers[ev] = fn; return this; },
          destroy() { this.alive = false; }, disconnect() { this.alive = false; } };
        b.clients.push(c);
        cb(null, c);
      }, 50);
    }
  };
  b.broadcast = body => {
    for (const c of b.clients) if (c.alive) for (const s of c.subs) s(null, { readString: (enc, cb) => cb(null, body) });
  };
  b.alive = () => b.clients.filter(c => c.alive).length;
  b.attemptsIn = (from, to) => b.attempts.filter(t => t >= from && t < to).length;
  return b;
}

let pass = 0, fail = 0;
function check(label, actual, expected) {
  if (actual === expected) { console.log(`  PASS  ${label}`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${actual}\n          expected: ${expected}`); fail++; }
}
function checkAtMost(label, actual, max) {
  if (actual <= max) { console.log(`  PASS  ${label} (${actual})`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${actual}\n          expected: at most ${max}`); fail++; }
}
const quiet = fn => { const e = console.error, l = console.log; console.error = () => {}; console.log = () => {}; try { return fn(); } finally { console.error = e; console.log = l; } };

const MIN = 60 * 1000, HOUR = 60 * MIN;
// The real outage: refused for 32 h, the watchdog ticking every minute throughout.
function outage(watchdog, hours) {
  quiet(() => { for (let m = 0; m < hours * 60; m++) { advance(MIN); watchdog(now); } });
}

const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-retry-'));

console.log('\n9-11 Dec 2026: a long refusal leaves one retry loop and, after it, one connection\n');

// ---- TD ----------------------------------------------------------------------------------------------
console.log('  -- TD listener --');
{
  const td = require('../src/td-listener');
  const b = makeBroker();
  td._setStompitForTest(b.stompit);
  td._setLogFilesForTest({ td: () => path.join(tmp, 'td.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl'),
    cclass: () => path.join(tmp, 'cc.jsonl'), survey: () => path.join(tmp, 'survey.jsonl') });
  td._setFeedStateForTest({ lastMessageAt: null, feedStartedAt: now, currentClient: null, forcedReconnects: 0 });
  const t0 = now;
  quiet(() => { td._connectForTest(); advance(1); });
  outage(td._checkFeedLiveness, 32);

  checkAtMost('refused for 32 h: attempts in the first hour stay at about one a minute', b.attemptsIn(t0, t0 + HOUR), 70);
  checkAtMost('…and in the 32nd hour too (2026-12-11 02:00 UTC: 30-40 a minute)', b.attemptsIn(now - HOUR, now), 61);

  b.up = true;                                              // 06:09 UTC 11 Dec: the broker is back
  quiet(() => { advance(2 * MIN); });
  check('the broker back: exactly one connection is kept', b.alive(), 1);
  check('…and /health says connected', td.feedHealth(now).connected, true);

  quiet(() => b.broadcast('[]'));                          // (the first after 32 h also prints the 5-min summary, which zeroes the count)
  const before = td.feedHealth(now).messagesReceived;
  quiet(() => b.broadcast('[]'));
  check('one message from the broker is handled once, not once per connection', td.feedHealth(now).messagesReceived - before, 1);

  // Live again: the watchdog's real job is untouched.
  quiet(() => { advance(MIN); b.broadcast('[]'); td._checkFeedLiveness(now); });
  check('a live feed: no forced reconnect', td.feedHealth(now).connected, true);
}

// ---- TRUST (feed-logger.js) -------------------------------------------------------------------------
console.log('\n  -- TRUST logger --');
{
  const F = require('../src/feed-logger');
  const b = makeBroker();
  F._setStompitForTest(b.stompit);
  F._setLogRootForTest(tmp);
  F._initStateForTest('trust');
  const t0 = now;
  quiet(() => F._connectForTest('trust'));
  outage(F._checkLivenessForTest, 32);

  checkAtMost('refused for 32 h: attempts in the first hour stay at about one a minute', b.attemptsIn(t0, t0 + HOUR), 70);
  checkAtMost('…and in the 32nd hour too', b.attemptsIn(now - HOUR, now), 61);

  b.up = true;
  quiet(() => { advance(2 * MIN); });
  check('the broker back: exactly one connection is kept', b.alive(), 1);
  check('…and /health says connected', F.feedHealth(now).trust.connected, true);

  const before = F._stateForTest('trust').written;
  quiet(() => b.broadcast(JSON.stringify([{ header: { msg_type: '0003' } }])));
  check('one TRUST message is logged once, not once per connection', F._stateForTest('trust').written - before, 1);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log();
if (fail > 0) { console.error(`${fail} FAILED, ${pass} passed`); process.exit(1); }
console.log(`All ${pass} tests passed.`);
process.exit(0);
