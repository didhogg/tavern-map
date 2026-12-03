'use strict';

// Telemetry lines in game.log → bridge data.
//
//   HOI4LIVE ...    HOI4 Live Tools telemetry (generated mod hoi4live_telemetry):
//                   the player's numbers every in-game day and a world summary
//                   every week, as JSON members.
//
// (An in-game "follow" button was tried and works, but game follow was dropped
// by the user on 2026-12-02; TAVERNMAP lines are ignored.)
//
// Every line is kept as a record of the campaign's telemetry stream
// (<save stream>~telemetry). Observations from different game hours remain
// separate even when they share the same day counter.
//
// Field identities come from the generated mod's own localisation templates
// (code → [?dynamic_variable] or [Scope.Function]); the only fixed knowledge
// here is which member names the subject of each record kind, mirroring the
// HOI4 Live Tools parser.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { transaction, diagnostic } = require('./db');
const { hashId } = require('./ingest');
const { ReadingWriter } = require('./readingStore');
const { fieldKind } = require('./readingRows');

const TELEMETRY_MOD = 'hoi4live_telemetry';
const SUFFIX = '~telemetry';
const HEAD = new Set(['k', 'v', 'g', 't', 'n']);
// record kind → [subject kind, member holding the subject id]
const SUBJECT_OF = {
  day: ['country', 't'], pol: ['country', 't'], fac: ['country', 't'], subject: ['country', 't'],
  res: ['country', 't'], eq: ['country', 't'], watch: ['country', 't'], kt: ['country', 't'], rs: ['country', 't'],
  fb: ['country', 't'], fc: ['country', 't'], fp: ['country', 't'], fe: ['country', 't'],
  war: ['country', 'e'], wc: ['country', 'c'],
  st: ['state', 's'], front: ['state', 's'], lost: ['state', 's'],
  wld: ['global', null],
};
const TECH_FIELD = { kt: 'known_technology', rs: 'researching_technology' };
// The focus batch of one day: fb (tree, total), fc (completed fid), fp (fid, progress
// decile `low`), fe (counts). Indices point into the generation's manifest `focuses`
// ({tree: [focus ids]}, in the order the generator numbered them). Accepted only as a
// whole, by the same rules as the HOI4 Live Tools FocusLedger; otherwise not stored.
const FOCUS_KINDS = new Set(['fb', 'fc', 'fp', 'fe']);
const FOCUS_FIELDS = ['country.telemetry.focus_completed@', 'country.telemetry.focus_progress@'];

function focusBatch(records, focuses) {
  const batch = records.filter((r) => FOCUS_KINDS.has(r.kind));
  if (!batch.length) return null;
  const get = (r, key) => (r.members.find(([k]) => k === key) || [])[1];
  const int = (v) => (v != null && /^-?\d+$/.test(String(v)) ? Number(v) : null);
  const reject = (reason) => ({ ok: false, reason, records: batch.length });
  const names = focuses && typeof focuses === 'object' ? Object.keys(focuses) : [];
  const begins = batch.filter((r) => r.kind === 'fb');
  const ends = batch.filter((r) => r.kind === 'fe');
  if (begins.length !== 1 || ends.length !== 1) return reject('batch_markers');
  const tag = get(begins[0], 't');
  const tree = int(get(begins[0], 'tree'));
  if (!tag || tree == null || tree < 0 || tree >= names.length) return reject('tree_index');
  const ids = focuses[names[tree]] || [];
  if (int(get(begins[0], 'total')) !== ids.length) return reject('tree_size');
  const completed = new Set();
  const progress = new Map();
  for (const r of batch) {
    if (get(r, 't') !== tag || int(get(r, 'tree')) !== tree) return reject('mixed_batch');
    if (r.kind !== 'fc' && r.kind !== 'fp') continue;
    const fid = int(get(r, 'fid'));
    if (fid == null || fid < 0 || fid >= ids.length) return reject('focus_index');
    const id = ids[fid];
    if (completed.has(id) || progress.has(id)) return reject('duplicate_focus');
    if (r.kind === 'fc') {
      completed.add(id);
    } else {
      const low = int(get(r, 'low'));
      if (low == null || low < 0 || low > 90 || low % 10) return reject('progress_band');
      progress.set(id, low);
    }
  }
  if (int(get(ends[0], 'completed')) !== completed.size || int(get(ends[0], 'progressed')) !== progress.size) return reject('batch_counts');
  return { ok: true, subjectId: `country:${tag}`, tree: names[tree], completed: [...completed], progress: [...progress] };
}

// Record kinds whose content comes from the lists a generation was made with
// (resources, equipment, technologies, focus trees, watched names). From a
// generation made for another playset they are not stored.
const LIST_KINDS = new Set(['res', 'eq', 'kt', 'rs', 'fb', 'fc', 'fp', 'fe', 'watch']);

// `"a":1,"b":"x"` → [["a","1"], ["b","x"]] keeping printed text, order and duplicates.
function members(body) {
  const out = [];
  const re = /"([^"\\]+)":(?:"((?:[^"\\]|\\.)*)"|([^,"]*))(?=,"|$)/g;
  let m;
  while ((m = re.exec(body))) {
    if (m[2] != null) out.push([m[1], m[2].replace(/\\(["\\])/g, '$1'), true]);
    else out.push([m[1], m[3].trim(), false]);
  }
  return out;
}

function parseCompanion(body) {
  const text = String(body || '').trim();
  let tag = null;
  if (text.startsWith('HOI4LIVE ')) tag = 'HOI4LIVE';
  if (!tag) return null;
  let inner = text.slice(tag.length + 1).trim();
  if (inner.startsWith('{') && inner.endsWith('}')) inner = inner.slice(1, -1);
  const list = members(inner);
  const kind = (list.find(([k]) => k === 'k') || [])[1];
  if (!kind) return null;
  return { source: tag, kind, members: list };
}

function readTemplates(userDataDir) {
  return readTemplatesFrom(path.join(userDataDir || '', 'mod', TELEMETRY_MOD));
}

// Templates of one generation: the mod folder or its archived copy
// (src/v2/telemetryMod.js). `source` = the playset it was generated for, when known.
function readTemplatesFrom(dir) {
  let manifest = null;
  let source = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, `${TELEMETRY_MOD}.json`), 'utf8'));
  } catch {
    manifest = null;
  }
  try {
    source = JSON.parse(fs.readFileSync(path.join(dir, 'tavernmap-source.json'), 'utf8'));
    if (!manifest || source.generation !== manifest.generation) source = null;
  } catch {
    source = null;
  }
  const byKind = new Map();
  let text = '';
  try {
    text = fs.readFileSync(path.join(dir, 'localisation', 'english', `${TELEMETRY_MOD}_l_english.yml`), 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return { manifest, source, byKind, generation: manifest ? manifest.generation : null };
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*hoi4live_tlm_\w+:\d*\s*"(.*)"\s*$/.exec(line);
    if (!m) continue;
    const parsed = parseCompanion(m[1].replace(/\\"/g, '"'));
    if (!parsed || parsed.source !== 'HOI4LIVE') continue;
    const merged = byKind.get(parsed.kind) || new Map();
    for (const [code, expr] of parsed.members) if (!merged.has(code)) merged.set(code, expr);
    byKind.set(parsed.kind, merged);
  }
  return { manifest, source, byKind, generation: manifest ? manifest.generation : null };
}

// Field identity for one member of a record, from its template expression.
function fieldFor(recordKind, code, expr, subjectKind, subjectKey) {
  if (code.startsWith('var.')) return { subject: null, field: `${subjectKind}.variable.${code.slice(4)}` };
  if (code.startsWith('gvar.')) return { subject: 'global', field: `global.variable.${code.slice(5)}` };
  if (code.startsWith('flag.')) return { subject: null, field: `${subjectKind}.flag.${code.slice(5)}` };
  if (code.startsWith('gflag.')) return { subject: 'global', field: `global.flag.${code.slice(6)}` };
  const own = `${subjectKind}.telemetry.${recordKind}.${code}`;
  const dyn = /^\[\?([^|\]]+)(?:\|[^\]]*)?\]$/.exec(expr || '');
  if (dyn) {
    const name = dyn[1];
    if (name.startsWith('global.')) return { subject: 'global', field: `global.dyn.${name.slice(7)}` };
    if (/^hoi4live_/.test(name)) return { subject: null, field: own };
    return { subject: null, field: `${subjectKind}.dyn.${name}` };
  }
  const loc = /^\[([A-Za-z_][\w.]*)\]$/.exec(expr || '');
  if (loc) {
    const [scope, ...rest] = loc[1].split('.');
    const selfScope = scope === 'THIS' || (scope === 'ROOT' && subjectKey === 't');
    if (selfScope && rest.length) return { subject: null, field: `${subjectKind}.loc.${rest.join('.')}` };
  }
  return { subject: null, field: own };
}

function valueOf(raw, quoted) {
  if (quoted) return { valueType: 'quoted', valueText: raw, valueJson: raw };
  if (/^-?\d+$/.test(raw)) return { valueType: 'integer', valueText: raw, valueJson: raw };
  if (/^-?\d*\.\d+$/.test(raw)) return { valueType: 'decimal', valueText: raw, valueJson: raw };
  return { valueType: 'unquoted', valueText: raw, valueJson: raw };
}

class TelemetryStore {
  constructor(config, db, eventStore, options = {}) {
    this.config = config;
    this.db = db;
    this.events = eventStore;
    this.log = options.log || (() => {});
    this.onPauseState = options.onPauseState || (() => {});
    // generation → folder holding its templates (mod folder or archive); see telemetryMod.js
    this.templateDirFor = options.templateDirFor || (() => null);
    this.templates = null;
    this.templatesByGeneration = new Map();
    this.writeGate = options.writeGate;
    this.onPublished = options.onPublished || (() => {});
    this.playsetId = null;
    this.skippedForeign = 0;
    this.focusRejected = 0;
    this.pending = new Map();
    this.flushTimer = null;
    this.idleMs = Number(config.telemetryIdleFlushMs) > 0 ? Number(config.telemetryIdleFlushMs) : 3000;
    this.pauseAfterMs = Number(config.telemetryPauseAfterMs) > 0 ? Number(config.telemetryPauseAfterMs) : 60000;
    this.processName = config.gameProcessName || 'hoi4.exe';
    this.saveStreamId = null;
    this.reset = 0;
    this.lastN = null;
    this.lastGeneration = null;
    this.latest = null; // { streamId, revision, n, gameTime, generation, at }
    this.lastDayAdvanceAt = null;
    this.records = 0;
    this.follow = null;
    this.gameRunning = null;
    this.pauseState = 'unknown';
    this.processTimer = null;
    // A telemetry day is a partial snapshot: values it does not mention keep their
    // last observation (weekly records are not repeated every day).
    this.writer = new ReadingWriter(db);
    // One catalogue row per field kind (focus_completed@* for every focus), as for
    // saves; count = observations of that kind.
    this.upsertCatalogue = db.prepare(
      `INSERT INTO catalogue(stream_id, field_id, subject_kind, original_key, display_name, group_name, value_type, unit, format, scope, language, source, first_seen, last_seen, count, status, sample_json)
       VALUES (?, ?, ?, ?, NULL, 'telemetry', ?, NULL, ?, ?, ?, ?, ?, ?, 1, 'present', ?)
       ON CONFLICT(stream_id, field_id) DO UPDATE SET last_seen = excluded.last_seen, count = catalogue.count + 1,
         value_type = excluded.value_type, sample_json = excluded.sample_json`
    );
  }

  streamFor(saveStreamId) {
    return `${saveStreamId}${SUFFIX}${this.reset ? `-r${this.reset}` : ''}`;
  }

  ensureStream(saveStreamId) {
    this.saveStreamId = saveStreamId;
    const streamId = this.streamFor(saveStreamId);
    const base = this.db.prepare('SELECT game_unique_id, playset_id, language FROM streams WHERE stream_id = ?').get(saveStreamId) || {};
    this.events.ensureStream(streamId, { baseStreamId: saveStreamId, gameUniqueId: base.game_unique_id || null, playsetId: base.playset_id || null, language: base.language || null });
    return streamId;
  }

  loadTemplates(force = false) {
    if (!this.templates || force) {
      if (this.config.inputMode === 'shared') {
        const directory = this.templateDirFor();
        this.templates = directory ? readTemplatesFrom(directory) : { generation: null, byKind: new Map() };
      } else this.templates = readTemplates(this.config.userDataDir);
      this.templatesByGeneration.clear();
    }
    return this.templates;
  }

  setPlayset(playsetId) {
    this.playsetId = playsetId || null;
  }

  // Templates of the generation that wrote a day (its `g`), falling back to the mod folder's.
  templatesFor(generation) {
    const current = this.loadTemplates();
    if (!generation || generation === current.generation) return current;
    if (!this.templatesByGeneration.has(generation)) {
      const dir = this.templateDirFor(generation);
      const found = dir ? readTemplatesFrom(dir) : null;
      this.templatesByGeneration.set(generation, found && found.generation === generation ? found : null);
    }
    return this.templatesByGeneration.get(generation) || current;
  }

  // Called by the log watcher for a companion line; returns an event for the telemetry stream.
  eventFor(parsed, ctx) {
    if (!this.saveStreamId) return null;
    const value = (key) => (parsed.members.find(([k]) => k === key) || [])[1];
    const n = value('n');
    // An older save was loaded when the day counter goes back within one log
    // generation: later values belong to a new timeline, so they go to a new
    // telemetry stream. Decided here, before the record is stored, so the
    // record and its day revision always share a stream.
    const day = n == null ? null : Number(n);
    if (parsed.source === 'HOI4LIVE' && SUBJECT_OF[parsed.kind] && Number.isSafeInteger(day)) {
      if (this.parseGeneration === ctx.generation && this.parseLastN != null && day < this.parseLastN) {
        this.reset += 1;
        this.log(`telemetry day counter went back (${this.parseLastN} -> ${day}); new stream ${this.streamFor(this.saveStreamId)}`);
      }
      this.parseLastN = day;
      this.parseGeneration = ctx.generation;
    }
    const streamId = this.streamFor(this.saveStreamId);
    if (!this.ensured) this.ensured = new Set();
    if (!this.ensured.has(streamId)) {
      this.ensureStream(this.saveStreamId);
      this.ensured.add(streamId);
    }
    const subjects = new Set();
    const t = value('t');
    if (t && /^[A-Z0-9]{3}$/.test(t)) subjects.add(`country:${t}`);
    const def = SUBJECT_OF[parsed.kind];
    if (def && def[1] && def[1] !== 't') {
      const id = value(def[1]);
      if (id) subjects.add(def[0] === 'state' ? `state:${id}` : `country:${id}`);
    }
    const kind = `telemetry_${parsed.kind}`;
    return {
      streamId,
      event: {
        recordId: `tlm_${hashId(`${ctx.generation}|${ctx.rawStart}|${ctx.rawEnd}`, 32)}`,
        category: 'telemetry',
        kind,
        gameTime: ctx.gameTime,
        observedAt: new Date().toISOString(),
        title: kind,
        source: 'game_log',
        payload: {
          raw: { contentId: ctx.contentId, length: ctx.length, start: ctx.rawStart, end: ctx.rawEnd, generation: ctx.generation },
          log: { clock: ctx.clock, gameDateRaw: ctx.gameDateRaw },
          companion: { source: parsed.source, kind: parsed.kind, n: n == null ? null : Number(n), streamId, members: parsed.members },
        },
        contentId: ctx.contentId,
        logGeneration: ctx.generation,
        rawStart: ctx.rawStart,
        rawEnd: ctx.rawEnd,
        subjectIds: [...subjects],
      },
    };
  }

  // Events committed by the log watcher (telemetry stream records).
  onCommitted(events) {
    for (const event of events) {
      const companion = event.payload && event.payload.companion;
      if (!companion || companion.source !== 'HOI4LIVE') continue;
      this.records += 1;
      if (!SUBJECT_OF[companion.kind] || !Number.isSafeInteger(companion.n)) continue;
      const generation = event.logGeneration || '';
      const streamId = companion.streamId || this.streamFor(this.saveStreamId);
      const key = `${streamId}|${generation}|${companion.n}|${event.gameTime}`;
      if (key !== this.newestKey && (this.lastN == null || companion.n !== this.lastN || this.lastGeneration !== generation || streamId !== this.lastStream)) {
        this.lastDayAdvanceAt = Date.now();
      }
      this.newestKey = key;
      this.lastN = companion.n;
      this.lastGeneration = generation;
      this.lastStream = streamId;
      const group = this.pending.get(key) || { streamId, generation, n: companion.n, gameTime: event.gameTime, records: [] };
      group.records.push({ kind: companion.kind, members: companion.members, rawEnd: event.rawEnd, observedAt: event.observedAt });
      this.pending.set(key, group);
    }
    this.flush(false);
    if (this.pending.size) {
      clearTimeout(this.flushTimer);
      this.flushTimer = setTimeout(() => this.flush(true), this.idleMs);
      if (this.flushTimer.unref) this.flushTimer.unref();
    }
    this.updatePauseState();
  }

  // 保存已收完的游戏时刻。等到日志空闲时也保存最后一批。
  flush(all) {
    if (this.writeGate?.busy) {
      if (!this.flushWaiting) {
        this.flushWaiting = true;
        this.writeGate.whenIdle(() => {
          this.flushWaiting = false;
          this.flush(true);
          this.updatePauseState();
        }).catch((error) => this.log('补读遥测失败 ' + error.message));
      }
      return;
    }
    for (const [key, group] of [...this.pending]) {
      if (key === this.newestKey && !all) continue;
      this.pending.delete(key);
      try {
        this.materialize(group);
      } catch (e) {
        this.log(`telemetry materialize failed: ${e.message}`);
        diagnostic(this.db, 'telemetry', 'materialize_failed', e.message, { n: group.n });
      }
    }
  }

  materialize(group) {
    const throughRawEnd = group.records.at(-1).rawEnd;
    const batchId = `${group.streamId}:${group.generation}:${group.n}`;
    const snapshotId = `${batchId}:${group.gameTime}:${throughRawEnd}`;
    if (this.db.prepare('SELECT 1 FROM snapshots WHERE snapshot_id = ?').get(snapshotId)) return false;
    const prior = this.db.prepare('SELECT observed_at FROM snapshots WHERE snapshot_id = ?').get(batchId);
    if (prior && group.records.every((record) => record.observedAt <= prior.observed_at)) return false;

    const latest = this.db.prepare("SELECT game_time FROM snapshots WHERE stream_id = ? AND source_file = 'game.log' ORDER BY revision DESC LIMIT 1")
      .get(group.streamId);
    // 旧的缺批仍可从原始事件取出。它们不能排到新读数之后并变成当前值。
    if (latest?.game_time && group.gameTime < latest.game_time) return false;
    if (latest?.game_time === group.gameTime) {
      // 同一个游戏时刻可能分多次写日志。从原文补齐同批前半段，再核对成套的国策记录。
      group.records = this.db.prepare("SELECT payload_json, raw_end, observed_at FROM events"
        + " WHERE stream_id = ? AND log_generation = ? AND game_time = ? AND category = 'telemetry'"
        + " AND json_extract(payload_json, '$.companion.n') = ? AND raw_end <= ? ORDER BY seq")
        .all(group.streamId, group.generation, group.gameTime, group.n, throughRawEnd).flatMap((row) => {
          const companion = JSON.parse(row.payload_json).companion;
          return companion?.source === 'HOI4LIVE' && SUBJECT_OF[companion.kind]
            ? [{ kind: companion.kind, members: companion.members, rawEnd: row.raw_end, observedAt: row.observed_at }] : [];
        });
    }
    // Every `day` line names the mod generation the running game loaded.
    const day = group.records.find((r) => r.kind === 'day');
    const lineGeneration = day ? (day.members.find(([k]) => k === 'g') || [])[1] || null : null;
    const templates = this.templatesFor(lineGeneration);
    const techs = templates.manifest && Array.isArray(templates.manifest.techs) ? templates.manifest.techs : [];
    // A generation made for another playset lists that playset's technologies,
    // resources and focus trees: keep only the engine's general numbers.
    const foreign = Boolean(templates.source && templates.source.playsetId && this.playsetId && templates.source.playsetId !== this.playsetId);
    const records = foreign ? group.records.filter((r) => !LIST_KINDS.has(r.kind)) : group.records;
    const skipped = group.records.length - records.length;
    if (skipped) this.skippedForeign += skipped;
    const focus = focusBatch(records, templates.manifest ? templates.manifest.focuses : null);
    if (focus && !focus.ok) this.focusRejected += 1;
    const generic = focus ? records.filter((r) => !FOCUS_KINDS.has(r.kind)) : records;
    const observedAt = new Date().toISOString();
    transaction(this.db, () => {
      // 同一事务保存快照和它的读数。
      let revision;
      {
        const prior = this.db.prepare('SELECT MAX(revision) AS revision FROM snapshots WHERE stream_id = ?').get(group.streamId);
        revision = Number(prior && prior.revision ? prior.revision : 0) + 1;
        const kinds = {};
        for (const r of group.records) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
        const player = (group.records.find((r) => r.kind === 'day') || group.records[0]).members.find(([k]) => k === 't');
        this.db.prepare(
          `INSERT INTO snapshots(stream_id, revision, snapshot_id, game_time, observed_at, source_file, source_size, source_mtime_ms, source_sha256, player_tag, version, save_version, f32_width, states_count, provinces_count, countries_count, sections_json, raw_save_content_id)
           VALUES (?, ?, ?, ?, ?, 'game.log', NULL, NULL, NULL, ?, ?, ?, NULL, NULL, NULL, NULL, ?, NULL)`
        ).run(group.streamId, revision, snapshotId, group.gameTime, observedAt, player ? player[1] : null,
          templates.generation || null, templates.manifest ? templates.manifest.schema || null : null,
          JSON.stringify([{
            key: 'telemetry', n: group.n, logGeneration: group.generation, throughRawEnd, kinds, modGeneration: lineGeneration,
            ...(foreign ? { modGeneratedFor: templates.source.playsetId, skippedKinds: [...new Set(group.records.filter((r) => LIST_KINDS.has(r.kind)).map((r) => r.kind))] } : {}),
            ...(focus ? { focus: focus.ok ? { tree: focus.tree, completed: focus.completed.length, progressing: focus.progress.length } : { rejected: focus.reason } } : {}),
          }]));
      }
      const write = this.writer.begin(group.streamId, revision, { complete: false });
      const ordinals = new Map();
      if (focus && focus.ok) {
        const put = (field, valueType, text, json) => {
          write.put({
            subject_id: focus.subjectId, field_id: field, entry_ordinal: 0, key_raw: null, value_type: valueType,
            value_text: text, value_json: JSON.stringify(json), raw_value: text,
            source: `telemetry:${group.generation}:${group.n}:focus`, status: 'present', observed_at: observedAt,
          });
          this.upsertCatalogue.run(group.streamId, fieldKind(field), 'country', null, valueType, null, 'country', this.config.language || null,
            'telemetry:focus', observedAt, observedAt, JSON.stringify([{ valueType, valueText: text }]));
        };
        put('country.telemetry.focus_tree', 'quoted', focus.tree, focus.tree);
        for (const id of focus.completed) put(`country.telemetry.focus_completed@${id}`, 'unquoted', 'yes', true);
        for (const [id, low] of focus.progress) {
          put(`country.telemetry.focus_progress@${id}`, 'quoted', `(${low / 100}, ${(low + 10) / 100}]`, { lowerExclusive: low / 100, upperInclusive: (low + 10) / 100 });
        }
        // The batch lists the whole current tree: focuses it no longer lists are over.
        write.endUnmentioned(focus.subjectId, FOCUS_FIELDS);
      }
      for (const record of generic) {
        const [subjectKind, idKey] = SUBJECT_OF[record.kind];
        const memberValue = (key) => (record.members.find(([k]) => k === key) || [])[1];
        const subjectBase = subjectKind === 'global' ? 'global'
          : subjectKind === 'state' ? `state:${memberValue(idKey)}` : `country:${memberValue(idKey)}`;
        if (/undefined|null|:$/.test(subjectBase)) continue;
        const exprs = templates.byKind.get(record.kind) || new Map();
        for (const [code, raw, quoted] of record.members) {
          if (HEAD.has(code) || code === idKey) continue;
          let field;
          let subjectId = subjectBase;
          let text = raw;
          if (TECH_FIELD[record.kind] && code === 'tid') {
            field = `country.telemetry.${TECH_FIELD[record.kind]}`;
            const index = Number(raw);
            text = Number.isSafeInteger(index) && techs[index] ? techs[index] : raw;
          } else {
            const mapped = fieldFor(record.kind, code, exprs.get(code), subjectKind, idKey);
            field = mapped.field;
            if (mapped.subject === 'global') subjectId = 'global';
          }
          const okey = `${subjectId}|${field}`;
          const ordinal = ordinals.get(okey) || 0;
          ordinals.set(okey, ordinal + 1);
          const value = TECH_FIELD[record.kind] && code === 'tid' ? valueOf(text, true) : valueOf(text, quoted);
          write.put({
            subject_id: subjectId, field_id: field, entry_ordinal: ordinal, key_raw: code, value_type: value.valueType,
            value_text: value.valueText, value_json: JSON.stringify(value.valueJson), raw_value: raw,
            source: `telemetry:${group.generation}:${group.n}:${record.kind}`, status: 'present', observed_at: observedAt,
          });
          this.upsertCatalogue.run(group.streamId, fieldKind(field), subjectId.split(':')[0], fieldKind(code), value.valueType,
            exprs.get(code) || null, subjectId.split(':')[0], this.config.language || null, `telemetry:${record.kind}`,
            observedAt, observedAt, JSON.stringify([{ valueType: value.valueType, valueText: value.valueText }]));
        }
      }
      write.end();
      this.latest = { streamId: group.streamId, revision, n: group.n, gameTime: group.gameTime, generation: templates.generation || null, at: observedAt };
    });
    this.onPublished(this.latest);
    return true;
  }

  // 补入保留了原文但还没发布的最新批次。
  rebuild(saveStreamId) {
    this.saveStreamId = saveStreamId;
    const known = this.db.prepare('SELECT stream_id FROM streams WHERE stream_id = ? OR stream_id LIKE ?')
      .all(`${saveStreamId}${SUFFIX}`, `${saveStreamId}${SUFFIX}-r%`).map((r) => r.stream_id);
    // Continue on the newest timeline of this campaign.
    this.reset = known.reduce((max, id) => {
      const m = /-r(\d+)$/.exec(id);
      return m ? Math.max(max, Number(m[1])) : max;
    }, 0);
    this.ensureStream(saveStreamId);
    const current = this.streamFor(saveStreamId);
    const streams = [...new Set([...known, current])];
    const lastDay = this.db.prepare(
      "SELECT log_generation, payload_json FROM events WHERE stream_id = ? AND category = 'telemetry' AND kind IN ('telemetry_day', 'telemetry_wld') ORDER BY seq DESC LIMIT 1"
    ).get(current);
    if (lastDay) {
      const companion = JSON.parse(lastDay.payload_json).companion || {};
      this.parseLastN = Number.isSafeInteger(companion.n) ? companion.n : null;
      this.parseGeneration = lastDay.log_generation;
    }
    let rebuilt = 0;
    for (const streamId of streams) {
      const rows = this.db.prepare(
        "SELECT game_time, log_generation, raw_end, observed_at, payload_json FROM events WHERE stream_id = ? AND category = 'telemetry' ORDER BY seq"
      ).all(streamId);
      const groups = new Map();
      for (const row of rows) {
        const companion = JSON.parse(row.payload_json).companion;
        if (!companion || companion.source !== 'HOI4LIVE') continue;
        if (!SUBJECT_OF[companion.kind] || !Number.isSafeInteger(companion.n)) continue;
        const key = `${row.log_generation}|${companion.n}|${row.game_time}`;
        const group = groups.get(key) || { streamId, generation: row.log_generation || '', n: companion.n, gameTime: row.game_time, records: [] };
        group.records.push({ kind: companion.kind, members: companion.members, rawEnd: row.raw_end, observedAt: row.observed_at });
        groups.set(key, group);
      }
      for (const group of groups.values()) {
        if (this.materialize(group)) rebuilt += 1;
      }
      const last = this.db.prepare('SELECT revision, game_time, observed_at, version, sections_json FROM snapshots WHERE stream_id = ? ORDER BY revision DESC LIMIT 1').get(streamId);
      if (last && (!this.latest || streamId === this.streamFor(saveStreamId))) {
        const meta = JSON.parse(last.sections_json || '[]')[0] || {};
        this.latest = { streamId, revision: Number(last.revision), n: meta.n == null ? null : meta.n, gameTime: last.game_time, generation: last.version, at: last.observed_at };
      }
    }
    // After a restart, the last day advance is when the newest telemetry record was
    // read, so a game that stayed paused is still recognised as paused.
    const newest = this.db.prepare(
      "SELECT MAX(observed_at) AS at FROM events WHERE stream_id = ? AND category = 'telemetry' AND kind = 'telemetry_day'"
    ).get(current);
    if (newest && newest.at && !this.lastDayAdvanceAt) this.lastDayAdvanceAt = Date.parse(newest.at);
    if (rebuilt) this.log(`telemetry rebuilt ${rebuilt} day revision(s)`);
    return rebuilt;
  }

  // ---- game process and pause inference ---------------------------------------------------
  startProcessWatch(intervalMs = 5000) {
    if (this.config.inputMode === 'shared' || this.processTimer || process.platform !== 'win32') return;
    const check = () => {
      execFile('tasklist', ['/FI', `IMAGENAME eq ${this.processName}`, '/NH', '/FO', 'CSV'], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
        if (!err) this.gameRunning = String(stdout || '').toLowerCase().includes(`"${this.processName.toLowerCase()}"`);
        this.updatePauseState();
      });
    };
    check();
    this.processTimer = setInterval(check, intervalMs);
    if (this.processTimer.unref) this.processTimer.unref();
  }

  stop() {
    clearInterval(this.processTimer);
    clearTimeout(this.flushTimer);
    this.processTimer = null;
    this.flush(true);
  }

  telemetryActive() {
    return Boolean(this.lastDayAdvanceAt) && this.gameRunning !== false;
  }

  updatePauseState() {
    if (this.writeGate?.busy) return this.pauseState;
    let state;
    if (this.gameRunning === false) state = 'not_running';
    else if (this.gameRunning == null) state = 'unknown';
    else if (!this.lastDayAdvanceAt) state = 'running_no_telemetry';
    else state = Date.now() - this.lastDayAdvanceAt > this.pauseAfterMs ? 'paused' : 'running';
    if (state !== this.pauseState) {
      const previous = this.pauseState;
      this.pauseState = state;
      try {
        this.onPauseState(state, previous, this.latest);
      } catch (e) {
        this.log(`pause state handler failed: ${e.message}`);
      }
    }
    return state;
  }

  pauseObservation() {
    if (this.config.inputMode === 'shared') return {
      status: 'unavailable', automaticAvailable: false, state: 'unknown', reason: 'shared_source_no_game_process',
    };
    const state = this.updatePauseState();
    const active = Boolean(this.lastDayAdvanceAt);
    return {
      status: active ? 'inferred' : 'unavailable',
      automaticAvailable: active,
      state,
      basis: 'telemetry_daily_records_and_game_process',
      pauseAfterMs: this.pauseAfterMs,
      gameProcess: this.gameRunning,
      lastDayAdvanceAt: this.lastDayAdvanceAt ? new Date(this.lastDayAdvanceAt).toISOString() : null,
      lastTelemetryGameTime: this.latest ? this.latest.gameTime : null,
      reason: active
        ? 'Inferred: the game process is running and the daily telemetry record has not advanced for pauseAfterMs. This is not a game-provided pause signal.'
        : 'No telemetry records yet. Enable the hoi4live_telemetry mod in the playset and load a game.',
    };
  }

  status() {
    const templates = this.loadTemplates();
    return {
      status: this.latest ? 'available' : templates.generation ? 'configured_waiting' : 'unavailable',
      streamId: this.saveStreamId ? this.streamFor(this.saveStreamId) : null,
      latestRevision: this.latest ? this.latest.revision : null,
      latestGameTime: this.latest ? this.latest.gameTime : null,
      latestDay: this.latest ? this.latest.n : null,
      modGeneration: templates.generation || null,
      runningGeneration: this.latest ? this.latest.generation : null,
      // Records of mod-specific lists not stored because the running game loaded a
      // telemetry mod generated for another playset (only general numbers kept).
      skippedFromOtherPlaysetGeneration: this.skippedForeign,
      // Focus batches not stored because they did not add up (markers, counts, indices).
      focusBatchesRejected: this.focusRejected,
      recordsThisSession: this.records,
      pendingDays: this.pending.size,
      timelineResets: this.reset,
    };
  }
}

module.exports = { TelemetryStore, parseCompanion, readTemplates, readTemplatesFrom, fieldFor, members, focusBatch, SUFFIX, LIST_KINDS };
