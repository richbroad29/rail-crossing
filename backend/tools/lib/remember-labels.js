'use strict';
// The page's code (shared/predict.js) writes a clock label for every closure every second it is asked ("12:41"), and asking the
// computer for one is slow: 42% of the time spent scoring a day. A replay or a scorer asks for the same few thousand labels
// hundreds of thousands of times. Each is asked for once here and remembered: the same answer. For tools only, never the page.
module.exports = function rememberLabels() {
  const ask = Date.prototype.toLocaleTimeString; if (ask.remembers) return;
  const kept = new Map();
  const quick = function (locale, o) {
    const ms = this.getTime(), k = `${o && !o.second && o.minute ? 'm' + Math.floor(ms / 6e4) : 's' + Math.floor(ms / 1e3)}|${locale}|${o ? Object.entries(o).join() : ''}`;
    let v = kept.get(k); if (v === undefined) { if (kept.size > 2e5) kept.clear(); kept.set(k, v = ask.call(this, locale, o)); }
    return v; };
  quick.remembers = true; Date.prototype.toLocaleTimeString = quick;
};
