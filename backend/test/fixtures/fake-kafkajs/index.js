'use strict';
// A stand-in for kafkajs (test/darwin-logger.test.js): each consumer delivers the messages of FAKE_KAFKA_FILE (one
// envelope per line) through eachMessage. The first consumer stops after FAKE_KAFKA_FIRST messages and then stays
// silent (the logger should reconnect); the next delivers the rest. Counts consumers made in FAKE_KAFKA_LOG.
const fs = require('fs');
const all = fs.readFileSync(process.env.FAKE_KAFKA_FILE, 'utf8').trim().split('\n');
let made = 0, next = 0;
class Consumer {
  constructor() { this.events = { CRASH: 'consumer.crash' }; this.n = ++made; fs.appendFileSync(process.env.FAKE_KAFKA_LOG, `consumer ${this.n}\n`); }
  on() {}
  async connect() {}
  async subscribe() {}
  async run({ eachMessage }) {
    const stopAt = this.n === 1 ? Number(process.env.FAKE_KAFKA_FIRST) : all.length;
    const tick = async () => {
      if (this.gone || next >= stopAt) return;
      const value = Buffer.from(all[next]); await eachMessage({ message: { value, offset: String(next) } }); next++;
      setTimeout(tick, 5);
    };
    setTimeout(tick, 5);
  }
  pause() {} resume() {}
  async disconnect() { this.gone = true; }
}
class Kafka { consumer() { return new Consumer(); } }
module.exports = { Kafka, logLevel: { WARN: 4 } };
