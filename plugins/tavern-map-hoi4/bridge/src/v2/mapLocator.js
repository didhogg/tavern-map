'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const tools = require('./tools');

const BUILD_TIMEOUT = 90_000;
const QUERY_TIMEOUT = 4_000;

class MapLocator {
  constructor(config, log) {
    this.config = config;
    this.log = log;
    this.serial = 0;
    this.pending = new Map();
    this.reset();
  }

  reset(reason = 'position_index_changed') {
    const child = this.child;
    this.child = null;
    this.file = null;
    this.status = null;
    this.reason = null;
    clearTimeout(this.timer);
    for (const reply of this.pending.values()) reply({ status: 'unavailable', reason });
    this.pending.clear();
    child?.kill();
  }

  start(file) {
    this.reset();
    this.file = file;
    this.status = 'preparing';
    const env = tools.pythonEnv(tools.mapPythonPath(this.config));
    delete env.HOI4_BRIDGE_TOKEN;
    const child = spawn(tools.python(this.config), [path.join(this.config.root, 'scripts', 'locate-map.py'), file], {
      env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    const failed = (reason) => {
      if (this.child !== child) return;
      this.reset(reason);
      this.file = file;
      this.status = 'unavailable';
      this.reason = reason;
      this.log('位置索引失败：' + (tools.lastLine(stderr) || reason));
    };
    this.timer = setTimeout(() => failed('position_index_timeout'), BUILD_TIMEOUT).unref();
    child.once('error', () => failed('position_index_failed'));
    child.once('close', () => failed('position_index_failed'));
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (this.child !== child) return;
      try {
        const message = JSON.parse(line);
        if (message.ready === true) {
          clearTimeout(this.timer);
          this.status = 'ready';
          return;
        }
        if (!Array.isArray(message.provinces) || !message.provinces.every(Number.isSafeInteger)) {
          failed('position_index_failed');
          return;
        }
        this.pending.get(message.id)?.({ status: 'ready', provinces: message.provinces });
      } catch {
        failed('position_index_failed');
      }
    });
  }

  async locate(file, lon, lat) {
    if (file !== this.file) this.start(file);
    if (this.status !== 'ready') return { status: this.status, reason: this.reason || undefined };
    return new Promise((resolve) => {
      const id = ++this.serial;
      const timer = setTimeout(() => done({ status: 'unavailable', reason: 'position_query_timeout' }), QUERY_TIMEOUT).unref();
      const done = (result) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(result);
      };
      this.pending.set(id, done);
      this.child.stdin.write(JSON.stringify({ id, lon, lat }) + '\n', (error) => {
        if (error) done({ status: 'unavailable', reason: 'position_index_failed' });
      });
    });
  }
}

module.exports = { MapLocator };
