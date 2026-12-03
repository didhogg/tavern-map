'use strict';

// Plain-text HOI4 save reader (game setting save_as_binary=no).
//
// Produces the same structure as the binary reader (saveParser.js) so the
// ingestor stays format-agnostic: countries / states / provinces, each with its
// complete raw subject bytes, its variables, and every other field it contains.
//
// Nothing is filtered by name and nothing is left whole by size: every scalar
// at any depth becomes its own entry under a dotted path (a block holding only
// bare values, such as land_path={ 592 1438 }, is one list value)
// (politics.parties.fascism.popularity). A record that carries its own `id`
// (a character, a division, an equipment design...) is addressed by that id
// (character_manager.dynamic.character@5930:73.name), so adding or removing
// one record does not shift the records after it. Records without an id keep
// their position (ordinal). See recordKey().
//
// Parsing of each subject uses the bridge's own lossless script reader, so
// duplicate keys, order and source offsets are kept.

const fs = require('fs');
const { parseScript } = require('./script');

const HEADER = 'HOI4txt';
const SUBJECT_SECTIONS = new Set(['countries', 'states', 'provinces']);
// Version of the rules that turn a text save into entries. Stored with each
// snapshot: across two versions the same value can sit under another field id,
// so /v2/changes does not report such pairs as added or removed.
//   text-1 (bridge < 2.9): containers over 2000 values / sections over 4 MiB kept whole
//   text-2: everything split (a block of bare values only is one list value),
//           records addressed by their own id
const TEXT_READER = 'text-2';

const C = { OPEN: 0x7b, CLOSE: 0x7d, QUOTE: 0x22, HASH: 0x23, BACKSLASH: 0x5c, EQ: 0x3d, LT: 0x3c, GT: 0x3e, BANG: 0x21, NL: 0x0a };
const isSpace = (c) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
const isOp = (c) => c === C.EQ || c === C.LT || c === C.GT || c === C.BANG;
const isDelim = (c) => isSpace(c) || isOp(c) || c === C.OPEN || c === C.CLOSE || c === C.QUOTE || c === C.HASH;

function isTextSave(buf) {
  return Buffer.isBuffer(buf) && buf.length >= HEADER.length && buf.toString('latin1', 0, HEADER.length) === HEADER;
}

// ---------------------------------------------------------------------------
// Byte-level scanning (no token objects): finds section and subject boundaries
// in a save of several hundred MB without parsing everything at once.

function skipSpace(buf, i, end) {
  while (i < end) {
    const c = buf[i];
    if (isSpace(c)) { i += 1; continue; }
    if (c === C.HASH) { while (i < end && buf[i] !== C.NL) i += 1; continue; }
    break;
  }
  return i;
}

function quotedEnd(buf, i, end) {
  i += 1;
  while (i < end) {
    const c = buf[i];
    if (c === C.BACKSLASH) { i += 2; continue; }
    if (c === C.QUOTE) return i + 1;
    i += 1;
  }
  throw new Error(`unterminated string in text save (byte ${i})`);
}

function blockEnd(buf, i, end) {
  let depth = 0;
  while (i < end) {
    const c = buf[i];
    if (c === C.QUOTE) { i = quotedEnd(buf, i, end); continue; }
    if (c === C.HASH) { while (i < end && buf[i] !== C.NL) i += 1; continue; }
    if (c === C.OPEN) depth += 1;
    else if (c === C.CLOSE) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  throw new Error(`unbalanced braces in text save (byte ${i})`);
}

function tokenEnd(buf, i, end) {
  if (buf[i] === C.QUOTE) return quotedEnd(buf, i, end);
  let j = i;
  while (j < end && !isDelim(buf[j])) j += 1;
  return j === i ? i + 1 : j;
}

function unquote(text) {
  if (text.length >= 2 && text[0] === '"' && text[text.length - 1] === '"') {
    return text.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return text;
}

// Entries directly inside buf[from, to): { key, start, valueStart, end, block }
function scanEntries(buf, from, to) {
  const out = [];
  let i = skipSpace(buf, from, to);
  while (i < to) {
    if (buf[i] === C.CLOSE) throw new Error(`unexpected } in text save (byte ${i})`);
    if (buf[i] === C.OPEN) {
      const end = blockEnd(buf, i, to);
      out.push({ key: null, start: i, valueStart: i, end, block: true });
      i = skipSpace(buf, end, to);
      continue;
    }
    const keyEnd = tokenEnd(buf, i, to);
    const keyText = unquote(buf.toString('utf8', i, keyEnd));
    let j = skipSpace(buf, keyEnd, to);
    if (j < to && isOp(buf[j])) {
      while (j < to && isOp(buf[j])) j += 1;
      j = skipSpace(buf, j, to);
      if (buf[j] === C.OPEN) {
        const end = blockEnd(buf, j, to);
        out.push({ key: keyText, start: i, valueStart: j, end, block: true });
        i = skipSpace(buf, end, to);
        continue;
      }
      const valueEnd = tokenEnd(buf, j, to);
      const k = skipSpace(buf, valueEnd, to);
      if (k < to && buf[k] === C.OPEN && buf[j] !== C.QUOTE) {
        // typed value such as rgb { 1 2 3 }
        const end = blockEnd(buf, k, to);
        out.push({ key: keyText, start: i, valueStart: j, end, block: false });
        i = skipSpace(buf, end, to);
        continue;
      }
      out.push({ key: keyText, start: i, valueStart: j, end: valueEnd, block: false });
      i = k;
      continue;
    }
    out.push({ key: null, start: i, valueStart: i, end: keyEnd, block: false, bare: keyText });
    i = j;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Values

function decodeTextDate(text) {
  const m = /^(-?\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(text || ''));
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = m[4] == null ? 1 : Number(m[4]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 24) return null;
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const gameTime = `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:00`;
  return { raw: text, year, month, day, hour, sortKey: gameTime, gameTime };
}

function scalarExact(rawText, value) {
  const quoted = rawText.length >= 2 && rawText[0] === '"' && rawText[rawText.length - 1] === '"';
  const text = value == null ? unquote(rawText) : String(value);
  const base = { valueText: text, rawValue: rawText, status: 'present' };
  if (quoted) return { ...base, valueType: 'quoted', valueJson: text };
  if (/^-?\d+$/.test(text)) return { ...base, valueType: 'integer', valueJson: text };
  if (/^-?\d*\.\d+$/.test(text)) return { ...base, valueType: 'decimal', valueJson: text };
  if (/^-?\d+\.\d+\.\d+(\.\d+)?$/.test(text)) return { ...base, valueType: 'date', valueJson: text };
  // Same text as the binary reader writes for booleans, so the two formats compare equal.
  if (text === 'yes' || text === 'no') return { ...base, valueType: 'bool', valueText: text === 'yes' ? 'true' : 'false', valueJson: text === 'yes' };
  return { ...base, valueType: 'unquoted', valueJson: text };
}

// Character offsets from the script reader → byte offsets in the raw subject.
function byteMapper(text) {
  if (Buffer.byteLength(text, 'utf8') === text.length) return (i) => i;
  const map = new Int32Array(text.length + 1);
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    map[i] = bytes;
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) bytes += 4; // high surrogate carries the pair
    else if (c >= 0xdc00 && c <= 0xdfff) bytes += 0;
    else bytes += 3;
  }
  map[text.length] = bytes;
  return (i) => map[i];
}

// A record's own identity, read from the record itself: the value of its `id`
// member — a scalar, or a flat object such as the engine's { id=5930 type=73 },
// written as 5930:73. A flat object made only of id/type is a reference to
// another record, not a record, and gets no key. Characters that would break
// the dotted path are replaced in the key only; the id value itself is still an
// entry of the record. Duplicate ids under one key stay apart by ordinal.
const ID_KEY_UNSAFE = /[.@|\s\u0000-\u001f]/g;
function flatValues(v) {
  if (v.type !== 'object') return String(v.value);
  if (!v.entries.length) return null;
  const parts = [];
  for (const e of v.entries) {
    if (e.key == null || !e.value || e.value.type === 'object') return null;
    parts.push(String(e.value.value));
  }
  return parts.join(':');
}
function isReference(v) {
  return v.entries.length > 0 && v.entries.every((e) => (e.key === 'id' || e.key === 'type') && e.value && e.value.type !== 'object');
}
function recordKey(v) {
  if (isReference(v)) return null;
  const id = v.entries.find((e) => e.key === 'id' && e.value);
  if (!id) return null;
  const text = flatValues(id.value);
  return text == null || text === '' ? null : text.replace(ID_KEY_UNSAFE, '_');
}

// The values a block holds, one item each, in order, as they become entries:
//   typed  - key = rgb { 1 2 3 }: one composite scalar (the scalar and the block after it)
//   scalar - key = value, or a bare value (key null)
//   empty  - key = {}
//   list   - a block of bare values only (land_path={ 592 1438 … }): one value, the
//            whole list (the same reading as Live Tools' save reader)
//   block  - anything else, split into its own values; `id` is the record's own id
//            when it has one (see recordKey)
const TYPED_TAG = /^[A-Za-z_]\w*$/;
function blockItems(node) {
  const items = [];
  const entries = node.entries;
  for (let idx = 0; idx < entries.length; idx += 1) {
    const e = entries[idx];
    const v = e.value;
    if (!v) continue;
    const key = e.key == null ? null : String(e.key);
    const next = entries[idx + 1];
    if (v.type === 'scalar' && key != null && next && next.key == null && next.op == null &&
        next.value && next.value.type === 'object' && TYPED_TAG.test(String(v.value))) {
      items.push({ kind: 'typed', key, e, end: next.end });
      idx += 1;
      continue;
    }
    if (v.type !== 'object') items.push({ kind: 'scalar', key, e, end: e.end });
    else if (!v.entries.length) items.push({ kind: 'empty', key, e, end: e.end });
    else if (v.entries.every((x) => x.key == null && x.value && x.value.type !== 'object')) items.push({ kind: 'list', key, e, end: e.end });
    else items.push({ kind: 'block', key, e, end: e.end, id: recordKey(v) });
  }
  return items;
}

function itemPath(item, prefix) {
  return item.key == null ? (prefix || 'bare') : (prefix ? `${prefix}.${item.key}` : item.key);
}

function emitItem(item, prefix, ctx, out) {
  const e = item.e;
  const v = e.value;
  const path = itemPath(item, prefix);
  switch (item.kind) {
    case 'typed': {
      const raw = ctx.text.slice(v.start, item.end);
      const text = raw.replace(/\s+/g, ' ').trim();
      out.push({ key: path, ordinal: ctx.ordinal(path), valueType: 'typed', valueText: text, valueJson: text, rawValue: raw,
        status: 'present', rawStart: ctx.byte(e.start), rawEnd: ctx.byte(item.end) });
      return;
    }
    case 'scalar':
      out.push({ key: path, ordinal: ctx.ordinal(path), ...scalarExact(ctx.text.slice(v.start, v.end), v.value),
        rawStart: ctx.byte(e.start), rawEnd: ctx.byte(e.end) });
      return;
    case 'empty':
      out.push({ key: path, ordinal: ctx.ordinal(path), valueType: 'container', valueText: null, valueJson: null,
        rawValue: null, status: 'explicit_empty', rawStart: ctx.byte(e.start), rawEnd: ctx.byte(e.end) });
      return;
    case 'list': {
      const values = v.entries.map((x) => String(x.value.value));
      const first = v.entries[0];
      const last = v.entries[v.entries.length - 1];
      out.push({ key: path, ordinal: ctx.ordinal(path), valueType: 'list', valueText: values.join(' '), valueJson: values,
        rawValue: ctx.text.slice(first.start, last.end), status: 'present', rawStart: ctx.byte(e.start), rawEnd: ctx.byte(e.end) });
      return;
    }
    default:
      flatten(v, item.id == null ? path : `${path}@${item.id}`, ctx, out);
  }
}

// Flatten the entries of an object node into reading entries.
function flatten(node, prefix, ctx, out) {
  for (const item of blockItems(node)) emitItem(item, prefix, ctx, out);
}

// Field ids replace these characters (ingest.js sanitizeKey): two keys that differ
// only there share a field id, so they are grouped as one path below.
const FIELD_UNSAFE = /[\u0000-\u001f|]/g;
function itemSegment(item) {
  const key = item.key.replace(FIELD_UNSAFE, '_');
  return item.kind === 'block' && item.id != null ? `${key}@${item.id}` : key;
}

function sameItemBytes(x, ca, y, cb) {
  const s1 = ca.byte(x.e.start);
  const e1 = ca.byte(x.end);
  const s2 = cb.byte(y.e.start);
  const e2 = cb.byte(y.end);
  if (e1 - s1 !== e2 - s2) return false;
  if (ca.raw && cb.raw) return cb.raw.compare(ca.raw, s1, e1, s2, e2) === 0;
  return ca.text.slice(x.e.start, x.end) === cb.text.slice(y.e.start, y.end);
}

// Two versions of the same block (previous save -> new save), read into entries
// only where they can differ. A record is (path, n-th entry of that path), so the
// values under one path are read or skipped together: a path whose values have the
// same bytes in both versions gives the same entries and is skipped on both sides;
// a path held by one block on each side is compared one level down. A level is
// read whole when a value there has no key (its path is the block's own path) or a
// key holds a dot (its path could equal a nested one).
function flattenPair(a, b, prefix, ca, cb, outA, outB) {
  const ia = a ? blockItems(a) : [];
  const ib = b ? blockItems(b) : [];
  const whole = (items) => items.some((x) => x.key == null || x.key.includes('.'));
  if (whole(ia) || whole(ib)) {
    for (const x of ia) emitItem(x, prefix, ca, outA);
    for (const x of ib) emitItem(x, prefix, cb, outB);
    return;
  }
  const groups = new Map();
  const add = (x, side) => {
    const seg = itemSegment(x);
    let g = groups.get(seg);
    if (!g) groups.set(seg, (g = { a: [], b: [] }));
    g[side].push(x);
  };
  for (const x of ia) add(x, 'a');
  for (const x of ib) add(x, 'b');
  for (const g of groups.values()) {
    if (g.a.length === 1 && g.b.length === 1) {
      const x = g.a[0];
      const y = g.b[0];
      if (sameItemBytes(x, ca, y, cb)) continue;
      if (x.kind === 'block' && y.kind === 'block' && x.key === y.key && x.id === y.id) {
        const path = itemPath(x, prefix);
        flattenPair(x.e.value, y.e.value, x.id == null ? path : `${path}@${x.id}`, ca, cb, outA, outB);
        continue;
      }
    } else if (g.a.length === g.b.length && g.a.every((x, i) => sameItemBytes(x, ca, g.b[i], cb))) {
      continue;
    }
    for (const x of g.a) emitItem(x, prefix, ca, outA);
    for (const x of g.b) emitItem(x, prefix, cb, outB);
  }
}

// Variables keep the binary reader's field ids: one entry per scalar variable
// (gdp^0, debt...). A variable that holds a block (the scope's random={ a b }
// seed pair) is read like any other block, under the variable's name.
function variableEntries(node, ctx) {
  const out = [];
  const varCtx = { ...ctx, ordinal: (key) => ctx.ordinal(`variable:${key}`) };
  for (const e of node.entries) {
    const v = e.value;
    if (!v) continue;
    const key = e.key == null ? 'bare' : String(e.key);
    if (v.type === 'object') {
      if (!v.entries.length) {
        out.push({ key, ordinal: varCtx.ordinal(key), valueType: 'container', valueText: null, valueJson: null,
          rawValue: null, status: 'explicit_empty', rawStart: ctx.byte(e.start), rawEnd: ctx.byte(e.end) });
      } else {
        flatten({ type: 'object', entries: [e] }, '', varCtx, out);
      }
    } else {
      out.push({ key, ordinal: varCtx.ordinal(key), ...scalarExact(ctx.text.slice(v.start, v.end), v.value),
        rawStart: ctx.byte(e.start), rawEnd: ctx.byte(e.end) });
    }
  }
  return out;
}

// raw: the bytes `text` was decoded from, for byte-wise comparison (optional).
function makeContext(text, counts = new Map(), raw = null) {
  return {
    text,
    raw,
    byte: byteMapper(text),
    ordinal(key) {
      const n = counts.get(key) || 0;
      counts.set(key, n + 1);
      return n;
    },
  };
}

// One subject block (`KEY={ ... }` bytes), split into the parts its entries come
// from: the variables block, owner/controller and the rest. For states and
// provinces, owner/controller are published as the special fields <kind>.owner /
// <kind>.controller, so they are not repeated in fields (the raw subject bytes
// still contain them).
function subjectParts(raw, ownership) {
  const text = raw.toString('utf8');
  const root = parseScript(text);
  const decl = root.entries.find((e) => e.value && e.value.type === 'object');
  const node = decl ? decl.value : { type: 'object', entries: [] };
  const parts = { ctx: makeContext(text, new Map(), raw), variables: null, ownerExact: null, controllerExact: null, rest: { type: 'object', entries: [] } };
  for (const e of node.entries) {
    if (e.key === 'variables' && e.value && e.value.type === 'object' && !parts.variables) {
      parts.variables = e;
      continue;
    }
    if (ownership && (e.key === 'owner' || e.key === 'controller')) {
      if (e.value && e.value.type === 'scalar' && !parts[`${e.key}Exact`]) {
        parts[`${e.key}Exact`] = scalarExact(text.slice(e.value.start, e.value.end), e.value.value);
      }
      continue;
    }
    parts.rest.entries.push(e);
  }
  return parts;
}

// Parse one subject block into variables, owner/controller and fields.
function parseSubject(raw, ownership = false) {
  const p = subjectParts(raw, ownership);
  const subject = {
    objectStart: 0,
    variables: p.variables ? variableEntries(p.variables.value, p.ctx) : null,
    ownerExact: p.ownerExact,
    controllerExact: p.controllerExact,
    fields: [],
  };
  flatten(p.rest, '', p.ctx, subject.fields);
  return subject;
}

function sameEntryBytes(ea, ca, eb, cb) {
  if (!ea || !eb) return !ea && !eb;
  return sameItemBytes({ e: ea, end: ea.end }, ca, { e: eb, end: eb.end }, cb);
}

// Two versions of one subject (rawA null = a new subject): both sides in
// parseSubject's shape, holding only the entries that can differ (see flattenPair);
// the variables block is compared as one. owner/controller are always read.
function subjectPair(rawA, rawB, ownership = false) {
  if (!rawA) return { a: null, b: parseSubject(rawB, ownership) };
  const pa = subjectParts(rawA, ownership);
  const pb = subjectParts(rawB, ownership);
  const side = (p) => ({ objectStart: 0, variables: null, ownerExact: p.ownerExact, controllerExact: p.controllerExact, fields: [] });
  const a = side(pa);
  const b = side(pb);
  // A field named `variable` would share field ids with the variables: read both whole.
  const shared = [pa, pb].some((p) => p.rest.entries.some((e) => e.key != null && String(e.key).replace(FIELD_UNSAFE, '_') === 'variable'));
  if (shared || !sameEntryBytes(pa.variables, pa.ctx, pb.variables, pb.ctx)) {
    a.variables = pa.variables ? variableEntries(pa.variables.value, pa.ctx) : null;
    b.variables = pb.variables ? variableEntries(pb.variables.value, pb.ctx) : null;
  }
  if (shared) {
    flatten(pa.rest, '', pa.ctx, a.fields);
    flatten(pb.rest, '', pb.ctx, b.fields);
  } else {
    flattenPair(pa.rest, pb.rest, '', pa.ctx, pb.ctx, a.fields, b.fields);
  }
  return { a, b };
}

// Parse a whole top-level section that is not a subject list into flattened
// entries of the global subject. Ordinals are shared across sections because
// duplicate top-level keys (e.g. several saved_event_target blocks) belong to
// the same global subject.
function parseSection(raw, counts) {
  const text = raw.toString('utf8');
  const root = parseScript(text);
  const ctx = makeContext(text, counts, raw);
  const out = [];
  flatten(root, '', ctx, out);
  return out;
}

// Two versions of the top-level sections that share one key: they share ordinals,
// so they are read together. One section on each side is compared block by block.
function sectionsPair(rawsA, rawsB) {
  const a = [];
  const b = [];
  if (rawsA.length === 1 && rawsB.length === 1) {
    const ta = rawsA[0].toString('utf8');
    const tb = rawsB[0].toString('utf8');
    flattenPair(parseScript(ta), parseScript(tb), '', makeContext(ta, new Map(), rawsA[0]), makeContext(tb, new Map(), rawsB[0]), a, b);
  } else {
    const countsA = new Map();
    const countsB = new Map();
    for (const raw of rawsA) for (const x of parseSection(raw, countsA)) a.push(x);
    for (const raw of rawsB) for (const x of parseSection(raw, countsB)) b.push(x);
  }
  return { a, b };
}

// The header at the top of a text save names the mods the game ran with
// (`mods={ "Display Name" … }`) and the campaign (`game_unique_id`). null = the
// header does not say.
const HEADER_PEEK = 65536;
function textHeader(buf, length) {
  const text = buf.toString('utf8', 0, length);
  if (!text.startsWith(HEADER)) return null;
  const id = /(^|\n)game_unique_id="([^"]*)"/.exec(text);
  const date = /(^|\n)date="?([-\d.]+)"?/.exec(text);
  return { mods: headerMods(text), gameUniqueId: id ? id[2] : null, date: date ? decodeTextDate(date[2]) : null };
}

function headerMods(text) {
  const m = /(^|\n)mods=\{([^}]*)\}/.exec(text);
  if (!m) return null;
  return [...m[2].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1].replace(/\\(.)/g, '$1'));
}

// Reads only the first kilobytes: enough to attribute a save to its mod set,
// campaign and date without parsing all of it. Returns null for a binary save.
function peekTextHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(HEADER_PEEK);
    const n = fs.readSync(fd, buf, 0, HEADER_PEEK, 0);
    return textHeader(buf, n);
  } finally {
    fs.closeSync(fd);
  }
}

async function peekSharedTextHeader(file) {
  const fd = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(HEADER_PEEK);
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    return textHeader(buf, bytesRead);
  } finally {
    await fd.close();
  }
}

// The top level of a text save, as byte ranges, nothing parsed yet: header values,
// sections (with their ordinal per key), and the subjects of the three subject lists
// (first `countries` / `states` / `provinces` block each).
function scanTextSave(buf) {
  if (!isTextSave(buf)) throw new Error('not a HOI4 text save');
  const top = [];
  const subjects = { countries: [], states: [], provinces: [] };
  const sectionOrdinals = new Map();
  for (const entry of scanEntries(buf, HEADER.length, buf.length)) {
    if (entry.key == null) continue; // the bare HOI4txt marker and stray tokens
    if (!entry.block) {
      top.push({ entry, header: true, ordinal: null, list: false });
      continue;
    }
    const ordinal = sectionOrdinals.get(entry.key) || 0;
    sectionOrdinals.set(entry.key, ordinal + 1);
    const list = SUBJECT_SECTIONS.has(entry.key) && ordinal === 0;
    top.push({ entry, header: false, ordinal, list });
    if (!list) continue;
    for (const child of scanEntries(buf, entry.valueStart + 1, entry.end - 1)) {
      if (child.key == null || !child.block) continue;
      if (entry.key !== 'countries' && !/^\d+$/.test(child.key)) continue;
      subjects[entry.key].push(child);
    }
  }
  return { top, subjects };
}

// Everything a save says about itself, without the readings of its subjects and
// sections.
function saveSummary(buf, scan) {
  const result = {
    format: 'HOI4txt',
    reader: TEXT_READER,
    playerTag: null,
    version: null,
    gameUniqueId: null,
    saveVersion: null,
    date: null,
    f32Width: null,
    header: [],
    sections: [],
    globalSections: [],
    states: {},
    stateRaw: {},
    stateCount: scan.subjects.states.length,
    provinces: {},
    provinceRaw: {},
    provinceCount: scan.subjects.provinces.length,
    countries: {},
    countryRaw: {},
    countryCount: scan.subjects.countries.length,
    mods: headerMods(buf.toString('utf8', 0, Math.min(buf.length, HEADER_PEEK))),
  };
  for (const item of scan.top) {
    const entry = item.entry;
    if (!item.header) {
      result.sections.push({ key: entry.key, ordinal: item.ordinal, type: 'object', status: 'parsed', rawStart: entry.start, rawEnd: entry.end });
      continue;
    }
    const exact = scalarExact(buf.toString('utf8', entry.valueStart, entry.end));
    if (entry.key === 'player' && !result.playerTag) result.playerTag = exact.valueText;
    else if (entry.key === 'version' && !result.version) result.version = exact.valueText;
    else if (entry.key === 'game_unique_id' && !result.gameUniqueId) result.gameUniqueId = exact.valueText;
    else if (entry.key === 'save_version' && result.saveVersion == null && /^-?\d+$/.test(exact.valueText)) result.saveVersion = Number(exact.valueText);
    else if (entry.key === 'date' && !result.date) result.date = decodeTextDate(exact.valueText);
  }
  if (!result.playerTag) throw new Error('text save has no player tag');
  if (!result.date) throw new Error('text save has no valid date');
  if (!result.gameUniqueId) throw new Error('text save has no game_unique_id');
  if (result.stateCount === 0) throw new Error('text save has no states');
  if (result.countryCount === 0) throw new Error('text save has no countries');
  return result;
}

function headerEntry(buf, entry, ctx) {
  const exact = scalarExact(buf.toString('utf8', entry.valueStart, entry.end));
  return { key: entry.key, ordinal: ctx.ordinal(entry.key), ...exact, rawStart: entry.start, rawEnd: entry.end };
}

// The global subject: header values and sections, read in save order with shared
// ordinals.
function readGlobal(buf, scan) {
  const counts = new Map();
  const headerCtx = makeContext('', counts);
  const header = [];
  const sections = [];
  for (const item of scan.top) {
    if (item.list) continue;
    const entry = item.entry;
    if (item.header) {
      header.push(headerEntry(buf, entry, headerCtx));
      continue;
    }
    const raw = buf.subarray(entry.start, entry.end);
    sections.push({ key: entry.key, ordinal: item.ordinal, raw, entries: parseSection(raw, counts) });
  }
  return { header, sections };
}

function parseTextSaveBuffer(buf) {
  const scan = scanTextSave(buf);
  const result = saveSummary(buf, scan);
  const global = readGlobal(buf, scan);
  result.header = global.header;
  result.globalSections = global.sections;
  for (const child of scan.subjects.countries) {
    const raw = buf.subarray(child.start, child.end);
    result.countries[child.key] = parseSubject(raw, false);
    result.countryRaw[child.key] = raw;
  }
  for (const [list, parsed, raws] of [['states', result.states, result.stateRaw], ['provinces', result.provinces, result.provinceRaw]]) {
    for (const child of scan.subjects[list]) {
      const raw = buf.subarray(child.start, child.end);
      const id = Number(child.key);
      parsed[id] = parseSubject(raw, true);
      raws[id] = raw;
    }
  }
  return result;
}

module.exports = {
  isTextSave,
  parseTextSaveBuffer,
  peekTextHeader,
  peekSharedTextHeader,
  headerMods,
  scanEntries,
  scanTextSave,
  saveSummary,
  readGlobal,
  headerEntry,
  makeContext,
  subjectPair,
  sectionsPair,
  decodeTextDate,
  TEXT_READER,
  FIELD_UNSAFE,
  _internal: { parseSubject, parseSection, scalarExact, recordKey, flatten, flattenPair, blockItems },
};
