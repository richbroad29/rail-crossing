// Say it once (live-crossings tickets 06 + 11, Rich agreed 20 Dec 2026): in every state where the page used to repeat the
// state's words ("Closing soon" x4 + "Soon", "held" x4), the heading names the state ONCE, the line under it says why or
// when, the two boxes give a figure or "Overdue", and the closure rows give the clock time and the trains.
//   - overdue close (the time has passed, the closure has not started): line "Expected at 18:53"; Next close "Overdue" with
//     no "Lasts" (the reopen holds when the barrier is late, so that figure would contradict Next open); row pill
//     "Overdue" and "Open in ...".
//   - held close: Closing soon when its minimum is within 90 s (the barrier record: imminent in 81.5% of held seconds);
//     line "Waiting for the train ahead" (queued) or "Train slower than expected"; a minimum is its figure + "or more";
//     "Overdue" once it has run out; Next open beside it is a minimum too.
//   - a closure that has ended is not listed.
// Runs the REAL shared/predict.js + closure-card.js + crossing.js against a stub DOM at a frozen clock, as replay.js does.
//   node .claude/skills/crossing-audit/scripts/say-once-test.js [repo-root]
const fs = require('fs'), path = require('path');
const REPO = process.argv[2] || path.resolve(__dirname, '../../../..');

const els = {};
const mkEl = id => ({ id, textContent: '', innerHTML: '', className: '', disabled: false,
  style: new Proxy({}, { set: (o, k, v) => (o[k] = v, true), get: (o, k) => o[k] || '' }),
  classList: { _s: new Set(), add(...c) { c.forEach(x => this._s.add(x)); }, remove(...c) { c.forEach(x => this._s.delete(x)); },
               contains(c) { return this._s.has(c); } },
  setAttribute() {}, getAttribute() { return ''; }, offsetWidth: 0, offsetHeight: 0 });
global.document = { getElementById(id) { return els[id] || (els[id] = mkEl(id)); }, querySelectorAll() { return { forEach() {} }; }, title: '' };
Object.defineProperty(global, 'navigator', { value: { userAgent: 'node' }, configurable: true, writable: true });
global.window = { location: { search: '' } };
global.fetch = () => Promise.reject(new Error('no network'));
global.setInterval = global.setTimeout = () => 0;
global.clearInterval = global.clearTimeout = () => {};
const rd = f => fs.readFileSync(path.join(REPO, 'shared', f), 'utf8');
const app = new Function(rd('predict.js') + ';\n' + rd('closure-card.js') + ';\n' + rd('crossing.js') +
  ';return { takeData, useTrains, updateStatus, setCFG: c => { CFG = c; } };')();
const CFGS = JSON.parse(rd('crossings.json'));
const RealDate = Date;
const setNow = ms => { global.Date = class extends RealDate { constructor(...a) { a.length ? super(...a) : super(ms); } static now() { return ms; } }; };
const strip = h => h.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&gt;/g, '>').trim();

// The page at `now` after a poll answered `payload` (received at `now`).
function show(crossing, closures, nowISO) {
  app.setCFG(CFGS[crossing]);
  const t = RealDate.parse(nowISO); setNow(t);
  app.useTrains(app.takeData({ upcomingClosures: closures, closureCount: closures.length }));
  app.updateStatus();
  const txt = id => (els[id] ? els[id].textContent : '');
  const rows = (els.closureList ? els.closureList.innerHTML : '').split('<div class="cr-row').slice(1).map(r => {
    const g = cls => { const m = r.match(new RegExp('<span class="' + cls + '[^"]*">([\\s\\S]*?)</span>')); return m ? strip(m[1]) : ''; };
    return [g('cr-when'), g('cr-pill'), g('cr-under')].join(' | ');
  });
  return { heading: txt('statusTitle'), line: txt('statusMsg'), close: [txt('c0label'), txt('c0value'), txt('c0sub')].join(' | '),
           open: [txt('c1label'), txt('c1value'), txt('c1sub')].join(' | '), row: rows[0] || '', rows };
}
const words = v => [v.heading, v.line, v.close, v.open, v.row].join(' ').toLowerCase().match(/soon|held|any moment/g) || [];

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}  (${a})`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const tr = (headcode, direction, origin, destination) => ({ headcode, direction, origin, destination, bestTime: '2026-12-16T09:00:00Z', trainType: 'passenger', source: 'ldbsv' });

console.log('Decision 1: the barrier is due but not down yet');
{
  // Yapton 16 Dec 18:53:21 (Rich's screenshot): the Mac recorder's stream at that second, first three closures.
  const ps = [
    { start: '2026-12-16T18:53:10Z', predictedStart: '2026-12-16T18:53:10Z', end: '2026-12-16T18:55:45Z', closeConfirmed: true, barrier: 'awaiting',
      trains: [tr('1S55', 'down', 'Portsmouth & Southsea', 'Brighton'), tr('1C50', 'up', 'London Victoria', 'Portsmouth Harbour')] },
    { start: '2026-12-16T18:58:15Z', predictedStart: '2026-12-16T18:58:15Z', end: '2026-12-16T19:00:38Z', barrier: 'awaiting', trains: [tr('1N51', 'down', 'Southampton Central', 'Brighton')] },
    { start: '2026-12-16T19:03:48Z', predictedStart: '2026-12-16T19:03:48Z', end: '2026-12-16T19:07:38Z', barrier: 'awaiting', trains: [tr('1C57', 'up', 'Portsmouth Harbour', 'Horsham')] }];
  const v = show('yapton', ps, '2026-12-16T18:53:21Z');
  check('Yapton 18:53:21: heading', v.heading, 'CLOSING SOON');
  check('...the line says when it was expected', v.line, 'Expected at 18:53');
  check('...Next close "Overdue", no "Lasts" under it', v.close, 'Next Close | Overdue | ');
  check('...Next open unchanged', v.open, 'Next Open | 2m 24s | Lasts 2m 30s');
  check('...the row: its time, "Overdue", when it reopens', v.row, '18:53 | Overdue | Open in 2m 24s');
  check('...the state\'s words once on screen', words(v).length, 1);
  // Portslade: no barrier bit; the close countdown has reached zero before the train reaches its trigger.
  const pz = [{ start: '2026-12-16T13:55:20Z', predictedStart: '2026-12-16T13:54:10Z', end: '2026-12-16T13:56:50Z', trains: [tr('1N29', 'east', 'Southampton Central', 'Brighton')] }];
  const z = show('portslade', pz, '2026-12-16T13:54:30Z');
  check('Portslade, countdown at zero: heading / line / box / row', [z.heading, z.line, z.close, z.row],
        ['CLOSING SOON', 'Expected at 13:54', 'Next Close | Overdue | ', '13:54 | Overdue | Open in 2m 20s']);
  check('...once on screen', words(z).length, 1);
  // Barrier still down past its open time (Yapton "Any moment").
  const po = [{ start: '2026-12-16T18:53:30Z', predictedStart: '2026-12-16T18:53:30Z', end: '2026-12-16T18:55:45Z', closeConfirmed: true, barrier: 'down',
    trains: [tr('1S55', 'down', 'Portsmouth & Southsea', 'Brighton')] }];
  const o = show('yapton', po, '2026-12-16T18:55:50Z');
  check('open overdue: heading / line / box / row', [o.heading, o.line, o.close.split(' | ').slice(0, 2).join(' | '), o.row],
        ['BARRIERS CLOSED', 'Opening any moment', 'Next Open | Overdue', 'Now |  | Was due to open at 18:55']);
  // A closure that has ended is not listed (it used to read "08:41 · Any moment now" until the next poll dropped it).
  const pe = [{ start: '2026-12-16T08:41:39Z', predictedStart: '2026-12-16T08:41:39Z', end: '2026-12-16T08:45:00Z', trains: [tr('1S07', 'east', 'Portsmouth Harbour', 'Brighton')] },
    { start: '2026-12-16T08:57:14Z', predictedStart: '2026-12-16T08:57:14Z', end: '2026-12-16T09:00:02Z', trains: [tr('1H08', 'west', 'London Victoria', 'Littlehampton')] }];
  const e = show('portslade', pe, '2026-12-16T08:45:07Z');
  check('an ended closure is not listed: the first row is the next one', e.row, '08:57 | In 12 min | Closed for 2m 50s');
}

console.log('\nDecision 2: a train is held');
{
  // Portslade 16 Dec 08:46:18 (Rich's screenshot): 1H15 queued behind 1S07 standing at Portslade station; the 08:46:12 answer
  // (served closures log) with the reason and since the poll carried (held log: 08:45:26.391, queued).
  const ps = [
    { start: '2026-12-16T08:47:06.000Z', predictedStart: '2026-12-16T08:46:11.000Z', end: '2026-12-16T08:48:20Z', closePending: true, holdingOpen: false,
      closePendingReason: 'queued', closePendingSince: '2026-12-16T08:45:26.391Z', trains: [tr('1H15', 'east', 'Littlehampton', 'London Victoria')] },
    { start: '2026-12-16T08:57:14Z', predictedStart: '2026-12-16T08:57:14Z', end: '2026-12-16T09:00:02Z',
      trains: [tr('1H08', 'west', 'London Victoria', 'Littlehampton'), tr('1N09', 'east', 'Southampton Central', 'Brighton')] },
    { start: '2026-12-16T09:01:14Z', predictedStart: '2026-12-16T09:01:14Z', end: '2026-12-16T09:02:55Z', trains: [tr('1N16', 'west', 'Brighton', 'Southampton Central')] }];
  const v = show('portslade', ps, '2026-12-16T08:46:18Z');
  check('08:46:18: heading amber, not green', v.heading, 'CLOSING SOON');
  check('...the line says why', v.line, 'Waiting for the train ahead');
  check('...Next close: the minimum has run out', v.close, 'Next Close | Overdue | ');
  check('...Next open: a minimum, not a countdown', v.open, 'Next Open | 2m 2s | or more');
  check('...the row: when it was due, grey "Overdue"', v.row, '08:45 | Overdue | Closed for 2m 10s');
  check('...no "held" anywhere; the state\'s words once', words(v), ['soon']);
  // Slower than expected (unstruck): Portslade 16 Dec 11:03:50, Brighton -> Chichester, minimum now + 59 s.
  const pu = [{ start: '2026-12-16T11:04:49Z', predictedStart: '2026-12-16T11:04:49Z', end: '2026-12-16T11:06:25Z', closePending: true,
    closePendingReason: 'unstruck', closePendingSince: '2026-12-16T11:03:28Z', trains: [tr('2Y24', 'west', 'Brighton', 'Chichester')] }];
  const u = show('portslade', pu, '2026-12-16T11:03:50Z');
  check('slower than expected: heading / line / box / row', [u.heading, u.line, u.close, u.open, u.row],
        ['CLOSING SOON', 'Train slower than expected', 'Next Close | 59s | or more', 'Next Open | 2m 35s | or more', '11:03 |  | Closed for 1m 40s']);
  // The same 90-second rule as any close: a minimum further off leaves the barriers open.
  const pf = [{ ...pu[0], start: '2026-12-16T11:05:30Z', predictedStart: '2026-12-16T11:05:30Z' }];
  check('a minimum over 90 s off: still Barriers open', show('portslade', pf, '2026-12-16T11:03:50Z').heading, 'BARRIERS OPEN');
  // No reason sent (the push stream does not carry it yet): the general words, and a dash for the time.
  const pn = [{ ...pu[0], closePendingReason: undefined, closePendingSince: undefined }];
  const n = show('portslade', pn, '2026-12-16T11:03:50Z');
  check('no reason sent: "Train slower than expected", row "—"', [n.line, n.row.split(' | ')[0]], ['Train slower than expected', '—']);
  // Train not yet clear of the crossing: the open is a minimum, said once in the line.
  const pc = [{ start: '2026-12-16T08:46:48Z', predictedStart: '2026-12-16T08:46:48Z', end: '2026-12-16T08:48:30Z', holdingOpen: true,
    trains: [tr('1H15', 'east', 'Littlehampton', 'London Victoria')] }];
  const c = show('portslade', pc, '2026-12-16T08:47:53Z');
  check('train not clear: line / box / row', [c.heading, c.line, c.close, c.row],
        ['BARRIERS CLOSED', 'Opening once the train is clear', 'Next Open | 37s | or more', 'Now |  | Open in 37s or more']);
}

// Held behind a train going the same way (closeBehind; live-crossings ticket 07): the soonest it can close is that train's
// barrier-up, a moment: the figure counts down to it between messages, still "or more", and its row carries that time,
// not when the hold began (Yapton 16 Dec 18:56:29: 1B59 behind 1C57, soonest 19:05:20).
{
  const behind = x => [{ start: '2026-12-16T19:06:26Z', predictedStart: '2026-12-16T19:05:20Z', end: '2026-12-16T19:06:26Z', closePending: true,
    closePendingReason: 'queued', closePendingSince: '2026-12-16T18:56:20Z', ...x, trains: [tr('1B59', 'up', 'Littlehampton', 'London Victoria')] }];
  const at = (x, received, now) => { show('yapton', behind(x), received); setNow(RealDate.parse(now)); app.updateStatus();
    return [els.c0value.textContent, els.c0sub.textContent, strip((els.closureList.innerHTML.match(/<span class="cr-when[^>]*>([^<]*)/) || [])[1] || '')]; };
  const v = show('yapton', behind({ closeBehind: true }), '2026-12-16T19:02:20Z');
  check('behind the train ahead: line / box / row', [v.line, v.close, v.row], ['Waiting for the train ahead', 'Next Close | 3m 0s | or more', '19:05 |  | Closed for 1m 10s']);
  check('...4 s on, no new message: counts down', at({ closeBehind: true }, '2026-12-16T19:02:20Z', '2026-12-16T19:02:24Z').slice(0, 2), ['2m 56s', 'or more']);
  check('...the train ahead itself overdue to clear (closeMin): the figure stands still', at({ closeBehind: true, closeMin: true }, '2026-12-16T19:02:20Z', '2026-12-16T19:02:24Z').slice(0, 2), ['3m 0s', 'or more']);
  check('any other held close: stands still, its row says since when, as before', at({}, '2026-12-16T19:02:20Z', '2026-12-16T19:02:24Z'), ['3m 0s', 'or more', '18:56']);
}

console.log('\nAn hour or more away: hours and minutes, lengths to the nearest minute; nearer, nothing changes (Rich, 26 Dec 2026)');
{
  // Polegate 26 Dec 07:43:04 (Rich's screenshot: "824m 28s", "Open for 99m 50s", "In 824 min"): its first three closures as served at 07:46,
  // to within 2 s, set so the countdown is the screenshot's.
  const t = (headcode, direction, origin, destination, bestTime) => ({ ...tr(headcode, direction, origin, destination), bestTime });
  const ps = [
    { start: '2026-12-26T21:27:32Z', predictedStart: '2026-12-26T21:27:32Z', end: '2026-12-26T21:30:43Z', trains: [t('8Y93', 'down', 'Horsham', 'Horsham', '2026-12-26T21:30:00Z')] },
    { start: '2026-12-26T23:10:32Z', predictedStart: '2026-12-26T23:10:32Z', end: '2026-12-26T23:12:23Z', trains: [t('8Y93', 'up', 'Horsham', 'Horsham', '2026-12-26T23:12:00Z')] },
    { start: '2026-12-27T07:05:32Z', predictedStart: '2026-12-27T07:05:32Z', end: '2026-12-27T07:07:23Z', trains: [t('1F93', 'up', 'Eastbourne', 'Haywards Heath', '2026-12-27T07:07:00Z')] }];
  const v = show('polegate', ps, '2026-12-26T07:43:04Z');
  check('Polegate 07:43:04: line / boxes', [v.line, v.close, v.open],
        ['Next closure in 13h 44m', 'Next Close | 13h 44m | Lasts 3 mins', 'Next Open | 13h 48m | Lasts 1h 40m']);
  check('...the rows', v.rows, ['21:27 | In 13h 44m | Closed for 3 mins', '23:10 | In 15h 27m | Closed for 2 mins', '07:05 | In 23h 22m | Closed for 2 mins']);
  const n = show('polegate', ps, '2026-12-26T20:47:32Z');
  check('40 minutes away: as before, to the second', [n.line, n.close, n.rows[0].split(' | ')[2]],
        ['Next closure in 40m 0s', 'Next Close | 40m 0s | Lasts 3m 10s', 'Closed for 3m 10s']);
  // An opening of 20 s: as before when near, "under a minute" (never "0 mins") an hour or more away.
  const short = [
    { start: '2026-12-16T08:57:14Z', predictedStart: '2026-12-16T08:57:14Z', end: '2026-12-16T09:00:02Z', trains: [tr('1H08', 'west', 'London Victoria', 'Littlehampton')] },
    { start: '2026-12-16T09:00:22Z', predictedStart: '2026-12-16T09:00:22Z', end: '2026-12-16T09:02:03Z', trains: [tr('1N16', 'west', 'Brighton', 'Southampton Central')] }];
  check('an opening of 20 s, near and far', [show('portslade', short, '2026-12-16T08:50:02Z').open, show('portslade', short, '2026-12-16T07:00:02Z').open],
        ['Next Open | 10m 0s | Lasts 20 secs', 'Next Open | 2h 0m | Lasts under a minute']);
  // All day, through both closures: nothing on the page is 60 minutes or more in minutes, no hours carry seconds, and the
  // Next close box gives the same length as that closure's own row.
  // ("In 60 min" is right: a rounded pill in the last 30 s before the hour, as it always read.)
  let drawn = 0; const bad = [];
  for (let ms = RealDate.parse('2026-12-26T07:43:04Z'); ms < RealDate.parse('2026-12-27T07:10:00Z'); ms += 17000) {
    const p = show('polegate', ps, new RealDate(ms).toISOString()), all = [p.line, p.close, p.open, ...p.rows].join(' | '); drawn++;
    const next = p.heading === 'BARRIERS CLOSED' ? null : p.close.split(' | ')[2];
    if (/\b(?!60 min)([6-9]\d|\d{3,})(m| min)/.test(all) || /\dh \d+m \d/.test(all) || (next && next.replace('Lasts ', 'Closed for ') !== p.row.split(' | ')[2])) bad.push(new RealDate(ms).toISOString() + ' ' + all);
  }
  check('the whole day, ' + drawn + ' moments: none in long minutes, box and row agree', bad.slice(0, 3), []);
}

console.log('Rich, 28 Dec 2026: Barriers open / Closing soon / Barriers closed');
{
  // A later closure is on its way, but a train the signalling has not seen yet comes first: its clock time, in a line that
  // does not say "open" again under "Barriers open".
  const now = '2026-12-16T09:00:00Z', f = { ...tr('1N16', 'west', 'Brighton', 'Southampton Central'), expectedClose: '2026-12-16T09:05:10Z', expectedCrossing: '2026-12-16T09:07:00Z', state: 'forecast' };
  setNow(RealDate.parse(now)); app.setCFG(CFGS.portslade);
  app.useTrains(app.takeData({ upcomingClosures: [], closureCount: 0, berthFirst: { forecast: [f], forecastCount: 1 } })); app.updateStatus();
  check('a train not yet seen: heading / line', [els.statusTitle.textContent, els.statusMsg.textContent], ['BARRIERS OPEN', 'Next closure around 09:05']);
  // While closed, the box about the NEXT closure does not say "Closed for": it read as how long they had been closed already.
  const down = show('portslade', [{ start: '2026-12-16T08:59:00Z', predictedStart: '2026-12-16T08:59:00Z', end: '2026-12-16T09:01:36Z', closeConfirmed: true, trains: [tr('1H08', 'west', 'London Victoria', 'Littlehampton')] },
    { start: '2026-12-16T09:12:40Z', predictedStart: '2026-12-16T09:12:40Z', end: '2026-12-16T09:15:20Z', trains: [tr('1N18', 'west', 'Brighton', 'Southampton Central')] }], now);
  check('closed: heading / line / boxes', [down.heading, down.line, down.close, down.open],
        ['BARRIERS CLOSED', 'Opening in 1m 36s', 'Next Open | 1m 36s | Lasts 11 mins', 'Next Close | 12m 40s | Lasts 2m 40s']);
}

// The words the pages describe must be the words they show: the About text on every generated page (the site's About
// page and each crossing's) said the page shows "train held" after 20 Dec, when no page says it any more.
{
  const pages = ['about/index.html'].concat(fs.readdirSync(REPO).filter((d) => fs.existsSync(path.join(REPO, d, 'index.html')) && d !== 'about').map((d) => d + '/index.html'));
  pages.push('index.html');
  const old = /(says|shows) "(train )?held"|barriers down<|crossing clear/i;   // the state words before 28 Dec 2026, too
  const stale = pages.filter((f) => old.test(fs.readFileSync(path.join(REPO, f), 'utf8').replace(/<!--[\s\S]*?-->/g, '')));
  check('no page describes the page in words it no longer shows (' + pages.length + ' pages read)', stale, []);
}

console.log(`\n${fail ? fail + ' FAILED, ' : 'All ' + (pass + fail) + ' checks: '}${pass} passed${fail ? '' : ', 0 failed'}.`);
process.exit(fail ? 1 : 0);
