'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { liveTools, python, pythonEnv, lastLine } = require('./tools');

const MODEL_BUDGET_MS = 300000;

const LABELS = {
  overview: '概览', politics: '政治', economy: '经济', military: '军事', diplomacy: '外交',
  focus: '国策', research: '科研', production: '生产', construction: '建造',
  decisions: '决议', states: '州', world: '世界', script: '脚本',
};

class EnginePanels {
  constructor(config, content) {
    this.config = config;
    this.content = content;
    this.cached = new Map();
    this.pending = new Map();
  }

  async read({ snapshot, tag, playset, language, logLines, ownedStates }) {
    const tool = liveTools(this.config);
    if (!tool) return { status: 'unavailable', reason: 'live_tools_missing' };
    const telemetry = snapshot.source_file === 'game.log';
    const archive = !telemetry && this.content.get(snapshot.raw_save_content_id);
    let original = null;
    if (!telemetry && (!archive || archive.missing)) {
      const name = path.basename(snapshot.source_file || '');
      const file = path.join(this.config.saveDir, name);
      const size = name && fs.statSync(file, { throwIfNoEntry: false })?.size;
      if (size === snapshot.source_size && /^[0-9a-f]{64}$/.test(snapshot.source_sha256 || '')) original = file;
      else return { status: 'unavailable', reason: 'archived_save_missing' };
    }
    const source = telemetry ? 'telemetry' : 'save';
    const key = JSON.stringify([snapshot.snapshot_id, tag, tool.root, playset?.contentKey(), language]);
    const reports = this.cached.get(source) || new Map();
    this.cached.set(source, reports);
    if (reports.has(key)) {
      const cached = reports.get(key);
      reports.delete(key);
      reports.set(key, cached);
      return cached;
    }
    const pending = this.pending.get(source);
    if (pending) {
      if (pending.key === key) return pending.promise;
      await pending.promise;
      return this.read({ snapshot, tag, playset, language, logLines, ownedStates });
    }
    const canReadNames = playset?.gameDir && fs.existsSync(playset.gameDir)
      && playset.enabledMods.every((mod) => mod.path && fs.existsSync(mod.path));
    const result = this.run(tool, {
      tag, language, source, gameDir: canReadNames ? playset.gameDir : null,
      mods: canReadNames ? playset.enabledMods.map(({ path, replacePaths }) => ({ path, replace_path: replacePaths || [] })) : [],
      observedAt: Date.parse(snapshot.observed_at) / 1000, expectedHash: original ? snapshot.source_sha256 : null,
    }, telemetry ? Readable.from(logLines || []) : original ? fs.createReadStream(original) : this.content.stream(archive))
      .then((report) => {
        if (report.reason) return { status: 'unavailable', ...report };
        const actual = report.sections.states?.values.list;
        const expected = ownedStates?.();
        let stateIssue = null;
        if (!telemetry && (!Array.isArray(actual) || actual.length !== expected.size
          || new Set(actual.map((state) => String(state.id))).size !== expected.size
          || actual.some((state) => !expected.has(String(state.id))))) {
          stateIssue = 'state_owners_differ_from_saved_readings';
          report.sections.states = { values: {}, sources: {}, reason: stateIssue };
        }
        const input = telemetry ? 'stored_log_batch' : original ? 'verified_original_save' : 'archived_save';
        const value = { status: stateIssue ? 'partial' : 'available', toolVersion: tool.version, input,
          definitions: canReadNames && !telemetry ? 'active_matching_playset' : null, ...report };
        // 每次比较都要重用两个端点。这里只回收内存中的副本，旧报告仍可按归档重读。
        reports.set(key, value);
        if (reports.size > 2) reports.delete(reports.keys().next().value);
        return value;
      })
      .catch((err) => ({ status: 'unavailable', reason: 'engine_model_failed', detail: err.message }))
      .finally(() => { this.pending.delete(source); });
    this.pending.set(source, { key, promise: result });
    return result;
  }

  async run(tool, request, input) {
    const script = path.join(this.config.root, 'scripts', 'read-live-state.py');
    const env = pythonEnv(tool.pythonPath);
    delete env.HOI4_BRIDGE_TOKEN;
    const child = spawn(python(this.config), [script], { env, windowsHide: true });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    const closed = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error(lastLine(Buffer.concat(stderr)) || '国家报告子进程提前退出')));
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, MODEL_BUDGET_MS);
    try {
      const header = Buffer.from(JSON.stringify(request) + '\n');
      const source = Readable.from((async function* () {
        yield header;
        yield* input;
      })());
      const [exit, sent] = await Promise.allSettled([closed, pipeline(source, child.stdin)]);
      if (timedOut) throw new Error('国家报告超过五分钟，已停止本次查询');
      if (exit.status === 'rejected') throw exit.reason;
      if (sent.status === 'rejected') throw sent.reason;
      return JSON.parse(Buffer.concat(stdout).toString('utf8'));
    } finally {
      clearTimeout(timer);
      input.destroy();
    }
  }
}

module.exports = { EnginePanels, LABELS };
