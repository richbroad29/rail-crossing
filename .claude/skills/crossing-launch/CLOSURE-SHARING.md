# Which trains share a closure: when the barrier stays down between trains

Read by `SKILL.md` at Stage 6, once a version has its groups, triggers, leads and lags (Stage 5), and again if any of them changes:
each train's planned barrier-down and barrier-up come from those, and this step builds on them. Its output is
`backend/config/crossings/<id>.holds.json`, which `tools/write-definition.js` reads (Stage 7).

---

## The question

Two trains cross one after the other. Does the barrier go up between them, or stay down for both? The page
must show one closure or two the way the real barrier behaves. At a signaller-worked crossing (MCB-CCTV) that
is the signaller's choice, so it is measured per crossing, never copied from another.

## The rule (Rich, 13 Dec 2026)

> **Keep the barrier closed if the first train's planned barrier-up and the next train's planned barrier-down
> are less than x seconds apart.**

x is read straight off the crossing's history: the gap the logic plans between the two events, against whether
the real barrier stayed down. One x per setting (below). No replay.

## Already decided (do not relitigate)

- **The rule below picks** (6 and 13 Dec 2026); at a launch `tools/launch.js` applies it and Rich's "go" covers it (28 Dec 2026). For a live crossing it goes in one proposal, not a
  separate question (Rich, 22 Dec 2026).
- **No replay** for this step (Rich, 13 Dec 2026). The count of pairs is the evidence.
- **Planned = the version's own settings** (Stage 5), never the real times: the page only ever has the
  planned ones, so x is measured on them.
- **Measured from the crossing's real barrier down/up times** joined with the trains that crossed in each
  closure: the signalling feed's barrier bits where the area has them, or another source of real times
  (Portslade: Network Rail's EIR file). `tools/logic-data.js` makes that join for the logic tool (`--closures`
  for a file of real times).
- **Per crossing.** One crossing's x is never copied to another.
- **How x is picked** (Rich, 13 Dec 2026): look at every second from 0 s (0, 1, 2 ...), stopping once x is more
  than 10% worse in total than the best so far; **choose the lowest x whose wrong total is within 5% of the best.**
- **One x per setting**, unless the combination check (step 4) clears the bar. Rich asked whether each type or
  group should have its own x (13 Dec 2026). It is a pair of trains, so every combination was tested: first
  train's type or group with the next train's type or group. Each day was tested with values chosen from the
  other days. Neither crossing's main settings cleared 5%.
- **The answer is settings in the crossing's definition**, read by the engine and refused if missing (never a
  default, never another crossing's). If the method ever changes which settings exist, change the definition
  writer and the loader in the same change, and say so here. (Done 21 Dec 2026: `timing.sameDirectionShare`
  added to the count, the writer, the loader and both engines together.)

## The settings

| Setting | The question | Pairs counted | Where |
|---|---|---|---|
| `timing.mergeOppositeMaxGapSecs` | do two trains going opposite ways share a closure? | opposite-direction pairs | every crossing |
| `liveBarrier.holdForNextSecs.beforeUp` | while the barrier is down, does the next train's closure join this one? | every pair | barrier in the feed |
| `liveBarrier.holdForNextSecs.overdue` | the barrier is still down after this closure's planned barrier-up: is it being held for the next train? | pairs whose barrier was still down 10 s after the first train's planned barrier-up | barrier in the feed |
| `timing.sameDirectionShare` | do two trains going the same way share a closure when their planned closures overlap? `never` or `overlap`, no number | same-direction pairs whose planned closures overlap | every crossing |

## 1. Inputs (code)

All from Stage 5, run from `backend/` on the backend branch:
- **the definition** written from the version's settings: `node tools/write-logic.js <settings.json> <id>.json
  <id>.ctx.json --def config/crossings/<id>.json --holidays <bank-holidays.json> --out <def.json>` (or the
  definition `tools/write-definition.js` wrote);
- **the logic tool's data and ctx files** (`<id>.json`, `<id>.ctx.json`, made by `tools/logic-data.js`): every
  day in them is used;
- **the routes**: `config/crossings/<id>.routes.json`.

## 2. The count (code): one command

    node tools/closure-sharing.js --combinations --examples 3 <def.json> config/crossings/<id>.routes.json <id>.json <id>.ctx.json --json <out.json>

It does, and prints:
1. **The pairs.** Every pair of trains crossing one after the other in the data:
   - **planned barrier-up of the first:** its clear step + its type's or group's lag (to the barrier starting to
     rise);
   - **planned barrier-down of the next:** its group's trigger strike + offset;
   - **gap** = planned down - planned up (negative: they overlap);
   - **kept:** the real barrier stayed down from the first train's crossing to the next's (one real closure);
     otherwise **raised**.

   Left out, and counted on the second line: pairs inside closures of 3 or more trains (the tool's record keeps
   each closure's first and last train), trains with no planned time, and closures flagged long or in a data gap.
   The groups are the tool's own (`src/groups/facts.js`; `tools/check-groups.js` proves the app agrees).
2. **The table:** per setting, the share kept by gap band (under -30 s ... 180 s and over).
3. **The scan:**
   - every second from 0 s, until more than 10% worse in total than the best so far;
   - per x, the pairs a day it calls wrong each way, with the minutes:
     - **called two, barrier stayed down:** gap > x but kept;
     - **called one, barrier went up:** gap <= x but raised;
   - marked rows:
     - **best** = the fewest wrong in total;
     - **CHOSEN** = the lowest within 5% of the best;
     - **today** = the definition's current value, wherever it lies.

   "never" and "only when they overlap" are counted for information.
4. **The combination check** (`--combinations`):
   - **Splits:** one x for all, against a separate x per combination of the two trains, for four splits: type >
     type, group > group, type > group, group > type (first train > next train).
   - **Testing:** every day is tested with values chosen from the other days (up to 30 folds of whole days).
   - **Enough data:** a combination gets its own x only if its choosing days have at least 20, 50 or 100 pairs
     with a gap from -30 to 120 s (all three are run); otherwise it keeps the one x.
   - **Result:** the change in wrong total and its 95% range, from resampled days.
   - **The bar:** a split is **worth showing Rich** only if it has more than 5% fewer wrong at all three
     minimums, with the range below zero. For such a split the script lists its values from all the days.
5. **Examples** (`--examples N`): the latest N pairs per setting where today's x and the chosen x disagree, as
   London clock times.

Yapton (163 days, 41,481 pairs) runs in about 35 s on the Mac; Portslade (30 days) in 2 s.

## 3. Reaching the answer

- **Each setting: the CHOSEN x.** No other choice is made by Claude.
- **Same direction:** `never` or `overlap`, whichever the count calls wrong less often (report line "SAME
  DIRECTION, the setting"). Yapton: never 0.34 wrong a day, overlap 1.81; Portslade: 0.43 and 4.63.
  - `never`: always two closures on predicted times. If the second's barrier-down falls before the first's
    barrier-up, the page starts it there, "Waiting for the train ahead", "or more". They share one only once the
    second's close is confirmed (it has struck its trigger berth) inside the first's closure.
  - **A crossing with no barrier in the feed:** before `never` goes live, replay it (Stage 7). It must miss no
    closure that `overlap` catches; otherwise it stays `overlap`, and tell Rich.
  - If the same-direction x comes out above 0 s, stop and tell Rich: the engine has no setting for it.
- **Combination check:**
  - **No split clears the bar:** one x per setting.
  - **One does:** bring it to Rich as a separate option, with its values. It needs engine work: a table by
    combination instead of one number, in the definition, the writer, the loader and the merge/hold code. It is
    not built without his word.
- **Stop and show Rich the counts, not an answer,** if:
  - fewer than about 100 pairs of a setting have a gap between -30 and 120 s;
  - the pairs left out are more than 10% of all pairs;
  - the kept share never falls under half for a setting, so the signaller always holds within the gaps seen.
    Say so instead.

## 4. Checks before presenting

- Run the count once on the same files and compare: the output must be identical.
- **The example:** pick one from `--examples` and check every clock time against the raw records:
  - **the barrier:** Network Rail's file, or the S-Class barrier log (`~/rc-data/pack/sclass/barrier-<date>.jsonl.gz`,
    `LOWER_START` / `RAISE_START`);
  - **the trains:** the signalling log (`~/rc-data/pack/td-all/td-all-<date>.jsonl.gz`, CA steps for the two
    headcodes in the crossing's area).

  Quote only times that match.
- Name today's value and where it came from (the definition's `_provenance`, or the holds file's `_previous`).

## 5. Presenting the answer (Rich's format)

For a new crossing: items 1 and 6 go in Stage 5's proposal, the rest only if he asks or a stop in section 3 applies.
For a live crossing, all of it.

In this order, short:
1. **One line:** the chosen x for each setting against today's, and the same-direction setting ("never" or
   "overlap") against today's.
2. **How Claude got there, three or four bullets:**
   - N pairs over D days of real barrier times;
   - each pair = the gap the logic plans between the first train's barrier-up and the next train's barrier-down,
     and whether the real barrier stayed down;
   - for each x, every second from 0 s, the pairs called wrong each way;
   - chosen = the lowest x within 5% of the fewest wrong.
3. **A table per crossing:** today / best / chosen across; down, per day:
   - "Page says open while the barrier stays down";
   - "Page says closed while the barrier goes up";
   - "Wrong in total".

   With the barrier in the feed, the page follows the live barrier, so say a wrong call shows as a wrong
   barrier-up time until the barrier moves, not the wrong state. Several settings: one row per setting, columns
   today, its total, best, chosen, its total.
4. **The kept share by gap**, one line for the main setting (where it falls through half).
5. **The combination check:** one line ("each day tested with values chosen from the other days: no split more
   than 5% better"). If one clears the bar: its table, its values, the engine work it needs, as a separate option.
6. **One real pair as clock times** (from step 4), where today's and the chosen x disagree. Give what the page
   does with each, and what the barrier really did.
7. **When it takes effect:** at launch (in the definition `tools/write-definition.js` writes), or for a live
   crossing, a backend deploy on Rich's "push and deploy".
8. **The close:** one pick, then "say 'agreed'", naming what agreed does (step 6 below).

## 6. Writing it (Claude, after Rich's word)

    node tools/closure-sharing.js <the same four files> --write config/crossings/<id>.holds.json --pick opposite=N,same=never|overlap[,beforeUp=N,overdue=N] --decided "Rich, <date> (<anything he added>)"

- It writes `mergeOppositeMaxGapSecs` and `sameDirectionShare`, plus `holdForNextSecs` where the barrier is in the feed.
- It adds a `_provenance`: N pairs, D days, the half-way bands, best, chosen and picked per setting, Rich's word.
- A file it replaces is kept as `_previous`.
- Then check the definition writes and loads with it (Stage 7), run `npm test`, and commit on the backend
  branch.
- Tell the Yapton session (its `HANDOVER.md` section 1) when Yapton's change.

## A crossing with no barrier in the feed (Portslade)

Only `mergeOppositeMaxGapSecs` and `sameDirectionShare` apply; `holdForNextSecs` is not written. The real
times come from a file: Network Rail's reply to an EIR request, or an observer log, joined by
`logic-data.js --closures`.

## History

- **Yapton:**
  - **6 Dec 2026**, before this method: Rich picked beforeUp 60 s and overdue 90 s from a history count plus a
    replay sweep. `mergeOppositeMaxGapSecs` 20 s was copied from Portslade, not measured.
  - **13 Dec 2026**, this method: 163 days, 41,481 pairs. Rich agreed: opposite 0 s (best 3 s), beforeUp 0 s
    (best 3 s), overdue 114 s (best 125 s).
  - **Combination check:** opposite and beforeUp at best -4% (inside 5%). overdue by type pair -9 to -12% at
    every minimum (about 1 fewer wrong call a week), shown to Rich as an option, not built.
  - `config/crossings/yapton.holds.json` on `claude/yapton-bf`.
- **Portslade:**
  - **12 Dec 2026**, before this method: gaps from real crossing times; a 40 s page replay did worse than 20 s.
  - **13 Dec 2026**, this method: on Rich's groups, 30 days, 5,402 pairs. Opposite: chosen 11 s, best 23 s,
    today 20 s (live, older rules).
  - **Combination check:** best -3 to -5%, not clear of chance. An earlier single 10-day test showed -10%: luck
    of the days held back. Hence every day is now tested.
  - `config/crossings/portslade.holds.json`: applies when Portslade switches to its groups; the live page keeps
    20 s until then.
