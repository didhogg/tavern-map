'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const { instanceId } = require('../config');

function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function originAllowed(origin, config) {
  if (!origin) return true;
  if (config.allowedOrigins.includes(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return origin === 'tauri://localhost' || origin === 'https://tauri.localhost' || origin === 'http://tauri.localhost';
}

function sendJson(res, status, body, extraHeaders = {}, head = false) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(head ? undefined : text);
}

const STATUS = {
  stream_not_found: 404,
  snapshot_not_found: 404,
  record_not_found: 404,
  content_not_found: 404,
  checkpoint_not_found: 404,
  invalid_cursor: 400,
  invalid_limit: 400,
  limit_too_large: 400,
  invalid_revision: 400,
  invalid_through_seq: 400,
  invalid_timing: 400,
  invalid_update_mode: 400,
  invalid_semantic_kind: 400,
  invalid_tier: 400,
  invalid_interval: 400,
  invalid_step: 400,
  invalid_game_time: 400,
  invalid_anchor_game_time: 400,
  invalid_from_game_time: 400,
  invalid_to_game_time: 400,
  invalid_game_window: 400,
  game_window_range_too_large: 400,
  invalid_partition: 400,
  invalid_region_id: 400,
  region_partition_mismatch: 400,
  region_not_found: 404,
  invalid_revision: 400,
  bad_filter: 400,
  stale_semantic_revision: 409,
  stale_map: 409,
  revision_pruned: 410,
  history_recompute_failed: 500,
  save_panel_groups_failed: 500,
  change_query_failed: 500,
  group_not_found: 404,
  binding_not_found: 404,
  revision_not_found: 404,
  not_ready: 503,
};

function sendError(res, code, details = {}, headers = {}) {
  sendJson(res, STATUS[code] || 400, { protocolVersion: 2, error: code, ...details }, headers);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('body_too_large'), { code: 'body_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid_json'), { code: 'invalid_json' }));
      }
    });
    req.on('error', reject);
  });
}

function parseRange(header, length) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return { invalid: true };
  let start;
  let end;
  if (m[1] === '' && m[2] === '') return { invalid: true };
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, length - suffix);
    end = length - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? length - 1 : Number(m[2]);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= length || end < start) {
    return { invalid: true };
  }
  if (end >= length) end = length - 1;
  return { start, end };
}

function createServer(config, bridge, options = {}) {
  const log = options.log || (() => {});
  const identity = config.dataDir && config.tokenFile && config.userDataDir
    ? { 'X-HOI4-Bridge-Instance': instanceId(config), 'X-HOI4-Bridge-Boot': options.bootId || crypto.randomUUID() }
    : {};
  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const origin = req.headers.origin;
    const cors = {};
    if (origin) {
      if (!originAllowed(origin, config)) {
        sendJson(res, 403, { protocolVersion: 2, error: 'origin_not_allowed' });
        log(`${req.method} ${req.url.split('?')[0]} 403 origin`);
        return;
      }
      cors['Access-Control-Allow-Origin'] = origin;
      cors.Vary = 'Origin';
      cors['Access-Control-Expose-Headers'] = 'Content-Length, Content-Range, ETag, X-Content-SHA256, Accept-Ranges';
    }
    const finish = (status) => log(`${req.method} ${req.url.split('?')[0]} ${status} ${Date.now() - started}ms${origin ? ` origin=${origin}` : ''}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range',
        'Access-Control-Max-Age': '600',
        'Content-Length': '0',
      });
      res.end();
      finish(204);
      return;
    }
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      sendJson(res, 400, { protocolVersion: 2, error: 'bad_request' }, cors);
      finish(400);
      return;
    }
    const path = url.pathname;

    if (path === '/v2/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      sendJson(res, 200, bridge.health(), { ...cors, ...identity }, req.method === 'HEAD');
      finish(200);
      return;
    }

    if (!path.startsWith('/v2/')) {
      sendJson(res, 404, { protocolVersion: 2, error: 'not_found' }, cors);
      finish(404);
      return;
    }

    const auth = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (!m || !safeEqual(m[1].trim(), config.token)) {
      sendJson(res, 401, { protocolVersion: 2, error: 'unauthorized' }, cors);
      finish(401);
      return;
    }

    const notReady = () => {
      sendJson(res, 503, { protocolVersion: 2, error: 'not_ready', buildStage: bridge.buildStage, startError: bridge.startError }, cors);
      finish(503);
    };

    try {
      if (path === '/v2/status' && (req.method === 'GET' || req.method === 'HEAD')) {
        sendJson(res, 200, bridge.status(), cors, req.method === 'HEAD');
        finish(200);
        return;
      }

      if (req.method === 'POST' && path === '/v2/settings') {
        if (!bridge.ready) return notReady();
        let body;
        try {
          body = await readBody(req);
        } catch (e) {
          sendError(res, e.code || 'bad_request', {}, cors);
          finish(400);
          return;
        }
        try {
          const save = () => bridge.settingsSet(body);
          sendJson(res, 200, await (bridge.writeGate ? bridge.writeGate.whenIdle(save) : save()), cors);
          finish(200);
        } catch (e) {
          sendError(res, e.code || 'bad_request', { message: e.message }, cors);
          finish(400);
        }
        return;
      }

      if (req.method === 'POST' && path === '/v2/update') {
        if (!bridge.ready) return notReady();
        const update = () => bridge.update();
        const result = await (bridge.writeGate ? bridge.writeGate.whenIdle(update) : update());
        if (result.error) {
          sendError(res, result.error, {}, cors);
          finish(STATUS[result.error] || 400);
          return;
        }
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      if (req.method === 'GET' && path === '/v2/subjects') {
        if (!bridge.ready) return notReady();
        const result = bridge.subjects({
          streamId: url.searchParams.get('streamId'),
          kind: url.searchParams.get('kind'),
          q: url.searchParams.get('q'),
          cursor: url.searchParams.get('cursor'),
          limit: url.searchParams.get('limit'),
        });
        if (result.error) return sendError(res, result.error, result, cors);
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      if (req.method === 'GET' && path === '/v2/catalogue') {
        if (!bridge.ready) return notReady();
        const result = bridge.catalogue({
          streamId: url.searchParams.get('streamId'),
          subjectKind: url.searchParams.get('subjectKind'),
          q: url.searchParams.get('q'),
          cursor: url.searchParams.get('cursor'),
          limit: url.searchParams.get('limit'),
        });
        if (result.error) return sendError(res, result.error, result, cors);
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      if (req.method === 'GET' && path === '/v2/locate') {
        if (!bridge.ready) return notReady();
        const result = await bridge.locate({
          streamId: url.searchParams.get('streamId'),
          semanticRevision: url.searchParams.get('semanticRevision'),
          mapId: url.searchParams.get('mapId'),
          lon: url.searchParams.getAll('lon').length === 1 ? url.searchParams.get('lon') : null,
          lat: url.searchParams.getAll('lat').length === 1 ? url.searchParams.get('lat') : null,
        });
        if (result.error) return sendError(res, result.error, result, cors);
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      if (req.method === 'GET' && path === '/v2/maps') {
        if (!bridge.ready) return notReady();
        const result = bridge.maps({
          streamId: url.searchParams.get('streamId'),
          partitionId: url.searchParams.get('partitionId'),
          semanticRevision: url.searchParams.get('semanticRevision'),
          snapshotRevision: url.searchParams.get('snapshotRevision'),
          limit: url.searchParams.get('limit'),
          cursor: url.searchParams.get('cursor'),
        });
        if (result.error) return sendError(res, result.error, result, cors);
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      if (req.method === 'GET' && path === '/v2/semantics') {
        if (!bridge.ready) return notReady();
        const result = await bridge.semantics({
          source: url.searchParams.get('source'),
          streamId: url.searchParams.get('streamId'),
          semanticRevision: url.searchParams.get('semanticRevision'),
          snapshotRevision: url.searchParams.get('snapshotRevision'),
          kind: url.searchParams.get('kind'),
          subjectId: url.searchParams.get('subjectId'),
          partitionId: url.searchParams.get('partitionId'),
          regionId: url.searchParams.get('regionId'),
          parentRegionId: url.searchParams.get('parentRegionId'),
          groupId: url.searchParams.get('groupId'),
          parentGroupId: url.searchParams.get('parentGroupId'),
          ancestorGroupId: url.searchParams.get('ancestorGroupId'),
          compareFromRevision: url.searchParams.get('compareFromRevision'),
          fieldId: url.searchParams.get('fieldId'),
          tier: url.searchParams.get('tier'),
          includeNonApplicable: url.searchParams.get('includeNonApplicable'),
          q: url.searchParams.get('q'),
          cursor: url.searchParams.get('cursor'),
          limit: url.searchParams.get('limit'),
        });
        if (result.error) return sendError(res, result.error, result, cors);
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      if (req.method === 'GET' && path === '/v2/readings') {
        if (!bridge.ready) return notReady();
        const subjectId = [...url.searchParams.getAll('subjectId')];
        const result = await bridge.readings({
          source: url.searchParams.get('source'),
          saveSection: url.searchParams.get('saveSection'),
          streamId: url.searchParams.get('streamId'),
          snapshotRevision: url.searchParams.get('snapshotRevision'),
          semanticRevision: url.searchParams.get('semanticRevision'),
          subjectId,
          fieldId: url.searchParams.get('fieldId'),
          groupId: url.searchParams.get('groupId'),
          bindingId: url.searchParams.get('bindingId'),
          partitionId: url.searchParams.get('partitionId'),
          regionId: url.searchParams.get('regionId'),
          tier: url.searchParams.get('tier'),
          cursor: url.searchParams.get('cursor'),
          limit: url.searchParams.get('limit'),
        });
        if (result.error) return sendError(res, result.error, result, cors);
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      if (req.method === 'GET' && path === '/v2/windows') {
        if (!bridge.ready) return notReady();
        const result = bridge.timeWindows({
          streamId: url.searchParams.get('streamId'),
          interval: url.searchParams.get('interval'),
          step: url.searchParams.get('step'),
          anchorGameTime: url.searchParams.get('anchorGameTime'),
          fromGameTime: url.searchParams.get('fromGameTime'),
          toGameTime: url.searchParams.get('toGameTime'),
          cursor: url.searchParams.get('cursor'),
          limit: url.searchParams.get('limit'),
        });
        if (result.error) return sendError(res, result.error, result, cors);
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      if (req.method === 'GET' && path === '/v2/changes') {
        if (!bridge.ready) return notReady();
        const subjectId = [...url.searchParams.getAll('subjectId')];
        // Old revisions may be worked out from archived saves first (history.js).
        const result = await bridge.changes({
          groupBy: url.searchParams.get('groupBy'),
          saveSection: url.searchParams.get('saveSection'),
          streamId: url.searchParams.get('streamId'),
          fromRevision: url.searchParams.get('fromRevision'),
          toRevision: url.searchParams.get('toRevision'),
          semanticRevision: url.searchParams.get('semanticRevision'),
          subjectId,
          fieldId: url.searchParams.get('fieldId'),
          groupId: url.searchParams.get('groupId'),
          partitionId: url.searchParams.get('partitionId'),
          regionId: url.searchParams.get('regionId'),
          cursor: url.searchParams.get('cursor'),
          limit: url.searchParams.get('limit'),
        });
        if (result.error) return sendError(res, result.error, result, cors);
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      if (req.method === 'GET' && path === '/v2/broadcast') {
        if (!bridge.ready) return notReady();
        const subjectId = [...url.searchParams.getAll('subjectId')];
        const result = await bridge.broadcast({
          fromRevision: url.searchParams.get('fromRevision'),
          toRevision: url.searchParams.get('toRevision'),
          streamId: url.searchParams.get('streamId'),
          throughSeq: url.searchParams.get('throughSeq'),
          after: url.searchParams.get('after'),
          kind: url.searchParams.get('kind'),
          category: url.searchParams.get('category'),
          subjectId,
          partitionId: url.searchParams.get('partitionId'),
          regionId: url.searchParams.get('regionId'),
          cursor: url.searchParams.get('cursor'),
          limit: url.searchParams.get('limit'),
        });
        if (result.error) return sendError(res, result.error, result, cors);
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      if (req.method === 'GET' && path === '/v2/checkpoints') {
        if (!bridge.ready) return notReady();
        const result = bridge.checkpoints({
          streamId: url.searchParams.get('streamId'),
          kind: url.searchParams.get('kind'),
          cursor: url.searchParams.get('cursor'),
          limit: url.searchParams.get('limit'),
        });
        if (result.error) return sendError(res, result.error, result, cors);
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      const recordMatch = /^\/v2\/records\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && recordMatch) {
        if (!bridge.ready) return notReady();
        const recordId = decodeURIComponent(recordMatch[1]);
        const streamId = url.searchParams.get('streamId');
        const result = url.searchParams.get('authorEvidence') === 'true'
          ? await bridge.recordWithEvidence(recordId, streamId) : bridge.record(recordId, streamId);
        if (result.error) {
          sendError(res, result.error, result, cors);
          finish(404);
          return;
        }
        sendJson(res, 200, result, cors);
        finish(200);
        return;
      }

      const contentMatch = /^\/v2\/content\/([^/]+)$/.exec(path);
      if ((req.method === 'GET' || req.method === 'HEAD') && contentMatch) {
        if (!bridge.ready) return notReady();
        const rawId = decodeURIComponent(contentMatch[1]).replace(/^sha256:/i, '').toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(rawId)) {
          sendError(res, 'content_not_found', {}, cors);
          finish(404);
          return;
        }
        const meta = bridge.content.get(rawId);
        if (!meta || meta.missing) {
          sendError(res, 'content_not_found', { contentId: rawId }, cors);
          finish(404);
          return;
        }
        const length = Number(meta.length);
        const range = parseRange(req.headers.range, length);
        const baseHeaders = {
          ...cors,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Accept-Ranges': 'bytes',
          ETag: `"${rawId}"`,
          'X-Content-SHA256': rawId,
          'Content-Type': meta.content_type || 'application/octet-stream',
        };
        if (range && range.invalid) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${length}`, 'Content-Length': '0' });
          res.end();
          finish(416);
          return;
        }
        if (range) {
          const part = bridge.content.readRange(rawId, range.start, range.end);
          if (!part) {
            res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${length}`, 'Content-Length': '0' });
            res.end();
            finish(416);
            return;
          }
          res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${part.start}-${part.end}/${length}`,
            'Content-Length': part.data.length,
          });
          res.end(req.method === 'HEAD' ? undefined : part.data);
          finish(206);
          return;
        }
        res.writeHead(200, { ...baseHeaders, 'Content-Length': length });
        if (req.method === 'HEAD') {
          res.end();
        } else {
          const stream = bridge.content.stream(meta);
          stream.on('error', () => {
            if (!res.headersSent) sendError(res, 'content_not_found', {}, cors);
            else res.destroy();
          });
          stream.pipe(res);
        }
        finish(200);
        return;
      }

      sendJson(res, 404, { protocolVersion: 2, error: 'not_found' }, cors);
      finish(404);
    } catch (e) {
      log(`v2 request failed: ${e.stack || e.message}`);
      if (!res.headersSent) sendJson(res, 500, { protocolVersion: 2, error: 'internal_error', message: e.message }, cors);
      finish(500);
    }
  });
  return server;
}

module.exports = { createServer, originAllowed, parseRange };
