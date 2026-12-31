'use strict';
// Is a train cancelled on the day still on the page? (launch check 14; replay-day.js asks at every look.)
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

module.exports = { stillListed };
