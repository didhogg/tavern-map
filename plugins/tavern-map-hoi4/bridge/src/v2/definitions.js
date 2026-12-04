'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { transaction, setMeta, getMeta } = require('./db');
const { contentKeyOf } = require('../hoi4/playset');
const { parseScript, entriesByKey, firstEntry, scalarValue, rawOf } = require('./script');

function unwrapDeclaration(root) {
  if (root && root.type === 'object' && root.entries.length === 1 && root.entries[0].op === '=' && root.entries[0].value && root.entries[0].value.type === 'object') {
    return root.entries[0].value;
  }
  return root;
}
function shortHash(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

function logTemplates(root) {
  const templates = [];
  function walk(object, block, optionIndex) {
    for (const entry of object?.entries || []) {
      if (entry.key === 'log' && entry.op === '=') {
        const text = scalarValue(entry);
        if (typeof text === 'string' && text.trim()) templates.push({ text, block, optionIndex });
      }
      if (entry.value?.type === 'object') walk(entry.value, block, optionIndex);
    }
  }
  let optionIndex = 0;
  for (const entry of root?.entries || []) {
    if (entry.key === 'log') walk({ entries: [entry] }, null, null);
    else if (entry.value?.type === 'object') walk(entry.value, entry.key, entry.key === 'option' ? optionIndex++ : null);
  }
  return templates;
}

function fileHash(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function extractBlocks(text, re) {
  const out = [];
  const r = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  let m;
  while ((m = r.exec(text))) {
    const open = text.indexOf('{', m.index);
    if (open < 0) break;
    let depth = 0;
    let inString = false;
    let inComment = false;
    let close = -1;
    for (let i = open; i < text.length; i += 1) {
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
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close < 0) break;
    out.push({ start: m.index, open, end: close + 1, raw: text.slice(m.index, close + 1), type: m[1] || null });
    r.lastIndex = close + 1;
  }
  return out;
}

function resolveLoc(indexer, entry) {
  if (!entry) return null;
  if (entry.value.type === 'scalar') {
    const ref = String(entry.value.value);
    const loc = indexer.loc.lookup(ref);
    if (loc) {
      return {
        kind: 'localised',
        ref,
        rawValue: loc.raw_value,
        display: loc.display_text,
        status: 'resolved',
        language: loc.language,
        locEntryId: loc.id,
        rawContentId: loc.raw_line_content_id,
        rawStart: loc.raw_start,
        rawEnd: loc.raw_end,
        sourceFile: loc.source_file,
        sourceLine: loc.source_line,
      };
    }
    return { kind: 'literal', ref, rawValue: ref, display: ref, status: 'missing_loc' };
  }
  return {
    kind: 'dynamic',
    status: 'dynamic',
    contentId: indexer.content.put(rawOf(indexer.text, entry) || '', {
      contentType: 'text/plain; charset=utf-8',
      source: 'definition:dynamic-loc',
    }).contentId,
  };
}

class DefinitionIndex {
  constructor(playset, config, db, contentStore, locIndex, options = {}) {
    this.playset = playset;
    this.config = config;
    this.db = db;
    this.content = contentStore;
    this.loc = locIndex;
    this.log = options.log || (() => {});
    this.stats = null;
    this.revision = null;
    this.insert = this.db.prepare(
      `INSERT OR REPLACE INTO definitions
       (definition_id, playset_id, kind, def_key, source_file, source_hash, source_order, effective, payload_json, raw_content_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    );
  }

  resolve(entry, text) {
    return resolveLoc({ loc: this.loc, content: this.content, text }, entry);
  }

  rawContent(text, source) {
    return this.content.put(text, { contentType: 'text/plain; charset=utf-8', source }).contentId;
  }

  store(kind, key, sourceFile, sourceHash, sourceOrder, payload, rawText) {
    const id = `def:${shortHash(`${this.playset.playsetId}|${kind}|${key}|${sourceFile}|${sourceHash}|${sourceOrder}`)}`;
    const rawId = this.rawContent(rawText, `definition:${kind}:${key}:${sourceFile}`);
    this.insert.run(
      id,
      this.playset.playsetId,
      kind,
      String(key),
      sourceFile,
      sourceHash,
      sourceOrder,
      JSON.stringify(payload),
      rawId,
      new Date().toISOString()
    );
    return { id, rawId };
  }

  buildEventFile(file, sourceOrder) {
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      return 0;
    }
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const hash = fileHash(buf);
    const blocks = extractBlocks(text, /(?:^|\n)[ \t]*(country_event|news_event|state_event|unit_leader_event|operative_leader_event)\s*=\s*\{/);
    let count = 0;
    for (const block of blocks) {
      let root;
      try {
        root = unwrapDeclaration(parseScript(block.raw));
      } catch (e) {
        this.log(`event parse failed ${path.basename(file)}@${block.start}: ${e.message}`);
        continue;
      }
      const idEntry = firstEntry(root, 'id');
      const id = scalarValue(idEntry);
      if (!id) continue;
      const titleEntries = entriesByKey(root, 'title').map((e) => this.resolve(e, block.raw));
      const descEntries = entriesByKey(root, 'desc').map((e) => this.resolve(e, block.raw));
      const blockContent = this.rawContent(block.raw, `definition:event:${id}:${path.basename(file)}`);
      const options = entriesByKey(root, 'option').map((entry, idx) => {
        const raw = rawOf(block.raw, entry) || '';
        let obj = null;
        try {
          obj = unwrapDeclaration(parseScript(raw));
        } catch {
          obj = null;
        }
        const nameEntries = obj ? entriesByKey(obj, 'name').map((e) => this.resolve(e, raw)) : [];
        const field = (k) => {
          const e = obj ? firstEntry(obj, k) : null;
          return e ? { contentId: blockContent, rawStart: entry.start + e.start, rawEnd: entry.start + e.end } : null;
        };
        return {
          index: idx,
          name: nameEntries,
          trigger: field('trigger'),
          aiChance: field('ai_chance'),
          highlight: field('highlight'),
          immediate: field('immediate'),
          after: field('after'),
          effect: field('effect') || field('effects'),
          contentId: blockContent,
          rawStart: entry.start,
          rawEnd: entry.end,
          rawLength: Buffer.byteLength(raw, 'utf8'),
        };
      });
      const rawField = (key) => {
        const e = firstEntry(root, key);
        return e ? { contentId: blockContent, rawStart: e.start, rawEnd: e.end } : null;
      };
      const payload = {
        kind: 'event',
        type: block.type || null,
        key: id,
        title: titleEntries,
        desc: descEntries,
        options,
        logTemplates: logTemplates(root),
        trigger: rawField('trigger'),
        immediate: rawField('immediate'),
        after: rawField('after'),
        effect: rawField('effect') || rawField('effects'),
        fields: root.entries.map((e) => ({
          key: e.key,
          op: e.op,
          rawStart: e.start,
          rawEnd: e.end,
          raw: block.raw.slice(e.start, e.end),
        })),
        blockLength: Buffer.byteLength(block.raw, 'utf8'),
        blockSha256: fileHash(Buffer.from(block.raw, 'utf8')),
        sourceFile: path.relative(this.playset.gameDir, file).replace(/\\/g, '/'),
        sourceHash: hash,
        definitionVersion: `${this.playset.playsetId}:${hash}`,
      };
      this.store('event', id, payload.sourceFile, hash, sourceOrder * 100000 + block.start, payload, block.raw);
      count += 1;
    }
    return count;
  }

  buildFocusFile(file, sourceOrder) {
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      return 0;
    }
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const hash = fileHash(buf);
    // The engine's three ways to declare a focus: focus = { } inside a focus tree, and
    // shared_focus = { } / joint_focus = { } at the top of a file, used by trees by id.
    const blocks = extractBlocks(text, /(?:^|\n)[ \t]*(?:shared_|joint_)?focus\s*=\s*\{/);
    let count = 0;
    for (const block of blocks) {
      let root;
      try {
        root = unwrapDeclaration(parseScript(block.raw));
      } catch {
        continue;
      }
      const id = scalarValue(firstEntry(root, 'id'));
      if (!id) continue;
      const payload = {
        kind: 'focus',
        key: id,
        logTemplates: logTemplates(root),
        title: entriesByKey(root, 'title').map((e) => this.resolve(e, block.raw)),
        desc: entriesByKey(root, 'desc').map((e) => this.resolve(e, block.raw)),
        completionReward: (() => {
          const e = firstEntry(root, 'completion_reward');
          return e ? rawOf(block.raw, e) : null;
        })(),
        available: (() => {
          const e = firstEntry(root, 'available');
          return e ? rawOf(block.raw, e) : null;
        })(),
        prerequisites: entriesByKey(root, 'prerequisite').map((e) => rawOf(block.raw, e)),
        sourceFile: path.relative(this.playset.gameDir, file).replace(/\\/g, '/'),
        sourceHash: hash,
        fields: root.entries.map((e) => ({ key: e.key, op: e.op, raw: block.raw.slice(e.start, e.end) })),
      };
      this.store('focus', id, payload.sourceFile, hash, sourceOrder * 100000 + block.start, payload, block.raw);
      count += 1;
    }
    return count;
  }

  buildDecisionFile(file, sourceOrder) {
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      return 0;
    }
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const hash = fileHash(buf);
    let root;
    try {
      root = parseScript(text);
    } catch {
      return 0;
    }
    let count = 0;
    const sourceFile = path.relative(this.playset.gameDir, file).replace(/\\/g, '/');
    const addDecision = (key, node, raw, categoryKey) => {
      let parsed;
      try {
        parsed = unwrapDeclaration(parseScript(raw));
      } catch {
        return;
      }
      const payload = {
        kind: 'decision',
        key,
        logTemplates: logTemplates(parsed),
        mission: Boolean(firstEntry(parsed, 'days_mission_timeout') || firstEntry(parsed, 'timeout_effect') ||
          firstEntry(parsed, 'activation')),
        categoryKey,
        categoryTitle: this.loc.lookup(categoryKey)?.display_text || categoryKey,
        title: entriesByKey(parsed, 'title').map((e) => this.resolve(e, raw)),
        desc: entriesByKey(parsed, 'desc').map((e) => this.resolve(e, raw)),
        available: (() => {
          const e = firstEntry(parsed, 'available');
          return e ? rawOf(raw, e) : null;
        })(),
        visible: (() => {
          const e = firstEntry(parsed, 'visible');
          return e ? rawOf(raw, e) : null;
        })(),
        allowed: (() => {
          const e = firstEntry(parsed, 'allowed');
          return e ? rawOf(raw, e) : null;
        })(),
        completeEffect: (() => {
          const e = firstEntry(parsed, 'complete_effect');
          return e ? rawOf(raw, e) : null;
        })(),
        removeEffect: (() => {
          const e = firstEntry(parsed, 'remove_effect');
          return e ? rawOf(raw, e) : null;
        })(),
        sourceFile,
        sourceHash: hash,
        fields: parsed.entries.map((e) => ({ key: e.key, op: e.op, raw: raw.slice(e.start, e.end) })),
      };
      this.store('decision', key, sourceFile, hash, sourceOrder * 100000 + node.start, payload, raw);
      count += 1;
    };
    // TNO/vanilla decisions are usually entries directly inside a category
    // container (category = { my_decision = { ... } }). Also accept the
    // explicit decision = { ... } wrapper used by some mods.
    for (const category of root.entries) {
      if (!category.key || !category.value || category.value.type !== 'object') continue;
      for (const child of category.value.entries) {
        if (!child.key || !child.value || child.value.type !== 'object') continue;
        if (child.key === 'decision' || child.key === 'monthly_decision' || child.key === 'targeted_decision' || child.key === 'civil_war_decision') {
          for (const inner of child.value.entries) {
            if (inner.key && inner.value && inner.value.type === 'object') {
              const raw = text.slice(inner.start, inner.end);
              addDecision(inner.key, inner, raw, category.key);
            }
          }
        } else if (child.value.entries.some((e) => ['available', 'visible', 'allowed', 'complete_effect', 'remove_effect', 'title', 'desc'].includes(e.key))) {
          const raw = text.slice(child.start, child.end);
          addDecision(child.key, child, raw, category.key);
        }
      }
    }
    return count;
  }
  buildGenericFile(file, kind, sourceOrder, keyPrefix = null) {
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      return 0;
    }
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const hash = fileHash(buf);
    let root;
    try {
      root = parseScript(text);
    } catch {
      return 0;
    }
    let count = 0;
    for (const entry of root.entries) {
      if (!entry.key) continue;
      const raw = text.slice(entry.start, entry.end);
      const key = keyPrefix ? `${keyPrefix}:${entry.key}` : entry.key;
      const payload = {
        kind,
        key,
        title: entry.value && entry.value.type === 'scalar' ? this.resolve(entry, text) : null,
        sourceFile: path.relative(this.playset.gameDir, file).replace(/\\/g, '/'),
        sourceHash: hash,
        rawType: entry.value ? entry.value.type : null,
      };
      this.store(kind, key, payload.sourceFile, hash, sourceOrder * 100000 + entry.start, payload, raw);
      count += 1;
    }
    return count;
  }

  buildGuiFile(file, sourceOrder) {
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      return 0;
    }
    const raw = buf.toString('utf8');
    const payload = {
      kind: 'scripted_gui_file',
      key: path.basename(file),
      sourceFile: path.relative(this.playset.gameDir, file).replace(/\\/g, '/'),
      sourceHash: fileHash(buf),
      rawLength: buf.length,
      status: 'raw_only',
    };
    this.store('scripted_gui_file', payload.sourceFile, payload.sourceFile, payload.sourceHash, sourceOrder, payload, raw);
    return 1;
  }

  // Ideology group names of the active playset (common/ideologies). Country names
  // are localised per ideology too: <TAG>_<ideology>, <TAG>_<ideology>_DEF/_ADJ.
  ideologyNames() {
    if (this.ideologies) return this.ideologies;
    const names = new Set();
    for (const file of this.playset.resolveFiles('common/ideologies').filter((f) => f.toLowerCase().endsWith('.txt'))) {
      let root;
      try {
        root = parseScript(fs.readFileSync(file).toString('utf8').replace(/^﻿/, ''));
      } catch {
        continue;
      }
      for (const entry of root.entries || []) {
        if (entry.key !== 'ideologies' || !entry.value || entry.value.type !== 'object') continue;
        for (const ideology of entry.value.entries || []) {
          if (ideology.key && ideology.value && ideology.value.type === 'object') names.add(ideology.key);
        }
      }
    }
    this.ideologies = names;
    return names;
  }

  build() {
    const t0 = Date.now();
    const buildVersion = 'v2-def-10';
    const cached = getMeta(this.db, 'defBuildVersion') === `${contentKeyOf(this.playset)}|${this.config.language || ''}|${buildVersion}`;
    const countRow = this.db.prepare('SELECT COUNT(*) AS n FROM definitions WHERE playset_id = ?').get(this.playset.playsetId);
    if (cached && countRow && Number(countRow.n) > 0) {
      this.stats = JSON.parse(getMeta(this.db, 'defStats') || '{}');
      this.revision = getMeta(this.db, 'definitionsRevision');
      this.log(`definitions cached: ${countRow.n} in ${Date.now() - t0}ms`);
      return this.stats;
    }
    const counts = {};
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM definitions WHERE playset_id = ?').run(this.playset.playsetId);
      let order = 0;
      const eventFiles = this.playset.getActiveEventFiles();
      counts.eventFiles = eventFiles.length;
      counts.events = 0;
      for (const file of eventFiles) counts.events += this.buildEventFile(file, order += 1);
      const focusFiles = this.playset.resolveFiles('common/national_focus').filter((f) => f.toLowerCase().endsWith('.txt'));
      counts.focusFiles = focusFiles.length;
      counts.focuses = 0;
      for (const file of focusFiles) counts.focuses += this.buildFocusFile(file, order += 1);
      const decisionFiles = this.playset.resolveFiles('common/decisions').filter((f) => f.toLowerCase().endsWith('.txt'));
      counts.decisionFiles = decisionFiles.length;
      counts.decisions = 0;
      for (const file of decisionFiles) counts.decisions += this.buildDecisionFile(file, order += 1);
      const charFiles = this.playset.resolveFiles('common/characters').filter((f) => f.toLowerCase().endsWith('.txt'));
      counts.characterFiles = charFiles.length;
      counts.characters = 0;
      for (const file of charFiles) counts.characters += this.buildGenericFile(file, 'character_source', order += 1, path.basename(file));
      const effectFiles = this.playset.resolveFiles('common/scripted_effects').filter((f) => f.toLowerCase().endsWith('.txt'));
      counts.scriptedEffectFiles = effectFiles.length;
      counts.scriptedEffects = 0;
      for (const file of effectFiles) counts.scriptedEffects += this.buildGenericFile(file, 'scripted_effect', order += 1);
      const triggerFiles = this.playset.resolveFiles('common/scripted_triggers').filter((f) => f.toLowerCase().endsWith('.txt'));
      counts.scriptedTriggerFiles = triggerFiles.length;
      counts.scriptedTriggers = 0;
      for (const file of triggerFiles) counts.scriptedTriggers += this.buildGenericFile(file, 'scripted_trigger', order += 1);
      const modifierFiles = this.playset.resolveFiles('common/modifiers').filter((f) => f.toLowerCase().endsWith('.txt'));
      counts.modifierFiles = modifierFiles.length;
      counts.modifiers = 0;
      for (const file of modifierFiles) counts.modifiers += this.buildGenericFile(file, 'modifier', order += 1);
      const guiFiles = this.playset.resolveFiles('interface').filter((f) => f.toLowerCase().endsWith('.gui'));
      counts.guiFiles = guiFiles.length;
      counts.gui = 0;
      for (const file of guiFiles) counts.gui += this.buildGuiFile(file, order += 1);
      this.db.prepare('UPDATE definitions SET effective = 0 WHERE playset_id = ?').run(this.playset.playsetId);
      this.db.prepare(
        `UPDATE definitions SET effective = 1 WHERE definition_id IN (
           SELECT definition_id FROM (
             SELECT definition_id, ROW_NUMBER() OVER (PARTITION BY kind, def_key ORDER BY source_order DESC, definition_id DESC) AS rn
             FROM definitions WHERE playset_id = ?
           ) WHERE rn = 1)`
      ).run(this.playset.playsetId);
    });
    counts.ms = Date.now() - t0;
    this.stats = counts;
    // The revision names the content: the same source files give the same revision
    // on every rebuild (the build time is not part of it).
    const sources = this.db
      .prepare('SELECT DISTINCT source_file, source_hash FROM definitions WHERE playset_id = ? ORDER BY source_file, source_hash')
      .all(this.playset.playsetId);
    this.revision = shortHash(`${this.playset.playsetId}|${buildVersion}|${sources.map((s) => `${s.source_file}:${s.source_hash}`).join('|')}`);
    setMeta(this.db, 'catalogueRevision', this.revision);
    setMeta(this.db, 'definitionsRevision', this.revision);
    setMeta(this.db, 'defBuildVersion', `${contentKeyOf(this.playset)}|${this.config.language || ''}|${buildVersion}`);
    setMeta(this.db, 'defStats', JSON.stringify(counts));
    setMeta(this.db, 'definitionsBuiltAt', new Date().toISOString());
    this.log(`definitions: ${JSON.stringify(counts)} revision=${this.revision}`);
    return counts;
  }
  event(key, effective = true) {
    return this.effective('event', key, this.playset.playsetId, effective);
  }

  effective(kind, key, playsetId = this.playset.playsetId, effective = true) {
    const row = this.db
      .prepare('SELECT * FROM definitions WHERE playset_id = ? AND kind = ? AND def_key = ? AND effective = ? ORDER BY source_order DESC, definition_id DESC LIMIT 1')
      .get(playsetId, kind, String(key), effective ? 1 : 0);
    return row ? this.hydrate(row) : null;
  }

  definitions(kind, key) {
    return this.db
      .prepare('SELECT * FROM definitions WHERE playset_id = ? AND kind = ? AND def_key = ? ORDER BY source_order, definition_id')
      .all(this.playset.playsetId, kind, String(key))
      .map((row) => this.hydrate(row));
  }

  get(definitionId) {
    const row = this.db.prepare('SELECT * FROM definitions WHERE definition_id = ?').get(definitionId);
    return row ? this.hydrate(row) : null;
  }

  hydrate(row) {
    let payload = null;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      payload = null;
    }
    return {
      definitionId: row.definition_id,
      playsetId: row.playset_id,
      kind: row.kind,
      key: row.def_key,
      sourceFile: row.source_file,
      sourceHash: row.source_hash,
      effective: Boolean(row.effective),
      rawContentId: row.raw_content_id,
      payload,
    };
  }
}

module.exports = { DefinitionIndex, extractBlocks, shortHash, fileHash };



