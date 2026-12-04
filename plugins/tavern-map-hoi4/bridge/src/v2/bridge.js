'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Playset } = require('../hoi4/playset');
const { openDb, getMeta, transaction, diagnostic } = require('./db');
const { ContentStore } = require('./contentStore');
const { DatabaseWriteGate } = require('./databaseWriteGate');
const { ChangeReader } = require('./changeReader');
const { LocIndex } = require('./loc');
const { DefinitionIndex } = require('./definitions');
const { EventStoreV2 } = require('./eventStore');
const { SnapshotIngestor } = require('./ingest');
const { History } = require('./history');
const { SaveWatcherV2 } = require('./saveWatcher');
const { LogWatcherV2 } = require('./logWatcher');
const { buildProvinceToState } = require('./geo');
const { SemanticIndex } = require('./semantics');
const { Worker } = require('node:worker_threads');
const { fillText, textTokens, compareFilledText } = require('./guiText');
const { DefinitionEvidence } = require('./definitionEvidence');
const { AuthorObservationQueue } = require('./authorObservation');
const { saveSection, sectionFilter } = require('./saveSections');
const { EnginePanels, LABELS: ENGINE_LABELS } = require('./enginePanels');
const { MapDataset } = require('./mapDataset');
const { MapBuilder } = require('./mapBuilder');
const { MapLocator } = require('./mapLocator');
const { TelemetryMod } = require('./telemetryMod');
const { formatOnlyDifference, snapshotReader, readerBoundary } = require('./valueCompare');
const { TelemetryStore } = require('./telemetry');
const { asOf, changedRecords } = require('./readingStore');
const { fieldKind } = require('./readingRows');
const { parseGameTime, formatGameTime, floorGameTime, addGameInterval, lastSnapshotAtOrBefore } = require('./gameTime');

const { Settings, CheckpointManager } = require('./control');

function hashFilter(obj) {
  return crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

// A requested field is an exact field id, or a field kind as the catalogue lists it
// (`@*` in place of each record's own id, readingRows.fieldKind), which stands for
// every field of that kind.
function isFieldKind(fieldId) {
  const id = String(fieldId);
  return id.includes('@*') && fieldKind(id) === id;
}

// SQL condition for one requested field. Every field of a kind starts with the
// kind's text up to its first `@`, so a range on field_id narrows it first.
function fieldCondition(fieldId) {
  const id = String(fieldId);
  if (!isFieldKind(id)) return { sql: 'field_id = ?', args: [id] };
  const at = id.indexOf('@');
  return { sql: '(field_id >= ? AND field_id < ? AND field_kind(field_id) = ?)', args: [id.slice(0, at + 1), `${id.slice(0, at)}A`, id] };
}

class BridgeV2 {
  constructor(config, options = {}) {
    this.config = config;
    this.log = options.log || (() => {});
    this.playset = null;
    this.db = null;
    this.content = null;
    this.loc = null;
    this.definitions = null;
    this.semantic = null;
    this.mapDataset = null;
    this.mapLocator = new MapLocator(config, this.log);
    this.eventStore = null;

    this.ingestor = null;
    this.saveWatcher = null;
    this.logWatcher = null;
    this.history = null;
    this.settings = null;
    this.checkpointManager = null;
    this.ready = false;
    this.started = false;
    this.startedAt = null;
    this.buildStage = 'idle';
    this.startError = null;
    this._changesCache = new Map();
    this._savePanelCounts = null;
    this._savePanelJobs = new Map();
    this.warmJobs = new Map();
    this.warming = new Set();

  }

  async start() {
    if (this.started) return;
    this.started = true;
    this.startedAt = new Date().toISOString();
    try {
      this.buildStage = 'playset';
      const shared = this.config.inputMode === 'shared';
      this.sharedOfflineStart = shared && !await fs.promises.access(this.config.saveDir, fs.constants.R_OK)
        .then(() => true, () => false);
      const playset = new Playset(this.config);
      if (!this.sharedOfflineStart) playset.load();
      this.buildStage = 'database';
      this.db = openDb(this.config);
      this.writeGate = new DatabaseWriteGate(this.db);
      this.changeReader = new ChangeReader(this.config);
      this.content = new ContentStore(this.config, this.db, { log: this.log });
      this.enginePanels = new EnginePanels(this.config, this.content);
      this.definitionEvidence = new DefinitionEvidence(this.config, this.content, (fn) => this.writeGate.whenIdle(fn));
      this.history = new History(this.config, this.db, this.content, {
        log: this.log,
        provinceToState: () => (this.ingestor && this.ingestor.provinceToState) || new Map(),
        write: (fn) => this.writeGate.whenIdle(fn),
      });
      this.eventStore = new EventStoreV2(this.db, { log: this.log });
      this.settings = new Settings(this.db, this.config);
      this.checkpointManager = new CheckpointManager(this.config, this.db, { log: this.log });
      this.telemetryMod = new TelemetryMod(this.config, {
        log: this.log,
        onGenerated: () => this.telemetry && this.telemetry.loadTemplates(true),
        focusTarget: () => this.focusTarget(),
      });
      this.telemetry = new TelemetryStore(this.config, this.db, this.eventStore, {
        log: this.log,
        onPauseState: (state, previous, latest) => this.handlePauseState(state, previous, latest),
        templateDirFor: (generation) => this.telemetryMod.templateDir(generation),
        writeGate: this.writeGate,
        onPublished: ({ streamId, revision }) => this.scheduleWarm(streamId, revision, 'telemetry'),
      });
      this.mapBuilder = new MapBuilder(this.config, { log: this.log,
        onBuilt: () => this.writeGate.whenIdle(() => this.loadMapDataset()).catch((error) => this.log('发布地图失败 ' + error.message)),
      });
      if (this.sharedOfflineStart) {
        const active = this.db.prepare('SELECT playset_id FROM streams WHERE active = 1').get();
        playset.playsetId = active?.playset_id || null;
      }
      this.loadPlayset(playset, shared);
      this.ready = true;
      this.log('v2 bridge ready');
      this.startPlaysetWatch();
    } catch (e) {
      this.startError = e && e.stack ? e.stack : String(e);
      this.buildStage = 'failed';
      if (this.mapBuilder) { this.pendingPlayset = { reason: 'startup_retry' }; this.startPlaysetWatch(); }
      this.log(`v2 bridge start failed: ${this.startError}`);
      throw e;
    }
  }

  // Everything that depends on the game version and the enabled mods. Run at start
  // and again whenever the playset changes while the bridge runs.
  loadPlayset(playset, restoreActive = false) {
    this.authorObservations?.stop();
    this.authorObservations = this.sharedOfflineStart ? null : new AuthorObservationQueue(this.config, this.db, playset);
    this.playset = playset;
    this.log(`playset ${playset.playsetId} (${playset.enabledMods.length} mods)`);
    this.telemetry.setPlayset(playset.playsetId);
    this.semantic = null;
    this.mapDataset = null;
    this.mapLocator.reset();
    this.indexBuild = { status: 'building', errors: {} };
    const build = (name, fn) => {
      try {
        return fn();
      } catch (error) {
        this.indexBuild.errors[name] = error.message;
        diagnostic(this.db, 'playset', name + '_failed', error.message);
        this.log(name + ' 构建失败 ' + error.message);
        return null;
      }
    };
    if (!this.sharedOfflineStart) build('telemetry_templates', () => this.telemetryMod.observe(playset));
    this.loc = new LocIndex(playset, this.config, this.db, this.content, { log: this.log });
    if (!this.sharedOfflineStart) build('localisation', () => this.loc.build());
    this.definitions = new DefinitionIndex(playset, this.config, this.db, this.content, this.loc, { log: this.log });
    if (!this.sharedOfflineStart) build('definitions', () => this.definitions.build());
    const provinceToState = (!this.sharedOfflineStart && build('province_map', () => buildProvinceToState(playset))) || new Map();
    this.buildStage = 'ingestor';
    this.ingestor = new SnapshotIngestor(this.config, playset, this.loc, this.db, this.content, this.eventStore, { log: this.log });
    this.ingestor.provinceToState = provinceToState;
    this.ingestor.loc = this.loc;
    this.buildStage = 'save-watcher';
    this.saveWatcher = new SaveWatcherV2(this.config, playset, this.db, this.ingestor, this.eventStore, {
      log: this.log,
      onActiveStream: (info) => this.handleActiveStream(info),
      writeGate: this.writeGate,
      restoreActive,
      allowImport: () => !this.sharedOfflineStart,
      onWritable: () => this.logWatcher?.drainDeferred(),
      onImported: (streamId, { revision, ms }) => {
        this.authorObservations?.job(streamId, revision);
        this.history.schedule(streamId);
        this.scheduleWarm(streamId, revision, 'save');
        if (ms) this.log('存档后台写入耗时 ' + JSON.stringify(ms));
      },
    });
    this.saveWatcher.start();
    this.telemetry.startProcessWatch();
    build('telemetry_generator', () => this.telemetryMod.maybeRegenerate(this.telemetry.gameRunning));
    this.buildStage = 'running';
    if (this.sharedOfflineStart) {
      const revision = getMeta(this.db, 'semanticRevision');
      if (revision) {
        this.semantic = new SemanticIndex(playset, this.config, this.db, this.content, this.loc, this.definitions);
        this.semantic.revision = revision;
      }
      this.indexBuild.status = 'cached';
    } else {
      this.buildGuiIndex(playset, provinceToState);
    }
  }

  buildGuiIndex(playset, provinceToState) {
    // 作者工具可以慢、缺失或换版。它的进程不占用存档、日志或遥测的读取线程。
    const complete = (gui) => {
      if (this.playset !== playset) return;
      if (this.writeGate.busy) {
        this.writeGate.whenIdle(() => complete(gui)).catch((error) => this.log('发布面板索引失败 ' + error.message));
        return;
      }
      try {
        const index = new SemanticIndex(playset, this.config, this.db, this.content, this.loc, this.definitions, {
          provinceToState, gui, log: this.log,
        });
        index.build();
        this.semantic = index;
        this.indexBuild.status = gui.coverage.complete && !Object.keys(this.indexBuild.errors).length ? 'available' : 'partial';
      } catch (error) {
        this.indexBuild.status = 'partial';
        this.indexBuild.errors.semantics = error.message;
        this.log('面板索引失败 ' + error.message);
        return;
      }
      try {
        this.loadMapDataset();
      } catch (error) {
        this.indexBuild.errors.map = error.message;
        this.log('地图索引失败 ' + error.message);
      }
    };
    const failed = (reason) => complete({ graph: null, coverage: { status: 'failed', complete: false, reason } });
    let worker;
    try {
      const { token, ...config } = this.config;
      const { gameDir, enabledMods, disabledDlcs } = playset;
      const env = { ...process.env };
      delete env.HOI4_BRIDGE_TOKEN;
      worker = new Worker(path.join(__dirname, 'guiGraphWorker.js'), {
        workerData: { playset: { gameDir, enabledMods, disabledDlcs, key: playset.contentKey() }, config }, env,
      });
    } catch (error) {
      failed(error.code || 'agent_tools_worker_start_failed');
      return;
    }
    let finished = false;
    worker.on('message', ({ line, result }) => {
      if (line && this.playset === playset) this.log(line);
      if (result && !finished) {
        finished = true;
        complete(result);
      }
    });
    worker.on('error', (error) => {
      if (finished) return;
      finished = true;
      failed(error.code || 'agent_tools_worker_failed');
    });
    worker.on('exit', () => {
      if (!finished) failed('agent_tools_worker_exited');
    });
  }

  // The map dataset of the active playset; built in the background when missing.
  loadMapDataset() {
    if (!this.playset || !this.mapBuilder) return;
    const semanticRevision = this.semanticRevision();
    const id = this.mapBuilder.identity(this.playset, semanticRevision);
    let indexPath = null;
    let error = id.error || null;
    if (!error) {
      indexPath = this.mapBuilder.readyIndex(id, this.playset.playsetId);
      if (indexPath && !this.mapBuilder.building(id.mapId)) {
        this.mapBuilder.noteReused(id, this.playset.playsetId);
        // A dataset made before the real-world layers existed gets them now (in the background).
        if (this.mapBuilder.needsGeoreference(id)) this.mapBuilder.georeference(id, this.playset);
      }
      if (!indexPath) {
        this.mapBuilder.build(id, this.playset);
        error = this.mapBuilder.state.status === 'building' ? 'map_building' : `map_build_failed: ${this.mapBuilder.state.reason}`;
        indexPath = this.mapBuilder.legacyIndex(id, this.playset.playsetId);
      } else if (id.settings.land && !this.mapBuilder.hasWorldLayers(id)) {
        indexPath = this.mapBuilder.legacyIndex(id, this.playset.playsetId) || indexPath;
      }
    }
    if (this.mapDataset?.indexPath !== indexPath) this.mapLocator.reset();
    this.mapDataset = new MapDataset(this.config, this.db, this.content, {
      playsetId: this.playset.playsetId,
      semanticRevision,
      playset: this.playset,
      indexPath,
      error,
      log: this.log,
    }).load();
    if (this.mapDataset.error) this.log(`map dataset unavailable: ${this.mapDataset.error}`);
    else this.log(`map dataset ${this.mapDataset.index.mapId} loaded`);
  }

  // The launcher rewrites dlc_load.json when the player starts the game; a game
  // update changes launcher-settings.json. Read them every few seconds.
  async playsetSignature() {
    const files = [
      path.join(this.config.userDataDir, 'dlc_load.json'),
      path.join(this.config.userDataDir, 'dlc_signature'),
      path.join(this.config.gameDir, 'launcher-settings.json'),
    ];
    const result = await Promise.all(files.map(file => fs.promises.readFile(file, 'utf8').catch(() => '')));
    return result.join('\u0000');
  }

  startPlaysetWatch() {
    if (this.playsetTimer) return;
    const interval = Number(this.config.playsetPollMs) > 0 ? Number(this.config.playsetPollMs) : 5000;
    this.playsetTimer = setInterval(() => {
      if (this.playsetChecking) return;
      this.playsetChecking = this.checkPlayset()
        .catch(error => this.log('组合巡查失败，下次再试 ' + error.message))
        .finally(() => { this.playsetChecking = null; });
    }, interval);
    if (this.playsetTimer.unref) this.playsetTimer.unref();
    this.modFilesCheckedAt = Date.now();
  }

  async checkPlayset() {
    if (this.writeGate?.busy) return;
    if (this.config.inputMode === 'shared' && this.saveWatcher?.directoryReadable !== true) return;
    const signature = await this.playsetSignature();
    if (!this.playsetTimer || this.writeGate?.busy) return;
    if (!this.ready) {
      if (this.pendingPlayset) this.switchPlayset(new Playset(this.config).load(), this.pendingPlayset);
      return;
    }
    const every = Number(this.config.modFilesPollMs) > 0 ? Number(this.config.modFilesPollMs) : 5 * 60 * 1000;
    const scheduled = Date.now() - (this.modFilesCheckedAt || 0) >= every;
    if (signature !== this.playsetSeen || this.sharedOfflineStart || (this.config.inputMode === 'shared' && scheduled)) {
      const changed = signature !== this.playsetSeen;
      this.playsetSeen = signature;
      let next;
      try {
        next = new Playset(this.config).load();
      } catch (e) {
        this.log(`playset re-read failed: ${e.message}`);
        return;
      }
      const oldInputs = this.playset.sharedDefinitions;
      const newInputs = next.sharedDefinitions;
      if (this.sharedOfflineStart || next.playsetId !== this.playset.playsetId ||
        JSON.stringify(newInputs) !== JSON.stringify(oldInputs)) {
        this.sharedOfflineStart = false;
        this.switchPlayset(next);
        return;
      }
      // Same game content; only the companion (observation) mods may differ.
      this.playset.companionMods = next.companionMods;
      this.telemetryMod.observe(this.playset);
      // The launcher rewrites dlc_load.json when the game starts: look at the files too.
      if (changed) this.checkModFiles('launcher');
    }
    // A mod updated in place keeps its version (playsetId): its files are looked
    // at every few minutes and when the game starts.
    const running = this.telemetry.gameRunning === true;
    if (running && this.wasGameRunning === false) this.checkModFiles('game_start');
    this.wasGameRunning = running;
    if (Date.now() - (this.modFilesCheckedAt || 0) >= every) this.checkModFiles('interval');
    // Keep every generation that appears in the mod folder (another instance may
    // regenerate it), so its lines can still be read after the next regeneration.
    this.telemetryMod.archive();
    this.telemetryMod.maybeRegenerate(this.telemetry.gameRunning);
  }

  // Fingerprint of the enabled mods' files, read again without blocking (see
  // Playset.modFiles). A difference from the loaded one is acted on once a
  // second look a little later agrees (an update may still be downloading); then
  // everything built from the files is rebuilt like for a playset change.
  checkModFiles(reason) {
    if (this.modFilesCheck || !this.ready || !this.playset || typeof this.playset.modFilesNow !== 'function') return;
    this.modFilesCheckedAt = Date.now();
    const playset = this.playset;
    this.modFilesCheck = playset.modFilesNow().then((now) => this.writeGate.whenIdle(() => {
      this.modFilesCheck = null;
      if (playset !== this.playset || !this.ready) return;
      const loaded = playset.modFiles();
      this.modFilesLast = { key: now.key, files: now.files, ms: now.ms, checkedAt: now.checkedAt, reason };
      if (now.key === loaded.key) {
        this.modFilesPending = null;
        return;
      }
      const settleMs = Number(this.config.modFilesSettleMs) > 0 ? Number(this.config.modFilesSettleMs) : 30000;
      if (!this.modFilesPending || this.modFilesPending.key !== now.key) {
        this.modFilesPending = { key: now.key, seenAt: now.checkedAt, reason };
        this.log(`mod files changed (${loaded.key} -> ${now.key}, ${reason}); looking again in ${settleMs} ms`);
        const timer = setTimeout(() => this.checkModFiles('confirm'), settleMs);
        if (timer.unref) timer.unref();
        return;
      }
      this.modFilesPending = null;
      let next;
      try {
        next = new Playset(this.config).load();
      } catch (e) {
        this.log(`playset re-read failed: ${e.message}`);
        return;
      }
      if (next.playsetId === playset.playsetId) next.useModFiles(now);
      this.switchPlayset(next, { reason: 'mod_files_changed', modFiles: { from: loaded.key, to: now.key } });
    })).catch((e) => {
      this.modFilesCheck = null;
      this.log(`mod files check failed: ${e && e.message ? e.message : e}`);
    });
  }

  switchPlayset(next, why = { reason: 'playset_changed' }) {
    const previous = this.playset ? this.playset.playsetId : null;
    this.log(`playset changed (${why.reason}): ${previous} -> ${next.playsetId}${why.modFiles ? ` files ${why.modFiles.from} -> ${why.modFiles.to}` : ''}; rebuilding`);
    this.ready = false;
    this.buildStage = 'playset-change';
    try {
      if (this.saveWatcher) this.saveWatcher.stop();
      if (this.logWatcher) {
        this.logWatcher.drainDeferred();
        this.logWatcher.stop();
      }
      this.logWatcher = null;
      this.telemetry.flush(true);
      this.mapBuilder.cancel('playset_changed');
      this._changesCache.clear();
      this._countsCache = null;
      this._readingCounts = null;
      this.loadPlayset(next);
      this.playsetChangedAt = new Date().toISOString();
      this.previousPlaysetId = previous;
      this.playsetChangeWhy = why;
      this.pendingPlayset = null;
      this.startError = null;
      this.ready = true;
      this.log(`playset change done: ${next.playsetId}`);
    } catch (e) {
      this.startError = e && e.stack ? e.stack : String(e);
      this.buildStage = 'failed';
      this.pendingPlayset = why;
      this.log(`playset change failed: ${this.startError}`);
    }
  }

  handleActiveStream(info) {
    const revision = this.latestRevision(info.streamId);
    if (revision) this.authorObservations?.job(info.streamId, revision);
    if (!this.logWatcher) {
      this.logWatcher = new LogWatcherV2(this.config, this.definitions, this.loc, this.db, this.content, this.eventStore, {
        log: this.log,
        streamId: info.streamId,
        playerTagProvider: () => (this.activeSnapshot() ? this.activeSnapshot().player_tag : null),
        onLine: (line) => {
          const signal = this.checkpointManager ? this.checkpointManager.observeLine(line) : null;
          if (signal) this.log(`pause signal: ${signal.text}`);
        },
        companion: this.telemetry,
        writeGate: this.writeGate,
        onCommitted: (events) => this.telemetry.onCommitted(events),
      });
      try {
        const countryBackfill = this.logWatcher.backfillCountrySubjects();
        this.log('country attribution backfill: ' + JSON.stringify(countryBackfill));
      } catch (error) {
        this.log('国家名回填失败 ' + error.message);
      }
      this.telemetry.rebuild(info.streamId);
      this.telemetry.startProcessWatch();
      this.logWatcher.start();
      this.log(`v2 log watcher started generation ${this.logWatcher.generation} offset ${this.logWatcher.offset}`);
    } else {
      this.logWatcher.setStream(info.streamId);
      this.telemetry.rebuild(info.streamId);
    }
  }

  // Automatic B: when telemetry shows the game paused (daily records stopped while
  // it runs), record a pause checkpoint marked as inferred.
  handlePauseState(state, previous, latest) {
    if (state !== 'paused' || previous !== 'running' || !this.settings || !this.checkpointManager) return;
    const settings = this.settings.get();
    if (settings.timing !== 'B' || settings.updateMode !== 'auto') return;
    const streamId = this.activeStreamId();
    if (!streamId) return;
    const snapshot = this.activeSnapshot();
    const id = this.checkpointManager.createPause(streamId, {
      source: 'telemetry_inferred_pause',
      throughSeq: this.eventStore.latestSeq(streamId),
      revision: snapshot ? Number(snapshot.revision) : null,
      gameTime: latest ? latest.gameTime : snapshot ? snapshot.game_time : null,
      snapshotObservedAt: snapshot ? snapshot.observed_at : null,
      inferred: {
        basis: 'telemetry_daily_records_and_game_process',
        telemetryStreamId: latest ? latest.streamId : null,
        telemetryRevision: latest ? latest.revision : null,
      },
    });
    this.log(`inferred pause checkpoint ${id}`);
  }

  activeStreamId() {
    return this.saveWatcher && this.saveWatcher.activeCampaign
      ? (this.saveWatcher.campaigns.get(this.saveWatcher.activeCampaign) || {}).streamId || null
      : null;
  }

  // The player's country and focus tree in the newest save of the active campaign:
  // which focus trees the telemetry mod lists when not all of them fit (U9 = A).
  focusTarget() {
    const snapshot = this.activeSnapshot();
    if (!snapshot || !snapshot.player_tag) return { tag: null, tree: null };
    const row = this.db.prepare(
      "SELECT value_text FROM readings INDEXED BY readings_subject WHERE stream_id = ? AND subject_id = ? AND field_id = 'country.focus_tree' AND until_revision IS NULL LIMIT 1"
    ).get(snapshot.stream_id, `country:${snapshot.player_tag}`);
    const tree = row && row.value_text ? String(row.value_text).replace(/^"|"$/g, '') : null;
    return { tag: snapshot.player_tag, tree };
  }

  activeSnapshot() {
    const streamId = this.activeStreamId();
    if (!streamId) return null;
    return this.db.prepare('SELECT * FROM snapshots WHERE stream_id = ? ORDER BY revision DESC LIMIT 1').get(streamId) || null;
  }

  health() {
    return { protocolVersion: 2, game: 'hoi4', status: this.ready ? 'ok' : this.buildStage === 'failed' ? 'error' : 'starting' };
  }

  status() {
    const streamId = this.activeStreamId();
    const snapshot = streamId ? this.db.prepare('SELECT * FROM snapshots WHERE stream_id = ? ORDER BY revision DESC LIMIT 1').get(streamId) : null;
    const latestSeq = streamId ? this.eventStore.latestSeq(streamId) : 0;
    const settings = this.settings ? this.settings.get() : { timing: this.config.defaultTiming, updateMode: this.config.defaultUpdateMode };
    const pauseLatest = streamId
      ? this.db.prepare("SELECT * FROM checkpoints WHERE stream_id = ? AND kind = 'pause' ORDER BY checkpoint_seq DESC LIMIT 1").get(streamId)
      : null;
    const pauseCount = streamId
      ? this.db.prepare("SELECT COUNT(*) AS n FROM checkpoints WHERE stream_id = ? AND kind = 'pause'").get(streamId).n
      : 0;
    const saveLatest = streamId
      ? this.db.prepare("SELECT * FROM checkpoints WHERE stream_id = ? AND kind = 'save' ORDER BY checkpoint_seq DESC LIMIT 1").get(streamId)
      : null;
    const saveCount = streamId
      ? this.db.prepare("SELECT COUNT(*) AS n FROM checkpoints WHERE stream_id = ? AND kind = 'save'").get(streamId).n
      : 0;
    const log = this.logWatcher ? this.logWatcher.status() : null;
    const save = this.saveWatcher ? this.saveWatcher.status() : null;
    const sharedSource = this.config.inputMode === 'shared' ? {
      status: save?.directoryReadable === false ? 'disconnected' : save?.directoryReadable ? 'readable' : 'checking',
      log: log ? log.status : 'waiting_for_save',
      definitions: this.playset?.sharedDefinitions || null,
    } : undefined;
    const mapManifest = this.mapDataset
      ? this.mapDataset.manifest({
          streamId,
          semanticRevision: this.semanticRevision(),
          snapshotRevision: snapshot ? Number(snapshot.revision) : null,
        })
      : null;
    return {

      protocolVersion: 2,
      ready: this.ready,
      buildStage: this.buildStage,
      startError: this.startError,
      streamId,
      playsetId: this.playset ? this.playset.playsetId : null,
      playsetChange: this.playsetChangedAt ? { from: this.previousPlaysetId, at: this.playsetChangedAt, ...(this.playsetChangeWhy || {}) } : null,
      // Fingerprint of the enabled mods' files (relative path, size, mtime): the
      // one everything was built from, the last look, and a change waiting for
      // its confirming second look.
      modFiles: this.playset && typeof this.playset.modFiles === 'function'
        ? { built: this.playset.modFiles(), lastCheck: this.modFilesLast || null, pending: this.modFilesPending || null }
        : null,
      language: this.config.language || null,
      snapshotRevision: snapshot ? Number(snapshot.revision) : null,
      catalogueRevision: getMeta(this.db, 'catalogueRevision'),
      semanticRevision: this.semanticRevision(),
      latestSeq,
      gameTime: snapshot ? snapshot.game_time : null,
      sourceUpdatedAt: {
        gameLog: log ? log.lastReadAt : null,
        save: snapshot ? snapshot.observed_at : null,
        semantics: getMeta(this.db, 'semanticBuiltAt'),
      },
      settings,
      counts: this.counts(streamId),
      coverage: {
        sharedSource,
        realtime: {
          status: log && log.status === 'available' ? 'available' : 'unavailable',
          log,
        },
        savePublish: {
          status: snapshot ? 'available' : save && save.lastError ? 'partial' : 'unavailable',
          latestRevision: snapshot ? Number(snapshot.revision) : null,
          latestCheckpoint: saveLatest ? saveLatest.checkpoint_id : null,
          checkpoints: Number(saveCount),
          save,
        },
        pauseObservation: this.telemetry && (this.telemetry.lastDayAdvanceAt || this.telemetry.latest)
          ? this.telemetry.pauseObservation()
          : this.checkpointManager ? this.checkpointManager.pauseObservation() : { status: 'unavailable', automaticAvailable: false },
        telemetry: this.telemetry
          ? { ...this.telemetry.status(), mod: this.telemetryMod ? this.telemetryMod.status() : null }
          : { status: 'unavailable' },
        pauseCheckpoint: {
          status: pauseCount ? (pauseLatest.status === 'complete' ? 'complete' : 'partial') : 'none',
          latestCheckpoint: pauseLatest ? pauseLatest.checkpoint_id : null,
          checkpoints: Number(pauseCount),
        },
        definitions: this.definitions ? this.definitions.stats : null,
        localisation: this.loc ? this.loc.stats : null,
        semanticGroups: this.semanticStatus(),
        mapPartition: {
          status: mapManifest && mapManifest.maps.length ? mapManifest.status : this.semanticRevision() ? 'available_no_geometry' : 'unavailable',
          partitions: this.semanticRevision() ? ['state', 'province', 'strategic_region'] : [],
          source: 'game_definitions',
          mapId: mapManifest ? mapManifest.mapId || null : null,
          geoCoverage: mapManifest && mapManifest.maps.length
            ? {
                status: mapManifest.status,
                format: 'geojson',
                geometry: 'polygon',
                accuracy: mapManifest.maps[0].geometryAccuracy,
                coveredStates: mapManifest.maps[0].coverage.coveredStates || mapManifest.maps[0].coverage.coveredRegions,
                totalStates: mapManifest.maps[0].coverage.totalStates || mapManifest.maps[0].coverage.totalRegions,
                contentId: mapManifest.maps[0].contentId,
                sha256: mapManifest.maps[0].sha256,
              }
            : { status: 'unavailable', reason: mapManifest ? mapManifest.reason : 'map_dataset_not_loaded' },
          build: this.mapBuilder ? this.mapBuilder.status() : null,
        },

        gameFollow: {
          status: 'unavailable',
          reason: 'not_offered',
          note: 'Game follow is not offered (user decision 2026-12-02). An in-game follow button was shown to work but is not used.',
        },
        eventChoice: {
          status: 'not_observed',
          reason: 'game.log and snapshots expose event text but not the selected option',
          checked: ['game.log', 'snapshots', 'event definitions'],
        },
        countryAttribution: {
          status: this.logWatcher ? (this.logWatcher.countryNameRows ? 'available' : 'partial') : 'unavailable',
          namesIndexed: this.logWatcher ? this.logWatcher.countryNameRows : 0,
        },
        globalData: this.globalDataStatus(streamId, snapshot ? Number(snapshot.revision) : null),
        timeWindows: {
          status: snapshot ? 'available' : 'unavailable',
          source: 'snapshots.game_time',
          intervals: ['hour', 'day', 'month'],
          retention: 'client_controlled',
        },
        history: this.history ? this.history.status(streamId) : null,
      },

      pauseSignals: this.checkpointManager ? this.checkpointManager.pauseSignals.slice(-5) : [],
    };
  }

  counts(streamId) {
    if (!streamId) return { subjects: 0, readings: 0, events: 0, checkpoints: 0, corpus: 0 };
    const now = Date.now();
    if (this._countsCache && this._countsCache.streamId === streamId && now - this._countsCache.at < 5000) return this._countsCache.data;
    const one = (sql) => Number(this.db.prepare(sql).get(streamId).n);
    // Readings only change with a new snapshot: count them once per revision.
    // `readings` = values in force at the newest revision; `storedReadings` = stored
    // value versions (an unchanged value is stored once across revisions).
    const latest = this.latestRevision(streamId);
    if (!this._readingCounts || this._readingCounts.streamId !== streamId || this._readingCounts.latest !== latest) {
      // current = stored − ended: both counts come from indexes alone.
      const stored = one('SELECT COUNT(*) AS n FROM readings WHERE stream_id = ?');
      const ended = one('SELECT COUNT(*) AS n FROM readings WHERE stream_id = ? AND until_revision IS NOT NULL');
      this._readingCounts = { streamId, latest, current: stored - ended, stored };
    }
    const data = {
      subjects: one('SELECT COUNT(*) AS n FROM subjects WHERE stream_id = ?'),
      readings: this._readingCounts.current,
      storedReadings: this._readingCounts.stored,
      events: one('SELECT COUNT(*) AS n FROM events WHERE stream_id = ?'),
      checkpoints: one('SELECT COUNT(*) AS n FROM checkpoints WHERE stream_id = ?'),
      corpus: Number(this.db.prepare('SELECT COUNT(*) AS n FROM definitions WHERE playset_id = ?').get(this.playset.playsetId).n),
    };
    this._countsCache = { streamId, at: now, data };
    return data;
  }

  timeWindows(params = {}) {
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const streamId = stream.stream_id;
    const interval = String(params.interval || 'day');
    if (!['hour', 'day', 'month'].includes(interval)) return { error: 'invalid_interval', allowed: ['hour', 'day', 'month'] };
    const step = params.step == null ? 1 : Number(params.step);
    if (!Number.isSafeInteger(step) || step <= 0) return { error: 'invalid_step' };
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const rows = this.db
      .prepare('SELECT revision, game_time, observed_at FROM snapshots WHERE stream_id = ? AND game_time IS NOT NULL ORDER BY revision')
      .all(streamId);
    if (!rows.length) return { error: 'snapshot_not_found', streamId };
    const firstMs = parseGameTime(rows[0].game_time);
    if (firstMs == null) return { error: 'invalid_game_time', revision: Number(rows[0].revision) };
    let lastMs = parseGameTime(rows[rows.length - 1].game_time);
    if (lastMs == null) return { error: 'invalid_game_time', revision: Number(rows[rows.length - 1].revision) };
    const anchorMs = params.anchorGameTime ? parseGameTime(params.anchorGameTime) : floorGameTime(firstMs, interval);
    if (anchorMs == null) return { error: 'invalid_anchor_game_time' };
    const fromMs = params.fromGameTime ? parseGameTime(params.fromGameTime) : anchorMs;
    const toMs = params.toGameTime ? parseGameTime(params.toGameTime) : lastMs;
    if (fromMs == null) return { error: 'invalid_from_game_time' };
    if (toMs == null) return { error: 'invalid_to_game_time' };
    if (fromMs < anchorMs || toMs <= fromMs) return { error: 'invalid_game_window', fromGameTime: formatGameTime(fromMs), toGameTime: formatGameTime(toMs), anchorGameTime: formatGameTime(anchorMs) };
    const filter = {
      s: streamId,
      i: interval,
      st: step,
      a: anchorMs,
      f: fromMs,
      t: toMs,
    };
    const filterHash = hashFilter(filter);
    let after = -Infinity;
    if (params.cursor) {
      const c = decodeCursor(params.cursor);
      if (!c || c.t !== 'time-windows' || c.h !== filterHash) return { error: 'invalid_cursor' };
      after = Number(c.a);
    }
    const snapshots = rows.map((row) => ({
      revision: Number(row.revision),
      gameTime: row.game_time,
      observedAt: row.observed_at,
      ms: parseGameTime(row.game_time),
    })).filter((row) => row.ms != null);
    const items = [];
    let total = 0;
    let start = fromMs;
    let pages = 0;
    while (start < toMs) {
      const end = addGameInterval(start, interval, step);
      if (end <= start) return { error: 'invalid_game_window', reason: 'interval_did_not_advance' };
      const inside = snapshots.filter((row) => row.ms >= start && row.ms < end);
      // A window's change is the state at its end minus the state at its start; the
      // state at an instant is the last sample at or before it. A sample exactly on
      // a boundary therefore closes one window and opens the next.
      const fromSample = lastSnapshotAtOrBefore(snapshots, start);
      const toSample = lastSnapshotAtOrBefore(snapshots, end);
      const coverage = windowCoverage(start, end, fromSample, toSample, inside);
      const window = {
        windowId: `win_${hashFilter({ s: streamId, start, end, i: interval, st: step })}`,
        streamId,
        interval,
        step,
        startGameTime: formatGameTime(start),
        endGameTime: formatGameTime(end),
        anchorGameTime: formatGameTime(anchorMs),
        fromRevision: fromSample ? fromSample.revision : null,
        toRevision: toSample ? toSample.revision : null,
        fromSampleTime: fromSample ? fromSample.gameTime : null,
        toSampleTime: toSample ? toSample.gameTime : null,
        sampleRevisions: inside.map((row) => row.revision),
        coverage,
        changeRequest: fromSample && toSample
          ? { fromRevision: fromSample.revision, toRevision: toSample.revision }
          : null,
      };
      total += 1;
      if (start > after) items.push(window);
      start = end;
      pages += 1;
      if (pages > 100000) return { error: 'game_window_range_too_large', maxWindows: 100000 };
    }
    const page = items.slice(0, limit.value);
    // stored: both samples have their values stored; recomputed: /v2/changes works
    // the change out from archived saves (history.js), which takes longer.
    for (const w of page) {
      w.history = w.changeRequest && this.history ? this.history.windowHistory(streamId, w.fromRevision, w.toRevision) : null;
    }
    const hasMore = items.length > limit.value;
    const last = page[page.length - 1];
    return {
      protocolVersion: 2,
      streamId,
      interval,
      step,
      anchorGameTime: formatGameTime(anchorMs),
      fromGameTime: formatGameTime(fromMs),
      toGameTime: formatGameTime(toMs),
      total,
      pageSize: limit.value,
      items: page,
      hasMore,
      nextCursor: hasMore && last ? encodeCursor({ t: 'time-windows', h: filterHash, a: startMs(last.startGameTime) }) : null,
      cursorState: hasMore ? 'more' : 'complete',
      source: 'snapshots.game_time',
    };
  }

  maps(params = {}) {
    const stream = this.resolveStream(params.streamId);
    const streamId = stream ? stream.stream_id : null;
    const semanticRevision = this.semanticRevision();
    if (params.semanticRevision && params.semanticRevision !== semanticRevision) {
      return { error: 'stale_semantic_revision', expected: semanticRevision, received: params.semanticRevision };
    }
    if (!this.mapDataset) {
      return {
        protocolVersion: 2,
        streamId,
        playsetId: this.playset ? this.playset.playsetId : null,
        status: 'unavailable',
        reason: 'map_dataset_not_loaded',
        maps: [],
      };
    }
    return this.mapDataset.manifest({
      streamId,
      partitionId: params.partitionId || null,
      semanticRevision,
      snapshotRevision: params.snapshotRevision || (stream ? this.latestRevision(stream.stream_id) : null),
    });
  }

  async locate({ streamId, semanticRevision, mapId, lon, lat }) {
    const coordinate = (text) => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text ?? '') ? Number(text) : NaN;
    const longitude = coordinate(lon);
    const latitude = coordinate(lat);
    if (!Number.isFinite(longitude) || Math.abs(longitude) > 180 || !Number.isFinite(latitude) || Math.abs(latitude) > 90) {
      return { error: 'invalid_coordinates' };
    }
    const stream = this.activeStreamId();
    if (streamId && streamId !== stream) return { error: 'stream_not_found' };
    const revision = this.semanticRevision();
    if (semanticRevision && semanticRevision !== revision) {
      return { error: 'stale_semantic_revision', expected: revision, received: semanticRevision };
    }
    const dataset = this.mapDataset;
    const identity = { protocolVersion: 2, streamId: stream, playsetId: this.playset?.playsetId || null,
      semanticRevision: revision, mapId: dataset?.index?.mapId || null };
    const reply = (status, reason) => ({ ...identity, status, reason, regions: { province: [], state: [], strategic_region: [] } });
    if (dataset?.stale() || (identity.mapId && mapId && mapId !== identity.mapId)) {
      return { error: 'stale_map', expected: identity.mapId, received: mapId };
    }
    if (!dataset?.available()) return reply(this.mapBuilder?.state.status === 'building' ? 'preparing' : 'unavailable',
      dataset?.error || 'map_dataset_not_loaded');
    if (dataset.index.georeference?.status !== 'aligned') return reply('unavailable', 'map_not_aligned');
    const located = await this.mapLocator.locate(dataset.indexPath, longitude, latitude);
    if (this.mapDataset?.indexPath !== dataset.indexPath || this.activeStreamId() !== stream ||
        this.semanticRevision() !== revision || this.mapDataset.stale()) {
      return { error: 'stale_map', expected: this.mapDataset?.index?.mapId || null, received: identity.mapId };
    }
    if (located.status !== 'ready') return reply(located.status, located.reason);
    const result = reply(located.provinces.length > 1 ? 'boundary' : located.provinces.length ? 'found' : 'outside');
    const region = this.db.prepare('SELECT display_name FROM semantic_regions WHERE partition_id = ? AND region_id = ? AND semantic_revision = ?');
    const memberships = this.db.prepare(`SELECT r.region_id AS id, r.display_name AS name
      FROM semantic_memberships m JOIN semantic_regions r
        ON r.partition_id = m.partition_id AND r.region_id = m.region_id AND r.semantic_revision = m.semantic_revision
      WHERE m.partition_id = ? AND m.member_subject_id = ? AND m.relation = 'province' AND m.semantic_revision = ?
      ORDER BY r.region_id`);
    const asSubject = (id, name) => {
      const [kind, gameId] = id.split(':');
      return { subjectId: id, kind, gameId, name: name || id };
    };
    const matches = { state: new Map(), strategic_region: new Map() };
    for (const province of located.provinces) {
      const id = 'province:' + province;
      const subject = asSubject(id, region.get('province', id, revision)?.display_name || '省 ' + province);
      for (const [partition, entries] of Object.entries(matches)) {
        const rows = memberships.all(partition, id, revision);
        if (partition === 'state' && rows.length === 1) subject.parentId = rows[0].id;
        for (const item of rows) entries.set(item.id, asSubject(item.id, item.name));
      }
      result.regions.province.push(subject);
    }
    for (const [partition, entries] of Object.entries(matches)) result.regions[partition] = [...entries.values()];
    return result;
  }

  globalDataStatus(streamId, revision) {
    if (!streamId || !revision) {
      return {
        subjectId: 'global',
        status: 'unavailable',
        reason: 'no_published_snapshot',
        fields: [],
        missing: ['world_tension', 'ranking'],
      };
    }
    // Status carries the campaign metadata only; a plain-text save publishes
    // thousands of global fields, which /v2/readings?subjectId=global serves.
    const cond = asOf('r', revision, this.latestRevision(streamId));
    const rows = this.db
      .prepare(
        `SELECT r.field_id, r.value_type, r.value_text, r.status, c.display_name, c.unit, c.format
         FROM readings r
         LEFT JOIN catalogue c ON c.stream_id = r.stream_id AND c.field_id = r.field_id
         WHERE r.stream_id = ? AND r.subject_id = 'global' AND ${cond.sql}
           AND r.field_id IN ('game.date', 'game.player', 'game.version', 'save.version')
         ORDER BY r.field_id`
      )
      .all(streamId, ...cond.args);
    const fieldCount = Number(this.db
      .prepare(`SELECT COUNT(*) AS n FROM readings r WHERE r.stream_id = ? AND r.subject_id = 'global' AND ${cond.sql}`)
      .get(streamId, ...cond.args).n);
    const snapshot = this.db.prepare('SELECT observed_at FROM snapshots WHERE stream_id = ? AND revision = ?').get(streamId, revision) || {};
    return {
      subjectId: 'global',
      status: rows.length ? 'partial' : 'unavailable',
      reason: 'only_campaign_metadata_has_a_verified_save_source',
      fields: rows.map((row) => ({
        fieldId: row.field_id,
        displayName: row.display_name || row.field_id,
        valueType: row.value_type,
        value: row.value_text,
        status: row.status,
        observedAt: snapshot.observed_at || null,
        unit: row.unit || null,
        format: row.format || null,
      })),
      fieldCount,
      readingsQuery: '/v2/readings?subjectId=global',
      missing: ['world_tension', 'ranking'],
      evidenceNote: 'World tension and ranking have no verified campaign-global binding in this install; do not reclassify country variables without evidence.',
    };
  }

  resolveStream(streamId) {

    const id = streamId || this.activeStreamId();
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM streams WHERE stream_id = ?').get(id);
    return row ? row : null;
  }

  latestRevision(streamId) {
    const row = this.db.prepare('SELECT MAX(revision) AS r FROM snapshots WHERE stream_id = ?').get(streamId);
    return row && row.r ? Number(row.r) : null;
  }

  resolveScope(params = {}) {
    const partitionId = params.partitionId ? String(params.partitionId) : null;
    const allowedPartitions = ['state', 'province', 'strategic_region'];
    if (partitionId && !allowedPartitions.includes(partitionId)) {
      return { error: 'invalid_partition', partitionId, allowed: allowedPartitions };
    }
    const requestedRegion = params.regionId ? String(params.regionId) : null;
    let region = null;
    if (requestedRegion) {
      if (!this.semantic) return { error: 'not_ready', reason: 'regional_index_not_ready' };
      const match = /^(state|province|sr):([1-9]\d*)$/.exec(requestedRegion);
      if (!match) {
        return { error: 'invalid_region_id', regionId: requestedRegion, expected: ['state:<id>', 'province:<id>', 'sr:<id>'] };
      }
      const regionPartition = match[1] === 'sr' ? 'strategic_region' : match[1];
      if (partitionId && partitionId !== regionPartition) {
        return { error: 'region_partition_mismatch', partitionId, regionId: requestedRegion, regionPartition };
      }
      const row = this.db
        .prepare('SELECT partition_id, region_id FROM semantic_regions WHERE partition_id = ? AND region_id = ?')
        .get(regionPartition, requestedRegion);
      if (!row) return { error: 'region_not_found', partitionId: regionPartition, regionId: requestedRegion };
      region = { partitionId: regionPartition, regionId: requestedRegion };
    }

    let subjectIds = normalizeList(params.subjectId);
    let subjectPrefix = null;
    let empty = false;
    let memberPartition = null;
    if (region) {
      memberPartition = region.partitionId === 'strategic_region' ? 'state' : region.partitionId;
      const members = region.partitionId === 'strategic_region'
        ? this.db
            .prepare("SELECT member_subject_id FROM semantic_memberships WHERE partition_id = 'strategic_region' AND region_id = ? AND relation = 'state' ORDER BY member_subject_id")
            .all(region.regionId)
            .map((r) => r.member_subject_id)
        : [region.regionId];
      if (subjectIds.length) {
        const allowed = new Set(members);
        subjectIds = subjectIds.filter((id) => allowed.has(id));
        if (!subjectIds.length) empty = true;
      } else {
        subjectIds = members;
        if (!members.length) empty = true;
      }
    } else if (partitionId === 'strategic_region') {
      if (!this.semantic) return { error: 'not_ready', reason: 'regional_index_not_ready' };
      memberPartition = 'state';
      const members = this.db
        .prepare("SELECT DISTINCT member_subject_id FROM semantic_memberships WHERE partition_id = 'strategic_region' AND relation = 'state' ORDER BY member_subject_id")
        .all()
        .map((r) => r.member_subject_id);
      if (subjectIds.length) {
        const allowed = new Set(members);
        subjectIds = subjectIds.filter((id) => allowed.has(id));
        if (!subjectIds.length) empty = true;
      } else {
        subjectIds = members;
        if (!members.length) empty = true;
      }
    } else if (partitionId) {
      subjectPrefix = `${partitionId}:`;
      if (subjectIds.length) {
        subjectIds = subjectIds.filter((id) => id.startsWith(subjectPrefix));
        if (!subjectIds.length) empty = true;
      }
    }

    return {
      partitionId: region ? region.partitionId : partitionId,
      regionId: region ? region.regionId : null,
      memberPartition,
      subjectIds,
      subjectPrefix,
      empty,
    };
  }

  scopeSql(scope, alias = '') {
    const column = `${alias}subject_id`;
    if (!scope || scope.empty) return { clause: '1 = 0', args: [] };
    if (scope.subjectIds && scope.subjectIds.length) {
      return {
        clause: `${column} IN (${scope.subjectIds.map(() => '?').join(',')})`,
        args: scope.subjectIds,
      };
    }
    if (scope.subjectPrefix) return { clause: `${column} LIKE ?`, args: [`${scope.subjectPrefix}%`] };
    return null;
  }


  readings(params = {}) {
    if (params.source === 'engine' || params.groupId?.startsWith('engine:')) return this.enginePanelPage(params, 'reading');
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const streamId = stream.stream_id;
    const semanticRevision = this.semanticRevision();
    if (params.semanticRevision && params.semanticRevision !== semanticRevision) {
      return { error: 'stale_semantic_revision', expected: semanticRevision, received: params.semanticRevision };
    }
    const latest = this.latestRevision(streamId);
    const revision = params.snapshotRevision != null ? Number(params.snapshotRevision) : latest;
    if (!revision) return { error: 'snapshot_not_found', streamId };
    if (!Number.isSafeInteger(revision)) return { error: 'invalid_revision' };
    const snapshot = this.db.prepare('SELECT revision, source_file, source_sha256, observed_at FROM snapshots WHERE stream_id = ? AND revision = ?').get(streamId, revision);
    if (!snapshot) return { error: 'snapshot_not_found', streamId, snapshotRevision: revision };
    const pruned = this.history ? this.history.prunedError(streamId, revision) : null;
    if (pruned) return pruned;
    const subjectIds = normalizeList(params.subjectId);
    const fieldId = params.fieldId || null;
    const tier = params.tier ? String(params.tier) : null;
    if (tier && !['main', 'extended'].includes(tier)) return { error: 'invalid_tier', allowed: ['main', 'extended'] };
    const scope = this.resolveScope(params);
    if (scope.error) return scope;
    let binding = null;
    if ((params.bindingId || params.groupId) && !this.semantic) return { error: 'not_ready', reason: 'semantic_index_not_ready' };
    if (params.bindingId) {
      binding = this.db.prepare('SELECT * FROM semantic_bindings WHERE binding_id = ?').get(String(params.bindingId));
      if (!binding) return { error: 'binding_not_found', bindingId: params.bindingId };
    }
    let groupBindings = null;
    if (params.groupId) {
      const group = this.db.prepare('SELECT group_id FROM semantic_groups WHERE group_id = ?').get(String(params.groupId));
      if (!group) return { error: 'group_not_found', groupId: params.groupId };
      groupBindings = this.semantic.bindingsForGroup(String(params.groupId));
      if (!groupBindings.length) groupBindings = [];
    }
    const selectedBindings = binding ? [binding] : groupBindings ? (tier ? groupBindings.filter((b) => b.tier === tier) : groupBindings) : null;
    const fieldIds = new Set();
    const fieldPatterns = new Set();
    if (selectedBindings) {
      for (const b of selectedBindings) {
        let ids = [];
        try {
          ids = JSON.parse(b.field_ids_json);
        } catch {
          ids = [];
        }
        for (const id of ids) {
          fieldIds.add(id);
          if (b.binding_status === 'dynamic_index' && String(b.expression || '').includes('^')) {
            const name = id.slice(id.lastIndexOf('.') + 1);
            const base = name.split('^')[0];
            fieldPatterns.add(`${id.slice(0, id.lastIndexOf('.') + 1)}${base}^%`);
          }
        }
      }
    }
    const filter = {
      s: streamId,
      r: revision,
      sub: scope.subjectIds.slice().sort(),
      sp: scope.subjectPrefix,
      p: scope.partitionId,
      rr: scope.regionId,
      f: fieldId,
      g: params.groupId || null,
      b: params.bindingId || null,
      t: tier,
      sr: semanticRevision,
    };
    const filterHash = hashFilter(params.saveSection ? { ...filter, saveSection: params.saveSection } : filter);
    let afterRow = null;
    if (params.cursor) {
      const c = decodeCursor(params.cursor);
      if (!c || c.t !== 'readings' || c.h !== filterHash) return { error: 'invalid_cursor' };
      afterRow = Number(c.a);
    }
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const cond = asOf(null, revision, latest);
    const where = ['stream_id = ?', cond.sql];
    const args = [streamId, ...cond.args];
    if (params.saveSection != null) {
      const section = sectionFilter(String(params.saveSection));
      if (!section) return { error: 'bad_filter', field: 'saveSection' };
      where.push(section.sql);
      args.push(...section.args);
    }
    const scopeWhere = this.scopeSql(scope);
    if (scopeWhere) {
      where.push(scopeWhere.clause);
      args.push(...scopeWhere.args);
    }
    if (fieldId) {
      const c = fieldCondition(fieldId);
      where.push(c.sql);
      args.push(...c.args);
    }
    if (selectedBindings) {
      if (params.bindingId && tier && binding.tier !== tier) {
        where.push('1 = 0');
      } else if (fieldIds.size || fieldPatterns.size) {
        const clauses = [];
        if (fieldIds.size) {
          clauses.push(`field_id IN (${[...fieldIds].map(() => '?').join(',')})`);
          args.push(...fieldIds);
        }
        for (const pattern of fieldPatterns) {
          clauses.push('field_id LIKE ?');
          args.push(pattern);
        }
        where.push(`(${clauses.join(' OR ')})`);
      } else {
        where.push('1 = 0');
      }
    }
    const countWhere = where.slice();
    const countArgs = args.slice();
    if (afterRow != null) {
      where.push('rowid > ?');
      args.push(afterRow);
    }
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM readings WHERE ${countWhere.join(' AND ')}`).get(...countArgs).n);
    const rows = this.db
      .prepare(`SELECT rowid AS row_id, * FROM readings WHERE ${where.join(' AND ')} ORDER BY rowid LIMIT ?`)
      .all(...args, limit.value + 1);
    const page = rows.slice(0, limit.value);
    const hasMore = rows.length > limit.value;
    const bindingIndex = this.semantic ? this.semantic.bindingsForFields([...fieldIds]) : new Map();
    const items = page.map((r) => this.readingItem(r, bindingIndex, snapshot));
    return {
      protocolVersion: 2,
      streamId,
      snapshotRevision: revision,
      semanticRevision,
      catalogueRevision: getMeta(this.db, 'catalogueRevision'),
      filters: {
        subjectId: subjectIds,
        fieldId,
        groupId: params.groupId || null,
        saveSection: params.saveSection || null,
        bindingId: params.bindingId || null,
        tier,
        partitionId: scope.partitionId,
        regionId: scope.regionId,
      },
      scope: {
        status: scope.empty ? 'empty' : 'resolved',
        partitionId: scope.partitionId,
        regionId: scope.regionId,
        subjectCount: scope.subjectIds.length || (scope.subjectPrefix ? null : 0),
        subjectPrefix: scope.subjectPrefix,
      },
      total,
      pageSize: limit.value,
      items,
      hasMore,
      nextCursor: hasMore ? encodeCursor({ t: 'readings', h: filterHash, a: page[page.length - 1].row_id }) : null,
      cursorState: hasMore ? 'more' : 'complete',
    };
  }

  // A value is stored once for all revisions it stayed the same. A save snapshot is
  // complete, so a value in force at the requested save was read from that save:
  // source and observedAt name the requested save. A telemetry day is partial, so
  // those rows keep the day they were really observed. sinceRevision = first
  // revision with this exact value.
  readingItem(r, bindingIndex = null, snapshot = null) {
    let bindings = [];
    if (bindingIndex && bindingIndex.has(r.field_id)) bindings = bindingIndex.get(r.field_id);
    let source = r.source;
    let observedAt = r.observed_at;
    if (snapshot && snapshot.source_file !== 'game.log') {
      observedAt = snapshot.observed_at;
      const m = /^save:[0-9a-f]{64}:(.*)$/.exec(String(source || ''));
      if (m && snapshot.source_sha256) source = `save:${snapshot.source_sha256}:${m[1]}`;
    }
    return {
      recordId: r.record_id,
      subjectId: r.subject_id,
      fieldId: r.field_id,
      bindingIds: bindings.map((b) => b.binding_id),
      groupIds: [...new Set(bindings.map((b) => b.group_id))],
      tier: bindings.some((b) => b.tier === 'main') ? 'main' : bindings.length ? 'extended' : null,
      entryOrdinal: Number(r.entry_ordinal),
      keyRaw: r.key_raw,
      value: {
        type: r.value_type,
        text: r.value_text,
        json: r.value_json == null ? null : JSON.parse(r.value_json),
        raw: r.raw_value,
        status: r.status,
      },
      source,
      observedAt,
      sinceRevision: r.revision == null ? null : Number(r.revision),
      content: r.content_id
        ? { contentId: r.content_id, offset: r.content_offset, length: r.content_length }
        : null,
    };
  }

  semanticRevision() {
    return this.semantic?.revision || null;
  }

  semanticStatus() {
    const revision = this.semanticRevision();
    if (!revision) {
      return { ...this.indexBuild, status: this.indexBuild?.status || 'unavailable', semanticRevision: null, reason: 'semantic_index_not_built' };
    }
    const one = (sql) => Number(this.db.prepare(sql).get().n);
    const agentTools = this.semantic?.gui.coverage || null;
    return {
      status: this.indexBuild?.status || (agentTools?.complete ? 'available' : 'partial'),
      errors: this.indexBuild?.errors || {},
      agentTools,
      panelTree: true,
      panelRowComparison: true,
      ...(this.authorObservations && { authorJudgement: this.authorObservations.status(this.activeStreamId(), this.activeSnapshot()?.revision) }),
      semanticRevision: revision,
      builtAt: getMeta(this.db, 'semanticBuiltAt'),
      groups: one('SELECT COUNT(*) AS n FROM semantic_groups'),
      bindings: one('SELECT COUNT(*) AS n FROM semantic_bindings'),
      resolvedBindings: one("SELECT COUNT(*) AS n FROM semantic_bindings WHERE binding_status = 'resolved'"),
      partitions: one('SELECT COUNT(*) AS n FROM semantic_partitions'),
      regions: one('SELECT COUNT(*) AS n FROM semantic_regions'),
      memberships: one('SELECT COUNT(*) AS n FROM semantic_memberships'),
      sources: one('SELECT COUNT(*) AS n FROM semantic_sources'),
      scriptedGuis: one('SELECT COUNT(*) AS n FROM semantic_scripted_guis'),
      stats: getMeta(this.db, 'semanticStats') ? JSON.parse(getMeta(this.db, 'semanticStats')) : null,
    };
  }

  async enginePanelPage(params, kind) {
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const streamId = stream.stream_id;
    const latest = this.latestRevision(streamId);
    const revision = params.snapshotRevision == null ? latest : Number(params.snapshotRevision);
    const snapshot = this.db.prepare('SELECT * FROM snapshots WHERE stream_id = ? AND revision = ?')
      .get(streamId, Number.isSafeInteger(revision) ? revision : null);
    if (!snapshot) return { error: 'snapshot_not_found', streamId, snapshotRevision: revision };
    const pruned = this.history?.prunedError(streamId, revision);
    if (pruned) return pruned;
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const subjects = normalizeList(params.subjectId);
    const subjectId = subjects[0] || (snapshot.player_tag ? 'country:' + snapshot.player_tag : null);
    const telemetry = snapshot.source_file === 'game.log';
    const world = subjectId === 'global' && telemetry;
    const tag = world ? snapshot.player_tag : /^country:([A-Z0-9_]+)$/i.exec(subjectId || '')?.[1].toUpperCase();
    if (subjects.length > 1 || params.regionId || params.partitionId || (!tag && subjectId !== 'global')
      || params.bindingId || params.saveSection) return { error: 'bad_filter', field: 'subjectId' };
    const prefix = 'engine:';
    const groupId = params.groupId || null;
    if ((kind === 'reading' && !groupId) || (groupId && !groupId.startsWith(prefix))) return { error: 'group_not_found' };
    const hash = hashFilter({ streamId, revision, kind, subjectId, groupId, q: params.q, fieldId: params.fieldId });
    const cursor = params.cursor ? decodeCursor(params.cursor) : null;
    if (params.cursor && (cursor?.t !== 'engine-panel' || cursor.h !== hash
      || !Number.isSafeInteger(cursor.a) || cursor.a < 0)) return { error: 'invalid_cursor' };

    const playset = this.playset?.playsetId === stream.playset_id ? this.playset : null;
    const telemetryBatch = telemetry ? JSON.parse(snapshot.sections_json || '[]').find((section) => section.key === 'telemetry') : null;
    const report = tag ? await this.enginePanels.read({
      snapshot, tag, playset, language: stream.language || this.config.language || 'english',
      logLines: telemetry ? this.engineLogLines(snapshot, telemetryBatch) : null,
      ownedStates: telemetry ? null : () => this.engineOwnedStates(streamId, revision, tag),
    }) : { status: 'unavailable', reason: 'no_global_save_model_from_author' };
    const { sections = {}, labels = {}, status, reason, detail, asOf: date, toolVersion, input, definitions } = report;
    const namesOf = (field, value) => {
      const entries = new Map();
      const visit = (item) => {
        if (Array.isArray(item)) {
          for (const child of item) visit(child);
        } else if (item && typeof item === 'object') {
          for (const [key, child] of Object.entries(item)) {
            visit(key);
            visit(child);
          }
        } else if (typeof item === 'string') {
          for (const key of [item, item + '_desc']) {
            if (Object.hasOwn(labels, key)) entries.set(key, labels[key]);
          }
        }
      };
      visit(field);
      visit(value);
      return entries.size ? Object.fromEntries(entries) : undefined;
    };
    const id = (name) => prefix + name;
    const q = (params.q || '').toLowerCase();
    const groupNames = Object.keys(sections).filter((name) => (!world || name === 'world')
      && (!groupId || id(name) === groupId) && (!q || name.includes(q) || ENGINE_LABELS[name]?.includes(q)));
    if (groupId && report.sections && !groupNames.length) {
      return { error: 'group_not_found', groupId };
    }
    const items = [];
    for (const name of groupNames) {
      const section = sections[name];
      const nameId = id(name);
      const entries = Object.entries(section.values);
      if (kind === 'group') {
        items.push({ groupId: nameId, parentGroupId: null, displayName: ENGINE_LABELS[name] || name,
          elementName: name, elementType: 'engine_section', titleSource: 'live_tools', scope: world ? 'global' : 'country',
          tier: 'main', orderIndex: items.length, fields: entries.length, records: entries.length,
          readings: { streamId, snapshotRevision: revision, subjectId, groupId: nameId },
          availability: { status: entries.length ? 'observed' : 'unobserved', defined: true, applicable: true,
            observed: entries.length > 0, reason: section.reason || null },
          sources: section.sources });
        continue;
      }
      for (const [field, value] of entries) {
        const fieldId = nameId + '.' + field;
        if (params.fieldId && params.fieldId !== fieldId) continue;
        const [source, info] = Object.entries(section.sources).find(([, ref]) => ref.fields.includes(field)) || [];
        items.push({ recordId: subjectId + ':' + fieldId, subjectId, fieldId, keyRaw: field, groupIds: [nameId],
          tier: 'main', entryOrdinal: 0, bindingIds: [], source: source || null,
          gameTime: info?.as_of || date, observedAt: snapshot.observed_at,
          value: { type: value === null ? 'null' : typeof value, text: value == null ? null
            : typeof value === 'object' ? JSON.stringify(value) : String(value), json: value, raw: null, status: 'present',
          labels: namesOf(field, value) },
          content: snapshot.raw_save_content_id ? { contentId: snapshot.raw_save_content_id } : null });
      }
    }
    const offset = cursor?.a || 0;
    const page = items.slice(offset, offset + limit.value);
    const next = offset + page.length;
    const hasMore = next < items.length;
    return { protocolVersion: 2, streamId, snapshotRevision: revision, kind, source: 'engine', subjectId,
      coverage: { status, reason: reason || null, detail: detail || null, asOf: date || null, toolVersion: toolVersion || null, input: input || null,
        definitions: definitions || null,
        ...(telemetryBatch?.skippedKinds?.length ? { skippedKinds: telemetryBatch.skippedKinds } : {}) },
      total: items.length, items: page, pageSize: limit.value, hasMore,
      nextCursor: hasMore ? encodeCursor({ t: 'engine-panel', h: hash, a: next }) : null };
  }

  engineOwnedStates(streamId, revision, tag) {
    const at = asOf(null, revision, null);
    const rows = this.db.prepare('SELECT subject_id FROM readings WHERE stream_id = ? AND subject_id >= ? AND subject_id < ?'
      + ' AND field_id = ? AND value_text = ? AND ' + at.sql)
      .all(streamId, 'state:', 'state;', 'state.owner', tag, ...at.args);
    return new Set(rows.map(({ subject_id }) => subject_id.slice('state:'.length)));
  }

  *engineLogLines(snapshot, batch) {
    if (!batch) return;
    const skipped = new Set(batch.skippedKinds || []);
    const cutoff = batch.throughRawEnd == null ? 'observed_at <= ?' : 'raw_end <= ?';
    const rows = this.db.prepare("SELECT content_id, json_extract(payload_json, '$.companion.kind') AS kind"
      + " FROM events WHERE stream_id = ? AND log_generation = ? AND category = 'telemetry' AND " + cutoff
      + " AND json_extract(payload_json, '$.companion.n') = ? ORDER BY seq")
      .all(snapshot.stream_id, batch.logGeneration, batch.throughRawEnd ?? snapshot.observed_at, batch.n);
    for (const row of rows) {
      if (skipped.has(row.kind)) continue;
      const raw = this.content.read(row.content_id);
      if (!raw) throw new Error('该遥测批次的原始日志缺失');
      yield raw;
    }
  }

  async savePanelGroups(params) {
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const streamId = stream.stream_id;
    const latest = this.latestRevision(streamId);
    const revision = params.snapshotRevision == null ? latest : Number(params.snapshotRevision);
    if (!Number.isSafeInteger(revision) || !this.db.prepare('SELECT 1 FROM snapshots WHERE stream_id = ? AND revision = ?').get(streamId, revision)) {
      return { error: 'snapshot_not_found', streamId, snapshotRevision: revision };
    }
    const pruned = this.history?.prunedError(streamId, revision);
    if (pruned) return pruned;
    const scope = this.resolveScope(params);
    if (scope.error) return scope;
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const subjects = this.scopeSql(scope);
    const hash = hashFilter({ streamId, revision, scope, q: params.q || null });
    let after = '';
    if (params.cursor) {
      const cursor = decodeCursor(params.cursor);
      if (!cursor || cursor.t !== 'save-panels' || cursor.h !== hash) return { error: 'invalid_cursor' };
      after = cursor.a;
    }
    const counts = await this.savePanelCounts(streamId, revision, subjects);
    if (counts.pruned) return this.history.prunedError(streamId, revision);
    if (counts.error) return counts;
    const groups = counts.items.map((section) => ({ groupId: 'save:' + section.id, parentGroupId: null,
      displayName: this.loc?.lookup(section.name.replaceAll(' ', '_'), null, stream.playset_id)?.display_text || section.name,
      elementName: section.id, elementType: 'save_section', titleSource: 'save_section',
      scope: scopeForSubject(params.subjectId) || 'all', tier: 'main', orderIndex: 0,
      fields: section.fields, records: section.records,
      readings: { streamId, snapshotRevision: revision, subjectId: params.subjectId || null, partitionId: scope.partitionId,
        regionId: scope.regionId, saveSection: section.id } }));
    const q = String(params.q || '').toLowerCase();
    const ordered = groups.filter((group) => !q || group.elementName.toLowerCase().includes(q)
      || group.displayName.toLowerCase().includes(q)).sort((a, b) => a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0);
    const start = ordered.findIndex((group) => group.groupId > after);
    const page = start < 0 ? [] : ordered.slice(start, start + limit.value);
    const hasMore = start >= 0 && start + page.length < ordered.length;
    return { protocolVersion: 2, streamId, snapshotRevision: revision, semanticRevision: this.semanticRevision(),
      kind: 'group', source: 'save', total: ordered.length, pageSize: limit.value,
      items: page.map((group, i) => ({ ...group, orderIndex: start + i, availability: {
        status: 'observed', defined: true, applicable: true, observed: true, observedFields: group.fields, observedRecords: group.records,
      } })), hasMore, nextCursor: hasMore ? encodeCursor({ t: 'save-panels', h: hash, a: page.at(-1).groupId }) : null };
  }

  savePanelCounts(streamId, revision, subjects) {
    const key = hashFilter({ streamId, revision, subjects });
    if (this._savePanelCounts?.key === key) return this._savePanelCounts.result;
    if (this._savePanelJobs.has(key)) return this._savePanelJobs.get(key);
    const job = new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'savePanelsWorker.js'), {
        workerData: { dbFile: this.config.dbFile, streamId, revision, subjects },
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'HOI4_BRIDGE_TOKEN')),
      });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('存档分组读取进程提前退出')));
    }).then((result) => {
      if (result.items) this._savePanelCounts = { key, result };
      return result;
    }).catch((error) => {
      this.log('存档分组读取失败 ' + error.message);
      return { error: 'save_panel_groups_failed' };
    }).finally(() => this._savePanelJobs.delete(key));
    this._savePanelJobs.set(key, job);
    return job;
  }

  semantics(params = {}) {
    if (params.kind === 'group' && params.source === 'engine') return this.enginePanelPage(params, 'group');
    if (params.kind === 'group' && params.source === 'save') return this.savePanelGroups(params);
    if (!this.semantic) return { error: 'not_ready', reason: 'semantic_index_not_ready' };
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const semanticRevision = this.semanticRevision();
    if (params.semanticRevision && params.semanticRevision !== semanticRevision) {
      return { error: 'stale_semantic_revision', expected: semanticRevision, received: params.semanticRevision };
    }
    const kind = params.kind;
    if (!['partition', 'region', 'membership', 'group', 'binding'].includes(kind)) {
      return { error: 'invalid_semantic_kind', allowed: ['partition', 'region', 'membership', 'group', 'binding'] };
    }
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const snapshotRevision = params.snapshotRevision != null ? Number(params.snapshotRevision) : this.latestRevision(stream.stream_id);
    if (params.snapshotRevision != null && (!Number.isSafeInteger(snapshotRevision) || !this.db.prepare('SELECT 1 AS ok FROM snapshots WHERE stream_id = ? AND revision = ?').get(stream.stream_id, snapshotRevision))) {
      return { error: 'snapshot_not_found', streamId: stream.stream_id, snapshotRevision };
    }
    const pruned = this.history && params.snapshotRevision != null ? this.history.prunedError(stream.stream_id, snapshotRevision) : null;
    const compareFrom = params.compareFromRevision == null ? null : Number(params.compareFromRevision);
    if (compareFrom !== null && (kind !== 'binding' || !params.groupId || !params.subjectId ||
      !Number.isSafeInteger(compareFrom) || compareFrom < 1 || compareFrom >= snapshotRevision ||
      !this.db.prepare('SELECT 1 FROM snapshots WHERE stream_id = ? AND revision = ?').get(stream.stream_id, compareFrom))) {
      return { error: 'invalid_revision' };
    }
    if (pruned && compareFrom === null) return pruned;
    const filter = {
      s: stream.stream_id,
      sr: semanticRevision,
      k: kind,
      p: params.partitionId || null,
      r: params.regionId || null,
      sub: params.subjectId || null,
      g: params.groupId || null,
      pg: params.parentGroupId || null,
      ancestor: params.ancestorGroupId || null,
      f: params.fieldId || null,
      q: params.q || null,
      t: params.tier || null,
      ia: params.includeNonApplicable === true || params.includeNonApplicable === 'true',
      rev: snapshotRevision,
      ...(compareFrom !== null ? { compareFrom } : {}),
    };
    const filterHash = hashFilter(filter);
    let after = null;
    if (params.cursor) {
      const c = decodeCursor(params.cursor);
      if (!c || c.t !== `semantics:${kind}` || c.h !== filterHash) return { error: 'invalid_cursor' };
      after = c.a;
      if (['group', 'binding'].includes(kind)
          && (!Array.isArray(after) || !Number.isSafeInteger(after[0]) || typeof after[1] !== 'string')) return { error: 'invalid_cursor' };
    }
    const semanticContext = params.subjectId && (kind === 'group' || kind === 'binding')
      ? this.semanticReadingContext(stream, snapshotRevision, params.subjectId, kind === 'binding' || params.groupId ? 2 : 0, !pruned) : null;
    const earlierContext = compareFrom !== null && !this.history?.prunedError(stream.stream_id, compareFrom)
      ? this.semanticReadingContext(stream, compareFrom, params.subjectId, 2) : null;
    if (kind === 'membership' && params.subjectId && /^country:[A-Z0-9_]+$/i.test(params.subjectId)) {
      return this.countryHoldings({ ...params, streamId: stream.stream_id, snapshotRevision, semanticRevision, filterHash, after, limit });
    }
    const q = params.q ? `%${params.q}%` : null;
    if (kind === 'partition') {
      const where = [];
      const args = [];
      if (q) {
        where.push('(partition_id LIKE ? OR display_name LIKE ?)');
        args.push(q, q);
      }
      if (after) {
        where.push('partition_id > ?');
        args.push(after);
      }
      const baseWhere = after ? where.slice(0, -1) : where.slice();
      const baseArgs = after ? args.slice(0, -1) : args.slice();
      const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM semantic_partitions${baseWhere.length ? ` WHERE ${baseWhere.join(' AND ')}` : ''}`).get(...baseArgs).n);
      const rows = this.db.prepare(`SELECT * FROM semantic_partitions${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY partition_id LIMIT ?`).all(...args, limit.value + 1);
      const page = rows.slice(0, limit.value);
      page.hasMore = rows.length > limit.value;
      return this.semanticPage(kind, stream.stream_id, semanticRevision, snapshotRevision, page.map((r) => ({
        partitionId: r.partition_id,
        displayName: r.display_name,
        scope: r.scope,
        status: r.status,
        sourceRefs: JSON.parse(r.source_refs_json),
      })), total, limit, page, hasMore => hasMore ? encodeCursor({ t: 'semantics:partition', h: filterHash, a: page[page.length - 1].partition_id }) : null);
    }
    if (kind === 'region') {
      const where = [];
      const args = [];
      if (params.partitionId) {
        where.push('partition_id = ?');
        args.push(params.partitionId);
      }
      if (params.regionId) {
        where.push('region_id = ?');
        args.push(params.regionId);
      }
      if (params.parentRegionId) {
        where.push('parent_region_id = ?');
        args.push(params.parentRegionId);
      }
      if (params.subjectId) {
        where.push('subject_id = ?');
        args.push(params.subjectId);
      }
      if (q) {
        where.push('(region_id LIKE ? OR display_name LIKE ?)');
        args.push(q, q);
      }
      if (after) {
        where.push('(partition_id || char(0) || region_id) > ?');
        args.push(after);
      }
      const baseWhere = after ? where.slice(0, -1) : where.slice();
      const baseArgs = after ? args.slice(0, -1) : args.slice();
      const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM semantic_regions${baseWhere.length ? ` WHERE ${baseWhere.join(' AND ')}` : ''}`).get(...baseArgs).n);
      const rows = this.db.prepare(`SELECT * FROM semantic_regions${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY partition_id, region_id LIMIT ?`).all(...args, limit.value + 1);
      const page = rows.slice(0, limit.value);
      page.hasMore = rows.length > limit.value;
      return this.semanticPage(kind, stream.stream_id, semanticRevision, snapshotRevision, page.map((r) => ({
        partitionId: r.partition_id,
        regionId: r.region_id,
        parentRegionId: r.parent_region_id,
        displayName: r.display_name,
        subjectId: r.subject_id,
        relation: r.relation,
        aliases: r.aliases_json ? JSON.parse(r.aliases_json) : [],
        sourceRefs: JSON.parse(r.source_refs_json),
      })), total, limit, page, hasMore => hasMore ? encodeCursor({ t: 'semantics:region', h: filterHash, a: `${page[page.length - 1].partition_id}\u0000${page[page.length - 1].region_id}` }) : null);
    }
    if (kind === 'membership') {
      const where = [];
      const args = [];
      if (params.partitionId) {
        where.push('partition_id = ?');
        args.push(params.partitionId);
      }
      if (params.regionId) {
        where.push('region_id = ?');
        args.push(params.regionId);
      }
      if (params.subjectId) {
        where.push('member_subject_id = ?');
        args.push(params.subjectId);
      }
      if (after) {
        where.push('(partition_id || char(0) || region_id || char(0) || member_subject_id || char(0) || relation) > ?');
        args.push(after);
      }
      const baseWhere = after ? where.slice(0, -1) : where.slice();
      const baseArgs = after ? args.slice(0, -1) : args.slice();
      const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM semantic_memberships${baseWhere.length ? ` WHERE ${baseWhere.join(' AND ')}` : ''}`).get(...baseArgs).n);
      const rows = this.db.prepare(`SELECT * FROM semantic_memberships${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY partition_id, region_id, member_subject_id, relation LIMIT ?`).all(...args, limit.value + 1);
      const page = rows.slice(0, limit.value);
      page.hasMore = rows.length > limit.value;
      return this.semanticPage(kind, stream.stream_id, semanticRevision, snapshotRevision, page.map((r) => ({
        partitionId: r.partition_id,
        regionId: r.region_id,
        subjectId: r.member_subject_id,
        memberSubjectId: r.member_subject_id,
        relation: r.relation,
        sourceRefs: JSON.parse(r.source_refs_json),
      })), total, limit, page, hasMore => hasMore ? encodeCursor({ t: 'semantics:membership', h: filterHash, a: `${page[page.length - 1].partition_id}\u0000${page[page.length - 1].region_id}\u0000${page[page.length - 1].member_subject_id}\u0000${page[page.length - 1].relation}` }) : null);
    }
    if (kind === 'group') {
      const where = [];
      const args = [];
      const subjectScope = scopeForSubject(semanticContext?.requested);
      const includeNonApplicable = filter.ia;
      if (subjectScope && !includeNonApplicable) {
        where.push("(scope = ? OR scope = 'all' OR scope = 'global')");
        args.push(subjectScope);
        if (semanticContext.requested !== semanticContext.player) {
          where.push("json_extract(source_refs_json, '$[0].playerScope') IS NOT 1");
        }
      }
      if (params.groupId) {
        where.push('group_id = ?');
        args.push(params.groupId);
      }
      if (params.parentGroupId) {
        where.push('parent_group_id = ?');
        args.push(params.parentGroupId);
      }
      if (params.ancestorGroupId) {
        where.push(`group_id IN (
          WITH RECURSIVE descendants(group_id) AS (
            SELECT group_id FROM semantic_groups WHERE parent_group_id = ?
            UNION ALL SELECT g.group_id FROM semantic_groups g JOIN descendants d ON g.parent_group_id = d.group_id
          ) SELECT group_id FROM descendants)`);
        args.push(params.ancestorGroupId);
      }
      if (params.tier) {
        where.push('tier = ?');
        args.push(params.tier);
      }
      if (q) {
        where.push(`group_id IN (
          WITH RECURSIVE matches(group_id) AS (
            SELECT g.group_id FROM semantic_groups g
            WHERE g.group_id LIKE ? OR g.display_name LIKE ? OR g.element_name LIKE ?
              OR EXISTS (SELECT 1 FROM semantic_bindings b WHERE b.group_id = g.group_id AND b.display_name LIKE ?)
            UNION SELECT g.parent_group_id FROM semantic_groups g JOIN matches m ON m.group_id = g.group_id
              WHERE g.parent_group_id IS NOT NULL
          ) SELECT group_id FROM matches)`);
        args.push(q, q, q, q);
      }
      if (after) {
        where.push('(order_index, group_id) > (?, ?)');
        args.push(...after);
      }
      const baseWhere = after ? where.slice(0, -1) : where.slice();
      const baseArgs = after ? args.slice(0, -2) : args.slice();
      const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM semantic_groups${baseWhere.length ? ` WHERE ${baseWhere.join(' AND ')}` : ''}`).get(...baseArgs).n);
      const rows = this.db.prepare(`SELECT * FROM semantic_groups${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY order_index, group_id LIMIT ?`).all(...args, limit.value + 1);
      const page = rows.slice(0, limit.value);
      page.hasMore = rows.length > limit.value;
      const children = new Map();
      if (semanticContext && page.length && !params.ancestorGroupId && !params.parentGroupId && params.tier === 'main') {
        const hierarchy = this.db.prepare(`WITH RECURSIVE descendants(root, id) AS (
          SELECT group_id, group_id FROM semantic_groups WHERE group_id IN (SELECT value FROM json_each(?))
          UNION ALL SELECT d.root, g.group_id FROM semantic_groups g JOIN descendants d ON g.parent_group_id=d.id
          WHERE g.scope IN (?, 'all', 'global', 'unknown')
            AND (? OR json_extract(g.source_refs_json, '$[0].playerScope') IS NOT 1)
        ) SELECT root, id FROM descendants WHERE root<>id`).all(JSON.stringify(page.map(row => row.group_id)),
          subjectScope, semanticContext.requested === semanticContext.player ? 1 : 0);
        for (const { root, id } of hierarchy) {
          if (!children.has(root)) children.set(root, []);
          children.get(root).push(id);
        }
      }
      const availability = semanticContext
        ? this.groupAvailability(semanticContext, new Set([...page.map(row => row.group_id), ...[...children.values()].flat()])) : new Map();
      const titleRow = this.db.prepare('SELECT * FROM semantic_bindings WHERE binding_id = ?');
      return this.semanticPage(kind, stream.stream_id, semanticRevision, snapshotRevision, page.map((r) => {
        const refs = JSON.parse(r.source_refs_json);
        const meta = refs[0] || {};
        const category = semanticContext?.category(meta.scriptedGuiName, meta.authorCategoryKeys);
        const visibility = semanticContext?.visibility(meta.scriptedWindowName, meta.scriptedGuiName);
        const applicable = (!subjectScope || r.scope === subjectScope || r.scope === 'all' || r.scope === 'global')
          && (!semanticContext || !meta.playerScope || semanticContext.requested === semanticContext.player)
          && category?.hidden !== true;
        let filled;
        if (semanticContext) {
          const title = meta.titleBindingId ? titleRow.get(meta.titleBindingId) : null;
          filled = title ? this.fillBinding(title, semanticContext) : { text: r.display_name, status: 'static', unresolved: [] };
        }
        const observed = availability.get(r.group_id) || { observed: false, observedBindings: 0, observedFields: 0, observedRecords: 0 };
        const descendants = (children.get(r.group_id) || []).map(id => availability.get(id));
        const subtreeObserved = observed.observedMain || descendants.some(child => child.observedMain);
        const categoryTitle = category?.categories?.length === 1
          ? semanticContext.lookup(category.categories[0].id) : null;
        const template = categoryTitle?.raw_value || (meta.titleKey && semanticContext?.lookup(meta.titleKey)?.raw_value)
          || meta.titleTemplate || semanticContext?.lookup(r.element_name)?.raw_value;
        const title = template && semanticContext ? this.fillPanelText(template, textTokens(template, semanticContext.lookup, r.scope),
          semanticContext, r.group_id, meta.playerScope) : null;
        const panelTitle = title && !title.unresolved.length ? title.text : !semanticContext ? r.display_name || null : null;
        // 适用于某类对象只是上下文。目录还需要游戏声明的入口，以及当前对象的可见性或关联数据。
        // 窗口可能只是在该观察点没有打开。已挂到游戏入口并有实际读数的组仍可查看。
        const mounted = Boolean(meta.parentWindowToken || meta.parentWindowName || meta.parentScriptedGui);
        const decisionEntry = category?.categories?.some((item) => item.visible?.state === 'true' && item.allowed?.state === 'true');
        const hasDataEvidence = subtreeObserved || observed.dataBindings > 0 || descendants.some(child => child.dataBindings > 0);
        const confirmed = visibility !== 'false' && (category ? decisionEntry
          : mounted && (visibility === 'true' || meta.nativeWindowEntry && subtreeObserved));
        const listing = !applicable ? 'excluded'
          : confirmed && (hasDataEvidence || panelTitle) ? 'available' : 'unconfirmed';
        const status = !semanticContext ? 'defined' : !applicable ? 'defined_not_applicable' : observed.observed ? 'observed' : 'applicable_no_readings';
        return {
          groupId: r.group_id,
          parentGroupId: r.parent_group_id,
          scope: r.scope,
          displayName: r.display_name,
          elementName: r.element_name,
          elementType: r.element_type,
          tier: r.tier,
          visibilityStatus: r.visibility_status,
          sourceRefs: refs,
          orderIndex: r.order_index,
          titleSource: meta.titleSource || null,
          panelTitle,
          ...(title?.unresolved.some(token => token.reason === 'author_observation_pending') ? { titlePending: true } : {}),
          titleBindingId: meta.titleBindingId || null,
          contextType: meta.contextType || null,
          playerScope: Boolean(meta.playerScope),
          parentWindowToken: meta.parentWindowToken || null,
          parentWindowName: meta.parentWindowName || null,
          parentScriptedGui: meta.parentScriptedGui || null,
          ...(semanticContext ? { filled } : {}),
          availability: {
            defined: true,
            applicable,
            listing,
            ...(visibility ? { authorVisibility: visibility } : {}),
            ...(category ? { authorCategory: category } : {}),
            observed: observed.observed,
            ...(subtreeObserved && !observed.observedMain ? { observedInSubgroups: true } : {}),
            status,
            observedBindings: observed.observedBindings,
            observedFields: observed.observedFields,
            observedRecords: observed.observedRecords,
          },
        };
      }), total, limit, page, hasMore => hasMore ? encodeCursor({ t: 'semantics:group', h: filterHash, a: [page.at(-1).order_index, page.at(-1).group_id] }) : null);
    }

    // binding
    const where = [];
    const args = [];
    const scope = scopeForSubject(semanticContext?.requested);
    if (scope && !filter.ia) {
      where.push(params.groupId ? "(b.scope = ? OR b.scope IN ('all', 'global', 'unknown'))"
        : "(b.scope = ? OR b.scope IN ('all', 'global'))");
      args.push(scope);
      if (semanticContext.requested !== semanticContext.player) {
        where.push("json_extract(b.source_refs_json, '$[0].playerScope') IS NOT 1");
      }
    }
    if (params.groupId) {
      where.push(`b.group_id IN (
        WITH RECURSIVE descendants(group_id) AS (
          SELECT group_id FROM semantic_groups WHERE group_id = ?
          UNION ALL SELECT g.group_id FROM semantic_groups g JOIN descendants d ON g.parent_group_id = d.group_id
        ) SELECT group_id FROM descendants)`);
      args.push(params.groupId);
    }
    if (params.fieldId) {
      where.push('EXISTS (SELECT 1 FROM json_each(b.field_ids_json) WHERE json_each.value = ?)');
      args.push(params.fieldId);
    }
    if (params.tier) {
      where.push('b.tier = ?');
      args.push(params.tier);
    }
    if (q) {
      where.push('(b.binding_id LIKE ? OR b.display_name LIKE ? OR b.field_ids_json LIKE ?)');
      args.push(q, q, q);
    }
    if (after) {
      where.push('(b.order_index, b.binding_id) > (?, ?)');
      args.push(...after);
    }
    const baseWhere = after ? where.slice(0, -1) : where.slice();
      const baseArgs = after ? args.slice(0, -2) : args.slice();
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM semantic_bindings b${baseWhere.length ? ` WHERE ${baseWhere.join(' AND ')}` : ''}`).get(...baseArgs).n);
    const rows = this.db.prepare(`SELECT b.* FROM semantic_bindings b${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY b.order_index, b.binding_id LIMIT ?`).all(...args, limit.value + 1);
    const page = rows.slice(0, limit.value);
    page.hasMore = rows.length > limit.value;
    return this.semanticPage(kind, stream.stream_id, semanticRevision, snapshotRevision, page.map((r) => {
      const item = this.bindingItem(r, semanticContext, compareFrom !== null);
      if (compareFrom === null || !item.tokens.length) return item;
      const next = item.filled;
      const { source, slots, ...filled } = next;
      const earlier = earlierContext ? this.fillBinding(r, earlierContext, item.sourceRefs, true) : null;
      item.filled = filled;
      item.comparison = { fromRevision: compareFrom, toRevision: snapshotRevision,
        ...compareFilledText(earlier, next, semanticContext.requested) };
      return item;
    }), total, limit, page, hasMore => hasMore ? encodeCursor({ t: 'semantics:binding', h: filterHash, a: [page.at(-1).order_index, page.at(-1).binding_id] }) : null);
  }

  bindingItem(r, context, compare = false) {
    const refs = JSON.parse(r.source_refs_json);
    const tokens = JSON.parse(r.tokens_json);
    return {
      bindingId: r.binding_id,
      groupId: r.group_id,
      fieldIds: JSON.parse(r.field_ids_json),
      displayName: r.display_name,
      scope: r.scope,
      expression: r.expression,
      format: r.format,
      unit: r.unit,
      tier: r.tier,
      bindingStatus: r.binding_status,
      elementName: r.element_name,
      elementType: r.element_type,
      property: r.property,
      sourceRefs: refs,
      orderIndex: r.order_index,
      parentBindingId: r.parent_binding_id,
      text: r.template,
      tokens,
      ...(context ? { filled: this.fillBinding(r, context, refs, compare && tokens.length > 0) } : {}),
    };
  }

  semanticPage(kind, streamId, semanticRevision, snapshotRevision, items, total, limit, page, cursorFn) {
    const hasMore = Boolean(page.hasMore);
    return {
      protocolVersion: 2,
      streamId,
      semanticRevision,
      snapshotRevision,
      kind,
      total,
      pageSize: limit.value,
      items,
      hasMore,
      nextCursor: hasMore && page.length ? cursorFn(true) : null,
    };
  }

  semanticReadingContext(stream, revision, selectedSubject, priority, allowValues = true) {
    const streamId = stream.stream_id;
    const requested = String(selectedSubject).replace(/^country:(.+)$/i, (_, tag) => 'country:' + tag.toUpperCase());
    const player = revision == null ? null : this.db.prepare('SELECT player_tag FROM snapshots WHERE stream_id = ? AND revision = ?')
      .get(streamId, revision)?.player_tag;
    const condition = asOf(null, revision, this.latestRevision(streamId));
    const statement = this.db.prepare(
      'SELECT record_id, value_text FROM readings WHERE stream_id = ? AND subject_id = ? AND field_id = ? AND ' + condition.sql
    );
    const values = new Map();
    const localisation = new Map();
    const queue = stream.playset_id === this.playset?.playsetId && this.authorObservations;
    const author = allowValues && queue && revision != null && requested === 'country:' + player ? queue.job(streamId, revision) : null;
    const group = this.db.prepare('SELECT group_id, parent_group_id, element_name, source_refs_json FROM semantic_groups WHERE group_id=?');
    const windows = new Map();
    return {
      requested,
      player: player ? 'country:' + player.toUpperCase() : null,
      category: (name, declaredIds) => {
        if (!name || !author) return null;
        if (!queue.categoriesByGui) return { status: author.reason ? 'unresolved' : 'pending', reason: author.reason };
        const ids = declaredIds?.length ? new Set(declaredIds) : queue.categoriesByGui.get(name);
        if (!ids?.size) return null;
        const categories = [...ids].map(id => ({ id, ...queue.result(author, 'category', id, priority) }));
        const hidden = categories.every(item => item.visible?.state === 'false' || item.allowed?.state === 'false');
        return { hidden, status: categories.some(item => item.status === 'pending') ? 'pending'
          : categories.some(item => item.status === 'unresolved') ? 'unresolved' : 'available', categories };
      },
      visibility: (window, name) => {
        if (!author || !window || !name) return null;
        const result = queue.result(author, 'window', window, priority);
        if (result.status === 'pending') return 'pending';
        const states = new Set((result.visibility || []).filter(item => item.name === name).map(item => item.state));
        return states.size === 1 ? states.values().next().value : states.size ? 'unresolved' : null;
      },
      scripted: (groupId, expression, authorWindows = []) => {
        if (!author) return {};
        const queried = new Set();
        for (const name of authorWindows) {
          queried.add(name);
          const result = queue.result(author, 'window', name, priority);
          if (Object.hasOwn(result.values || {}, expression)) return { value: result.values[expression] };
          if (result.status === 'pending') return { reason: 'author_observation_pending' };
        }
        if (!windows.has(groupId)) {
          const linked = new Set();
          for (let row = group.get(groupId); row; row = row.parent_group_id ? group.get(row.parent_group_id) : null) {
            const meta = JSON.parse(row.source_refs_json)[0];
            if (meta?.scriptedWindowName) linked.add(meta.scriptedWindowName);
            if (row.element_name && !row.parent_group_id) linked.add(row.element_name);
          }
          windows.set(groupId, [...linked]);
        }
        const observed = windows.get(groupId).filter(name => !queried.has(name))
          .map(name => queue.result(author, 'window', name, priority));
        const matched = new Set(observed.filter(item => Object.hasOwn(item.values || {}, expression)).map(item => item.values[expression]));
        if (matched.size === 1) return { value: matched.values().next().value };
        if (matched.size > 1) return { reason: 'author_window_values_ambiguous' };
        return { reason: observed.some(item => item.status === 'pending') ? 'author_observation_pending'
          : observed.find(item => item.reason)?.reason || 'author_scripted_text_unresolved' };
      },
      lookup: (key) => {
        if (!localisation.has(key)) localisation.set(key, this.loc.lookup(key));
        return localisation.get(key);
      },
      readings: (token) => {
        if (!allowValues || !token.fieldId || revision == null) return [];
        const target = token.subjectId || requested;
        const key = target + '\u0000' + token.fieldId;
        if (!values.has(key)) values.set(key, statement.all(streamId, target, token.fieldId, ...condition.args));
        return values.get(key);
      },
    };
  }

  fillBinding(row, context, refs = JSON.parse(row.source_refs_json), capture = false) {
    if (row.template == null) return { text: row.display_name || '', status: 'static', unresolved: [] };
    return this.fillPanelText(row.template, JSON.parse(row.tokens_json), context, row.group_id, refs[0]?.playerScope, capture);
  }

  fillPanelText(template, tokens, context, groupId, playerScope, capture = false) {
    return fillText(template, tokens, context.lookup, (token) => {
      if (playerScope && context.requested !== context.player) return { reason: 'subject_not_applicable' };
      const items = context.readings(token);
      if (items.length > 1) return { reason: 'ambiguous_reading' };
      return items.length ? { value: items[0].value_text } : { reason: 'reading_unavailable' };
    }, (expression, authorWindows) => context.scripted(groupId, expression, authorWindows), capture);
  }

  groupAvailability(context, groupIds) {
    const result = new Map();
    for (const groupId of groupIds) {
      const fields = new Set();
      const records = new Set();
      let observedBindings = 0;
      let observedMain = false;
      let dataBindings = 0;
      for (const binding of this.semantic.bindingsForGroup(groupId)) {
        if (JSON.parse(binding.source_refs_json)[0]?.playerScope && context.requested !== context.player) continue;
        let observed = false;
        const tokens = JSON.parse(binding.tokens_json);
        if (!binding.parent_binding_id && tokens.some(token => token.fieldId || token.status === 'scripted_unresolved')) {
          dataBindings += 1;
        }
        for (const token of tokens) {
          const readings = context.readings(token);
          if (!readings.length) continue;
          observed = true;
          fields.add(token.fieldId);
          for (const reading of readings) records.add(reading.record_id);
        }
        if (!observed && tokens.some(token => token.status === 'scripted_unresolved')) {
          observed = Boolean(this.fillBinding(binding, context).scriptedFilled);
        }
        if (observed) {
          observedBindings += 1;
          if (!binding.parent_binding_id) observedMain = true;
        }
      }
      result.set(groupId, {
        observed: observedBindings > 0,
        observedMain,
        observedBindings,
        dataBindings,
        observedFields: fields.size,
        observedRecords: records.size,
      });
    }
    return result;
  }

  countryHoldings(params) {
    const partitionId = params.partitionId || 'state';
    const tag = String(params.subjectId).slice('country:'.length);
    const scope = partitionId === 'province' ? 'province' : 'state';
    const ownerField = scope === 'province' ? 'province.owner' : 'state.owner';
    const controllerField = scope === 'province' ? 'province.controller.effective' : 'state.controller.effective';
    // Subject range `${scope}:` … `${scope};` (';' follows ':') uses the subject index.
    const cond = asOf('r', params.snapshotRevision, this.latestRevision(params.streamId));
    const baseWhere = [
      'r.stream_id = ?',
      cond.sql,
      'r.subject_id >= ? AND r.subject_id < ?',
      'r.field_id IN (?, ?)',
      'r.value_text = ?',
    ];
    const baseArgs = [params.streamId, ...cond.args, `${scope}:`, `${scope};`, ownerField, controllerField, tag];
    const countWhere = baseWhere.slice();
    const countArgs = baseArgs.slice();
    if (params.regionId) {
      countWhere.push('r.subject_id = ?');
      countArgs.push(params.regionId);
    }
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM readings r WHERE ${countWhere.join(' AND ')}`).get(...countArgs).n);
    const where = countWhere.slice();
    const args = countArgs.slice();
    if (params.after) {
      where.push('(r.subject_id || char(0) || r.field_id) > ?');
      args.push(params.after);
    }
    const rows = this.db.prepare(`SELECT r.* FROM readings r WHERE ${where.join(' AND ')} ORDER BY r.subject_id, r.field_id LIMIT ?`).all(...args, params.limit.value + 1);
    const page = rows.slice(0, params.limit.value);
    const items = page.map((r) => {
      const owner = r.field_id === ownerField;
      return {
        partitionId,
        regionId: r.subject_id,
        subjectId: r.subject_id,
        relation: owner ? 'owner' : 'controller',
        ownerTag: owner ? tag : null,
        controllerTag: owner ? null : tag,
        snapshotRevision: params.snapshotRevision,
        sourceRefs: [{ kind: 'snapshot_reading', recordId: r.record_id, fieldId: r.field_id, contentId: r.content_id }],
      };
    });
    const hasMore = rows.length > params.limit.value;
    const last = page[page.length - 1];
    return {
      protocolVersion: 2,
      streamId: params.streamId,
      semanticRevision: params.semanticRevision,
      snapshotRevision: params.snapshotRevision,
      kind: 'membership',
      total,
      pageSize: params.limit.value,
      items,
      hasMore,
      nextCursor: hasMore ? encodeCursor({ t: 'semantics:membership', h: params.filterHash, a: `${last.subject_id}\u0000${last.field_id}` }) : null,
    };
  }

  scheduleWarm(streamId, revision, source) {
    if (this.config.precompute === false) return;
    const job = { streamId, revision, playset: this.playset };
    this.warmJobs.set(source, job);
    this.startWarm(source);
  }

  startWarm(source) {
    if (this.warming.has(source) || !this.warmJobs.has(source)) return;
    this.warming.add(source);
    setImmediate(async () => {
      const job = this.warmJobs.get(source);
      this.warmJobs.delete(source);
      try {
        if (job && this.playset === job.playset) await this.warmSnapshot(job);
      } catch (error) {
        this.log('预先计算失败 ' + error.message);
      } finally {
        this.warming.delete(source);
        this.startWarm(source);
      }
    });
  }

  async warmSnapshot(job) {
    const { streamId, revision } = job;
    if (this.latestRevision(streamId) !== revision) return;
    const snapshot = this.db.prepare('SELECT player_tag FROM snapshots WHERE stream_id = ? AND revision = ?').get(streamId, revision);
    const subjectId = snapshot?.player_tag ? 'country:' + snapshot.player_tag : null;
    const work = [];
    if (subjectId) work.push(this.enginePanelPage({ streamId, snapshotRevision: revision, subjectId, limit: 1 }, 'group'));
    if (revision > 1) {
      const pair = { streamId, fromRevision: revision - 1, toRevision: revision, limit: 1 };
      if (subjectId) work.push(this.changes({ ...pair, subjectId }));
      work.push(this.changes(pair));
    }
    await Promise.allSettled(work);
  }

  changes(params = {}) {
    if (params.groupId?.startsWith('engine:')) return this.enginePanelChanges(params);
    if (!this.changeReader) return this.changesLocal(params);
    const streamId = params.streamId || this.activeStreamId();
    if (!streamId) return this.changesLocal(params);
    const latest = this.latestRevision(streamId);
    const fromRevision = params.fromRevision ?? (latest == null ? null : Math.max(1, latest - 1));
    const toRevision = params.toRevision ?? latest;
    if (fromRevision == null || toRevision == null) return this.changesLocal(params);
    const pinned = { ...params, streamId, fromRevision, toRevision };
    if (this.history?.endpoints(streamId, Number(fromRevision), Number(toRevision))) return this.changesLocal(pinned);
    return this.changeReader.read(pinned, this.semanticRevision())
      .then((result) => result.needsArchive ? this.changesLocal(pinned) : result)
      .catch((error) => ({ error: 'change_query_failed', message: error.message }));
  }

  async enginePanelChanges(params) {
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const streamId = stream.stream_id;
    const semanticRevision = this.semanticRevision();
    if (params.semanticRevision && params.semanticRevision !== semanticRevision) {
      return { error: 'stale_semantic_revision', expected: semanticRevision, received: params.semanticRevision };
    }
    const latest = this.latestRevision(streamId);
    const fromRevision = Number(params.fromRevision ?? (latest == null ? null : Math.max(1, latest - 1)));
    const toRevision = Number(params.toRevision ?? latest);
    if (!Number.isSafeInteger(fromRevision) || !Number.isSafeInteger(toRevision) || fromRevision < 1 || fromRevision > toRevision) {
      return { error: 'invalid_revision' };
    }
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const { subjectId, groupId, fieldId } = params;
    const hash = hashFilter({ streamId, fromRevision, toRevision, subjectId, groupId, fieldId });
    const cursor = params.cursor ? decodeCursor(params.cursor) : null;
    if (params.cursor && (cursor?.t !== 'engine-panel-changes' || cursor.h !== hash || !Number.isSafeInteger(cursor.a) || cursor.a < 0)) {
      return { error: 'invalid_cursor' };
    }
    const read = async (snapshotRevision) => {
      const rows = new Map();
      let cursor = null;
      do {
        const response = await this.enginePanelPage({ ...params, streamId, snapshotRevision, fieldId: undefined, cursor }, 'reading');
        if (response.error) return response;
        if (!['available', 'partial'].includes(response.coverage.status)) return { rows, unavailable: true };
        for (const entry of response.items) rows.set(entry.fieldId, entry);
        cursor = response.nextCursor;
      } while (cursor);
      return { rows };
    };
    const [from, to] = await Promise.all([read(fromRevision), read(toRevision)]);
    if (from.error || to.error) return from.error ? from : to;
    const missing = from.unavailable || to.unavailable || !from.rows.size || !to.rows.size;
    const reportEnd = (entry) => entry ? { ...entry.value, observedAt: entry.observedAt } : null;
    const items = [];
    if (!missing && fromRevision !== toRevision) for (const field of [...new Set([...from.rows.keys(), ...to.rows.keys()])].sort()) {
      if (fieldId && fieldId !== field) continue;
      const a = from.rows.get(field);
      const b = to.rows.get(field);
      if (a && b && a.value.type === b.value.type && a.value.text === b.value.text) continue;
      const changeType = !a ? 'added' : !b ? 'removed' : 'modified';
      const delta = a && b && a.value.type === 'number' && b.value.type === 'number'
        ? exactDelta(a.value.text, b.value.text) : { text: null, status: changeType === 'modified' ? 'not_numeric' : changeType };
      items.push({ changeId: 'chg_' + hashFilter([hash, field]), changeType, subjectId: (b || a).subjectId,
        fieldId: field, displayName: (b || a).keyRaw, entryOrdinal: 0, bindingIds: [], groupIds: [groupId], tier: 'main',
        old: reportEnd(a), new: reportEnd(b), delta: delta.text, deltaStatus: delta.status,
        evidence: { kind: 'author_report_diff', fromRevision, toRevision, causalEvidence: 'time_only_no_causal_claim' } });
    }
    const offset = cursor?.a || 0;
    const page = items.slice(offset, offset + limit.value);
    const hasMore = offset + page.length < items.length;
    return { protocolVersion: 2, streamId, semanticRevision, fromRevision, toRevision, total: items.length,
      coverage: { status: missing ? 'engine_panel_endpoint_unavailable' : 'complete' }, items: page, pageSize: limit.value, hasMore,
      nextCursor: hasMore ? encodeCursor({ t: 'engine-panel-changes', h: hash, a: offset + page.length }) : null };
  }

  changesLocal(params = {}) {
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const streamId = stream.stream_id;
    const semanticRevision = this.semanticRevision();
    if (params.semanticRevision && params.semanticRevision !== semanticRevision) {
      return { error: 'stale_semantic_revision', expected: semanticRevision, received: params.semanticRevision };
    }
    const latest = this.latestRevision(streamId);
    const fromRevision = params.fromRevision != null ? Number(params.fromRevision) : (latest != null ? Math.max(1, latest - 1) : null);
    const toRevision = params.toRevision != null ? Number(params.toRevision) : latest;
    if (!Number.isSafeInteger(fromRevision) || !Number.isSafeInteger(toRevision)) return { error: 'invalid_revision' };
    const fromExists = this.db.prepare('SELECT observed_at, source_file FROM snapshots WHERE stream_id = ? AND revision = ?').get(streamId, fromRevision);
    const toExists = this.db.prepare('SELECT observed_at, source_file FROM snapshots WHERE stream_id = ? AND revision = ?').get(streamId, toRevision);
    if (!fromExists || !toExists) return { error: 'snapshot_not_found', streamId, fromRevision, toRevision };
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const subjectIds = normalizeList(params.subjectId);
    const scope = this.resolveScope(params);
    if (scope.error) return scope;
    const groupId = params.groupId ? String(params.groupId) : null;
    let groupBindings = null;
    let group = null;
    if (groupId) {
      if (!this.semantic) return { error: 'not_ready', reason: 'semantic_index_not_ready' };
      group = this.db.prepare('SELECT group_id, display_name FROM semantic_groups WHERE group_id = ?').get(groupId);
      if (!group) return { error: 'group_not_found', groupId: params.groupId };
      groupBindings = this.semantic.bindingsForGroup(groupId);
      if (!groupBindings.length) groupBindings = [];
    }
    const fieldIds = new Set();
    const fieldPatterns = new Set();
    if (groupBindings) {
      for (const b of groupBindings) {
        let ids = [];
        try {
          ids = JSON.parse(b.field_ids_json);
        } catch {
          ids = [];
        }
        for (const f of ids) {
          fieldIds.add(f);
          if (b.binding_status === 'dynamic_index' && String(b.expression || '').includes('^')) {
            const name = f.slice(f.lastIndexOf('.') + 1);
            const base = name.split('^')[0];
            fieldPatterns.add(`${f.slice(0, f.lastIndexOf('.') + 1)}${base}^%`);
          }
        }
      }
    }
    let fieldCoverage = null;
    const fieldKinds = new Set();
    if (params.fieldId) {
      const requestedField = String(params.fieldId);
      const kind = isFieldKind(requestedField);
      if (groupId) {
        const exact = fieldIds.has(requestedField) || (kind && [...fieldIds].some((id) => fieldKind(id) === requestedField));
        const patterned = [...fieldPatterns].some((pattern) => requestedField.startsWith(pattern.slice(0, -1)));
        if (!exact && !patterned) fieldCoverage = 'field_not_in_group';
        fieldIds.clear();
        fieldPatterns.clear();
      }
      if (kind) fieldKinds.add(requestedField);
      else fieldIds.add(requestedField);
    }
    if (groupId && !fieldIds.size && !fieldPatterns.size && !fieldKinds.size && !fieldCoverage) fieldCoverage = 'group_has_no_bindings';

    const filter = {
      s: streamId,
      fr: fromRevision,
      tr: toRevision,
      sr: semanticRevision,
      sub: subjectIds.slice().sort(),
      sp: scope.subjectPrefix,
      p: scope.partitionId,
      r: scope.regionId,
      g: groupId,
      f: params.fieldId || null,
      fd: [...fieldIds].sort(),
      fp: [...fieldPatterns].sort(),
    };
    const cacheKey = hashFilter(params.saveSection ? { ...filter, section: params.saveSection } : filter);
    const filterHash = params.groupBy ? hashFilter({ cacheKey, groupBy: params.groupBy }) : cacheKey;
    let after = null;
    if (params.cursor) {
      const c = decodeCursor(params.cursor);
      if (!c || c.t !== 'changes' || c.h !== filterHash) return { error: 'invalid_cursor' };
      after = c.a;
    }
    const filters = {
      subjectId: subjectIds,
      groupId,
      fieldId: params.fieldId || null,
      saveSection: params.saveSection || null,
      partitionId: scope.partitionId,
      regionId: scope.regionId,
    };
    const scopeInfo = {
      status: scope.empty ? 'empty' : 'resolved',
      partitionId: scope.partitionId,
      regionId: scope.regionId,
      subjectCount: scope.subjectIds.length || (scope.subjectPrefix ? null : 0),
      subjectPrefix: scope.subjectPrefix,
    };
    const coverage = {
      status: fieldCoverage || (scope.empty ? 'empty_scope' : 'complete'),
      groupId,
      groupDisplayName: group ? group.display_name : null,
      groupBindings: groupBindings ? groupBindings.length : 0,
      fields: fieldIds.size,
      fieldKinds: fieldKinds.size,
      dynamicPatterns: fieldPatterns.size,
    };
    const emptyResult = (status) => ({
      protocolVersion: 2,
      streamId,
      fromRevision,
      toRevision,
      semanticRevision,
      filters,
      scope: scopeInfo,
      coverage: { ...coverage, status },
      total: 0,
      pageSize: limit.value,
      items: [],
      hasMore: false,
      nextCursor: null,
      cursorState: 'complete_empty',
    });
    if (fieldCoverage) return emptyResult(fieldCoverage);
    if (scope.empty) return emptyResult('empty_scope');
    if (fromRevision === toRevision) return emptyResult('same_revision');

    const fieldClauses = [];
    const fieldArgs = [];
    if (fieldIds.size) {
      fieldClauses.push(`field_id IN (${[...fieldIds].map(() => '?').join(',')})`);
      fieldArgs.push(...fieldIds);
    }
    for (const pattern of fieldPatterns) {
      fieldClauses.push('field_id LIKE ?');
      fieldArgs.push(pattern);
    }
    for (const kind of fieldKinds) {
      const c = fieldCondition(kind);
      fieldClauses.push(c.sql);
      fieldArgs.push(...c.args);
    }
    const section = params.saveSection ? sectionFilter(String(params.saveSection)) : null;
    if (params.saveSection && !section) return { error: 'bad_filter', field: 'saveSection' };
    const fieldSql = (fieldClauses.length ? ' AND (' + fieldClauses.join(' OR ') + ')' : '') + (section ? ' AND ' + section.sql : '');
    if (section) fieldArgs.push(...section.args);
    // Across a binary/text boundary, fields the binary reader could not name appear
    // for the first time: that is a first observation, not an "added" change.
    // Across two versions of the text rules (valueCompare.readerBoundary), added,
    // removed and whole-block pairs are reader effects, not game changes.
    // A revision whose values the history retention removed (history.js): the
    // changes are worked out again from the two archived saves, both read with the
    // current rules, so there is no format or reader boundary between them.
    const history = this.history ? this.history.endpoints(streamId, fromRevision, toRevision) : null;
    if (history) {
      const side = (x) => ({ revision: x.revision, pruned: x.pruned, archived: x.archived });
      coverage.history = { status: history.recomputable ? 'recomputed_from_archived_saves' : 'unavailable', from: side(history.from), to: side(history.to) };
      if (!history.recomputable) {
        return { error: 'revision_pruned', streamId, fromRevision, toRevision, reason: 'archived_save_missing', history: coverage.history };
      }
    }
    const fromReader = snapshotReader(this.db, streamId, fromRevision);
    const toReader = snapshotReader(this.db, streamId, toRevision);
    const boundary = history ? null : readerBoundary(fromReader, toReader);
    if (boundary === 'format') coverage.formatBoundary = { from: fromReader.format, to: toReader.format, added: 'not_reported_first_observation' };
    if (boundary === 'reader') {
      coverage.readerBoundary = {
        from: fromReader.reader,
        to: toReader.reader,
        added: 'not_reported_reader_change',
        removed: 'not_reported_reader_change',
        wholeBlock: 'not_reported_reader_change',
      };
    }
    const boundaryWhere = boundary === 'format'
      ? " WHERE change_type <> 'added'"
      : boundary === 'reader'
        ? " WHERE change_type = 'modified' AND old_status IS NOT 'nested_container' AND new_status IS NOT 'nested_container'"
        : '';
    // Values are stored as version intervals, so only records whose value started
    // or ended between the two revisions can differ. Each such record is compared
    // at both ends (the net change: a value that changed and came back is none).
    // Named subjects can drive the candidate search; a partition prefix and field
    // ids only filter it (changedRecords picks the narrower path).
    const named = scope.subjectIds.length ? scope.subjectIds : null;
    const prefixWhere = named ? null : this.scopeSql(scope);
    const candidates = () => changedRecords(this.db, streamId, Math.min(fromRevision, toRevision), Math.max(fromRevision, toRevision), {
      subjectIds: named,
      filter: {
        sql: `${prefixWhere ? ` AND ${prefixWhere.clause}` : ''}${fieldSql}`,
        args: [...(prefixWhere ? prefixWhere.args : []), ...fieldArgs],
      },
    });
    const pairsSql = `pairs AS (
      SELECT cand.record_id,
             COALESCE(n.subject_id, o.subject_id) AS subject_id,
             COALESCE(n.field_id, o.field_id) AS field_id,
             COALESCE(n.entry_ordinal, o.entry_ordinal) AS entry_ordinal,
             CASE WHEN o.record_id IS NULL THEN 'added' WHEN n.record_id IS NULL THEN 'removed' ELSE 'modified' END AS change_type,
             o.value_type AS old_type, o.value_text AS old_text, o.value_json AS old_json, o.status AS old_status,
             o.content_id AS old_content_id, o.content_offset AS old_offset, o.content_length AS old_length, o.observed_at AS old_observed_at,
             n.value_type AS new_type, n.value_text AS new_text, n.value_json AS new_json, n.status AS new_status,
             n.content_id AS new_content_id, n.content_offset AS new_offset, n.content_length AS new_length, n.observed_at AS new_observed_at
      FROM cand
      LEFT JOIN readings o ON o.stream_id = ? AND o.record_id = cand.record_id AND o.revision <= ? AND (o.until_revision IS NULL OR o.until_revision > ?)
      LEFT JOIN readings n ON n.stream_id = ? AND n.record_id = cand.record_id AND n.revision <= ? AND (n.until_revision IS NULL OR n.until_revision > ?)
      WHERE (o.record_id IS NOT NULL OR n.record_id IS NOT NULL)
        AND (o.record_id IS NULL OR n.record_id IS NULL
          OR o.value_type IS NOT n.value_type OR o.value_text IS NOT n.value_text OR o.value_json IS NOT n.value_json OR o.status IS NOT n.status)
    )`;
    const pairArgs = [streamId, fromRevision, fromRevision, streamId, toRevision, toRevision];
    const rowKey = (r) => `${r.subject_id}\u0000${r.field_id}\u0000${String(r.entry_ordinal).padStart(20, '0')}\u0000${r.record_id}\u0000${r.change_type}`;
    let cached = this._changesCache.get(cacheKey);
    if (!cached || Date.now() - cached.at > 5 * 60 * 1000) {
      let allRows;
      if (history) {
        // Worked out in a worker (tens of seconds for large saves); the request
        // waits for it. The pairs are then kept for further pages and filters.
        if (!this.history.hasPairs(history.key)) {
          const attempt = (params._historyAttempt || 0) + 1;
          if (attempt > 3) return { error: 'history_recompute_failed', streamId, fromRevision, toRevision, reason: 'pairs_evicted' };
          return this.history.ensurePairs(streamId, history).then(
            () => this.changesLocal({ ...params, _historyAttempt: attempt }),
            (e) => ({ error: 'history_recompute_failed', streamId, fromRevision, toRevision, message: e && e.message ? e.message : String(e) }),
          );
        }
        allRows = this.history.pairRows(history.key, { named, prefixWhere, fieldSql, fieldArgs });
      } else {
        const cand = candidates();
        // A binary save and a plain-text save of the same value can differ only in
        // printed precision; such pairs are not changes (see valueCompare.js).
        allRows = this.db
          .prepare(`WITH cand AS (${cand.sql}), ${pairsSql} SELECT * FROM pairs${boundaryWhere} ORDER BY subject_id, field_id, entry_ordinal, record_id, change_type`)
          .all(...cand.args, ...pairArgs)
          .filter((r) => !(r.change_type === 'modified' &&
            formatOnlyDifference(r.old_type, r.old_text, r.old_status, r.new_type, r.new_text, r.new_status)));
      }
      cached = { rows: allRows, total: allRows.length, at: Date.now() };
      // Bounded cache: text saves can produce very large change sets, so only
      // moderate results are kept (by total rows across entries, not entry count).
      const CACHE_ROWS = Number(this.config.changesCacheRows) > 0 ? Number(this.config.changesCacheRows) : 300000;
      if (allRows.length <= CACHE_ROWS) {
        this._changesCache.set(cacheKey, cached);
        let held = 0;
        for (const entry of this._changesCache.values()) held += entry.total;
        while (held > CACHE_ROWS && this._changesCache.size > 1) {
          const oldest = this._changesCache.keys().next().value;
          held -= this._changesCache.get(oldest).total;
          this._changesCache.delete(oldest);
        }
      }
    }
    if (params.groupBy === 'panel') {
      const published = this.semantic;
      const fields = [...new Set(cached.rows.map((row) => row.field_id))];
      const bindings = published?.bindingsForFields(fields) || new Map();
      const named = published ? this.db.prepare("SELECT group_id, display_name, scope, json_extract(source_refs_json, '$[0].playerScope') AS player_scope FROM semantic_groups").all() : [];
      const tag = this.db.prepare('SELECT player_tag FROM snapshots WHERE stream_id = ? AND revision = ?').get(streamId, toRevision)?.player_tag;
      const player = tag ? 'country:' + tag : null;
      const names = new Map(named.map((row) => [row.group_id, row]));
      const totals = new Map();
      for (const row of cached.rows) {
        const section = saveSection(row.field_id);
        const panelIds = new Set((bindings.get(row.field_id) || []).filter((binding) => {
          const panel = names.get(binding.group_id);
          return panel?.scope === scopeForSubject(row.subject_id) && (!panel.player_scope || row.subject_id === player);
        }).map((binding) => binding.group_id));
        // 原始存档出处可取尽，游戏面板也保留各自引用的变化。
        panelIds.add('save:' + section.id);
        for (const id of panelIds) {
          const key = row.subject_id + '\u0000' + id;
          if (!totals.has(key)) totals.set(key, {
            subjectId: row.subject_id, groupId: id, displayName: names.get(id)?.display_name || section.name,
            fieldChanges: 0, changes: { streamId, subjectId: row.subject_id, fromRevision, toRevision,
              ...(id.startsWith('save:') ? { saveSection: section.id } : { groupId: id, semanticRevision }) },
          });
          totals.get(key).fieldChanges += 1;
        }
      }
      const pairs = [...totals].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      let start = 0;
      if (after) {
        start = pairs.findIndex(([key]) => key > after);
        if (start < 0) start = pairs.length;
      }
      const page = pairs.slice(start, start + limit.value);
      const hasMore = start + page.length < pairs.length;
      return { protocolVersion: 2, streamId, fromRevision, toRevision, semanticRevision, filters, scope: scopeInfo, coverage,
        total: pairs.length, fieldChanges: cached.total, pageSize: limit.value,
        items: page.map(([, item]) => item), hasMore,
        nextCursor: hasMore ? encodeCursor({ t: 'changes', h: filterHash, a: page.at(-1)[0] }) : null };
    }
    const total = cached.total;
    let start = 0;
    if (after) {
      let lo = 0;
      let hi = cached.rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rowKey(cached.rows[mid]) <= after) lo = mid + 1;
        else hi = mid;
      }
      start = lo;
    }
    const page = cached.rows.slice(start, start + limit.value);
    const hasMore = start + page.length < total;
    const pageFields = [...new Set(page.map((r) => r.field_id))];
    const bindingMap = this.semantic?.bindingsForFields(pageFields) || new Map();
    // A save snapshot is complete: the value in force at it was read from that save.
    // Telemetry days are partial and keep the day a value was really observed.
    const observedAtEnd = (snap, stored) => (snap && snap.source_file !== 'game.log' ? snap.observed_at : stored);

    const items = page.map((r) => {
      const bindings = bindingMap.get(r.field_id) || [];
      const oldValue = r.change_type === 'added' || r.old_type == null
        ? null
        : {
            type: r.old_type,
            text: r.old_text,
            json: r.old_json == null ? null : JSON.parse(r.old_json),
            status: r.old_status,
            contentId: r.old_content_id,
            contentOffset: r.old_offset,
            contentLength: r.old_length,
            observedAt: observedAtEnd(fromExists, r.old_observed_at),
          };
      const newValue = r.change_type === 'removed' || r.new_type == null
        ? null
        : {
            type: r.new_type,
            text: r.new_text,
            json: r.new_json == null ? null : JSON.parse(r.new_json),
            status: r.new_status,
            contentId: r.new_content_id,
            contentOffset: r.new_offset,
            contentLength: r.new_length,
            observedAt: observedAtEnd(toExists, r.new_observed_at),
          };
      const delta = r.change_type === 'modified' ? exactDelta(oldValue.text, newValue.text) : { text: null, status: r.change_type };
      return {
        changeId: `chg_${hashFilter({ s: streamId, sub: r.subject_id, f: r.field_id, rid: r.record_id, fr: fromRevision, tr: toRevision, k: r.change_type })}`,
        changeType: r.change_type,
        subjectId: r.subject_id,
        fieldId: r.field_id,
        entryOrdinal: Number(r.entry_ordinal),
        bindingIds: bindings.map((b) => b.binding_id),
        groupIds: [...new Set(bindings.map((b) => b.group_id))],
        tier: bindings.some((b) => b.tier === 'main') ? 'main' : bindings.length ? 'extended' : null,
        old: oldValue,
        new: newValue,
        delta: delta.text,
        deltaStatus: delta.status,
        evidence: { kind: 'snapshot_diff', fromRevision, toRevision, causalEvidence: 'time_only_no_causal_claim' },
      };
    });
    const last = page[page.length - 1];
    return {

      protocolVersion: 2,
      streamId,
      fromRevision,
      toRevision,
      semanticRevision,
      filters,
      scope: scopeInfo,
      coverage: { ...coverage, status: 'complete' },
      total,
      pageSize: limit.value,
      items,
      hasMore,

      nextCursor: hasMore ? encodeCursor({ t: 'changes', h: filterHash, a: rowKey(last) }) : null,
      cursorState: hasMore ? 'more' : 'complete',
    };
  }

  subjects(params = {}) {
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const streamId = stream.stream_id;
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const filter = { s: streamId, k: params.kind || null, q: params.q || null };
    const h = hashFilter(filter);
    let after = null;
    if (params.cursor) {
      const c = decodeCursor(params.cursor);
      if (!c || c.t !== 'subjects' || c.h !== h) return { error: 'invalid_cursor' };
      after = c.a;
    }
    const where = ['stream_id = ?'];
    const args = [streamId];
    if (params.kind) {
      where.push('kind = ?');
      args.push(params.kind);
    }
    if (params.q) {
      where.push('(subject_id LIKE ? OR name LIKE ? OR tag LIKE ? OR aliases_json LIKE ?)');
      args.push(`%${params.q}%`, `%${params.q}%`, `%${params.q}%`, `%${params.q}%`);
    }
    if (after) {
      where.push('subject_id > ?');
      args.push(after);
    }
    const rows = this.db
      .prepare(`SELECT * FROM subjects WHERE ${where.join(' AND ')} ORDER BY subject_id LIMIT ?`)
      .all(...args, limit.value + 1);
    const page = rows.slice(0, limit.value);
    return {
      protocolVersion: 2,
      streamId,
      items: page.map((r) => ({
        subjectId: r.subject_id,
        kind: r.kind,
        gameId: r.game_id,
        tag: r.tag,
        name: r.name,
        parentId: r.parent_id,
        rawContentId: r.raw_content_id || null,
        aliases: r.aliases_json ? JSON.parse(r.aliases_json) : [],
        firstRevision: r.first_revision,
        lastRevision: r.last_revision,
        status: r.status,
      })),
      hasMore: rows.length > limit.value,
      nextCursor: rows.length > limit.value ? encodeCursor({ t: 'subjects', h, a: page[page.length - 1].subject_id }) : null,
    };
  }

  catalogue(params = {}) {
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const streamId = stream.stream_id;
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const filter = { s: streamId, k: params.subjectKind || null, q: params.q || null };
    const h = hashFilter(filter);
    let after = null;
    if (params.cursor) {
      const c = decodeCursor(params.cursor);
      if (!c || c.t !== 'catalogue' || c.h !== h) return { error: 'invalid_cursor' };
      after = c.a;
    }
    const where = ['stream_id = ?'];
    const args = [streamId];
    if (params.subjectKind) {
      where.push('subject_kind = ?');
      args.push(params.subjectKind);
    }
    if (params.q) {
      // An exact field id (x@GER) also finds the row of its kind (x@*).
      where.push('(field_id LIKE ? OR original_key LIKE ? OR display_name LIKE ? OR field_id = ?)');
      args.push(`%${params.q}%`, `%${params.q}%`, `%${params.q}%`, fieldKind(params.q));
    }
    if (after) {
      where.push('field_id > ?');
      args.push(after);
    }
    const rows = this.db
      .prepare(`SELECT * FROM catalogue WHERE ${where.join(' AND ')} ORDER BY field_id LIMIT ?`)
      .all(...args, limit.value + 1);
    const page = rows.slice(0, limit.value);
    return {
      protocolVersion: 2,
      streamId,
      catalogueRevision: getMeta(this.db, 'catalogueRevision'),
      items: page.map((r) => ({
        fieldId: r.field_id,
        subjectKind: r.subject_kind,
        originalKey: r.original_key,
        displayName: r.display_name,
        group: r.group_name,
        valueType: r.value_type,
        unit: r.unit,
        format: r.format,
        scope: r.scope,
        language: r.language,
        source: r.source,
        firstSeen: r.first_seen,
        lastSeen: r.last_seen,
        count: Number(r.count),
        status: r.status,
        sample: r.sample_json ? JSON.parse(r.sample_json) : [],
      })),
      hasMore: rows.length > limit.value,
      nextCursor: rows.length > limit.value ? encodeCursor({ t: 'catalogue', h, a: page[page.length - 1].field_id }) : null,
    };
  }


  broadcast(params = {}) {
    if (params.category === 'panel_change') {
      return this.changes({ ...params, groupBy: 'panel' });
    }
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const streamId = stream.stream_id;
    const latestSeq = this.eventStore.latestSeq(streamId);
    const scope = this.resolveScope(params);
    if (scope.error) return scope;
    const subjectIds = scope.subjectIds.slice();
    const filterHash = hashFilter({
      s: streamId,
      k: params.kind || null,
      c: params.category || null,
      sub: subjectIds.slice().sort(),
      sp: scope.subjectPrefix,
      p: scope.partitionId,
      r: scope.regionId,
      through: params.throughSeq != null ? Number(params.throughSeq) : null,
    });
    let after = 0;
    let cursorThrough = null;
    if (params.cursor) {
      const c = decodeCursor(params.cursor);
      if (!c || c.t !== 'broadcast') return { error: 'invalid_cursor' };
      if (c.h && c.h !== filterHash) return { error: 'invalid_cursor' };
      after = Number(c.a);
      cursorThrough = c.through != null ? Number(c.through) : null;
    } else if (params.after != null) {
      after = Number(params.after);
    }
    const throughSeq = params.throughSeq != null ? Number(params.throughSeq) : cursorThrough != null ? cursorThrough : latestSeq;
    if (!Number.isSafeInteger(throughSeq) || throughSeq < 0) return { error: 'invalid_through_seq' };
    if (!Number.isSafeInteger(after) || after < 0) return { error: 'invalid_cursor' };
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const scopeInfo = {
      status: scope.empty ? 'empty' : 'resolved',
      partitionId: scope.partitionId,
      regionId: scope.regionId,
      subjectCount: scope.subjectIds.length || (scope.subjectPrefix ? null : 0),
      subjectPrefix: scope.subjectPrefix,
    };
    if (scope.empty) {
      const oldest = this.db.prepare('SELECT MIN(seq) AS s FROM events WHERE stream_id = ?').get(streamId).s;
      return {
        protocolVersion: 2,
        streamId,
        throughSeq,
        latestSeq,
        oldestSeq: oldest == null ? null : Number(oldest),
        filters: {
          subjectId: normalizeList(params.subjectId),
          kind: params.kind || null,
          category: params.category || null,
          partitionId: scope.partitionId,
          regionId: scope.regionId,
        },
        scope: scopeInfo,
        coverage: { status: 'empty_scope' },
        items: [],
        hasMore: false,
        nextAfter: throughSeq,
        progress: { after: throughSeq, throughSeq, latestSeq, remaining: Math.max(0, latestSeq - throughSeq) },
        resumable: true,
        cursorState: 'complete_empty',
        nextCursor: null,
      };
    }
    const where = ['e.stream_id = ?', 'e.seq > ?', 'e.seq <= ?'];
    const args = [streamId, after, throughSeq];
    const eventsWhere = [];
    const eventsArgs = [];
    if (params.kind) { eventsWhere.push('e.kind = ?'); eventsArgs.push(params.kind); }
    if (params.category === 'event') eventsWhere.push("(e.category = 'log' OR e.source = 'save_record')");
    else if (params.category) { eventsWhere.push('e.category = ?'); eventsArgs.push(params.category); }
    where.push(...eventsWhere);
    args.push(...eventsArgs);
    const scopeWhere = this.scopeSql(scope, 'x.');
    let rows;
    if (scopeWhere) {
      const subjectWhere = ['x.stream_id = ?', scopeWhere.clause, 'x.seq > ?', 'x.seq <= ?'];
      const subjectArgs = [streamId, ...scopeWhere.args, after, throughSeq];
      subjectWhere.push(...eventsWhere);
      subjectArgs.push(...eventsArgs);
      rows = this.db
        .prepare(
          `SELECT e.* FROM event_subjects x INDEXED BY event_subjects_lookup
           CROSS JOIN events e ON e.stream_id = x.stream_id AND e.seq = x.seq
           WHERE ${subjectWhere.join(' AND ')}
           GROUP BY e.seq ORDER BY e.seq LIMIT ?`
        )
        .all(...subjectArgs, limit.value + 1);
    } else {
      rows = this.db
        .prepare(`SELECT e.* FROM events e WHERE ${where.join(' AND ')} ORDER BY e.seq LIMIT ?`)
        .all(...args, limit.value + 1);
    }
    const page = rows.slice(0, limit.value);
    const pageEmpty = page.length === 0;
    const nextAfterValue = pageEmpty ? throughSeq : Number(page[page.length - 1].seq);
    const hasMoreValue = rows.length > limit.value || (!pageEmpty && latestSeq > throughSeq);
    const oldest = this.db.prepare('SELECT MIN(seq) AS s FROM events WHERE stream_id = ?').get(streamId).s;
    return {
      protocolVersion: 2,
      streamId,
      throughSeq,
      latestSeq,
      oldestSeq: oldest == null ? null : Number(oldest),
      filters: {
        subjectId: normalizeList(params.subjectId),
        kind: params.kind || null,
        category: params.category || null,
        partitionId: scope.partitionId,
        regionId: scope.regionId,
      },
      scope: scopeInfo,
      coverage: { status: 'complete' },
      items: page.map((r) => ({
        recordId: r.record_id,
        seq: Number(r.seq),
        category: r.category,
        kind: r.kind,
        gameTime: r.game_time,
        observedAt: r.observed_at,
        title: r.title,
        source: r.source,
        payload: JSON.parse(r.payload_json),
        contentId: r.content_id,
        checkpointId: r.checkpoint_id,
      })),
      hasMore: hasMoreValue,
      nextAfter: nextAfterValue,
      progress: {
        after: nextAfterValue,
        throughSeq,
        latestSeq,
        remaining: Math.max(0, latestSeq - nextAfterValue),
      },
      resumable: true,
      cursorState: hasMoreValue ? 'more' : pageEmpty ? 'complete_through' : 'complete',
      nextCursor: page.length ? encodeCursor({ t: 'broadcast', a: nextAfterValue, through: throughSeq, h: filterHash }) : null,
    };
  }



  checkpoints(params = {}) {
    const stream = this.resolveStream(params.streamId);
    if (!stream) return { error: 'stream_not_found' };
    const limit = pageLimit(params.limit, this.config);
    if (limit.error) return limit;
    const checkpointFilterHash = hashFilter({ s: stream.stream_id, k: params.kind || null });
    let after = 0;
    if (params.cursor) {
      const c = decodeCursor(params.cursor);
      if (!c || c.t !== 'checkpoints') return { error: 'invalid_cursor' };
      if (c.h && c.h !== checkpointFilterHash) return { error: 'invalid_cursor' };
      after = Number(c.a);
    }
    const where = ['stream_id = ?', 'checkpoint_seq > ?'];
    const args = [stream.stream_id, after];
    if (params.kind) {
      where.push('kind = ?');
      args.push(params.kind);
    }
    const rows = this.db
      .prepare(`SELECT * FROM checkpoints WHERE ${where.join(' AND ')} ORDER BY checkpoint_seq LIMIT ?`)
      .all(...args, limit.value + 1);
    const page = rows.slice(0, limit.value);
    return {
      protocolVersion: 2,
      streamId: stream.stream_id,
      items: page.map((r) => ({
        checkpointId: r.checkpoint_id,
        checkpointSeq: Number(r.checkpoint_seq),
        kind: r.kind,
        gameTime: r.game_time,
        capturedAt: r.captured_at,
        source: r.source,
        throughSeq: Number(r.through_seq),
        snapshotRevision: r.snapshot_revision == null ? null : Number(r.snapshot_revision),
        snapshotObservedAt: r.snapshot_observed_at,
        status: r.status,
        completeness: JSON.parse(r.completeness_json),
        evidence: JSON.parse(r.evidence_json),
      })),
      hasMore: rows.length > limit.value,
      nextCursor: rows.length > limit.value ? encodeCursor({ t: 'checkpoints', a: page[page.length - 1].checkpoint_seq, h: checkpointFilterHash }) : null,
    };
  }

  record(recordId, streamId = null) {
    const stream = this.resolveStream(streamId);
    const row = stream
      ? this.db.prepare('SELECT * FROM events WHERE stream_id = ? AND record_id = ?').get(stream.stream_id, recordId)
      : this.db.prepare('SELECT * FROM events WHERE record_id = ? ORDER BY observed_at DESC LIMIT 1').get(recordId);
    if (!row) {
      const def = this.definitions.get(recordId);
      if (def) {
        return {
          protocolVersion: 2,
          streamId: this.activeStreamId(),
          record: {
            recordId: def.definitionId,
            category: 'definition',
            kind: def.kind,
            title: def.key,
            source: 'definition',
            payload: { definitionStatus: 'available' },
            definition: this.hydrateDefinition(def),
          },
        };
      }
      return { error: 'record_not_found' };
    }
    const payload = JSON.parse(row.payload_json);
    if (row.kind === 'mod_event' || row.kind === 'event_option_selected' || row.kind === 'decision_taken'
        || (row.kind === 'game_event' && row.source === 'save_record')) {
      payload.effectObservation = {
        status: 'not_observed',
        reason: row.source === 'save_record' ? 'save_does_not_record_effect_outcome' : 'game_log_does_not_record_effect_outcome',
        evidence: 'definition_and_actual_effect_are_separate',
      };
    }
    const subjectRows = this.db
      .prepare('SELECT subject_id, role FROM event_subjects WHERE stream_id = ? AND seq = ? ORDER BY role, subject_id')
      .all(row.stream_id, row.seq);
    const subjects = subjectRows.map((s) => ({ subjectId: s.subject_id, role: s.role }));
    if (payload.definitionRef && payload.definitionRef.definitionId) {
      const def = this.definitions.get(payload.definitionRef.definitionId);
      payload.definition = def ? this.hydrateDefinition(def) : null;
      payload.definitionStatus = def ? 'available' : 'missing';
    } else if (payload.log && payload.log.eventKey) {
      const article = { mod_event: 'event', decision_taken: 'decision', focus_completed: 'focus', player_focus: 'focus' }[row.kind];
      const savedPlayset = this.db.prepare('SELECT playset_id FROM streams WHERE stream_id = ?').get(row.stream_id)?.playset_id;
      const def = article && savedPlayset ? this.definitions.effective?.(article, payload.log.eventKey, savedPlayset) : null;
      payload.definition = def ? this.hydrateDefinition(def) : null;
      payload.definitionStatus = def ? 'available' : 'missing';
    }
    return {
      protocolVersion: 2,
      streamId: row.stream_id,
      record: {
        recordId: row.record_id,
        seq: Number(row.seq),
        category: row.category,
        kind: row.kind,
        gameTime: row.game_time,
        observedAt: row.observed_at,
        title: row.title,
        source: row.source,
        payload,
        subjects,
        semanticRevision: this.semanticRevision(),
        content: row.content_id
          ? { contentId: row.content_id, length: this.content.get(row.content_id) ? Number(this.content.get(row.content_id).length) : null }
          : null,
      },
    };
  }

  async recordWithEvidence(recordId, streamId) {
    const result = this.record(recordId, streamId);
    const definition = result.record?.definition || result.record?.payload?.definition;
    if (!definition || !['event', 'decision'].includes(definition.kind)) return result;
    const def = this.definitions.get(definition.definitionId);
    const sameSource = def?.effective && def.playsetId === this.playset?.playsetId;
    definition.sourceEvidence = sameSource
      ? await this.definitionEvidence.read(this.playset, def)
      : { status: 'unavailable', reason: 'original_playset_not_active' };
    if (definition.sourceEvidence.trace) this.describeEventRoutes(definition, def.playsetId);
    return result;
  }

  describeEventRoutes(definition, playsetId) {
    const { nodes, edges } = definition.sourceEvidence.trace;
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const options = new Map((definition.payload.options || []).map((option) => [option.index, option]));
    for (const edge of edges) {
      const target = byId.get(edge.to);
      const source = byId.get(edge.from);
      if (edge.confidence !== 'confirmed' || source?.eventId !== definition.key || target?.kind !== 'event' ||
          edge.metadata?.targetEventId !== target.eventId) continue;
      const titleKey = target.metadata?.titleKey;
      const title = titleKey && this.loc?.lookup(titleKey, null, playsetId)?.display_text;
      const destination = title ? '触发「' + title + '」' : target.eventId === definition.key ? '再次触发本事件' : null;
      if (!destination) continue;
      const timing = edge.timing;
      const delay = timing?.mode === 'fixed'
        ? [['days', '天'], ['hours', '小时']].flatMap(([key, unit]) => /^\d+$/.test(timing[key]) ? [timing[key] + ' ' + unit] : []).join(' ') : '';
      const text = (edge.conditions?.length ? '满足定义条件时，' : '') +
        (delay ? delay + '后' : timing?.mode && timing.mode !== 'none' ? '按定义的时机' : '') + destination;
      const owner = source.kind === 'option' ? options.get(source.metadata?.optionIndex) : source.kind === 'event' ? definition.payload : null;
      if (!owner) continue;
      const routes = owner.eventRoutes ??= [];
      if (!routes.includes(text)) routes.push(text);
    }
  }

  hydrateDefinition(def) {
    const raw = def.rawContentId && this.content.get(def.rawContentId) ? this.content.read(def.rawContentId).toString('utf8') : null;
    const payload = def.payload || {};
    const sliceRef = (ref) => {
      if (!ref) return null;
      if (raw && Number.isSafeInteger(ref.rawStart) && Number.isSafeInteger(ref.rawEnd)) {
        return raw.slice(ref.rawStart, ref.rawEnd);
      }
      if (ref.contentId && this.content.get(ref.contentId)) {
        return this.content.read(ref.contentId).toString('utf8');
      }
      return null;
    };
    const hydrateRaw = (ref) => {
      if (!ref) return null;
      return { ...ref, raw: sliceRef(ref) };
    };
    const lookup = (key) => this.loc?.lookup(key, null, def.playsetId);
    const fromKey = (key) => {
      const row = lookup(key);
      return row ? { kind: 'localised', ref: key, display: row.display_text, rawValue: row.raw_value, status: 'resolved' }
        : { kind: 'literal', ref: key, display: key, status: 'missing_loc' };
    };
    const withAlternatives = (item) => {
      if (!item) return item;
      if (!item.ref) return { ...item, raw: sliceRef(item), status: 'dynamic_unresolved' };
      const dynamic = item.rawValue && textTokens(item.rawValue, lookup).some((part) => part.raw.startsWith('['));
      return {
        ...item,
        ...(dynamic ? { status: 'dynamic_unresolved' } : {}),
        alternatives: (this.loc?.entries(item.ref, def.playsetId) || []).map((e) => ({
          language: e.language,
          rawValue: e.raw_value,
          display: e.display_text,
          sourceFile: e.source_file,
          sourceLine: e.source_line,
          contentId: e.raw_line_content_id,
          rawStart: e.raw_start,
          rawEnd: e.raw_end,
        })),
      };
    };
    const options = (payload.options || []).map((o) => ({
      ...o,
      name: (o.name || []).map(withAlternatives),
      trigger: hydrateRaw(o.trigger),
      aiChance: hydrateRaw(o.aiChance),
      highlight: hydrateRaw(o.highlight),
      immediate: hydrateRaw(o.immediate),
      after: hydrateRaw(o.after),
      effect: hydrateRaw(o.effect),
      raw: sliceRef(o),
    }));
    const title = payload.title?.length || def.kind !== 'decision' ? payload.title || [] : [fromKey(def.key)];
    const desc = payload.desc?.length || def.kind !== 'decision' ? payload.desc || [] : [fromKey(def.key + '_desc')];
    const categoryLoc = payload.categoryKey ? fromKey(payload.categoryKey) : null;
    const categoryTitle = categoryLoc?.status === 'resolved' ? categoryLoc.display : payload.categoryTitle || categoryLoc?.display;
    const categoryTitleStatus = categoryLoc ? withAlternatives(categoryLoc).status : null;
    return {
      definitionId: def.definitionId,
      kind: def.kind,
      key: def.key,
      sourceFile: def.sourceFile,
      sourceHash: def.sourceHash,
      effective: def.effective,
      raw,
      payload: {
        ...payload,
        title: title.map(withAlternatives),
        desc: desc.map(withAlternatives),
        ...(categoryTitle ? { categoryTitle, categoryTitleStatus } : {}),
        trigger: hydrateRaw(payload.trigger),
        immediate: hydrateRaw(payload.immediate),
        after: hydrateRaw(payload.after),
        effect: hydrateRaw(payload.effect),
        options,
      },
    };
  }

  settingsGet() {
    return { protocolVersion: 2, settings: this.settings.get(), pauseObservation: this.checkpointManager.pauseObservation() };
  }

  settingsSet(patch) {
    return { protocolVersion: 2, settings: this.settings.set(patch || {}), pauseObservation: this.checkpointManager.pauseObservation() };
  }

  update() {
    const streamId = this.activeStreamId();
    if (!streamId) return { error: 'stream_not_found' };
    const revision = this.latestRevision(streamId);
    const snapshot = this.activeSnapshot();
    const latestSeq = this.eventStore.latestSeq(streamId);
    const settings = this.settings.get();
    if (settings.timing === 'C') {
      if (this.saveWatcher) this.saveWatcher.scan(false);
      return { protocolVersion: 2, status: 'save_scan_requested', streamId, settings, latestSeq };
    }
    if (settings.timing === 'A') {
      return { protocolVersion: 2, status: 'live_noop', streamId, settings, latestSeq };
    }
    const checkpointId = this.checkpointManager.createPause(streamId, {
      source: 'manual',
      throughSeq: latestSeq,
      revision,
      gameTime: snapshot ? snapshot.game_time : null,
      snapshotObservedAt: snapshot ? snapshot.observed_at : null,
      confirmed: false,
    });
    return {
      protocolVersion: 2,
      status: 'pause_checkpoint_created',
      streamId,
      settings,
      checkpoint: this.checkpointManager.get(checkpointId),
    };
  }
}

function startMs(value) {
  return parseGameTime(value);
}

function windowCoverage(start, end, fromSample, toSample, inside) {
  const missing = [];
  if (!fromSample) missing.push('start_sample');
  if (!toSample) missing.push('end_sample');
  if (!fromSample || !toSample) {
    return {
      status: 'missing_endpoint',
      missing,
      startSampleInside: false,
      endSampleInside: false,
      samples: inside.length,
    };
  }
  const startSampleInside = fromSample.ms >= start;
  const endSampleInside = toSample.ms <= end;
  if (fromSample.revision === toSample.revision) {
    return { status: 'no_new_sample', missing: [], startSampleInside, endSampleInside, samples: inside.length };
  }
  return {
    status: startSampleInside ? 'complete' : 'complete_with_outside_start',
    missing: [],
    startSampleInside,
    endSampleInside,
    samples: inside.length,
  };
}

function scopeForSubject(subjectId) {
  if (!subjectId) return null;
  const scope = String(subjectId).split(':')[0];
  return ['country', 'state', 'province', 'character', 'unit', 'global'].includes(scope) ? scope : null;
}

function exactDelta(oldText, newText) {
  if (oldText == null || newText == null) return { text: null, status: 'missing_endpoint' };
  const a = String(oldText);
  const b = String(newText);
  if (!/^-?\d+(?:\.\d+)?$/.test(a) || !/^-?\d+(?:\.\d+)?$/.test(b)) return { text: null, status: 'not_numeric' };
  const decimals = Math.max((a.split('.')[1] || '').length, (b.split('.')[1] || '').length);
  const scale = 10n ** BigInt(decimals);
  const toScaled = (value) => {
    const negative = value.startsWith('-');
    const raw = negative ? value.slice(1) : value;
    const [whole, fraction = ''] = raw.split('.');
    const scaled = BigInt(whole || '0') * scale + BigInt((fraction + '0'.repeat(decimals)).slice(0, decimals) || '0');
    return negative ? -scaled : scaled;
  };
  const delta = toScaled(b) - toScaled(a);
  const negative = delta < 0n;
  const abs = negative ? -delta : delta;
  const whole = abs / scale;
  const fraction = String(abs % scale).padStart(decimals, '0');
  const text = `${negative ? '-' : '+'}${whole}${decimals ? `.${fraction}` : ''}`;
  return { text, status: 'exact' };
}

function normalizeList(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
  return String(value).split(',').map((v) => v.trim()).filter(Boolean);
}

function pageLimit(raw, config) {
  const def = Number(config.defaultPageSize || 200);
  const max = Number(config.maxPageSize || 1000);
  if (raw == null || raw === '') return { value: def };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return { error: 'invalid_limit' };
  if (n > max) return { error: 'limit_too_large', max, requested: n };
  return { value: n };
}

function encodeCursor(obj) {
  return Buffer.from(JSON.stringify({ v: 2, ...obj }), 'utf8').toString('base64url');
}

function decodeCursor(raw) {
  try {
    const obj = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    return obj && obj.v === 2 ? obj : null;
  } catch {
    return null;
  }
}

module.exports = { BridgeV2, encodeCursor, decodeCursor, fieldCondition, isFieldKind };


