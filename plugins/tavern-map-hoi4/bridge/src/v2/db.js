'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { fieldKind } = require('./readingRows');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS streams (
  stream_id TEXT PRIMARY KEY,
  base_stream_id TEXT,
  game_unique_id TEXT,
  playset_id TEXT,
  language TEXT,
  created_at TEXT NOT NULL,
  last_active_at TEXT,
  active INTEGER NOT NULL DEFAULT 0,
  next_seq INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS snapshots (
  stream_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  snapshot_id TEXT NOT NULL,
  game_time TEXT,
  observed_at TEXT NOT NULL,
  source_file TEXT,
  source_size INTEGER,
  source_mtime_ms INTEGER,
  source_sha256 TEXT,
  player_tag TEXT,
  version TEXT,
  save_version INTEGER,
  f32_width INTEGER,
  states_count INTEGER,
  provinces_count INTEGER,
  countries_count INTEGER,
  sections_json TEXT,
  raw_save_content_id TEXT,
  reader TEXT,
  readings_pruned_at TEXT,
  PRIMARY KEY (stream_id, revision),
  UNIQUE (snapshot_id)
);

CREATE TABLE IF NOT EXISTS readings (
  stream_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  record_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  entry_ordinal INTEGER NOT NULL,
  key_raw TEXT,
  value_type TEXT NOT NULL,
  value_text TEXT,
  value_json TEXT,
  raw_value TEXT,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  content_id TEXT,
  content_offset INTEGER,
  content_length INTEGER,
  until_revision INTEGER,
  PRIMARY KEY (stream_id, revision, record_id)
);

CREATE TABLE IF NOT EXISTS events (
  stream_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  record_id TEXT NOT NULL,
  category TEXT NOT NULL,
  kind TEXT NOT NULL,
  game_time TEXT,
  observed_at TEXT NOT NULL,
  title TEXT,
  source TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  content_id TEXT,
  log_generation TEXT,
  raw_start INTEGER,
  raw_end INTEGER,
  checkpoint_id TEXT,
  PRIMARY KEY (stream_id, seq),
  UNIQUE (stream_id, record_id)
);
CREATE INDEX IF NOT EXISTS events_time ON events (stream_id, seq);
CREATE INDEX IF NOT EXISTS events_kind ON events (stream_id, kind, seq);
CREATE INDEX IF NOT EXISTS events_checkpoint ON events (checkpoint_id, seq);

CREATE TABLE IF NOT EXISTS event_subjects (
  stream_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  subject_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'related',
  PRIMARY KEY (stream_id, seq, subject_id, role)
);
CREATE INDEX IF NOT EXISTS event_subjects_lookup ON event_subjects (stream_id, subject_id, seq);

CREATE TABLE IF NOT EXISTS changes (
  stream_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  record_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  entry_ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  old_revision INTEGER,
  new_revision INTEGER,
  old_value_type TEXT,
  old_value_text TEXT,
  new_value_type TEXT,
  new_value_text TEXT,
  observed_from TEXT,
  observed_to TEXT,
  evidence_json TEXT NOT NULL,
  PRIMARY KEY (stream_id, seq),
  UNIQUE (stream_id, record_id)
);
CREATE INDEX IF NOT EXISTS changes_field ON changes (stream_id, subject_id, field_id, seq);

CREATE TABLE IF NOT EXISTS subjects (
  stream_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  game_id TEXT,
  tag TEXT,
  name TEXT,
  parent_id TEXT,
  aliases_json TEXT,
  raw_content_id TEXT,
  first_revision INTEGER,
  last_revision INTEGER,
  status TEXT,
  PRIMARY KEY (stream_id, subject_id)
);
CREATE INDEX IF NOT EXISTS subjects_kind ON subjects (stream_id, kind, subject_id);
CREATE INDEX IF NOT EXISTS subjects_tag ON subjects (stream_id, tag);

CREATE TABLE IF NOT EXISTS catalogue (
  stream_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  original_key TEXT,
  display_name TEXT,
  group_name TEXT,
  value_type TEXT,
  unit TEXT,
  format TEXT,
  scope TEXT,
  language TEXT,
  source TEXT NOT NULL,
  first_seen TEXT,
  last_seen TEXT,
  count INTEGER NOT NULL DEFAULT 0,
  status TEXT,
  sample_json TEXT,
  PRIMARY KEY (stream_id, field_id)
);
CREATE INDEX IF NOT EXISTS catalogue_kind ON catalogue (stream_id, subject_kind, field_id);

CREATE TABLE IF NOT EXISTS definitions (
  definition_id TEXT PRIMARY KEY,
  playset_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  def_key TEXT NOT NULL,
  source_file TEXT,
  source_hash TEXT,
  source_order INTEGER NOT NULL DEFAULT 0,
  effective INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  raw_content_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS definitions_key ON definitions (playset_id, kind, def_key, effective);
CREATE INDEX IF NOT EXISTS definitions_kind ON definitions (playset_id, kind, definition_id);

CREATE TABLE IF NOT EXISTS loc_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  playset_id TEXT NOT NULL,
  language TEXT NOT NULL,
  key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  raw_value TEXT NOT NULL,
  display_text TEXT NOT NULL,
  raw_line_content_id TEXT NOT NULL,
  source_file TEXT,
  source_line INTEGER,
  raw_start INTEGER,
  raw_end INTEGER,
  source_order INTEGER NOT NULL,
  effective INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS loc_key ON loc_entries (playset_id, language, key, source_order);
CREATE INDEX IF NOT EXISTS loc_file ON loc_entries (playset_id, source_file);

CREATE TABLE IF NOT EXISTS loc_effective (
  playset_id TEXT NOT NULL,
  language TEXT NOT NULL,
  key TEXT NOT NULL,
  entry_id INTEGER NOT NULL,
  PRIMARY KEY (playset_id, language, key)
);

CREATE TABLE IF NOT EXISTS checkpoints (
  checkpoint_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  checkpoint_id TEXT NOT NULL UNIQUE,
  stream_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  game_time TEXT,
  captured_at TEXT NOT NULL,
  source TEXT NOT NULL,
  through_seq INTEGER NOT NULL,
  snapshot_revision INTEGER,
  snapshot_observed_at TEXT,
  status TEXT NOT NULL,
  completeness_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS checkpoints_kind ON checkpoints (stream_id, kind, checkpoint_seq);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS log_cursors (
  path TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  prefix_hash TEXT,
  offset INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS content (
  content_id TEXT PRIMARY KEY,
  length INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  source TEXT,
  created_at TEXT NOT NULL,
  path TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS imports (
  stream_id TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  source_file TEXT,
  revision INTEGER,
  status TEXT NOT NULL,
  error TEXT,
  parsed_at TEXT,
  PRIMARY KEY (stream_id, source_sha256)
);

CREATE TABLE IF NOT EXISTS diagnostics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  category TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  detail_json TEXT
);

CREATE TABLE IF NOT EXISTS semantic_sources (
  source_kind TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  source_hash TEXT,
  source_order INTEGER NOT NULL DEFAULT 0,
  content_id TEXT,
  status TEXT NOT NULL,
  detail_json TEXT,
  semantic_revision TEXT,
  PRIMARY KEY (source_kind, relative_path)
);

CREATE TABLE IF NOT EXISTS semantic_partitions (
  partition_id TEXT PRIMARY KEY,
  display_name TEXT,
  scope TEXT,
  status TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  semantic_revision TEXT
);

CREATE TABLE IF NOT EXISTS semantic_regions (
  partition_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  parent_region_id TEXT,
  display_name TEXT,
  subject_id TEXT,
  relation TEXT,
  aliases_json TEXT,
  source_refs_json TEXT NOT NULL,
  semantic_revision TEXT,
  PRIMARY KEY (partition_id, region_id)
);
CREATE INDEX IF NOT EXISTS semantic_regions_parent
  ON semantic_regions (partition_id, parent_region_id, region_id);
CREATE INDEX IF NOT EXISTS semantic_regions_subject
  ON semantic_regions (partition_id, subject_id, region_id);

CREATE TABLE IF NOT EXISTS semantic_memberships (
  partition_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  member_subject_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  semantic_revision TEXT,
  PRIMARY KEY (partition_id, region_id, member_subject_id, relation)
);
CREATE INDEX IF NOT EXISTS semantic_memberships_member
  ON semantic_memberships (partition_id, member_subject_id, region_id);

CREATE TABLE IF NOT EXISTS semantic_groups (
  group_id TEXT PRIMARY KEY,
  parent_group_id TEXT,
  scope TEXT,
  display_name TEXT,
  element_name TEXT,
  element_type TEXT,
  source_file TEXT,
  source_line INTEGER,
  source_start INTEGER,
  source_end INTEGER,
  source_content_id TEXT,
  order_index INTEGER NOT NULL DEFAULT 0,
  tier TEXT NOT NULL DEFAULT 'extended',
  visibility_status TEXT NOT NULL DEFAULT 'defined',
  source_refs_json TEXT NOT NULL,
  semantic_revision TEXT
);
CREATE INDEX IF NOT EXISTS semantic_groups_parent
  ON semantic_groups (parent_group_id, order_index, group_id);
CREATE INDEX IF NOT EXISTS semantic_groups_scope
  ON semantic_groups (scope, order_index, group_id);
CREATE INDEX IF NOT EXISTS semantic_groups_file
  ON semantic_groups (source_file, source_line);

CREATE TABLE IF NOT EXISTS semantic_bindings (
  binding_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  field_ids_json TEXT NOT NULL,
  display_name TEXT,
  scope TEXT,
  expression TEXT,
  format TEXT,
  unit TEXT,
  tier TEXT NOT NULL DEFAULT 'main',
  binding_status TEXT NOT NULL,
  element_name TEXT,
  element_type TEXT,
  property TEXT,
  order_index INTEGER NOT NULL DEFAULT 0,
  parent_binding_id TEXT,
  template TEXT,
  tokens_json TEXT NOT NULL DEFAULT '[]',
  source_file TEXT,
  source_line INTEGER,
  source_start INTEGER,
  source_end INTEGER,
  source_content_id TEXT,
  source_refs_json TEXT NOT NULL,
  semantic_revision TEXT
);
CREATE INDEX IF NOT EXISTS semantic_bindings_group
  ON semantic_bindings (group_id, binding_id);
CREATE INDEX IF NOT EXISTS semantic_bindings_scope
  ON semantic_bindings (scope, binding_id);
CREATE INDEX IF NOT EXISTS semantic_bindings_field
  ON semantic_bindings (field_ids_json, binding_id);

CREATE TABLE IF NOT EXISTS semantic_scripted_guis (
  scripted_gui_id TEXT PRIMARY KEY,
  window_name TEXT,
  parent_window_name TEXT,
  scope TEXT,
  visible_raw TEXT,
  dynamic_lists_json TEXT,
  properties_json TEXT,
  source_file TEXT,
  source_line INTEGER,
  source_hash TEXT,
  raw_content_id TEXT,
  semantic_revision TEXT
);
CREATE INDEX IF NOT EXISTS semantic_scripted_guis_window
  ON semantic_scripted_guis (window_name, scripted_gui_id);

`;

// Readings are version intervals (see readingStore.js). A database written by
// bridge < 2.6 keeps one full copy per snapshot and has no until_revision column;
// it must be converted with scripts/migrate-readings-intervals.js first.
const READINGS_STORAGE = 'intervals-1';
// readings_ended only holds values that have ended: "still current" lookups
// (until_revision IS NULL) must go through the subject or record index, never scan
// every current row of the stream; window queries (until_revision > a AND <= b)
// imply NOT NULL and use it.
const READINGS_INDEXES = `
DROP INDEX IF EXISTS readings_lookup;
DROP INDEX IF EXISTS readings_diff_order;
DROP INDEX IF EXISTS readings_until;
CREATE INDEX IF NOT EXISTS readings_record ON readings (stream_id, record_id, revision);
CREATE INDEX IF NOT EXISTS readings_subject ON readings (stream_id, subject_id, field_id, entry_ordinal);
CREATE INDEX IF NOT EXISTS readings_ended ON readings (stream_id, until_revision) WHERE until_revision IS NOT NULL;
`;

function readingsStorage(db) {
  const columns = db.prepare('PRAGMA table_info(readings)').all().map((c) => c.name);
  if (columns.includes('until_revision')) return READINGS_STORAGE;
  return db.prepare('SELECT 1 AS ok FROM readings LIMIT 1').get() ? 'snapshot-copies' : 'empty-old-shape';
}

function connectDb(config, { readOnly = false } = {}) {
  const db = new DatabaseSync(config.dbFile, { readOnly });
  // Page cache of this connection (profile setting sqliteCacheMiB; SQLite's own
  // default is about 2 MiB, too small for a save that touches pages all over a
  // multi-GB readings table).
  const cacheMiB = Number(config.sqliteCacheMiB);
  if (Number.isFinite(cacheMiB) && cacheMiB > 0) db.exec(`PRAGMA cache_size = -${Math.round(cacheMiB * 1024)}`);
  // field_kind(field_id): the field's kind as the catalogue keys it (readingRows.fieldKind).
  db.function('field_kind', { deterministic: true }, (id) => (id == null ? null : fieldKind(id)));
  db.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000');
  return db;
}

function openDb(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const db = connectDb(config);
  db.exec(SCHEMA);
  const storage = readingsStorage(db);
  if (storage === 'snapshot-copies') {
    db.close();
    throw new Error(`${config.dbFile} stores full snapshot copies (bridge < 2.6); run scripts/migrate-readings-intervals.js first`);
  }
  if (storage === 'empty-old-shape') db.exec('ALTER TABLE readings ADD COLUMN until_revision INTEGER');
  // snapshots.reader (bridge 2.9): the version of the rules the save was read
  // with; NULL on older snapshots (see readerOf in bridge.js).
  const snapshotColumns = db.prepare('PRAGMA table_info(snapshots)').all().map((c) => c.name);
  if (!snapshotColumns.includes('reader')) db.exec('ALTER TABLE snapshots ADD COLUMN reader TEXT');
  // snapshots.readings_pruned_at (bridge 2.9): when the history retention removed the
  // values in force only at this revision (history.js); NULL = all stored.
  if (!snapshotColumns.includes('readings_pruned_at')) db.exec('ALTER TABLE snapshots ADD COLUMN readings_pruned_at TEXT');
  const bindingColumns = new Set(db.prepare('PRAGMA table_info(semantic_bindings)').all().map((c) => c.name));
  for (const [column, type] of Object.entries({
    order_index: 'INTEGER NOT NULL DEFAULT 0',
    parent_binding_id: 'TEXT',
    template: 'TEXT',
    tokens_json: "TEXT NOT NULL DEFAULT '[]'",
  })) {
    if (!bindingColumns.has(column)) db.exec('ALTER TABLE semantic_bindings ADD COLUMN ' + column + ' ' + type);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS semantic_bindings_order ON semantic_bindings (order_index, binding_id);
    CREATE INDEX IF NOT EXISTS semantic_bindings_title ON semantic_bindings (group_id, order_index, binding_id);
  `);
  db.exec(READINGS_INDEXES);
  setMeta(db, 'readingsStorage', READINGS_STORAGE);
  return db;
}

function getMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw e;
  }
}

function diagnostic(db, category, code, message, detail = null) {
  try {
    db.prepare(
      'INSERT INTO diagnostics(at, category, code, message, detail_json) VALUES(?, ?, ?, ?, ?)'
    ).run(new Date().toISOString(), category, code, message, detail == null ? null : JSON.stringify(detail));
  } catch {
    // diagnostics must never break ingestion
  }
}

module.exports = { connectDb, openDb, getMeta, setMeta, transaction, diagnostic, SCHEMA, READINGS_INDEXES, READINGS_STORAGE, readingsStorage };




