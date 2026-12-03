'use strict';

const fs = require('fs');
const path = require('path');

const EVENT_START = /(?:^|\n)[ \t]*(country_event|news_event|state_event|unit_leader_event|operative_leader_event)\s*=\s*\{/g;

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function cleanLoc(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/§[A-Za-z!]/g, '')
    .replace(/£[A-Za-z0-9_.]+/g, '')
    .replace(/\\n/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function findBlockEnd(text, start) {
  let depth = 1;
  let inString = false;
  let inComment = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (inComment) {
      if (c === '\n') inComment = false;
      continue;
    }
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '#') {
      inComment = true;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

class Indexer {
  constructor(playset, options = {}) {
    this.playset = playset;
    this.values = new Map();
    this.countryByTag = new Map();
    this.tagByName = new Map();
    this.countryTags = new Set();
    this.ideologies = new Set();
    this.stateNames = new Map();
    this.eventIndex = new Map();
    this.provinceToState = new Map();
    this.ready = false;
    this.builtAt = null;
    this.stats = {};
    this.log = options.log || (() => {});
  }

  loadCountryTagsAndIdeologies() {
    for (const file of this.playset.resolveFiles('common/country_tags')) {
      if (!file.toLowerCase().endsWith('.txt')) continue;
      let text;
      try {
        text = stripBom(fs.readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      const re = /(?:^|\n)\s*([A-Z]{3})\s*=\s*"/g;
      let m;
      while ((m = re.exec(text))) this.countryTags.add(m[1]);
    }
    for (const file of this.playset.resolveFiles('common/ideologies')) {
      if (!file.toLowerCase().endsWith('.txt')) continue;
      let text;
      try {
        text = stripBom(fs.readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      const re = /(?:^|\n)\s*([a-z_][a-z0-9_]*)\s*=\s*\{/g;
      let m;
      while ((m = re.exec(text))) this.ideologies.add(m[1]);
    }
  }

  addCountryName(name, tag, isDef = false) {
    if (!name || !tag) return;
    const prev = this.tagByName.get(name);
    if (prev === undefined) this.tagByName.set(name, tag);
    else if (prev !== tag) this.tagByName.set(name, null);
    if (!isDef && !this.countryByTag.has(tag)) this.countryByTag.set(tag, name);
  }

  build() {
    const t0 = Date.now();
    this.loadCountryTagsAndIdeologies();
    const locFiles = this.playset.getLocalisationFiles();
    for (const file of locFiles) {
      let text;
      try {
        text = stripBom(fs.readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      for (const line of text.split(/\r?\n/)) {
        if (!line || line[0] === '#') continue;
        const m = /^\s*([A-Za-z0-9_.\-]+):(?:\d+)?\s+"((?:[^"\\]|\\.)*)"/.exec(line);
        if (!m) continue;
        const key = m[1];
        const value = cleanLoc(m[2].replace(/\\"/g, '"'));
        this.values.set(key, value);
      }
    }
    const locMs = Date.now() - t0;

    for (const [key, value] of this.values) {
      if (/^[A-Z]{3}$/.test(key)) {
        if (this.countryTags.size === 0 || this.countryTags.has(key)) {
          this.countryByTag.set(key, value);
          this.addCountryName(value, key);
        }
      } else {
        const defm = /^([A-Z]{3})_(DEF|ADJ)$/.exec(key);
        if (defm && (this.countryTags.size === 0 || this.countryTags.has(defm[1]))) {
          this.addCountryName(value, defm[1], true);
        }
        const m = /^([A-Z]{3})_([a-z_][a-z0-9_]*?)(_DEF)?$/.exec(key);
        if (m && (this.countryTags.size === 0 || this.countryTags.has(m[1]))) {
          if (this.ideologies.has(m[2])) {
            this.addCountryName(value, m[1], Boolean(m[3]));
          } else if (m[2] === 'def' || m[2] === 'adj') {
            this.addCountryName(value, m[1], true);
          }
        }
      }
      const sm = /^STATE_(\d+)$/.exec(key);
      if (sm) this.stateNames.set(Number(sm[1]), value);
    }

    const t1 = Date.now();
    const eventFiles = this.playset.getActiveEventFiles();
    for (const file of eventFiles) {
      let text;
      try {
        text = stripBom(fs.readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      EVENT_START.lastIndex = 0;
      let m;
      while ((m = EVENT_START.exec(text))) {
        const open = text.indexOf('{', m.index);
        if (open < 0) break;
        const close = findBlockEnd(text, open + 1);
        if (close < 0) break;
        const block = text.slice(open + 1, close);
        const idm = /(?:^|\s)id\s*=\s*([A-Za-z0-9_.\-]+)/.exec(block);
        if (idm) {
          const tm = /(?:^|\s)title\s*=\s*([A-Za-z0-9_.\-]+)/.exec(block);
          const dm = /(?:^|\s)desc\s*=\s*([A-Za-z0-9_.\-]+)/.exec(block);
          this.eventIndex.set(idm[1], {
            titleKey: tm ? tm[1] : null,
            descKey: dm ? dm[1] : null,
            type: m[1],
            file: path.basename(file),
          });
        }
        EVENT_START.lastIndex = close + 1;
      }
    }
    const eventMs = Date.now() - t1;

    const t2 = Date.now();
    const stateFiles = this.playset.getActiveStateFiles();
    for (const file of stateFiles) {
      let text;
      try {
        text = stripBom(fs.readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      const startRe = /(?:^|\n)[ \t]*state\s*=\s*\{/g;
      let m;
      while ((m = startRe.exec(text))) {
        const open = text.indexOf('{', m.index);
        if (open < 0) break;
        const close = findBlockEnd(text, open + 1);
        if (close < 0) break;
        const block = text.slice(open + 1, close);
        const idm = /(?:^|\n)\s*id\s*=\s*(\d+)/.exec(block);
        const pm = /provinces\s*=\s*\{([\s\S]*?)\}/.exec(block);
        if (idm && pm) {
          const stateId = Number(idm[1]);
          const provinces = pm[1].match(/\d+/g) || [];
          for (const p of provinces) this.provinceToState.set(Number(p), stateId);
        }
        startRe.lastIndex = close + 1;
      }
    }
    const stateMs = Date.now() - t2;

    this.stats = {
      locFiles: locFiles.length,
      locKeys: this.values.size,
      eventFiles: eventFiles.length,
      events: this.eventIndex.size,
      stateFiles: stateFiles.length,
      provinceStateEntries: this.provinceToState.size,
      ms: { loc: locMs, events: eventMs, states: stateMs, total: Date.now() - t0 },
    };
    this.ready = true;
    this.builtAt = new Date().toISOString();
    this.log(
      `index ready: ${this.stats.locKeys} loc keys, ${this.stats.events} events, ` +
        `${this.stats.provinceStateEntries} province->state in ${this.stats.ms.total}ms`
    );
    return this.stats;
  }

  tagForCountryName(name) {
    if (!name) return null;
    const direct = this.tagByName.get(name);
    if (direct !== undefined) return direct;
    const cleaned = cleanLoc(name);
    const v = this.tagByName.get(cleaned);
    return v === undefined ? null : v;
  }

  countryName(tag) {
    return this.countryByTag.get(tag) || tag || null;
  }

  stateName(id) {
    return this.stateNames.get(Number(id)) || `州 ${id}`;
  }

  stateForProvince(provinceId) {
    return this.provinceToState.get(Number(provinceId)) || null;
  }

  eventTitle(id) {
    const entry = this.eventIndex.get(id);
    const keys = [];
    if (entry && entry.titleKey) keys.push(entry.titleKey);
    keys.push(`${id}.t`, id);
    for (const key of keys) {
      const v = this.values.get(key);
      if (v) return v;
    }
    return id;
  }

  eventDescription(id, max = 400) {
    const entry = this.eventIndex.get(id);
    const keys = [];
    if (entry && entry.descKey) keys.push(entry.descKey);
    keys.push(`${id}.d`);
    for (const key of keys) {
      const v = this.values.get(key);
      if (v) return v.length > max ? v.slice(0, max) : v;
    }
    return null;
  }

  focusTitle(id) {
    return this.values.get(id) || this.values.get(`${id}_title`) || id;
  }

  decisionTitle(id) {
    return this.values.get(id) || this.values.get(`${id}_title`) || id;
  }

  localised(key) {
    return this.values.get(key) || null;
  }
}

module.exports = { Indexer, cleanLoc, findBlockEnd };
