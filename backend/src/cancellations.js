'use strict';
// Trains Network Rail cancels on the day (live-crossings ticket 16; Rich agreed 28 Dec 2026), and trains it changes on the day
// to start from a station beyond the crossing (ticket 19; Rich agreed 31 Dec 2026).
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
// A train changed to start further on gets no cancellation, only a change of origin (0006): its new first station's booked
// departure. It is off the page while that is later than it was booked over the crossing, by rules 1 (uid and day), 2 and 4:
// 59 trains in 36 days at five of the first six crossings (~/rc-data/coo/README.md), none of which came; the page had listed
// them for a median 31-67 min more, 47 of them as the next closure. The message is about where the train starts, not whether it
// passes: 2D54 of 21 Dec came all the same, stopping as booked, and the signalling had it 13 min before Pevensey (rule 2). To
// withdraw or move a change Network Rail sends another 0006, so the LATEST one counts: back at its booked origin, or anywhere
// before the crossing, and the train is on the page again (1B20, Yapton, 2 Dec: moved, put back 2 min later, and crossed). A
// cancellation or reinstatement says nothing about where it starts, nor the other way round: the two are held apart.
//
// TRUST names a train by its own id (train_id) and gives its uid only once, when it is activated (0001; a median 1 h before
// it starts, 8 h at most). ~36,000 are activated a day in the country, ~700 of them booked at our first six crossings: only
// those are held (`booked`, from the timetable in force). Every train in the country took 7 MB on a usual day and 11.5 at
// most, on a server with 257 MB free at its lowest (29 Dec 2026). An activation can come before the timetable that has the
// train (the 04:00 refresh, a short-notice timetable); so every message is kept in the file below whoever it is about, and
// when a timetable brings in a train not booked before, the file is read again (follow).
//
// Where on the journey: TRUST gives the booked departure from the place it is cancelled from, and from the origin. Only
// their DIFFERENCE is used, against the timetable's own (originMins to estimatedCrossingMins): whether TRUST's clock
// times are an hour out in summer has not been measured (our log starts 19 Nov), and a difference can't be.
//
// What is read is kept, cut down, in data/logs/cancellations/ (a line a message, ~2 MB a day), so that a restart does not
// forget the trains already named or cancelled, so that follow can read them again, and so that a replay can be given them (tools/replay/replay-day.js; for days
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
//   { t: 'starts', train, at }          `train`, not `id`: the code before ticket 19 took any line it did not know for a
//                                       reinstatement. Rolled back to, it reads these files, finds no id and passes over it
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
    case '0006': { const at = mins(b.dep_timestamp); return Number.isFinite(at) ? { t: 'starts', train: b.train_id, at } : null; }
    case '0007': return b.revised_train_id && b.revised_train_id !== b.train_id ? { t: 'renamed', id: b.train_id, to: b.revised_train_id } : null;
    default: return null;
  }
}

class Cancellations {
  // booked: the timetable uids to remember, a Set; null: every train.
  constructor(booked = null) {
    this.booked = booked;
    this.dates = [];              // newest first: { stamp, named: Map train_id -> 'uid|day|dep', off (cancelled from) and starts: Map 'uid|day' -> minutes into its journey }
  }

  _date(nowMs) {
    const stamp = londonDateStamp(new Date(nowMs));
    if (!this.dates.length || stamp > this.dates[0].stamp) {
      const oldest = shiftDateStamp(stamp, 1 - KEEP_DATES);
      this.dates = [{ stamp, named: new Map(), off: new Map(), starts: new Map() }, ...this.dates.filter(d => d.stamp >= oldest)];
    }
    return this.dates[0];
  }

  _named(id) {
    for (const d of this.dates) { const v = d.named.get(id); if (v !== undefined) return v; }
    return undefined;
  }

  // Take in one record (trustRecord), received at nowMs. Returns null for one about a train that was never named here (it is
  // not booked at our crossings, or we were not listening), which can't be matched to anything; else what it changed: { uid, day, cancelled } for a run cancelled
  // or reinstated, { uid, day, starts: minutes into its journey } for one given a new start, {} for a train named.
  apply(rec, nowMs = Date.now()) {
    const today = this._date(nowMs);
    if (rec.t === 'named' && this.booked && !this.booked.has(rec.uid)) return null;
    if (rec.t === 'named') { today.named.set(rec.id, whole(`${runOf(rec.uid, rec.day)}|${rec.dep}`)); return {}; }
    const named = this._named(rec.t === 'starts' ? rec.train : rec.id);
    if (named === undefined) return null;
    if (rec.t === 'renamed') { today.named.set(rec.to, named); return {}; }
    const [uid, day, dep] = named.split('|');
    const run = whole(runOf(uid, day));
    if (rec.t === 'starts') {
      const starts = rec.at - Number(dep);
      for (const d of this.dates) d.starts.delete(run);
      if (starts > 0) today.starts.set(run, starts);
      return { uid, day, starts };
    }
    for (const d of this.dates) d.off.delete(run);
    if (rec.t === 'cancelled') today.off.set(run, rec.at == null ? 0 : rec.at - Number(dep));
    return { uid, day, cancelled: rec.t === 'cancelled' };
  }

  // Is this timetable entry's train (schedule-parser shape) cancelled at the crossing the entry is for, or changed to start
  // beyond it?
  covers(entry) {
    if (!entry || !entry.uid) return false;
    const run = runOf(entry.uid, entry.serviceDate), here = entry.estimatedCrossingMins - entry.originMins;   // originMins unknown: NaN, only a whole journey is sure
    if (this.dates.some(d => d.starts.get(run) > here)) return true;
    for (const d of this.dates) {
      const from = d.off.get(run);
      if (from === undefined) continue;
      return from <= 0 || from <= here;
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

// Put back what was said up to nowMs, from the files keep() wrote (gzipped once their day is over: feed-logger.js), in place
// of what the store holds. A line at a time, and a train that is not booked is passed over unparsed: the files hold the
// whole country. A file that can't be read leaves the store as it was. Returns the number of messages taken in.
const NAMED = /"t":"named".*?"uid":"([^"]*)"/;
function restore(store, dir, nowMs = Date.now()) {
  const today = londonDateStamp(new Date(nowMs)), read = new Cancellations(store.booked);
  let n = 0;
  for (let k = KEEP_DATES - 1; k >= 0; k--) {
    const f = fileFor(dir, shiftDateStamp(today, -k));
    let buf = null;
    try {
      if (fs.existsSync(f)) buf = fs.readFileSync(f);
      else if (fs.existsSync(`${f}.gz`)) buf = zlib.gunzipSync(fs.readFileSync(`${f}.gz`));
    } catch (e) { console.error(`Cancellations: could not read ${path.basename(f)}: ${e.message}`); return 0; }
    for (let i = 0, end; buf && i < buf.length; i = end + 1) {
      end = buf.indexOf(10, i); if (end < 0) end = buf.length;
      const line = buf.toString('latin1', i, end), named = store.booked && NAMED.exec(line);
      if (!line || (named && !store.booked.has(named[1]))) continue;
      try { const { rx, ...rec } = JSON.parse(line); if (rx <= nowMs && read.apply(rec, rx)) n++; } catch (e) { /* a half-written last line */ }
    }
  }
  store.dates = read.dates;
  return n;
}

// The timetable now in force (timetable-publish.js byCrossing: { [id]: { trains } }): its trains are the ones remembered. If
// any was not booked before, what was said of it already is read back from the files. Returns the messages read, or null
// where no train is new. Call it before the engines are given the timetable, so that they are given both at once.
function follow(store, byCrossing, dir, nowMs = Date.now()) {
  const booked = new Set(), before = store.booked;
  for (const x of Object.values(byCrossing)) for (const t of x.trains) if (t.uid) booked.add(t.uid);
  store.booked = booked;
  for (const uid of booked) if (!before || !before.has(uid)) return restore(store, dir, nowMs);
  return null;
}

module.exports = { Cancellations, trustRecord, keep, restore, follow, KEEP_DATES };
