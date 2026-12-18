'use strict';

// One gate for every connection attempt to Network Rail's STOMP broker on our login (live-crossings ticket 01,
// Rich agreed 17 Dec 2026). td-listener.js (TD) and feed-logger.js (VSTP, TRUST) ask it before each attempt and tell
// it how each attempt and each connection ended; it decides when the next attempt may be made.
//
// Why. Network Rail's support (CACI, 16 Dec 2026): "multiple connection attempts in a short amount of time" ban the
// login for 20 minutes, "If you connect again in that time before the ban is removed, the timer resets to 20 minutes
// again". A ban does not cut connections already open; it refuses new ones with "AMQ339009 Exception getting session".
// Our feeds used to retry within 60 s of every failure, so once banned they kept the ban alive themselves: 8 Dec 19:53
// to 11 Dec 06:09 (32 h of it without train data on this server), and the train map's 15 Dec 19:08 to 16 Dec 10:44.
// CACI again, 17 Dec: every login counts, accepted or refused; a ban ends only after 20 minutes with no attempt; a broker
// restart does NOT clear it (so what ended those two is unknown). Their threshold, "around 50-100 connection attempts
// every 15 minutes", does not fit our own bans: 8, 15 and 16 Dec each came at about the 51st login since a quiet spell
// of 20+ minutes, spread over 3-4 hours, with only 4 in the 15 minutes before each (ticket 01). The logins came from
// drops; heart-beat below is what keeps a pause in this process from becoming a drop.
//
// The rules (numbers: ticket 01's proposal, agreed 17 Dec):
//   1. A refusal means wait. After a first refusal, ONE more attempt 60-90 s later: on 14 Dec 11:05:46, while the broker
//      was restarting, TD was refused once and accepted 32 s later, so a refusal is not always a ban. A second refusal in
//      a row is a ban: no attempt on the login for 21-23 min, then one attempt; refused again, another 21-23 min.
//   2. One attempt at a time on the login, starts at least 10 s apart; when several feeds are ready, TD goes first, then
//      VSTP (read by berth-first), then TRUST (log only).
//   3. After a drop or a failed attempt: the first retry 15-30 s later, doubling to 2 min; a feed's doubling resets only
//      once a connection has stayed up 10 min, so a connection that keeps dropping backs off instead of reconnecting at
//      once (the train map's pattern: ~50 drops a day, each reconnected at once, until banned).
//      A broker that isn't there (TCP refused, no DNS) never saw a login, so those retry every 30-60 s without doubling.
//   4. The state that matters across a restart (the hold, the refusals in a row, the last attempts) is kept in a small
//      file (index.js: data/nrod-gate.json), read back at start and re-read whenever another process changed it, so a
//      deploy or a second program on the same login cannot cut a ban short. Without configure() it lives in memory
//      only (unit tests never write into data/).
//   5. One heart-beat for every connection (HEART_BEAT, below), and Network Rail's answer to it kept per feed.
// /health shows it (health()): the hold, refusals in a row, attempts in the last hour, the heart-beat answers.

const fs = require('fs');
const path = require('path');

const SEC = 1000, MIN = 60 * SEC;
const C = {
  SPACING_MS: 10 * SEC,
  IN_FLIGHT_MAX_MS: 45 * SEC,          // an attempt with no answer this long is no longer in flight (connect timeout: 30 s)
  PROBE_MS: [60 * SEC, 90 * SEC],      // rule 1: after a first refusal
  HOLD_MS: [21 * MIN, 23 * MIN],       // rule 1: after a second refusal in a row
  DROP_BASE_MS: [15 * SEC, 30 * SEC],  // rule 3
  DROP_CAP_MS: 2 * MIN,
  STABLE_MS: 10 * MIN,
  UNREACHED_MS: [30 * SEC, 60 * SEC],
  HISTORY_MS: 60 * MIN,
  // Rule 5. CONNECT's heart-beat is "we send every x ms, send us yours every y ms". Network Rail's broker (ActiveMQ
  // Artemis) cuts a connection that sends nothing for 2 x x: the drops logged as AMQ229014 "Did not receive data ...
  // within the 30000ms connection TTL" came from x = 15000. We send nothing but that heart-beat, so with 15000 any pause
  // of 15-30 s in this process (a server short of CPU, live-crossings ticket 02) cut the connection, and every cut cost
  // a login on the way back. 60000: cut after 120 s, so a pause of at least 60 s survives. CACI, 17 Dec 2026: "You can
  // give that a try". y stays 15000 (the broker's heart-beat to us; the watchdogs read the feeds' own traffic anyway).
  HEART_BEAT: '60000,15000'
};
const PRIORITY = ['td', 'vstp', 'trust'];

let file = null;
let lastSeenMtime = null;
let random = Math.random;
let st = freshShared();
let feeds = {};

function freshShared() {
  return { holdUntil: null, refusals: 0, lastRefusalAt: null, lastAttemptAt: null, attempts: [], inFlight: null };
}
function feed(name) {
  if (!feeds[name]) feeds[name] = { fails: 0, connectedAt: null, dueAt: null, heartBeat: null };
  return feeds[name];
}
const between = ([lo, hi]) => lo + Math.floor(random() * (hi - lo + 1));
const iso = ms => (ms == null ? null : new Date(ms).toISOString());
const hhmmss = ms => new Date(ms).toISOString().slice(11, 19);

// ---- the file (rule 4) ---------------------------------------------------------------------------------------------
function readFile() {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') console.error(`Network Rail gate: could not read ${file}: ${e.message}`);
    return null;
  }
}
function merge(o) {
  if (!o || typeof o !== 'object') return;
  if (o.holdUntil != null && (st.holdUntil == null || o.holdUntil > st.holdUntil)) st.holdUntil = o.holdUntil;
  if (o.lastAttemptAt != null && (st.lastAttemptAt == null || o.lastAttemptAt > st.lastAttemptAt)) st.lastAttemptAt = o.lastAttemptAt;
  if (o.lastRefusalAt != null && (st.lastRefusalAt == null || o.lastRefusalAt > st.lastRefusalAt)) {
    st.lastRefusalAt = o.lastRefusalAt;
    st.refusals = o.refusals || 0;
  }
  const seen = new Set(st.attempts.map(a => `${a.at}|${a.feed}|${a.pid}`));
  for (const a of Array.isArray(o.attempts) ? o.attempts : []) {
    if (a && !seen.has(`${a.at}|${a.feed}|${a.pid}`)) st.attempts.push(a);
  }
  st.attempts.sort((a, b) => a.at - b.at);
}
function syncFromFile() {
  if (!file) return;
  let m;
  try { m = fs.statSync(file).mtimeMs; } catch (_) { return; }
  if (m === lastSeenMtime) return;
  merge(readFile());
  lastSeenMtime = m;
}
function save(now) {
  if (!file) return;
  st.attempts = st.attempts.filter(a => now - a.at <= C.HISTORY_MS);
  const { holdUntil, refusals, lastRefusalAt, lastAttemptAt, attempts } = st;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ holdUntil, refusals, lastRefusalAt, lastAttemptAt, attempts }) + '\n');
    fs.renameSync(tmp, file);
    lastSeenMtime = fs.statSync(file).mtimeMs;
  } catch (e) { console.error(`Network Rail gate: could not write ${file}: ${e.message}`); }
}

function configure(opts = {}) {
  if ('random' in opts) random = opts.random || Math.random;
  if ('file' in opts) {
    file = opts.file || null;
    lastSeenMtime = null;
    syncFromFile();
    const now = Date.now();
    if (st.holdUntil != null && st.holdUntil > now) {
      console.error(`Network Rail gate: refused before this start; no attempt on our login until ${hhmmss(st.holdUntil)} UTC`);
    }
  }
}

// ---- the decisions ---------------------------------------------------------------------------------------------------
// A feed's retry timer has come due: may it start an attempt now? { ok: true } or { ok: false, at, why, log }.
function check(name, now = Date.now()) {
  syncFromFile();
  if (st.holdUntil != null && now < st.holdUntil) {
    return { ok: false, at: st.holdUntil, why: `Network Rail refused us: no attempt until ${hhmmss(st.holdUntil)} UTC`, log: false };
  }
  if (st.inFlight && st.inFlight.feed !== name && now - st.inFlight.at < C.IN_FLIGHT_MAX_MS) {
    return { ok: false, at: Math.max(now + SEC, (st.lastAttemptAt || now) + C.SPACING_MS), why: 'another attempt in flight', log: false };
  }
  if (st.lastAttemptAt != null && now - st.lastAttemptAt < C.SPACING_MS) {
    return { ok: false, at: st.lastAttemptAt + C.SPACING_MS, why: 'spacing', log: false };
  }
  for (const other of PRIORITY.slice(0, Math.max(0, PRIORITY.indexOf(name)))) {
    const f = feeds[other];
    if (f && f.dueAt != null && f.dueAt <= now) return { ok: false, at: now + C.SPACING_MS, why: `${other} first`, log: false };
  }
  return { ok: true };
}

// An attempt is starting (connect() is about to be called).
function started(name, now = Date.now()) {
  st.lastAttemptAt = now;
  st.inFlight = { feed: name, at: now };
  st.attempts.push({ at: now, feed: name, pid: process.pid, outcome: null });
  feed(name).dueAt = null;
  save(now);
  const inHour = st.attempts.filter(a => now - a.at <= C.HISTORY_MS).length;
  console.log(`Network Rail: ${name} connecting (attempt ${inHour} on our login in the last hour)`);
}

// What a failed connect means: 'refused' (the broker answered and turned the login down: a ban, a broker still
// starting, or a bad password), 'unreached' (no broker there to see a login), or 'failed' (anything else).
function classify(err) {
  const msg = String((err && err.message) || err || '');
  if (/AMQ339009|Exception getting session/i.test(msg)) return 'refused';
  if (err && typeof err.isApplicationError === 'function' && err.isApplicationError()) return 'refused';   // an ERROR frame
  const code = err && err.code;
  if (/\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/.test(msg)
    || ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code)) return 'unreached';
  return 'failed';
}

function backoff(f) {
  const d = Math.min(C.DROP_CAP_MS, between(C.DROP_BASE_MS) * Math.pow(2, f.fails));
  f.fails++;
  return d;
}

// How an attempt ended. Returns how long (ms) this feed should wait before asking again, or null once connected.
function result(name, outcome, now = Date.now()) {
  const f = feed(name);
  if (st.inFlight && st.inFlight.feed === name) st.inFlight = null;
  for (let i = st.attempts.length - 1; i >= 0; i--) {
    const a = st.attempts[i];
    if (a.feed === name && a.pid === process.pid && a.outcome == null) { a.outcome = outcome; break; }
  }
  let wait = null;
  if (outcome === 'connected') {
    st.refusals = 0;
    st.holdUntil = null;
    f.connectedAt = now;
  } else if (outcome === 'refused') {
    st.refusals++;
    st.lastRefusalAt = now;
    st.holdUntil = now + between(st.refusals === 1 ? C.PROBE_MS : C.HOLD_MS);
    wait = st.holdUntil - now;
    console.error(st.refusals === 1
      ? `Network Rail refused our login (${name}): one more attempt at ${hhmmss(st.holdUntil)} UTC, none before`
      : `Network Rail refused our login again (${name}, ${st.refusals} in a row): treated as a ban, `
        + `no attempt on our login until ${hhmmss(st.holdUntil)} UTC`);
  } else if (outcome === 'unreached') {
    wait = between(C.UNREACHED_MS);
  } else {
    wait = backoff(f);
  }
  save(now);
  return wait;
}

// A live connection ended (socket error, subscribe failed, or the silence watchdog let it go). Returns the wait (ms).
function dropped(name, now = Date.now()) {
  const f = feed(name);
  if (f.connectedAt != null && now - f.connectedAt >= C.STABLE_MS) f.fails = 0;
  f.connectedAt = null;
  return backoff(f);
}

// Rule 5: Network Rail's answer to our heart-beat, from a new connection's CONNECTED frame (`client.headers`). Artemis
// answers "<its heart-beat to us>,<how often it holds us to sending>": with ours taken whole, "15000,60000". It holds us to
// less when it caps the cut-off (connectionTtlMax): then the second number is half its cap, but the STOMP rule has us
// send at the larger of the two, so a cap below 120 s cuts us every time we go quiet for longer than the cap. Said in
// the journal at once, so a deploy shows it within seconds of connecting. Returns the answer as kept.
function heartBeat(name, header) {
  const ours = Number(String(C.HEART_BEAT).split(',')[0]);
  const m = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(header == null ? '' : String(header));
  const holdsUsTo = m ? Number(m[2]) : null;
  const capped = holdsUsTo != null && holdsUsTo < ours;
  feed(name).heartBeat = { sent: C.HEART_BEAT, answer: header == null ? null : String(header), capped };
  if (holdsUsTo === 0) {                               // it wants none: we send none, and its own time-out applies
    console.error(`Network Rail: ${name} heart-beat answered ${header} to our ${C.HEART_BEAT}: we send none at all, so `
      + `the broker's own time-out decides when a quiet connection is cut. Put HEART_BEAT back to 15000,15000 if this one drops`);
  } else if (capped) {
    console.error(`Network Rail: ${name} heart-beat CAPPED: it answered ${header} to our ${C.HEART_BEAT}, so it cuts us after `
      + `${(2 * holdsUsTo) / 1000} s of silence but we send every ${ours / 1000} s: this connection will be cut. Put HEART_BEAT `
      + `back to 15000,15000 (nrod-gate.js) and redeploy`);
  } else {
    console.log(`Network Rail: ${name} heart-beat ${C.HEART_BEAT}, answered ${header == null ? '(nothing)' : header}`
      + (m ? `: we send every ${Math.max(holdsUsTo, ours) / 1000} s, cut after ${(2 * Math.max(holdsUsTo, ours)) / 1000} s of silence` : ''));
  }
  return feed(name).heartBeat;
}

// A feed's retry is waiting until `dueAt` (null: nothing waiting). Read by check() for who goes first.
function waiting(name, dueAt) { feed(name).dueAt = dueAt == null ? null : dueAt; }

// The attempt in flight was disowned (the watchdog replaced it): it no longer holds the login's single slot.
function abandoned(name) {
  if (st.inFlight && st.inFlight.feed === name) st.inFlight = null;
}

function health(now = Date.now()) {
  syncFromFile();
  const recent = st.attempts.filter(a => now - a.at <= C.HISTORY_MS);
  return {
    holdUntil: st.holdUntil != null && st.holdUntil > now ? iso(st.holdUntil) : null,
    refusalsInARow: st.refusals,
    lastRefusalAt: iso(st.lastRefusalAt),
    attemptsLastHour: recent.length,
    lastAttempts: recent.slice(-6).map(a => ({ at: iso(a.at), feed: a.feed, outcome: a.outcome })),
    heartBeat: { sent: C.HEART_BEAT, answers: Object.fromEntries(PRIORITY.filter(n => feeds[n] && feeds[n].heartBeat)
      .map(n => [n, feeds[n].heartBeat.answer])) }
  };
}

module.exports = {
  configure, check, started, result, dropped, waiting, abandoned, classify, health, heartBeat, HEART_BEAT: C.HEART_BEAT,
  CONSTANTS: C, PRIORITY,
  _resetForTest() { st = freshShared(); feeds = {}; file = null; lastSeenMtime = null; random = Math.random; },
  _stateForTest: () => ({ ...st, feeds })
};
