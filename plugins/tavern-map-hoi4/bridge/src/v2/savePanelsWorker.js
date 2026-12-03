'use strict';

const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const { asOf } = require('./readingStore');
const { saveSection } = require('./saveSections');

const { dbFile, streamId, revision, subjects } = workerData;
const db = new DatabaseSync(dbFile, { readOnly: true });
try {
  db.exec('PRAGMA cache_size = -32768; PRAGMA busy_timeout = 5000; BEGIN');
  const snapshot = db.prepare('SELECT readings_pruned_at FROM snapshots WHERE stream_id = ? AND revision = ?').get(streamId, revision);
  if (snapshot?.readings_pruned_at) {
    parentPort.postMessage({ pruned: true });
  } else {
    const at = asOf(null, revision, null);
    // 点名查对象走对象索引。整库归组顺序读表，避免按标识逐条随机回表。
    const scan = subjects ? ' INDEXED BY readings_subject' : ' NOT INDEXED';
    const where = subjects ? ' AND ' + subjects.clause : '';
    const rows = db.prepare('SELECT field_id, COUNT(*) AS n FROM readings' + scan
      + ' WHERE stream_id = ? AND ' + at.sql + where + ' GROUP BY field_id')
      .iterate(streamId, ...at.args, ...(subjects?.args || []));
    const groups = new Map();
    for (const { field_id, n } of rows) {
      const section = saveSection(field_id);
      let group = groups.get(section.id);
      if (!group) {
        group = { ...section, fields: 0, records: 0 };
        groups.set(section.id, group);
      }
      group.fields += 1;
      group.records += Number(n);
    }
    parentPort.postMessage({ items: [...groups.values()] });
  }
} finally {
  db.close();
}
