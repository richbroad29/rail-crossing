# The crossing definition — every variable a crossing has

**Status:** re-checked against the code 2026-11-13 (backend-v2 `f6f1788`, main `73d8a31`). The layout
below is built (one definition file per crossing, generated pages), the close algorithm is one for both
directions, and the direction slots are named by the definition. About 30 variables are still
Hard-coded to Portslade's value — see the Status column. Each one is work only if a new crossing needs a
different value; the crossing-launch skill's "Code readiness" step lists them per candidate.
§14 (added 2026-11-19) lists the variables of the berth-first redesign, none of them read by code yet.
**Worked example:** Portslade (Boundary Road). Every row gives Portslade's value.

**2026-12 (Yapton ticket 10): a new crossing is predicted by the berth-first engine, and its definition is written
by `backend/tools/write-definition.js`, never typed.** The sections below describe Portslade's classic engine row by
row; their Status column was not re-checked for berth-first. What a berth-first crossing's definition holds, and which
input writes each part, is the next section.

## Berth-first definition: what it holds and who writes it

Yapton's (`backend/config/crossings/yapton.json` from its launch) is the worked example. `write-definition.js` reads
four inputs, each with one owner, and refuses a missing one (never a default, never another crossing's value):

| Block | What | Written from |
|---|---|---|
| `name`, `road`, `crossingNumber`, `crossingType`, `presentation`, `push`, `live`, `feedbackUrl` | Identity, page words, server push | The seed `<id>.seed.json` (desk facts, by hand, crossing-launch Stage 1) |
| `engine` | `berth-first` | Always |
| `directions.<slot>` | `line`, `boardTime`, `placesBeyond` | The seed |
| `td.area`, `td.<slot>.clear` | The crossing's area; the step onto the road each way | The seed (clear steps measured by `tools/learn-routes.js --find-clear`) |
| `td.<slot>.approach`, `approachChain`, `classRule` | The fallback approach berths | The routes (`<id>.routes.json`) + the busiest type's trigger |
| `schedule.tiploc_station`, `tiplocsBefore`, `interpolation` | Timing points; the timetable-matching point (a map GUESS) | The seed |
| `timing.closeTrigger`, `openLagSecs`, `openAfterSecs`, `closeBefore`, `openAfter` | The engine's fallbacks for a train with no group yet | The per-type settings (launch skill Stage 5) |
| `timing.mergeOppositeMaxGapSecs`, `liveBarrier.holdForNextSecs` | Which trains share a closure | `<id>.holds.json` (Rich's pick, `CLOSURE-SHARING.md`) |
| `liveBarrier.area`, `.crossing` | The real barrier in the signalling feed | The seed |
| `groups` | Every type's groups: trigger, offset, lead, barrier-up lag, the timings from every berth, the board steps, the crossing point | The settings file from launch skill Stage 5 + the data it was fitted on (`tools/write-logic.js`, called by the writer); timings calculated by `src/groups/timings.js` |
| (beside it) `<id>.routes.json` | Every route in, areas, last junctions, per-berth times | `tools/learn-routes.js` |

This is the complete list of what makes one level crossing different from another, as far as this app
is concerned. It came from reading every line of the backend (`backend-v2`) and the public website
(`main`) for anything that is only true at Portslade, plus the existing settings in
`backend/config/crossings.json` and `shared/crossings.json`. The internal observer app is out of scope.

How to obtain each variable, and what breaks when it is wrong, is `.claude/skills/crossing-launch/MEASURING.md`;
the process that uses both is that skill's `SKILL.md`.

## How to read the Status column

| Status | Meaning |
|---|---|
| **Live** | The code reads this setting today. The name may move when the definition is restructured. |
| **Partial** | A setting exists, but the code only honours it in one direction, or wraps it in a rule that only fits Portslade. |
| **Hard-coded** | The behaviour exists but is written into the code with Portslade's value. Listed so the gap is visible; wiring it up is follow-on work. |
| **New** | Nothing in the app does this yet; the variable is what a crossing would need when it does. |
| **Doc** | Description only. Nothing reads it, and nothing should. |

Two standing rules: every number carries its provenance (sample size, date,
method) or is labelled a guess; and derive rather than store wherever the engine allows.

---

## 1. Identity and what the public sees

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `id` | The short name in the web address, `railcrossing.uk/<id>/` | `portslade` | Live |
| `name` | Full display name | Portslade Level Crossing | Live |
| `road` | The road that crosses the railway | Boundary Road | Live |
| `crossingNumber` | Network Rail's crossing number (Crossing UID). Joins the crossing to its row in `scripts/crossing-list.csv`, which supplies its position, town, council, county, country and Network Rail type: never typed into the definition. The website build stops if it is missing, not in the list, excluded there, or used by another crossing | 1950 | Live (2026-11-12) |
| `roadLabel` | No longer used: the road name was taken off the barrier drawing (2026-11-25). Ignored if present | — | — |
| `stationName` | Nearby station in words, for the local map's label. The About block's "Nearest station" row is worked out by the build since 2026-12-13 (the nearer station along the line, with its distance) | Portslade | Live (2026-11-12) |
| `listed` | Whether the crossing appears on the home page. Lets a crossing be set up before it is public | true | New (every crossing is listed) |
| `pageTitle` | **Optional override.** The build generates "<name>, <road>: live barrier times"; set this only when that reads badly | — (generated: "Portslade Level Crossing, Boundary Road: live barrier times") | Live (2026-11-12) |
| `description` | **Optional override.** The build generates "When will <name> on <road> next close? It closes about <n> times a day, usually for <a> to <b> minutes. Live times for every train." from the crossing's figures in `scripts/data/crossing-figures.json` (without figures: "When will the barriers at <name> (<road>, <town>, <county>) next go down? Live predictions from train times and railway signalling.") | — (generated) | Live (2026-12-13) |
| `appName` | Name when added to a phone's home screen | Portslade Crossing | Live (in the page's app file) |
| `appShortName` | Short home-screen label. Two installed crossings would both say "Crossing" today | Crossing | Live |
| `icon`, `socialImage` | Home-screen icon; picture shown when a link is shared | shared icon; none | Live; New |
| `barrierStyle` | Which drawing to show: full barriers, half barriers, or lights only | full (two booms, two lights) | Hard-coded |
| `stateWords` | The banner words. "BARRIERS CLOSED" is wrong at a crossing with lights and no barriers | BARRIERS OPEN / CLOSING SOON / BARRIERS CLOSED (until 28 Dec 2026: CROSSING CLEAR and BARRIERS DOWN) | Hard-coded |
| `howItWorks` | The explanation text. It claims live signalling, which is only true where berth data exists | the current paragraph | Hard-coded |
| `feedbackEnabled` | Whether the "Help improve accuracy" picker is shown | false (hidden 2026-11-06) | Hard-coded |
| `feedbackUrl` | Where feedback is sent | the Portslade Google Sheet script | Live |

## 2. What kind of crossing it is

These decide which *logic* applies, not just which numbers.

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `crossingType` | MCB-CCTV, MCB-OD, AHB, ABCL, AOCL, ... | MCB-CCTV | Doc (nothing reads it) |
| `closeModel` | How the barriers come down. **signaller**: a signaller lowers them some time before the train, and may wait for a queue. **automatic**: a train hitting a treadle lowers them a fixed time before it arrives. Follows from `crossingType` | signaller | Hard-coded (the code assumes signaller) |
| `openModel` | How they go up. **autoOnClear**: automatically once the train has cleared. **manual**: the signaller raises them | autoOnClear | Hard-coded |
| `holdsForQueue` | Whether a signaller keeps the barriers down for a second train rather than raising and re-lowering | true | Hard-coded |
| `signalBox` | Which signal box controls it | Lancing | Doc |
| `tracks` | Running lines over the crossing | 2 (one each way) | Hard-coded (two is assumed) |
| `bidirectional` | Whether trains in both directions use the same track and berths. If so, the berth a train enters no longer tells you its direction | false | Hard-coded (assumed false) |

## 3. Directions

Each crossing has two direction "slots", and its definition names them: the two keys of `directions`
(Portslade: `east`, `west`). Every per-direction block in the definition is keyed by the same two names
(`td.<d>`, `schedule.tiplocsBefore.<d>`, `schedule.interpolation.<d>`, `timing.*.<d>`,
`presentation.*.<d>`), and the code never names a slot, so a crossing may call them anything —
`up`/`down`, `north`/`south`. The backend refuses to start on a definition with other than two slots or
with a block keyed by any other name. Live 2026-11-12 (decision 1 at the end); proved by replaying
Portslade with its slots renamed `up`/`down`.

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `directions.<d>.line` | Official Up/Down designation | east = up, west = down | Doc (recorded, not read) |
| `directions.<d>.label` | Name shown to people | Eastbound / Westbound | Hard-coded |
| `presentation.directions.<d>.arrow`, `.marker`, `.colour` | Arrow and colour on the closure cards and debug list; marker in the feedback picker | → ▶ blue / ← ◀ orange | Live (2026-11-12) |
| `directions.<d>.placesBeyond` | Places beyond the crossing that way, used to work out a departure-board train's direction when the timetable can't | 14 places east, 40 west | Live (2026-11-06) |

## 4. The nearby station and the departure board

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `ldb.station` | Station whose live departure board is read. Can be none | PLD | Live, but **none crashes the board poll** every 30 s |
| `ldb.stationAtCrossing` | Whether that station is right at the crossing. The code assumes every train on the board stops "here", which is only true if it is | true | Hard-coded |
| `directions.<d>.boardTime` | Which station time is closest to the crossing: **arrival** (crossing is before the platform), **departure** (after), or **none**. Decides which board time a train is predicted from, and which time the feedback picker shows | east = arrival, west = departure | Live (2026-11-12) for arrival/departure; **none** not supported yet |
| `directions.<d>.stationToCrossingSecs` | Typical seconds between that board time and the train being on the road | west: on the road about 46 s after departure (measured); east: not measured — a 180 s close lead off the arrival is used instead | Partial (only inside the close leads) |
| `ldb.adjacentStations` | Neighbouring stations | FSG, HOV | Doc (nothing reads it) |
| `ldb.rows`, `ldb.windowMins` | How much of the board is fetched | 30 rows, 120 min | Hard-coded |
| `ldb.matchWindowMins` | How far apart board and timetable times can be and still be the same train | 20 (direction), 5 (merging) | Hard-coded |

## 5. The timetable

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `schedule.stationTiploc` | The crossing's own station in timetable code. Used to tell stopping trains from fast ones | PSLDAWH | Live |
| `schedule.tiplocsBefore.<d>` | Timing points a train going that way passes BEFORE the crossing — the side it comes from — so the two lists are the two sides; a train crosses if it passes points on both, in the direction whose list it meets first | east: 27 (the places west of the crossing); west: 12 | Live (keyed by slot since 2026-11-12; was `tiplocs_west`/`tiplocs_east`) |
| `schedule.stationSide` | Which side the crossing's own station counts as, for a train that starts or terminates there and crosses on its way (without it, such a train has no point on one side and is missed). Named by the direction slot whose `tiplocsBefore` list the station joins. Only used when the lists alone find no crossing, so through trains can't change. The crossing time is the station's own time, which is right only where the road is at the platform end. Not handled yet: a train that reverses at the station | west (the station is on the side westbound trains come from) | Live (2026-11-12). No such train in the timetable then |
| `schedule.timingPoints` | For each timing point next to the crossing, the seconds from it to the crossing. Today one fraction is used between *whichever* two points bracket the crossing, though it was set for Shoreham↔Hove | Shoreham → Hove, 0.7 eastbound / 0.3 westbound | Partial |
| `directions.<d>.approachStops` | Stations inside the approach whose stop changes the timing (Southwick inside berth 0006 adds about 160 s) | east: Southwick (STHWICK) in 0006 → class "stoppingLocal"; west: none | Partial (one station, eastbound only) |
| `schedule.outAndBack` | Which timing-point pairs mark a train crossing out and back | Shoreham ↔ Hove | Partial |
| `schedule.changeEnRoute` | Whether trains change type part-way (checked: not at Portslade) | false | Hard-coded |

## 6. The signalling feed (train describer berths)

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `td.areas` | Describer area(s). A crossing on an area boundary needs two | LA | Live (one area only) |
| `directions.<d>.td.approachChain` | Berths a train passes on the way in, nearest last | east: 0016 → 0004 (7); west: T682 → 0005 (5) | Live, but must be **one straight line**: a junction feeding the approach can't be described |
| `directions.<d>.td.clear` | The berth step that means the train is on or past the crossing | east 0004 → 0002; west 0005 → 0007 | Live, but **only one per direction** (a loop or crossover needs several) |
| `directions.<d>.td.crossingOffsetSecs` | Seconds between that step and the train being on the road. Today it is silently folded into the open and close timings | 0 (folded in) | Hard-coded |
| `td.sightingScope` | What counts as "seen": anywhere in the area, or on this crossing's own berths. A big area makes "seen anywhere" weak evidence | anywhere in the area | Hard-coded |
| `td.requireSightingForClosed` | Never show BARRIERS DOWN for a train the feed has never seen | true | Hard-coded |
| `td.noShowLeadSecs` | An unseen timetabled train this close to its crossing is treated as not running. Depends on where the area boundary is | 60 | Hard-coded |
| `td.strikeMemorySecs` | How long a berth step is remembered (also how long "no step yet" is trusted) | 1,200 | Hard-coded |
| `td.clearMemorySecs` | How long a clear step is remembered | 1,200 | Hard-coded |
| `td.positionStaleSecs` | When a train's last known berth is too old to project from | 240 | Live |
| `td.areaEntryLeadSecs` | Rough "first seen in area → crossing" time, a stopgap. The code also has its own Portslade copy as a default | east 150, west 112 | Live + hard-coded default |

## 6a. Berth geography and berth timings

This is the heart of the prediction: which berths a train passes in each direction, what is physically
in them, and how long each type of train takes from each berth to the road. A berth step ("strike") is
turned into a barriers-down and barriers-up time using these numbers. The geography is written by hand
and checked against the logs; the timings are **measured from the berth logs** by a script and stored
beside the definition, so they can be regenerated without anyone retyping them.

| Variable | What it means | Status |
|---|---|---|
| `directions.<d>.berths[]` | Every berth in the order a train meets it, approach side then past the road: berth code, role (approach chain / trigger / protecting / clear / past), what is inside it (a station, a platform, a signal), typical time spent in it | Partial: split today between `approachChain`, `clear` and the display `chain` |
| `directions.<d>.berths[].contains` | A station or platform inside the berth. This is what makes a class split necessary (Southwick in 0006) and why a stopping train sits in a berth much longer | Hard-coded (Southwick only, in comments and one setting) |
| `directions.<d>.farBerths` | Berths further out that still lead to the crossing, with a rough time to the road | Live (display only) |
| `timings.toRoad.<d>.<class>.<berth>` | Measured seconds from entering that berth to the train reaching the road: median, spread, number of trains | Live (generated) |
| `timings.between.<d>.<class>.<a>><b>` | Measured seconds between any two berths on the approach, used to project a trigger strike from wherever the train is now | Live (generated) |
| `timings.queued.<d>.<class>.<berth>` | The same, measured only on trains queued behind another | Live (generated, east on) |
| `timings.minTrains` | Smallest sample a timing is trusted on; smaller cells are left out, not guessed | 15 — Live |
| `timings.sinceRoad.<d>.<berth>` | Seconds from the road to entering each berth past it (display) | Live (display chain) |
| `close.classes.<c>` / `open.lagSecs.<c>` | Which berth triggers each class and the offsets; see sections 8 and 9 | Live |

Portslade, from the live settings and the measured file:

### Eastbound (Up, towards Brighton)

**Berths in the order a train meets them**

| # | Berth | Role | What is there | Typical time in berth (s) |
|---|---|---|---|---|
| 1 | 0016 | approach chain | furthest berth drawn | 132 |
| 2 | 0014 | approach chain |  | 74 |
| 3 | 0012 | approach chain |  | 37 |
| 4 | 0010 | approach chain |  | 143 |
| 5 | 0008 | approach chain |  | 75 |
| 6 | 0006 | approach | Southwick station is inside this berth | 142 |
| 7 | 0004 | protecting | last berth before the road (protecting) | 79 |
| | **ROAD** | the crossing (0004 → 0002 is the step onto it) | Boundary Road | |
| 8 | 0002 | clear | first berth past the road; Portslade eastbound platform | 115 |
| 9 | T686 | past the crossing |  | 53 |
| 10 | T684 | past the crossing |  |  |

Further out, not drawn (rough seconds to the road, observer only): 0020 751, 0024 860, 0203 870, 0202 903, 0026 905, 0028 995, 0040 999, 0032 1054, 0030 1055, 0042 1065, 0034 1093, 0022 1129, 0036 1140, A030 1146, 0038 1157.

**Seconds from entering each berth to the train reaching the road, by class** — median (spread, trains)

| Berth | Fast (no stop) | Stopping | Stopping + Southwick | Empty (5xxx) | Freight |
|---|---|---|---|---|---|
| 0016 | 345 (±153, 253) | 608 (±51, 2231) | 726 (±81, 4549) | 504 (±166, 556) | 699 (±130, 38) |
| 0014 | 299 (±126, 254) | 471 (±43, 2233) | 586 (±74, 4550) | 427 (±146, 558) | 605 (±113, 38) |
| 0012 | 244 (±117, 254) | 395 (±42, 2233) | 511 (±72, 4550) | 363 (±130, 558) | 516 (±105, 38) |
| 0010 | 208 (±104, 254) | 355 (±36, 2229) | 471 (±68, 4552) | 305 (±107, 558) | 416 (±78, 38) |
| 0008 | 157 (±68, 254) | 189 (±28, 2235) | 320 (±60, 4553) | 228 (±86, 558) | 267 (±65, 38) |
| 0006 | 96 (±58, 256) | 111 (±24, 2236) | 246 (±58, 4555) | 154 (±60, 558) | 165 (±58, 39) |
| 0004 | 47 (±26, 257) | 58 (±20, 2235) | 81 (±44, 4555) | 77 (±30, 559) | 79 (±35, 39) |

**How each class turns a strike into barrier times**

| Class | Close is triggered by | Barriers down, seconds after that strike | So: barriers down before the train reaches the road | Barriers up after the train clears the road |
|---|---|---|---|---|
| Fast (no stop) | 0008 | 20 | 137 | 40 |
| Stopping | 0008 | 55 | 134 | 40 |
| Stopping + Southwick | 0006 | 100 | 146 | 40 |
| Empty (5xxx) | 0008 | 85 | 143 | 40 |
| Freight | 0006 | 20 | 145 | 70 |

**Resulting estimate from a strike in each berth** — seconds after the strike: barriers down / barriers up. Further out than the trigger berth, the engine projects the trigger strike from the measured berth-to-berth time and adds the class offset; past it, the offset is counted down from when the trigger berth was entered.

| Berth | Fast (no stop) | Stopping | Stopping + Southwick | Empty (5xxx) | Freight |
|---|---|---|---|---|---|
| 0016 | 202 / 385 | 473 / 648 | 568 / 766 | 335 / 544 | 526 / 769 |
| 0014 | 156 / 339 | 331 / 511 | 428 / 626 | 251 / 467 | 447 / 675 |
| 0012 | 103 / 284 | 254 / 435 | 354 / 551 | 189 / 403 | 357 / 586 |
| 0010 | 67 / 248 | 212 / 395 | 317 / 511 | 143 / 345 | 263 / 486 |
| 0008 | 20 / 197 | 55 / 229 | 171 / 360 | 85 / 268 | 118 / 337 |
| 0006 | already down / 136 | already down / 151 | 100 / 286 | 20 / 194 | 20 / 235 |
| 0004 | already down / 87 | already down / 98 | already down / 121 | already down / 117 | already down / 149 |

**Same, for a train queued behind another (within 2 berths)** — seconds to the road, median (trains)

| Berth | Fast (no stop) | Stopping | Stopping + Southwick | Empty (5xxx) | Freight |
|---|---|---|---|---|---|
| 0016 | 683 (16) | 673 (87) | 750 (287) | 658 (207) | — |
| 0014 | 559 (24) | 527 (93) | 609 (303) | 560 (254) | 675 (17) |
| 0012 | 475 (24) | 448 (84) | 527 (311) | 474 (250) | — |
| 0010 | 393 (32) | 383 (302) | 467 (418) | 374 (286) | 484 (16) |
| 0008 | 288 (29) | 234 (174) | 324 (287) | 282 (265) | — |
| 0006 | 186 (38) | 139 (271) | 229 (330) | 188 (308) | — |
| 0004 | 115 (15) | 79 (97) | 101 (152) | 103 (148) | — |

### Westbound (Down, towards Worthing)

**Berths in the order a train meets them**

| # | Berth | Role | What is there | Typical time in berth (s) |
|---|---|---|---|---|
| 1 | T682 | approach chain | furthest berth drawn (no timings: under 15 trains a class) | 90 |
| 2 | T677 | approach chain |  | 126 |
| 3 | 0001 | approach chain |  | 45 |
| 4 | 0003 | approach | approach berth | 36 |
| 5 | 0005 | protecting | last berth before the road (protecting); Portslade westbound platform is inside it | 115 |
| | **ROAD** | the crossing (0005 → 0007 is the step onto it) | Boundary Road | |
| 6 | 0007 | clear | first berth past the road | 43 |
| 7 | 0009 | past the crossing |  | 70 |
| 8 | 0011 | past the crossing |  | 140 |
| 9 | 0013 | past the crossing |  | 144 |
| 10 | 0015 | past the crossing |  | 84 |
| 11 | 0017 | past the crossing |  | 47 |

**Seconds from entering each berth to the train reaching the road, by class** — median (spread, trains)

| Berth | Fast (no stop) | Stopping | Empty (5xxx) | Freight |
|---|---|---|---|---|
| T682 | — | — | — | — |
| T677 | 222 (±123, 49) | 338 (±60, 7080) | 205 (±75, 214) | 274 (±45, 34) |
| 0001 | 94 (±29, 60) | 202 (±48, 7174) | 148 (±48, 266) | 192 (±42, 37) |
| 0003 | 53 (±25, 60) | 153 (±25, 7172) | 89 (±36, 266) | 121 (±32, 37) |
| 0005 | 22 (±24, 60) | 116 (±23, 7174) | 45 (±27, 267) | 48 (±17, 37) |

**How each class turns a strike into barrier times**

| Class | Close is triggered by | Barriers down, seconds after that strike | So: barriers down before the train reaches the road | Barriers up after the train clears the road |
|---|---|---|---|---|
| Fast (no stop) | 0001 | 2 (worked out; the 10 s minimum after a strike raises it to 10) | 92 | 18 |
| Stopping | 0003 | 61 (worked out) | 92 | 18 |
| Empty (5xxx) | 0001 | 56 (worked out) | 92 | 18 |
| Freight | 0003 | 29 (worked out) | 92 | 30 |

**Resulting estimate from a strike in each berth** — seconds after the strike: barriers down / barriers up. Further out than the trigger berth, the engine projects the trigger strike from the measured berth-to-berth time and adds the class offset; past it, the offset is counted down from when the trigger berth was entered.

| Berth | Fast (no stop) | Stopping | Empty (5xxx) | Freight |
|---|---|---|---|---|
| T677 | 133 / 240 | 240 / 356 | 117 / 223 | 176 / 304 |
| 0001 | 2 / 112 | 104 / 220 | 56 / 166 | 95 / 222 |
| 0003 | already down / 71 | 61 / 171 | 6 / 107 | 29 / 151 |
| 0005 | already down / 40 | 25 / 134 | already down / 63 | already down / 78 |

**Same, for a train queued behind another (within 2 berths)** — seconds to the road, median (trains)

| Berth | Stopping | Empty (5xxx) | Freight |
|---|---|---|---|
| T677 | 369 (547) | 283 (35) | 313 (15) |
| 0001 | 262 (401) | 203 (67) | 213 (21) |
| 0003 | 171 (187) | 138 (46) | — |

Timings: `backend/data/transits.json`, generated 2026-07-26; queued cells 2026-10-27. Cells under 15 trains are left out rather than guessed.

## 7. Train types and timing classes

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `classify.headcodes` | What the first digit of a train's code means, one rule for the board and the timetable (`src/train-type.js`) | 0, 4, 6, 7, 8 freight (0 = light engine, timed as freight); 5 empty; 3 test; rest passenger | Hard-coded (fixed 2026-11-12: 4, 8 and 0 used to count as passenger. None crossed Portslade in 177 days) |
| `td.<d>.classRule` | The ordered rules that put a train in a timing class. **approachStop**: freight → empty → fast → stopping, split on whether it also calls at the station inside the approach (stoppingLocal). **stopping** (the default): freight → empty → stopping → fast | east: approachStop; west: **stopping** | Live (2026-11-12; west order fixed the same day, bug 3 below) |
| `directions.<d>.defaultClass` | Class used when a train's stopping pattern is unknown | east stoppingLocal, west stopping | Hard-coded |
| `test` class | Test trains (3xxx, e.g. the autumn rail-head treatment train) run slowly but are timed as fast or stopping | none | New |

## 8. When the barriers come down

Per direction. One close algorithm serves both directions since 2026-11-06 (backend-v2 `b50eb87`,
decision 2): where Portslade's two directions differ, it is because their settings differ, not their
code. Proven by replay: 4 days, 2.78M per-train predictions, 0 differences.

| Variable | What it means | Portslade east | Portslade west | Status |
|---|---|---|---|---|
| `close.crossingLeadSecs` | Barriers down → train on the road. The one number to calibrate; each class's offset is then worked out from the measured berth timings. A direction may instead give each class its own offset | (offsets stored per class instead) | 92 | Live (either style, per direction) |
| `close.classes.<c>.berth` | The berth whose step triggers the countdown for that class | stopping 0008, stoppingLocal 0006, fast 0008, empty 0008, freight 0006 | stopping 0003, freight 0003, empty 0001, fast 0001 | Live |
| `close.classes.<c>.offsetSecs` | Seconds after that step that the barriers come down (west works this out from the lead) | 55, 100, 20, 85, 20 | worked out | Live |
| `close.preStrikeLeadSecs` | Before the train reaches the berths: how far ahead of the board or timetable time to predict the close. Either one lead for both (`predictedLeadSecs`), or a board lead (`predictedDepartureLeadSecs`) and a timetable lead (`crossingLeadSecs`) | 180 for both | 46 (board departure), 92 (timetable) | Live (either style, per direction) |
| `close.minAfterStrikeSecs` | Never predict a close sooner than this after the step that triggered it | — (not set) | 10 | Live (per direction) |
| `close.safetyNetSecs` | Fallback when no berth step is seen | 145 | 90 | Live |
| `close.confirmedMayFollowPredicted` | Let the confirmed BARRIERS DOWN come after the predicted moment | true | — | Live |
| `close.unseenFloorSecs` | Last-resort close for a train never seen and with no fallback | 60 | 60 | Hard-coded |
| `queue.maxAhead` | How near a train ahead must be to count as queuing this one (in berths) | 2 | 2 | Live |
| `queue.exemptClasses` | Classes a train ahead doesn't delay | stoppingLocal | — | Live |
| `queue.estimate` | Count down a queued train from its own measured times | on | off | Live |
| `queue.hold` | Show "Train held" while the train ahead hasn't cleared (`td.<d>.queueHold`) | on | off (not set) | Live |
| `queue.gate` | Don't confirm BARRIERS DOWN for a queued train early | on | on | Hard-coded |
| `queue.protectingLagSecs` | Delay after a queued train reaches the last berth | 0 (uncalibrated) | 0 | Hard-coded |
| `transits` | Measured berth → crossing times per class, from the logs (`backend/data/transits.json`) | generated | generated | Live |

## 9. When the barriers go up

| Variable | What it means | Portslade east | Portslade west | Status |
|---|---|---|---|---|
| `open.lagSecs.<class>` | Clear step → barriers up | passenger 40, freight 70 | passenger 18, freight 30 | Live (only passenger vs freight) |
| `open.fallbackSecs.boardTime` | Barriers up after a board time, when there is no clear step | −21 | 55 | Live |
| `open.fallbackSecs.timetable` | Same, after a timetable crossing time | 40 | 20 | Live |
| `open.sightedGraceSecs` | How long a seen train is kept after its predicted crossing | 180 | 180 | Hard-coded |
| `open.unseenGraceSecs` | Same for a train never seen | 600 | 600 | Hard-coded |

## 10. Joining closures together

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `merge.oppositeMaxGapSecs` | Two trains in opposite directions this close together share one closure | 20 (no recorded basis, register #16) | Live |
| `merge.sameMaxGapSecs` | Same, for two trains the same way. Today only an actual overlap merges | 0 | Hard-coded |
| `merge.coalesceOverlaps` | Merge when the next close would land before the previous open (a signaller holds rather than raising and re-lowering) | true | Hard-coded |

## 11. Trains that only run when needed

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `runsAsRequired.lookbackDays` | Days of history used to judge whether a "runs if required" train will run | 14 | Hard-coded |
| `runsAsRequired.evidence` | What counts as "it ran": seen anywhere in the area, or on this crossing's berths | anywhere in area LA | Hard-coded |
| `runsAsRequired.dropAtZero` | Hide one that hasn't run once in the period | true | Hard-coded |

## 12. Direct barrier data from the signalling feed

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `barrierFeed` | Where the feed reports this crossing's barriers directly (area, crossing code, byte and bit) | none (area LA doesn't publish it) | New: Yapton's is captured but nothing uses it |
| `barrierFeed.use` | What to do with it: check predictions, or show the real state | — | New |

## 13. Confidence and on-screen countdowns

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `confidenceWindows` | The ± shown on a countdown at each stage | timetable 120, board 90, approach berth 60, last berth 30 | Live |
| `confidenceWindows.boardHorizonSecs` | How far out the board's ± applies | 300 | Hard-coded |
| `closingSoonSecs` | How early the amber "closing soon" starts. Set separately in the backend and the website today | 90 | Hard-coded (two copies) |
| `chain` | Berths drawn on position labels, with typical times to the crossing | 11 east, 12 west | Live (moved to settings 2026-11-06) — see note below |

**Note on `chain` (2026-11-13).** Only two things read it: the "Help improve accuracy" train picker,
hidden on the public page since 2026-11-06, and the internal observer app. Nothing the public sees
depends on it; every countdown and closure on the page comes from the backend. Its times are one pooled
median per berth, copied by hand from a July derivation, while the backend uses per-class times from
the measured file (e.g. eastbound 0006: chain 206 s; backend fast 96 s, stopping 111 s, Southwick
callers 246 s). Even in the picker, a train matched to a closure is timed by the backend; the chain
time is only the fallback for an unmatched train. So for a new crossing the chain can be left out
unless the picker is turned back on, and replacing it with the backend's numbers waits until then.

## 14. Berth-first (built: the engine of every crossing from Yapton on; see "Berth-first definition" above)

Added 2026-11-19 with `docs/berth-first-design.md`: closures predicted only from trains the berths have
seen. The rows were **New** when added; since Yapton the berth-first engine reads most of them from the crossing's
learned routes file (`tools/learn-routes.js`). How each is measured is in `MEASURING.md`, rows marked (BF). Two are checks the current engine also relies on (one train per berth,
overtaking), so they are measured for every crossing from now on.

| Variable | What it means | Portslade | Status |
|---|---|---|---|
| `coverage.<d>.routes[]` | Every route in: the berth path from the outermost berth to the clear step, across areas, and the junctions where routes join | east: area LA from ~35 min; west: T682 (coast) and T681 (Hove) in LA, further out in the Hove/Brighton area — to learn from `td-all` | New |
| `coverage.<d>.horizonMins` | Minutes from first sighting to the crossing, per route. Target 25 | east median 35 (92% ≥ 25); west ~5½ from LA alone | New |
| `coverage.<d>.lastJunction` | From here in, every train on the berths will cross | to learn | New |
| `coverage.<d>.startingStations[]` | Stations within 25 min where trains start, with their platform berths; timed from booked departure until the first berth after leaving | Brighton (about 70% of westbound passenger trains) | New |
| `berths.<berth>.onePerBerth` | `holds` or `exempt`. Where it holds, a follower is never projected into a berth before the train ahead has left it | holds on every approach berth (0–3 exceptions in 44 days) | New |
| `tracks.<d>` | Tracks per direction on the approach and across the road, and where parallel tracks merge. More than one across the road is unsupported | one each way; 0 overtakes in 47 days | New |
| `deadline.outermostOffsetSecs.<route>` | Booked time at the nearest timing point → step into the outermost berth | to measure | New |
| `deadline.bufferSecs.<class>` | Lateness allowed before an unseen train's status is checked | to measure | New |
| `deadline.noStatusCutoffSecs` | How long an unseen train with no status stays "Not yet seen" | to measure | New |
| `stall.<berth>.<class>` | Normal time in a berth and the threshold past which a train is stalled (dropped from closures until it moves) | 0012: median 36 s, p90 48 s | New |
| `runThrough.<station>` | The evidence that a train booked to stop will run through, and its threshold | west PLD: Darwin stop cancelled; east Southwick: time in 0010 below ~90–130 s | New |
| `forecast.errorBandSecs.<lead>` | The ± on "around HH:MM" for trains not yet on the berths | east ±35–55 s at 10–25 min | New |
| `feedHealth.<area>.maxSilenceSecs` | Silence that means the feed is down for this crossing ("Network Rail data is currently unavailable…") | to measure | New |

**To be replaced once berth-first ships** (each removal proven by replay first): `td.noShowLeadSecs`,
`td.areaEntryLeadSecs`, `td.sightingScope`, `close.unseenFloorSecs`, `open.unseenGraceSecs`, and
`runsAsRequired.*` for closures. Reviewed in replay: `close.safetyNetSecs` and the `queue.*` settings.
`confidenceWindows` becomes the forecast band above plus the berth confidence for trains on the berths.

---

## Not per crossing (site-wide)

Website address, API address, the "request a crossing" and "share feedback" forms, the GoFundMe
link, analytics, how often the page refreshes, time formatting, and the feed-health thresholds.
These stay in the shared code.

Also site-wide, because they are facts about a train rather than a crossing: replacement buses and
ships are never closures (`src/service-kind.js`, 2026-11-11), and which version of a train runs today
(normal, replacement, cancelled) is to be decided once per train before any crossing looks at it — see
"Found since" below.

## Bugs found on the way

These were wrong at Portslade, not just at future crossings. Each was approved, measured by replay, and
shipped or replaced on 2026-11-12 (backend-v2 `f166b90`..`94d3084`). 2 to 5 changed nothing visible at
Portslade then; they matter for other crossings. 1 shipped the next day in a different form.

1. **The "seen today" list reset at midnight UTC.** Fixed (`f6f1788`, 2026-11-13): it now turns over
   at **03:00 London**. A UK-midnight reset (as first proposed) made it worse: the last trains of the
   evening still step through the berths after midnight, and that step marked the same headcode's
   run the next evening as already seen (344 cases in 177 days at 00:00, 3 at 01:00, 2 at 03:00).
   Trade-off accepted: between midnight and 03:00, the first morning runs that reuse yesterday's
   headcodes are missing from the list. A per-run time window was tried and measured worse. The
   proper cure is to identify the run from Network Rail's train-running feed (TRUST activations), which
   the signalling feed alone cannot do.
2. **4xxx and 8xxx freight and 0xxx light engines were treated as passenger trains.** Fixed (`f166b90`).
3. **Westbound checked "is it stopping" before "is it freight"**, the opposite of eastbound. Fixed (`a067121`).
4. **The Southwick stop was matched by headcode with no time limit.** Fixed (`ecb6ef3`): nearest run
   within 20 minutes, as the direction lookup does.
5. **A train that starts or terminates at Portslade and crosses on its way was missed.** Fixed
   (`94d3084`) with `schedule.stationSide`; see §5 for its limits.

### Found since (not in the approved five)

- **Replacement buses shown as closures.** Fixed (`30c8a8a`, 2026-11-11): buses and ships are dropped
  at every crossing, after the timetable versions are merged so a bus still cancels the train it replaces.
- **A train that ran early lost its closure** (the early-leg strike bug). Fixed (`6730262`, 2026-11-13).
- **Planned cancellations are ignored.** A cancellation record lists no stations, and a replacement
  timetable that doesn't pass the crossing is dropped the same way, both before the reader picks which
  version of the train runs. So the cancelled train's normal timetable survives as a phantom closure
  (28 a night in the week of 9 Nov, 211 on Saturday 7 Nov). Built and unit-tested 2026-11-13, being
  measured by replay; **not live**.

## Decisions needed

1. **Direction names.** DECIDED 2026-11-07, DONE 2026-11-12: neither. The definition names its own two
   slots and the code reads them from there (section 3), so Portslade keeps `east`/`west` and its API
   and logs are unchanged, while a new crossing can use `up`/`down` or anything else.
2. **One close algorithm.** DONE 2026-11-06 (`b50eb87`): east and west now run one algorithm, and
   their differences (queue hold, minimum after the step, board-vs-timetable leads) are settings in §8.
   Replay over 4 days: 0 differences at Portslade.
3. **Where the definition lives.** DONE 2026-11-06, as laid out below.

## Proposed layout

- **One definition file per crossing**, authored once: `backend/config/crossings/<id>.json` on
  `backend-v2`, laid out as sections 1–13 above, with every setting for one direction under that
  direction.
- **Its berth timings in a generated file beside it** (`<id>.timings.json`, today's `transits.json`
  section), written only by the measuring script, so hand-written geography and measured numbers never
  overwrite each other.
- **Everything else is generated from it** by one script (`scripts/build-crossings.js`, run like
  `bump-assets.sh`, output committed — no build step on deploy):
  - `/<id>/index.html` — the crossing's page: its own title, description, link-preview tags and
    home-screen name written into the page, and the shared page body.
  - `/<id>/manifest.webmanifest` — the home-screen app file.
  - `shared/crossings.json` — the website's settings, now generated rather than hand-edited.
  - the home page's list of crossings and a `sitemap.xml`, as real links search engines can follow.
- **Portslade keeps `railcrossing.uk/portslade/`**, so links and installed home-screen apps keep
  working, and is proven unchanged by rendering the old and new page against the same recorded data.
