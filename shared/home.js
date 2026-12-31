// The homepage: search, Nearby, the Live crossings filter, the map, and Add as app.
// Decisions: burger-menu map tickets 05 (layout v5), 06 (search), 08 (loading), 11 (copy).
// All finding logic is shared/finder.js, the same engine the burger menu uses.
// Loading order (ticket 08): the page's text is plain HTML and shows first; this script starts
// the 47 KB crossing directory at once (search and Nearby need only that) and loads the map
// library itself afterwards, so a slow or failed map never holds search up.
(function () {
  'use strict';
  var F = window.FINDER;
  var $ = function (id) { return document.getElementById(id); };
  var q = $('hpQ'), dd = $('hpDD'), nearBtn = $('nearBtn'), clearBtn = $('hpClear');
  var strip = $('nearStrip'), stripIn = $('nearStripIn'), placeCard = $('placeCard'), mapStatus = $('mapStatus');
  if (!F || !q) return;
  // The map library: the same version, place and integrity hash as the train map code (map/index.html).
  var LIB_SRI = '5+cfbwT0iiub6VsQAdn6yz16nr6sDiQoHx6tm4O8OVYXHYOxcffFmCJBL0dgdvGp';
  var LIB_CSS_SRI = 'uTttxo/aOKbdE5RlD/SPzSDoDmNvGlUYPjONi2MN/b7c9HPSvW07OIuyP7uL6jxK';
  var ready = F.load();
  ready.catch(function () { /* each caller reports it where it shows */ });

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  var GOFUNDME = 'https://www.gofundme.com/f/predict-level-crossing-closures-across-britain';
  // A postcode searched for: a dark pin, so it is never mistaken for the blue you-are-here dot.
  var PLACE_PIN = '<svg class="pin-place" viewBox="0 0 22 30" aria-hidden="true"><path d="M11 0C4.9 0 0 4.9 0 11c0 8.2 11 19 11 19s11-10.8 11-19C22 4.9 17.1 0 11 0z" fill="currentColor"/><circle class="dot" cx="11" cy="11" r="4"/></svg>';
  var ICON = {
    soon: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    near: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>',
    close: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    expand: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>'
  };
  function note(t, cls) { return '<div class="pm-note' + (cls ? ' ' + cls : '') + '">' + t + '</div>'; }
  // Usage counts (shared/track.js; names listed in docs/analytics.md). A crossing is named the
  // same way everywhere — "Name (Road, Town) #number" — so one crossing's taps add up.
  var TRACK = window.TRACK || function () {};
  if (!TRACK.search) TRACK.search = TRACK.searchNow = function () {};
  var skipTerm = null;   // a search arriving from the menu's "See more" was counted there
  function label(e) { return e.name + ' (' + F.place(e) + ') #' + e.n; }
  // A live crossing tapped from `where`, or a coming-soon one requested from there.
  function tapTrack(e, where) {
    return ' data-track="' + esc(e.id ? where + '-tap: ' + label(e) : 'request: ' + label(e) + ' | request-from: ' + where) + '"';
  }
  // The same row as the burger menu: live plain with a chevron, coming soon striped with a badge.
  function row(e, d, num, where) {
    var n = num != null ? '<span class="pm-num">' + num + '</span>' : '';
    var dist = d != null ? '<span class="pm-dist">' + esc(F.fmtMiles(d)) + '</span>' : '';
    var main = '<span class="pm-row-main"><span class="pm-name">' + esc(e.name) + '</span><span class="pm-sub">' + esc(F.place(e)) + '</span>';
    var tr = tapTrack(e, where || 'search');
    if (e.id) return '<a class="pm-row pm-live" href="' + esc(F.href(e)) + '"' + tr + '>' + n + main + '</span>' + dist + '<span class="pm-chev" aria-hidden="true">›</span></a>';
    return '<a class="pm-row pm-soon" href="' + esc(F.requestUrl(e)) + '" target="_blank" rel="noopener"' + tr + '>' + n + main +
      '<span class="pm-req">Tap to request it</span></span>' + dist + '<span class="pm-tag">' + ICON.soon + 'Coming soon</span></a>';
  }

  // ---- search dropdown (ticket 05: Nearby + recents on focus; all matches when typing) ----------
  function hits() { return F.search(q.value, { here: F.knownLocation() }); }
  function ddHTML() {
    var text = q.value.trim();
    if (!text) {
      TRACK.search('');
      var rec = F.recent(0);
      return '<button class="hp-dditem" type="button" data-near>' + ICON.near + '<span>Show nearby crossings</span></button>' +
        (rec.length ? '<div class="pm-eyebrow">Recent</div>' + rec.map(function (e) { return row(e, null, null, 'recent'); }).join('') : '');
    }
    if (text.replace(/\s/g, '').length < 2) { TRACK.search(''); return note('Keep typing…'); }
    var r = hits(), p = F.postcode(text), pc = postcodeFor(p);
    // A postcode is counted by its district only ("postcode-search: cf5"), never the full postcode.
    var asPostcode = pc && (p.kind === 'full' || pc.state === 'found' || pc.state === 'pending');
    if (text !== skipTerm) {
      if (asPostcode) TRACK.search(p.area, pc.state === 'found' || pc.state === 'pending', 'postcode-search');
      else TRACK.search(text, r.hits.length);
    }
    var top = '';
    if (pc && pc.state === 'found') top = postcodeHTML(p, pc.pos);
    else if (pc && pc.state === 'pending') top = note('Looking up ' + esc(p.code) + '…');
    else if (pc && pc.state === 'error' && (p.kind === 'full' || !r.hits.length)) top = note('Couldn’t look up that postcode just now. Check your connection and try again, or search for a town or road.', 'pm-warn');
    else if (pc && p.kind === 'full') top = note('Couldn’t find the postcode ' + esc(p.code) + '. Check it, or search for a town or road.');
    if (!r.hits.length) {
      if (top) return top;
      return note('No road crossings match “' + esc(text) + '”. ' + (p ? 'For a postcode, type all of it (like BN41 1AB).' : 'Try a town, road or postcode.')) +
        '<button class="hp-dditem" type="button" data-near>' + ICON.near + '<span>Show nearby crossings</span></button>';
    }
    var nl = r.hits.filter(function (h) { return h.e.id; }).length;
    return top + '<div class="hp-ddhead"><span>' + r.hits.length + ' crossing' + (r.hits.length === 1 ? '' : 's') +
      (nl ? ' · ' + nl + ' live' : '') + '</span><button class="hp-linkbtn" type="button" data-fit data-track="search-show-on-map: homepage">Show on map</button></div>' +
      (r.typo ? note('No exact matches — showing close spellings') : '') +
      r.hits.slice(0, 300).map(function (h) { return row(h.e, h.d); }).join('') +
      (r.hits.length > 300 ? note('Showing the first 300. Add a town or road to narrow it down.') : '');
  }
  function openDD() {
    ready.then(function () {
      dd.innerHTML = ddHTML(); dd.hidden = false; nearBtn.hidden = true;
    }, function () {
      dd.innerHTML = note('Couldn’t load the list of crossings. Check your connection and try again.', 'pm-warn');
      dd.hidden = false;
    });
  }
  function closeDD() { dd.hidden = true; nearBtn.hidden = false; }

  // ---- postcode search: the closest crossings to a postcode, as Nearby does for "you" -----------
  // Each postcode is looked up once a visit (finder.js does the asking); the dropdown shows
  // "Looking up…" and redraws itself when the answer arrives, if that postcode is still typed.
  var pcSeen = {};   // "full CF5 6XB" -> { state: pending|found|none|error, pos }
  function postcodeFor(p) {
    if (!p || p.kind === 'partial') return null;
    var key = p.kind + ' ' + p.code;
    if (pcSeen[key]) return pcSeen[key];
    var s = pcSeen[key] = { state: 'pending', pos: null };
    F.lookupPostcode(p).then(function (pos) { s.state = pos ? 'found' : 'none'; s.pos = pos; },
      function () { s.state = 'error'; })
      .then(function () {
        var now = F.postcode(q.value);
        if (now && now.kind + ' ' + now.code === key) { if (!dd.hidden) openDD(); filterLive(); }
      });
    return s;
  }
  function postcodeHTML(p, pos) {
    var n = F.nearest(pos, 3), full = p.kind === 'full';
    return '<div class="hp-ddhead"><span>Closest to ' + esc(full ? p.code : 'the ' + p.code + ' area') + '</span>' +
      '<button class="hp-linkbtn" type="button" data-pcmap data-track="postcode-show-on-map: homepage">Show on map</button></div>' +
      n.top.map(function (x, i) { return row(x.e, x.d, i + 1, 'postcode'); }).join('') +
      (n.nearestLive ? '<div class="pm-eyebrow">Nearest live crossing</div>' + row(n.nearestLive.e, n.nearestLive.d, '★', 'postcode') : '') +
      (full ? '' : note('Measured from the middle of ' + esc(p.code) + '. Type the whole postcode for the closest to you.'));
  }
  // "Show on map" or Enter: the Nearby cards and map, measured from the postcode.
  function showPostcode(p, pos) {
    closeDD(); q.blur();
    nearCards(pos, p.kind === 'full' ? 'Near ' + p.code : 'Near the ' + p.code + ' area', 'postcode');
  }

  // ---- Live crossings list: the static links, filtered by the search text (ticket 05) -----------
  var liveRows = $('liveRows'), liveCount = $('liveCount'), liveNone = $('liveNone');
  var LIVE_TOTAL = liveRows ? liveRows.querySelectorAll('[data-n]').length : 0;
  function filterLive() {
    if (!liveRows) return;
    var text = q.value.trim(), all = liveRows.querySelectorAll('[data-n]');
    if (text.replace(/\s/g, '').length < 2) {
      Array.prototype.forEach.call(all, function (a) { a.hidden = false; });
      liveCount.textContent = LIVE_TOTAL; liveNone.hidden = true; groupHeads(); return;
    }
    ready.then(function () {
      var keep = {}, found = F.search(text).hits;
      if (!found.length && F.postcode(text)) {   // a postcode names no crossing: keep the whole list
        Array.prototype.forEach.call(all, function (a) { a.hidden = false; });
        liveCount.textContent = LIVE_TOTAL; liveNone.hidden = true; groupHeads(); return;
      }
      found.forEach(function (h) { if (h.e.id) keep[h.e.n] = 1; });
      var shown = 0;
      Array.prototype.forEach.call(all, function (a) { var on = !!keep[a.getAttribute('data-n')]; a.hidden = !on; if (on) shown++; });
      liveCount.textContent = shown + ' of ' + LIVE_TOTAL + ' match “' + text + '”';
      liveNone.hidden = shown > 0;
      liveNone.textContent = 'No live crossings match “' + text + '”. Coming-soon ones are on the map and in search.';
      groupHeads();
    });
  }
  // A county heading shows only while one of its crossings does.
  function groupHeads() {
    var heads = liveRows.querySelectorAll('.hp-county');
    Array.prototype.forEach.call(heads, function (h) {
      var n = h.nextElementSibling, any = false;
      while (n && !n.classList.contains('hp-county')) { if (!n.hidden) any = true; n = n.nextElementSibling; }
      h.hidden = !any;
    });
  }

  // ---- Nearby (ticket 05: numbered cards under the map; the map fits to you + them) --------------
  function card(e, d, num, label, where) {
    var live = !!e.id;
    return '<a class="hp-card' + (live ? '' : ' pm-soon') + '" href="' + esc(F.href(e)) + '"' + (live ? '' : ' target="_blank" rel="noopener"') + tapTrack(e, where || 'nearby') + '>' +
      '<span class="row1"><span class="pm-num">' + num + '</span><span class="pm-dist">' + (label ? label + ' · ' : '') + esc(F.fmtMiles(d)) + '</span></span>' +
      '<span class="pm-name">' + esc(e.name) + '</span><span class="pm-sub">' + esc(F.place(e)) + '</span>' +
      (live ? '<span class="hp-card-live">Live — see closing times ›</span>' : '<span class="pm-tag">' + ICON.soon + 'Coming soon · tap to request</span>') + '</a>';
  }
  // The 3 closest to `here` (plus the nearest live one) as cards, and the map fitted to them.
  function nearCards(here, title, where) {
    var n = F.nearest(here, 3);
    var items = n.top.map(function (x, i) { return card(x.e, x.d, i + 1, null, where); });
    if (n.nearestLive) items.push(card(n.nearestLive.e, n.nearestLive.d, '★', 'Nearest live', where));
    strip.hidden = false;
    stripIn.innerHTML = '<h2 class="hp-h2">' + esc(title) + '</h2><div class="hp-cards">' + items.join('') + '</div>';
    MAP.showNear(here, n, where);
    if (where !== 'postcode') YOU.show(here);
  }
  function findNear() {
    closeDD(); q.blur();
    TRACK('location-button: homepage');
    strip.hidden = false;
    stripIn.innerHTML = '<h2 class="hp-h2">Near you</h2>' + note('Finding your location…');
    F.locate().then(function (here) { return ready.then(function () { return here; }); }).then(function (here) {
      nearCards(here, 'Near you', 'nearby');
      TRACK('location-result: found');
    }).catch(function (err) {
      if (!(err && /^directory/.test(err.message || ''))) TRACK('location-result: ' + F.locationHelp(err).kind);
      stripIn.innerHTML = '<h2 class="hp-h2">Near you</h2>' + (err && /^directory/.test(err.message || '')
        ? note('Couldn’t load the list of crossings. Check your connection and try again.', 'pm-warn')
        : note(F.locationHelp(err).html, 'pm-warn') +
          (F.locationHelp(err).kind === 'unavailable' ? '<button class="hp-dditem" type="button" data-near>' + ICON.near + '<span>Try again</span></button>' : ''));
    });
  }

  // ---- events ---------------------------------------------------------------------------------
  q.addEventListener('focus', function () { F.quietLocation(); openDD(); });
  q.addEventListener('input', function () {
    skipTerm = null; clearBtn.hidden = !q.value;
    for (var k in pcSeen) if (pcSeen[k].state === 'error') delete pcSeen[k];   // a failed lookup retries on the next edit
    openDD(); filterLive();
  });
  q.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault(); TRACK.searchNow(); closeDD(); q.blur();
      var p = F.postcode(q.value);
      ready.then(function () {
        if (!p || p.kind === 'partial') { MAP.fitTo(hits().hits); return; }
        F.lookupPostcode(p).then(function (pos) {
          if (pos) showPostcode(p, pos);
          else if (p.kind === 'full') openDD();   // say it wasn't found
          else MAP.fitTo(hits().hits);
        }, function () { openDD(); });
      });
    }
    if (e.key === 'Escape') { closeDD(); q.blur(); }
  });
  clearBtn.addEventListener('click', function () { q.value = ''; clearBtn.hidden = true; filterLive(); q.focus(); openDD(); });
  nearBtn.addEventListener('click', findNear);
  document.addEventListener('click', function (e) {
    if (!e.target.closest('#hpSearch') && !dd.hidden) closeDD();
    if (e.target.closest('[data-near]')) { findNear(); return; }
    if (e.target.closest('[data-fit]')) { TRACK.searchNow(); closeDD(); q.blur(); MAP.fitTo(hits().hits); return; }
    if (e.target.closest('[data-pcmap]')) {
      var p = F.postcode(q.value), s = postcodeFor(p);
      if (s && s.pos) showPostcode(p, s.pos);
      return;
    }
    if (e.target.closest('[data-unsel]')) MAP.unselect();
  });
  // Arriving from a crossing page (the street-map picture in its About block, or a Nearby station; Rich, 17 Dec 2026):
  // ?crossing=<crossing number>. The map starts on that crossing (MAP's startView). Works for every crossing in the
  // directory, live or coming soon, so a new crossing's page needs nothing more.
  var arrivedN = Number(new URLSearchParams(location.search).get('crossing')) || 0;
  // Arriving from the menu's "See more": the query filled in, the dropdown open, the map fitted.
  var arrived = new URLSearchParams(location.search).get('q');
  // A postcode from the menu's "Show on map": straight to its closest crossings on the map.
  var arrivedPc = arrived && F.postcode(arrived);
  if (arrivedPc && arrivedPc.kind !== 'partial') {
    q.value = arrived; clearBtn.hidden = false; skipTerm = arrived.trim();
    ready.then(function () { return F.lookupPostcode(arrivedPc); }).then(function (pos) {
      if (pos) showPostcode(arrivedPc, pos); else { openDD(); filterLive(); }
    }, function () { openDD(); });
  } else if (arrived) {
    q.value = arrived; clearBtn.hidden = false; skipTerm = arrived.trim();
    openDD(); filterLive();
    ready.then(function () { MAP.fitTo(hits().hits); });
  }

  // ---- the map (ticket 08: the train map's library, tiles and calm style; no train code) ----------
  var MAP = (function () {
    var map = null, pending = [], sel = null, overlays = [], dotState = {}, youPos = null;
    var FINE = window.matchMedia && matchMedia('(pointer: fine)').matches;   // mouse: a tighter tap area
    // One drawn size on every device (Rich, 4 Dec 2026; until then a mouse got smaller marks): a screen pixel looks
    // about the same size on a phone held close and on a computer further away, and the closed dot's bar needs the
    // room. Only the invisible tap area differs: a finger needs more than a mouse.
    // One size for every crossing too, live or coming soon (Rich, 31 Dec 2026; until then a live dot was 2.65 px wider):
    // with several live crossings close together the wider dots covered each other more than they need to. Colour, and
    // the closed dot's bar, tell them apart. r = zoom, radius pairs; w = the white ring round it.
    var DOT = { r: [4, 2.5, 7, 3, 9, 4, 12, 5], w: 1, tol: FINE ? 5 : 14 };
    // The dot's radius at every zoom, through fn: a style expression that grows with the map.
    function byZoom(fn) { return ['interpolate', ['linear'], ['zoom']].concat(DOT.r.map(function (v, i) { return i % 2 ? fn(v) : v; })); }
    // The dot's radius at one zoom, as the map works it out (byZoom above).
    function radiusAt(z) {
      for (var i = 2, d = DOT.r; i < d.length; i += 2) if (z <= d[i]) return d[i - 1] + (d[i + 1] - d[i - 1]) * (z - d[i - 2]) / (d[i] - d[i - 2]);
      return d[d.length - 1];
    }
    var SIGN_R = 5;     // the red disc's radius in the closed sign's pictures (scaled to the dot's size on the map)
    var SEL_BAND = 2.5; // how much of a highlighted live dot's dark disc shows outside its white ring (sel-live)
    var EMPTY = { type: 'FeatureCollection', features: [] };
    var GB = [[-6.3, 49.95], [1.8, 58.7]];
    // Room at the top for the Expand map / Add as app buttons, at the bottom for the legend. (The top
    // was 120 while the search box floated over the map, before the 2026-11 rebrand moved it above.)
    function pad() { return { top: 60, bottom: 70, left: 30, right: 30 }; }
    // The first view: the whole of GB, or the crossing the visitor arrived from (arrivedN, Rich 17 Dec 2026): the
    // crossing in the middle with 20 km across showing, on any screen, and highlighted (highlight below). A box 10 km
    // either side of it, east to west, with no height, fitted with no padding: its width alone sets the zoom, so the
    // map's width is 20 km on the ground. (Rich asked for 10 km first, then 20 km the same day.)
    var ARRIVE_ACROSS_KM = 20;
    function startView() {
      var c = arrivedN && F.byNumber(arrivedN);
      if (!c) return { bounds: GB, padding: pad() };
      var halfDeg = ARRIVE_ACROSS_KM / 2 / (111.32 * Math.cos(c.lat * Math.PI / 180));   // half the width in degrees of longitude, at its latitude
      return { bounds: [[c.lon - halfDeg, c.lat], [c.lon + halfDeg, c.lat]], padding: 0, crossing: c };
    }
    function whenReady(fn) { if (map && map.loaded()) fn(); else pending.push(fn); }
    function fail() {
      mapStatus.textContent = 'The map couldn’t load. Search and the list of live crossings below still work.';
      mapStatus.classList.add('is-error'); mapStatus.hidden = false;
    }
    // The library's stylesheet comes with its code (2026-12-19): in the page head it held back the first
    // screen. It goes in where the head link was, ahead of the site's own stylesheets, so they still
    // override it exactly as before (they are in the page itself since 2026-12-20: the first <style>). The map
    // waits for both; a stylesheet that fails to load does not stop the map (only its buttons would look
    // plain), a script that fails does.
    function loadLib() {
      if (window.maplibregl) return Promise.resolve();
      var css = new Promise(function (done) {
        var l = document.createElement('link');
        l.rel = 'stylesheet'; l.href = 'https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.css';
        l.integrity = 'sha384-' + LIB_CSS_SRI; l.crossOrigin = 'anonymous';
        l.onload = l.onerror = function () { done(); };
        document.head.insertBefore(l, document.head.querySelector('style, link[rel="stylesheet"]'));
      });
      var js = new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = 'https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.js';
        s.integrity = 'sha384-' + LIB_SRI; s.crossOrigin = 'anonymous';
        s.onload = resolve; s.onerror = reject;
        document.head.appendChild(s);
      });
      return Promise.all([js, css]);
    }
    // The same 10 lines as map/layers.js applyStylePlan: shared/map-style.js decides, this applies.
    function applyPlan(ops) {
      ops.forEach(function (o) {
        try {
          if (!map.getLayer(o.id)) return;
          if (o.op === 'visibility') map.setLayoutProperty(o.id, 'visibility', o.value);
          else if (o.op === 'paint') map.setPaintProperty(o.id, o.prop, o.value);
          else if (o.op === 'minzoom') map.setLayerZoomRange(o.id, o.min, 24);
          else if (o.op === 'filter') map.setFilter(o.id, o.value);
        } catch (e) { /* a layer this version of the style lacks */ }
      });
    }
    // The map's style and pin colours come from shared/theme.css: MapLibre draws them itself, so the
    // page's CSS cannot reach them. Read once the stylesheet has applied (it loads before this file).
    function tok(name) { return getComputedStyle(document.documentElement).getPropertyValue('--rc-' + name).trim(); }
    function build(list) {
      var view = startView();
      try {
        map = new maplibregl.Map({
          container: 'map', style: 'https://tiles.openfreemap.org/styles/' + (tok('map-base') || 'dark'), bounds: view.bounds, fitBoundsOptions: { padding: view.padding },
          minZoom: 4, maxZoom: 17, maxBounds: [[-32, 40], [26, 70]], attributionControl: false, dragRotate: false,
          pitchWithRotate: false, touchPitch: false, renderWorldCopies: false,
          // On the page the map lets the page scroll (2026-11-25, see setFull below): one finger and the
          // mouse wheel scroll the PAGE; two fingers, ⌘/Ctrl + scroll, a trackpad pinch, double-click
          // and + − move the map. Full screen (Expand map) turns this off so one finger moves the map.
          cooperativeGestures: !full,
          locale: { 'CooperativeGesturesHandler.MobileHelpText': 'Use two fingers to move the map, or tap Expand map' }
        });
      } catch (e) { fail(); return; }
      map.touchZoomRotate.disableRotation();
      map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
      // + and − for a mouse or trackpad, whose scroll wheel now scrolls the page. A phone pinches.
      if (FINE) map.addControl(new maplibregl.NavigationControl({ showCompass: false, visualizePitch: false }), 'top-right');
      // How many visitors browse the map themselves (not search or Nearby moving it): the first move
      // per visit that a person made. Programmatic moves (fitBounds, panTo) carry no originalEvent.
      var moved = false;
      map.on('movestart', function (e) {
        if (moved || !e.originalEvent) return;
        moved = true; TRACK('map-move: homepage ' + (full ? 'full screen' : 'page'));
      });
      var loaded = false;
      map.on('error', function () { if (!loaded) fail(); });
      // A map that stalls rather than errors (tiles unreachable, a browser that never finishes the
      // style) gets the same honest line instead of "Loading map…" for ever.
      setTimeout(function () { if (!loaded) fail(); }, 20000);
      map.on('load', function () {
        loaded = true; mapStatus.hidden = true;
        // The first view (whole GB, or the crossing arrived from), fitted now the page has its final size (the
        // constructor's fit can run before the layout settles and cut the south coast off). A pending view (a search
        // to fit, Nearby, a known location) replaces it below.
        map.resize(); map.fitBounds(view.bounds, { padding: view.padding, animate: false });
        if (window.RM && RM.style) applyPlan(RM.style.planStyle(map.getStyle(), tok('map-plan') || 'dark'));
        // The visitor's position under everything (its accuracy circle must not tint the dots), the dot itself on top.
        map.addSource('you', { type: 'geojson', data: EMPTY });
        map.addLayer({ id: 'you-acc', type: 'fill', source: 'you', filter: ['==', ['geometry-type'], 'Polygon'],
          paint: { 'fill-color': tok('pin-you-acc'), 'fill-outline-color': tok('pin-you-acc-line') } });
        map.addSource('crossings', { type: 'geojson', promoteId: 'n', data: {
          type: 'FeatureCollection',
          features: list.map(function (e) {
            return { type: 'Feature', geometry: { type: 'Point', coordinates: [e.lon, e.lat] },
              properties: { n: e.n, live: !!e.id, name: e.name } };
          })
        } });
        var r = byZoom(function (v) { return v; });
        // Live names only from about village scale (zoom 11), never over the whole-GB view.
        // Under every dot (Rich, 31 Dec 2026): Pevensey's name ran across Wallsend's dot and hid whether it was closed.
        map.addLayer({ id: 'live-label', type: 'symbol', source: 'crossings', filter: ['get', 'live'], minzoom: 11,
          layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 13,
            'text-anchor': 'left', 'text-offset': [1, 0], 'text-allow-overlap': true },
          paint: { 'text-color': tok('pin-label'), 'text-halo-color': tok('pin-label-halo'), 'text-halo-width': 1.6 } });
        map.addLayer({ id: 'soon-dots', type: 'circle', source: 'crossings', filter: ['!', ['get', 'live']],
          paint: { 'circle-radius': r, 'circle-color': tok('pin-soon'), 'circle-stroke-color': tok('pin-soon-ring'), 'circle-stroke-width': DOT.w } });
        map.addLayer({ id: 'sel-dot', type: 'circle', source: 'crossings', filter: ['==', ['get', 'n'], -1],
          paint: { 'circle-radius': 7, 'circle-color': tok('pin-selected'), 'circle-stroke-color': tok('pin-selected-ring'), 'circle-stroke-width': 2 } });
        // A LIVE crossing highlighted (the one a visitor arrived from; a tapped live dot opens its page instead): the
        // tapped dot's dark disc and white ring, drawn just wider than the live dot and UNDER it, so the barrier's own
        // green or red still shows in the middle (red, amber and green belong to the barrier alone). Rich, 17 Dec 2026.
        map.addLayer({ id: 'sel-live', type: 'circle', source: 'crossings', filter: ['==', ['get', 'n'], -1],
          paint: { 'circle-radius': byZoom(function (v) { return v + DOT.w + SEL_BAND; }),
            'circle-color': tok('pin-selected'), 'circle-stroke-color': tok('pin-selected-ring'), 'circle-stroke-width': 2 } });
        // Live dots: green while the barriers are up, red with a white bar while down, hollow with no live data (set
        // per crossing by DOTS below, as feature state). Until DOTS says, hollow: never a green it cannot vouch for.
        var S = ['coalesce', ['feature-state', 's'], 'none'], ring = tok('pin-live-ring');
        // The hollow dot's dark ring (2 px) goes inside the size, so it is no wider than the others with their white ring.
        map.addLayer({ id: 'live-dot', type: 'circle', source: 'crossings', filter: ['get', 'live'],
          paint: { 'circle-radius': byZoom(function (v) { return ['match', S, 'open', v, v + DOT.w - 2]; }),
            'circle-color': ['match', S, 'open', tok('pin-open'), tok('pin-nodata')],
            'circle-stroke-color': ['match', S, 'open', ring, tok('pin-nodata-ring')],
            'circle-stroke-width': ['match', S, 'open', DOT.w, 2],
            'circle-opacity': ['match', S, 'closed', 0, 1], 'circle-stroke-opacity': ['match', S, 'closed', 0, 1] } });
        // A closed crossing is always on top (Rich, 31 Dec 2026): over an open one, one with no live data and a
        // coming-soon one, wherever dots overlap. MapLibre can't order one layer's dots by feature state, so the closed
        // ones have a layer of their own above it (each dot shows in one of the two, never both). Each is one picture,
        // ring, disc and bar together: with the bar in a layer of its own, a covered dot's bar showed across the dot
        // covering it. One picture per zoom, so the white ring stays as wide as the other dots' ring.
        var signs = ['step', ['zoom'], 'rc-closed-4'];
        for (var z = 4; z <= 12; z++) {
          map.addImage('rc-closed-' + z, closedSign(radiusAt(z), tok('pin-closed'), ring), { pixelRatio: SIGN_PX });
          if (z > 4) signs.push(z, 'rc-closed-' + z);
        }
        map.addLayer({ id: 'closed-dot', type: 'symbol', source: 'crossings', filter: ['get', 'live'],
          layout: { 'icon-image': signs, 'icon-allow-overlap': true, 'icon-ignore-placement': true,
            'icon-size': byZoom(function (v) { return v / SIGN_R; }) },
          paint: { 'icon-opacity': ['match', S, 'closed', 1, 0] } });
        // You are here: the phones' own blue dot (white ring, soft shadow), above everything.
        map.addLayer({ id: 'you-shadow', type: 'circle', source: 'you', filter: ['==', ['geometry-type'], 'Point'],
          paint: { 'circle-radius': 9.5, 'circle-color': tok('pin-you-shadow'), 'circle-blur': 0.6, 'circle-translate': [0, 1] } });
        map.addLayer({ id: 'you-dot', type: 'circle', source: 'you', filter: ['==', ['geometry-type'], 'Point'],
          paint: { 'circle-radius': 7, 'circle-color': tok('pin-you'), 'circle-stroke-color': tok('pin-you-ring'), 'circle-stroke-width': 2.5 } });
        Object.keys(dotState).forEach(function (n) { map.setFeatureState({ source: 'crossings', id: +n }, { s: dotState[n] }); });
        drawYou();
        // Arrived from a crossing page: that crossing highlighted as a tapped dot is (no request card: the visitor has just
        // come from the page that has the request button). It stays until another crossing is chosen or Nearby is used.
        if (view.crossing) { sel = view.crossing; highlight(view.crossing); }
        map.on('click', onTap);
        if (FINE) map.on('mousemove', function (e) { map.getCanvas().style.cursor = pick(e.point) ? 'pointer' : ''; });
        var p = pending; pending = []; p.forEach(function (fn) { fn(); });
      });
    }
    // A wide tap area on phones: the nearest crossing within DOT.tol pixels, live ones first.
    function pick(pt) {
      var t = DOT.tol, fs = map.queryRenderedFeatures([[pt.x - t, pt.y - t], [pt.x + t, pt.y + t]], { layers: ['live-dot', 'soon-dots'] });
      if (!fs.length) return null;
      var live = fs.filter(function (f) { return f.properties.live; });
      var pool = live.length ? live : fs, best = null, bd = Infinity;
      pool.forEach(function (f) {
        var s = map.project(f.geometry.coordinates), d = Math.hypot(s.x - pt.x, s.y - pt.y);
        if (d < bd) { bd = d; best = f; }
      });
      return best;
    }
    function onTap(e) {
      closeDD();
      var f = pick(e.point);
      if (!f) return;
      var c = F.byNumber(f.properties.n);
      if (!c) return;
      TRACK('map-tap: ' + label(c) + (c.id ? ' (live)' : ' (coming soon)'));
      if (c.id) { location.href = F.href(c); return; }
      select(c);
    }
    // One crossing highlighted at a time, or none: a coming-soon one as the dark tapped dot, a live one ringed (sel-live).
    function highlight(c) {
      if (!map || !map.getLayer('sel-dot')) return;
      map.setFilter('sel-dot', ['==', ['get', 'n'], c && !c.id ? c.n : -1]);
      map.setFilter('sel-live', ['==', ['get', 'n'], c && c.id ? c.n : -1]);
    }
    function select(c) {
      sel = c;
      highlight(c);
      placeCard.innerHTML = '<div class="hp-place-top"><div><span class="pm-tag">' + ICON.soon + 'Coming soon</span>' +
        '<b>' + esc(c.name) + '</b><span class="s">' + esc(F.place(c)) + ' · ' + esc(c.county) + '</span></div>' +
        '<button class="hp-x" type="button" data-unsel aria-label="Close">' + ICON.close + '</button></div>' +
        '<p>Not live yet. Ask for it: requests help decide which crossings go live first.</p>' +
        '<a class="hp-btn hp-btn-primary hp-btn-wide" href="' + esc(F.requestUrl(c)) + '" target="_blank" rel="noopener"' + tapTrack(c, 'map') + '>Request this crossing</a>' +
        // 2026-12-11: the request is the moment people care most, and GoFundMe had no taps in 28 days
        '<p class="hp-place-fund">Want it live sooner? <a href="' + GOFUNDME + '" target="_blank" rel="noopener" data-track="gofundme: map card">Support the project on GoFundMe</a></p>';
      placeCard.hidden = false;
      map.panTo([c.lon, c.lat]);
    }
    function unselect() {
      sel = null; placeCard.hidden = true;
      highlight(null);
    }
    function marker(lngLat, html, anchor) {
      var el = document.createElement('div'); el.innerHTML = html;
      var m = new maplibregl.Marker({ element: el.firstChild, anchor: anchor || 'center' }).setLngLat(lngLat).addTo(map);
      overlays.push(m);
    }
    // The closed dot: a no-entry sign, barrier down. The ring is DOT.w wide on the map where the dot's radius is r.
    // Drawn at the screen's own sharpness (at least 2x), for a disc of SIGN_R. The map softens its own dots' edges inwards,
    // half a screen pixel each side (measured 31 Dec 2026); a picture has no such edge, so the discs give that half
    // pixel up, or the closed dot would be a pixel wider than the others.
    var SIGN_PX = Math.max(2, Math.ceil(window.devicePixelRatio || 1));
    function closedSign(r, colour, white) {
      var R = SIGN_R * SIGN_PX, soft = 0.5 / (window.devicePixelRatio || 1), outer = R * (1 + (DOT.w - soft) / r), n = 2 * Math.ceil(outer + 1), m = n / 2;
      var c = document.createElement('canvas'); c.width = c.height = n;
      var x = c.getContext('2d'), W = 1.25 * R, H = 0.36 * R, q = H / 3, x0 = m - W / 2, y0 = m - H / 2;
      function disc(rad, fill) { x.fillStyle = fill; x.beginPath(); x.arc(m, m, rad, 0, 2 * Math.PI); x.fill(); }
      disc(outer, white); disc(R * (1 - soft / r), colour);
      x.fillStyle = white;
      x.beginPath(); x.moveTo(x0 + q, y0); x.arcTo(x0 + W, y0, x0 + W, y0 + H, q); x.arcTo(x0 + W, y0 + H, x0, y0 + H, q);
      x.arcTo(x0, y0 + H, x0, y0, q); x.arcTo(x0, y0, x0 + W, y0, q); x.closePath(); x.fill();
      return x.getImageData(0, 0, n, n);
    }
    // One live crossing's dot: 'open', 'closed' or 'none' (no live data). Kept, so a map that loads later draws it too.
    function setDot(n, s) {
      dotState[n] = s;
      if (map && map.getSource('crossings')) map.setFeatureState({ source: 'crossings', id: n }, { s: s });
    }
    // The visitor's position ({ lat, lon, acc } or null): the blue dot, and a pale circle as wide as the position is
    // good to (acc metres), as the phones draw it.
    function setYou(pos) { youPos = pos; drawYou(); }
    function drawYou() {
      var src = map && map.getSource('you');
      if (!src) return;
      if (!youPos) { src.setData(EMPTY); return; }
      var f = [{ type: 'Feature', geometry: { type: 'Point', coordinates: [youPos.lon, youPos.lat] }, properties: {} }];
      if (youPos.acc > 0) f.unshift({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring(youPos.lon, youPos.lat, youPos.acc)] }, properties: {} });
      src.setData({ type: 'FeatureCollection', features: f });
    }
    function ring(lon, lat, m) {
      var R = 6371008.8, d = m / R, la = lat * Math.PI / 180, lo = lon * Math.PI / 180, out = [];
      for (var i = 0; i <= 64; i++) {
        var b = 2 * Math.PI * i / 64;
        var la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
        var lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
        out.push([lo2 * 180 / Math.PI, la2 * 180 / Math.PI]);
      }
      return out;
    }
    function clearOverlays() { overlays.forEach(function (m) { m.remove(); }); overlays = []; }
    function fitTo(hs) {
      if (!hs.length) return;
      whenReady(function () {
        var b = new maplibregl.LngLatBounds();
        hs.forEach(function (h) { b.extend([h.e.lon, h.e.lat]); });
        map.fitBounds(b, { padding: pad(), maxZoom: 13 });
      });
    }
    // `where`: 'postcode' puts a pin on the postcode searched for; otherwise `here` is the visitor, shown by the blue
    // dot (YOU below), never by a pin.
    function showNear(here, n, where) {
      whenReady(function () {
        clearOverlays(); unselect();
        if (where === 'postcode') marker([here.lon, here.lat], PLACE_PIN, 'bottom');
        var b = new maplibregl.LngLatBounds([here.lon, here.lat], [here.lon, here.lat]);
        n.top.forEach(function (x, i) { marker([x.e.lon, x.e.lat], '<div class="pin-num">' + (i + 1) + '</div>'); b.extend([x.e.lon, x.e.lat]); });
        if (n.nearestLive) marker([n.nearestLive.e.lon, n.nearestLive.e.lat], '<div class="pin-num">★</div>');
        map.fitBounds(b, { padding: { top: 70, bottom: 70, left: 50, right: 150 }, maxZoom: 14 });   // right: room for live names, drawn to the right of their pins
      });
    }
    // ---- Expand map: the same map, full screen (2026-11-25) ------------------------------------------
    // On the page, one finger and the wheel scroll past the map (cooperativeGestures above). Expand map
    // fixes the SAME map over the whole screen and hands one finger back to the map. Close map, the
    // phone's Back or Esc returns, and because it is the same map it is still on the place and zoom the
    // user left it at (a resize keeps the centre and zoom; nothing re-fits it). A selected crossing stays
    // selected, and the map shifts only if its pin would fall outside the smaller page map. The page
    // does not scroll while the map is full screen, and comes back where it was.
    var full = false, savedY = 0;
    var wrap = document.querySelector('.hp-mapwrap'), expandBtn = $('mapExpand');
    if (history.state && history.state.hpMapFull) history.replaceState(null, '');   // a reload while full
    function setFull(on) {
      if (on === full) return;
      full = on;
      if (on) savedY = window.scrollY;
      wrap.classList.toggle('is-full', on);
      document.documentElement.classList.toggle('hp-map-full', on);
      expandBtn.innerHTML = on ? ICON.close + 'Close map' : ICON.expand + 'Expand map';
      if (map) {
        if (on) map.cooperativeGestures.disable(); else map.cooperativeGestures.enable();
        map.resize();
        if (!on && sel) keepInView([sel.lon, sel.lat]);
      }
      if (!on) window.scrollTo(0, savedY);
    }
    // Pan only as far as needed to bring a point back into view, clear of the place card.
    function keepInView(ll) {
      var p = map.project(ll), c = map.getCanvas(), m = 40;
      var bottom = c.clientHeight - m - (placeCard.hidden ? 0 : placeCard.offsetHeight);
      if (p.x < m || p.y < m || p.x > c.clientWidth - m || p.y > bottom) map.panTo(ll);
    }
    if (expandBtn) {
      expandBtn.addEventListener('click', function () {
        if (!full) { TRACK('map-expand: homepage'); history.pushState({ hpMapFull: true }, ''); setFull(true); }
        else if (history.state && history.state.hpMapFull) history.back();   // popstate closes it
        else setFull(false);
      });
      window.addEventListener('popstate', function () { if (full) setFull(false); });
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && full) expandBtn.click(); });
    }

    // Start: the directory and the library in parallel; the map draws once both are here.
    Promise.all([ready, loadLib()]).then(function (res) { build(res[0]); }, fail);
    // Already allowed location (never prompts): start zoomed to the visitor.
    F.quietLocation().then(function (here) {
      if (here && !arrived && !arrivedN) whenReady(function () { map.jumpTo({ center: [here.lon, here.lat], zoom: 11 }); });
      if (here) YOU.show(here);
    });
    return { fitTo: fitTo, showNear: showNear, unselect: unselect, setDot: setDot, setYou: setYou, wrap: wrap };
  })();

  // ---- when the map is worth keeping up to date ----------------------------------------------------
  // Only while it is on screen and the tab is in front: most visitors scroll past it to the list, and a phone in a
  // pocket should not be woken. SEEN.on(fn) calls fn(true/false) when that changes.
  var SEEN = (function () {
    var onScreen = true, fns = [], last = null;
    function now() { return onScreen && document.visibilityState !== 'hidden'; }
    function tell() { var v = now(); if (v === last) return; last = v; fns.forEach(function (fn) { fn(v); }); }
    if (window.IntersectionObserver && MAP.wrap) {
      onScreen = false;
      new IntersectionObserver(function (es) { onScreen = es[es.length - 1].isIntersecting; tell(); }).observe(MAP.wrap);
    }
    else setTimeout(tell, 0);
    document.addEventListener('visibilitychange', tell);
    return { now: now, on: function (fn) { fns.push(fn); if (last !== null) fn(last); } };
  })();

  // ---- you are here (Rich, 4 Dec 2026) ------------------------------------------------------------
  // The phones' own blue dot, only once the browser allows location: already allowed when the page opened (asked
  // quietly, never a prompt), or allowed for Show nearby crossings. Never shown otherwise, and a postcode is a pin.
  // It follows the visitor while the map is on screen, with the coarse position (no GPS: kinder to the battery; the
  // pale circle shows how good it is), and stops when they look away or take the permission back.
  var YOU = (function () {
    var watch = null, shown = false;
    function show(here) {
      shown = true;
      MAP.setYou(here);
      if (SEEN.now()) start();
    }
    function start() {
      if (!shown || watch !== null || !navigator.geolocation) return;
      watch = navigator.geolocation.watchPosition(function (p) {
        MAP.setYou({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy });
      }, function (err) {
        if (err && err.code === 1) { stop(); shown = false; MAP.setYou(null); }   // permission taken back
      }, { enableHighAccuracy: false, maximumAge: 30000, timeout: 60000 });
    }
    function stop() { if (watch !== null) navigator.geolocation.clearWatch(watch); watch = null; }
    SEEN.on(function (v) { if (v) start(); else stop(); });
    return { show: show };
  })();

  // ---- live dots: each live crossing red while closed, green while open (Rich, 4 Dec 2026) ----------
  // The server (backend src/map-push.js) streams every live crossing's next closures exactly as its crossing page is
  // sent them, and the crossing page's own rule decides (predict.js derive, after stream.js and slideMinimums), so the
  // map and the crossing page cannot disagree. A dot flips itself at the second a closure starts or ends, on ONE timer
  // for the next such moment; messages are only corrections. Nothing is connected while the map is off screen or the
  // tab is hidden (30 s grace, for a quick scroll). No message for 90 s (the crossing page stops trusting a held
  // closure then) means no live data: a hollow dot, never a stale green.
  var DOTS = (function () {
    var API = 'https://api.railcrossing.uk', STALE_MS = 90000, GRACE_MS = 30000, POLL_MS = 20000, LEGEND_WAIT_MS = 5000;
    var live = [], states = {}, drawn = {}, lastMsgAt = 0, startedAt = 0, es = null, pollTimer = null, flipTimer = null, idleTimer = null;
    var lgNone = $('lgNone');
    if (!window.PREDICT || !window.STREAM) return;
    ready.then(function (list) { live = list.filter(function (e) { return e.id; }); evaluate(); }, function () {});

    function evaluate() {
      clearTimeout(flipTimer); flipTimer = null;
      var now = Date.now(), fresh = lastMsgAt && now - lastMsgAt <= STALE_MS, next = Infinity, none = 0;
      live.forEach(function (e) {
        var st = states[e.id], s = 'none';
        if (fresh && st && st.ready) {
          var periods = PREDICT.buildClosures(STREAM.data(st).upcomingClosures, {});
          // "At least" times move on with the clock (Yapton's berth-first engine; predict.js gains this with it).
          if (PREDICT.slideMinimums) periods = PREDICT.slideMinimums(periods, now - st.at);
          s = PREDICT.derive(periods, new Date(now), now - lastMsgAt).status === 'CLOSED' ? 'closed' : 'open';
          // The next moment the rule could answer differently: a start, or just past an end (derive: t <= end is on).
          periods.forEach(function (p) {
            if (p.start && p.start.getTime() > now) next = Math.min(next, p.start.getTime());
            if (p.end && p.end.getTime() >= now) next = Math.min(next, p.end.getTime() + 1);
          });
        }
        if (s === 'none') none++;
        if (drawn[e.n] !== s) { drawn[e.n] = s; MAP.setDot(e.n, s); }
      });
      // "No live data" in the legend only when it is so, not for the moment before the first message arrives.
      if (lgNone) lgNone.hidden = !(none && (lastMsgAt || (startedAt && now - startedAt >= LEGEND_WAIT_MS)));
      if (!SEEN.now()) return;
      var wake = Math.min(next, lastMsgAt ? lastMsgAt + STALE_MS + 1 : Infinity, lastMsgAt || !startedAt ? Infinity : startedAt + LEGEND_WAIT_MS);
      if (isFinite(wake)) flipTimer = setTimeout(evaluate, Math.max(50, wake - now));
    }

    function take(type, msg) {
      var now = Date.now(), x = (msg && msg.x) || {};
      if (type === 'snapshot') states = {};
      if (type !== 'hb') Object.keys(x).forEach(function (id) {
        var st = states[id] || (states[id] = STREAM.create());
        STREAM.apply(st, type, x[id], now);
      });
      lastMsgAt = now;
      evaluate();
    }

    function connect() {
      clearTimeout(idleTimer); idleTimer = null;
      if (es || pollTimer) return;
      startedAt = Date.now();
      if (typeof EventSource === 'undefined') { poll(); return; }
      es = new EventSource(API + '/map/stream');
      ['snapshot', 'change', 'hb'].forEach(function (type) {
        es.addEventListener(type, function (e) { var m; try { m = JSON.parse(e.data); } catch (x) { return; } take(type, m); });
      });
      // A dropped line reconnects by itself (the server asks for 5 s). A refused one (too many maps) or none at all
      // is closed for good: ask every 20 s instead.
      es.onerror = function () { if (es && es.readyState === 2) { es.close(); es = null; poll(); } };
      evaluate();
    }
    function poll() {
      if (!pollTimer) pollTimer = setInterval(poll, POLL_MS);
      fetch(API + '/map').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (m) { take('snapshot', m); }, function () { evaluate(); });
    }
    function disconnect() {
      if (es) { es.close(); es = null; }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      clearTimeout(flipTimer); flipTimer = null;
    }
    SEEN.on(function (v) {
      if (v) { connect(); evaluate(); }
      else if (!idleTimer) idleTimer = setTimeout(function () { idleTimer = null; if (!SEEN.now()) disconnect(); }, GRACE_MS);
    });
    return { evaluate: evaluate };
  })();

  // iPhones show a pressed control's :active colour only on a page that listens for touches, so this does, and no more.
  document.addEventListener('touchstart', function () {}, { passive: true });

  // ---- Add as app (the homepage's own copy of the crossing page's logic in shared/crossing.js) ---
  var installPrompt = null;
  var isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  var isAndroid = /Android/.test(navigator.userAgent);
  function standalone() {
    try { return (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true; }
    catch (e) { return false; }
  }
  var appBtns = document.querySelectorAll('.js-add-app');
  function showApp(on) { Array.prototype.forEach.call(appBtns, function (b) { b.classList.toggle('hidden', !on); }); }
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installPrompt = e; });
  window.addEventListener('appinstalled', function () { installPrompt = null; showApp(false); });
  showApp(!standalone());
  Array.prototype.forEach.call(appBtns, function (b) {
    b.addEventListener('click', function () {
      TRACK('add-app: homepage ' + (b.classList.contains('hp-app-inline') ? 'text button' : 'map button'));
      if (installPrompt) {
        var p = installPrompt; installPrompt = null; p.prompt();
        TRACK('add-app-shown: install prompt');
        if (p.userChoice) p.userChoice.then(function (c) { TRACK('add-app-choice: ' + c.outcome); }, function () {});
        return;
      }
      TRACK('add-app-shown: ' + (isIOS ? 'iphone steps' : isAndroid ? 'android steps' : 'other steps'));
      var t, body;
      if (isIOS) {
        t = 'Add to your home screen — iPhone';
        body = '<ol><li>Open this page in <strong>Safari</strong>.</li><li>Tap the <strong>Share</strong> button (on newer iPhones, tap <strong>···</strong> first, then Share).</li><li>Tap <strong>Add to Home Screen</strong> (you may need to tap <strong>More</strong> first).</li><li>Tap <strong>Add</strong>.</li></ol>';
      } else if (isAndroid) {
        t = 'Add to your home screen — Android';
        body = '<ol><li>Open this page in <strong>Chrome</strong>.</li><li>Tap the <strong>three-dot menu</strong> at the top right.</li><li>Tap <strong>Add to Home screen</strong> or <strong>Install app</strong>.</li><li>Tap <strong>Add</strong>.</li></ol>';
      } else {
        t = 'Add to your home screen';
        body = '<p>Open railcrossing.uk on your phone, then use your browser’s menu: <strong>Add to Home Screen</strong> (iPhone: Share → Add to Home Screen).</p>';
      }
      $('appModalTitle').textContent = t; $('appModalBody').innerHTML = body;
      appModalFrom = b; $('appModal').hidden = false; $('appModalBox').focus();
    });
  });
  var appModalFrom = null;   // the button that opened it: closing puts the keyboard back there
  function closeAppModal() { $('appModal').hidden = true; if (appModalFrom) appModalFrom.focus(); appModalFrom = null; }
  $('appModalClose').addEventListener('click', closeAppModal);
  $('appModal').addEventListener('click', function (e) { if (e.target === $('appModal')) closeAppModal(); });
  $('appModal').addEventListener('keydown', function (e) { if (e.key === 'Escape') closeAppModal(); });
})();
