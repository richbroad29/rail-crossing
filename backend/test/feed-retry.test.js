'use strict';

// How our Network Rail connections come back, replayed on a fake clock against a fake broker, through each module's
// own connect(), retry and watchdog, and the login's gate (src/nrod-gate.js).
//
// Two faults, two sets of cases:
//
// 9-11 Dec 2026, ONE retry loop per feed and never two connections. The app restarted at 22:03:58 UTC on 9 Dec and the
// broker refused every new session ("AMQ339009 Exception getting session") until 06:09 UTC on 11 Dec (a ban that began
// 8 Dec 19:53; what ended it is unknown: CACI, 17 Dec, says a broker restart does not clear a ban). The watchdog used
// to start a reconnect beside the retry already waiting (30-40 attempts a minute by 02:00), and when the broker came
// back two loops connected and both were kept: every TD and TRUST message twice.
//
// Network Rail's ban (live-crossings ticket 01, 17 Dec 2026). CACI, 16 Dec: too many connection attempts in a short
// time ban the login for 20 minutes, and "If you connect again in that time before the ban is removed, the timer
// resets to 20 minutes again". Our feeds retried within 60 s of every refusal, so a ban, once started, never ended
// for as long as we kept trying (the 32 hours above). The fake broker here enforces that rule. Also replayed:
// a broker restart (14 Dec 11:05, one refusal that was NOT a ban), three feeds dropping together (16 Dec 21:21), a
// deploy, a restart during a ban, and a connection that keeps dropping (the train map's pattern).
//
// The heart-beat (nrod-gate.js rule 5, 17 Dec 2026): every CONNECT asks for 60000,15000, and Network Rail's answer is
// kept and said. The fake broker answers as Artemis does: "<our y>,<our x, or half its cap if lower>".

// ---- a fake clock ---------------------------------------------------------------------------------------------------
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

const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN;

// ---- a fake broker ----------------------------------------------------------------------------------------------------
// Answers each CONNECT 50 ms later, by its mode: 'up' (a client), 'down' (TCP refused: no broker there), 'refusing'
// (AMQ339009 to everyone, as while starting up). With `bans` on it also keeps Network Rail's rule: while banned, every
// attempt is refused AND restarts the 20 minutes.
function makeBroker() {
  const b = { mode: 'up', bans: false, banUntil: 0, attempts: [], clients: [], ttlMax: Infinity };
  const feedOf = opts => { const m = /^rail-crossing-(vstp|trust)-/.exec(opts.connectHeaders['client-id']); return m ? m[1] : 'td'; };
  b.stompit = {
    connect(opts, cb) {
      const feed = feedOf(opts), at = now;
      setTimeout(() => {
        let res;
        if (b.mode === 'down') res = 'unreached';
        else if (b.bans && now < b.banUntil) { b.banUntil = now + 20 * MIN; res = 'refused'; }
        else if (b.mode === 'refusing') res = 'refused';
        else res = 'connected';
        b.attempts.push({ at, feed, res, heartBeat: opts.connectHeaders['heart-beat'] });
        if (res === 'unreached') return cb(Object.assign(new Error('connect ECONNREFUSED 18.135.122.120:61618'), { code: 'ECONNREFUSED' }));
        if (res === 'refused') return cb(new Error('AMQ339009 Exception getting session'));
        const [cx, cy] = String(opts.connectHeaders['heart-beat']).split(',').map(Number);
        const answer = `${cy},${cx * 2 > b.ttlMax ? b.ttlMax / 2 : cx}`;  // StompFrameHandlerV11: serverPingPeriod,clientPingResponse
        const c = { feed, alive: true, subs: [], handlers: {}, at: now, headers: { 'heart-beat': answer },
          subscribe(o, s) { this.subs.push(s); },
          on(ev, fn) { this.handlers[ev] = fn; return this; },
          destroy() { this.alive = false; }, disconnect() { this.alive = false; } };
        b.clients.push(c);
        cb(null, c);
      }, 50);
      return {};
    }
  };
  b.broadcast = body => {
    for (const c of b.clients) if (c.alive) for (const s of c.subs) s(null, { readString: (enc, cb) => cb(null, body) });
  };
  // The broker ends a connection (its side of a drop).
  b.drop = (feed, msg) => {
    for (const c of b.clients) if (c.alive && c.feed === feed) { c.alive = false; if (c.handlers.error) c.handlers.error(new Error(msg)); }
  };
  b.alive = feed => b.clients.filter(c => c.alive && (!feed || c.feed === feed)).length;
  b.attemptsIn = (from, to) => b.attempts.filter(a => a.at >= from && a.at < to);
  b.minGap = () => { let g = Infinity; for (let i = 1; i < b.attempts.length; i++) g = Math.min(g, b.attempts[i].at - b.attempts[i - 1].at); return g; };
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
function checkAtLeast(label, actual, min) {
  if (actual >= min) { console.log(`  PASS  ${label} (${actual})`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${actual}\n          expected: at least ${min}`); fail++; }
}
const quiet = fn => { const e = console.error, l = console.log; console.error = () => {}; console.log = () => {}; try { return fn(); } finally { console.error = e; console.log = l; } };
const secs = ms => Math.round(ms / 1000);

const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-retry-'));
const td = require('../src/td-listener');
const F = require('../src/feed-logger');
const gate = require('../src/nrod-gate');
td._setLogFilesForTest({ td: () => path.join(tmp, 'td.jsonl'), tdAll: () => path.join(tmp, 'td-all.jsonl'),
  cclass: () => path.join(tmp, 'cc.jsonl'), survey: () => path.join(tmp, 'survey.jsonl') });
F._setLogRootForTest(tmp);

// A seeded random, so a failure here is reproducible.
function seeded(seed) { return () => { seed = (seed + 0x6D2B79F5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// Every case starts from nothing: no timers, a fresh gate, a fresh broker.
function fresh({ file = null } = {}) {
  timers.clear();
  gate._resetForTest();
  gate.configure({ random: seeded(17), ...(file ? { file } : {}) });
  const b = makeBroker();
  td._setStompitForTest(b.stompit);
  F._setStompitForTest(b.stompit);
  td._setFeedStateForTest({ lastMessageAt: null, feedStartedAt: now, currentClient: null, forcedReconnects: 0 });
  return b;
}
// Start all three as the server does: TD first (index.js), then VSTP and TRUST (feed-logger.js).
function startAll() { quiet(() => { td._startForTest(); F._startForTest(); }); }
// Minutes pass: the broker sends a message a minute on every open connection, the watchdogs tick every minute.
function run(b, ms, each) {
  quiet(() => {
    const end = now + ms;
    while (now < end) {
      advance(Math.min(MIN, end - now));
      b.broadcast(JSON.stringify([]));
      td._checkFeedLiveness(now);
      F._checkLivenessForTest(now);
      if (each) each();
    }
  });
}
const allUp = () => td.feedHealth(now).connected && F.feedHealth(now).vstp.connected && F.feedHealth(now).trust.connected;

// ---------------------------------------------------------------------------------------------------------------------
console.log('\nNetwork Rail\'s rule: banned, and every attempt during a ban restarts its 20 minutes (9 Dec 22:04)\n');
{
  const b = fresh();
  b.bans = true;
  b.banUntil = now + 20 * MIN;                             // the ban was already on (the train map's reconnects)
  const t0 = now;
  startAll();
  let backAt = null;
  run(b, 2 * HOUR, () => { if (backAt == null && allUp()) backAt = now; });
  check('all three feeds get back in by themselves', backAt != null, true);
  checkAtMost('…within 30 minutes of the first refusal (minutes)', backAt == null ? Infinity : Math.round((backAt - t0) / MIN), 30);
  const banned = b.attempts.filter(a => a.res === 'refused').length;
  check('attempts while banned: the first, and one more 60-90 s later; then silence until the ban has run out', banned, 2);
  const probeGap = b.attempts[1].at - b.attempts[0].at;
  check('…the second came 60-90 s after the first', probeGap >= 60 * SEC && probeGap <= 90 * SEC + 100, true);
  check('…the next came 21-23 min after that', b.attempts[2].at - b.attempts[1].at >= 21 * MIN && b.attempts[2].at - b.attempts[1].at <= 23 * MIN + 100, true);
  check('attempts in the 2 h: 5 (2 refused, then TD, VSTP, TRUST)', b.attempts.length, 5);
  check('…TD first once accepted, then VSTP, then TRUST', b.attempts.slice(2).map(a => a.feed).join(','), 'td,vstp,trust');
  checkAtLeast('no two attempts on the login closer than 10 s (seconds)', secs(b.minGap()), 10);
  check('/health showed the hold while it was on, and clears it once in', gate.health(now).holdUntil, null);
  check('exactly one connection per feed', [b.alive('td'), b.alive('vstp'), b.alive('trust')].join(','), '1,1,1');
}

console.log('\n9-11 Dec 2026: refused for 32 hours: one retry loop, a slow one, and one connection after it\n');
{
  const b = fresh();
  b.mode = 'refusing';
  const t0 = now;
  startAll();
  run(b, 32 * HOUR);
  checkAtMost('attempts in the first hour (was ~60 a feed; 30-40 a minute by 02:00)', b.attemptsIn(t0, t0 + HOUR).length, 4);
  checkAtMost('…and in the 32nd hour', b.attemptsIn(now - HOUR, now).length, 3);
  checkAtLeast('…never two attempts within 10 s (seconds)', secs(b.minGap()), 10);
  check('the watchdog added no loop: no feed has a connection', b.alive(), 0);

  b.mode = 'up';                                          // 06:09 UTC 11 Dec: the broker is back
  const back = now;
  let backAt = null;
  run(b, 30 * MIN, () => { if (backAt == null && allUp()) backAt = now; });
  checkAtMost('the broker back: all three in within 24 min (minutes)', backAt == null ? Infinity : Math.round((backAt - back) / MIN), 24);
  check('exactly one connection per feed is kept', [b.alive('td'), b.alive('vstp'), b.alive('trust')].join(','), '1,1,1');

  quiet(() => b.broadcast('[]'));
  const tdBefore = td.feedHealth(now).messagesReceived;
  const trustBefore = F._stateForTest('trust').written;
  quiet(() => b.broadcast(JSON.stringify([{ header: { msg_type: '0003' } }])));
  check('one TD message is handled once, not once per connection', td.feedHealth(now).messagesReceived - tdBefore, 1);
  check('one TRUST message is logged once, not once per connection', F._stateForTest('trust').written - trustBefore, 1);
}

console.log('\n14 Dec 11:05: Network Rail restarts its broker: one refusal that is not a ban\n');
{
  const b = fresh();
  startAll();
  run(b, 15 * MIN);                                       // up long enough to count as stable
  check('all three up before', allUp(), true);
  const n0 = b.attempts.length;
  const T = now;
  b.mode = 'down';                                        // 11:05:08 every connection ends; TCP refused to 11:05:46
  quiet(() => { b.drop('trust', 'connection ended unexpectedly'); b.drop('td', 'connection ended unexpectedly'); b.drop('vstp', 'connection ended unexpectedly'); });
  let backAt = null;
  quiet(() => {
    for (let s = 0; s < 6 * 60; s++) {
      advance(SEC);
      if (now - T >= 38 * SEC && b.mode === 'down') b.mode = 'refusing';   // 11:05:46 AMQ339009 while it starts
      if (now - T >= 64 * SEC && b.mode === 'refusing') b.mode = 'up';     // 11:06:12 accepted
      if (backAt == null && allUp()) backAt = now;
    }
  });
  checkAtMost('all three back within 4 minutes of the drop (seconds; was 70 s)', backAt == null ? Infinity : secs(backAt - T), 240);
  const after = b.attempts.slice(n0);
  check('no 21-minute hold: refusals in a row never reached 2', after.filter(a => a.res === 'refused').length <= 1, true);
  checkAtLeast('the first retry waited at least 15 s after the drop (seconds)', secs(after[0].at - T), 15);
  checkAtMost('attempts while the broker was restarting (was 23 in 64 s)', after.filter(a => a.res !== 'connected').length, 6);
}

console.log('\n16 Dec 21:21: TRUST and VSTP drop (AMQ229014), TD 40 s later\n');
{
  const b = fresh();
  startAll();
  run(b, 15 * MIN);
  const n0 = b.attempts.length, T = now;
  quiet(() => { b.drop('trust', 'AMQ229014: Did not receive data within the 30000ms connection TTL'); b.drop('vstp', 'AMQ229014'); });
  quiet(() => advance(40 * SEC));
  quiet(() => b.drop('td', 'write EPIPE'));
  let backAt = null;
  run(b, 5 * MIN, () => { if (backAt == null && allUp()) backAt = now; });
  // run() ticks a minute at a time; the exact moment is read from the attempts instead.
  const after = b.attempts.slice(n0);
  check('three attempts, one per feed, all accepted', after.map(a => a.res).join(','), 'connected,connected,connected');
  checkAtLeast('…at least 10 s apart (seconds)', secs(Math.min(...after.slice(1).map((a, i) => a.at - after[i].at))), 10);
  checkAtMost('…the last within 2 minutes of the first drop (seconds; was 45 s)', secs(after[after.length - 1].at - T), 120);
  checkAtLeast('…no retry sooner than 15 s after its drop (seconds)', secs(after.find(a => a.feed !== 'td').at - T), 15);
}

console.log('\nA deploy: the restart connects one feed at a time\n');
{
  const b = fresh();
  const T = now;
  startAll();
  quiet(() => advance(MIN));
  check('three attempts in the first minute', b.attempts.length, 3);
  check('…TD first, then VSTP, then TRUST', b.attempts.map(a => a.feed).join(','), 'td,vstp,trust');
  check('…TD at once, the others 10 and 20 s later', b.attempts.map(a => secs(a.at - T)).join(','), '0,10,20');
}

console.log('\nA restart during a ban: the new process waits the hold out (the gate\'s file)\n');
{
  const file = path.join(tmp, 'nrod-gate.json');
  const b = fresh({ file });
  b.mode = 'refusing';
  startAll();
  quiet(() => advance(3 * MIN));                          // refused, the probe refused: the hold is on
  const hold = gate.health(now).holdUntil;
  check('a hold of 21-23 minutes is on', hold != null, true);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('…and on disk', new Date(stored.holdUntil).toISOString(), hold);

  // The restart: a new process (fresh gate state), the same file.
  quiet(() => advance(30 * SEC));
  const b2 = fresh({ file });
  b2.mode = 'up';
  const restartAt = now;
  startAll();
  quiet(() => advance(5 * MIN));
  check('no attempt in the first 5 minutes after the restart', b2.attempts.length, 0);
  quiet(() => advance(25 * MIN));
  check('the first attempt only once the hold is over', b2.attempts.length > 0 && b2.attempts[0].at >= Date.parse(hold), true);
  check('…and all three in after it', allUp(), true);
  checkAtMost('(the restart came ~3.5 min into the hold; minutes until back)', Math.round((b2.attempts[2].at - restartAt) / MIN), 21);
}

console.log('\nA connection that keeps dropping (the train map: ~50 drops a day, each reconnected at once)\n');
{
  const b = fresh();
  quiet(() => td._startForTest());
  const waits = [];
  let lastDrop = null;
  // TD only. The broker ends it 3 minutes after every connect, for two hours.
  quiet(() => {
    for (let s = 0; s < 2 * 3600; s++) {
      advance(SEC);
      for (const c of b.clients) if (c.alive && now - c.at >= 3 * MIN) { lastDrop = now; b.drop('td', 'AMQ229014'); }
      const a = b.attempts[b.attempts.length - 1];
      if (a && lastDrop != null && a.at >= lastDrop && !a.counted) { a.counted = true; waits.push(a.at - lastDrop); }
    }
  });
  const T = now;
  checkAtLeast('every reconnect waited at least 15 s (seconds)', secs(Math.min(...waits)), 15);
  check('the waits grow: the last ones are 2 minutes', secs(waits[waits.length - 1]) >= 60, true);
  checkAtMost('attempts in the second hour (reconnecting at once would be 20)', b.attemptsIn(T - HOUR, T).length, 13);

  // A connection that then stays up 10 minutes resets the doubling: the next drop waits 15-30 s again.
  quiet(() => {
    let dropAt = null;
    for (let s = 0; s < 20 * 60; s++) {
      advance(SEC);
      if (dropAt == null && b.alive('td') && now - b.clients[b.clients.length - 1].at >= 11 * MIN) { dropAt = now; b.drop('td', 'AMQ229014'); }
    }
    const a = b.attempts.find(x => dropAt != null && x.at >= dropAt);
    waits.push(a ? a.at - dropAt : Infinity);
  });
  const w = waits[waits.length - 1];
  check('after 11 minutes up, the next drop waits 15-30 s again', w >= 15 * SEC && w <= 30 * SEC + 1000, true);
}

console.log('\nThe heart-beat: 60000,15000 on every connection, and Network Rail\'s answer kept\n');
{
  const b = fresh();
  startAll();
  run(b, 2 * MIN);
  const sent = [...new Set(b.attempts.map(a => `${a.feed} ${a.heartBeat}`))].sort().join(' | ');
  check('TD, TRUST and VSTP each ask for 60000,15000', sent, 'td 60000,15000 | trust 60000,15000 | vstp 60000,15000');
  const h = gate.health(now).heartBeat;
  check('/health: what we send', h.sent, '60000,15000');
  check('/health: Network Rail\'s answer per feed (taken whole)', JSON.stringify(h.answers), JSON.stringify({ td: '15000,60000', vstp: '15000,60000', trust: '15000,60000' }));

  // A broker that caps the cut-off at 60 s: it answers 15000,30000 and the journal says so at once.
  const b2 = fresh();
  b2.ttlMax = 60 * SEC;
  const errs = [];
  const e = console.error; console.error = m => errs.push(String(m));
  const l = console.log; console.log = () => {};
  try { td._startForTest(); F._startForTest(); advance(2 * MIN); } finally { console.error = e; console.log = l; }
  check('capped: the answer is kept', gate.health(now).heartBeat.answers.td, '15000,30000');
  check('capped: one line per feed says it will be cut', errs.filter(m => /heart-beat CAPPED/.test(m)).length, 3);
  check('capped: the line names the cut-off and the fix', /cuts us after 60 s of silence but we send every 60 s.*15000,15000/.test(errs.find(m => /CAPPED/.test(m)) || ''), true);

  // The gate's own reading of an answer.
  const q = fn => { const e1 = console.error, l1 = console.log; console.error = () => {}; console.log = () => {}; try { return fn(); } finally { console.error = e1; console.log = l1; } };
  check('answer 15000,60000: not capped', q(() => gate.heartBeat('td', '15000,60000')).capped, false);
  check('answer 15000,120000: not capped (it asks for less often)', q(() => gate.heartBeat('td', '15000,120000')).capped, false);
  check('answer 0,15000: capped', q(() => gate.heartBeat('td', '0,15000')).capped, true);
  check('no answer at all: kept as null, not capped', JSON.stringify(q(() => gate.heartBeat('td', undefined))), JSON.stringify({ sent: '60000,15000', answer: null, capped: false }));
}

console.log('\nWhat a failed connect means\n');
{
  check('AMQ339009 is a refusal', gate.classify(new Error('AMQ339009 Exception getting session')), 'refused');
  check('any ERROR frame answering CONNECT is a refusal', gate.classify(Object.assign(new Error('AMQ229031: Unable to validate user'), { isApplicationError: () => true })), 'refused');
  check('TCP refused: no broker there to see a login', gate.classify(Object.assign(new Error('connect ECONNREFUSED 18.135.122.120:61618'), { code: 'ECONNREFUSED' })), 'unreached');
  check('no DNS: the same', gate.classify(new Error('getaddrinfo ENOTFOUND publicdatafeeds.networkrail.co.uk')), 'unreached');
  check('a timeout is a failure (it may have reached the broker)', gate.classify(new Error('connect timed out')), 'failed');
  check('a reset is a failure', gate.classify(new Error('read ECONNRESET')), 'failed');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log();
if (fail > 0) { console.error(`${fail} FAILED, ${pass} passed`); process.exit(1); }
console.log(`All ${pass} tests passed.`);
process.exit(0);
