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

test('作者报告的列表在面板和变化详情中保留名称、数值及说明', async () => {
  const { authorReadingEntries, readableChange, readableReading, readingTitle } = await import('../src/hoi4-v2-display.ts')
  const labels = { timed_entry: '恢复铁路通车', timed_entry_desc: '维修期间铁路运力暂时下降。' }
  const fieldId = 'engine:decisions.active'
  const row = { fieldId, subjectId: 'country:XXX', keyRaw: 'active',
    value: { type: 'object', json: [{ id: 'timed_entry', name: '恢复铁路通车', days_left: 0 }, { name: '开放港口', days_left: 5 }],
      labels, status: 'present' } }
  assert.equal(readableReading(row, names), true)
  assert.equal(readingTitle(row, names), '进行中')
  assert.deepEqual(authorReadingEntries(row), [
    { text: '恢复铁路通车\n剩余天数  0 天', notes: ['恢复铁路通车\n维修期间铁路运力暂时下降。'] },
    { text: '开放港口\n剩余天数  5 天', notes: [] },
  ])
  assert.match(readingValue(row, names), /恢复铁路通车[\s\S]*开放港口/)
  const change = { category: 'diff', source: 'snapshot_diff', payload: {
    subjectId: row.subjectId, fieldId, old: { valueJson: [] }, new: { valueJson: row.value.json, labels },
  } }
  assert.equal(readableChange(change, names), true)
  const added = recordParts(change, names).find(part => part.label === '新增').text
  assert.match(added, /恢复铁路通车\n  剩余天数  0 天/)
  assert.match(added, /开放港口\n  剩余天数  5 天/)
})

test('作者判断完成后刷新打开面板子组里等待中的文字', () => {
  const group = { groupId: 'group:parent' }
  const child = { groupId: 'group:child' }
  const row = { value: { text: '〔判断中〕' }, presentation: { pending: true } }
  const blocks = new Map([
    [group.groupId, { main: { entries: [] }, extended: { entries: [] }, children: [child] }],
    [child.groupId, { main: { entries: [] }, extended: { entries: [row] }, children: [] }],
  ])
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), { blocks })
  assert.equal(panel.pendingAuthorText(group), true)
  row.presentation.pending = false
  assert.equal(panel.pendingAuthorText(group), false)
  child.titlePending = true
  assert.equal(panel.pendingAuthorText(group), true)
})

test('没有游戏面板索引时，读取作者报告的所有可读栏目', async () => {
  const point = { streamId: 'fixture', revision: 2, semanticRevision: 'sem-fixture' }
  const queries = []
  const engine = Array.from({ length: 130 }, (_, index) => ({ groupId: 'engine:s' + index, displayName: '栏目 ' + index,
    availability: { observed: true } }))
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), { point, tab: 'data',
    api: { async *pages(_path, query) {
      queries.push(query)
      for (let start = 0; start < engine.length; start += 50) yield { items: engine.slice(start, start + 50) }
      yield { items: [{ groupId: 'engine:world', displayName: '世界', availability: { observed: false } },
        { groupId: 'engine:raw', displayName: 'raw_section_name', availability: { observed: true } }] }
    } },
  })
  const lookup = async (id, parent, source) => {
    const ids = []
    for await (const page of panel.panelPages(id, point, signal, undefined, parent, true, source)) ids.push(...page.map(group => group.groupId))
    return ids
  }
  assert.deepEqual(await lookup('country:ABC'), engine.map(group => group.groupId))
  assert.deepEqual(queries.map(query => query.source), ['engine'])
  assert.deepEqual(await lookup('country:ABC', 'engine:s0'), [])
  assert.deepEqual(await lookup('country:ABC', undefined, 'save'), [])
  assert.deepEqual(await lookup('state:12'), [])
  assert.equal(queries.length, 1)
})

test('游戏给出正式标题和适用范围的面板，与作者报告一起进入数据和广播目录', async () => {
  const point = { streamId: 'fixture', revision: 2, semanticRevision: 'sem-fixture' }
  const engine = { groupId: 'engine:overview', displayName: '概览', availability: { observed: true } }
  const real = { groupId: 'group:root', panelTitle: '游戏生产面板', availability: { applicable: true, listing: 'available' } }
  const child = { groupId: 'group:child', parentGroupId: real.groupId, panelTitle: null,
    availability: { applicable: true } }
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    point, tab: 'data', status: { coverage: { semanticGroups: { panelTree: true } } },
    api: { async *pages(_path, query) {
      if (query.source === 'engine') yield { items: [engine] }
      else if (query.parentGroupId) yield { items: [child] }
      else yield { items: [real,
        { ...real, groupId: 'group:no-name', panelTitle: null },
        { ...real, groupId: 'group:popup', availability: { applicable: true, listing: 'unconfirmed' } },
      ] }
    } },
  })
  const country = { subjectId: 'country:ABC' }
  assert.deepEqual(await panel.readGroups(country, signal), [real, engine])
  panel.tab = 'broadcast'
  assert.deepEqual(await panel.readGroups(country, signal), [real, engine])
  assert.deepEqual(await panel.readGroups({ subjectId: 'state:1' }, signal), [real])
  assert.deepEqual(await panel.readGroups(country, signal, undefined, real.groupId), [child])
})

test('作者报告只显示游戏里查得到名称的条目，编号、空位和重复读数不显示', async () => {
  const { authorReadingEntries, readableReading, titleOf, recordParts: parts } = await import('../src/hoi4-v2-display.ts')
  const row = (keyRaw, json, labels) => ({ fieldId: 'engine:x.' + keyRaw, subjectId: 'country:AAA', keyRaw, value: { json, labels, status: 'present' } })
  assert.equal(readingValue(row('ruling_party', 'communist', { communist: '威权社会主义' }), names), '威权社会主义')
  assert.equal(readableReading(row('focus_tree', 'china_focus'), names), false)
  const factions = row('factions', [{ members: ['PER'], ideology: 'conservative', template: 'faction_template_generic', ours: false },
    { members: [], ideology: null, template: null, ours: false }], { PER: '伊朗', conservative: '保守主义' })
  assert.deepEqual(authorReadingEntries(factions, names), [{ text: '成员  伊朗\n意识形态  保守主义\n我方阵营  否', notes: [] }])
  const laws = row('laws', { economy: { id: 'law_x_1', name: 'law_x_1' }, trade_laws: { id: 'free', name: '自由贸易' } })
  assert.equal(readingValue(laws, names), '贸易法  自由贸易')
  const states = row('list', [{ id: 283, category: 'suburb', civ: 1, manpower: 16500329, name: '兰山' },
    { id: 284, category: 'rural', civ: 0, name: 'STATE_284' }], { suburb: '郊区' })
  assert.equal(readingValue(states, names), '• 兰山\n  类别  郊区\n  民用工厂  1\n  人力  16,500,329')
  const fieldId = 'engine:military.stockpile'
  const change = { category: 'diff', source: 'snapshot_diff', payload: { subjectId: 'country:AAA', fieldId,
    old: { valueJson: [{ equipment: 'a_1', name: '甲', amount: 1 }, { name: '乙', amount: 2 }] },
    new: { valueJson: [{ equipment: 'a_1', name: '甲', amount: 3 }, { name: '丙', amount: 1 }] } } }
  assert.equal(titleOf(change, names), '国家 · 装备库存  变化：甲；新增：丙；移除：乙')
  const detail = parts(change, names)
  assert.equal(detail.find(part => part.label === '变化').text, '甲  数量  1 → 3')
  assert.match(detail.find(part => part.label === '新增').text, /丙\n  数量  1/)
  assert.match(detail.find(part => part.label === '移除').text, /乙\n  数量  2/)
  const scalar = { ...change, payload: { ...change.payload, fieldId: 'engine:overview.political_power', old: { valueJson: 6.57737 },
    new: { valueJson: 7.1 }, comparison: { delta: '+0.52263' } } }
  assert.equal(titleOf(scalar, names), '国家 · 政治点数  6.58 → 7.1（变化量 +0.52）')
  const hidden = { ...change, payload: { ...change.payload, fieldId: 'engine:focus.tree', old: { valueJson: 'a_tree' }, new: { valueJson: 'b_tree' } } }
  assert.equal(titleOf(hidden, names), '')
})

test('a changed game row keeps its parent and does not repeat a change already shown by the row', async () => {
  const point = { streamId: 'fixture', revision: 2, semanticRevision: 'sem-fixture' }
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), { point,
    status: { coverage: { semanticGroups: { panelTree: true, panelRowComparison: true } } },
    api: { async *pages(path, query) {
      assert.equal(path, '/v2/semantics')
      assert.equal(query.compareFromRevision, 1)
      assert.equal(query.snapshotRevision, 2)
      yield { items: [{ groupId: 'group:root', bindingId: 'binding:tip', parentBindingId: 'binding:row', displayName: '提示',
        fieldIds: ['country.variable.example'], comparison: { status: 'modified', old: '2', new: '3', partial: true,
          changedFields: ['country.variable.example'] } }] }
    } },
  })
  const rule = { tab: 'broadcast', category: 'diff', ids: ['country:ABC'], semanticRevision: point.semanticRevision,
    gameGroup: 'group:root', tier: 'extended', comparison: { fromRevision: 1, toRevision: 2 } }
  const rows = []
  for await (const page of panel.semanticItems(rule, point, signal)) rows.push(...page.entries)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].payload.comparison.parentBindingId, 'binding:row')
  assert.equal(rows[0].payload.comparison.partial, true)
})

test('an archived comparison retains the exact field change under the author row', async () => {
  const point = { streamId: 'fixture', revision: 2, semanticRevision: 'sem-fixture' }
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), { point, names,
    status: { coverage: { semanticGroups: { panelTree: true, panelRowComparison: true } } },
    api: { async *pages(path) {
      const field = 'country.variable.example'
      if (path === '/v2/semantics') yield { items: [{
        bindingId: 'binding:row', groupId: 'group:root', displayName: '经费', fieldIds: [field], tier: 'main',
        comparison: { status: 'unavailable', old: null, new: null },
      }] }
      else {
        assert.equal(path, '/v2/changes')
        yield { items: [{ changeId: 'archived-change', subjectId: 'country:ABC', fieldId: field,
          old: { text: '0.17824', type: 'decimal' }, new: { text: '0.1794', type: 'decimal' }, delta: '+0.00116',
          evidence: { fromRevision: 1, toRevision: 2 } }] }
      }
    } },
  })
  const rule = { tab: 'broadcast', category: 'diff', ids: ['country:ABC'], semanticRevision: point.semanticRevision,
    gameGroup: 'group:root', tier: 'main', comparison: { fromRevision: 1, toRevision: 2 } }
  const rows = []
  for await (const page of panel.semanticItems(rule, point, signal)) rows.push(...page.entries)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].payload.comparison.bindingId, 'binding:row')
  assert.equal(rows[0].payload.comparison.name, '经费')
  assert.equal(rows[0].payload.new.valueText, '0.1794')
})

test('object pagination replaces the page, reuses earlier pages and keeps reading through empty source pages', async () => {
  const requests = []
  const data = new Map([[undefined, { objects: [{ subjectId: 'country:A' }], next: 'empty' }],
    ['empty', { objects: [], next: 'second' }],
    ['second', { objects: [{ subjectId: 'country:B' }, { subjectId: 'country:C' }], next: 'last' }],
    ['last', { objects: [{ subjectId: 'country:D' }] }]])
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    prefs: { objectPageSize: 2 }, scope: 'world', partition: 'country', objectFilter: '', partitions: [],
    directoryExpanded: new Set(), chat: () => ({ enabled: false }), selectAll: () => '',
    semanticCheck: () => '', starHtml: () => '', broadcastControls: () => '',
    async *directoryPages(_directory, _point, _signal, cursor) {
      requests.push(cursor)
      do {
        const page = data.get(cursor)
        yield page
        cursor = page.next
      } while (cursor)
    },
  })
  panel.resetObjects()
  await panel.selectObjects(signal, 0)
  const first = panel.directoryHtml()
  assert.match(first, /country:A/)
  assert.match(first, /country:B/)
  assert.doesNotMatch(first, /country:C/)
  assert.match(first, /下一页/)
  assert.match(first, /全局资料/)
  await panel.selectObjects(signal, 1)
  const second = panel.directoryHtml()
  assert.match(second, /country:C/)
  assert.match(second, /country:D/)
  assert.doesNotMatch(second, /country:A/)
  assert.match(second, /第 2 页/)
  assert.match(second, /data-id="1" disabled>下一页/)
  await panel.selectObjects(signal, 0)
  assert.equal(panel.directoryHtml(), first)
  assert.deepEqual(requests, [undefined, 'last'])
})

test('recent automatic events fill the requested count across quiet ranges and stop at the pull watermark', async () => {
  const requests = []
  const records = [{ recordId: 'early', seq: 98, payload: {} }, { recordId: 'middle', seq: 445, payload: {} },
    { recordId: 'same', seq: 582, payload: {} }, { recordId: 'last', seq: 590, payload: { sameAs: ['same'] } },
    { recordId: 'future', seq: 612, payload: {} }]
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    api: { async *pages(_path, query) {
      requests.push([query.after, query.throughSeq])
      yield { items: records.filter((row) => row.seq > query.after && row.seq <= query.throughSeq) }
    } },
  })
  const recent = await panel.recentEvents({ ids: ['country:A'] }, { streamId: 'game', through: 600 }, 2, signal)
  assert.deepEqual(recent.map((row) => row.recordId), ['middle', 'last'])
  assert.deepEqual(requests, [[450, 600], [150, 450]])
})

test('the first broadcast view uses the bridge comparison for the pinned snapshot', async () => {
  const point = { streamId: 'same', revision: 3, through: 20 }
  const seen = []
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), { point,
    api: { async *pages(path, query) {
      seen.push([path, query.kind, query.throughSeq])
      yield { items: [{ payload: { changes: { fromRevision: 3, toRevision: 4 } } }, {
        gameTime: '1936-01-05T05:00', payload: { changes: { fromRevision: 2, toRevision: 3 },
          saveEvents: { fromGameTime: '1936-01-04T05:00' } },
      }] }
    } },
  })
  await panel.existingComparison(point, signal)
  assert.deepEqual(seen, [['/v2/broadcast', 'save_pair', 20]])
  assert.deepEqual(panel.lastComparison, { fromRevision: 2, toRevision: 3, fromTime: '1936-01-04T05:00',
    toTime: '1936-01-05T05:00', origin: 'existing_pair' })
})

test('the broadcast window list respects the configured recent count and keeps its newest window selected', async () => {
  const items = [1, 2, 3, 4].map(i => ({ windowId: String(i), startGameTime: `1936-01-0${i}T00:00` }))
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    point: { gameTime: '1936-01-05T00:00' }, prefs: { windowInterval: 'day', windowCount: 3 },
    readWindows: async (_point, _end, count) => {
      assert.equal(count, 3)
      return { items, anchor: items[0].startGameTime }
    },
  })
  await panel.selectWindows(signal)
  assert.deepEqual(panel.windows.map(item => item.windowId), ['2', '3', '4'])
  assert.equal(panel.selectedWindow.windowId, '4')
})

test('the chat checkbox pauses the current automatic items and rechecking resets both tabs while keeping sending enabled', async () => {
  let chat = { binding: 'game', enabled: true, useAuto: true, exclude: [], groups: [], excludeGroups: [], picks: [{ id: 'manual' }], decisions: [] }
  const rules = [{ tab: 'broadcast', category: 'log', ids: [], recordId: 'recent', sequence: 10 },
    { tab: 'broadcast', category: 'log', ids: ['country:A'] }]
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    point: { through: 12 }, prefs: { auto: {} }, chat: () => chat,
    saveChat(patch) { chat = { ...chat, ...patch } },
    autoRules: () => rules, refreshAuto() {}, render() {},
  })
  await panel.change({ dataset: { hvSetting: 'use-auto' }, checked: false })
  assert.equal(chat.useAuto, false)
  assert.deepEqual(chat.pausedAuto, [rules[0], { ...rules[1], throughSeq: 12 }])
  assert.deepEqual(chat.picks, [{ id: 'manual' }])
  await panel.change({ dataset: { hvSetting: 'use-auto' }, checked: true })
  assert.equal(chat.useAuto, true)
  assert.equal(chat.enabled, true)
  assert.deepEqual([chat.pausedAuto, chat.picks, chat.exclude, chat.groups, chat.excludeGroups, chat.decisions], [[], [], [], [], [], []])
})

test('AI preview rolls the default event selection forward while preserving manual additions and exclusions', async () => {
  const point = { streamId: 'fixture', semanticRevision: 'sem-fixture', through: 3, origin: 'save', revision: 1 }
  const events = ['第一条事件', '第二条事件', '第三条事件', '第四条事件'].map((title, i) => ({
    recordId: 'event-' + (i + 1), seq: i + 1, category: 'log', kind: 'mod_event', title,
    payload: { definitionStatus: 'missing' }, source: 'game_log',
  }))
  const base = { tab: 'broadcast', category: 'log', semanticRevision: point.semanticRevision, ids: [] }
  const chat = { binding: 'fixture', useAuto: true, enabled: true, picks: [], exclude: [], groups: [], excludeGroups: [], decisions: [] }
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    point, online: true, generating: null, prefs: { auto: { scope: 'world', log: true, logCount: 2 }, windowInterval: 'pull', windowStep: 1 },
    names, connection: new AbortController(), chat: () => chat, watches: () => [], render() {}, updatePrompt() {},
    api: {
      base: 'tavern-hoi4:test', limitTransfer() {},
      async *pages(_path, query) { yield { items: events.filter((row) => row.seq > query.after && row.seq <= query.throughSeq) } },
      async record(id) { return events.find((row) => row.recordId === id) },
    },
  })
  await panel.prepare(true)
  assert.equal(panel.prepared.count, 2)
  assert.match(panel.previewText(), /第二条事件/)
  assert.match(panel.previewText(), /第三条事件/)
  assert.doesNotMatch(panel.previewText(), /第一条事件|第四条事件/)
  chat.decisions = [{ rule: { ...base, recordId: 'event-1' }, checked: true },
    { rule: { ...base, recordId: 'event-3' }, checked: false }]
  panel.point = { ...point, through: 4 }
  await panel.prepare(true)
  assert.equal(panel.prepared.count, 2)
  assert.match(panel.previewText(), /第一条事件/)
  assert.match(panel.previewText(), /第四条事件/)
  assert.doesNotMatch(panel.previewText(), /第二条事件|第三条事件/)
  assert.equal(panel.contextText(), panel.previewText())
})

test('automatic changes use the requested recent pull or game windows independently of the open window', async () => {
  const past = [{ fromRevision: 1, toRevision: 2 }, { fromRevision: 2, toRevision: 3 }, { fromRevision: 3, toRevision: 4 }]
  const point = { streamId: 'fixture', semanticRevision: 'sem-fixture', revision: 4, gameTime: '1962-04-21T05:00' }
  const prefs = { auto: { scope: 'world', diff: true, changeCount: 2 }, windowInterval: 'pull', windowStep: 1,
    lastPoint: { comparisons: past } }
  const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
    point, prefs, connection: new AbortController(), watches: () => [],
    api: { base: 'tavern-hoi4:test', limitTransfer() {} }, chat: () => ({ useAuto: true }),
    selectedWindow: { changeRequest: past[0] },
    async readWindows(_point, end, count) {
      assert.equal(end, point.gameTime)
      assert.equal(count, 2)
      return { items: [{ changeRequest: past[1] }, { changeRequest: { fromRevision: 3, toRevision: 3 } },
        { changeRequest: past[2], fromSampleTime: '1962-04-20T05:00', toSampleTime: point.gameTime }] }
    },
  })
  assert.deepEqual((await panel.loadAuto()).map((rule) => rule.comparison), past.slice(1))
  prefs.windowInterval = 'day'
  const gameWindows = await panel.loadAuto()
  assert.equal(gameWindows.length, 1)
  assert.equal(gameWindows[0].comparison.toRevision, 4)
  assert.equal(gameWindows[0].comparison.fromTime, '1962-04-20T05:00')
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
  assert.ok(!parts.some((part) => /未记录|未取得|暂无/.test(part.text)))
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
  assert.match(text, /第一段。\n\n…继任/)
  assert.match(text, /政治点数 \+30/)
  assert.match(text, /稳定度 −10 个百分点/)
  assert.doesNotMatch(text, /无法解释|未记录|待解析/)
  assert.doesNotMatch(text, /add_|example\.5|country_event|Get_|§|\+99/)
  const reading = { subjectId: 'country:XYZ', fieldId: 'mod.test', keyRaw: 'test_variable',
    presentation: { group: '面板', name: '有效读数', unit: 'billion' },
    value: { type: 'fixed_8', text: '0.97846', raw: '97846', status: 'present' }, source: 'save:abcdef', observedAt: '2026-11-30' }
  assert.match(readingLines(reading, names).join('\n'), /有效读数 · 0\.97846 十亿/)
  assert.doesNotMatch(readingLines(reading, names).join('\n'), /XYZ|test_variable|abcdef|原始值/)
})

test('广播保留作者给出的正文和选项，即使其中一个称谓还未解出', async () => {
  const { titleOf } = await import('../src/hoi4-v2-display.ts')
  const event = { category: 'log', kind: 'game_event', title: 'example.1', payload: { definition: { payload: {
    title: [{ status: 'resolved', display: '铁路通车' }],
    desc: [{ status: 'dynamic_unresolved', display: '铁路已在[ROOT.GetName]恢复通车。' }],
    options: [{ name: [{ status: 'dynamic_unresolved', display: '向[ROOT.GetLeader]报告' }] },
      { name: [{ status: 'missing_loc', display: 'example.1.b' }] }],
  } } } }
  assert.equal(titleOf(event, names), '铁路通车')
  assert.equal(titleOf({ ...event, title: '铁路全线通车' }, names), '铁路全线通车')
  const text = recordParts(event, names).map(part => part.text).join('\n')
  assert.match(text, /铁路已在…恢复通车。/)
  assert.match(text, /向…报告/)
  assert.doesNotMatch(text, /ROOT|example\.1|暂无可读正文/)
})

test('panel display uses the bridge title and filled row with an explicit marker for missing values', async () => {
  const { panelTitle, bindingTitle, panelText } = await import('../src/hoi4-v2-display.ts')
  assert.equal(panelTitle({ displayName: 'equipment grid container', elementName: 'equipment_grid_container', elementType: 'containerWindowType' }), 'equipment grid container')
  assert.equal(panelTitle({ displayName: '拖拽改变优先级。', elementName: 'priority_container' }), '拖拽改变优先级。')
  assert.equal(panelTitle({ displayName: 'Infrastructure', elementName: 'industry_view', elementType: 'windowType' }), 'Infrastructure')
  const binding = { bindingStatus: 'resolved', displayName: '建筑占比', filled: { text: '建筑占比：27% [NextValue]',
    unresolved: [{ raw: '[NextValue]', reason: 'author_observation_pending' }] } }
  assert.equal(bindingTitle(binding), '建筑占比')
  assert.equal(panelText(binding), '建筑占比：27% …')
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

test('field kinds from the catalogue name and select every field of that kind', async () => {
  const { fieldKind, fieldMatches } = await import('../src/hoi4-v2.ts')
  const { covers } = await import('../src/hoi4-selection.ts')
  assert.equal(fieldKind('country.flag@GER.x'), 'country.flag@*.x')
  assert.equal(fieldKind('state.variable.a@1.b@FRA'), 'state.variable.a@*.b@*')
  assert.equal(fieldKind('state.owner'), 'state.owner')
  assert.equal(fieldMatches('country.flag@*.x', 'country.flag@GER.x'), true)
  assert.equal(fieldMatches('country.flag@*.x', 'country.flag@GER.y'), false)
  assert.equal(fieldMatches('country.flag@GER.x', 'country.flag@FRA.x'), false)
  const kinds = { fields: new Map([['country.flag@*.x', { fieldId: 'country.flag@*.x', originalKey: 'flag@*', displayName: '国家标记', group: 'country' }]]), subjects: new Map() }
  assert.equal(labelField('country.flag@GER.x', kinds, '').name, '国家标记')
  const rule = { tab: 'data', ids: [], field: 'country.flag@*.x' }
  assert.equal(covers(rule, { ...rule, field: 'country.flag@GER.x' }), true)
  assert.equal(covers(rule, { ...rule, field: 'country.other' }), false)
  assert.equal(covers({ ...rule, field: 'country.flag@GER.x' }, rule), false)
})
