// Pre-launch page check: what PageSpeed (Lighthouse) will mark a crossing page down for, tested on the
// locally built site BEFORE "push", so a new crossing's page is right first time (PageSpeed review,
// 2026-12-19; the lessons are in ../PAGESPEED.md).
//
//   node .claude/skills/crossing-launch/page-check/page-check.mjs <id> [<id>...] [--root <checkout>]
//
// Run it from the main checkout the release will push, after `node scripts/build-crossings.js` and after the
// server deploy (the page talks to the live API for its crossing). It serves that checkout itself on a free
// local port and checks each `/<id>/` page, the homepage and the About page. Every check prints PASS or FAIL with its
// numbers; the exit code is 1 if anything failed. Needs Google Chrome (Mac) and Node 22+. Takes ~1 min a page.
//
// It also runs Google's own test, Lighthouse 13.8 (the version PageSpeed runs, 2026-12), on every page as a phone and
// as a computer, and fails on the insights PageSpeed marked red on 2026-12-20 (render-blocking requests, network
// dependency tree beyond the site's font, minify CSS, image delivery). Install it once on the Mac (Google's package from npm, ~96 MB, uses
// the Chrome already there):
//   mkdir -p ~/rc-data/lab/lh && cd ~/rc-data/lab/lh && npm init -y >/dev/null && npm install --ignore-scripts lighthouse@13.8.0
// (or point LH_DIR at another install). PageSpeed's own copy runs on Linux, where Chrome reports a picture's size
// on the page WITHOUT the screen's sharpness; the Mac's counts it, so the picture check below does PageSpeed's sum
// itself rather than trust the local Lighthouse on that one.
//
// What it does NOT reproduce: PageSpeed's own phone (no graphics chip, simulated network), so the homepage
// map's blocking time and the cost of connecting to other websites are not measured here
// (PAGESPEED.md, lesson 8). Nor "use efficient cache lifetimes": GitHub Pages gives
// every file 10 minutes and cannot be changed (PAGESPEED.md); it is reported, not failed.
import http from 'node:http';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, statSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { join, extname, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';

const args = process.argv.slice(2);
const rootAt = args.indexOf('--root');
const ROOT = resolve(rootAt >= 0 ? args.splice(rootAt, 2)[1] : '.');
const IDS = args.filter((a) => !a.startsWith('--'));
if (!IDS.length || !existsSync(join(ROOT, 'shared/theme.css'))) {
  console.error('usage: node page-check.mjs <id> [<id>...] [--root <main checkout>]   (run from the checkout to push)');
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const UA = 'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const PHONE = { width: 412, height: 823, deviceScaleFactor: 1.75, mobile: true };   // PageSpeed's test phone
const COMPUTER = { width: 1350, height: 940, deviceScaleFactor: 1, mobile: false };   // and its computer
const results = [];
const report = (page, name, ok, detail) => { results.push(ok); console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(44)} ${detail}`); };

// ---- a static server for the checkout (no python, no port clashes) ----
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
  '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json', '.xml': 'application/xml', '.txt': 'text/plain' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  let f = join(ROOT, p);
  if (!f.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
  if (!existsSync(f)) { res.writeHead(404); return res.end('not found'); }
  // As GitHub Pages serves it: text compressed, every file good for 10 minutes.
  const type = TYPES[extname(f)] || 'application/octet-stream', h = { 'Content-Type': type, 'Cache-Control': 'max-age=600' };
  let body = readFileSync(f);
  if (/text|javascript|json|svg|xml|manifest/.test(type) && /gzip/.test(req.headers['accept-encoding'] || '')) { body = zlib.gzipSync(body); h['Content-Encoding'] = 'gzip'; }
  res.writeHead(200, h);
  res.end(body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ---- Chrome over DevTools ----
async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { if (ws.readyState === 1) return res(); ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map(); const listeners = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { const { res, rej } = pending.get(d.id); pending.delete(d.id); d.error ? rej(new Error(d.error.message)) : res(d.result); }
    else listeners.forEach((l) => l(d)); };
  return { send: (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); }),
    on: (fn) => listeners.push(fn), close: () => ws.close() };
}
// A real (off-screen, not headless) Chrome, so the homepage map draws; a fresh profile = cold cache.
async function chrome() {
  const port = 9400 + Math.floor(Math.random() * 500);
  const profile = mkdtempSync(join(tmpdir(), 'rc-pagecheck-'));
  // The two --disable-* switches keep the page "visible" when the Mac's display is asleep or the window is covered:
  // otherwise Chrome marks it hidden and reports no largest paint at all (19 Dec 2026, display off at 22:23).
  const proc = spawn(CHROME, ['--window-position=-4000,0', '--window-size=500,900', '--no-first-run', '--no-default-browser-check',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--remote-debugging-port=' + port, '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
  let ok; for (let i = 0; i < 60 && !ok; i++) { try { ok = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(250); } }
  if (!ok) throw new Error('Chrome did not start');
  const tab = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page');
  const c = await cdp(tab.webSocketDebuggerUrl);
  c.quit = async () => { c.close(); proc.kill(); await sleep(400); rmSync(profile, { recursive: true, force: true }); };
  return c;
}

// Load a page as Google's phone would get it. The live API refuses a localhost page (CORS), so its GETs are
// fetched here and handed over with their real status; its push stream is failed on purpose (tested by the
// release check instead); the site's own absolute https://railcrossing.uk/shared/ files come from this checkout
// (a crossing not yet pushed is not in the live crossings.json). Analytics and the feedback Sheet are blocked.
async function load(c, path, { slow = true, wait = 12000 } = {}) {
  const api = [], errors = [], reqs = new Map();
  c.on(async (d) => {
    if (d.method === 'Network.requestWillBeSent') reqs.set(d.params.requestId, d.params.request.url);
    if (d.method === 'Runtime.exceptionThrown') errors.push('script error: ' + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text).split('\n')[0]);
    if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error' && !/\/stream|zgo\.at|goatcounter|script\.google/.test(d.params.entry.url || '')) errors.push(d.params.entry.text + ' ' + (d.params.entry.url || ''));
    if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errors.push('console: ' + d.params.args.map((a) => a.value ?? a.description).join(' '));
    if (d.method !== 'Fetch.requestPaused') return;
    const u = d.params.request.url, rid = d.params.requestId;
    if (u.startsWith('https://railcrossing.uk/shared/')) {
      const f = join(ROOT, u.slice('https://railcrossing.uk'.length).split('?')[0]);
      return c.send('Fetch.fulfillRequest', { requestId: rid, responseCode: existsSync(f) ? 200 : 404, body: existsSync(f) ? readFileSync(f).toString('base64') : '',
        responseHeaders: [{ name: 'Content-Type', value: TYPES[extname(f)] || 'application/octet-stream' }, { name: 'Access-Control-Allow-Origin', value: '*' }] }).catch(() => {});
    }
    if (/\/stream/.test(u)) return c.send('Fetch.failRequest', { requestId: rid, errorReason: 'Failed' }).catch(() => {});
    try {
      const r = await fetch(u); const body = Buffer.from(await r.arrayBuffer());
      api.push([u.replace('https://api.railcrossing.uk', '').split('?')[0], r.status]);
      await c.send('Fetch.fulfillRequest', { requestId: rid, responseCode: r.status, body: body.toString('base64'),
        responseHeaders: [{ name: 'Content-Type', value: r.headers.get('content-type') || 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }] });
    } catch { c.send('Fetch.failRequest', { requestId: rid, errorReason: 'Failed' }).catch(() => {}); }
  });
  await c.send('Page.enable'); await c.send('Runtime.enable'); await c.send('Log.enable'); await c.send('Network.enable');
  await c.send('Network.setCacheDisabled', { cacheDisabled: true });
  await c.send('Network.setBlockedURLs', { urls: ['*gc.zgo.at*', '*goatcounter*', '*script.google.com*', '*googleusercontent.com*'] });
  await c.send('Fetch.enable', { patterns: [{ urlPattern: 'https://api.railcrossing.uk/*' }, { urlPattern: 'https://railcrossing.uk/shared/*' }] });
  await c.send('Emulation.setDeviceMetricsOverride', PHONE);
  await c.send('Emulation.setUserAgentOverride', { userAgent: UA, platform: 'Android' });
  if (slow) {   // Lighthouse's "Slow 4G" and a CPU 4x slower
    await c.send('Network.emulateNetworkConditions', { offline: false, latency: 562.5, downloadThroughput: 1474.56 * 128, uploadThroughput: 675 * 128 });
    await c.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  }
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: `(function(){ var L = window.__pc = { cls:0, shifts:[], lcp:0 };
    try { new PerformanceObserver(function(l){ l.getEntries().forEach(function(e){ if(!e.hadRecentInput){ L.cls += e.value;
      L.shifts.push((e.sources||[]).map(function(s){ var n=s.node&&(s.node.nodeType===1?s.node:s.node.parentElement); return n ? n.tagName.toLowerCase()+(n.id?'#'+n.id:'')+(typeof n.className==='string'&&n.className?'.'+n.className.split(' ')[0]:'') : '?'; }).join(',')+' '+e.value.toFixed(3)); } }); }).observe({ type:'layout-shift', buffered:true }); } catch(e){}
    try { new PerformanceObserver(function(l){ l.getEntries().forEach(function(e){ L.lcp = Math.round(e.startTime); }); }).observe({ type:'largest-contentful-paint', buffered:true }); } catch(e){}
  })();` });
  await c.send('Page.navigate', { url: BASE + path });
  await sleep(wait);
  return { api, errors };
}
const ev = async (c, expression) => (await c.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;

// ---- the checks ----
const theme = readFileSync(join(ROOT, 'shared/theme.css'), 'utf8');
const isLive = (html) => /id="statusCard"/.test(html);
// Where a live crossing's figures come from (by crossing number, which the page's map picture links to).
const figureSource = (html) => (JSON.parse(readFileSync(join(ROOT, 'scripts/data/crossing-figures.json'), 'utf8')).crossings[(html.match(/class="about-map"[^>]*\?crossing=(\d+)/) || [])[1]] || {}).source;

// The status box, with every message it can show, at every phone width: one height, nothing cut off or spilling out, and
// the page never wider than the phone. The page's own functions write the messages (crossing.js).
const BOX_LINES = [
  ['OPEN', ['Closing in', '23h 59m'], ['Closed for', '10m 40s']], ['OPEN', ['Closing in', '59m 59s'], ['Closed for', 'under a minute']],
  ['OPEN', ['Closing around', '10:26']], ['OPEN', ['Next train not yet seen']], ['OPEN', ['No more closures expected today']],
  ['OPEN', ['Closing in', '12m 30s', 'or more'], ['Train slower than expected'], 1], ['CLOSING_SOON', ['Closing in', '1m 29s'], ['Closed for', '10m 40s']],
  ['CLOSING_SOON', ['Closing in', '1m 29s', 'or more'], ['Waiting for the train ahead'], 1], ['CLOSING_SOON', ['Train slower than expected']],
  ['CLOSING_SOON', ['Expected at', '18:53'], ['Open again in', '10m 24s']], ['CLOSED', ['Opening in', '10m 36s'], ['Open for', '13h 44m']],
  ['OPEN', ['Closing in', '12m 30s'], { more: 'Train slower than expected' }], ['CLOSED', ['Opening in', '10m 36s'], { more: 'Train slower than expected' }],
  ['CLOSED', ['Opening in', '10m 36s'], ['Open until around', '10:26']], ['CLOSED', ['Opening once the train is clear']], ['CLOSED', ['Opening any moment']],
  ['CLOSED', ['No train expected \u2014 opening time unknown'], null, 1], [null, ['Network Rail data is unavailable']], [null, ['Can\u2019t reach the train data. Retrying\u2026']]];
async function statusBoxCheck(path) {
  const c = await chrome();
  try {
    await c.send('Network.enable');
    await c.send('Network.setBlockedURLs', { urls: ['*gc.zgo.at*', '*api.railcrossing.uk*', '*script.google.com*'] });
    await c.send('Page.enable'); await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { ...PHONE, width: 390 });
    await c.send('Page.navigate', { url: BASE + path }); await sleep(3500);
    await ev(c, 'document.fonts.ready.then(() => 1)');
    // Stop the page's own redraws, so only this check writes in the box.
    await ev(c, `(() => { const top = setTimeout(() => {}, 0); for (let i = 0; i <= top + 1000; i++) { clearTimeout(i); clearInterval(i); } updateStatus = () => {}; showNoLiveData = () => {}; return 1; })()`);
    const bad = [], heights = [];
    for (const width of [320, 340, 360, 375, 390, 412, 430]) {
      await c.send('Emulation.setDeviceMetricsOverride', { ...PHONE, width }); await sleep(250);
      const r = JSON.parse(await ev(c, `JSON.stringify((() => { const q = (s) => document.querySelector(s), card = q('#statusCard'), out = [];
        for (const [st, when, then, long] of ${JSON.stringify(BOX_LINES)}) {
          setSign(st); setStatusTone(st || 'NONE'); card.classList.remove('st-long'); if (long) card.classList.add('st-long');
          q('#statusTitle').textContent = st ? PREDICT.stateLabel(st) : 'NO LIVE DATA'; setLine('statusMsg', when); setLine('statusSub', then);
          const box = card.getBoundingClientRect(), sign = q('#barrierWrap').getBoundingClientRect(), t = q('#statusTitle');
          const spill = ['#statusTitle', '#statusMsg', '#statusSub', '.status-note'].filter(s => { const e = q(s); if (!e) return false; const b = e.getBoundingClientRect(); return e.scrollWidth > e.clientWidth + 1 || b.bottom > box.bottom - 8 || (s !== '#statusTitle' && b.right > sign.left + 1); });
          const more = q('.status-more'); if (more && more.offsetTop > q('.status-fig').offsetTop + 4 && innerWidth >= 360) spill.push('"or more" on a line of its own');
          out.push([Math.round(box.height * 10) / 10, spill, when.concat(then && then.more ? ['or more', then.more] : then || []).join(' '), document.documentElement.scrollWidth]);
        } return out; })())`));
      const h = [...new Set(r.map((x) => x[0]))];
      heights.push(width + ': ' + h.join('/'));
      if (h.length > 1) bad.push(`${width}px: heights ${h.join(', ')} (taller: "${r.filter((x) => x[0] === Math.max(...h)).map((x) => x[2]).join('", "')}")`);
      for (const x of r) { if (x[1].length) bad.push(`${width}px: ${x[1].join(' ')} does not fit with "${x[2]}"`); if (x[3] > width) bad.push(`${width}px: the page is ${x[3]} wide`); }
    }
    report(path, `status box: one height for all ${BOX_LINES.length} messages, nothing cut`, !bad.length, bad.length ? [...new Set(bad)].slice(0, 5).join(' | ') : 'px at each width ' + heights.join(', '));
  } finally { await c.quit(); }
}

function staticChecks(path) {
  const html = readFileSync(join(ROOT, path === '/' ? 'index.html' : path.slice(1) + 'index.html'), 'utf8');
  const head = html.split('</head>')[0];
  const offsite = [...head.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map((m) => m[0]).filter((l) => /href="https?:/.test(l));
  report(path, 'no stylesheet from another site in the head', !offsite.length, offsite.length ? offsite.join(' ') : '(they hold back the first screen)');
  // 2026-12-20: Google fails "render-blocking requests" on ANY stylesheet the page must fetch before it can draw,
  // and "network dependency tree" on anything important fetched behind the page (stylesheets, the font, scripts).
  const linked = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map((m) => m[0]).filter((l) => !/href="https?:/.test(l));
  report(path, 'styles written into the page, none to fetch', !linked.length && /<style>/.test(head),
    linked.length ? linked.join(' ') + ' (build-crossings.js inlines shared/*.css: rebuild)' : '');
  // The page should arrive in one round trip: a connection's first flight carries ~14.6 KB, response headers
  // included, and whatever is beyond it waits one more round trip (on Google's phone the street map came 0.6 s
  // later when a crossing page was 14.6 KB compressed, 2026-12-20). Compressed here as a server would.
  const gz = zlib.gzipSync(Buffer.from(html)).length;
  report(path, 'page fits the first round trip (under 14 KB compressed)', gz < 14000, `${(gz / 1024).toFixed(1)} KB` + (gz < 14000 ? '' : ': trim the page (template notes are dropped by the build; long lists?)'));
  const blocking = [...html.matchAll(/<script\b[^>]*\bsrc="[^"]*"[^>]*>/g)].map((m) => m[0]).filter((t) => !/\b(defer|async)\b/.test(t));
  report(path, 'scripts run once the page is read (defer)', !blocking.length, blocking.length ? blocking.join(' ') + ' (add defer; inline calls into them go in DOMContentLoaded)' : '');
  // The site's font is NOT asked for early: Chrome holds the first paint for a preloaded font (0.09-0.15 s at phone
  // speed, 2026-12-20, low priority too) and it arrived only ~0.03 s sooner. It is the one item left in Google's
  // dependency tree, by choice (PAGESPEED.md).
  const pre = [...head.matchAll(/<link[^>]+rel="preload"[^>]*>/g)].map((m) => m[0]).filter((l) => /as="font"/.test(l));
  report(path, 'no font asked for early (it holds the first paint)', !pre.length, pre.join(' '));
  // The picture a shared link shows: a live crossing's own, the map anywhere else (Rich, 1 Jan 2027). Facebook and WhatsApp
  // crop any other shape, and keep a picture by its address, so the address carries the picture's fingerprint.
  const og = (head.match(/property="og:image" content="https:\/\/railcrossing\.uk\/([^"?]+)\?v=(\w+)"/) || []).slice(1);
  const wantPic = isLive(html) ? path.slice(1) + 'share.png' : 'shared/share-map.png';
  const pic = og[0] && existsSync(join(ROOT, og[0])) ? readFileSync(join(ROOT, og[0])) : null;
  const picWrong = !pic ? 'missing' : og[0] !== wantPic ? `${og[0]}, not ${wantPic}` : pic.readUInt32BE(16) !== 1200 || pic.readUInt32BE(20) !== 630 ? 'not 1200 x 630'
    : pic.length > 300000 ? 'over 300 KB' : createHash('sha256').update(pic).digest('hex').slice(0, 10) !== og[1] ? 'remade since the pages were built'
    : !/name="twitter:card" content="summary_large_image"/.test(head) ? 'twitter:card is not summary_large_image' : '';
  report(path, 'the picture a shared link shows', !picWrong, picWrong ? `${picWrong}: node scripts/render-share-images.mjs${isLive(html) ? path.replace(/\//g, ' ').trimEnd() : ''}, then rebuild` : `${og[0]}, ${Math.round(pic.length / 1024)} KB`);
  if (IDS.some((id) => path === `/${id}/`)) {   // crossing pages only
    const img = (html.match(/<img src="local-map\.webp"[^>]*>/) || [])[0];
    // On a live page the picture is in the closed About fold, so it is fetched when that opens; on a coming-soon page it
    // is on the first screen, so it is fetched first.
    const live = isLive(html);
    report(path, live ? 'local map picture: present, fetched when its fold opens' : 'local map picture: present, early, not lazy',
      !!img && /loading="lazy"/.test(img) === live && /fetchpriority="high"/.test(img) !== live,
      img ? (img.match(/(?:fetchpriority|loading)="\w+"/g) || ['neither']).join(' ') : 'missing: node scripts/render-local-maps.mjs --missing, then rebuild');
    if (live) {
      // The page every live crossing has (Rich, 29 Dec 2026).
      const has = { 'status box': /id="statusTitle"[\s\S]*id="statusMsg"[\s\S]*id="statusSub"/, 'sign': /id="signShape"/, 'closures list': /id="closureList"/,
        'About fold with its map': /<details class="fold"><summary><h2>About [^<]+<\/h2><\/summary>\s*<div class="fold-in"><a class="about-map"/,
        'Nearby fold': /<details class="fold"><summary><h2>Nearby (?:stations and )?crossings<\/h2>/, 'How it works fold': /<details class="fold"><summary><h2>How it works<\/h2>/ };
      const wrong = Object.keys(has).filter((k) => !has[k].test(html));
      const folds = (html.match(/<details class="fold"/g) || []).length, buttons = (html.match(/class="setup-btn/g) || []).length;
      if (folds !== 3) wrong.push(folds + ' folds, not 3');
      if (buttons !== 2) wrong.push(buttons + ' buttons under them, not 2');
      report(path, 'the live crossing page: box, sign, list, 3 folds, 2 buttons', !wrong.length, wrong.length ? 'missing or wrong: ' + wrong.join(', ') + ' (rebuild from the current template)' : '');
      // Figures from Network Rail's records carry their licence's words, or may not be used.
      const nr = /How much does [^<]+ go down\?/.test(html), credit = (html.match(/class="footer footer-credit">([^<]*)/) || [])[1];
      report(path, 'its figures, and where they are from', !nr || !!credit || figureSource(html) === 'app', nr ? credit || (figureSource(html) === 'app' ? 'our own record: no credit needed' : 'no credit in the footer') : 'no figures yet');
    }
    const set = img ? [...(img.match(/srcset="([^"]*)"/) || ['', ''])[1].matchAll(/([\w.-]+\.webp) (\d+)w/g)].map((m) => [m[1], +m[2]]) : [];
    const absent = set.filter(([f]) => !existsSync(join(ROOT, path.slice(1), f))).map(([f]) => f);
    report(path, 'local map picture offered at 420, 610 and 720 wide', set.map(([, w]) => w).join() === '420,610,720' && !absent.length && /sizes="/.test(img || ''),
      absent.length ? 'missing ' + absent.join(', ') + ': node scripts/local-map-sizes.mjs' + path.replace(/\//g, ' ') : set.map(([f, w]) => w).join(', ') || 'no srcset');
  }
}

// Google's "improve image delivery", as PageSpeed counts it: a picture's pixels beyond its place on the page are
// waste, its place measured in CSS pixels (the Linux Chrome PageSpeed runs does not count the screen's sharpness),
// as a share of the file; more than 4 KB fails, or 12 KB when the page offers widths (srcset). Run on the page as
// loaded, so it is the copy Chrome actually took.
// The file's own pixels come from a fresh copy of it: a picture with widths on offer reports its width already
// divided by the screen's sharpness (naturalWidth), which would hide every byte of waste (caught 2026-12-20).
const imageWaste = `(async () => JSON.stringify(await Promise.all([...document.images].filter(i => i.complete && i.naturalWidth && i.clientWidth && !/\\.svg/.test(i.currentSrc)).map(async i => {
  const own = await new Promise(res => { const im = new Image(); im.onload = () => res([im.naturalWidth, im.naturalHeight]); im.onerror = () => res([0, 0]); im.src = i.currentSrc; });
  const e = performance.getEntriesByName(i.currentSrc)[0] || {}; const bytes = Math.min(e.decodedBodySize || 0, e.encodedBodySize || e.decodedBodySize || 0);
  const ratio = own[0] ? 1 - (i.clientWidth * i.clientHeight) / (own[0] * own[1]) : 0;
  const allowed = (i.srcset || i.closest('picture')) ? 12288 : 4096;
  return { src: i.currentSrc.split('/').pop(), shown: i.clientWidth + 'x' + i.clientHeight, file: own.join('x'), bytes, waste: Math.round(Math.max(0, ratio) * bytes), allowed };
}))))()`;
function imageReport(path, who, list) {
  const bad = list.filter((x) => x.waste > x.allowed);
  report(path, `pictures no bigger than their place: ${who}`, !bad.length,
    (bad.length ? bad : list).map((x) => `${x.src} ${x.file} (${(x.bytes / 1024).toFixed(1)} KB) shown ${x.shown}: ${(x.waste / 1024).toFixed(1)} KB spare, ${(x.allowed / 1024).toFixed(0)} allowed`).join(' | ') || '(no pictures)');
  if (list.some((x) => !x.bytes || x.file === '0x0')) report(path, `pictures measured: ${who}`, false, 'a picture\'s size or bytes could not be read');
}

// ---- Google's own test (Lighthouse 13.8) on the page, as a phone and as a computer ----
const LH_DIR = process.env.LH_DIR || join(process.env.HOME, 'rc-data/lab/lh');
let LH = null;
async function lighthouseLoad() {
  if (LH) return LH;
  const req = createRequire(join(LH_DIR, 'package.json'));
  let lighthouse, launcher, desktop;
  try {
    lighthouse = (await import(req.resolve('lighthouse'))).default;
    launcher = await import(req.resolve('chrome-launcher'));
    desktop = (await import(join(dirname(req.resolve('lighthouse')), 'config/desktop-config.js'))).default;
  } catch { return (LH = { missing: true }); }
  const version = JSON.parse(readFileSync(join(dirname(req.resolve('lighthouse')), '..', 'package.json'), 'utf8')).version;
  return (LH = { lighthouse, launcher, desktop, version });
}
// What must pass. The dependency tree may hold only the site's font (kept, by choice: see the font check above), the
// live stream (PageSpeed lists the page's push connection, /…/stream, on pages that open one; it IS the live data,
// so it stays; this run blocks the live server, so it never sees it), and the home-screen app file (manifest), which
// the Mac's Chrome fetches at load and the Chrome PageSpeed runs does not (no such request in its 2026-12-20 report).
const MUST = ['render-blocking-insight', 'network-dependency-tree-insight', 'unminified-css', 'image-delivery-insight'];
async function googleTest(path) {
  const lh = await lighthouseLoad();
  if (lh.missing) return report(path, 'Google\'s own test (Lighthouse)', false, `not installed in ${LH_DIR}: see the install line at the top of page-check.mjs`);
  const chrome = await lh.launcher.launch({ chromePath: CHROME, chromeFlags: ['--headless=new', '--no-first-run'] });
  try {
    for (const [who, config] of [['phone', undefined], ['computer', lh.desktop]]) {
      const r = await lh.lighthouse(BASE + path, { port: chrome.port, output: 'json', logLevel: 'error', onlyCategories: ['performance'],
        blockedUrlPatterns: ['*api.railcrossing.uk*', '*gc.zgo.at*', '*goatcounter*', '*script.google.com*', '*googleusercontent.com*', '*unpkg.com*', '*openfreemap*'] }, config);
      const A = r.lhr.audits, failing = [];
      for (const id of MUST) {
        const a = A[id];
        if (!a) { failing.push(id + ' (not in this Lighthouse)'); continue; }
        if (a.score === null || a.score >= 0.9) continue;
        if (id === 'network-dependency-tree-insight') {
          const urls = []; const walk = (ch) => { for (const v of Object.values(ch || {})) { urls.push(v.url || ''); walk(v.children); } };
          walk(a.details?.items?.[0]?.value?.chains);
          const real = urls.filter((u) => u.replace(BASE, '') !== path && !/\.webmanifest$/.test(u) && !/\/shared\/fonts\/schibsted-grotesk-latin(-ext)?\.woff2$/.test(u) && !/^https:\/\/api\.railcrossing\.uk\/.*\/stream$/.test(u.split('?')[0]));
          if (real.length) failing.push('dependency tree: ' + real.map((u) => u.replace(BASE, '')).join(', '));
          continue;
        }
        failing.push(a.title + ': ' + (a.details?.items || []).slice(0, 3).map((it) => (it.url || '').replace(BASE, '')).join(', '));
      }
      const cache = A['cache-insight'], js = A['unminified-javascript'];
      report(path, `Google's own test, ${who} (Lighthouse ${lh.version})`, !failing.length, failing.length ? failing.join(' | ') :
        `perf ${Math.round(r.lhr.categories.performance.score * 100)}; not failed here: cache lifetimes ${cache?.score === 0 ? 'RED' : cache?.score < 0.9 ? 'orange' : 'ok'} (GitHub's 10 min), minify JavaScript ${js?.score < 0.9 ? 'orange' : 'ok'}, dependency tree ${A['network-dependency-tree-insight']?.score === 1 ? 'ok' : 'red: the font only'}`);
    }
  } finally { await chrome.kill(); }
}

function weightCheck() {
  const used = new Set(['400']);   // the body's weight, never written out
  for (const f of readdirSync(join(ROOT, 'shared')).filter((f) => f.endsWith('.css') && f !== 'theme.css')) {
    for (const m of readFileSync(join(ROOT, 'shared', f), 'utf8').matchAll(/font-weight:\s*(\d+|bold|normal)/g)) used.add(m[1] === 'bold' ? '700' : m[1] === 'normal' ? '400' : m[1]);
  }
  const missing = [];
  for (const w of [...used].sort()) for (const fam of ['Arial', 'Roboto'])
    if (!new RegExp(`font-family:'Schibsted Grotesk fallback ${fam}';font-weight:${w};`).test(theme)) missing.push(fam + ' ' + w);
  report('', 'every font weight in use has its sized stand-ins', !missing.length, missing.length ? 'missing in theme.css: ' + missing.join(', ') + ' (measure with ~/rc-data/lab/fontweights.mjs)' : 'weights ' + [...used].sort().join(', '));
}

async function pageChecks(path) {
  console.log(`\n${path}`);
  staticChecks(path);
  // 1. Phone speed: errors, server requests, layout shift, largest paint, then what a screen reader / AI agent reads.
  let c = await chrome(), api, errors, m;
  try {
    // Chrome now and then reports no largest-paint at all; one fresh load is allowed before that counts.
    for (let attempt = 1; attempt <= 2; attempt++) {
      ({ api, errors } = await load(c, path, { wait: path === '/' ? 20000 : 12000 }));
      m = JSON.parse(await ev(c, 'JSON.stringify(window.__pc)'));
      m.hidden = await ev(c, 'document.visibilityState') === 'hidden';
      if (m.lcp > 0 || attempt === 2) break;
      await c.quit(); c = await chrome();
    }
    report(path, 'no errors in the browser', !errors.length, errors.length ? errors.slice(0, 4).join(' | ') : '');
    const bad = api.filter(([, s]) => s >= 400);
    report(path, 'every server request at load answered', !bad.length, bad.length ? bad.map(([u, s]) => u + ' ' + s).join(', ') + ' (ask only for what this crossing offers)' : [...new Set(api.map(([u]) => u))].join(' ') || '(none)');
    report(path, 'layout shift under 0.1 (Google: good)', m.cls < 0.1, m.cls.toFixed(3) + (m.shifts.length ? '  ' + m.shifts.slice(0, 3).join(' | ') : ''));
    report(path, 'largest paint under 2.5 s at phone speed', m.lcp > 0 && m.lcp < 2500, m.lcp ? (m.lcp / 1000).toFixed(2) + ' s' : 'not measured' + (m.hidden ? ': Chrome treated the page as hidden (wake the screen and rerun)' : ''));
    const ax = (await c.send('Accessibility.getFullAXTree')).nodes.filter((n) => !n.ignored);
    const role = (r) => ax.filter((n) => n.role?.value === r);
    const nameless = ['button', 'link'].flatMap((r) => role(r).filter((n) => !(n.name?.value || '').trim()).map(() => r));
    const noAlt = await ev(c, `[...document.images].filter(i => !i.hasAttribute('alt')).length`);
    const basics = await ev(c, `JSON.stringify({ lang: document.documentElement.lang, title: document.title, h1: document.querySelectorAll('h1').length, desc: !!document.querySelector('meta[name=description]'), canon: !!document.querySelector('link[rel=canonical]') })`);
    const b = JSON.parse(basics);
    report(path, 'one "main content" marker', role('main').length === 1, 'found ' + role('main').length);
    report(path, 'every button and link has a name', !nameless.length, nameless.length ? nameless.length + ' without: ' + nameless.join(', ') + ' (give icon-only ones an aria-label)' : '');
    report(path, 'every picture has alt text', noAlt === 0, noAlt ? noAlt + ' without' : '');
    report(path, 'language, title, one h1, description, canonical', !!b.lang && !!b.title && b.h1 === 1 && b.desc && b.canon, JSON.stringify(b));
    imageReport(path, 'phone', JSON.parse(await ev(c, imageWaste)));
    await c.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await c.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await c.send('Emulation.setDeviceMetricsOverride', COMPUTER);
    await c.send('Page.reload', { ignoreCache: true }); await sleep(4000);
    imageReport(path, 'computer', JSON.parse(await ev(c, imageWaste)));
  } finally { await c.quit(); }
  if (IDS.some((id) => path === `/${id}/`) && isLive(readFileSync(join(ROOT, path.slice(1), 'index.html'), 'utf8'))) await statusBoxCheck(path);
  await googleTest(path);
  // 2. The font arriving late on Android and Windows/Linux: draw the first screen with the site font, then with
  //    what those phones show until it arrives; nothing may move. Apple devices use their own font (barely moves).
  c = await chrome();
  try {
    await c.send('Network.enable');
    await c.send('Network.setBlockedURLs', { urls: ['*gc.zgo.at*', '*api.railcrossing.uk*', '*script.google.com*', '*unpkg.com*', '*openfreemap*'] });
    // The site's own https://railcrossing.uk/shared/ files come from this checkout here too, as in load(): a crossing not
    // yet pushed is not in the live crossings.json, so its page would stay on its loading rows and be measured there
    // (Polegate, 24 Dec 2026: 2 px on the loading rows, the same at Yapton and Portslade with the list withheld).
    c.on((d) => { if (d.method !== 'Fetch.requestPaused') return;
      const f = join(ROOT, d.params.request.url.slice('https://railcrossing.uk'.length).split('?')[0]);
      c.send('Fetch.fulfillRequest', { requestId: d.params.requestId, responseCode: existsSync(f) ? 200 : 404, body: existsSync(f) ? readFileSync(f).toString('base64') : '',
        responseHeaders: [{ name: 'Content-Type', value: TYPES[extname(f)] || 'application/octet-stream' }, { name: 'Access-Control-Allow-Origin', value: '*' }] }).catch(() => {}); });
    await c.send('Fetch.enable', { patterns: [{ urlPattern: 'https://railcrossing.uk/shared/*' }] });
    await c.send('Emulation.setDeviceMetricsOverride', PHONE);
    await c.send('Page.enable'); await c.send('Runtime.enable');
    await c.send('Page.navigate', { url: BASE + path }); await sleep(4000);
    await ev(c, 'document.fonts.ready.then(() => 1)');
    const css = await (await fetch('https://fonts.googleapis.com/css2?family=Roboto:wght@400;500;700', { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131.0 Safari/537.36' } })).text();
    const roboto = (css.split('/* latin */')[1] || css).match(/url\(([^)]+)\)/)[1];
    const snap = `JSON.stringify([...document.querySelectorAll('body *')].map(e => { const r = e.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height), e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className ? '.' + e.className.split(' ')[0] : '')]; }))`;
    // Freeze the page (stop its timers: countdowns, polls, retries) so only the font can move anything, then
    // wait until it has stopped changing on its own (the homepage map failing to load, lists filling in).
    await ev(c, `(() => { const top = setTimeout(() => {}, 0); for (let i = 0; i <= top + 1000; i++) { clearTimeout(i); clearInterval(i); } return 1; })()`);
    let base = JSON.parse(await ev(c, snap));
    for (let i = 0; i < 10; i++) { await sleep(1500); const again = JSON.parse(await ev(c, snap)); if (JSON.stringify(again) === JSON.stringify(base)) break; base = again; }
    // Each phone's list = the page's own --rc-font, item by item: without the site's font (not arrived yet) and
    // without Apple's and the generic names (absent on these phones), with its system font last. Android's own
    // Roboto can't be installed here, so Google's copy stands in for it, and the page's Roboto stand-ins are
    // copied onto that copy, sizes unchanged.
    const APPLE_OR_GENERIC = `/^(-apple-system|BlinkMacSystemFont|system-ui|sans-serif|'Segoe UI'|"Segoe UI")$/`;
    for (const [who, swap] of [
      ['Windows / Linux (Arial)', `s => s.split(',').map(x => x.trim()).filter(x => x && !${APPLE_OR_GENERIC}.test(x) && x !== 'Roboto').concat(['Arial']).join(', ')`],
      ['Android (Roboto)', `s => s.split(',').map(x => x.trim()).filter(x => x && !${APPLE_OR_GENERIC}.test(x)).map(x => /fallback Roboto/.test(x) ? "'RC test Roboto fallback'" : x === 'Roboto' ? "'RC test Roboto'" : x).concat(["'RC test Roboto'"]).join(', ')`]]) {
      const moved = await ev(c, `(async () => {
        const faces = [...document.styleSheets].flatMap(s => { try { return [...s.cssRules]; } catch (e) { return []; } })
          .filter(r => r instanceof CSSFontFaceRule && /fallback Roboto/.test(r.style.getPropertyValue('font-family')))
          .map(r => r.cssText.replace(/font-family:[^;]+;/, "font-family: 'RC test Roboto fallback';").replace(/src:[^;]+;/, "src: url(${roboto}) format('woff2');")).join('\\n');
        const st = document.createElement('style'); st.id = 'rc-swap';
        // the moment before the site's font arrives: the page's own list without it (the stand-ins named
        // 'Schibsted Grotesk fallback ...' stay; only the exact family goes)
        const stack = (${swap})(getComputedStyle(document.documentElement).getPropertyValue('--rc-font').trim().replace(/['"]Schibsted Grotesk['"]\s*,\s*/, ''));
        st.textContent = faces + "\\n@font-face{font-family:'RC test Roboto';font-weight:100 900;src:url(${roboto}) format('woff2')}\\n:root{--rc-font:" + stack + " !important}";
        document.head.appendChild(st);
        await document.fonts.ready; await new Promise(r => setTimeout(r, 1500)); await document.fonts.ready;
        const now = ${snap.replace(/^JSON\.stringify\(/, '(').replace(/\)$/, ')')};
        const was = ${JSON.stringify(base)};
        let n = 0, most = 0; const who = [];
        // what shows in the first screen (823 px), as Google counts it: a box's top, and its bottom while on screen
        const H = 823, bottom = (b) => Math.min(b[0] + b[1], H);
        was.forEach((w, i) => { const v = now[i]; if (!v || w[0] >= H) return; const d = Math.max(Math.abs(v[0] - w[0]), Math.abs(bottom(v) - bottom(w))); if (d > 1) { n++; most = Math.max(most, d); if (who.length < 4) who.push(w[2] + ' ' + d + 'px'); } });
        st.remove(); await new Promise(r => setTimeout(r, 300));
        return JSON.stringify({ n, most, who, stack });
      })()`);
      const r = JSON.parse(moved);
      report(path, `font arriving late moves nothing: ${who}`, r.n === 0, r.n ? `${r.n} first-screen boxes move, up to ${r.most}px: ${r.who.join(', ')} (stand-ins in theme.css don't match)` : 'drawn with ' + r.stack.split(',').slice(0, 2).join(','));
    }
  } finally { await c.quit(); }
}

try {
  console.log(`page check of ${ROOT} (served at ${BASE})`);
  weightCheck();
  for (const id of IDS) await pageChecks(`/${id}/`);
  await pageChecks('/');
  await pageChecks('/about/');   // every build rewrites it too; its first screen is all text (the font lesson)
} finally { server.close(); }
const failed = results.filter((x) => !x).length;
console.log(`\n${failed ? 'FAIL' : 'PASS'}: ${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
