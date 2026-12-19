// Pre-launch page check: what PageSpeed (Lighthouse) will mark a crossing page down for, tested on the
// locally built site BEFORE "push", so a new crossing's page is right first time (PageSpeed review,
// 2026-12-19; the lessons are in ../SKILL.md, Stage 9 step 5).
//
//   node .claude/skills/crossing-launch/page-check/page-check.mjs <id> [<id>...] [--root <checkout>]
//
// Run it from the main checkout the release will push, after `node scripts/build-crossings.js` and after the
// server deploy (the page talks to the live API for its crossing). It serves that checkout itself on a free
// local port and checks each `/<id>/` page, the homepage and the About page. Every check prints PASS or FAIL with its
// numbers; the exit code is 1 if anything failed. Needs Google Chrome (Mac) and Node 22+. Takes ~1 min a page.
//
// What it does NOT reproduce: PageSpeed's own phone (no graphics chip, simulated network), so the homepage
// map's blocking time and the cost of connecting to other websites are not measured here; run PageSpeed on
// the live page after the push (SKILL.md) for those.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, statSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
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
  res.writeHead(200, { 'Content-Type': TYPES[extname(f)] || 'application/octet-stream' });
  res.end(readFileSync(f));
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

function staticChecks(path) {
  const html = readFileSync(join(ROOT, path === '/' ? 'index.html' : path.slice(1) + 'index.html'), 'utf8');
  const head = html.split('</head>')[0];
  const offsite = [...head.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map((m) => m[0]).filter((l) => /href="https?:/.test(l));
  report(path, 'no stylesheet from another site in the head', !offsite.length, offsite.length ? offsite.join(' ') : '(they hold back the first screen)');
  if (IDS.some((id) => path === `/${id}/`)) {   // crossing pages only
    const img = (html.match(/<img src="local-map\.webp"[^>]*>/) || [])[0];
    report(path, 'local map picture: present, early, not lazy', !!img && /fetchpriority="high"/.test(img) && !/loading="lazy"/.test(img),
      img ? 'fetchpriority=' + ((img.match(/fetchpriority="(\w+)"/) || [])[1] || 'none') : 'missing: node scripts/render-local-maps.mjs --missing, then rebuild');
  }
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
  } finally { await c.quit(); }
  // 2. The font arriving late on Android and Windows/Linux: draw the first screen with the site font, then with
  //    what those phones show until it arrives; nothing may move. Apple devices use their own font (barely moves).
  c = await chrome();
  try {
    await c.send('Network.enable');
    await c.send('Network.setBlockedURLs', { urls: ['*gc.zgo.at*', '*api.railcrossing.uk*', '*script.google.com*', '*unpkg.com*', '*openfreemap*'] });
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
