import http from 'node:http';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { LocalBridge } from './lifecycle.mjs';

export const info = {
  id: 'tavern-map-hoi4',
  name: 'Tavern Map HOI4',
  description: '管理本机和共享目录的 HOI4 监听，并将酒馆请求转给桥接。',
};

const writes = new Set(['/v2/settings', '/v2/update']);
const responseHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges',
  'content-encoding', 'etag', 'x-content-sha256', 'x-content-type-options'];
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
let bridge;
let shared;

function allowed(request) {
  const args = globalThis.COMMAND_LINE_ARGS;
  const user = request.user?.profile;
  const site = request.headers['sec-fetch-site'];
  if (!args || !user?.admin || (site && site !== 'same-origin' && site !== 'none')) return false;
  if (request.session?.handle === user.handle && user.handle) return true;
  // SillyTavern runs its Basic Auth middleware before loading plugin routes.
  if (args.listen && args.basicAuthMode === true) return true;
  return args.listen === false && loopback.has(request.socket.remoteAddress) &&
    !Object.keys(request.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-'));
}

function proxy(request, response, token, target, url) {
  const headers = { authorization: 'Bearer ' + token };
  if (request.headers.range) headers.range = request.headers.range;
  const body = request.method === 'POST' ? Buffer.from(JSON.stringify(request.body ?? {})) : undefined;
  if (body) {
    if (body.length > 64 * 1024) return response.status(413).json({ error: 'body_too_large' });
    headers['content-type'] = 'application/json';
    headers['content-length'] = body.length;
  }
  const upstream = http.request({ ...target, method: request.method, path: url, headers }, (reply) => {
    response.status(reply.statusCode);
    response.setHeader('Cache-Control', 'no-store, no-transform');
    for (const header of responseHeaders) {
      if (reply.headers[header] !== undefined) response.setHeader(header, reply.headers[header]);
    }
    if (request.method === 'HEAD') {
      reply.resume();
      return response.end();
    }
    pipeline(reply, response, () => {});
  });
  response.once('close', () => upstream.destroy());
  upstream.once('error', () => {
    if (!response.headersSent && !response.destroyed) response.status(502).json({ status: 'bridge_unavailable' });
    else response.destroy();
  });
  upstream.end(body);
}

export async function init(router) {
  bridge = new LocalBridge(path.join(globalThis.DATA_ROOT, 'tavern-map-hoi4.json'));
  shared = new LocalBridge(path.join(globalThis.DATA_ROOT, 'tavern-map-hoi4-shared.json'), undefined, { shared: true });
  router.use((request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    if (!allowed(request)) return response.status(403).json({ status: 'access_denied' });
    if (request.method === 'POST' && globalThis.COMMAND_LINE_ARGS.disableCsrf !== false) {
      return response.status(403).json({ status: 'csrf_required' });
    }
    next();
  });
  router.get('/connection', async (_request, response) => response.json(await bridge.status()));
  router.post('/connection', async (_request, response) => {
    await bridge.status();
    bridge.begin();
    response.json(bridge.state);
  });
  router.post('/game-directory', (request, response) => {
    try {
      const result = bridge.selectGame(request.body?.directory);
      if (!result) return response.status(409).json(bridge.state);
      response.status(result.status === 'invalid_game_directory' ? 400 : 200).json(result);
    } catch {
      response.status(500).json({ status: 'configuration_error' });
    }
  });
  router.get('/shared/connection', async (_request, response) => {
    try {
      await shared.status();
      response.json(shared.sharedState());
    } catch {
      response.status(500).json({ status: 'configuration_error' });
    }
  });
  router.post('/shared/connection', async (request, response) => {
    try {
      const result = await shared.selectShared(request.body);
      response.json(result);
    } catch {
      response.status(500).json({ status: 'configuration_error' });
    }
  });
  router.use(async (request, response) => {
    const sharedRoute = request.url.startsWith('/shared/');
    const url = sharedRoute ? request.url.slice('/shared'.length) : request.url;
    const pathname = url.split('?')[0];
    // Only the fixed bridge's v2 HTTP interface can be reached through the plugin.
    if (!/^\/v2\/[a-z][a-z-]*(?:\/[a-z0-9_.!~*'()%:+-]+)?$/i.test(pathname) ||
      new URL(pathname, 'http://localhost').pathname !== pathname) return response.sendStatus(404);
    if (!['GET', 'HEAD'].includes(request.method) && !(request.method === 'POST' && writes.has(pathname))) {
      return response.sendStatus(405);
    }
    const instance = sharedRoute ? shared : bridge;
    const state = await instance.status();
    if (state.status !== 'ready') return response.status(503).json(state);
    if (sharedRoute && request.headers['x-hoi4-bridge-instance'] !== state.instanceId) {
      return response.status(409).json({ status: 'shared_source_changed' });
    }
    const token = instance.verifiedToken;
    if (!token) return response.status(503).json({ status: 'bridge_auth_failed' });
    proxy(request, response, token, instance.target, url);
  });
  if (existsSync(bridge.file)) bridge.begin();
  if (existsSync(shared.file)) shared.begin();
}

export async function exit() {
  await Promise.all([bridge?.stop(), shared?.stop()]);
}
