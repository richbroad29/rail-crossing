'use strict';
// Short-notice timetables (VSTP) for berth-first engines (Yapton ticket 26, part 2).
//
// Network Rail sends a train's timetable through VSTP when it is planned at short notice (specials, ECS moves, freight,
// test trains, replacements), often the same day. feed-logger.js has logged every message since 19 Nov; until now
// nothing read them, so such a train was never linked: 7 trains crossed Yapton unlinked with a VSTP entry crossing it in
// 15 days (21 Nov-5 Dec), and their entries would link 5 (the other two ran 80+ min early, outside the link window).
//
// A VSTP schedule is the same record as the daily timetable's, in another shape: here it is turned into the parser's
// own (JsonScheduleV1) so the parser's own code reads it (schedule-parser.js applyScheduleRecords), by the update
// extract's STP rules (N new, O overlay, C cancel; the higher wins). Its shape:
//   - schedule_segment is an ARRAY (one segment);
//   - times are HHMMSS ("060530" = 06:05½), blank when absent; the parser's are HHMM / HHMMH;
//   - a location is { location: { tiploc: { tiploc_id } } };
//   - CIF_train_uid of a new train carries a leading space (" 37465"); an overlay or cancellation names a CIF uid.
// A Delete takes back an earlier VSTP Create of the same schedule (uid, start date, STP); it never touches the daily
// timetable. Only berth-first engines read the result (engines.js): the classic engine is left exactly as it was.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { londonDateStamp, shiftDateStamp } = require('./time-utils');

const RESTART_DAYS = 3;   // a restart re-reads this many days of logs (today and the two before): VSTPs are sent up to
                          // a few days ahead of the day they run (8Y90 of Sun 29 Nov was sent Sat 28th 22:54)

// "HHMMSS" -> "HHMM" or "HHMMH" (seconds 30 = a half minute, as the timetable writes it); anything else -> undefined.
function vstpTime(x) {
  const s = String(x == null ? '' : x).trim();
  if (!/^\d{6}$/.test(s)) return undefined;
  return s.slice(0, 4) + (s.slice(4) === '30' ? 'H' : '');
}

// One VSTP message (the feed's body, or a log line's `msg`) as a JsonScheduleV1 record, or null.
function vstpSchedule(msg) {
  const s = msg && (msg.VSTPCIFMsgV1 ? msg.VSTPCIFMsgV1.schedule : msg.schedule);
  if (!s || !s.CIF_train_uid) return null;
  const seg0 = Array.isArray(s.schedule_segment) ? (s.schedule_segment[0] || {}) : (s.schedule_segment || {});
  const locations = (seg0.schedule_location || []).map(l => {
    const tiploc = l.location && l.location.tiploc && l.location.tiploc.tiploc_id;
    const out = { tiploc_code: tiploc };
    const arr = vstpTime(l.scheduled_arrival_time), dep = vstpTime(l.scheduled_departure_time), pass = vstpTime(l.scheduled_pass_time);
    if (arr) out.arrival = arr;
    if (dep) out.departure = dep;
    if (pass) out.pass = pass;
    const parr = vstpTime(l.public_arrival_time), pdep = vstpTime(l.public_departure_time);
    if (parr) out.public_arrival = parr;
    if (pdep) out.public_departure = pdep;
    if (l.CIF_platform && String(l.CIF_platform).trim()) out.platform = String(l.CIF_platform).trim();
    return out;
  }).filter(l => l.tiploc_code);
  const { schedule_segment, ...rest } = seg0;   // eslint-disable-line no-unused-vars
  return {
    transaction_type: s.transaction_type || 'Create',
    CIF_train_uid: String(s.CIF_train_uid).trim(),
    CIF_stp_indicator: s.CIF_stp_indicator || 'P',
    schedule_start_date: s.schedule_start_date,
    schedule_end_date: s.schedule_end_date,
    schedule_days_runs: s.schedule_days_runs,
    train_status: s.train_status,
    atoc_code: s.atoc_code || seg0.atoc_code || '',
    schedule_segment: {
      signalling_id: String(seg0.signalling_id || '').trim(),
      CIF_train_category: seg0.CIF_train_category || '',
      CIF_power_type: seg0.CIF_power_type || '',
      CIF_operating_characteristics: seg0.CIF_operating_characteristics || '',
      schedule_location: locations
    }
  };
}

const keyOf = s => `${s.CIF_train_uid}|${String(s.schedule_start_date).slice(0, 10)}|${s.CIF_stp_indicator}`;

// The VSTP schedules in force: every Create, less those a Delete took back.
class VstpStore {
  constructor() { this.records = new Map(); this.received = 0; }
  // Returns true when the store changed.
  add(msg) {
    const s = vstpSchedule(msg);
    if (!s) return false;
    this.received++;
    const k = keyOf(s);
    if (s.transaction_type === 'Delete') return this.records.delete(k);
    this.records.set(k, s);
    return true;
  }
  // Forget schedules that ended before `day` (London date).
  prune(day = londonDateStamp()) {
    let n = 0;
    for (const [k, s] of this.records) if (String(s.schedule_end_date || '').slice(0, 10) < day) { this.records.delete(k); n++; }
    return n;
  }
  list() { return [...this.records.values()]; }
  get size() { return this.records.size; }
}

// The messages of the last RESTART_DAYS days' logs (data/logs/vstp/vstp-<London date>.jsonl, gzipped once the day is
// over), oldest first, for a restart to rebuild the store from.
function readVstpLogs(dir, nowMs = Date.now(), days = RESTART_DAYS) {
  const today = londonDateStamp(new Date(nowMs));
  const out = [];
  for (let k = days - 1; k >= 0; k--) {
    const d = shiftDateStamp(today, -k);
    for (const f of [`vstp-${d}.jsonl.gz`, `vstp-${d}.jsonl`]) {
      const p = path.join(dir, f);
      if (!fs.existsSync(p)) continue;
      let text;
      try { text = f.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(p)).toString('utf8') : fs.readFileSync(p, 'utf8'); }
      catch (e) { console.error(`VSTP: could not read ${f}: ${e.message}`); continue; }
      for (const line of text.split('\n')) {
        if (!line) continue;
        try { const r = JSON.parse(line); if (r && r.msg) out.push(r.msg); } catch (e) { /* a half-written last line */ }
      }
    }
  }
  return out;
}

module.exports = { vstpSchedule, vstpTime, VstpStore, readVstpLogs, RESTART_DAYS };
