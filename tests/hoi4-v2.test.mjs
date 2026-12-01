import assert from 'node:assert/strict'
import test from 'node:test'
import { register } from 'node:module'
import { createHash } from 'node:crypto'

register('data:text/javascript,' + encodeURIComponent(
  'export async function resolve(s, c, n) { try { return await n(s, c) } catch (e) { if (s.startsWith(".") && !/\\.[a-z]+$/.test(s)) return n(s + ".ts", c); throw e } }',
))
const { Hoi4V2, pointAt, bridgeAddress } = await import('../src/hoi4-v2.ts')
const { Hoi4Panel } = await import('../src/hoi4-panel.ts')
const { readingValue, recordParts, labelField, labelPoint } = await import('../src/hoi4-v2-display.ts')
const { parseGeoJsonText } = await import('../src/overlay-read.ts')
const signal = new AbortController().signal
const client = new Hoi4V2('http://127.0.0.1:48141', 'test-only')
const json = (value) => Response.json({ protocolVersion: 2, streamId: 'fixture', ...value })
const names = { fields: new Map(), subjects: new Map() }

test('panel directories and child groups load every page of readable panels', async () => {
  const point = { streamId: 'fixture', revision: 2, semanticRevision: 'sem-fixture' }
  const visible = Array.from({ length: 510 }, (_, index) => ({
    groupId: 'group:' + index, displayName: '面板 ' + index, presentationRole: 'panel', availability: { observed: true },
  }))
  const queries = []
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    point,
    api: { async *pages(_path, query) {
      queries.push(query)
      yield { items: [{ ...visible[0], groupId: 'unreadable', availability: { observed: false } }] }
      for (let start = 0; start < visible.length; start += 75) yield { items: visible.slice(start, start + 75) }
    } },
  })
  const target = { subjectId: 'country:ABC' }
  assert.deepEqual(await panel.readGroups(target, signal), visible)
  assert.deepEqual(await panel.readGroups(target, signal, undefined, visible[0].groupId), visible)
  assert.deepEqual(queries.map((query) => [query.tier, query.parentGroupId]), [['main', undefined], [undefined, 'group:0']])
})

test('current-data panels read all value pages while changes honor the requested retention', async () => {
  const point = { through: 77 }
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    point,
    async *semanticItems() {
      yield { entries: [], next: 'hidden' }
      yield { entries: ['a', 'b'], next: 'second' }
      yield { entries: ['c', 'd'] }
    },
  })
  for (const tier of ['main', 'extended']) {
    const read = await panel.readList({ tab: 'data', tier }, signal)
    assert.deepEqual(read, { entries: ['a', 'b', 'c', 'd'], through: 77, next: undefined, done: true })
  }
  const changes = await panel.readList({ tab: 'broadcast', category: 'diff' }, signal, 2)
  assert.deepEqual(changes.entries, ['a', 'b'])
})

test('HOI4 state overlays preserve source identity and reject partial or unprojected state maps', () => {
  const identity = { version: 1, playsetId: 'fixture', mapId: 'fixture-map', source: 'synthetic' }
  const marker = { type: 'Feature', id: 336, properties: { stateId: 336, name: '样例州' },
    geometry: { type: 'Point', coordinates: [113, 22] } }
  const border = { ...marker, geometry: { type: 'MultiPolygon',
    coordinates: [[[[113, 22], [114, 22], [114, 23], [113, 22]]]] } }
  const collection = { type: 'FeatureCollection', tavernMapHoi4: identity, features: [marker, border] }
  const read = (value) => parseGeoJsonText(JSON.stringify(value))
  const imported = read(collection)
  assert.deepEqual(imported.hoi4Map, identity)
  assert.deepEqual(imported.rows, [marker.properties, border.properties])
  assert.deepEqual(imported.geometries, [marker.geometry, border.geometry])
  assert.throws(() => read({ ...collection, features: [marker, { ...border, id: 337 }] }), /州编号|坐标/)
  assert.throws(() => read({ ...collection, features: [{ ...marker, geometry: { type: 'Point', coordinates: [2560, 1440] } }] }), /州|坐标/)
  assert.throws(() => read({ ...collection, crs: { type: 'name', properties: { name: 'game-pixels' } } }), /WGS 84/)
  assert.throws(() => read({ ...collection, tavernMapHoi4: { ...identity, playsetId: '' } }), /战役配置/)
  assert.equal(read({ ...collection, tavernMapHoi4: undefined }).hoi4Map, undefined)
})

test('reads every reading page, preserves pinned queries and refuses duplicates', async (t) => {
  const calls = []
  const response = t.mock.method(globalThis, 'fetch', async (uri, options) => {
    const q = new URL(uri).searchParams
    calls.push([q.get('snapshotRevision'), q.getAll('subjectId'), q.get('cursor'), options.headers.get('Authorization')])
    return json({ snapshotRevision: 2, total: 2, items: [{ recordId: q.has('cursor') ? 'b' : 'a' }],
      hasMore: !q.has('cursor'), nextCursor: q.has('cursor') ? null : 'next' })
  })
  const query = { streamId: 'fixture', snapshotRevision: 2, subjectId: ['country:GNG', 'state:336'] }
  const ids = []
  for await (const page of client.pages('/v2/readings', query, signal)) ids.push(...page.items.map((row) => row.recordId))
  assert.deepEqual(ids, ['a', 'b'])
  assert.deepEqual(calls, [
    ['2', ['country:GNG', 'state:336'], null, 'Bearer test-only'],
    ['2', ['country:GNG', 'state:336'], 'next', 'Bearer test-only'],
  ])
  response.mock.mockImplementation(async (uri) => {
    const tail = new URL(uri).searchParams.has('cursor')
    return json({ snapshotRevision: 2, total: 2, items: [{ recordId: 'a' }], hasMore: !tail, nextCursor: tail ? null : 'next' })
  })
  await assert.rejects(async () => { for await (const _ of client.pages('/v2/readings', query, signal)) { /* drain */ } }, /重复/)
})

test('broadcast stays on one watermark even if the server has newer entries', async (t) => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (uri) => {
    calls++
    const q = new URL(uri).searchParams
    assert.equal(q.get('throughSeq'), '500')
    return json({ throughSeq: 500, items: [{ seq: 500 }], hasMore: true, nextAfter: 500, nextCursor: 'next' })
  })
  const result = []
  for await (const page of client.pages('/v2/broadcast', { streamId: 'fixture', throughSeq: 500 }, signal)) result.push(...page.items)
  assert.deepEqual(result, [{ seq: 500 }])
  assert.equal(calls, 1)
})

test('large raw files and byte ranges remain intact, and a wrong response fails explicitly', async (t) => {
  const bytes = new Uint8Array(9 * 1024 * 1024 + 31).fill(0xE7)
  const contentId = createHash('sha256').update(bytes).digest('hex')
  const mock = t.mock.method(globalThis, 'fetch', async (_uri, opts) => {
    const range = opts.headers.get('Range')
    return new Response(range ? bytes.slice(14, 31) : bytes, { status: range ? 206 : 200,
      headers: { 'X-Content-SHA256': contentId, 'Content-Length': String(range ? 17 : bytes.length),
        ...(range ? { 'Content-Range': `bytes 14-30/${bytes.length}` } : {}) } })
  })
  assert.deepEqual(await client.bytes({ contentId }, signal), bytes)
  assert.deepEqual(await client.bytes({ contentId, offset: 14, length: 17 }, signal), bytes.slice(14, 31))
  mock.mock.mockImplementation(async () => new Response(bytes, { headers: { 'X-Content-SHA256': contentId } }))
  await assert.rejects(client.bytes({ contentId, offset: 14, length: 17 }, signal), /长度|范围/)
})

test('exact decimal strings and full event parts survive display formatting', () => {
  const text = ('完整游戏正文。\n不同段落。\n').repeat(1900)
  const a = { recordId: 'x', title: '事件', kind: 'mod_event', gameTime: null,
    payload: { choice: { observed: false }, log: { countryName: '国家', eventKey: 'fixture.1' },
      definition: { raw: '{ full effect }', payload: {
        desc: [{ display: text, status: 'resolved' }, { display: '补充正文', status: 'resolved' }],
        options: [{ name: [{ display: '甲' }], raw: '{effect A}' }, { name: [{ display: '乙' }], raw: '{effect B}' }],
      } } } }
  const parts = recordParts(a, names)
  assert.equal(parts.find((part) => part.label === '游戏定义正文').text, text)
  assert.equal(parts.filter((part) => part.label?.startsWith('候选选项')).length, 2)
  assert.ok(parts.some((part) => part.text === '实机日志未记录选项。'))
  assert.equal(readingValue({ fieldId: 'mod.decimal', keyRaw: 'mod.decimal',
    value: { text: '25.16790', status: 'present' } }, names), '25.16790')
  const dynamic = { fields: new Map([['mod.decimal', { originalKey: 'raw', displayName: '[?ROOT.raw|2]美元' }]]), subjects: new Map() }
  assert.equal(labelField('mod.decimal', dynamic, 'raw').known, false)
})

test('manual partial pause is never described as a current complete snapshot', () => {
  const status = { streamId: 'fixture', catalogueRevision: 'v2', latestSeq: 20, snapshotRevision: 3,
    gameTime: '1962-03-26T17:00', sourceUpdatedAt: { save: 'old', gameLog: 'latest' } }
  const point = pointAt(status, { checkpointId: 'p1', kind: 'pause', status: 'partial', snapshotRevision: 2,
    throughSeq: 17, snapshotObservedAt: 'earlier save', gameTime: null, completeness: { samePointSnapshot: 'not_confirmed' } })
  assert.deepEqual([point.revision, point.through, point.saveTime], [2, 17, 'earlier save'])
  assert.match(labelPoint(point), /部分同步.*上次存档/)
  assert.throws(() => bridgeAddress('http://192.168.1.8:48141'), /HTTPS/)
})

test('limits bytes across a pull and cancels a response whose actual size exceeds the remaining budget', async (t) => {
  const controller = new AbortController()
  const body = JSON.stringify({ protocolVersion: 2 })
  let calls = 0
  let cancelled = false
  t.mock.method(globalThis, 'fetch', async () => {
    if (!calls++) return new Response(body)
    return new Response(new ReadableStream({
      pull(stream) { stream.enqueue(new Uint8Array(8)) },
      cancel() { cancelled = true },
    }))
  })
  client.limitTransfer(controller.signal, body.length + 4)
  await client.json('/v2/status', controller.signal)
  await assert.rejects(client.json('/v2/status', controller.signal), /读取上限/)
  assert.equal(cancelled, true)
})

test('semantic pages fail closed for a different index version or comparison endpoint', async (t) => {
  let fromRevision = 1
  let semanticRevision = 'sem-current'
  t.mock.method(globalThis, 'fetch', async () => json({
    fromRevision, toRevision: 2, semanticRevision, items: [], hasMore: false, nextCursor: null,
  }))
  const query = { streamId: 'fixture', semanticRevision, fromRevision: 1, toRevision: 2 }
  await client.page('/v2/changes', query, signal)
  fromRevision = 2
  await assert.rejects(client.page('/v2/changes', query, signal), /比较端点/)
  semanticRevision = 'sem-other'
  await assert.rejects(client.page('/v2/changes', query, signal), /分组版本/)
})

test('real map accepts calibrated layers and rejects game pixels, reference shapes and mismatched geometry identity', async () => {
  const { realLayers, realGeometry } = await import('../src/hoi4-reality.ts')
  const meta = { playsetId: 'fixture', mapId: 'map-current', semanticRevision: 'sem-current' }
  const layer = { layerId: 'state-wgs84-derived', partitionId: 'state', mapId: meta.mapId, coordinateType: 'WGS84',
    geometryAccuracy: 'calibrated_game_raster', contentId: 'a'.repeat(64), sha256: 'a'.repeat(64),
    contentLength: 200, coverage: { coveredRegions: 1 } }
  const manifest = { ...meta, stale: false, maps: [layer, { ...layer, coordinateType: 'game_pixel_top_left' },
    { ...layer, geometryAccuracy: 'reference_boundary_not_game_pixel' }] }
  assert.deepEqual(realLayers(manifest), [layer])
  assert.deepEqual(realLayers({ ...manifest, stale: true }), [])
  const shape = {
    type: 'FeatureCollection', tavernMapHoi4: { ...meta, ...layer },
    features: [{ type: 'Feature', properties: { partitionId: 'state', regionId: 'state:1', name: 'Sample' },
      geometry: { type: 'Polygon', coordinates: [[[10, 5], [11, 5], [11, 6], [10, 5]]] } }],
  }
  assert.deepEqual(realGeometry(shape, manifest, layer), shape)
  assert.throws(() => realGeometry({ ...shape, tavernMapHoi4: { ...shape.tavernMapHoi4, mapId: 'old' } }, manifest, layer), /身份/)
  shape.features[0].geometry.coordinates[0][0][0] = 1024
  assert.throws(() => realGeometry(shape, manifest, layer), /坐标/)

  const seamLayer = { ...layer, layerId: 'strategic_region-wgs84-derived', partitionId: 'strategic_region' }
  const seam = { type: 'Feature', properties: { partitionId: 'strategic_region', regionId: 'strategic_region:95', name: 'Sample' },
    geometry: { type: 'Polygon', coordinates: [[[180.002427, 5], [179.5, 5], [179.5, 6], [180.002427, 5]]] } }
  const seamCollection = { type: 'FeatureCollection', tavernMapHoi4: { ...meta, ...seamLayer }, features: [seam] }
  const resolved = realGeometry(seamCollection, manifest, seamLayer).features[0]
  assert.equal(resolved.properties.regionId, 'sr:95')
  assert.deepEqual(resolved.geometry.coordinates[0][0], [180, 5])
  assert.deepEqual(resolved.geometry.coordinates[0][3], [180, 5])
})

test('event and reading presentations keep story and values without forwarding script or raw IDs', async () => {
  const { titleOf, readingLines } = await import('../src/hoi4-v2-display.ts')
  const event = { category: 'log', kind: 'mod_event', title: '[Get_news_header]游戏内新闻',
    payload: { log: { countryName: '测试国', eventKey: 'example.5' }, choice: { observed: false }, definition: {
      raw: 'country_event = { id = example.5 }',
      payload: { desc: [{ status: 'resolved', display: '第一段。\n\n[Root.GetName]继任。' }],
        immediate: { raw: 'immediate = { log = "[GetDateText]" }' },
        options: [{ name: [{ status: 'resolved', display: '§G继续§!' }],
          raw: 'option = { name = example.5.a ai_chance = { factor = 1 } add_political_power = 30 add_stability = -0.1 if = { add_political_power = 99 } }' }],
      },
    } } }
  assert.equal(titleOf(event, names), '游戏内新闻')
  const text = recordParts(event, names).map((p) => p.text).join('\n')
  assert.match(text, /第一段。\n\n〔游戏内称谓待解析〕继任/)
  assert.match(text, /政治点数 \+30/)
  assert.match(text, /稳定度 −10 个百分点/)
  assert.match(text, /暂无法解释/)
  assert.match(text, /实机日志未记录选项/)
  assert.doesNotMatch(text, /add_|example\.5|country_event|Get_|§|\+99/)
  const reading = { subjectId: 'country:XYZ', fieldId: 'mod.test', keyRaw: 'test_variable',
    presentation: { group: '面板', name: '有效读数', unit: 'billion' },
    value: { type: 'fixed_8', text: '0.97846', raw: '97846', status: 'present' }, source: 'save:abcdef', observedAt: '2026-11-30' }
  assert.match(readingLines(reading, names).join('\n'), /有效读数 · 0\.97846 十亿/)
  assert.doesNotMatch(readingLines(reading, names).join('\n'), /XYZ|test_variable|abcdef|原始值/)
})

test('panel metadata excludes generated control names and reads precise tooltip bindings', async () => {
  const { panelTitle, bindingTitle } = await import('../src/hoi4-v2-display.ts')
  assert.equal(panelTitle({ displayName: 'equipment grid container', elementName: 'equipment_grid_container', elementType: 'containerWindowType' }), undefined)
  assert.equal(panelTitle({ displayName: '拖拽改变优先级。', elementName: 'priority_container' }), undefined)
  assert.equal(panelTitle({ displayName: 'Infrastructure', elementName: 'industry_view', elementType: 'windowType' }), 'Infrastructure')
  const binding = { bindingStatus: 'resolved', expression: 'sample_share', unit: 'percent', elementName: 'raw_sample_text', displayName: 'raw sample text',
    sourceRefs: [{ kind: 'localisation', rawValue: '杂项\\n§G[?sample_share|0]%建筑占比§!\\n其他项目' }] }
  assert.equal(bindingTitle(binding), '建筑占比')
  assert.equal(bindingTitle({ ...binding, expression: 'another_field' }), undefined)
  const compound = { ...binding, unit: 'percent', sourceRefs: [{ kind: 'localisation',
    rawValue: '§G[?sample_share|0]%建筑占比：§!$[?sample_total|2]万' }] }
  assert.equal(bindingTitle(compound), '建筑占比')
})

test('whole-panel selection tracks hidden children, toggles mixed, clears extensions and preserves sibling rules', async () => {
  const { checkboxState, updateDecisions } = await import('../src/hoi4-selection.ts')
  const root = { tab: 'data', ids: ['country:fixture'], gameGroup: 'a', tier: 'main', semanticRevision: 'current' }
  const child = { ...root, gameGroup: 'b', ancestors: ['a'] }
  const reading = { ...child, direct: true, field: 'field', recordId: 'rec' }
  const extension = { ...child, tier: 'extended' }
  const other = { ...root, ids: ['country:somewhere'] }
  let decisions = updateDecisions([], root, true)
  assert.equal(checkboxState(decisions, reading), 'all')
  decisions = updateDecisions(decisions, reading, false)
  assert.equal(checkboxState(decisions, root), 'some')
  assert.equal(checkboxState(decisions, child), 'some')
  assert.equal(checkboxState(decisions, reading), 'none')
  decisions = updateDecisions(decisions, root, true)
  assert.equal(checkboxState(decisions, reading), 'all')
  decisions = updateDecisions(decisions, extension, true)
  decisions = updateDecisions(decisions, other, true)
  decisions = updateDecisions(decisions, root, false)
  assert.equal(checkboxState(decisions, extension), 'none')
  assert.equal(checkboxState(decisions, other), 'all')
})

test('a checkbox scope includes later pages for the same directory search, without including other partitions', async () => {
  const { checkboxState, updateDecisions } = await import('../src/hoi4-selection.ts')
  const scope = { partition: 'state', search: 'East' }
  const root = { tab: 'data', ids: [], directory: scope, tier: 'main', semanticRevision: 'current' }
  const late = { tab: 'data', ids: ['state:92'], via: scope, tier: 'main', semanticRevision: 'current' }
  const unrelated = { ...late, ids: ['province:20'], via: { partition: 'province', search: 'East' } }
  const decisions = updateDecisions([], root, true)
  assert.equal(checkboxState(decisions, late), 'all')
  assert.equal(checkboxState(decisions, unrelated), 'none')
})
