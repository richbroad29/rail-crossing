// The closures list on the move (shared/list-motion.js; Rich, 1 Jan 2027), on the real built page in a real browser:
//
//   node .claude/skills/crossing-audit/scripts/list-motion-test.js [repo-root]     (~30 s; build the pages first)
//
// WHAT IT PROTECTS
//   - a merge, a split, a swap, a closure ending: every train starts where it was, and the whole page below the list moves with
//     its bottom line, in every frame ("it should all move together and seamlessly").
//   - words and figures never move: the list is redrawn every second, and a redraw leaves the same rows in place, also in the
//     middle of a movement.
//   - a timetable row whose train is now on the signalling is the same row, not one leaving and one arriving.
//   - put in place at once: an answer to Show More, a page out of sight, data going and coming back.
//   - whatever lands on top of whatever, the list ends up as the rows closure-card.js writes, with nothing left over.
//   - the pill's last minute does not change a row's height, at any phone width.
// Needs Chrome (the Mac's, a cloud session's, or CHROME=<path>) and Node 22+. The page's requests to the server are answered
// here; nothing is asked of the live one.
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), { spawn } = require('child_process');
const REPO = path.resolve(process.argv[2] || path.join(__dirname, '../../../..'));
const CHROME = [process.env.CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/opt/pw-browsers/chromium'].find(p => p && fs.existsSync(p));
if (!CHROME) { console.error('No Chrome found: CHROME=<path to it> node ' + path.basename(__filename)); process.exit(2); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.woff2': 'font/woff2', '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = http.createServer((q, r) => {
  let f = path.join(REPO, decodeURIComponent(q.url.split('?')[0]));
  if (f.startsWith(REPO) && fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!f.startsWith(REPO) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' }); r.end(fs.readFileSync(f));
});

// ---- in the page, before its own code: the server's answers, and the tools the checks use ----
function inPage() {
  const real = window.fetch;
  window.__api = null;
  window.fetch = (u, o) => /api\.railcrossing\.uk/.test(u) ? (window.__api ? Promise.resolve(new Response(JSON.stringify(window.__api))) : new Promise(() => {})) : real(u, o);
  window.EventSource = function () { this.close = () => {}; this.addEventListener = () => {}; };
  const T = window.T = {};
  const R = { A: ['1C01', 'east', 'London Victoria', 'Littlehampton'], B: ['1N02', 'west', 'Portsmouth Harbour', 'Brighton'], C: ['1S03', 'west', 'Brighton', 'Southampton Central'], D: ['2C04', 'east', 'Seaford', 'Brighton'], E: ['1S05', 'west', 'Ore', 'London Victoria'] };
  const t0 = Math.floor(Date.now() / 1000) * 1000, at = m => new Date(t0 + m * 60000).toISOString();
  const tr = k => ({ headcode: R[k][0], direction: R[k][1], origin: R[k][2], destination: R[k][3], trainType: 'passenger' });
  // c('AB', 4.5) = trains A and B, closing in 4.5 minutes, for 2
  T.c = (ks, m, len, x) => Object.assign({ start: at(m), predictedStart: at(m), end: at(m + (len || 2)), trains: [...ks].map(tr) }, x);
  T.f = (k, m) => ({ expectedClose: at(m), state: 'forecast', direction: R[k][1], origin: R[k][2], destination: R[k][3], trainType: 'passenger' });
  T.put = (cs, fc, total) => {
    window.__api = { upcomingClosures: cs, closureCount: total || cs.length, berthFirst: { forecast: fc || [], forecastCount: (fc || []).length } };
    useTrains(takeData(JSON.parse(JSON.stringify(window.__api)))); updateStatus();
  };
  T.list = () => document.getElementById('closureList');
  T.trains = () => { const o = {}; T.list().querySelectorAll('.cr-row[data-at] .cr-train').forEach(e => { o[e.textContent] = e.getBoundingClientRect().top; }); return o; };
  T.line = () => { const e = T.list().querySelector('.cr-edge'), r = [...T.list().querySelectorAll('.cr-row[data-at]')].pop(); return e ? e.getBoundingClientRect().top + 1 : r.getBoundingClientRect().bottom; };
  // Where the page below is, measured from the list's bottom line: the same numbers in every frame = it moves as one.
  T.under = () => ['.show-more-btn:not(.hidden)', '.folds', '.setup-row', '.footer-nav', '.footer'].map(s => { const e = document.querySelector(s); return e && e.getClientRects().length ? Math.round((e.getBoundingClientRect().top - T.line()) * 2) / 2 : null; }).join();
  const frame = () => new Promise(r => requestAnimationFrame(r));
  T.moving = () => !!T.list()._run;
  T.end = async () => { for (let i = 0; i < 400 && T.moving(); i++) await frame(); };
  // The rows as closure-card.js writes them now, and nothing left over from a movement.
  T.right = () => {
    const d = document.createElement('div'), L = T.list(), strip = el => [...el.querySelectorAll('.cr-row')].map(r => r.className + '|' + [...r.querySelectorAll('.cr-when,.cr-train,.cr-pill,.cr-under,.cr-warn')].map(e => e.className + ':' + e.textContent + (e.dataset.t || '')).join('|')).join('\n');
    updateStatus(); d.innerHTML = L._html;
    return strip(L) === strip(d) && !L.querySelector('[data-extra],[style]') && L.className === '' && !document.documentElement.style.overflowAnchor && !document.getAnimations().some(a => a.constructor.name === 'Animation');
  };
  // One change, watched to its end.
  T.watch = async (from, to) => {
    T.put(...from); await T.end(); await frame();
    const before = T.trains(), rest = T.under(), y0 = T.line();
    T.put(...to);
    const first = T.trains(), jump = Object.keys(first).filter(k => k in before && Math.abs(first[k] - before[k]) > 1);
    const moved = T.moving(), lineJump = Math.abs(T.line() - y0) > 1, out = []; let n = 0;
    while (T.moving() && n < 400) {
      await frame(); if (!T.moving()) break; n++;
      if (T.under() !== rest) out.push(T.under());
    }
    return { moved, jump, lineJump, 'frames out of step': out.length, enough: n > 8, right: T.right(), rest };
  };
}

async function main() {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const BASE = 'http://127.0.0.1:' + server.address().port, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-list-')), port = 9300 + Math.floor(Math.random() * 600);
  const proc = spawn(CHROME, ['--headless=new', '--no-sandbox', '--no-first-run', '--disable-background-networking', '--disable-component-update',
    // every page draws at full speed: a tab behind another is cut to one frame a second
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--remote-debugging-port=' + port, '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let up; for (let i = 0; i < 80 && !up; i++) { try { up = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(150); } }
  if (!up) throw new Error('Chrome did not start');
  const top = new WebSocket(up.webSocketDebuggerUrl); await new Promise(r => { top.onopen = r; });
  let topId = 0; const asked = new Map(); top.onmessage = m => { const d = JSON.parse(m.data); if (asked.has(d.id)) asked.get(d.id)(d.result); };
  const browser = (method, params) => new Promise(r => { asked.set(++topId, r); top.send(JSON.stringify({ id: topId, method, params })); });
  // A window of its own for each group, so they can run side by side.
  async function open({ width = 390, height = 844, calm = false } = {}) {
    const { targetId } = await browser('Target.createTarget', { url: 'about:blank', newWindow: true }), ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${targetId}`);
    await new Promise(r => { ws.onopen = r; });
    let id = 0; const wait = new Map(), errors = [];
    ws.onmessage = m => { const d = JSON.parse(m.data); if (wait.has(d.id)) { wait.get(d.id)(d); wait.delete(d.id); } else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text); };
    const send = (method, params = {}) => new Promise(r => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
    await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
    await send('Network.setBlockedURLs', { urls: ['*gc.zgo.at*', '*goatcounter*', '*google*'] });
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (calm) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${inPage})()` });
    await send('Page.navigate', { url: BASE + '/portslade/' });
    const run = async (fn, ...args) => {
      const r = await send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
      if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
      return r.result.result.value;
    };
    for (let i = 0; i < 100; i++) { await sleep(60); if (await run(() => document.readyState === 'complete' && typeof CFG === 'object' && !!CFG && !!window.LIST_MOTION)) break; }
    await run(() => document.fonts.ready.then(() => 1));
    return { run, errors, width: w => send('Emulation.setDeviceMetricsOverride', { width: w, height, deviceScaleFactor: 1, mobile: true }) };
  }

  let pass = 0, fail = 0; const said = [];
  const group = async (title, opts, body) => {
    const lines = [title]; said.push(lines);
    const check = (label, got, want) => { const a = JSON.stringify(got), e = JSON.stringify(want); if (a === e) { pass++; lines.push(`  PASS  ${label}`); } else { fail++; lines.push(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); } };
    const p = await open(opts); await body(p, check); check('no errors on the page', p.errors, []);
  };
  const good = { moved: true, jump: [], lineJump: false, 'frames out of step': 0, enough: true, right: true };
  const only = ({ rest, ...r }) => r;
  const one = (title, script, opts) => group(title, opts, async (p, check) => check('every train starts where it was; the page below goes with the list in every frame; it ends right', only(await p.run(script)), good));

  await Promise.all([
    one('Two closures merge', () => T.watch([[T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5), T.c('D', 30.5)]], [[T.c('AB', 4.5, 5), T.c('C', 16.5), T.c('D', 30.5)], [], 4])),
    one('The last two rows merge', () => T.watch([[T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5)]], [[T.c('A', 4.5), T.c('BC', 8.5, 5)]])),
    one('A closure splits, and the last row goes under the page below', () => T.watch([[T.c('AB', 4.5, 5), T.c('C', 16.5), T.c('D', 30.5), T.c('E', 40.5)]], [[T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5), T.c('D', 30.5), T.c('E', 40.5)]])),
    one('Two closures swap', () => T.watch([[T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5)]], [[T.c('B', 3.5), T.c('A', 6.5), T.c('C', 16.5)]])),
    one('The closure ends', () => T.watch([[T.c('A', -1, 1.5), T.c('B', 8.5), T.c('C', 16.5), T.c('D', 30.5)]], [[T.c('B', 8.5), T.c('C', 16.5), T.c('D', 30.5), T.c('E', 40.5)]])),
    one('A row gets a warning line and grows', () => T.watch([[T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5)]], [[T.c('A', 4.5), Object.assign(T.c('B', 8.5), { trains: [Object.assign(T.c('B', 8.5).trains[0], { isUncertain: true, uncertain: true, etaText: 'Delayed', etaType: 'delayed' })] }), T.c('C', 16.5)]])),

    group('Words only', {}, async (p, check) => {
      check('a new time and pill are written in the same rows, and nothing moves', await p.run(async () => {
        T.put([T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5)]); const el = [...T.list().children], a = T.list().innerText;
        T.put([T.c('A', 6.5), T.c('B', 9.5), T.c('C', 16.5)]);
        return [T.list().innerText !== a, [...T.list().children].every((e, i) => e === el[i]), T.moving(), T.right()];
      }), [true, true, false, true]);
      check('a second passing in the middle of a swap changes nothing about it', await p.run(async () => {
        T.put([T.c('A', -1, 1.9), T.c('B', 8.5), T.c('C', 16.5)]); T.put([T.c('A', -1, 1.9), T.c('C', 7.5), T.c('B', 9.5)]);
        const run = T.list()._run; await new Promise(r => setTimeout(r, 300)); const y = T.trains(), over = T.list().querySelectorAll('.cr-over').length, words = T.list().innerText;
        const real = Date.now, D = Date; window.Date = class extends D { constructor(...a) { a.length ? super(...a) : super(real() + 2000); } static now() { return real() + 2000; } };
        updateStatus(); window.Date = D; const z = T.trains();
        return ['same movement', T.list()._run === run, 'words changed', T.list().innerText !== words, 'still passing over', over === 1 && T.list().querySelectorAll('.cr-over').length === 1, 'jumped', Object.keys(z).filter(k => Math.abs(z[k] - y[k]) > 1)];
      }), ['same movement', true, 'words changed', true, 'still passing over', true, 'jumped', []]);
    }),
    group('Timetable rows', {}, async (p, check) => {
      check('a timetable row whose train is now on the signalling stays where it is', await p.run(async () => {
        T.put([T.c('A', 4.5)], [T.f('D', 22.5), T.f('E', 40.5)]); const el = [...T.list().children];
        T.put([T.c('A', 4.5), T.c('D', 20.5)], [T.f('E', 40.5)]);
        return [el.length, [...T.list().children].every((e, i) => e === el[i]), T.moving(), T.list().querySelectorAll('.cr-forecast').length, T.right()];
      }), [3, true, false, 1, true]);
      check('the next train on the same route, 30 minutes on, is another row', await p.run(async () => {
        T.put([T.c('A', 4.5)], [T.f('D', 10.5), T.f('D', 40.5)]); await T.end(); const el = [...T.list().children];
        T.put([T.c('A', 4.5)], [T.f('D', 40.5), T.f('D', 70.5)]); const now = [...T.list().querySelectorAll('.cr-row[data-at]')];
        const r = [T.moving(), now[1].querySelector('.cr-train')._key === el[2].querySelector('.cr-train')._key]; await T.end(); return [...r, T.right()];
      }), [true, true, true]);
      check('a list with a timetable row moves too', only(await p.run(() => T.watch([[T.c('A', 4.5), T.c('B', 8.5)], [T.f('D', 22.5)]], [[T.c('AB', 4.5, 5)], [T.f('D', 22.5)]]))), good);
    }),
    group('Put in place at once', {}, async (p, check) => {
      check('an answer to Show More', await p.run(async () => {
        const all = [T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5), T.c('D', 30.5), T.c('E', 40.5)]; T.put(all);
        const n = T.list().children.length; document.getElementById('showMoreBtn').click(); const at = T.moving(); const m = T.list().children.length;
        await new Promise(r => setTimeout(r, 100)); const then = T.moving(); closuresVisible = 3; T.put(all); await T.end(); T.put([T.c('AB', 4.5, 5), T.c('C', 16.5), T.c('D', 30.5)]); return [n, m, at, then, 'and the next change moves', T.moving()];
      }), [3, 5, false, false, 'and the next change moves', true]);
      check('a page out of sight, also half-way through', await p.run(async () => {
        await T.end(); const a = [T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5)]; T.put(a); await T.end(); T.put([T.c('AB', 4.5, 5), T.c('C', 16.5)]); const on = T.moving();
        Object.defineProperty(document, 'hidden', { value: true, configurable: true }); updateStatus(); const off = T.moving(), ok = T.right(); T.put(a); const r = [on, off, ok, T.moving(), T.right()]; delete document.hidden; return r;
      }), [true, false, true, false, true]);
      check('data going and coming back', await p.run(async () => {
        const a = [T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5)]; T.put(a); liveData = 'failed'; updateStatus(); const gone = [T.list().innerText.includes('No live data'), T.moving()];
        T.put(a); return [...gone, T.moving(), T.list().querySelectorAll('.cr-row[data-at]').length, T.right()];
      }), [true, false, false, 3, true]);
      check('the last closure of the day', await p.run(() => { T.put([]); const t = T.list().innerText; return [t, T.moving()]; }), ['No upcoming closures', false]);
    }),
    group('Less movement asked for', { calm: true }, async (p, check) => check('nothing slides; what is new fades in', await p.run(async () => {
      T.put([T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5), T.c('D', 30.5)]); T.put([T.c('AB', 4.5, 5), T.c('C', 16.5), T.c('D', 30.5)]);
      const k = [...new Set((T.list()._run || []).flatMap(a => a.effect.getKeyframes().flatMap(f => Object.keys(f))))].filter(x => !/^(offset|computedOffset|easing|composite)$/.test(x)); await T.end(); return [k, T.right()];
    }), [['opacity'], true])),
    group('The Show more button comes and goes with the rows', {}, async (p, check) => check('the page below it slides, and ends right', await p.run(async () => {
      const a = [T.c('A', 4.5), T.c('B', 8.5), T.c('C', 16.5), T.c('D', 30.5)], folds = () => document.querySelector('.folds').getBoundingClientRect().top, out = [];
      for (const [x, y] of [[a, [T.c('AB', 4.5, 5), T.c('C', 16.5), T.c('D', 30.5)]], [[T.c('AB', 4.5, 5), T.c('C', 16.5), T.c('D', 30.5)], a]]) { T.put(x); await T.end(); const f = folds(); T.put(y); out.push(Math.abs(folds() - f) < 1, T.moving()); await T.end(); out.push(T.right()); }
      return out;
    }), [true, true, true, true, true, true])),
    group('Changes on top of changes (200, two frames apart, seed 7)', {}, async (p, check) => check('no train jumps, the page below never leaves the list, and it always ends right', await p.run(async () => {
      LIST_MOTION.MS = 150; let seed = 7; const rnd = n => (seed = (seed * 16807) % 2147483647) % n, frame = () => new Promise(r => requestAnimationFrame(r)); let jump = 0, drift = 0, wrong = 0, moved = 0;
      const gen = () => { const o = [...'ABCDE'].sort(() => rnd(3) - 1), g = []; o.forEach(k => { if (g.length && rnd(3) === 0) g[g.length - 1] += k; else g.push(k); }); let m = rnd(4) ? 3.5 : -1; return g.map(k => { const c = T.c(k, m, 2 + rnd(3)); m = Math.max(m, 0) + 3 + rnd(12); return c; }); };
      T.put(gen(), [], 9); await T.end(); const rest = T.under();
      for (let i = 0; i < 200; i++) {
        const a = T.trains(); T.put(gen(), [], 9); const z = T.trains(); if (T.moving()) moved++;
        for (const k in z) if (k in a && Math.abs(z[k] - a[k]) > 1.5) jump++;
        for (let f = 0; f < 2; f++) { await frame(); if (T.under() !== rest) drift++; }
        if (i % 10 === 9) { await T.end(); if (!T.right()) wrong++; }
      }
      return { jump, drift, wrong, moved: moved > 150 };
    }), { jump: 0, drift: 0, wrong: 0, moved: true })),
    group('The last minutes, at every phone width', {}, async (p, check) => {
      const bad = [];
      for (const w of [320, 340, 360, 375, 390, 412, 430]) {
        await p.width(w); await sleep(120);
        bad.push(...await p.run(w => { const out = [], h = {}; for (const m of [12.5, 2.5, 1.5, .5]) { T.put([T.c('A', m), T.c('B', m + .1), T.c('C', m + .2)]); [...T.list().querySelectorAll('.cr-row[data-at]')].forEach((r, i) => { const pill = r.querySelector('.cr-pill'), x = r.getBoundingClientRect().height; if (!(i in h)) h[i] = x; else if (Math.abs(x - h[i]) > .5) out.push(`${w}px: row ${i + 1} is ${x}, was ${h[i]}, at "${pill.textContent}"`); if (pill.getClientRects().length > 1 || pill.offsetHeight > 24) out.push(`${w}px: "${pill.textContent}" on two lines`); }); } if (document.documentElement.scrollWidth > w) out.push(w + 'px: the page is wider'); return out; }, w));
      }
      check('no row changes height, no pill takes two lines', bad.slice(0, 6), []);
    }),
  ].map(x => x && x.catch ? x.catch(e => { fail++; said.push(['FAIL  ' + e.stack]); }) : x));
  said.forEach(l => console.log(l.join('\n')));
  console.log(`\n${pass + fail} checks: ${pass} passed, ${fail} failed.`);
  proc.kill(); server.close(); await sleep(200); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
