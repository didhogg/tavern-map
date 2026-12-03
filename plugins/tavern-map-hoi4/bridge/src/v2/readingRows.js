'use strict';

// The reading rows a save snapshot is made of, built from parsed save parts.
// Shared by the import (main thread, every value of a save) and the save-diff
// worker (only the parts that differ from the previous save, see saveDiff.js), so
// both produce exactly the same rows. Pure: no database, no localisation.

const crypto = require('crypto');

function hashId(text, len = 24) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, len);
}

function jsonValue(value) {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  return text === undefined ? null : text;
}

function sanitizeKey(key) {
  return String(key == null ? 'bare' : key).replace(/[\u0000-\u001f|]/g, '_');
}

function fieldIdFor(scope, key) {
  return `${scope}.${sanitizeKey(key)}`;
}

function recordIdFor(streamId, subjectId, fieldId, ordinal) {
  return `rd_${hashId(`${streamId}|${subjectId}|${fieldId}|${ordinal}`)}`;
}

// The kind of a field: its id with every `@<id>` part (a record's own id, or the
// target in a flag name such as x@GER) written as `@*`. The field catalogue holds
// one row per kind, not one per record.
function fieldKind(fieldId) {
  const id = String(fieldId);
  return id.includes('@') ? id.replace(/@[^.]*/g, '@*') : id;
}

function makeReading(streamId, revision, subjectId, fieldId, ordinal, keyRaw, exact, source, status, contentId = null, contentOffset = null, contentLength = null, displayName = null, observedAt) {
  return {
    stream_id: streamId,
    revision,
    record_id: recordIdFor(streamId, subjectId, fieldId, ordinal),
    subject_id: subjectId,
    field_id: fieldId,
    entry_ordinal: ordinal,
    key_raw: keyRaw == null ? null : keyRaw,
    value_type: exact ? exact.valueType || exact.value_type || 'absent' : 'absent',
    value_text: exact ? (exact.valueText != null ? exact.valueText : exact.value_text != null ? exact.value_text : null) : null,
    value_json: exact ? jsonValue(exact.valueJson != null ? exact.valueJson : exact.value_json) : null,
    raw_value: exact ? (exact.rawValue != null ? String(exact.rawValue) : exact.raw_value != null ? String(exact.raw_value) : null) : null,
    source,
    status,
    observed_at: observedAt,
    content_id: contentId == null ? null : contentId,
    content_offset: contentOffset == null ? null : contentOffset,
    content_length: contentLength == null ? null : contentLength,
    display_name: displayName,
  };
}

// Rows of parsed entries (a subject's variables or fields, the save header, a
// section). rawBytes: the subject/section bytes the offsets point into. A nested
// container (binary saves) carries a fingerprint of its own bytes, so an unchanged
// container is recognised even when edits elsewhere move it inside its subject.
function entryRows(out, streamId, revision, subjectId, entries, objectStart, rawContentId, fieldPrefix, source, observedAt, rawBytes = null) {
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    const key = entry.key == null ? 'bare' : entry.key;
    const fieldId = fieldIdFor(fieldPrefix, key);
    if (entry.kind === 'container') {
      const offset = Number.isSafeInteger(entry.rawStart) && Number.isSafeInteger(objectStart) ? entry.rawStart - objectStart : null;
      const length = Number.isSafeInteger(entry.rawEnd) && Number.isSafeInteger(entry.rawStart) ? entry.rawEnd - entry.rawStart : null;
      const valueJson = { bytes: length };
      if (rawBytes && offset != null && length != null && offset >= 0 && offset + length <= rawBytes.length) {
        valueJson.sha256 = crypto.createHash('sha256').update(rawBytes.subarray(offset, offset + length)).digest('hex');
      }
      out.push(makeReading(streamId, revision, subjectId, fieldId, entry.ordinal, key,
        { valueType: 'container', valueText: null, valueJson }, source, 'nested_container', rawContentId, offset, length, null, observedAt));
      continue;
    }
    out.push(makeReading(streamId, revision, subjectId, fieldId, entry.ordinal, key, entry, source, entry.status || 'present',
      null, null, null, null, observedAt));
  }
  return out;
}

function effectiveExact(text) {
  return text ? { valueType: 'derived', valueText: text, valueJson: text } : null;
}

// state.owner / state.controller / state.controller.effective
function stateOwnershipRows(out, streamId, revision, subjectId, state, source, observedAt) {
  const ownerExact = state.ownerExact;
  const controllerExact = state.controllerExact;
  out.push(makeReading(streamId, revision, subjectId, 'state.owner', 0, 'owner', ownerExact, source, ownerExact ? ownerExact.status : 'absent', null, null, null, '所有者', observedAt));
  out.push(makeReading(streamId, revision, subjectId, 'state.controller', 0, 'controller', controllerExact, source, controllerExact ? controllerExact.status : 'absent', null, null, null, '明确控制者', observedAt));
  const effective = controllerExact ? controllerExact.valueText : ownerExact ? ownerExact.valueText : null;
  out.push(makeReading(streamId, revision, subjectId, 'state.controller.effective', 0, 'controller.effective', effectiveExact(effective),
    'derived:state.controller->owner', effective ? 'derived' : 'absent', null, null, null, '有效控制者', observedAt));
  return out;
}

// province.owner / province.controller / province.controller.effective; `state` is
// the province's state as parsed from the same save (null when unknown).
function provinceOwnershipRows(out, streamId, revision, subjectId, province, state, source, observedAt) {
  const ownerExact = province.ownerExact;
  const controllerExact = province.controllerExact;
  out.push(makeReading(streamId, revision, subjectId, 'province.owner', 0, 'owner', ownerExact, source, ownerExact ? ownerExact.status : 'absent', null, null, null, '省份所有者', observedAt));
  out.push(makeReading(streamId, revision, subjectId, 'province.controller', 0, 'controller', controllerExact, source, controllerExact ? controllerExact.status : 'absent', null, null, null, '省份明确控制者', observedAt));
  const stateExact = state ? state.controllerExact || state.ownerExact : null;
  const effective = controllerExact ? controllerExact.valueText : stateExact ? stateExact.valueText : null;
  out.push(makeReading(streamId, revision, subjectId, 'province.controller.effective', 0, 'controller.effective', effectiveExact(effective),
    'derived:province.controller->state.controller->state.owner', effective ? 'derived' : 'absent', null, null, null, '有效控制者', observedAt));
  return out;
}

// game.date / game.player / game.version / save.version on the global subject.
function campaignRows(out, streamId, revision, save, observedAt) {
  const gameTime = save.date ? save.date.gameTime : null;
  const g = 'global';
  out.push(makeReading(streamId, revision, g, 'game.date', 0, 'date', gameTime ? { valueType: 'datetime', valueText: gameTime, valueJson: gameTime } : null, 'save:date', gameTime ? 'present' : 'absent', null, null, null, '游戏时间', observedAt));
  out.push(makeReading(streamId, revision, g, 'game.player', 0, 'player', save.playerTag ? { valueType: 'string', valueText: save.playerTag, valueJson: save.playerTag } : null, 'save:player', save.playerTag ? 'present' : 'absent', null, null, null, '玩家国家', observedAt));
  out.push(makeReading(streamId, revision, g, 'game.version', 0, 'version', save.version ? { valueType: 'string', valueText: save.version, valueJson: save.version } : null, 'save:version', save.version ? 'present' : 'absent', null, null, null, '游戏版本', observedAt));
  out.push(makeReading(streamId, revision, g, 'save.version', 0, 'save_version', save.saveVersion == null ? null : { valueType: 'i32', valueText: String(save.saveVersion), valueJson: save.saveVersion }, 'save:save_version', save.saveVersion == null ? 'absent' : 'present', null, null, null, '存档版本', observedAt));
  return out;
}

// Field-catalogue notes of one snapshot, one per field kind. `sign` +1 for a row the
// snapshot has, -1 for a row it no longer has (the save diff counts both ways, so
// `count` is the change in the number of values of that kind).
function noteKind(kinds, row, sign = 1) {
  const kind = fieldKind(row.field_id);
  let c = kinds.get(kind);
  if (!c) {
    c = {
      subject_kind: row.subject_id.split(':')[0],
      original_key: null,
      display_name: null,
      group_name: row.field_id.includes('.variable.') ? 'variables' : row.field_id.split('.')[0],
      value_type: null,
      source: null,
      first_seen: null,
      last_seen: null,
      count: 0,
      status: null,
      sample: [],
    };
    kinds.set(kind, c);
  }
  c.count += sign;
  if (sign > 0) {
    if (c.sample.length < 3) c.sample.push({ valueType: row.value_type, valueText: row.value_text, status: row.status });
    c.original_key = row.key_raw == null ? null : fieldKind(row.key_raw);
    if (row.display_name) c.display_name = row.display_name;
    c.value_type = row.value_type;
    c.source = row.source;
    if (!c.first_seen) c.first_seen = row.observed_at;
    c.last_seen = row.observed_at;
    c.status = row.status;
  }
  return c;
}

module.exports = {
  hashId,
  jsonValue,
  sanitizeKey,
  fieldIdFor,
  recordIdFor,
  fieldKind,
  makeReading,
  entryRows,
  stateOwnershipRows,
  provinceOwnershipRows,
  campaignRows,
  noteKind,
};
