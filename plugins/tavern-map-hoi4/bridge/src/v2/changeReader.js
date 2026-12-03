'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { workerReply } = require('./workerReply');

class ChangeReader {
  constructor(config) {
    const { token, ...workerConfig } = config;
    this.config = workerConfig;
    this.queue = Promise.resolve();
    this.worker = null;
    this.closed = false;
  }

  read(params, semanticRevision) {
    const run = this.queue.then(() => {
      if (this.closed) return { error: 'not_ready', reason: 'change_reader_closed' };
      if (!this.worker) {
        const worker = new Worker(path.join(__dirname, 'changeReaderWorker.js'), {
          workerData: this.config,
          env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'HOI4_BRIDGE_TOKEN')),
        });
        this.worker = worker;
        worker.unref();
        worker.on('error', () => {});
        worker.once('exit', () => { if (this.worker === worker) this.worker = null; });
      }
      return workerReply(this.worker, { params, semanticRevision });
    });
    this.queue = run.catch(() => {});
    return run;
  }

  stop() {
    this.closed = true;
    this.worker?.terminate();
  }
}

module.exports = { ChangeReader };
