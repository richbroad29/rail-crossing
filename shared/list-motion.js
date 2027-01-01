/* The closures list: what moves when it changes, and what does not (Rich, 1 Jan 2027).
 *
 *   Words and figures (a clock time, the pill, "Closed for", a countdown) are written in place and never move: they change
 *   hundreds of times an hour, and people are reading them.
 *   Rows move when the trains that share a row change, or the order or height of the rows does: a merge, a split, a swap, a
 *   closure ending. Every train slides from where it was to where it is, and the page below the list goes with it.
 *
 * It all moves as one sheet: everything is a `transform` with the same length, the same curve and the same start time, the
 * page below included. Nothing animates a height: browsers work heights out apart from transforms, and the two drift.
 *
 * LIST_MOTION.draw(list, html, moves, also)
 *   html   closure-card.js's rows. A row carries data-at (its time, in minutes); a train line data-t (headcode, when known)
 *          and data-r (route). Anything else (the placeholder rows, "No upcoming closures") is put in place at once.
 *   moves  false = put in place at once: a page out of sight, an answer to a tap.
 *   also   what changes with the rows further down (the Show more button), called once the new rows are in.
 *
 * Checked in a real browser by .claude/skills/crossing-audit/scripts/list-motion-test.js
 */
(function (root) {
  'use strict';
  var SAME_TRAIN_MINS = 10;      // a timetable row and a train on the signalling are one train: same route, this close in time
  var PARTS = ['cr-when', 'cr-pill', 'cr-under', 'cr-warn'];
  // Slow on purpose: three rows and the page below them, a few times an hour. (Here so the test can shorten it.)
  var M = root.LIST_MOTION = { draw: draw, MS: 1250 };
  var nextKey = 0;

  function each(l, f) { Array.prototype.slice.call(l).forEach(f); }
  function kids(el, c) { return Array.prototype.slice.call(el.getElementsByClassName(c)); }
  function topOf(el) { return el.getBoundingClientRect().top; }
  function drawn(el) { return el.getClientRects().length > 0; }
  function curve(name, other) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || other; }   // theme.css
  function realRows(list) { return Array.prototype.filter.call(list.children, function (r) { return r.hasAttribute('data-at'); }); }

  // ---- which train is which ----
  // A row's train lines; a row with no train (the barrier down for none we know of) stands for itself.
  function linesOf(row) {
    var l = kids(row, 'cr-train'), at = +row.getAttribute('data-at');
    if (!l.length) return [{ el: row, id: '-', r: '', at: at }];
    return l.map(function (e) { return { el: e, id: e.getAttribute('data-t'), r: e.getAttribute('data-r'), at: at }; });
  }
  function allLines(rows) { return rows.reduce(function (a, r) { return a.concat(linesOf(r)); }, []); }
  // Each new line takes the key of the old line that is the same train: by headcode, or, where one of them is from the
  // timetable and has none, by route and nearest time. Each old line once: a headcode can run twice in a day.
  function nameTrains(was, now) {
    var A = allLines(was), B = allLines(now), pairs = [];
    B.forEach(function (b) {
      A.forEach(function (a) {
        var d = Math.abs(a.at - b.at), byId = a.id && b.id;
        if (byId ? a.id === b.id : a.r === b.r && d <= SAME_TRAIN_MINS) pairs.push({ a: a, b: b, d: byId ? d : d + 1e6 });
      });
    });
    pairs.sort(function (x, y) { return x.d - y.d; }).forEach(function (p) {
      if (p.a.used || p.b.el._key) return;
      p.a.used = true; p.b.el._key = p.a.el._key;
    });
    B.forEach(function (b) { if (!b.el._key) b.el._key = 't' + (++nextKey); });
  }
  function keysOf(row) { return linesOf(row).map(function (l) { return l.el._key; }); }

  // ---- same rows, same trains, same order: write the new words where they are ----
  function copyAttr(a, b, names) { names.forEach(function (n) { var v = b.getAttribute(n) || ''; if ((a.getAttribute(n) || '') !== v) a.setAttribute(n, v); }); }
  function rewrite(was, now) {
    was.forEach(function (o, i) {
      var n = now[i], cls = n.className + (o.classList.contains('cr-over') ? ' cr-over' : '');   // a swap may be under way
      if (o.className !== cls) o.className = cls;
      copyAttr(o, n, ['data-at']);
      PARTS.forEach(function (c) {
        var a = kids(o, c)[0], b = kids(n, c)[0];
        if (a && b) { if (a.className !== b.className) a.className = b.className; if (a.textContent !== b.textContent) a.textContent = b.textContent; }
        else if (a) a.remove();
        else if (b) o.insertBefore(b, c === 'cr-pill' ? kids(o, 'cr-under')[0] : null);
      });
      var at = kids(o, 'cr-train');
      kids(n, 'cr-train').forEach(function (b, j) {
        if (at[j].textContent !== b.textContent) at[j].textContent = b.textContent;
        copyAttr(at[j], b, ['data-t', 'data-r']);
      });
    });
  }

  // ---- where things are ----
  function look(rows) {
    return rows.map(function (r, i) {
      var b = r.getBoundingClientRect(), o = { el: r, i: i, top: b.top, h: b.height, k: keysOf(r), part: {}, line: {} };
      PARTS.forEach(function (c) { var e = kids(r, c)[0]; if (e) o.part[c] = { el: e, top: topOf(e) }; });
      kids(r, 'cr-train').forEach(function (e) { o.line[e._key] = { el: e, top: topOf(e) }; });
      return o;
    });
  }
  // Everything on the page under the list: what follows it, and what follows each box it is in.
  function below(list) {
    var out = [];
    for (var e = list; e && e !== document.body; e = e.parentElement) {
      for (var s = e.nextElementSibling; s; s = s.nextElementSibling) {
        if (drawn(s) && getComputedStyle(s).position !== 'fixed') out.push(s);
      }
    }
    return out;
  }

  // Drop any movement under way: everything is then where it belongs.
  function settle(list) {
    if (!list._run) return;
    list._run.forEach(function (a) { a.onfinish = null; a.cancel(); });
    list._run = null;
    each(list.querySelectorAll('[data-extra]'), function (e) { e.remove(); });
    kids(list, 'cr-over').forEach(function (e) { e.classList.remove('cr-over'); });
    list.classList.remove('cr-moving');
    document.documentElement.style.overflowAnchor = '';
  }

  function draw(list, html, moves, also) {
    also = also || function () {};
    if (list._html === html) { if (!moves) settle(list); also(); return; }
    list._html = html;
    var tmp = document.createElement('div');
    tmp.innerHTML = html;
    var was = realRows(list), now = realRows(tmp);
    var rowsOnly = was.length > 0 && now.length > 0 && now.length === tmp.children.length;
    nameTrains(was, now);
    var same = rowsOnly && was.length === now.length && was.every(function (r, i) { return keysOf(r).join() === keysOf(now[i]).join(); });
    function putIn() { if (same) rewrite(was, now); else { list.textContent = ''; each(tmp.children, function (r) { list.appendChild(r); }); } also(); }

    var box = list.getBoundingClientRect();
    if (!moves || !rowsOnly || box.bottom <= 0 || box.top >= root.innerHeight) { settle(list); putIn(); return; }   // nor where nobody can see it

    // Where everything is now, on the screen, any movement under way included.
    var old = look(was), under = below(list), underAt = under.map(topOf), busy = !!list._run;
    var edgeEl = kids(list, 'cr-edge')[0], edge0 = edgeEl ? topOf(edgeEl) + 1 : box.bottom;      // the list's bottom line, as seen
    if (same) {
      putIn();
      var still = was.every(function (r, i) { return Math.abs(r.getBoundingClientRect().height - old[i].h) < .5; })
        && under.every(function (e, i) { return drawn(e) && Math.abs(topOf(e) - underAt[i]) < .5; });
      if (still) return;                           // only words: nothing moves, and a movement under way carries on
      settle(list);
    } else { settle(list); putIn(); }
    document.documentElement.style.overflowAnchor = 'none';
    list._run = [];
    var box1 = list.getBoundingClientRect(), rows = look(realRows(list));

    // Which old row each new one is: the one its first train was in, each old row once.
    var lineAt = {}, kept = {}, claimed = {};
    old.forEach(function (o) { for (var t in o.line) lineAt[t] = o.line[t].top; });
    rows.forEach(function (r) {
      r.from = null;
      r.k.some(function (t) { r.from = old.filter(function (o) { return !claimed[o.i] && o.k.indexOf(t) >= 0; })[0] || null; return r.from; });
      if (r.from) claimed[r.from.i] = r;
      r.joins = !r.from && r.k.some(function (t) { return t in lineAt; });
      r.k.forEach(function (t) { kept[t] = true; });
    });

    var run = list._run, ease = busy ? curve('--rc-ease-out', 'ease-out') : curve('--rc-ease-move', 'ease-in-out');   // a second change mid-way: no second run-up
    function play(el, frames, from, to, easing) {
      run.push(el.animate(frames, { duration: M.MS * (to - from), delay: M.MS * from, easing: easing || 'ease', fill: 'both' }));
    }
    function slide(el, d, always) { if (always || Math.abs(d) > .5) play(el, [{ transform: 'translateY(' + d + 'px)' }, { transform: 'translateY(0)' }], 0, 1, ease); }
    function appear(el, from) { play(el, [{ opacity: 0 }, { opacity: 1 }], from || .5, 1); }
    function extra(el, top) {                      // something on its way out, or the bottom line: laid over the list, out of its flow
      el.setAttribute('data-extra', ''); el.removeAttribute('data-at'); el.setAttribute('aria-hidden', 'true');
      el.style.cssText += ';position:absolute;left:0;right:0;pointer-events:none;top:' + top + 'px';
      return el;
    }

    if (root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches) {   // what is new fades in, nothing slides
      rows.forEach(function (r) { if (!r.from && !r.joins) play(r.el, [{ opacity: 0 }, { opacity: 1 }], 0, .16); });
    } else {
      var reach = 120, over = [], leaving = [];
      rows.forEach(function (r, n) {
        var prev = null, dy;
        for (var i = n - 1; i >= 0 && !prev; i--) if (rows[i].from) prev = rows[i];
        if (r.from) dy = r.from.top - r.top;
        else if (r.joins) dy = 0;
        else {
          // New to the list. At the bottom it comes up with the row above it, from under the page below; anywhere else it
          // appears once there is room.
          dy = prev ? prev.from.top - prev.top : 0;
          if (r.top + dy >= edge0 - 1 && !rows.slice(n + 1).some(function (x) { return x.from; })) {
            slide(r.el, dy);
            reach = Math.max(reach, r.top + dy + r.h - edge0);
          } else appear(r.el);
          return;
        }
        slide(r.el, dy);
        var regrouped = r.from && r.from.k.join() !== r.k.join();
        // A row that splits off: its dividing line would cross its own train on the way down, so the line comes last.
        if (!r.from) play(r.el, [{ borderTopColor: 'transparent' }, {}], .5, 1);
        // Overtaking: the row going up passes over the one going down, on the page's own ground, so their words never mix.
        if (r.from && rows.some(function (q, m) { return m > n && q.from && q.from.i < r.from.i; })) over.push(r.el);
        PARTS.forEach(function (c) {
          var p = r.part[c], q = r.from && r.from.part[c];
          if (!p) return;
          // The line under a row that gained or lost a train would run into that train, and its words have changed: the old
          // one fades where it stood, the new one in its place.
          if (q && !(regrouped && c === 'cr-under')) { slide(p.el, q.top - p.top - dy); return; }
          appear(p.el, c === 'cr-under' ? .65 : 0);   // once the train coming past it is through
          if (q) leaving.push(q);
        });
        for (var t in r.line) { if (t in lineAt) slide(r.line[t].el, lineAt[t] - r.line[t].top - dy); else appear(r.line[t].el); }
      });

      // Rows with no place in the new list. One pushed off the bottom goes under the page below; the closure that has ended
      // goes up with the rest as it fades; the remains of a merged row (its train has moved on) fade where they stood.
      old.forEach(function (o) {
        if (claimed[o.i]) return;
        var movedOn = o.k.some(function (t) { return kept[t]; }), prev = null, next = null, d = 0, i;
        for (i = o.i - 1; i >= 0 && !prev; i--) prev = claimed[i] || null;
        for (i = o.i + 1; i < old.length && !next; i++) next = claimed[i] || null;
        var g = extra(o.el, o.top - box1.top);
        kids(g, 'cr-train').forEach(function (e) { if (kept[e._key]) e.style.visibility = 'hidden'; });
        list.insertBefore(g, list.firstChild);     // first, so the last real row keeps its closing line
        var falls = !movedOn && prev && !next && o.top + (prev.top - prev.from.top) >= box1.bottom - 1;
        if (falls) { d = prev.top - prev.from.top; reach = Math.max(reach, o.h); }
        else if (!movedOn && next && !prev) d = next.top - next.from.top;
        if (d) play(g, [{ transform: 'translateY(0)' }, { transform: 'translateY(' + d + 'px)' }], 0, 1, ease);
        if (!falls) play(g, [{ opacity: 1 }, { opacity: 0 }], 0, .4);
      });
      leaving.forEach(function (q) {
        var g = extra(q.el.cloneNode(true), q.top - box1.top);
        list.insertBefore(g, list.firstChild);
        play(g, [{ opacity: 1 }, { opacity: 0 }], 0, .4);
      });
      over.forEach(function (e) { e.classList.add('cr-over'); });

      // The page below, by the same amount at the same moment. With it goes the list's bottom line, on a strip of the page's
      // own ground: whatever has still to come up past that edge, or has gone down past it, is out of sight there, in the
      // gaps between the boxes too.
      var edge = extra(document.createElement('i'), box1.height - 1);
      edge.className = 'cr-edge';
      edge.style.height = Math.ceil(reach) + 'px';
      list.appendChild(edge);
      list.classList.add('cr-moving');
      slide(edge, edge0 - box1.bottom, true);
      below(list).forEach(function (e) {           // all of them, so each is drawn over the strip
        var i = under.indexOf(e);
        if (i < 0) appear(e); else slide(e, underAt[i] - topOf(e), true);
      });
    }
    if (!run.length) { settle(list); return; }
    var t0 = document.timeline && document.timeline.currentTime, last = run[0], end = 0;
    run.forEach(function (a) {
      if (t0 != null) a.startTime = t0;            // one clock
      var e = a.effect.getComputedTiming().endTime;
      if (e > end) { end = e; last = a; }
    });
    last.onfinish = function () { if (list._run === run) settle(list); };
  }
})(window);
