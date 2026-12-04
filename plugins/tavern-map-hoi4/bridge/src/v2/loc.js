'use strict';

const fs = require('fs');
const path = require('path');
const { walkFiles, contentKeyOf } = require('../hoi4/playset');
const { transaction, getMeta, setMeta } = require('./db');

const LANG_DIRS = {
  l_simp_chinese: ['simp_chinese', 'schinese'],
  l_english: ['english'],
  l_french: ['french'],
  l_german: ['german'],
  l_spanish: ['spanish'],
  l_russian: ['russian'],
  l_polish: ['polish'],
  l_braz_por: ['braz_por', 'brazilian'],
  l_japanese: ['japanese'],
  l_korean: ['korean'],
};

function languageDirs(language) {
  return LANG_DIRS[language] || [String(language || '').replace(/^l_/, '')];
}

function detectLanguage(file, roots) {
  const lower = file.replace(/\\/g, '/').toLowerCase();
  for (const [lang, dirs] of Object.entries(LANG_DIRS)) {
    for (const dir of dirs) {
      if (lower.includes(`/localisation/${dir}/`) || lower.includes(`/localisation/replace/${dir}/`)) return lang;
    }
  }
  for (const root of roots) {
    const rel = path.relative(root, file).replace(/\\/g, '/').toLowerCase();
    if (rel.startsWith('localisation/')) {
      const seg = rel.split('/')[1];
      if (seg && !seg.endsWith('.yml')) return `l_${seg}`;
    }
  }
  return 'neutral';
}

function collectLocFiles(playset, language) {
  const activeDirs = languageDirs(language);
  const fallbackDirs = languageDirs('l_english');
  const out = [];
  const addRoot = (root, source, sourceIndex) => {
    if (!fs.existsSync(root)) return;
    for (const file of walkFiles(root)) {
      if (!file.toLowerCase().endsWith('.yml')) continue;
      const lang = detectLanguage(file, [root]);
      if (lang === 'neutral') {
        out.push({ file, language: 'neutral', source, sourceIndex });
      } else {
        const dirs = languageDirs(lang);
        if (dirs.some((d) => activeDirs.includes(d))) out.push({ file, language, source, sourceIndex });
        else if (dirs.some((d) => fallbackDirs.includes(d))) out.push({ file, language: 'l_english', source, sourceIndex });
      }
    }
  };
  addRoot(path.join(playset.gameDir, 'localisation'), 'vanilla', 0);
  playset.enabledMods.forEach((mod, i) => {
    if (mod.path) addRoot(path.join(mod.path, 'localisation'), mod.name || `mod-${i + 1}`, i + 1);
  });
  const rank = (f) => (f.language === 'neutral' ? 0 : f.language === 'l_english' ? 1 : 2);
  out.sort((a, b) => a.sourceIndex - b.sourceIndex || rank(a) - rank(b) || a.file.localeCompare(b.file));
  return out;
}

function decodeDisplay(raw) {
  let text = String(raw);
  text = text.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  text = text.replace(/§[A-Za-z!]/g, '');
  text = text.replace(/£[A-Za-z0-9_.]+/g, '');
  return text;
}

class LocIndex {
  constructor(playset, config, db, contentStore, options = {}) {
    this.playset = playset;
    this.config = config;
    this.db = db;
    this.contentStore = contentStore;
    this.log = options.log || (() => {});
    this.stats = null;
    this.revision = null;
  }

  build() {
    const t0 = Date.now();
    const language = this.config.language || 'l_simp_chinese';
    const buildVersion = 'v2-loc-3';
    const cached = getMeta(this.db, 'locBuildVersion') === `${contentKeyOf(this.playset)}|${language}|${buildVersion}`;
    const countRow = this.db.prepare('SELECT COUNT(*) AS n FROM loc_entries WHERE playset_id = ?').get(this.playset.playsetId);
    if (cached && countRow && Number(countRow.n) > 0) {
      const statsRow = getMeta(this.db, 'locStats');
      this.stats = statsRow ? JSON.parse(statsRow) : { entries: Number(countRow.n), cached: true };
      this.log(`loc index cached: ${this.stats.entries} entries in ${Date.now() - t0}ms`);
      return this.stats;
    }
    const files = collectLocFiles(this.playset, language);
    const insert = this.db.prepare(
      `INSERT INTO loc_entries
       (playset_id, language, key, ordinal, raw_value, display_text, raw_line_content_id, source_file, source_line, raw_start, raw_end, source_order, effective)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
    );
    const counts = new Map();
    let total = 0;
    let filesWithData = 0;
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM loc_effective WHERE playset_id = ?').run(this.playset.playsetId);
      this.db.prepare('DELETE FROM loc_entries WHERE playset_id = ?').run(this.playset.playsetId);
      for (const item of files) {
        let buf;
        try {
          buf = fs.readFileSync(item.file);
        } catch {
          continue;
        }
        const content = this.contentStore.put(buf, {
          contentType: 'text/plain; charset=utf-8',
          source: `loc:${item.file}`,
        });
        const text = buf.toString('utf8').replace(/^\uFEFF/, '');
        const lineOffsets = [];
        let lineStart = 0;
        for (let i = 0; i <= text.length; i += 1) {
          if (i === text.length || text[i] === '\n') {
            lineOffsets.push([lineStart, i]);
            lineStart = i + 1;
          }
        }
        let fileHasData = false;
        for (let lineNo = 0; lineNo < lineOffsets.length; lineNo += 1) {
          const [s, e] = lineOffsets[lineNo];
          const rawLine = text.slice(s, e);
          if (!rawLine || rawLine.trimStart().startsWith('#')) continue;
          const m = /^\s*([A-Za-z0-9_.\-]+):(?:\d+)?\s+"((?:[^"\\]|\\.)*)"\s*$/.exec(rawLine);
          if (!m) continue;
          const key = m[1];
          const rawValue = m[2];
          const counterKey = `${item.language}\0${key}`;
          const ordinal = (counts.get(counterKey) || 0) + 1;
          counts.set(counterKey, ordinal);
          const byteStart = Buffer.byteLength(text.slice(0, s), 'utf8');
          const byteEnd = byteStart + Buffer.byteLength(rawLine, 'utf8');
          const sourceOrder = (item.sourceIndex + 1) * 100000000 + lineNo;
          insert.run(
            this.playset.playsetId,
            item.language,
            key,
            ordinal,
            rawValue,
            decodeDisplay(rawValue),
            content.contentId,
            path.relative(this.playset.gameDir, item.file).replace(/\\/g, '/'),
            lineNo + 1,
            byteStart,
            byteEnd,
            sourceOrder
          );
          total += 1;
          fileHasData = true;
        }
        if (fileHasData) filesWithData += 1;
      }
      // Resolve effective entries with one bulk SQL pass instead of hundreds of
      // thousands of individual UPDATE/INSERT statements.
      this.db
        .prepare(
          `INSERT OR REPLACE INTO loc_effective(playset_id, language, key, entry_id)
           SELECT playset_id, language, key, id FROM (
             SELECT playset_id, language, key, id,
                    ROW_NUMBER() OVER (PARTITION BY playset_id, language, key ORDER BY source_order DESC, id DESC) AS rn
             FROM loc_entries WHERE playset_id = ?
           ) WHERE rn = 1`
        )
        .run(this.playset.playsetId);
      this.db
        .prepare('UPDATE loc_entries SET effective = 1 WHERE id IN (SELECT entry_id FROM loc_effective WHERE playset_id = ?)')
        .run(this.playset.playsetId);
    });
    const keyRow = this.db.prepare('SELECT COUNT(*) AS n FROM loc_effective WHERE playset_id = ?').get(this.playset.playsetId);
    this.stats = {
      files: files.length,
      filesWithData,
      entries: total,
      keys: keyRow ? Number(keyRow.n) : 0,
      language,
      fallback: 'l_english',
      ms: Date.now() - t0,
    };
    setMeta(this.db, 'locBuildVersion', `${contentKeyOf(this.playset)}|${language}|${buildVersion}`);
    setMeta(this.db, 'locStats', JSON.stringify(this.stats));
    this.log(`loc index: ${this.stats.entries} entries / ${this.stats.keys} keys / ${this.stats.files} files in ${this.stats.ms}ms`);
    return this.stats;
  }
  lookup(key, language = null, playsetId = this.playset.playsetId) {
    const langs = language ? [language] : [this.config.language || 'l_simp_chinese', 'l_english'];
    for (const lang of langs) {
      const row = this.db
        .prepare(
          `SELECT e.* FROM loc_effective x JOIN loc_entries e ON e.id = x.entry_id
           WHERE x.playset_id = ? AND x.language = ? AND x.key = ?`
        )
        .get(playsetId, lang, key);
      if (row) return row;
    }
    return null;
  }

  // 一次取出某个前缀下的全部生效条目（键 → 条目），语言先后和 lookup() 相同。
  lookupPrefix(prefix, playsetId = this.playset.playsetId) {
    const out = new Map();
    const langs = [this.config.language || 'l_simp_chinese', 'l_english'];
    const stmt = this.db.prepare(
      `SELECT e.* FROM loc_effective x JOIN loc_entries e ON e.id = x.entry_id
       WHERE x.playset_id = ? AND x.language = ? AND x.key >= ? AND x.key < ?`
    );
    for (const lang of langs) {
      for (const row of stmt.all(playsetId, lang, prefix, `${prefix}￿`)) if (!out.has(row.key)) out.set(row.key, row);
    }
    return out;
  }

  entries(key, playsetId = this.playset.playsetId) {
    return this.db
      .prepare('SELECT * FROM loc_entries WHERE playset_id = ? AND key = ? ORDER BY language, source_order, id')
      .all(playsetId, key);
  }
}

module.exports = { LocIndex, collectLocFiles, decodeDisplay, languageDirs };


