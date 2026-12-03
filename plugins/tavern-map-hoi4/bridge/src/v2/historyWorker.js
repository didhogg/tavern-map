'use strict';

// Works out the changes between two archived text saves of a stream (history.js):
// used for revisions whose value versions were deleted by the history retention.
// job: { oldFile, newFile, streamId, provinceToState: [[province, state]…] }

const { parentPort } = require('worker_threads');
const fs = require('fs');
const { unpack } = require('./contentStore');
const { diffTextSaves } = require('./saveDiff');

parentPort.on('message', (job) => {
  try {
    const t0 = Date.now();
    const oldBuf = unpack(job.oldFile, fs.readFileSync(job.oldFile));
    const newBuf = unpack(job.newFile, fs.readFileSync(job.newFile));
    const result = diffTextSaves(oldBuf, newBuf, {
      streamId: job.streamId,
      sha: '',
      observedAt: null,
      provinceToState: new Map(job.provinceToState || []),
      pairs: true,
    });
    result.stats.seconds = (Date.now() - t0) / 1000;
    parentPort.postMessage({ ok: true, pairs: result.pairs, stats: result.stats });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: e && e.stack ? e.stack : String(e) });
  }
});
