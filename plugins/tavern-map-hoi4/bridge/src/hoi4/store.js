'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class EventStore {
  constructor(config, options = {}) {
    this.config = config;
    this.retention = config.eventRetention || 500;
    this.pageSize = config.frameEventPage || 100;
    this.stateFile = path.join(config.dataDir, 'state.json');
    this.streams = new Map();
    this.activeStreamId = null;
    this.baseStreamId = null;
    this.gameUniqueId = null;
    this.logOffset = 0;
    this.logFileSize = 0;
    this.logFileMtimeMs = 0;
    this.logDedupe = [];
    this.logDedupeSet = new Set();
    this.saveDiffSeen = [];
    this.saveDiffSet = new Set();
    this.persistTimer = null;
    this.log = options.log || (() => {});
    this.dirty = false;
  }

  load() {
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch {
      return this;
    }
    if (!data || data.version !== 1) return this;
    this.activeStreamId = data.activeStreamId || null;
    this.baseStreamId = data.baseStreamId || null;
    this.gameUniqueId = data.gameUniqueId || null;
    this.logOffset = Number(data.logOffset) || 0;
    this.logFileSize = Number(data.logFileSize) || 0;
    this.logFileMtimeMs = Number(data.logFileMtimeMs) || 0;
    this.logDedupe = Array.isArray(data.logDedupe) ? data.logDedupe.slice(-2000) : [];
    this.logDedupeSet = new Set(this.logDedupe);
    this.saveDiffSeen = Array.isArray(data.saveDiffSeen) ? data.saveDiffSeen.slice(-500) : [];
    this.saveDiffSet = new Set(this.saveDiffSeen);
    for (const [id, stream] of Object.entries(data.streams || {})) {
      const events = Array.isArray(stream.events) ? stream.events.slice(-this.retention) : [];
      let nextSeq = Number(stream.nextSeq) || 1;
      if (events.length) nextSeq = Math.max(nextSeq, events[events.length - 1].seq + 1);
      this.streams.set(id, { events, nextSeq });
      for (const event of events) {
        if (event.source === 'save_diff') {
          const sig = this.saveDiffSignature(event, id);
          if (!this.saveDiffSet.has(sig)) {
            this.saveDiffSet.add(sig);
            this.saveDiffSeen.push(sig);
          }
        }
      }
    }
    return this;
  }

  ensureStream(streamId, baseStreamId = null) {
    if (!this.streams.has(streamId)) {
      this.streams.set(streamId, { events: [], nextSeq: 1 });
      this.schedulePersist();
    }
    if (baseStreamId) this.baseStreamId = baseStreamId;
    return this.streams.get(streamId);
  }

  setActive(streamId, { gameUniqueId = null, baseStreamId = null } = {}) {
    this.ensureStream(streamId, baseStreamId);
    this.activeStreamId = streamId;
    if (gameUniqueId) this.gameUniqueId = gameUniqueId;
    if (baseStreamId) this.baseStreamId = baseStreamId;
    this.schedulePersist();
  }

  resetStream(streamId, { gameUniqueId = null, baseStreamId = null } = {}) {
    this.streams.set(streamId, { events: [], nextSeq: 1 });
    this.activeStreamId = streamId;
    if (gameUniqueId) this.gameUniqueId = gameUniqueId;
    if (baseStreamId) this.baseStreamId = baseStreamId;
    this.schedulePersist();
  }

  saveDiffSignature(event, streamId = '') {
    const parts = [
      event.kind,
      event.gameTime,
      event.previousGameTime,
      (event.stateIds || []).join(','),
      (event.provinceIds || []).join(','),
      event.beforeTag,
      event.afterTag,
    ];
    if (streamId && String(streamId).includes('-b')) parts.push(streamId);
    return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
  }

  hasSaveDiff(sig) {
    return this.saveDiffSet.has(sig);
  }

  addSaveDiff(sig) {
    if (!sig || this.saveDiffSet.has(sig)) return;
    this.saveDiffSet.add(sig);
    this.saveDiffSeen.push(sig);
    if (this.saveDiffSeen.length > 500) {
      const removed = this.saveDiffSeen.splice(0, this.saveDiffSeen.length - 500);
      for (const h of removed) this.saveDiffSet.delete(h);
    }
    this.schedulePersist();
  }

  add(streamId, event) {
    if (event.source === 'save_diff') {
      const sig = this.saveDiffSignature(event, streamId);
      if (this.saveDiffSet.has(sig)) return null;
      this.addSaveDiff(sig);
    }
    const stream = this.ensureStream(streamId);
    const seq = stream.nextSeq;
    stream.nextSeq += 1;
    const stored = { ...event, seq };
    stream.events.push(stored);
    if (stream.events.length > this.retention) {
      stream.events.splice(0, stream.events.length - this.retention);
    }
    this.schedulePersist();
    return stored;
  }

  hasLogHash(hash) {
    return this.logDedupeSet.has(hash);
  }

  addLogHash(hash) {
    if (!hash || this.logDedupeSet.has(hash)) return;
    this.logDedupeSet.add(hash);
    this.logDedupe.push(hash);
    if (this.logDedupe.length > 2000) {
      const removed = this.logDedupe.splice(0, this.logDedupe.length - 2000);
      for (const h of removed) this.logDedupeSet.delete(h);
    }
    this.schedulePersist();
  }

  setLogCursor({ offset, fileSize, mtimeMs }) {
    if (Number.isFinite(offset)) this.logOffset = offset;
    if (Number.isFinite(fileSize)) this.logFileSize = fileSize;
    if (Number.isFinite(mtimeMs)) this.logFileMtimeMs = mtimeMs;
    this.schedulePersist();
  }

  page(requestedStreamId, after) {
    const activeId = this.activeStreamId;
    const stream = activeId ? this.streams.get(activeId) : null;
    if (!stream) {
      return {
        streamId: activeId,
        events: [],
        nextAfter: 0,
        oldestEventSeq: null,
        hasMore: false,
        gap: Boolean(requestedStreamId || after),
      };
    }
    const events = stream.events;
    const first = events.length ? events[0].seq : null;
    const last = events.length ? events[events.length - 1].seq : 0;
    if (requestedStreamId && requestedStreamId !== activeId) {
      const page = events.slice(0, this.pageSize);
      return {
        streamId: activeId,
        events: page,
        nextAfter: page.length ? page[page.length - 1].seq : 0,
        oldestEventSeq: first,
        hasMore: events.length > page.length,
        gap: true,
      };
    }
    if (after === null || after === undefined) {
      const start = Math.max(0, events.length - this.pageSize);
      const page = events.slice(start);
      return {
        streamId: activeId,
        events: page,
        nextAfter: page.length ? page[page.length - 1].seq : 0,
        oldestEventSeq: first,
        hasMore: false,
        gap: false,
      };
    }
    if (events.length === 0) {
      return {
        streamId: activeId,
        events: [],
        nextAfter: after,
        oldestEventSeq: null,
        hasMore: false,
        gap: after > 0,
      };
    }
    if (after < first - 1 || after > last) {
      const page = events.slice(0, this.pageSize);
      return {
        streamId: activeId,
        events: page,
        nextAfter: page.length ? page[page.length - 1].seq : 0,
        oldestEventSeq: first,
        hasMore: events.length > page.length,
        gap: true,
      };
    }
    const remaining = events.filter((e) => e.seq > after);
    const page = remaining.slice(0, this.pageSize);
    return {
      streamId: activeId,
      events: page,
      nextAfter: page.length ? page[page.length - 1].seq : after,
      oldestEventSeq: first,
      hasMore: remaining.length > page.length,
      gap: false,
    };
  }

  streamSummary() {
    const stream = this.activeStreamId ? this.streams.get(this.activeStreamId) : null;
    return {
      streamId: this.activeStreamId,
      baseStreamId: this.baseStreamId,
      gameUniqueId: this.gameUniqueId,
      events: stream ? stream.events.length : 0,
      nextSeq: stream ? stream.nextSeq : 1,
      oldestEventSeq: stream && stream.events.length ? stream.events[0].seq : null,
      lastEventSeq: stream && stream.events.length ? stream.events[stream.events.length - 1].seq : null,
    };
  }

  schedulePersist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistNow();
    }, this.config.persistDebounceMs || 1000);
    if (this.persistTimer.unref) this.persistTimer.unref();
  }

  persistNow() {
    const streams = {};
    for (const [id, stream] of this.streams) {
      streams[id] = { events: stream.events, nextSeq: stream.nextSeq };
    }
    const data = {
      version: 1,
      savedAt: new Date().toISOString(),
      activeStreamId: this.activeStreamId,
      baseStreamId: this.baseStreamId,
      gameUniqueId: this.gameUniqueId,
      logOffset: this.logOffset,
      logFileSize: this.logFileSize,
      logFileMtimeMs: this.logFileMtimeMs,
      logDedupe: this.logDedupe,
      saveDiffSeen: this.saveDiffSeen,
      streams,
    };
    const tmp = `${this.stateFile}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch (e) {
      this.log(`store persist failed: ${e.message}`);
    }
  }
}

module.exports = { EventStore };



