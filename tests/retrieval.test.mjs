// 0.16.0 retrieval: presets, binding, time rules, and the Wikidata adapter fed with real
// responses recorded from wikidata.org / WDQS / the reconciliation service (tests/fixtures/retrieval).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, existsSync } from 'node:fs'
import { register } from 'node:module'

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(s, c, next) { try { return await next(s, c) } catch (error) {' +
        ' if (s.startsWith(".") && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c); throw error } }',
    ),
)
globalThis.window ??= globalThis

const presets = await import('../src/retrieval-presets.ts')
const run = await import('../src/retrieval-run.ts')
const wd = await import('../src/retrieval-wikidata.ts')
const identify = await import('../src/retrieval-identify.ts')
const { wikidataTileQuery, lookupRecordTime } = await import('../src/overlay-sources.ts')
const { detectFields } = await import('../src/overlay-detect.ts')

const FIXTURES = new URL('./fixtures/retrieval/', import.meta.url)
const fixture = (name) => JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8'))
const hasFixture = (name) => existsSync(new URL(name, FIXTURES))
const builtin = (id) => presets.BUILTIN_PRESETS.find((preset) => preset.id === id)

/** Serve recorded responses by URL; anything else fails the test. */
function serve(routes) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const text = String(url)
    calls.push({ url: text, init })
    for (const [match, body, status = 200, headers = {}] of routes) {
      if (match(text, init)) return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
    }
    throw new Error(`unexpected request ${text}`)
  }
  return calls
}

test('built-in presets: core presets and tourism, every query variable has a BIND line and a value source', () => {
  assert.deepEqual(presets.BUILTIN_PRESETS.map((preset) => preset.kind), ['entity', 'sparql', 'entity', 'sparql', 'links'])
  assert.ok(presets.BUILTIN_PRESETS.every((preset) => preset.builtin))
  for (const preset of presets.BUILTIN_PRESETS.filter((item) => item.kind === 'sparql')) {
    // Every variable with a value source has a BIND line to rewrite (other BINDs are query logic).
    const bound = presets.boundVariables(preset.query)
    assert.ok(Object.keys(preset.vars).every((name) => bound.includes(name)), `${preset.name}: ${Object.keys(preset.vars)} in ${bound}`)
    assert.ok(presets.readTemplate(preset.query), `${preset.name} has a #TEMPLATE line`)
  }
  assert.equal(presets.presetSentence(builtin('builtin-history')), '?item 在 ?from 至 ?to 年间的沿革、归属和事件')
  assert.equal(presets.presetSentence(builtin('builtin-history'), ['en']), 'History of ?item between ?from and ?to: founding, belonging and events')
  // The interface is Chinese whatever the reader's wiki languages are.
  assert.deepEqual(run.sentenceParts(builtin('builtin-history'), { '?item': '钟楼', '?from': '618', '?to': '907' }).map((part) => part.text).join(''), '钟楼 在 618 至 907 年间的沿革、归属和事件')
})

test('binding swaps only the BIND expressions (every occurrence) and fills the label languages', () => {
  const history = builtin('builtin-history')
  const query = run.presetQuery(history, { '?item': 'wd:Q5826', '?from': '618', '?to': '907' }, ['zh', 'en'])
  // Every BIND for a configured variable is rewritten.
  const count = (text, pattern) => (text.match(pattern) ?? []).length
  const itemLines = count(history.query, /AS \?item\)/g)
  assert.ok(itemLines >= 1)
  assert.equal(count(query, /BIND\(wd:Q5826 AS \?item\)/g), itemLines)
  assert.ok(!query.includes('wd:Q1151087'))
  assert.equal(count(query, /BIND\(618 AS \?from\)/g), count(history.query, /AS \?from\)/g))
  assert.equal(count(query, /BIND\(907 AS \?to\)/g), count(history.query, /AS \?to\)/g))
  assert.ok(query.includes('wikibase:language "zh,en,mul"'), 'reader languages first, no duplicates')
  assert.ok(!query.includes('[AUTO_LANGUAGE]'))
  // A point literal (with parentheses inside quotes) binds as well.
  const box = presets.bindQuery(builtin('builtin-same-type').query, { '?sw': presets.sparqlPoint(1, 2) })
  assert.ok(box.includes('BIND("Point(1.000000 2.000000)"^^geo:wktLiteral AS ?sw)'))
  assert.throws(() => presets.sparqlItem('Q1; DROP'), /不是 Wikidata 编号/)
  assert.equal(presets.sparqlString('a"b\\c'), '"a\\"b\\\\c"')
})

test('preset files: round trip, zip of many, clear errors, imported ids never replace others', async () => {
  const history = builtin('builtin-history')
  const again = presets.parsePreset(JSON.parse(presets.presetFileText(history)))
  const { builtin: _builtin, ...plain } = history
  assert.deepEqual(again, plain, 'an exported built-in comes back as a plain preset')
  assert.throws(() => presets.parsePreset({ name: 'x' }), /不是检索预设文件/)
  assert.throws(() => presets.parsePreset({ tavernMapLookupPreset: 9, name: 'x', kind: 'sparql' }), /版本比插件新/)
  assert.throws(() => presets.parsePreset({ tavernMapLookupPreset: 1, name: 'x', kind: 'entity', properties: [] }), /没有列出属性/)
  const zip = await presets.presetsZip(presets.BUILTIN_PRESETS)
  const read = await presets.readPresetFiles(zip, 'all.zip')
  assert.equal(read.presets.length, presets.BUILTIN_PRESETS.length)
  assert.deepEqual(read.errors, [])
  const imported = presets.importedPreset(read.presets[1], presets.BUILTIN_PRESETS)
  assert.notEqual(imported.id, history.id, 'a clashing id gets a new one')
  assert.equal(imported.builtin, undefined)
  const merged = presets.mergePresets([{ ...history, name: '改过的历史' }, { ...imported }])
  assert.equal(merged.find((preset) => preset.id === history.id).name, '改过的历史')
  assert.equal(merged.find((preset) => preset.id === history.id).builtin, true, 'an edited built-in stays a built-in')
  assert.equal(merged.length, presets.BUILTIN_PRESETS.length + 1)
})

test('editing the sentence rewrites the #TEMPLATE line and keeps its variables', () => {
  const query = builtin('builtin-history').query
  const next = presets.writeTemplate(query, '?item 的历史（?from–?to）')
  const template = presets.readTemplate(next, ['zh'])
  assert.equal(template.text, '?item 的历史（?from–?to）')
  assert.deepEqual(template.variables, ['?item'])
  assert.equal(presets.readTemplate(next, ['en']).text, 'History of ?item between ?from and ?to: founding, belonging and events')
})

test('time: follow the time bar, else the preset fallback; fixed; the tab can switch to none / custom', () => {
  const history = builtin('builtin-history')
  const window = { start: 725, end: 734 }
  assert.deepEqual(run.lookupTime(history, { timeline: window }), window)
  assert.equal(run.lookupTime(history, {}), null, 'no time bar and fallback "不限"')
  assert.deepEqual(run.lookupTime({ ...history, time: { follow: 'timeline', fallback: { start: 618, end: 908 } } }, {}), { start: 618, end: 908 })
  assert.deepEqual(run.lookupTime({ ...history, time: { follow: 'fixed', fixed: { start: 1900, end: 1950 } } }, { timeline: window }), window)
  assert.equal(run.lookupTime(history, { timeline: window, time: { mode: 'none' } }), null)
  assert.deepEqual(run.lookupTime(history, { timeline: window, time: { mode: 'custom', span: { start: 1, end: 2 } } }), { start: 1, end: 2 })
  const values = run.variableValues(history, undefined, 'Q5826', { langs: ['zh'], radiusM: 250 }, window)
  assert.deepEqual(values, { '?item': 'wd:Q5826', '?from': '725', '?to': '733' })
  assert.deepEqual(run.variableValues(history, undefined, 'Q5826', { langs: ['zh'], radiusM: 250 }, null)['?from'], '-10000')
  assert.equal(run.yearText({ start: 725, end: 734 }), '725–733')
  assert.equal(run.yearText({ start: -220, end: -219 }), '前221 年')
  assert.throws(() => run.variableValues(history, undefined, undefined, { langs: ['zh'], radiusM: 250 }, null), /先认出/)
})

test('cell text: dates shortened, unknown values named, numbers left alone outside date columns', () => {
  assert.equal(run.cellText('1384-01-01T00:00:00Z'), '1384')
  assert.equal(run.cellText('1996-11-20T00:00:00Z'), '1996-11-20')
  assert.equal(run.cellText('-0220-01-01T00:00:00Z'), '前221')
  assert.equal(run.cellText('1996-11-20', true), '1996-11-20')
  assert.equal(run.cellText('-221', true), '前222', 'astronomical: -221 is 222 BCE')
  // Entity-API dates use traditional numbering (-44 = 44 BCE) and are converted first.
  assert.equal(wd.astronomicalDay('-44-03-15'), '-43-03-15')
  assert.equal(run.cellText(wd.astronomicalDay('-44-03-15'), true), '前44-03-15')
  assert.equal(run.rowProps({ value: '-43', valueLabel: '-43', valueType: 'time' }).valueLabel, '前44')
  assert.equal(run.rowProps({ value: '-43', valueLabel: '-43' }).valueLabel, '-43', 'not a date unless typed')
  assert.equal(run.cellText('36'), '36')
  assert.equal(run.cellText('http://www.wikidata.org/.well-known/genid/abc'), '（未知）')
  const [row] = run.withWhen([{ start: '1996-11-20', valueLabel: 'x' }])
  assert.equal(row.when, '1996-11-20–')
})

test('entity preset (通用地图数据): listed properties with labels and time qualifiers, from the entity API', async () => {
  const calls = serve([
    [(url) => url.includes('props=labels%7Cdescriptions%7Cclaims%7Csitelinks'), fixture('entity-Q1151087.json')],
    [(url) => url.includes('props=labels') && url.includes('ids='), fixture('labels-Q1151087.json')],
    [(url) => url.includes('wikipedia.org'), { query: { pages: { 1: { pageid: 1, title: '西安钟楼', extract: '西安钟楼位于……' } } } }],
  ])
  const general = builtin('builtin-general')
  const target = { key: 'real:1', source: 'real', layer: '现实地图', label: '钟楼', lat: 34.2611, lng: 108.9423, props: {} }
  const result = await run.runPreset(general, target, 'Q1151087', { langs: ['zh', 'en'], radiusM: 250 }, wd.wikidata)
  assert.equal(result.entity.label, '西安钟楼')
  assert.deepEqual(result.entity.wiki, { lang: 'zh', title: '西安钟楼' })
  assert.equal(result.summary, '西安钟楼位于……')
  const heritage = result.rows.find((row) => row.prop === 'P1435')
  assert.equal(heritage.valueLabel, '全国重点文物保护单位')
  assert.equal(heritage.start, '1996-11-20')
  assert.equal(heritage.when, '1996-11-20–')
  const height = result.rows.find((row) => row.prop === 'P2048')
  assert.equal(height.value, '36')
  // Rows keep the preset's property order; properties the entry lacks are simply absent.
  const order = result.rows.map((row) => general.properties.indexOf(row.prop))
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  assert.ok(calls.every((call) => !call.url.includes('query.wikidata.org')), 'no query-service request')
  assert.ok(calls.filter((call) => call.url.includes('wikidata.org')).every((call) => call.init.headers?.['Api-User-Agent']?.startsWith('TavernMap/')))
  const lines = run.resultLines(general, result)
  assert.ok(lines[0].startsWith('西安钟楼'), lines[0])
  assert.ok(lines.some((line) => line.startsWith('文化遗产保护状况：全国重点文物保护单位（1996-11-20–）')), lines.join('\n'))
  const pick = run.lookupPick(general, result)
  assert.deepEqual(run.lookupLines([pick])[0], '[Lookup · 通用地图数据 · 西安钟楼]')
})

test('linking: data id first, then a reconciliation match accepted only when name and place agree', async () => {
  const responses = fixture('reconcile-zhonglou.json')
  assert.equal(wd.acceptCandidate(responses.q0.result)?.id, 'Q1151087', '西安钟楼 + coordinates')
  assert.equal(wd.acceptCandidate(responses.q1.result), undefined, '“钟楼” alone is too generic')
  serve([])
  const own = await wd.wikidata.link({ key: 'k', source: 'real', layer: '', label: 'x', lat: 0, lng: 0, props: {}, wikidata: 'Q42' }, ['zh'])
  assert.deepEqual(own, { id: 'Q42', via: '数据自带编号' })
  serve([[(url) => url.includes('wikidata-reconciliation'), { q0: responses.q0 }]])
  const byName = await wd.wikidata.link({ key: 'k2', source: 'base', layer: '', label: '西安钟楼', lat: 34.2611, lng: 108.9423, props: {} }, ['zh'])
  assert.deepEqual(byName, { id: 'Q1151087', via: '名字 + 位置对照' })
})

test('identify: OSM tags, an overlay id column and Wikipedia links become entry links', () => {
  const place = identify.placeTarget({ id: 'n1', name: 'Bell Tower', nameZh: '钟楼', lat: 34.26, lng: 108.94, tags: { wikidata: 'Q1151087', wikipedia: 'zh:西安钟楼' } })
  assert.equal(place.label, '钟楼')
  assert.equal(place.wikidata, 'Q1151087')
  assert.deepEqual(wd.wikipediaPageOf(place.wikipedia), { lang: 'zh', title: '西安钟楼' })
  assert.deepEqual(wd.wikipediaPageOf('https://en.wikipedia.org/wiki/Bell_Tower_of_Xi%27an'), { lang: 'en', title: "Bell Tower of Xi'an" })
  const spec = { id: 'L', name: '寺庙', fields: { name: '名称', wikidata: '条目' }, columns: [], display: {}, source: { kind: 'file' } }
  const record = { key: 'r1', row: 1, props: { 名称: '大雁塔', 条目: 'http://www.wikidata.org/entity/Q379418' }, geometry: { type: 'Point', coordinates: [108.96, 34.22] } }
  const target = identify.recordTarget(spec, record, { lat: 0, lng: 0 })
  assert.deepEqual([target.label, target.wikidata, target.lat, target.lng], ['大雁塔', 'Q379418', 34.22, 108.96])
  assert.equal(identify.uniqueTargets([place, { ...place, key: 'other' }, target]).length, 2)
  const { fields } = detectFields(['name', 'wikidata'], [{ name: 'a', wikidata: 'Q1' }, { name: 'b', wikidata: 'Q2' }])
  assert.equal(fields.wikidata, 'wikidata')
})

test('a kept lookup layer rebinds the view and time for each tile', () => {
  const source = { kind: 'wikidata-query', query: presets.bindQuery(builtin('builtin-same-type').query, { '?item': 'wd:Q5826' }), vars: { '?sw': 'view.sw', '?ne': 'view.ne' }, point: 'coord', preset: '视野内同类' }
  const query = wikidataTileQuery(source, { bbox: [100, 30, 110, 40], limit: 10 })
  assert.ok(query.includes('BIND("Point(100.000000 30.000000)"^^geo:wktLiteral AS ?sw)'))
  assert.ok(query.includes('BIND("Point(110.000000 40.000000)"^^geo:wktLiteral AS ?ne)'))
  assert.ok(query.includes('BIND(wd:Q5826 AS ?item)'))
  // A start without an end means "still so" on Wikidata: the span stays open.
  const fields = { time: 'start', timeEnd: 'end' }
  const time = { mode: 'range' }
  assert.equal(lookupRecordTime({ fields, time }, { start: '2010-10-01T00:00:00Z' }).end, Infinity)
  const closed = lookupRecordTime({ fields, time }, { start: '0618-01-01T00:00:00Z', end: '0907-01-01T00:00:00Z' })
  assert.ok(closed.end > 907 && closed.end < 909)
})

test('links preset fills name / id / coordinates and drops links whose value is missing', () => {
  const links = builtin('builtin-links').links
  const target = { key: 'k', source: 'base', layer: '', label: '西安 钟楼', lat: 34.26101, lng: 108.94237, props: {} }
  const withId = run.linkUrls(links, target, 'Q1151087')
  assert.equal(withId.length, 4)
  assert.equal(withId[0].url, 'https://zh.wikipedia.org/w/index.php?search=%E8%A5%BF%E5%AE%89%20%E9%92%9F%E6%A5%BC')
  assert.equal(run.linkUrls(links, target, undefined).length, 3, 'no Wikidata link without an id')
})

if (hasFixture('sparql-history-Q1151087.json')) {
  test('SPARQL rows (real WDQS answers) flatten into columns and AI lines', () => {
    const table = wd.tableOf(fixture('sparql-history-Q1151087.json'))
    assert.deepEqual(table.columns, ['kind', 'value', 'valueLabel', 'start', 'end'])
    const rows = run.withWhen(table.rows)
    assert.ok(rows.length > 0)
    assert.ok(rows.every((row) => row.kind), 'every row says what it is')
    const lines = run.resultLines(builtin('builtin-history'), { rows, columns: table.columns, target: { label: 'x' } })
    assert.equal(lines.length, new Set(lines).size)
    assert.ok(lines.every((line) => !line.includes('{') && !line.includes('（）')), lines.join('\n'))
  })
}

if (hasFixture('sparql-same-type-Q1151087.json')) {
  test('same-type rows carry a WKT point, so the result can become a layer', () => {
    const table = wd.tableOf(fixture('sparql-same-type-Q1151087.json'))
    assert.equal(run.pointColumn(table), 'coord')
    assert.ok(table.rows.every((row) => /^Q\d+$/.test(row.place)))
    assert.equal(run.rowTitle(table.rows[0], table.columns), table.rows[0].placeLabel)
  })
}

// Last: it pauses the module's query queue.
test('a 429 pauses all queries until the time the server asks for', async () => {
  serve([[(url) => url.includes('query.wikidata.org'), { error: 'slow down' }, 429, { 'Retry-After': '1000' }]])
  await assert.rejects(wd.wikidata.query('SELECT * WHERE { ?a ?b ?c } LIMIT 1 # 429 test'), (error) => error instanceof wd.RateLimitError && /分钟后可以再查/.test(error.message))
  assert.ok(wd.queryPause() > 990000)
  const calls = serve([])
  await assert.rejects(wd.wikidata.query('SELECT * WHERE { ?a ?b ?c } LIMIT 2 # 429 test'), wd.RateLimitError)
  assert.equal(calls.length, 0, 'no request is sent while paused')
})

test('range presets filter dates and group each item by all of its matching types', async () => {
  const { areaEntryTime, areaTags, matchAreaEntry, resultTags } = await import('../src/retrieval-area.ts')
  const history = builtin('builtin-history')
  const hall = { id: 'Q1', label: '大殿', lat: 0, lng: 0, dist: 60, claims: { P31: ['Q2', 'Q3', 'Q2'], P571: ['1420'], P576: ['1900'] } }
  const event = { ...hall, claims: { P585: ['2013-01-20'] } }
  assert.deepEqual(areaTags(hall), ['Q2', 'Q3'])
  assert.deepEqual(areaTags(hall, history.listTags), ['Q2', 'Q3'])
  assert.deepEqual(areaEntryTime(hall), { start: 1420, end: 1901 })
  assert.ok(matchAreaEntry(hall, history, { start: 1450, end: 1451 }))
  assert.ok(!matchAreaEntry(hall, history, { start: 1901, end: 1902 }))
  assert.ok(!matchAreaEntry(event, history, { start: 1500, end: 1501 }))
  assert.ok(matchAreaEntry(event, history, { start: 2013, end: 2014 }))
  assert.ok(!matchAreaEntry({ ...hall, claims: { P31: ['Q2'] } }, history, null))
  const undated = { ...hall, claims: { P793: ['Q33'] } }
  assert.ok(matchAreaEntry(undated, history, null))
  assert.ok(!matchAreaEntry(undated, history, { start: 1500, end: 1501 }))
  assert.deepEqual(resultTags({ kind: '文物等级' }, history), ['文物等级'])
  assert.deepEqual(resultTags({ prop: 'P625' }, builtin('builtin-general')), ['位置'])
})

test('the shared time selection takes precedence over a preset’s fallback', () => {
  const history = builtin('builtin-history')
  const timeLayers = [{ id: 'tang', name: '唐长安城', span: { start: 618, end: 908 } }]
  const time = { mode: 'layer', id: 'tang' }
  assert.deepEqual(run.lookupTime(history, { time, timeLayers }), timeLayers[0].span)
  assert.equal(run.lookupTime(history, { time, timeLayers: [] }), null)
  const fixed = { ...history, time: { follow: 'fixed', fixed: { start: 1500, end: 1501 } } }
  assert.deepEqual(run.lookupTime(fixed, { time, timeLayers }), timeLayers[0].span)
  assert.equal(run.lookupTime(fixed, { time: { mode: 'none' } }), null)
  assert.deepEqual(run.lookupTime(fixed, {}), fixed.time.fixed)
  assert.deepEqual(run.lookupTime(fixed, { time: { ...time, span: timeLayers[0].span } }), timeLayers[0].span)
})

test('area lookup uses GeoData and the entity API without the SPARQL queue', async () => {
  const data = fixture('entity-Q1151087.json')
  const where = { kind: 'circle', lat: 34.2611, lng: 108.9423, radiusM: 300 }
  const calls = serve([
    [(url) => url.includes('list=geosearch'), { query: { geosearch: [{ title: 'Q1151087', lat: 34.261, lon: 108.942, dist: 33 }] } }],
    [(url) => url.includes('action=wbgetentities'), data],
  ])
  const result = await wd.wikidata.area(where, ['zh'], true)
  assert.equal(result.entries[0].label, '西安钟楼')
  assert.equal(result.entries[0].dist, 33)
  assert.ok(result.entries[0].claims.P31.length)
  assert.ok(calls.every((call) => !call.url.includes('query.wikidata.org')))
  assert.equal(new URL(calls[0].url).searchParams.get('gsradius'), '300')
})


test('historical facts respect day precision and separate a dated event from its surroundings', () => {
  const june = 1863 + 181 / 365
  const second = { start: june + 1 / 365, end: june + 2 / 365 }
  const third = { start: june + 2 / 365, end: june + 3 / 365 }
  const modern = { kind: '政权与归属', valueLabel: '现代归属' }
  const day = { kind: '事件', fact: '火灾', point: '1863-07-02T00:00:00Z', pointPrecision: '11' }
  const partial = { kind: '事件', fact: '建成', point: '1863-07-01T00:00:00Z', pointPrecision: '10' }
  const onlyYear = { kind: '事件', fact: '建立', point: '1863-01-01T00:00:00Z', pointPrecision: '9' }
  assert.deepEqual(run.filterLookupRows([day, partial, modern, onlyYear], second, true), [day, partial, onlyYear])
  assert.deepEqual(run.filterLookupRows([day, partial, modern, onlyYear], third, true), [partial, onlyYear])
  assert.match(run.lookupRowLabel(run.withWhen([partial])[0]), /仅知年月/)
  assert.notEqual(run.yearText(second), run.yearText(third))
})

test('an individual fact retains its link without putting source metadata into AI text', () => {
  const content = { propLabel: '位于', value: 'Q61', valueLabel: 'Washington, D.C.', sourceUrl: 'https://example.org/source' }
  assert.equal(run.lookupRowLink(content).url, 'https://www.wikidata.org/wiki/Q61')
  assert.equal(run.lookupRowLink(content).source, 'https://example.org/source')
  assert.equal(run.lookupRowLink({ value: 'javascript:alert(1)' }), undefined)
  assert.equal(run.lookupRowLink({ value: '1420', sourceUrl: 'https://example.org/attribution' }), undefined)
  assert.deepEqual(run.lookupRowLink({ valueLabel: 'Event', url: 'https://example.org/event' }), {
    url: 'https://example.org/event', wiki: undefined, source: undefined,
  })
  assert.equal(run.cleanLookupText('奉天殿火毁\n来源：史料 https://example.org/source'), '奉天殿火毁')
})
