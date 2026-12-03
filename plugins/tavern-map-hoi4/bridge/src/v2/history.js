'use strict';

// Value history kept the way the game keeps its own: fine near the present, coarse
// further back (bridge 2.9.0, user decision U12, 2026-12-02).
//
//   kept: every save of the last `historyFineDays` game days, the state at the start
//         of that span, the state at each of the `historyMonths` game-month starts
//         before it, and the newest save;
//   gone: value versions that were in force at no kept save.
//
// Nothing is lost for good. The whole of every plain-text save is archived
// (snapshots.raw_save_content_id), so the changes between any two saves, kept or
// not, are worked out again from the archived saves when they are asked for
// (/v2/changes, in a worker). Hence only revisions whose archived save exists are
// pruned: a binary save, or a save imported before 2.9.0, keeps its values, and
// telemetry streams are left alone. Events and content files are not touched.
//
// The state at an instant is the last save at or before it (as /v2/windows takes
// its samples), so month windows on month starts are answered from stored values.

const path = require('path');
const { Worker } = require('worker_threads');
const { getMeta, setMeta, diagnostic, transaction } = require('./db');
const { parseGameTime, floorGameTime, addGameInterval, lastSnapshotAtOrBefore } = require('./gameTime');
const { PAIR_COLUMNS } = require('./saveDiff');
const { DEFAULTS } = require('../config');

const DAY_MS = 24 * 60 * 60 * 1000;

function settingsOf(config) {
  const number = (key) => {
    const v = Number(config[key]);
    return Number.isFinite(v) && v >= 0 ? v : DEFAULTS[key];
  };
  const mode = config.historyRetention == null ? DEFAULTS.historyRetention : String(config.historyRetention);
  return {
    mode: mode === 'all' ? 'all' : 'tiers',
    fineDays: number('historyFineDays'),
    months: Math.floor(number('historyMonths')),
    deleteBatch: Math.max(1, Math.floor(number('historyDeleteBatch'))),
    cacheRows: number('historyCacheRows'),
  };
}

// Revisions whose values the policy keeps. snapshots: [{ revision, ms }] in revision
// order (ms: game time, null when unknown). Pure; also used by the checks.
function keptRevisions(snapshots, { fineDays, months }) {
  const kept = new Set();
  if (!snapshots.length) return kept;
  kept.add(snapshots[snapshots.length - 1].revision);
  const timed = snapshots.filter((s) => s.ms != null);
  if (!timed.length) return kept;
  const fineStart = timed[timed.length - 1].ms - fineDays * DAY_MS;
  for (const s of timed) if (s.ms >= fineStart) kept.add(s.revision);
  const at = (ms) => {
    const s = lastSnapshotAtOrBefore(timed, ms);
    if (s) kept.add(s.revision);
  };
  at(fineStart);
  let monthStart = floorGameTime(fineStart, 'month');
  for (let k = 0; k < months; k += 1) {
    at(monthStart);
    monthStart = addGameInterval(monthStart, 'month', -1);
  }
  return kept;
}

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

class History {
  // options: { log, provinceToState: () => Map }
  constructor(config, db, content, options = {}) {
    this.config = config;
    this.db = db;
    this.content = content;
    this.log = options.log || (() => {});
    this.provinceToState = options.provinceToState || (() => new Map());
    this.write = options.write || ((fn) => fn());
    this.stopped = false;
    this.pruning = new Map(); // streamId -> running promise
    this.again = new Set(); // streams to look at once more after the running pass
    this.prunedCache = new Map(); // streamId -> Set of pruned revisions
    this.queue = Promise.resolve(); // one archive comparison at a time
    this.inflight = new Map(); // pair key -> promise
    this.pairs = new Map(); // pair key -> rows held in temp.history_pairs (oldest first)
    this.recompute = { computed: 0, failed: 0, lastSeconds: null, lastStats: null, lastError: null };
    this.db.exec(`CREATE TEMP TABLE IF NOT EXISTS history_pairs (
      pair_key TEXT NOT NULL, record_id TEXT NOT NULL, subject_id TEXT NOT NULL, field_id TEXT NOT NULL, entry_ordinal INTEGER NOT NULL,
      change_type TEXT NOT NULL, old_type TEXT, old_text TEXT, old_json TEXT, old_status TEXT, new_type TEXT, new_text TEXT, new_json TEXT, new_status TEXT)`);
    this.db.exec('CREATE INDEX IF NOT EXISTS temp.history_pairs_key ON history_pairs (pair_key, subject_id, field_id, entry_ordinal)');
  }

  settings() {
    return settingsOf(this.config);
  }

  stop() {
    this.stopped = true;
  }

  archiveFile(contentId) {
    if (!contentId) return null;
    const c = this.content.get(contentId);
    return c && !c.missing ? c.file : null;
  }

  snapshotsOf(streamId) {
    return this.db
      .prepare('SELECT revision, game_time, source_file, raw_save_content_id, readings_pruned_at FROM snapshots WHERE stream_id = ? ORDER BY revision')
      .all(streamId)
      .map((r) => ({
        revision: Number(r.revision),
        ms: parseGameTime(r.game_time),
        telemetry: r.source_file === 'game.log',
        archive: r.raw_save_content_id || null,
        pruned: r.readings_pruned_at != null,
      }));
  }

  prunedSet(streamId) {
    let set = this.prunedCache.get(streamId);
    if (!set) {
      set = new Set(this.db.prepare('SELECT revision FROM snapshots WHERE stream_id = ? AND readings_pruned_at IS NOT NULL').all(streamId).map((r) => Number(r.revision)));
      this.prunedCache.set(streamId, set);
    }
    return set;
  }

  isPruned(streamId, revision) {
    return this.prunedSet(streamId).has(Number(revision));
  }

  // The error for a read of all values in force at a pruned revision.
  prunedError(streamId, revision) {
    if (!this.isPruned(streamId, revision)) return null;
    const kept = this.db
      .prepare(`SELECT MAX(CASE WHEN revision < ? THEN revision END) AS before, MIN(CASE WHEN revision > ? THEN revision END) AS after
        FROM snapshots WHERE stream_id = ? AND readings_pruned_at IS NULL`)
      .get(revision, revision, streamId);
    return {
      error: 'revision_pruned',
      streamId,
      snapshotRevision: Number(revision),
      keptBefore: kept && kept.before != null ? Number(kept.before) : null,
      keptAfter: kept && kept.after != null ? Number(kept.after) : null,
      reason: 'values_removed_by_history_retention',
      changes: 'available_from_archived_saves',
    };
  }

  // What the policy does to a stream now: { revisions, keep, prune (newly) } or null
  // when the stream is not pruned at all.
  plan(streamId) {
    const s = this.settings();
    if (s.mode === 'all') return null;
    const snaps = this.snapshotsOf(streamId);
    if (!snaps.length || snaps.some((x) => x.telemetry)) return null;
    const kept = keptRevisions(snaps, s);
    const prune = snaps.filter((x) => !x.pruned && !kept.has(x.revision) && x.ms != null && this.archiveFile(x.archive));
    return { revisions: snaps.map((x) => x.revision), pruned: new Set(snaps.filter((x) => x.pruned).map((x) => x.revision)), prune };
  }

  // Runs the policy for a stream in the background (after each save import).
  schedule(streamId) {
    if (this.stopped || !streamId) return;
    if (this.pruning.has(streamId)) {
      this.again.add(streamId);
      return;
    }
    const run = this.prune(streamId)
      .catch((e) => {
        this.log(`history retention failed for ${streamId}: ${e && e.message ? e.message : e}`);
        diagnostic(this.db, 'history', 'retention_failed', e && e.message ? e.message : String(e), { streamId });
      })
      .finally(() => {
        this.pruning.delete(streamId);
        if (this.again.delete(streamId)) this.schedule(streamId);
      });
    this.pruning.set(streamId, run);
  }

  async prune(streamId) {
    await nextTick();
    if (this.stopped) return null;
    const t0 = Date.now();
    const plan = this.plan(streamId);
    if (!plan) return null;
    const at = new Date().toISOString();
    if (plan.prune.length) {
      // Marked first: from here on a read of the whole state at these revisions is
      // refused instead of returning part of it.
      const mark = this.db.prepare('UPDATE snapshots SET readings_pruned_at = ? WHERE stream_id = ? AND revision = ?');
      await this.write(() => transaction(this.db, () => {
        for (const x of plan.prune) mark.run(at, streamId, x.revision);
      }));
      for (const x of plan.prune) plan.pruned.add(x.revision);
      this.prunedCache.delete(streamId);
    }
    if (!plan.pruned.size) return null;
    // Between two consecutive kept revisions lo < hi, a version in force at neither
    // started after lo and ended at or before hi. Before the first kept revision, lo = 0.
    const batch = this.settings().deleteBatch;
    const select = this.db.prepare(`SELECT rowid AS id FROM readings INDEXED BY readings_ended
      WHERE stream_id = ? AND until_revision > ? AND until_revision <= ? AND revision > ? LIMIT ?`);
    const remove = this.db.prepare('DELETE FROM readings WHERE rowid IN (SELECT value FROM json_each(?))');
    let deleted = 0;
    let lo = 0;
    for (const hi of plan.revisions) {
      if (plan.pruned.has(hi)) continue;
      if (plan.revisions.some((r) => r > lo && r < hi && plan.pruned.has(r))) {
        for (;;) {
          if (this.stopped) return null;
          const ids = select.all(streamId, lo, hi, lo, batch).map((r) => r.id);
          if (!ids.length) break;
          await this.write(() => transaction(this.db, () => remove.run(JSON.stringify(ids))));
          deleted += ids.length;
          await nextTick();
        }
      }
      lo = hi;
    }
    const result = {
      at,
      ms: Date.now() - t0,
      newlyPruned: plan.prune.map((x) => x.revision),
      prunedRevisions: plan.pruned.size,
      keptRevisions: plan.revisions.length - plan.pruned.size,
      deletedVersions: deleted,
    };
    await this.write(() => setMeta(this.db, `history:${streamId}`, JSON.stringify(result)));
    if (plan.prune.length || deleted) {
      this.log(`history ${streamId}: ${plan.prune.length} more saves pruned (${result.prunedRevisions} in all), ${deleted} value versions removed in ${result.ms} ms`);
    }
    return result;
  }

  // ---- old changes, worked out from the archived saves ----

  // Whether /v2/changes between two revisions needs the archived saves, and can
  // have them: null when both revisions have their values stored.
  endpoints(streamId, from, to) {
    const pruned = this.prunedSet(streamId);
    if (!pruned.has(Number(from)) && !pruned.has(Number(to))) return null;
    const row = this.db.prepare('SELECT raw_save_content_id AS archive FROM snapshots WHERE stream_id = ? AND revision = ?');
    const side = (revision) => {
      const r = row.get(streamId, revision);
      const file = r ? this.archiveFile(r.archive) : null;
      return { revision: Number(revision), pruned: pruned.has(Number(revision)), archived: !!file, file };
    };
    const a = side(from);
    const b = side(to);
    return { from: a, to: b, recomputable: a.archived && b.archived, key: `${streamId}|${a.revision}|${b.revision}` };
  }

  // How a time window's change is answered: stored, recomputed or unavailable.
  // Both samples on the same save: no change, answered at once (stored).
  windowHistory(streamId, from, to) {
    if (Number(from) === Number(to)) return 'stored';
    const pruned = this.prunedSet(streamId);
    if (!pruned.has(Number(from)) && !pruned.has(Number(to))) return 'stored';
    const e = this.endpoints(streamId, from, to);
    return e && e.recomputable ? 'recomputed' : 'unavailable';
  }

  hasPairs(key) {
    return this.pairs.has(key);
  }

  // Makes the change pairs between two archived saves available in
  // temp.history_pairs under `e.key` (endpoints() result).
  ensurePairs(streamId, e) {
    if (this.pairs.has(e.key)) {
      const rows = this.pairs.get(e.key);
      this.pairs.delete(e.key);
      this.pairs.set(e.key, rows);
      return Promise.resolve(e.key);
    }
    if (this.inflight.has(e.key)) return this.inflight.get(e.key);
    const job = this.queue.then(() => this.computePairs(streamId, e));
    this.queue = job.catch(() => {});
    const done = job.finally(() => this.inflight.delete(e.key));
    this.inflight.set(e.key, done);
    return done;
  }

  async computePairs(streamId, e) {
    if (this.pairs.has(e.key)) return e.key;
    const t0 = Date.now();
    let message;
    try {
      message = await this.runWorker({
        oldFile: e.from.file,
        newFile: e.to.file,
        streamId,
        provinceToState: [...(this.provinceToState() || new Map())],
      });
    } catch (err) {
      this.recompute.failed += 1;
      this.recompute.lastError = err && err.message ? err.message : String(err);
      diagnostic(this.db, 'history', 'recompute_failed', this.recompute.lastError, { streamId, from: e.from.revision, to: e.to.revision });
      throw err;
    }
    const insert = this.db.prepare(`INSERT INTO temp.history_pairs(pair_key, ${PAIR_COLUMNS.join(', ')}) VALUES (?, ${PAIR_COLUMNS.map(() => '?').join(', ')})`);
    const batch = this.settings().deleteBatch;
    this.db.prepare('DELETE FROM temp.history_pairs WHERE pair_key = ?').run(e.key);
    for (let i = 0; i < message.pairs.length; i += batch) {
      this.db.exec('BEGIN');
      try {
        for (const p of message.pairs.slice(i, i + batch)) insert.run(e.key, ...p);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
      if (i + batch < message.pairs.length) await nextTick();
    }
    this.pairs.set(e.key, message.pairs.length);
    // Bounded by rows held; the pair just made always stays.
    let held = 0;
    for (const n of this.pairs.values()) held += n;
    const limit = this.settings().cacheRows;
    for (const [key, n] of this.pairs) {
      if (held <= limit || key === e.key) break;
      this.db.prepare('DELETE FROM temp.history_pairs WHERE pair_key = ?').run(key);
      this.pairs.delete(key);
      held -= n;
    }
    this.recompute.computed += 1;
    this.recompute.lastSeconds = (Date.now() - t0) / 1000;
    this.recompute.lastStats = message.stats;
    this.recompute.lastError = null;
    return e.key;
  }

  runWorker(job) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'historyWorker.js'));
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        worker.terminate().catch(() => {});
        fn(value);
      };
      worker.on('message', (m) => (m && m.ok ? finish(resolve, m) : finish(reject, new Error(m ? m.error : 'history worker failed'))));
      worker.on('error', (err) => finish(reject, err));
      worker.on('exit', (code) => finish(reject, new Error(`history worker exited ${code}`)));
      worker.postMessage(job);
    });
  }

  // The stored change pairs of `key`, filtered like the stored-values path of
  // /v2/changes and in its order; columns as that path's rows.
  pairRows(key, { named = null, prefixWhere = null, fieldSql = '', fieldArgs = [] } = {}) {
    const where = ['pair_key = ?'];
    const args = [key];
    if (named) {
      where.push(`subject_id IN (${named.map(() => '?').join(',')})`);
      args.push(...named);
    } else if (prefixWhere) {
      where.push(prefixWhere.clause);
      args.push(...prefixWhere.args);
    }
    return this.db
      .prepare(`SELECT record_id, subject_id, field_id, entry_ordinal, change_type,
          old_type, old_text, old_json, old_status, NULL AS old_content_id, NULL AS old_offset, NULL AS old_length, NULL AS old_observed_at,
          new_type, new_text, new_json, new_status, NULL AS new_content_id, NULL AS new_offset, NULL AS new_length, NULL AS new_observed_at
        FROM temp.history_pairs WHERE ${where.join(' AND ')}${fieldSql}
        ORDER BY subject_id, field_id, entry_ordinal, record_id, change_type`)
      .all(...args, ...fieldArgs);
  }

  status(streamId) {
    const s = this.settings();
    let last = null;
    try {
      last = streamId ? JSON.parse(getMeta(this.db, `history:${streamId}`) || 'null') : null;
    } catch {
      last = null;
    }
    let held = 0;
    for (const n of this.pairs.values()) held += n;
    return {
      status: s.mode,
      fineDays: s.fineDays,
      months: s.months,
      prunedRevisions: streamId ? this.prunedSet(streamId).size : 0,
      running: streamId ? this.pruning.has(streamId) : false,
      lastPrune: last,
      recompute: { ...this.recompute, cachedPairs: this.pairs.size, cachedRows: held, running: this.inflight.size },
    };
  }
}

module.exports = { History, keptRevisions, settingsOf };
