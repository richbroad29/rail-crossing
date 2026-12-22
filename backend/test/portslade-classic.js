'use strict';
// Portslade as it was served until its switch to berth-first (definition of 8d3c710, 22 Dec 2026), a new copy at each
// call: the classic engine, berth-first as its logged shadow, triggers per train class (0008 + 55 s, 0006 + 100 s, ...).
// The tests of the classic engine and of the berth-first rules that crossing's real cases were found on read it, so they keep
// testing the same thing when the live definition's settings change. What ships is tested in portslade-berth-first.test.js.
const fs = require('fs'), path = require('path');
module.exports = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'portslade-classic.json'), 'utf8'));
