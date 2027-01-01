# Rail Crossing — Claude Code instructions

This is **Rich's** project. Rich is tech-competent but not a developer. Read this file completely at the start of every session.

## What this project is

A web app that predicts when UK level crossing barriers will be closed, using real-time and scheduled train data. Currently focused on the **Boundary Road** crossing in Portslade, Brighton and Hove (ceremonial county East Sussex; not West Sussex) (an MCB-CCTV crossing on the West Coastway line). Architecture is designed to scale to additional crossings.

Live at: https://railcrossing.uk/

Goals, in order of priority:
1. Catch every closure (including freight)
2. Avoid false alarms
3. Accurate timing

## Repository layout (current `main`)

```
index.html                       Homepage: the crossing finder (GENERATED, see below)
manifest.webmanifest             Homepage app file (generated)
portslade/index.html             The actual app (Boundary Road) (GENERATED from the template)
portslade/local-map.webp/.json   Its About-block street map (scripts/render-local-maps.mjs); local-map-420/-610.webp = its smaller copies
portslade/share.png              The picture a shared link to it shows; shared/share-map.png = every other page's (scripts/render-share-images.mjs)
shared/predict.js                PREDICTION CORE — shared by BOTH apps (see below)
shared/closure-card.js           Closure card markup — shared by BOTH apps (see below)
shared/closure-card.css          Styles for the above; loaded by both apps
shared/list-motion.js            How the closures list moves: merges, splits, swaps, a closure ending (see "The closures list moves")
shared/crossing.js               Public app: presentation over the core
shared/stream.js                 Server push, the page's side: holds what GET /crossing/<id>/stream sent (backend push.js); crossings with push: true
shared/crossings.json            Per-crossing config (timing params, IDs, feedback URL)
shared/crossing.css              Styles
shared/apps-script-feedback.gs   Copy of the Google Apps Script behind the feedback Sheet
shared/theme.css                 EVERY colour the public pages use (and the font) — change the look here only
shared/fonts/                    Schibsted Grotesk, self-hosted (SIL OFL)
shared/icon.svg                  The mark (2026-11 rebrand "U2"): favicon + header logo; the PNGs are made from it
shared/icon-*.png, /favicon.ico  Made by scripts/render-icons.mjs from shared/icon.svg — never edit by hand
shared/track.js                  Usage counts (GoatCounter events); event names in docs/analytics.md
shared/finder.js                 FINDING CORE — search / nearest / recents / request links, shared by menu + homepage
shared/menu.js, menu.css         The burger menu on crossing pages
shared/home.js, home.css         The homepage: search, Nearby, map (MapLibre, loaded after the text)
shared/map-style.js              The calm base map: homepage map + scripts/render-local-maps.mjs
redirect-map.html                /map/ → the homepage map (noindex; the live train map came off the site 17 Dec 2026)
map/                             The live train map's code, kept but left out of the site by _config.yml
shared/directory.json            The crossing directory: every GB road crossing (generated)
scripts/crossing-list.csv        MASTER crossing list (Network Rail + road/town/county); edited, never regenerated
scripts/build-crossings.js       Generates every page/file marked generated, from definitions + the list
scripts/templates/               crossing-page.html, home-page.html
scripts/render-local-maps.mjs    Makes each live crossing's local map picture (Mac + Chrome)
scripts/local-map-sizes.mjs      Makes each picture's 420 and 610 wide copies (render-local-maps runs it; the pages offer all three)
scripts/render-share-images.mjs  Makes the pictures shared links show (Mac + Chrome)
scripts/render-icons.mjs         Makes the icon PNGs and favicon.ico from shared/icon.svg (Mac + Chrome)
scripts/finder-test.js           Tests for shared/finder.js against the search rules
README.md                        Almost empty
portslade/observe/               Barrier-observation PWA — field data-collection tool (separate app, /portslade/observe/)
```

### `shared/predict.js` — read this before touching either front-end

Anything the two apps must **agree** on lives here: the closure mapping and confidence
tiers, the `OPEN`/`CLOSING_SOON`/`CLOSED` derivation (`PREDICT.derive`), the formatters, the
position maths (`PREDICT.proximity` / `PREDICT.eta`), live-train enrichment, and the feedback
payload shape. Both apps load it as a plain `<script>`; there is no build step.

It carries **no crossing data**. The berth chain (berths, gaps, ttc/tac medians) is the
crossing's `chain` in `shared/crossings.json`; each app calls `PREDICT.setChain(CFG.chain)` once
its config has loaded (2026-11-06, multi-crossing item 6). Anything that draws from the chain
must cope with it not having arrived yet — the observer's trigger markers were silently lost for
a whole session when an early draw threw inside the trigger fetch.

Anything about how one app **looks** does not live here. Each app keeps its own thin label
formatter over the shared position maths — "Approaching (~3 min)" for a passer-by,
"Approaching (3m20s)" for someone at the crossing with a stopwatch.

**Do not add a second implementation of any of it.** The observer previously carried its own
copy of the berth chain and no prediction at all, which is exactly how the two apps came to
be able to disagree about the same crossing at the same moment.

### `shared/closure-card.js` — the one exception to "presentation lives in each app"

The closure card (the time/pill header plus a row per train) is rendered by **both** apps from
this one string builder. It is the exception because the observer's whole claim is *this is what
the public app is showing* — a second copy of the markup would let the two describe the same
closure differently, which is the failure `predict.js` exists to prevent. `renderClosures()` in
`crossing.js` now owns only which periods to show and the Show More control. The styles live in
`shared/closure-card.css` (split out of `crossing.css`, which redefines `body`/`.wrap`/`.section`
and would restyle the observer wholesale if loaded there).

### Held countdowns — `closePending` / `holdingOpen` (register #14)

A countdown to a physical trigger that has **not fired** is a lower bound, not a prediction. When
a projected berth strike expires (the train is stopped, not slow), the backend serves the class's
own lag from its own trigger — close `now + offsetSecs`, open `now + openLagSecs` — and flags it.
The client renders the bound as a minimum ("Closing in 59s or more") rather than counting down, and the reason alone
once even the bound has passed. **Since 2026-12-20 (live-crossings tickets 06 + 11, Rich approved)** a held close is
CLOSING SOON when its minimum is within 90 s, like any close (Network Rail's barrier record: imminent in 81.5% of held
seconds), and a line of the status box says why ("Waiting for the train ahead" for `queued`, otherwise "Train slower than
expected"). The page names a state once, in the heading; the lines and
rows never repeat it (`.claude/skills/crossing-audit/scripts/say-once-test.js`).

`holdingOpen` additionally means **the period is still current past its `end`** — the closure ends
when the train performs its clear step, not when a clock runs out. Three places must honour that
or the app reports the crossing clear with a train on it: `_deriveState`, the `getApiState`
filter, and `PREDICT.derive`. The client stops trusting the flag once the payload is >90 s old,
so a device that has lost the backend can't sit on BARRIERS CLOSED.

**Which rule raised a held close, and for how long (live 2026-09-27, `740d4fc`).** A held period
carries `closePendingReason` and `closePendingSince` **only while held** (an ordinary closure is
byte-identical on the wire). The reason is a `+`-joined **set**, not a precedence — `unstruck` (the
anchor projection expired), `queued` (a train ahead has not vacated, #20), `upstream` (the #14 final
guard), or e.g. `queued+unstruck`. A set because the rules overlap, and reporting only the winner
could not answer the question they exist for: how much held time a given rule's threshold would
actually remove, when another rule is holding the same train anyway.

Those two fields are **served, not stored**. The durable record is `logger.logHeld`, two lines per
episode in `backend/data/logs/<date>.jsonl` (`cat: "held"`) — `start` with the opening rule, `end`
with every rule that held it, `durationSecs`, and `how`: `released` (the train moved) vs `gone` (it
left the merged list at the 3-min sighting grace). **Transitions, never ticks** — a hold recomputes
at 1 Hz and `logger.log` appends synchronously. A `start` with no `end` is a hold that was still up
when the process stopped, and is meant to read that way. Closure periods are not logged anywhere
else, and a held close *suppresses* CLOSING_SOON, so before this a hold's main trace in the state
log was a transition that never happened.

**A train ahead only queues the countdown within `queueMaxAhead` berths (2026-10, `c2eb4b3`).**
`td.<dir>.queueMaxAhead` (2 at Portslade) limits `queuedBound` — the countdown's queued hold — to a
train at most that many berths ahead, the crossing berth counting one past the last chain berth.
Set from the backtest's §6a: the furthest distance that still carries a real delay. **The BARRIERS
DOWN gate in `_confirmedCloseTime` keeps the unlimited test on purpose** — the limit changes what
the countdown says, never when the app asserts the barrier is down. Absent = unlimited (old
behaviour); 0 = never queued. For a new crossing: run the backtest, read N off §6a.

The **frontend has no build step** — edit files, push to `main`, GitHub Pages deploys within ~1 minute.

### The state words (Rich, 2026-12-28)

**Barriers open / Closing soon / Barriers closed**, at every crossing, from one place: `PREDICT.stateLabel` in
`shared/predict.js`, which both apps use. Until then they were CROSSING CLEAR and BARRIERS DOWN. This file, the backend's
comments and tests, and older notes still say "BARRIERS DOWN" for the CLOSED state: the same thing. Older rows in the
feedback Sheet and saved replays carry the old words, so `detect.py` and `regress.py` read both.
- **Three lines, and the page's one countdown (Rich, 28-29 Dec 2026):** the state; when it changes; how long that lasts.
  Open and closing soon: "Closing in 5m 14s" / "Closed for 1m 40s". Closed: "Opening in 1m 36s" / "Open for 11 mins". Every
  other case is in `statusLines()` in `shared/crossing.js`. The first closure row has its
  pill all the same: without it the row looked like a fault. Row pills are whole minutes, "In 2 mins", "In 1 min",
  then "Under 1 min", never seconds (Rich, 30 Dec 2026 and 1 Jan 2027).
- "Barriers closed" is the longest heading: the type size in `shared/crossing.css` (`.status-title`) is set from its width, so
  it fills the box on one line at every width. Change that sum for a longer heading.
- Questions people search for keep "down" ("How much does … go down?").

### The crossing page (Rich, 2026-12-29)

The same page for every live crossing, from `scripts/templates/crossing-page.html` and `shared/`: the status box with its
sign, "Upcoming closures", three folds (About, Nearby stations and crossings, How it works), two buttons, the footer. A new
crossing gets it by being built; `page-check.mjs` (crossing-launch) fails a live page without it. Coming-soon pages have
their own template and change to this one when they go live.
- **The sign** (`SIGN`, `drawSign`, `setSign` in `shared/crossing.js`): a bar while closed, an arrow while open, "!" while
  closing soon, one shape that folds from each to the next in 450 ms ("Fold"). No data = a plain disc, never a symbol.
  It moves only from a state already drawn, and is put in place at once when the page is out of sight, because browsers hold
  animation frames back there: `node .claude/skills/crossing-audit/scripts/sign-test.js`.
- **The status box is one height for every message**, 320 to 430px wide. A new or longer line: run `page-check.mjs`.
- **Inside a fold, plain text under sub-headings:** nothing is folded twice. The street map is fetched when its fold opens.

### The picture a shared link shows (Rich, 2027-01-01)

A live crossing's page shows that page on a phone beside its name (`<id>/share.png`); every other page shows the homepage map with
crossings open and closed (`shared/share-map.png`). 1200 x 630, made by `node scripts/render-share-images.mjs`, put in the pages by
`shareTags()` in `build-crossings.js`.
- **Examples, never live:** Facebook and WhatsApp keep their copy for days or weeks, so a real reading would be wrong when seen.
- **Make them again, then rebuild,** when the crossing page's look changes or a crossing goes live (the map gains its dot).
- **The map's view is fixed** (`VIEW` in the script): the Sussex coast, words in the sea, as Rich approved it. Fitted to every live
  crossing, one in London shrank Sussex to a heap with France beside it. The script names a live crossing outside the view:
  tell Rich, moving it is their choice.

### When the train data stops arriving (2026-12-27)

`shared/crossing.js` describes the last data for `STALE_MS` (90 s), then says "No live data" and asks again at once. Before
this, a page whose requests hung, or a phone waking up, ran its old closures out and said "Crossing clear". One lost poll
changes nothing on the page. A request gets 8 s; an answer that lands after a newer one (poll or stream) is dropped. A
stream refused with an error (502 while the server restarts) is opened again 20-40 s later: EventSource gives up on those
for good. Checked by `node .claude/skills/crossing-audit/scripts/stale-data-test.js`.

**An answer with no trains in it is a quiet spell, not a fault (2026-12-28).** The backend sends `unavailable` when it cannot
predict, never an empty list, so the page adds nothing: the heading and the list already say it. Until then it put a red
"No live data" box under "Barriers open". The red box (`#errorBox`) is now only for a fault in drawing the page.

### The design system: read it before any design, copy or frontend change (2026-11-25)

The public site's whole look and voice is written up as a design system, **railcrossing.uk Seaside**:
https://claude.ai/artifact/NDtanDKUv2Vy5yUMc1jka5 (a claude.ai Design System artifact in Rich's account, private to
him). Before designing, mocking up or building anything a visitor sees (a page, a component, a state, a line of
copy), read its `project/README.md` with the Artifact tool (`action: "read"`, `path: "project/README.md"`), then the
sections that apply:
- `writing.md`: voice, the exact status words, time and distance formats, the safety line.
- `barrier-states.md`: what each state shows in each place; red, amber and green belong to the barrier alone.
- `decisions.md`: Rich's settled design calls, dated. Don't reopen one without a new reason.
- `components/<Name>/README.md`: the component you are touching. They are this repo's own classes, so build from
  them before inventing new ones. Mock-ups use its tokens and Schibsted Grotesk.

**Keep it current.** It describes `main` as of the palette change (2026-11-25). When a change to the look, a
component, the copy rules or a decision of Rich's ships, update the design system in the same piece of work (the token or component it changes,
plus a dated line in `decisions.md`) and say so in the report to Rich. `shared/theme.css` stays the source of truth
for values: if the two disagree, theme.css wins and the design system is corrected. Its source files are on Rich's
Mac in `~/rc-data/design-system/`. `build-tokens.py` regenerates `tokens.json` from theme.css, and
`build-components.py` regenerates the previews from markup captured by `~/rc-data/brand-harness/capture.mjs`. A
session without that folder reads the artifact's files back with the Artifact tool, edits them, and republishes only
the changed ones (the index last, per the type's own instructions).

### The design skills (emilkowalski/skills, installed 2026-12-27)

Seventeen interface skills by Emil Kowalski, in `.claude/skills/` (MIT; the exact version is in `skills-lock.json`). The
ones that suit this site: `emil-design-eng` and `improve-animations` (movement), `fix-layout-shift`, `mobile-native`,
`break-ui` (worst-case data), `prototype`. `animate-expo`, `write-swift`, `ask-sonner` and `pick-ui-library` are for other
kinds of project. **Where a skill and the design system disagree, the design system wins**: the countdown slide keeps its
own curve, for example. Update the skills with `npx skills update --project`, then read the diff.

**The press (Rich, 2026-12-27):** buttons and list rows shrink 3% (`scale(.97)`) as well as changing colour. It is one rule
in `shared/menu.css`: a `<button>` gets it by itself; a new link drawn as a button or a row has to be named there. Its
`::after` keeps the full size pressable, because a click on the very edge of a shrunken button is otherwise lost. The
Nearby cards change colour only: shrinking one makes their swipeable strip jump 4px sideways.

Movement on the public pages (2026-12-27): only an answer to a tap, the barrier itself, or the rows of the closures list
(below) moves. Things that open also
close (menu, pop-ups, the map's card), as CSS transitions on the `hidden` attribute (`transition-behavior:allow-discrete`,
with the old look for browsers without it), so they can be interrupted. The curves are `--rc-ease-out` and
`--rc-ease-drawer` in theme.css. The sign folds only from a state already drawn (`bw-moves`), and the refresh icon turns
only for a tap, never for the page's own 10 s poll. Everything has a `prefers-reduced-motion` form that fades instead.

### The closures list moves (Rich, 2027-01-01)

When closures merge, split, swap or end, every train slides from where it was to where it is, over 1.25 s, and everything below
the list goes with it ("It should all move together and seamlessly"). `shared/list-motion.js` does it; `drawList()` in
`shared/crossing.js` is the only thing that writes `#closureList`.
- **Words and figures never move.** They are written in place, in the same rows, every second, also in the middle of a movement.
- **One sheet:** transforms only, one length, one curve, one start time, the page below included. Never animate a height: it
  drifts from the transforms.
- **A row keeps its height when its words change.** The pill's column has a fixed width, and the first line is never lower than
  a pill. A wider pill than "Under 1 min" brings the jumping back.
- **Which train is which** is read from the rows' `data-t` (headcode), `data-r` (route) and `data-at` (minutes): a timetable row
  has no headcode, so it is paired with its train by route and time, within 10 minutes.
- **At once, not moved:** the answer to Show more, a page out of sight, data going and coming back.
- Check it, after building: `node .claude/skills/crossing-audit/scripts/list-motion-test.js` (real browser, ~12 s).

### The look lives in `shared/theme.css` (2026-11 rebrand, "Seaside")

Every colour on the public pages is a `--rc-*` name in `shared/theme.css`; the stylesheets refer to the names
and never to a colour. The file has **two layers** (2026-11-25, Rich): a **palette** of 29 solid colours in six
families (`--sand-*`, `--slate-*`, `--sea-*`, `--red-*`, `--amber-*`, `--green-*`, plus `--white`,
`--cyan-600`, `--map-ground`), each defined once, and the **jobs**, the `--rc-*` names, each pointing at a palette
colour (`--rc-accent:var(--sea-700)`). Stylesheets and code use only the job names. A new job reuses a palette
colour; a new palette colour needs a reason no existing one will do. See-through values stay written out as
`rgba()` with a comment naming the palette colour they thin (no `color-mix()`, for older iPhones). Anything that
reads theme.css as text must follow `var()` to the value, as `build-crossings.js` and `render-local-maps.mjs` do.
Code picks a CLASS, never a colour: `crossing.js` sets `st-*` on the status box
and `bw-*` on `#barrierWrap`; `home.js` reads the map pins and map style with
`tok()`; `build-crossings.js` and `render-local-maps.mjs` read theirs from the file too. `closure-card.css`
keeps the observer's own dark colours as fallbacks (the observer does not load theme.css). The public page
shows closures as ROWS (`CLOSURE_CARD.rowHtml`, `listHtml(…, { layout: 'rows' })`); the observer keeps the
cards. Status words (BARRIERS CLOSED …) are sentence-cased by CSS only: the DOM
text the audit tools read is unchanged. Schibsted Grotesk's tabular figures widen `:` and `.`, so times and
distances are not set tabular.

### Run `sh scripts/bump-assets.sh` before pushing a frontend change

Every asset tag in `index.html` and `portslade/index.html` carries a `?v=` token; the script
re-stamps them. **Run it whenever you change `shared/*.js`, and commit the result with the change.**

**Stylesheets are not linked from the generated pages (2026-12-20, PageSpeed):** `build-crossings.js` writes
`shared/*.css` INTO every page it generates, squeezed, so a change to `shared/*.css` reaches the pages only through
`node scripts/build-crossings.js` (`--check` fails until it is run). The templates still name them with ordinary
`<link rel="stylesheet">` lines; the build swaps each for the file's text. Pages it does not generate (the observer,
`map/`) still link theirs. The scripts carry `defer`, so an inline call into them waits for `DOMContentLoaded`. The
build also drops the templates' `<!-- notes -->` from the pages: write them freely in the templates.

GitHub Pages sends `cache-control: max-age=600` on everything and offers no way to override it,
so without the token a browser can hold the OLD `crossing.js` for ten minutes while fetching the
NEW `index.html`. Those two are not interchangeable: on 2026-08-10 that pairing threw on a removed
element id and aborted `updateStatus()` halfway, leaving the banner counting down while the
barrier and the cards sat frozen at their markup defaults. The page looks alive, so it does not
get reported — it was only caught because Rich happened to look at desktop and mobile side by
side. The token makes the pairing impossible: old HTML asks for the old URL, new HTML for the new.

The observer PWA is deliberately **not** stamped — its service worker already fetches code with
`cache: 'reload'` and matches its precached shell on the exact URL, so a token would miss that
cache and break the offline launch it exists for.

### Finding crossings — the directory, the menu and the homepage (live 2026-11-12)

Built from the burger-menu wayfinder map (`.scratch/burger-menu/`, local only; decisions in its
`map.md`). Words in `GLOSSARY.md` (Crossing number, Crossing directory, Coming-soon crossing).

- **The master crossing list** `scripts/crossing-list.csv` is every GB road crossing from Network
  Rail's level-crossing file, keyed by **crossing number** (Network Rail's Crossing UID; Portslade
  1950). It is **edited, never regenerated** (the scripts that first filled road/town/county are
  lost, and it carries hand-checked fixes). Refresh it with the `crossing-directory-refresh` skill.
- A live crossing's definition carries its `crossingNumber`; `build-crossings.js` stops if it is
  missing, unknown, excluded or shared. Position, town, council, county and type come from the list,
  never the definition.
- `shared/directory.json` (generated) feeds the menu and the homepage through **`shared/finder.js`,
  the one implementation of search and nearest** — like predict.js, never add a second copy.
  `node scripts/finder-test.js` checks it.
- **`index.html` is generated whole** from `scripts/templates/home-page.html`. Edit the template.
- **Coming-soon pages and county lists (search plan, 2026-11).** `build-crossings.js` also writes a
  page of fixed facts for every coming-soon crossing in `SOON_COUNTIES` (the Sussex pilot; **no more counties: new pages only for
  crossings that go live**, Rich 2026-12-15, Google having stopped showing these) at `/<slug>/`
  (`scripts/templates/soon-page.html`) and `/crossings/<county>/` lists (`county-page.html`). The
  slug is the address the crossing KEEPS when it goes live: a live definition's id must equal it,
  a published address may never move, and a dark run in those counties stops the build (all three
  enforced by the build). Nearest stations come from `scripts/data/stations.json` (NaPTAN). Local map
  pictures: `node scripts/render-local-maps.mjs --missing`, then rebuild.
- **Nearby stations** on every crossing page (the station each side along the line, "towards" where
  trains going that way commonly finish) come from `scripts/data/crossing-stations.json`, made by
  `node scripts/derive-crossing-stations.js <cif-full.json.gz>` from an archived timetable. Junction
  crossings the geometry can't place are pinned by hand in `crossing-stations-overrides.json`.
- **The About fold** on a live crossing's page (Rich, 29 Dec 2026), written by `aboutLive()` in `build-crossings.js`: the
  local map, where it is and its type in one paragraph, "How much does <name> go down?" (only with figures of its own), then
  why the barriers are down for so long, or how they work. The footer credits the figures where their licence asks for it.
- **The About block** on a coming-soon page (Rich, 14 Dec 2026): the heading "About
  <name>", the local map, then questions as searchers ask them (Where is…? How long does it stay down…? When is
  it busiest?…), collapsed, each answer naming the crossing, mirrored in FAQPage data, then the figures' source
  and dates. Written by `questions()` in `build-crossings.js`. A page shows only its own crossing's figures,
  from `scripts/data/crossing-figures.json` (keyed by crossing number; made by `backend/scripts/crossing-figures.js`
  from a Network Rail barrier log or the app's own record of the last 4 weeks); a crossing without figures gets
  only the questions it can answer.
- **MapLibre will not draw in headless Chrome on this Mac, nor in a hidden/background tab** (2026-11-12:
  cost an hour). To see a map: a real Chrome window off-screen driven over DevTools (as
  `render-local-maps.mjs` does), or ask Rich to bring the Claude Chrome window to the front.

## Working from the phone or the web (cloud sessions)

A session started from the Claude app or claude.ai/code runs in Anthropic's sandbox with
a fresh checkout from GitHub. It has the repo and nothing else — not Rich's Mac, not the
VPS, not the `.env` files, not the SSH key. Plan around that rather than discovering it
one failed command at a time.

**Works**

- Everything tracked on `main`: `shared/`, `portslade/`, this file, `.claude/skills/crossing-audit/`.
- Backend source and its unit tests, which live on the other branch:
  `git checkout backend-v2 && cd backend && npm install && npm test`.
- Reading history, writing code, drafting analysis, planning an audit.

**Does not work**

- `scripts/vps-read` and any `ssh` — the key is only on Rich's Mac. No live logs, no
  `journalctl`, no berth data, no `systemctl`.
- `backend/` on `main` — gitignored, it is a branch-switching artifact.
- `~/bv2` — a local worktree, not part of any checkout.
- `analysis-data/` — 75 MB of captured logs, deliberately never pushed.

**Pushing from a phone is publishing**

`main` auto-deploys to `railcrossing.uk` through GitHub Pages. A push from the phone is
live within a minute or two, with no restart step and no chance to eyeball it first. So
from a cloud session, commit to a branch and open a PR; leave `main` alone unless Rich
has said otherwise in that conversation.

`backend-v2` is the opposite trap: pushing it changes nothing at all. The backend only
goes live when the service is restarted on the VPS, which is a Mac-only step.

## Branches

- **`main`** — what's live. Frontend-only, calls the VPS backend (see Architecture).
- **`backend-v2`** — Node.js backend (`/backend` directory) running on Oracle Cloud VPS (`130.162.167.237`). Implements a three-layer data architecture: NWR CIF schedule baseline → LDBSVWS near-term refinement → NWR Train Describer feed for berth-step confirmation. **Deployed and serving the live frontend.** See Architecture for prediction-pipeline status of each source. Don't merge or deploy backend-v2 without explicit instruction from Rich.

## Deploying the backend (backend-v2)

Canonical, repeatable sequence — run on the VPS once `backend-v2` is pushed to
origin. **Pushing to origin does NOT make changes live; the service must be
restarted onto them.** Always end with the restart-and-verify steps.

```bash
cd ~/rail-crossing
git rev-parse HEAD                              # note this — rollback point
git fetch
git log HEAD..origin/backend-v2 --oneline       # review incoming commits
git merge --ff-only origin/backend-v2           # fast-forward only (see below)
sudo systemctl restart rail-crossing            # ~90s reparse on boot
sudo systemctl status rail-crossing --no-pager  # confirm "active (running)"
```

- **After any stop of more than 2 minutes (ours, or the feed silent), wait an hour from the moment the feed is back before
  restarting again.** A start reloads the last hour and can't see a gap inside it: trains that have gone come back as standing
  (31 Dec 2026, four closures at Polegate over 3 minutes late). An ordinary restart (feed silent 11-55 s) is not such a stop.
- **Use `--ff-only`, never `reset --hard`.** `reset --hard` silently discards
  any local commits or uncommitted changes on the VPS to force a match with
  origin. `--ff-only` refuses and errors out if histories have diverged, so a
  problem surfaces loudly instead of being papered over. The VPS is pull-only
  today, but if it ever holds a local change, `reset --hard` would delete it
  without warning. Use `--ff-only` everywhere as the standard update step.
- Rollback: `git reset --hard <HEAD-from-step-2> && sudo systemctl restart rail-crossing`
  (the one place `reset --hard` is intentional — reverting to a known-good commit).
- Fallback when local→GitHub push is blocked: git bundle + scp + `merge --ff-only`
  (see the deploy-bundle note in memory).

## Architecture (current — `main`)

```
Browser (portslade/index.html + shared/crossing.js)
  ↓ HTTPS (CORS allowlist)
Caddy on Oracle VPS (railcrossing.duckdns.org)
  ↓ reverse proxy → localhost:3000
backend-v2 Node service
  ├─ LDBSVWS via RDM REST   (active — near-term passenger + non-stopping fasts)
  ├─ CIF schedule           (active — freight, ECS, full-day passenger coverage)
  ├─ CORPUS reference data  (active — TIPLOC → display-name map for CIF trains)
  └─ TD STOMP feed          (live sightings join predictions for Q-freight lock; tdBerth tier-narrowing pending)
```

**Endpoints:** `GET /crossing/:id` (state + closures; `?limit=` defaults to **6**, not the whole
day — the apps display 3 and 2. `closureCount` reports how many exist so Show More still works).
`…/closures`, `…/live` (B1 positions), `…/triggers` (every close/open trigger with its position on
the approach chain, for the observer's map — static per deploy).

Both apps poll `/crossing/:id` every **10 s**, down from 30 s: a berth strike can move a predicted
close by over a minute and the backend recomputes within a tick of it, so the poll interval WAS
the staleness.

**Correction, measured live 2026-08-01.** This section first claimed the `limit` cap made the
faster poll cheaper than the old one. It does not, in general — that was extrapolated from a
3-closure sample and is wrong. A closure costs **840–1,520 bytes** depending on how many trains
merge into it, so the cap's value depends entirely on list length: 22 closures → 18.4 KB trimmed
to ~5 KB (10 s costs **0.8×** the old 30 s poll), 7 closures → 10.7 KB trimmed to 9.1 KB
(**2.6×**). Worst case is ~3.3 MB/h for a tab left open; a user at the crossing for two minutes
spends ~100 KB. If that ever needs fixing, the train objects are the place — they carry `uid`,
`etaText`, `confidence`, `recentRunSeen` and `recentRunApplicable`, none of which either
front-end reads.

The frontend polls `GET /crossing/portslade` and renders the backend's **pre-computed** closure periods verbatim (`buildClosuresFromVps()` in `shared/crossing.js` — maps `start`/`end` to Dates and attaches only the client-side confidence window). This is deliberate: the backend owns the authoritative timing, including the TD **clear-step-anchored OPEN** and **hold-until-cleared** behaviour, which the client can't reproduce (it has only each train's `bestTime`, not the berth-step feed). There is no client-side fallback — the frontend always renders the backend's periods (`buildClosuresFromVps([])` is a no-op when the backend sends none). **Consequence:** `closeBefore`/`openAfter`/`openLagSecs` are tuned **backend-side** now (`backend/config/crossings/<id>.json` on `backend-v2` + a deploy); the `shared/crossings.json` copies feed only the client-side confidence-window / debug-panel display. Renders a state (`OPEN`, `CLOSING_SOON`, `CLOSED`).

**TLS** is auto-provisioned by Caddy via Let's Encrypt (HTTP-01 challenge). The DuckDNS subdomain (`railcrossing.duckdns.org`) is kept alive by a cron on the VPS that hits the DuckDNS update endpoint every 5 minutes. The DuckDNS token lives in that crontab.

**Prediction-pipeline status:**

*LDBSVWS* — active. Near-term passenger services (up to ~2h ahead) with real-time estimates. Source label `"ldbsv"`.

*CIF schedule* — active. Auto-downloaded from NROD (`CIF_ALL_FULL_DAILY`, same basic-auth credentials as STOMP) to `~/rail-crossing/backend/data/schedule/cif-latest.json.gz` at startup and refreshed daily at 04:00 Europe/London. Parsed in memory only. Provides full-day coverage including freight, ECS, and all services beyond LDBSVWS's 2h window. Source label `"cif"`.

Dedup: UID-first (CIF `CIF_train_uid` vs LDBSVWS `svc.uid`), then headcode + time ±5 min, then direction + time ±3 min as last resort. LDBSVWS wins on any match.

**CIF origin/destination resolution via CORPUS:** CIF entries carry raw TIPLOCs (e.g. `FRTSTGT`) where LDBSVWS provides `locationName` strings. `backend/src/corpus-fetcher.js` downloads NR CORPUS at startup, builds an in-memory `TIPLOC → NLCDESC` map (falls back to `3ALPHA`; parenthetical CORPUS admin markers like `(C) (TPS INDIC. ONLY)` are stripped at map-build time by `_cleanDisplayName`), and `schedule-parser.js` resolves `origin`/`destination` through it. Unknown TIPLOCs pass through unchanged — never silently dropped. LDBSVWS-sourced trains are not touched (they already have human names). Refreshed daily at 04:00 Europe/London immediately before the CIF reparse.

**Midnight-crossing CIF times — FIXED, don't re-fix.** This section used to describe a live bug: CIF times past 24:00 (e.g. `2510` = 01:10 next morning) mapped modulo-24, placing the train at 01:10 *today* instead of *tomorrow*. It was fixed in `1315934` and the description here was left stale, contradicting "Recently shipped" below. `londonMinsToDate` now takes `dayOffset = Math.floor(total / 1440)` and shifts the date stamp by it, and `analyseRoute` unwraps a route's times across 00:00 — so `2510` resolves to 01:10 tomorrow. Verified in `time-utils.js:80-93`.

*TD* — STOMP listener active, writing JSONL to `~/rail-crossing/backend/data/logs/td/`. **Partially joined into predictions:** every CA/CB/CC event emits a `berth` event labelled with its kind (`td-listener.js`, since 2026-11-21; CA = step, CB = cancel, CC = interpose); `crossing-state.recordTdEvent` dispatches it — a CA or CB counts as a sighting, a CC is not used by today's engine — and records the first sighting per headcode per day in `tdSeenToday`, surfaces `tdSeen`/`tdSeenAt` on the API, and uses the sighting as the late-minute lock signal for CIF predictions (see Q-freight handling below). Still pending: confidence-tier narrowing via `tdBerth` (approach/protecting/clear).

**TD can stop silently — check the logs are growing, 2026-09-27.** `td-listener` reconnects on a
failed connect (exponential backoff to 60 s) and on a client `error` event, but nothing watches
whether events are still *arriving*. On 2026-09-22 writing stopped at 22:24 UTC and did not resume
until a restart on 09-27 — **4½ days with no berth data**, while systemd showed `active (running)`,
LDB polled normally every 30 s and the API served predictions throughout. Everything that depends on
TD degraded to timetable-only in that window: strike-anchored closes, clear-step-anchored opens, the
Q-freight late-minute lock, and `run-rate`'s 14-day scan (which now has a four-day hole in it). See
register #21. The cheap check is that today's file in `backend/data/logs/td/` exists and is growing.

**Q-freight handling — false-positive control for CIF.** Freight scheduled in CIF often carries `Q` in `CIF_operating_characteristics` = "runs as required" (path booked, train only runs on demand — ~50% of Portslade-area freight). The pipeline addresses this in three layers:
- `schedule-parser.js` sets `runsAsRequired=true` when the entry has the `Q` flag.
- `backend/src/run-rate.js` scans the last 14 days of TD logs at schedule-load and daily-refresh time. For each Q-flagged headcode it computes `recentRunRate = daysSeen / applicableDays` (applicability respects `schedule_days_runs`). Attached to the train as `recentRunRate` / `recentRunSeen` / `recentRunApplicable`.
- `crossing-state._mergeTrains` applies a **late-minute lock**: within `TD_LOCK_LEAD_MS` (60 s) of the scheduled crossing, a CIF entry with `tdSeen=false` is dropped from the merged train list. The recompute triggered by `recordTdSighting` re-adds the entry if TD sights the headcode later. This is what guarantees "app says CLOSED ⇔ a train has actually been seen entering our berths" for CIF-sourced trains.

The frontend renders four-state freight labels by descending confidence: `confirmed` (tdSeen=true) → `usually doesn't run` (Q-flag and recentRunRate<0.3) → `may not run` (Q-flag, no rate) → plain `(freight)`. LDBSVWS-sourced predictions are untouched throughout (they have realtime ETAs).

Feedback flow: when the user reports a wrong prediction, the frontend POSTs to a Google Apps Script URL (in `crossings.json` → `feedbackUrl`), which appends a row to a Google Sheet.

## Observer app (`/portslade/observe/`)

A separate installable PWA (`portslade/observe/`, live at https://railcrossing.uk/portslade/observe/ , deployed on `main` via GitHub Pages) for on-site collection of real barrier event timestamps — **step 1 of position-based closure triggering**. It is read-only on train data.

- **Shows the public app's prediction** (2026-07-29) in a panel above the capture button, from the same `shared/predict.js` core and the same `GET /crossing/:id` — so a mismatch between it and railcrossing.uk is a bug, not a difference of implementation. Derived on the **device** clock, because the claim is "this is what a user is seeing", and the public app has only the device clock. Each capture freezes that prediction into the record along with `deltaVsPredictedSecs` (observed − predicted), which is the calibration measurement.
- **Writes to the Google Sheet** as well as local storage (2026-07-29): the same `Feedback v2` tab, the same payload builder as the public app, distinguished by a `source` column. Posted twice per event on one `eventId` — at the tap and again on Save — which the Apps Script upserts onto one row. Local IndexedDB + CSV export remain the record of truth: the POST is `no-cors`, so success only means the request left the device, and the export note reports anything that never got sent.
- **"End session"** returns the app to the arrival question. Backed by a `observer-session-end-<id>` localStorage timestamp, because `recomputeState()` otherwise re-derives the barrier state from the last event in the log however old it is. Deletes nothing.

- Polls the backend's **B1 live endpoint** `GET /crossing/:id/live` (~2.5s) for trains currently in TD area LA. The endpoint feeds the observer the per-train `{ headcode, berth, fromBerth, event, direction, stopping, origin, destination, lastSeen, ageSecs }` plus `serverTime` (for device clock-offset). B1 lives in `backend-v2`: `td-listener` emits the berth, `crossing-state.recordTdBerth`/`getLiveTrains` keep a TTL-pruned `liveTrains` map (config `live.ttlSecs`), `api.js` serves it. Direction is from a headcode→LDB/CIF join (`"unknown"` if no match); `stopping` is `true` only if on the PLD board, else `"unknown"` (never `false`).
- Captures **two events only** — CLOSE (red lights start) / OPEN (booms fully up) — each attributed to a **single** train: CLOSE → nearest *approaching* train, OPEN → *just-cleared* train. Attribution leans on direction + the **confirmed Portslade approach berths only** (`berths.east/west` in `shared/crossings.json`), never raw berth proximity across all of LA (that mapping is the later berth-chain analysis).
- Offline-first: timestamp captured synchronously at tap, IndexedDB storage, CSV/JSON export. No server-sync endpoint in v1 (add a token-protected `POST /observations` later only if per-session export becomes a chore).

### Service worker: shell **code** is network-first (2026-07-31) — don't "optimise" it back

`sw.js` serves `.html/.js/.json/.css/.webmanifest` **network-first with a 2 s timeout**, cache as
fallback; icons stay cache-first. It was cache-first for everything until a capture recorded its
new columns **blank** while the deployed `predict.js` was correct — the page had executed the
*previous* copy and only refreshed the cache afterwards. Harmless for styling; not harmless for
this app, whose output is a calibration dataset: a stale launch records observations against
superseded logic and the rows look normal in the sheet. Bumping `CACHE` does **not** fix it —
the new worker installs *during* the stale load.

The timeout is a `Promise.race`, not just a `catch`, because a connected-but-no-route link hangs
rather than rejecting. A lost race does **not** abandon the request (`waitUntil`), so a
permanently-slow link still converges instead of serving the same stale copy forever.

**Verify a frontend deploy by reading the RUNNING code, never the file.** `curl` bypasses the
service worker entirely and will happily confirm a change that the app isn't executing — that is
how the above was missed. Use `.claude/skills/crossing-audit/scripts/stale-check.js` (prints a
snippet to paste in the page console), and
`node .claude/skills/crossing-audit/scripts/sw-test.js` for the worker's own logic, including
the offline and hanging-link paths that a browser load can't exercise.

## Non-obvious technical patterns — read before changing logic

### `closeBefore` and `openAfter` are direction-dependent

`crossings.json` stores them as objects keyed by direction:
```json
"closeBefore": {"east": 1.5, "west": 2.5},
"openAfter":   {"east": 0.5, "west": 0.5}
```
The helpers `getCloseBefore(direction)` and `getOpenAfter(direction)` (lines ~37–44 of `crossing.js`) handle both the new object form and the legacy flat-number form. Always use the helpers — never read `CFG.closeBefore` directly.

Eastbound barriers close ~1.5–2 min before the train, westbound ~2.5 min before. The asymmetry is real (it relates to signal positions and approach speeds), so don't "normalise" them without good reason.

### Direction detection is backend-side

Each train's `direction` (`east`/`west`) is computed **by the backend** and delivered on the API — the frontend just reads `t.direction`. The old client-side `isEastOrigin()` origin-keyword heuristic has been removed. Change direction logic backend-side (`analyseRoute()` in `backend/src/schedule-parser.js` for CIF; the LDB poller for LDBSVWS).

### `closurePeriods` vs `trainHistory`

- `closurePeriods` — reflects only the **last API refresh**. Used for live rendering.
- `trainHistory` — accumulates **all observed trains** across the session. Used for feedback tap event matching.

Feedback taps are event-aware:
- "Closing" tap → references the **next** upcoming closure (computed from `trainHistory`)
- "Opening" tap → references the **previous** closure

Reading from `closurePeriods` for feedback would be wrong — it forgets past trains.

### SOAP 1.2 quirk (backend LDBSVWS fallback)

The backend's default LDB path is the RDM REST endpoint (`RDM_API_KEY`). A dormant SOAP fallback in `backend/src/ldb-poller.js` — used only if `NR_TOKEN_SV` is set instead — speaks **SOAP 1.2**, not 1.1: namespace `http://thalesgroup.com/RTTI/2021-11-01/ldbsv/`, endpoint `ldbsv12.asmx`, `Content-Type: application/soap+xml`, **no SOAPAction header**. Deviating from any of this causes silent failures.

### Freight matters

~2–3 aggregate stone trains per weekday pass through Portslade (headcodes 6Vxx, 6Oxx). They don't appear in LDBSVWS (passenger-only) but are now visible via CIF schedule, tagged `source:"cif"` and `trainType:"freight"` in the API response. The CIF source also surfaces ECS movements (5xxx headcodes). Full-day coverage; not real-time.

### TD berth mappings (for backend-v2)

Verified from SMART data. Berths are stored in TD events **without** the area prefix — the area code is "LA" but `from`/`to` fields in the JSONL carry the 4-digit code only.

- Eastbound: approach `0006` → protecting `0004` → clear `0002`
- Westbound: approach `0003` → protecting `0005` → clear `0007`

The authoritative copy is `backend/config/crossings/portslade.json` → `td.east` / `td.west` (`approach`, `clear`) on `backend-v2`. The frontend `shared/crossings.json` used to carry a `berths` duplicate that nothing read; it was deleted 2026-11-06 (multi-crossing Phase A step 3) so it can't drift.

## External services and credentials

- **GitHub Pages** — auto-deploys `main` to the custom domain `railcrossing.uk` (apex; `CNAME` file in repo root). The old `richbroad29.github.io/rail-crossing/` URL 301-redirects to it.
- **Oracle Cloud VPS** (`130.162.167.237`, Ubuntu, Node 20) — runs backend-v2 under systemd (`rail-crossing.service`) and Caddy (reverse proxy + Let's Encrypt). **Note:** Ubuntu image has host-level iptables that REJECT inbound besides 22 — opening a port needs BOTH the OCI Security List and `iptables -I INPUT <pos> ... -j ACCEPT` before the REJECT, persisted with `netfilter-persistent save`.
- **DuckDNS** — free dynamic-DNS subdomain `railcrossing.duckdns.org` → VPS IP. Kept alive by cron on VPS (`crontab -l` shows the update URL with token).
- **Caddy** on VPS — `/etc/caddy/Caddyfile`, systemd-managed, auto-renewing Let's Encrypt cert.
- **Cloudflare Worker** — retired (2026-07). The old `rail-crossing-api.richardbroad29.workers.dev` SOAP proxy has been removed from the repo and torn down; the frontend calls the VPS backend directly.
- **LDBSVWS** (Rail Data Marketplace, Staff Version) — backend-v2 calls the RDM REST endpoint with `x-apikey` (the `RDM_API_KEY` in backend `.env`). This is the active LDB data source.
- **NWR Train Describer (STOMP)** — Rich is subscribed via NROD. Backend-v2 `td-listener.js` subscribes via plain STOMP (no TLS) to `publicdatafeeds.networkrail.co.uk:61618`, filters area LA, writes JSONL to `backend/data/logs/td/`. Not yet joined into prediction output.
- **NWR SCHEDULE (CIF)** — downloaded automatically from NROD `CifFileAuthenticate` endpoint using the same basic-auth credentials as STOMP (`NR_FEED_USER`/`NR_FEED_PASS` in backend `.env`). No separate NROD subscription needed — the portal grants global access to all feeds. Daily full extract, ~120 MB gzipped; stored at `~/rail-crossing/backend/data/schedule/cif-latest.json.gz`. **Credential testing gotcha:** `source .env` in bash expands `$` in the password (e.g., `p$i$d…` → `p`) — use `awk -F= '/^NR_FEED_PASS=/{sub(/^NR_FEED_PASS=/,"");print}' .env` to read the literal value.
- **NWR CORPUS** — downloaded from `https://publicdatafeeds.networkrail.co.uk/ntrod/SupportingFileAuthenticate?type=CORPUS` using the same `NR_FEED_USER`/`NR_FEED_PASS` credentials. ~770 KB gzipped, ~12.3k usable TIPLOC entries after build; stored at `~/rail-crossing/backend/data/corpus/corpus-latest.json.gz`. Used only for resolving CIF train origin/destination names — see "CIF origin/destination resolution via CORPUS" above.
- **Google Apps Script + Sheets** — feedback collection. URL is in `crossings.json`.
- **GoatCounter** — analytics (richbroad29.goatcounter.com): page views plus click events via `shared/track.js`; every event name is listed in `docs/analytics.md`
- **GoFundMe** — donations (https://www.gofundme.com/f/predict-level-crossing-closures-across-britain; in the crossing-page and homepage templates). Replaced Buy Me a Coffee 2026-11-12.

**Never commit secrets** to this repo (PATs, Cloudflare API tokens, RDM API keys, SSH keys). They go in environment files that are gitignored, or in Cloudflare/Oracle secret stores.

## Conventions

### Git author for AI commits

When making commits as an agent:
```bash
git config user.name "Claude (AI Agent)"
git config user.email "claude-agent@anthropic.com"
```

### Don't push without explicit instruction

`main` deploys live. Don't commit or push speculative changes. Make the edit, show Rich the diff, wait for him to say push.

### Verify before recommending code changes

When considering a change, **read the current file first**. Don't suggest edits based on memory of what the code probably looks like. The ~560 lines of `crossing.js` are not always what you'd expect.

### Free is the default for cost

External services should be free unless the value clearly justifies a paid tier. If a recurring cost is needed, flag it explicitly with the figure ("$5/month") rather than burying it.

### Reading the VPS: use `scripts/vps-read`, not raw `ssh`

The box at `130.162.167.237` serves live traffic, so inspection and change are kept
apart. `scripts/vps-read` runs a command there after parsing it and refusing anything
that could write: redirection, command substitution, `rm`/`mv`/`chmod`, process kills,
`systemctl` verbs other than `status`/`is-active`/`show`, and inline interpreters
(`node -e`, `python3 -`) which would make the guard meaningless.

```bash
scripts/vps-read 'cd ~/rail-crossing/backend && tail -100 data/logs/state.log'
scripts/vps-read 'sudo journalctl -u rail-crossing --since "30 min ago" | tail -40'
scripts/vps-read 'systemctl is-active rail-crossing && git -C ~/rail-crossing rev-parse HEAD'
```

Because it cannot change the server, it is allowlisted and runs without a prompt.
Anything it refuses is not forbidden — restarts, recorder runs, deploys — those go
through a normal `ssh` command, which asks first. That prompt is the point: on this
project a restart *is* the deploy.

## Working approach with Rich

- **Step-by-step terminal/VPS instructions** — spell out each command individually with context. Rich won't translate a summary into actions reliably.
- **Default to brevity** — short focused responses. No pre-amble, no post-amble. Headers and bullets only when they aid comprehension. One-sentence answers are fine.
- **Commit to recommendations** — when laying out options, end with the option you'd pick and a one-line reason. Don't punt decisions as "your call" if you have enough info.
- **Don't de-scope reflexively** — if Rich proposes infrastructure or a structural change, take it at the scope he's chosen. Only suggest a smaller version if there's a specific reason it solves the same problem.
- **Challenge wrong framings** — back challenges with reasoning he can engage with. Don't manufacture disagreement, but don't soften real disagreement into mush.
- **When stuck, escalate honestly** — if a series of fixes keeps hitting blockers, stop and say the path is wrong. Don't burn time on increasingly desperate workarounds.
- **No filler reflection** — when you make a mistake, name the failure mode in one short sentence and apply the corrective behaviour next message. Don't write self-flagellating apology paragraphs.

## Auditing the live app for bugs

Invoke the **`crossing-audit`** skill (`.claude/skills/crossing-audit/`). It holds the
record-first playbook, the harness that replays recorded API payloads through the real
`shared/crossing.js`, the ground-truth/detector scripts, and `KNOWN-ISSUES.md` — a register
to re-check at the start of every audit so regressions are caught. Read `SKILL.md` before
starting a watch; the ordering of its first phase matters (start recording before reading code).

### Backtesting a prediction change before shipping it

`backend/scripts/backtest-transits.js` (on `backend-v2`, run on the VPS where the TD logs are:
`nice -n 19 node --max-old-space-size=350 backend/scripts/backtest-transits.js`) fits candidate
predictors on TD up to `--cutoff` (default: the live table's generation date) and scores them on
everything after — accuracy for every row of the transit table, the unsafe-miss rate, simulated
hold time, and the queue-distance sweep. It shares its run extraction with `derive-transits.js`
via `backend/scripts/lib/td-runs.js`, so it scores the live table's own rows. Its `consistency`
line must read *matches the live table*, and its hold simulations are checked against the real
held log — read those two before anything else. Validate changes to it on synthetic TD with a
planted answer first; that is how two of its bugs were caught.

## Common tasks — quick reference

- **Change anything a visitor sees** (look, layout, copy, a state): read the design system first and update it after. See "The design system" above.
- **Tweak timing parameters**: edit `backend/config/crossings/<id>.json` on `backend-v2` (`closeBefore` / `openAfter` / `openLagSecs` / `closeTrigger`) and deploy — the frontend renders the backend's closures. (`shared/crossings.json` feeds only the client-side confidence-window / debug-panel display.)
- **Change closure logic**: backend `_computeClosures()` / `_anchorEndToClearStep()` in `backend/src/crossing-state.js` (authoritative); frontend just maps them via `buildClosuresFromVps()` in `shared/crossing.js`.
- **Change direction detection**: it's backend-side now — `analyseRoute()` in `backend/src/schedule-parser.js` (CIF) and the LDB poller. The frontend just reads `t.direction`.
- **Change rendering / status**: `renderClosures()`, `updateStatus()` in `shared/crossing.js` — but the values themselves come from `PREDICT.derive` in `shared/predict.js`, and the observer renders the same ones. Change the numbers in the core, the presentation in the app.
- **Add a feedback field**: append it to the payload in `PREDICT.feedbackPayload` (or the app's `extra`), then append the same name to `FIELDS` in `shared/apps-script-feedback.gs` and paste that file over the spreadsheet's Apps Script. The header row and column count migrate themselves on the next post.
- **Add a new crossing**: follow the `crossing-launch` skill: Rich says "launch these", one command (`backend/tools/launch.js`) fits, checks and tests each crossing, and Rich says "go" to one report. By hand only its desk facts, `backend/config/crossings/<id>.seed.json` (model: `wallsend.seed.json`); the command writes the definition, `<id>.json` (every variable is in `docs/crossing-definition.md`). Its pages: on `main`, `node scripts/build-crossings.js` (after `git fetch`). It generates `<id>/index.html` from `scripts/templates/crossing-page.html`, `<id>/manifest.webmanifest`, `shared/crossings.json`, `shared/directory.json`, the homepage (`index.html`), `sitemap.xml` and `robots.txt`. **Never hand-edit those generated files** — edit the definition or the template and rebuild; `node scripts/build-crossings.js --check` fails if anything is out of date.
- **Test changes**: open `portslade/index.html` directly in a browser (`open portslade/index.html` on macOS) — the VPS API URL is hard-coded (`API_BASE` in `shared/crossing.js`) so it works against live data.

## Recently shipped (2026-10-25 — backend `114bbe3` live 20:42 UTC, frontend `3f8cfb3`)

- **`queueExemptClasses` (backend `114bbe3`, DEPLOYED)** — `queueMaxAhead` bounded how FAR ahead a
  leader may be, but nothing bounded WHICH CLASS could be held. The same backtest row it was set
  from measures east `stoppingLocal` at -9s / -34s by distance: no penalty at any distance, because
  the booked Southwick stop absorbs the queue. `td.<dir>.queueExemptClasses` (`["stoppingLocal"]`
  eastbound; westbound has no such class — `_eastClass` is east-only) is tested before we look for a
  leader at all. Replayed over 2026-10-22..23 of live TD: held closes 228 → 138 and 198 → 91. The
  BARRIERS DOWN gate is deliberately untouched, as `queueMaxAhead` chose.
- **A closure that has already ended is not the next one (frontend `7dd96cb`)** — `derive()` took
  "this period starts in the future" as sufficient to call it the next closure. A period can have a
  start in the future and an end already past, and the backend keeps exactly those alive on purpose
  so an unsighted train still counts down (register #14) — 287 of them on 2026-10-23. Picked ahead
  of the real one it put its own expired `predictedStart` into Next Close: 105 of 125 samples that
  day tripped the #15 invariant. Fix is `stillDown` on both branches, the same test the current
  branch and `relevant()` already use. **Three backend rules were tried first and all broke
  behaviour C1b, C7 and the #14 no-lurch case assert deliberately — do not re-attempt a backend
  drop of inverted periods.**
- **"Open for" must not skip the closure that cancels it (frontend `3f8cfb3`)** — `gapToNextCloseAfter`
  tested `s > time`, so a closure starting at or BEFORE the reopen was passed over and the gap
  measured to the one after it. That is the "Open for 4m 30s" beside a held close on Rich's
  2026-08-31 screenshot, reproduced exactly. Also now excludes the period the open came from, and
  takes the earliest close in TIME rather than the first in list order.

## Recently shipped (backend-v2, live 2026-10-05 — `c2eb4b3`)

- **`queueMaxAhead: 2`** — a train ahead only holds the countdown as queued within 2 berths; the
  BARRIERS DOWN gate keeps the unlimited test. Measured, not guessed: see "Held countdowns" above
  and register C22. **Verified in production 2026-10-25** — queued holds fell to 32% of before, as predicted.
- **`backend/scripts/backtest-transits.js`** — out-of-sample backtest of transit predictors and the
  queue-distance sweep. See "Backtesting a prediction change" above.
- **`backend/scripts/held-report.js`** — reads the `cat:"held"` lines: episodes and held seconds by
  rule, how they ended, by direction/class, duration shape. Takes a glob (only `*` is a wildcard):
  `node backend/scripts/held-report.js 'backend/data/logs/2026-10-1*.jsonl'`.
- **`backend/scripts/lib/td-runs.js`** — run extraction shared by `derive-transits.js` and the
  backtest (byte-identical table output before and after the move), so they cannot drift apart.
- **`npm test` no longer writes into the live log.** Until `bac913a` the suite appended ~700 fake
  held episodes (dated 2023) to `data/logs/<today>.jsonl` on every run — the VPS's 2026-09-27 file
  carries them. held-report drops any line dated >2 days from its file, and says how many.

## Recently shipped (backend-v2, live 2026-09-27 — `740d4fc`)

- **Held-close instrumentation** — `closePendingReason` / `closePendingSince` on a held period, plus
  a two-line-per-episode `cat: "held"` record in the daily log. Step 0 of "show *Train held* less
  often": the rules that raise a hold are not interchangeable, so the threshold has to be set from
  measured shares rather than guessed. See the held-countdowns section above. No frontend change —
  neither app reads the fields.

## Recently shipped (backend-v2, live 2026-05-31)

- **Late-running CIF freight re-attachment** — a TD-sighted train whose scheduled crossing has passed (or is inside T−60s) now has `bestTime` re-projected from the sighting + `timing.areaEntryLeadSecs`, floored to the future, so it shows as imminent instead of expiring/vanishing. The lead values are a deliberate stopgap pending position-based triggering — **do not tune them** (see "Confidence-tier narrowing" below).
- **Midnight-crossing CIF placement** — `analyseRoute` unwraps times across 00:00 and `londonMinsToDate` maps `mins ≥ 1440` to the correct next day, so overnight traversals appear at e.g. 00:05 instead of being dropped/mis-dated.
- **Daily UPDATE extract — applied only if newer than the full (LIVE 2026-11-21, `992a5e4`).** Network Rail names each `toc-update-<dow>` for the day whose changes it carries and publishes it ~00:30 UTC the next morning, so the old hourly fetch of TODAY's name re-applied last week's file all day. Now, after each full load (startup, 04:00), the newest published update (yesterday's name) is applied only if its header sequence is newer than the full's (`src/timetable-update.js`); normally it is the same and skipped. No hourly loop. Logs `CIF update: toc-update-<dow> is sequence N (date), loaded full is M — applied / not applied`. Validate against a live extract with `node scripts/validate-update.js`. Delete transactions are counted but not acted on (fail-safe).
- **CR / TI / TA records** — assessed immaterial to Portslade (BLI1); counted + logged, not applied.

## Active work / pending items

### Next steps, in order (as of 2026-10-25)

**0a. `how:"gone"` holds — INVESTIGATE FIRST, possible goal-1 defect.** In the held log for
10–19 Oct these are 98 episodes (8% of them) but **52.8% of all held time**: mean 540s, median
505s, max 1,010s, ~10/day. `gone` means the train left the merged list at the 3-min sighting
grace without the hold ever being released, so a user sees "Train held" for ~9 minutes and then
the closure vanishes. Which of two things it is decides its priority:
  - the train never crossed (terminated, stabled, turned back) → a false alarm, goal 2;
  - the train crossed after being dropped → a closure shown late or not at all, **goal 1**.

  **Every one of the 98 is a queued hold** (64 `queued+unstruck`, 34 `queued`), and 64 of the 71
  `queued+unstruck` episodes in the window are `gone` — so the two populations are nearly the same
  set. `queueExemptClasses` does NOT fix it: the split is east `stopping` 54 / `ecs` 31 / `fast` 7 /
  `stoppingLocal` 6, and only that last 6 (9% of gone held-time) is exempted. Do not re-measure
  after the 10-25 deploy and conclude it resolved itself.

  Method: read-only script in `backend/scripts/` on backend-v2. For each `cat:"held"` line with
  `phase:"end"` and `how:"gone"`, find that headcode's next clear step in the TD log (east
  `0004→0002`, west `0005→0007`; config `td.<dir>.clear`) and group by the gap. Field names are
  confirmed: `logger.logHeld` spreads `data` straight into the line, so `reasons`, `durationSecs`,
  `how`, `trainClass`, `direction` are exactly as they appear. Plant a known answer in a fixture
  before trusting it.

**0b. ~~CB and CC swapped in `td-listener.js`~~ — FIXED, LIVE 2026-11-21 16:58 UTC (backend-v2
`73ca165` + `8be2573`, deployed as `992a5e4`; rollback `32c84f3`).** CB is the cancel (`from` only)
and CC the interpose (`to` only). The listener now emits `berth` events labelled CA/CB/CC; a cancel
no longer blanks a train's position (it clears it only if the train is at that berth, without
refreshing `lastSeen`). `8be2573`: a remembered position counts as a sighting only inside the
liveTrains prune horizon — without it the CB fix put the page on BARRIERS DOWN for 2.5 min on
3 Sep with no train. 177-day replay scored on the PAGE (`shared/predict.js`): identical BARRIERS
DOWN / not-OPEN / missed; 12 ticks differ on 2 days, status never. A hand-over from a neighbouring
area is CC into our first berth + CB from the fringe berth in the same second (berth-first treats
the pair as a step).

1. ~~Verify `queueMaxAhead` in production.~~ **DONE 2026-10-25 — passed.** 10–19 Oct: 6,889 s/day of
   queued holds against ~21,400 before and ~6,800 predicted (32%); total held down ~57% against ~60%
   predicted. TD gap-checked over the window first. The backtest's model holds — register #22 closed as
   C22, and steps 2–4 can build on it.
2. **Step 2: queued/clear medians in the transit table at N=2**, so a genuine queue gets a
   countdown from its own median instead of a hold, and the queued hold can go. Backtest §6b: east
   error from the anchor 39.0 → 35.3s, west 14.9 → 14.4s, no worse on unsafe misses. Needs
   `derive-transits.js` to emit the split and `_projectBerth`/the close to read it. ECS (delayed at
   every distance) may want its own N — decide from §6a once step 2 exists.
3. **Westbound +20s bias.** Anchor rows run ~20s later than the July table (bias +19.7s, 28% of
   trains >30s late) — most of why west has more short `unstruck` holds than east. Re-run the
   backtest with a later `--cutoff` (e.g. `2026-09-01`): if the bias shrinks, the table is stale —
   regenerate it (`node backend/scripts/derive-transits.js`, then deploy). If not, it is skew.
4. **Then revisit the sd grace on `expired`** against whatever holds are left. Backtest: east k=1
   cuts short holds 73% for 309 s/day of "any moment now" on trains that then went held anyway;
   west needs k=3. Worth it only if steps 1-3 leave a visible problem.
5. **TD liveness watchdog (register #21)** — independent of the above. Read the journal around
   2026-09-22 22:24 UTC first (`journalctl -u rail-crossing --since "2026-09-22 22:00" --until
   "2026-09-23 00:00" | grep -iE "td|stomp"`), then add last-event staleness → reconnect, surfaced on
   `/health`. Cheap check meanwhile: today's `backend/data/logs/td/` file exists and is growing.

Decided and NOT to be reopened without new data: relabelling queued trains instead of fixing their
timing (Rich, 2026-10-05); a rolling mean of the last 5 trains (worse in every backtest summary);
inflating the median far out (unsafe-miss rate 50-62%).

Small loose end: one held episode in 1,204 (09-27..10-05) logged a NEGATIVE duration, which needs
the wall clock to have stepped backwards between two recomputes — probably one NTP correction.
`grep -h '"cat":"held"' backend/data/logs/2026-*.jsonl | grep '"durationSecs":-'` shows it. Not urgent.

### Standing items

- **Confidence-tier narrowing via TD berth state** — TD sightings now flow into predictions (`tdSeen`/`tdSeenAt` on each CIF train) and drive the late-minute lock for Q-freight, but the per-berth `tdBerth` field (approach/protecting/clear) is still not populated. Setting it would unlock the ±90s → ±60s → ±30s → "imminent" confidence-window narrowing. This **position-based triggering** is intended to replace the `areaEntryLeadSecs` projection wholesale, which is why those lead values are not worth tuning.
- **Show "Train held" less often — decided by backtest, step 1 LIVE and VERIFIED (`c2eb4b3`, deployed 2026-10-05 21:27 UTC; verified 2026-10-25, C22).**
  Rich's ask, 2026-09-23: it appears often, and the fix must be a set rule that scales to other
  crossings. Rich then reframed it (2026-10-05): **the timing is the real issue, not the label** —
  relabelling queued trains was rejected; improve the prediction instead.
  - **The held log** (`node backend/scripts/held-report.js`) put 90.5% of held time under the
    `queued` rule, 9.7% under `unstruck` (short: mean 31s), almost all of it eastbound.
  - **The backtest** (`backend/scripts/backtest-transits.js`, see below) scored every candidate out
    of sample against 10 weeks of TD the live table never saw. Rejected on the data: a rolling mean
    of the last 5 trains (worse everywhere — east r=0.18 is real but 5 trains is too few, west r≈0),
    and inflating the median far out (unsafe-miss rate 50-62%). The sd grace on `expired` works but
    is a trade (east k=1 cuts short holds 73%; west needs k=3, i.e. minutes of "any moment now") —
    revisit after step 1. Splitting the table queued/clear wins everywhere but modestly.
  - **The finding that mattered:** `_blockedByAhead` counted ANY train anywhere ahead on the chain —
    a third of eastbound strikes. By distance (§6a): east stopping +73s at 1 berth, +41s at 2,
    **+5s at 3**. `stoppingLocal` has NO penalty at any distance (the Southwick stop absorbs it);
    ECS is delayed at every distance.
  - **Step 1 (live 2026-10-05 21:27 UTC):** `td.<dir>.queueMaxAhead: 2` — a train ahead only queues the COUNTDOWN within
    2 berths. The BARRIERS DOWN gate keeps the unlimited test. Predicted: queued held time to ~32%,
    total "Train held" down ~60%. **Verify with held-report.js on post-deploy days only** (skip
    2026-10-05, which straddles the restart): `node backend/scripts/held-report.js 'backend/data/logs/2026-10-1*.jsonl'`
    from 10 Oct. Before: ~21,400 queued train-s/day (queued + queued+unstruck). Predicted ~6,800. If it
    does not fall to roughly a third, the model is wrong — roll back to `d6f0017` and find out why.
    **Result (2026-10-25): 6,889 s/day, 32% — passed.** See register C22.
  - **Step 2 (next):** queued/clear medians at N=2 in the transit table, so a genuine queue gets a
    countdown instead of a hold — and ECS gets its own numbers.
  - **Side finding, unexplained:** westbound anchor rows run ~20s later than the July table (bias
    +19.7s, 28% of trains >30s late). Stale table or skew — re-run the backtest with a later
    `--cutoff` to tell them apart; regenerating the table is cheap.
- **TD liveness is unmonitored** — see the note in the pipeline section above and register #21. Next
  step is to root-cause the 09-22 stop (the journal around 22:24 UTC that day) and add a staleness
  watchdog on last-event time, surfaced on `/health` so it is visible without reading the log
  directory. Separate piece of work from the held question; don't bolt it onto that.
- Ongoing calibration of `closeBefore` / `openAfter` / `closeTrigger` offsets from feedback data
- `consecutiveWindow` was REMOVED from the Portslade config on 2026-08-01: it is the legacy
  grouping window and has been dead since `mergeOppositeMaxGapSecs` shipped, but it sat in both
  config files and in this list looking tunable. The legacy path defaults it, so a crossing that
  omits it still works. The live merge window is `mergeOppositeMaxGapSecs` — see register #16,
  it is the one number in that config with no provenance.
- Potential expansion to more crossings once Portslade architecture is validated
