#!/usr/bin/env node
'use strict';
// Capacity check (crossing-launch, "The server's room"): reads capacity-sample.sh's samples and says GO or PAUSE.
//
//   node .claude/skills/crossing-launch/scripts/capacity-read.js <samples.log>              before a launch
//   node .claude/skills/crossing-launch/scripts/capacity-read.js <before.log> <after.log>   a day after: what it added
//   the always-on samples: join the days (cat always-*.log > all.log) and give --hours 25: the last 25 hours of the file
//   options: --hours <the last N hours only> --share <vCPU guaranteed, default 0.25> --cpu-limit <% of the share, default 60> --mem-floor <MB, default 250>
//
// What the machine ASKED for = delivered + held back (steal), from /proc/stat, in vCPU (1 = one virtual CPU busy all the
// time). The guaranteed share: Oracle VM.Standard.E2.1.Micro = 1/8 OCPU and 1 OCPU = 2 vCPU on x86, so 0.25 vCPU; more
// is given only now and then, and the shortfall shows as steal (live-crossings ticket 02, 17-19 Dec 2026). On another
// machine pass --share (its dedicated vCPUs). Never judge from a process's own CPU counter (ps, top, systemctl
// CPUUsageNSec): on this machine it INCLUDES the time the machine was held back (ticket 02: 296 of 298 five-minute
// steps had the services' counters above the machine's delivered CPU).
//
// PAUSE when the busiest 60 minutes asked for more than --cpu-limit % of the share, or free memory (MemAvailable)
// fell below --mem-floor MB at any sample. The busiest 60 minutes leave out the hour after any restart of the first
// service (a pid change: a restart reads the national timetable, a one-off peak) and the sampler's first hour (a
// restart just before it can't be seen). Exit 0 = GO, 1 = PAUSE, 2 = unreadable input.

const fs = require('fs');

const args = process.argv.slice(2);
const opt = { share: 0.25, cpuLimit: 60, memFloor: 250, hours: Infinity };
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--hours') opt.hours = Number(args[++i]);
  else if (args[i] === '--share') opt.share = Number(args[++i]);
  else if (args[i] === '--cpu-limit') opt.cpuLimit = Number(args[++i]);
  else if (args[i] === '--mem-floor') opt.memFloor = Number(args[++i]);
  else files.push(args[i]);
}
if (!files.length || files.length > 2 || ![opt.share, opt.cpuLimit, opt.memFloor, opt.hours].every(n => n > 0)) {
  console.error('usage: capacity-read.js <samples.log> [<after.log>] [--share 0.25] [--cpu-limit 60] [--mem-floor 250]');
  process.exit(2);
}

function parse(file) {
  let hz = 100;
  const samples = [];
  let cur = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let m;
    if ((m = line.match(/^hz (\d+)/))) { hz = Number(m[1]); continue; }
    if (line.startsWith('=== ')) { cur = { t: line.slice(4).trim(), n: 0, svc: [] }; samples.push(cur); continue; }
    if (!cur) continue;
    cur.n++;
    if (cur.n === 1 && /^\d+$/.test(line)) { cur.epoch = Number(line); continue; }
    if (line.startsWith('cpu ')) { cur.cpu = line.trim().split(/\s+/).slice(1).map(Number); continue; }
    if ((m = line.match(/^(pswpin|pswpout) (\d+)/))) { cur[m[1]] = Number(m[2]); continue; }
    if ((m = line.match(/^MemAvailable:\s+(\d+) kB/))) { cur.memKB = Number(m[1]); continue; }
    if ((m = line.match(/^svc (\S+) (\d+) (\d+) (\d+)/))) cur.svc.push({ name: m[1], pid: Number(m[2]), ticks: Number(m[3]) + Number(m[4]) });
  }
  const all = samples.filter(s => s.epoch && s.cpu && s.memKB != null).sort((a, b) => a.epoch - b.epoch), end = all.length ? all[all.length - 1].epoch : 0, ok = all.filter(s => s.epoch >= end - opt.hours * 3600);
  if (ok.length < 14) { console.error(`${file}: only ${ok.length} usable samples (need over an hour)`); process.exit(2); }
  return { hz, samples: ok };
}

function analyse(file) {
  const { hz, samples } = parse(file);
  const first = samples[0].svc[0] && samples[0].svc[0].name;
  const steps = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i], dt = b.epoch - a.epoch;
    if (dt <= 0) continue;
    const d = b.cpu.map((v, k) => v - a.cpu[k]);
    const delivered = (d[0] + d[1] + d[2] + d[5] + d[6]) / dt / hz, steal = (d[7] || 0) / dt / hz;
    const svc = {};
    for (const s of b.svc) {
      const p = a.svc.find(x => x.name === s.name);
      svc[s.name] = p && p.pid === s.pid ? (s.ticks - p.ticks) / dt / hz : null;   // null = restarted in this step
    }
    steps.push({ t0: a.epoch, t1: b.epoch, delivered, steal, asked: delivered + steal, svc,
      restart: first != null && svc[first] === null, swapin: (b.pswpin || 0) - (a.pswpin || 0) });
  }
  // Left out of the busiest 60 minutes: the sampler's first hour, and the hour from any restart of the first service.
  const quietFrom = [samples[0].epoch, ...steps.filter(s => s.restart).map(s => s.t0)];
  for (const s of steps) s.excluded = quietFrom.some(r => s.t1 > r && s.t0 < r + 3600);
  let best = null;
  for (let i = 0; i < steps.length; i++) {
    let j = i, sum = 0, secs = 0, bad = false;
    while (j < steps.length && steps[j].t1 - steps[i].t0 <= 3660) {
      if (steps[j].excluded) bad = true;
      sum += steps[j].asked * (steps[j].t1 - steps[j].t0); secs += steps[j].t1 - steps[j].t0; j++;
    }
    if (bad || secs < 3540) continue;
    const avg = sum / secs;
    if (!best || avg > best.avg) best = { avg, from: steps[i].t0, to: steps[i].t0 + secs };
  }
  let low = samples[0];
  for (const s of samples) if (s.memKB < low.memKB) low = s;
  const secs = steps.reduce((n, s) => n + (s.t1 - s.t0), 0);
  const w = f => steps.reduce((n, s) => n + f(s) * (s.t1 - s.t0), 0) / secs;
  const perSvc = {};
  for (const name of Object.keys(steps[0].svc)) {
    const ok = steps.filter(s => s.svc[name] != null);
    const sec = ok.reduce((n, s) => n + (s.t1 - s.t0), 0);
    perSvc[name] = sec ? ok.reduce((n, s) => n + s.svc[name] * (s.t1 - s.t0), 0) / sec : null;
  }
  return { file, samples, steps, best, low, avgAsked: w(s => s.asked), avgSteal: w(s => s.steal), perSvc,
    restarts: steps.filter(s => s.restart).map(s => s.t0) };
}

const utc = e => new Date(e * 1000).toISOString().slice(0, 16).replace('T', ' ');
const pct = v => Math.round(100 * v / opt.share);

function report(r, label) {
  const s = r.samples;
  console.log(`${label}${r.file}`);
  console.log(`  ${s.length} samples, ${utc(s[0].epoch)} to ${utc(s[s.length - 1].epoch)} UTC; guaranteed share ${opt.share} vCPU`);
  if (r.restarts.length) console.log(`  restarts of ${Object.keys(r.perSvc)[0]} (the hour after each left out): ${r.restarts.map(utc).join(', ')}`);
  if (r.best) console.log(`  busiest 60 min: ${utc(r.best.from)} to ${utc(r.best.to).slice(11)} UTC, asked ${r.best.avg.toFixed(3)} vCPU = ${pct(r.best.avg)}% of the share (limit ${opt.cpuLimit}%)`);
  else console.log('  busiest 60 min: none measurable (every hour had a restart or was the first hour)');
  console.log(`  lowest free memory: ${Math.round(r.low.memKB / 1024)} MB at ${utc(r.low.epoch)} UTC (floor ${opt.memFloor} MB)`);
  const svc = Object.entries(r.perSvc).filter(([, v]) => v != null).map(([k, v]) => `${k} ${v.toFixed(3)}`).join(', ');
  console.log(`  whole period: asked ${r.avgAsked.toFixed(3)} vCPU on average (${pct(r.avgAsked)}% of the share), ${Math.round(100 * r.avgSteal / r.avgAsked)}% of it held back; by service (their own counters, incl. held back): ${svc}`);
}

function verdict(r) {
  const why = [];
  if (!r.best) why.push('no busiest hour could be measured: sample again without restarts');
  else if (pct(r.best.avg) > opt.cpuLimit) why.push(`busiest 60 min at ${pct(r.best.avg)}% of the share (limit ${opt.cpuLimit}%)`);
  if (r.low.memKB / 1024 < opt.memFloor) why.push(`free memory down to ${Math.round(r.low.memKB / 1024)} MB (floor ${opt.memFloor} MB)`);
  return why;
}

const runs = files.map(analyse);
runs.forEach((r, i) => report(r, files.length === 2 ? (i ? 'AFTER  ' : 'BEFORE ') : ''));
if (runs.length === 2) {
  const [b, a] = runs;
  const busy = b.best && a.best ? `${(a.best.avg - b.best.avg >= 0 ? '+' : '')}${(a.best.avg - b.best.avg).toFixed(3)} vCPU (${pct(a.best.avg) - pct(b.best.avg) >= 0 ? '+' : ''}${pct(a.best.avg) - pct(b.best.avg)} points)` : 'not measurable';
  const avg = a.avgAsked - b.avgAsked;
  console.log(`ADDED  busiest 60 min ${busy}; average ${avg >= 0 ? '+' : ''}${avg.toFixed(3)} vCPU; lowest free memory ${Math.round((a.low.memKB - b.low.memKB) / 1024)} MB`);
}
const why = verdict(runs[runs.length - 1]);
console.log(why.length ? `PAUSE: ${why.join('; ')}` : 'GO: under both limits');
process.exit(why.length ? 1 : 0);
