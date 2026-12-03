'use strict';

const { SaveReader, decodeDate } = require('../hoi4/binary');
const { T, K, LOOKUP_WIDTH, HEADER } = require('../hoi4/constants');

function fixedText(raw, scale, decimals) {
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const unit = BigInt(scale);
  const whole = abs / unit;
  const frac = abs % unit;
  const fracText = frac.toString().padStart(decimals, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${fracText}`;
}

class SaveReaderV2 extends SaveReader {
  exactScalar(id, tokenStart) {
    const start = tokenStart == null ? this.pos : tokenStart;
    switch (id) {
      case T.I32: {
        const v = this.readI32();
        return { valueType: 'i32', valueText: String(v), valueJson: v, rawValue: String(v), status: 'present', start, end: this.pos };
      }
      case T.U32: {
        const v = this.readU32();
        return { valueType: 'u32', valueText: String(v), valueJson: v, rawValue: String(v), status: 'present', start, end: this.pos };
      }
      case T.F32: {
        if (this.f32Width === 8) {
          const raw = this.readI64();
          const text = fixedText(raw, 100000, 5);
          return { valueType: 'fixed_8', valueText: text, valueJson: text, rawValue: raw.toString(), status: 'present', start, end: this.pos };
        }
        const raw = this.readI32();
        const text = fixedText(BigInt(raw), 1000, 3);
        return { valueType: 'fixed_4', valueText: text, valueJson: text, rawValue: String(raw), status: 'present', start, end: this.pos };
      }
      case T.F64: {
        const raw = this.readI64();
        const text = fixedText(raw, 32768, 8);
        return { valueType: 'fixed_f64', valueText: text, valueJson: text, rawValue: raw.toString(), status: 'present', start, end: this.pos };
      }
      case T.BOOL: {
        const v = this.readU8() !== 0;
        return { valueType: 'bool', valueText: v ? 'true' : 'false', valueJson: v, rawValue: v ? '1' : '0', status: 'present', start, end: this.pos };
      }
      case T.QUOTED:
      case T.UNQUOTED: {
        const v = this.readString();
        return { valueType: id === T.QUOTED ? 'string_quoted' : 'string_unquoted', valueText: v, valueJson: v, rawValue: v, status: v === '' ? 'explicit_empty' : 'present', start, end: this.pos };
      }
      case T.U64: {
        const v = this.readU64();
        const safe = v <= BigInt(Number.MAX_SAFE_INTEGER);
        return { valueType: 'u64', valueText: v.toString(), valueJson: safe ? Number(v) : v.toString(), rawValue: v.toString(), status: 'present', start, end: this.pos };
      }
      case T.I64: {
        const v = this.readI64();
        const safe = v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER);
        return { valueType: 'i64', valueText: v.toString(), valueJson: safe ? Number(v) : v.toString(), rawValue: v.toString(), status: 'present', start, end: this.pos };
      }
      default: {
        const w = LOOKUP_WIDTH[id];
        if (w) {
          let v = 0;
          for (let i = 0; i < w; i += 1) v |= this.readU8() << (8 * i);
          return { valueType: 'lookup', valueText: String(v), valueJson: String(v), rawValue: String(v), status: 'unknown_encoding', lookupWidth: w, start, end: this.pos };
        }
        return { valueType: 'unknown_token', valueText: `#0x${id.toString(16)}`, valueJson: `#0x${id.toString(16)}`, rawValue: String(id), status: 'unknown_encoding', start, end: this.pos };
      }
    }
  }

  bareValue(key) {
    if (key.type === 'string') return { valueType: 'string_bare', valueText: key.name, valueJson: key.name, rawValue: key.name, status: key.name === '' ? 'explicit_empty' : 'present' };
    return { valueType: key.type === 'lookup' ? 'lookup_bare' : 'number_bare', valueText: String(key.name), valueJson: String(key.name), rawValue: String(key.name), status: key.type === 'lookup' ? 'unknown_encoding' : 'present' };
  }

  parseVariableContainerLossless() {
    const entries = [];
    let ordinal = 0;
    let nested = 0;
    for (;;) {
      const keyId = this.readId();
      if (keyId === T.CLOSE) break;
      if (keyId === T.OPEN) {
        const start = this.pos - 2;
        this.skipContainer();
        entries.push({ key: null, keyRaw: null, keyType: 'open', ordinal: ordinal++, kind: 'container', bare: true, rawStart: start, rawEnd: this.pos, status: 'nested_container' });
        nested += 1;
        continue;
      }
      if (keyId === T.EQUAL) continue;
      const key = this.readKey(keyId);
      const next = this.peekId();
      if (next !== T.EQUAL) {
        const b = this.bareValue(key);
        entries.push({ key: key.name, keyRaw: key.name, keyType: key.type, ordinal: ordinal++, kind: 'bare', bare: true, ...b, rawStart: keyId === T.QUOTED || keyId === T.UNQUOTED ? this.pos : null });
        continue;
      }
      const eq = this.readId();
      if (eq !== T.EQUAL) this.fail('expected = after variable key');
      const tokenStart = this.pos;
      const valueId = this.readId();
      if (valueId === T.OPEN) {
        this.skipContainer();
        entries.push({
          key: key.name,
          keyRaw: key.name,
          keyType: key.type,
          ordinal: ordinal++,
          kind: 'container',
          rawStart: tokenStart,
          rawEnd: this.pos,
          status: 'nested_container',
        });
        nested += 1;
        continue;
      }
      const exact = this.exactScalar(valueId, tokenStart);
      entries.push({
        key: key.name,
        keyRaw: key.name,
        keyType: key.type,
        ordinal: ordinal++,
        kind: 'scalar',
        ...exact,
      });
    }
    return { entries, nested, scalarCount: entries.filter((e) => e.kind === 'scalar').length, byteLength: this.pos - this._containerStart };
  }

  parseStateV2() {
    const states = {};
    const rawById = {};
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
      const objectStart = this.pos - 2;
      const vId = this.readId();
      if (vId !== T.OPEN) {
        this.skipValue(vId);
        continue;
      }
      this._containerStart = this.pos;
      const stateId = /^-?\d+$/.test(String(key.name)) ? Number(key.name) : null;
      const state = { objectStart, owner: null, controller: null, ownerExact: null, controllerExact: null, variables: null, variablesRaw: null, variablesRawStart: null, variablesMeta: null, fields: [] };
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
        const valueStart = this.pos;
        const childValueId = this.readId();
        if (childValueId === T.OPEN) {
          if (childId === K.VARIABLES) {
            this._containerStart = this.pos;
            const parsed = this.parseVariableContainerLossless();
            state.variables = parsed.entries;
            state.variablesRaw = this.buf.subarray(valueStart, this.pos);
            state.variablesMeta = { scalarCount: parsed.scalarCount, nested: parsed.nested, byteLength: this.pos - valueStart };
          } else {
            this.skipContainer();
            state.fields.push({ key: childKey.name, rawStart: valueStart, rawEnd: this.pos, status: 'raw_only' });
          }
          continue;
        }
        if (childId === K.STATE_OWNER || childId === K.STATE_CONTROLLER) {
          const exact = this.exactScalar(childValueId, valueStart);
          if (childId === K.STATE_OWNER) {
            state.owner = exact.valueText || null;
            state.ownerExact = exact;
          } else {
            state.controller = exact.valueText || null;
            state.controllerExact = exact;
          }
        } else {
          const exact = this.exactScalar(childValueId, valueStart);
          state.fields.push({ key: childKey.name, ...exact, rawStart: valueStart, rawEnd: this.pos });
        }
      }
      if (stateId !== null && Number.isFinite(stateId)) {
        states[stateId] = state;
        rawById[stateId] = this.buf.subarray(objectStart, this.pos);
      }
      count += 1;
    }
    return { states, rawById, count };
  }

  parseProvincesV2() {
    const provinces = {};
    const rawById = {};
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
      const objectStart = this.pos - 2;
      const vId = this.readId();
      if (vId !== T.OPEN) {
        this.skipValue(vId);
        continue;
      }
      const provinceId = /^-?\d+$/.test(String(key.name)) ? Number(key.name) : null;
      let controller = null;
      let controllerExact = null;
      let owner = null;
      let ownerExact = null;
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
        const valueStart = this.pos;
        const childValueId = this.readId();
        if (childValueId === T.OPEN) {
          this.skipContainer();
          continue;
        }
        if (childId === K.STATE_CONTROLLER) {
          const exact = this.exactScalar(childValueId, valueStart);
          controller = exact.valueText || null;
          controllerExact = exact;
        } else if (childId === K.STATE_OWNER) {
          const exact = this.exactScalar(childValueId, valueStart);
          owner = exact.valueText || null;
          ownerExact = exact;
        } else {
          this.skipValue(childValueId);
        }
      }
      if (provinceId !== null && Number.isFinite(provinceId)) {
        provinces[provinceId] = { controller, owner, controllerExact, ownerExact };
        rawById[provinceId] = this.buf.subarray(objectStart, this.pos);
      }
      count += 1;
    }
    return { provinces, rawById, count };
  }

  parseCountriesV2() {
    const countries = {};
    const rawById = {};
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
      const objectStart = this.pos - 2;
      const vId = this.readId();
      if (vId !== T.OPEN) {
        this.skipValue(vId);
        continue;
      }
      const tag = key.name;
      const country = { objectStart, variables: null, variablesRaw: null, variablesRawStart: null, variablesMeta: null, fields: [] };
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
        if (childEq !== T.EQUAL) this.fail('expected = after country field');
        const valueStart = this.pos;
        const childValueId = this.readId();
        if (childValueId === T.OPEN) {
          if (childId === K.VARIABLES) {
            this._containerStart = this.pos;
            const parsed = this.parseVariableContainerLossless();
            country.variables = parsed.entries;
            country.variablesRaw = this.buf.subarray(valueStart, this.pos);
            country.variablesMeta = { scalarCount: parsed.scalarCount, nested: parsed.nested, byteLength: this.pos - valueStart };
          } else {
            this.skipContainer();
            country.fields.push({ key: childKey.name, rawStart: valueStart, rawEnd: this.pos, status: 'raw_only' });
          }
          continue;
        }
        const exact = this.exactScalar(childValueId, valueStart);
        country.fields.push({ key: childKey.name, ...exact, rawStart: valueStart, rawEnd: this.pos });
      }
      if (tag) {
        countries[tag] = country;
        rawById[tag] = this.buf.subarray(objectStart, this.pos);
      }
      count += 1;
    }
    return { countries, rawById, count };
  }

  parseSaveV2() {
    if (this.len < HEADER.length || !this.buf.subarray(0, HEADER.length).equals(HEADER)) {
      throw new Error('not a HOI4 binary save');
    }
    const result = {
      format: 'HOI4bin',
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
      stateRaw: {},
      provinces: {},
      provinceRaw: {},
      countries: {},
      countryRaw: {},
      sections: [],
      stateCount: 0,
      provinceCount: 0,
      countryCount: 0,
    };
    while (this.pos < this.len) {
      const sectionStart = this.pos;
      const keyId = this.readId();
      if (keyId === T.CLOSE) break;
      if (keyId === T.OPEN) {
        this.skipContainer();
        continue;
      }
      if (keyId === T.EQUAL) continue;
      const key = this.readKey(keyId);
      const eq = this.readId();
      if (eq !== T.EQUAL) this.fail('expected = after top-level key');
      const valueStart = this.pos;
      const vId = this.readId();
      const section = { key: key.name, keyId, type: key.type, rawStart: sectionStart, valueStart, rawEnd: null, status: 'parsed' };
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
            const parsed = this.parseStateV2();
            result.states = parsed.states;
            result.stateRaw = parsed.rawById;
            result.stateCount = parsed.count;
          } else this.skipValue(vId);
          break;
        case K.PROVINCES:
          if (vId === T.OPEN) {
            const parsed = this.parseProvincesV2();
            result.provinces = parsed.provinces;
            result.provinceRaw = parsed.rawById;
            result.provinceCount = parsed.count;
          } else this.skipValue(vId);
          break;
        case K.COUNTRIES:
          if (vId === T.OPEN) {
            const parsed = this.parseCountriesV2();
            result.countries = parsed.countries;
            result.countryRaw = parsed.rawById;
            result.countryCount = parsed.count;
          } else this.skipValue(vId);
          break;
        default:
          this.skipValue(vId);
          section.status = 'raw_only';
          break;
      }
      section.rawEnd = this.pos;
      result.sections.push(section);
    }
    if (this.pos !== this.len) this.fail(`trailing bytes after top-level object (${this.len - this.pos} bytes)`);
    if (!result.playerTag) throw new Error('save has no player tag');
    if (!result.date) throw new Error('save has no valid date');
    if (!result.gameUniqueId) throw new Error('save has no game_unique_id');
    if (result.stateCount === 0) throw new Error('save has no states');
    if (result.countryCount === 0) throw new Error('save has no countries');
    return result;
  }
}

function parseSaveBufferV2(buffer, options = {}) {
  const reader = new SaveReaderV2(buffer, options);
  return reader.parseSaveV2();
}

module.exports = { SaveReaderV2, parseSaveBufferV2 };


