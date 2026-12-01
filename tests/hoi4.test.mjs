import assert from 'node:assert/strict'
import test from 'node:test'
import { register } from 'node:module'

register('data:text/javascript,' + encodeURIComponent(
  'export async function resolve(s, c, n) { try { return await n(s, c) } catch (e) { if (s.startsWith(".") && !/\\.[a-z]+$/.test(s)) return n(s + ".ts", c); throw e } }',
))
const { readHoi4Frame, hoi4ComparePage, readHoi4Prefs, readHoi4Chat, readHoi4Rule } = await import('../src/hoi4.ts')
const { hoi4Briefing, hoi4InArea, hoi4ReadingChanges, hoi4Records, hoi4Requested } = await import('../src/hoi4-briefing.ts')
const { Hoi4Bridge, hoi4Connection, probeHoi4 } = await import('../src/hoi4-bridge.ts')
const { readStateMap } = await import('../src/hoi4-map.ts')

const event = (seq, values = {}) => ({
  seq, title: `事件 ${seq}`, kind: 'mod_event', source: 'game_log',
  gameTime: '1936-01-01T12:00', observedAt: '2026-11-30T09:00:00Z',
  stateIds: [7], provinceIds: [], countryTags: ['SWE'], ...values,
})
function payload(values = {}) {
  return {
    schemaVersion: 1, game: 'hoi4', streamId: 'test-1', playsetId: 'unknown-mod', mapId: null, gameVersion: 'fixture',
    capabilities: { gameLog: 'available', saveSnapshots: 'partial', earthGeometry: 'unavailable', eventCoverage: [] },
    sourceUpdatedAt: { gameLog: null, save: null }, snapshot: null, telemetry: null,
    observations: [], oldestEventSeq: null, nextAfter: 0, gap: false, hasMore: false, events: [], ...values,
  }
}
const page = (...events) => ({ oldestEventSeq: 1, nextAfter: events.at(-1).seq, events })

test('accepts arbitrary mod field keys, explicit unknowns and extensible event kinds', () => {
  const result = readHoi4Frame(payload({
    ...page(event(1, { kind: 'unknown_council_vote' })),
    observations: [
      { key: 'new_mod_secretary', scope: 'character', id: 'mod_a', value: null, source: '未导出' },
      { key: 'new_council_score', scope: 'country', id: 'SWE', value: 42, unit: '票', source: '存档' },
    ],
  }))
  assert.equal(result.events[0].kind, 'unknown_council_vote')
  assert.equal(result.observations[0].value, null)
  assert.equal(result.observations[1].value, 42)
})

test('rejects bad pages and an unmarked rollback', () => {
  assert.throws(() => readHoi4Frame(payload(page(event(2), event(1)))), /顺序/)
  assert.throws(() => readHoi4Frame(payload({ ...page(event(2)), nextAfter: 1 })), /游标/)
  assert.throws(() => readHoi4Frame(payload({ mapId: '../anything' })), /地图编号/)
  const known = readHoi4Frame(payload(page(event(1))))
  const earlier = readHoi4Frame(payload())
  assert.throws(() => hoi4ComparePage(known, earlier), /重置/)
  assert.equal(hoi4ComparePage(known, { ...earlier, streamId: 'test-2' }), true)
  assert.equal(hoi4ComparePage(earlier, { ...earlier, mapId: 'valid' }), false)
})

test('allows a Windows bridge waiting for the first campaign and does not accept unbound events', () => {
  const waiting = readHoi4Frame(payload({ streamId: null }))
  assert.equal(waiting.streamId, null)
  assert.deepEqual(waiting.events, [])
  assert.throws(() => readHoi4Frame(payload({ ...page(event(1)), streamId: null })), /没有战役标识/)
  assert.equal(hoi4ComparePage(waiting, readHoi4Frame(payload())), true)
})

const reading = (value, options = {}) => ({
  key: 'unfamiliar_budget', label: '示例国家', scope: 'country', id: 'SWE', value, source: 'save_variable', ...options,
})
const stock = (revision = 1) => ({
  revision, gameTime: `1936-01-0${revision}T01:00`, playerTag: 'SWE', observedAt: '2026-11-30T09:00:00Z',
  states: [{ id: 7, name: '斯德哥尔摩', ownerTag: 'SWE', controllerTag: null }, { id: 8, name: '其他州', ownerTag: 'NOR', controllerTag: 'SWE' }],
})

test('migrates watched states only for their playset and requires explicit sharing for legacy chats', () => {
  const prefs = readHoi4Prefs({ filter: { watch: [7], playsetId: 'unknown-mod' } })
  assert.deepEqual(prefs.watches, [{ playsetId: 'unknown-mod', areas: ['state:7'] }])
  assert.equal(prefs.rule.mode, 'manual')
  assert.equal(prefs.rule.delivery, 'once')
  const chat = readHoi4Chat({ binding: 'old-binding', mode: 'picked', picks: [2] })
  assert.deepEqual(chat.selected, ['event:2'])
  assert.equal(chat.continuous, false)
})

test('keeps regional records separate from global briefs and shows the actual field key and source', () => {
  const foreign = event(2, { stateIds: [], countryTags: [], kind: 'focus_completed', description: '日志国家名: 东非；正文第一行\n正文第二行' })
  const noBody = event(3, { stateIds: [], countryTags: [], kind: 'focus_completed', description: '日志国家名: 阿穆尔' })
  const frame = readHoi4Frame(payload({ snapshot: stock(), observations: [reading(17)], ...page(event(1), foreign, noBody) }))
  const rows = hoi4Records(frame, frame.events, [])
  const local = rows.filter((row) => hoi4InArea(row, 'player', 'SWE'))
  assert.ok(local.some((row) => row.id === 'event:1'))
  assert.ok(local.some((row) => row.id === 'state:8'))
  assert.ok(!local.some((row) => row.id === 'event:2'))
  assert.ok(hoi4InArea(rows.find((row) => row.id === 'event:2'), 'world', 'SWE'))
  assert.equal(frame.events[1].countryName, '东非')
  assert.equal(frame.events[1].description, '正文第一行\n正文第二行')
  assert.equal(frame.events[2].description, undefined)
  const rule = readHoi4Rule({ mode: 'mixed', scopes: ['player', 'watch'], categories: ['events', 'readings'] })
  const chat = readHoi4Chat({ selected: ['event:2'], excluded: ['event:1'], formats: { 'event:2': 'full' } })
  const picked = hoi4Requested(rows, 'SWE', ['state:7'], rule, chat)
  assert.deepEqual([...picked], ['event:2', 'reading:["country","SWE","unfamiliar_budget"]'])
  const briefing = hoi4Briefing(frame, rows, picked, rule, chat, false)
  assert.match(briefing.text, /相关地点或国家 东非/)
  assert.match(briefing.text, /正文第一行\n正文第二行/)
  assert.match(briefing.text, /示例国家 SWE，unfamiliar_budget = 17（单位未标注） · 存档变量/)
  assert.doesNotMatch(briefing.text, /事件 1|事件 3|事件文本 日志国家名/)
  assert.equal(briefing.count, 2)
})

test('retains the source time and tag changes, with one record per overlapping scope and explicit limits', () => {
  const frame = readHoi4Frame(payload({ snapshot: stock(), ...page(event(1), event(2, {
    kind: 'state_controller_change', source: 'save_diff', previousGameTime: '1936-01-01T01:00', beforeTag: 'NOR', afterTag: 'SWE',
    description: '差分比较说明',
  })) }))
  const rows = hoi4Records(frame, frame.events, [])
  const watch = ['state:7', 'country:SWE']
  const rule = readHoi4Rule({ mode: 'auto', scopes: ['player', 'watch'], categories: ['territory'], limits: { territory: 1 } })
  const chat = readHoi4Chat(null)
  const picked = hoi4Requested(rows, 'SWE', watch, rule, chat)
  assert.equal(picked.size, 3)
  const result = hoi4Briefing(frame, rows, picked, rule, chat, true)
  assert.match(result.text, /模拟演示/)
  assert.match(result.text, /存档差分 · 1936-01-01T01:00 至 1936-01-01T12:00 · 州控制权 · 事件 2/)
  assert.match(result.text, /NOR → SWE/)
  assert.doesNotMatch(result.text, /事件 1/)
  assert.equal(result.omitted, 2)
})

test('compares only observed numeric values at successive revisions within the same campaign', () => {
  const previous = readHoi4Frame(payload({ snapshot: stock(), observations: [reading(17), reading(8, { key: 'absent_next' }),
    reading(null, { key: 'unknown' }), reading(2, { key: 'unit_changed', unit: '%' })] }))
  const next = readHoi4Frame(payload({ snapshot: stock(2), observations: [reading(21), reading(20, { key: 'unknown' }),
    reading(3, { key: 'unit_changed', unit: '点' }), reading(42, { key: 'new_reading' })] }))
  const changes = hoi4ReadingChanges(previous, next)
  assert.deepEqual(changes.map((row) => [row.before.value, row.after.value, row.from, row.to]),
    [[17, 21, '1936-01-01T01:00', '1936-01-02T01:00']])
  assert.deepEqual(hoi4ReadingChanges(next, next), [])
  assert.deepEqual(hoi4ReadingChanges(previous, { ...next, streamId: 'other' }), [])
  const rows = hoi4Records(next, [], changes)
  const rule = readHoi4Rule({ mode: 'auto', categories: ['changes'] })
  const chat = readHoi4Chat(null)
  const picked = hoi4Requested(rows, 'SWE', [], rule, chat)
  assert.match(hoi4Briefing(next, rows, picked, rule, chat, false).text, /17 → 21/)
})

test('map associations accept a checked longitude and latitude and omit mismatched IDs', () => {
  const point = (id, stateId, coordinates) =>
    ({ type: 'Feature', id, properties: { stateId }, geometry: { type: 'Point', coordinates } })
  const map = readStateMap({ type: 'FeatureCollection', features: [
    point(7, 7, [17, 59]), point(8, 9, [18, 60]), point(10, 10, [1000, 59]),
  ] })
  assert.deepEqual([...map.points], [[7, [17, 59]]])
  assert.throws(() => readStateMap({ type: 'FeatureCollection', features: [point(8, 9, [18, 60])] }), /有效/)
})

test('only sends the bridge token to protected routes of an explicitly chosen origin', async (t) => {
  assert.throws(() => hoi4Connection('http://192.168.1.8:48140', 'key'), /HTTPS/)
  assert.throws(() => hoi4Connection('https://example.test/?key=token', 'key'), /地址/)
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options })
    return Response.json(url.endsWith('health') ? { game: 'hoi4', schemaVersion: 1, ok: true } : payload())
  })
  await probeHoi4(hoi4Connection('http://127.0.0.1:48140', 'example-token'), new AbortController().signal)
  assert.equal(calls[0].options.headers, undefined)
  assert.equal(calls[1].options.headers.Authorization, 'Bearer example-token')
  assert.equal(calls[1].options.redirect, 'error')
  assert.match(calls[1].url, /^http:\/\/127\.0\.0\.1:48140\/v1\/frame$/)
})

test('bounded replay handles duplicates, independent retention, offline and a new campaign', async (t) => {
  globalThis.window ??= globalThis
  let next = payload(page(event(1)))
  let offline = false
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (offline) return Response.json({}, { status: 503 })
    return Response.json(url.endsWith('/health') ? { game: 'hoi4', schemaVersion: 1, ok: true } : next)
  })
  let signal
  const ready = () => new Promise((resolve) => { signal = resolve })
  const bridge = new Hoi4Bridge(() => {
    if (bridge.state === 'online' || bridge.state === 'offline') signal?.()
  })
  t.after(() => bridge.stop())
  bridge.setRetain(2)
  let update = ready()
  bridge.start(hoi4Connection('https://example.test', 'token'))
  await update
  assert.deepEqual([...bridge.unread], [])
  next = payload(page(event(1), event(2), event(3)))
  update = ready()
  bridge.refresh()
  await update
  assert.deepEqual(bridge.events.map(({ seq }) => seq), [2, 3])
  assert.deepEqual([...bridge.unread], [2, 3])
  offline = true
  update = ready()
  bridge.refresh()
  await update
  assert.equal(bridge.state, 'offline')
  assert.equal(bridge.events.length, 2)
  offline = false
  next = payload({ streamId: 'test-2', gap: true })
  update = ready()
  bridge.refresh()
  await update
  assert.equal(bridge.frame.streamId, 'test-2')
  assert.deepEqual(bridge.events, [])
})
