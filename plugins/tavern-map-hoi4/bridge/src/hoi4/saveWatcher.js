'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');

function shortHash(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 10);
}

class SaveWatcher {
  constructor(config, playset, indexer, store, options = {}) {
    this.config = config;
    this.playset = playset;
    this.indexer = indexer;
    this.store = store;
    this.log = options.log || (() => {});
    this.onActiveStream = options.onActiveStream || (() => {});
    this.onUpdate = options.onUpdate || (() => {});
    this.campaigns = new Map();
    this.activeCampaign = null;
    this.activeSnapshot = null;
    this.activeRevision = 0;
    this.parsed = new Set();
    this.queued = new Set();
    this.queue = [];
    this.worker = null;
    this.lastScan = new Map();
    this.initialScanDone = false;
    this.initialNotified = false;
    this.pendingByStream = new Map();
    this.lastParseAt = null;
    this.lastError = null;
    this.parseCount = 0;
    this.timer = null;
    this.started = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.scan(true);
    this.timer = setInterval(() => this.scan(false), this.config.scanIntervalMs || 2000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
  }

  listSaveFiles() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.config.saveDir, { withFileTypes: true });
    } catch (e) {
      this.lastError = `save dir unreadable: ${e.message}`;
      return [];
    }
    const out = [];
    for (const ent of entries) {
      if (!ent.isFile() || !/\.hoi4$/i.test(ent.name)) continue;
      const file = path.join(this.config.saveDir, ent.name);
      try {
        const st = fs.statSync(file);
        out.push({ file, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // file disappeared
      }
    }
    out.sort((a, b) => a.mtimeMs - b.mtimeMs);
    return out;
  }

  scan(initial) {
    const files = this.listSaveFiles();
    const now = Date.now();
    const settle = this.config.saveSettleMs || 1500;
    for (const f of files) {
      const key = `${f.file}|${f.size}|${f.mtimeMs}`;
      if (this.parsed.has(key) || this.queued.has(key)) continue;
      const prev = this.lastScan.get(f.file);
      this.lastScan.set(f.file, f);
      const stable = prev && prev.size === f.size && prev.mtimeMs === f.mtimeMs;
      if (initial || stable || now - f.mtimeMs > settle) {
        this.queued.add(key);
        this.queue.push({ ...f, key });
      }
    }
    this.processQueue();
    this.maybeFinishInitial();
  }

  maybeFinishInitial() {
    if (this.initialScanDone) return;
    if (this.queue.length > 0 || this.worker) return;
    this.initialScanDone = true;
    if (!this.initialNotified && this.activeCampaign) {
      const active = this.campaigns.get(this.activeCampaign);
      this.initialNotified = true;
      this.onActiveStream({
        streamId: active.streamId,
        gameUniqueId: active.gameUniqueId,
        initial: true,
        reset: false,
        initialScanDone: true,
      });
    }
    this.onUpdate();
  }

  processQueue() {
    if (this.worker || this.queue.length === 0) return;
    const job = this.queue.shift();
    this.queued.delete(job.key);
    this.worker = new Worker(path.join(__dirname, 'saveWorker.js'));
    const worker = this.worker;
    const done = (payload) => {
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      if (this.worker === worker) this.worker = null;
      if (payload && payload.ok) {
        this.parsed.add(job.key);
        this.handleParsed(payload.save, job);
      } else {
        this.lastError = payload ? payload.error : 'worker failed';
        this.log(`save parse failed: ${path.basename(job.file)}: ${this.lastError}`);
        this.onUpdate();
      }
      this.processQueue();
      this.maybeFinishInitial();
    };
    worker.on('message', done);
    worker.on('error', (err) => {
      this.lastError = err && err.message ? err.message : String(err);
      this.log(`save worker error: ${this.lastError}`);
      done(null);
    });
    worker.on('exit', (code) => {
      if (this.worker === worker && code !== 0) {
        this.lastError = `worker exited ${code}`;
        done(null);
      }
    });
    worker.postMessage({ file: job.file, id: job.key });
  }

  handleParsed(save, job) {
    this.parseCount += 1;
    this.lastParseAt = new Date().toISOString();
    this.lastError = null;
    const observedAt = this.lastParseAt;
    const snap = {
      gameUniqueId: save.gameUniqueId,
      playerTag: save.playerTag,
      date: save.date,
      version: save.version,
      saveVersion: save.saveVersion,
      mods: save.mods,
      f32Width: save.f32Width,
      states: save.states,
      stateVariables: save.stateVariables,
      stateVariableMeta: save.stateVariableMeta,
      provinces: save.provinces,
      countryVariables: save.countryVariables,
      countryVariableMeta: save.countryVariableMeta,
      file: job.file,
      fileMtimeMs: job.mtimeMs,
      observedAt,
    };
    const campaign = this.campaigns.get(snap.gameUniqueId);
    if (!campaign) {
      const c = {
        gameUniqueId: snap.gameUniqueId,
        latest: snap,
        latestMtimeMs: job.mtimeMs,
        revision: 1,
        branchCount: 0,
        baseStreamId: this.baseStreamId(snap.gameUniqueId),
        streamId: null,
      };
      c.streamId = c.baseStreamId;
      this.campaigns.set(snap.gameUniqueId, c);
      if (this.shouldActivate(c, job.mtimeMs)) this.activate(c, snap, false, false);
      this.onUpdate();
      return;
    }

    const latestDate = campaign.latest.date ? campaign.latest.date.sortKey : -Infinity;
    const snapDate = snap.date ? snap.date.sortKey : -Infinity;
    const isNewerFile = job.mtimeMs > campaign.latestMtimeMs + 1000;
    if (snapDate > latestDate) {
      const events = this.diffSnapshots(campaign.latest, snap, campaign);
      campaign.latest = snap;
      campaign.latestMtimeMs = Math.max(campaign.latestMtimeMs, job.mtimeMs);
      campaign.revision += 1;
      if (this.shouldActivate(campaign, job.mtimeMs)) {
        this.activeCampaign = campaign.gameUniqueId;
        this.setActiveSnapshot(campaign, snap);
        this.emitEvents(events);
      } else if (this.activeCampaign === campaign.gameUniqueId) {
        this.setActiveSnapshot(campaign, snap);
        this.emitEvents(events);
      }
      this.onUpdate();
      return;
    }

    if (snapDate === latestDate) {
      // Same save point (e.g., autosave rotated). No diff.
      if (isNewerFile) campaign.latestMtimeMs = job.mtimeMs;
      if (this.shouldActivate(campaign, job.mtimeMs)) {
        this.activeCampaign = campaign.gameUniqueId;
        this.setActiveSnapshot(campaign, snap);
      }
      this.onUpdate();
      return;
    }

    // A newer file with an older game date means the player loaded an earlier
    // save. Start a new branch stream and use it as the new baseline.
    if (isNewerFile) {
      campaign.branchCount += 1;
      campaign.latest = snap;
      campaign.latestMtimeMs = job.mtimeMs;
      campaign.revision += 1;
      const base = this.baseStreamId(campaign.gameUniqueId);
      campaign.baseStreamId = base;
      campaign.streamId = `${base}-b${campaign.branchCount}`;
      this.activeCampaign = campaign.gameUniqueId;
      this.store.resetStream(campaign.streamId, {
        gameUniqueId: campaign.gameUniqueId,
        baseStreamId: base,
      });
      this.setActiveSnapshot(campaign, snap);
      this.onActiveStream({ streamId: campaign.streamId, gameUniqueId: campaign.gameUniqueId, initial: false, reset: true });
      this.log(`branch reset detected for ${campaign.gameUniqueId}; new stream ${campaign.streamId}`);
      this.onUpdate();
      return;
    }

    // A late-arriving older save. It must not rewrite the current branch.
    this.onUpdate();
  }

  shouldActivate(campaign, mtimeMs) {
    if (!this.activeCampaign) return true;
    const active = this.campaigns.get(this.activeCampaign);
    if (!active) return true;
    return mtimeMs >= active.latestMtimeMs || campaign.gameUniqueId === this.activeCampaign;
  }

  baseStreamId(gameUniqueId) {
    return `hoi4-${shortHash(`${gameUniqueId}\0${this.playset.playsetId}`)}`;
  }

  activate(campaign, snap, reset, initial) {
    this.activeCampaign = campaign.gameUniqueId;
    const base = this.baseStreamId(campaign.gameUniqueId);
    campaign.baseStreamId = base;
    if (!campaign.streamId) campaign.streamId = base;
    if (reset) {
      campaign.branchCount += 1;
      campaign.streamId = `${base}-b${campaign.branchCount}`;
      this.store.resetStream(campaign.streamId, { gameUniqueId: campaign.gameUniqueId, baseStreamId: base });
    } else {
      const sameGame = Boolean(this.store.gameUniqueId) && this.store.gameUniqueId === campaign.gameUniqueId;
      const sameBase = Boolean(this.store.baseStreamId) && this.store.baseStreamId === base;
      if (sameGame && !sameBase) {
        // The persisted state belongs to this campaign but a different
        // playset/version. Start a fresh stream for this configuration.
        this.store.resetStream(campaign.streamId, { gameUniqueId: campaign.gameUniqueId, baseStreamId: base });
      } else {
        // Reuse a persisted stream for the same campaign/base, or activate a
        // stream for a different campaign without discarding the other one.
        this.store.setActive(campaign.streamId, { gameUniqueId: campaign.gameUniqueId, baseStreamId: base });
      }
    }
    this.setActiveSnapshot(campaign, snap);
    this.onActiveStream({
      streamId: campaign.streamId,
      gameUniqueId: campaign.gameUniqueId,
      initial: false,
      initialScanDone: this.initialScanDone,
      reset: Boolean(reset),
    });
    if (this.initialScanDone && !this.initialNotified) {
      this.initialNotified = true;
      this.onActiveStream({
        streamId: campaign.streamId,
        gameUniqueId: campaign.gameUniqueId,
        initial: true,
        reset: false,
        initialScanDone: true,
      });
    }
  }

  setActiveSnapshot(campaign, snap) {
    this.activeSnapshot = {
      ...snap,
      revision: campaign.revision,
      observedAt: snap.observedAt || new Date().toISOString(),
    };
  }

  emitEvents(events) {
    if (!events || events.length === 0) return;
    const streamId = this.activeCampaign ? this.campaigns.get(this.activeCampaign).streamId : null;
    if (!streamId) return;
    if (!this.initialScanDone) {
      const list = this.pendingByStream.get(streamId) || [];
      list.push(...events);
      this.pendingByStream.set(streamId, list);
      return;
    }
    for (const event of events) this.store.add(streamId, event);
  }

  flushPending() {
    for (const [streamId, events] of this.pendingByStream) {
      if (streamId !== this.store.activeStreamId) continue;
      for (const event of events) this.store.add(streamId, event);
    }
    this.pendingByStream.clear();
  }

  effectiveController(save, provinceId) {
    const p = save.provinces[provinceId];
    const stateId = this.indexer.stateForProvince(provinceId);
    const st = stateId ? save.states[stateId] : null;
    const controller = (p && p.controller) || (st && st.controller) || (st && st.owner) || null;
    return {
      controller,
      stateId: stateId || null,
      stateOwner: st ? st.owner : null,
      stateController: st ? st.controller : null,
      provinceController: p ? p.controller : null,
    };
  }

  diffSnapshots(prev, curr) {
    const events = [];
    const observedAt = new Date().toISOString();
    const titleCountry = (tag) => (tag ? this.indexer.countryName(tag) : '未知');
    const gameTime = curr.date ? curr.date.gameTime : null;
    const previousGameTime = prev.date ? prev.date.gameTime : null;

    // State owner changes.
    for (const [idStr, ca] of Object.entries(curr.states)) {
      const id = Number(idStr);
      const pa = prev.states[id];
      if (!pa) continue;
      if (pa.owner && ca.owner && pa.owner !== ca.owner) {
        events.push({
          kind: 'state_owner_change',
          source: 'save_diff',
          gameTime,
          previousGameTime,
          observedAt,
          title: `州 ${this.indexer.stateName(id)} (${id}) 所有者由 ${titleCountry(pa.owner)} 变为 ${titleCountry(ca.owner)}`,
          stateIds: [id],
          provinceIds: [],
          countryTags: [pa.owner, ca.owner],
          beforeTag: pa.owner,
          afterTag: ca.owner,
        });
      }
    }

    // State-level controller changes (explicit controller field), using the
    // effective controller when the field is absent.
    const stateChanges = new Map();
    for (const [idStr, ca] of Object.entries(curr.states)) {
      const id = Number(idStr);
      const pa = prev.states[id];
      if (!pa) continue;
      const beforeExplicit = pa.controller || null;
      const afterExplicit = ca.controller || null;
      if (beforeExplicit === afterExplicit) continue;
      const before = beforeExplicit || pa.owner || null;
      const after = afterExplicit || ca.owner || null;
      if (!before || !after || before === after) continue;
      const event = {
        kind: 'state_controller_change',
        source: 'save_diff',
        gameTime,
        previousGameTime,
        observedAt,
        title: `州 ${this.indexer.stateName(id)} (${id}) 控制者由 ${titleCountry(before)} 变为 ${titleCountry(after)}`,
        description:
          `存档差分：${previousGameTime || '未知'} → ${gameTime || '未知'}；` +
          `州控制者字段 ${beforeExplicit || '无'} → ${afterExplicit || '无'}；有效控制者按州控制者 → 所有者。`,
        stateIds: [id],
        provinceIds: [],
        countryTags: [before, after],
        beforeTag: before,
        afterTag: after,
      };
      stateChanges.set(id, event);
      events.push(event);
    }

    // Province-level control overrides. Group by state and effective change.
    const groups = new Map();
    const provinceIds = new Set([
      ...Object.keys(prev.provinces).map(Number),
      ...Object.keys(curr.provinces).map(Number),
    ]);
    for (const pid of provinceIds) {
      const before = this.effectiveController(prev, pid);
      const after = this.effectiveController(curr, pid);
      if (!before.controller || !after.controller) continue;
      if (before.controller === after.controller) continue;
      const stateId = before.stateId || after.stateId;
      if (!stateId) continue;
      const key = `${stateId}|${before.controller}|${after.controller}`;
      let g = groups.get(key);
      if (!g) {
        g = {
          stateId,
          beforeTag: before.controller,
          afterTag: after.controller,
          provinceIds: [],
        };
        groups.set(key, g);
      }
      g.provinceIds.push(pid);
    }
    for (const g of groups.values()) {
      if (stateChanges.has(g.stateId)) {
        const ev = stateChanges.get(g.stateId);
        ev.provinceIds = [...new Set([...ev.provinceIds, ...g.provinceIds])].sort((a, b) => a - b);
        continue;
      }
      const provList = g.provinceIds.sort((a, b) => a - b);
      const sample = provList.slice(0, 12).join(', ');
      events.push({
        kind: 'province_controller_change',
        source: 'save_diff',
        gameTime,
        previousGameTime,
        observedAt,
        title: `州 ${this.indexer.stateName(g.stateId)} (${g.stateId}) 部分省份控制者由 ${titleCountry(g.beforeTag)} 变为 ${titleCountry(g.afterTag)}`,
        description:
          `存档差分：${previousGameTime || '未知'} → ${gameTime || '未知'}；` +
          `有效控制者 = 省份覆盖 → 州控制者 → 所有者。省份：${sample}${provList.length > 12 ? ' …' : ''}`,
        stateIds: [g.stateId],
        provinceIds: provList,
        countryTags: [g.beforeTag, g.afterTag],
        beforeTag: g.beforeTag,
        afterTag: g.afterTag,
      });
    }

    events.sort((a, b) => {
      const as = a.stateIds.length ? a.stateIds[0] : 0;
      const bs = b.stateIds.length ? b.stateIds[0] : 0;
      return as - bs;
    });
    return events.slice(0, 300);
  }

  snapshotForFrame() {
    if (!this.activeSnapshot) return null;
    const s = this.activeSnapshot;
    const states = [];
    for (const [idStr, st] of Object.entries(s.states)) {
      const id = Number(idStr);
      states.push({
        id,
        name: this.indexer.stateName(id),
        ownerTag: st.owner || null,
        controllerTag: st.controller || null,
      });
    }
    states.sort((a, b) => a.id - b.id);
    return {
      revision: s.revision,
      gameTime: s.date ? s.date.gameTime : null,
      observedAt: s.observedAt,
      playerTag: s.playerTag || null,
      states,
    };
  }

  gameVersion() {
    return this.activeSnapshot ? this.activeSnapshot.version : null;
  }

  mods() {
    return this.activeSnapshot ? this.activeSnapshot.mods : [];
  }

  sourceUpdatedAt() {
    return this.lastParseAt;
  }

  capability() {
    if (this.activeSnapshot) return this.lastError ? 'partial' : 'available';
    return this.lastError ? 'partial' : 'unavailable';
  }
}

module.exports = { SaveWatcher, shortHash };

