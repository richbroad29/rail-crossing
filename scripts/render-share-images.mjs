#!/usr/bin/env node
// Makes the pictures shown when a link to the site is shared on Facebook, WhatsApp, X and the rest (Rich, 1 Jan 2027;
// until then every page offered the square app icon, which they crop to its middle). 1200 x 630, the shape they all use:
//   <id>/share.png          a live crossing's page on a phone, beside its name: the page's own code with example trains
//   shared/share-map.png    the homepage map with the live crossings open and closed: every other page's picture
// scripts/build-crossings.js puts them in the pages (shareTags), with a token that changes when the picture does.
//
// THEY ARE EXAMPLES, NEVER LIVE. Facebook and WhatsApp keep their copy for days or weeks, so a real reading would be
// wrong by the time anyone saw it. Hence a drawing of a phone beside words about what the site does, not a bare status box.
//
// Run on the Mac (needs Google Chrome and the internet; ~5 s a picture), after `node scripts/build-crossings.js`,
// then run build-crossings.js again so the pages offer the new pictures:
//   node scripts/render-share-images.mjs             every live crossing, and the map
//   node scripts/render-share-images.mjs <id>...     these crossings, and the map (it gains their dots)
// At a launch the server must be serving the crossing first: its example trains are real routes, read from the live API.
// It opens a real Chrome window OFF-SCREEN: MapLibre does not draw in headless Chrome here (render-local-maps.mjs).
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const API = 'https://api.railcrossing.uk';
const W = 600, H = 315;                                // CSS pixels; drawn at 2x = 1200 x 630
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const inScript = v => JSON.stringify(v).replace(/</g, '\\u003c');

const dir = JSON.parse(readFileSync(join(ROOT, 'shared', 'directory.json'), 'utf8')).crossings;
const live = dir.filter(e => e.id).sort((a, b) => a.lon - b.lon);
const want = process.argv.slice(2);
for (const id of want) if (!live.some(e => e.id === id)) { console.error(`no live crossing called ${id} in shared/directory.json (build the pages first)`); process.exit(1); }
const todo = live.filter(e => !want.length || want.includes(e.id));

// The map's colours, from shared/theme.css (MapLibre draws them itself; a job name points at the palette).
const THEME_CSS = readFileSync(join(ROOT, 'shared', 'theme.css'), 'utf8');
const raw = name => { const m = THEME_CSS.match(new RegExp(`--${name}:\\s*([^;]+);`)); if (!m) throw new Error(`shared/theme.css has no --${name}`); return m[1].trim(); };
const T = name => { let v = raw('rc-' + name); for (let i = 0, r; i < 8 && (r = v.match(/^var\(--([\w-]+)\)$/)); i++) v = raw(r[1]); return v; };

// ---- a crossing's picture -----------------------------------------------------------------------
// The clock stands at 08:41:24 on a winter weekday (no summer time to trip over). Each closure: [from, to] in seconds from then.
const NOW = Date.parse('2027-01-12T08:41:24Z');
const CLOSURES = [[-64, 96], [756, 916], [1290, 1440], [1900, 2050]];
// Real routes at this crossing, so no picture shows a train that never runs there.
async function routes(id) {
  const res = await fetch(`${API}/crossing/${id}?limit=40`);
  if (!res.ok) throw new Error(`${id}: the live API answered ${res.status}; its server must be running first`);
  const seen = new Set(), out = [];
  for (const c of (await res.json()).upcomingClosures || []) for (const t of c.trains || []) {
    const key = `${t.origin}>${t.destination}`;
    if (!t.origin || !t.destination || t.trainType !== 'passenger' || /depot|sidings|yard/i.test(key) || seen.has(key)) continue;
    seen.add(key); out.push([t.origin, t.destination]);
  }
  if (!out.length) throw new Error(`${id}: no passenger trains listed just now; run it again in the daytime`);
  if (out.length === 1) out.push([out[0][1], out[0][0]]);      // one route left, late in the evening: its trains come back the other way
  return CLOSURES.map((c, i) => out[i % out.length]);
}
function payload(id, rts) {
  const iso = s => new Date(NOW + s * 1000).toISOString();
  const cl = CLOSURES.map(([a, b], i) => ({ start: iso(a), predictedStart: iso(a), end: iso(b), closeConfirmed: a < 0, closePending: false,
    holdingOpen: false, durationMins: 2, reason: 'single_train', trainCount: 1, hasFreight: false, hasEcs: false, sources: ['cif'],
    trains: [{ direction: 'up', origin: rts[i][0], destination: rts[i][1], operator: 'SN', bestTime: iso(b - 20), scheduledTime: iso(b - 20),
      headcode: '1A0' + i, uid: 'X0000' + i, trainType: 'passenger', delayMins: 0, etaText: 'Live (berth)', confidence: 'high', source: 'cif',
      runsAsRequired: false, tdSeen: true, tdSeenAt: iso(-300) }] }));
  return { crossingId: id, state: 'CLOSED', currentClosure: cl[0], nextClosure: cl[1], upcomingClosures: cl, closureCount: 9 };
}
// Runs before the page's own scripts: the clock stands still, the API answers with the example, nothing is counted as a visit.
const stub = data => `(function(){var fixed=${NOW},RD=Date;
function FD(){var a=[].slice.call(arguments);if(!(this instanceof FD))return new RD(fixed).toString();return a.length?new (Function.prototype.bind.apply(RD,[null].concat(a)))():new RD(fixed)}
FD.prototype=RD.prototype;FD.now=function(){return fixed};FD.parse=RD.parse;FD.UTC=RD.UTC;window.Date=FD;
try{localStorage.setItem('skipgc','t')}catch(e){}
var rf=window.fetch.bind(window);window.fetch=function(q,i){var u=String(q&&q.url||q);if(u.indexOf('${API}')!==0)return rf(q,i);
return Promise.resolve(new Response(/\\/(live|triggers)/.test(u)?'{"trains":[]}':${inScript(JSON.stringify(data))},{status:200,headers:{'content-type':'application/json'}}))};
window.EventSource=function(){this.readyState=0;this.addEventListener=function(){};this.close=function(){}}})()`;

const HEAD = `<!doctype html><html lang="en-GB"><meta charset="utf-8"><link rel="stylesheet" href="/shared/theme.css"><style>
*{box-sizing:border-box}body{margin:0;width:${W}px;height:${H}px;overflow:hidden;position:relative;font-family:var(--rc-font);color:var(--rc-on-hero);background:var(--rc-hero)}
.brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:17px;letter-spacing:-.2px}.brand img{width:28px;height:28px}
.words{position:absolute;left:34px;top:28px;width:282px}h1{font-size:34px;line-height:1.06;font-weight:800;letter-spacing:-.9px;margin:40px 0 0}h1 span{display:block}
p{font-size:18px;line-height:1.35;font-weight:500;color:var(--rc-on-hero-dim);margin:13px 0 0}
.phone{position:absolute;right:34px;top:24px;width:242px;height:420px;border-radius:30px;background:var(--rc-text);padding:7px;box-shadow:0 10px 30px rgba(0,0,0,.28)}
.screen{border-radius:23px;overflow:hidden;height:100%;background:var(--rc-hero)}iframe{border:0;width:390px;height:694px;transform:scale(${228 / 390});transform-origin:0 0;display:block}
#m{position:absolute;inset:0}.sea{position:absolute;left:28px;bottom:24px;color:var(--rc-text)}.sea .brand{color:var(--rc-accent)}
.sea h1{font-size:27px;letter-spacing:-.7px;line-height:1.1;margin:9px 0}.key{display:flex;gap:12px;font-size:12.5px;font-weight:600}.key span{display:flex;gap:5px;align-items:center}
.key i{width:13px;height:13px;border-radius:50%;background:var(--rc-pin-open);position:relative}.key .c{background:var(--rc-pin-closed)}.key .c:after{content:"";position:absolute;left:2.5px;right:2.5px;top:5px;height:3px;background:#fff;border-radius:1px}
.key .s{width:9px;height:9px;background:var(--rc-pin-soon)}.cr{position:absolute;right:0;bottom:0;font-size:7.5px;line-height:1.2;color:var(--rc-dim);background:rgba(255,255,255,.72);padding:1px 4px;border-radius:3px 0 0 0}</style>`;
const BRAND = '<div class="brand"><img src="/shared/icon.svg" alt="">railcrossing.uk</div>';
const crossingPicture = e => `${HEAD}<div class="words">${BRAND}<h1><span id="name">${esc(e.name.replace(/\s+level crossing$/i, ''))}</span><span>level crossing</span></h1>
<p>See when the barriers<br>open and close</p></div><div class="phone"><div class="screen"><iframe src="/${e.id}/"></iframe></div></div>
<script>var n=document.getElementById('name');for(var s=34;s>24&&(n.scrollHeight>s*1.06*2+4||n.scrollWidth>n.clientWidth);s--)n.parentNode.style.fontSize=s+'px';
window.ready=function(){var d=document.querySelector('iframe').contentDocument,t=d&&d.getElementById('statusTitle');
return !!t&&/^barriers closed$/i.test(t.textContent)&&d.querySelectorAll('.cr-row:not(.cr-skel)').length>=3&&d.fonts.status==='loaded'&&document.fonts.status==='loaded'}</script>`;

// ---- the map ------------------------------------------------------------------------------------
// The homepage's base map and dots, drawn bigger: a shared picture is seen about 350 px wide. Every other live crossing,
// west to east, is shown closed, so there are always both colours; closed goes on top, as on the site (Rich, 31 Dec 2026).
// The words sit in the sea: the picture is fitted with 140 px clear under VIEW, the stretch of Sussex coast Rich approved
// (Yapton to Pevensey, 1 Jan 2027). It is fixed: fitted to every live crossing, one in London zoomed it out to France, with
// the Sussex dots in a heap. A live crossing outside it is named when this runs; moving the view is Rich's choice.
const VIEW = [[-0.60844, 50.79544], [0.34377, 50.83568]];
const inView = e => e.lon >= VIEW[0][0] - .05 && e.lon <= VIEW[1][0] + .05 && e.lat >= VIEW[0][1] - .05 && e.lat <= VIEW[1][1] + .1;
function mapPicture() {
  const R = 10, RING = 2.2, box = Math.round(R * 2 + 6);
  const at = Object.fromEntries(live.filter(inView).map((e, i) => [e.id, i % 2 === 0]));
  const data = { type: 'FeatureCollection', features: dir.map(e => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [e.lon, e.lat] },
    properties: { live: !!e.id, closed: !!at[e.id] } })) };
  const away = live.filter(e => !inView(e)).map(e => e.id);
  if (away.length) console.log(`not on the map picture, which shows the Sussex coast: ${away.join(', ')}. Tell Rich; the view is VIEW in this file`);
  return `${HEAD}<link rel="stylesheet" href="https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.css">
<script src="https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.js"></script><script src="/shared/map-style.js"></script>
<div id="m"></div><div class="sea">${BRAND}<h1>Live level crossing barrier times</h1><div class="key"><span><i></i>Open</span><span><i class="c"></i>Closed</span><span><i class="s"></i>Coming soon</span></div></div>
<div class="cr">© OpenStreetMap contributors · OpenMapTiles · OpenFreeMap</div><script>
var done=false;window.ready=function(){return done&&document.fonts.status==='loaded'};
var map=new maplibregl.Map({container:'m',style:'https://tiles.openfreemap.org/styles/${T('map-base')}',bounds:${inScript(VIEW)},fitBoundsOptions:{padding:{top:95,bottom:140,left:40,right:40}},
  interactive:false,attributionControl:false,fadeDuration:0,preserveDrawingBuffer:true});
function sign(){var P=4,r=${R}*P,n=2*Math.ceil(r+${RING}*P+2),m=n/2,c=document.createElement('canvas');c.width=c.height=n;var x=c.getContext('2d');
  function disc(q,f){x.fillStyle=f;x.beginPath();x.arc(m,m,q,0,7);x.fill()}disc(r+${RING}*P,'${T('pin-live-ring')}');disc(r,'${T('pin-closed')}');
  x.fillStyle='${T('pin-live-ring')}';x.beginPath();x.roundRect(m-.625*r,m-.18*r,1.25*r,.36*r,.12*r);x.fill();return x.getImageData(0,0,n,n)}
map.on('load',function(){
  RM.style.planStyle(map.getStyle(),'${T('map-plan')}').forEach(function(o){try{if(!map.getLayer(o.id))return;
    if(o.op==='visibility')map.setLayoutProperty(o.id,'visibility',o.value);else if(o.op==='paint')map.setPaintProperty(o.id,o.prop,o.value);
    else if(o.op==='minzoom')map.setLayerZoomRange(o.id,o.min,24);else if(o.op==='filter')map.setFilter(o.id,o.value)}catch(x){}});
  // A town's name may sit on any side of it, and is left out where a crossing's dot would cover it ('keep' is placed first).
  map.getStyle().layers.forEach(function(l){if(l.type!=='symbol'||!/place|city|town/.test(l.id)||!(l.layout||{})['text-field'])return;
    map.setLayoutProperty(l.id,'text-variable-anchor',['top','bottom','right','left']);map.setLayoutProperty(l.id,'text-radial-offset',.45);map.setLayoutProperty(l.id,'text-justify','auto')});
  map.addSource('c',{type:'geojson',data:${inScript(data)}});
  map.addLayer({id:'soon',type:'circle',source:'c',filter:['!',['get','live']],paint:{'circle-radius':3.6,'circle-color':'${T('pin-soon')}','circle-stroke-color':'${T('pin-soon-ring')}','circle-stroke-width':1}});
  map.addLayer({id:'open',type:'circle',source:'c',filter:['all',['get','live'],['!',['get','closed']]],paint:{'circle-radius':${R},'circle-color':'${T('pin-open')}','circle-stroke-color':'${T('pin-live-ring')}','circle-stroke-width':${RING}}});
  map.addImage('closed',sign(),{pixelRatio:4});
  map.addLayer({id:'closed',type:'symbol',source:'c',filter:['get','closed'],layout:{'icon-image':'closed','icon-allow-overlap':true,'icon-ignore-placement':true}});
  map.addImage('box',{width:${box},height:${box},data:new Uint8Array(4*${box}*${box})});
  map.addImage('dot',{width:10,height:10,data:new Uint8Array(400)});
  map.addLayer({id:'keep',type:'symbol',source:'c',layout:{'icon-image':['case',['get','live'],'box','dot'],'icon-allow-overlap':true}});
  map.once('idle',function(){done=true})});</script>`;
}

// ---- Chrome, off-screen, driven over the DevTools protocol ----------------------------------------
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webp': 'image/webp', '.png': 'image/png', '.webmanifest': 'application/json' };
const made = {};
const server = createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (made[p]) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(made[p]); }
  if (p.endsWith('/')) p += 'index.html';
  const f = resolve(join(ROOT, p));
  if (!f.startsWith(ROOT + '/') || !existsSync(f) || !extname(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[extname(f)] || 'application/octet-stream' }); res.end(readFileSync(f));
}).listen(0, '127.0.0.1');
await new Promise(r => server.on('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const port = 9300 + Math.floor(Math.random() * 400);
const chrome = spawn(CHROME, [`--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), 'share-'))}`,
  '--window-position=-4000,0', `--window-size=${W + 40},${H + 200}`,
  '--force-color-profile=srgb',                        // without it the Mac's own screen profile dulls every colour
  '--no-first-run', '--no-default-browser-check',
  '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', 'about:blank'], { stdio: 'ignore' });
let ws;
try {
  let target;
  for (let i = 0; i < 150 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page'); } catch {}
  }
  if (!target) throw new Error('Chrome did not start');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => ws.readyState === 1 ? r() : ws.addEventListener('open', r));
  let id = 0; const waiting = {};
  ws.addEventListener('message', m => { const d = JSON.parse(m.data); if (d.id && waiting[d.id]) { waiting[d.id](d); delete waiting[d.id]; } });
  const send = (method, params = {}) => new Promise(r => { const i = ++id; waiting[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Page.enable'); await send('Network.enable');
  await send('Network.setBlockedURLs', { urls: ['*gc.zgo.at*', '*goatcounter*'] });
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: false });
  async function shoot(name, html, dest) {
    made[`/_share/${name}`] = html;
    await send('Page.navigate', { url: `${base}/_share/${name}` });
    let ok = false;
    for (let i = 0; i < 80 && !ok; i++) {
      await sleep(400);
      const r = await send('Runtime.evaluate', { expression: '!!(window.ready&&window.ready())', returnByValue: true });
      ok = !!(r.result && r.result.result && r.result.result.value === true);
    }
    if (!ok) throw new Error(`${name}: the picture did not finish drawing in 32 s`);
    await sleep(600);                                  // the sign's and the box's own settling
    const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: W, height: H, scale: 1 } });
    const png = Buffer.from(shot.result.data, 'base64');
    if (png.readUInt32BE(16) !== 1200 || png.readUInt32BE(20) !== 630) throw new Error(`${name}: came out ${png.readUInt32BE(16)} x ${png.readUInt32BE(20)}, not 1200 x 630`);
    writeFileSync(join(ROOT, dest), png);
    console.log(`${dest}: ${Math.round(png.length / 1024)} KB`);
  }
  for (const e of todo) {
    const rts = await routes(e.id);
    const s = await send('Page.addScriptToEvaluateOnNewDocument', { source: stub(payload(e.id, rts)) });
    await shoot(e.id, crossingPicture(e), `${e.id}/share.png`);
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: s.result.identifier });
  }
  await shoot('map', mapPicture(), 'shared/share-map.png');
  console.log('now: node scripts/build-crossings.js   (the pages offer the new pictures)');
} catch (e) { console.error(e.message); process.exitCode = 1; } finally { if (ws) ws.close(); chrome.kill(); server.close(); }
