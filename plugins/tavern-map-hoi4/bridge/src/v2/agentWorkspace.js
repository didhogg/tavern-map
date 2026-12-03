'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { toolsDir } = require('./tools');

const WORKSPACE_ID = 'playset';

function agentPackage(config) {
  const tools = toolsDir(config);
  return config.agentToolsDir || (tools && path.join(tools, 'hoi4-agent-tools/node_modules/hoi4-agent-tools'));
}

function writeWorkspace(runDir, playset, settings) {
  const mod = playset.enabledMods.at(-1);
  const workspace = mod ? {
    root: mod.path,
    kind: 'dependency',
    gameRoot: playset.gameDir,
    replacePaths: mod.replacePaths,
    dependencies: playset.enabledMods.slice(0, -1).map(({ path: root, replacePaths }) => ({ root, replacePaths })),
  } : { root: playset.gameDir, kind: 'game' };
  const file = path.join(runDir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    serverStateRoot: path.join(runDir, 'state'),
    workspaceStorageRoot: path.join(runDir, 'workspaces'),
    profiles: ['all'],
    gameRoot: playset.gameDir,
    workspaces: [{ id: WORKSPACE_ID, name: 'Tavern Map', ...workspace }],
    artifactMaxBytes: settings.artifactMaxBytes,
    artifactMaxSingleBytes: settings.artifactMaxSingleBytes,
  }));
  return file;
}

module.exports = { agentPackage, WORKSPACE_ID, writeWorkspace };
