// Server push, the page's side (shared/stream.js; backend src/push.js; Rich 3-4 Dec 2026), checked without a browser:
// what the page holds after each message, and what it shows from it.
//
//   node .claude/skills/crossing-audit/scripts/stream-test.js
//
//   A. snapshot: everything; a time that moves on with the clock (minimum, held bound) placed `age` on from when the
//      server computed it.
//   B. change: only what changed; a whole closure when its trains changed; null removes a field; n trims the list;
//      everything held is first brought up to the message's moment; moved and gone trains.
//   C. heartbeat: nothing new, but the held times are brought up to now, so a held bound stays pinned and a
//      minimum's countdown stands still.
//   D. slideMinimums: the page moves a minimum on by the payload's age; nothing else; the same array when none.
//   E. What the page shows: a minimum's countdown stands still between messages (it used to run down and jump back).

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..', '..');

eval(fs.readFileSync(path.join(ROOT, 'shared/predict.js'), 'utf8'));
eval(fs.readFileSync(path.join(ROOT, 'shared/stream.js'), 'utf8'));
const P = globalThis.PREDICT, S = globalThis.STREAM;
P.setDirections(JSON.parse(fs.readFileSync(path.join(ROOT, 'shared/crossings.json'), 'utf8')).portslade.directions);

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}  (${a})`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const T0 = Date.parse('2026-11-12T10:00:00Z');
const at = s => new Date(T0 + s * 1000).toISOString();
const train = (hc, extra) => ({ headcode: hc, direction: 'east', origin: 'Barnham', destination: 'Brighton', trainType: 'passenger', bestTime: at(120), ...extra });
const C = (s, e, extra, trains) => ({ start: at(s), predictedStart: at(s), end: at(e), trains: trains || [train('1N19')], ...extra });
const snap = (closures, extra) => ({ t: T0, age: 0, closures, count: closures.length, positions: [{ id: 3, label: '1N19', berth: 'BH76', state: 'approaching' }], unavailable: null, ...extra });

console.log('A. snapshot');
{
  const st = S.create();
  check('a change before any snapshot: nothing to show', S.apply(st, 'change', { c: [] }, T0), false);
  S.apply(st, 'snapshot', snap([C(60, 180, { closeMin: true }), C(300, 400, { holdingOpen: true }), C(600, 700)], { age: 2000 }), T0 + 2000);
  const d = S.data(st);
  check('closures and count, as a poll returns them', [d.upcomingClosures.length, d.closureCount], [3, 3]);
  check('a minimum close placed 2 s on (computed 2 s before it was sent)', d.upcomingClosures[0].predictedStart, at(62));
  check('...its start (confirmed close) left alone', d.upcomingClosures[0].start, at(60));
  check('a held open placed 2 s on', d.upcomingClosures[1].end, at(402));
  check('an ordinary estimate left alone', [d.upcomingClosures[2].predictedStart, d.upcomingClosures[2].end], [at(600), at(700)]);
  check('positions', d.positions.map(p => p.berth), ['BH76']);
}

console.log('B. change');
{
  const st = S.create();
  S.apply(st, 'snapshot', snap([C(60, 180, { closeMin: true }), C(600, 700)]), T0);
  // 5 s later: closure 1 confirmed; the minimum unchanged (not sent) but the page has moved it on.
  S.apply(st, 'change', { t: T0 + 5000, age: 0, c: [{ i: 1, closeConfirmed: true }] }, T0 + 5000);
  let d = S.data(st);
  check('only the changed field arrives; the rest stays', [d.upcomingClosures[1].closeConfirmed, d.upcomingClosures[1].end], [true, at(700)]);
  check('the minimum not in the message was brought up to the moment: +5 s', d.upcomingClosures[0].predictedStart, at(65));
  S.apply(st, 'change', { t: T0 + 6000, age: 1000, c: [{ i: 0, predictedStart: at(70) }] }, T0 + 6000);
  check('a minimum in the message: placed `age` on (computed 1 s before)', S.data(st).upcomingClosures[0].predictedStart, at(71));
  S.apply(st, 'change', { t: T0 + 7000, age: 0, c: [{ i: 0, closeMin: null, predictedStart: at(80) }] }, T0 + 7000);
  check('no longer a minimum: the flag removed, its time as sent', [S.data(st).upcomingClosures[0].closeMin, S.data(st).upcomingClosures[0].predictedStart], [undefined, at(80)]);
  const whole = C(600, 720, { closeConfirmed: true }, [train('1N19'), train('1C16', { direction: 'west' })]);
  S.apply(st, 'change', { t: T0 + 8000, age: 0, c: [{ i: 1, ...whole }] }, T0 + 8000);
  check('a whole closure (its trains changed) replaces it', S.data(st).upcomingClosures[1].trains.map(t => t.headcode), ['1N19', '1C16']);
  S.apply(st, 'change', { t: T0 + 9000, age: 0, n: 1, count: 1 }, T0 + 9000);
  check('n trims the list; count', [S.data(st).upcomingClosures.length, S.data(st).closureCount], [1, 1]);
  S.apply(st, 'change', { t: T0 + 9500, age: 0, p: [{ id: 3, berth: 'BH74', state: 'approaching' }, { id: 4, berth: 'FR08', state: 'approaching' }] }, T0 + 9500);
  S.apply(st, 'change', { t: T0 + 9600, age: 0, gone: [4] }, T0 + 9600);
  check('trains moved, and one gone', S.data(st).positions.map(p => p.id + '@' + p.berth), ['3@BH74']);
  S.apply(st, 'change', { t: T0 + 10000, age: 0, unavailable: { reason: 'feed', message: 'm' }, n: 0, count: 0 }, T0 + 10000);
  check('the feed out: no closures, the outage', [S.data(st).upcomingClosures.length, S.data(st).unavailable.reason], [0, 'feed']);
}

console.log('C. heartbeat');
{
  const st = S.create();
  S.apply(st, 'snapshot', snap([C(60, 180, { closePending: true }), C(300, 400, { openMin: true })]), T0);
  st.closures[0].startMin = true;
  S.apply(st, 'hb', { t: T0 + 10000 }, T0 + 10000);
  const d = S.data(st);
  check('a held confirmed start (startMin) brought up too: +10 s', d.upcomingClosures[0].start, at(70));
  check('a held close brought up to the heartbeat: +10 s', d.upcomingClosures[0].predictedStart, at(70));
  check('a minimum open: +10 s', d.upcomingClosures[1].end, at(410));
}

{
  // Held behind the train ahead (closeBehind): a fixed time, unless that train's own barrier-up is a minimum (closeMin).
  const st = S.create();
  S.apply(st, 'snapshot', snap([C(60, 180, { closePending: true, closeBehind: true }), C(300, 400, { closePending: true, closeBehind: true, closeMin: true })]), T0);
  S.apply(st, 'hb', { t: T0 + 10000 }, T0 + 10000);
  check('a close held behind the train ahead stays put; +10 s only when that one moves on', S.data(st).upcomingClosures.map(c => c.predictedStart), [at(60), at(310)]);
}

console.log('D. slideMinimums');
{
  const ps = P.buildClosures([C(60, 180, { closeMin: true }), C(300, 400, { openMin: true }), C(600, 700)]);
  const s = P.slideMinimums(ps, 4000);
  check('a minimum close moves on by the age', s[0].predictedStart.toISOString(), at(64));
  check('a minimum open moves on by the age', s[1].end.toISOString(), at(404));
  check('an ordinary estimate does not', [s[2].predictedStart.toISOString(), s[2].end.toISOString()], [at(600), at(700)]);
  const gate = P.buildClosures([C(60, 180, { startMin: true })]);
  check('a confirmed start held at now + offset moves on too: never current by the clock', [P.slideMinimums(gate, 90000)[0].start.toISOString(),
    P.derive(P.slideMinimums(gate, 90000), new Date(T0 + 90000), 90000).status !== 'CLOSED'], [at(150), true]);
  const plain = P.buildClosures([C(60, 180), C(600, 700)]);
  check('no minimum: the same array back (every crossing without berth-first)', P.slideMinimums(plain, 4000) === plain, true);
  check('age 0: the same array back', P.slideMinimums(ps, 0) === ps, true);
}

console.log('E. What the page shows');
{
  // A train has outstayed its usual time in a signal section: the open is "now + 70 s" and stays so while it sits.
  const st = S.create();
  S.apply(st, 'snapshot', snap([C(-60, 70, { barrier: 'down', closeConfirmed: true, openMin: true })]), T0);
  const shown = (pageMs, lastMsgMs) => { const ps = P.slideMinimums(P.buildClosures(S.data(st).upcomingClosures), pageMs - lastMsgMs);
    return P.derive(ps, new Date(pageMs), pageMs - lastMsgMs).nextOpenTime.getTime() - pageMs; };
  check('the open countdown 1 s, 5 s, 9 s after the message: 70 s each time', [shown(T0 + 1000, T0), shown(T0 + 5000, T0), shown(T0 + 9000, T0)].map(x => x / 1000), [70, 70, 70]);
  S.apply(st, 'hb', { t: T0 + 10000 }, T0 + 10000);
  check('...and after the heartbeat: still 70 s (it used to jump back from 60 every 10 s)', shown(T0 + 12000, T0 + 10000) / 1000, 70);
}

console.log(`\nAll ${pass + fail} checks: ${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
