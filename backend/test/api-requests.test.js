// Any request at all gets an answer and leaves the server running (src/api.js, src/push.js attach). Raw sockets: fetch and
// curl tidy a path up before sending it.
const net = require('net'), http = require('http');
const { createApi } = require('../src/api');
const { PushHub } = require('../src/push');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  PASS  ${label}  (${a})`); pass++; }
  else { console.log(`  FAIL  ${label}\n          got:      ${a}\n          expected: ${e}`); fail++; }
}
const realError = console.error; console.error = () => {};
let crashed = null; process.on('uncaughtException', e => { crashed = e.message; });

let asked = 0, broken = false;
const engine = { getApiState: limit => { asked++; if (broken) throw new Error('planted'); return { state: 'OPEN', upcomingClosures: [], n: asked, limit: limit || null }; }, getClosures: () => [], getLiveTrains: () => [], getTriggers: () => [], onChange() {} };
const states = { portslade: engine };
const server = createApi(states, 0, { push: new PushHub(states) });
const send = p => new Promise(done => {
  const s = net.connect(server.address().port, '127.0.0.1', () => s.write(`GET ${p} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
  let b = ''; const end = () => { s.destroy(); done({ status: Number((/^HTTP\/1\.1 (\d+)/.exec(b) || [])[1]) || 0 }); };
  s.on('data', d => b += d); s.on('close', end); s.on('error', end); setTimeout(end, 1000).unref();
});
// An ordinary request, for the bodies.
const get = p => new Promise((done, no) => http.get({ port: server.address().port, host: '127.0.0.1', path: p, agent: false }, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => done(JSON.parse(b))); }).on('error', no));

const run = async () => {
  for (const [p, want] of [['//', 400], ['http://', 400], ['/crossing/constructor', 404], ['/crossing/toString', 404], ['/crossing/__proto__', 404],
    ['/crossing/constructor/stream', 404], ['/crossing/toString/stream', 404], ['/crossing/__proto__/stream', 404], ['/crossing/valueOf/live', 404],
    ['/crossing/constructor/triggers', 404], ['/crossing/constructor/closures', 404], ['/crossing/nowhere', 404]]) {
    crashed = null; const r = await send(p); check(`GET ${p}`, [r.status, crashed], [want, null]);
  }
  const a = await get('/crossing/portslade?limit=6'), b = await get('/crossing/portslade?limit=6'), c = await get('/crossing/portslade?limit=9');
  check('asked twice in a second: worked out once', a.n === b.n, true);
  check('another limit is its own answer', [a.limit, c.limit, c.n === a.n], [6, 9, false]);
  await new Promise(r => setTimeout(r, 1050));
  check('a second later: worked out again', (await get('/crossing/portslade?limit=6')).n > a.n, true);
  await new Promise(r => setTimeout(r, 1050)); broken = true; crashed = null;
  check('a fault in the crossing: 500, still running', [(await send('/crossing/portslade?limit=6')).status, crashed], [500, null]);
  broken = false; check('...and it answers again', (await send('/crossing/portslade?limit=6')).status, 200);
  console.error = realError; console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
};
const go = () => run().catch(e => { console.error = realError; console.error('FAIL  the test itself stopped:', e); process.exit(1); });
server.listening ? go() : server.once('listening', go);
