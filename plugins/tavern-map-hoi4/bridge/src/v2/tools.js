'use strict';

// External helper programs the bridge runs by itself: the game-map builder
// (scripts/build-game-map.py: numpy, OpenCV, rasterio, shapely) and the HOI4 Live
// Tools telemetry mod generator. Their location comes from the profile
// (`python`, `toolsDir`, `liveToolsDir`) or is found next to the game folder or
// the bridge folder. Nothing here depends on which mods are played.

const fs = require('fs');
const path = require('path');

function toolsDir(config) {
  const candidates = [
    config.toolsDir,
    process.env.HOI4_TOOLS_DIR,
    config.gameDir ? path.join(path.dirname(config.gameDir), '.tools') : null,
    config.root ? path.join(path.dirname(config.root), '.tools') : null,
  ].filter(Boolean);
  return candidates.find((dir) => fs.existsSync(dir)) || null;
}

function python(config) {
  return config.python || process.env.HOI4_PYTHON || 'python';
}

// Folders added to PYTHONPATH for the map builder.
function mapPythonPath(config) {
  const tools = toolsDir(config);
  return [process.env.HOI4_PYDEPS, tools ? path.join(tools, 'pydeps') : null].filter((p) => p && fs.existsSync(p));
}

// HOI4 Live Tools: the newest <tools>/hoi4-live-tools/<version>/ holding the
// hoi4_live package, plus its dependency folder.
function liveTools(config) {
  const tools = toolsDir(config);
  const base = config.liveToolsDir || (tools ? path.join(tools, 'hoi4-live-tools') : null);
  if (!base || !fs.existsSync(base)) return null;
  let root = fs.existsSync(path.join(base, 'hoi4_live')) ? base : null;
  if (!root) {
    const versions = fs.readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(base, entry.name, 'hoi4_live')))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (versions.length) root = path.join(base, versions[versions.length - 1]);
  }
  if (!root) return null;
  const deps = [config.liveToolsDeps, tools ? path.join(tools, 'hoi4-live-deps') : null].filter((p) => p && fs.existsSync(p));
  return { root, version: path.basename(root), pythonPath: [root, ...deps] };
}

// Natural Earth 1:50m land polygons (public domain): the real coastlines the game
// map is aligned with (scripts/georeference-map.py).
function landOutline(config) {
  const tools = toolsDir(config);
  return [config.landOutline, tools ? path.join(tools, 'natural-earth', 'ne_50m_land.geojson') : null].find((p) => p && fs.existsSync(p)) || null;
}

function mapshaper(config) {
  const tools = toolsDir(config);
  return [config.mapshaperCli, process.env.HOI4_MAPSHAPER_CLI,
    tools ? path.join(tools, 'mapshaper', 'node_modules', 'mapshaper', 'bin', 'mapshaper') : null]
    .find((file) => file && fs.existsSync(file)) || null;
}

function pythonEnv(paths) {
  return { ...process.env, PYTHONPATH: [...paths, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter), PYTHONIOENCODING: 'utf-8' };
}

// Last meaningful line of a child's stderr, for status and logs.
function lastLine(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 300) : null;
}

module.exports = { toolsDir, python, mapPythonPath, liveTools, landOutline, mapshaper, pythonEnv, lastLine };
