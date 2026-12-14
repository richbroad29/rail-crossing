'use strict';
// The names the pages show for where a timetable train starts and ends (Rich, 14 Dec 2026: "agreed" to proper names).
// Before, every timetable-only train read in CORPUS's capitals ("SOUTHAMPTON CENTRAL", "VICTORIA", "CENTRAL" for a
// London Bridge entry, "LITTLEHAMPTON OUTSDE SHED TPS"), while the same station on the board read "Southampton
// Central": at Yapton, which has no board, every train read that way. A place's name, first match wins:
//   1. Rich's approved name for that TIPLOC (config/place-names.json `names`)
//   2. a station: its own 3-letter code in the station list -> the station's name (config/station-names.json, from
//      the site's list, National Rail's spellings)
//   3. a station's other entry (a platform side, "VICTORIA (C)", "CENTRAL"): another TIPLOC at the SAME signalling
//      location (STANOX) and the same location family (the first 4 digits of the NLC) is a listed station, AND this
//      entry's description is only that station's own words or a side of it -> the station's name. Sidings, depots,
//      loops and signals often share a station's location (14 Dec: "CARRIAGE SIDINGS" at Hoylake, "WITTERSHAM ROAD"
//      at Headcorn), so the description test keeps them under their own names (step 4).
//   4. anything else (depots, sidings, yards, quarries): CORPUS's description tidied: bracketed markers and the
//      timing-point marker dropped, known abbreviations written out (config/place-names.json `words`), ordinary
//      capitals ("Merehead Quarry", "Crawley Freight Yard"); an abbreviation with full stops nobody has written out
//      yet stays in capitals ("Horsham Up T.C."), so it is visible in the list for Rich rather than guessed.
// The CORPUS fallback to the 3-letter code when there is no description is kept (step 4 gets an empty name).

const SMALL = new Set(['and', 'of', 'the', 'on', 'upon', 'by', 'in', 'at', 'for', 'to']);
const SIDE_WORDS = new Set(['CENTRAL', 'EASTERN', 'WESTERN', 'NORTHERN', 'SOUTHERN', 'EAST', 'WEST', 'NORTH', 'SOUTH']);
// A description's words, markers dropped: "VICTORIA (C) (TPS INDIC. ONLY)" -> ['VICTORIA'].
const words = raw => (raw ? String(raw).replace(/\s*\([^)]*\)/g, ' ').toUpperCase().split(/\s+/).filter(Boolean) : []);

// "VICTORIA (C) (TPS INDIC. ONLY)" -> "VICTORIA"; the marker words in `drop` removed.
function stripMarkers(raw, drop = []) {
  if (!raw) return '';
  let s = String(raw).replace(/\s*\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (drop.length) s = s.split(' ').filter(w => !drop.includes(w)).join(' ');
  return s;
}

// One word in ordinary capitals: written out if `words` knows it; an abbreviation with full stops stays as it is.
function tidyWord(w, i, words) {
  if (Object.prototype.hasOwnProperty.call(words, w)) return words[w];
  if (/\./.test(w)) return w;
  if (/^[^A-Za-z]*$/.test(w)) return w;                       // "&", numbers
  const lower = w.toLowerCase();
  if (i > 0 && SMALL.has(lower)) return lower;
  // each part of a hyphenated word capitalised, small words inside it kept lower ("Stratford-upon-Avon"); never after
  // an apostrophe ("King's")
  return lower.split('-').map((p, j) => (j > 0 && SMALL.has(p) ? p : p.charAt(0).toUpperCase() + p.slice(1))).join('-');
}
function tidyName(raw, { words = {}, drop = [] } = {}) {
  const s = stripMarkers(raw, drop);
  return s ? s.split(' ').map((w, i) => tidyWord(w, i, words)).join(' ') : '';
}

// The whole TIPLOC -> name map from CORPUS's rows. `stations` = { CRS: name }; `cfg` = { names, words, drop }.
// Returns { map: Map, how: Map (TIPLOC -> 'approved' | 'station' | 'same-location' | 'tidied'), skipped }.
function buildPlaceNames(rows, stations = {}, cfg = {}) {
  const names = cfg.names || {}, opts = { words: cfg.words || {}, drop: cfg.drop || [] };
  const trim = v => (v == null ? '' : String(v).trim());
  // NLCs are six digits; CORPUS gives them as numbers, so leading zeros are lost (Fenton Manor: 700 = 000700)
  const nlcOf = r => { const v = trim(r.NLC); return /^\d+$/.test(v) ? v.padStart(6, '0') : v; };
  // listed stations by signalling location + location family, with the words of the station's own description
  const byLoc = new Map();
  for (const r of rows) {
    const crs = trim(r['3ALPHA']), stanox = trim(r.STANOX), nlc = nlcOf(r);
    if (crs && stations[crs] && stanox && nlc.length >= 4) {
      const k = `${stanox}|${nlc.slice(0, 4)}`;
      if (!byLoc.has(k)) byLoc.set(k, { name: stations[crs], words: new Set(words(r.NLCDESC)) });
    }
  }
  // Another entry of that station, not a siding, depot, loop or signal sharing its location: its description is the
  // station's own words ("VICTORIA (C)" of "VICTORIA LONDON") or only a side of it ("CENTRAL", "EASTERN", "SOUTH WEST").
  const sameStation = (r, st) => { const w = words(r.NLCDESC);
    return w.length > 0 && (w.every(x => st.words.has(x)) || w.every(x => SIDE_WORDS.has(x))); };
  const map = new Map(), how = new Map();
  let skipped = 0;
  for (const r of rows) {
    const tip = trim(r.TIPLOC);
    if (!tip) { skipped++; continue; }
    const crs = trim(r['3ALPHA']), stanox = trim(r.STANOX), nlc = nlcOf(r);
    let name = '', kind = '';
    if (names[tip]) { name = names[tip]; kind = 'approved'; }
    else if (crs && stations[crs]) { name = stations[crs]; kind = 'station'; }
    else if (stanox && nlc.length >= 4 && byLoc.has(`${stanox}|${nlc.slice(0, 4)}`) && sameStation(r, byLoc.get(`${stanox}|${nlc.slice(0, 4)}`))) {
      name = byLoc.get(`${stanox}|${nlc.slice(0, 4)}`).name; kind = 'same-location';
    }
    else { name = tidyName(r.NLCDESC, opts) || crs; kind = 'tidied'; }
    if (!name) { skipped++; continue; }
    map.set(tip, name); how.set(tip, kind);
  }
  return { map, how, skipped };
}

module.exports = { buildPlaceNames, tidyName, stripMarkers };
