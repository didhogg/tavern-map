'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { transaction, diagnostic } = require('./db');
const { hashId } = require('./ingest');
const { parseCompanion } = require('./telemetry');
const { TelemetryParser } = require('./telemetryParser');
const { definitionNamer } = require('./saveEvents');

const HEADER_RE = /^\[(\d{1,2}:\d{2}:\d{2})\]\[(\d{4}\.\d{1,2}\.\d{1,2}\.\d{1,2})\]\[[^\]]+\]:\s*(.*)$/;
// The third bracket: the game's own source of the line (kept with the record only).
const SOURCE_RE = /^\[[^\]]*\]\[[^\]]*\]\[([^\]]+)\]/;
// Words that may be ids: events (namespace.n), focuses and decisions.
const ID_TOKEN_RE = /[A-Za-z0-9_][\w.-]*/g;
const ACTION_WORD_RE = /\b(event|focus|decision)\b/gi;
const BLOCK_KIND = {
  event: { immediate: 'mod_event', option: 'event_option_selected' },
  focus: { completion_reward: 'focus_completed', select_effect: 'focus_started' },
  decision: { complete_effect: 'decision_taken', remove_effect: 'decision_ended',
    cancel_effect: 'decision_cancelled', timeout_effect: 'mission_timed_out' },
};

function templatePattern(text) {
  const parts = text.trim().split(/\[[^\]]+\]/);
  return parts.map(part => part.split(/(\s+)/).map(token => /^\s+$/.test(token)
    ? '\\s+' : token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('')).join('.*?');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function gameTimeFromHeader(header) {
  const parts = header.split('.').map(Number);
  if (parts.length < 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [year, month, day, hour] = parts;
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:00`;
}

function prefixHash(buf) {
  const fixed = Buffer.alloc(8192);
  buf.copy(fixed, 0, 0, Math.min(buf.length, 8192));
  return crypto.createHash('sha1').update(fixed).digest('hex');
}

function decodeStrict(buf) {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), status: 'valid_utf8' };
  } catch {
    return { text: new TextDecoder('utf-8', { fatal: false }).decode(buf), status: 'invalid_utf8_replaced' };
  }
}

class LogWatcherV2 {
  constructor(config, definitions, loc, db, content, eventStore, options = {}) {
    this.config = config;
    this.definitions = definitions;
    this.loc = loc;
    this.db = db;
    this.content = content;
    this.events = eventStore;
    this.log = options.log || (() => {});
    this.playerTagProvider = options.playerTagProvider || (() => null);
    this.onLine = options.onLine || (() => {});
    // Telemetry lines (HOI4LIVE) go to the telemetry store's stream.
    this.companion = options.companion || null;
    this.telemetryParser = new TelemetryParser(config);
    this.onCommitted = options.onCommitted || null;
    this.writeGate = options.writeGate;
    this.deferredChunks = [];
    this.streamId = options.streamId || null;
    this.offset = 0;
    this.generation = null;
    this.prefixHash = null;
    this.pendingBytes = 0;
    this.started = false;
    this.timer = null;
    this.lastReadAt = null;
    this.lastError = null;
    this.readCount = 0;
    this.eventCount = 0;
    this.available = false;
    this.countryByName = new Map();
    this.countryCandidates = new Map();
    this.knownTags = new Set();
    this.countryNameRows = 0;
    this.loadCountryNames();
  }

  normalizeCountryName(value) {
    return String(value || '').replace(/§[A-Za-z0-9]/g, '').replace(/§!/g, '').trim();
  }

  loadCountryNames() {
    try {
      const language = this.config.language || 'l_simp_chinese';
      const rows = this.db
        .prepare(
          `SELECT e.key AS key, e.language AS language, e.display_text AS display_text
           FROM loc_effective x
           JOIN loc_entries e ON e.id = x.entry_id
           WHERE x.playset_id = ? AND e.language IN (?, 'l_english')
           ORDER BY CASE WHEN e.language = ? THEN 0 ELSE 1 END, e.source_order, e.id`
        )
        .all(this.definitions.playset.playsetId, language, language);
      // Country name keys: <TAG>, <TAG>_DEF, <TAG>_ADJ and the per-ideology forms
      // <TAG>_<ideology>[_DEF|_ADJ], with the ideologies the playset defines.
      const ideologies = typeof this.definitions.ideologyNames === 'function' ? this.definitions.ideologyNames() : new Set();
      const tagOf = (rawKey) => {
        const plain = /^([A-Z]{3})(?:_(?:DEF|ADJ))?$/.exec(rawKey);
        if (plain) return plain[1];
        const perIdeology = /^([A-Z]{3})_(.+?)(?:_(?:DEF|ADJ))?$/.exec(rawKey);
        return perIdeology && ideologies.has(perIdeology[2]) ? perIdeology[1] : null;
      };
      for (const row of rows) {
        const tag = tagOf(String(row.key || ''));
        if (!tag) continue;
        const name = this.normalizeCountryName(row.display_text);
        if (!name) continue;
        if (!this.countryCandidates.has(name)) this.countryCandidates.set(name, new Set());
        this.countryCandidates.get(name).add(tag);
      }
      this.countryByName.clear();
      this.knownTags.clear();
      for (const [name, tags] of this.countryCandidates) {
        if (tags.size === 1) this.countryByName.set(name, [...tags][0]);
        for (const tag of tags) this.knownTags.add(tag);
      }
      this.countryNameRows = this.countryCandidates.size;
    } catch (e) {
      // The raw log text is preserved even when the localisation index is unavailable.
      this.countryNameError = e.message;
      diagnostic(this.db, 'log', 'country_name_index_failed', e.message);
    }
  }

  resolveCountryName(value) {
    const name = this.normalizeCountryName(value);
    if (!name) return { status: 'unknown', tag: null, candidates: [], countryName: value || null };
    const tags = this.countryCandidates.get(name);
    if (!tags || !tags.size) return { status: 'unknown', tag: null, candidates: [], countryName: value };
    const candidates = [...tags].sort();
    if (candidates.length > 1) return { status: 'ambiguous', tag: null, candidates, countryName: value };
    return { status: 'resolved', tag: candidates[0], candidates, countryName: value };
  }

  resolveCountry(value) {
    if (this.knownTags.has(value)) {
      return { status: 'resolved', tag: value, candidates: [value], countryName: value, evidence: 'country_tag' };
    }
    const result = this.resolveCountryName(value);
    return { ...result, evidence: { resolved: 'unique_localisation_name', ambiguous: 'multiple_localisation_names',
      unknown: 'no_matching_localisation' }[result.status] };
  }

  backfillCountrySubjects() {
    let changed = 0;
    let resolved = 0;
    let ambiguous = 0;
    let unknown = 0;
    let indexed = 0;
    const rows = this.db
      .prepare(`SELECT e.stream_id, e.seq, e.payload_json FROM events e JOIN streams s ON s.stream_id=e.stream_id
        WHERE s.playset_id=? AND e.category='log' AND e.payload_json LIKE '%"countryName"%' ORDER BY e.stream_id, e.seq`)
      .all(this.definitions.playset.playsetId);
    const update = this.db.prepare('UPDATE events SET payload_json = ? WHERE stream_id = ? AND seq = ?');
    const insertSubject = this.db.prepare(
      "INSERT OR IGNORE INTO event_subjects(stream_id, seq, subject_id, role) VALUES(?, ?, ?, 'country')"
    );
    const updateCountryName = this.db.prepare(
      'UPDATE subjects SET name = ? WHERE stream_id = ? AND subject_id = ? AND (name IS NULL OR name = tag)'
    );
    transaction(this.db, () => {
      for (const row of rows) {
        let payload;
        try {
          payload = JSON.parse(row.payload_json);
        } catch {
          continue;
        }
        const log = payload && payload.log;
        if (!log || log.countryName == null) continue;
        const resolution = this.resolveCountry(log.countryName);
        if (resolution.status === 'resolved') resolved += 1;
        else if (resolution.status === 'ambiguous') ambiguous += 1;
        else unknown += 1;
        const tag = log.countryTag || resolution.tag || null;
        if (tag) {
          const r = insertSubject.run(row.stream_id, row.seq, `country:${tag}`);
          if (r.changes) indexed += 1;
          if (resolution.countryName && resolution.evidence !== 'country_tag') updateCountryName.run(resolution.countryName, row.stream_id, `country:${tag}`);
        }
        const before = row.payload_json;
        if (log.countryTagOriginal === undefined) log.countryTagOriginal = log.countryTag == null ? null : log.countryTag;
        if (tag && log.countryTag !== tag) {
          log.countryTag = tag;
          log.countryTagDerived = true;
        }
        const previousResolution = log.countryNameResolution || null;
        const sameResolution = previousResolution
          && previousResolution.status === resolution.status
          && previousResolution.tag === (resolution.tag || null)
          && previousResolution.evidence === resolution.evidence
          && JSON.stringify(previousResolution.candidates || []) === JSON.stringify(resolution.candidates || []);
        if (!sameResolution) {
          log.countryNameResolution = {
            status: resolution.status,
            tag: resolution.tag || null,
            candidates: resolution.candidates,
            source: 'loc_effective',
            evidence: resolution.evidence,
            derivedAt: new Date().toISOString(),
          };
        }
        const after = JSON.stringify(payload);
        if (after !== before) {
          update.run(after, row.stream_id, row.seq);
          changed += 1;
        }
      }
    });
    return { scanned: rows.length, changed, resolved, ambiguous, unknown, indexed };
  }

  setStream(streamId) {
    this.drainDeferred();
    this.streamId = streamId;
  }

  readCursor() {
    const row = this.db.prepare('SELECT * FROM log_cursors WHERE path = ?').get(this.config.logFile);
    return row || null;
  }

  writeCursor(offset, generation, prefix) {
    this.db
      .prepare(
        `INSERT INTO log_cursors(path, generation, prefix_hash, offset, updated_at) VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET generation = excluded.generation, prefix_hash = excluded.prefix_hash, offset = excluded.offset, updated_at = excluded.updated_at`
      )
      .run(this.config.logFile, generation, prefix, offset, new Date().toISOString());
  }

  start() {
    if (this.started) return;
    this.started = true;
    void this.poll();
    this.timer = setInterval(() => this.poll(), this.config.logPollIntervalMs || 1000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  drainDeferred() {
    if (this.writeGate?.busy || !this.deferredChunks.length) return;
    const liveCursor = { offset: this.offset, generation: this.generation, prefixHash: this.prefixHash };
    try {
      for (const entry of this.deferredChunks) {
        Object.assign(this, entry.cursor);
        this.consume(entry.chunk, entry.prefix);
        entry.committed = true;
      }
    } finally {
      Object.assign(this, liveCursor);
      this.deferredChunks = this.deferredChunks.filter((entry) => !entry.committed);
    }
  }

  async poll() {
    if (this.polling || this.stopped) return;
    if (!this.definitions.revision) return;
    this.polling = true;
    let fd;
    try {
      this.drainDeferred();
      fd = await fs.promises.open(this.config.logFile, 'r');
      const st = await fd.stat();
      if (!st.isFile()) throw new Error('log path is not a file');
      const prefix = Buffer.alloc(Math.min(8192, st.size));
      if (prefix.length && (await fd.read(prefix, 0, prefix.length, 0)).bytesRead !== prefix.length) return;
      if (this.stopped) return;
      const hashAt = (offset) => 'committed:' + prefixHash(prefix.subarray(0, offset));
      const prefixFits = (hash, offset) => hash?.startsWith('committed:')
        ? hash === hashAt(offset) : offset < 8192 || hash === prefixHash(prefix);
      if (!this.generation) {
        const cursor = this.readCursor();
        if (cursor && Number(cursor.offset) <= st.size && prefixFits(cursor.prefix_hash, Number(cursor.offset))) {
          this.offset = Number(cursor.offset);
          this.generation = cursor.generation;
          this.prefixHash = hashAt(this.offset);
          this.log(`log resume generation ${this.generation} offset ${this.offset}`);
        } else {
          this.offset = 0;
          this.generation = `gen-${hashId(`${this.config.logFile}|${st.birthtimeMs || st.mtimeMs}|${prefixHash(prefix)}|${st.size}`, 16)}`;
          this.prefixHash = hashAt(0);
          this.log(`log start generation ${this.generation} offset 0`);
        }
      } else if (st.size < this.offset || !prefixFits(this.prefixHash, this.offset)) {
        this.offset = 0;
        this.generation = `gen-${hashId(`${this.config.logFile}|${Date.now()}|${prefixHash(prefix)}|${st.size}`, 16)}`;
        this.prefixHash = hashAt(0);
        this.log(`log rotated/replaced; new generation ${this.generation}`);
      }
      if (st.size === this.offset) {
        this.available = true;
        this.lastError = null;
        this.lastReadAt = new Date().toISOString();
        this.pendingBytes = 0;
        return;
      }
      const length = st.size - this.offset;
      const buf = Buffer.allocUnsafe(length);
      let read = 0;
      while (read < length) {
        const { bytesRead: n } = await fd.read(buf, read, length - read, this.offset + read);
        if (n <= 0) break;
        read += n;
      }
      if (this.stopped) return;
      const chunk = buf.subarray(0, read);
      if (this.writeGate?.busy) {
        // 正在写存档也照常采集完整行。游戏重写日志时，已读过的那一段还在。
        const complete = chunk.lastIndexOf(0x0a) + 1;
        if (complete) {
          this.deferredChunks.push({ chunk: chunk.subarray(0, complete), prefix,
            cursor: { offset: this.offset, generation: this.generation, prefixHash: this.prefixHash } });
          this.offset += complete;
          this.prefixHash = hashAt(this.offset);
        }
        this.pendingBytes = chunk.length - complete;
      } else {
        this.consume(chunk, prefix);
      }
      this.available = true;
      this.lastError = null;
      this.lastReadAt = new Date().toISOString();
      this.readCount += 1;
    } catch (e) {
      if (this.stopped) return;
      this.available = false;
      const error = e.code || e.message;
      if (this.lastError !== error) diagnostic(this.db, 'log', 'read_failed', error);
      this.lastError = error;
    } finally {
      if (fd) await fd.close().catch(() => {});
      this.polling = false;
    }
  }

  consume(chunk, prefix) {
    let start = 0;
    let lastCommitted = 0;
    const rows = [];
    const telemetryLines = [];
    if (this.companion && chunk.includes('HOI4LIVE')) {
      for (let at = 0, end; (end = chunk.indexOf(0x0a, at)) >= 0; at = end + 1) {
        const raw = chunk.subarray(at, end);
        if (!raw.includes('HOI4LIVE')) continue;
        const line = decodeStrict(raw).text.trimEnd();
        if (line.includes('HOI4LIVE') && HEADER_RE.exec(line)?.[3].startsWith('HOI4LIVE ')) telemetryLines.push(line);
      }
    }
    const telemetryRecords = this.telemetryParser.read(telemetryLines);
    let telemetryIndex = 0;
    for (let i = 0; i < chunk.length; i += 1) {
      if (chunk[i] !== 0x0a) continue;
      const raw = chunk.subarray(start, i + 1);
      const absStart = this.offset + start;
      const absEnd = this.offset + i + 1;
      let companion;
      if (telemetryRecords && raw.includes('HOI4LIVE')) {
        const line = decodeStrict(raw).text.trimEnd();
        if (HEADER_RE.exec(line)?.[3].startsWith('HOI4LIVE ')) companion = telemetryRecords[telemetryIndex++];
      }
      const parsed = this.parseLine(raw, absStart, absEnd, companion);
      if (Array.isArray(parsed)) rows.push(...parsed);
      else if (parsed) rows.push(parsed);
      start = i + 1;
      lastCommitted = start;
    }
    this.pendingBytes = chunk.length - lastCommitted;
    if (lastCommitted > 0) {
      const newOffset = this.offset + lastCommitted;
      const newHash = 'committed:' + prefixHash(prefix.subarray(0, newOffset));
      transaction(this.db, () => {
        for (const row of rows) {
          this.events.addInTransaction(row.streamId || this.streamId, row.event);
        }
        this.writeCursor(newOffset, this.generation, newHash);
      });
      this.offset = newOffset;
      this.prefixHash = newHash;
      this.eventCount += rows.length;
      const companion = rows.filter((row) => row.streamId).map((row) => row.event);
      if (companion.length && this.onCommitted) this.onCommitted(companion);
    }
  }

  companionRow(line, raw, absStart, absEnd, decoded) {
    const h = HEADER_RE.exec(line);
    if (!h) return null;
    const parsed = decoded === undefined ? parseCompanion(h[3]) : decoded;
    if (!parsed) return null;
    const content = this.content.put(raw, {
      contentType: 'application/octet-stream',
      source: `game.log:${this.generation}:${absStart}-${absEnd}`,
    });
    return this.companion.eventFor(parsed, {
      generation: this.generation,
      rawStart: absStart,
      rawEnd: absEnd,
      contentId: content.contentId,
      length: raw.length,
      gameTime: gameTimeFromHeader(h[2]),
      clock: h[1],
      gameDateRaw: h[2],
    });
  }

  parseLine(raw, absStart, absEnd, companion) {
    const decoded = decodeStrict(raw);
    let line = decoded.text;
    if (line.endsWith('\n')) line = line.slice(0, -1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    this.onLine(line);
    if (this.companion && line && line.indexOf('HOI4LIVE') >= 0) {
      return this.companionRow(line, raw, absStart, absEnd, companion);
    }
    if (!line) return null;
    const h = HEADER_RE.exec(line);
    if (!h) return null;
    const gameTime = gameTimeFromHeader(h[2]);
    if (!gameTime) return null;
    const body = h[3];
    // A line written during the game that names an event, focus or decision of the
    // current playset by its id, in whatever words a mod logs it.
    const found = this.knownIdsIn(body);
    if (!found.length) return null;
    const content = this.content.put(raw, {
      contentType: 'application/octet-stream',
      source: `game.log:${this.generation}:${absStart}-${absEnd}`,
    });
    const source = (SOURCE_RE.exec(line) || [])[1] || null;
    const segments = body.split(/:\s+/);
    const name = this.namer();
    const player = this.playerTagProvider();
    return found.map(({ key, kinds, idKind, idKindAmbiguous, action }) => {
      const country = this.countryOf(segments, key);
      const tag = country.tag || null;
      const match = this.templateFor(body, key);
      const definitionKind = match.template?.definitionKind || idKind;
      const block = match.template?.block;
      let kind = BLOCK_KIND[definitionKind]?.[block] || 'definition_mentioned';
      if (kind === 'focus_completed' && tag && tag === player) kind = 'player_focus';
      if (kind === 'decision_taken' && match.template?.mission) kind = 'mission_completed';
      const info = name(definitionKind, key);
      const sameAs = this.sameAsSave(kind, key, tag, gameTime);
      const payload = {
        raw: {
          contentId: content.contentId,
          length: raw.length,
          sha256: content.contentId,
          start: absStart,
          end: absEnd,
          generation: this.generation,
          encodingStatus: decoded.status,
        },
        log: {
          header: h[0],
          clock: h[1],
          gameDateRaw: h[2],
          body,
          source,
          countryName: country.countryName,
          action,
          eventKey: key,
          matchedBy: 'known_id',
          idKinds: kinds,
          idKindAmbiguous,
          templateStatus: match.status,
          scriptBlock: block ?? null,
          countryTag: tag,
          countryTagOriginal: tag,
          countryTagDerived: false,
          countryNameResolution: {
            status: country.status,
            tag,
            candidates: country.candidates,
            source: 'loc_effective',
            evidence: country.evidence,
          },
        },
        definitionRef: info.definitionRef,
        hidden: info.hidden,
        choice: kind === 'event_option_selected' ? {
          observed: true,
          status: 'observed',
          optionIndex: match.template.optionIndex,
          evidence: 'definition_log_template',
        } : {
          observed: false,
          status: 'not_observed',
          evidence: 'no_unique_option_log_template',
        },
        titleStatus: info.titleStatus,
        descriptionStatus: info.descriptionStatus,
        // The same happening a save pair already reported (saveEvents.js): this line
        // adds its exact time and country.
        ...(sameAs.length ? { sameAs } : {}),
      };
      return {
        event: {
          recordId: `evt_${hashId(`${this.generation}|${absStart}|${absEnd}|${kind}|${key}`, 32)}`,
          category: 'log',
          kind,
          gameTime,
          observedAt: new Date().toISOString(),
          title: info.title,
          source: 'game_log',
          payload,
          contentId: content.contentId,
          logGeneration: this.generation,
          rawStart: absStart,
          rawEnd: absEnd,
          countryTags: tag ? [tag] : [],
          subjectIds: tag ? [`country:${tag}`] : [],
        },
      };
    });
  }

  // Ids of the current playset's events, focuses and decisions (definitions.js),
  // rebuilt when the definitions are.
  knownIds() {
    const playsetId = this.definitions.playset.playsetId;
    const revision = this.definitions.revision || null;
    if (this.idIndex && this.idIndex.playsetId === playsetId && this.idIndex.revision === revision) return this.idIndex.ids;
    const ids = new Map();
    const templates = new Map();
    const owners = new Map();
    const rows = this.db.prepare("SELECT kind, def_key, payload_json FROM definitions WHERE playset_id = ? AND effective = 1 AND kind IN ('event', 'focus', 'decision')").iterate(playsetId);
    for (const r of rows) {
      const kinds = ids.get(r.def_key);
      if (!kinds) ids.set(r.def_key, [r.kind]);
      else if (!kinds.includes(r.kind)) kinds.push(r.kind);
      const payload = JSON.parse(r.payload_json);
      for (const template of payload.logTemplates || []) {
        const pattern = templatePattern(template.text);
        if (!owners.has(pattern)) owners.set(pattern, new Set());
        owners.get(pattern).add(JSON.stringify([r.kind, r.def_key, template.block, template.optionIndex]));
        const mentioned = template.text.replace(/\[[^\]]+\]/g, ' ').match(ID_TOKEN_RE) || [];
        const matched = { ...template, pattern, definitionKind: r.kind, owner: r.def_key, mission: payload.mission,
          matcher: new RegExp('^' + pattern + '$', 'u') };
        for (const key of new Set([r.def_key, ...mentioned.map(word => word.replace(/[.-]+$/, ''))])) {
          if (!templates.has(key)) templates.set(key, []);
          templates.get(key).push(matched);
        }
      }
    }
    for (const key of templates.keys()) if (!ids.has(key)) templates.delete(key);
    this.titles = null;
    this.idIndex = { playsetId, revision, ids, templates, owners };
    return ids;
  }

  templateFor(body, key) {
    const matches = (this.idIndex.templates.get(key) || []).filter(row => row.matcher.test(body.trim()));
    const meanings = new Set(matches.flatMap(row => [...this.idIndex.owners.get(row.pattern)]));
    if (meanings.size > 1) return { status: 'ambiguous' };
    const template = matches.find(row => row.owner === key);
    return template ? { status: 'matched', template } : { status: matches.length ? 'other_definition' : 'unmatched' };
  }

  // The known ids a line names, each once. An id that is more than one kind takes the
  // kind the line names in front of it ("event X", "Focus X"), else the first of
  // event, focus, decision and is marked ambiguous.
  knownIdsIn(body) {
    const ids = this.knownIds();
    const out = [];
    if (!ids.size) return out;
    const seen = new Set();
    for (const m of body.matchAll(ID_TOKEN_RE)) {
      const key = m[0].replace(/[.-]+$/, '');
      const kinds = key && !seen.has(key) ? ids.get(key) : null;
      if (!kinds) continue;
      seen.add(key);
      const words = [...body.slice(0, m.index).matchAll(ACTION_WORD_RE)];
      const action = words.length ? words[words.length - 1][1] : null;
      const named = action && kinds.includes(action.toLowerCase()) ? action.toLowerCase() : null;
      const idKind = named || ['event', 'focus', 'decision'].find((k) => kinds.includes(k));
      out.push({ key, kinds: kinds.slice(), idKind, idKindAmbiguous: !named && kinds.length > 1, action });
    }
    return out;
  }

  // The country of a line: the first other part (between ": ") that is a country tag
  // or a unique localised country name of the playset.
  countryOf(segments, key) {
    let resolved = null;
    let ambiguous = null;
    for (const segment of segments) {
      const text = segment.trim();
      if (!text || text.includes(key)) continue;
      const r = this.resolveCountry(text);
      if (r.evidence === 'country_tag') return r;
      if (r.status === 'resolved' && !resolved) resolved = r;
      if (r.status === 'ambiguous' && !ambiguous) ambiguous = r;
    }
    return resolved || ambiguous || { status: 'unknown', tag: null, candidates: [], countryName: null, evidence: 'no_matching_localisation' };
  }

  namer() {
    if (!this.titles) this.titles = definitionNamer(this.definitions, this.loc);
    return this.titles;
  }

  // Record ids of what the save pair covering this game time already reported for the
  // same event / focus / decision (and country).
  sameAsSave(kind, key, tag, gameTime) {
    const streamId = this.streamId;
    if (!streamId) return [];
    const kinds = kind === 'mod_event' ? ['game_event'] : ['focus_completed', 'player_focus'].includes(kind)
      ? ['focus_completed', 'player_focus'] : ['decision_taken', 'decision_ended'].includes(kind) ? [kind] : [];
    if (!kinds.length) return [];
    const rows = this.db.prepare(`SELECT e.record_id,e.payload_json FROM events e
      JOIN snapshots t ON t.stream_id=e.stream_id AND t.revision=json_extract(e.payload_json,'$.save.toRevision')
      JOIN snapshots f ON f.stream_id=t.stream_id AND f.revision=t.revision-1
      WHERE e.stream_id=? AND e.source='save_record' AND e.kind IN (${kinds.map(() => '?').join(',')})
      AND f.game_time < ? AND t.game_time >= ? AND json_extract(e.payload_json,'$.key')=?`)
      .all(streamId, ...kinds, gameTime, gameTime, key);
    return rows.filter(row => {
      const tags = JSON.parse(row.payload_json).countryTags || [];
      return !tags.length || (tag && tags.includes(tag));
    }).map(row => row.record_id);
  }

  capability() {
    if (!this.available) return 'unavailable';
    return 'available';
  }

  status() {
    const saved = this.deferredChunks.length ? this.readCursor() : null;
    return {
      status: this.capability(),
      generation: saved?.generation || this.generation,
      offset: this.deferredChunks.length ? saved?.offset || 0 : this.offset,
      bufferedBytes: this.deferredChunks.reduce((sum, entry) => sum + entry.chunk.length, 0),
      pendingBytes: this.pendingBytes,
      ...(!this.definitions.revision ? { reason: 'waiting_for_definitions' } : {}),
      telemetryParser: this.telemetryParser.status,
      lastReadAt: this.lastReadAt,
      lastError: this.lastError,
      readCount: this.readCount,
      eventCount: this.eventCount,
    };
  }
}

module.exports = { LogWatcherV2, gameTimeFromHeader };

