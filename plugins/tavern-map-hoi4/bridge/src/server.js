'use strict';

const http = require('http');
const crypto = require('crypto');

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
  if (origin === 'tauri://localhost' || origin === 'https://tauri.localhost' || origin === 'http://tauri.localhost') return true;
  return false;
}

function sendJson(res, status, body, extraHeaders = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(text);
}

function createServer(config, bridge, options = {}) {
  const log = options.log || (() => {});
  const server = http.createServer((req, res) => {
    const started = Date.now();
    const origin = req.headers.origin;
    const corsHeaders = {};
    if (origin) {
      if (!originAllowed(origin, config)) {
        sendJson(res, 403, { error: 'origin_not_allowed' });
        log(`${req.method} ${req.url.split('?')[0]} 403 origin`);
        return;
      }
      corsHeaders['Access-Control-Allow-Origin'] = origin;
      corsHeaders['Vary'] = 'Origin';
    }
    const finish = (status) => {
      log(`${req.method} ${req.url.split('?')[0]} ${status} ${Date.now() - started}ms${origin ? ` origin=${origin}` : ''}`);
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...corsHeaders,
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600',
        'Content-Length': '0',
      });
      res.end();
      finish(204);
      return;
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, OPTIONS', ...corsHeaders });
      finish(405);
      return;
    }

    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'bad_request' }, corsHeaders);
      finish(400);
      return;
    }
    const path = url.pathname;

    if (path === '/v1/health') {
      sendJson(res, 200, bridge.health(), corsHeaders);
      finish(200);
      return;
    }

    if (!path.startsWith('/v1/')) {
      sendJson(res, 404, { error: 'not_found' }, corsHeaders);
      finish(404);
      return;
    }

    const auth = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (!m || !safeEqual(m[1].trim(), config.token)) {
      sendJson(res, 401, { error: 'unauthorized' }, corsHeaders);
      finish(401);
      return;
    }

    if (path === '/v1/frame') {
      const streamId = url.searchParams.get('streamId');
      const afterText = url.searchParams.get('after');
      if (streamId && (streamId.length > 128 || /[\u0000-\u001f]/.test(streamId))) {
        sendJson(res, 400, { error: 'invalid_stream_id' }, corsHeaders);
        finish(400);
        return;
      }
      let after = null;
      if (afterText !== null) {
        if (!/^\d+$/.test(afterText)) {
          sendJson(res, 400, { error: 'invalid_cursor' }, corsHeaders);
          finish(400);
          return;
        }
        after = Number(afterText);
        if (!Number.isSafeInteger(after)) {
          sendJson(res, 400, { error: 'invalid_cursor' }, corsHeaders);
          finish(400);
          return;
        }
      }
      try {
        const json = bridge.frame({ streamId, after });
        sendJson(res, 200, json, corsHeaders);
        finish(200);
      } catch (e) {
        log(`frame failed: ${e.message}`);
        sendJson(res, 500, { error: 'internal_error' }, corsHeaders);
        finish(500);
      }
      return;
    }

    const mapMatch = /^\/v1\/maps\/([^/]+)\/states\.geojson$/.exec(path);
    if (mapMatch) {
      const data = bridge.map(mapMatch[1]);
      if (!data) {
        sendJson(res, 404, { error: 'map_not_available' }, corsHeaders);
        finish(404);
      } else {
        sendJson(res, 200, data, corsHeaders);
        finish(200);
      }
      return;
    }

    sendJson(res, 404, { error: 'not_found' }, corsHeaders);
    finish(404);
  });
  return server;
}

module.exports = { createServer, originAllowed };
