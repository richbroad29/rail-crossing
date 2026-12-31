'use strict';
// Is a train cancelled on the day, or changed to start beyond the crossing, still on the page? (launch check 14; replay-day.js asks at every look.)
//   c     the cancelled train: { uid, direction, booked } - booked: when it was due at the crossing, ms
//   rows  the page's trains: the closures' and the forecast's
// The uid alone is not enough: a timetable entry has one uid for every day it runs, and by the evening the page lists the next
// day's trains. Pevensey, 24 Nov 2026: 1U10 (due 07:17) was off the page the moment it was cancelled, and the 25 Nov 1U10,
// listed from 18:08, was counted as the cancelled one for 20,740 s. So the row must be within half a day of the cancelled
// train's own time. A row with no time can't be told apart and counts. The direction, because a train can cross both ways and be
// cancelled only for the way back.
const HALF_DAY_MS = 12 * 3600e3;
const timeOf = x => Date.parse(x.scheduledTime || x.expectedCrossing || x.expectedClose || '');
const stillListed = (c, rows) => rows.some(x => x.uid === c.uid && (!x.direction || x.direction === c.direction) && !(Math.abs(timeOf(x) - c.booked) > HALF_DAY_MS));

// Does this day's kept file (its lines, cancellations-<day>.jsonl) have the changes of start (0006)? The server kept none
// before live-crossings ticket 19 went live, and a day replayed from such a file would pass check 14 untested. In TRUST's own
// log every day of 20 Nov-27 Dec 2026 on which trains ran has 134-438 of them in the country, Boxing Day 20 (2,574 trains
// ran), Christmas Day none (67 ran). So: none, on a day thousands of trains ran, is a file kept without them.
const RAN = 5000;
function hasStarts(lines) {
  let named = 0, off = 0;
  for (const l of lines) { if (l.includes('"t":"starts"')) return true; if (l.includes('"t":"named"')) named++; else if (l.includes('"t":"cancelled"')) off++; }
  return named - off < RAN;
}

module.exports = { stillListed, hasStarts };
