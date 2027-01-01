// Say it once (live-crossings tickets 06 + 11, Rich agreed 20 Dec 2026): in every state where the page used to repeat the
// state's words ("Closing soon" x4 + "Soon", "held" x4), the heading names the state ONCE, the two lines under it say when
// it changes and how long what comes next lasts (Rich, 28-29 Dec 2026: the page's one countdown; the Next Open and Next
// Close boxes said the same again), and the closure rows give the clock time and the trains.
//   - overdue close (the time has passed, the closure has not started): "Expected at 18:53" / "Open again in 2m 24s", never
//     "Closed for" (the reopen holds when the barrier is late, so that figure would overstate it); row pill "Overdue" and
//     "Open in ...".
//   - held close: Closing soon when its minimum is within 90 s (the barrier record: imminent in 81.5% of held seconds); its
//     minimum with "or more", then "Waiting for the train ahead" (queued) or "Train slower than expected"; the reason alone
//     once the minimum has run out.
//   - the first row has its "In 12 mins" like every other, though the status box counts down to it too: without one it looked like
//     a fault (Rich, 30 Dec 2026).
//   - a closure that has ended is not listed.
//   - a countdown that has stood still for 3 s: under its figure, which keeps its place, "or more" and "Train slower than expected"
//     (ticket 26).
// Runs the REAL shared/predict.js + closure-card.js + crossing.js against a stub DOM at a frozen clock, as replay.js does.
//   node .claude/skills/crossing-audit/scripts/say-once-test.js [repo-root]
const fs = require('fs'), path = require('path');
const REPO = process.argv[2] || path.resolve(__dirname, '../../../..');

const els = {};
const strip = h => h.replace(/<[^>]+>/g, '').replace(/&#39;/g, "'").replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
// As in a browser, an element's text is its markup's: crossing.js writes some lines as markup, some as text.
const mkEl = id => ({ id, innerHTML: '', get textContent() { return strip(this.innerHTML); }, set textContent(v) { this.innerHTML = String(v).replace(/&/g, '&amp;').replace(/>/g, '&gt;'); }, className: '', disabled: false,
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
  return { heading: txt('statusTitle'), line: txt('statusMsg'), sub: txt('statusSub'), box: [txt('statusTitle'), txt('statusMsg'), txt('statusSub')], row: rows[0] || '', rows };
}
const words = v => [...v.box, v.row].join(' ').toLowerCase().match(/soon|held|any moment/g) || [];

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
  check('...when it was expected, and when it reopens; no "Closed for"', [v.line, v.sub], ['Expected at 18:53', 'Open again in 2m 24s']);
  check('...the row: its time, "Overdue", when it reopens', v.row, '18:53 | Overdue | Open in 2m 24s');
  check('...the state\'s words once on screen', words(v).length, 1);
  // Portslade: no barrier bit; the close countdown has reached zero before the train reaches its trigger.
  const pz = [{ start: '2026-12-16T13:55:20Z', predictedStart: '2026-12-16T13:54:10Z', end: '2026-12-16T13:56:50Z', trains: [tr('1N29', 'east', 'Southampton Central', 'Brighton')] }];
  const z = show('portslade', pz, '2026-12-16T13:54:30Z');
  check('Portslade, countdown at zero: box / row', [...z.box, z.row],
        ['CLOSING SOON', 'Expected at 13:54', 'Open again in 2m 20s', '13:54 | Overdue | Open in 2m 20s']);
  check('...once on screen', words(z).length, 1);
  // Barrier still down past its open time (Yapton "Any moment").
  const po = [{ start: '2026-12-16T18:53:30Z', predictedStart: '2026-12-16T18:53:30Z', end: '2026-12-16T18:55:45Z', closeConfirmed: true, barrier: 'down',
    trains: [tr('1S55', 'down', 'Portsmouth & Southsea', 'Brighton')] }];
  const o = show('yapton', po, '2026-12-16T18:55:50Z');
  check('open overdue: box / row', [...o.box, o.row],
        ['BARRIERS CLOSED', 'Opening any moment', '', 'Now |  | Was due to open at 18:55']);
  // A closure that has ended is not listed (it used to read "08:41 · Any moment now" until the next poll dropped it).
  const pe = [{ start: '2026-12-16T08:41:39Z', predictedStart: '2026-12-16T08:41:39Z', end: '2026-12-16T08:45:00Z', trains: [tr('1S07', 'east', 'Portsmouth Harbour', 'Brighton')] },
    { start: '2026-12-16T08:57:14Z', predictedStart: '2026-12-16T08:57:14Z', end: '2026-12-16T09:00:02Z', trains: [tr('1H08', 'west', 'London Victoria', 'Littlehampton')] }];
  const e = show('portslade', pe, '2026-12-16T08:45:07Z');
  check('an ended closure is not listed: the first row is the next one', e.row, '08:57 | In 12 mins | Closed for 2m 50s');
  check('...and the box counts down to the same closure', [e.line, e.sub], ['Closing in 12m 7s', 'Closed for 2m 50s']);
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
  check('...the minimum has run out: why, and no figure', [v.line, v.sub], ['Waiting for the train ahead', '']);
  check('...the row: when it was due, grey "Overdue"', v.row, '08:45 | Overdue | Closed for 2m 10s');
  check('...no "held" anywhere; the state\'s words once', words(v), ['soon']);
  // Slower than expected (unstruck): Portslade 16 Dec 11:03:50, Brighton -> Chichester, minimum now + 59 s.
  const pu = [{ start: '2026-12-16T11:04:49Z', predictedStart: '2026-12-16T11:04:49Z', end: '2026-12-16T11:06:25Z', closePending: true,
    closePendingReason: 'unstruck', closePendingSince: '2026-12-16T11:03:28Z', trains: [tr('2Y24', 'west', 'Brighton', 'Chichester')] }];
  const u = show('portslade', pu, '2026-12-16T11:03:50Z');
  check('slower than expected: box / row', [...u.box, u.row],
        ['CLOSING SOON', 'Closing in 59s or more', 'Train slower than expected', '11:03 |  | Closed for 1m 40s']);
  // The same 90-second rule as any close: a minimum further off leaves the barriers open.
  const pf = [{ ...pu[0], start: '2026-12-16T11:05:30Z', predictedStart: '2026-12-16T11:05:30Z' }];
  check('a minimum over 90 s off: still Barriers open', show('portslade', pf, '2026-12-16T11:03:50Z').heading, 'BARRIERS OPEN');
  // No reason sent (the push stream does not carry it yet): the general words, and a dash for the time.
  const pn = [{ ...pu[0], closePendingReason: undefined, closePendingSince: undefined }];
  const n = show('portslade', pn, '2026-12-16T11:03:50Z');
  check('no reason sent: "Train slower than expected", row "—"', [n.sub, n.row.split(' | ')[0]], ['Train slower than expected', '—']);
  // Train not yet clear of the crossing: the open is a minimum, said once in the line.
  const pc = [{ start: '2026-12-16T08:46:48Z', predictedStart: '2026-12-16T08:46:48Z', end: '2026-12-16T08:48:30Z', holdingOpen: true,
    trains: [tr('1H15', 'east', 'Littlehampton', 'London Victoria')] }];
  const c = show('portslade', pc, '2026-12-16T08:47:53Z');
  check('train not clear: box / row', [...c.box, c.row],
        ['BARRIERS CLOSED', 'Opening once the train is clear', '', 'Now |  | Open in 37s or more']);
}

// Held behind a train going the same way (closeBehind; live-crossings ticket 07): the soonest it can close is that train's
// barrier-up, a moment: the figure counts down to it between messages, still "or more", and its row carries that time,
// not when the hold began (Yapton 16 Dec 18:56:29: 1B59 behind 1C57, soonest 19:05:20).
{
  const behind = x => [{ start: '2026-12-16T19:06:26Z', predictedStart: '2026-12-16T19:05:20Z', end: '2026-12-16T19:06:26Z', closePending: true,
    closePendingReason: 'queued', closePendingSince: '2026-12-16T18:56:20Z', ...x, trains: [tr('1B59', 'up', 'Littlehampton', 'London Victoria')] }];
  const at = (x, received, now) => { show('yapton', behind(x), received); setNow(RealDate.parse(now)); app.updateStatus();
    return [els.statusMsg.textContent, strip((els.closureList.innerHTML.match(/<span class="cr-when[^>]*>([^<]*)/) || [])[1] || '')]; };
  const v = show('yapton', behind({ closeBehind: true }), '2026-12-16T19:02:20Z');
  check('behind the train ahead: box / row', [...v.box, v.row], ['BARRIERS OPEN', 'Closing in 3m 0s or more', 'Waiting for the train ahead', '19:05 |  | Closed for 1m 10s']);
  check('...4 s on, no new message: counts down', at({ closeBehind: true }, '2026-12-16T19:02:20Z', '2026-12-16T19:02:24Z')[0], 'Closing in 2m 56s or more');
  check('...the train ahead itself overdue to clear (closeMin): the figure stands still', at({ closeBehind: true, closeMin: true }, '2026-12-16T19:02:20Z', '2026-12-16T19:02:24Z')[0], 'Closing in 3m 0s or more');
  check('any other held close: stands still, its row says since when, as before', at({}, '2026-12-16T19:02:20Z', '2026-12-16T19:02:24Z'), ['Closing in 3m 0s or more', '18:56']);
}

console.log('\nA countdown that stands still says why, after 3 s (live-crossings ticket 26; Rich agreed 1 Jan 2027)');
{
  // A train taking longer than usual on its way: its time is "not before now + X" (closeMin / openMin), so the figure stands still.
  // `tick`: the page a moment later with no new message; `again`: the server's next message (the same closures, moved on with the clock).
  const look = iso => { setNow(RealDate.parse(iso)); app.updateStatus(); return [els.statusMsg.textContent, els.statusSub.textContent]; };
  const firstRow = () => strip(els.closureList.innerHTML.split('<div class="cr-row').slice(1)[0].replace(/^[^>]*>/, '').replace(/<\/span>/g, ' | ')).replace(/\s+/g, ' ');
  // Portslade 31 Dec 2026, 15:55:47-15:56:19: 2E36 32 s over its usual time in a signal section, as the server sent it.
  const t2E36 = tr('2E36', 'west', 'Brighton', 'Littlehampton');
  const close = on => [{ start: new RealDate(RealDate.parse('2026-12-31T15:56:57Z') + on * 1000).toISOString(), predictedStart: new RealDate(RealDate.parse('2026-12-31T15:56:57Z') + on * 1000).toISOString(),
    end: new RealDate(RealDate.parse('2026-12-31T15:59:21Z') + on * 1000).toISOString(), startMin: true, closeMin: true, openMin: true, trains: [t2E36] }];
  const plain = ['Closing in 1m 10s', 'Closed for 2m 20s'], why = ['Closing in 1m 10s', 'or more Train slower than expected'];
  const v = show('portslade', close(0), '2026-12-31T15:55:47Z'), row0 = firstRow();
  check('closing, the figure just stopped: as ever', [v.heading, v.line, v.sub], ['CLOSING SOON', ...plain]);
  check('...1 s and 2 s on: still as ever (most short stops are over by then)', [look('2026-12-31T15:55:48Z'), look('2026-12-31T15:55:49Z')], [plain, plain]);
  check('...3 s: why, and "or more"', look('2026-12-31T15:55:50Z'), why);
  check('...the heading, and the row but for its clock time (which moves on, as ever), do not change', [els.statusTitle.textContent, firstRow().replace(/^\S+/, '')], ['CLOSING SOON', row0.replace(/^\S+/, '')]);
  const w = show('portslade', close(4), '2026-12-31T15:55:51Z');
  check('...a new message while it stands still: the words stay', [w.line, w.sub], why);
  check('...30 s on', look('2026-12-31T15:56:19Z'), why);
  const go = show('portslade', [{ start: '2026-12-31T15:57:27Z', predictedStart: '2026-12-31T15:57:27Z', end: '2026-12-31T15:59:47Z', trains: [t2E36] }], '2026-12-31T15:56:20Z');
  check('...the train moves: the countdown as ever, at once', [go.line, go.sub], ['Closing in 1m 7s', 'Closed for 2m 20s']);
  check('...and a later stop waits its own 3 s', [show('portslade', close(40), '2026-12-31T15:56:27Z').sub, look('2026-12-31T15:56:29Z')[1], look('2026-12-31T15:56:30Z')[1]],
    ['Closed for 2m 20s', 'Closed for 2m 20s', 'or more Train slower than expected']);

  // Yapton 29 Dec 2026, 16:52:45-16:53:28: the barrier down for 1N46 + 1N43, 1N43 slow: the opening stands still at 1m 55s.
  const down = on => [{ start: '2026-12-29T16:51:13.826Z', predictedStart: '2026-12-29T16:51:13.826Z', end: new RealDate(RealDate.parse('2026-12-29T16:54:40Z') + on * 1000).toISOString(), barrier: 'down', closeConfirmed: true, openMin: true,
      trains: [tr('1N46', 'down', 'Brighton', 'Southampton Central'), tr('1N43', 'up', 'Southampton Central', 'Brighton')] },
    { start: '2026-12-29T17:01:55Z', predictedStart: '2026-12-29T17:01:55Z', end: '2026-12-29T17:04:27Z', barrier: 'awaiting', trains: [tr('2Y46', 'down', 'Brighton', 'Chichester')] }];
  const o = show('yapton', down(0), '2026-12-29T16:52:45Z');
  check('opening, the figure just stopped: as ever', [...o.box, o.row], ['BARRIERS CLOSED', 'Opening in 1m 55s', 'Open for 7m 20s', 'Now |  | Open in 1m 55s']);
  check('...3 s: why, and "or more", in the box and the current row', [...look('2026-12-29T16:52:48Z'), /Open in 1m 55s or more/.test(firstRow())], ['Opening in 1m 55s', 'or more Train slower than expected', true]);
  const og = show('yapton', [{ ...down(38)[0], openMin: undefined }, down(0)[1]], '2026-12-29T16:53:29Z');
  check('...moving again: as ever', [og.line, og.sub, og.row], ['Opening in 1m 49s', 'Open for 6m 40s', 'Now |  | Open in 1m 49s']);
  // A figure that is counting down never gets the words, however long the page is open.
  const ticking = [{ start: '2026-12-31T16:10:00Z', predictedStart: '2026-12-31T16:10:00Z', end: '2026-12-31T16:12:20Z', trains: [t2E36] }];
  show('portslade', ticking, '2026-12-31T16:00:00Z');
  check('a countdown that runs: never', [5, 20, 40].map(s => look(new RealDate(RealDate.parse('2026-12-31T16:00:00Z') + s * 1000).toISOString())[1]), ['Closed for 2m 20s', 'Closed for 2m 20s', 'Closed for 2m 20s']);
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
  check('Polegate 07:43:04: box', v.box, ['BARRIERS OPEN', 'Closing in 13h 44m', 'Closed for 3 mins']);
  check('...the rows', v.rows, ['21:27 | In 13h 44m | Closed for 3 mins', '23:10 | In 15h 27m | Closed for 2 mins', '07:05 | In 23h 22m | Closed for 2 mins']);
  const n = show('polegate', ps, '2026-12-26T20:47:32Z');
  check('40 minutes away: to the second', [n.line, n.sub, n.rows[0].split(' | ')[2]], ['Closing in 40m 0s', 'Closed for 3m 10s', 'Closed for 3m 10s']);
  const shut = show('polegate', ps, '2026-12-26T21:28:43Z');
  check('...while closed: how long it will be open', shut.box, ['BARRIERS CLOSED', 'Opening in 2m 0s', 'Open for 1h 40m']);
  // An opening of 20 s is said, and an opening that never comes (the next closure starts before this one ends) is not.
  const short = [
    { start: '2026-12-16T08:57:14Z', predictedStart: '2026-12-16T08:57:14Z', end: '2026-12-16T09:00:02Z', trains: [tr('1H08', 'west', 'London Victoria', 'Littlehampton')] },
    { start: '2026-12-16T09:00:22Z', predictedStart: '2026-12-16T09:00:22Z', end: '2026-12-16T09:02:03Z', trains: [tr('1N16', 'west', 'Brighton', 'Southampton Central')] }];
  check('an opening of 20 s', show('portslade', short, '2026-12-16T08:59:02Z').box, ['BARRIERS CLOSED', 'Opening in 1m 0s', 'Open for 20 secs']);
  const none = [short[0], { ...short[1], start: '2026-12-16T08:59:58Z', predictedStart: '2026-12-16T08:59:58Z' }];
  check('no opening at all', show('portslade', none, '2026-12-16T08:59:02Z').box, ['BARRIERS CLOSED', 'Opening in 1m 0s', '']);
  // All day, through both closures: nothing on the page is 60 minutes or more in minutes, no hours carry seconds, and the
  // status box gives the same length as that closure's own row.
  // ("In 60 mins" is right: a rounded pill in the last 30 s before the hour, as it always read.)
  let drawn = 0; const bad = [], noPill = [], pills = new Set();
  for (let ms = RealDate.parse('2026-12-26T07:43:04Z'); ms < RealDate.parse('2026-12-27T07:10:00Z'); ms += 17000) {
    const p = show('polegate', ps, new RealDate(ms).toISOString()), all = [...p.box, ...p.rows].join(' | '); drawn++;
    const next = p.heading === 'BARRIERS CLOSED' || !/^Closed for/.test(p.sub) ? null : p.sub;
    if (/\b(?!60 min)([6-9]\d|\d{3,})(m| min)/.test(all) || /\dh \d+m \d/.test(all) || (next && next !== p.row.split(' | ')[2])) bad.push(new RealDate(ms).toISOString() + ' ' + all);
    p.rows.map(r => r.split(' | ')).filter(r => r[0] !== 'Now').forEach(r => { pills.add(r[1]);
      if (!/^(In (1 min|([2-9]|\d\d) mins|\d+h \d+m)|Under 1 min|Overdue)$/.test(r[1])) noPill.push(new RealDate(ms).toISOString() + ' ' + r.join(' | ')); });
  }
  check('the whole day, ' + drawn + ' moments: none in long minutes, box and row agree', bad.slice(0, 3), []);
  check('...every row still to come has its pill, "1 min" or "2 mins"', noPill.slice(0, 3), []);
  check('...both were drawn', [pills.has('In 1 min'), pills.has('In 2 mins')], [true, true]);
}

console.log('Rich, 28 Dec 2026: Barriers open / Closing soon / Barriers closed');
{
  // A later closure is on its way, but a train the signalling has not seen yet comes first: its clock time, in a line that
  // does not say "open" again under "Barriers open".
  const now = '2026-12-16T09:00:00Z', f = { ...tr('1N16', 'west', 'Brighton', 'Southampton Central'), expectedClose: '2026-12-16T09:05:10Z', expectedCrossing: '2026-12-16T09:07:00Z', state: 'forecast' };
  setNow(RealDate.parse(now)); app.setCFG(CFGS.portslade);
  app.useTrains(app.takeData({ upcomingClosures: [], closureCount: 0, berthFirst: { forecast: [f], forecastCount: 1 } })); app.updateStatus();
  check('a train not yet seen: box', [els.statusTitle.textContent, els.statusMsg.textContent, els.statusSub.textContent], ['BARRIERS OPEN', 'Closing around 09:05', '']);
  // Standing still on the signalling and unable to make its time (live-crossings ticket 20): delayed, never "not yet seen".
  const box = (rows, at) => { setNow(RealDate.parse(at || now)); app.useTrains(app.takeData({ upcomingClosures: [], closureCount: 0, berthFirst: { forecast: rows, forecastCount: rows.length } })); app.updateStatus(); return els.statusMsg.textContent; };
  const still = { ...f, expectedClose: '2026-12-16T09:01:00Z', state: 'notYetSeen', standing: true };
  check('standing still: can make its time / cannot / its time has passed / not seen at all', [box([{ ...still, runSecs: 110 }]), box([{ ...still, runSecs: 150 }]),
    box([{ ...still, runSecs: 150 }], '2026-12-16T09:01:30Z'), box([{ ...still, standing: undefined, runSecs: 150 }])],
  ['Closing around 09:01', 'Next train delayed', 'Next train delayed', 'Next train not yet seen']);
  setNow(RealDate.parse(now));
  // While closed, nothing says "Closed for" but a later closure's row: it read as how long they had been closed already.
  const down = show('portslade', [{ start: '2026-12-16T08:59:00Z', predictedStart: '2026-12-16T08:59:00Z', end: '2026-12-16T09:01:36Z', closeConfirmed: true, trains: [tr('1H08', 'west', 'London Victoria', 'Littlehampton')] },
    { start: '2026-12-16T09:12:40Z', predictedStart: '2026-12-16T09:12:40Z', end: '2026-12-16T09:15:20Z', trains: [tr('1N18', 'west', 'Brighton', 'Southampton Central')] }], now);
  check('closed: box / rows', [...down.box, ...down.rows],
        ['BARRIERS CLOSED', 'Opening in 1m 36s', 'Open for 11 mins', 'Now |  | Open in 1m 36s', '09:12 | In 13 mins | Closed for 2m 40s']);
  // ...and that train not yet seen comes after this closure, before the next one: open until around its time, no length.
  setNow(RealDate.parse(now));
  app.useTrains(app.takeData({ upcomingClosures: [{ start: '2026-12-16T08:59:00Z', predictedStart: '2026-12-16T08:59:00Z', end: '2026-12-16T09:01:36Z', closeConfirmed: true, trains: [tr('1H08', 'west', 'London Victoria', 'Littlehampton')] },
    { start: '2026-12-16T09:12:40Z', predictedStart: '2026-12-16T09:12:40Z', end: '2026-12-16T09:15:20Z', trains: [tr('1N18', 'west', 'Brighton', 'Southampton Central')] }], closureCount: 2, berthFirst: { forecast: [f], forecastCount: 1 } }));
  app.updateStatus();
  check('closed, a train not yet seen before the next closure', [els.statusMsg.textContent, els.statusSub.textContent], ['Opening in 1m 36s', 'Open until around 09:05']);
  // No train expected while the barrier is down, and no closure left today.
  check('down with no train expected', show('yapton', [{ start: '2026-12-16T08:59:00Z', predictedStart: '2026-12-16T08:59:00Z', end: '2026-12-16T08:59:00Z', closeConfirmed: true, barrier: 'down', openUnknown: true, trains: [] }], now).box,
        ['BARRIERS CLOSED', 'No train expected — opening time unknown', '']);
  check('nothing more today', show('portslade', [], now).box, ['BARRIERS OPEN', 'No more closures expected today', '']);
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
