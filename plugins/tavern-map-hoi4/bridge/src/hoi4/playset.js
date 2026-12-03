'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Descriptor names (mod/<name>.mod) of observation-only companion mods. Override
// with the `companionMods` profile option.
const DEFAULT_COMPANION_MODS = ['hoi4live_telemetry', 'tavernmap_companion'];
// Display names of those companion mods come from their own descriptors and are
// remembered in <dataDir>/companion-mods.json ({ base: [names] }): a save made with
// one lists it by that name, also after the mod itself was removed.
const COMPANION_REGISTRY = 'companion-mods.json';

function readCompanionRegistry(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeCompanionRegistry(file, registry) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(registry, null, 2)}\n`);
    fs.renameSync(`${file}.tmp`, file);
  } catch {
    // not fatal: the names are learned again from the descriptors next time
  }
}

function readDescriptor(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const out = { name: null, version: null, path: null, replacePaths: [], remoteFileId: null, supportedVersion: null };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z0-9_]+)\s*=\s*"(.*)"\s*$/.exec(line) || /^([A-Za-z0-9_]+)\s*=\s*([^\s#]+)\s*$/.exec(line);
    if (!m) continue;
    const key = m[1];
    const value = m[2];
    if (key === 'name') out.name = value;
    else if (key === 'version') out.version = value;
    else if (key === 'path') out.path = value;
    else if (key === 'replace_path') out.replacePaths.push(value.replace(/\\/g, '/').replace(/\/+$/, ''));
    else if (key === 'remote_file_id') out.remoteFileId = value;
    else if (key === 'supported_version') out.supportedVersion = value;
  }
  return out;
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) out.push(full);
    }
  }
  return out;
}

async function walkFilesAsync(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) out.push(full);
    }
  }
  return out;
}

// Fingerprint of the enabled mods' files: relative path, size and modification
// time of every file. A mod updated in place without a new version number keeps
// its playsetId (name@version) but gets a new fingerprint, so everything built
// from mod files is rebuilt (see Playset.contentKey). Contents are not read: a
// walk of the 43,700 files of The Fire Rises takes 2-3 s.
function fingerprintMods(mods, listFiles, statFile) {
  const started = Date.now();
  const hash = crypto.createHash('sha1');
  let files = 0;
  const perMod = mods.map((mod) => ({ mod, rows: [] }));
  const finish = () => {
    for (const { mod, rows } of perMod) {
      rows.sort();
      files += rows.length;
      hash.update(`mod\u0000${mod.name || ''}\u0000${mod.version || ''}\u0000${rows.length}\n`);
      for (const row of rows) hash.update(`${row}\n`);
    }
    return { key: hash.digest('hex').slice(0, 16), files, mods: perMod.length, ms: Date.now() - started, checkedAt: new Date().toISOString() };
  };
  const row = (root, file, st) => `${path.relative(root, file).replace(/\\/g, '/')}|${st.size}|${Math.round(st.mtimeMs)}`;
  if (!listFiles) {
    for (const { mod, rows } of perMod) {
      if (!mod.path) continue;
      for (const file of walkFiles(mod.path)) {
        try {
          rows.push(row(mod.path, file, fs.statSync(file)));
        } catch {
          // removed while walking: the next fingerprint sees it gone
        }
      }
    }
    return finish();
  }
  return (async () => {
    for (const { mod, rows } of perMod) {
      if (!mod.path) continue;
      const list = await listFiles(mod.path);
      for (let i = 0; i < list.length; i += 256) {
        const batch = list.slice(i, i + 256);
        const stats = await Promise.all(batch.map((file) => statFile(file).catch(() => null)));
        stats.forEach((st, k) => { if (st) rows.push(row(mod.path, batch[k], st)); });
      }
    }
    return finish();
  })();
}

function gameVersionFromLauncher(gameDir) {
  try {
    const p = path.join(gameDir, 'launcher-settings.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    return j.rawVersion || j.version || null;
  } catch {
    return null;
  }
}

function sharedModPath(root, relative) {
  if (!root || !relative || path.win32.isAbsolute(relative) || /[:\0]/.test(relative)) return null;
  const segments = relative.split(/[\\/]/);
  if (segments.some(part => !part || part === '.' || part === '..')) return null;
  try {
    const candidate = path.join(root, ...segments);
    const resolved = path.relative(fs.realpathSync(root), fs.realpathSync(candidate));
    return resolved && !resolved.startsWith('..' + path.sep) && resolved !== '..' && !path.isAbsolute(resolved)
      ? candidate : null;
  } catch {
    return null;
  }
}

function sharedDescriptor(userDataDir, entry) {
  const normalized = String(entry).replace(/\\/g, '/');
  if (path.win32.isAbsolute(normalized)) return sharedModPath(userDataDir, 'mod/' + path.win32.basename(normalized));
  return normalized.startsWith('mod/') ? sharedModPath(userDataDir, normalized) : null;
}

function sharedContent(config, descriptor, descriptorPath) {
  const source = String(descriptor.path || '').replace(/\\/g, '/');
  const workshopId = descriptor.remoteFileId || /\/workshop\/content\/394360\/(\d+)\/?$/i.exec(source)?.[1];
  if (workshopId && /^\d+$/.test(workshopId)) return sharedModPath(config.workshopDir, workshopId);
  if (source.startsWith('mod/')) return sharedModPath(config.userDataDir, source.replace(/\/$/, ''));
  const adjacent = path.relative(config.userDataDir, descriptorPath).replace(/\.mod$/i, '');
  return sharedModPath(config.userDataDir, adjacent);
}

class Playset {
  constructor(config) {
    this.config = config;
    this.userDataDir = config.userDataDir;
    this.gameDir = config.gameDir;
    this.enabledMods = [];
    this.gameVersion = null;
    this.playsetId = null;
  }

  load() {
    const shared = this.config.inputMode === 'shared';
    this.gameVersion = gameVersionFromLauncher(this.gameDir);
    const dlcLoadPath = path.join(this.userDataDir, 'dlc_load.json');
    let enabled = [];
    let disabledDlcs = [];
    let launcherReadable = false;
    try {
      const j = JSON.parse(fs.readFileSync(dlcLoadPath, 'utf8').replace(/^\uFEFF/, ''));
      enabled = Array.isArray(j.enabled_mods) ? j.enabled_mods : [];
      launcherReadable = Array.isArray(j.enabled_mods);
      disabledDlcs = Array.isArray(j.disabled_dlcs) ? j.disabled_dlcs : [];
    } catch {
      enabled = [];
    }
    let dlcSignature = null;
    try {
      dlcSignature = fs.readFileSync(path.join(this.userDataDir, 'dlc_signature'), 'utf8').trim();
    } catch {
      dlcSignature = null;
    }
    this.dlcSignature = dlcSignature;
    this.disabledDlcs = disabledDlcs;
    const mods = [];
    let unreadableDescriptors = 0;
    let unreadableMods = 0;
    // Observation-only companion mods (telemetry logging, the follow button) add no
    // game content, so they are not part of the playset identity or its files.
    const companions = new Set(Array.isArray(this.config.companionMods) ? this.config.companionMods : DEFAULT_COMPANION_MODS);
    this.companionMods = [];
    for (const rel of enabled) {
      if (companions.has((shared ? path.win32 : path).basename(String(rel)).replace(/\.mod$/i, ''))) {
        this.companionMods.push(rel);
        continue;
      }
      if (shared) {
        const descriptorPath = sharedDescriptor(this.userDataDir, rel);
        let desc;
        try {
          if (descriptorPath) desc = readDescriptor(descriptorPath);
        } catch {
          // 启动器可能正在更新描述文件，下次继续读取。
        }
        if (!desc?.name) {
          unreadableDescriptors += 1;
          continue;
        }
        const modPath = sharedContent(this.config, desc, descriptorPath);
        if (!modPath) unreadableMods += 1;
        mods.push({ ...desc, path: modPath, descriptorPath });
        continue;
      }
      const descriptorPath = path.isAbsolute(rel) ? rel : path.join(this.userDataDir, rel);
      if (!fs.existsSync(descriptorPath)) continue;
      const desc = readDescriptor(descriptorPath);
      let modPath = desc.path;
      if (modPath && !path.isAbsolute(modPath)) modPath = path.resolve(this.userDataDir, modPath);
      if (!modPath || !fs.existsSync(modPath)) {
        // Some descriptors omit path; the directory next to the descriptor is the mod root.
        const guess = descriptorPath.replace(/\.mod$/i, '');
        if (fs.existsSync(guess)) modPath = guess;
      }
      mods.push({ ...desc, path: modPath, descriptorPath });
    }
    this.enabledMods = mods;
    if (shared) this.sharedDefinitions = {
      gameMounted: this.config.sharedGameMounted, gameReadable: Boolean(this.gameVersion),
      launcherReadable, unreadableDescriptors, unreadableMods,
      complete: Boolean(this.gameVersion) && launcherReadable && !unreadableDescriptors && !unreadableMods,
    };
    // Display names of the companion mods, enabled or not: a save made with them
    // lists them in its `mods` header, and they are not game content.
    this.companionNames = new Set();
    const registryFile = this.config.dataDir ? path.join(this.config.dataDir, COMPANION_REGISTRY) : null;
    const registry = registryFile ? readCompanionRegistry(registryFile) : {};
    let learned = false;
    for (const base of companions) {
      const known = Array.isArray(registry[base]) ? registry[base].filter((n) => typeof n === 'string') : [];
      for (const name of known) this.companionNames.add(name);
      const file = path.join(this.userDataDir, 'mod', `${base}.mod`);
      try {
        const desc = readDescriptor(file);
        if (desc.name) {
          this.companionNames.add(desc.name);
          if (!known.includes(desc.name)) {
            registry[base] = [...known, desc.name];
            learned = true;
          }
        }
      } catch {
        // descriptor not installed
      }
    }
    if (learned && registryFile) writeCompanionRegistry(registryFile, registry);
    const slug = JSON.stringify({
      gameVersion: this.gameVersion,
      disabledDlcs,
      dlcSignature,
      mods: mods.map((m) => `${m.name || ''}@${m.version || ''}`),
    });
    const hash = crypto.createHash('sha1').update(slug).digest('hex').slice(0, 10);
    const readable = [
      'hoi4',
      String(this.gameVersion || 'unknown').replace(/[^A-Za-z0-9.]+/g, '-'),
      ...mods.map((m) => String(m.name || 'mod').replace(/[^A-Za-z0-9]+/g, '').slice(0, 14)),
    ].join('-');
    this.playsetId = `${readable}-${hash}`.slice(0, 160);
    this._modFiles = null;
    return this;
  }

  // Fingerprint of the enabled mods' files (see fingerprintMods); computed on
  // first use and kept.
  modFiles() {
    if (!this._modFiles) this._modFiles = fingerprintMods(this.enabledMods);
    return this._modFiles;
  }

  // A fingerprint just read (modFilesNow) for the same mods, kept instead of
  // walking the files again.
  useModFiles(fingerprint) {
    this._modFiles = fingerprint;
    return this;
  }

  // The same fingerprint read again now, without blocking (for periodic checks).
  modFilesNow() {
    return fingerprintMods(this.enabledMods, walkFilesAsync, (file) => fs.promises.stat(file));
  }

  // Identity of everything built from the game and mod files (localisation,
  // definitions, telemetry mod): the playset plus its mods' files.
  contentKey() {
    return `${this.playsetId}|${this.modFiles().key}`;
  }

  // A save records the mods the game ran with (display names, the `mods` header of
  // a text save). true = the same mod set as this playset (companion mods aside),
  // false = another mod set, null = the save does not say.
  sameModSet(saveModNames) {
    if (!Array.isArray(saveModNames)) return null;
    if (this.sharedDefinitions && (!this.sharedDefinitions.launcherReadable || this.sharedDefinitions.unreadableDescriptors)) return null;
    const saved = new Set(saveModNames.filter((n) => !this.companionNames.has(n)));
    const active = new Set(this.enabledMods.map((m) => m.name).filter(Boolean));
    return saved.size === active.size && [...saved].every((n) => active.has(n));
  }

  // Returns active directories for a replace_path-aware directory such as
  // history/states or events. Later mods override the previous content.
  resolveDir(relDir) {
    const normalized = relDir.replace(/\\/g, '/').replace(/\/+$/, '');
    const sources = [];
    const vanillaDir = path.join(this.gameDir, normalized);
    if (fs.existsSync(vanillaDir)) sources.push(vanillaDir);
    for (const mod of this.enabledMods) {
      if (!mod.path) continue;
      const replaces = mod.replacePaths.some((p) => p === normalized || p.startsWith(normalized + '/'));
      if (replaces) sources.length = 0;
      const dir = path.join(mod.path, normalized);
      if (fs.existsSync(dir)) sources.push(dir);
    }
    return sources;
  }

  resolveFiles(relDir) {
    const sources = this.resolveDir(relDir);
    const byRel = new Map();
    for (const dir of sources) {
      for (const file of walkFiles(dir)) {
        const rel = path.relative(dir, file).replace(/\\/g, '/');
        byRel.set(rel, file);
      }
    }
    return [...byRel.values()];
  }

  resolveFile(relPath) {
    const normalized = relPath.replace(/\\/g, '/');
    let found = null;
    const vanilla = path.join(this.gameDir, normalized);
    if (fs.existsSync(vanilla)) found = vanilla;
    for (const mod of this.enabledMods) {
      if (!mod.path) continue;
      const replaces = mod.replacePaths.some((p) => normalized === p || normalized.startsWith(p + '/'));
      if (replaces) found = null;
      const candidate = path.join(mod.path, normalized);
      if (fs.existsSync(candidate)) found = candidate;
    }
    return found;
  }

  getActiveEventFiles() {
    return this.resolveFiles('events').filter((f) => f.toLowerCase().endsWith('.txt'));
  }

  getActiveStateFiles() {
    return this.resolveFiles('history/states').filter((f) => f.toLowerCase().endsWith('.txt'));
  }

  getLocalisationFiles() {
    const files = [];
    const addDir = (dir) => {
      const found = [];
      for (const f of walkFiles(dir)) {
        if (f.toLowerCase().endsWith('.yml')) found.push(f);
      }
      found.sort();
      files.push(...found);
    };
    const vanilla = path.join(this.gameDir, 'localisation');
    if (fs.existsSync(vanilla)) {
      // Only the language the game is configured for, plus English fallback.
      for (const lang of ['simp_chinese', 'english']) {
        const d = path.join(vanilla, lang);
        if (fs.existsSync(d)) addDir(d);
      }
    }
    for (const mod of this.enabledMods) {
      if (!mod.path) continue;
      const d = path.join(mod.path, 'localisation');
      if (fs.existsSync(d)) addDir(d);
    }
    return files;
  }
}

// Content identity of a playset (Playset.contentKey). Stand-ins used by scripts
// and tests carry only a playsetId.
function contentKeyOf(playset) {
  if (!playset) return null;
  return typeof playset.contentKey === 'function' ? playset.contentKey() : playset.playsetId;
}

module.exports = { Playset, readDescriptor, walkFiles, contentKeyOf };
