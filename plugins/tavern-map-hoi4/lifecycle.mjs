import { spawn } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { findGameDirectories, isGameDirectory, localGameDirectory } from './game-directory.mjs';

const require = createRequire(import.meta.url);
const START_TIMEOUT = 120_000;
const HEALTH_TIMEOUT = 2_000;
const HEALTH_STALE = 1_000;
const pendingStates = new Set(['starting', 'probe_timeout']);
const bundledBridge = fileURLToPath(new URL('./bridge/', import.meta.url));

function mountedPath(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) return null;
  const input = value.trim();
  // 路径来自酒馆服务器的文件系统，账号和挂载由操作系统管理。
  if (input.includes('\0') || /^[\\/]{2}/.test(input)) return null;
  if (process.platform === 'win32' && !/^[a-z]:[\\/][^<>:"|?*\x00-\x1f]*$/i.test(input)) return null;
  if (!path.isAbsolute(input)) return null;
  return path.resolve(input);
}

async function readable(directory, type) {
  try {
    await fs.promises.access(directory, fs.constants.R_OK);
    const info = await fs.promises.stat(directory);
    return type === 'file' ? info.isFile() : info.isDirectory();
  } catch {
    return false;
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.pending';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function localProbe(target, url, token) {
  return new Promise((resolve, reject) => {
    const request = http.request({ ...target, path: url, method: token ? 'HEAD' : 'GET',
      headers: token ? { authorization: 'Bearer ' + token } : {}, agent: false }, (response) => {
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 4096) request.destroy(new Error('health_response_too_large'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8') }));
    });
    const timeout = setTimeout(() => request.destroy(Object.assign(new Error('health_timeout'), { code: 'HEALTH_TIMEOUT' })),
      HEALTH_TIMEOUT);
    request.on('error', reject);
    request.on('close', () => clearTimeout(timeout));
    request.end();
  });
}

export class LocalBridge {
  constructor(file, bundle = bundledBridge, { shared = false } = {}) {
    this.file = file;
    this.bundle = bundle;
    this.shared = shared;
    this.hasBundle = fs.existsSync(path.join(bundle, 'src', 'index-v2.js'));
    this.state = { status: this.hasBundle ? shared ? 'shared_setup' : 'local_setup' : 'disabled' };
  }

  configure() {
    const settings = fs.existsSync(this.file) ? readJson(this.file) : {};
    const managed = this.shared || settings.bridgeRoot === undefined;
    if (managed && !this.hasBundle) return false;
    const root = managed ? this.bundle : settings.bridgeRoot;
    if (typeof root !== 'string' || !path.isAbsolute(root) ||
      (!managed && (typeof settings.profile !== 'string' || !settings.profile.trim()))) {
      throw new Error('invalid_local_settings');
    }
    const config = require(path.join(root, 'src', 'config.js'));
    this.entry = path.join(root, 'src', 'index-v2.js');
    let profile = settings.profile;
    if (this.shared) {
      const { userDataDir, gameDir, workshopDir } = settings;
      if (!mountedPath(userDataDir)) return false;
      const source = process.platform === 'win32' ? userDataDir.toLowerCase() : userDataDir;
      const key = createHash('sha256').update(source).digest('hex');
      const dataDir = path.join(path.dirname(this.file), 'tavern-map-hoi4', 'shared', key);
      profile = path.join(dataDir, 'profile.json');
      writeJson(profile, {
        inputMode: 'shared', host: '127.0.0.1', port: Number(process.env.HOI4_SHARED_BRIDGE_PORT || 48146),
        dataDir, tokenFile: path.join(dataDir, 'token.txt'), manageTelemetryMod: false,
        userDataDir, gameDir: gameDir || path.join(dataDir, 'no-game-source'), sharedGameMounted: !!gameDir,
        workshopDir,
      });
    } else if (managed) {
      const dataDir = path.join(path.dirname(this.file), 'tavern-map-hoi4');
      profile = path.join(dataDir, 'local-profile.json');
      if (!fs.existsSync(profile)) writeJson(profile, {
        host: '127.0.0.1', port: 48141, dataDir, tokenFile: path.join(dataDir, 'token.txt'),
      });
    }
    const { file } = config.resolveConfigFile(['node', this.entry, '--config', profile], {});
    this.profile = config.readConfig({ file });
    if (this.profile.host !== '127.0.0.1' || !Number.isInteger(this.profile.port) ||
      this.profile.port < 1 || this.profile.port > 65535 || !Number.isSafeInteger(this.profile.nodeMaxOldSpaceMb) ||
      this.profile.nodeMaxOldSpaceMb <= 0 || typeof config.instanceId !== 'function') {
      throw new Error('invalid_loopback_profile');
    }
    this.identity = config.instanceId(this.profile);
    this.configuredGameDir = this.shared ? this.profile.gameDir
      : [process.env.HOI4_GAME_DIR, settings.gameDir, readJson(file).gameDir].find(isGameDirectory);
    this.confirmGame = managed && !this.configuredGameDir;
    this.target = { host: this.profile.host, port: this.profile.port };
    this.readToken = () => config.readToken(this.profile.tokenFile);
    this.lastProbe = 0;
    this.verifiedBoot = undefined;
    return true;
  }

  async probe() {
    let result;
    try {
      result = await localProbe(this.target, '/v2/health');
    } catch (error) {
      if (error.code === 'ECONNREFUSED') return { status: 'offline' };
      if (error.code === 'HEALTH_TIMEOUT' || error.code === 'ECONNRESET') return { status: 'probe_timeout' };
      return { status: 'port_conflict' };
    }
    const { status, headers, body } = result;
    const actual = Buffer.from(headers['x-hoi4-bridge-instance'] || '');
    const expected = Buffer.from(this.identity);
    if (status !== 200 || actual.length !== expected.length || !timingSafeEqual(actual, expected) ||
      typeof headers['x-hoi4-bridge-boot'] !== 'string') return { status: 'port_conflict' };
    let health;
    try { health = JSON.parse(body); } catch { return { status: 'port_conflict' }; }
    if (health?.game !== 'hoi4' || health.protocolVersion !== 2) return { status: 'port_conflict' };
    if (health.status === 'error') return { status: 'start_failed' };
    if (health.status !== 'ok') return { status: 'starting' };
    const boot = headers['x-hoi4-bridge-boot'];
    const token = this.readToken();
    if (!token) return { status: 'bridge_auth_failed' };
    if (boot !== this.verifiedBoot || token !== this.verifiedToken) {
      const auth = await localProbe(this.target, '/v2/status', token).catch(() => null);
      if (!auth) return { status: 'bridge_unavailable' };
      if (auth.status !== 200) return { status: 'bridge_auth_failed' };
      this.verifiedBoot = boot;
      this.verifiedToken = token;
    }
    const owned = this.child && boot === this.childBoot;
    return { status: 'ready', source: owned ? 'started' : 'existing', instanceId: this.identity };
  }

  begin() {
    if (this.stopping || this.task || this.state.status === 'ready') return;
    this.state = { status: 'starting' };
    this.task = this.start().catch(error => {
      console.error('[Tavern Map HOI4] 桥接启动失败', error.code || error.name);
      this.state = { status: 'configuration_error' };
    }).finally(() => { this.task = undefined; });
  }

  async start() {
    if (!this.configure()) {
      this.state = { status: this.shared && this.hasBundle ? 'shared_setup' : 'disabled' };
      return;
    }
    let current = await this.probe();
    if (current.status === 'offline' && !this.child && !this.stopping) {
      const configured = this.configuredGameDir;
      const candidates = this.shared ? [configured]
        : configured ? (isGameDirectory(configured) ? [configured] : []) : await findGameDirectories();
      if (this.stopping) return;
      if (candidates.length !== 1 || this.confirmGame) {
        this.state = candidates.length ? { status: 'choose_game', candidates } : { status: 'game_missing' };
        return;
      }
      this.launch(candidates[0]);
    } else if (!pendingStates.has(current.status) && current.status !== 'offline') {
      this.state = current;
      this.lastProbe = Date.now();
      return;
    }

    const deadline = Date.now() + START_TIMEOUT;
    do {
      await wait(500);
      if (this.stopping) return;
      current = await this.probe();
      if (current.status === 'offline' && !this.child) current = { status: 'start_failed' };
    } while ((current.status === 'offline' || pendingStates.has(current.status)) && Date.now() < deadline);
    this.state = current.status === 'offline' || pendingStates.has(current.status) ? { status: 'start_timeout' } : current;
    this.lastProbe = Date.now();
  }

  launch(gameDir) {
    this.childBoot = randomUUID();
    const child = spawn(process.execPath, ['--max-old-space-size=' + this.profile.nodeMaxOldSpaceMb,
      this.entry, '--config', this.profile.configFile], {
      cwd: path.dirname(path.dirname(this.entry)),
      env: { ...process.env, HOI4_GAME_DIR: gameDir, HOI4_BRIDGE_BOOT_ID: this.childBoot },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true,
    });
    this.child = child;
    child.on('error', error => console.error('[Tavern Map HOI4] 桥接子进程错误', error.message));
    child.once('close', () => {
      if (this.child === child) this.child = undefined;
      this.lastProbe = 0;
    });
  }

  async status() {
    const refresh = ['ready', 'offline', 'bridge_unavailable', 'start_timeout', 'start_failed'].includes(this.state.status) ||
      pendingStates.has(this.state.status);
    if (this.target && refresh && !this.task && !this.stopping && Date.now() - this.lastProbe >= HEALTH_STALE) {
      this.checking ??= this.probe().then(state => {
        this.state = state;
        this.lastProbe = Date.now();
      }).finally(() => { this.checking = undefined; });
      await this.checking;
    }
    return this.state;
  }

  selectGame(input) {
    if (this.task || this.child || !['choose_game', 'game_missing'].includes(this.state.status)) return null;
    const fromSteam = this.state.candidates?.includes(input);
    const dir = fromSteam && isGameDirectory(input) ? input : localGameDirectory(input);
    if (!dir) return { ...this.state, status: 'invalid_game_directory' };
    const settings = fs.existsSync(this.file) ? readJson(this.file) : {};
    writeJson(this.file, { ...settings, gameDir: dir });
    this.begin();
    return this.state;
  }

  sharedState() {
    const directories = fs.existsSync(this.file) ? readJson(this.file) : undefined;
    return { ...this.state, directories };
  }

  async selectShared(input) {
    if (!this.hasBundle) return this.state;
    if (this.selecting || this.task || this.stopping) return { status: 'shared_busy' };
    const userDataDir = mountedPath(input?.userDataDir);
    const gameDir = input?.gameDir ? mountedPath(input.gameDir) : null;
    const workshopDir = input?.workshopDir ? mountedPath(input.workshopDir) : null;
    if (!userDataDir || (input?.gameDir && !gameDir) || (input?.workshopDir && !workshopDir)) {
      return { status: 'invalid_shared_path' };
    }
    this.selecting = true;
    try {
      const previous = this.sharedState().directories;
      const directories = { userDataDir, gameDir, workshopDir };
      if (previous && Object.keys(directories).every(key => previous[key] === directories[key])) {
        await this.status();
        this.begin();
        return this.sharedState();
      }
      const checks = Promise.all([
        readable(path.join(userDataDir, 'save games'), 'directory'),
        !gameDir || Promise.all([
          readable(path.join(gameDir, 'hoi4.exe'), 'file'),
          readable(path.join(gameDir, 'common'), 'directory'),
          readable(path.join(gameDir, 'map'), 'directory'),
        ]).then(parts => parts.every(Boolean)),
        !workshopDir || readable(workshopDir, 'directory'),
      ]);
      let timer;
      let result;
      try {
        result = await Promise.race([checks, new Promise(resolve => { timer = setTimeout(resolve, 6000); })]);
      } finally { clearTimeout(timer); }
      if (!result) return { status: 'shared_mount_timeout' };
      if (!result[0]) return { status: 'shared_saves_unreadable' };
      if (!result[1]) return { status: 'shared_game_unreadable' };
      if (!result[2]) return { status: 'shared_workshop_unreadable' };
      const state = await this.status();
      if (this.stopping) return { status: 'shared_busy' };
      if (state.source === 'existing') return { status: 'shared_in_use' };
      const stopped = await this.stop();
      this.stopping = false;
      if (!stopped) return { status: 'shared_busy' };
      writeJson(this.file, directories);
      this.target = undefined;
      this.state = { status: 'shared_setup' };
      this.begin();
      return this.sharedState();
    } finally {
      this.selecting = false;
    }
  }

  async stop() {
    this.stopping = true;
    const child = this.child;
    if (!child) return true;
    const closed = new Promise(resolve => child.once('close', resolve));
    if (child.connected) child.send('hoi4-bridge:shutdown', error => {
      if (error && child.connected) child.disconnect();
    });
    const timeout = new AbortController();
    try {
      await Promise.race([closed, wait(4000, undefined, { signal: timeout.signal }).then(() => child.kill())]);
      if (this.child === child) await Promise.race([closed, wait(2000, undefined, { signal: timeout.signal })]);
      return this.child !== child;
    } finally {
      timeout.abort();
    }
  }
}
