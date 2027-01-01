'use strict';
// The launch command's own logic (tools/launch.js and tools/launch/), without a replay: each part on made-up data with a known answer.
//   A. the days: 14 newest whole ones to test on, 7 different weekdays before them to find faults on; a line closure and a
//      day already looked at never test a version; too few days stops, with how many are missing
//   B. a step runs once, again only when what it reads changes, and names itself when it fails
//   C. what a step's code is: the file and all it requires; a page name or another crossing's barrier isn't part of it
//   D. jobs a few at a time: none starts after one has failed
//   E. how long a train that hasn't moved keeps its countdown: the agreed values of four crossings
//   F. the marks: the four accepted crossings pass; every build known to be faulty is stopped, by the figure that shows it
//   G. overnight: nothing listed is named; the outage message alone is no pass
//   H. what a visitor would call broken, counted on a page made to show each fault
//   I. the freeze: commits the crossing's files and nothing else; never on a live branch, never beside uncommitted code
//   J. the live crossings: shared code or a live crossing's own file changed is seen; two recordings are compared to the byte
// usage: node test/launch.test.js
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib'), { execFileSync } = require('child_process');
const L = require('../tools/launch'), J = require('../tools/launch/judge'), U = require('../tools/launch/unseen'), { KINDS, flat } = require('../tools/launch/slots');
const { check, done } = require('./check');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-')), day = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10), why = f => { try { f(); return null; } catch (e) { return e.message; } };

// a day's cancellation messages, from one hour of it to another
const heard = (d, from = 0, to = 23.9) => zlib.gzipSync([from, to].map(h => JSON.stringify({ rx: Date.parse(d + 'T00:00:00Z') + h * 36e5, t: 'named' })).join('\n') + '\n');

(async () => {
  console.log('A. The days');
  { const pack = path.join(tmp, 'pack'), full = path.join(tmp, 'full'); for (const d of [path.join(pack, 'manifest'), path.join(full, 'sclass')]) fs.mkdirSync(d, { recursive: true });
    const ok = { status: 'complete' }, D = Array.from({ length: 30 }, (_, i) => day('2026-11-20', i)), closed = '2026-12-14', cutShort = '2026-12-10';
    for (const d of D) { fs.writeFileSync(path.join(pack, 'manifest', `${d}.json`), JSON.stringify({ day: d, sources: { 'td-all': d === cutShort ? { status: 'partial', why: 'covers 00:00-22:03 London' } : ok, barrier: ok, vstp: ok }, timetable: ok }));
      const ev = []; for (let i = 0; i < (d === closed ? 5 : 60); i++) for (const [p, s] of [['LOWER_START', 0], ['RAISE_START', 120]]) ev.push(JSON.stringify({ crossing: 'T', phase: p, ts: new Date(Date.parse(d + 'T06:00:00Z') + (i * 900 + s) * 1000).toISOString() }));
      fs.writeFileSync(path.join(full, 'sclass', `barrier-${d}.jsonl.gz`), zlib.gzipSync(ev.join('\n') + '\n')); }
    const c = { pack, full, seed: { barrier: { crossing: 'T' } }, state: { looks: [] } }, r = L.chooseDays(c, '2026-06-30', false);
    check('14 test days, the newest whole ones', [r.test.length, r.test[0], r.test[13]], [14, '2026-12-04', '2026-12-19']);
    check('the line closure and the day cut short are not among them, and both are named', [r.test.includes(closed), r.test.includes(cutShort), r.leftOut.length], [false, false, 2]);
    check('7 fault days, one of each day of the week, all before the test days', [r.faults.length, new Set(r.faults.map(d => new Date(d).getUTCDay())).size, r.faults[6] < r.test[0]], [7, 7, true]);
    check('fitted on everything before them', r.build, { from: '2026-06-30', to: day(r.faults[0], -1) });
    c.state.looks = [{ days: r.test }];
    check('after a look those days test nothing again: it stops and says how many are missing', why(() => L.chooseDays(c, '2026-06-30', false)), 'only 0 whole days nobody has looked at (after 2026-12-19), 14 needed');
    c.state.looks = []; const none = why(() => L.chooseDays(c, '2026-06-30', true)); check('once the app reads cancellations, days without them are not used, and the stop says that is why', [/^only 0 whole days/.test(none), /have no cancellations/.test(none)], [true, true]);
    fs.mkdirSync(path.join(pack, 'cancellations'), { recursive: true }); const every = fs.readdirSync(path.join(pack, 'manifest')).map(f => f.slice(0, 10)).sort(), lost = r.test[5]; for (const d of [L.dayShift(every[0], -2), L.dayShift(every[0], -1), ...every]) if (d !== lost) fs.writeFileSync(path.join(pack, 'cancellations', `cancellations-${d}.jsonl.gz`), heard(d));
    const q = L.chooseDays(c, '2026-06-30', true); check('one day\'s cancellations missing: it and the two days after are left out, still 14 test days', [q.test.length, [0, 1, 2].some(n => q.test.includes(L.dayShift(lost, n)))], [14, false]);
    fs.writeFileSync(path.join(pack, 'cancellations', `cancellations-${lost}.jsonl.gz`), heard(lost, 9.75)); const h = L.chooseDays(c, '2026-06-30', true); check('that day\'s file is there but starts at 09:45: the same three days are left out', [h.test, h.leftOut.length], [q.test, q.leftOut.length]);
    fs.writeFileSync(path.join(pack, 'cancellations', `cancellations-${lost}.jsonl.gz`), heard(lost)); check('made whole: they are used again', L.chooseDays(c, '2026-06-30', true).test.includes(lost), true); }

  console.log('B. Steps');
  { const c = L.context('t', { work: path.join(tmp, 'work'), logs: tmp }), f = c.w('out.json'); let runs = 0; const say = c.say; c.say = () => {};
    const go = key => c.step('one', [key], [f], async () => { runs++; fs.writeFileSync(f, '{}'); return `run ${runs}`; });
    await go('a'); await go('a'); check('not run again while nothing changed', runs, 1);
    await go('b'); check('run again when what it reads changed', runs, 2);
    fs.unlinkSync(f); await go('b'); check('run again when what it made is gone', runs, 3);
    const e = await c.step('two', ['x'], [], async () => { throw new L.Stop('no', 'do this'); }).catch(x => x); check('a failure carries its own step, what to do, and is not kept as done', [e.step, e.fix, !!c.state.steps.two], ['two', 'do this', false]);
    const m = await c.step('three', ['x'], [c.w('never')], async () => 'ok').catch(x => x.message); check('a step that writes nothing is not done', /ended without writing/.test(m), true); c.say = say; }

  console.log('C. A step\'s code');
  { const f = L.codeFiles('tools/replay/day-timetables.js').map(x => x.split('/backend/').pop());
    check('follows what it requires, however the path is put together', ['src/schedule-parser.js', 'src/time-utils.js'].every(x => f.includes(x)), true);
    check('page names, other barriers and crossings are not part of it', L.codeFiles('tools/replay/replay-day.js').filter(x => /place-names\.json|sclass\.json|package\.json|config\/crossings/.test(x)), []);
    check('two definitions that differ only in notes and dates are the same', JSON.stringify(L.bare({ a: 1, _comment: 'x', groups: { written: '2026', b: [{ _c: 1, d: 2 }] } })), JSON.stringify({ a: 1, groups: { b: [{ d: 2 }] } })); }

  console.log('D. A few at a time');
  { let now = 0, most = 0; const done = []; await L.pool([1, 2, 3, 4, 5, 6, 7], 3, async x => { most = Math.max(most, ++now); await new Promise(r => setTimeout(r, 5)); now--; done.push(x); }); check('never more than 3, all done', [most, done.length], [3, 7]);
    const ran = []; const e = await L.pool([1, 2, 3, 4, 5, 6, 7], 2, async x => { ran.push(x); await new Promise(r => setTimeout(r, x === 1 ? 2 : 10)); if (x === 1) throw new Error('first'); }).catch(x => x.message); check('after one fails, none starts', [e, ran], ['first', [1, 2]]);
    { const turn = L.turns(1); let on = 0, top = 0, n = 0; await Promise.all([1, 2, 3, 4].map(async i => { const end = await turn(); top = Math.max(top, ++on); await new Promise(r => setTimeout(r, 3)); on--; n++; end(); })); check('--jobs 1: one heavy job of its own at a time, each gets its turn', [top, n], [1, 4]); }
    check('on battery under 25% it waits; plugged in, or with more left, it does not', ["Now drawing from 'Battery Power'\n -InternalBattery-0\t18%; discharging", "Now drawing from 'AC Power'\n -InternalBattery-0\t18%; charging", "Now drawing from 'Battery Power'\n -InternalBattery-0\t53%; discharging", ''].map(flat), [18, null, null, null]);
    check('a side-by-side replay (ab.js) counts; a name that only ends in it does not', ['node /x/canx/scripts/ab.js yapton', 'node /x/grab.js yapton'].map(l => KINDS.replay.job.test(l)), [true, false]);
    { L.turns.every = 5; let lim = 1, on = 0, top = 0; const turn = L.turns(() => lim), ends = []; const job = async () => { const end = await turn(); top = Math.max(top, ++on); ends.push(() => { on--; end(); }); }; const all = [job(), job(), job()]; await new Promise(r => setTimeout(r, 30)); const before = top; lim = 2; await new Promise(r => setTimeout(r, 30)); const after = top; while (ends.length) { ends.shift()(); await new Promise(r => setTimeout(r, 1)); } await Promise.all(all); check('the number raised while it runs: one more starts, no restart', [before, after, top], [1, 2, 2]); }
    { const w = path.join(tmp, 'jobs-w'); fs.mkdirSync(w, { recursive: true }); const a = L.jobsNow(w, 2); fs.writeFileSync(path.join(w, 'jobs'), '1\n'); const b = L.jobsNow(w, 2); fs.writeFileSync(path.join(w, 'jobs'), 'x'); const x = L.jobsNow(w, 2); fs.writeFileSync(path.join(w, 'jobs'), '0\n'); const z = L.jobsNow(w, 2); fs.writeFileSync(path.join(w, 'jobs'), ''); check('the jobs file rules when it holds 0 to 3; empty or odd, it does not', [a, b, x, z, L.jobsNow(w, 2)], [2, 1, 2, 0, 2]); }
    { let lim = 0, ran = 0; const turn = L.turns(() => lim), go = turn().then(end => { ran++; end(); }); await new Promise(r => setTimeout(r, 30)); const held = ran; lim = 1; await go; check('0 holds the next job back; raised, it goes', [held, ran], [0, 1]); }
    check('the release check on the Mac counts as a heavy job', ['node tools/server-run.js --day 2026-12-15', 'node src/index.js'].map(l => KINDS.server.job.test(l)), [true, false]);
    check('reading routes is counted apart from the replays', [KINDS.prepare.job.test('/usr/bin/node --max-old-space-size=3072 /y/tools/learn-routes.js x'), KINDS.replay.job.test('node /y/tools/learn-routes.js x')], [true, false]);
    check('what counts as a replay', ['node /x/tools/replay/replay-day.js a', '/usr/bin/node --max-old-space-size=3072 /y/tools/seed-runs.js', 'grep replay-day.js', 'node tools/replay/score.js'].map(l => KINDS.replay.job.test(l)), [true, true, false, false]); }

  console.log('E. A train that hasn\'t moved');
  { const secs = (p98, p95) => [...Array(2).fill(p98 - 1), ...Array(3).fill(p98), ...Array(95).fill(p95)];
    check('Wallsend east 499 s, Newhaven Town east 501 s: the 98-in-100 figure', [U.pick(secs(499, 616), 124).use, U.pick(secs(501, 556), 143).use], [499, 501]);
    check('Pevensey east: short of the first checkpoint, 95 in 100 make it: the checkpoint itself, 450 s', U.pick(secs(430, 489), 147).use, 450);
    check('Newhaven Town west: too many start close by, left out', U.pick(secs(110, 181), 171).use, null);
    const at = (m, hc, a, b) => JSON.stringify({ CA_MSG: 0, msg: 'CA_MSG', area_id: 'X7', descr: hc, from: a, to: b, time: String(m * 1000) }).replace('"CA_MSG":0,"msg":', '"msg_type":');
    const log = [at(0, '1A01', '1', '2'), at(5000, '1A01', '2', '3'), at(5400, '1A01', '3', '4'), at(5500, '2B02', '9', '8')].join('\n');
    check('from its first move of this run, not of an earlier one with the same number', U.movesOf(log, ['X7'], 'X7', { '3>4': 'down' }), [['down', 400]]); }

  console.log('F. The marks');
  { const good = { missed: [], never: [], down: { all: 73 }, up: { all: 72 }, sharing: { 0: 97, 300: 84 }, warnedADay: 0.5, wrongWayADay: 0.3, notListed2min: 1.7, reversedMin: 0, twiceMin: 2, overlapMin: 1.4, blankNights: [], pageNotServerSecs: 0, cancelledListed: [], standingNotSeen: 0, delayedRight: 92 };
    const accepted = { polegate: { pageNotServerSecs: 1 }, pevensey: { down: { all: 76 }, missed: ['a'], warnedADay: 1, wrongWayADay: 0.4, notListed2min: 1, twiceMin: 0.6, overlapMin: 0.6, sharing: { 0: 96, 300: 85 } }, wallsend: { missed: ['a'], down: { all: 82 }, up: { all: 83 }, sharing: { 0: 97, 300: 89 }, notListed2min: 1.3 }, 'newhaven-town': { down: { all: 51 }, up: { all: 61 }, sharing: { 0: 95, 300: 87 }, notListed2min: 1.5, twiceMin: 2.3 } };
    const stops = (f, set) => J.hold({ ...good, ...f }, set).filter(m => !m.ok && m.level === 'stop').map(m => m.figure);
    for (const [k, f] of Object.entries(accepted)) check(`${k} as accepted: nothing stops it`, [stops(f, 'test'), stops(f, 'faults')], [[], []]);
    const faulty = { missed: Array(216).fill('x'), wrongWayADay: 35, notListed2min: 4.8, twiceMin: 8.7, reversedMin: 154.8, overlapMin: 7.5, warnedADay: 5, down: { all: 33 }, up: { all: 43 }, blankNights: ['2026-11-27 02:00'], never: ['x'] };
    { const all = f => J.hold({ ...good, ...f }, 'test', undefined, () => true).filter(m => !m.ok).map(m => m.figure);
      check('trains standing still: none, or too little "Delayed" to judge, passes', [all({}), all({ delayedRight: null })], [[], []]);
      check('one second of "Not yet seen", "Delayed" right under 80%, a figure never measured: each stops', [all({ standingNotSeen: 1 }), all({ delayedRight: 79 }), all({ delayedRight: undefined })], [['standingNotSeen'], ['delayedRight'], ['delayedRight']]); }
    for (const [k, v] of Object.entries(faulty)) check(`a faulty build is stopped: ${k} ${Array.isArray(v) ? v.length : typeof v === 'object' ? v.all : v}`, stops({ [k]: v }, 'faults').map(x => x.split('.')[0]), [k]);
    check('twice on Wednesdays only, 102 minutes on one day of the seven', stops({ twiceMin: 102 / 7 + 2 }, 'faults'), ['twiceMin']);
    check('a figure that could not be measured is not a pass', stops({ up: { all: null } }, 'test'), ['up.all']); }

  { const g = (d, ...a) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: ['ignore', 'pipe', 'ignore'] }), site = path.join(tmp, 'site'), mine = path.join(tmp, 'mine'); fs.mkdirSync(path.join(site, 'shared'), { recursive: true });
    const put = (f, x) => fs.writeFileSync(path.join(site, 'shared', f), x), commit = () => { g(site, 'add', '-A'); g(site, 'commit', '-qm', 'x'); }; for (const f of ['predict.js', 'closure-card.js', 'stream.js']) put(f, 'one'); execFileSync('git', ['init', '-q', '-b', 'main', site]); commit(); execFileSync('git', ['clone', '-q', site, mine], { stdio: 'ignore' });
    const before = L.pageBehind(mine); put('predict.js', 'two'); commit(); const after = L.pageBehind(mine); g(mine, 'pull', '-q', '--ff-only');
    check('the page tested is the live site\'s: a checkout left behind is seen, and is right again once pulled', [before, after, L.pageBehind(mine)], [[], ['predict.js'], []]); check('a folder that is no checkout of main is not taken for it', L.pageBehind(tmp).length, 3); }

  console.log('G. Overnight');
  { const d = path.join(tmp, 'nights'); fs.mkdirSync(d); const put = (dd, f) => { for (let m = 0; m <= 360; m += 10) { const t = `${String(Math.floor(m / 60)).padStart(2, '0')}${String(m % 60).padStart(2, '0')}00`; const s = f(m); if (s) fs.writeFileSync(path.join(d, `${dd}.page-${t}.json`), JSON.stringify({ stream: s })); } };
    const one = { upcomingClosures: [{}] }, fc = { upcomingClosures: [], berthFirst: { forecast: [{}] } }; put('2026-12-01', m => (m < 100 ? one : fc)); put('2026-12-02', m => (m === 130 ? { upcomingClosures: [] } : one)); put('2026-12-03', () => ({ unavailable: true })); put('2026-12-04', m => (m === 360 ? null : one));
    check('a listed closure or an expected train is enough', L.blankNights(d, ['2026-12-01']), []); check('nothing listed is named', L.blankNights(d, ['2026-12-02']), ['2026-12-02 02:10']);
    check('only the outage message all night is no pass', L.blankNights(d, ['2026-12-03']), ['2026-12-03: only the outage message all night']); check('a look that was not taken is no pass', L.blankNights(d, ['2026-12-04']), ['2026-12-04 06:00 not looked at']); }

  { const lg = path.join(tmp, 'in'), t = path.join(tmp, 'in-tt'), r = path.join(tmp, 'in-runs'), put = f => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); }; for (const d of ['2026-12-01', '2026-12-02']) { put(path.join(lg, 'td-all', `td-all-${d}.jsonl.gz`)); put(path.join(lg, 'vstp', `vstp-${d}.jsonl.gz`)); put(path.join(t, `cif-${d}.json.gz`)); } put(path.join(lg, 'sclass', 'barrier-2026-12-02.jsonl.gz')); put(path.join(r, 'runs-2026-12-01.jsonl'));
    check('every input there: nothing missing', L.missingInputs('2026-12-02', lg, t, r, false), []); fs.rmSync(path.join(lg, 'vstp'), { recursive: true }); check('no short-notice timetables: named, not run without', L.missingInputs('2026-12-02', lg, t, r, false), ['the short-notice timetables of 2026-12-02', 'the short-notice timetables of 2026-12-01']); check('no run history before the day', L.missingInputs('2026-12-01', lg, t, r).includes('run history before it'), true); }

  { const m = [{ name: 'c', figure: 'cancelledListed', most: 0, level: 'stop', needs: 'src/cancellations.js' }], h = (f, has) => J.hold(f, 'x', { x: m }, () => has).map(r => r.ok);
    check('cancelled trains: not asked before the app has them; none listed passes; one listed, or nothing measured, stops', [h({}, false), h({ cancelledListed: [] }, true), h({ cancelledListed: ['x'] }, true), h({}, true)], [[], [true], [false], [false]]);
    const lg = path.join(tmp, 'can'); fs.mkdirSync(path.join(lg, 'cancellations'), { recursive: true }); for (const d of ['2026-12-01', '2026-12-03']) fs.writeFileSync(path.join(lg, 'cancellations', `cancellations-${d}.jsonl.gz`), heard(d));
    const only = on => L.missingInputs('2026-12-03', lg, lg, lg, on).filter(x => /cancellations/.test(x)); check('a day without the cancellations of the day before is named, once the app reads them', [only(false), only(true)], [[], ['the cancellations of 2026-12-02']]);
    for (const [what, b] of [['stops at 14:00', heard('2026-12-02', 0, 14)], ['is cut off', heard('2026-12-02').subarray(0, 30)]]) { fs.writeFileSync(path.join(lg, 'cancellations', 'cancellations-2026-12-02.jsonl.gz'), b); check(`a file that ${what} counts as missing`, only(true), ['the cancellations of 2026-12-02']); }
    fs.writeFileSync(path.join(lg, 'cancellations', 'cancellations-2026-12-02.jsonl.gz'), zlib.gzipSync(zlib.gunzipSync(heard('2026-12-02')).toString().trim().split('\n').flatMap(l => Array(3000).fill(l)).join('\n'))); check('one kept without the changes of start counts as missing', only(true), ['the cancellations of 2026-12-02']);
    fs.writeFileSync(path.join(lg, 'cancellations', 'cancellations-2026-12-02.jsonl.gz'), heard('2026-12-02')); check('a whole one does not', only(true), []); }

  { const lg = path.join(tmp, 'ret', 'sclass'), def = { directions: { up: {}, down: {} }, td: { area: 'X', up: { clear: { from: '1', to: '2' } }, down: { clear: { from: '3', to: '4' } } } }; fs.mkdirSync(lg, { recursive: true });
    const put = (d, l) => fs.writeFileSync(path.join(lg, `cclass-X-${d}.jsonl`), l.map(([t, desc, from, to]) => JSON.stringify({ event: 'CA', ts: `${d}T${t}Z`, desc, from, to })).join('\n')); const U = ['1', '2'], D = ['3', '4'];
    put('2026-12-01', [['23:50:00', '3S94', ...U]]); put('2026-12-02', [['00:40:00', '3S94', ...D], ['06:00:00', '1A01', ...U], ['06:01:00', '1A01', ...U], ['08:00:00', '2B02', ...U], ['17:00:00', '2B02', ...D], ['18:00:00', '2B02', ...D]]);
    const r = J.returning(path.join(tmp, 'ret'), def, ['2026-12-02']); check('seen twice: over midnight and the same way count; within 2 min or after 8 h do not', [r.n, r.all, r.by.map(x => `${x.hc} ${x.n} ${x.back}`)], [2, 5, ['3S94 1 1', '2B02 1 0']]); check('a day without its log is refused, not counted as none', why(() => J.returning(path.join(tmp, 'ret'), def, ['2026-12-05'])), '2026-12-05: no berth log for area X'); }

  { const X = require('../tools/launch/release'), l = (code, hm, day = '2026-12-01') => { const t = Date.parse(`${day}T${hm}:00Z`); return [['LOWER_START', 0], ['CLOSED', 20], ['RAISE_START', 120], ['OPEN', 130]].map(([phase, s]) => JSON.stringify({ crossing: code, phase, ts: new Date(t + s * 1e3).toISOString() })); };
    const busy = ['07:05', '07:12', '07:20', '11:02', '11:10', '11:20'].flatMap(h => l('A', h)), quiet = ['07:02', '11:01', '11:15'].flatMap(h => l('B', h)), r = X.busyFrom([...busy, ...quiet], ['A', 'B'], '2026-12-01', 30);
    check('the half hour where the quiet crossing has a closure to check, not the first busy one', [r.least, r.n[1], r.from >= '10:45' && r.from <= '11:00'], [1, 1, true]);
    const jl = ['10:01', '10:15'].flatMap(h => l('A', h, '2026-07-01')), j = X.busyFrom(jl, ['A'], '2026-07-01', 30); check('in summer the start is London time', [j.least, j.from >= '10:45' && j.from <= '11:00'], [1, true]); }

  console.log('H. What a visitor would call broken');
  { const t0 = Date.parse('2026-12-01T10:00:00Z'), M = 60e3, cl = (a, b, ...hc) => ['p', t0 + a * M, t0 + b * M, null, hc.map(h => [h, 'down'])], page = l => J.pageFaults([[t0, l], [t0 + 59990, l]]), some = o => Object.keys(o).filter(k => o[k] && !['listed', 'looks'].includes(k));
    check('a sound page: none', some(page([cl(5, 7, '1A01'), cl(10, 12, '1A02')])), []);
    check('one ends after the next starts', some(page([cl(5, 11, '1A01'), cl(10, 12, '1A02')])), ['overlap']); check('opening before closing', some(page([cl(7, 5, '1A01')])), ['reversed']);
    check('a train in two closures', some(page([cl(5, 7, '1A01'), cl(10, 12, '1A01')])), ['twice']); check('nothing listed', some(page([])), ['empty']); }

  console.log('I. The freeze');
  { const root = path.join(tmp, 'repo'), g = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim(); fs.mkdirSync(path.join(root, 'backend/config/crossings'), { recursive: true }); fs.mkdirSync(path.join(root, 'backend/src'));
    execFileSync('git', ['init', '-q', '-b', 'main', root]); g('config', 'user.name', 't'); g('config', 'user.email', 't@t'); const at = f => path.join(root, 'backend', f); fs.writeFileSync(at('src/a.js'), '1'); fs.writeFileSync(at('config/crossings/other.json'), '1'); g('add', '.'); g('commit', '-qm', 'one');
    const c = { say: () => {}, id: 'x', seed: { facts: { name: 'X' } } }, f = at('config/crossings/x.json'); fs.writeFileSync(f, '{}'); const stop = async () => L.freeze(c, [f], root).then(() => null, e => e.message);
    check('never on main', /is on main/.test(await stop()), true); g('switch', '-qc', 'claude/launch-x'); fs.writeFileSync(at('src/a.js'), '2'); check('never beside code that is not committed', /uncommitted changes.*src\/a\.js/.test(await stop()), true); g('checkout', '-q', '--', '.');
    fs.writeFileSync(at('config/crossings/other.json'), '2'); check('commits', await stop(), null); check('its own files only', g('show', '--name-only', '--format=', 'HEAD'), 'backend/config/crossings/x.json'); const h = g('rev-parse', 'HEAD'); await stop(); check('nothing changed: no second commit', g('rev-parse', 'HEAD'), h); }

  console.log('J. The live crossings');
  { const X = require('../tools/launch/release'), root = path.join(tmp, 'rel'), g = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim(), put = (f, t) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t); }, save = m => { g('add', '.'); g('commit', '-qm', m); };
    execFileSync('git', ['init', '-q', '-b', 'main', root]); g('config', 'user.name', 't'); g('config', 'user.email', 't@t'); put('backend/src/a.js', '1'); put('backend/config/crossings/live1.json', '{}'); put('backend/config/crossings/live1.seed.json', '{}'); save('live'); g('branch', 'deployed');
    put('backend/config/crossings/new1.json', '{}'); put('backend/config/place-names.json', '{}'); put('backend/tools/x.js', '1'); save('new'); check('which are live', X.liveIds(root, 'deployed'), ['live1']);
    check('a new crossing, its place names and tools change nothing shared', [X.sharedChanges(root, 'deployed'), X.touched(root, ['live1'], 'deployed')], [[], []]);
    const from = rev => X.madeFrom(root, rev, 'live1'), first = from('deployed'); check('nor is a live crossing replayed again for them', [from('HEAD') === first, /src\/a\.js/.test(first)], [true, true]);
    put('backend/src/a.js', '2'); put('backend/config/crossings/live1.json', '{"a":1}'); save('shared'); check('shared code and a live crossing\'s own file are both seen', [X.sharedChanges(root, 'deployed'), X.touched(root, ['live1'], 'deployed')], [['backend/src/a.js'], ['backend/config/crossings/live1.json']]);
    { const was = from('HEAD'), new1 = X.madeFrom(root, 'HEAD', 'new1'); put('backend/config/crossings/live1.json', '{"a":2}'); save('own'); check('it is when the shared code or its own file changes; another crossing\'s file is not its', [was === first, from('HEAD') === was, X.madeFrom(root, 'HEAD', 'new1') === new1], [false, false, true]); }
    const sub = path.join(root, 'backend'); check('asked from inside backend/, where the command runs, the answers are the same', [X.liveIds(sub, 'deployed'), X.sharedChanges(sub, 'deployed'), X.touched(sub, ['live1'], 'deployed'), X.touched(sub, [], 'deployed')], [['live1'], ['backend/src/a.js'], ['backend/config/crossings/live1.json'], []]);
    const rec = (n, l) => { const f = path.join(tmp, n); fs.writeFileSync(f, zlib.gzipSync(l.join('\n'))); return f; }, l = Array.from({ length: 200 }, (_, i) => `[${i}]`), a = rec('a', l);
    check('the same recording, one with a line changed, one that stops early, and an empty one', [X.same(a, rec('b', l)), /^line 51 /.test(X.same(a, rec('c', l.map((x, i) => (i === 50 ? 'x' : x))))), /^line 151 /.test(X.same(a, rec('d', l.slice(0, 150)))), /said nothing/.test(X.same(rec('e', ['']), rec('f', [''])))], [null, true, true, true]); }

  fs.rmSync(tmp, { recursive: true, force: true }); done();
})();
