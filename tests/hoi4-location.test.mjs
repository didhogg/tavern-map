import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import { Hoi4V2 } from '../src/hoi4-v2.ts'

register('data:text/javascript,' + encodeURIComponent(
  'export async function resolve(s, c, n) { try { return await n(s, c) } catch (e) { if (s.startsWith(".") && !/\\.[a-z]+$/.test(s)) return n(s + ".ts", c); throw e } }',
))
const { Hoi4Panel } = await import('../src/hoi4-panel.ts')
const point = { streamId: 'test-stream', semanticRevision: 'sem-test', revision: 3 }
const identity = { streamId: point.streamId, semanticRevision: point.semanticRevision, playsetId: 'mod-fixture', mapId: 'map-test' }
const signal = new AbortController().signal
const subject = (kind, gameId, parentId) => ({ subjectId: kind + ':' + gameId, kind, gameId, name: gameId,
  ...(parentId ? { parentId } : {}) })
const hits = { province: [subject('province', '1', 'state:7'), subject('province', '2', 'state:8')],
  state: [subject('state', '7'), subject('state', '8')], strategic_region: [subject('sr', '9')] }

function panelAt(partition, api, position) {
  return Object.assign(Object.create(Hoi4Panel.prototype), {
    point, api, partition, status: { ...identity, coverage: { mapPartition: { mapId: identity.mapId } } },
    host: { position }, prefs: { auto: { scope: 'role' } },
  })
}

test('position uses the bridge without a map layer and returns all boundary subjects', async () => {
  const api = { base: 'fixture', locate: async (_place, params) => {
    assert.equal(params.mapId, identity.mapId)
    return { status: 'boundary', regions: hits }
  } }
  const panel = panelAt('state', api, () => ({ lng: 5, lat: 52 }))
  await panel.positionDirectory(point, signal)
  assert.deepEqual(panel.scopeIds('role'), ['state:7', 'state:8'])
  assert.match(panel.currentPositionResult().note, /区划边界/)
})

test('an old location response cannot populate the UI or automatic selection after moving', async () => {
  let finish
  let place = { lng: 5, lat: 52 }
  const api = { base: 'fixture', locate: () => new Promise(resolve => { finish = resolve }) }
  const panel = panelAt('state', api, () => place)
  const old = panel.positionDirectory(point, signal)
  place = { lng: 12, lat: 53 }
  finish({ status: 'found', regions: hits })
  await old
  assert.equal(panel.scopeIds('role'), null)
  assert.equal(panel.currentPositionResult(), undefined)
})

test('country follows the pinned snapshot and uses the parent state if no province owner is present', async () => {
  const owners = { 'province:1': 'AAA', 'state:8': 'BBB' }
  const api = { base: 'fixture', locate: async () => ({ status: 'boundary', regions: hits }),
    page: async (path, query) => {
      if (path === '/v2/readings') {
        assert.equal(query.snapshotRevision, 3)
        const tag = owners[query.subjectId]
        return { items: tag ? [{ value: { status: 'present', text: tag } }] : [] }
      }
      return { items: [subject('country', query.q.split(':')[1])] }
    },
  }
  const panel = panelAt('country', api, () => ({ lng: 5, lat: 52 }))
  await panel.positionDirectory(point, signal)
  assert.deepEqual(panel.scopeIds('role'), ['country:AAA', 'country:BBB'])
  panel.point = { ...point, revision: 4 }
  assert.equal(panel.scopeIds('role'), null)
})

test('location transport wraps copied map worlds and refuses stale identity', async (t) => {
  const fn = t.mock.method(globalThis, 'fetch', async url => {
    const params = new URL(url).searchParams
    assert.equal(params.get('lon'), '-170')
    return Response.json({ ...identity, protocolVersion: 2, status: 'found', regions: hits })
  })
  const api = new Hoi4V2('http://127.0.0.1:48142', 'fixture')
  const found = await api.locate({ lng: 190, lat: 52 }, identity, signal)
  assert.deepEqual(found.regions.state, hits.state)
  fn.mock.mockImplementation(async () => Response.json({ ...identity, mapId: 'another-map', protocolVersion: 2, status: 'found' }))
  await assert.rejects(api.locate({ lng: 190, lat: 52 }, identity, signal), /另一套地图/)
})
