# Before adding crossings in bulk

Rich, 4 Dec 2026: "Make a note to do [it] when we start to scale crossings in bulk and make sure it's picked up at
that point." Not needed for one crossing at a time (Yapton: ~0.3% of a core), except item 8's capacity check, which
runs before every release (SKILL.md, "The server's room"). Work through this list before launching
crossings in bulk (more than a handful at once, or any work for scale), and tell Rich it is due. Measure before and
after each fix; keep the page = server every second and the replay check's numbers identical.

The standing requirement behind it (Rich, 3 Dec): thousands of crossings with tens of groups each — groups, facts and
timings are data written from the tool, one shared fact/matching module for the tool and the app, stable ids, bounded
work per train event, every crossing validated the same way.

1. **Server push: each check reads only what the page shows, not the crossing's whole state.** Measured 4 Dec
   (Yapton 20 Nov replayed alone): 1.39 ms per check, of which 1.35 ms is the engine's full read (the berth-first
   engine's `getApiState`, which builds everything a poll gets); the compare itself ~0.04 ms. 2.2 checks a second on a
   busy day, 1.5 on average -> ~3 ms of CPU each second per WATCHED crossing. Worked out, not measured: 1,000 watched
   crossings ~2-3 cores; a 10 s poll does the same read once per request, so push costs less than polling only above
   ~15-22 viewers per crossing. Fix: a lean read giving just the page view (closures shown, count, train positions,
   outage), or one shared read per engine recompute for the stream and the polls. Measure with the replay
   (`tools/replay/replay-day.js` reports `ship.checkMs` / `ship.apiMs`). Bytes too: a Yapton page open all day gets
   15.4 MB (11 Dec); every time the page moves on by itself must be one the server moves too, or the stream corrects it
   every second (a wrong "moves with the clock" flag had made it 25.1 MB).

2. **Memory per berth-first crossing: its definition + learned routes held in full.** Measured 4 Dec
   (`tools/scale-groups.js`): 1,000 Yapton-sized crossings hold ~1.1 GB of definitions and routes before any groups
   (the groups add 232 MB at 600 groups a crossing). Keep only what the engine reads from the routes file (compiled
   routes, not the raw file); measure before and after.

3. **Memory of group timings.** Each group's timings are held compiled (per group: berth -> [seconds, stay], plus
   board and crossing). Yapton: 48 groups, 1,537 berth timings, 83 KB as JSON. NOT measured at scale: 1000s of
   crossings x 10s of groups x ~50-100 berths could be millions of entries. Measure with `tools/scale-groups.js`; if
   large, share identical tables or store them as typed arrays.

4. **Homepage map: each map asks only for the crossings in its view** (Rich agreed 4 Dec). Today `GET /map/stream`
   (`src/map-push.js`) carries every live crossing to every map. Worked out, not measured: ~0.3 MB an hour per map with
   1,000 crossings and the whole country in view. Fix: channels by map area (coarse tiles), the same bytes to everyone
   in a tile, so the work stays per crossing. The map's reads are a second full read per crossing on top of item 1's:
   share one read per engine recompute between `push.js` and `map-push.js` when doing item 1.

5. **Open connections per server: measure, then size the server.** Every crossing-page viewer and every homepage map
   holds one open stream. `push.js` caps a process at 20,000 (pages then poll), `map-push.js` the same for maps; on
   today's 952 MB server the real limit is lower and NOT measured. Measure memory per open stream, then size the
   machine (Oracle's free tier also offers Arm machines of up to 2 cores and 12 GB in all, if capacity allows: its Always
   Free page, checked 19 Dec 2026; item 2's memory needs a
   bigger machine anyway).

6. **Spreading viewers over more than one server.** One process sends every message to every viewer. With tens of
   thousands watching at once that fan-out (and the outgoing data: 10,000 maps open round the clock ~2 TB a month,
   worked out; Oracle's free allowance 10 TB) needs a relay or a second machine. Decide how before a bulk launch.

7. **Unlinked trains' run history and the timetable's per-crossing facts (Yapton ticket 26).** Each berth-first engine
   keeps its crossing's run history in memory (~700 runs / ~12,000 berth visits a day at Yapton), packed and for 45 days
   since 31 Dec 2026 (all days held then: 3.4 MB at Yapton, 17.7 unpacked): at 1000s of crossings cap it or aggregate days older than 30. The
   timetable parse's step 1 summaries are national (+~45 MB peak for ~15 s per parse on the server, the same however
   many crossings); the facts kept are per crossing. Seeding a new crossing's history = `tools/seed-runs.js` over its
   berth logs (~1 min a day on the Mac). The timetable is re-published on every burst of short-notice timetables
   (~300 a day at Yapton): measure that per-crossing cost too.

8. **Server headroom: the capacity check before every launch** (live-crossings ticket 02; Rich, 19 Dec 2026). SKILL.md,
   "The server's room", reads the server's samples before each release and a day after it, and pauses a release that would
   leave the busiest 60 minutes over 60% of the guaranteed processor share, or free memory under 250 MB. For a bulk
   launch the whole release has to fit: estimate it from the "added" column below before starting. When a launch
   pauses, ticket 02 holds the research: what uses the processor (besides the crossings, the main server keeps national
   records, ~1.4 GB a day of TRUST, every area's berth messages and every area's signal-box messages; the Darwin logger
   is ~30% of the machine's demand; each could be trimmed, at the cost of the record) and moving to Oracle's free Arm
   machine (item 5; one left unused counts as idle and can be taken back within 7 days).

   | Measured | Live crossings | Busiest 60 min (share 0.25 vCPU) | Lowest free memory | Added by the launch |
   |---|---|---|---|---|
   | 17-18 Dec 2026 (ticket 02, train map off) | Portslade, Yapton | 48% (0.120 vCPU) | 310 MB | baseline |
   | 23-24 Dec 2026 (Christmas Eve) | Portslade, Yapton | 45% | 314 MB | - |
   | 28-29 Dec 2026 | + Polegate | 65%: PAUSE | 257 MB | +17-20 points, -53 MB |
   | 31 Dec 2026: the lighter server (look-ahead, packed history, 45 days of logs), then all six crossings the same day (Rich: reading after, not before) | + Pevensey, Wallsend, Newhaven Town | 42% (08:39-22:04 UTC, 31 Dec) | 315 MB | -23 points, +58 MB with three more crossings; the normal Monday is read on 4 Jan |

Done already (don't redo): event routing by area (each berth event goes only to the crossings whose routes cross its
area; barrier events by crossing code).
