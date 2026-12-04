'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { transaction, setMeta, getMeta } = require('./db');
const { subjectIdFor } = require('./eventStore');
const { ReadingWriter } = require('./readingStore');
const { DefinitionIndex } = require('./definitions');
const { saveEvents } = require('./saveEvents');

const rows = require('./readingRows');

const { hashId, jsonValue, fieldIdFor, recordIdFor } = rows;

// Version of the rules that turn parsed save parts into reading rows
// (readingRows.js, textSave.js). A save is diffed only against a previous save whose
// rows were built by the same rules; change it whenever a rule changes.
const ROW_RULES = 'rows-1';

function diffMismatch(reason, detail) {
  const e = new Error(`save diff does not match the stored values (${reason})`);
  e.code = 'save_diff_mismatch';
  e.reason = reason;
  e.detail = detail;
  return e;
}

function changeKind(fieldId) {
  if (fieldId === 'state.owner') return 'state_owner_change';
  if (fieldId === 'state.controller' || fieldId === 'state.controller.effective') return 'state_controller_change';
  if (fieldId === 'province.controller' || fieldId === 'province.controller.effective') return 'province_controller_change';
  if (fieldId.includes('.variable.')) return 'variable_change';
  return 'field_change';
}

class SnapshotIngestor {
  constructor(config, playset, loc, db, content, eventStore, options = {}) {
    this.config = config;
    this.playset = playset;
    this.loc = loc;
    this.db = db;
    this.content = content;
    this.events = eventStore;
    this.log = options.log || (() => {});
    this.displayMap = null;
    this.writer = new ReadingWriter(db);
    this.insertSubject = db.prepare(
      `INSERT INTO subjects(stream_id, subject_id, kind, game_id, tag, name, parent_id, aliases_json, raw_content_id, first_revision, last_revision, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(stream_id, subject_id) DO UPDATE SET
         name = COALESCE(excluded.name, subjects.name),
         tag = COALESCE(excluded.tag, subjects.tag),
         parent_id = COALESCE(excluded.parent_id, subjects.parent_id),
         aliases_json = COALESCE(excluded.aliases_json, subjects.aliases_json),
         raw_content_id = COALESCE(excluded.raw_content_id, subjects.raw_content_id),
         last_revision = excluded.last_revision,
         status = excluded.status`
    );
    this.upsertCatalogue = db.prepare(
      `INSERT INTO catalogue(stream_id, field_id, subject_kind, original_key, display_name, group_name, value_type, unit, format, scope, language, source, first_seen, last_seen, count, status, sample_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(stream_id, field_id) DO UPDATE SET
         value_type = COALESCE(excluded.value_type, catalogue.value_type),
         display_name = COALESCE(excluded.display_name, catalogue.display_name),
         last_seen = excluded.last_seen,
         count = excluded.count,
         status = excluded.status,
         sample_json = excluded.sample_json`
    );
    // Save diff: the catalogue count changes by the number of values gained or lost.
    // ?15 is the change itself: excluded.count would be the clamped insert value.
    this.upsertCatalogueDelta = db.prepare(
      `INSERT INTO catalogue(stream_id, field_id, subject_kind, original_key, display_name, group_name, value_type, unit, format, scope, language, source, first_seen, last_seen, count, status, sample_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, MAX(?15, 0), ?16, ?17)
       ON CONFLICT(stream_id, field_id) DO UPDATE SET
         value_type = COALESCE(excluded.value_type, catalogue.value_type),
         display_name = COALESCE(excluded.display_name, catalogue.display_name),
         last_seen = excluded.last_seen,
         count = MAX(catalogue.count + ?15, 0),
         status = excluded.status,
         sample_json = excluded.sample_json`
    );
    this.addCatalogueCount = db.prepare('UPDATE catalogue SET count = MAX(count + ?, 0) WHERE stream_id = ? AND field_id = ?');
    this.endCurrent = db.prepare('UPDATE readings INDEXED BY readings_record SET until_revision = ? WHERE stream_id = ? AND record_id = ? AND until_revision IS NULL');
    this.currentRecord = db.prepare('SELECT 1 AS ok FROM readings INDEXED BY readings_record WHERE stream_id = ? AND record_id = ? AND until_revision IS NULL');
  }

  displayName(key) {
    if (!this.displayMap) {
      this.displayMap = new Map();
      const active = this.config.language || 'l_simp_chinese';
      const rows = this.db.prepare(
        `SELECT e.key, e.display_text FROM loc_effective x JOIN loc_entries e ON e.id = x.entry_id
         WHERE x.playset_id = ? AND x.language = ?`
      ).all(this.playset.playsetId, active);
      for (const row of rows) this.displayMap.set(row.key, row.display_text);
      const fallback = this.db.prepare(
        `SELECT e.key, e.display_text FROM loc_effective x JOIN loc_entries e ON e.id = x.entry_id
         WHERE x.playset_id = ? AND x.language = 'l_english'`
      ).all(this.playset.playsetId);
      for (const row of fallback) if (!this.displayMap.has(row.key)) this.displayMap.set(row.key, row.display_text);
    }
    return this.displayMap.has(key) ? this.displayMap.get(key) : null;
  }

  subjectName(kind, gameId, tag) {
    if (kind === 'country') {
      const row = this.loc.lookup(tag);
      return row ? row.display_text : tag;
    }
    if (kind === 'state' || kind === 'province') {
      // 和 /v2/semantics 的区划同一来源：当前组合的州定义名字键、游戏胜利点名字（见 semantics.js loadPlaceNames）
      if (!this.regionName) this.regionName = this.db.prepare('SELECT display_name FROM semantic_regions WHERE partition_id = ? AND region_id = ?');
      const row = this.regionName.get(kind, `${kind}:${gameId}`);
      if (row && row.display_name) return row.display_name;
      return kind === 'state' ? `州 ${gameId}` : `省 ${gameId}`;
    }
    return String(gameId);
  }

  subjectRaw(stateOrCountry) {
    const raw = stateOrCountry.raw || null;
    if (!raw) return null;
    return this.content.put(raw, {
      contentType: 'application/octet-stream',
      source: `save-subject:${stateOrCountry.subjectId}`,
    }).contentId;
  }

  addReading(batch, row) {
    if (batch.insert) batch.insert(row);
    else batch.readings.push(row);
    batch.count = (batch.count || 0) + 1;
    rows.noteKind(batch.catalogue, row, 1);
  }

  makeReading(...args) {
    return rows.makeReading(...args);
  }

  // kinds: field kind -> catalogue note (readingRows.noteKind). delta: the counts are
  // changes (save diff) rather than this snapshot's totals.
  writeCatalogue(streamId, kinds, delta) {
    const language = this.config.language || null;
    for (const [kind, c] of kinds) {
      if (c.last_seen == null) {
        if (delta && c.count) this.addCatalogueCount.run(c.count, streamId, kind);
        continue;
      }
      const display = c.display_name || this.displayName(c.original_key);
      (delta ? this.upsertCatalogueDelta : this.upsertCatalogue).run(streamId, kind, c.subject_kind, c.original_key, display, c.group_name,
        c.value_type, null, null, c.subject_kind, language, c.source, c.first_seen, c.last_seen, c.count, c.status, JSON.stringify(c.sample));
    }
  }

  provinceMapHash() {
    const map = this.provinceToState;
    if (!map || !map.size) return 'none';
    return hashId([...map].sort((x, y) => Number(x[0]) - Number(y[0])).map(([p, st]) => `${p}:${st}`).join(','), 16);
  }

  // The snapshot the next save of the stream can be diffed against (saveDiff.js): a
  // text save whose raw bytes are archived, read with the current rules and the
  // current province -> state map.
  setBaseline(streamId, revision, save, archiveId) {
    const key = `saveBaseline:${streamId}`;
    if (save.format !== 'HOI4txt' || !archiveId) {
      this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
      return;
    }
    setMeta(this.db, key, JSON.stringify({ revision, rawContentId: archiveId, reader: save.reader || null, rows: ROW_RULES, provinces: this.provinceMapHash() }));
  }

  // { revision, file } of the baseline when the next text save (read with `reader`)
  // can be diffed against it, else { reason }.
  baseline(streamId, reader) {
    let b = null;
    try {
      b = JSON.parse(getMeta(this.db, `saveBaseline:${streamId}`) || 'null');
    } catch {
      b = null;
    }
    if (!b) return { reason: 'no_baseline' };
    const latest = this.db.prepare('SELECT MAX(revision) AS revision FROM snapshots WHERE stream_id = ?').get(streamId);
    if (!latest || Number(latest.revision) !== Number(b.revision)) return { reason: 'baseline_not_latest' };
    if (b.reader !== reader) return { reason: 'reader_changed' };
    if (b.rows !== ROW_RULES) return { reason: 'row_rules_changed' };
    if (b.provinces !== this.provinceMapHash()) return { reason: 'province_map_changed' };
    const content = this.content.get(b.rawContentId);
    if (!content || content.missing) return { reason: 'baseline_raw_missing' };
    return { revision: Number(b.revision), file: content.file, rawContentId: b.rawContentId };
  }

  ingest(streamId, save, meta) {
    const sha = meta.sourceSha256 || crypto.createHash('sha256').update(fs.readFileSync(meta.sourceFile)).digest('hex');
    const existing = this.db.prepare('SELECT revision FROM imports WHERE stream_id = ? AND source_sha256 = ? AND status = ?').get(streamId, sha, 'complete');
    if (existing) return { skipped: true, revision: Number(existing.revision) };
    const prior = this.db.prepare('SELECT MAX(revision) AS revision FROM snapshots WHERE stream_id = ?').get(streamId);
    const revision = Number(prior && prior.revision ? prior.revision : 0) + 1;
    const observedAt = meta.observedAt || new Date().toISOString();
    const snapshotId = `${streamId}:${sha}`;
    const previous = this.db
      .prepare('SELECT * FROM snapshots WHERE stream_id = ? AND revision = ?')
      .get(streamId, revision - 1);
    // Readings are compared with the stored current values as they are produced (a
    // text save yields millions) and only new values are written, inside one
    // transaction, so memory stays bounded and the snapshot is still atomic. A save
    // is a complete snapshot: records it no longer contains end at this revision.
    const write = this.writer.begin(streamId, revision, { complete: true });
    const batch = { readings: [], catalogue: new Map(), count: 0, insert: (row) => write.put(row) };
    const subjectRows = [];
    const stateBySubject = new Map();
    // Plain-text saves (save_as_binary=no) carry field names, so every field is published.
    const textSave = save.format === 'HOI4txt';
    const gameTime = save.date ? save.date.gameTime : null;
    let stored = null;
    this.db.exec('BEGIN IMMEDIATE');
    try {

    const out = [];
    const flush = () => {
      for (const row of out) this.addReading(batch, row);
      out.length = 0;
    };
    if (save.states) {
      for (const [idStr, state] of Object.entries(save.states)) {
        const id = Number(idStr);
        const subjectId = subjectIdFor('state', id);
        const raw = save.stateRaw && save.stateRaw[id];
        const rawId = raw ? this.content.put(raw, { contentType: 'application/octet-stream', source: `save:${sha}:state:${id}` }).contentId : null;
        subjectRows.push([streamId, subjectId, 'state', String(id), null, this.subjectName('state', id), null, null, rawId, revision, revision, 'present']);
        stateBySubject.set(id, state);
        const stateSource = `save:${sha}:states`;
        rows.stateOwnershipRows(out, streamId, revision, subjectId, state, stateSource, observedAt);
        rows.entryRows(out, streamId, revision, subjectId, state.variables, state.objectStart, rawId, 'state.variable', stateSource, observedAt, raw);
        if (textSave) rows.entryRows(out, streamId, revision, subjectId, state.fields, 0, rawId, 'state', stateSource, observedAt, raw);
        flush();
      }
    }

    if (save.countries) {
      for (const [tag, country] of Object.entries(save.countries)) {
        const subjectId = subjectIdFor('country', tag);
        const raw = save.countryRaw && save.countryRaw[tag];
        const rawId = raw ? this.content.put(raw, { contentType: 'application/octet-stream', source: `save:${sha}:country:${tag}` }).contentId : null;
        subjectRows.push([streamId, subjectId, 'country', tag, tag, this.subjectName('country', tag, tag), null, null, rawId, revision, revision, 'present']);
        rows.entryRows(out, streamId, revision, subjectId, country.variables, country.objectStart, rawId, 'country.variable', `save:${sha}:countries`, observedAt, raw);
        if (textSave) rows.entryRows(out, streamId, revision, subjectId, country.fields, 0, rawId, 'country', `save:${sha}:countries`, observedAt, raw);
        flush();
      }
    }

    if (save.provinces) {
      for (const [idStr, province] of Object.entries(save.provinces)) {
        const id = Number(idStr);
        const subjectId = subjectIdFor('province', id);
        const raw = save.provinceRaw && save.provinceRaw[id];
        const rawId = raw ? this.content.put(raw, { contentType: 'application/octet-stream', source: `save:${sha}:province:${id}` }).contentId : null;
        const stateId = this.stateForProvince(id);
        const parent = stateId ? subjectIdFor('state', stateId) : null;
        subjectRows.push([streamId, subjectId, 'province', String(id), null, this.subjectName('province', id), parent, null, rawId, revision, revision, 'present']);
        const source = `save:${sha}:provinces`;
        rows.provinceOwnershipRows(out, streamId, revision, subjectId, province, stateId ? stateBySubject.get(stateId) || null : null, source, observedAt);
        if (textSave) rows.entryRows(out, streamId, revision, subjectId, province.fields, 0, rawId, 'province', source, observedAt, raw);
        flush();
      }
    }

    const globalSubject = 'global';
    subjectRows.push([streamId, globalSubject, 'global', 'global', null, '全局', null, null, null, revision, revision, 'present']);
    rows.campaignRows(out, streamId, revision, save, observedAt);
    if (textSave) {
      // Text saves name every field, so the save header and the other top-level
      // sections are published on the global subject as global.<path>. Their bytes
      // are in the archived save (snapshots.raw_save_content_id).
      rows.entryRows(out, streamId, revision, globalSubject, save.header, 0, null, 'global', `save:${sha}:header`, observedAt);
      for (const section of save.globalSections || []) {
        rows.entryRows(out, streamId, revision, globalSubject, section.entries, 0, null, 'global', `save:${sha}:${section.key}`, observedAt, section.raw);
      }
    }
    flush();
    stored = write.end();

    const sections = (save.sections || []).map((s) => ({ key: s.key, keyId: s.keyId, type: s.type, status: s.status, rawStart: s.rawStart, rawEnd: s.rawEnd }));
    const archiveSource = meta.archive?.id !== sha ? `save:${sha}:viewer` : `save:${sha}`;
    const archiveId = meta.archive ? this.content.putFromWorker(meta.archive, { contentType: 'text/plain; charset=utf-8', source: archiveSource }).contentId : null;
    {
      this.db
        .prepare(
          `INSERT INTO snapshots(stream_id, revision, snapshot_id, game_time, observed_at, source_file, source_size, source_mtime_ms, source_sha256, player_tag, version, save_version, f32_width, states_count, provinces_count, countries_count, sections_json, raw_save_content_id, reader)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          streamId,
          revision,
          snapshotId,
          gameTime,
          observedAt,
          meta.sourceFile || null,
          meta.sourceSize || null,
          meta.sourceMtimeMs || null,
          sha,
          save.playerTag || null,
          save.version || null,
          save.saveVersion == null ? null : save.saveVersion,
          save.f32Width || null,
          save.stateCount || null,
          save.provinceCount || null,
          save.countryCount || null,
          JSON.stringify(sections),
          archiveId,
          save.reader || null
        );
      for (const row of subjectRows) {
        this.insertSubject.run(...row);
      }
      this.writeCatalogue(streamId, batch.catalogue, false);
      this.db
        .prepare(
          `INSERT INTO imports(stream_id, source_sha256, source_file, revision, status, error, parsed_at)
           VALUES (?, ?, ?, ?, 'complete', NULL, ?)
           ON CONFLICT(stream_id, source_sha256) DO UPDATE SET revision = excluded.revision, status = 'complete', parsed_at = excluded.parsed_at`
        )
        .run(streamId, sha, meta.sourceFile || null, revision, observedAt);
      setMeta(this.db, 'latestSnapshotRevision', String(revision));
      this.setBaseline(streamId, revision, save, archiveId);
    }
      this.db.exec('COMMIT');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw e;
    }

    const changes = stored.stored || stored.ended ? this.diff(streamId, revision, previous ? Number(previous.revision) : null) : 0;
    const checkpointId = `cp_${hashId(`${streamId}|save|${revision}|${sha}`)}`;
    this.addSaveCheckpoint(streamId, checkpointId, revision, gameTime, observedAt, sha, this.events.latestSeq(streamId));
    this.log(`snapshot ${streamId} rev ${revision} imported: ${stored.readings} readings (${stored.stored} new values, ${stored.unchanged} unchanged, ${stored.ended} ended), ${changes} save pairs`);
    return { skipped: false, mode: 'full', revision, readings: stored.readings, stored: stored.stored, unchanged: stored.unchanged, ended: stored.ended, changes, checkpointId };
  }

  // Applies a save diff (saveDiff.js) worked out against the stream's baseline
  // snapshot. Every ended value must be a current one and every new record must have
  // none, otherwise the stream no longer holds what the baseline save produced: the
  // transaction rolls back with a save_diff_mismatch error and the caller imports the
  // save in full.
  ingestDiff(streamId, save, diff, meta) {
    const sha = meta.sourceSha256;
    const existing = this.db.prepare('SELECT revision FROM imports WHERE stream_id = ? AND source_sha256 = ? AND status = ?').get(streamId, sha, 'complete');
    if (existing) return { skipped: true, revision: Number(existing.revision) };
    const prior = this.db.prepare('SELECT MAX(revision) AS revision FROM snapshots WHERE stream_id = ?').get(streamId);
    const latest = Number(prior && prior.revision ? prior.revision : 0);
    if (latest !== Number(diff.baselineRevision)) throw diffMismatch('baseline_not_latest', { latest, baseline: diff.baselineRevision });
    const revision = latest + 1;
    const observedAt = meta.observedAt || new Date().toISOString();
    const snapshotId = `${streamId}:${sha}`;
    const gameTime = save.date ? save.date.gameTime : null;
    const stmt = this.writer.stmt;
    const result = { readings: diff.stats.rowsB, stored: 0, unchanged: diff.stats.unchanged, ended: 0 };
    const ms = {};
    let tick = Date.now();
    const lap = (k) => {
      const now = Date.now();
      ms[k] = now - tick;
      tick = now;
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const c of diff.contents) this.content.putFromWorker(c, { contentType: c.contentType, source: c.source });
      lap('contents');
      for (const id of diff.ends) {
        if (Number(this.endCurrent.run(revision, streamId, id).changes) !== 1) throw diffMismatch('ended_value_not_current', id);
        result.ended += 1;
      }
      for (const r of diff.inserts) {
        if (r[15] && this.currentRecord.get(streamId, r[0])) throw diffMismatch('new_record_already_current', r[0]);
        stmt.insert.run(streamId, revision, r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], observedAt, r[12], r[13], r[14]);
        result.stored += 1;
      }
      lap('values');
      const present = new Set(['global']);
      const subjectRows = [];
      for (const [kind, key, rawId] of diff.subjects) {
        if (kind === 'country') {
          const subjectId = subjectIdFor('country', key);
          present.add(subjectId);
          subjectRows.push([streamId, subjectId, 'country', key, key, this.subjectName('country', key, key), null, null, rawId, revision, revision, 'present']);
        } else if (kind === 'state') {
          const id = Number(key);
          const subjectId = subjectIdFor('state', id);
          present.add(subjectId);
          subjectRows.push([streamId, subjectId, 'state', String(id), null, this.subjectName('state', id), null, null, rawId, revision, revision, 'present']);
        } else {
          const id = Number(key);
          const subjectId = subjectIdFor('province', id);
          const stateId = this.stateForProvince(id);
          present.add(subjectId);
          subjectRows.push([streamId, subjectId, 'province', String(id), null, this.subjectName('province', id), stateId ? subjectIdFor('state', stateId) : null, null, rawId, revision, revision, 'present']);
        }
      }
      subjectRows.push([streamId, 'global', 'global', 'global', null, '全局', null, null, null, revision, revision, 'present']);
      // A subject the new save no longer has was read from the baseline save and its
      // values ended above; a value still current here was not in the baseline.
      for (const { subject_id: subjectId } of stmt.knownSubjects.all(streamId)) {
        if (present.has(subjectId)) continue;
        if (Number(stmt.endSubject.run(revision, streamId, subjectId).changes)) throw diffMismatch('gone_subject_still_current', subjectId);
      }
      lap('subjects');
      const sections = (save.sections || []).map((s) => ({ key: s.key, keyId: s.keyId, type: s.type, status: s.status, rawStart: s.rawStart, rawEnd: s.rawEnd }));
      const archiveId = meta.archive ? this.content.putFromWorker(meta.archive, { contentType: 'text/plain; charset=utf-8', source: `save:${sha}` }).contentId : null;
      this.db
        .prepare(
          `INSERT INTO snapshots(stream_id, revision, snapshot_id, game_time, observed_at, source_file, source_size, source_mtime_ms, source_sha256, player_tag, version, save_version, f32_width, states_count, provinces_count, countries_count, sections_json, raw_save_content_id, reader)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(streamId, revision, snapshotId, gameTime, observedAt, meta.sourceFile || null, meta.sourceSize || null, meta.sourceMtimeMs || null, sha,
          save.playerTag || null, save.version || null, save.saveVersion == null ? null : save.saveVersion, save.f32Width || null,
          save.stateCount || null, save.provinceCount || null, save.countryCount || null, JSON.stringify(sections), archiveId, save.reader || null);
      lap('archive');
      for (const row of subjectRows) this.insertSubject.run(...row);
      this.writeCatalogue(streamId, diff.kinds.map((c) => [c.kind, c]), true);
      lap('catalogue');
      this.db
        .prepare(
          `INSERT INTO imports(stream_id, source_sha256, source_file, revision, status, error, parsed_at)
           VALUES (?, ?, ?, ?, 'complete', NULL, ?)
           ON CONFLICT(stream_id, source_sha256) DO UPDATE SET revision = excluded.revision, status = 'complete', parsed_at = excluded.parsed_at`
        )
        .run(streamId, sha, meta.sourceFile || null, revision, observedAt);
      setMeta(this.db, 'latestSnapshotRevision', String(revision));
      this.setBaseline(streamId, revision, save, archiveId);
      this.db.exec('COMMIT');
      lap('commit');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw e;
    }
    const changes = result.stored || result.ended ? this.diff(streamId, revision, latest || null) : 0;
    lap('broadcast');
    const checkpointId = `cp_${hashId(`${streamId}|save|${revision}|${sha}`)}`;
    this.addSaveCheckpoint(streamId, checkpointId, revision, gameTime, observedAt, sha, this.events.latestSeq(streamId));
    lap('checkpoint');
    this.log(`snapshot ${streamId} rev ${revision} imported by diff against rev ${latest}: read ${diff.stats.readSubjects} of ${diff.stats.subjects} subjects, ${result.stored} new values, ${result.ended} ended, ${changes} save pairs`);
    return { skipped: false, mode: 'diff', revision, readings: result.readings, stored: result.stored, unchanged: result.unchanged, ended: result.ended, changes, checkpointId, diffStats: diff.stats, ms };
  }

  // See readingRows.entryRows.
  addVariables(batch, streamId, revision, subjectId, entries, objectStart, rawContentId, fieldPrefix, source, observedAt, rawBytes = null) {
    for (const row of rows.entryRows([], streamId, revision, subjectId, entries, objectStart, rawContentId, fieldPrefix, source, observedAt, rawBytes)) {
      this.addReading(batch, row);
    }
  }

  stateForProvince(provinceId) {
    // The indexer's province->state map is authoritative and is loaded by the bridge.
    return this.provinceToState ? this.provinceToState.get(Number(provinceId)) || null : null;
  }

  // 每份新存档只登记比较哪两版。明细和面板广播都从同一份读数变化算。
  // 同时从两份存档里游戏自己的记录算出这段时间的事件、国策、决议（saveEvents.js），
  // 算的结果（或跳过、出错的原因）记在这条比较记录里。
  diff(streamId, revision, previousRevision) {
    if (!previousRevision) return 0;
    const snapshot = this.db.prepare('SELECT game_time, observed_at FROM snapshots WHERE stream_id = ? AND revision = ?')
      .get(streamId, revision);
    let found;
    try {
      found = saveEvents({ db: this.db, definitions: this.definitionIndex(), loc: this.loc, streamId, fromRevision: previousRevision, toRevision: revision });
    } catch (e) {
      this.log(`save events ${streamId} ${previousRevision}->${revision} failed: ${e.stack || e.message}`);
      found = { events: [], summary: { status: 'failed', fromRevision: previousRevision, toRevision: revision, error: e.message } };
    }
    this.events.addMany(streamId, [...found.events, {
      recordId: 'save_pair_' + hashId([streamId, previousRevision, revision].join('|')),
      category: 'diff', kind: 'save_pair',
      gameTime: snapshot.game_time, observedAt: snapshot.observed_at,
      title: '比较两份存档', source: 'save_diff',
      payload: { changes: { streamId, fromRevision: previousRevision, toRevision: revision, groupBy: 'panel' }, saveEvents: found.summary },
    }]);
    const s = found.summary;
    this.log(`save events ${streamId} ${previousRevision}->${revision}: ${s.status}${s.reason ? ` (${s.reason})` : ''} ${JSON.stringify(s.counts ? s.counts.written : {})}`);
    return 1;
  }

  // Titles of events, focuses and decisions of the current playset (built by the bridge).
  definitionIndex() {
    if (!this.definitions) this.definitions = new DefinitionIndex(this.playset, this.config, this.db, this.content, this.loc);
    return this.definitions;
  }

  addSaveCheckpoint(streamId, checkpointId, revision, gameTime, observedAt, sha, throughSeq) {
    const completeness = {
      snapshot: 'available',
      logCursor: 'bound_at_publish',
      pauseSignal: 'not_applicable',
      status: 'complete',
    };
    this.db
      .prepare(
        `INSERT OR IGNORE INTO checkpoints
         (checkpoint_id, stream_id, kind, game_time, captured_at, source, through_seq, snapshot_revision, snapshot_observed_at, status, completeness_json, evidence_json)
         VALUES (?, ?, 'save', ?, ?, 'save_file', ?, ?, ?, 'complete', ?, ?)`
      )
      .run(
        checkpointId,
        streamId,
        gameTime,
        observedAt,
        throughSeq,
        revision,
        observedAt,
        JSON.stringify(completeness),
        JSON.stringify({ sourceSha256: sha, source: 'save_file' })
      );
  }
}

module.exports = { SnapshotIngestor, recordIdFor, fieldIdFor, changeKind, hashId, jsonValue, ROW_RULES };
