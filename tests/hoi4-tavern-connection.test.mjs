import assert from 'node:assert/strict'
import test from 'node:test'
import { register } from 'node:module'
import { Hoi4V2, tavernConnection } from '../src/hoi4-v2.ts'

register('data:text/javascript,' + encodeURIComponent(
  'export async function resolve(s, c, n) { try { return await n(s, c) } catch (e) { if (s.startsWith(".") && !/\\.[a-z]+$/.test(s)) return n(s + ".ts", c); throw e } }',
))
const { Hoi4Panel } = await import('../src/hoi4-panel.ts')

const signal = new AbortController().signal
const prefix = '/api/plugins/tavern-map-hoi4'

test('local listener uses the Tavern session while saved remote access still uses bearer authentication', async (t) => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init])
    return url.endsWith('/connection') ? Response.json({ status: 'ready' })
      : Response.json({ protocolVersion: 2, ready: true, latestSeq: 1, game: 'hoi4' })
  })
  const headers = () => ({ 'X-CSRF-Token': 'tavern-test' })
  await tavernConnection(signal)
  const local = new Hoi4V2('', '', { instanceId: 'a'.repeat(64), headers })
  await local.connect(signal)
  await local.json('/v2/settings', signal, {}, { timing: 'C' })
  await new Hoi4V2('https://bridge.example.test', 'remote-test').connect(signal)

  assert.deepEqual(calls.map(([url]) => url), [
    prefix + '/connection', prefix + '/v2/health', prefix + '/v2/status', prefix + '/v2/settings',
    'https://bridge.example.test/v2/health', 'https://bridge.example.test/v2/status',
  ])
  assert.ok(calls.slice(0, 4).every(([, init]) => init.credentials === 'same-origin' && !init.headers?.has?.('authorization')))
  assert.equal(calls[3][1].headers.get('x-csrf-token'), 'tavern-test')
  assert.equal(calls[4][1].headers.get('authorization'), null)
  assert.equal(calls[5][1].headers.get('authorization'), 'Bearer remote-test')
  assert.equal(calls[5][1].credentials, 'omit')
})

test('Tavern distinguishes a missing plugin from denied access', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('not installed', { status: 404 }))
  assert.deepEqual(await tavernConnection(signal), { status: 'disabled' })
  mock.mock.mockImplementation(async () => new Response('denied by Tavern before reaching the plugin', { status: 403 }))
  assert.deepEqual(await tavernConnection(signal), { status: 'access_denied' })
})

test('shared folders use the Tavern session and pin requests to the selected source', async (t) => {
  const instanceId = 'b'.repeat(64)
  const directories = { userDataDir: '/mnt/hoi4', workshopDir: '/mnt/workshop' }
  const headers = () => ({ 'X-CSRF-Token': 'tavern-test' })
  const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.credentials, 'same-origin')
    if (url.endsWith('/connection')) {
      assert.equal(url, prefix + '/shared/connection')
      assert.deepEqual(JSON.parse(init.body), directories)
      return Response.json({ status: 'ready', instanceId, directories })
    }
    assert.equal(url, prefix + '/shared/v2/status')
    assert.equal(init.headers.get('x-hoi4-bridge-instance'), instanceId)
    return Response.json({ status: 'shared_source_changed' }, { status: 409 })
  })
  const connection = await tavernConnection(signal, headers, directories, true)
  const api = new Hoi4V2('', '', { instanceId: connection.instanceId, headers, shared: true })
  await assert.rejects(api.status(signal), /已切换共享目录/)
  assert.equal(mock.mock.callCount(), 2)
})

test('canceling a pending Tavern connection enables the connection controls again', async (t) => {
  t.mock.method(globalThis, 'fetch', (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })))
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    connectionMode: 'local', opened: true, host: { context: () => ({ getRequestHeaders: () => ({}) }) },
    render: t.mock.fn(function () { return Boolean(this.connecting) }),
  })
  const pending = panel.connect(false)
  panel.connecting.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(panel.connecting, undefined)
  assert.deepEqual(panel.render.mock.calls.map(({ result }) => result), [true, false])
})

test('manual local game selection uses the existing authenticated route and preserves a directory error for retry', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, prefix + '/game-directory')
    assert.equal(init.method, 'POST')
    assert.equal(init.credentials, 'same-origin')
    assert.deepEqual(JSON.parse(init.body), { directory: 'D:/Games/HOI4' })
    return Response.json({ status: 'invalid_game_directory' }, { status: 400 })
  })
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    connectionMode: 'local', opened: true, host: { context: () => ({ getRequestHeaders: () => ({}) }) }, render() {},
  })
  await panel.connect(false, false, 'D:/Games/HOI4')
  assert.equal(panel.localConnection.status, 'invalid_game_directory')
  assert.match(panel.notice, /这个目录没有找到 HOI4/)
  assert.equal(panel.connecting, undefined)
})
