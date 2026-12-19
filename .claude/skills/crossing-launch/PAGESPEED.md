# The page and PageSpeed: lessons, and the checks before and after launch

Read before Stage 9 step 5 (the page), and before changing anything in `scripts/templates/`, `shared/*.css` or the
page's code. From Rich's PageSpeed (Lighthouse 13.8) reports of 18-19 Dec 2026 and the fixes after them
(main, "PageSpeed fixes" commit). A new crossing's page comes from the same template, so it inherits every
fix below; these are the ways a launch or a page change can still break one.

## The two checks

1. **Before "push": `node .claude/skills/crossing-launch/page-check/page-check.mjs <id> [<id>...]`**, run from the
   main checkout about to be pushed, after the build and after the server deploy (the page talks to the live
   API for its crossing). It serves that checkout itself and checks each new page, the homepage and About at
   Google's phone size and speed. **It must print PASS.** A FAIL names the problem and the fix; never push
   past one. It needs the Mac (Chrome) and ~1 minute a page. Proof it can fail: on the site before the
   fixes it failed 16 of 36 checks, every one a problem PageSpeed had reported.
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
4. **The local map picture is the largest thing on a phone's first screen** (Google's largest-paint element). It
   must exist before launch (`scripts/render-local-maps.mjs --missing`), never lazy; the build marks it
   `fetchpriority="high"` (largest paint 0.3-0.5 s sooner at phone speed; first text ~0.07 s later, which Google
   doesn't score).
5. **Fonts: the page is drawn in the phone's own font, then redrawn when Schibsted Grotesk arrives.** Apple's
   font is nearly its width (the About page moved 0.0008), but Android's Roboto and Windows/Linux Arial-type
   fonts re-wrapped About's text and moved it 0.13-0.17 of the screen (Google's limit 0.1; PageSpeed's own test
   machine: 0.205). `shared/theme.css` carries Roboto and Arial stand-ins sized to Schibsted Grotesk, one per
   weight the stylesheets use; with them nothing moves. **A new `font-weight` in a stylesheet needs its pair**
   (measure with `~/rc-data/lab/fontweights.mjs`; one size for all bold weights still let a 600-weight link wrap
   differently: 0.10). Asking for the font early (`<link rel="preload">`) is on About only, the page whose first
   screen is all text: elsewhere it delayed first text 0.05-0.09 s for nothing.
6. **Nothing from another website in the page head.** The homepage's map stylesheet from unpkg held the whole first
   screen back (PageSpeed: ~0.7 s on a phone). Load another site's file with the code that uses it.
7. **Keep space for whatever arrives later** (the placeholder closure cards; width and height on every picture), so
   nothing below it jumps.
8. **What only PageSpeed shows.** Its test phone has no graphics chip and a simulated network. The homepage map
   blocked it for 2.7 s (performance 68) where the Mac blocks ~0.05 s, and the cost of connecting to another
   website doesn't show on the Mac. Hence check 2.
9. **What the scores mean for search.** Google ranks on real visitors' Chrome measurements, and the site has too few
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
- More, with the lab kit (`~/rc-data/lab/`: phone-speed runs, font measures, layout and accessibility checks): the
  memory note on verifying the frontend.
