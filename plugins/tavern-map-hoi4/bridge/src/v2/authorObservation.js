'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { DEFAULTS } = require('../config');
const { agentPackage, writeWorkspace, WORKSPACE_ID } = require('./agentWorkspace');
const { limitEnvironment, failure } = require('./gui-agent/export');
const { asOf } = require('./readingStore');

function snapshotFacts(db, streamId, revision, language) {
  const snapshot = db.prepare('SELECT player_tag, game_time, f32_width FROM snapshots WHERE stream_id=? AND revision=?')
    .get(streamId, revision);
  if (!snapshot?.player_tag || !snapshot.game_time || snapshot.f32_width != null) {
    throw failure('author_snapshot_facts_unavailable');
  }
  const latest = db.prepare('SELECT MAX(revision) AS revision FROM snapshots WHERE stream_id=?').get(streamId).revision;
  const at = asOf(null, revision, latest);
  const scoped = db.prepare(`SELECT field_id, value_text FROM readings INDEXED BY readings_subject
    WHERE stream_id=? AND subject_id=? AND field_id>=? AND field_id<? AND ${at.sql}`);
  const prefix = (subject, field) => scoped.all(streamId, subject, field + '.', field + '/', ...at.args);
  // 老记录没有读档器版本号，文本存档自己登记的头字段仍可区分遥测。
  if (!db.prepare(`SELECT 1 FROM readings INDEXED BY readings_subject
    WHERE stream_id=? AND subject_id='global' AND field_id='global.date' AND ${at.sql} LIMIT 1`).get(streamId, ...at.args)) {
    throw failure('author_snapshot_facts_unavailable');
  }
  const country = 'country:' + snapshot.player_tag;
  const variables = new Map();
  const ambiguous = new Set();
  for (const row of prefix(country, 'country.variable')) {
    const key = row.field_id.slice('country.variable.'.length);
    if (!row.value_text || !Number.isFinite(Number(row.value_text))) continue;
    const value = Number(row.value_text);
    if (variables.has(key) && variables.get(key) !== value) ambiguous.add(key);
    variables.set(key, value);
  }
  for (const key of ambiguous) variables.delete(key);
  const flags = (subject, fields) => [...new Set(fields.flatMap(field =>
    prefix(subject, field).map(row => row.field_id.slice(field.length + 1).split('.')[0])))];
  const controller = db.prepare(`SELECT value_text FROM readings INDEXED BY readings_subject
    WHERE stream_id=? AND subject_id=? AND field_id='state.controller.effective' AND ${at.sql}`);
  const controls = {};
  for (const row of db.prepare("SELECT subject_id FROM subjects WHERE stream_id=? AND kind='state'").iterate(streamId)) {
    const tag = controller.get(streamId, row.subject_id, ...at.args)?.value_text;
    if (/^[A-Z0-9]{3}$/.test(tag || '')) controls[row.subject_id.slice('state:'.length)] = tag;
  }
  return { tag: snapshot.player_tag, date: snapshot.game_time.slice(0, 10), language: language || 'l_simp_chinese',
    variables: Object.fromEntries(variables), flags: flags(country, ['country.flags', 'country.flag']),
    globalFlags: flags('global', ['global.flags', 'global.global_flags']),
    controls,
  };
}

// 只把同一观察点的存档事实传给作者工具。禁用工具自动生成的示例值。
function scenarioFor(kind, facts) {
  const { tag, date, variables, flags, globalFlags, controls, language } = facts;
  // 这里只登记读到的事实；州、别国和事件目标的旗标不能按「没有」处理。
  const common = { id: 'save', date: date.replaceAll('-', '.'), controls, closedFlags: false };
  if (kind === 'window') return { ...common, country: { tag }, language, variables,
    flags: Object.fromEntries(flags.map(flag => [flag, true])),
    stateValues: Object.fromEntries(globalFlags.map(flag => ['global_flag.' + flag, true])) };
  return { ...common, actor: tag, flags, globalFlags, state: {
    ...Object.fromEntries(globalFlags.map(flag => ['global_flag.' + flag, true])),
    ...Object.fromEntries(Object.entries(variables).map(([key, value]) => ['variable.' + key, value])),
  } };
}

function openAuthorObservation(config, playset, facts) {
  const pkg = agentPackage(config);
  if (!pkg || !fs.existsSync(path.join(pkg, 'dist/bin/stdio.js'))) throw failure('agent_tools_not_found');
  if (playset.disabledDlcs?.length) throw failure('agent_tools_disabled_dlc_not_supported');
  const root = path.join(config.dataDir, 'agent-tools');
  fs.mkdirSync(root, { recursive: true });
  const workspace = writeWorkspace(fs.mkdtempSync(path.join(root, 'observation-')), playset, {
    artifactMaxBytes: config.artifactMaxBytes ?? DEFAULTS.artifactMaxBytes,
    artifactMaxSingleBytes: config.artifactMaxSingleBytes ?? DEFAULTS.artifactMaxSingleBytes,
  });
  const timeout = config.guiGraphTimeoutMs ?? DEFAULTS.guiGraphTimeoutMs;
  const controls = Object.keys(facts.controls).length;
  const worker = new Worker(path.join(__dirname, 'authorObservationWorker.js'), {
    env: limitEnvironment(pkg, null, { fontBytes: config.guiFontMaxBytes ?? DEFAULTS.guiFontMaxBytes, controls, indexLookups: true }),
    workerData: { pkg, workspace, workspaceId: WORKSPACE_ID, language: facts.language },
  });
  const requests = new Map();
  let sequence = 0;
  let currentFacts;
  let error;
  const stop = (reason = 'author_worker_stopped') => {
    if (error) return;
    error = failure(reason);
    for (const request of requests.values()) request.reject(error);
    requests.clear();
    void worker.terminate();
  };
  const wait = (id, message) => new Promise((resolve, reject) => {
    if (error) return reject(error);
    const timer = setTimeout(() => stop('author_observation_timeout'), timeout);
    requests.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: cause => { clearTimeout(timer); reject(cause); },
    });
    if (message) worker.postMessage({ requestId: id, ...message });
  });
  worker.on('message', ({ inventory, requestId, result, fatal }) => {
    if (fatal) return stop(fatal);
    const id = inventory ? 0 : requestId;
    requests.get(id)?.resolve(inventory || result);
    requests.delete(id);
  });
  worker.on('error', () => stop('author_worker_failed'));
  worker.on('exit', () => stop('author_worker_exited'));
  return { stop, controls, inventory: wait(0), inspect: (kind, id, facts) => {
    const scenarios = currentFacts !== facts ? {
      window: scenarioFor('window', facts), category: scenarioFor('category', facts),
    } : undefined;
    currentFacts = facts;
    return wait(++sequence, { kind, id, scenarios });
  } };
}

// 每份存档保留自己的待办和结果。查看面板只改变顺序，不删除待办。
class AuthorObservationQueue {
  constructor(config, db, playset) {
    Object.assign(this, { config, db, playset });
    this.jobs = new Map();
  }

  job(streamId, revision) {
    const key = JSON.stringify([streamId, revision]);
    if (this.jobs.has(key)) return this.jobs.get(key);
    const job = { streamId, revision, requested: new Map(), results: new Map(), todo: null };
    this.jobs.set(key, job);
    this.start();
    return job;
  }

  take(job) {
    const wanted = this.priority(job);
    const key = wanted ?? job.todo.keys().next().value;
    return [key, job.todo.get(key)];
  }

  priority(job) {
    let best;
    for (const [key, priority] of job.requested) {
      if (job.todo && !job.todo.has(key)) continue;
      if (best === undefined || priority > job.requested.get(best)) best = key;
    }
    return best;
  }

  start() {
    if (this.running || this.closed) return;
    this.running = true;
    setImmediate(async () => {
      try {
        while (!this.closed) {
          const pending = [...this.jobs.values()].filter(job => !job.reason && (!job.todo || job.todo.size));
          let job = pending[0];
          let highest = 0;
          for (const item of pending) {
            const priority = item.requested.get(this.priority(item)) || 0;
            if (priority > highest) { job = item; highest = priority; }
          }
          if (!job) break;
          try {
            job.facts ??= snapshotFacts(this.db, job.streamId, job.revision, this.config.language);
            if (!this.connection || this.connection.controls < Object.keys(job.facts.controls).length) {
              this.connection?.stop();
              this.connection = openAuthorObservation(this.config, this.playset, job.facts);
              const inventory = await this.connection.inventory;
              this.inventory = inventory;
              this.categoriesByGui = new Map(inventory.categoriesByGui);
            }
            if (this.closed) break;
            if (!job.todo) {
              job.todo = new Map();
              for (const [kind, ids] of [['window', this.inventory.windows], ['category', this.inventory.categories]]) {
                for (const id of ids) job.todo.set(kind + ':' + id, { kind, id });
              }
              job.total = job.todo.size;
            }
            if (!job.todo.size) continue;
            const [key, { kind, id }] = this.take(job);
            job.results.set(key, await this.connection.inspect(kind, id, job.facts));
            job.todo.delete(key);
            job.requested.delete(key);
          } catch (cause) {
            job.reason = cause.reason || 'author_observation_failed';
            if (job.reason === 'author_snapshot_facts_unavailable') continue;
            this.connection?.stop();
            this.connection = null;
          }
        }
      } finally { this.running = false; }
    });
  }

  result(job, kind, id, priority = 1) {
    if (!id) return { status: 'unresolved', reason: 'author_source_not_linked' };
    const key = kind + ':' + id;
    if (job.results.has(key)) return job.results.get(key);
    if (job.reason) return { status: 'unresolved', reason: job.reason };
    if (job.todo && !job.todo.has(key)) return { status: 'unresolved', reason: 'author_source_not_indexed' };
    if (priority) job.requested.set(key, Math.max(job.requested.get(key) || 0, priority));
    this.start();
    return { status: 'pending' };
  }

  stop() {
    this.closed = true;
    this.connection?.stop();
  }

  status(streamId, revision) {
    const job = this.jobs.get(JSON.stringify([streamId, revision]));
    if (!job) return { status: 'unavailable' };
    const isComplete = this.inventory?.windowsComplete && this.inventory?.categoriesComplete;
    const completedForStream = [...this.jobs.values()].filter((entry) => entry.streamId === streamId)
      .reduce((count, entry) => count + entry.results.size, 0);
    return { status: job.reason ? 'unresolved' : job.total === job.results.size ? (isComplete ? 'complete' : 'partial') : 'pending',
      ...(job.reason ? { reason: job.reason } : {}), total: job.total ?? null, finished: job.results.size,
      completedForStream,
      windowsComplete: this.inventory?.windowsComplete ?? null, categoriesComplete: this.inventory?.categoriesComplete ?? null };
  }
}

module.exports = { AuthorObservationQueue, openAuthorObservation, snapshotFacts };
