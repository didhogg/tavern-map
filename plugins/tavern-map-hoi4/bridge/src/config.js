'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  host: '127.0.0.1',
  port: 48140,
  userDataDir: path.join(process.env.USERPROFILE || '', 'Documents', 'Paradox Interactive', 'Hearts of Iron IV'),
  gameDir: path.join(process.env['ProgramFiles(x86)'] || process.env.ProgramFiles || 'C:\\Program Files (x86)',
    'Steam', 'steamapps', 'common', 'Hearts of Iron IV'),
  allowedOrigins: [
    'tauri://localhost',
    'https://tauri.localhost',
    'http://tauri.localhost',
    'http://localhost:8000',
    'http://127.0.0.1:8000',
    'http://localhost:5173',
  ],
  eventRetention: 500,
  frameEventPage: 100,
  observationLimit: 1200,
  frameMaxBytes: 8 * 1024 * 1024,
  saveSettleMs: 1500,
  scanIntervalMs: 2000,
  logPollIntervalMs: 1000,
  logTailBytes: 8 * 1024 * 1024,
  persistDebounceMs: 1000,
  sqliteCacheMiB: 256,
  nodeMaxOldSpaceMb: 8192,
  precompute: true,
  mapSimplifyPixels: 1,
  mapSmoothPixels: 0.5,
  mapSmootherTimeoutSeconds: 60,
  guiGraphMaxNodes: 10_000_000,
  guiGraphTimeoutMs: 300_000,
  guiFontMaxBytes: 16 * 1024 * 1024,
  guiRowYTolerance: 6,
  saveViewerTimeoutMs: 180_000,
  artifactMaxBytes: 4 * 1024 ** 3,
  artifactMaxSingleBytes: 1024 ** 3,
  // Value history (src/v2/history.js): 'tiers' keeps every save of the last
  // historyFineDays game days and one point per game month for historyMonths months
  // before them; 'all' keeps every value version.
  historyRetention: 'tiers',
  historyFineDays: 30,
  historyMonths: 12,
  historyDeleteBatch: 20000,
  historyCacheRows: 1000000,
};

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

// Which configuration file this process uses. A profile is chosen with
// `--config <file>` or HOI4_BRIDGE_CONFIG; without one the legacy ROOT/config.json applies.
// A bare profile name ("dev") resolves to ROOT/profiles/dev.json.
function resolveConfigFile(argv = process.argv, env = process.env) {
  let selected = null;
  const index = argv.indexOf('--config');
  if (index >= 0 && argv[index + 1]) selected = argv[index + 1];
  else if (env.HOI4_BRIDGE_CONFIG) selected = env.HOI4_BRIDGE_CONFIG;
  if (!selected) return { file: path.join(ROOT, 'config.json'), explicit: false };
  if (!/[\\/]|\.json$/i.test(selected)) selected = path.join(ROOT, 'profiles', `${selected}.json`);
  return { file: path.resolve(ROOT, selected), explicit: true };
}

// Pure read: no files are created. Used by the server (through loadConfig) and by scripts.
function readConfig(options = {}) {
  const { file, explicit } = options.file ? { file: path.resolve(options.file), explicit: true } : resolveConfigFile();
  const fileConfig = readJson(file);
  if (explicit && !fileConfig) throw new Error(`HOI4 bridge profile is missing or not valid JSON: ${file}`);
  const baseDir = explicit ? path.dirname(file) : ROOT;
  const config = { ...DEFAULTS, ...(fileConfig || {}), root: ROOT, configFile: fileConfig ? file : null };
  if (config.inputMode !== 'shared') {
    if (process.env.HOI4_BRIDGE_HOST) config.host = process.env.HOI4_BRIDGE_HOST;
    if (process.env.HOI4_BRIDGE_PORT) config.port = Number(process.env.HOI4_BRIDGE_PORT);
    if (process.env.HOI4_USER_DATA) config.userDataDir = process.env.HOI4_USER_DATA;
    if (process.env.HOI4_GAME_DIR) config.gameDir = process.env.HOI4_GAME_DIR;
  }
  if (!Array.isArray(config.allowedOrigins)) config.allowedOrigins = [...DEFAULTS.allowedOrigins];
  config.saveDir = path.join(config.userDataDir, 'save games');
  config.logsDir = path.join(config.userDataDir, 'logs');
  config.logFile = path.join(config.logsDir, 'game.log');
  config.dataDir = path.resolve(baseDir, config.dataDir || path.join(ROOT, 'data-v2'));
  config.dbFile = path.join(config.dataDir, 'bridge-v2.sqlite');
  config.contentDir = path.join(config.dataDir, 'content');
  if (config.saveViewerDir) config.saveViewerDir = path.resolve(baseDir, config.saveViewerDir);
  config.backupDir = path.join(config.dataDir, 'backups');
  config.tokenFile = config.tokenFile ? path.resolve(baseDir, config.tokenFile) : path.join(ROOT, 'config', 'token.txt');
  config.evidenceDir = path.resolve(baseDir, config.evidenceDir || path.join(ROOT, 'evidence'));
  return config;
}

function readToken(tokenFile) {
  if (process.env.HOI4_BRIDGE_TOKEN) return process.env.HOI4_BRIDGE_TOKEN;
  try {
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    if (token.length >= 16) return token;
  } catch {
    // missing
  }
  return null;
}

function loadToken(tokenFile) {
  const existing = readToken(tokenFile);
  if (existing) return existing;
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, token + '\r\n', { mode: 0o600 });
  return token;
}

function prepareConfig(config) {
  config.token = loadToken(config.tokenFile);
  fs.mkdirSync(config.dataDir, { recursive: true });
  return config;
}

// Server start-up: same as readConfig, plus the token (created when missing) and the data directory.
function loadConfig(options = {}) {
  return prepareConfig(readConfig(options));
}

function instanceId(config) {
  const locations = [config.configFile, config.dataDir, config.tokenFile, config.userDataDir].map((value) => {
    const resolved = value ? path.resolve(value) : '';
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  });
  return crypto.createHash('sha256').update(JSON.stringify(locations)).digest('hex');
}

module.exports = { loadConfig, prepareConfig, readConfig, readToken, resolveConfigFile, instanceId, ROOT, DEFAULTS };
