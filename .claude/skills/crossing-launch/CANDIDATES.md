# Candidate crossings — assessment log

One row per crossing ever considered, whether or not it proceeded. A rejected candidate gets
re-requested; the second assessment should cost five minutes and reach the same answer, or say
explicitly what changed.

Gates are from `SITE-SELECTION.md`:
**G1** berths covering 25 min on every route in (before 2026-11-19: berth data on the approach) ·
**G2** crossing type · **G3** closure burden ·
**G4** barrier observability.

| Crossing | Road | Area | Assessed | G1 | G2 | G3 (closures/day · peak down-min) | G4 | Verdict | Notes |
|---|---|---|---|---|---|---|---|---|---|
| Portslade | Boundary Road | LA | live since 2026 | ✅ (25-min test 2026-11-19: east ✅ 35 min median; west ❌ 5½ min in LA, needs the Hove/Brighton area, now logged) | MCB-CCTV | ~22/day (single obs — re-measure) | ❌ no S-Class in LA | **Live** | The hard case, not the template. Human observation was the only option; every timing constant traces to n=8–11 barrier taps |
| Yapton | — | BM | live since Dec 2026 | ✅ | MCB-CCTV | not assessed | ✅ `L(YN)` byte 09 bit 7/6/5 | **Live** | The first with barrier data |
| Polegate | High Street | X7 | live since Dec 2026 | ✅ | MCB-OD | not assessed | ✅ `POL` | **Live** | |
| Pevensey, Wallsend, Newhaven Town | Eastbourne Road, Wallsend Road, Drove Road | X7 | Dec 2026 | ✅ | MCB-OD, MCB-OD, MCB-CCTV | not assessed | ✅ `PEV`, `WAL`, `NHT` | **Tested and accepted, waiting for release** (28 Dec 2026) | Branch `claude/pevwal-live` |
| Hampden Park | Brassey Avenue / Mountfield Road | X7 | Dec 2026 | ✅ | MCB-CCTV | not assessed | ✅ `HPK` | **Parked** | Two lines feed one queue: right in all seven windows for only 33% (down) and 43% (up) of closures. Revives with an improvement round that tells the two lines apart |

## How to add a row

1. Run the gates in `SITE-SELECTION.md`, stopping at the first failed gate.
2. Fill G3 from the CIF closure-burden computation — it costs nothing and is the number that
   decides whether anyone benefits.
3. Add the Code readiness result (`SKILL.md`): required code changes, or none.
4. Verdict is one of: **Live**, **Instrumented** (its barrier decoded, clock running), **Parked** (with the
   condition that would revive it), **Rejected** (with the permanent reason).
5. A **Parked** row must name what would change the answer — "if S-Class coverage extends to <area>",
   "if the timetable adds the peak Brighton services" — or it is a Rejected row pretending otherwise.
