import { execFile } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const query = promisify(execFile);
const steamAppId = '394360';

export function isGameDirectory(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return false;
  try {
    return statSync(path.join(dir, 'hoi4.exe')).isFile() &&
      ['common', 'map'].every(name => statSync(path.join(dir, name)).isDirectory());
  } catch {
    return false;
  }
}

export function localGameDirectory(value) {
  if (typeof value !== 'string') return;
  const input = value.trim();
  // Reject network and device paths before any access to a user-supplied path.
  const localPath = /^[A-Za-z]:[\\/][^<>:"|?*\x00-\x1f]*$/;
  if (process.platform !== 'win32' || !localPath.test(input)) return;
  try {
    const dir = realpathSync.native(path.resolve(input));
    if (localPath.test(dir) && isGameDirectory(dir)) return dir;
  } catch { /* The directory can disappear between selection and validation. */ }
}

function keyValues(file, key) {
  // Steam's install metadata uses quoted keys and values with escaped backslashes.
  const pattern = new RegExp('^\\s*"' + key + '"\\s+"((?:\\\\.|[^"\\\\])*)"', 'gmi');
  try {
    return [...readFileSync(file, 'utf8').matchAll(pattern)].map(match => match[1].replace(/\\(["\\])/g, '$1'));
  } catch {
    return [];
  }
}

async function steamRoot(registryKey, property) {
  try {
    const { stdout } = await query('reg.exe', ['query', registryKey, '/v', property], { windowsHide: true, timeout: 2500 });
    return stdout.match(/REG_SZ[ \t]+([^\r\n]+)/)?.[1].trim();
  } catch {
    return undefined;
  }
}

export async function findGameDirectories() {
  if (process.platform !== 'win32') return [];
  const roots = await Promise.all([
    steamRoot('HKCU\\Software\\Valve\\Steam', 'SteamPath'),
    steamRoot('HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'),
  ]);
  return gamesInSteamLibraries(roots);
}

export function gamesInSteamLibraries(roots) {
  const found = new Map();
  for (const root of new Set(roots.filter(Boolean))) {
    const libraries = [root, ...keyValues(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'path')];
    for (const library of libraries) {
      const apps = path.join(library, 'steamapps');
      for (const name of keyValues(path.join(apps, 'appmanifest_' + steamAppId + '.acf'), 'installdir')) {
        if (name !== path.basename(name)) continue;
        const dir = path.join(apps, 'common', name);
        if (!isGameDirectory(dir)) continue;
        try {
          const resolved = realpathSync.native(dir);
          found.set(resolved.toLowerCase(), resolved);
        } catch { /* A Steam library may have been removed during discovery. */ }
      }
    }
  }
  return [...found.values()];
}
