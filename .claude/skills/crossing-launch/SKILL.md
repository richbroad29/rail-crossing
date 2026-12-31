---
name: crossing-launch
description: The process for adding a new level crossing to railcrossing.uk — triage a requested crossing, check its logs, learn its routes, set its groups, triggers, leads and lags with the crossing-improve skill for Rich's one "agreed", write its definition by command, replay it against the real barrier, dark-run it and launch. Use when assessing, scoping or launching a crossing, when writing a new backend/config/crossings/<id>.json, or before adding crossings in bulk.
---

# Adding a crossing

> **Changelog** — 2026-11-06: rewritten around the per-crossing definition file and generated pages.
> 2026-11-12: direction slots named by the definition. 2026-11-19: berth-first steps and gates 8–12.
> **2026-12 (Yapton ticket 10): rewritten around what launched Yapton** — the logic tool, berth-first, and
> commands for everything Rich does not decide: the definition is written by `tools/write-definition.js`, the
> replay check is `tools/replay-check.js`. Gates 2 and 3 restated (Rich, 11 Dec). The "Now / Berth-first" markers
> are gone: a new crossing is predicted by the berth-first engine. **2026-12-22 (Rich): Stages 5 and 6 are set with the
> `crossing-improve` skill**, not by Rich in the logic tool; he agrees one proposal. **2026-12-23 (Rich): gate 13**, the page lists the first trains of the
> morning all night: Portslade and Yapton both said "no more closures" for hours with trains due from about 5 am, and no other gate could
> see it. **2026-12-28 (Rich): gate 14**, trains cancelled on the day are off the page: they stayed listed at all three live crossings, and
> no gate looked. Nothing to set at a new crossing. **2026-12-30 (Rich): gate 15**, a train standing still on its way in is never "Not yet seen":
> 100 of 125 such rows at Portslade were trains the signalling had seen. Nothing to set either. Add a dated line here whenever a stage changes, and say why.

**The goal (Rich, 4 Dec 2026, updated 22 Dec):** launching a crossing needs from Rich only his "agreed" to one proposal
(its groups, triggers, leads, lags and which trains share a closure) and the go words. Everything else is a command, or a
step done by hand with the reason it is not a command yet. Every step below says which:

- **Rich, from data** — Claude measures and presents (problem, what the page shows, the options, why, the result;
  his order of importance; real examples as clock times; what stays the same; one pick, then "say 'agreed'"); Rich picks.
- **Code** — a command in the repo. Its output is checked by code too: nobody approves numbers by eye.
- **By hand (why)** — Claude does it; the reason it isn't a command is given.

**When a crossing doesn't fit** (a layout, feed or timing the commands don't handle): stop and tell Rich what
doesn't fit and why. Then make the fix generic, so the next crossing like it goes through on its own, and add its
step to this skill. Never a one-off by hand for one crossing.

Where things run: `node tools/...` commands run in a checkout of `backend-v2`, in its `backend/` folder (`npm
install` once; the replay needs the Mac: ~1.5 GB a day replayed). `node scripts/...` commands run in a checkout of
`main`. The Mac's copy of the server's logs is `~/rc-data/pack`. The live server is only read, except at the go words.

References, each the single source for its subject:

- `docs/crossing-definition.md` — every variable a crossing has; its "Berth-first definition" section says which
  input writes each block.
- `MEASURING.md` (this folder) — how each variable is obtained, and what goes wrong when it is wrong.
- `SITE-SELECTION.md` — triage gates and scoring. `CANDIDATES.md` — every assessment.
- `CLOSURE-SHARING.md` — which trains share a closure: when the barrier stays down between trains.
- `SCALE.md` — what must be done before adding crossings in bulk.
- `docs/berth-first-design.md` — the engine: closures only from trains the berths have seen; timetable and live
  boards as a forecast layer.
- `crossing-improve`, its own skill (`~/.claude/skills/crossing-improve`) — how the logic is set and tested (Stage 5).
- The logic tool, for looking at a crossing's closures and groups when Rich wants to: https://claude.ai/artifact/2880b46f-c8b3-49c0-b00a-67d1ea069c6c (private to Rich; its page code
  is `backend/tools/logic-tool/`).

## Rules that hold at every stage

1. **Record first.** Every timing comes from logged feed data; a day not recorded cannot be recovered. Every area's
   berth steps and raw barrier bits are logged nationally (since 2026-11-19), every log kept **45 days** (120 until 31 Dec 2026) on the
   server (since 2026-12-01). Copy anything needed for longer to the Mac.
2. **Numbers never transfer between crossings.** The method does; the numbers are measured per crossing.
3. **Provenance or GUESS.** Every number carries how it was measured (n, dates, method) or is labelled `GUESS`.
4. **The definition is written, never typed.** `config/crossings/<id>.json` comes from `tools/write-definition.js`;
   change its inputs (the seed, the routes, the tool, the holds) and rerun it. Public files are generated from the
   definition (`scripts/build-crossings.js`).
5. **A gate is a gate.** Goals, in order: catch every closure, avoid false warnings, then timing accuracy.
6. **The berths are the final word.** No timetable or board time once the signalling has seen a train; a timetable
   can take a train off the forecast, never stop a closure the berths are showing.
7. **A page change passes the page check before it is pushed** (`page-check/page-check.mjs`, lessons in
   `PAGESPEED.md`): a template, `shared/*.css` or the page's code changes every crossing's page at once.
8. **Rich's measures, in his order.** Barrier down: early >30 s, then average gap, then late >60 s. Barrier up:
   still down >10 s, then gap, then up >10 s early. Per band of how far ahead (0-1, 1-2, 2-5, 5-8 min). Scored on what
   the page shows, every second, against the real barrier.

## Code readiness — check before Stage 1

A new crossing is predicted by the berth-first engine: routes learned from the logs, so a junction inside the
approach or an approach across several signalling areas is ordinary. Still not supported (each is code work before
such a crossing can launch; design it against that crossing's data):

- **No barrier in the signalling feed** (Portslade, Highams Park): the tool needs 200+ real closures and the replay
  check needs the real barrier. Real times from elsewhere (an FOI/EIR file) can feed the tool
  (`tools/logic-data.js --closures`), but not yet the replay check.
- **More than one track per direction across the road.**
- **A barrier whose byte:bit is not yet known** in `backend/config/sclass.json` (Stage 2's hunt first).

**Exit:** a list of required code changes (or "none") in the candidate's `CANDIDATES.md` row.

---

| Stage | What | Who |
|---|---|---|
| 0 | Triage | By hand (desk research) |
| 1 | Desk facts -> `<id>.seed.json` | By hand (facts about the world no feed carries) |
| 2 | The logs: whole, and the barrier decoded | Code (+ one config line by hand) |
| 3 | Clear steps and routes | Code |
| 4 | The data the logic is fitted on | Code |
| 5 | Groups, triggers, leads, lags | Claude, with `crossing-improve`; **Rich's "agreed"** |
| 6 | Which trains share a closure | Code; in Stage 5's proposal |
| 7 | The definition, and the fit = the app | Code |
| 8 | The replay check | Code; presented to Rich |
| 9 | Dark run | **Rich's go words**; deploy by hand (a restart is the deploy) |
| 10 | Launch | **Rich's go words**; page steps by hand where listed |
| 11 | Watch | Code (`crossing-audit`) |

## Stage 0 — Triage (desk, ~30 min) — by hand

- **Do:** run the four gates in `SITE-SELECTION.md`, cheapest first, stopping at the first failure. Gate 1 is 25
  minutes of berths on every route in; its rejection wording is fixed there. Prefer crossings near live ones
  (clusters grow faster) and ones people asked for.
- **Out:** a `CANDIDATES.md` row with gate results and a verdict (Rejected / Parked + the condition / Proceed).

## Stage 1 — Desk facts — by hand

Facts about the world that no feed carries. Write them into `backend/config/crossings/<id>.seed.json` (Yapton's is
the model: every field there, each with its `_provenance`):

- `facts`: name, road, `crossingNumber` (Network Rail's Crossing UID, from `scripts/crossing-list.csv` on `main`;
  the page build stops without it), crossingType. **The id must be the crossing's page address** (its
  coming-soon page, e.g. `yapton` -> `/yapton/`).
- `area`: the signalling area of the crossing itself; `barrier.crossing` (+ `barrier.area` if different): its code
  in `config/sclass.json`.
- `directions`: two slot names that read naturally for the line (`up`/`down`, `east`/`west`); each slot's Up/Down
  `line`, its `boardTime` (arrival or departure: MEASURING.md), `placesBeyond`.
- `schedule`: `between` (the timing points either side, **CORPUS-verified** TIPLOCs), `fraction` (where the crossing
  lies between them, by map: a `GUESS` used only to pick the timetable entry; the timing uses each group's measured
  crossing point), `before.<slot>` (the timing points a train going that way passes before the crossing; the last is
  the station it calls at, if any).
- `presentation` (with `listed: false`), `push: true` (the page takes changes as they happen), `live`.
- The clear steps come in Stage 3, from the barrier.

**Exit:** every Desk variable in `MEASURING.md` has a value or a recorded reason it has none.

## Stage 2 — The logs — code

- **Do:** on the Mac, `tools/pack/pack-sync.sh` (pulls every finished day from the server into `~/rc-data/pack` and
  writes `STATUS.md`: which days are whole, per source; known faults are in `~/rc-data/pack/KNOWN-FAULTS.json`).
- Check the candidate's areas appear in `td-all/` and its barrier in `sclass/`. **Its barrier is decoded only once
  its code is in `backend/config/sclass.json`** (by hand: one entry, needs the byte:bit, then "push and deploy"); until
  then its raw bits are in `sclass/survey-*` and the barrier hunt reads them.
- **Exit:** ≥ 14 whole days of berth logs and ≥ 200 real closures decoded (ship gate 1); freight needs weeks more.

## Stage 3 — Clear steps and routes — code

1. `node tools/learn-routes.js <id> <from> <to> --find-clear` -> the step onto the road each way, measured against
   the barrier. Write them into the seed (`directions.<slot>.clear`, with the provenance it prints).
2. `node tools/learn-routes.js <id> <from> <to>` -> `config/crossings/<id>.routes.json`: every route in, the areas
   they cross, the last junction, per-berth times. **Read its "25-minute aim" report** (also in the file's `aim25`):
   - `aim25.<slot>.meets.pct`: trains first seen ≥ 25 min before the crossing, or starting at their own platform.
   - `flags.handedOverUnjoined`: trains seen earlier in another area but routes start at the boundary -> make the
     learner join that hand-over (generically), relearn. If it doesn't fit, stop and ask Rich.
   - `flags.areasReadFewerDays`: relearn once every area read has ≥ 14 days.
   - Short of 25 min with no flag (trains genuinely start close by): tell Rich the number in one line; the live
     board covers those trains until the berths see them. Not a gate.
- **Exit:** both clear steps from the barrier; every route in reaches the clear step; the 25-minute aim met or
  explained (ship gate 11).

## Stage 4 — The data the logic is fitted on — code

1. `node tools/add-crossing.js <id> --out <dir> --barrier <code>` checks the seed, ≥ 200 real closures and the routes,
   then builds the data file. For the full build, run `tools/logic-data.js` as Yapton's was built:
   `node tools/logic-data.js <id> <first day> <yesterday> --logs ~/rc-data/pack --fit-until <the last build day>
   --darwin ~/rc-data/pack/darwin --cif <a full timetable> --holidays <GOV.UK bank-holidays.json> --ctx <out>/<id>.ctx.json
   --out <out>/<id>.json`.
   `--fit-until` keeps the choose and test days (Stage 5 step 1: set them first) out of everything that is fitted, so the
   replay check (Stage 8) is a fair test.
2. **Only if Rich wants to look at it in the logic tool:** `node tools/logic-tool/assemble.js <publishDir> --data <dir with every crossing's data files + index.json>`, then
   publish the folder to the tool. **By hand (Claude):** publishing needs the claude.ai artifact tool. Compare with
   what is live first (other sessions publish too), archive the live files, publish only the changed ones.
- **Exit:** `<id>.json` and `<id>.ctx.json` built, fitted to the last build day.

## Stage 5 — Groups, triggers, leads and lags — Claude, with the `crossing-improve` skill

Rich, 22 Dec 2026: the logic is set with the improvement skill "rather than relying on my judgement in the tool". Load
`crossing-improve` (`~/.claude/skills/crossing-improve` on the Mac, not in this repo). Its rules for scoring, day sets,
testing and reporting hold here; this stage only says what is different when nothing is live yet. **It needs the real
barrier times of Stage 2:** a crossing without them stops here.

1. **Set the days aside first**, before looking at any of them: write the crossing's file (`crossings/<id>.json` in that
   skill, its `references/new-crossing.md`) with the build, choose and test days. Put the split to Rich in two lines.
   Test = the days Stage 8 replays. Older days without the national berth log (it starts 19 Nov 2026) can be fitted
   on, not replayed.
2. **The starting version**, fitted on build days only. In this order for each direction and train type (Rich, 2 Dec):
   1. **Groups**, by the grouping rules agreed with Rich (1 Dec): `propose` in `tools/logic-tool/rules.js`. A junction
      on the approach is the usual reason a type needs splitting.
   2. **Trigger + offset per group:** among berths the train reaches ≥ 60 s before the barrier in 95% of closures, the
      tightest spread.
   3. **Trains that never reach their group's trigger:** a group of their own, with its own trigger.
   4. **Lead per group**, for a train the signalling hasn't seen yet.
   5. **Barrier up**, grouped on its own (the closure's last train decides): its groups, then a lag per group, trains
      missing the barrier-up berth split off the same way.

   Out: a settings file in the tool's format (version 4 or later; `tools/write-logic.js` says what it holds).
   **By hand (no command yet):** `rules.js` proposes the groups, but nothing writes the settings file from them. Portslade's
   fit (`~/rc-data/pld-down/bf/refit.js`, 22 Dec) is the model. The first crossing launched this way makes it one command for
   any crossing, checked at Yapton first: on Yapton's build days it must score no worse than Yapton's live settings.
   Then name the command here.
3. **Improve it, one round.** Steps 2-6 of `crossing-improve`, with the starting version standing in for "live". Every
   version tried is written with Stage 6's count and Stage 7's command, so it is scored on the page as it would ship.
   Try only learnings that already helped at a crossing (CONFIRMED or ONE CROSSING), fit this one's facts and show
   their sign here. Choose days once, for the finalists. If nothing beats the starting version, it goes on as it is.
   More rounds wait until the crossing is live (Rich, 14 Dec: speed to users first).
4. **Every group must make sense on the ground**, since nobody sets them by eye now: one plain line each saying which trains
   it holds and why the barrier treats them differently, enough closures (that skill's `references/testing.md`), and a
   gain on Sundays as well as weekdays. No reason or no gain: put it back with the rest.
5. **One proposal to Rich**, for this stage and Stage 6 together, in that skill's `references/reporting.md` shape: the
   groups in plain words, the tables by time window (the starting version beside the pick), what it can't fix, and the
   sharing setting. One pick, then "say 'agreed'". He can change any of it; what was measured to it is then refitted and
   scored again on build and choose days.

Changing a split or a trigger undoes the timings measured to it. **Calculated by code, nobody locks them:** berth
timings, board steps, the crossing point (`src/groups/timings.js`).

- **Exit:** Rich's "agreed"; the settings file frozen, before any test day is replayed.

## Stage 6 — Which trains share a closure — code, in Stage 5's proposal

Follow `CLOSURE-SHARING.md`: the rule picks the numbers, counted on the settings of the version in hand and counted again
whenever a group, trigger or lag changes. Where that file says stop, stop and take the counts to Rich on their own.
**Out:** `config/crossings/<id>.holds.json` (Yapton's is the model).

## Stage 7 — The definition, and the fit = the app — code

1. `node tools/write-definition.js <id> --settings <Stage 5's settings file> --data <id>.json --ctx <id>.ctx.json
   --holidays <bank-holidays.json> --out config/crossings/<id>.json` reads the seed, the routes and the holds beside
   it and writes the whole definition: the groups block (each group's trigger, offset, lead, lag and timings), the
   fallbacks the engine reads for a train with no group yet (from the per-type settings), the berth lists from
   the routes, the real barrier with its holds. It refuses a missing input with every reason. `--compare <file>` lists
   what changed from an earlier definition.
2. `node tools/check-groups.js config/crossings/<id>.json config/crossings/<id>.routes.json <id>.json <id>.ctx.json`:
   the app's group reader gives every recorded closure the group it was fitted in (Yapton: 99.81%). Differences are listed
   with the facts that read differently.
3. **Run history** (trains with no timetable entry are timed by their own past runs): build day timetables with
   `node tools/replay/day-timetables.js <id> <ttDir> <days...> --arch ~/rc-data/pack/schedule`, then `node
   tools/seed-runs.js --crossing <id> --from <30-45 days back> --to <yesterday> --out <runsDir> --cif-dir <ttDir>
   --td-all-dir ~/rc-data/pack/td-all --sclass-dir ~/rc-data/pack/sclass` (~1 min a day). The files go into the server's
   `data/logs/runs/` before the crossing's first start (Stage 9).
- **Exit:** the definition written, `npm test` green, the check above shown.

## Stage 8 — The replay check — code, presented to Rich

1. **These are the test days, looked at once.** Commit the definition, then `look.js open` (`crossing-improve`); nothing is tuned on
   what they show. After a STOP, the cause comes from other days and the rerun is reported as a second look.
2. `tools/pack/pack-sync.sh` (the newest days), then, detached (it takes ~1 h for 14 days on the Mac):
   `node tools/replay-check.js <id> --days <the test days> --logs ~/rc-data/pack --page <main checkout>/shared --out <dir>
   --def config/crossings/<id>.json --hist <runsDir> --data <id>.json --ctx <id>.ctx.json`.
   It refuses days that aren't whole (and says why), lists known faults, builds the day timetables and the Darwin
   input, replays every day through the shipped server and page code (at most 3 at once on the Mac, counting other
   sessions'), checks each ran to its end, and writes `<dir>/report.md` + `summary.json`.
3. Read the report, then bring it to Rich in his format: the launch checks first, then each section in his order,
   with clock-time examples checked against the records; `look.js result` records it. Any **STOP** comes to Rich with the reason, before the go
   words.
4. **The nights** (gate 13), a weekday, a Saturday and a Sunday of those days, plus a holiday if there is one (~3-5 min a night, up to 3 at
   once): `node .claude/skills/crossing-launch/scripts/overnight-check.js <id> --backend <backend-v2 checkout>/backend --days <the nights>
   --logs ~/rc-data/pack --tt <dir>/tt --page <main checkout>/shared --out <dir>/nights`, with step 2's `--def` and `--hist`.
   Every berth-first crossing gets the fix from the shared code: the next day's trains are listed up to 10:00, so there is nothing to set.
   The check is for a crossing whose own timetable still leaves it blank, because its first train of some morning is later than that. A STOP says what to do.
- **A change at a live crossing** (new settings, a code change): the same command with `--vs-def <the
  live definition>` replays both on the same days; every measure is paired by real closure with a 95% range.

### Ship gates

| # | Gate | Bar | Decided by |
|---|---|---|---|
| 1 | Real closures | ≥ 200 | `add-crossing.js` (Stage 4) |
| 2 | Barrier down, last 2 min | Early >30 s no worse than the reference crossing at launch (Yapton: 20.3% / 19.4%) by more than 1 closure a day; worse -> STOP, to Rich | `replay-check.js` (`tools/replay/launch-reference.json`) |
| 3 | Barrier up, last 2 min | Still down >10 s no worse than the reference (Yapton: 4.0% / 13.3%) by more than 1 closure a day; worse -> STOP, to Rich | `replay-check.js` |
| 4 | Direction | Every train in one of the two slots, none guessed | The loader (refuses a definition otherwise) |
| 5 | Replay integrity | 0 trains missed, page = server every second | `replay-check.js` |
| 6 | Data continuity | Only whole days replayed | `replay-check.js` (refuses the others) |
| 7 | False warnings | Measured and shown | `replay-check.js` |
| 8 | Every closure caught | 0 closures never shown DOWN, timetabled or not | `replay-check.js` |
| 9 | Feed down | The outage message, never an empty "no closures" | The engine's tests (`npm test`: berth-outage) |
| 10 | Replayable inputs | Every input the crossing uses is logged and drives the replay | By construction (`replay-day.js` reads only the logs) |
| 11 | Coverage | 25-minute aim met on every route, or explained | `learn-routes.js` (Stage 3) |
| 12 | Closing soon lead | The full 90 s warning share, shown beside Yapton's | `replay-check.js` (shown, no bar) |
| 13 | Overnight list | Something listed at every look, every 10 min from midnight to 06:00 UTC: 0 blank, on a weekday, a Saturday and a Sunday | `overnight-check.js` (step 4) |
| 14 | Cancelled trains off the page | On every test day, no train still listed more than 5 s after it is cancelled, unless the signalling has it; a day replayed without its cancellations is a FAIL | `replay-check.js` |
| 15 | Trains standing still | No row reads "Not yet seen" for a train the signalling has standing on its way in; "Delayed" (no time) is right, the barrier 1 min or more after the time shown, 80% of the time or more, once there are 5 min of it; less -> STOP, to Rich | `replay-check.js` |

Gate 14 has no setting: every berth-first crossing gets the rule from the shared code (`src/cancellations.js`). The report names any
cancelled train that ran all the same; that its closure was caught is gates 5 and 8. **A FAIL that says "no cancellations in the logs"** is
about the inputs, not the crossing: a day needs its own file and the two before it in `<logs>/cancellations/`. `pack-sync.sh` fetches those the
server has written since ticket 16 went live. For earlier days they are made from the server's TRUST log with
`tools/replay/cancellations-cut.js` (19 Nov-30 Dec 2026 are made and in the pack, `~/rc-data/pack/cancellations/`; 10 Dec has no log and 19 Nov, 9 and 11 Dec only part of the day, and a replay reads three days, so **a PASS on 19-21 Nov or 9-13 Dec 2026 doesn't count**: use other days). Any other FAIL comes to Rich with the
train, the time it was cancelled and how long it stayed.

Gate 15 has no setting: how soon a standing train could come is the typical rest of its way from its berth (the routes file) less its group's
lead. At the live crossings "Delayed" was right 92% of the time at Portslade and 100% at Yapton and Polegate (18-30 Dec 2026). A STOP means
those typical times don't fit this crossing: look at the berths named in the day's `standing` rows before touching the 1 minute, which is every
crossing's (`DELAYED_MS`, `shared/predict.js`). A FAIL on "Not yet seen" is usually `--page` pointing at page code older than this gate.

Gates 2 and 3 replaced two spread bars copied from Portslade (close sd < 45 s, open sd < 20 s), which Yapton passed
trimmed and failed raw (Rich, 11 Dec). The reference is an MCB-CCTV crossing: an automatic crossing should close
tighter, so for the first non-MCB crossing bring the comparison to Rich rather than trusting the bar.

## Stage 9 — Release: public from the first deploy — Rich's go words

**No hidden trial (Rich, 14 Dec 2026: "launch the page from day 1 in the wild and monitor it from there ... Speed is
more important").** A crossing goes public (home page, map, sitemap) at its first deploy and is watched on live days;
the gates before it are the replay check (Stage 8), the capacity check (step 2) and the release check (step 3).

1. **Before the deploy, do Stage 10's "Before going live" items** (position by eye, station name and type words, its
   figures, its local map picture) and set `listed: true` in the seed, then rewrite the definition. (`listed: false`
   at `/<id>/` in a coming-soon county is refused by the build: it is no longer used for a trial.)
2. **The capacity check: will the server still have room?** (Rich, 19 Dec 2026: before each launch; under both limits,
   carry on; over either, pause the launch and pick up live-crossings ticket 02, which holds the research on more
   processor capacity. The same check comes before any other always-on job, e.g. bringing the train map back, ticket 10.)
   - At least 25 h before the planned deploy, start the sampler on the server (read-only, low priority, stops itself
     after 25 h): copy `.claude/skills/crossing-launch/scripts/capacity-sample.sh` to the server's `~/capacity/` with
     `scp` (the server's checkout is `backend-v2`, which doesn't carry the skill), then there run
     `nohup nice -n 19 ~/capacity/capacity-sample.sh > /dev/null 2>&1 < /dev/null &` (all three streams redirected,
     or the ssh session never closes). It writes `~/capacity/samples-<UTC start>.log`, one sample every 5 min.
   - When it has stopped, copy that file to the Mac and run
     `node .claude/skills/crossing-launch/scripts/capacity-read.js <file>`. **GO = carry on. PAUSE = stop the launch**,
     tell Rich which limit and both figures, and reopen ticket 02. The limits: the busiest 60 minutes may ask for at
     most **60% of the server's guaranteed processor share** (0.25 vCPU on today's Always Free machine; 48% with
     Portslade and Yapton, 17-18 Dec 2026), and free memory may not fall below **250 MB** at any sample (lowest then
     310 MB; Yapton's launch night stalled at 160-250 MB). The reader leaves out the hour after a restart (its timetable
     read is a one-off peak). Judge only from the machine's totals, as the reader does: a program's own CPU counter
     (`ps`, `top`) includes the time the machine was held back, so it reads high.
   - Right after the deploy (step 4), start the sampler again; when it stops, read it against the before file
     (`capacity-read.js <before> <after>`) for what the release added, and add a row to `SCALE.md` item 8's table.
     After two or three launches the limit can become "room for N more crossings".
3. **The release check** (Rich, 14 Dec 2026: once for every GROUP of crossings released together, not per crossing):
   on the commit about to be deployed, with every crossing of the release in its `config/crossings/`, run from that
   checkout `node backend/tools/server-run.js --day <a day the pack has whole> --from <a busy stretch, e.g. 07:30>
   --logs ~/rc-data/pack --tt <a timetable of that day covering every crossing> --corpus <corpus-latest.json.gz>
   --without <the release's ids> --out <file>`. It runs that commit's real server for 30 min over the recorded
   stretch with nothing leaving the Mac (clock shifted, berth and barrier feeds replayed, every outside connection
   refused) and asks what the pages, the homepage map and the observer ask. **PASS before "push and deploy"; STOP =
   tell Rich which gate failed and why** (gates: start, pages, errors, streams, log, barrier: `backend/tools/server-run/lib.js`).
   Timetable: the weekly full on or before the day (`~/rc-data/pack/schedule/cif-full-<date>-<seq>.json.gz`) covers
   every crossing; one crossing's day timetable (`tools/replay/day-timetables.js`) is enough for a one-crossing release.
   `--without` prints the release's memory share on the Mac, ROUGH: at Yapton two runs gave +11 and +46 MB (the same
   server alone varied ~40 MB between runs); read the server's own `/health` memory after the deploy. Not exercised by it: Darwin's board, the station-board poll, a restart's restore.
4. **Server** (only on Rich's literal "push and deploy"): push `backend-v2`, then the deploy sequence in `CLAUDE.md`
   (fetch, review, `merge --ff-only`, restart, verify), with the run history copied into `data/logs/runs/` before the
   restart.
   - **Network Rail before the restart, without connecting** (Yapton's launch, 15-16 Dec: our own test connections and
     the train map's reconnects kept the login banned; every attempt during a ban restarts its 20 minutes): NO test
     connection, from any machine. On the server: `/health` `nrod.holdUntil` null and `nrod.lastRefusalAt` older than
     21 min, and no `refused our login` in the journal (short `--since`). A hold on = wait it out, then restart.
     The restart connects through `src/nrod-gate.js`: train positions, then VSTP 10 s later, then TRUST.
   - **Memory an hour after the restart** (Yapton's launch night, 16 Dec: CPU steal 92%, swapping, both pages stalled
     21:20-21:25 with 160-250 MB available): `free -m` available above step 2's 250 MB; below it, tell Rich at once.
     Then start step 2's after-launch sampler.
   - Verify: every feed connected once (`Network Rail: <feed> connecting` in the journal, ~10 s apart), a normal first
     5-minute berth count, `/health` ok, `https://api.railcrossing.uk/crossing/<id>/stream` gives a snapshot at once
     and a heartbeat within ~10 s, and **the page record is on**: the journal's `Page record:` line names the crossing
     and `/health` `push.<id>.record` counts grow. Every crossing is recorded there (`src/push.js` PageRecorder;
     live-crossings ticket 03, live 19 Dec 2026), Portslade too since its move to berth-first on 22 Dec.
5. **Page** (only on Rich's "push"): on `main`, `git fetch`, `node scripts/build-crossings.js`, then `--check`;
   `sh scripts/bump-assets.sh` if `shared/` changed; look at it at 390 px; then **the page check, which must print
   PASS before the push**: `node .claude/skills/crossing-launch/page-check/page-check.mjs <id> [<id>...]` (after the
   server deploy: the page talks to the live API for its crossing). It tests what PageSpeed marks a page down for,
   at Google's phone size and speed: errors and refused server requests, layout shift, largest paint, the "main
   content" marker, names on every button and link, alt text, title/description/canonical, nothing from another
   site in the head, styles in the page and scripts deferred, the local map picture in its three widths and no
   bigger than its place (PageSpeed's own sum), and the text not moving when the font arrives on Android or Windows;
   **the page every live crossing has (Rich, 29 Dec 2026): the big status box with the folding sign, one countdown, the
   closures list, three folds, two buttons, at one height for every message on every phone width;**
   then Google's own test (Lighthouse 13.8, installed once in `~/rc-data/lab/lh`: the install line is at the top of
   page-check.mjs) as a phone and a computer. A FAIL names its fix; the lessons behind each check are in
   `PAGESPEED.md`. After the push, PageSpeed itself (Stage 10, "Then what PageSpeed sees").
6. Let it run ≥ 3 days; `crossing-audit` against the real barrier, reading what the page was told from the server's
   record (Stage 11), never from a recorder on the Mac (Rich, 17 Dec: no long Mac runs).
- **Exit:** the replay check's gates pass on live days too.

## Stage 10 — Going live: the items Stage 9 step 1 does first

- **Before going live** (the page is generated, nothing is typed):
  1. **Check its position by eye** (by hand: Network Rail is sometimes 80-200 m off): its `lat`/`lon` in
     `scripts/crossing-list.csv` against satellite imagery and OpenStreetMap's level-crossing node; correct the list,
     note it in `position_check`, set `hand_checked=yes`.
  2. `presentation.stationName`, and a plain-words entry for its Network Rail type in `TYPE_WORDS`
     (`scripts/build-crossings.js`) if no live crossing has that type yet.
     The feedback Sheet's address and the confidence windows need nothing: `tools/write-definition.js` writes the
     shared ones from `config/page-defaults.json` (one Sheet for every crossing, each report marked with its crossing;
     the page's own default windows) unless the seed sets its own. Main's build refuses a crossing without them.
  3. **Its figures** (13-14 Dec 2026). The page's "About" fold says where the crossing is and its type, how
     much it goes down (closures a day, time closed a day, how long each lasts, busiest time and hour), and why, or
     how its barriers work, written by the build from the crossing's own facts (`aboutLive()`): the "How much does …
     go down?" part and the footer's credit appear only when the crossing has figures, and never another crossing's
     (Rich: no borrowed comparisons). The credit is written only for a source whose licence asks for it.
     Measure with `backend/scripts/crossing-figures.js --from <date> --to <date>` (whole UK days) from the best
     record of its closures:
     - a **real barrier record** if there is one: a Network Rail EIR barrier log, `--barrier-csv <file>` (check its
       letter says Open Government Licence: the page carries that credit);
     - else **the app's own record** once the crossing has been live for 4 weeks (Stage 11, day 30), on the server,
       `--crossing <id>` (days the record is broken, e.g. a feed outage in `~/rc-data/pack/KNOWN-FAULTS.json`, go in
       `--no-data <d,d>`). With no record yet it launches without figures: the build leaves that part out (no
       hidden trial to measure first, Rich 14 Dec 2026).
     A kind of record the script can't read yet (S-Class barrier signals, as at Yapton) needs a reader in the
     script and its words in `FIGURE_SOURCES` (`scripts/build-crossings.js`) first: the build stops on a source it
     can't name. Check the days it prints as "line closed" were engineering closures, not a broken record. Paste
     the printed block into `scripts/data/crossing-figures.json` on `main` under its crossing number (not the
     definition), and read the About fold on the built page.
     A coming-soon crossing that gets a barrier record (an EIR reply) can have its figures added the same way
     before it launches.
  4. Its local map picture: `node scripts/render-local-maps.mjs <id>` on the Mac (look at `<id>/local-map.webp`). It
     makes the 420 and 610 wide copies the page also offers (`scripts/local-map-sizes.mjs`, which says if a busy map
     will not fit Google's allowance); the build stops if they are missing.
  5. **Route names** (Rich, 14 Dec 2026: proper names, as National Rail writes them). Stations and a station's other
     entries are named automatically (`backend/src/place-names.js`); the other places a train starts or ends at
     (depots, sidings, yards, quarries, signals) read as CORPUS's description tidied, some cryptically ("Horsham Up
     T.C."). Once per group of crossings released together, in the backend:
     `node tools/place-names-list.js --tt <newest ~/rc-data/pack/schedule/cif-full-*.json.gz> --crossings <id>[,<id>...]`
     (add `--corpus ~/rail-crossing/backend/data/corpus/corpus-latest.json.gz` in a worktree without one). For each
     place under REVIEW propose a name: usually the station it prints nearby + Depot / Sidings / Yard / Quarry; a
     signal = that station; an abbreviation you can't expand = the town alone, never a guessed meaning. Put them to
     Rich in ONE table (shows as now | proposed), "say agreed". His names go into `config/place-names.json` `names`,
     the ones he keeps as they read into `kept`; `node test/corpus.test.js` checks every code is in CORPUS. Reviewed
     places never come back, so a crossing near live ones usually brings only a few.
- **Do** (Stage 9's steps 1-4, in that order): set `listed: true` in the seed, rewrite the definition, the release check,
  "push and deploy" the server, rebuild on `main`, `--check`, commit, "push". Verify the **running** page with `.claude/skills/crossing-audit/scripts/stale-check.js`.
- **Then what crawlers see:** `curl -s -A OAI-SearchBot https://railcrossing.uk/<id>/` shows the title, the `<h1>`, the
  description and the words of its three folds without running code; `node scripts/indexnow.mjs /<id>/ /`.
- **Then what PageSpeed sees** (after the push; `PAGESPEED.md` check 2): Rich runs pagespeed.web.dev on
  `https://railcrossing.uk/<id>/`, phone and computer, and sends the links. Accessibility, Best practices, SEO and
  Agentic browsing all 100; layout shift under 0.1. Insights: the only ones expected to stay marked down are "use
  efficient cache lifetimes" (GitHub Pages), "network dependency tree" holding only the font, and "minify JavaScript"
  (each by choice, `PAGESPEED.md`); anything else short: find its cause before the next crossing and add a check for it to `page-check/page-check.mjs`.
  (The homepage's performance score is the map's, not the crossing's.)
- **Design system:** a new state or new words on the page go into the design system (`CLAUDE.md` on `main`).

## Stage 11 — Watch — code

- `crossing-audit` on days 1, 7 and 30; findings into `crossing-audit/KNOWN-ISSUES.md` tagged with the id.
- **The first morning, gate 13 on the live page:** on the server `node tools/page-record.js` (next point) writes `stream-<date>.jsonl`; copy it
  to the Mac, then `node .claude/skills/crossing-launch/scripts/overnight-check.js <id> --record stream-<date>.jsonl`. Again on the first Sunday.
- **Capacity a day on:** Stage 9 step 2's after-launch reading, its row in `SCALE.md` item 8's table.
- **What the page was told** comes from the server's own record (live-crossings ticket 03, live 17 Dec 2026): the daily
  app log's `cat:"page"` lines (state on change, a snapshot every 15 min, every change the page was sent). On the
  server, `node tools/page-record.js --crossing <id> --out <dir> data/logs/<date>.jsonl*` writes the same two files the
  Mac recorder did at Yapton's launch (`stream-<date>.jsonl`, `state-<date>.jsonl`), which the audit scripts read; copy
  only that small output to the Mac. Every crossing is recorded by these `page` lines (the journal's `Page record:`
  line names them); Portslade's start on 22 Dec 2026, before that its `closures` lines.
- **No refit until the improvement strategy** (Rich, 15 Dec 2026: "once we have a critical mass of crossings, we will
  work out our strategy for continuous improvement"). No scheduled rebuild of the tool's data or the definition before
  then; a fault an audit finds goes to Rich as a ticket, measured on every live crossing (generic, not per crossing).

## Before adding crossings in bulk

More than a handful at once, or any work for scale: work through `SCALE.md` first and tell Rich it is due.

---

## Elapsed time

| Path | Elapsed | Site visits |
|---|---|---|
| Barrier in the feed, byte known | ~3 weeks (logs) + the fitting and its replays | none |
| Barrier in the feed, byte to hunt | ~6 weeks | none |
| No barrier in the feed | not supported | — |

Almost all of it is waiting for logs; every area has been logged since 2026-11-19, so the wait is already running.

## Open questions

- **Crossings without barrier data.** Rich: only crossings with barrier data for now. Real barrier times from an
  FOI/EIR reply can feed the tool (`--closures`); the replay check needs them too before such a crossing launches.
- **Dark run visibility.** An unlisted crossing still has a reachable page and is predicted live.
- **The reference for gates 2 and 3** is Yapton (MCB-CCTV). Untested on an automatic crossing.
- **More than one track per direction across the road.** Not supported; design it when first met.
