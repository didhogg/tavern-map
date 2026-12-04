'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { TextDecoder } = require('node:util');

const CONVERT = [
  'import sys',
  'sys.path.insert(0, sys.argv[1])',
  'from hoi4.parse import load_as_text',
  'sys.stdout.buffer.write(load_as_text(sys.argv[2]).encode("utf-8"))',
].join('\n');

function viewerText(file, original, viewer) {
  if (!fs.existsSync(path.join(viewer.directory, 'hoi4', 'parse.py'))) {
    throw new Error('Viewer 源码目录缺少 hoi4/parse.py');
  }
  const env = { ...process.env };
  delete env.HOI4_BRIDGE_TOKEN;
  const run = spawnSync(viewer.python, ['-I', '-B', '-c', CONVERT, viewer.directory, file], {
    env, windowsHide: true, timeout: viewer.timeout, maxBuffer: viewer.maxBytes,
  });
  if (run.error?.code === 'ETIMEDOUT') throw new Error('Viewer 转换超过配置的时间上限');
  if (run.error?.code === 'ENOBUFS') throw new Error('Viewer 输出超过配置的制品大小上限');
  if (run.error || run.status !== 0) throw new Error('Viewer 转换失败：' + (run.error?.code ?? run.signal ?? run.status));
  if (!original.equals(fs.readFileSync(file))) throw new Error('Viewer 转换期间原存档发生变化，下次再读');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(run.stdout);
  if (!text.trim()) throw new Error('Viewer 转换后没有存档正文');
  let unknown = 0;
  for (const _ of text.matchAll(/\bUNKNOWN_TOKEN_\d+\b/g)) unknown += 1;
  if (unknown) throw new Error(`Viewer 未能识别 ${unknown} 处二进制编号，转换结果未入库`);
  // load_as_text 去掉了原来的格式头。桥接的明文入口需要这个固定标记。
  return Buffer.concat([Buffer.from('HOI4txt\n'), run.stdout]);
}

module.exports = { viewerText };
