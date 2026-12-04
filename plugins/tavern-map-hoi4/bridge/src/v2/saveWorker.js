'use strict';

const { parentPort } = require('worker_threads');
const fs = require('fs');
const crypto = require('crypto');
const { parseSaveBufferV2 } = require('./saveParser');
const { isTextSave, parseTextSaveBuffer } = require('./textSave');
const { diffTextSaves } = require('./saveDiff');
const { ContentStore, pack, unpack, writePackedFile } = require('./contentStore');
const { connectDb } = require('./db');
const { SnapshotIngestor } = require('./ingest');
const { LocIndex } = require('./loc');
const { EventStoreV2 } = require('./eventStore');
const { viewerText } = require('./saveViewer');

let prepared;

function parsed(job, payload) {
  if (!job.retainForWrite) return parentPort.postMessage(payload);
  prepared = payload;
  const { save, diff, ...rest } = payload;
  parentPort.postMessage({ ...rest,
    save: { mods: save.mods, gameUniqueId: save.gameUniqueId, date: save.date },
    ...(diff ? { diff: { streamId: diff.streamId, stats: diff.stats } } : {}),
  });
}

function writePrepared(job) {
  const { config, playset, streamId, meta, provinceToState } = job;
  const db = connectDb(config);
  try {
    const logs = [];
    const content = new ContentStore(config, db);
    const events = new EventStoreV2(db);
    const loc = new LocIndex(playset, config, db, content);
    const ingestor = new SnapshotIngestor(config, playset, loc, db, content, events, { log: (line) => logs.push(line) });
    ingestor.provinceToState = new Map(provinceToState);
    const { save, mode, diff } = prepared;
    const result = mode === 'diff' ? ingestor.ingestDiff(streamId, save, diff, meta) : ingestor.ingest(streamId, save, meta);
    return { ok: true, result, logs };
  } finally {
    db.close();
    prepared = null;
  }
}

function parseBinary(buf) {
  let lastError = null;
  for (const width of [8, 4]) {
    try {
      return parseSaveBufferV2(buf, { f32Width: width });
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('parse failed');
}

// job: { file, diff?, content? } — diff: { streamId, baselineRevision, baselineFile,
// provinceToState: [[province, state]…], observedAt } when the save can be read as
// the changes since the stream's baseline save (saveDiff.js). Without it, or when
// the diff cannot be worked out, the whole save is parsed. content: { contentDir,
// dataDir } — compressed files are written here and only registered by the main
// thread.
parentPort.on('message', (job) => {
  try {
    if (job.write) {
      parentPort.postMessage(writePrepared(job));
      return;
    }
    const t0 = Date.now();
    let buf = fs.readFileSync(job.file);
    const st = fs.statSync(job.file);
    if (job.expected && (buf.length !== job.expected.size || st.size !== job.expected.size ||
      st.mtimeMs !== job.expected.mtimeMs)) throw new Error('共享存档正在写入，下次再读');
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const base = { ok: true, sourceSha256: sha, sourceFile: job.file, sourceSize: st.size, sourceMtimeMs: st.mtimeMs };
    // save_as_binary=no writes a plain-text save (HOI4txt); otherwise HOI4bin.
    const converted = Boolean(job.viewer && buf.subarray(0, 7).toString('ascii') === 'HOI4bin');
    if (!isTextSave(buf) && !converted) {
      parsed(job, { ...base, mode: 'full', save: parseBinary(buf) });
      return;
    }
    let convertedSave;
    if (converted) {
      buf = viewerText(job.file, buf, job.viewer);
      convertedSave = parseTextSaveBuffer(buf);
      if (!convertedSave.gameUniqueId || !convertedSave.date?.gameTime || !convertedSave.countryCount
        || !convertedSave.stateCount || !convertedSave.provinceCount) {
        throw new Error('Viewer 转换后缺少战役、日期或区划，原有观察点仍可用');
      }
      // 区分转换后的文字和游戏直接写出的文字，避免格式边界被当成游戏变化。
      convertedSave.reader += '+viewer';
    }
    // The whole save is kept, compressed: the next save is diffed against it and
    // old windows are worked out from it.
    const packed = pack(buf);
    const archiveId = converted ? crypto.createHash('sha256').update(buf).digest('hex') : sha;
    const archive = job.content
      ? { id: archiveId, length: buf.length, path: writePackedFile(job.content, archiveId, packed) }
      : { id: archiveId, length: buf.length, ext: packed.ext, data: packed.data };
    let diffError = null;
    if (job.diff && !converted) {
      try {
        const oldFile = job.diff.baselineFile;
        const oldBuf = unpack(oldFile, fs.readFileSync(oldFile));
        const result = diffTextSaves(oldBuf, buf, {
          streamId: job.diff.streamId,
          sha,
          observedAt: job.diff.observedAt || new Date().toISOString(),
          provinceToState: new Map(job.diff.provinceToState || []),
          content: job.content || null,
        });
        result.stats.seconds = (Date.now() - t0) / 1000;
        const { save, ...diff } = result;
        parsed(job, { ...base, mode: 'diff', save, archive, diff: { ...diff, streamId: job.diff.streamId, baselineRevision: job.diff.baselineRevision } });
        return;
      } catch (e) {
        diffError = e && e.message ? e.message : String(e);
      }
    }
    parsed(job, { ...base, mode: 'full', save: convertedSave ?? parseTextSaveBuffer(buf), archive, diffError });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: e?.message || String(e), code: e?.code, reason: e?.reason, detail: e?.detail });
  }
});
