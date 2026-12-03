'use strict';

// Builds the map dataset of whichever playset is active, in the background:
//  1. scripts/build-game-map.py: state / province / strategic-region shapes in game
//     pixels, from the active map/provinces.bmp + map/definition.csv and the
//     semantic index's memberships;
//  2. scripts/georeference-map.py: where that map lies on the real Earth, found by
//     aligning its land outline with Natural Earth coastlines, and WGS84 copies of
//     the layers (the extension's overlay uses those).
// No per-mod code or data. One dataset per map identity (provinces.bmp +
// definition.csv + semantic revision) is kept under <dataDir>/maps/game/<mapId>/,
// so returning to an earlier playset needs no rebuild. A dataset built before
// step 2 existed gets step 2 on its own.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DEFAULTS } = require('../config');
const tools = require('./tools');

const GEOREFERENCE_METHOD = 'coastline_miller_v2';
const OVERLAY_VERSION = 'shared_edges_v3';
const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function readIndex(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'map-index.json'), 'utf8'));
  } catch {
    return null;
  }
}

class MapBuilder {
  constructor(config, options = {}) {
    this.config = config;
    this.log = options.log || (() => {});
    this.onBuilt = options.onBuilt || (() => {});
    this.root = path.join(config.dataDir, 'maps', 'game');
    this.child = null;
    this.job = null;
    this.state = { status: 'idle' };
    this.georeferenceTried = new Set();
    if (options.migrate !== false) this.migrateFlatLayout();
  }

  // Before bridge 2.7 one dataset sat directly in maps/game/: move it into its own folder.
  migrateFlatLayout() {
    const index = readIndex(this.root);
    if (!index || !/^map-[0-9a-f]{16}$/.test(index.mapId || '')) return;
    try {
      const target = path.join(this.root, index.mapId);
      fs.mkdirSync(target, { recursive: true });
      for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
        if (entry.isFile()) fs.renameSync(path.join(this.root, entry.name), path.join(target, entry.name));
      }
      this.log(`map dataset ${index.mapId} moved into its own folder`);
    } catch (e) {
      this.log(`map dataset folder migration failed: ${e.message}`);
    }
  }

  // Which dataset the active playset needs.
  identity(playset, semanticRevision) {
    if (!semanticRevision) return { error: 'semantic_index_unavailable' };
    const provinces = playset.resolveFile('map/provinces.bmp');
    const definition = playset.resolveFile('map/definition.csv');
    if (!provinces || !definition) return { error: 'active_map_files_missing' };
    const provincesHash = sha256File(provinces);
    const definitionHash = sha256File(definition);
    const sourceKey = `${provincesHash}\n${definitionHash}\n${semanticRevision}`;
    const makeId = (key) => 'map-' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
    const legacyMapId = makeId(sourceKey);
    const settings = this.overlaySettings();
    const mapId = makeId(sourceKey + '\n' + JSON.stringify(settings.key));
    return { mapId, legacyMapId, provinces, definition, provincesHash, definitionHash, semanticRevision,
      settings, dir: path.join(this.root, mapId) };
  }

  overlaySettings() {
    const mapshaper = tools.mapshaper(this.config);
    const land = tools.landOutline(this.config);
    const simplify = this.config.mapSimplifyPixels ?? DEFAULTS.mapSimplifyPixels;
    const smooth = this.config.mapSmoothPixels ?? DEFAULTS.mapSmoothPixels;
    const timeout = this.config.mapSmootherTimeoutSeconds ?? DEFAULTS.mapSmootherTimeoutSeconds;
    const packageInfo = mapshaper ? path.resolve(path.dirname(mapshaper), '..', 'package.json') : null;
    const smootherHash = mapshaper ? sha256File(fs.existsSync(packageInfo) ? packageInfo : mapshaper) : null;
    return { mapshaper, land, simplify, smooth, timeout,
      key: [OVERLAY_VERSION, GEOREFERENCE_METHOD, simplify, smooth, smootherHash, land ? sha256File(land) : null] };
  }

  // Index file of a finished dataset for this identity, or null.
  readyIndex(id, playsetId) {
    const index = readIndex(id.dir);
    if (index && index.mapId === id.mapId && index.playsetId === playsetId && index.semanticRevision === id.semanticRevision) {
      return path.join(id.dir, 'map-index.json');
    }
    return null;
  }

  legacyIndex(id, playsetId) {
    if (!id.legacyMapId) return null;
    const dir = path.join(this.root, id.legacyMapId);
    const index = readIndex(dir);
    return index?.mapId === id.legacyMapId && index.playsetId === playsetId &&
      index.semanticRevision === id.semanticRevision &&
      index.sourceHashes?.['provinces.bmp'] === id.provincesHash &&
      index.sourceHashes?.['definition.csv'] === id.definitionHash
      ? path.join(dir, 'map-index.json') : null;
  }

  hasWorldLayers(id) {
    return readIndex(id.dir)?.georeference?.status === 'aligned';
  }

  // A finished dataset without real-world layers of the current method (tried once per run).
  needsGeoreference(id) {
    const index = readIndex(id.dir);
    if (!index || !id.settings.land) return false;
    if (index.georeference && index.georeference.method === GEOREFERENCE_METHOD) return false;
    return !this.georeferenceTried.has(id.mapId);
  }

  building(mapId) {
    return Boolean(this.job) && this.state.mapId === mapId;
  }

  // The active playset's dataset already exists: status reports that one, not an older build.
  noteReused(id, playsetId) {
    if (this.job || (this.state.mapId === id.mapId && this.state.status === 'ready')) return;
    const index = readIndex(id.dir);
    this.state = { status: 'ready', mapId: id.mapId, playsetId, reused: true, startedAt: null, finishedAt: null, ms: 0, reason: null, georeference: summary(index) };
  }

  // One Python helper; done(ok, reason, stdout).
  runStep(script, args, pythonPath, done) {
    let stdout = '';
    let stderr = '';
    let child;
    const finish = (ok, reason) => {
      if (this.child !== child) return; // cancelled or replaced
      this.child = null;
      done(ok, reason, stdout);
    };
    try {
      child = spawn(tools.python(this.config), [path.join(this.config.root, 'scripts', script), ...args], { env: tools.pythonEnv(pythonPath), windowsHide: true });
    } catch (e) {
      done(false, e.message, '');
      return;
    }
    this.child = child;
    child.stdout.on('data', (data) => {
      stdout = (stdout + data).slice(-16000);
    });
    child.stderr.on('data', (data) => {
      stderr = (stderr + data).slice(-8000);
    });
    child.on('error', (e) => finish(false, e.code === 'ENOENT' ? `python_not_found: ${tools.python(this.config)}` : e.message));
    child.on('exit', (code) => finish(code === 0, code === 0 ? null : tools.lastLine(stderr) || `${script} exited ${code}`));
  }

  georeferenceArgs(id, dir) {
    const { land, simplify, smooth, timeout, mapshaper } = id.settings;
    const args = ['--dataset', dir, '--provinces', id.provinces, '--definition', id.definition,
      '--land', land, '--db', this.config.dbFile, '--simplify-pixels', String(simplify),
      '--smooth-pixels', String(smooth), '--smoother-timeout', String(timeout), '--node', process.execPath];
    if (mapshaper) args.push('--mapshaper', mapshaper);
    return args;
  }

  // Build a missing dataset: game layers, then the real-world layers, then install.
  build(id, playset) {
    if (this.building(id.mapId)) return;
    this.cancel('superseded');
    const job = { mapId: id.mapId };
    this.job = job;
    fs.mkdirSync(this.root, { recursive: true });
    const tmp = fs.mkdtempSync(id.dir + '.building-');
    const started = Date.now();
    this.state = { status: 'building', step: 'game_layers', mapId: id.mapId, playsetId: playset.playsetId, startedAt: new Date(started).toISOString(), finishedAt: null, ms: null, reason: null, georeference: null };
    this.log(`map dataset ${id.mapId}: building for ${playset.playsetId}`);
    const fail = (reason) => {
      if (this.job !== job) return;
      this.job = null;
      this.state = { ...this.state, status: 'failed', finishedAt: new Date().toISOString(), ms: Date.now() - started, reason };
      this.log(`map dataset ${id.mapId} build failed: ${reason}`);
    };
    const install = (georeferenceError) => {
      if (this.job !== job) return;
      try {
        fs.renameSync(tmp, id.dir);
      } catch (e) {
        if (!this.readyIndex(id, playset.playsetId)) {
          fail(`could not move the built dataset: ${e.message}`);
          return;
        }
      }
      this.job = null;
      const index = readIndex(id.dir);
      this.state = { ...this.state, status: 'ready', step: null, finishedAt: new Date().toISOString(), ms: Date.now() - started,
        reason: georeferenceError ? `georeference_failed: ${georeferenceError}` : null, georeference: summary(index) };
      this.log(`map dataset ${id.mapId} built in ${this.state.ms} ms (real-world layers: ${this.state.georeference ? this.state.georeference.status : 'none'})`);
      this.onBuilt(id.mapId);
    };
    const args = [
      '--map-dir', path.dirname(id.provinces), '--provinces', id.provinces, '--definition', id.definition,
      '--db', this.config.dbFile, '--out-dir', tmp, '--playset-id', playset.playsetId, '--map-id', id.mapId,
      '--provinces-sha256', id.provincesHash, '--definition-sha256', id.definitionHash,
    ];
    this.runStep('build-game-map.py', args, tools.mapPythonPath(this.config), (ok, reason) => {
      if (this.job !== job) return;
      if (!ok) return fail(reason);
      const index = readIndex(tmp);
      if (!index || index.mapId !== id.mapId || index.semanticRevision !== id.semanticRevision) return fail('built_index_does_not_match');
      if (!id.settings.land) return install(null);
      this.georeferenceTried.add(id.mapId);
      this.state = { ...this.state, step: 'real_world_layers' };
      this.runStep('georeference-map.py', this.georeferenceArgs(id, tmp), tools.mapPythonPath(this.config), (geoOk, geoReason) => {
        install(geoOk ? null : geoReason);
      });
    });
  }

  // Add the real-world layers to a dataset built before they existed.
  georeference(id, playset) {
    if (this.job) return;
    const job = { mapId: id.mapId };
    this.job = job;
    this.georeferenceTried.add(id.mapId);
    const started = Date.now();
    this.state = { status: 'building', step: 'real_world_layers', mapId: id.mapId, playsetId: playset.playsetId, startedAt: new Date(started).toISOString(), finishedAt: null, ms: null, reason: null, georeference: null };
    this.log(`map dataset ${id.mapId}: adding real-world layers`);
    this.runStep('georeference-map.py', this.georeferenceArgs(id, id.dir), tools.mapPythonPath(this.config), (ok, reason) => {
      if (this.job !== job) return;
      this.job = null;
      const index = readIndex(id.dir);
      this.state = { ...this.state, status: 'ready', step: null, finishedAt: new Date().toISOString(), ms: Date.now() - started,
        reason: ok ? null : `georeference_failed: ${reason}`, georeference: summary(index) };
      this.log(ok ? `map dataset ${id.mapId}: real-world layers ${this.state.georeference ? this.state.georeference.status : 'none'} in ${this.state.ms} ms` : `map dataset ${id.mapId}: real-world layers failed: ${reason}`);
      this.onBuilt(id.mapId);
    });
  }

  cancel(reason = 'cancelled') {
    const child = this.child;
    this.job = null;
    this.child = null;
    if (child) {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }
    if (this.state.status === 'building') this.state = { ...this.state, status: 'cancelled', reason, finishedAt: new Date().toISOString() };
  }

  status() {
    return {
      ...this.state,
      builder: ['scripts/build-game-map.py', 'scripts/georeference-map.py'],
      pythonDepsFound: tools.mapPythonPath(this.config).length > 0,
      landOutlineFound: Boolean(tools.landOutline(this.config)),
    };
  }
}

// What a dataset's index says about its real-world placement.
function summary(index) {
  const g = index && index.georeference;
  return g ? { status: g.status, method: g.method, solver: g.solver, overlap: g.overlap, geometry: g.geometry, ms: g.ms } : null;
}

module.exports = { MapBuilder, GEOREFERENCE_METHOD };
