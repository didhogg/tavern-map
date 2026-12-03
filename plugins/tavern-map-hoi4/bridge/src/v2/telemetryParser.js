'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { liveTools, python, pythonEnv } = require('./tools');

class TelemetryParser {
  constructor(config) {
    this.config = config;
    this.status = { mode: 'untried', reason: null };
    this.retryAt = 0;
  }

  read(lines) {
    if (!lines.length || Date.now() < this.retryAt) return null;
    try {
      const tool = liveTools(this.config);
      if (!tool) return this.fallback('live_tools_not_found');
      const env = pythonEnv(tool.pythonPath);
      delete env.HOI4_BRIDGE_TOKEN;
      env.PYTHONDONTWRITEBYTECODE = '1';
      const input = JSON.stringify(lines);
      const run = spawnSync(python(this.config), [path.join(__dirname, '../../scripts/read-live-telemetry.py')], {
        input, encoding: 'utf8', env, windowsHide: true,
        timeout: this.config.telemetryParserTimeoutMs ?? 2000,
        maxBuffer: Math.max(1024 ** 2, Buffer.byteLength(input, 'utf8') * 8),
      });
      if (run.error || run.status !== 0) return this.fallback(run.error?.code || 'live_tools_parser_exited');
      const records = JSON.parse(run.stdout);
      if (!Array.isArray(records) || records.length !== lines.length) return this.fallback('live_tools_parser_response_invalid');
      this.status = { mode: 'live_tools', reason: null, version: tool.version };
      return records;
    } catch {
      return this.fallback('live_tools_parser_unavailable');
    }
  }

  fallback(reason) {
    this.status = { mode: 'compatible_reader', reason };
    this.retryAt = Date.now() + 60_000;
    return null;
  }
}

module.exports = { TelemetryParser };
