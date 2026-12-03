'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { BridgeV2 } = require('./bridge');
const { connectDb, getMeta } = require('./db');
const { SemanticIndex } = require('./semantics');

const bridge = new BridgeV2(workerData);
const db = bridge.db = connectDb(workerData, { readOnly: true });
const isPruned = db.prepare('SELECT 1 FROM snapshots WHERE stream_id = ? AND revision IN (?, ?) AND readings_pruned_at IS NOT NULL');

parentPort.on('message', ({ params, semanticRevision }) => {
  let result;
  db.exec('BEGIN');
  try {
    // 从同一个只读视图校对索引、留存与读数，避免切换时混用两版定义。
    const revision = getMeta(db, 'semanticRevision');
    if (semanticRevision && semanticRevision !== revision) {
      result = { error: 'stale_semantic_revision', expected: revision, received: semanticRevision };
    } else if (isPruned.get(params.streamId, params.fromRevision, params.toRevision)) {
      result = { needsArchive: true };
    } else {
      if (semanticRevision && bridge.semantic?.revision !== semanticRevision) {
        bridge.semantic = new SemanticIndex(null, workerData, db, null, null, null, { gui: {} });
        bridge.semantic.revision = semanticRevision;
      }
      if (!semanticRevision) bridge.semantic = null;
      result = bridge.changes(params);
    }
  } catch (error) {
    result = { error: 'change_query_failed', message: error.message };
  } finally {
    db.exec('ROLLBACK');
  }
  parentPort.postMessage(result);
});
