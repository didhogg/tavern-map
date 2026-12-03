'use strict';

const fs = require('fs');

const HEADER_RE = /^\[(\d{1,2}:\d{2}:\d{2})\]\[(\d{4}\.\d{1,2}\.\d{1,2}\.\d{1,2})\]\[[^\]]+\]:\s*(.*)$/;
const ACTION_RE = /^(.*):\s+(.+?):\s+(Focus|event|Decision)\s+(\S+)\s*$/;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function gameTimeFromHeader(header) {
  const parts = header.split('.').map(Number);
  if (parts.length < 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [year, month, day, hour] = parts;
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:00`;
}

class LogWatcher {
  constructor(config, indexer, store, options = {}) {
    this.config = config;
    this.indexer = indexer;
    this.store = store;
    this.log = options.log || (() => {});
    this.playerTagProvider = options.playerTagProvider || (() => null);
    this.offset = store.logOffset || 0;
    this.partial = '';
    this.started = false;
    this.timer = null;
    this.lastReadAt = null;
    this.lastError = null;
    this.readCount = 0;
    this.eventCount = 0;
    this.available = true;
    this.partialHistory = false;
    this.lastSize = 0;
    this.lastMtimeMs = 0;
  }

  start() {
    if (this.started) return;
    this.started = true;
    try {
      const st = fs.statSync(this.config.logFile);
      this.lastSize = st.size;
      this.lastMtimeMs = st.mtimeMs;
      if (this.offset > st.size || (this.offset > 0 && this.store.logFileMtimeMs && st.mtimeMs < this.store.logFileMtimeMs)) {
        this.log('log truncated or replaced; restarting from 0 (dedupe active)');
        this.offset = 0;
        this.partial = '';
      }
      const tail = this.config.logTailBytes || 8 * 1024 * 1024;
      if (this.offset === 0 && st.size > tail) {
        this.offset = st.size - tail;
        this.partialHistory = true;
        this.log(`log is large; starting from tail offset ${this.offset}`);
      }
    } catch (e) {
      this.available = false;
      this.lastError = e.message;
    }
    this.log(`log watcher initial offset ${this.offset}`);
    this.poll();
    this.timer = setInterval(() => this.poll(), this.config.logPollIntervalMs || 1000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  poll() {
    let st;
    try {
      st = fs.statSync(this.config.logFile);
    } catch (e) {
      this.available = false;
      this.lastError = `log unreadable: ${e.message}`;
      return;
    }
    if (st.size < this.offset) {
      this.log('log shrank; restarting from 0 (dedupe active)');
      this.offset = 0;
      this.partial = '';
    }
    if (st.size === this.offset) {
      this.available = true;
      this.lastReadAt = new Date().toISOString();
      this.lastSize = st.size;
      this.lastMtimeMs = st.mtimeMs;
      return;
    }
    let data;
    try {
      const fd = fs.openSync(this.config.logFile, 'r');
      const len = st.size - this.offset;
      const buf = Buffer.allocUnsafe(len);
      let read = 0;
      while (read < len) {
        const n = fs.readSync(fd, buf, read, len - read, this.offset + read);
        if (n <= 0) break;
        read += n;
      }
      fs.closeSync(fd);
      data = buf.subarray(0, read).toString('utf8');
      this.offset += read;
    } catch (e) {
      this.lastError = `log read failed: ${e.message}`;
      this.available = false;
      return;
    }
    this.available = true;
    this.lastError = null;
    this.lastReadAt = new Date().toISOString();
    this.readCount += 1;
    const text = this.partial + data;
    const lines = text.split('\n');
    this.partial = lines.pop() || '';
    for (const line of lines) this.handleLine(line);
    this.store.setLogCursor({ offset: this.offset, fileSize: st.size, mtimeMs: st.mtimeMs });
    this.lastSize = st.size;
    this.lastMtimeMs = st.mtimeMs;
  }

  handleLine(line) {
    if (line && line.endsWith('\r')) line = line.slice(0, -1);
    if (!line || line.indexOf('event') < 0 && line.indexOf('Focus') < 0 && line.indexOf('Decision') < 0) {
      return;
    }
    const h = HEADER_RE.exec(line);
    if (!h) return;
    const gameTime = gameTimeFromHeader(h[2]);
    if (!gameTime) return;
    const body = h[3];
    const m = ACTION_RE.exec(body);
    if (!m) return;
    const action = m[3];
    const eventKey = m[4];
    const countryName = m[2].trim();
    const tag = this.indexer.tagForCountryName(countryName);
    const playerTag = this.playerTagProvider();
    let kind;
    let title;
    let description = null;
    if (action === 'Focus') {
      kind = tag && playerTag && tag === playerTag ? 'player_focus' : 'focus_completed';
      title = this.indexer.focusTitle(eventKey);
    } else if (action === 'Decision') {
      kind = 'decision_taken';
      title = this.indexer.decisionTitle(eventKey);
    } else {
      kind = 'mod_event';
      title = this.indexer.eventTitle(eventKey);
      description = this.indexer.eventDescription(eventKey, 320);
    }
    if (tag) {
      // The event index is authoritative for the title; keep the log's
      // country name only when the tag could not be resolved.
    } else if (!description) {
      description = `日志国家名: ${countryName}`;
    } else {
      description = `日志国家名: ${countryName}；${description}`;
    }
    const hash = `${gameTime}|${countryName}|${action}|${eventKey}`;
    if (this.store.hasLogHash(hash)) return;
    const event = {
      kind,
      source: 'game_log',
      gameTime,
      observedAt: new Date().toISOString(),
      eventKey,
      title,
      stateIds: [],
      provinceIds: [],
      countryTags: tag ? [tag] : [],
    };
    if (description) event.description = description;
    this.store.addLogHash(hash);
    this.store.add(this.store.activeStreamId, event);
    this.eventCount += 1;
  }

  capability() {
    if (!this.available) return 'unavailable';
    return this.partialHistory ? 'partial' : 'available';
  }
}

module.exports = { LogWatcher, gameTimeFromHeader };


