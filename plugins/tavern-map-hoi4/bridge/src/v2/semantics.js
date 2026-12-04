'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { transaction, setMeta, getMeta } = require('./db');
const { parseScript, scalarValue } = require('./script');
const { findBlockEnd } = require('../hoi4/indexer');

const { GuiPanels } = require('./guiPanels');
const { loadGuiGraph } = require('./guiGraph');
const { labelText, textTokens } = require('./guiText');
const { contexts } = require('./guiScopes');
const { DEFAULTS } = require('../config');

const PARSER_VERSION = 'sem-9';
const BUILD_REVISION = 10;

function shortHash(text, len = 20) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, len);
}

function fileHash(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function relPath(playset, file) {
  let rel = path.relative(playset.gameDir, file).replace(/\\/g, '/');
  if (path.isAbsolute(rel) || rel.startsWith('..')) {
    for (const mod of playset.enabledMods) {
      if (!mod.path) continue;
      const candidate = path.relative(mod.path, file);
      if (!candidate.startsWith('..')) {
        rel = candidate.replace(/\\/g, '/');
        break;
      }
    }
  }
  return rel;
}

function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function humanize(value) {
  return String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scalarEntry(node, key) {
  if (!node || node.type !== 'object') return null;
  const entry = node.entries.find((e) => e.key === key && e.value);
  return entry || null;
}

class SemanticIndex {
  constructor(playset, config, db, content, loc, definitions, options = {}) {
    this.playset = playset;
    this.config = config;
    this.db = db;
    this.content = content;
    this.loc = loc;
    this.definitions = definitions;
    this.provinceToState = options.provinceToState || new Map();
    this.log = options.log || (() => {});
    this.gui = options.gui || loadGuiGraph(playset, config, this.log);
    this.stats = null;
    this.revision = null;
    this.stateBlocks = new Map();
    this.stateNames = new Map();
    this.victoryPointNames = new Map();
    this.stateRefs = new Map();
    this.provinceRefs = new Map();
    this.strategicRegions = [];
    this.stateFiles = [];
    this.strategicFiles = [];
  }

  // 州、省的名字只取当前组合自己的游戏文件：
  //   州 = 州定义块里写的 name 键 → 本地化（和战略区域同一做法）
  //   省 = 游戏给胜利点起名的本地化键 VICTORY_POINTS_<省编号>；没有胜利点的省游戏里本来就没有名字
  // 不从任何战役的存档对象里取名字，换组合、换版本时跟着重建。
  loadPlaceNames() {
    const byFile = new Map();
    for (const [id, block] of this.stateBlocks) {
      if (!byFile.has(block.file)) byFile.set(block.file, []);
      byFile.get(block.file).push([id, block]);
    }
    for (const [file, blocks] of byFile) {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
      } catch {
        continue;
      }
      for (const [id, block] of blocks) {
        let root;
        try {
          root = parseScript(text.slice(block.start, block.end));
          if (root.entries.length === 1 && root.entries[0].value && root.entries[0].value.type === 'object') root = root.entries[0].value;
        } catch {
          root = null;
        }
        const nameEntry = root ? scalarEntry(root, 'name') : null;
        const key = nameEntry ? String(scalarValue(nameEntry)) : null;
        const loc = key ? this.loc.lookup(key) : null;
        this.stateNames.set(id, { key, loc, name: loc ? loc.display_text : key });
      }
    }
    this.victoryPointNames = this.loc.lookupPrefix('VICTORY_POINTS_');
  }

  stateDisplay(id) {
    const found = this.stateNames.get(id);
    return found && found.name ? found : { key: null, loc: null, name: `州 ${id}` };
  }

  provinceDisplay(id, stateId) {
    const loc = this.victoryPointNames.get(`VICTORY_POINTS_${id}`) || null;
    if (loc && loc.display_text) return { loc, name: loc.display_text };
    const state = stateId ? this.stateNames.get(stateId) : null;
    return { loc: null, name: state && state.name ? `省 ${id}（${state.name}）` : `省 ${id}` };
  }

  static locRef(loc) {
    return { kind: 'localisation', relativePath: loc.source_file, line: loc.source_line, contentId: loc.raw_line_content_id, key: loc.key };
  }

  // 对象列表（/v2/subjects）里的州、省名字跟当前组合的区划名一致。只改属于当前组合的战役；
  // 别的组合的旧战役保留它们自己入库时的名字，切回那个组合重建时再按它的文件更正。
  syncSubjectNames() {
    const result = this.db.prepare(
      `UPDATE subjects SET name = (
         SELECT r.display_name FROM semantic_regions r WHERE r.partition_id = subjects.kind AND r.region_id = subjects.subject_id)
       WHERE kind IN ('state', 'province')
         AND stream_id IN (SELECT stream_id FROM streams WHERE playset_id = ?)
         AND EXISTS (SELECT 1 FROM semantic_regions r WHERE r.partition_id = subjects.kind AND r.region_id = subjects.subject_id
                     AND r.display_name IS NOT subjects.name)`
    ).run(this.playset.playsetId);
    const changed = Number(result.changes || 0);
    if (changed) this.log(`对象名字按当前组合更正 ${changed} 个州 / 省`);
    return changed;
  }

  loadStateFiles() {
    this.stateFiles = this.playset.getActiveStateFiles();
    for (const file of this.stateFiles) {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      } catch {
        continue;
      }
      const re = /(?:^|\n)[ \t]*state\s*=\s*\{/g;
      let m;
      while ((m = re.exec(text))) {
        const open = text.indexOf('{', m.index);
        if (open < 0) break;
        const close = findBlockEnd(text, open + 1);
        if (close < 0) break;
        const block = text.slice(open + 1, close);
        const idm = /(?:^|\n)\s*id\s*=\s*(\d+)/.exec(block);
        const pm = /provinces\s*=\s*\{([\s\S]*?)\}/.exec(block);
        if (idm) {
          const id = Number(idm[1]);
          const ref = {
            kind: 'state_definition',
            relativePath: relPath(this.playset, file),
            line: lineAt(text, m.index),
            contentId: null,
          };
          this.stateRefs.set(id, ref);
          this.stateBlocks.set(id, { file, start: m.index, end: close + 1 });
          if (pm) {
            const provinceList = (pm[1].match(/\d+/g) || []).map(Number);
            for (const provinceId of provinceList) {
              this.provinceRefs.set(provinceId, ref);
              if (!this.provinceToState.has(provinceId)) this.provinceToState.set(provinceId, id);
            }
          }
        }
        re.lastIndex = close + 1;
      }
    }
  }

  loadStrategicRegions() {
    this.strategicFiles = this.playset.resolveFiles('map/strategicregions').filter((f) => f.toLowerCase().endsWith('.txt'));
    for (const file of this.strategicFiles) {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      } catch {
        continue;
      }
      const re = /(?:^|\n)[ \t]*strategic_region\s*=\s*\{/g;
      let m;
      while ((m = re.exec(text))) {
        const open = text.indexOf('{', m.index);
        if (open < 0) break;
        const close = findBlockEnd(text, open + 1);
        if (close < 0) break;
        const raw = text.slice(m.index, close + 1);
        let root;
        try {
          root = parseScript(raw);
          if (root.entries.length === 1 && root.entries[0].value && root.entries[0].value.type === 'object') root = root.entries[0].value;
        } catch {
          root = null;
        }
        if (!root) {
          re.lastIndex = close + 1;
          continue;
        }
        const idEntry = scalarEntry(root, 'id');
        const nameEntry = scalarEntry(root, 'name');
        const id = idEntry ? Number(scalarValue(idEntry)) : null;
        const nameKey = nameEntry ? String(scalarValue(nameEntry)) : null;
        const provinceEntry = root.entries.find((e) => e.key === 'provinces' && e.value && e.value.type === 'object');
        const provinces = [];
        if (provinceEntry) {
          for (const e of provinceEntry.value.entries) {
            if (e.value && e.value.type === 'scalar' && /^\d+$/.test(String(e.value.value))) provinces.push(Number(e.value.value));
          }
        }
        if (Number.isSafeInteger(id) && nameKey) {
          this.strategicRegions.push({
            id,
            nameKey,
            provinces,
            displayName: (() => {
              const row = this.loc.lookup(nameKey);
              return row ? row.display_text : nameKey;
            })(),
            sourceRef: {
              kind: 'strategic_region_definition',
              relativePath: relPath(this.playset, file),
              line: lineAt(text, m.index),
              contentId: null,
            },
          });
        }
        re.lastIndex = close + 1;
      }
    }
  }

  computeRevision() {
    const regionHashes = [...this.stateFiles, ...this.strategicFiles].map((file) => {
      try {
        return [relPath(this.playset, file), fileHash(fs.readFileSync(file))];
      } catch {
        return [relPath(this.playset, file), 'unreadable'];
      }
    }).sort();
    const sourceHashes = Object.entries(this.gui.graph?.sourceHashes || {}).sort();
    const locRevision = getMeta(this.db, 'locBuildVersion') || getMeta(this.db, 'locStats') || '';
    const defRevision = this.definitions?.revision || getMeta(this.db, 'definitionsRevision') || '';
    const input = JSON.stringify([PARSER_VERSION, BUILD_REVISION, this.playset.playsetId, this.config.language, locRevision,
      defRevision, sourceHashes, regionHashes, this.gui.coverage.toolVersion, this.gui.coverage.key, this.gui.coverage.complete,
      this.gui.coverage.reason, this.rowTolerance()]);
    return 'sem-' + shortHash(input);
  }

  rowTolerance() {
    const value = this.config.guiRowYTolerance;
    if (value === null) return null;
    return Number.isFinite(value) && value >= 0 ? value : DEFAULTS.guiRowYTolerance;
  }

  guiSource(location, insert) {
    const sourcePath = location?.path;
    if (!sourcePath) return {};
    if (this.guiSources.has(sourcePath)) return this.guiSources.get(sourcePath);
    const separator = sourcePath.indexOf(':');
    const layer = separator >= 0 ? sourcePath.slice(0, separator) : null;
    const rel = separator >= 0 ? sourcePath.slice(separator + 1) : sourcePath;
    const hash = this.gui.graph.sourceHashes[sourcePath] || null;
    const kind = rel.startsWith('common/scripted_guis/') ? 'scripted_gui' : 'gui';
    let contentId = null;
    let byteOffset = () => null;
    // 只存与作者工具指纹相同的确切原文。DLC 或其他同名层仍保留作者的相对路径和行号。
    const file = !path.isAbsolute(rel) && !rel.split('/').includes('..') ? this.playset.resolveFile(rel) : null;
    if (file && hash) {
      try {
        const bytes = fs.readFileSync(file);
        if (fileHash(bytes) === hash) {
          contentId = this.content.put(bytes, { contentType: 'text/plain; charset=utf-8', source: 'semantic:' + kind + ':' + rel }).contentId;
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
            byteOffset = (offset) => Number.isInteger(offset) && offset >= 0 && offset <= text.length
              ? bom + Buffer.byteLength(text.slice(0, offset), 'utf8') : null;
          } catch {
            // 作者工具对非 UTF-8 文件用单字节 Windows-1252 解码。
            byteOffset = (offset) => Number.isInteger(offset) && offset >= 0 && offset <= bytes.length ? offset : null;
          }
        }
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      }
    }
    insert.source.run(kind, rel, hash, this.guiSources.size, contentId, 'parsed', JSON.stringify({ layer }), this.revision);
    const source = { ref: { kind, relativePath: rel, sourceLayer: layer, contentId }, byteOffset };
    this.guiSources.set(sourcePath, source);
    return source;
  }

  guiRef(element, insert, extra = {}) {
    const location = element.location;
    const source = this.guiSource(location, insert);
    return { ...source.ref, line: location?.start?.line ?? null, column: location?.start?.column ?? null,
      endLine: location?.end?.line ?? null, byteStart: source.byteOffset?.(location?.start?.offset) ?? null,
      byteEnd: source.byteOffset?.(location?.end?.offset) ?? null, ...extra };
  }

  nextId(kind, ...parts) {
    const key = JSON.stringify([kind, ...parts]);
    const ordinal = (this.ids.get(key) || 0) + 1;
    this.ids.set(key, ordinal);
    return kind + ':' + shortHash(key + (ordinal === 1 ? '' : ':' + ordinal));
  }

  writeBinding(insert, id, groupId, texts, row, lookup, parentId = null) {
    const property = parentId ? texts[0].property : 'text';
    const first = texts[0].element;
    const template = texts.map(({ value }) => value.trim()).reduce((joined, value) => {
      if (!joined) return value;
      return joined + (joined.endsWith('：') ? '' : ' ') + value;
    }, '');
    const tokens = textTokens(template, lookup, row.context.scope, row.list);
    if (tokens.some(token => token.status === 'scripted_unresolved')) {
      // 合成一行后仍把每一段动态文字交回它原本所在的作者窗口。
      const sources = texts.flatMap(({ value, authorWindows }) => textTokens(value.trim(), lookup, row.context.scope, row.list)
        .map(token => ({ ...token, authorWindows })));
      if (tokens.length === sources.length && tokens.every((token, index) => token.raw === sources[index].raw)) {
        for (const [index, token] of tokens.entries()) {
          if (token.status === 'scripted_unresolved') token.authorWindows = sources[index].authorWindows;
        }
      }
    }
    const fields = [...new Set(tokens.map((token) => token.fieldId).filter(Boolean))];
    const format = tokens.find((token) => token.fieldId)?.format ?? tokens[0]?.format ?? null;
    const unit = format?.includes('%') ? 'percent'
      : /^\s*B(?:\b|$)/.test(template.slice(template.lastIndexOf(']') + 1)) && tokens.length ? 'billion' : null;
    const label = labelText(template, lookup) || humanize(first.name);
    const status = fields.length ? 'resolved' : tokens[0]?.status || 'static';
    const refs = texts.flatMap(({ element, loc }) => [
      this.guiRef(element, insert, { property, playerScope: Boolean(row.context.player) }),
      ...(loc ? [{ kind: 'localisation', relativePath: loc.source_file, line: loc.source_line,
        contentId: loc.raw_line_content_id, key: loc.key, rawValue: loc.raw_value }] : []),
    ]);
    const ref = refs[0];
    insert.binding.run(id, groupId, JSON.stringify(fields), label, row.context.scope, tokens[0]?.expression ?? null,
      format, unit, parentId ? 'extended' : 'main', status, first.name, first.elementType, property,
      ref.relativePath ?? null, ref.line, ref.byteStart, ref.byteEnd, ref.contentId ?? null, JSON.stringify(refs), this.revision,
      this.bindingOrder++, parentId, template, JSON.stringify(tokens));
  }

  writePanel(insert, panel, lookup, parentId = null) {
    const { element, script, context } = panel;
    const groupId = this.nextId('group', parentId, element.location?.path, element.elementType, element.name, script?.name);
    const order = this.groupOrder++;
    const declaredTitle = typeof element.attributes.title === 'string' ? element.attributes.title.trim() : '';
    const title = lookup(declaredTitle || element.name);
    for (const row of panel.rows) {
      const names = row.texts.map(({ element: text }) => [text.location?.path, text.name]);
      const rowId = this.nextId('binding', groupId, names);
      this.writeBinding(insert, rowId, groupId, row.texts, row, lookup);
      const tips = new Set();
      for (const tip of row.tips) {
        const key = tip.value.trim();
        if (tips.has(key)) continue;
        tips.add(key);
        this.writeBinding(insert, this.nextId('binding', rowId, 'pdx_tooltip', tip.raw), groupId, [tip], row, lookup, rowId);
      }
    }
    const ref = this.guiRef(element, insert, {
      titleSource: declaredTitle ? 'declared_window_title' : title ? 'window_localisation' : 'unprovided',
      titleKey: title?.key ?? null,
      titleTemplate: title?.raw_value || declaredTitle || null,
      contextType: script?.contextType ?? null, playerScope: Boolean(context.player),
      parentWindowToken: script?.parentWindowToken ?? null, parentWindowName: script?.parentWindowName ?? null,
      nativeWindowEntry: this.nativeWindowTokens.has(String(script?.parentWindowToken || '').toLowerCase()),
      authorCategoryKeys: (script?.links || []).filter((edge) => edge.kind === 'decision_category_entry' && edge.key)
        .map((edge) => edge.key),
      parentScriptedGui: script?.parentScriptedGui ?? null,
      scriptedGuiName: script?.name ?? null, scriptedWindowName: script?.windowName ?? null,
    });
    const refs = script ? [ref, this.guiRef(script, insert)] : [ref];
    if (title) refs.push({ kind: 'localisation', key: title.key, relativePath: title.source_file,
      line: title.source_line, contentId: title.raw_line_content_id });
    insert.group.run(groupId, parentId, context.scope, title?.display_text || declaredTitle, element.name, element.elementType,
      ref.relativePath ?? null, ref.line, ref.byteStart, ref.byteEnd, ref.contentId ?? null, order, parentId ? 'extended' : 'main',
      'defined', JSON.stringify(refs), this.revision);
    for (const sub of panel.groups) this.writePanel(insert, sub, lookup, groupId);
  }

  writeGui(insert) {
    const graph = this.gui.graph;
    if (!graph) return {};
    const language = this.config.language || 'l_simp_chinese';
    const exportedLoc = new Map();
    for (const row of graph.localisation || []) {
      if (row.language !== language && row.language !== 'l_english') continue;
      const id = row.language + '\0' + row.key;
      const prior = exportedLoc.get(id);
      // 工具导出了多个来源时，沿用桥接已经按游戏加载顺序确定的生效版本。
      exportedLoc.set(id, prior === false || (prior && prior.raw_value !== row.value) ? false : {
        key: row.key, raw_value: row.value, display_text: row.value, source_file: row.sourcePath,
        source_line: row.location?.start?.line ?? null,
      });
    }
    const loc = new Map();
    const lookup = (key) => {
      if (!loc.has(key)) {
        const indexed = this.loc.lookup(key);
        const authored = exportedLoc.get(language + '\0' + key) ?? exportedLoc.get('l_english\0' + key);
        loc.set(key, authored && (!indexed || indexed.raw_value === authored.raw_value)
          ? { ...authored, ...indexed } : indexed);
      }
      return loc.get(key);
    };
    // 先依据作者树、文字和提示排出顺序，再写回原来的两张表。
    this.guiSources = new Map();
    this.ids = new Map();
    this.groupOrder = 0;
    this.bindingOrder = 0;
    // 游戏自己列出的引擎入口。未知或模组自定义的代号还需要对象可见性证据。
    this.nativeWindowTokens = new Set();
    try {
      const doc = fs.readFileSync(path.join(this.playset.gameDir, 'common/scripted_guis/_documentation.md'), 'utf8');
      const start = doc.indexOf('token must be one of the following:');
      const end = doc.indexOf('parent_window_token =', start);
      if (start >= 0 && end > start) {
        const definition = doc.slice(doc.indexOf(':', start) + 1, end);
        this.nativeWindowTokens = new Set(definition.toLowerCase().match(/[a-z][a-z0-9_]+/g) || []);
      }
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      this.log('缺少游戏的界面入口说明，保留作者判断与已声明入口。');
    }
    for (const script of graph.scriptedGuis) {
      const ref = this.guiRef(script, insert);
      const scope = contexts[String(script.contextType || '').toLowerCase()]?.scope || 'unknown';
      const id = this.nextId('scripted_gui', script.location?.path, script.name);
      const hash = graph.sourceHashes[script.location?.path] || null;
      insert.scripted.run(id, script.windowName ?? null, script.parentWindowName ?? null, scope, script.visibleExpression ?? null,
        JSON.stringify(script.dynamicListDefinitions), null, ref.relativePath ?? null, ref.line, hash, ref.contentId ?? null, this.revision);
    }
    const panels = new GuiPanels(graph, lookup, this.rowTolerance());
    for (const panel of panels.build()) this.writePanel(insert, panel, lookup);
    return { ...panels.stats, elements: graph.elements.length,
      guiFiles: Object.keys(graph.sourceHashes).filter((file) => file.toLowerCase().endsWith('.gui')).length,
      scriptedGuiFiles: Object.keys(graph.sourceHashes).filter((file) => /:common\/scripted_guis\/.*\.txt$/i.test(file)).length,
      scriptedGuis: graph.scriptedGuis.length };
  }

  buildRegions(insert) {
    const stateIds = new Set([...this.provinceToState.values()]);
    for (const id of this.stateRefs.keys()) stateIds.add(id);
    const provinceIds = [...this.provinceToState.keys()].sort((a, b) => a - b);
    const stateIdList = [...stateIds].sort((a, b) => a - b);
    insert.partition.run('state', '州', 'state', 'available', JSON.stringify([{ kind: 'state_definition', relativePath: 'history/states' }]), this.revision);
    insert.partition.run('province', '省份', 'province', 'available', JSON.stringify([{ kind: 'state_definition', relativePath: 'history/states' }]), this.revision);
    insert.partition.run('strategic_region', '战略区域', 'map', 'available', JSON.stringify([{ kind: 'strategic_region_definition', relativePath: 'map/strategicregions' }]), this.revision);
    let regionCount = 0;
    let membershipCount = 0;
    for (const id of stateIdList) {
      const regionId = `state:${id}`;
      const subjectId = `state:${id}`;
      const ref = this.stateRefs.get(id) || { kind: 'state_definition', relativePath: 'history/states' };
      const display = this.stateDisplay(id);
      const refs = display.loc ? [ref, SemanticIndex.locRef(display.loc)] : [ref];
      insert.region.run('state', regionId, null, display.name, subjectId, 'state', '[]', JSON.stringify(refs), this.revision);
      regionCount += 1;
    }
    for (const id of provinceIds) {
      const regionId = `province:${id}`;
      const subjectId = `province:${id}`;
      const stateId = this.provinceToState.get(id);
      const parent = stateId ? `state:${stateId}` : null;
      const ref = this.provinceRefs.get(id) || { kind: 'state_definition', relativePath: 'history/states' };
      const display = this.provinceDisplay(id, stateId);
      const refs = display.loc ? [ref, SemanticIndex.locRef(display.loc)] : [ref];
      insert.region.run('province', regionId, parent, display.name, subjectId, 'province', '[]', JSON.stringify(refs), this.revision);
      regionCount += 1;
      if (stateId) {
        insert.membership.run('state', `state:${stateId}`, regionId, 'province', JSON.stringify([ref]), this.revision);
        membershipCount += 1;
      }
    }
    for (const sr of this.strategicRegions) {
      const regionId = `sr:${sr.id}`;
      insert.region.run('strategic_region', regionId, null, sr.displayName, null, 'strategic_region', '[]', JSON.stringify([sr.sourceRef]), this.revision);
      regionCount += 1;
      const stateSet = new Set();
      for (const provinceId of sr.provinces) {
        const stateId = this.provinceToState.get(provinceId);
        if (stateId) stateSet.add(stateId);
        insert.membership.run('strategic_region', regionId, `province:${provinceId}`, 'province', JSON.stringify([sr.sourceRef]), this.revision);
        membershipCount += 1;
      }
      for (const stateId of stateSet) {
        insert.membership.run('strategic_region', regionId, `state:${stateId}`, 'state', JSON.stringify([sr.sourceRef]), this.revision);
        membershipCount += 1;
      }
    }
    return { regions: regionCount, memberships: membershipCount, states: stateIdList.length, provinces: provinceIds.length, strategicRegions: this.strategicRegions.length };
  }

  build() {
    const t0 = Date.now();
    this.loadStateFiles();
    this.loadStrategicRegions();
    this.revision = this.computeRevision();
    const buildKey = PARSER_VERSION + '|' + this.revision;
    if (getMeta(this.db, 'semanticBuildVersion') === buildKey) {
      this.stats = JSON.parse(getMeta(this.db, 'semanticStats') || '{}');
      this.log('语义索引使用缓存 ' + this.revision);
      this.syncSubjectNames();
      return this.stats;
    }
    this.loadPlaceNames();
    const insert = {
      source: this.db.prepare(
        `INSERT OR REPLACE INTO semantic_sources(source_kind, relative_path, source_hash, source_order, content_id, status, detail_json, semantic_revision)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      partition: this.db.prepare(
        `INSERT OR REPLACE INTO semantic_partitions(partition_id, display_name, scope, status, source_refs_json, semantic_revision)
         VALUES(?, ?, ?, ?, ?, ?)`
      ),
      region: this.db.prepare(
        `INSERT OR REPLACE INTO semantic_regions(partition_id, region_id, parent_region_id, display_name, subject_id, relation, aliases_json, source_refs_json, semantic_revision)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      membership: this.db.prepare(
        `INSERT OR REPLACE INTO semantic_memberships(partition_id, region_id, member_subject_id, relation, source_refs_json, semantic_revision)
         VALUES(?, ?, ?, ?, ?, ?)`
      ),
      group: this.db.prepare(
        `INSERT OR REPLACE INTO semantic_groups(group_id, parent_group_id, scope, display_name, element_name, element_type, source_file, source_line, source_start, source_end, source_content_id, order_index, tier, visibility_status, source_refs_json, semantic_revision)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      binding: this.db.prepare(
        `INSERT OR REPLACE INTO semantic_bindings(binding_id, group_id, field_ids_json, display_name, scope, expression, format, unit, tier, binding_status, element_name, element_type, property, source_file, source_line, source_start, source_end, source_content_id, source_refs_json, semantic_revision, order_index, parent_binding_id, template, tokens_json)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      scripted: this.db.prepare(
        `INSERT OR REPLACE INTO semantic_scripted_guis(scripted_gui_id, window_name, parent_window_name, scope, visible_raw, dynamic_lists_json, properties_json, source_file, source_line, source_hash, raw_content_id, semantic_revision)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
    };
    const counts = {};
    transaction(this.db, () => {
      this.db.exec('DELETE FROM semantic_sources; DELETE FROM semantic_partitions; DELETE FROM semantic_regions; DELETE FROM semantic_memberships; DELETE FROM semantic_groups; DELETE FROM semantic_bindings; DELETE FROM semantic_scripted_guis;');
      Object.assign(counts, this.writeGui(insert));
      Object.assign(counts, this.buildRegions(insert));
      counts.groups = Number(this.db.prepare('SELECT COUNT(*) AS n FROM semantic_groups').get().n);
      counts.bindings = Number(this.db.prepare('SELECT COUNT(*) AS n FROM semantic_bindings').get().n);
      counts.sources = Number(this.db.prepare('SELECT COUNT(*) AS n FROM semantic_sources').get().n);
      counts.ms = Date.now() - t0;
      counts.revision = this.revision;
      setMeta(this.db, 'semanticRevision', this.revision);
      setMeta(this.db, 'semanticStats', JSON.stringify(counts));
      setMeta(this.db, 'semanticBuiltAt', new Date().toISOString());
      setMeta(this.db, 'semanticBuildVersion', buildKey);
    });
    this.syncSubjectNames();
    this.stats = counts;
    this.log(`semantics: ${JSON.stringify(counts)} revision=${this.revision}`);
    return counts;
  }

  fieldsForGroup(groupId) {
    if (!groupId) return [];
    const rows = this.db
      .prepare(
        `WITH RECURSIVE descendants(group_id) AS (
           SELECT group_id FROM semantic_groups WHERE group_id = ?
           UNION ALL
           SELECT g.group_id FROM semantic_groups g JOIN descendants d ON g.parent_group_id = d.group_id
         )
         SELECT b.binding_id, b.field_ids_json FROM semantic_bindings b JOIN descendants d ON d.group_id = b.group_id`
      )
      .all(groupId);
    const fields = new Set();
    for (const row of rows) {
      try {
        for (const f of JSON.parse(row.field_ids_json)) fields.add(f);
      } catch {
        // ignore malformed derived row
      }
    }
    return [...fields];
  }

  bindingsForFields(fieldIds) {
    if (!fieldIds || !fieldIds.length) return new Map();
    const out = new Map();
    const rows = this.db.prepare('SELECT binding_id, field_ids_json, group_id, tier, display_name, expression, format, unit FROM semantic_bindings').all();
    const wanted = new Set(fieldIds);
    for (const row of rows) {
      let fields;
      try {
        fields = JSON.parse(row.field_ids_json);
      } catch {
        continue;
      }
      for (const f of fields) {
        if (!wanted.has(f)) continue;
        if (!out.has(f)) out.set(f, []);
        out.get(f).push(row);
      }
    }
    return out;
  }

  bindingsForGroup(groupId) {
    if (!groupId) return [];
    return this.db
      .prepare(
        `WITH RECURSIVE descendants(group_id) AS (
           SELECT group_id FROM semantic_groups WHERE group_id = ?
           UNION ALL
           SELECT g.group_id FROM semantic_groups g JOIN descendants d ON g.parent_group_id = d.group_id
         )
         SELECT b.* FROM semantic_bindings b JOIN descendants d ON d.group_id = b.group_id ORDER BY b.order_index, b.binding_id`
      )
      .all(groupId);
  }
}

module.exports = { SemanticIndex, PARSER_VERSION };
