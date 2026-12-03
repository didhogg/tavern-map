'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { gunzipSync } = require('node:zlib');
const { DEFAULTS } = require('../config');

const EXTRACT_VERSION = 2;
const { agentPackage, WORKSPACE_ID, writeWorkspace } = require('./agentWorkspace');

function loadGuiGraph(playset, config, log = () => {}) {
  const started = Date.now();
  const pkg = agentPackage(config);
  let toolVersion = null;
  let key = null;
  const fail = (reason, details = {}) => {
    log('作者工具导出失败 ' + reason);
    return { graph: null, coverage: { status: 'failed', complete: false, reason, toolVersion, key, ms: Date.now() - started, ...details } };
  };
  if (!pkg || !fs.existsSync(path.join(pkg, 'dist/bin/stdio.js'))) return fail('agent_tools_not_found');
  try {
    toolVersion = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version;
    if (!toolVersion) return fail('agent_tools_version_missing');
    const schema = JSON.parse(fs.readFileSync(path.join(pkg, 'schemas/configuration.schema.json'), 'utf8'));
    const resolve = (node) => node.$ref ? node.$ref.slice(2).split('/').reduce((obj, key) => obj[key], schema) : node;
    const workspaceSchema = resolve(resolve(schema.properties.workspaces).items);
    const depLimit = resolve(workspaceSchema.properties.dependencies).maxItems;
    if (!Number.isSafeInteger(depLimit)) return fail('agent_tools_config_schema_changed');
    // 最后一层用只读工作区登记，其余模组保持启动器里的加载顺序。
    if (playset.enabledMods.length > depLimit) {
      return fail('agent_tools_mod_limit', { limit: depLimit, mods: playset.enabledMods.length });
    }
    if (playset.enabledMods.some((mod) => !mod.path || !fs.existsSync(mod.path))) return fail('agent_tools_mod_root_missing');
    // 作者工具的公开配置只能整体开关 DLC。显式关闭其中一部分时，报告差异，避免显示未启用内容。
    if (playset.disabledDlcs?.length) return fail('agent_tools_disabled_dlc_not_supported', { disabledDlcs: playset.disabledDlcs.length });
    const settings = Object.fromEntries(
      ['guiGraphMaxNodes', 'guiGraphTimeoutMs', 'artifactMaxBytes', 'artifactMaxSingleBytes']
        .map((name) => [name, config[name] ?? DEFAULTS[name]])
    );
    if (Object.values(settings).some((n) => !Number.isSafeInteger(n) || n < 1)
        || settings.artifactMaxSingleBytes > settings.artifactMaxBytes) {
      return fail('agent_tools_invalid_limits');
    }
    key = createHash('sha256').update(JSON.stringify([playset.contentKey(), toolVersion, EXTRACT_VERSION, settings])).digest('hex');
    const cacheDir = path.join(config.dataDir, 'gui-graph');
    const cacheFile = path.join(cacheDir, key + '.json.gz');
    const readGraph = () => JSON.parse(gunzipSync(fs.readFileSync(cacheFile)));
    let graph = null;
    if (fs.existsSync(cacheFile)) {
      try {
        graph = readGraph();
        if (!Array.isArray(graph.elements) || !Array.isArray(graph.scriptedGuis) || !graph.sourceHashes) graph = null;
      } catch {
        log('作者工具缓存读不出来，重新导出整套');
      }
    }
    const cached = Boolean(graph);
    if (!graph) {
      const workRoot = path.join(config.dataDir, 'agent-tools');
      fs.mkdirSync(workRoot, { recursive: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      const runDir = fs.mkdtempSync(path.join(workRoot, key.slice(0, 12) + '-'));
      const toolConfig = writeWorkspace(runDir, playset, settings);
      const tempFile = path.join(runDir, 'graph.json.gz');
      const env = { ...process.env };
      delete env.HOI4_BRIDGE_TOKEN;
      const result = spawnSync(process.execPath, ['--max-old-space-size=' + (config.nodeMaxOldSpaceMb || 8192),
        path.join(__dirname, 'gui-agent/export.js'), pkg, toolConfig, tempFile, WORKSPACE_ID,
        String(settings.guiGraphMaxNodes), String(settings.guiGraphTimeoutMs)], {
        cwd: runDir, encoding: 'utf8', timeout: settings.guiGraphTimeoutMs + 8000, windowsHide: true, env,
      });
      if (result.error) {
        return fail(result.error.code === 'ETIMEDOUT' ? 'agent_tools_timeout' : 'agent_tools_worker_failed');
      }
      let report;
      try { report = JSON.parse(result.stdout); } catch { return fail('agent_tools_worker_failed', { exitCode: result.status }); }
      if (result.status !== 0 || !report.ok) return fail(report.reason || 'agent_tools_export_failed', report.details);
      fs.renameSync(tempFile, cacheFile);
      graph = readGraph();
      graph.export = report.details;
    }
    const coverage = {
      status: graph.complete ? 'available' : 'partial',
      complete: graph.complete,
      reason: graph.complete ? null : 'agent_tools_sources_incomplete',
      diagnostics: graph.diagnostics,
      skippedSources: graph.skippedSources,
      ...(graph.export || {}),
      toolVersion, key, cached, ms: Date.now() - started,
    };
    log('作者工具 ' + (cached ? '使用缓存' : '分页导出完成') + ' ' + coverage.ms + 'ms，' + graph.elements.length + ' 个界面元素');
    return { graph, coverage };
  } catch (e) {
    return fail('agent_tools_cache_or_config_error', { code: e.code || e.name });
  }
}

module.exports = { loadGuiGraph };
