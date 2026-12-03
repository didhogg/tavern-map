'use strict';

const { T, K, LOOKUP_WIDTH, HEADER } = require('./constants');

const MONTH_START = [0, 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];

function decodeDate(raw) {
  if (!Number.isFinite(raw) || raw < 0) return null;
  const hour = (raw % 24) + 1;
  const t = Math.floor(raw / 24);
  const year = Math.floor(t / 365) - 5000;
  const doy = t - (year + 5000) * 365;
  if (doy < 0 || doy > 364) return null;
  let month = 1;
  for (let m = 12; m >= 1; m -= 1) {
    if (doy >= MONTH_START[m]) {
      month = m;
      break;
    }
  }
  const day = doy - MONTH_START[month] + 1;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return {
    raw,
    year,
    month,
    day,
    hour,
    sortKey: raw,
    gameTime: `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:00`,
  };
}

class SaveFormatError extends Error {
  constructor(message, position) {
    super(`${message} (offset ${position})`);
    this.name = 'SaveFormatError';
    this.position = position;
  }
}

class SaveReader {
  constructor(buffer, options = {}) {
    this.buf = buffer;
    this.pos = HEADER.length;
    this.len = buffer.length;
    this.f32Width = options.f32Width === 4 ? 4 : 8;
  }

  fail(message) {
    throw new SaveFormatError(message, this.pos);
  }

  readId() {
    if (this.pos + 2 > this.len) this.fail('unexpected end of file');
    const id = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return id;
  }

  peekId() {
    if (this.pos + 2 > this.len) return null;
    return this.buf.readUInt16LE(this.pos);
  }

  readU8() {
    if (this.pos + 1 > this.len) this.fail('unexpected end of file');
    const v = this.buf[this.pos];
    this.pos += 1;
    return v;
  }

  readU16() {
    if (this.pos + 2 > this.len) this.fail('unexpected end of file');
    const v = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }

  readU32() {
    if (this.pos + 4 > this.len) this.fail('unexpected end of file');
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  readI32() {
    if (this.pos + 4 > this.len) this.fail('unexpected end of file');
    const v = this.buf.readInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  readI64() {
    if (this.pos + 8 > this.len) this.fail('unexpected end of file');
    const v = this.buf.readBigInt64LE(this.pos);
    this.pos += 8;
    return v;
  }

  readU64() {
    if (this.pos + 8 > this.len) this.fail('unexpected end of file');
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }

  readF32() {
    if (this.f32Width === 8) {
      const raw = this.readI64();
      return Number(raw) / 100000;
    }
    return this.readI32() / 1000;
  }

  readF64() {
    const raw = this.readI64();
    const v = Number(raw) / 32768;
    return Math.floor(v * 100000) / 100000;
  }

  readString() {
    const len = this.readU16();
    if (this.pos + len > this.len) this.fail('string extends past end of file');
    const s = this.buf.toString('utf8', this.pos, this.pos + len);
    this.pos += len;
    return s;
  }

  readScalar(id) {
    switch (id) {
      case T.I32:
        return this.readI32();
      case T.U32:
        return this.readU32();
      case T.F32:
        return this.readF32();
      case T.F64:
        return this.readF64();
      case T.BOOL:
        return this.readU8() !== 0;
      case T.QUOTED:
      case T.UNQUOTED:
        return this.readString();
      case T.U64: {
        const v = this.readU64();
        return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
      }
      case T.I64: {
        const v = this.readI64();
        return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(v)
          : v.toString();
      }
      default: {
        const w = LOOKUP_WIDTH[id];
        if (w) {
          let v = 0;
          for (let i = 0; i < w; i += 1) v |= this.readU8() << (8 * i);
          return `#lookup:${v}`;
        }
        // Unknown identifier used as a value. Preserve it rather than guessing.
        return `#0x${id.toString(16)}`;
      }
    }
  }

  readKey(id) {
    if (id === T.QUOTED || id === T.UNQUOTED) {
      return { type: 'string', name: this.readString() };
    }
    if (id === T.U32) {
      return { type: 'number', name: String(this.readU32()) };
    }
    if (id === T.I32) {
      return { type: 'number', name: String(this.readI32()) };
    }
    if (id === T.U64) {
      return { type: 'number', name: String(this.readU64()) };
    }
    if (id === T.I64) {
      return { type: 'number', name: String(this.readI64()) };
    }
    const w = LOOKUP_WIDTH[id];
    if (w) {
      let v = 0;
      for (let i = 0; i < w; i += 1) v |= this.readU8() << (8 * i);
      return { type: 'lookup', name: String(v), lookupIndex: v };
    }
    return { type: 'token', name: `#0x${id.toString(16)}`, id };
  }

  skipPayload(id) {
    switch (id) {
      case T.I32:
      case T.U32:
      case T.F32:
        this.pos += id === T.F32 ? this.f32Width : 4;
        break;
      case T.F64:
      case T.U64:
      case T.I64:
        this.pos += 8;
        break;
      case T.BOOL:
        this.pos += 1;
        break;
      case T.QUOTED:
      case T.UNQUOTED: {
        if (this.pos + 2 > this.len) this.fail('missing string length');
        const len = this.buf.readUInt16LE(this.pos);
        this.pos += 2 + len;
        break;
      }
      case T.RGB:
        this.skipRgb();
        break;
      default: {
        const w = LOOKUP_WIDTH[id];
        if (w) this.pos += w;
        if (id >= 0x0d47 && id <= 0x0d55) {
          const offset = id - 0x0d47;
          const negative = offset > 7;
          this.pos += offset - (negative ? 7 : 0);
        }
      }
    }
    if (this.pos > this.len) this.fail('payload extends past end of file');
  }

  skipRgb() {
    // RGB payload: OPEN, 3 or 4 x U32, CLOSE.
    let depth = 0;
    for (;;) {
      const id = this.readId();
      if (id === T.OPEN) {
        depth += 1;
      } else if (id === T.CLOSE) {
        if (depth === 0) return;
        depth -= 1;
      } else if (id === T.U32) {
        this.pos += 4;
      } else {
        this.fail('malformed RGB payload');
      }
    }
  }

  skipValue(id) {
    if (id === T.OPEN) {
      this.skipContainer();
      return;
    }
    this.skipPayload(id);
  }

  // Hot path: called after an OPEN token has been consumed.
  skipContainer() {
    const buf = this.buf;
    const len = this.len;
    const f32Width = this.f32Width;
    let pos = this.pos;
    let depth = 1;
    while (depth > 0) {
      if (pos + 2 > len) {
        this.pos = pos;
        this.fail('unterminated container');
      }
      const id = buf.readUInt16LE(pos);
      pos += 2;
      switch (id) {
        case T.OPEN:
          depth += 1;
          break;
        case T.CLOSE:
          depth -= 1;
          break;
        case T.I32:
        case T.U32:
          pos += 4;
          break;
        case T.F32:
          pos += f32Width;
          break;
        case T.F64:
        case T.U64:
        case T.I64:
          pos += 8;
          break;
        case T.BOOL:
          pos += 1;
          break;
        case T.QUOTED:
        case T.UNQUOTED: {
          if (pos + 2 > len) {
            this.pos = pos;
            this.fail('missing string length');
          }
          const n = buf.readUInt16LE(pos);
          pos += 2 + n;
          break;
        }
        case T.RGB: {
          let inner = 0;
          for (;;) {
            if (pos + 2 > len) {
              this.pos = pos;
              this.fail('truncated RGB');
            }
            const t = buf.readUInt16LE(pos);
            pos += 2;
            if (t === T.OPEN) inner += 1;
            else if (t === T.CLOSE) {
              if (inner === 0) break;
              inner -= 1;
            } else if (t === T.U32) pos += 4;
            else {
              this.pos = pos;
              this.fail('malformed RGB');
            }
          }
          break;
        }
        default: {
          const w = LOOKUP_WIDTH[id];
          if (w) pos += w;
          if (id >= 0x0d47 && id <= 0x0d55) {
            const offset = id - 0x0d47;
            const negative = offset > 7;
            pos += offset - (negative ? 7 : 0);
          }
        }
      }
      if (pos > len) {
        this.pos = pos;
        this.fail('payload extends past end of file');
      }
    }
    this.pos = pos;
  }

  parseStringArray() {
    // Called after the OPEN token.
    const out = [];
    for (;;) {
      const id = this.readId();
      if (id === T.CLOSE) return out;
      if (id === T.QUOTED || id === T.UNQUOTED) out.push(this.readString());
      else if (id === T.OPEN) this.skipContainer();
      else this.skipPayload(id);
    }
  }

  parseVariables(maxScalars = 400) {
    // Called after the OPEN token.
    const values = {};
    const nestedKeys = [];
    let scalars = 0;
    let nested = 0;
    let truncated = false;
    for (;;) {
      const keyId = this.readId();
      if (keyId === T.CLOSE) break;
      if (keyId === T.OPEN) {
        this.skipContainer();
        continue;
      }
      if (keyId === T.EQUAL) continue;
      const key = this.readKey(keyId);
      const next = this.peekId();
      if (next === null) this.fail('unexpected end of variables');
      if (next !== T.EQUAL) {
        // Bare array element, not a key/value pair.
        continue;
      }
      this.readId(); // '='
      const valueId = this.readId();
      if (valueId === T.OPEN) {
        nested += 1;
        if (nestedKeys.length < 5 && key.name) nestedKeys.push(key.name);
        this.skipContainer();
        continue;
      }
      if (scalars >= maxScalars) {
        truncated = true;
        this.skipValue(valueId);
        continue;
      }
      values[key.name] = this.readScalar(valueId);
      scalars += 1;
    }
    return { values, scalars, nested, truncated, nestedKeys };
  }

  parseStates() {
    // Called after the OPEN token.
    const states = {};
    const stateVariables = {};
    const stateVariableMeta = {};
    let count = 0;
    for (;;) {
      const keyId = this.readId();
      if (keyId === T.CLOSE) break;
      if (keyId === T.OPEN) {
        this.skipContainer();
        continue;
      }
      if (keyId === T.EQUAL) continue;
      const key = this.readKey(keyId);
      const eq = this.readId();
      if (eq !== T.EQUAL) this.fail('expected = after state key');
      const vId = this.readId();
      if (vId !== T.OPEN) {
        this.skipValue(vId);
        continue;
      }
      const stateId = key.type === 'number' || key.type === 'lookup' ? Number(key.name) : null;
      let owner = null;
      let controller = null;
      let variables = null;
      for (;;) {
        const childId = this.readId();
        if (childId === T.CLOSE) break;
        if (childId === T.OPEN) {
          this.skipContainer();
          continue;
        }
        if (childId === T.EQUAL) continue;
        const childKey = this.readKey(childId);
        const childEq = this.readId();
        if (childEq !== T.EQUAL) this.fail('expected = after state field');
        const childValueId = this.readId();
        if (childValueId === T.OPEN) {
          if (childId === K.VARIABLES) {
            const parsed = this.parseVariables(200);
            if (parsed.scalars > 0) {
              variables = parsed.values;
              stateVariableMeta[stateId] = {
                nestedKeys: parsed.nestedKeys,
                nested: parsed.nested,
                truncated: parsed.truncated,
              };
            }
          } else {
            this.skipContainer();
          }
          continue;
        }
        if (childId === K.STATE_OWNER || childId === K.STATE_CONTROLLER) {
          const v = this.readScalar(childValueId);
          if (typeof v === 'string') {
            if (childId === K.STATE_OWNER) owner = v || null;
            else controller = v || null;
          }
        } else {
          this.skipValue(childValueId);
        }
      }
      if (stateId !== null && Number.isFinite(stateId)) {
        states[stateId] = { owner, controller };
        if (variables) stateVariables[stateId] = variables;
      }
      count += 1;
    }
    return { states, stateVariables, stateVariableMeta, count };
  }

  parseProvinces() {
    // Called after the OPEN token. Province control overrides are sparse.
    const provinces = {};
    let count = 0;
    for (;;) {
      const keyId = this.readId();
      if (keyId === T.CLOSE) break;
      if (keyId === T.OPEN) {
        this.skipContainer();
        continue;
      }
      if (keyId === T.EQUAL) continue;
      const key = this.readKey(keyId);
      const eq = this.readId();
      if (eq !== T.EQUAL) this.fail('expected = after province key');
      const vId = this.readId();
      if (vId !== T.OPEN) {
        this.skipValue(vId);
        continue;
      }
      const provinceId = /^\d+$/.test(String(key.name)) ? Number(key.name) : null;
      let controller = null;
      for (;;) {
        const childId = this.readId();
        if (childId === T.CLOSE) break;
        if (childId === T.OPEN) {
          this.skipContainer();
          continue;
        }
        if (childId === T.EQUAL) continue;
        this.readKey(childId);
        const childEq = this.readId();
        if (childEq !== T.EQUAL) this.fail('expected = after province field');
        const childValueId = this.readId();
        if (childValueId === T.OPEN) {
          this.skipContainer();
          continue;
        }
        if (childId === K.STATE_CONTROLLER) {
          const v = this.readScalar(childValueId);
          if (typeof v === 'string' && v) controller = v;
        } else {
          this.skipValue(childValueId);
        }
      }
      if (provinceId !== null && Number.isFinite(provinceId)) {
        provinces[provinceId] = { controller };
      }
      count += 1;
    }
    return { provinces, count };
  }

  parseCountries(playerTag) {
    // Called after the OPEN token.
    const countries = {};
    const countryVariables = {};
    const countryVariableMeta = {};
    let count = 0;
    for (;;) {
      const keyId = this.readId();
      if (keyId === T.CLOSE) break;
      if (keyId === T.OPEN) {
        this.skipContainer();
        continue;
      }
      if (keyId === T.EQUAL) continue;
      const key = this.readKey(keyId);
      const eq = this.readId();
      if (eq !== T.EQUAL) this.fail('expected = after country key');
      const vId = this.readId();
      if (vId !== T.OPEN) {
        this.skipValue(vId);
        continue;
      }
      const tag = key.name;
      let variables = null;
      for (;;) {
        const childId = this.readId();
        if (childId === T.CLOSE) break;
        if (childId === T.OPEN) {
          this.skipContainer();
          continue;
        }
        if (childId === T.EQUAL) continue;
        this.readKey(childId); // consume key payload if any
        const childEq = this.readId();
        if (childEq !== T.EQUAL) this.fail('expected = after country field');
        const childValueId = this.readId();
        if (childValueId === T.OPEN) {
          if (childId === K.VARIABLES) {
            const cap = playerTag && tag === playerTag ? 8000 : 300;
            const parsed = this.parseVariables(cap);
            if (parsed.scalars > 0) {
              variables = parsed.values;
              countryVariableMeta[tag] = {
                nestedKeys: parsed.nestedKeys,
                nested: parsed.nested,
                truncated: parsed.truncated,
              };
            }
          } else {
            this.skipContainer();
          }
          continue;
        }
        this.skipValue(childValueId);
      }
      if (tag) {
        countries[tag] = { variables };
        if (variables) countryVariables[tag] = variables;
      }
      count += 1;
    }
    return { countries, countryVariables, countryVariableMeta, count };
  }

  parseSave() {
    if (this.len < HEADER.length || !this.buf.subarray(0, HEADER.length).equals(HEADER)) {
      throw new Error('not a HOI4 binary save (missing HOI4bin header)');
    }
    const result = {
      header: 'HOI4bin',
      f32Width: this.f32Width,
      playerTag: null,
      date: null,
      dateRaw: null,
      version: null,
      gameUniqueId: null,
      saveVersion: null,
      minorSaveVersion: null,
      mods: [],
      states: {},
      stateVariables: {},
      stateVariableMeta: {},
      provinces: {},
      countries: {},
      countryVariables: {},
      countryVariableMeta: {},
      stateCount: 0,
      provinceCount: 0,
      countryCount: 0,
    };
    while (this.pos < this.len) {
      const keyId = this.readId();
      if (keyId === T.CLOSE) break;
      if (keyId === T.OPEN) {
        this.skipContainer();
        continue;
      }
      if (keyId === T.EQUAL) continue;
      const eq = this.readId();
      if (eq !== T.EQUAL) this.fail('expected = after top-level key');
      const vId = this.readId();
      switch (keyId) {
        case K.PLAYER:
          if (vId === T.QUOTED || vId === T.UNQUOTED) result.playerTag = this.readString();
          else this.skipValue(vId);
          break;
        case K.DATE: {
          if (vId === T.I32) {
            const raw = this.readI32();
            result.dateRaw = raw;
            result.date = decodeDate(raw);
          } else this.skipValue(vId);
          break;
        }
        case K.VERSION:
          if (vId === T.QUOTED || vId === T.UNQUOTED) result.version = this.readString();
          else this.skipValue(vId);
          break;
        case K.GAME_UNIQUE_ID:
          if (vId === T.QUOTED || vId === T.UNQUOTED) result.gameUniqueId = this.readString();
          else this.skipValue(vId);
          break;
        case K.SAVE_VERSION:
          if (vId === T.I32) result.saveVersion = this.readI32();
          else this.skipValue(vId);
          break;
        case K.MINOR_SAVE_VERSION:
          if (vId === T.I32) result.minorSaveVersion = this.readI32();
          else this.skipValue(vId);
          break;
        case K.MODS:
          if (vId === T.OPEN) result.mods = this.parseStringArray();
          else this.skipValue(vId);
          break;
        case K.STATES:
          if (vId === T.OPEN) {
            const parsed = this.parseStates();
            result.states = parsed.states;
            result.stateVariables = parsed.stateVariables;
            result.stateVariableMeta = parsed.stateVariableMeta;
            result.stateCount = parsed.count;
          } else this.skipValue(vId);
          break;
        case K.PROVINCES:
          if (vId === T.OPEN) {
            const parsed = this.parseProvinces();
            result.provinces = parsed.provinces;
            result.provinceCount = parsed.count;
          } else this.skipValue(vId);
          break;
        case K.COUNTRIES:
          if (vId === T.OPEN) {
            const parsed = this.parseCountries(result.playerTag);
            result.countries = parsed.countries;
            result.countryVariables = parsed.countryVariables;
            result.countryVariableMeta = parsed.countryVariableMeta;
            result.countryCount = parsed.count;
          } else this.skipValue(vId);
          break;
        default:
          this.skipValue(vId);
      }
    }
    if (this.pos !== this.len) {
      this.fail(`trailing bytes after top-level object (${this.len - this.pos} bytes)`);
    }
    if (!result.playerTag) throw new Error('save has no player tag');
    if (!result.date) throw new Error('save has no valid date');
    if (!result.gameUniqueId) throw new Error('save has no game_unique_id');
    if (result.stateCount === 0) throw new Error('save has no states');
    if (result.countryCount === 0) throw new Error('save has no countries');
    return result;
  }
}

function parseSaveBuffer(buffer, options = {}) {
  const reader = new SaveReader(buffer, options);
  return reader.parseSave();
}

module.exports = { SaveReader, parseSaveBuffer, decodeDate, SaveFormatError };




