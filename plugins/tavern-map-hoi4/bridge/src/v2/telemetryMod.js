'use strict';

// Keeps the HOI4 Live Tools telemetry mod (mod/hoi4live_telemetry) generated for
// the playset that is played. Its scripts list the playset's own technologies,
// resources, equipment and focus trees, so a mod generated for another playset only
// reports the engine's general numbers correctly. The game reads mods only at
// launch, so the mod is regenerated while the game is not running, ready for the
// next launch (scripts/generate-telemetry-mod.py, the generator's normal mode).
//
// Next to the generator's manifest the bridge writes tavernmap-source.json: the
// playset a generation was made for. Every generation's templates are kept under
// <dataDir>/telemetry-templates/<generation>/, so lines from a game that loaded an
// older generation are still read with that generation's own templates.
//
// Several bridge instances may share one HOI4 user folder: a lock file makes one
// of them generate; the others see the result.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const tools = require('./tools');

const MOD = 'hoi4live_telemetry';
const SOURCE_FILE = 'tavernmap-source.json';
const LOCK_FILE = `${MOD}.tavernmap-lock`;
const LOCK_STALE_MS = 10 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
const TEMPLATE_FILES = [`${MOD}.json`, SOURCE_FILE, path.join('localisation', 'english', `${MOD}_l_english.yml`)];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

const safeName = (generation) => String(generation).replace(/[^A-Za-z0-9_.-]+/g, '_');

class TelemetryMod {
  constructor(config, options = {}) {
    this.config = config;
    this.log = options.log || (() => {});
    this.onGenerated = options.onGenerated || (() => {});
    // The player's country and current focus tree, from the newest save ({ tag, tree }).
    this.focusTarget = options.focusTarget || (() => ({ tag: null, tree: null }));
    this.modRoot = path.join(config.userDataDir || '', 'mod');
    this.modDir = path.join(this.modRoot, MOD);
    this.archiveRoot = path.join(config.dataDir, 'telemetry-templates');
    this.shared = config.inputMode === 'shared';
    this.currentFile = path.join(this.archiveRoot, 'current.json');
    this.manage = config.inputMode !== 'shared' && config.manageTelemetryMod !== false;
    this.playset = null;
    this.child = null;
    this.lastError = null;
    this.lastRun = null;
    this.failedFor = null;
    this.failedAt = 0;
  }

  observe(playset) {
    this.playset = playset;
    this.archive();
  }

  manifest() {
    const dir = this.shared ? this.templateDir() : this.modDir;
    return dir ? readJson(path.join(dir, `${MOD}.json`)) : null;
  }

  // Which playset the generation in the mod folder was made for (null = unknown).
  source() {
    const manifest = this.manifest();
    const dir = this.shared ? this.templateDir(manifest?.generation) : this.modDir;
    const source = dir ? readJson(path.join(dir, SOURCE_FILE)) : null;
    return manifest && source && source.generation === manifest.generation ? source : null;
  }

  inPlayset() {
    const enabled = this.playset && Array.isArray(this.playset.companionMods) ? this.playset.companionMods : [];
    return enabled.some((rel) => path.win32.basename(String(rel)).replace(/\.mod$/i, '') === MOD);
  }

  matchesPlayset() {
    const source = this.source();
    return Boolean(source && this.playset && source.playsetId === this.playset.playsetId && this.filesFit(source) && this.focusFits(source));
  }

  // The generation lists the playset's technologies, resources and focus trees,
  // so a mod updated in place (same version, new files) needs a new one. A
  // generation made before bridge 2.9 has no fingerprint: its playset matches, so
  // the current one is recorded for it instead of regenerating.
  filesFit(source) {
    if (typeof this.playset.modFiles !== 'function') return true;
    const key = this.playset.modFiles().key;
    if (source.modFiles) return source.modFiles === key;
    if (this.config.inputMode === 'shared') return true;
    try {
      fs.writeFileSync(path.join(this.modDir, SOURCE_FILE), JSON.stringify({ ...source, modFiles: key, modFilesAdopted: true }, null, 1));
    } catch {
      // read-only mod folder: compared again next time
    }
    return true;
  }

  // Whether the focus trees a generation lists still cover the player (see
  // scripts/generate-telemetry-mod.py): a player-scoped list must name the current
  // country and tree; a generation made before the player was known is redone once
  // the newest save names the player.
  focusFits(source) {
    const scope = source.focusScope;
    if (!scope || scope.mode === 'all') return true;
    let target = {};
    try {
      target = this.focusTarget() || {};
    } catch {
      target = {};
    }
    if (!target.tag) return true;
    if (scope.mode === 'player') return target.tag === scope.tag && (!target.tree || (scope.trees || []).includes(target.tree));
    if (scope.reason === 'player_trees_over_limit_needs_decision') return target.tag === scope.tag;
    return false; // player_country_unknown, and now it is known
  }

  // Templates of one generation: the mod folder holds the newest, the archive all.
  templateDir(generation) {
    if (this.shared) generation ||= readJson(this.currentFile)?.generation;
    else if (!generation || this.manifest()?.generation === generation) return this.modDir;
    if (!generation || generation === '.' || generation === '..') return null;
    const dir = path.join(this.archiveRoot, safeName(generation));
    return fs.existsSync(path.join(dir, `${MOD}.json`)) ? dir : null;
  }

  // Copy the mod folder's templates into the archive, once per generation.
  archive() {
    if (this.shared) {
      if (!this.archiving) this.archiving = this.archiveShared()
        .catch(error => this.log('共享遥测模板复制失败 ' + (error.code || error.name)))
        .finally(() => { this.archiving = null; });
      return;
    }
    const manifest = this.manifest();
    if (!manifest || !manifest.generation) return;
    const dir = path.join(this.archiveRoot, safeName(manifest.generation));
    if (fs.existsSync(path.join(dir, `${MOD}.json`))) {
      // The source note may be written after the first copy.
      const source = this.source();
      if (source && !fs.existsSync(path.join(dir, SOURCE_FILE))) fs.writeFileSync(path.join(dir, SOURCE_FILE), JSON.stringify(source, null, 1));
      return;
    }
    try {
      for (const rel of TEMPLATE_FILES) {
        const from = path.join(this.modDir, rel);
        if (rel === SOURCE_FILE && !this.source()) continue;
        if (!fs.existsSync(from)) continue;
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.copyFileSync(from, path.join(dir, rel));
      }
    } catch (e) {
      this.log(`telemetry template archive failed: ${e.message}`);
    }
  }

  async archiveShared() {
    const manifestFile = TEMPLATE_FILES[0];
    const manifestText = await fs.promises.readFile(path.join(this.modDir, manifestFile), 'utf8').catch(() => null);
    const generation = manifestText && JSON.parse(manifestText.replace(/^\uFEFF/, ''))?.generation;
    if (typeof generation !== 'string' || !/^[a-z0-9_-][a-z0-9_.-]*$/i.test(generation)) return;
    const dir = path.join(this.archiveRoot, generation);
    const current = readJson(this.currentFile)?.generation;
    let changed = current !== generation;
    for (const file of [...TEMPLATE_FILES.slice(1), manifestFile]) {
      const destination = path.join(dir, file);
      if (fs.existsSync(destination)) continue;
      const data = file === manifestFile ? manifestText :
        await fs.promises.readFile(path.join(this.modDir, file)).catch(() => null);
      if (data == null) continue;
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination + '.pending', data);
      fs.renameSync(destination + '.pending', destination);
      changed = true;
    }
    if (changed) {
      fs.writeFileSync(this.currentFile + '.pending', JSON.stringify({ generation }));
      fs.renameSync(this.currentFile + '.pending', this.currentFile);
      this.onGenerated();
    }
  }

  takeLock() {
    const lock = path.join(this.modRoot, LOCK_FILE);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.mkdirSync(this.modRoot, { recursive: true });
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), port: this.config.port }), { flag: 'wx' });
        return lock;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let age = 0;
        try {
          age = Date.now() - fs.statSync(lock).mtimeMs;
        } catch {
          continue;
        }
        if (age < LOCK_STALE_MS) return null;
        fs.rmSync(lock, { force: true });
      }
    }
    return null;
  }

  // Regenerate when the mod was made for another playset (or is missing) and the
  // game is not running. Returns true when a generation started.
  maybeRegenerate(gameRunning) {
    if (!this.manage || this.child || !this.playset || gameRunning !== false) return false;
    if (this.matchesPlayset()) return false;
    if (this.failedFor === this.playset.playsetId && Date.now() - this.failedAt < RETRY_AFTER_FAILURE_MS) return false;
    return this.generate();
  }

  generate() {
    const playset = this.playset;
    const live = tools.liveTools(this.config);
    if (!live) {
      this.lastError = 'live_tools_not_found';
      this.failedFor = playset.playsetId;
      this.failedAt = Date.now();
      return false;
    }
    let lock;
    try {
      lock = this.takeLock();
    } catch (e) {
      this.lastError = `lock: ${e.message}`;
      return false;
    }
    if (!lock) return false; // another bridge instance is generating
    this.archive();
    const started = Date.now();
    let target = {};
    try {
      target = this.focusTarget() || {};
    } catch {
      target = {};
    }
    const args = [
      path.join(this.config.root, 'scripts', 'generate-telemetry-mod.py'),
      '--user-dir', this.config.userDataDir,
      '--game-dir', this.config.gameDir,
      '--game-version', playset.gameVersion || '',
      ...(target.tag ? ['--player-tag', target.tag] : []),
      ...(target.tree ? ['--player-tree', target.tree] : []),
    ];
    let stdout = '';
    let stderr = '';
    let child;
    const finish = (ok, reason) => {
      if (this.child !== child) return;
      this.child = null;
      fs.rmSync(lock, { force: true });
      let summary = null;
      if (ok) {
        try {
          summary = JSON.parse(stdout.trim().split(/\r?\n/).pop());
        } catch {
          ok = false;
          reason = 'generator printed no result';
        }
      }
      const manifest = ok ? this.manifest() : null;
      if (ok && (!manifest || manifest.generation !== summary.generation)) {
        ok = false;
        reason = 'generated manifest not found';
      }
      if (!ok) {
        this.lastError = reason;
        this.failedFor = playset.playsetId;
        this.failedAt = Date.now();
        this.log(`telemetry mod generation failed for ${playset.playsetId}: ${reason}`);
        return;
      }
      const source = {
        generation: summary.generation,
        playsetId: playset.playsetId,
        modFiles: typeof playset.modFiles === 'function' ? playset.modFiles().key : null,
        gameVersion: playset.gameVersion || null,
        mods: playset.enabledMods.map((m) => `${m.name || ''}@${m.version || ''}`),
        generatedAt: new Date().toISOString(),
        generatedBy: 'tavern-map-hoi4-bridge',
        liveTools: live.version,
        resources: summary.resources,
        equipment: summary.equipment,
        techs: summary.techs,
        focusTrees: summary.focusTrees,
        focusObservation: summary.focusObservation,
        focusScope: summary.focusScope || null,
        focusTarget: { tag: target.tag || null, tree: target.tree || null },
      };
      fs.writeFileSync(path.join(this.modDir, SOURCE_FILE), JSON.stringify(source, null, 1));
      this.archive();
      this.lastError = null;
      this.failedFor = null;
      this.lastRun = { ...source, ms: Date.now() - started };
      this.log(`telemetry mod ${summary.generation} generated for ${playset.playsetId} in ${Date.now() - started} ms (${summary.techs} technologies, ${summary.resources} resources, focus observation ${summary.focusObservation})`);
      this.onGenerated(source);
    };
    try {
      child = spawn(tools.python(this.config), args, { env: tools.pythonEnv(live.pythonPath), windowsHide: true });
    } catch (e) {
      fs.rmSync(lock, { force: true });
      this.lastError = e.message;
      return false;
    }
    this.child = child;
    this.log(`telemetry mod: generating for ${playset.playsetId}`);
    child.stdout.on('data', (data) => {
      stdout = (stdout + data).slice(-16000);
    });
    child.stderr.on('data', (data) => {
      stderr = (stderr + data).slice(-8000);
    });
    child.on('error', (e) => finish(false, e.code === 'ENOENT' ? `python_not_found: ${tools.python(this.config)}` : e.message));
    child.on('exit', (code) => finish(code === 0, code === 0 ? null : tools.lastLine(stderr) || `generator exited ${code}`));
    return true;
  }

  stop() {
    // A running generation finishes on its own; its lock is released when it exits.
  }

  status() {
    const manifest = this.manifest();
    const source = this.source();
    return {
      installed: Boolean(manifest),
      inPlayset: this.inPlayset(),
      generation: manifest ? manifest.generation : null,
      generatedFor: source ? source.playsetId : null,
      generatedForModFiles: source ? source.modFiles || null : null,
      matchesPlayset: this.matchesPlayset(),
      managed: this.manage,
      regenerating: Boolean(this.child),
      focusObservation: source ? source.focusObservation : null,
      // all = every tree of the playset; player = the trees of the player's country
      // (user decision U9 = A); none = off, with the reason (never cut down silently).
      focusScope: source && source.focusScope
        ? { mode: source.focusScope.mode, tag: source.focusScope.tag || null, trees: Array.isArray(source.focusScope.trees) ? source.focusScope.trees.length : source.focusScope.trees || null, reason: source.focusScope.reason || null }
        : null,
      liveToolsFound: Boolean(tools.liveTools(this.config)),
      lastError: this.lastError,
    };
  }
}

module.exports = { TelemetryMod, TELEMETRY_MOD: MOD, SOURCE_FILE };
