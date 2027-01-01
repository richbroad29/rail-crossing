#!/usr/bin/env node
'use strict';

// Generates every crossing's public files from its definition.
//
// A crossing is defined ONCE, in backend/config/crossings/<id>.json on the backend-v2 branch
// (docs/crossing-definition.md). Its `presentation` block plus a few backend fields, joined by
// its `crossingNumber` to its row in scripts/crossing-list.csv (position, town, council, county,
// country, Network Rail type), are all the website needs; this script writes, for every crossing:
//
//   <id>/index.html           the crossing's page — scripts/templates/crossing-page.html with
//                             its title, description and link-preview tags written into the page
//                             (link previews and search engines do not run the page's code)
//   <id>/manifest.webmanifest its home-screen app file
//
// and, across all crossings:
//
//   shared/crossings.json     the website's settings — only the fields the pages read
//   shared/directory.json     the crossing directory: every road crossing in Great Britain from
//                             scripts/crossing-list.csv (excluded rows left out), the listed live
//                             ones carrying their page id. Read by the homepage and the menu.
//   index.html                the homepage, whole, from scripts/templates/home-page.html
//   manifest.webmanifest      the homepage's app file
//   sitemap.xml, robots.txt   so search engines can find every listed crossing
//
// Asset links in generated pages carry the token already in use (read from index.html), so a
// rebuild alone never forces browsers to re-download unchanged code. When the shared code has
// changed, run scripts/bump-assets.sh as before — it stamps every crossing page.
//
// The stylesheets are written INTO each generated page, squeezed (inlineStyles below): a template names
// them with ordinary <link rel="stylesheet"> lines and this script swaps each for its file's text. So a
// change to shared/*.css reaches the pages only through a rebuild; `--check` fails until then.
//
// Generated files are committed; there is no build step on deploy. Never edit them by hand.
//
// Usage (from the repo root):
//   node scripts/build-crossings.js                 definitions from origin/backend-v2 (git fetch first)
//   node scripts/build-crossings.js --defs <dir>    definitions from a folder, e.g. a backend-v2 worktree
//   node scripts/build-crossings.js --check         write nothing; exit 1 if any file would change

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
// The browser-bar and app-splash colours, read from shared/theme.css (the one list of the site's
// colours), because a <meta name="theme-color"> and a web-app manifest cannot refer to CSS.
const THEME = (() => {
  const css = fs.readFileSync(path.join(ROOT, 'shared', 'theme.css'), 'utf8');
  // A job name points at the palette (`--rc-browser-bar:var(--sea-700)`), so follow var() to the colour.
  const read = (name, seen = 0) => {
    const m = css.match(new RegExp(`--${name}:\\s*([^;]+);`));
    if (!m) throw new Error(`shared/theme.css has no --${name}`);
    const v = m[1].trim(), ref = v.match(/^var\(--([\w-]+)\)$/);
    if (ref && seen < 8) return read(ref[1], seen + 1);
    if (!/^#[0-9A-Fa-f]{6}$/.test(v)) throw new Error(`shared/theme.css --${name} is not a #rrggbb colour: ${v}`);
    return v;
  };
  return { browserBar: read('rc-browser-bar'), appSplash: read('rc-app-splash') };
})();
// The picture a shared link shows (Rich, 1 Jan 2027): a live crossing's own, the map for every other page. Both are made by
// scripts/render-share-images.mjs. The ?v= is the picture's own fingerprint: Facebook and the rest keep a picture by its
// address, so a remade one needs a new address to be fetched. No picture yet for a crossing = the map, and page-check.mjs fails.
const shareTags = (id, name) => {
  const own = id && fs.existsSync(path.join(ROOT, id, 'share.png')), rel = own ? `${id}/share.png` : 'shared/share-map.png';
  const v = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex').slice(0, 10);
  const alt = own ? `Example of the ${name} page on a phone: the barriers are closed, with the time until they open and the next closures`
    : 'Example map of level crossings: green where the barriers are open, red where they are closed';
  return `<meta property="og:image" content="${SITE}/${rel}?v=${v}">\n<meta property="og:image:type" content="image/png">\n` +
    `<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n` +
    `<meta property="og:image:alt" content="${esc(alt)}">\n<meta name="twitter:card" content="summary_large_image">`;
};
const withTheme = t => t.replace(/\{\{themeColor\}\}/g, THEME.browserBar);
const SITE = 'https://railcrossing.uk';
const DEFS_REF = 'origin/backend-v2';
const DEFS_PATH = 'backend/config/crossings';
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const LIST_PATH = path.join(ROOT, 'scripts', 'crossing-list.csv');

const args = process.argv.slice(2);
const argVal = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const CHECK = args.includes('--check');

// ---- definitions -----------------------------------------------------------------------
function loadDefinitions() {
  const dir = argVal('--defs');
  const files = {};
  if (dir) {
    for (const f of fs.readdirSync(dir)) files[f] = fs.readFileSync(path.join(dir, f), 'utf8');
  } else {
    const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' });
    for (const p of git('ls-tree', '--name-only', `${DEFS_REF}:${DEFS_PATH}`).split('\n').filter(Boolean)) {
      files[p] = git('show', `${DEFS_REF}:${DEFS_PATH}/${p}`);
    }
  }
  const defs = {};
  for (const [f, text] of Object.entries(files).sort()) {
    if (!f.endsWith('.json')) continue;
    const id = f.slice(0, -5);
    if (!ID_RE.test(id)) continue;                   // e.g. <id>.timings.json
    defs[id] = JSON.parse(text);
  }
  if (!Object.keys(defs).length) throw new Error('no crossing definitions found');
  return defs;
}

const REQUIRED = ['appName', 'appShortName', 'stationName', 'confidenceWindows'];
function check(id, d) {
  const p = d.presentation;
  if (!p) throw new Error(`${id}: no presentation block`);
  for (const k of REQUIRED) if (p[k] == null) throw new Error(`${id}: presentation.${k} missing`);
  for (const k of ['name', 'road', 'feedbackUrl']) if (!d[k]) throw new Error(`${id}: ${k} missing`);
  if (p.figures) console.warn(`${id}: presentation.figures in the definition is no longer read: a crossing's figures live in scripts/data/crossing-figures.json under its crossing number (remove it from the definition)`);
}

// ---- the crossing list -----------------------------------------------------------------
// scripts/crossing-list.csv: one row per Network Rail crossing number, edited never regenerated
// (.claude/skills/crossing-directory-refresh). RFC 4180: quoted fields may hold commas, quotes
// ("" inside quotes) and newlines.
function parseCsv(text) {
  const rows = []; let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = ''; rows.push(row); row = [];
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows.filter(r => r.length > 1 || r[0]);
  return body.map(r => Object.fromEntries(head.map((h, i) => [h, r[i] == null ? '' : r[i]])));
}
function loadList() {
  const byNumber = {};
  for (const r of parseCsv(fs.readFileSync(LIST_PATH, 'utf8'))) byNumber[r.uid] = r;
  return byNumber;
}

// Every live crossing's row, by its crossing number. The build stops here rather than publish a
// crossing whose identity is missing, unknown, excluded or shared: that is the guard that keeps a
// list refresh from silently dropping or renumbering a live crossing.
function joinList(defs, list) {
  const rows = {}, seen = {};
  for (const [id, d] of Object.entries(defs)) {
    const n = d.crossingNumber == null ? '' : String(d.crossingNumber);
    if (!n) throw new Error(`${id}: crossingNumber missing (its Network Rail crossing number, e.g. Portslade 1950)`);
    const r = list[n];
    if (!r) throw new Error(`${id}: crossing number ${n} is not in scripts/crossing-list.csv`);
    if (r.excluded === 'yes') throw new Error(`${id}: crossing number ${n} is marked excluded in the list (${r.exclude_reason})`);
    if (seen[n]) throw new Error(`${id}: crossing number ${n} is also used by ${seen[n]}`);
    for (const k of ['town', 'local_authority', 'ceremonial_county', 'country', 'lat', 'lon', 'type'])
      if (!r[k]) throw new Error(`${id}: crossing ${n} has no ${k} in the list`);
    seen[n] = id; rows[id] = r;
  }
  return rows;
}

// What locals call the county: the ceremonial county in England, the council in Wales and
// Scotland, where the ceremonial names (Clwyd, Inverness) are legal but not everyday (ticket 09).
const countyOf = r => r.country === 'England' ? r.ceremonial_county : r.local_authority;
// "Boundary Road, Portslade by Sea, Brighton and Hove, East Sussex": the council is shown too when
// it differs from the county, because it is often what people search ("Brighton").
function whereLine(road, r) {
  const parts = [road, r.town];
  if (r.local_authority && r.local_authority !== countyOf(r) && r.local_authority !== r.town) parts.push(r.local_authority);
  parts.push(countyOf(r));
  return parts.filter(Boolean).join(', ');
}

// Network Rail's type codes in plain words. A live crossing of a type not listed here stops the
// build, so the words are written (and checked) when such a crossing launches.
const TYPE_WORDS = {
  'CCTV':   ['MCB-CCTV', 'Barriers lowered by a signaller watching the crossing on CCTV'],
  'MCB/MB': ['MCB', 'Barriers lowered by a signaller who can see the crossing'],
  'MCBR':   ['MCB-R', 'Barriers lowered by a signaller who can see the crossing'],
  'MCBOD':  ['MCB-OD', 'Barriers lowered by the signaller, with obstacle detection checking the crossing is clear'],
  'AHB':    ['AHB', 'Automatic half barriers, lowered by approaching trains'],
  'AHB-X':  ['AHB', 'Automatic half barriers, lowered by approaching trains'],
  'ABCL':   ['ABCL', 'Automatic barriers, checked by the train driver'],
  'ABCL-X': ['ABCL', 'Automatic barriers, checked by the train driver'],
  'AOCLB':  ['AOCL+B', 'Automatic half barriers, checked by the train driver'],
  'AFBCL':  ['AFBCL', 'Automatic full barriers, checked by the train driver']
};
// What happens at each type (keyed by the short code above): the answer to "Why are the barriers at
// <name> down for so long?" (or "How do the barriers work?") on every crossing page. General facts
// only, never another crossing's timings (Rich, 14 Dec 2026: a page shows only its own crossing's
// figures). A page of a type not listed here stops the build, so the words are written (and checked)
// when the first crossing of that type gets a page.
const TYPE_HOW = {
  'MCB-CCTV': 'A signaller watches the crossing on CCTV, lowers full barriers across the whole road and checks it is clear before the train is allowed through. The barriers come down well before the train arrives, so closures last longer than at an automatic crossing.',
  'MCB':      'A signaller who can see the crossing lowers full barriers across the whole road and checks it is clear before the train is allowed through, so closures last longer than at an automatic crossing.',
  'MCB-R':    'A signaller who can see the crossing lowers full barriers across the whole road and checks it is clear before the train is allowed through, so closures last longer than at an automatic crossing.',
  'MCB-OD':   'A signaller lowers full barriers across the whole road, and radar or laser obstacle detection checks it is clear before the train is allowed through, so closures last longer than at an automatic crossing.',
  'AHB':      'The approaching train lowers the barriers automatically. Half barriers close the left-hand side of the road on each side, and the red lights flash until the train has passed. The barriers come down only shortly before the train arrives.',
  'ABCL':     'The approaching train lowers half barriers automatically, and the train driver checks the crossing is clear, so trains slow down on the approach.',
  'AOCL+B':   'The approaching train lowers half barriers automatically, and the train driver checks the crossing is clear, so trains slow down on the approach.',
  'AFBCL':    'The approaching train lowers full barriers automatically, and the train driver checks the crossing is clear.'
};
function typeOf(id, r) {
  const t = TYPE_WORDS[r.type];
  if (!t) throw new Error(`${id}: no plain-words description for Network Rail type ${r.type}; add it to TYPE_WORDS`);
  return t;
}

// The page's own values, generated from definition + list. A definition may override the title
// or description (presentation.pageTitle / .description) when the pattern reads badly.
function pageFacts(id, d, r) {
  const p = d.presentation, county = countyOf(r);
  const [typeCode, typeWords] = typeOf(id, r);
  const fw = figuresOf(d.crossingNumber);
  // With figures, the description answers the question searchers ask ("how long is it down for?")
  // inside the ~155 characters a result shows; without them, the question the page answers.
  const description = p.description || (fw
    ? `When will ${d.name} on ${d.road} next close? It closes about ${fw.perDayN} times a day, usually for ${fw.a} to ${fw.b} minutes. Live times for every train.`
    : `When will the barriers at ${d.name} (${d.road}, ${r.town}, ${county}) next go down? Live predictions from train times and railway signalling.`);
  return {
    pageTitle: p.pageTitle || `${d.name}, ${d.road}: live barrier times`,
    description, where: whereLine(d.road, r), county, typeCode, typeWords, fw
  };
}

// ---- a crossing's figures (Rich, 13 Dec 2026) -------------------------------------------
// scripts/data/crossing-figures.json, keyed by crossing number like crossing-stations.json, so a
// coming-soon crossing can have them as well as a live one (say from a Network Rail barrier log).
// Each block is made by backend/scripts/crossing-figures.js (backend-v2) from the best record of that
// crossing's closures: a real barrier record where there is one, else this app's own record. Every
// number on a page, in its questions, its description and the homepage answer is worded here, from
// the same block, so they can't disagree. A page shows only its own crossing's figures.
// The words are Rich's: closure lengths to the nearest 15 s ("between 2 and 3½ minutes"), averages to
// the nearest whole closure, time closed to the nearest minute, hours as "7am".
const FIGURE_KEYS = ['source', 'from', 'to', 'days', 'daysLineClosed', 'daysNoData', 'downP25Secs', 'downP75Secs',
  'perDay', 'closedSecsPerDay', 'busiestHour', 'busiestHourPerHour', 'busyFrom', 'busyTo', 'busyPerHour'];
// Where the figures come from, in words. A new source stops the build until its words are written here.
const FIGURE_SOURCES = {
  'network-rail': { name: "Network Rail's barrier records", lead: "Figures from Network Rail's barrier records",
    licence: ' Contains public sector information licensed under the <a href="https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/" target="_blank" rel="noopener">Open Government Licence v3.0</a>.' },
  // The crossing's barrier signals in Network Rail's S-Class feed (open data under the Open Government
  // Licence, checked 14 Dec 2026), e.g. Yapton.
  'network-rail-signalling': { name: "Network Rail's signalling data", lead: "Figures from Network Rail's signalling data",
    licence: ' Contains public sector information licensed under the <a href="https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/" target="_blank" rel="noopener">Open Government Licence v3.0</a>.' },
  'app': { name: "this app's record", lead: 'Recorded by this app', licence: '' }
};
const FIGURES = (() => {
  const p = path.join(ROOT, 'scripts', 'data', 'crossing-figures.json');
  const all = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')).crossings : {};
  for (const [n, f] of Object.entries(all)) checkFigures(`crossing ${n}`, f);
  return all;
})();
const figuresOf = n => FIGURES[String(n)] ? figureWords(FIGURES[String(n)]) : null;
function checkFigures(id, f) {
  for (const k of FIGURE_KEYS) if (f[k] == null)
    throw new Error(`${id}: figures.${k} missing in scripts/data/crossing-figures.json. Re-measure with backend/scripts/crossing-figures.js (crossing-directory-refresh skill, part C).`);
  if (!FIGURE_SOURCES[f.source]) throw new Error(`${id}: figures source "${f.source}" has no words; add it to FIGURE_SOURCES`);
}
function minutesWords(secs) {
  const q = Math.round(secs / 15), whole = Math.floor(q / 4), frac = ['', '¼', '½', '¾'][q % 4];
  return whole ? `${whole}${frac}` : (frac || '0');                 // "between ¾ and 2 minutes"
}
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function periodWords(from, to) {          // "1 to 30 November 2026", "15 October to 11 November 2026"
  const [y1, m1, d1] = from.split('-').map(Number), [y2, m2, d2] = to.split('-').map(Number);
  const dm = (d, m) => `${d} ${MONTHS[m - 1]}`;
  if (y1 !== y2) return `${dm(d1, m1)} ${y1} to ${dm(d2, m2)} ${y2}`;
  return `${m1 === m2 ? d1 : dm(d1, m1)} to ${dm(d2, m2)} ${y2}`;
}
const hourWords = h => `${h % 12 || 12}${h % 24 < 12 ? 'am' : 'pm'}`;            // 0 → 12am, 12 → 12pm, 20 → 8pm
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function durationWords(secs) {            // "7 hours 23 minutes"; "7 hours" when the minutes round to 0
  const m = Math.round(secs / 60), h = Math.floor(m / 60);
  return [h && plural(h, 'hour'), m % 60 && plural(m % 60, 'minute')].filter(Boolean).join(' ') || '0 minutes';
}
function figureWords(f) {
  const src = FIGURE_SOURCES[f.source], period = periodWords(f.from, f.to);
  const a = minutesWords(f.downP25Secs), b = minutesWords(f.downP75Secs), perDayN = Math.round(f.perDay);
  const left = [f.daysLineClosed && `${plural(f.daysLineClosed, 'day')} the line was closed`,
    f.daysNoData && `${plural(f.daysNoData, 'day')} with no record`].filter(Boolean);
  const busiestHour = f.busyTo - f.busyFrom > 1          // a run of hours: name the busiest one too (Rich)
    ? ` The busiest hour is ${hourWords(f.busiestHour)} to ${hourWords(f.busiestHour + 1)}, with ${plural(Math.round(f.busiestHourPerHour), 'closure')} on average.` : '';
  return {
    a, b, perDayN, period,
    closedDur: durationWords(f.closedSecsPerDay),
    busyRange: `between ${hourWords(f.busyFrom)} and ${hourWords(f.busyTo)}`,
    busyPerHour: plural(Math.round(f.busyPerHour), 'closure'),
    busiestHour,
    sourceShort: `${src.name}, ${period}`,                                  // for a sentence elsewhere
    creditHtml: src.licence ? `${esc(src.lead)}, ${esc(period)}.${src.licence}` : '',     // a live page's footer
    sourceHtml: `${esc(src.lead)}, ${esc(period)}${left.length ? `, leaving out ${esc(andList(left))}` : ''}.${src.licence}`
  };
}
// What the pages say about a crossing, from its own facts. The figure parts appear only where that crossing has figures.
// c: { name, road, r (its crossing-list row), typeCode, typeWords, station: {st, d}, fw }
const SIGNALLER_TYPES = new Set(['MCB-CCTV', 'MCB', 'MCB-R', 'MCB-OD']);
function whereWords(c) {
  const rest = whereLine(null, c.r);                                   // "Portslade by Sea, Brighton and Hove, East Sussex"
  return c.road ? `${c.name} is ${/^off /i.test(c.road) ? c.road : `on ${c.road}`} in ${rest}.` : `${c.name} is in ${rest}.`;
}
const typeSentence = (c, who) => `${who} has ${c.typeWords.charAt(0).toLowerCase()}${c.typeWords.slice(1)} (Network Rail type ${c.typeCode}).`;
function barriersQuestion(c) {
  if (!TYPE_HOW[c.typeCode]) throw new Error(`${c.name}: no "what happens" words for type ${c.typeCode}; add it to TYPE_HOW`);
  return [SIGNALLER_TYPES.has(c.typeCode) ? `Why are the barriers at ${c.name} down for so long?` : `How do the barriers at ${c.name} work?`,
    TYPE_HOW[c.typeCode]];
}
// A LIVE crossing's About fold (Rich, 29 Dec 2026): under the map, where it is and its type, in one paragraph; how much it
// goes down, in one part (closures a day, time closed a day, how long each lasts, the busiest time); then why, or how the
// barriers work. Not here, because the page says it elsewhere: the nearest station (the next fold) and when it next closes
// (the status box). { intro, qs: [[question, [paragraph, ...]], ...] }; the questions also go into the page's FAQPage data.
function aboutLive(c) {
  const n = c.name, fw = c.fw, qs = [];
  if (fw) qs.push([`How much does ${n} go down?`, [
    `On an average day ${n} closes ${plural(fw.perDayN, 'time')}, for ${fw.closedDur} in total. Half of all closures last between ${fw.a} and ${fw.b} minutes.`,
    `It is busiest ${fw.busyRange}, with ${fw.busyPerHour} an hour on average.${fw.busiestHour}`]]);
  const [q, a] = barriersQuestion(c);
  qs.push([q, [a]]);
  return { intro: `${whereWords(c)} ${typeSentence(c, 'It')}`, qs };
}
const aboutLiveHtml = x => `<p>${esc(x.intro)}</p>` +
  x.qs.map(([q, ps]) => `\n        <h3>${esc(q)}</h3>${ps.map(p => `<p>${esc(p)}</p>`).join('')}`).join('');
// The figures' licence asks for its sentence and a link wherever they are used, or the right to use them ends; it goes in
// the footer, and a source that asks for nothing gets nothing (Rich, 29 Dec 2026: "only if it's required").
const figureCreditHtml = fw => fw && fw.creditHtml ? `<div class="footer footer-credit">${fw.creditHtml}</div>` : '';

// A COMING-SOON page's About block (Rich, 14 Dec 2026): the heading, the map, then these questions, collapsed like the
// homepage's, then the figures' source line. Each is asked the way searchers ask it and answered whole, naming the
// crossing, so a search result or an AI answer can quote it alone; the same text goes into the page's FAQPage data.
function questions(c) {
  const n = c.name, fw = c.fw, qs = [];
  qs.push([`Where is ${n}?`, whereWords(c)]);
  qs.push([`What is the nearest station to ${n}?`,
    `The nearest station to ${n} is ${c.station.st.name}${/station\)?$/i.test(c.station.st.name) ? '' : ' station'}, ${fmtMiles(c.station.d)} away.`]);
  if (fw) {
    const src = ` (${fw.sourceShort})`;
    qs.push([`How long does ${n} stay down for?`, `Half of all closures at ${n} last between ${fw.a} and ${fw.b} minutes${src}.`]);
    qs.push([`How many times a day does ${n} close?`, `${n} closes an average of ${fw.perDayN} times a day${src}.`]);
    qs.push([`How long is ${n} closed each day?`, `${n} is closed for an average of ${fw.closedDur} a day in total${src}.`]);
    qs.push([`When is ${n} busiest?`,
      `On an average day ${n} is busiest ${fw.busyRange}, with ${fw.busyPerHour} an hour on average${src}.${fw.busiestHour}`]);
  }
  qs.push([`What type of level crossing is at ${n.replace(/\s+level crossing$/i, '')}?`,
    typeSentence(c, n)]);
  qs.push(barriersQuestion(c));
  qs.push([`When will ${n} next close?`,
    `railcrossing.uk doesn't show live barrier times for ${n} yet. You can request them at the top of this page: requests help decide which crossings go live next.`]);
  return qs;
}
const questionsHtml = qs => '<div class="cq-list">\n' +
  qs.map(([q, a]) => `      <details class="cq"><summary><h3>${esc(q)}</h3></summary><p>${esc(a)}</p></details>\n`).join('') + '    </div>';
const figureSourceHtml = fw => fw ? `<p class="about-source">${fw.sourceHtml}</p>` : '';
const faqLd = (url, qs) => ({ '@type': 'FAQPage', '@id': `${url}#questions`, url, mainEntity: qs.map(([q, a]) =>
  ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) });

// The site's identity, shared by every page's structured data: one name (the one in every title),
// the other name it goes by, and the logo. Google uses the WebSite block for the site name it shows
// in results and the Organization's logo where it shows one.
const WEBSITE_ID = `${SITE}/#website`, ORG_ID = `${SITE}/#organization`;
const SITE_NAME = 'railcrossing.uk', SITE_ALT_NAME = 'Rail Crossing';
const websiteLd = () => ({ '@type': 'WebSite', '@id': WEBSITE_ID, name: SITE_NAME, alternateName: SITE_ALT_NAME,
  url: `${SITE}/`, publisher: { '@id': ORG_ID } });
const organizationLd = () => ({ '@type': 'Organization', '@id': ORG_ID, name: SITE_NAME, url: `${SITE}/`,
  logo: { '@type': 'ImageObject', url: `${SITE}/shared/icon-512.png`, width: 512, height: 512 } });

// Structured data (burger-menu ticket 12): the page is about a Place that is a level crossing
// (schema.org has no such type; Wikidata Q171448 says it), plus the Home > crossing trail. Every
// value is also visible on the page. `<` is escaped so no value can close the script tag.
function jsonLd(id, d, r, f, qs) {
  const url = `${SITE}/${id}/`;
  const cp = COUNTY_PAGES[f.county];
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebPage', '@id': url, url, name: f.pageTitle, description: f.description,
        isPartOf: { '@id': WEBSITE_ID },
        about: { '@type': 'Place', name: d.name, additionalType: 'https://www.wikidata.org/wiki/Q171448',
          geo: { '@type': 'GeoCoordinates', latitude: Number(r.lat), longitude: Number(r.lon) },
          address: { '@type': 'PostalAddress', streetAddress: d.road, addressLocality: r.town,
            addressRegion: f.county, addressCountry: 'GB' } } },
      websiteLd(),
      organizationLd(),
      breadcrumbLd([['Home', `${SITE}/`], cp && [`${f.county} crossings`, `${SITE}${cp.path}`], [d.name, url]]),
      faqLd(url, qs)
    ]
  }, null, 1).replace(/</g, '\\u003c');
}
const breadcrumbLd = items => ({ '@type': 'BreadcrumbList', itemListElement: items.filter(Boolean)
  .map(([name, item], i) => ({ '@type': 'ListItem', position: i + 1, name, item })) });

// ---- outputs ---------------------------------------------------------------------------
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function page(id, d, r, template) {
  const p = d.presentation, f = pageFacts(id, d, r);
  const vals = {
    id, name: d.name, road: d.road,
    pageTitle: f.pageTitle, description: f.description, appShortName: p.appShortName,
    url: `${SITE}/${id}/`, where: f.where, stationName: p.stationName,
    typeCode: f.typeCode, typeWords: f.typeWords, directoryUrl: `../${directoryUrl}`, crossingNumber: d.crossingNumber
  };
  const localMap = localMapHtml(id, d.name, d.road, r.town, d.crossingNumber, true);
  const cp = COUNTY_PAGES[f.county];
  const me = DIR.find(x => x.n === Number(d.crossingNumber));
  const about = aboutLive({ name: d.name, road: d.road, r, typeCode: f.typeCode, typeWords: f.typeWords, fw: f.fw });
  const raw = { jsonLd: jsonLd(id, d, r, f, about.qs.map(([q, ps]) => [q, ps.join(' ')])), localMap, nearby: me ? nearbyFold(id, me, DIR) : '',
    countyNav: cp ? `<a data-track="county-link: ${esc(id)} page footer" href="${esc(cp.path)}">${esc(f.county)} crossings</a>` : '',
    about: aboutLiveHtml(about), share: shareTags(id, d.name), figureCredit: figureCreditHtml(f.fw) };                    // {{{x}}}: inserted unescaped
  const body = template.replace(/^<!--[\s\S]*?-->\n/, '');     // drop the template's own header
  return body
    .replace(/\{\{\{(\w+)\}\}\}/g, (m, k) => {
      if (!(k in raw)) throw new Error(`template value {{{${k}}}} has no source`);
      return raw[k];
    })
    .replace(/\{\{(\w+)\}\}/g, (m, k) => {
      if (!(k in vals)) throw new Error(`template value {{${k}}} has no source`);
      return esc(vals[k]);
    });
}

// The site's stylesheets, written into each page (PageSpeed, 2026-12-20). A stylesheet the page has to fetch
// holds back its first paint until it arrives: Google's "render-blocking requests" and "network dependency
// tree" fail on any, and on a phone's first visit it cost ~0.12 s. The four files come to ~7 KB compressed, so
// carrying them in every page costs less than the extra round trip did. Squeezed on the way in (comments and
// spare spaces out), since Google also marks unsqueezed styles down; url(...) inside a file is rewritten from
// the file's folder (/shared/) to the site root, because in the page it would be read from the page's folder.
const CSS_SQUEEZED = {};
function squeezeCss(css) {
  // One pass that keeps quoted strings exactly and drops /* comments */ (a comment can hold an apostrophe).
  const parts = []; let code = '';
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') { const end = css.indexOf('*/', i + 2); if (end < 0) throw new Error('unclosed CSS comment'); i = end + 1; code += ' '; continue; }
    if (ch === '"' || ch === "'") {
      let j = i + 1; while (j < css.length && css[j] !== ch) j += css[j] === '\\' ? 2 : 1;
      if (j >= css.length) throw new Error('unclosed CSS string');
      parts.push([code, css.slice(i, j + 1)]); code = ''; i = j; continue;
    }
    code += ch;
  }
  parts.push([code, '']);
  // Spaces are only dropped beside { } ; , and after : (never before it: `a :hover` is not `a:hover`), and never
  // beside + or - (calc() needs them) or between words.
  const tidy = c => c.replace(/\s+/g, ' ').replace(/ ?([{};,]) ?/g, '$1').replace(/: /g, ':');
  return parts.map(([c, str]) => tidy(c) + str).join('').replace(/;}/g, '}').trim();
}
function inlineStyles(html, rel) {
  const out = html.replace(/<link rel="stylesheet" href="((?:\.\.\/)*)shared\/([A-Za-z0-9._-]+\.css)(?:\?v=[^"]*)?">/g, (m, up, name) => {
    if (!CSS_SQUEEZED[name]) {
      const css = fs.readFileSync(path.join(ROOT, 'shared', name), 'utf8')
        .replace(/url\((['"]?)(?!data:|https?:|\/)([^'")]+)\1\)/g, (u, q, p) => `url(${q}${path.posix.join('/shared/', p)}${q})`);
      CSS_SQUEEZED[name] = squeezeCss(css);
    }
    return `<style>${CSS_SQUEEZED[name]}</style>`;
  }).replace(/<\/style>\n<style>/g, '');
  if (/<link rel="stylesheet" href="(?!https?:)/.test(out)) throw new Error(`${rel}: a local stylesheet link the builder could not inline`);
  return out;
}

// The templates' <!-- notes --> are for whoever edits them, not for visitors (PageSpeed, 2026-12-20): they were 2.3 KB
// of a crossing page's 14.5 KB compressed, which took it past the ~14 KB a connection delivers in its first round
// trip, so the rest of the page (the street map picture with it) waited one more. A note alone on its lines goes
// with its line; one inside a line leaves the line's other text.
function dropComments(html) {
  return html.replace(/^[ \t]*<!--(?!\[)[\s\S]*?-->[ \t]*\n/gm, '').replace(/<!--(?!\[)[\s\S]*?-->/g, '');
}

// The local map picture, when scripts/render-local-maps.mjs has made one (ticket 12). NOT lazy: on a
// phone it is the largest thing in the first screen (Google's LCP element), and lazy-loading it
// delays exactly the paint Google times; fetchpriority="high" starts it ahead of the scripts (PageSpeed,
// 2026-12-19). Tapping it opens the homepage map around the crossing (homeMapUrl).
// Offered in three widths (scripts/local-map-sizes.mjs makes the smaller two and says why those), each screen
// taking the first at least as sharp as itself (PageSpeed, 2026-12-20). `sizes` is the picture's width on the
// page: the page column (480 px at most) less 68 px of padding, so 412 px on a wide screen.
const LOCAL_MAP_WIDTHS = [420, 610];      // and the 720 original; scripts/local-map-sizes.mjs makes the same two
// `folded`: a live page's picture sits in its closed About fold, so the browser fetches it when the fold is opened (lazy); a
// coming-soon page's is on the first screen, so it is fetched first.
function localMapHtml(slug, name, road, town, crossingNumber, folded) {
  const lmPath = path.join(ROOT, slug, 'local-map.json');
  if (!fs.existsSync(lmPath) || !fs.existsSync(path.join(ROOT, slug, 'local-map.webp'))) return '';
  const missing = LOCAL_MAP_WIDTHS.filter(w => !fs.existsSync(path.join(ROOT, slug, `local-map-${w}.webp`)));
  if (missing.length) throw new Error(`${slug}: no local-map-${missing.join('/')}.webp: run node scripts/local-map-sizes.mjs ${slug}`);
  const lm = JSON.parse(fs.readFileSync(lmPath, 'utf8'));
  // Stations first, then up to six landmarks, nearest first (as drawn on the picture).
  const near = (lm.stations || []).map(st => `${st} station`).concat(lm.businesses.slice(0, 6).map(b => b.name));
  const alt = `Street map of about ${lm.widthMetres} metres around ${name}${road ? ` on ${road}` : ''}, ${town}` +
    (near.length ? `, with ${andList(near)} nearby.` : '.');
  const srcset = LOCAL_MAP_WIDTHS.map(w => `local-map-${w}.webp ${w}w`).concat('local-map.webp 720w').join(', ');
  const img = `<img src="local-map.webp" srcset="${srcset}" sizes="(max-width: 480px) calc(100vw - 68px), 412px" ` +
    `width="360" height="240" decoding="async" ${folded ? 'loading="lazy"' : 'fetchpriority="high"'} alt="${esc(alt)}">`;
  return `<a class="about-map" data-track="map-link: ${esc(slug)} local map" href="${esc(homeMapUrl(crossingNumber))}" aria-label="${esc(`See ${name} on the map`)}">${img}</a>`;
}
// The homepage map, starting on one crossing: in the middle, highlighted, with 20 km across showing (shared/home.js, startView).
// The street-map picture and the Nearby stations rows link here (Rich, 17 Dec 2026; until then the live train map,
// /map/, which was taken down that day). #map scrolls the homepage to its map.
function homeMapUrl(crossingNumber) {
  const n = Number(crossingNumber);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`homeMapUrl: no crossing number (${crossingNumber})`);
  return `/?crossing=${n}#map`;
}

function manifest(id, d, r) {
  const p = d.presentation, f = pageFacts(id, d, r);
  return `{
  "name": ${JSON.stringify(p.appName)},
  "short_name": ${JSON.stringify(p.appShortName)},
  "description": ${JSON.stringify(f.description)},
  "id": ${JSON.stringify(`/${id}/`)},
  "start_url": "./",
  "scope": "./",
  "display": "standalone",
  "orientation": "portrait",
  "background_color": "${THEME.appSplash}",
  "theme_color": "${THEME.browserBar}",
  "icons": [
    { "src": "../shared/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
    { "src": "../shared/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
    { "src": "../shared/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
  ]
}
`;
}

// The website settings: exactly what the pages read (shared/crossing.js, predict.js, the
// observer). No top-level key other than crossing ids — pages look crossings up by id.
function websiteSettings(defs) {
  const out = {};
  for (const [id, d] of Object.entries(defs)) {
    const p = d.presentation, t = d.timing || {};
    const e = {
      _generated: `From backend/config/crossings/${id}.json by scripts/build-crossings.js. Do not edit; edit the definition and rebuild.`,
      name: d.name,
      road: d.road,
      station: d.ldb && d.ldb.station ? d.ldb.station : null
    };
    // ?debug=1 panel only: the legacy minute-based estimate.
    if (t.closeBefore != null) e.closeBefore = t.closeBefore;
    if (t.openAfter != null) e.openAfter = t.openAfter;
    if (p.debugOpenAfterFreightMins != null) e.openAfterFreight = p.debugOpenAfterFreightMins;
    // Each direction slot, in definition order, as the pages draw it (shared/predict.js
    // setDirections): arrow/marker/colour from presentation.directions, and which board time
    // the feedback picker shows from the backend's directions.<dir>.boardTime. The slot names
    // are the crossing's own; the shared code never names one.
    const look = p.directions || {};
    e.directions = {};
    for (const [slot, dir] of Object.entries(d.directions || {})) {
      e.directions[slot] = { ...(look[slot] || {}) };
      if (dir && dir.boardTime) e.directions[slot].boardTime = dir.boardTime;
    }
    if (p._comment_chain) e._comment_chain = p._comment_chain;
    if (p.chain) e.chain = p.chain;
    if (p._comment_offChainEta) e._comment_offChainEta = p._comment_offChainEta;
    if (p.offChainEta) e.offChainEta = p.offChainEta;
    e.feedbackUrl = d.feedbackUrl;
    // Server push (shared/crossing.js startStream): the page takes changes from GET /crossing/<id>/stream as they
    // happen, polling only while the stream is quiet. Off unless the definition turns it on.
    if (d.push === true) e.push = true;
    if (p._comment_confidenceWindows) e._comment_confidenceWindows = p._comment_confidenceWindows;
    e.confidenceWindows = p.confidenceWindows;
    out[id] = e;
  }
  // Two-space JSON with each berth on one line, as the file has always been laid out.
  return JSON.stringify(out, null, 2)
    .replace(/\{\n\s+"b": [^\[\]]*?\n\s+\}/g, m => m.replace(/\s*\n\s*/g, ' ').replace('{ ', '{').replace(' }', '}'))
    .replace(/\{\n\s+"x": true\n\s+\}/g, '{"x": true}')
    .replace(/\{\n\s+("q1": \d+),\n\s+("med": \d+),\n\s+("q3": \d+)\n\s+\}/g, '{$1, $2, $3}') + '\n';
}

// ---- the homepage (burger-menu tickets 05, 08, 11) ----------------------------------------
// Written whole from scripts/templates/home-page.html. Everything that changes with a launch or a
// list refresh (counts, the live crossings, the sentence naming them) is filled in here, never
// typed, so the page can't go stale.
const REQUEST_URL = 'https://docs.google.com/forms/d/e/1FAIpQLSdlD0Bm0jzDolWCKgJ4S3d8Bu9Pa8FCF6VmENbRcHAYHqzEXQ/viewform';
const shortName = d => d.name.replace(/\s+level crossing$/i, '');
function inPlace(r) {           // "in Brighton and Hove (East Sussex)" / "in Gwynedd"
  const c = countyOf(r);
  return r.local_authority && r.local_authority !== c ? `in ${r.local_authority} (${c})` : `in ${c}`;
}
const andList = xs => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];
// "How long are level crossing barriers down?" on the homepage (2026-12-11): the measured figures of
// the first listed live crossing that has them, written the way its own page writes them, so the
// answer is the app's own data and can't drift from that page.
function downtimeQa(defs) {
  const hit = Object.entries(defs).find(([, d]) => d.presentation.listed !== false && figuresOf(d.crossingNumber));
  let mid = '';
  if (hit) {
    const [id, d] = hit, fw = figuresOf(d.crossingNumber);
    mid = ` At <a href="/${esc(id)}/">${esc(d.name)}</a>, 50% of closures last between ${fw.a} and ${fw.b} minutes, ` +
      `and there are an average of ${fw.perDayN} a day (${esc(fw.sourceShort)}).`;
  }
  return '        <details class="hp-q"><summary><h3>How long are level crossing barriers down?</h3></summary>\n' +
    `          <p>It depends on the crossing and how many trains use it.${mid} Crossings watched by a signaller on camera usually stay down longer than automatic half-barrier crossings.</p>\n` +
    '        </details>\n';
}
function homePage(defs, rows, dirText, dirUrl, template, countyList) {
  const crossings = JSON.parse(dirText).crossings;
  const live = Object.entries(defs).filter(([, d]) => d.presentation.listed !== false);
  const soon = crossings.filter(e => !e.id).length;
  const soonText = soon.toLocaleString('en-GB');
  const liveSentence = live.length === 1
    ? `One so far: ${live[0][1].name}, on ${live[0][1].road} ${inPlace(rows[live[0][0]])}.`
    : `${['', '', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'][live.length] || live.length} so far: ${andList(live.map(([id, d]) => `${d.name} (${rows[id].town})`))}.`;
  const liveAt = live.length <= 3 ? `Live at ${andList(live.map(([, d]) => shortName(d)))}` : `Live at ${live.length} crossings`;
  const description = `See when level crossing barriers will next go down, and for how long. Free live predictions from train times and Network Rail signalling. ${liveAt}, with ${soonText} more crossings across Great Britain coming soon.`;
  // The Live crossings list: real links in the page (crawlable; the screen-reader route), grouped by
  // county past 20 (ticket 05). data-n lets shared/home.js filter it by the search box.
  const rowsLive = live.map(([id, d]) => ({ id, d, r: rows[id], county: countyOf(rows[id]) }))
    .sort((a, b) => a.county.localeCompare(b.county) || a.d.name.localeCompare(b.d.name));
  // data-track: a tap counted in GoatCounter (shared/track.js), named as home.js names a crossing.
  const rowHtml = x => `<a class="pm-row pm-live" data-n="${esc(x.d.crossingNumber)}" data-track="list-tap: ${esc(x.d.name)} (${esc(x.d.road)}, ${esc(x.r.town)}) #${esc(x.d.crossingNumber)}" href="/${esc(x.id)}/"><span class="pm-row-main"><span class="pm-name">${esc(x.d.name)}</span><span class="pm-sub">${esc(x.d.road)}, ${esc(x.r.town)}</span></span><span class="pm-chev" aria-hidden="true">›</span></a>`;
  let body = '', last = null;
  for (const x of rowsLive) {
    if (rowsLive.length > 20 && x.county !== last) { body += `<div class="hp-county">${esc(x.county)}</div>`; last = x.county; }
    body += rowHtml(x);
  }
  const liveList = `      <h2 class="hp-h2" id="liveHdr">Live crossings <span class="hp-count" id="liveCount">${live.length}</span></h2>\n` +
    `      <div id="liveRows">${body}</div>\n      <div class="pm-note" id="liveNone" hidden></div>`;
  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      websiteLd(),
      organizationLd(),
      { '@type': 'WebApplication', name: SITE_NAME, url: `${SITE}/`, applicationCategory: 'TravelApplication',
        operatingSystem: 'Any', description, areaServed: { '@type': 'Country', name: 'United Kingdom' },
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'GBP' }, publisher: { '@id': ORG_ID } }
    ]
  }, null, 1).replace(/</g, '\\u003c');
  const vals = { description, directoryUrl: dirUrl, liveCount: String(live.length), soonCountText: soonText,
    liveSentence, requestUrl: REQUEST_URL };
  const raw = { liveList, jsonLd, countyList, downtimeQa: downtimeQa(defs), share: shareTags() };
  return template.replace(/^<!--[\s\S]*?-->\n/, '')
    .replace(/\{\{\{(\w+)\}\}\}/g, (m, k) => { if (!(k in raw)) throw new Error(`home template {{{${k}}}} has no source`); return raw[k]; })
    .replace(/\{\{(\w+)\}\}/g, (m, k) => { if (!(k in vals)) throw new Error(`home template {{${k}}} has no source`); return esc(vals[k]); });
}
// The homepage's own app file, so "Add as app" can install it on Android as well as iPhone.
const HOME_MANIFEST = `{
  "name": "railcrossing.uk: level crossing barrier times",
  "short_name": "Crossings",
  "description": "When level crossing barriers will next go down, for every train.",
  "id": "/",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "orientation": "portrait",
  "background_color": "${THEME.appSplash}",
  "theme_color": "${THEME.browserBar}",
  "icons": [
    { "src": "shared/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
    { "src": "shared/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
    { "src": "shared/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
  ]
}
`;

// <lastmod> is the day the page's content last changed, never the day of the build: Google uses
// lastmod only from sites where it is consistently accurate. A page whose generated file is
// unchanged keeps the date already in sitemap.xml; a changed (or new) page gets today, London time.
function sitemap(pages, changedPages) {         // pages: [[file, url]]
  const smPath = path.join(ROOT, 'sitemap.xml');
  const old = fs.existsSync(smPath) ? fs.readFileSync(smPath, 'utf8') : '';
  const kept = {};
  for (const m of old.matchAll(/<loc>([^<]+)<\/loc><lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/g)) kept[m[1]] = m[2];
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });     // YYYY-MM-DD
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + pages.map(([file, u]) => `  <url><loc>${u}</loc><lastmod>${changedPages.has(file) || !kept[u] ? today : kept[u]}</lastmod></url>`).join('\n')
    + '\n</urlset>\n';
}

// ---- the crossing directory (burger-menu tickets 06, 07, 08) ------------------------------
// One entry per crossing number. Shown fields: n (number), name, road (null = unnamed: the app
// shows "Name, Town" instead), town, la (council), cc (ceremonial county), country, county (the
// one locals use), lat, lon, id (only on a LISTED live crossing: its page), pg (a coming-soon
// crossing's page where it has one: /<pg>/, the address it keeps when it goes live). Search-only: alt, the
// other names the road goes by (the list's own road where a definition overrides it, its number,
// the other source's name, its Welsh name). A live crossing takes its name and road from its
// definition (ticket 07); an unlisted one stays coming soon.
function directory(defs, rows, list, soonSlugs) {
  const live = {};
  for (const [id, d] of Object.entries(defs)) live[d.crossingNumber] = { id, d };
  const out = [];
  for (const r of Object.values(list)) {
    if (r.excluded === 'yes') continue;
    const L = live[r.uid];
    const listRoad = r.road_relation === 'unnamed' ? null : r.road_relation === 'off' ? `off ${r.road}` : r.road;
    const road = L ? L.d.road : listRoad;
    const alt = [...new Set([listRoad && r.road_relation !== 'off' ? r.road : null, r.road_relation === 'off' ? r.road : null,
      r.road_ref, r.road_alt, r.road_alt_lang].filter(v => v && v !== road))];
    const e = { n: Number(r.uid), name: L ? L.d.name : r.display_name, road, town: r.town,
      la: r.local_authority, cc: r.ceremonial_county, country: r.country, county: countyOf(r),
      lat: Number(Number(r.lat).toFixed(5)), lon: Number(Number(r.lon).toFixed(5)) };
    if (alt.length) e.alt = alt;
    if (L && L.d.presentation.listed !== false) e.id = L.id;
    else if (!L && soonSlugs[r.uid]) e.pg = soonSlugs[r.uid];   // its coming-soon page (not live)
    out.push(e);
  }
  out.sort((a, b) => a.n - b.n);
  const body = out.map(e => JSON.stringify(e)).join(',\n');
  return `{"_licence":"Crossing list: Network Rail, OGL v3. Road and town names: OpenStreetMap contributors, ODbL 1.0 (this file is offered under ODbL). Also OS Open Roads, OS Boundary-Line and ONS built-up areas: Crown copyright and database right 2026, OGL v3.",\n"_generated":"scripts/build-crossings.js from scripts/crossing-list.csv; do not edit",\n"crossings":[\n${body}\n]}\n`;
}
// Pages fetch the directory as shared/directory.json?v=<hash of its content>, so a page and the
// directory it was built with always travel together through Pages' 10-minute cache.
const directoryVersion = text => crypto.createHash('sha1').update(text).digest('hex').slice(0, 10);

const ROBOTS = `User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`;

// ---- pages for coming-soon crossings, and county lists (search plan, 2026-11) -----------------
// Searches are for places, and a crossing without a page can't be found. So each coming-soon
// crossing in SOON_COUNTIES gets a page of fixed facts (where, type, what happens there, nearest
// station, nearby crossings, local map) and a request button, and each county with pages gets a
// list. A crossing's page lives at /<slug>/ from its first day, coming soon or live: a launch must
// never move it, or what search engines have learned about it is lost.
// NO MORE COUNTIES (Rich, 15 Dec 2026): a new crossing page goes up only when its crossing goes live. Google showed these
// 66 for about 8 days, then almost stopped (397 -> 157 -> 14 showings, 26 Nov-13 Dec): nearly all the same words, no figures.
const SOON_COUNTIES = ['East Sussex', 'West Sussex'];
const RESERVED = new Set(['shared', 'map', 'scripts', 'docs', 'crossings', 'backend', 'map-service', 'analysis-data', 'observe', 'about']);
const slugify = s => String(s).toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
// Every crossing's slug, over the WHOLE list (so it never depends on which counties have pages):
// its name ("keymer"); where two share a name, name + town ("carlton-nottingham"); then + number.
function pageSlugs(list) {
  const rs = Object.values(list).filter(r => r.excluded !== 'yes');
  const tally = f => rs.reduce((m, r) => (m[f(r)] = (m[f(r)] || 0) + 1, m), {});
  const one = r => slugify(r.display_name.replace(/\s+level crossing$/i, ''));
  const n1 = tally(one);
  const two = r => n1[one(r)] > 1 || RESERVED.has(one(r)) ? `${one(r)}-${slugify(r.town)}` : one(r);
  const n2 = tally(two);
  const out = {};
  for (const r of rs) out[r.uid] = n2[two(r)] > 1 ? `${two(r)}-${r.uid}` : two(r);
  return out;
}
// A published address must never change. The last build's directory says which coming-soon pages
// exist (pg); a list edit that would move one (say a new crossing now shares its name) stops the build.
function checkSlugsStable(slugs) {
  const p = path.join(ROOT, 'shared', 'directory.json');
  if (!fs.existsSync(p)) return;
  for (const e of JSON.parse(fs.readFileSync(p, 'utf8')).crossings)
    if (e.pg && slugs[e.n] && slugs[e.n] !== e.pg)
      throw new Error(`crossing ${e.n} (${e.name}) is published at /${e.pg}/ but would now be /${slugs[e.n]}/. Keep its address (special-case it in pageSlugs) rather than move a page search engines know.`);
}

const STATIONS = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'data', 'stations.json'), 'utf8')).stations;
function milesBetween(aLat, aLon, bLat, bLon) {
  const R = 3958.8, rad = x => x * Math.PI / 180;
  const dLat = rad(bLat - aLat), dLon = rad(bLon - aLon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const fmtMiles = m => m < 0.1 ? 'under 0.1 miles' : `${m < 10 ? m.toFixed(1) : Math.round(m)} miles`;
function nearestStation(lat, lon) {
  let best = null;
  for (const st of STATIONS) { const d = milesBetween(lat, lon, st.lat, st.lon); if (!best || d < best.d) best = { st, d }; }
  return best;
}
const crossingName = e => /level crossing$/i.test(e.name) ? e.name : `${e.name} Level Crossing`;
const placeOf = e => e.road ? `${e.road}, ${e.town}` : e.town;
const requestUrlFor = e => `${REQUEST_URL}?usp=pp_url&entry.310342749=${encodeURIComponent(e.town || '')}` +
  (e.road ? `&entry.330374812=${encodeURIComponent(e.road)}` : '');    // as shared/finder.js requestUrl()
const pageOf = e => e.id || e.pg ? `/${e.id || e.pg}/` : null;

// A crossing's nearest station: the nearer of the stations either side along the line (as Nearby
// stations lists them, same distance), else the nearest station of all. On all 67 pages of 13 Dec
// 2026 the two are the same station.
function nearestStationOf(n, lat, lon) {
  const ns = NEAR_STATIONS[n];
  const along = ns ? ns.sides.map(sd => stationByCrs.get(sd.station)).filter(Boolean)
    .map(st => ({ st, d: milesBetween(lat, lon, st.lat, st.lon) })).sort((a, b) => a.d - b.d)[0] : null;
  return along || nearestStation(lat, lon);
}

// One row: a crossing with a page is a link (live ones tagged), one without is plain text.
function crossingRow(e, sub, track, dist) {
  const main = `<span class="pm-row-main"><span class="pm-name">${esc(crossingName(e))}</span><span class="pm-sub">${esc(sub)}</span></span>` +
    (dist ? `<span class="pm-dist">${esc(dist)}</span>` : '');
  const href = pageOf(e);
  if (!href) return `<div class="pm-row pm-soon">${main}</div>`;
  return `<a class="pm-row${e.id ? ' pm-live' : ''}" data-track="${esc(track)}" href="${esc(href)}">${main}` +
    `${e.id ? '<span class="pm-tag">Live</span>' : ''}<span class="pm-chev" aria-hidden="true">›</span></a>`;
}

// The station on each side of the crossing along its line, up side first, each "towards" where trains
// going that way commonly finish (scripts/derive-crossing-stations.js, from the timetable). Rows look
// like the nearby crossings'; each opens the homepage map around the crossing (Rich, 17 Dec 2026).
const NEAR_STATIONS = (() => {
  const p = path.join(ROOT, 'scripts', 'data', 'crossing-stations.json');
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')).crossings : {};
})();
const stationByCrs = new Map(STATIONS.map(st => [st.crs, st]));
function nearbyRows(slug, e, all) {
  const ns = NEAR_STATIONS[e.n];
  const stRows = ns ? ns.sides.map(sd => {
    const st = stationByCrs.get(sd.station), to = sd.towards && stationByCrs.get(sd.towards);
    if (!st || (!to && !sd.end)) return '';
    const line2 = to ? `Towards ${to.name}` : 'End of the line';
    const mi = fmtMiles(milesBetween(e.lat, e.lon, st.lat, st.lon)).replace(' miles', ' mi');
    return `<a class="pm-row" data-track="station-tap: ${esc(slug)} -> ${esc(st.crs)}" href="${esc(homeMapUrl(e.n))}"><span class="pm-row-main"><span class="pm-name">${esc(st.name)}</span><span class="pm-sub">${esc(line2)}</span></span><span class="pm-dist">${esc(mi)}</span><span class="pm-chev" aria-hidden="true">›</span></a>`;
  }).join('') : '';
  // The three nearest other crossings, anywhere in Great Britain.
  const nearRows = all.filter(o => o.n !== e.n).map(o => ({ o, d: milesBetween(e.lat, e.lon, o.lat, o.lon) }))
    .sort((a, b) => a.d - b.d).slice(0, 3)
    .map(({ o, d }) => crossingRow(o, placeOf(o), `nearby-page-tap: ${slug} -> ${o.id || o.pg}`, fmtMiles(d).replace(' miles', ' mi'))).join('');
  return { stRows, nearRows };
}
// A coming-soon page's two sections, and a live page's one fold.
function nearbySections(slug, e, all) {
  const { stRows, nearRows } = nearbyRows(slug, e, all);
  const stations = stRows ? `<section class="section" aria-labelledby="stnHdr">\n    <h2 class="about-hdr" id="stnHdr">Nearby stations</h2>\n    <div class="near-list">${stRows}</div>\n  </section>\n  ` : '';
  return stations + `<section class="section" aria-labelledby="nearHdr">\n    <h2 class="about-hdr" id="nearHdr">Nearby crossings</h2>\n    <div class="near-list">${nearRows}</div>\n  </section>`;
}
function nearbyFold(slug, e, all) {
  const { stRows, nearRows } = nearbyRows(slug, e, all);
  return `<details class="fold"><summary><h2>Nearby ${stRows ? 'stations and ' : ''}crossings</h2></summary>\n      <div class="fold-in">` +
    `${stRows ? `<h3>Nearby stations</h3><div class="near-list">${stRows}</div>\n        ` : ''}<h3>Nearby crossings</h3><div class="near-list">${nearRows}</div></div>\n    </details>`;
}

function soonPage(e, r, all, rows, liveSentence, template) {
  const slug = e.pg, name = crossingName(e), place = placeOf(e), county = countyOf(r), url = `${SITE}/${slug}/`;
  const [typeCode, typeWords] = typeOf(slug, r);
  if (!TYPE_HOW[typeCode]) throw new Error(`${slug}: no "what happens" words for type ${typeCode}; add it to TYPE_HOW`);
  const ns = nearestStation(e.lat, e.lon);
  const cp = COUNTY_PAGES[county];
  const pageTitle = `${name}, ${e.town} | railcrossing.uk`;        // the road is in the heading and description: titles past ~60 characters are cut off on a phone
  const description = `${name} is on ${place} (${county}). ${typeWords}. Nearest station: ${ns.st.name}. Live barrier times are coming soon: request them for this crossing.`;
  const nearby = nearbySections(slug, e, all);
  const fw = figuresOf(e.n);
  const qs = questions({ name, road: e.road, r, typeCode, typeWords, station: nearestStationOf(e.n, e.lat, e.lon), fw });
  const jsonLdText = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebPage', '@id': url, url, name: pageTitle, description, isPartOf: { '@id': WEBSITE_ID },
        about: { '@type': 'Place', name, additionalType: 'https://www.wikidata.org/wiki/Q171448',
          geo: { '@type': 'GeoCoordinates', latitude: e.lat, longitude: e.lon },
          address: { '@type': 'PostalAddress', ...(e.road ? { streetAddress: e.road } : {}), addressLocality: e.town,
            addressRegion: county, addressCountry: 'GB' } } },
      websiteLd(), organizationLd(),
      breadcrumbLd([['Home', `${SITE}/`], cp && [`${county} crossings`, `${SITE}${cp.path}`], [name, url]]),
      faqLd(url, qs)
    ]
  }, null, 1).replace(/</g, '\\u003c');
  return fill(template,
    { slug, name, shortName: e.name, place, n: String(e.n), pageTitle, description, url,
      directoryUrl: `../${directoryUrl}`, requestUrl: requestUrlFor(e), where: whereLine(e.road, r),
      typeCode, typeWords, county, countyUrl: cp ? cp.path : '/' },
    { jsonLd: jsonLdText, nearby, liveSentence,
      localMap: localMapHtml(slug, name, e.road, e.town, e.n),
      questions: questionsHtml(qs), figureSource: figureSourceHtml(fw) });
}

function countyPage(county, entries, template) {
  const cp = COUNTY_PAGES[county], url = `${SITE}${cp.path}`;
  const n = entries.length, live = entries.filter(e => e.id);
  const countText = `${n} road level crossing${n === 1 ? '' : 's'}${live.length ? `, ${live.length} live` : ''}`;
  const pageTitle = `Level crossings in ${county}: all ${n} | railcrossing.uk`;
  const description = `All ${n} road level crossings in ${county}, by town: where each one is, what type it is and which are nearby.` +
    (live.length ? ` Live barrier times at ${andList(live.map(e => crossingName(e)))}.` : '');
  const byTown = {};
  for (const e of entries) (byTown[e.town] = byTown[e.town] || []).push(e);
  const groups = `<section class="section county-list">` + Object.keys(byTown).sort((a, b) => a.localeCompare(b)).map(town =>
    `<h2 class="county-town">${esc(town)}</h2>` +
    byTown[town].sort((a, b) => a.name.localeCompare(b.name))
      .map(e => crossingRow(e, e.road || e.town, `county-tap: ${slugify(county)} -> ${e.id || e.pg}`)).join('')).join('\n  ') +
    `</section>`;
  // Only what is true today: the live ones by name. (No "coming soon" line: Rich, 2026-11-23.)
  const liveLine = live.length
    ? `Live barrier times: ${andList(live.map(e => `<a href="/${esc(e.id)}/">${esc(crossingName(e))}</a>`))}.` : '';
  const jsonLdText = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'CollectionPage', '@id': url, url, name: pageTitle, description, isPartOf: { '@id': WEBSITE_ID } },
      websiteLd(), organizationLd(),
      breadcrumbLd([['Home', `${SITE}/`], [`${county} crossings`, url]])
    ]
  }, null, 1).replace(/</g, '\\u003c');
  return fill(template, { county, countySlug: slugify(county), countText, pageTitle, description, url },
    { jsonLd: jsonLdText, groups, liveLine });
}

// {{x}} values are escaped, {{{x}}} blocks inserted as HTML; the template's own header comment goes.
function fill(template, vals, raw) {
  raw = { share: shareTags(), ...raw };
  return template.replace(/^<!--[\s\S]*?-->\n/, '')
    .replace(/\{\{\{(\w+)\}\}\}/g, (m, k) => { if (!(k in raw)) throw new Error(`template value {{{${k}}}} has no source`); return raw[k]; })
    .replace(/\{\{(\w+)\}\}/g, (m, k) => { if (!(k in vals)) throw new Error(`template value {{${k}}} has no source`); return esc(vals[k]); });
}

// The homepage's way in to the county lists.
function countyListHtml(counts) {
  const names = Object.keys(COUNTY_PAGES).sort((a, b) => a.localeCompare(b));
  if (!names.length) return '';
  return `    <section class="hp-sec" id="countyList" aria-labelledby="countyHdr">\n      <h2 class="hp-h2" id="countyHdr">Crossings by county</h2>\n      <div>` +
    names.map(c => `<a class="pm-row" data-track="county-link: homepage" href="${esc(COUNTY_PAGES[c].path)}"><span class="pm-row-main"><span class="pm-name">${esc(c)}</span><span class="pm-sub">${counts[c]} crossings</span></span><span class="pm-chev" aria-hidden="true">›</span></a>`).join('') +
    `</div>\n    </section>`;
}

// ---- /about/ (2026-12-11) ---------------------------------------------------------------
// Why the site exists, how it works and who runs it: the reasons and sources kept off the homepage,
// which is for finding your crossing. Fixed copy in the template; only the shared values come from here.
function aboutPage(template) {
  const url = `${SITE}/about/`;
  const pageTitle = 'About railcrossing.uk: why it exists and how it works';
  const description = 'Why railcrossing.uk predicts level crossing closures: how long barriers split local streets, ' +
    'how the predictions work, who runs it and how to help.';
  const jsonLdText = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'AboutPage', '@id': url, url, name: pageTitle, description, isPartOf: { '@id': WEBSITE_ID },
        about: { '@id': ORG_ID } },
      websiteLd(),
      organizationLd(),
      breadcrumbLd([['Home', `${SITE}/`], ['About', url]])
    ]
  }, null, 1).replace(/</g, '\\u003c');
  return fill(template, { pageTitle, description, url, requestUrl: REQUEST_URL }, { jsonLd: jsonLdText });
}

// ---- main ------------------------------------------------------------------------------
const defs = loadDefinitions();
for (const [id, d] of Object.entries(defs)) check(id, d);
const LIST = loadList();
const rows = joinList(defs, LIST);
// Page addresses. A live crossing's id IS its slug, so its coming-soon page becomes its live page.
const SLUGS = pageSlugs(LIST);
for (const [id, d] of Object.entries(defs))
  if (SLUGS[d.crossingNumber] !== id) throw new Error(`${id}: crossing ${d.crossingNumber}'s page address is /${SLUGS[d.crossingNumber]}/ (its coming-soon page). Name its definition ${SLUGS[d.crossingNumber]}.json so the address doesn't change when it goes live.`);
checkSlugsStable(SLUGS);
// A dark run (listed: false) writes the unvalidated live app at /<id>/. Where the crossing has a
// public coming-soon page that search engines know, that would swap it in silently: stop instead.
for (const [id, d] of Object.entries(defs))
  if (d.presentation.listed === false && (!SOON_COUNTIES || SOON_COUNTIES.includes(countyOf(rows[id]))))
    throw new Error(`${id}: its dark run (listed: false) would replace its public coming-soon page at /${id}/. Decide where the dark run lives before building (crossing-launch skill, Stage 6).`);
const liveNumbers = new Set(Object.values(defs).map(d => String(d.crossingNumber)));
const soonSlugs = {};
for (const r of Object.values(LIST))
  if (r.excluded !== 'yes' && !liveNumbers.has(r.uid) && (!SOON_COUNTIES || SOON_COUNTIES.includes(countyOf(r)))) soonSlugs[r.uid] = SLUGS[r.uid];
const directoryText = directory(defs, rows, LIST, soonSlugs);
const directoryUrl = `shared/directory.json?v=${directoryVersion(directoryText)}`;
const template = withTheme(fs.readFileSync(path.join(__dirname, 'templates', 'crossing-page.html'), 'utf8'));

const token = (fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').match(/shared\/[A-Za-z0-9._-]+\.(?:css|js)\?v=(\d+)/) || [])[1];
// County lists, for every county with at least one crossing page (coming soon or live, listed).
const DIR = JSON.parse(directoryText).crossings;
const COUNTY_PAGES = {}, countyCounts = {};
for (const e of DIR) countyCounts[e.county] = (countyCounts[e.county] || 0) + 1;
for (const e of DIR) if (e.id || e.pg) COUNTY_PAGES[e.county] = { path: `/crossings/${slugify(e.county)}/` };
const writes = {};
for (const [id, d] of Object.entries(defs)) {
  writes[`${id}/index.html`] = page(id, d, rows[id], template);
  writes[`${id}/manifest.webmanifest`] = manifest(id, d, rows[id]);
}
writes['shared/crossings.json'] = websiteSettings(defs);
writes['shared/directory.json'] = directoryText;
const homeTemplate = withTheme(fs.readFileSync(path.join(__dirname, 'templates', 'home-page.html'), 'utf8'));
writes['index.html'] = homePage(defs, rows, directoryText, directoryUrl, homeTemplate, countyListHtml(countyCounts));
const soonTemplate = withTheme(fs.readFileSync(path.join(__dirname, 'templates', 'soon-page.html'), 'utf8'));
const countyTemplate = withTheme(fs.readFileSync(path.join(__dirname, 'templates', 'county-page.html'), 'utf8'));
const listedLive = Object.entries(defs).filter(([, d]) => d.presentation.listed !== false);
const liveSentence = listedLive.length
  ? `It's live at ${andList(listedLive.map(([id, d]) => `<a href="/${esc(id)}/">${esc(d.name)}</a>`))} now.` : '';
for (const e of DIR) if (e.pg) writes[`${e.pg}/index.html`] = soonPage(e, LIST[e.n], DIR, rows, liveSentence, soonTemplate);
for (const c of Object.keys(COUNTY_PAGES))
  writes[`crossings/${slugify(c)}/index.html`] = countyPage(c, DIR.filter(e => e.county === c), countyTemplate);
writes['about/index.html'] = aboutPage(withTheme(fs.readFileSync(path.join(__dirname, 'templates', 'about-page.html'), 'utf8')));
writes['manifest.webmanifest'] = HOME_MANIFEST;
writes['robots.txt'] = ROBOTS;

// Stylesheets into the pages, the templates' notes out of them, then asset stamps on what is still linked.
for (const k of Object.keys(writes)) if (k.endsWith('.html')) writes[k] = dropComments(inlineStyles(writes[k], k));
// Asset stamps: generated pages come out unstamped; give them the token already in use.
const stamp = text => token ? text.replace(/((?:src|href)=")((?:\.\.\/)*(?:shared|map)\/[A-Za-z0-9._-]+\.(?:js|css))(?:\?v=[^"]*)?"/g, `$1$2?v=${token}"`) : text;
for (const k of Object.keys(writes)) if (k.endsWith('.html')) writes[k] = stamp(writes[k]);

// The sitemap last, once each page's final text is known: its dates say which pages changed.
// A new share picture is not a change to the page's content.
const noShare = t => t.replace(/<meta (?:property="og:image|name="twitter:card)[^>]*>\n?/g, '');
const differs = rel => { const full = path.join(ROOT, rel); return !fs.existsSync(full) || noShare(fs.readFileSync(full, 'utf8')) !== noShare(writes[rel]); };
const sitemapPages = [['index.html', `${SITE}/`], ['about/index.html', `${SITE}/about/`]]
  .concat(listedLive.map(([id]) => [`${id}/index.html`, `${SITE}/${id}/`]))
  .concat(DIR.filter(e => e.pg).map(e => [`${e.pg}/index.html`, `${SITE}/${e.pg}/`]))
  .concat(Object.keys(COUNTY_PAGES).sort().map(c => [`crossings/${slugify(c)}/index.html`, `${SITE}${COUNTY_PAGES[c].path}`]));
writes['sitemap.xml'] = sitemap(sitemapPages, new Set(Object.keys(writes).filter(k => k.endsWith('index.html') && differs(k))));

let changed = 0;
for (const [rel, text] of Object.entries(writes)) {
  const full = path.join(ROOT, rel);
  const before = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
  if (before === text) continue;
  changed++;
  console.log(`${CHECK ? 'would change' : 'wrote'}  ${rel}`);
  if (!CHECK) { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); }
}
console.log(`${Object.keys(defs).length} crossing(s), ${changed} file(s) ${CHECK ? 'out of date' : 'written'}${token ? '' : ' — no asset token found: run scripts/bump-assets.sh'}`);
if (CHECK && changed) process.exit(1);
