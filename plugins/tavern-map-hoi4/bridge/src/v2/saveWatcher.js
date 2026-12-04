'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const { diagnostic, transaction } = require('./db');
const { hashId } = require('./ingest');
const { peekTextHeader, peekSharedTextHeader, TEXT_READER } = require('./textSave');
const { workerReply } = require('./workerReply');
const { python } = require('./tools');

function shortHash(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
}

class SaveWatcherV2 {
  constructor(config, playset, db, ingestor, eventStore, options = {}) {
    this.config = config;
    this.playset = playset;
    this.db = db;
    this.ingestor = ingestor;
    this.events = eventStore;
    this.log = options.log || (() => {});
    this.onActiveStream = options.onActiveStream || (() => {});
    // After each save that was imported (not skipped): (streamId, result).
    this.onImported = options.onImported || (() => {});
    this.writeGate = options.writeGate;
    this.onWritable = options.onWritable || (() => {});
    this.restoreActive = options.restoreActive;
    this.allowImport = options.allowImport || (() => true);
    this.campaigns = new Map();
    this.activeCampaign = null;
    this.activeSnapshot = null;
    this.worker = null;
    this.queue = [];
    this.seen = new Set();
    this.scanning = false;
    this.initial = true;
    this.initialDone = false;
    this.timer = null;
    this.started = false;
    this.lastScanAt = null;
    this.lastParseAt = null;
    this.lastError = null;
    this.parseCount = 0;
    this.importCount = 0;
    this.skippedCount = 0;
    // Imports read as the changes since the previous save (saveDiff.js).
    this.saveDiff = { imports: 0, fallbacks: 0, lastPlan: null, lastFallback: null, lastStats: null };
    this.pending = [];
    this.unsettled = new Set();
    this._activeId = null;
    this._activeMtime = 0;
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (this.restoreActive) {
      const active = this.db.prepare('SELECT stream_id, game_unique_id FROM streams WHERE active = 1').get();
      if (active?.game_unique_id) {
        const snapshot = this.latestSnapshot(active.stream_id);
        if (snapshot) {
          this._activeMtime = snapshot.source_mtime_ms || 0;
          this._activeId = active.game_unique_id;
          this.activateCampaign(active.game_unique_id, active.stream_id);
        }
      }
    }
    void this.scan(true);
    this.timer = setInterval(() => this.scan(false), this.config.scanIntervalMs || 2000);
    if (this.timer.unref) this.timer.unref();
  }

  // After stop() nothing more is parsed or written (the playset may be changing).
  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.queue = [];
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
  }

  async listSaveFiles() {
    const entries = await fs.promises.readdir(this.config.saveDir, { withFileTypes: true });
    const out = [];
    for (const ent of entries) {
      if (!ent.isFile() || !/\.hoi4$/i.test(ent.name)) continue;
      const file = path.join(this.config.saveDir, ent.name);
      try {
        const st = await fs.promises.stat(file);
        if (st.isFile()) out.push({ file, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // file disappeared
      }
    }
    out.sort((a, b) => a.mtimeMs - b.mtimeMs);
    return out;
  }

  async scan(initial = false) {
    if (this.scanning || this.stopped) return;
    this.scanning = true;
    this.lastScanAt = new Date().toISOString();
    try {
      const files = await this.listSaveFiles().catch(error => {
        if (!this.stopped) this.directoryReadable = false;
        this.directoryError = error.code || 'unreadable';
        this.unsettled.clear();
        return null;
      });
      if (this.stopped || !files) return;
      this.directoryReadable = true;
      this.directoryError = null;
      if (!this.allowImport()) return;
      const settle = this.config.saveSettleMs || 1500;
      const now = Date.now();
      for (const f of files) {
        const key = `${f.file}|${f.size}|${f.mtimeMs}`;
        if (this.seen.has(key)) continue;
        if (this.config.inputMode === 'shared' ? !this.unsettled.has(key) : !initial && now - f.mtimeMs < settle) continue;
        this.seen.add(key);
        this.queue.push({ ...f, key });
      }
      if (this.config.inputMode === 'shared') {
        this.unsettled = new Set(files.map(f => `${f.file}|${f.size}|${f.mtimeMs}`));
        if (this.initial && files.length && !this.queue.length) return;
      }
      this.processQueue();
    } finally {
      this.scanning = false;
    }
  }

  // A save belongs to the mod set it was made with. A text save names its mods in
  // its header; a binary save does not, so its campaign belongs to the mod set it
  // was first recorded under. Returns null when the save belongs to the active
  // playset, otherwise why it is left alone.
  otherModSet(mods, gameUniqueId) {
    const same = this.playset.sameModSet ? this.playset.sameModSet(mods) : null;
    if (same === true) return null;
    if (same === false) return { reason: 'save_made_with_another_mod_set', mods };
    if (!gameUniqueId || (this.config.inputMode === 'shared' && !this.playset.sharedDefinitions?.complete)) return null;
    const playsets = this.db.prepare('SELECT DISTINCT playset_id FROM streams WHERE game_unique_id = ? AND playset_id IS NOT NULL')
      .all(gameUniqueId).map((r) => r.playset_id);
    if (!playsets.length || playsets.includes(this.playset.playsetId)) return null;
    return { reason: 'campaign_recorded_under_another_mod_set', playsets };
  }

  skipOtherModSet(job, other) {
    this.skippedCount += 1;
    this.otherModSetCount = (this.otherModSetCount || 0) + 1;
    this.log(`save ${path.basename(job.file)} skipped: ${other.reason}${other.mods ? ` (${other.mods.join(', ')})` : ''}`);
    diagnostic(this.db, 'save', other.reason, `${path.basename(job.file)} does not belong to the active playset`, { file: job.file, playsetId: this.playset.playsetId, ...other });
  }

  // Before parsing (a text save takes tens of seconds): leave out saves of another
  // mod set and files already imported under this playset. Returns true when the
  // file still has to be parsed.
  needsParse(job) {
    // 共享上的大文件由解析线程读取，服务端主线程无需再读整份算摘要。
    if (this.config.inputMode === 'shared') return true;
    let head = null;
    try {
      head = peekTextHeader(job.file);
    } catch {
      head = null;
    }
    if (head) {
      const other = this.otherModSet(head.mods, head.gameUniqueId);
      if (other) {
        this.skipOtherModSet(job, other);
        return false;
      }
    }
    let known = null;
    try {
      const sha = crypto.createHash('sha256').update(fs.readFileSync(job.file)).digest('hex');
      known = this.db.prepare(`SELECT s.game_unique_id FROM imports i JOIN streams s ON s.stream_id = i.stream_id
        WHERE i.source_sha256 = ? AND i.status = 'complete' AND s.playset_id = ? LIMIT 1`).get(sha, this.playset.playsetId);
    } catch {
      known = null;
    }
    if (!known) return true;
    this.skippedCount += 1;
    if (known.game_unique_id && job.mtimeMs >= (this._activeMtime || 0)) {
      this._activeMtime = job.mtimeMs;
      this._activeId = known.game_unique_id;
    }
    return false;
  }

  processQueue() {
    if (this.worker || this.stopped) return;
    let job = this.queue.shift();
    while (job && !this.needsParse(job)) job = this.queue.shift();
    if (!job) {
      if (this.initial && this.queue.length === 0) this.finishInitial();
      else if (!this.initial && this._activeId && this.activeCampaign !== this._activeId) this.activateCampaign(this._activeId);
      return;
    }
    this.worker = new Worker(path.join(__dirname, 'saveWorker.js'), {
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'HOI4_BRIDGE_TOKEN')),
    });
    const worker = this.worker;
    const content = { contentDir: this.config.contentDir, dataDir: this.config.dataDir };
    const viewer = this.config.saveViewerDir ? {
      directory: this.config.saveViewerDir, python: python(this.config),
      timeout: this.config.saveViewerTimeoutMs, maxBytes: this.config.artifactMaxSingleBytes,
    } : undefined;
    const expected = this.config.inputMode === 'shared' ? { size: job.size, mtimeMs: job.mtimeMs } : undefined;
    const plan = expected && !job.full && this.config.saveDiff !== false
      ? peekSharedTextHeader(job.file).then(head => this.stopped ? null : this.diffPlan(job, head))
      : Promise.resolve(this.diffPlan(job));
    plan.then(diff => this.stopped ? null : workerReply(worker, { file: job.file, diff, content, retainForWrite: true, expected, viewer }))
      .then(async (payload) => {
        if (this.stopped) return;
        if (!payload.ok) throw new Error(payload.error);
        this.parseCount += 1;
        this.lastParseAt = new Date().toISOString();
        this.lastError = null;
        await this.handleItem(payload, job, worker);
      })
      .catch((error) => {
        if (this.stopped) return;
        this.lastError = error.message;
        this.log('存档导入失败 ' + path.basename(job.file) + ' ' + this.lastError);
        // 下次扫描可重试尚未提交的存档。已提交过的仍按原指纹跳过。
        this.seen.delete(job.key);
        diagnostic(this.db, 'save', 'import_failed', this.lastError, { file: job.file });
      })
      .finally(() => {
        worker.terminate();
        if (this.worker === worker) this.worker = null;
        if (!this.stopped) this.processQueue();
      });
  }

  // How the worker can read this save as the changes since its stream's baseline
  // save (saveDiff.js), or null to parse it whole: no text save, no baseline, a
  // branch (the date went back), or the profile turned it off (saveDiff: false).
  diffPlan(job, head) {
    if (job.full || this.config.saveDiff === false) return null;
    if (head === undefined) {
      try {
        head = peekTextHeader(job.file);
      } catch {
        head = null;
      }
    }
    if (!head || !head.gameUniqueId) return null;
    const campaign = this.campaigns.get(head.gameUniqueId) || this.loadCampaign(head.gameUniqueId);
    const latest = this.latestSnapshot(campaign.streamId);
    if (!latest) return null;
    if (head.date && latest.game_time && head.date.gameTime < latest.game_time) return null;
    const b = this.ingestor.baseline(campaign.streamId, TEXT_READER);
    this.saveDiff.lastPlan = b.reason || 'diff';
    if (b.reason) return null;
    return {
      streamId: campaign.streamId,
      baselineRevision: b.revision,
      baselineFile: b.file,
      provinceToState: [...(this.ingestor.provinceToState || new Map())],
      observedAt: new Date().toISOString(),
    };
  }

  // A diff that does not fit the stored values (or another stream) is not applied:
  // the save is parsed again and imported whole.
  requeueFull(job, reason, detail = null) {
    this.saveDiff.fallbacks += 1;
    this.saveDiff.lastFallback = reason;
    this.log(`save ${job ? path.basename(job.file) : '?'}: diff not applied (${reason}), importing it whole`);
    diagnostic(this.db, 'save', 'save_diff_fallback', reason, { file: job ? job.file : null, detail });
    if (job) this.queue.unshift({ ...job, full: true });
  }

  async handleItem(item, job, worker) {
    // A binary save names no mods; its campaign decides (see otherModSet).
    const other = this.otherModSet(item.save.mods, item.save.gameUniqueId);
    if (other) {
      this.skipOtherModSet({ file: item.sourceFile }, other);
      return;
    }
    await this.ingestItem(item, job, worker);
    if (this.stopped) return;
    const id = item.save.gameUniqueId;
    if (item.sourceMtimeMs >= (this._activeMtime || 0)) {
      this._activeMtime = item.sourceMtimeMs;
      this._activeId = id;
    }
    if (!this.initial && this._activeId) this.activateCampaign(this._activeId);
  }

  finishInitial() {
    this.initial = false;
    this.initialDone = true;
    if (this._activeId) this.activateCampaign(this._activeId);
  }

  async ingestItem(item, job, worker) {
    const save = item.save;
    const gameUniqueId = save.gameUniqueId;
    let campaign = this.campaigns.get(gameUniqueId);
    if (!campaign) {
      campaign = this.loadCampaign(gameUniqueId);
      this.campaigns.set(gameUniqueId, campaign);
    }
    const base = this.baseStreamId(gameUniqueId);
    const latest = this.latestSnapshot(campaign.streamId);
    const sha = item.sourceSha256;
    const imported = this.db
      .prepare("SELECT revision FROM imports WHERE stream_id = ? AND source_sha256 = ? AND status = 'complete'")
      .get(campaign.streamId, sha);
    if (imported) {
      this.skippedCount += 1;
      if (item.sourceMtimeMs >= campaign.latestMtimeMs) campaign.latestMtimeMs = item.sourceMtimeMs;
      return;
    }
    if (latest && latest.source_sha256 === sha) {
      this.skippedCount += 1;
      return;
    }
    const date = save.date ? save.date.gameTime : null;
    let streamId = campaign.streamId;
    if (latest && date && latest.game_time && date < latest.game_time) {
      campaign.branchCount += 1;
      streamId = `${base}-b${campaign.branchCount}`;
      this.events.ensureStream(streamId, { baseStreamId: base, gameUniqueId, playsetId: this.playset.playsetId, language: this.config.language });
      campaign.streamId = streamId;
      this.log(`branch reset ${gameUniqueId} -> ${streamId}`);
    }
    this.events.ensureStream(streamId, { baseStreamId: base, gameUniqueId, playsetId: this.playset.playsetId, language: this.config.language });
    this.ingestor.provinceToState = this.ingestor.provinceToState || new Map();
    const meta = {
      sourceFile: item.sourceFile,
      sourceSha256: sha,
      sourceSize: item.sourceSize,
      sourceMtimeMs: item.sourceMtimeMs,
      observedAt: new Date().toISOString(),
      archive: item.archive || null,
    };
    const isDiff = item.mode === 'diff';
    if (isDiff && item.diff.streamId !== streamId) {
      this.requeueFull(job, 'stream_changed', { planned: item.diff.streamId, streamId });
      return;
    }
    if (item.diffError) {
      this.saveDiff.fallbacks += 1;
      this.saveDiff.lastFallback = item.diffError;
      diagnostic(this.db, 'save', 'save_diff_failed', item.diffError, { file: item.sourceFile });
    }
    const { token, ...config } = this.config;
    let response;
    try {
      response = await this.writeGate.exclusive(() => workerReply(worker, {
        write: true, config, playset: { playsetId: this.playset.playsetId }, streamId, meta,
        provinceToState: [...this.ingestor.provinceToState],
      }));
    } finally {
      if (!this.stopped) this.onWritable();
    }
    if (!response.ok) {
      if (response.code === 'save_diff_mismatch' && isDiff) {
        this.requeueFull(job, response.reason, response.detail);
        return;
      }
      throw new Error(response.error);
    }
    if (this.stopped) return;
    const { result, logs } = response;
    for (const line of logs) this.log(line);
    if (isDiff) {
      this.saveDiff.imports += 1;
      this.saveDiff.lastStats = item.diff.stats;
    }
    if (!result.skipped) {
      this.importCount += 1;
      this.log(`save ${path.basename(item.sourceFile)} -> ${streamId} rev ${result.revision} (${result.mode}: ${result.readings} readings read, ${result.stored} new values, ${result.changes} save pairs)`);
      this.onImported(streamId, result);
    } else {
      this.skippedCount += 1;
    }
    if (item.sourceMtimeMs >= campaign.latestMtimeMs) {
      campaign.latestMtimeMs = item.sourceMtimeMs;
      this.campaigns.set(gameUniqueId, campaign);
    }
    campaign.gameUniqueId = gameUniqueId;
  }

  latestSnapshot(streamId) {
    return this.db
      .prepare('SELECT * FROM snapshots WHERE stream_id = ? ORDER BY revision DESC LIMIT 1')
      .get(streamId);
  }

  loadCampaign(gameUniqueId) {
    const base = this.baseStreamId(gameUniqueId);
    const row = this.db
      .prepare('SELECT * FROM streams WHERE base_stream_id = ? ORDER BY last_active_at DESC LIMIT 1')
      .get(base);
    return {
      gameUniqueId,
      baseStreamId: base,
      streamId: row ? row.stream_id : base,
      branchCount: row && /-b(\d+)$/.test(row.stream_id) ? Number(/-b(\d+)$/.exec(row.stream_id)[1]) : 0,
      latestMtimeMs: 0,
    };
  }

  baseStreamId(gameUniqueId) {
    return `hoi4-${shortHash(`${gameUniqueId}\0${this.playset.playsetId}`)}`;
  }

  activateCampaign(gameUniqueId, streamId = null) {
    const campaign = this.campaigns.get(gameUniqueId) || this.loadCampaign(gameUniqueId);
    if (streamId) campaign.streamId = streamId;
    this.campaigns.set(gameUniqueId, campaign);
    this.activeCampaign = gameUniqueId;
    const activeStream = streamId || campaign.streamId;
    this.events.setActive(activeStream);
    const latest = this.latestSnapshot(activeStream);
    this.activeSnapshot = latest || null;
    this.onActiveStream({
      streamId: activeStream,
      gameUniqueId,
      initial: this.initialDone,
      reset: false,
      initialScanDone: this.initialDone,
    });
    this.log(`active campaign ${gameUniqueId} stream ${activeStream} rev ${latest ? latest.revision : 0}`);
  }

  status() {
    const streamId = this.activeCampaign ? (this.campaigns.get(this.activeCampaign) || {}).streamId : null;
    const latest = streamId ? this.latestSnapshot(streamId) : null;
    return {
      status: latest ? 'available' : this.lastError ? 'partial' : 'unavailable',
      activeCampaign: this.activeCampaign,
      streamId,
      revision: latest ? Number(latest.revision) : null,
      gameTime: latest ? latest.game_time : null,
      observedAt: latest ? latest.observed_at : null,
      lastScanAt: this.lastScanAt,
      lastParseAt: this.lastParseAt,
      lastError: this.lastError || this.directoryError || null,
      directoryReadable: this.directoryReadable ?? null,
      parseCount: this.parseCount,
      importCount: this.importCount,
      skippedCount: this.skippedCount,
      otherModSetCount: this.otherModSetCount || 0,
      saveDiff: { ...this.saveDiff },
      queue: this.queue.length,
      pending: this.pending.length,
      initialScanDone: this.initialDone,
    };
  }
}

function lastStreamFor(watcher, gameUniqueId) {
  const c = watcher.campaigns.get(gameUniqueId);
  return c ? c.streamId : null;
}

module.exports = { SaveWatcherV2 };

