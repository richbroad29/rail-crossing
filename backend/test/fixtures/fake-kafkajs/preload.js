'use strict';
// node -r test/fixtures/fake-kafkajs/preload.js src/darwin-logger.js ...: require('kafkajs') gets the stand-in.
const Module = require('module'), path = require('path');
const orig = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'kafkajs') return path.join(__dirname, 'index.js');
  return orig.call(this, request, ...rest);
};
