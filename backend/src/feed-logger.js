'use strict';

// Records two more Network Rail feeds, for berth-first Phase 0 (docs/berth-first-design.md §7, on
// main). Each line is { rx, msg }: the receive time and the message exactly as sent, so the replay can
// feed them back in the order the live code would have seen them. Berth-first engines read both, through
// `readers` (below): short-notice timetables (src/vstp.js) and same-day cancellations (src/cancellations.js).
//
//   VSTP_ALL           short-notice timetables (replacement trains, ECS, freight, specials)
//                      -> data/logs/vstp/vstp-<London date>.jsonl
//   TRAIN_MVT_ALL_TOC  TRUST train movements (activation, cancellation, reinstatement, change of
//                      origin/identity/location, movements) -> data/logs/trust/trust-<date>.jsonl
//
// One STOMP connection per feed, separate from the TD listener's: a feed we are not entitled to
// gets an ERROR frame, and that must not take the berth feed down with it. Same hardening as the
// TD listener (connect timeout, single-flight backoff, the stompit ERROR-frame fix), plus a
// liveness check on TRUST, which is never quiet. VSTP is: hours can pass without one.
//
// Files are written plain for the current day and gzipped once the London date has moved on
// (rotate(), daily at 03:20 — after td-rotation 03:00 and sclass-rotation 03:10), together with
// td-listener's national C-Class log (data/logs/td-all/). How long each is kept: KEEP_DAYS.
// The same run gzips and prunes the daily app log (data/logs/<date>.jsonl: LDB lateness, state,
// held, closures) the same way (from 2026-12-01; it was left plain, 17 MB a day vs 0.4 gzipped).
// Nothing at startup reads it (the sighting seed and the berth-first restart read the TD logs), and
// the analysis scripts read .jsonl.gz as well — pass their globs as '<date>*.jsonl*'.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream');
const { londonDateStamp } = require('./time-utils');
const { hardenClient } = require('./td-listener');
// When an attempt may be made, and how long to wait after each ending: one gate for our whole Network Rail login,
// shared with the TD listener (nrod-gate.js, live-crossings ticket 01). Feed keys are the gate's feed names.
const gate = require('./nrod-gate');

const HOST = 'publicdatafeeds.networkrail.co.uk';
const PORT = 61618;
const LOG_ROOT = path.join(__dirname, '..', 'data', 'logs');
const CONNECT_TIMEOUT_MS = 30 * 1000;
const WATCHDOG_TICK_MS = 60 * 1000;
// How late a waiting retry or an attempt may run before the watchdog calls it stuck (td-listener.js).
const STUCK_GRACE_MS = 60 * 1000;
// Days each log is kept. Every folder here is gzipped the day after it is written.
// td-all is written by td-listener.js (the national C-Class log) but rotated here, with the others
// that are gzipped daily rather than after 7 days: they are the big ones.
// One policy for every log (retention.js: Rich 2026-11-19, 120 days from 2026-12-01). Volume test 2026-11-19 (evening
// rate): TRUST ~670 MB/day raw at ~16x, national C-Class ~280 MB/day raw at ~6-9x. VSTP is tiny.
const { KEEP_DAYS: KEEP } = require('./retention');
// runs: the berth-first engines' run records (src/run-log.js, Yapton ticket 26 part 4), read back at startup.
// cancellations: what src/cancellations.js read from TRUST, cut down (~0.5 MB a day gzipped), for a restart and the replays.
const KEEP_DAYS = { vstp: KEEP, trust: KEEP, 'td-all': KEEP, runs: KEEP, cancellations: KEEP };

// staleMs: silence that forces a reconnect. null = never (VSTP is genuinely quiet for hours).
const FEEDS = {
  vstp:  { topic: '/topic/VSTP_ALL',          staleMs: null },
  trust: { topic: '/topic/TRAIN_MVT_ALL_TOC', staleMs: 5 * 60 * 1000 }
};

let stompit = null;
let logRoot = LOG_ROOT;
// Readers of a feed's messages (start({ on: { vstp: fn, trust: fn } })), each called with (message, received ms) after the
// message is logged; a reader's fault is caught and costs nothing else. TRUST sends ~830,000 messages a day and its reader
// wants 1 in 20, so a reader is handed the message already parsed for the log, not the line parsed again.
let readers = {};
// key -> { client, retry: { timer, dueAt } | null, attempt: { startedAt } | null, lastMessageAt, startedAt,
//         received, written, forced }. While disconnected: one retry waiting OR one attempt in flight, never more.
const state = {};
const freshState = now => ({ client: null, retry: null, attempt: null, lastMessageAt: null,
  startedAt: now, received: 0, written: 0, forced: 0 });

function dirFor(key) { return path.join(logRoot, key); }
function fileFor(key, stamp = londonDateStamp()) { return path.join(dirFor(key), `${key}-${stamp}.jsonl`); }

// TRUST bodies are a JSON array of messages; VSTP a single object. null if it can't be parsed.
function messagesOf(key, body) {
  try { const parsed = JSON.parse(body); return Array.isArray(parsed) ? parsed : [parsed]; } catch (e) {
    console.error(`${key} feed: unparseable message (${e.message}) — logged raw`);
    return null;
  }
}
// One line per message.
function linesFor(key, body, rx, msgs = messagesOf(key, body)) {
  return msgs ? msgs.map(m => JSON.stringify({ rx, msg: m })) : [JSON.stringify({ rx, raw: body })];
}

function record(key, body, now = new Date()) {
  const st = state[key];
  st.lastMessageAt = now.getTime();
  st.received++;
  const msgs = messagesOf(key, body), lines = linesFor(key, body, now.toISOString(), msgs);
  try {
    fs.mkdirSync(dirFor(key), { recursive: true });
    fs.appendFileSync(fileFor(key, londonDateStamp(now)), lines.join('\n') + '\n');
    st.written += lines.length;
  } catch (e) { console.error(`${key} feed: write failed: ${e.message}`); }
  const read = readers[key];
  if (read) {
    for (const m of msgs || []) {
      try { if (m) read(m, now.getTime()); } catch (e) { console.error(`${key} feed: reader failed: ${e.message}`); }
    }
  }
}

function dropClient(key) {
  const st = state[key];
  if (!st.client) return;
  const c = st.client;
  st.client = null;
  try { c.destroy ? c.destroy() : c.disconnect(); } catch (_) { /* already gone */ }
}

// ONE retry loop per feed: the 9-11 Dec 2026 fault and its fix are described at td-listener.js's
// scheduleReconnect. TRUST had it too (two connections, every message logged twice, 06:10-12:44 on 11 Dec).
// When it comes due the retry asks the login's gate, which can move it later (re-armed, still the one retry).
function scheduleReconnect(key, delayMs, why) {
  const st = state[key];
  if (st.retry || st.attempt) return;                  // already on the way back: one loop only
  console.error(`${key} feed: reconnecting in ${Math.round(delayMs / 1000)}s (${why})`);
  armRetry(key, Date.now() + delayMs);
}

function armRetry(key, dueAt) {
  const st = state[key];
  const r = { timer: null, dueAt };
  r.timer = setTimeout(() => {
    if (st.retry !== r) return;
    st.retry = null;
    const g = gate.check(key);
    if (!g.ok) { armRetry(key, g.at); return; }
    connect(key);
  }, Math.max(0, dueAt - Date.now()));
  st.retry = r;
  gate.waiting(key, dueAt);
}

// Abandon the reconnect under way: cancel a waiting retry, disown an attempt in flight.
function cancelReconnect(key) {
  const st = state[key];
  if (st.retry) { clearTimeout(st.retry.timer); st.retry = null; }
  if (st.attempt) gate.abandoned(key);
  st.attempt = null;
  gate.waiting(key, null);
}

function reconnectOnTime(st, now) {
  if (st.retry) return now <= st.retry.dueAt + STUCK_GRACE_MS;
  if (st.attempt) return now - st.attempt.startedAt <= CONNECT_TIMEOUT_MS + STUCK_GRACE_MS;
  return false;
}

function connect(key) {
  const st = state[key];
  const { topic } = FEEDS[key];
  if (!stompit) stompit = require('stompit');
  const me = { startedAt: Date.now() };
  st.attempt = me;
  const mine = () => st.attempt === me;                // false once the watchdog replaces this attempt
  gate.started(key, me.startedAt);
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    if (!mine()) return;
    st.attempt = null;
    console.error(`${key} feed: connect timed out`);
    scheduleReconnect(key, gate.result(key, 'failed'), 'connect timeout');
  }, CONNECT_TIMEOUT_MS);

  const pending = stompit.connect({
    host: HOST, port: PORT,
    connectHeaders: {
      host: '/', login: process.env.NR_FEED_USER, passcode: process.env.NR_FEED_PASS,
      'heart-beat': gate.HEART_BEAT, 'client-id': `rail-crossing-${key}-${process.pid}`
    }
  }, (err, client) => {
    if (settled || !mine()) {                          // timed out, or replaced: never a second client
      settled = true;
      clearTimeout(timer);
      try { client && client.destroy(); } catch (_) {}
      return;
    }
    settled = true;
    clearTimeout(timer);
    st.attempt = null;
    if (err) {
      const kind = gate.classify(err);
      console.error(`${key} feed: connect failed: ${err.message}`);
      scheduleReconnect(key, gate.result(key, kind), `connect ${kind}`);
      return;
    }
    gate.result(key, 'connected');
    gate.heartBeat(key, client.headers && client.headers['heart-beat']);
    if (st.client) dropClient(key);                    // one connection: an older one is let go, not kept
    st.client = client;
    console.log(`${key} feed: connected, subscribing to ${topic}`);
    client.subscribe({ destination: topic, ack: 'auto' }, (subErr, message) => {
      if (client !== st.client) return;                // a connection we have let go
      if (subErr) {
        console.error(`${key} feed: subscribe failed: ${subErr.message}`);
        dropClient(key);
        scheduleReconnect(key, gate.dropped(key), 'subscribe failed');
        return;
      }
      message.readString('utf-8', (readErr, body) => {
        if (readErr) { console.error(`${key} feed: read failed: ${readErr.message}`); return; }
        record(key, body);
      });
    });
    client.on('error', e => {
      if (client !== st.client) return;                // an old connection's last words
      console.error(`${key} feed: STOMP error: ${e.message}`);
      dropClient(key);
      scheduleReconnect(key, gate.dropped(key), 'socket error');
    });
  });
  hardenClient(pending);
}

function checkLiveness(now = Date.now()) {
  for (const [key, { staleMs }] of Object.entries(FEEDS)) {
    const st = state[key];
    if (!st || staleMs == null) continue;
    const since = st.lastMessageAt || st.startedAt;
    if (since == null || now - since <= staleMs) continue;
    if (!st.client && reconnectOnTime(st, now)) continue;   // being refused: that loop reconnects when it can
    st.forced++;
    console.error(`${key} feed: silent for ${Math.round((now - since) / 1000)}s — forcing a reconnect`);
    dropClient(key);
    st.lastMessageAt = now;
    cancelReconnect(key);                              // a stuck reconnect is replaced, never added to
    scheduleReconnect(key, gate.dropped(key, now), 'watchdog: feed silent');
  }
}

function gzipFile(src) {
  return new Promise((resolve, reject) => {
    pipeline(fs.createReadStream(src), zlib.createGzip(), fs.createWriteStream(src + '.gz'), err => {
      if (err) return reject(err);
      fs.unlink(src, e => (e ? reject(e) : resolve(src + '.gz')));
    });
  });
}

// Gzip every day except today (London), prune anything older than PRUNE_AFTER_DAYS.
async function rotate(now = new Date()) {
  const today = londonDateStamp(now);
  let gzipped = 0, pruned = 0;
  for (const [key, keepDays] of Object.entries(KEEP_DAYS)) {
    const dir = dirFor(key);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(new RegExp(`^${key}-(\\d{4}-\\d{2}-\\d{2})\\.jsonl(\\.gz)?$`));
      if (!m) continue;
      const full = path.join(dir, f);
      const ageDays = (Date.parse(today + 'T00:00:00Z') - Date.parse(m[1] + 'T00:00:00Z')) / 86400000;
      if (ageDays > keepDays) {
        try { fs.unlinkSync(full); pruned++; } catch (e) { console.error(`feed rotation: prune ${f} failed: ${e.message}`); }
        continue;
      }
      if (m[1] < today && !m[2]) {
        try { await gzipFile(full); gzipped++; } catch (e) { console.error(`feed rotation: gzip ${f} failed: ${e.message}`); }
      }
    }
  }
  // The daily app log, data/logs/<date>.jsonl: same rules — gzipped once its London day is over,
  // pruned at the same age (see top). logger.js writes only to today's London file.
  if (fs.existsSync(logRoot)) {
    for (const f of fs.readdirSync(logRoot)) {
      const m = f.match(/^(\d{4}-\d{2}-\d{2})\.jsonl(\.gz)?$/);
      if (!m) continue;
      const full = path.join(logRoot, f);
      const ageDays = (Date.parse(today + 'T00:00:00Z') - Date.parse(m[1] + 'T00:00:00Z')) / 86400000;
      if (ageDays > KEEP) {
        try { fs.unlinkSync(full); pruned++; } catch (e) { console.error(`feed rotation: prune ${f} failed: ${e.message}`); }
        continue;
      }
      if (m[1] < today && !m[2]) {
        try { await gzipFile(full); gzipped++; } catch (e) { console.error(`feed rotation: gzip ${f} failed: ${e.message}`); }
      }
    }
  }
  if (gzipped || pruned) console.log(`feed rotation: ${gzipped} gzipped, ${pruned} pruned`);
  return { gzipped, pruned };
}

function msUntilNext0320Local() {
  const now = new Date();
  const target = new Date(now);
  target.setHours(3, 20, 0, 0);
  if (target <= now) target.setDate(target.getDate() + 1);
  return target - now;
}

function start({ on = {} } = {}) {
  readers = on || {};
  const now = Date.now();
  for (const key of Object.keys(FEEDS)) {
    state[key] = freshState(now);
    scheduleReconnect(key, 0, 'start');                // through the gate: one at a time, 10 s apart, after TD
  }
  setInterval(() => checkLiveness(), WATCHDOG_TICK_MS).unref();
  setTimeout(function tick() {
    rotate().catch(e => console.error('feed rotation failed:', e.message));
    setTimeout(tick, 24 * 3600 * 1000).unref();
  }, msUntilNext0320Local()).unref();
  // A summary every 30 min, so the journal shows each feed is alive without a line per message.
  setInterval(() => {
    for (const [key, st] of Object.entries(state)) {
      console.log(`${key} feed: ${st.received} frames, ${st.written} messages logged`
        + (st.forced ? `, ${st.forced} forced reconnects` : ''));
      st.received = 0; st.written = 0;
    }
  }, 30 * 60 * 1000).unref();
}

// For GET /health: how long since each feed last delivered.
function feedHealth(now = Date.now()) {
  const out = {};
  for (const [key, st] of Object.entries(state)) {
    const since = st.lastMessageAt || st.startedAt;
    out[key] = { connected: st.client !== null, lastMessageAt: st.lastMessageAt ? new Date(st.lastMessageAt).toISOString() : null,
      staleSecs: since == null ? null : Math.round((now - since) / 1000), forcedReconnects: st.forced };
  }
  return out;
}

module.exports = {
  start, rotate, feedHealth, FEEDS, KEEP_DAYS, logDir: dirFor,
  _linesFor: linesFor,
  _setLogRootForTest(dir) { logRoot = dir; },
  _setReadersForTest(on) { readers = on || {}; },
  _initStateForTest(key) { state[key] = freshState(Date.now()); },
  _recordForTest: record,
  // The 9-11 Dec retry test (test/feed-retry.test.js) drives connect() and the watchdog against a fake broker.
  _setStompitForTest(stub) { stompit = stub; },
  _connectForTest(key) { connect(key); },
  _checkLivenessForTest: now => checkLiveness(now),
  _stateForTest: key => state[key],
  _startForTest: () => { for (const key of Object.keys(FEEDS)) { state[key] = freshState(Date.now()); scheduleReconnect(key, 0, 'start'); } }
};
