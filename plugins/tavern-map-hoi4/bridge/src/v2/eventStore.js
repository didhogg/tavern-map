'use strict';

const { transaction } = require('./db');

function subjectIdFor(kind, id) {
  return `${kind}:${id}`;
}

class EventStoreV2 {
  constructor(db, options = {}) {
    this.db = db;
    this.log = options.log || (() => {});
    this.insertEvent = db.prepare(
      `INSERT INTO events
       (stream_id, seq, record_id, category, kind, game_time, observed_at, title, source, payload_json, content_id, log_generation, raw_start, raw_end, checkpoint_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this.insertSubject = db.prepare(
      'INSERT OR IGNORE INTO event_subjects(stream_id, seq, subject_id, role) VALUES(?, ?, ?, ?)'
    );
    this.selectByRecord = db.prepare('SELECT * FROM events WHERE stream_id = ? AND record_id = ?');
  }

  ensureStream(streamId, { baseStreamId = null, gameUniqueId = null, playsetId = null, language = null } = {}) {
    this.db
      .prepare(
        `INSERT INTO streams(stream_id, base_stream_id, game_unique_id, playset_id, language, created_at, next_seq)
         VALUES(?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(stream_id) DO UPDATE SET
           base_stream_id = COALESCE(excluded.base_stream_id, streams.base_stream_id),
           game_unique_id = COALESCE(excluded.game_unique_id, streams.game_unique_id),
           playset_id = COALESCE(excluded.playset_id, streams.playset_id),
           language = COALESCE(excluded.language, streams.language)`
      )
      .run(streamId, baseStreamId, gameUniqueId, playsetId, language, new Date().toISOString());
  }

  setActive(streamId) {
    this.db.prepare('UPDATE streams SET active = 0 WHERE active = 1').run();
    this.db.prepare('UPDATE streams SET active = 1, last_active_at = ? WHERE stream_id = ?').run(new Date().toISOString(), streamId);
  }

  nextSeq(streamId) {
    const row = this.db.prepare('SELECT next_seq FROM streams WHERE stream_id = ?').get(streamId);
    return row ? Number(row.next_seq) : 1;
  }

  add(streamId, event, options = {}) {
    return transaction(this.db, () => this.addInTransaction(streamId, event, options));
  }

  addInTransaction(streamId, event, options = {}) {
    if (!event.recordId) throw new Error('event.recordId required');
    const existing = this.selectByRecord.get(streamId, event.recordId);
    if (existing) return { event: existing, duplicate: true };
    const row = this.db.prepare('SELECT next_seq FROM streams WHERE stream_id = ?').get(streamId);
    if (!row) throw new Error(`unknown stream ${streamId}`);
    const seq = Number(row.next_seq);
    this.insertEvent.run(
      streamId,
      seq,
      event.recordId,
      event.category || 'broadcast',
      event.kind,
      event.gameTime || null,
      event.observedAt || new Date().toISOString(),
      event.title || null,
      event.source || 'unknown',
      JSON.stringify(event.payload || {}),
      event.contentId || null,
      event.logGeneration || null,
      Number.isSafeInteger(event.rawStart) ? event.rawStart : null,
      Number.isSafeInteger(event.rawEnd) ? event.rawEnd : null,
      event.checkpointId || null
    );
    this.db.prepare('UPDATE streams SET next_seq = ? WHERE stream_id = ?').run(seq + 1, streamId);
    const subjects = new Set(event.subjectIds || []);
    if (event.stateIds) for (const id of event.stateIds) subjects.add(`state:${id}`);
    if (event.provinceIds) for (const id of event.provinceIds) subjects.add(`province:${id}`);
    if (event.countryTags) for (const tag of event.countryTags) subjects.add(`country:${tag}`);
    for (const subjectId of subjects) {
      this.insertSubject.run(streamId, seq, subjectId, 'related');
    }
    return { seq, event: { ...event, seq }, duplicate: false };
  }

  addMany(streamId, events) {
    return transaction(this.db, () => {
      let last = null;
      for (const event of events) {
        const result = this.addInTransaction(streamId, event);
        last = result;
      }
      return last;
    });
  }

  latestSeq(streamId) {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE stream_id = ?').get(streamId);
    return Number(row.seq);
  }

  get(streamId, seq) {
    return this.db.prepare('SELECT * FROM events WHERE stream_id = ? AND seq = ?').get(streamId, seq);
  }

  byRecord(streamId, recordId) {
    return this.selectByRecord.get(streamId, recordId);
  }
}

module.exports = { EventStoreV2, subjectIdFor };
