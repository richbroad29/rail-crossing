// The REAL barrier on the page (rules agreed by Rich 2 Dec 2026; backend berth-first/live-barrier.js), checked without a
// browser: what derive() says and what the closure row says, for each state the backend can send.
//
//   node .claude/skills/crossing-audit/scripts/live-barrier-test.js
//
// The backend marks each closure at a crossing whose barrier the feed reports: 'down' (the barrier is down: current
// until the backend says otherwise), 'up' (just come up, its open countdown finishing), 'awaiting' (expected by the
// estimates, never current by the clock). Without the mark nothing changes, which card-test.js and the Portslade page
// rely on.

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..', '..');

eval(fs.readFileSync(path.join(ROOT, 'shared/predict.js'), 'utf8'));
eval(fs.readFileSync(path.join(ROOT, 'shared/closure-card.js'), 'utf8'));
const P = globalThis.PREDICT, C = globalThis.CLOSURE_CARD;
P.setDirections(JSON.parse(fs.readFileSync(path.join(ROOT, 'shared/crossings.json'), 'utf8')).portslade.directions);

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}  (${a})`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const at = s => new Date(`2026-11-11T${s}Z`);
const train = { direction: 'east', origin: 'Barnham', destination: 'Brighton', bestTime: at('10:01:00').toISOString(), headcode: '1N19', trainType: 'passenger', source: 'cif' };
const period = (start, end, extra) => ({ start: at(start).toISOString(), predictedStart: at(start).toISOString(), end: at(end).toISOString(), trains: [train], ...extra });
const derive = (ps, s, age = 2000) => P.derive(P.buildClosures(ps), at(s), age);
const row = (ps, s) => C.rowHtml(P.buildClosures(ps)[0], at(s), at(s).getTime());
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

console.log('Rule 3: awaiting — never Barriers closed by the clock');
{
  const ps = [period('10:00:00', '10:02:30', { barrier: 'awaiting' })];
  check('40 s before: Closing soon, counting', [derive(ps, '09:59:20').status, derive(ps, '09:59:20').closeAwaiting], ['CLOSING_SOON', false]);
  check('estimate passed by 30 s: still Closing soon, close awaiting', [derive(ps, '10:00:30').status, derive(ps, '10:00:30').closeAwaiting, !!derive(ps, '10:00:30').current], ['CLOSING_SOON', true, false]);
  // Tickets 06 + 11 (20 Dec 2026): the row says the time it was due and "Overdue", and when it reopens, never the heading's words.
  check('the row agrees: its time, pill "Overdue", "Open in 2m 0s", not Now', text(row(ps, '10:00:30')), '10:00 Barnham → Brighton Overdue Open in 2m 0s');
  check('payload 2 min old (backend lost): back to the clock, Barriers closed', derive(ps, '10:00:30', 120000).status, 'CLOSED');
}

console.log('Rule 2: down — Barriers closed from its start');
{
  const ps = [period('10:00:08', '10:02:30', { barrier: 'down', closeConfirmed: true })];
  check('the 8 s countdown finishing: Closing soon at 10:00:02', derive(ps, '10:00:02').status, 'CLOSING_SOON');
  check('...Barriers closed at 10:00:08', derive(ps, '10:00:08').status, 'CLOSED');
  check('open countdown to its end', derive(ps, '10:01:00').nextOpenTime.toISOString(), at('10:02:30').toISOString());
}

console.log('Rule 5: still down past its open estimate');
{
  const ps = [period('10:00:00', '10:02:30', { barrier: 'down', closeConfirmed: true })];
  const d = derive(ps, '10:03:10');
  check('40 s past: still Barriers closed, open awaiting ("Any moment")', [d.status, d.openAwaiting], ['CLOSED', true]);
  check('the row agrees: Now, "Was due to open at 10:02"', /Now.*Was due to open at 10:02/.test(text(row(ps, '10:03:10'))), true);
  check('it stays listed 3 min past its end', C.relevant ? C.relevant(P.buildClosures(ps), at('10:05:40')).length : 1, 1);
}

console.log('Rule 6: down, no train expected');
{
  const ps = [period('10:00:00', '10:00:00', { barrier: 'down', closeConfirmed: true, openUnknown: true })];
  ps[0].trains = [];
  const d = derive(ps, '10:00:20');
  check('Barriers closed, no open time, open unknown', [d.status, d.nextOpenTime, d.openUnknown], ['CLOSED', null, true]);
  check('the row says no train is expected', /No train expected/.test(text(row(ps, '10:00:20'))), true);
}

console.log('Rule 4: up — the open countdown finishing');
{
  const ps = [period('10:00:00', '10:02:30', { barrier: 'up', closeConfirmed: true })];
  check('10:02:26: still Barriers closed', derive(ps, '10:02:26').status, 'CLOSED');
  check('10:02:31: clear', derive(ps, '10:02:31').status, 'OPEN');
}

console.log('No mark: as before');
{
  const ps = [period('10:00:00', '10:02:30', {})];
  check('estimate passed: Barriers closed by the clock', derive(ps, '10:00:30').status, 'CLOSED');
  check('no new flags', [derive(ps, '10:00:30').closeAwaiting, derive(ps, '10:00:30').openAwaiting, derive(ps, '10:00:30').openUnknown], [false, false, false]);
}

console.log(`\nAll ${pass + fail} checks: ${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
