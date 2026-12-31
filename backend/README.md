# Rail Crossing Backend v2

Server-side prediction engine for level crossing barrier timing. Replaces the
Cloudflare Worker with a richer multi-source architecture. Deployed on the
Oracle Cloud VPS under systemd (`rail-crossing.service`) behind Caddy.

## Data sources

| Source | What it provides | Coverage |
|--------|-----------------|----------|
| **LDBSVWS** (Staff Version, via RDM REST) | Real-time departure board data including non-stopping trains and ECS | Passenger + ECS |
| **CIF Schedule** (NROD, daily) | Timetabled paths including freight and test trains | All scheduled trains |
| **CORPUS** (NROD) | TIPLOC → display-name map for resolving CIF origin/destination | Reference data |
| **TD** (STOMP, area LA) | Real-time berth-step sightings | Every physical movement |

TD is **partially joined** into predictions: each sighting drives the late-minute
lock for Q-freight (`tdSeen`/`tdSeenAt`) and the clear-step-anchored OPEN. Full
per-berth confidence-tier narrowing (`tdBerth`) is still pending.

## Quick start

```bash
cd backend
npm install
cp .env.example .env   # then fill in the values below

npm start
```

See `.env.example` for the full list. At minimum set `RDM_API_KEY` (LDBSVWS) and
`NR_FEED_USER`/`NR_FEED_PASS` (the single NROD login for CIF + CORPUS + TD).

## API endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Health check (uptime, memory, crossing count) |
| `GET /crossings` | Summary of all crossings and their current state |
| `GET /crossing/:id` | Full state for a crossing (closures, trains, timing) |
| `GET /crossing/:id/closures` | Upcoming closure periods with train details |
| `GET /crossing/:id/live` | B1 live train positions in area LA (feeds the observer app) |

## Deployment on VPS

The service runs under **systemd**. Canonical deploy sequence (run on the VPS
once `backend-v2` is pushed to origin — pushing does NOT make changes live):

```bash
cd ~/rail-crossing
git rev-parse HEAD                          # note this — rollback point
git fetch
git log HEAD..origin/backend-v2 --oneline   # review incoming commits
git merge --ff-only origin/backend-v2       # fast-forward only, never reset --hard
sudo systemctl restart rail-crossing        # ~90s reparse on boot
sudo systemctl status rail-crossing --no-pager
```

Rollback: `git reset --hard <HEAD-from-step-1> && sudo systemctl restart rail-crossing`.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `RDM_API_KEY` | Yes (or `NR_TOKEN_SV`) | LDBSVWS consumer key (RDM REST) |
| `NR_TOKEN_SV` | Alternative | LDBSVWS SOAP token (fallback if no `RDM_API_KEY`) |
| `NR_FEED_USER` | Yes | NROD login — CIF SCHEDULE + CORPUS + TD STOMP |
| `NR_FEED_PASS` | Yes | NROD password |
| `PORT` | No | API port (default: 3000) |
| `SCHEDULE_FILE` | No | Override CIF schedule file path (else auto-downloaded) |

## Adding a new crossing

Each crossing is one definition file, `config/crossings/<id>.json`; the file name is the crossing id
(`src/crossing-definitions.js` loads them all). Copy `portslade.json` as the worked example — its
`_comment_*` keys record where every number came from. The full list of variables, what each means and
which the code reads today is `docs/crossing-definition.md` on `main`.

The `presentation` block is read only by `scripts/build-crossings.js` on `main`, which generates the
crossing's public page, home-screen app file, website settings, home-page entry and sitemap from it.

## Logs

Daily JSONL log files are written to `data/logs/` (gitignored). Each line records:
- LDB poll results (trains seen, times, delays)
- State transitions (OPEN → CLOSING_SOON → CLOSED → OPEN)
- Schedule loads
- TD berth-step sightings with timestamps (raw feed in `data/logs/td/` for area LA; any other crossing area in `data/logs/td/<AREA>/` — see `src/td-paths.js`)

These logs are the ground truth for calibrating timing parameters.

Every log is kept **45 days** (`src/retention.js`, one policy for all of them) and older ones are
deleted; copy anything wanted for longer to the Mac first (`~/rc-data/archive`). Days before today are
gzipped: the daily app log, TRUST, VSTP, national C-Class and S-Class the next morning, the TD berth logs
after 7 days. The two national signalling logs (`td-all/`, `sclass/survey-*`) are gathered and written once a
second (`src/log-gather.js`).

Darwin (`data/logs/darwin/`, `src/darwin-logger.js`, its own service `rail-darwin-log`): every forecast and actual
time for every train at every station, nationally, from the Rail Data Marketplace push feed — log only, so what any
station's board showed can be rebuilt. One Brotli file per UTC hour, compressed as written (~95 MB a day); read them with
`node tools/darwin-cat.js <files>`. Kept 45 days; pauses below 8 GB free disk. Credentials in `.env`
(`DARWIN_KAFKA_USER`, `_PASS`, `_GROUP`); service file `deploy/rail-darwin-log.service`. Read them with `zcat -f` / `zgrep`, and glob `*.jsonl*` so both forms match.

The server's system journal (`journalctl`: crashes, error output, restarts) follows the same 45 days,
with a 2 GB ceiling. It is a server setting, not code — `/etc/systemd/journald.conf.d/retention.conf`:

```
[Journal]
MaxRetentionSec=45day
SystemMaxUse=2G
```

then `sudo systemctl restart systemd-journald`. If the number in `src/retention.js` changes, change it here too.
