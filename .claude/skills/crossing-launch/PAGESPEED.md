# The page and PageSpeed: lessons, and the checks before and after launch

Read before the release's page step (`SKILL.md`, "Go: the release" step 5), and before changing anything in `scripts/templates/`, `shared/*.css` or the
page's code. From Rich's PageSpeed (Lighthouse 13.8) reports of 18-20 Dec 2026 and the fixes after them
(main: the "PageSpeed fixes" commit of 19 Dec, the "insights" commit of 20 Dec). A new crossing's page comes from the same template, so it inherits every
fix below; these are the ways a launch or a page change can still break one.

## The two checks

1. **Before "push": `node .claude/skills/crossing-launch/page-check/page-check.mjs <id> [<id>...]`**, run from the
   main checkout about to be pushed, after the build and after the server deploy (the page talks to the live
   API for its crossing). It serves that checkout itself and checks each new page, the homepage and About at
   Google's phone size and speed, then runs Google's own test (Lighthouse 13.8, the version PageSpeed runs) on each
   as a phone and a computer. **It must print PASS.** A FAIL names the problem and the fix; never push past one. It
   needs the Mac (Chrome), Lighthouse installed once (the line at the top of page-check.mjs) and ~1.5 minutes a
   page. Proof it can fail: on the site before the 19 Dec fixes it failed 16 of 36 checks, every one a problem
   PageSpeed had reported; on the site of 20 Dec it failed 23 of 77, every red of that day's reports, and the
   fixed build passed all 77.
2. **After "push": PageSpeed itself** on `https://railcrossing.uk/<id>/`, phone and computer (pagespeed.web.dev;
   Rich runs it and sends the links). Accessibility, Best practices, SEO and Agentic browsing 100; Cumulative
   Layout Shift under 0.1. To read a saved report: open the link in Chrome, then `window.__LIGHTHOUSE_MOBILE_JSON__`
   / `__LIGHTHOUSE_DESKTOP_JSON__` hold everything (javascript_tool output is cut at ~1,000 characters: write a
   summary into the page and read it with get_page_text). The keyless PageSpeed API's daily quota is usually
   spent. Anything short: find its cause before the next crossing, and add a check for it to page-check.

## The lessons

1. **Ask the server only for what this crossing offers.** Every page asked its server for Portslade's trigger
   table on load; Yapton's server has none (404 "Not offered for this crossing: triggers"), so every Yapton
   visit logged an error: Best practices 96. The page now asks when the hidden picker opens. Any page code that
   calls an endpoint: either every crossing serves it, or ask only when it is used. page-check lists every
   request the page makes at load with its answer.
2. **Every button or link needs a name a machine can read.** The refresh arrow was only a drawing: screen
   readers said "button", and Lighthouse's Agentic browsing score (how AI agents that use websites read the page)
   was 50 for that one button. An icon-only control gets `aria-label="<what it does>"`.
3. **One "main content" marker per page.** The `<main>` sits inside `.wrap`, round the content and before the
   footer links, in every template. A new template needs one.
4. **The local map picture.** It must exist before launch (`scripts/render-local-maps.mjs --missing`). On a LIVE page it
   sits in the closed About fold (29 Dec 2026), so it is `loading="lazy"`: fetched when the fold is opened, and the
   largest thing on the first screen is text. On a coming-soon page it is the largest thing on a phone's first screen
   (Google's largest-paint element): never lazy, and the build marks it `fetchpriority="high"` (largest paint 0.3-0.5 s sooner at phone speed; first text ~0.07 s later, which Google
   doesn't score).
5. **Fonts: the page is drawn in the phone's own font, then redrawn when Schibsted Grotesk arrives.** Apple's
   font is nearly its width (the About page moved 0.0008), but Android's Roboto and Windows/Linux Arial-type
   fonts re-wrapped About's text and moved it 0.13-0.17 of the screen (Google's limit 0.1; PageSpeed's own test
   machine: 0.205). `shared/theme.css` carries Roboto and Arial stand-ins sized to Schibsted Grotesk, one per
   weight the stylesheets use; with them nothing moves. **A new `font-weight` in a stylesheet needs its pair**
   (measure with `~/rc-data/lab/fontweights.mjs`; one size for all bold weights still let a 600-weight link wrap
   differently: 0.10). **Never ask for the font early** (`<link rel="preload" as="font">`, page-check fails it): with
   the styles in the page, Chrome holds the first paint for a preloaded font, 0.09-0.15 s later at phone speed
   (low priority the same), for a font only ~0.03 s sooner (20 Dec; About had one until then).
6. **Nothing from another website in the page head.** The homepage's map stylesheet from unpkg held the whole first
   screen back (PageSpeed: ~0.7 s on a phone). Load another site's file with the code that uses it.
7. **Keep space for whatever arrives later** (the placeholder closure cards; width and height on every picture), so
   nothing below it jumps.
8. **What only PageSpeed shows.** Its test phone has no graphics chip and a simulated network. The homepage map
   blocked it for 1.35-2.7 s (performance 68-74) where the Mac blocks ~0.05 s, and the cost of connecting to another
   website doesn't show on the Mac. Hence check 2. Measured 20 Dec, at Google's phone size and a quarter of the Mac's
   speed: with the map drawn in software, as on Google's machine, the homepage keeps the main thread busy 2.3-3.5 s,
   almost all of it the browser's own drawing work (0.3-0.4 s without the map; 1x pixels saved only ~11%); with a
   graphics chip the longest single block is ~0.2 s, within Google's "good" for responding to a tap.
9. **Styles go in the page, not in files it must fetch** (20 Dec). Google fails "render-blocking requests" on ANY
   stylesheet the page fetches before it can draw, and "network dependency tree" on anything important fetched
   behind the page. `build-crossings.js` writes `shared/*.css` into every generated page, squeezed (Google also
   fails unsqueezed CSS: "minify CSS"); the templates keep ordinary `<link rel="stylesheet">` lines for it to swap.
   First text came ~0.6 s sooner at phone speed (Portslade 1.43 to 0.84 s, About 1.52 to 0.70 s) for ~7 KB more
   page. **The page must still arrive in one round trip** (~14 KB compressed, headers included; page-check measures
   it): at 14.6 KB Google's phone got the street map 0.6 s later. The build drops the templates' `<!-- notes -->`
   (2.3 KB of a crossing page), so a note costs nothing; a long list in the page does.
   **A change to `shared/*.css` needs a rebuild** (`--check` fails until then); a new stylesheet needs nothing
   else. A `url(...)` in a stylesheet is rewritten from `/shared/` to the site root on the way in.
10. **Scripts carry `defer`** (they were already last on the page, so nothing changes in how it behaves); an inline
   call into them waits for `DOMContentLoaded`, as the crossing page's `initCrossing` does. A script without `defer`
   or `async` is in Google's tree, and page-check fails it. Code that inserts a stylesheet must go before the page's
   first `<style>`, not before a `<link>` (home.js's map library styles).
11. **The local map picture comes in three widths: 420, 610 and the 720 original** (`scripts/local-map-sizes.mjs`,
   run by render-local-maps). Google's "improve image delivery" counts the picture's pixels beyond its place on the
   page as waste, measuring the place WITHOUT the screen's sharpness on PageSpeed's Linux Chrome (the Mac's Chrome
   counts it, so the local Lighthouse can't be trusted on this one: page-check does PageSpeed's sum itself), and
   allows 4 KB, or 12 KB when the page offers widths. Chrome takes the FIRST width at least as sharp as the screen
   (not the nearest), so: 420 for a computer (picture 412 px wide), 610 for the 1.75x test phone (344 x 1.75 = 602),
   720 for sharper phones. The 610 copy is 68% "waste" on the test phone, so it must stay under ~18,000 bytes: the
   script lowers its quality a step at a time to 17,200 (Lancing's fits at 0.66 and reads the same) and says if one
   will not fit.
12. **What stays marked down, by choice** (Rich, 20 Dec):
   - "Use efficient cache lifetimes": GitHub Pages gives every file 10 minutes and cannot be changed (Google wants 30
     days). The only fix is Cloudflare's proxy in front of the site; not worth changing how the live site is served
     for one round trip on a returning visit.
   - "Network dependency tree": the font (lesson 5), and on pages with live push (the homepage, push crossings) the
     live stream itself, which IS the live data. Clearing the font would mean asking for it early, which costs the
     first paint, or loading it from a script, which makes it later for everyone.
   - About on the computer test: layout shift ~0.03 (limit 0.1). Without the early font request, Google's Linux
     machine, which has none of the fonts the stand-ins copy, draws a line or two differently until the font arrives;
     a Mac 0.005, Windows' Arial 0.009.
   - "Minify JavaScript" (orange): ~28 KB of comments; squeezing needs a build tool and changes how every script is
     served, and Google estimates no speed gain.
   - The homepage's "minimize main-thread work": the map on PageSpeed's phone without a graphics chip (lesson 8).
   - "Document request latency: Error" on one run: Google's test lost its own timing record; it clears on a re-run.
13. **What the scores mean for search.** Google ranks on real visitors' Chrome measurements, and the site has too few
   yet ("real users: No Data"), so the performance score is not a ranking input today. SEO was 100 everywhere.
   Accessibility and Agentic browsing are how machines (screen readers, AI agents) read the page: keep them 100.

## Traps in testing it (each cost time on 19 Dec)

- The Mac's display going to sleep makes Chrome treat a test page as hidden, and it then reports no largest paint
  at all: page-check starts Chrome with `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding`.
- A font test must leave the site's font OUT of the list it tries (it is already loaded, so nothing else is ever
  drawn) and must count only what moves in the first screen (a container growing below it moves nothing you see).
- Yapton-type pages (push) take live trains from the stream; screenshots and font tests stop the page's timers or
  the stream first, or the page changes under the test.
- `shared/crossings.json` is fetched from the live site's address: a crossing not pushed yet is "Unknown crossing"
  unless the test serves the local copy (page-check does).
- The Mac's Chrome fetches the page's home-screen app file (manifest) at load and Lighthouse puts it in the
  dependency tree; PageSpeed's Chrome doesn't fetch it. page-check ignores it there.
- A picture offered in several widths reports its width (`naturalWidth`) already divided by the screen's
  sharpness, so a waste sum on it always reads zero: measure a fresh copy of the file it took (page-check does;
  its first version passed everything this way).
- To see the homepage map as Google's machine does, draw WebGL in software: a real off-screen Chrome with
  `--disable-gpu --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader` (headless Chrome on the Mac
  draws no map at all). The local Lighthouse's own phone run multiplies the Mac's work by 4, so compare its numbers
  with each other, not with PageSpeed's.
- A PageSpeed report's request list (`audits['network-requests']`) is the quickest way to see what PageSpeed's
  Chrome actually fetched; strip the `?v=` from the addresses before printing them (the browser tool blocks text
  with query strings).
- More, with the lab kit (`~/rc-data/lab/`: phone-speed runs, font measures, layout and accessibility checks): the
  memory note on verifying the frontend.
