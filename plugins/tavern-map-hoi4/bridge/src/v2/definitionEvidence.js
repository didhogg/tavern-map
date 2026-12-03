'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { agentPackage, writeWorkspace, WORKSPACE_ID } = require('./agentWorkspace');
const { session, readArtifact } = require('./gui-agent/export');
const { DEFAULTS } = require('../config');

class DefinitionEvidence {
  constructor(config, content, write = (fn) => fn()) {
    this.config = config;
    this.content = content;
    this.write = write;
    this.pending = null;
    this.cached = null;
  }

  read(playset, def) {
    const key = playset.contentKey() + ':' + def.definitionId;
    if (this.cached?.key === key) return this.cached.result;
    if (this.pending) return this.pending.key === key ? this.pending.promise
      : { status: 'unavailable', reason: 'author_report_busy' };
    const promise = this.inspect(playset, def)
      .then((result) => {
        if (result.contentId) this.cached = { key, result };
        return result;
      })
      .catch((error) => ({ status: 'unavailable', reason: error.reason || 'author_report_failed' }))
      .finally(() => { this.pending = null; });
    this.pending = { key, promise };
    return promise;
  }

  async inspect(playset, def) {
    const pkg = agentPackage(this.config);
    if (!pkg || !fs.existsSync(path.join(pkg, 'dist/bin/stdio.js'))) {
      return { status: 'unavailable', reason: 'agent_tools_not_found' };
    }
    if (playset.disabledDlcs?.length) return { status: 'unavailable', reason: 'agent_tools_disabled_dlc_not_supported' };
    const dir = path.join(this.config.dataDir, 'agent-tools');
    fs.mkdirSync(dir, { recursive: true });
    const config = writeWorkspace(fs.mkdtempSync(path.join(dir, 'definition-')), playset, {
      artifactMaxBytes: this.config.artifactMaxBytes ?? DEFAULTS.artifactMaxBytes,
      artifactMaxSingleBytes: this.config.artifactMaxSingleBytes ?? DEFAULTS.artifactMaxSingleBytes,
    });
    const connection = session(pkg, config);
    const timeout = setTimeout(() => {
      connection.stop(Object.assign(new Error('author_report_timeout'), { reason: 'author_report_timeout' }));
      connection.child.kill();
    }, this.config.guiGraphTimeoutMs ?? DEFAULTS.guiGraphTimeoutMs);
    try {
      await connection.request('initialize', { protocolVersion: '2025-06-18', capabilities: {},
        clientInfo: { name: 'tavern-map-bridge', version: require('../../package.json').version } });
      connection.send({ method: 'notifications/initialized' });
      const event = def.kind === 'event';
      const tool = event ? 'hoi4.event_inspect' : 'hoi4.decision_inspect';
      const args = event
        ? { mode: 'trace', selector: { kind: 'event', eventId: def.key }, direction: 'downstream' }
        : { mode: 'inventory', id: def.key };
      const reply = await connection.request('tools/call', { name: tool, arguments: { ...args, workspaceId: WORKSPACE_ID } });
      const data = reply.structuredContent;
      const artifact = data?.artifacts?.find((item) => item.name.endsWith('.json'));
      if (reply.isError || !artifact) return { status: 'unavailable', reason: data?.code || 'author_report_missing', tool };
      const { payload } = await readArtifact(connection, artifact);
      const result = JSON.parse(payload.toString('utf8'));
      const trace = result.report?.trace;
      const sourceHashes = result.sourceHashes || result.report?.sourceHashes;
      if (sourceHashes && !Object.values(sourceHashes).includes(def.sourceHash)) {
        return { status: 'unavailable', reason: 'author_report_source_has_changed', tool };
      }
      const { contentId } = await this.write(() => this.content.put(payload, { contentType: 'application/json', source: tool + ':' + def.definitionId }));
      return { status: data.status === 'ok' && !trace?.truncated && result.complete !== false ? 'available' : 'partial',
        tool, code: data.code, contentId, length: payload.length, sourceHash: def.sourceHash,
        boundary: data.data?.boundary || null,
        summary: data.data?.summary || null, truncated: trace?.truncated ?? null,
        ...(trace ? { trace: { nodes: trace.nodes, edges: trace.edges } } : {}) };
    } finally {
      clearTimeout(timeout);
      connection.child.stdin.end();
      setTimeout(() => connection.child.kill(), 2000).unref();
    }
  }
}

module.exports = { DefinitionEvidence };
