---
name: crossing-launch
description: The process for adding a new level crossing to railcrossing.uk - pick a batch, write each crossing's desk facts, run the one launch command that fits it, checks it on fault days and tests it on 14 unseen days, then release the batch on Rich's "go". Use when assessing, scoping or launching a crossing, when writing a new backend/config/crossings/<id>.seed.json, when a launch has stopped, or before adding crossings in bulk.
---

# Launching crossings

**Rich stops twice.** Once to say **"launch these"** to a batch, once to say **"go"** to its one report. Everything between is a
command that carries on by itself and stops only when something is wrong (Rich, 28 Dec 2026: the old way was "bloated, slow, requires
a lot of human input to nudge it along and has a lot of unnecessary testing"). The why, with the numbers: "What changed" at the end.

| | What | Who | Time |
|---|---|---|---|
| 1 | **Pick** a batch of up to 3, near live ones, that meet "What can launch" | Claude proposes in a few lines; **Rich: "launch these"** | minutes |
| 2 | **Desk facts**: `<id>.seed.json` for each, and its barrier's address | Claude, by hand | ~30 min each |
| 3 | **`node tools/launch.js <id> <id> <id>`** | Code, unattended, resumable | "How long" below |
| 4 | **The page's own things**, while 3 runs: position, map picture, figures, place names | Claude | ~15 min each |
| 5 | **`node tools/launch.js release <id> <id> <id>`**: live crossings untouched, the real server, run history | Code | ~35 min; +1 h 45 min if shared code changed |
| 6 | **One report** for the batch | Claude; **Rich: "go"** | |
| 7 | **Release**: server, then pages | Claude, one after the other | ~30 min |
| 8 | **Watch** | Code | days 1, 7, 30 |

**What "go" covers:** the settings, the place names and pins shown in the report, the server deploy and restart, and the pages. Nothing else
is asked for a launch: not the day split, the settings, the sharing, the look at the test days, "push and deploy" or "push". **What it never covers:** a
change at a crossing already live, a bar in `marks.json` moved, a crossing the command stopped on, anything that costs money. If a check fails after "go", stop
there and tell Rich; a fix that leaves what the report showed as it was goes ahead under the same "go", anything else needs a new one.

## What can launch

All must be true. Anything else is **set aside on day one**, in one line to Rich, with what would change it (its `CANDIDATES.md` row): it never holds up the batch.

- Its **barrier is in the signalling feed**, its byte and bit known (`config/sclass.json`; how to find one: `crossing-directory-refresh`). None = no way to test it.
- **21 whole days** with the national berth log (14 to test, 7 to find faults on) and **200 real closures**. The command counts both.
- **One track each way** over the road.
- One **line of trains** in each direction. Two lines feeding one queue (Hampden Park, Dec 2026) comes out right in only a third of closures: improvement work first.

`SITE-SELECTION.md` has the full gates and the wording of a no.

## Desk facts (by hand: facts about the world that no feed carries)

`backend/config/crossings/<id>.seed.json`, on a branch of its own cut from `origin/backend-v2`. Model: `wallsend.seed.json`; every field with where it came from.

- `facts`: name, road, `crossingNumber` (Network Rail's, from `scripts/crossing-list.csv` on `main`), crossingType. **The id is the page's address** (its coming-soon page's), and never changes.
- `area` and `barrier.crossing` (+ `barrier.area` if different).
- `directions`: two slot names natural for the line; each one's Up/Down `line`, `boardTime` (`MEASURING.md`), `placesBeyond`, and `clear`, the berth step onto the road. Leave `clear` out if unknown: the command prints the steps the barrier goes up after, you put them in, and it carries on.
- `schedule`: `between` (CORPUS-verified TIPLOCs either side), `fraction` (by map, a GUESS used only to pick the timetable entry), `before.<slot>`.
- `presentation`, with `listed: true`: public from its first deploy (Rich, 14 Dec 2026: no hidden trial).

Everything else a new crossing starts with is filled in from `tools/launch/defaults.json`, engine fixes included. `earlyReturn` is not among them: put it in the seed by
name only for a crossing whose own replays gain from it (Wallsend, Pevensey did; Polegate got worse). The fault days show it: trains listed twice, out and back under one number. `inOrder` (Yapton only, 28 Dec 2026) is for trains that cross more than once, and is also tried only by name. Before the replays the command says how many trains a day the crossing sees twice: none means neither is worth trying; a lot (Hampden Park: 31% of its trains) means settle them first, with crossing-improve (`returningTrains`; live-crossings ticket 18).
`lookAhead` (the lighter server: trains are worked out only as far ahead as the page's six rows, about half the processor time) is on at **every new crossing** (Rich, 31 Dec 2026), as at the six live ones: nothing to ask or fill in. The command also adds it
to a seed that has a list of its own (Hampden Park's). `replay-day.js` asks for the page's six rows, so every replayed day is judged as the page is really served, with `lookAhead` on, and the separate `look` step is gone
(31 Dec 2026). Of the whole day behind "Show more", the replays look only for trains just cancelled; `test/look-ahead.test.js` checks the rest.

## The command

The server keeps every log for 45 days (120 until 31 Dec 2026); after that the Mac's copy, `~/rc-data/pack`, is the only one. So run `pack-sync.sh` at least once a month, launch or not.

On the Mac, in `backend/` of the launch branch (`npm ci` once), after `tools/pack/pack-sync.sh` has brought the newest days and `git -C ~/rc-launch pull --ff-only` the live page's code (the command stops if it is older):

```
nohup caffeinate -ims node tools/launch.js <id> [<id>...] > ~/rc-data/launch/run.log 2>&1 &
node tools/launch.js status
```

Unplugged and under 25% it waits for the charger. Close the lid or lose the power and nothing finished is lost: the same command goes on from where it was. It shares the Mac: at most 3 heavy jobs at once whoever started them, none with
under 30% of the memory free. Other sessions busy, or Chrome open: `--jobs 1`, or write 0 to 3
into `~/rc-data/launch/jobs` while it runs (0: no new job). In order, each step held to its bar:

| Step | What it does | It stops when |
|---|---|---|
| barrier | Its real closures, decoded from the raw signalling days | under 200 closures; address not in `sclass.json` |
| days | Test: the 14 newest whole days. Faults: one of each weekday just before. Fit: all before. A day counts only with its own cancellations and those of the two days before | too few whole days (says how many more) |
| routes | Every way in, learned berth by berth | a hand-over between areas that doesn't join |
| settings, definition | Groups, triggers, leads, lags, who shares a closure, the waits; then written | the app reads under 99% of closures as they were fitted |
| timetables | Each day's, as the server would have had it | a booked train thrown away |
| history, darwin | The trains' own past runs; the live boards | |
| **faults** | The 7 fault days replayed and held to `tools/launch/marks.json` | any fault; a badly broken first day stops the other six |
| freeze | Commits the crossing's four files | uncommitted code beside them |
| **test** | The 14 days nobody has looked at, once | a mark is missed |

**The bars** (`tools/launch/marks.json`, each with the known-bad build it was checked to catch) are the same at every crossing. They move only with Rich's word, never to let one crossing through.
`look` marks go into the report for Rich to weigh; `stop` marks stop.

**Trains cancelled on the day are off the page** (Rich, 28 Dec 2026; gate 14 of the old process, now one of the marks). No setting: every crossing has it from the shared code (`src/cancellations.js`). A
train still listed over 5 s after it is cancelled stops the launch, unless the signalling has it. **Trains changed on the day to START beyond the crossing** (live 31 Dec 2026) leave the page the
same way: the same mark counts both, and a day whose kept messages lack the changes of start can't be used. The days need `cancellations/` in the log copy: `pack-sync.sh` brings what the server has written, and
`tools/replay/cancellations-cut.js` makes older days from its TRUST log. The records start on 19 Nov 2026 at 21:52. A file that covers part of its day counts as missing, so these days can't be used: 19-21 Nov and 9-13 Dec.

**A train standing still on its way in is never "Not yet seen"** (Rich, 30 Dec 2026; gate 15 of the old process, now two of the marks). No setting either: it reads "Delayed", which must be right (the barrier 1 minute
or more after the time shown) at least 80% of the time it is shown, once there are 5 minutes of it. The live crossings: 92% at Portslade, 100% at Yapton and Polegate. Under 80% means the typical times from the berths don't fit this
crossing: look at the berths where its trains stood, never at the 1 minute, which is every crossing's (`DELAYED_MS`, `shared/predict.js`).

### When it stops

`status` says why and what to do. Never tune by hand and never loosen a bar.

1. **Find the cause**, on the fault days or older ones, never on a test day. `crossing-improve` holds what earlier crossings taught (its `references/playbook.md`).
2. **Fix it for every crossing like it**, in the shared code, **switched on by name** (`engineFixes`: `src/crossing-definitions.js`), with a test. Launching one crossing never changes another
   (Rich, 23 Dec 2026). Likely at a live crossing too? Tell Rich which, and how you know, measured there; change nothing there without an "agreed" for it.
3. **Run the command again.** Only what the fix touches is redone. If it stopped on the **test** days, those days are spent: `node tools/launch.js fresh-days <id>`, and it waits for 14 new ones.
4. **More than a day on one crossing: take it out of the batch**, tell Rich in one line, launch the others.

## The page's own things (while the command runs)

On `main`'s side, on a branch from `origin/main`. `node scripts/build-crossings.js --defs <the launch branch>/backend/config/crossings` builds the pages before the server has them.

1. **Position, by eye:** its `lat`/`lon` in `scripts/crossing-list.csv` against satellite pictures and OpenStreetMap (Network Rail is sometimes 80-200 m off); correct it, note it in `position_check`, set `hand_checked=yes`.
2. **Map picture:** `node scripts/render-local-maps.mjs <id>`; look at `<id>/local-map.webp`.
3. **Type in plain words:** an entry in `TYPE_WORDS` (`scripts/build-crossings.js`) if no live crossing has its type.
4. **Figures**, if a barrier record can be read (`backend/scripts/crossing-figures.js`, into `scripts/data/crossing-figures.json` under its crossing number); without any it launches with that part of the About fold left out. Read the fold on the built page.
5. **Place names:** the report lists every place its trains start or end at that nobody has named. Propose a name for each: usually the station nearby + Depot / Sidings / Yard / Quarry; a signal = that
   station; an abbreviation you can't expand = the town alone, never a guess. After "go" they go into `config/place-names.json` (`names`, or `kept`); check with `node test/corpus.test.js`.
6. Look at each page at 390 px wide: it has what every live crossing has (Rich, 29 Dec 2026), the big status box with the folding sign, one countdown, the closures list, three folds, two buttons.

## The batch's checks: `release`

`node tools/launch.js release <id> [<id>...]`, from the commit that will be deployed, with the latest `origin/backend-v2` merged in:

- **others**: if shared code changed, every live crossing's page is replayed on a weekday and a Sunday by the live version and this one, and must be **the same to the byte**. Done again only when the server's code or that crossing's own files change.
- **server**: this commit's real server, run for 30 minutes over a recorded half hour with every crossing on. It picks a half hour in which every crossing with a barrier signal has a real closure, so no page passes unchecked.
- **history**: each crossing's run history up to the newest day, ready to copy.

And by hand: `npm test` green, and **the server's room** (next).

### The server's room

Before "go", read the always-on samples: join the last days' `~/capacity/always-*.log` from the server and run
`node .claude/skills/crossing-launch/scripts/capacity-read.js all.log --hours 25`. **PAUSE = stop the release** and tell Rich which limit and both figures (live-crossings ticket 02 holds the options). Limits: the busiest
60 minutes at most **60% of the guaranteed processor share**, free memory never under **250 MB**. A crossing takes roughly 7-17 MB (estimate, 28 Dec 2026): a batch that would land under the floor waits for a bigger server.
The samples have been taken every five minutes since 31 Dec 2026, 22:25 UTC (`.claude/skills/crossing-launch/scripts/capacity-sample.sh`, a line in the server's crontab), so no launch waits for a reading. A day after the release read it again, and add a row to `SCALE.md` item 8.

## The report

`node tools/launch.js report <id> [<id>...]` prints it. Rewrite it in plain words, under 300 words with the tables (`crossing-improve` `references/reporting.md`), one message for the whole batch:

1. The table: closures tested, barrier down right, barrier up right, trains missed, beside live Yapton.
2. By how long before: the seven windows for each crossing.
3. Anything to weigh: each `look` mark with its clock times, checked against the record.
4. Place names: as they show now, as proposed. Pins: a map link each, and how far it moved.
5. What was not done or is not known. Then, alone, the question: "go" for these crossings, server and pages?

## Go: the release

One after the other. A step that fails stops the ones after it.

1. **The branch onto `backend-v2`**: merge, `npm test`, push.
2. **Network Rail, without connecting**: on the server, `/health` `nrod.holdUntil` null and `nrod.lastRefusalAt` over 21 minutes old, no `refused our login` in the journal (a short `--since`). A hold = wait it out.
   **Never open a test connection**, from any machine: during a ban each attempt restarts its 20 minutes.
   A stop of more than 2 minutes in the last hour = wait the hour out (`CLAUDE.md`).
3. **Deploy** (`CLAUDE.md`, "Deploying the backend"): fetch, review, `merge --ff-only`. **Before the restart**, copy each crossing's `server-runs/` to the server and add it to the server's history:
   `node tools/launch/merge-runs.js data/logs/runs <the copied folder> <id> <a backup folder>`, read what it says, then again with `--write`. Then restart.
4. **Verify**: every feed connected once, ~10 s apart; a normal first 5-minute berth count; `/health` ok; `https://api.railcrossing.uk/crossing/<id>/stream` gives a snapshot at once; the `Page record:` line names the crossing. An hour later, `free -m` over 250 MB available.
5. **The pages**: `git fetch`, `node scripts/build-crossings.js`, `node scripts/render-share-images.mjs <id> [<id>...]` (the picture a shared link shows, with real routes from the server just started, and the map with its new dots; look at each `<id>/share.png` and `shared/share-map.png`. The map shows the Sussex coast only: if it says a crossing is not on it, tell Rich), `node scripts/build-crossings.js` again, `--check`, `sh scripts/bump-assets.sh` if `shared/` changed, then **the page check, which must print PASS**:
   `node .claude/skills/crossing-launch/page-check/page-check.mjs <id> [<id>...]`. It runs Google's own test as a phone and a computer, so nobody runs PageSpeed by hand, and holds the status box to one height for every message at every phone width. Then push.
6. **After the push**: `node .claude/skills/crossing-audit/scripts/stale-check.js` on the running page; `curl -s -A OAI-SearchBot https://railcrossing.uk/<id>/` shows the title, the heading and the words of its three folds; `node scripts/indexnow.mjs /<id>/ /`.
   Tell Rich: before first posting the new link on Facebook, put it through https://developers.facebook.com/tools/debug/ (**Debug**, then
   **Scrape Again**) until the picture shows. A post can go out with no title or picture (1 Jan 2027, the homepage), and keeps that card.
7. A new state or new words on a page go into the design system (`CLAUDE.md`).

**A FAIL that looks wrong:** run the same check on a live crossing's page first. If it fails there too, the check is wrong: fix the check and go on. (Polegate waited 24 hours for a second word over a fault in the check itself.)

## Watch

- **The first morning, and the first Sunday:** `node tools/page-record.js --crossing <id> --out <dir> data/logs/<date>.jsonl*` on the server, then `node .claude/skills/crossing-launch/scripts/overnight-check.js <id> --record stream-<date>.jsonl` on the Mac.
- `crossing-audit` on days 1, 7 and 30, from the server's own record, never a recorder on the Mac.
- No refit before the improvement strategy (Rich, 15 Dec 2026). `~/rc-data/launch/<id>/launch.json` keeps the days used and the one look, for `crossing-improve`.

## Rules that hold throughout

1. **Every number comes from this crossing's own logs**, never another's, and says how it was measured, or GUESS.
2. **The definition is written, never typed.** Change an input and run the command again. Public files are generated (`scripts/build-crossings.js`).
3. **Goals, in order:** catch every closure, avoid false warnings, then accurate timing.
4. **The berths are the final word.** No timetable or board time once the signalling has seen a train.
5. **Test days are looked at once.** What they show never tunes the version they judged.
6. **A page change passes the page check before it is pushed** (`PAGESPEED.md`).
7. **When a crossing doesn't fit the command**, make the command fit it, for the next one like it too. Never a one-off by hand.

References: `docs/crossing-definition.md` (every variable), `MEASURING.md` (how each is obtained, what goes wrong), `CLOSURE-SHARING.md` (when the barrier stays down between trains), `SITE-SELECTION.md`, `CANDIDATES.md`,
`SCALE.md`, `PAGESPEED.md`, `docs/berth-first-design.md`. Before landing a change to this skill: `node .claude/skills/crossing-launch/check-commands.js <backend checkout>`.

## How long

Measured on Wallsend, rebuilt from its desk facts on 28 Dec 2026, mostly one heavy job at a time on a Mac shared with two other sessions:

| Part | Time |
|---|---|
| Barrier, routes, data, settings, names, timetables, definition | 17 min |
| Run history | 37 min |
| The 7 fault days | 55 min |
| The 14 test days | 70 min |
| **All of it, nobody needed** | **about 3 hours** |

A stop on the fault days costs about another 1 h 20 min: a changed setting means the run history and the replays again. Not measured: the Mac to itself with
three jobs at once, or a crossing with many more trains (a Polegate day can take 3 times a Wallsend one). The desk facts before come on top.

The release checks take about 35 minutes (the server runs in real time). If shared code changed they also replay the live crossings: 1 h 45 min for three of
them, two jobs at a time.

**Less since 31 Dec 2026:** the replays read the page's six rows instead of 40. Three whole days both ways: the same page and scores, for 34% (Polegate), 39% (Newhaven Town)
and 44% (Wallsend) less processor time. So Wallsend's 3 hours should be about 2 (worked out, not yet run).

The rebuild gave the settings already accepted, value for value, and the same results on the 14 test days: 82% down and 83% up right in all seven windows, 1 train
missed, 1,392 closures.

## What changed on 28 Dec 2026, and why

From the first five launches with barrier data (Polegate, Pevensey, Wallsend, Newhaven Town, Hampden Park):

- **One "go"** instead of a word for the split, the settings, the look, the results, the server and the page. All of those were approved as proposed, every time, at 31 messages from Rich.
- **No improvement round before launch.** At the four accepted crossings it changed none of the 222-231 fitted settings; it added four waits, which the command now measures. Improvement comes after the launch, on live days.
- **21 replayed days instead of ~65.** The 13 "choose" days for two or three versions went with the improvement round. 7 fault days stay: every known-bad build we kept is stopped on them, but for a 13-second
  aiming error that changed nothing a visitor would see. A full week, because one fault showed only on a Wednesday.
- **The same 14 unseen days, and more bars on them** than before: what a visitor would call broken is now held to a bar too.
- **Beside Yapton at its launch** (the old ship gates 2 and 3) is no stop, and since 31 Dec 2026 no longer worked out: all five missed one of them and were accepted. The stop is now the closures right in all seven windows.
- **The server is read all the time** instead of for 25 hours before each release; **PageSpeed by hand** is dropped: the page check runs the same test.

**Old stage numbers**, where another document still uses them: 0 = pick; 1 = desk facts; 2-8 = the command (2 barrier, 3 routes, 4 data, 5 settings, 6 sharing, 7 definition, 8 faults and test); 9 = release and go; 10 = the page's own things; 11 = watch.
