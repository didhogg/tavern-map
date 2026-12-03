'use strict';

// Binary saves (saveParser.js) and plain-text saves (textSave.js) describe the
// same value with different type names and different printed forms: the binary
// reader prints fixed-point values with every decimal (2.00000), a text save
// trims trailing zeros (2) but keeps the same precision (measured 2026-12-01 on
// TNO 1.19.2: 0.57778 / 0.00451 survive in text saves). When the two ends of a
// comparison come from different readers, a difference that is only due to the
// format is not a game change:
//   - numbers are compared by exact numeric value (2.00000 == 2, 2.00000 != 3);
//   - strings are compared by text;
//   - a binary value the binary reader could not decode (unknown_encoding)
//     cannot be compared and is not reported as a change.
// Comparisons within one format are untouched and stay exact.

// Types only the plain-text reader writes. `bool` and `container` are shared.
const TEXT_ONLY = new Set(['quoted', 'unquoted', 'integer', 'decimal', 'date', 'typed']);
const NUMBER = /^([+-]?)(\d+)(?:\.(\d+))?$/;

function crossFormat(typeA, typeB) {
  if (typeA == null || typeB == null || typeA === typeB) return false;
  return TEXT_ONLY.has(typeA) !== TEXT_ONLY.has(typeB);
}

function scaled(match, decimals) {
  const fraction = (match[3] || '').padEnd(decimals, '0').slice(0, decimals);
  const value = BigInt(match[2]) * 10n ** BigInt(decimals) + BigInt(fraction || '0');
  return match[1] === '-' ? -value : value;
}

function sameAcrossFormats(oldType, oldText, newType, newText) {
  if (!crossFormat(oldType, newType) || oldText == null || newText == null) return false;
  const a = NUMBER.exec(String(oldText).trim());
  const b = NUMBER.exec(String(newText).trim());
  if (!a || !b) return String(oldText) === String(newText);
  const fine = Math.max((a[3] || '').length, (b[3] || '').length);
  return scaled(a, fine) === scaled(b, fine);
}

// True when a modified pair differs only because the two snapshots were read
// from different save formats.
function formatOnlyDifference(oldType, oldText, oldStatus, newType, newText, newStatus) {
  if (!crossFormat(oldType, newType)) return false;
  if (oldStatus === 'unknown_encoding' || newStatus === 'unknown_encoding') return true;
  return oldStatus === newStatus && sameAcrossFormats(oldType, oldText, newType, newText);
}

// Which rules a snapshot was read with. Binary snapshots carry f32_width;
// plain-text and telemetry snapshots do not. snapshots.reader (bridge 2.9)
// versions the text rules (textSave.js TEXT_READER); NULL = the first version.
function snapshotReader(db, streamId, revision) {
  const row = db.prepare('SELECT f32_width, reader FROM snapshots WHERE stream_id = ? AND revision = ?').get(streamId, revision);
  if (!row) return null;
  const format = row.f32_width == null ? 'text' : 'binary';
  return { format, reader: row.reader || `${format}-1` };
}

// What the readers of two snapshots mean for comparing them:
//   'format' — binary vs text: fields the binary reader could not name appear for
//              the first time; that is not an 'added' change.
//   'reader' — two versions of the text rules: the same value can sit under
//              another field id or ordinal, and a block kept whole before is now
//              split, so 'added', 'removed' and a modification from or to a whole
//              block (nested_container) are not game changes. Other modified
//              values are real.
//   null     — same rules: every difference is a change.
function readerBoundary(a, b) {
  if (!a || !b) return null;
  if (a.format !== b.format) return 'format';
  return a.reader !== b.reader ? 'reader' : null;
}

module.exports = { formatOnlyDifference, sameAcrossFormats, crossFormat, snapshotReader, readerBoundary, TEXT_ONLY };
