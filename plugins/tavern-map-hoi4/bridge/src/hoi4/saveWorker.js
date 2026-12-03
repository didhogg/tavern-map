'use strict';

const { parentPort } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const { parseSaveBuffer } = require('./binary');

parentPort.on('message', (msg) => {
  const { file, id } = msg || {};
  if (!file) return;
  const started = Date.now();
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (e) {
    parentPort.postMessage({ id, ok: false, file, error: `read failed: ${e.message}` });
    return;
  }
  const errors = [];
  for (const width of [8, 4]) {
    try {
      const save = parseSaveBuffer(buffer, { f32Width: width });
      parentPort.postMessage({
        id,
        ok: true,
        file,
        f32Width: width,
        parseMs: Date.now() - started,
        save,
      });
      return;
    } catch (e) {
      errors.push(`f32=${width}: ${e.message}`);
    }
  }
  parentPort.postMessage({
    id,
    ok: false,
    file,
    error: errors.join(' | '),
    parseMs: Date.now() - started,
  });
});
