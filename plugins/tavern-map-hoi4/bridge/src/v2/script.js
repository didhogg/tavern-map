'use strict';

// A lossless-enough HOI4 script reader for v2 indexing. It preserves every
// entry, duplicate key, nested object and source offset. Display/decoded views
// are derived separately and never replace the raw source.

class ScriptError extends Error {
  constructor(message, position) {
    super(`${message} at ${position}`);
    this.name = 'ScriptError';
    this.position = position;
  }
}

function tokenize(text) {
  const tokens = [];
  let i = 0;
  const n = text.length;
  const isSpace = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\n';
  const isDelim = (c) => c === '{' || c === '}' || c === '[' || c === ']' || c === '=' || c === '<' || c === '>' || c === '!' || c === '#' || c === '"';
  while (i < n) {
    const c = text[i];
    if (isSpace(c)) {
      i += 1;
      continue;
    }
    if (c === '#') {
      const start = i;
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i += 1;
      tokens.push({ type: 'comment', start, end: i, raw: text.slice(start, i) });
      continue;
    }
    if (c === '{' || c === '}' || c === '[' || c === ']') {
      tokens.push({ type: c === '{' || c === '[' ? 'open' : 'close', value: c, start: i, end: i + 1, raw: c });
      i += 1;
      continue;
    }
    if (c === '"') {
      const start = i;
      i += 1;
      let value = '';
      let closed = false;
      while (i < n) {
        const d = text[i];
        if (d === '\\') {
          const next = text[i + 1];
          if (next === undefined) {
            i += 1;
            break;
          }
          if (next === 'n') value += '\n';
          else if (next === 't') value += '\t';
          else if (next === 'r') value += '\r';
          else if (next === '"' || next === '\\') value += next;
          else value += next;
          i += 2;
          continue;
        }
        if (d === '"') {
          i += 1;
          closed = true;
          break;
        }
        value += d;
        i += 1;
      }
      if (!closed) throw new ScriptError('unterminated string', start);
      tokens.push({ type: 'string', value, start, end: i, raw: text.slice(start, i) });
      continue;
    }
    const two = text.slice(i, i + 2);
    if (two === '>=' || two === '<=' || two === '!=' || two === '==' || two === '?=') {
      tokens.push({ type: 'op', value: two, start: i, end: i + 2, raw: two });
      i += 2;
      continue;
    }
    if (c === '=' || c === '<' || c === '>') {
      tokens.push({ type: 'op', value: c, start: i, end: i + 1, raw: c });
      i += 1;
      continue;
    }
    const start = i;
    while (i < n && !isSpace(text[i]) && !isDelim(text[i])) i += 1;
    if (i === start) {
      // Unknown punctuation: keep it as a token instead of dropping it.
      tokens.push({ type: 'symbol', value: text[i], start: i, end: i + 1, raw: text[i] });
      i += 1;
      continue;
    }
    const raw = text.slice(start, i);
    const number = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw);
    tokens.push({ type: number ? 'number' : 'ident', value: raw, start, end: i, raw });
  }
  return tokens;
}

class Parser {
  constructor(text) {
    this.text = text;
    this.tokens = tokenize(text);
    this.index = 0;
  }

  peek() {
    while (this.tokens[this.index] && this.tokens[this.index].type === 'comment') this.index += 1;
    return this.tokens[this.index] || null;
  }

  next() {
    const t = this.peek();
    if (t) this.index += 1;
    return t;
  }

  parseValue() {
    const t = this.next();
    if (!t) throw new ScriptError('expected value', this.text.length);
    if (t.type === 'open') {
      return this.parseContainer(t);
    }
    if (t.type === 'close') throw new ScriptError('unexpected close', t.start);
    if (t.type === 'op') throw new ScriptError('unexpected operator', t.start);
    return {
      type: 'scalar',
      tokenType: t.type,
      value: t.value,
      raw: t.raw,
      start: t.start,
      end: t.end,
    };
  }

  parseContainer(open) {
    const closeChar = open.value === '{' ? '}' : ']';
    const entries = [];
    for (;;) {
      const t = this.peek();
      if (!t) throw new ScriptError('unterminated container', open.start);
      if (t.type === 'close') {
        this.next();
        if (t.value !== closeChar) throw new ScriptError('mismatched close', t.start);
        return { type: 'object', entries, start: open.start, end: t.end };
      }
      if (t.type === 'open') {
        this.next();
        const value = this.parseContainer(t);
        entries.push({ key: null, op: null, bare: true, value, start: t.start, end: value.end });
        continue;
      }
      const keyToken = this.next();
      if (!keyToken || keyToken.type === 'close') throw new ScriptError('expected key', keyToken ? keyToken.start : this.text.length);
      const after = this.peek();
      if (after && after.type === 'op') {
        const op = this.next();
        const value = this.parseValue();
        entries.push({
          key: keyToken.value,
          keyRaw: keyToken.raw,
          keyType: keyToken.type,
          op: op.value,
          value,
          start: keyToken.start,
          end: value.end,
        });
        continue;
      }
      if (after && after.type === 'open') {
        const value = this.parseValue();
        entries.push({
          key: keyToken.value,
          keyRaw: keyToken.raw,
          keyType: keyToken.type,
          op: null,
          value,
          start: keyToken.start,
          end: value.end,
        });
        continue;
      }
      // Bare array element or a script line without an operator.
      entries.push({
        key: null,
        value: {
          type: 'scalar',
          tokenType: keyToken.type,
          value: keyToken.value,
          raw: keyToken.raw,
          start: keyToken.start,
          end: keyToken.end,
        },
        bare: true,
        start: keyToken.start,
        end: keyToken.end,
      });
    }
  }

  parseDocument() {
    const first = this.peek();
    if (first && first.type === 'open') {
      this.next();
      const root = this.parseContainer(first);
      const rest = this.peek();
      if (rest) throw new ScriptError('trailing content', rest.start);
      return root;
    }
    // Some fragments are a sequence of key/op/value entries without a wrapper.
    const root = { type: 'object', entries: [], start: 0, end: this.text.length };
    while (this.peek()) {
      const t = this.peek();
      if (t.type === 'close') throw new ScriptError('unexpected close', t.start);
      if (t.type === 'open') {
        this.next();
        const value = this.parseContainer(t);
        root.entries.push({ key: null, value, bare: true, start: t.start, end: value.end });
        continue;
      }
      const keyToken = this.next();
      const after = this.peek();
      if (after && after.type === 'op') {
        const op = this.next();
        const value = this.parseValue();
        root.entries.push({ key: keyToken.value, keyRaw: keyToken.raw, keyType: keyToken.type, op: op.value, value, start: keyToken.start, end: value.end });
      } else {
        root.entries.push({ key: null, value: { type: 'scalar', tokenType: keyToken.type, value: keyToken.value, raw: keyToken.raw, start: keyToken.start, end: keyToken.end }, bare: true, start: keyToken.start, end: keyToken.end });
      }
    }
    return root;
  }
}

function parseScript(text) {
  return new Parser(text).parseDocument();
}

function entriesByKey(node, key) {
  if (!node || node.type !== 'object') return [];
  return node.entries.filter((e) => e.key === key);
}

function firstEntry(node, key) {
  return entriesByKey(node, key)[0] || null;
}

function scalarValue(entry) {
  if (!entry || !entry.value) return null;
  return entry.value.type === 'scalar' ? entry.value.value : null;
}

function rawOf(text, nodeOrEntry) {
  if (!nodeOrEntry) return null;
  return text.slice(nodeOrEntry.start, nodeOrEntry.end);
}

function walk(node, fn) {
  if (!node) return;
  fn(node);
  if (node.type === 'object') {
    for (const entry of node.entries) walk(entry.value, fn);
  }
}

function unwrapDeclaration(root) {
  if (root && root.type === 'object' && root.entries.length === 1 && root.entries[0].op === '=' && root.entries[0].value && root.entries[0].value.type === 'object') return root.entries[0].value;
  return root;
}

module.exports = {
  ScriptError,
  unwrapDeclaration,
  tokenize,
  Parser,
  parseScript,
  entriesByKey,
  firstEntry,
  scalarValue,
  rawOf,
  walk,
};
