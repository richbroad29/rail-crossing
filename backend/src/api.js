const http = require('http');
const tdListener = require('./td-listener');
const feedLogger = require('./feed-logger');
const nrodGate = require('./nrod-gate');

// opts.berthFirstHealth (optional): () => each berth-first engine's feed state, by crossing and role (engines.js).
// opts.push (optional): a PushHub (push.js), serving GET /crossing/:id/stream.
// opts.map (optional): a MapHub (map-push.js), serving GET /map/stream and GET /map for the homepage map's live dots.
// opts.darwinBoardHealth (optional): () => the Darwin board client's state (darwin-board.js status), for GET /health.
// A crossing whose serving engine has no answer for an endpoint (the observer's /live and /triggers are the classic
// engine's): 404, said plainly, never a 500 from calling what the engine does not have.
function notOffered(res, id, what) {
  res.writeHead(404);
  res.end(JSON.stringify({ error: `Not offered for this crossing: ${what} (${id})` }));
}

function createApi(allStates, port = 3000, opts = {}) {
  // A copy with no inherited names, so a path can only ever find a crossing.
  const crossingStates = Object.assign(Object.create(null), allStates);
  const answers = new Map();   // /crossing/:id by crossing and limit, kept for a second: everyone asking gets the same bytes
  const server = http.createServer((req, res) => {
    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url, `http://localhost:${port}`);
    } catch (e) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: 'Bad request' }));
      return;
    }
    const path = url.pathname;
    // How many closure periods to return. Omitted ⇒ the state's own default (6, enough for
    // both apps' visible lists); the frontend asks for more only when "Show More" is used.
    // Clamped so a client cannot ask for an unbounded response.
    const limitParam = parseInt(url.searchParams.get('limit') || '', 10);
    const limit = Number.isFinite(limitParam)
      ? Math.max(1, Math.min(200, limitParam))
      : undefined;

    try {
      // Health check
      if (path === '/health') {
        // Register #21 — the 2026-09-22 outage was invisible from here. The process was up,
        // LDB was polling and /health said "ok" for four and a half days while the berth feed
        // that anchors every close and open was dead. `td.staleSecs` is the number that was
        // missing; `status` degrades with it so an external check does not have to know the
        // threshold. Deliberately still HTTP 200 — this reports on a dependency, and a
        // non-200 would read as "the API is down", which it is not.
        const td = tdListener.feedHealth();
        // Berth-first (design §5.11): an engine that cannot predict says so here too. A SERVING engine out on the
        // feed degrades `status`; a shadow is reported only (it is logged, never served).
        let berthFirst = null;
        try { berthFirst = opts.berthFirstHealth ? opts.berthFirstHealth() : null; } catch (e) { berthFirst = { error: e.message }; }
        const servingOut = !!berthFirst && Object.values(berthFirst).some(c => c && c.serving && c.serving.reason === 'feed');
        res.writeHead(200);
        res.end(JSON.stringify({
          status: (td.started && td.stale) || servingOut ? 'degraded' : 'ok',
          uptime: process.uptime(),
          crossings: Object.keys(crossingStates).length,
          memory: Math.round(process.memoryUsage().rss / 1024 / 1024) + 'MB',
          time: new Date().toISOString(),
          td,
          // Log-only feeds (VSTP, TRUST): reported, never part of `status` — nothing predicts from them.
          feeds: feedLogger.feedHealth(),
          // Our Network Rail login (ticket 01): a refusal's hold, refusals in a row, attempts in the last hour. Reported,
          // never part of `status`: a hold while every feed is connected costs nothing. Read it before a deploy.
          nrod: nrodGate.health(),
          ...(berthFirst && Object.keys(berthFirst).length ? { berthFirst } : {}),
          // Darwin's board (ticket 25): reported, never part of `status` (a quiet feed is the timetable's case, not a fault).
          ...(opts.darwinBoardHealth ? { darwinBoard: (() => { try { return opts.darwinBoardHealth(); } catch (e) { return { error: e.message }; } })() } : {}),
          ...(opts.push ? { push: opts.push.status() } : {}),
          ...(opts.map ? { map: opts.map.status() } : {})
        }));
        return;
      }

      // List all crossings
      if (path === '/crossings' || path === '/') {
        const summary = {};
        for (const [id, state] of Object.entries(crossingStates)) {
          const api = state.getApiState(2);   // its state and next times only: the page's own rows are enough
          summary[id] = {
            name: api.name,
            road: api.road,
            state: api.state,
            nextCloseTime: api.nextCloseTime,
            nextOpenTime: api.nextOpenTime
          };
        }
        res.writeHead(200);
        res.end(JSON.stringify(summary));
        return;
      }

      // The homepage map's live dots (map-push.js): one stream for every map, or the same as JSON for a map that polls.
      // The JSON is the same for everyone and rebuilt at most every 10 s, so browsers may keep it that long.
      if (opts.map && path === '/map/stream') { opts.map.attach(req, res); return; }
      if (opts.map && path === '/map') {
        res.setHeader('Cache-Control', 'public, max-age=10');
        res.writeHead(200);
        res.end(opts.map.poll());
        return;
      }

      // Single crossing state: /crossing/:id
      const crossingMatch = path.match(/^\/crossing\/([^/]+)$/);
      if (crossingMatch) {
        const id = crossingMatch[1];
        const state = crossingStates[id];
        if (!state) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: `Unknown crossing: ${id}` }));
          return;
        }
        const key = `${id}|${limit || ''}`, now = Date.now();
        let answer = answers.get(key);
        if (!answer || now - answer.at >= 1000 || now < answer.at) {
          answer = { at: now, body: JSON.stringify(state.getApiState(limit)) };
          answers.set(key, answer);
        }
        res.writeHead(200);
        res.end(answer.body);
        return;
      }

      // Server push: /crossing/:id/stream (Server-Sent Events, push.js) — every change the page shows, as it happens.
      const streamMatch = path.match(/^\/crossing\/([^/]+)\/stream$/);
      if (streamMatch && opts.push) {
        if (!opts.push.attach(streamMatch[1], req, res)) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: `Unknown crossing: ${streamMatch[1]}` }));
        }
        return;
      }

      // Closures for a crossing: /crossing/:id/closures
      const closuresMatch = path.match(/^\/crossing\/([^/]+)\/closures$/);
      if (closuresMatch) {
        const id = closuresMatch[1];
        const state = crossingStates[id];
        if (!state) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: `Unknown crossing: ${id}` }));
          return;
        }
        // This endpoint's whole purpose is the closure list, so it defaults to everything
        // rather than to the state's display-sized default.
        const apiState = state.getApiState(limit || 200);
        res.writeHead(200);
        res.end(JSON.stringify({
          crossingId: id,
          state: apiState.state,
          closures: apiState.upcomingClosures
        }));
        return;
      }

      // B1: live train positions for a crossing: /crossing/:id/live
      // Read-only feed for the observer app. `serverTime` lets the client
      // measure device clock skew on every poll (no separate time endpoint).
      const liveMatch = path.match(/^\/crossing\/([^/]+)\/live$/);
      if (liveMatch) {
        const id = liveMatch[1];
        const state = crossingStates[id];
        if (!state) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: `Unknown crossing: ${id}` }));
          return;
        }
        // Offered by the classic engine, and by berth-first where the page draws the berth chain (engine.js _offerLive).
        if (typeof state.getLiveTrains !== 'function') { notOffered(res, id, 'live train positions'); return; }
        res.writeHead(200);
        res.end(JSON.stringify({
          crossingId: id,
          area: state.config.td ? state.config.td.area || null : null,
          serverTime: Date.now(),
          ttlSecs: Math.round(state._getLiveTtlMs() / 1000),
          trains: state.getLiveTrains()
        }));
        return;
      }

      // Close/open TRIGGERS and where they sit on the approach chain: /crossing/:id/triggers
      // Static per deploy (it describes config + the measured transit table, not live
      // trains), so the observer fetches it once at startup. Placement is computed
      // server-side so the map can't drift from the rule it is drawing — see getTriggers.
      const triggersMatch = path.match(/^\/crossing\/([^/]+)\/triggers$/);
      if (triggersMatch) {
        const id = triggersMatch[1];
        const state = crossingStates[id];
        if (!state) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: `Unknown crossing: ${id}` }));
          return;
        }
        // As /live: a berth-first crossing whose page draws no chain has its triggers in its groups (definition), not offered here.
        if (typeof state.getTriggers !== 'function') { notOffered(res, id, 'triggers'); return; }
        res.writeHead(200);
        res.end(JSON.stringify(state.getTriggers()));
        return;
      }

      // Legacy compatibility: /api?station=PLD (for existing frontend)
      if (path === '/api') {
        const station = url.searchParams.get('station');
        if (!station) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Missing station parameter' }));
          return;
        }
        // Find crossing by station code
        const entry = Object.entries(crossingStates).find(([_, s]) =>
          s.config.ldb && s.config.ldb.station === station
        );
        if (!entry) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: `No crossing for station ${station}` }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify(entry[1].getApiState(limit)));
        return;
      }

      // 404
      res.writeHead(404);
      res.end(JSON.stringify({
        error: 'Not found',
        endpoints: [
          'GET /health',
          'GET /crossings',
          'GET /crossing/:id',
          'GET /crossing/:id/closures',
          'GET /crossing/:id/stream  (Server-Sent Events)',
          'GET /crossing/:id/live',
          'GET /map/stream  (Server-Sent Events: every live crossing, for the homepage map)',
          'GET /map',
          'GET /crossing/:id/triggers',
          'GET /api?station=PLD  (legacy compat)'
        ]
      }));

    } catch (err) {
      console.error('API error:', err);
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(500);
      res.end(JSON.stringify({ error: 'Internal server error' }));
    }
  });

  server.listen(port, () => {
    console.log(`API server listening on port ${port}`);
  });

  return server;
}

module.exports = { createApi };
