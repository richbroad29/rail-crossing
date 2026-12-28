'use strict';
// Trains Network Rail cancels on the day (live-crossings ticket 16; Rich agreed 28 Dec 2026).
//
// The timetable's own cancellations arrive with it at 04:00. A train cancelled after that is only in the movement feed
// (TRUST), which was logged and not read, so the page went on listing it until a few minutes before it was due: 1.1 a day
// at Portslade, 1.6 at Yapton, 1.3 at Polegate (20 Nov-27 Dec 2026; ~/rc-data/canx/README.md).
//
// The rule, at every berth-first crossing, with no setting (engines.js hands each engine the one store):
//   1. a train is cancelled HERE if it is cancelled from a point on its journey at or before the crossing. It is matched by
//      its timetable uid and the day it starts, never by its number;
//   2. only a train the signalling does not have is hidden (engine.js _select). One it has is timed and shown as ever,
//      whatever this says: 5 of 269 cancelled trains ran all the same at the three live crossings in 36 days. Replayed,
//      each was back on the page 9-42 min before it crossed, and BARRIERS DOWN was at the same seconds;
//   3. a reinstatement brings it back;
//   4. with no messages nothing is known to be cancelled, and the page is as it was.
//
// TRUST names a train by its own id (train_id) and gives its uid only once, when it is activated (0001; a median 1 h before
// it starts, 8 h at most). So every activation in the country is remembered for two London dates (~36,000 a day): one can
// come before the timetable that names the train. Measured over 38 days
// run through one store: 7 MB held on a usual day, 11.5 at most (25 Dec, 30,000 trains cancelled); it does not add up.
//
// Where on the journey: TRUST gives the booked departure from the place it is cancelled from, and from the origin. Only
// their DIFFERENCE is used, against the timetable's own (originMins to estimatedCrossingMins): whether TRUST's clock
// times are an hour out in summer has not been measured (our log starts 19 Nov), and a difference can't be.
//
// What is read is kept, cut down, in data/logs/cancellations/ (a line a message, ~2 MB a day), so that a restart does not
// forget the trains already named or cancelled, and so that a replay can be given them (tools/replay/replay-day.js; for days
// before this was live, tools/replay/cancellations-cut.js makes the same files from TRUST's own log, ~670 MB a day).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { londonDateStamp, shiftDateStamp } = require('./time-utils');

const KEEP_DATES = 2;   // London dates of activations and cancellations remembered, today included

// A joined-up string is held by V8 as its pieces, twice the size. There are tens of thousands of these: held whole.
const whole = s => Buffer.from(s, 'latin1').toString('latin1');
const runOf = (uid, day) => `${uid}|${day}`;

// One TRUST message (a log line's `msg`) cut to what is read here, or null for one that says nothing about a cancellation.
//   { t: 'named', id, uid, day, dep }   dep, at: booked departures, minutes on TRUST's own clock
//   { t: 'cancelled', id, at }          { t: 'reinstated', id }          { t: 'renamed', id, to }
function trustRecord(msg) {
  const type = msg && msg.header && msg.header.msg_type, b = msg && msg.body;
  if (!b || !b.train_id) return null;
  const mins = v => (v ? Number(v) / 60e3 : null);
  switch (type) {
    case '0001': {
      const uid = String(b.train_uid || '').trim(), day = String(b.tp_origin_timestamp || '').slice(0, 10), dep = mins(b.origin_dep_timestamp);
      return uid && day && Number.isFinite(dep) ? { t: 'named', id: b.train_id, uid, day, dep } : null;
    }
    case '0002': return { t: 'cancelled', id: b.train_id, at: mins(b.dep_timestamp) };
    case '0005': return { t: 'reinstated', id: b.train_id };
    case '0007': return b.revised_train_id && b.revised_train_id !== b.train_id ? { t: 'renamed', id: b.train_id, to: b.revised_train_id } : null;
    default: return null;
  }
}

class Cancellations {
  constructor() {
    this.dates = [];              // newest first: { stamp, named: Map train_id -> 'uid|day|dep', off: Map 'uid|day' -> minutes into its journey }
  }

  _date(nowMs) {
    const stamp = londonDateStamp(new Date(nowMs));
    if (!this.dates.length || stamp > this.dates[0].stamp) {
      const oldest = shiftDateStamp(stamp, 1 - KEEP_DATES);
      this.dates = [{ stamp, named: new Map(), off: new Map() }, ...this.dates.filter(d => d.stamp >= oldest)];
    }
    return this.dates[0];
  }

  _named(id) {
    for (const d of this.dates) { const v = d.named.get(id); if (v !== undefined) return v; }
    return undefined;
  }

  // Take in one record (trustRecord), received at nowMs. Returns null for one about a train that was never named here (we were
  // not listening), which can't be matched to anything; else what it changed: { uid, day, cancelled } for a run cancelled
  // or reinstated, {} for a train named.
  apply(rec, nowMs = Date.now()) {
    const today = this._date(nowMs);
    if (rec.t === 'named') { today.named.set(rec.id, whole(`${runOf(rec.uid, rec.day)}|${rec.dep}`)); return {}; }
    const named = this._named(rec.id);
    if (named === undefined) return null;
    if (rec.t === 'renamed') { today.named.set(rec.to, named); return {}; }
    const [uid, day, dep] = named.split('|');
    const run = whole(runOf(uid, day));
    for (const d of this.dates) d.off.delete(run);
    if (rec.t === 'cancelled') today.off.set(run, rec.at == null ? 0 : rec.at - Number(dep));
    return { uid, day, cancelled: rec.t === 'cancelled' };
  }

  // Is this timetable entry's train (schedule-parser shape) cancelled at the crossing the entry is for?
  covers(entry) {
    if (!entry || !entry.uid) return false;
    const run = runOf(entry.uid, entry.serviceDate);
    for (const d of this.dates) {
      const from = d.off.get(run);
      if (from === undefined) continue;
      return from <= 0 || from <= entry.estimatedCrossingMins - entry.originMins;   // originMins unknown: only a whole journey is sure
    }
    return false;
  }

  get counts() {
    let named = 0, cancelled = 0;
    for (const d of this.dates) { named += d.named.size; cancelled += d.off.size; }
    return { named, cancelled };
  }
}

const fileFor = (dir, stamp) => path.join(dir, `cancellations-${stamp}.jsonl`);

function keep(dir, rec, nowMs = Date.now()) {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(fileFor(dir, londonDateStamp(new Date(nowMs))), JSON.stringify({ rx: nowMs, ...rec }) + '\n');
}

// Put back what was known before a restart, from the files keep() wrote (gzipped once their day is over: feed-logger.js).
function restore(store, dir, nowMs = Date.now()) {
  const today = londonDateStamp(new Date(nowMs));
  let n = 0;
  for (let k = KEEP_DATES - 1; k >= 0; k--) {
    const f = fileFor(dir, shiftDateStamp(today, -k));
    let text = '';
    try {
      if (fs.existsSync(f)) text = fs.readFileSync(f, 'utf8');
      else if (fs.existsSync(`${f}.gz`)) text = zlib.gunzipSync(fs.readFileSync(`${f}.gz`)).toString('utf8');
    } catch (e) { console.error(`Cancellations: could not read ${path.basename(f)}: ${e.message}`); }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { const { rx, ...rec } = JSON.parse(line); store.apply(rec, rx); n++; } catch (e) { /* a half-written last line */ }
    }
  }
  return n;
}

module.exports = { Cancellations, trustRecord, keep, restore, KEEP_DATES };
