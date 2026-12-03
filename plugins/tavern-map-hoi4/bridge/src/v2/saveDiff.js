'use strict';

// Save diff (runs in the save worker): the new readings of a plain-text save,
// worked out against the previous save of the same stream instead of against the
// database.
//
// The database holds, as current values of a save stream, exactly the rows the
// previous complete save produced (telemetry writes to its own stream). So the rows
// of the new save that differ from the rows of the previous save are exactly the
// ones the full import would write. Most of a save does not change between two
// saves; parts whose bytes are the same in both saves give the same rows and are
// not read at all (see textSave.flattenPair for when a part can be skipped).
//
// Output: rows to insert (new values), record ids to end (values that changed or
// are gone), per-kind changes of the field catalogue, the changed subjects' raw
// bytes (compressed, for the content store), and the counts. The main thread
// applies them and checks each one against the database (ingest.js ingestDiff);
// any mismatch falls back to the full import.

const crypto = require('crypto');
const T = require('./textSave');
const R = require('./readingRows');
const { recordId, sameStored } = require('./readingStore');
const { pack, writePackedFile } = require('./contentStore');

const LISTS = [['states', 'state'], ['countries', 'country'], ['provinces', 'province']];

// Columns of an inserted row, in the order the main thread binds them.
const INSERT_COLUMNS = ['record_id', 'subject_id', 'field_id', 'entry_ordinal', 'key_raw', 'value_type', 'value_text', 'value_json',
  'raw_value', 'source', 'status', 'observed_at', 'content_id', 'content_offset', 'content_length'];

// Columns of a change pair (opt.pairs: the changes between two archived saves, as
// /v2/changes compares them: type, text, JSON and status).
const PAIR_COLUMNS = ['record_id', 'subject_id', 'field_id', 'entry_ordinal', 'change_type',
  'old_type', 'old_text', 'old_json', 'old_status', 'new_type', 'new_text', 'new_json', 'new_status'];

function sameValue(a, b) {
  return a.value_type === b.value_type && a.value_text === b.value_text && a.value_json === b.value_json && a.status === b.status;
}

function pairOf(o, n) {
  const r = n || o;
  return [r.record_id, r.subject_id, r.field_id, r.entry_ordinal, !o ? 'added' : !n ? 'removed' : 'modified',
    o ? o.value_type : null, o ? o.value_text : null, o ? o.value_json : null, o ? o.status : null,
    n ? n.value_type : null, n ? n.value_text : null, n ? n.value_json : null, n ? n.status : null];
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Last occurrence wins, as in parseTextSaveBuffer.
function byKey(children) {
  const map = new Map();
  for (const child of children) map.set(child.key, child);
  return map;
}

function stateEffective(state) {
  const exact = state ? state.controllerExact || state.ownerExact : null;
  return exact ? exact.valueText : null;
}

// The global subject's header values and the sections that can differ. Sections
// that share a key share ordinals and are compared together; a header key that is
// also a section key (or a section key with a dot) shares paths, so then the whole
// global subject is read on both sides.
function globalParts(bufA, A, bufB, B) {
  const keys = (scan, header) => new Set(scan.top.filter((t) => !t.list && t.header === header).map((t) => t.entry.key.replace(T.FIELD_UNSAFE, '_')));
  const hA = keys(A, true);
  const hB = keys(B, true);
  const sA = keys(A, false);
  const sB = keys(B, false);
  const clash = [...hA, ...hB].some((k) => sA.has(k) || sB.has(k)) || [...sA, ...sB].some((k) => k.includes('.'));
  if (clash) {
    const ga = T.readGlobal(bufA, A);
    const gb = T.readGlobal(bufB, B);
    return { headerA: ga.header, headerB: gb.header, sectionsA: ga.sections, sectionsB: gb.sections, whole: true };
  }
  const header = (buf, scan) => {
    const ctx = T.makeContext('', new Map());
    return scan.top.filter((t) => t.header).map((t) => T.headerEntry(buf, t.entry, ctx));
  };
  const groups = new Map();
  for (const [side, buf, scan] of [['a', bufA, A], ['b', bufB, B]]) {
    for (const t of scan.top) {
      if (t.header || t.list) continue;
      const k = t.entry.key.replace(T.FIELD_UNSAFE, '_');
      let g = groups.get(k);
      if (!g) groups.set(k, (g = { a: [], b: [] }));
      g[side].push({ key: t.entry.key, raw: buf.subarray(t.entry.start, t.entry.end) });
    }
  }
  const sectionsA = [];
  const sectionsB = [];
  let same = 0;
  for (const g of groups.values()) {
    if (g.a.length === g.b.length && g.a.every((x, i) => x.raw.equals(g.b[i].raw))) {
      same += 1;
      continue;
    }
    const pair = T.sectionsPair(g.a.map((x) => x.raw), g.b.map((x) => x.raw));
    const key = (g.b[0] || g.a[0]).key;
    sectionsA.push({ key, entries: pair.a });
    sectionsB.push({ key, entries: pair.b });
  }
  return { headerA: header(bufA, A), headerB: header(bufB, B), sectionsA, sectionsB, whole: false, sameSections: same };
}

// opt: { streamId, sha, observedAt, provinceToState: Map<province id, state id>,
//        content: { contentDir, dataDir } (write the changed subjects' bytes there;
//        without it they are returned packed),
//        pairs: true (only the change pairs between the two saves, PAIR_COLUMNS:
//        no rows to write, no contents, no catalogue) }
function diffTextSaves(oldBuf, newBuf, opt) {
  const { streamId, sha, observedAt } = opt;
  const provinceToState = opt.provinceToState || new Map();
  const revision = 0; // rows carry no revision here; the main thread inserts at its own
  const A = T.scanTextSave(oldBuf);
  const B = T.scanTextSave(newBuf);
  const save = T.saveSummary(newBuf, B);
  const oldSave = T.saveSummary(oldBuf, A);
  const kinds = new Map();
  const inserts = [];
  const ends = [];
  const contents = [];
  const subjects = [];
  const pairs = [];
  const pairsOnly = !!opt.pairs;
  const stats = { subjects: 0, sameSubjects: 0, readSubjects: 0, rowsA: 0, rowsB: 0, unchanged: 0, inserted: 0, ended: 0 };

  // Record ids as the snapshot writer assigns them: the n-th row of a field in its
  // subject. Every row of one field is in the same part, so counting within the
  // rows read gives the same n.
  const finish = (subjectId, rowsA, rowsB) => {
    stats.rowsA += rowsA.length;
    stats.rowsB += rowsB.length;
    if (pairsOnly) return finishPairs(subjectId, rowsA, rowsB);
    const dup = new Map();
    const old = new Map();
    for (const r of rowsA) {
      const n = dup.get(r.field_id) || 0;
      dup.set(r.field_id, n + 1);
      r.record_id = recordId(streamId, subjectId, r.field_id, n);
      old.set(r.record_id, r);
      R.noteKind(kinds, r, -1);
    }
    dup.clear();
    for (const r of rowsB) {
      const n = dup.get(r.field_id) || 0;
      dup.set(r.field_id, n + 1);
      r.record_id = recordId(streamId, subjectId, r.field_id, n);
      R.noteKind(kinds, r, 1);
      const cur = old.get(r.record_id);
      if (cur) {
        old.delete(r.record_id);
        if (sameStored(cur, r)) {
          stats.unchanged += 1;
          continue;
        }
        ends.push(r.record_id);
      }
      inserts.push([...INSERT_COLUMNS.map((c) => (r[c] === undefined ? null : r[c])), cur ? 0 : 1]);
    }
    for (const cur of old.values()) ends.push(cur.record_id);
  };

  const finishPairs = (subjectId, rowsA, rowsB) => {
    const dup = new Map();
    const old = new Map();
    for (const r of rowsA) {
      const n = dup.get(r.field_id) || 0;
      dup.set(r.field_id, n + 1);
      r.record_id = recordId(streamId, subjectId, r.field_id, n);
      old.set(r.record_id, r);
    }
    dup.clear();
    for (const r of rowsB) {
      const n = dup.get(r.field_id) || 0;
      dup.set(r.field_id, n + 1);
      r.record_id = recordId(streamId, subjectId, r.field_id, n);
      const cur = old.get(r.record_id);
      if (cur) {
        old.delete(r.record_id);
        if (sameValue(cur, r)) {
          stats.unchanged += 1;
          continue;
        }
      }
      pairs.push(pairOf(cur || null, r));
    }
    for (const cur of old.values()) pairs.push(pairOf(cur, null));
  };

  const contentOf = (raw, kind, key) => {
    const id = sha256(raw);
    const packed = pack(raw);
    const c = { id, length: raw.length, contentType: 'application/octet-stream', source: `save:${sha}:${kind}:${key}` };
    if (opt.content) c.path = writePackedFile(opt.content, id, packed);
    else Object.assign(c, { ext: packed.ext, data: packed.data });
    contents.push(c);
    return id;
  };

  const lists = {};
  for (const [list] of LISTS) lists[list] = { a: byKey(A.subjects[list]), b: byKey(B.subjects[list]) };

  // States first: provinces need their state's owner/controller on both sides.
  const states = { a: new Map(), b: new Map() };
  const stateSide = (id, side) => {
    const key = String(id);
    if (states[side].has(key)) return states[side].get(key);
    const child = lists.states[side].get(key);
    const buf = side === 'a' ? oldBuf : newBuf;
    const parsed = child ? T._internal.parseSubject(buf.subarray(child.start, child.end), true) : null;
    states[side].set(key, parsed);
    return parsed;
  };

  for (const [list, kind] of LISTS) {
    const { a: oldList, b: newList } = lists[list];
    const ownership = kind !== 'country';
    const source = `save:${sha}:${list}`;
    const build = (out, subjectId, id, parsed, side) => {
      if (kind === 'state') {
        R.stateOwnershipRows(out, streamId, revision, subjectId, parsed, source, observedAt);
        R.entryRows(out, streamId, revision, subjectId, parsed.variables, parsed.objectStart, null, 'state.variable', source, observedAt);
        R.entryRows(out, streamId, revision, subjectId, parsed.fields, 0, null, 'state', source, observedAt);
      } else if (kind === 'country') {
        R.entryRows(out, streamId, revision, subjectId, parsed.variables, parsed.objectStart, null, 'country.variable', source, observedAt);
        R.entryRows(out, streamId, revision, subjectId, parsed.fields, 0, null, 'country', source, observedAt);
      } else {
        const stateId = provinceToState.get(Number(id)) || null;
        R.provinceOwnershipRows(out, streamId, revision, subjectId, parsed, stateId ? stateSide(stateId, side) : null, source, observedAt);
        R.entryRows(out, streamId, revision, subjectId, parsed.fields, 0, null, 'province', source, observedAt);
      }
      return out;
    };
    for (const [key, child] of newList) {
      stats.subjects += 1;
      const subjectId = `${kind}:${kind === 'country' ? key : Number(key)}`;
      const rawB = newBuf.subarray(child.start, child.end);
      const o = oldList.get(key);
      const rawA = o ? oldBuf.subarray(o.start, o.end) : null;
      const same = !!rawA && rawA.equals(rawB);
      if (!pairsOnly) subjects.push([kind, key, same ? null : contentOf(rawB, kind, key)]);
      if (same) {
        // An unchanged province still follows its state's controller.
        const stateId = kind === 'province' ? provinceToState.get(Number(key)) || null : null;
        if (!stateId || stateEffective(stateSide(stateId, 'a')) === stateEffective(stateSide(stateId, 'b'))) {
          stats.sameSubjects += 1;
          continue;
        }
      }
      stats.readSubjects += 1;
      const pair = T.subjectPair(rawA, rawB, ownership);
      if (kind === 'state') {
        if (pair.a) states.a.set(key, pair.a);
        states.b.set(key, pair.b);
      }
      finish(subjectId, pair.a ? build([], subjectId, key, pair.a, 'a') : [], build([], subjectId, key, pair.b, 'b'));
    }
    // Gone subjects: every row ends.
    for (const [key, o] of oldList) {
      if (newList.has(key)) continue;
      const subjectId = `${kind}:${kind === 'country' ? key : Number(key)}`;
      const parsed = T._internal.parseSubject(oldBuf.subarray(o.start, o.end), ownership);
      finish(subjectId, build([], subjectId, key, parsed, 'a'), []);
    }
  }

  const g = globalParts(oldBuf, A, newBuf, B);
  const rowsA = [];
  const rowsB = [];
  R.campaignRows(rowsA, streamId, revision, oldSave, observedAt);
  R.campaignRows(rowsB, streamId, revision, save, observedAt);
  R.entryRows(rowsA, streamId, revision, 'global', g.headerA, 0, null, 'global', `save:${sha}:header`, observedAt);
  R.entryRows(rowsB, streamId, revision, 'global', g.headerB, 0, null, 'global', `save:${sha}:header`, observedAt);
  for (const s of g.sectionsA) R.entryRows(rowsA, streamId, revision, 'global', s.entries, 0, null, 'global', `save:${sha}:${s.key}`, observedAt);
  for (const s of g.sectionsB) R.entryRows(rowsB, streamId, revision, 'global', s.entries, 0, null, 'global', `save:${sha}:${s.key}`, observedAt);
  finish('global', rowsA, rowsB);

  stats.globalWhole = g.whole;
  stats.sameSections = g.sameSections || 0;
  if (pairsOnly) {
    stats.pairs = pairs.length;
    return { save, pairs, stats };
  }
  // In record-id order the writes walk the record index (and the new revision's
  // rows) front to back instead of jumping around a multi-GB file.
  ends.sort();
  inserts.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  stats.inserted = inserts.length;
  stats.ended = ends.length;
  return {
    save,
    inserts,
    ends,
    kinds: [...kinds].map(([kind, c]) => ({ kind, ...c })).filter((c) => c.count !== 0 || c.last_seen != null),
    contents,
    subjects,
    stats,
  };
}

module.exports = { diffTextSaves, INSERT_COLUMNS, PAIR_COLUMNS };
