'use strict';

const crypto = require('crypto');
const { transaction } = require('./db');

function hashId(text, len = 24) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, len);
}

class Settings {
  constructor(db, config) {
    this.db = db;
    this.config = config;
    this.getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
    this.setStmt = db.prepare(
      'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
  }

  get() {
    const timing = this.getStmt.get('timing');
    const updateMode = this.getStmt.get('updateMode');
    return {
      timing: this.config.inputMode === 'shared' && (!timing || timing.value === 'B')
        ? 'A' : timing ? timing.value : this.config.defaultTiming || 'B',
      updateMode: updateMode ? updateMode.value : this.config.defaultUpdateMode || 'auto',
    };
  }

  set(patch) {
    const current = this.get();
    const next = { ...current };
    if (patch.timing !== undefined) {
      const timings = this.config.inputMode === 'shared' ? ['A', 'C'] : ['A', 'B', 'C'];
      if (!timings.includes(patch.timing)) {
        const e = new Error('invalid_timing');
        e.code = 'invalid_timing';
        throw e;
      }
      next.timing = patch.timing;
    }
    if (patch.updateMode !== undefined) {
      if (!['auto', 'manual'].includes(patch.updateMode)) {
        const e = new Error('invalid_update_mode');
        e.code = 'invalid_update_mode';
        throw e;
      }
      next.updateMode = patch.updateMode;
    }
    transaction(this.db, () => {
      this.setStmt.run('timing', next.timing);
      this.setStmt.run('updateMode', next.updateMode);
    });
    return next;
  }
}

class CheckpointManager {
  constructor(config, db, options = {}) {
    this.config = config;
    this.db = db;
    this.log = options.log || (() => {});
    this.pausePattern = config.pauseSignalPattern ? new RegExp(config.pauseSignalPattern) : null;
    this.pauseSignals = [];
    this.lastPauseSignal = null;
  }

  observeLine(text) {
    if (!this.pausePattern) return null;
    if (!this.pausePattern.test(text)) return null;
    const signal = { text, at: new Date().toISOString() };
    this.pauseSignals.push(signal);
    if (this.pauseSignals.length > 100) this.pauseSignals.shift();
    this.lastPauseSignal = signal;
    return signal;
  }

  createPause(streamId, { source = 'manual', throughSeq = 0, revision = null, gameTime = null, snapshotObservedAt = null, confirmed = false, inferred = null } = {}) {
    const capturedAt = new Date().toISOString();
    const id = `cp_${hashId(`${streamId}|pause|${capturedAt}|${throughSeq}|${revision}|${source}`)}`;
    const status = confirmed ? 'complete' : 'partial';
    // `inferred`: { basis, telemetryStreamId, telemetryRevision } when the pause was
    // inferred from telemetry (daily records stopped while the game runs).
    const completeness = {
      pauseSignal: confirmed ? 'confirmed' : inferred ? 'inferred' : 'unavailable',
      snapshot: revision == null ? 'missing' : 'latest_available',
      samePointSnapshot: 'not_confirmed',
      telemetry: inferred ? { streamId: inferred.telemetryStreamId || null, revision: inferred.telemetryRevision == null ? null : inferred.telemetryRevision } : undefined,
      status,
      note: confirmed
        ? 'Pause signal observed; snapshot binding still must be checked against the same pause point.'
        : inferred
          ? 'Pause inferred from telemetry: daily records stopped while the game runs. Daily values are current to the telemetry revision; the save snapshot may predate this pause.'
          : 'No confirmed pause signal. Snapshot is the latest available save and may predate this pause; this is a partial sync, not a complete pause checkpoint.',
    };
    this.db
      .prepare(
        `INSERT OR IGNORE INTO checkpoints
         (checkpoint_id, stream_id, kind, game_time, captured_at, source, through_seq, snapshot_revision, snapshot_observed_at, status, completeness_json, evidence_json)
         VALUES (?, ?, 'pause', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        streamId,
        gameTime,
        capturedAt,
        source,
        throughSeq,
        revision,
        snapshotObservedAt,
        status,
        JSON.stringify(completeness),
        JSON.stringify({
          pauseSignal: confirmed && this.lastPauseSignal ? this.lastPauseSignal : null,
          pauseSignalsObserved: this.pauseSignals.length,
          inferred: inferred || null,
          source,
        })
      );
    return id;
  }

  list(streamId, { kind = null, afterSeq = 0, limit = 100 } = {}) {
    const params = [streamId];
    let where = 'stream_id = ?';
    if (kind) {
      where += ' AND kind = ?';
      params.push(kind);
    }
    params.push(Number(afterSeq), Number(limit));
    const rows = this.db
      .prepare(`SELECT * FROM checkpoints WHERE ${where} AND checkpoint_seq > ? ORDER BY checkpoint_seq LIMIT ?`)
      .all(...params);
    return rows.map((r) => ({
      checkpointId: r.checkpoint_id,
      checkpointSeq: Number(r.checkpoint_seq),
      streamId: r.stream_id,
      kind: r.kind,
      gameTime: r.game_time,
      capturedAt: r.captured_at,
      source: r.source,
      throughSeq: Number(r.through_seq),
      snapshotRevision: r.snapshot_revision == null ? null : Number(r.snapshot_revision),
      snapshotObservedAt: r.snapshot_observed_at,
      status: r.status,
      completeness: JSON.parse(r.completeness_json),
      evidence: JSON.parse(r.evidence_json),
    }));
  }

  get(checkpointId) {
    const r = this.db.prepare('SELECT * FROM checkpoints WHERE checkpoint_id = ?').get(checkpointId);
    if (!r) return null;
    return {
      checkpointId: r.checkpoint_id,
      checkpointSeq: Number(r.checkpoint_seq),
      streamId: r.stream_id,
      kind: r.kind,
      gameTime: r.game_time,
      capturedAt: r.captured_at,
      source: r.source,
      throughSeq: Number(r.through_seq),
      snapshotRevision: r.snapshot_revision == null ? null : Number(r.snapshot_revision),
      snapshotObservedAt: r.snapshot_observed_at,
      status: r.status,
      completeness: JSON.parse(r.completeness_json),
      evidence: JSON.parse(r.evidence_json),
    };
  }

  pauseObservation() {
    if (this.config.inputMode === 'shared') return {
      status: 'unavailable', automaticAvailable: false, state: 'unknown', reason: 'shared_source_no_game_process',
    };
    if (!this.pausePattern) {
      return {
        status: 'unavailable',
        automaticAvailable: false,
        reason:
          'No confirmed pause signal is exposed by the installed game log. Automatic B is disabled; use manual 立即更新 or mode C. A probe/debug signal can be configured with pauseSignalPattern after validating its effect.',
      };
    }
    return {
      status: this.lastPauseSignal ? 'available' : 'configured_waiting',
      automaticAvailable: true,
      pattern: this.pausePattern.source,
      lastSignal: this.lastPauseSignal,
      observedCount: this.pauseSignals.length,
    };
  }
}

module.exports = { Settings, CheckpointManager, hashId };
