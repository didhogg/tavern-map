'use strict';

const { Playset } = require('./hoi4/playset');
const { Indexer } = require('./hoi4/indexer');
const { EventStore } = require('./hoi4/store');
const { SaveWatcher } = require('./hoi4/saveWatcher');
const { LogWatcher } = require('./hoi4/logWatcher');

const PRIORITY_RE = /gdp|debt|influence|econom|stability|war_support|manpower|factory|production|budget|occup|resist/i;

function rankKey(a, b) {
  const ap = PRIORITY_RE.test(a) ? 0 : 1;
  const bp = PRIORITY_RE.test(b) ? 0 : 1;
  if (ap !== bp) return ap - bp;
  return a.localeCompare(b);
}

class Bridge {
  constructor(config, options = {}) {
    this.config = config;
    this.log = options.log || ((msg) => console.log(`[bridge] ${msg}`));
    this.playset = null;
    this.indexer = null;
    this.store = null;
    this.saveWatcher = null;
    this.logWatcher = null;
    this.started = false;
    this.dataStartedAt = null;
    this.dataError = null;
  }

  async start() {
    if (this.started) return;
    this.started = true;
    this.dataStartedAt = new Date().toISOString();
    this.playset = new Playset(this.config).load();
    this.log(`playset ${this.playset.playsetId} (${this.playset.enabledMods.length} mods)`);
    this.indexer = new Indexer(this.playset, { log: this.log });
    this.indexer.build();
    this.store = new EventStore(this.config, { log: this.log }).load();
    this.log(`store loaded: logOffset=${this.store.logOffset} active=${this.store.activeStreamId || 'none'} events=${this.store.streamSummary().events}`);
    this.saveWatcher = new SaveWatcher(this.config, this.playset, this.indexer, this.store, {
      log: this.log,
      onUpdate: () => {},
      onActiveStream: (info) => this.handleActiveStream(info),
    });
    this.saveWatcher.start();
  }

  handleActiveStream(info) {
    if (info.initial) {
      if (this.logWatcher) return;
      this.logWatcher = new LogWatcher(this.config, this.indexer, this.store, {
        log: this.log,
        playerTagProvider: () => (this.saveWatcher.activeSnapshot ? this.saveWatcher.activeSnapshot.playerTag : null),
      });
      this.logWatcher.start();
      this.log(`log watcher started at offset ${this.logWatcher.offset}`);
      if (this.saveWatcher) this.saveWatcher.flushPending();
    }
  }

  health() {
    return { schemaVersion: 1, game: 'hoi4', ok: true };
  }

  capabilities() {
    const kinds = new Set();
    if (this.store && this.store.activeStreamId) {
      const stream = this.store.streams.get(this.store.activeStreamId);
      if (stream) for (const event of stream.events) kinds.add(event.kind);
    }
    return {
      gameLog: this.logWatcher ? this.logWatcher.capability() : 'unavailable',
      saveSnapshots: this.saveWatcher ? this.saveWatcher.capability() : 'unavailable',
      earthGeometry: 'unavailable',
      eventCoverage: [...kinds].sort(),
    };
  }

  buildObservations() {
    const active = this.saveWatcher && this.saveWatcher.activeSnapshot;
    if (!active) return [];
    const limit = this.config.observationLimit || 1200;
    const out = [];
    const seen = new Set();
    const gameTime = active.date ? active.date.gameTime : null;
    const push = (key, scope, id, value, source, label) => {
      if (out.length >= limit) return;
      const sig = `${scope}|${id}|${key}`;
      if (seen.has(sig)) return;
      seen.add(sig);
      const o = { key, scope, id, value, source, gameTime };
      if (label) o.label = label;
      out.push(o);
    };
    const pushVars = (vars, meta, scope, id, label, max) => {
      if (!vars) return;
      const keys = Object.keys(vars).sort(rankKey).slice(0, max);
      for (const key of keys) push(key, scope, id, vars[key], 'save_variable', label);
      if (meta && Array.isArray(meta.nestedKeys)) {
        const nested = meta.nestedKeys.find((k) => !String(k).startsWith('#'));
        if (nested) push(nested, scope, id, null, 'save_variable:nested_container', label);
      }
    };

    const playerTag = active.playerTag;
    if (playerTag) {
      pushVars(
        active.countryVariables[playerTag],
        active.countryVariableMeta[playerTag],
        'country',
        playerTag,
        this.indexer.countryName(playerTag),
        600
      );
    }

    const recentStateIds = [];
    if (this.store && this.store.activeStreamId) {
      const stream = this.store.streams.get(this.store.activeStreamId);
      if (stream) {
        for (const ev of stream.events.slice(-12)) {
          for (const id of ev.stateIds || []) {
            if (!recentStateIds.includes(id)) recentStateIds.push(id);
          }
        }
      }
    }
    let stateBudget = 400;
    for (const stateId of recentStateIds) {
      if (stateBudget <= 0) break;
      const vars = active.stateVariables[stateId];
      if (!vars) continue;
      const before = out.length;
      pushVars(
        vars,
        active.stateVariableMeta[stateId],
        'state',
        Number(stateId),
        this.indexer.stateName(stateId),
        Math.min(80, stateBudget)
      );
      stateBudget -= out.length - before;
    }

    // A deterministic sample of other countries keeps unknown mod fields visible
    // without flooding the 1,200 item frame budget.
    let otherBudget = 200;
    const tags = Object.keys(active.countryVariables).filter((t) => t !== playerTag).sort();
    for (const tag of tags) {
      if (otherBudget <= 0) break;
      const vars = active.countryVariables[tag];
      if (!vars) continue;
      const before = out.length;
      pushVars(vars, active.countryVariableMeta[tag], 'country', tag, this.indexer.countryName(tag), Math.min(30, otherBudget));
      otherBudget -= out.length - before;
    }

    return out;
  }

  frame(request = {}) {
    const streamId = request.streamId || null;
    const after = request.after === undefined ? null : request.after;
    const page = this.store ? this.store.page(streamId, after) : {
      streamId: null, events: [], nextAfter: 0, oldestEventSeq: null, hasMore: false, gap: false,
    };
    const snapshot = this.saveWatcher ? this.saveWatcher.snapshotForFrame() : null;
    const frame = {
      schemaVersion: 1,
      game: 'hoi4',
      streamId: page.streamId,
      playsetId: this.playset ? this.playset.playsetId : null,
      mapId: null,
      gameVersion: (this.saveWatcher && this.saveWatcher.gameVersion()) || (this.playset && this.playset.gameVersion) || null,
      capabilities: this.capabilities(),
      sourceUpdatedAt: {
        gameLog: this.logWatcher ? this.logWatcher.lastReadAt : null,
        save: this.saveWatcher ? this.saveWatcher.sourceUpdatedAt() : null,
      },
      snapshot,
      telemetry: null,
      observations: this.buildObservations(),
      oldestEventSeq: page.oldestEventSeq,
      nextAfter: page.nextAfter,
      gap: page.gap,
      hasMore: page.hasMore,
      events: page.events,
    };
    const maxBytes = this.config.frameMaxBytes || 8 * 1024 * 1024;
    let json = JSON.stringify(frame);
    if (Buffer.byteLength(json, 'utf8') > maxBytes) {
      frame.observations = frame.observations.slice(0, Math.max(0, Math.floor(frame.observations.length / 2)));
      json = JSON.stringify(frame);
    }
    if (Buffer.byteLength(json, 'utf8') > maxBytes) {
      frame.observations = [];
      json = JSON.stringify(frame);
    }
    return json;
  }

  map() {
    return null;
  }
}

module.exports = { Bridge };

