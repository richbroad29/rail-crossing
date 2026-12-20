#!/usr/bin/env node
// Makes the smaller copies of each crossing's local map picture (PageSpeed, 2026-12-20): <slug>/local-map-420.webp
// and local-map-610.webp beside the 720 x 480 <slug>/local-map.webp that scripts/render-local-maps.mjs draws, so a
// page can offer all three and each screen takes the one it needs (scripts/build-crossings.js, localMapHtml).
// Chrome takes the first copy at least as sharp as the screen. The picture is 412 px wide on a computer and 344 px
// on a 412 px phone, so: 420 for a computer at normal sharpness, 610 for a 1.75x phone (Google's test phone needs
// 344 x 1.75 = 602), the 720 original for sharper phones.
// Google's "improve image delivery" counts a picture's pixels beyond its place on the page as waste, judged WITHOUT
// the screen's sharpness, and lets 12 KB of it pass when the page offers widths. For the 610 copy on the test phone
// that is 68% of the file, so the file must stay under 18,000 bytes: it is written at the original's quality and,
// if bigger than BUDGET, again a step lower until it fits (a busy town map needs it: Lancing's fits at 0.62 and
// reads the same, 2026-12-20).
//
// Run on the Mac (needs Google Chrome, which does the shrinking: the sharpest resize available here, and it writes
// WebP); render-local-maps.mjs runs it itself for the pictures it makes. Then rebuild the pages.
//   node scripts/local-map-sizes.mjs             every picture whose copies are missing or older than it
//   node scripts/local-map-sizes.mjs portslade   one, by its page address (always remade)
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const SIZES = [420, 610];          // plus the 720 original; build-crossings.js lists the same three
const QUALITY = 0.82;                     // as render-local-maps.mjs's own capture
const BUDGET = { 610: 17200 };            // bytes: 12,288 / 0.682 = 18,000, less a margin
const LOWEST = 0.58;                      // the floor: stop there and say so rather than blur the street names
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const all = readdirSync(ROOT).filter((d) => existsSync(join(ROOT, d, 'local-map.webp')));
const todo = (only.length ? only : all).filter((slug) => {
  const src = join(ROOT, slug, 'local-map.webp');
  if (!existsSync(src)) { console.error(`${slug}: no local-map.webp`); process.exitCode = 1; return false; }
  if (only.length) return true;
  return SIZES.some((w) => { const f = join(ROOT, slug, `local-map-${w}.webp`); return !existsSync(f) || statSync(f).mtimeMs < statSync(src).mtimeMs; });
});
if (!todo.length) { console.log('every local map picture has its smaller copies'); process.exit(process.exitCode || 0); }

const port = 9900 + Math.floor(Math.random() * 90);
const profile = mkdtempSync(join(tmpdir(), 'rc-mapsizes-'));
const chrome = spawn(CHROME, ['--headless=new', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
let target;
for (let i = 0; i < 100 && !target; i++) {
  await sleep(200);
  try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch {}
}
if (!target) { console.error('Chrome did not start'); process.exit(1); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0; const waiting = {};
ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && waiting[d.id]) { waiting[d.id](d); delete waiting[d.id]; } });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });

try {
  for (const slug of todo) {
    const src = readFileSync(join(ROOT, slug, 'local-map.webp')).toString('base64');
    const made = [];
    for (const w of SIZES) for (let q = QUALITY; ; q = Math.round((q - 0.04) * 100) / 100) {
      const r = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
        const blob = await (await fetch('data:image/webp;base64,${src}')).blob();
        const full = await createImageBitmap(blob);
        if (full.width !== 720 || full.height !== 480) throw new Error('local-map.webp is ' + full.width + ' x ' + full.height + ', not 720 x 480');
        const h = Math.round(${w} * full.height / full.width);
        const bmp = await createImageBitmap(blob, { resizeWidth: ${w}, resizeHeight: h, resizeQuality: 'high' });
        const c = new OffscreenCanvas(${w}, h); c.getContext('2d').drawImage(bmp, 0, 0);
        const out = await c.convertToBlob({ type: 'image/webp', quality: ${q} });
        if (out.type !== 'image/webp') throw new Error('Chrome wrote ' + out.type + ', not WebP');
        const b = new Uint8Array(await out.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
        return btoa(s);
      })()` });
      const res = r.result;
      if (res.exceptionDetails) throw new Error(`${slug} ${w}: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
      const buf = Buffer.from(res.result.value, 'base64');
      if (BUDGET[w] && buf.length > BUDGET[w] && q - 0.04 >= LOWEST - 1e-9) continue;
      if (BUDGET[w] && buf.length > BUDGET[w]) { console.error(`${slug}: local-map-${w}.webp is ${buf.length} bytes even at quality ${q}, over the ${BUDGET[w]} budget (Google's 12 KB allowance)`); process.exitCode = 1; }
      writeFileSync(join(ROOT, slug, `local-map-${w}.webp`), buf);
      made.push(`${w} (${(buf.length / 1024).toFixed(1)} KB${q < QUALITY ? ', quality ' + q : ''})`);
      break;
    }
    console.log(`${slug}: local-map.webp ${(statSync(join(ROOT, slug, 'local-map.webp')).size / 1024).toFixed(1)} KB -> ${made.join(', ')}`);
  }
} finally { ws.close(); chrome.kill(); await sleep(300); rmSync(profile, { recursive: true, force: true }); }
