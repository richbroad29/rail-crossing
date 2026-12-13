# Which trains share a closure: when the barrier stays down between trains

Read by `SKILL.md` at Stage 6, after the groups, triggers, leads and lags are locked in the logic tool (Stage 5):
each train's planned barrier-down and barrier-up come from those, and this step builds on them. Its output is
`backend/config/crossings/<id>.holds.json`, which `tools/write-definition.js` reads (Stage 7).

---

## The question

Two trains cross one after the other. Does the barrier go up between them, or stay down for both? The page
must show one closure or two the way the real barrier behaves. At a signaller-worked crossing (MCB-CCTV) that
is the signaller's choice, so it is measured per crossing, never copied from another.

## The answer is one rule (Rich, 13 Dec 2026)

> **Keep the barrier closed if the first train's planned barrier-up and the next train's planned barrier-down
> are less than x seconds apart.**

x is read straight off the crossing's history: the gap the logic plans between the two events, against whether
the real barrier stayed down. **No replay** (Rich, 13 Dec 2026: the Portslade and Yapton replay sweeps are not
part of this step). One x for trains in opposite directions, one for trains in the same direction.

## Already decided (do not relitigate)

- **Rich decides, from data Claude presents** (Rich, 6 Dec 2026). Code counts; Rich picks x.
- **Measured from the crossing's real barrier down/up times** joined with the trains that crossed in each
  closure: the signalling feed's barrier bits where the area has them, or another source of real times
  (Portslade: Network Rail's EIR file, 1 Nov - 1 Dec 2026). `backend/tools/logic-data.js` already makes that
  join for the logic tool (`--closures` for a file of real times).
- **Per crossing.** Portslade's x is not Yapton's, and neither is the next crossing's.
- **Planned = the logic as locked in the tool** (Stage 5), never the real times: the page only ever has the
  planned ones, so x must be measured on them.
- **The answer is settings in the crossing's definition**, read by the engine and refused if missing (never a
  default, never another crossing's). If the method ever changes which settings exist, change the definition
  writer and the loader in the same change, and say so here.

## The steps

1. **Pairs (code).** For every pair of trains crossing one after the other in the logic tool's data (every
   day in it), with the logic as locked in the tool:
   - **planned barrier-up of the first train**: its barrier-up rule (its group's berth strike + lag, to the
     barrier starting to rise);
   - **planned barrier-down of the next train**: its barrier-down rule (its group's trigger strike + offset);
   - **gap** = planned down - planned up, in seconds (negative: the two closures overlap);
   - **kept** = the real barrier stayed down from the first train's crossing to the next train's (one real
     closure); otherwise **raised**.
   Split the pairs into **opposite** and **same** direction.
2. **The table (code).** For each kind of pair, the share kept by gap: below -30, -30-0, 0-15, 15-30, 30-45,
   45-60, 60-90, 90-120, 120 s and over, with the number of pairs in each band.
3. **x (code), every second (Rich, 13 Dec 2026).** Start at 0 s and look at every second (0, 1, 2 ...), stopping
   once x is more than 10% worse in total than the best so far. For each x count, per day, the pairs the rule gets
   wrong each way, with the minutes each way:
   - **called two, barrier stayed down**: gap > x but kept. Without the barrier in the feed, the page says open
     while the barrier is down.
   - **called one, barrier went up**: gap <= x but raised.
   The **best** x has the fewest wrong pairs in total. **Choose the lowest x whose total is within 5% of the best.**
   The output also counts today's setting wherever it lies, and "never" and "only when they overlap" for
   information.
   For the same direction the engine has no setting: it merges only when the planned closures overlap (0 s here),
   and the count leaves out its queue hold, so it overstates merges there. Report the same-direction count; change
   nothing unless the chosen x comes out above 0 s.
4. **Where the barrier is in the feed (Yapton):** the same pairs also give the two holds.
   - `holdForNextSecs.beforeUp` is the same question asked while the barrier is down: x over every pair, both
     kinds together.
   - `holdForNextSecs.overdue`: the same count over only the pairs whose barrier was still down 10 s after the
     first train's planned barrier-up (the signaller is already holding it): x where the kept share crosses half.
5. **Present to Rich** (his format; check every clock time against the records before sending):
   - **One line first:** the chosen x for each setting, against today's.
   - **How Claude got there, briefly:**
     - the data: N pairs over D days of real barrier times;
     - what each pair measures: the gap the logic plans between the first train's barrier-up and the next
       train's barrier-down, and whether the barrier really stayed down;
     - the table from step 2;
     - the wrong pairs a day each way, and in total, at today's x, the best x and the chosen x.
   - **One real pair as clock times**, where today's x and the proposed x disagree.
   - **The close:** one pick, then "say 'agreed'".
6. **Write it (Claude, after Rich's word).** Write `config/crossings/<id>.holds.json`:
   - `mergeOppositeMaxGapSecs` = the opposite-direction x;
   - `holdForNextSecs` beforeUp / overdue where the barrier is in the feed;
   - a `_provenance` line: the data window, N pairs, the table's half-way points, x for each kind, Rich's
     word and the date.
   The same-direction rule today is "only when they overlap" in the engine (no setting). If a crossing's
   same-direction x comes out above 0, stop and tell Rich: the engine has no setting for it yet.

**Command (steps 1-4, then step 6):**

    node tools/closure-sharing.js <definition.json> <id>.routes.json <id>.json <id>.ctx.json [--from DATE] [--to DATE] [--json FILE]
    node tools/closure-sharing.js ... --write config/crossings/<id>.holds.json --pick opposite=N[,beforeUp=N,overdue=N] --decided "Rich, <date>"

The definition is the one written from Rich's locked settings (`tools/write-logic.js` or `tools/write-definition.js`);
the data and ctx files are the logic tool's. Built 13 Dec 2026 on `claude/pld-guard` ab5953c, to land on
`claude/yapton-bf`.

## A crossing with no barrier in the feed (Portslade)

Only `mergeOppositeMaxGapSecs` and the same-direction rule apply; `holdForNextSecs` is not written. The real
times come from a file: Network Rail's reply to an EIR request, or an observer log, joined by
`logic-data.js --closures`.

## When it doesn't fit

- **Too few pairs:** fewer than about 100 pairs of a kind with a gap between -30 and 120 s. Show Rich the counts
  and stop.
- **No clear half-way point:** the kept share never crosses half for a kind (the signaller always, or never,
  holds it). Say so: the rule for that kind is "always" (within the bands seen) or "only when they overlap".
- **The two directions disagree clearly:** the next train's direction gives clearly different x (Portslade,
  measured on real times: about 50 s when the next train is eastbound, about 28 s when it is westbound). Show
  Rich, as information only: the setting is one number today.

## History

- **Yapton (6 Dec 2026)**, before this method: Rich picked beforeUp 60 s and overdue 90 s from a history count
  plus a replay sweep (scratch, `~/rc-data/yapton/t17/hold/`). `mergeOppositeMaxGapSecs` 20 s was copied from
  Portslade, NOT measured. Re-measure all three with the steps above.
- **Portslade (12 Dec 2026)**, before this method: measured on real times, not planned ones. Gaps between the
  trains' real crossings, each shifted by the single-train median barrier-down and barrier-up. On those, the
  kept share crossed half at 30-45 s for opposite directions. The barrier went up between 97% of same-direction
  pairs. A page replay of 40 s did worse than 20 s, and Rich kept 20 s. Kit: `~/rc-data/eir-portslade/between/`.
  Re-measure with the steps above (planned times).
