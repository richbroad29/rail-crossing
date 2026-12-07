'use strict';
// Unlinked trains (Yapton ticket 26; Rich's answer to ticket 06, 4 Dec): a train the timetable doesn't say crosses here
// (no entry linked, any type) is decided at each berth, in order:
//   1. its timetable on the day has an entry for its headcode that visits the crossing's area and doesn't cross here,
//      and none that crosses here its way -> OFF: not timed, not listed (goesElsewhere, here). At every berth, inside the
//      last junction too (6U88, 22 Nov: past it into Ford's platform, then reversed);
//   2. else its own past runs from this berth ... (part 4);
//   3. else its type's share ... (part 4);
//   4. else "possible" until the last junction, as before.
// One implementation for every crossing; the facts are the day's parse (schedule-parser timetableDays).

const LONDON_HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false });
const LONDON_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
const EARLY_HOUR = 4;   // first seen before 04:00 London: a late run of the day before's working may be what it is

const dayBefore = d => new Date(Date.parse(`${d}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);

/**
 * Step 1. `facts` = the crossing's step 1 facts ({ days: { [London date]: { cross: { hc: [dirs] }, else: { hc: n } } } }),
 * `names` = every headcode the train has carried, `dir` its direction here, `firstMs` when it first appeared on a route
 * that way. "On the day" = that London date; the day before's entries count too only if that was before 04:00 (a
 * Saturday entry must not speak for a Sunday train: 1C13, 29 Nov). A day the facts don't hold says nothing.
 */
function goesElsewhere(facts, names, dir, firstMs) {
  if (!facts || !facts.days || !Array.isArray(names) || !names.length || !Number.isFinite(firstMs)) return false;
  const day = LONDON_DAY.format(new Date(firstMs));
  const days = Number(LONDON_HOUR.format(new Date(firstMs))) % 24 < EARLY_HOUR ? [dayBefore(day), day] : [day];
  let elsewhere = false;
  for (const d of days) {
    const f = facts.days[d];
    if (!f) continue;
    for (const h of names) {
      const c = f.cross && f.cross[h];
      if (c && c.includes(dir)) return false;
      if (f.else && f.else[h]) elsewhere = true;
    }
  }
  return elsewhere;
}

module.exports = { goesElsewhere, EARLY_HOUR };
