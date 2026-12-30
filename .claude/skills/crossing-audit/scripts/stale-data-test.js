// What the page says when the train data stops arriving (27 Dec 2026), checked without a browser: the real shared/crossing.js
// on a made-up clock, with a made-up server behind fetch and EventSource.
//
//   node .claude/skills/crossing-audit/scripts/stale-data-test.js
//
// The rules: "Barriers open" is never said from data more than 90 s old; one lost poll changes nothing; a slow old answer
// never replaces a newer one; a stream refused while the server restarts is opened again.
// And (28 Dec 2026) a quiet spell is not a fault: live data with no trains in it never brings up the red box.

const fs = require('fs'), path = require('path'), vm = require('vm');
const ROOT = path.join(__dirname, '..', '..', '..', '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const T0 = Date.parse('2026-12-28T10:00:00Z');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}  (${a})`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}

// A page of its own: clock, timers, elements, server. `answer(n)` says what the nth request gets: { after: ms, body } or
// { after: ms, status } or { never: true }.
function page({ push, answer }) {
  let now = T0, id = 0; const timers = new Map(), els = {}, asked = [], streams = [];
  const el = () => { const c = new Set(); return { style: { setProperty() {} }, dataset: {}, innerHTML: '', disabled: false, className: '',
    // As in a browser, an element's text is its markup's: crossing.js writes the status box's lines as markup.
    get textContent() { return this.innerHTML.replace(/<[^>]+>/g, '').replace(/&#39;/g, "'").replace(/&amp;/g, '&'); }, set textContent(v) { this.innerHTML = String(v).replace(/&/g, '&amp;'); },
    classList: { add: (...x) => x.forEach(k => c.add(k)), remove: (...x) => x.forEach(k => c.delete(k)), toggle: (k, f) => (f === undefined ? !c.has(k) : f) ? c.add(k) : c.delete(k), contains: k => c.has(k) },
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, addEventListener() {}, appendChild() {}, querySelector() { return null; }, querySelectorAll() { return []; }, focus() {}, getBoundingClientRect() { return { left: 0, width: 0 }; } }; };
  const at = (ms, fn, every) => { timers.set(++id, { due: now + ms, fn, every }); return id; };
  class FakeDate extends Date { constructor(...a) { a.length ? super(...a) : super(now); } static now() { return now; } }
  class EventSource { constructor() { this.readyState = 0; this.on = {}; streams.push(this); } addEventListener(t, f) { this.on[t] = f; } close() { this.readyState = 2; }
    send(t, m) { this.readyState = 1; this.on[t]({ data: JSON.stringify(m) }); } refuse() { this.readyState = 2; if (this.onerror) this.onerror({}); } }
  const cfg = JSON.parse(read('shared/crossings.json')); cfg.portslade.push = push;
  const ctx = { console: { log() {}, error() {}, warn() {} }, Date: FakeDate, Math: Object.assign(Object.create(Math), { random: () => 0.5 }), JSON, Promise, AbortController, URLSearchParams, URL, Intl,
    setTimeout: (f, ms) => at(ms || 0, f), clearTimeout: i => timers.delete(i), setInterval: (f, ms) => at(ms, f, ms), clearInterval: i => timers.delete(i),
    document: { getElementById: i => els[i] || (els[i] = el()), querySelector: () => null, querySelectorAll: () => [], createElement: el, addEventListener() {}, documentElement: el(), body: el(), activeElement: null },
    navigator: { userAgent: 'test', maxTouchPoints: 0 }, location: { search: '', href: 'https://railcrossing.uk/portslade/', pathname: '/portslade/' }, localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, requestAnimationFrame: f => at(16, f), EventSource,
    fetch: (url, o) => new Promise((ok, no) => { if (/crossings\.json/.test(url)) return ok({ ok: true, json: async () => cfg });
      asked.push(now - T0); const a = answer(asked.length); if (o && o.signal) o.signal.addEventListener('abort', () => no(new Error('aborted')));
      if (!a.never) at(a.after || 0, () => ok({ ok: !a.status, status: a.status || 200, json: async () => a.body(now) })); }) };
  ctx.window = ctx.globalThis = ctx.self = ctx; vm.createContext(ctx);
  for (const f of ['predict', 'stream', 'closure-card', 'crossing']) vm.runInContext(read(`shared/${f}.js`), ctx, { filename: f });
  const settle = async () => { for (let i = 0; i < 25; i++) await null; };
  return { asked, streams, title: () => (els.statusTitle || {}).textContent, list: () => (els.closureList || {}).innerHTML || '',
    msg: () => (els.statusMsg || {}).textContent,
    // The red box low on the page: what it says while it shows, else ''.
    redBox: () => els.errorBox && !els.errorBox.classList.contains('hidden') ? els.errorBox.textContent : '',
    start: async () => { ctx.initCrossing('portslade'); await settle(); },
    // The closures list cannot be drawn: a stand-in for any fault in drawing the page.
    breakList: on => on ? Object.defineProperty(els.closureList, 'innerHTML', { configurable: true, get: () => '', set() { throw new Error('cannot draw'); } }) : Object.defineProperty(els.closureList, 'innerHTML', { configurable: true, writable: true, value: '' }),
    refresh: async () => { ctx.refreshData(true); await settle(); },
    // `asleep`: the clock moves on without the page running, as on a phone in a pocket.
    async run(secs, asleep) { const end = now + secs * 1000; if (asleep) now = end;
      for (;;) { const next = [...timers].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due)[0]; if (!next) break;
        const [i, t] = next; now = Math.max(now, t.due); t.every ? (t.due = now + t.every) : timers.delete(i); t.fn(); await settle(); } now = end; } };
}
const iso = ms => new Date(ms).toISOString();
const closure = (from, to) => ({ start: iso(from), predictedStart: iso(from), end: iso(to), trains: [{ direction: 'east', origin: 'Hove', destination: 'Brighton', bestTime: iso(from + 60000), headcode: '1N19', trainType: 'passenger', source: 'cif' }] });
const one = closure(T0 + 30000, T0 + 100000), later = closure(T0 + 1800000, T0 + 1900000);
const data = (...cs) => ({ upcomingClosures: cs, closureCount: cs.length });

(async () => {
  console.log('The line is lost: requests never answer');
  { const p = page({ answer: n => n === 1 ? { body: () => data(one) } : { never: true } }); await p.start(); const said = new Set(); await p.run(20); check('at 20 s, from the last data', p.title(), 'CLOSING SOON');
    await p.run(20); check('at 40 s, still from the last data', p.title(), 'BARRIERS CLOSED'); for (let i = 0; i < 80; i++) { await p.run(1); if (p.title() !== 'NO LIVE DATA') said.add(p.title()); }
    check('at 2 min: no live data', p.title(), 'NO LIVE DATA'); check('"Barriers open" never said on the way', said.has('BARRIERS OPEN'), false); }

  console.log('One lost poll');
  { const p = page({ answer: n => n === 2 ? { status: 502 } : { body: () => data(one, later) } }); await p.start(); await p.run(15); check('the page keeps what it had', [p.title(), /Hove/.test(p.list())], ['CLOSING SOON', true]); }

  console.log('The first request never answers');
  { const p = page({ answer: n => n === 1 ? { never: true } : { body: () => data(later) } }); await p.start(); await p.run(9); check('at 9 s: no live data, not Loading for good', p.title(), 'NO LIVE DATA'); await p.run(3); check('the next answer is shown', p.title(), 'BARRIERS OPEN'); }

  console.log('A slow old answer lands after a newer one');
  { const down = closure(T0, T0 + 100000), p = page({ answer: n => n === 2 ? { after: 5000, body: () => data(later) } : { body: () => data(down) } });
    await p.start(); await p.run(12); await p.refresh(); await p.run(1); check('refresh tapped while a poll is slow: down', p.title(), 'BARRIERS CLOSED');
    await p.run(3); check('the slow poll does not undo that', [p.asked, p.title()], [[0, 10000, 12000], 'BARRIERS CLOSED']); }
  { const p = page({ push: true, answer: () => ({ after: 5000, body: () => data(later) }) }); await p.start(); const s = p.streams[0]; await p.run(1);
    s.send('snapshot', { v: 1, at: iso(T0 + 1000), closures: [closure(T0, T0 + 100000)], count: 1, forecast: [], fcount: 0, unavailable: null }); check('the stream says down', p.title(), 'BARRIERS CLOSED');
    await p.run(5); check('the poll asked for before it does not undo that', p.title(), 'BARRIERS CLOSED'); }

  console.log('The phone wakes after 40 minutes');
  { const p = page({ answer: n => n === 1 ? { body: () => data(one) } : { after: 3000, body: () => data(closure(T0 + 2395000, T0 + 2465000)) } }); await p.start(); await p.run(5); await p.run(2400, true); check('at once: no live data, not clear', p.title(), 'NO LIVE DATA');
    await p.run(4); check('4 s on: the truth', p.title(), 'BARRIERS CLOSED'); }

  console.log('The stream is refused while the server restarts');
  { const p = page({ push: true, answer: () => ({ body: () => data(later) }) }); await p.start(); p.streams[0].refuse(); await p.run(15); check('polling meanwhile', [p.streams.length, p.asked.length >= 2], [1, true]); await p.run(20); check('a new stream within 40 s', p.streams.length, 2); }

  console.log('Live data with no trains in it: a quiet spell, not a fault');
  { const RED = 'the red box', down = { ...closure(T0 - 30000, T0 + 60000), trains: [], barrier: 'down', openUnknown: true }, fc = [{ expectedClose: iso(T0 + 1200000), state: 'forecast', direction: 'east', origin: 'Hove', destination: 'Brighton' }];
    const quiet = { v: 1, at: iso(T0), closures: [], count: 0, forecast: [], fcount: 0, unavailable: null }, out = { reason: 'feed', since: iso(T0), message: '' };
    const said = p => [p.title(), p.msg(), /No upcoming closures/.test(p.list())];
    { const p = page({ answer: () => ({ body: () => data() }) }); await p.start(); await p.run(25); check('nothing due', said(p), ['BARRIERS OPEN', 'No more closures expected today', true]); check(RED, p.redBox(), ''); }
    { const p = page({ push: true, answer: () => ({ body: () => data() }) }); await p.start(); p.streams[0].send('snapshot', quiet); check('nothing due, from the stream', said(p), ['BARRIERS OPEN', 'No more closures expected today', true]); check(RED, p.redBox(), ''); }
    { const p = page({ answer: () => ({ body: () => ({ ...data(), berthFirst: { forecast: fc, forecastCount: 1 } }) }) }); await p.start(); await p.run(3); check('only a train not yet seen', [p.title(), p.msg()], ['BARRIERS OPEN', 'Closing around 10:20']); check(RED, p.redBox(), ''); }
    { const p = page({ answer: () => ({ body: () => data(down) }) }); await p.start(); await p.run(3); check('barriers closed with no train to explain it', [p.title(), p.msg()], ['BARRIERS CLOSED', 'No train expected \u2014 opening time unknown']); check(RED, p.redBox(), ''); }
    // The real faults still say so, once.
    { const p = page({ answer: () => ({ body: () => ({ ...data(), unavailable: out }) }) }); await p.start(); await p.run(3); check('Network Rail\u2019s feed is down', [p.title(), p.msg(), /currently unavailable/.test(p.list()), p.redBox()], ['NO LIVE DATA', 'Network Rail data is unavailable', true, '']); }
    { const p = page({ answer: () => ({ status: 502 }) }); await p.start(); await p.run(3); check('the server can\u2019t be reached', [p.title(), /No live data right now/.test(p.list()), p.redBox()], ['NO LIVE DATA', true, '']); }
    { const p = page({ answer: () => ({ body: () => data() }) }); await p.start(); await p.run(1); p.breakList(true); await p.refresh(); await p.run(0); check('a fault in drawing the page: the red box still says so', /^Something went wrong/.test(p.redBox()), true); p.breakList(false); await p.run(12); check('and it goes at the next good answer', [p.title(), p.redBox()], ['BARRIERS OPEN', '']); } }

  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
