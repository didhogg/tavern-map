'use strict';

// Readings are stored as version intervals — the "effective date" form of a type-2
// slowly changing dimension (Start_Date / End_Date, empty end = current version):
// one row per distinct value of a record, in force from `revision` (inclusive) to
// `until_revision` (exclusive); NULL until_revision = still current.
//
// A record is (subject, field, n-th entry of that field in the snapshot), so the
// record id does not depend on where the entry sits in the save.
//
// A save snapshot is complete: a record it does not contain ends there.
// A telemetry day is partial: records it does not mention keep their last value.

const crypto = require('crypto');

function recordId(streamId, subjectId, fieldId, dup) {
  return `rd_${crypto.createHash('sha1').update(`${streamId}|${subjectId}|${fieldId}|${dup}`).digest('hex').slice(0, 24)}`;
}

// SQL condition: the row is the value in force at `revision`. For the newest
// revision of the stream every current row has an empty end. For an older one,
// `+revision` keeps the planner off the (stream, revision) range — nearly every
// row starts at or before r — so a subject or field filter picks its own index.
function asOf(alias, revision, latest) {
  const a = alias ? `${alias}.` : '';
  if (latest != null && Number(revision) >= Number(latest)) return { sql: `${a}until_revision IS NULL`, args: [] };
  return { sql: `+${a}revision <= ? AND (${a}until_revision IS NULL OR ${a}until_revision > ?)`, args: [revision, revision] };
}

// Records whose value started or ended in (lo, hi]: the only ones that can differ
// between revisions lo and hi. Two ways to find them; the narrower one drives:
//   by subject - every stored row of the named subjects, all versions;
//   by version - every row that started or ended in the range, all subjects.
// The planner has no statistics to tell them apart (sampled ones were wrong), and a
// UNION it merges in record order walks the whole stream. So the choice is made here
// from exact index-only counts, both taken up to a growing limit: whichever side
// finishes under the limit first is the narrower one, so the probe costs a small
// multiple of the cheaper path even when the other side has millions of rows.
// `subjectIds`: named subjects or null; `filter`: further conditions ({ sql: ' AND …',
// args }) on columns no index here can seek (a subject prefix, field ids).
function changedRecords(db, streamId, lo, hi, { subjectIds = null, filter = { sql: '', args: [] } } = {}) {
  const named = subjectIds && subjectIds.length ? subjectIds : null;
  const list = named ? named.map(() => '?').join(',') : '';
  let path = 'version';
  if (named) {
    const upTo = (sql, args, limit) => Number(db.prepare(`SELECT COUNT(*) AS n FROM (${sql} LIMIT ?)`).get(...args, limit).n);
    const subjectRows = (limit) => upTo(`SELECT 1 FROM readings INDEXED BY readings_subject WHERE stream_id = ? AND subject_id IN (${list})`, [streamId, ...named], limit);
    const versionRows = (limit) => {
      const started = upTo('SELECT 1 FROM readings WHERE stream_id = ? AND revision > ? AND revision <= ?', [streamId, lo, hi], limit);
      if (started >= limit) return limit;
      return started + upTo('SELECT 1 FROM readings INDEXED BY readings_ended WHERE stream_id = ? AND until_revision > ? AND until_revision <= ?', [streamId, lo, hi], limit - started);
    };
    for (let limit = 4096; ; limit *= 8) {
      const s = subjectRows(limit);
      const v = versionRows(Math.min(limit, s + 1));
      if (s < limit || v < limit) {
        if (s <= v) path = 'subject';
        break;
      }
    }
  }
  if (path === 'subject') {
    return {
      path,
      sql: `SELECT DISTINCT record_id FROM readings INDEXED BY readings_subject
        WHERE stream_id = ? AND subject_id IN (${list})${filter.sql}
          AND ((revision > ? AND revision <= ?) OR (until_revision > ? AND until_revision <= ?))`,
      args: [streamId, ...named, ...filter.args, lo, hi, lo, hi],
    };
  }
  // `+subject_id`: a long subject list must not pull the version scan onto the subject index.
  const subjectSql = named ? ` AND +subject_id IN (${list})` : '';
  const subjectArgs = named || [];
  return {
    path,
    sql: `SELECT DISTINCT record_id FROM (
        SELECT record_id FROM readings WHERE stream_id = ? AND revision > ? AND revision <= ?${subjectSql}${filter.sql}
        UNION ALL
        SELECT record_id FROM readings INDEXED BY readings_ended WHERE stream_id = ? AND until_revision > ? AND until_revision <= ?${subjectSql}${filter.sql})`,
    args: [streamId, lo, hi, ...subjectArgs, ...filter.args, streamId, lo, hi, ...subjectArgs, ...filter.args],
  };
}

const norm = (v) => (v === undefined ? null : v);

// Fingerprint of a nested container's bytes (value_json {"bytes":n,"sha256":…}).
function containerDigest(valueJson) {
  if (typeof valueJson !== 'string' || !valueJson.includes('"sha256"')) return null;
  try {
    const v = JSON.parse(valueJson);
    return v && typeof v.sha256 === 'string' ? v.sha256 : null;
  } catch {
    return null;
  }
}

// Storage identity: everything a reading returns except where and when it was
// read (source, observed_at). A container whose bytes are proven equal by the
// fingerprint keeps its stored content reference even if its subject moved.
const STORED = ['value_type', 'value_text', 'value_json', 'raw_value', 'status', 'key_raw', 'content_length'];
function sameStored(cur, row) {
  for (const key of STORED) if (norm(cur[key]) !== norm(row[key])) return false;
  if (Number(cur.entry_ordinal) !== Number(row.entry_ordinal)) return false;
  if (norm(cur.content_id) === norm(row.content_id) && norm(cur.content_offset) === norm(row.content_offset)) return true;
  return containerDigest(row.value_json) != null;
}

// What a change report compares (unchanged rule): type, text, JSON and status.
function sameReported(a, b) {
  return norm(a.value_type) === norm(b.value_type) && norm(a.value_text) === norm(b.value_text)
    && norm(a.value_json) === norm(b.value_json) && norm(a.status) === norm(b.status);
}

const COLUMNS = 'rowid AS row_id, record_id, field_id, entry_ordinal, key_raw, value_type, value_text, value_json, raw_value, status, content_id, content_offset, content_length';

class ReadingWriter {
  constructor(db) {
    this.db = db;
    this.stmt = {
      insert: db.prepare(
        `INSERT INTO readings
         (stream_id, revision, record_id, subject_id, field_id, entry_ordinal, key_raw, value_type, value_text, value_json, raw_value, source, status, observed_at, content_id, content_offset, content_length, until_revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
      ),
      end: db.prepare('UPDATE readings SET until_revision = ? WHERE rowid = ?'),
      // Pinned indexes: a planner choice that scans every current row of the stream
      // per subject would make each import quadratic.
      subject: db.prepare(`SELECT ${COLUMNS} FROM readings INDEXED BY readings_subject WHERE stream_id = ? AND subject_id = ? AND until_revision IS NULL`),
      record: db.prepare(`SELECT ${COLUMNS} FROM readings INDEXED BY readings_record WHERE stream_id = ? AND record_id = ? AND until_revision IS NULL`),
      endSubject: db.prepare('UPDATE readings INDEXED BY readings_subject SET until_revision = ? WHERE stream_id = ? AND subject_id = ? AND until_revision IS NULL'),
      knownSubjects: db.prepare('SELECT subject_id FROM subjects WHERE stream_id = ?'),
    };
  }

  // Must run inside the snapshot's transaction; call end() before committing.
  begin(streamId, revision, { complete }) {
    return new SnapshotWrite(this.stmt, streamId, Number(revision), Boolean(complete));
  }
}

class SnapshotWrite {
  constructor(stmt, streamId, revision, complete) {
    this.stmt = stmt;
    this.streamId = streamId;
    this.revision = revision;
    this.complete = complete;
    this.subjectId = null;
    this.current = null; // complete snapshots: stored current rows of the open subject
    this.dups = new Map(); // subject\0field -> next entry number
    this.visited = new Set();
    this.putIds = new Set();
    this.stats = { readings: 0, stored: 0, unchanged: 0, ended: 0 };
  }

  // A partial snapshot (a telemetry day) that re-lists a whole family of records —
  // e.g. every completed or progressing focus of the player's tree — ends the
  // members of that family it no longer lists.
  endUnmentioned(subjectId, fieldPrefixes) {
    for (const r of this.stmt.subject.all(this.streamId, subjectId)) {
      if (this.putIds.has(r.record_id) || !fieldPrefixes.some((p) => r.field_id.startsWith(p))) continue;
      this.stmt.end.run(this.revision, r.row_id);
      this.stats.ended += 1;
    }
  }

  // Assigns row.record_id; returns true when a new version row was stored.
  put(row) {
    if (row.subject_id !== this.subjectId) this.openSubject(row.subject_id);
    const key = `${row.subject_id}\u0000${row.field_id}`;
    const dup = this.dups.get(key) || 0;
    this.dups.set(key, dup + 1);
    const id = recordId(this.streamId, row.subject_id, row.field_id, dup);
    row.record_id = id;
    this.putIds.add(id);
    this.stats.readings += 1;
    let cur;
    if (this.complete) {
      cur = this.current.get(id);
      if (cur) this.current.delete(id);
    } else {
      cur = this.stmt.record.get(this.streamId, id);
    }
    if (cur && sameStored(cur, row)) {
      this.stats.unchanged += 1;
      return false;
    }
    if (cur) {
      this.stmt.end.run(this.revision, cur.row_id);
      this.stats.ended += 1;
    }
    this.stmt.insert.run(
      this.streamId, this.revision, id, row.subject_id, row.field_id, row.entry_ordinal, norm(row.key_raw),
      row.value_type, norm(row.value_text), norm(row.value_json), norm(row.raw_value), row.source, row.status,
      row.observed_at, norm(row.content_id), norm(row.content_offset), norm(row.content_length)
    );
    this.stats.stored += 1;
    return true;
  }

  openSubject(subjectId) {
    this.closeSubject();
    this.subjectId = subjectId;
    if (!this.complete) return;
    if (this.visited.has(subjectId)) throw new Error(`readings of ${subjectId} are not contiguous in revision ${this.revision}`);
    this.visited.add(subjectId);
    this.dups.clear();
    this.current = new Map();
    for (const r of this.stmt.subject.all(this.streamId, subjectId)) this.current.set(r.record_id, r);
  }

  // A complete snapshot that no longer contains a record ends it here.
  closeSubject() {
    if (!this.complete || this.current == null) return;
    for (const r of this.current.values()) {
      this.stmt.end.run(this.revision, r.row_id);
      this.stats.ended += 1;
    }
    this.current = null;
  }

  end() {
    this.closeSubject();
    this.subjectId = null;
    if (this.complete) {
      for (const { subject_id: subjectId } of this.stmt.knownSubjects.all(this.streamId)) {
        if (this.visited.has(subjectId)) continue;
        this.stats.ended += Number(this.stmt.endSubject.run(this.revision, this.streamId, subjectId).changes);
      }
    }
    return this.stats;
  }
}

module.exports = { ReadingWriter, recordId, asOf, changedRecords, sameStored, sameReported, containerDigest };
