# Which trains share a closure: when the barrier stays down between trains

> **PLACEHOLDER (Rich, 2026-12-11).** The method for this step is being worked out on Portslade's real
> barrier times (Network Rail's EIR reply, 1 Nov - 1 Dec 2026) in a separate session. Once Rich has settled
> it there, that session writes the process here, replacing everything below the line. Until then, this
> file holds what is already decided and how Yapton was done, so a launch before then is not blind.

Read by `SKILL.md` at Stage 6, after the groups, triggers, leads and lags are locked in the logic tool (Stage 5):
each train's own barrier-down and barrier-up come from those, and this step builds on them. Its output is
`backend/config/crossings/<id>.holds.json`, which `tools/write-definition.js` reads (Stage 7).

---

## The question

Two trains cross one after the other. Does the barrier go up between them, or stay down for both? The page
must show one closure or two the way the real barrier behaves. At a signaller-worked crossing (MCB-CCTV) that
is the signaller's choice, so it is measured per crossing, never copied from another.

## Already decided (do not relitigate)

- **Rich decides, from data Claude presents** (Rich, 6 Dec 2026). Not done by code. Present it in Rich's
  format: the problem, what the page shows, the options, why, the result; his order of importance; real
  examples as clock times; what stays unchanged; one pick, then "say 'agreed'".
- **Measured from the crossing's real barrier down/up times** joined with the trains that crossed in each
  closure: the signalling feed's barrier bits where the area has them, or another source of real times
  (Portslade: the EIR file). `backend/tools/logic-data.js` already makes that join for the logic tool.
- **Per crossing.** Portslade's numbers are not Yapton's, and neither is the next crossing's.
- **The answer is settings in the crossing's definition**, read by the engine and refused if missing (never a
  default, never another crossing's). Today they are:
  - `liveBarrier.holdForNextSecs.beforeUp`: while the barrier is down and the shown barrier-up is still ahead,
    a later closure due within this many seconds stays in the closure. Only where the barrier is in the feed.
  - `liveBarrier.holdForNextSecs.overdue`: once the closure has nothing of its own left to wait for, the next
    closure due within this many seconds of now is the one it is held for. Only where the barrier is in the feed.
  - `timing.mergeOppositeMaxGapSecs`: forecast closures of trains from opposite directions merge when the
    barrier would be up no longer than this between them.

  If the method settled here changes these settings, change the definition writer and the loader in the same
  change, and say so here.

## How Yapton was done (6 Dec 2026), until this file is written

1. **History** (every recorded closure except the replay days): for each pair of trains crossing one after
   the other, the gap between the second train's own barrier-down and the first's own barrier-up, and whether
   the barrier stayed down for both. Shares kept by gap, all / opposite / same direction; and per candidate
   hold, per day, the pairs the page would get wrong each way.
2. **Replay sweep** against the real barrier on held-back days, one arm per candidate hold plus a control that
   reproduces the current setting: barrier down and barrier up in Rich's order per band (0-1, 1-2, 2-5,
   5-8 min), paired by closure, with chance intervals.
3. Rich picked beforeUp 60 s and overdue 90 s. The merge gap stayed at Portslade's 20 s, copied, not measured.

The scripts were scratch work on the Mac (`~/rc-data/yapton/t17/hold/`), not in the repo. The written process
must name only commands that are in the repo.

## To be written here (by the session that settles the method)

- The steps, in order, and which are Rich's decision, which are done by code.
- The command(s), in the repo, that produce the data Rich decides from.
- What is measured, what counts as better, and any bar a crossing must meet.
- A crossing with no barrier in the feed (Portslade until now): which settings apply, and where its real
  times come from.
- When it doesn't fit (the history and the replay disagree, no option wins Rich's first measure): what to
  show Rich, and stop.
