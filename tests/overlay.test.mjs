import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { register } from 'node:module'
import { featureFilter } from '@maplibre/maplibre-gl-style-spec'

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(s, c, next) { try { return await next(s, c) } catch (error) {' +
        ' if (s.startsWith(".") && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c); throw error } }',
    ),
)
globalThis.window ??= globalThis

const time = await import('../src/overlay-time.ts')
const { detectFields, pointOf, isEmptyValue } = await import('../src/overlay-detect.ts')
const { parseCsvText, parseGeoJsonText, tableRecords } = await import('../src/overlay-read.ts')
const { OverlayTileLoader, tilesForView } = await import('../src/overlay-loader.ts')
const sources = await import('../src/overlay-sources.ts')
const { ohmTileFilter, ohmTileRecord } = await import('../src/overlay-ohm-tiles.ts')
const query = await import('../src/overlay-query.ts')
const store = await import('../src/overlay-store.ts')
const { DEFAULT_OVERLAY_DISPLAY, overlayNoteKey } = await import('../src/overlay-types.ts')

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`)

function spec(patch = {}) {
  return {
    id: 'layer1',
    name: 'Test layer',
    source: { kind: 'file', fileName: 'test.csv', type: 'csv', bytes: 1 },
    columns: [],
    fields: {},
    display: { ...DEFAULT_OVERLAY_DISPLAY },
    visible: true,
    ai: true,
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  }
}

// ── time ──────────────────────────────────────────────────────────────────────

test('decimal years follow the proleptic Gregorian calendar with astronomical years', () => {
  assert.equal(time.decimalYear(2024), 2024)
  near(time.decimalYear(2024, 7, 1), 2024 + 182 / 366)
  near(time.decimalYear(2023, 3, 1), 2023 + 59 / 365)
  assert.equal(time.isLeapYear(2000), true)
  assert.equal(time.isLeapYear(1900), false)
  assert.equal(time.isLeapYear(0), true, 'year 0 (1 BCE) is a leap year')
  assert.equal(time.isLeapYear(-4), true)
  assert.deepEqual(time.dateOfDecimal(time.decimalYear(-43, 3, 15)), { year: -43, month: 3, day: 15 })
  assert.deepEqual(time.dateOfDecimal(time.decimalYear(2024, 12, 31)), { year: 2024, month: 12, day: 31 })
  assert.equal(time.yearLabel(-43), '公元前 44 年')
  assert.equal(time.cursorLabel({ year: 0 }), '1 BCE')
})

test('time cells: dates, date-times, months, years, negative years; ids are not years', () => {
  const day = time.parseTimeValue('2022-01-01T00:00:00.000')
  near(day.start, 2022)
  near(day.end, time.decimalYear(2022, 1, 2))
  const month = time.parseTimeValue('2026-03')
  near(month.start, time.decimalYear(2026, 3))
  near(month.end, time.decimalYear(2026, 4))
  assert.deepEqual(time.parseTimeValue('1853'), { start: 1853, end: 1854 })
  assert.deepEqual(time.parseTimeValue('-0206'), { start: -206, end: -205 })
  assert.ok(time.parseTimeValue('2024/12/31'))
  assert.equal(time.parseTimeValue('2023-02-29'), null)
  assert.equal(time.parseTimeValue('262341120'), null)
  assert.equal(time.parseTimeValue('01:12:00'), null)
  assert.equal(time.parseTimeValue('(null)'), null)
  const both = time.recordTime('1840', '1860-06')
  near(both.start, 1840)
  near(both.end, time.decimalYear(1860, 7))
})

test('drag step is picked from the span length; positions tile the range', () => {
  const years = { start: 2022, end: 2025 }
  const months = { start: 2026, end: time.decimalYear(2026, 10) }
  const days = { start: time.decimalYear(2026, 3), end: time.decimalYear(2026, 4) }
  const history = { start: 1453, end: 1946 }
  const ancient = { start: -999, end: 2001 }
  assert.deepEqual(time.stepForRange(years), { unit: 'day', n: 7 })
  assert.deepEqual(time.stepForRange(months), { unit: 'day', n: 2 })
  assert.deepEqual(time.stepForRange(days), { unit: 'day', n: 1 })
  assert.deepEqual(time.stepForRange(history), { unit: 'year', n: 5 })
  assert.deepEqual(time.stepForRange(ancient), { unit: 'year', n: 20 })
  assert.deepEqual(time.stepForRange({ start: 1900, end: 1920 }), { unit: 'month', n: 3 })
  assert.equal(time.stepLabel({ unit: 'day', n: 7 }), '1 周')
  for (const range of [years, months, days, history, ancient]) {
    const positions = time.stepPositions(range, time.stepForRange(range))
    assert.ok(positions.length >= 30 && positions.length <= 200, `${positions.length} steps`)
    // Each position runs up to the next; together they cover the whole range once.
    const spans = positions.map((p) => time.cursorSpan(p))
    near(spans[0].start, range.start)
    near(spans.at(-1).end, range.end)
    for (let i = 1; i < spans.length; i++) near(spans[i].start, spans[i - 1].end)
    positions.forEach((p, i) => assert.equal(time.positionIndex(positions, p), i))
  }
  // Whole steps after the first: years divisible by 5, the first one shorter.
  const centuries = time.stepPositions(history, { unit: 'year', n: 5 })
  assert.deepEqual(centuries.slice(0, 3), [{ year: 1453, span: 2 }, { year: 1455, span: 5 }, { year: 1460, span: 5 }])
  assert.equal(time.cursorLabel(centuries[1]), '1455～1459')
  assert.equal(time.cursorLabel({ year: -9, span: 10 }), '10 BCE～1 BCE')
  const weeks = time.stepPositions(years, { unit: 'day', n: 7 })
  assert.deepEqual(weeks[1], { year: 2022, month: 1, day: 8, span: 7 })
  assert.equal(time.cursorLabel(weeks[0]), '2022-01-01～2022-01-07')
  assert.ok(time.overlaps(time.parseTimeValue('2022-01-07'), time.cursorSpan(weeks[0])))
  assert.ok(!time.overlaps(time.parseTimeValue('2022-01-08'), time.cursorSpan(weeks[0])))
  // A typed date between positions sits on the position before it.
  assert.equal(time.positionIndex(weeks, { year: 2022, month: 1, day: 10 }), 1)
  // The window is the finest level filled in.
  const year = time.cursorSpan({ year: 2023 })
  const month = time.cursorSpan({ year: 2023, month: 7 })
  const one = time.cursorSpan({ year: 2023, month: 7, day: 4 })
  assert.deepEqual(year, { start: 2023, end: 2024 })
  near(month.end - month.start, 31 / 365)
  near(one.end - one.start, 1 / 365)
  assert.ok(time.overlaps(time.parseTimeValue('2023-07-04'), one))
  assert.ok(!time.overlaps(time.parseTimeValue('2023-07-05'), one))
})

test('default range drops up to 0.5% stray values at each end and counts them as outside', () => {
  const spans = []
  for (let i = 0; i < 1000; i++) spans.push(time.parseTimeValue(`2026-${String(1 + (i % 9)).padStart(2, '0')}-10`))
  for (const stray of ['1015-09-18', '1016-01-01', '2006-05-05']) spans.push(time.parseTimeValue(stray))
  const { range, outside } = time.autoRange(spans)
  assert.equal(time.unitForRange(range), 'month')
  near(range.start, 2026)
  near(range.end, time.decimalYear(2026, 10))
  assert.equal(outside, 3)
  const fromYears = time.autoRangeFromYears([[1015, 1], [1026, 6], [2025, 8471], [2026, 416073]])
  assert.deepEqual(fromYears, { start: 2025, end: 2027 })
  assert.equal(time.isoOfDecimal(time.decimalYear(2026, 3, 1)), '2026-03-01T00:00:00')
  assert.equal(time.isoOfDecimal(-5), undefined)
})

// ── detection and reading ─────────────────────────────────────────────────────

const CSV = [
  'incident_key,occur_date,boro,flag,note,latitude,longitude,geocoded_column,纬度',
  '1,2022-01-01T00:00:00.000,BRONX,true,"a, quoted ""note""",40.85,-73.93,POINT (-73.93 40.85),40.85',
  '2,2022-02-01T00:00:00.000,BROOKLYN,false,"two\nlines",40.65,-73.95,POINT (-73.95 40.65),40.65',
  '3,2023-03-01T00:00:00.000,BRONX,false,(null),,,,',
  '4,2024-04-01T00:00:00.000,QUEENS,true,x,0,0,POINT (0 0),0',
].join('\n')

test('CSV keeps every column and row, including quoted commas and newlines', async () => {
  const table = await parseCsvText(CSV)
  assert.equal(table.rows.length, 4)
  assert.equal(table.columns.length, 9)
  assert.equal(table.rows[0].note, 'a, quoted "note"')
  assert.equal(table.rows[1].note, 'two\nlines')
  assert.equal(table.rows[2].note, '(null)', '(null) is kept as written')
})

test('column roles are guessed from names and content; missing and 0,0 points are not drawn', async () => {
  const table = await parseCsvText(CSV)
  const { fields } = detectFields(table.columns, table.rows)
  assert.equal(fields.lat, 'latitude')
  assert.equal(fields.lng, 'longitude')
  assert.equal(fields.time, 'occur_date')
  assert.ok(['boro', 'flag'].includes(fields.category))
  const records = tableRecords(table, fields)
  assert.deepEqual(records.map((record) => !!record.geometry), [true, true, false, false])
  assert.equal(records[0].key, 'row:1')
  assert.ok(records[3].time)
  assert.ok(isEmptyValue('(null)'))
  // WKT alone also works.
  const wkt = pointOf({ g: 'POINT (-73.93 40.85)' }, { wkt: 'g' })
  assert.deepEqual(wkt.coordinates, [-73.93, 40.85])
  const chinese = await parseCsvText('名称,经度,纬度,日期\n甲,116.4,39.9,1853-03-19')
  const guessed = detectFields(chinese.columns, chinese.rows).fields
  assert.deepEqual([guessed.lng, guessed.lat, guessed.time, guessed.name], ['经度', '纬度', '日期', '名称'])
})

test('GeoJSON points, lines and polygons are read with their properties', () => {
  const table = parseGeoJsonText(JSON.stringify({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: 'P', start: '1850' }, geometry: { type: 'Point', coordinates: [1, 2] } },
      { type: 'Feature', properties: { name: 'L' }, geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] } },
      { type: 'Feature', properties: { name: 'A', extra: 1 }, geometry: { type: 'Polygon', coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]] } },
    ],
  }))
  assert.deepEqual(table.columns, ['name', 'start', 'extra'])
  const records = tableRecords(table, { time: 'start', name: 'name' })
  assert.deepEqual(records.map((record) => record.geometry.type), ['Point', 'LineString', 'Polygon'])
  assert.ok(records[0].time)
  assert.ok(query.containsPoint(records[2].geometry, { lat: 1, lng: 1 }))
  assert.ok(!query.containsPoint(records[2].geometry, { lat: 3, lng: 1 }))
})

// ── online sources and the tile loader ────────────────────────────────────────

test('tiles cover the view at an even zoom level', () => {
  const view = [-74.0, 40.74, -73.96, 40.77]
  const { level, tiles } = tilesForView(view, 13.6)
  assert.equal(level, 12)
  assert.ok(tiles.length >= 1 && tiles.every((tile) => tile[2] >= 12))
})

function fakeLoader(options = {}) {
  const calls = []
  const updates = []
  const loader = new OverlayTileLoader({
    minZoom: 12,
    maxTiles: options.maxTiles,
    fetchTile: async (tile, bbox) => {
      calls.push(tile.join('/'))
      if (options.fail?.has(tile.join('/'))) throw new Error('boom')
      const records = [
        { key: `r-${tile.join('-')}`, props: {}, geometry: { type: 'Point', coordinates: [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2] } },
        { key: 'shared', props: {}, geometry: { type: 'Point', coordinates: [bbox[0], bbox[1]] } },
      ]
      return { records, truncated: options.limit === 2 }
    },
    onUpdate: (records, status) => updates.push({ count: records.length, status }),
  })
  return { loader, calls, updates }
}

test('loader requests only missing tiles, de-duplicates records and resets on time change', async () => {
  const { loader, calls, updates } = fakeLoader()
  await loader.update([-74.0, 40.74, -73.96, 40.77], 11)
  assert.equal(calls.length, 0)
  assert.equal(updates.at(-1).status.state, 'zoom')
  await loader.update([-74.0, 40.74, -73.96, 40.77], 14)
  const first = calls.length
  assert.ok(first >= 1)
  await loader.update([-74.0, 40.74, -73.96, 40.77], 14.5)
  assert.equal(calls.length, first, 'the same tiles are not requested twice')
  assert.equal(loader.list().filter((record) => record.key === 'shared').length, 1)
  loader.reset()
  assert.equal(loader.list().length, 0)
  await loader.update([-74.0, 40.74, -73.96, 40.77], 14)
  assert.equal(calls.length, first * 2, 'after a reset the tiles are fetched again')
})

test('loader keeps at most maxTiles tiles, reports truncated tiles and retries failed ones', async () => {
  const { loader, calls } = fakeLoader({ maxTiles: 1, limit: 2 })
  await loader.update([-74.0, 40.70, -73.99, 40.71], 16)
  await loader.update([-73.90, 40.80, -73.89, 40.81], 16)
  assert.equal(loader.status().tiles, 1)
  assert.equal(loader.status().truncated, 1)
  const failing = fakeLoader({ fail: new Set() })
  const view = tilesForView([-74.0, 40.70, -73.99, 40.71], 16).tiles
  const flaky = fakeLoader({ fail: new Set([view[0].join('/')]) })
  await flaky.loader.update([-74.0, 40.70, -73.99, 40.71], 16)
  assert.equal(flaky.loader.status().state, 'error')
  assert.equal(flaky.calls.length, view.length)
  await flaky.loader.update([-74.0, 40.70, -73.99, 40.71], 16)
  assert.equal(flaky.calls.length, view.length + 1, 'only the failed tile is asked for again')
  assert.ok(calls.length >= 2 && failing.calls.length === 0)
})

test('Socrata queries: tile, time window, record and nearby counts', async () => {
  const layer = spec({
    source: { kind: 'socrata', domain: 'data.example.org', datasetId: 'abcd-1234', pointColumn: 'geocoded_column' },
    fields: { time: 'rpt_dt', category: 'ofns_desc', id: 'cmplnt_num' },
  })
  const window = time.cursorSpan({ year: 2026, month: 3 })
  const url = new URL(sources.socrataTileUrl(layer, { bbox: [-74, 40.74, -73.96, 40.77], window, limit: 5000 }))
  assert.equal(url.pathname, '/resource/abcd-1234.geojson')
  assert.equal(url.searchParams.get('$select'), 'cmplnt_num,geocoded_column,rpt_dt,ofns_desc')
  assert.equal(url.searchParams.get('$where'),
    "within_box(geocoded_column, 40.77, -74, 40.74, -73.96) AND rpt_dt >= '2026-03-01T00:00:00' AND rpt_dt < '2026-04-01T00:00:00'")
  assert.equal(url.searchParams.get('$limit'), '5000')
  assert.equal(sources.soqlText("O'Brien"), "'O''Brien'")
  const seen = []
  const fetcher = async (input) => {
    seen.push(String(input))
    const body = String(input).includes('.geojson')
      ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { cmplnt_num: '9', rpt_dt: '2026-03-02T00:00:00.000' }, geometry: { type: 'Point', coordinates: [-73.98, 40.75] } }] }
      : String(input).includes('count')
        ? [{ c: 'PETIT LARCENY', n: '38' }, { c: 'HARRASSMENT 2', n: '14' }]
        : [{ cmplnt_num: '9', boro_nm: 'MANHATTAN', ':@computed_region_x': '1' }]
    return new Response(JSON.stringify(body), { status: 200 })
  }
  const adapter = sources.SOURCE_KINDS.socrata
  const tile = await adapter.fetchTile(layer, { bbox: [-74, 40.74, -73.96, 40.77], window, limit: 5000 }, fetcher)
  assert.equal(tile.records[0].key, '9')
  assert.ok(tile.records[0].time)
  const record = await adapter.fetchRecord(layer, '9', undefined, fetcher)
  assert.deepEqual(record, { cmplnt_num: '9', boro_nm: 'MANHATTAN' })
  const counts = await adapter.nearby(layer, { lat: 40.758, lng: -73.9855 }, 250, window, undefined, fetcher)
  assert.equal(counts.total, 52)
  assert.ok(seen.at(-1).includes('within_circle'))
})

test('Socrata metadata decides the columns; generic URLs fill {bbox}', () => {
  assert.deepEqual(sources.parseSocrataUrl('https://data.cityofnewyork.us/Public-Safety/NYPD/5uac-w243/about_data'),
    { domain: 'data.cityofnewyork.us', datasetId: '5uac-w243' })
  assert.equal(sources.parseSocrataUrl('not a url'), null)
  const description = sources.describeSocrataView('d.example', 'abcd-1234', {
    name: 'Complaints',
    columns: [
      { fieldName: 'cmplnt_num', dataTypeName: 'text', cachedContents: { non_null: '10', top: [{ item: 'a', count: '1' }, { item: 'b', count: '1' }] } },
      { fieldName: 'rpt_dt', dataTypeName: 'calendar_date', cachedContents: { smallest: '2026-01-01T00:00:00.000', largest: '2026-09-30T00:00:00.000' } },
      { fieldName: 'ofns_desc', dataTypeName: 'text', cachedContents: { non_null: '10', top: [{ item: 'X', count: '6' }, { item: 'Y', count: '3' }] } },
      { fieldName: 'geocoded_column', dataTypeName: 'point', cachedContents: {} },
      { fieldName: ':@computed_region', dataTypeName: 'number' },
    ],
  })
  assert.deepEqual(description.pointColumns, ['geocoded_column'])
  assert.deepEqual(description.timeColumns, ['rpt_dt'])
  assert.deepEqual(description.idColumns, ['cmplnt_num'])
  assert.deepEqual(description.categoryColumns, ['ofns_desc'])
  assert.equal(description.columns.length, 4)
  const url = sources.geojsonUrl('https://x.test/q?bbox={bbox}&from={start}&n={limit}', { bbox: [1, 2, 3, 4], window: { start: 2020, end: 2021 }, limit: 10 })
  assert.equal(url, 'https://x.test/q?bbox=1,2,3,4&from=2020-01-01T00%3A00%3A00&n=10')
})

// ── storage ──────────────────────────────────────────────────────────────────

test('store: original file is kept byte for byte; export and import round-trip', async () => {
  const file = new Blob([CSV], { type: 'text/csv' })
  const layer = spec({ id: 'stored1', order: 3 })
  await store.saveOverlay(layer, file)
  await store.saveOverlay(spec({ id: 'online1', order: 1, source: { kind: 'geojson-url', template: 'https://x/{bbox}' } }))
  const list = await store.listOverlays()
  assert.deepEqual(list.map((item) => item.id), ['online1', 'stored1'])
  assert.equal(await (await store.getOverlayFile('stored1')).text(), CSV)
  const zip = await store.exportOverlay(layer, file)
  const backup = await store.readOverlayBackup(zip)
  assert.deepEqual(backup.spec, layer)
  assert.equal(await backup.file.text(), CSV)
  const onlineZip = await store.exportOverlay(list[0])
  const online = await store.readOverlayBackup(onlineZip)
  assert.equal(online.file, undefined, 'online layers export settings only')
  const notes = store.restoreOverlayNotes('new-id', { 'row:3': 'hello' }, () => undefined)
  assert.equal(notes, 1)
  await store.deleteOverlay('stored1')
  assert.equal(await store.getOverlayFile('stored1'), undefined)
  assert.deepEqual((await store.listOverlays()).map((item) => item.id), ['online1'])
})

test('overlay lookup matches a road crossing the view and an enclosing area', () => {
  const box = { west: -0.001, south: -0.001, east: 0.001, north: 0.001 }
  const road = { type: 'LineString', coordinates: [[-0.02, 0], [0.02, 0]] }
  const outside = { type: 'LineString', coordinates: [[-0.02, 0.01], [0.02, 0.01]] }
  const area = { type: 'Polygon', coordinates: [[[-0.02, -0.02], [0.02, -0.02], [0.02, 0.02], [-0.02, 0.02], [-0.02, -0.02]]] }
  assert.ok(query.geometryIntersectsBox(road, box))
  assert.ok(query.geometryIntersectsBox(area, box))
  assert.ok(!query.geometryIntersectsBox(outside, box))
  assert.equal(query.geometryDistance(road, { lat: 0, lng: 0 }), 0)
  assert.equal(query.geometryDistance(area, { lat: 0, lng: 0 }), 0)
})

test('OpenHistoricalMap preserves points, line and polygon geometry, linked data, and exclusive end dates', async () => {
  const adapter = sources.SOURCE_KINDS.openhistoricalmap
  const calls = []
  const answer = {
    elements: [
      { type: 'node', id: 11, lat: 48.85, lon: 2.35, tags: { name: '旧址', start_date: '1801', end_date: '1901-02-04', wikidata: 'Q1' } },
      { type: 'way', id: 12, nodes: [20, 21], geometry: [{ lat: 48.85, lon: 2.35 }, { lat: 48.86, lon: 2.36 }], tags: { name: '老路', highway: 'path', start_date: '1700' } },
      { type: 'way', id: 13, nodes: [31, 32, 33, 31],
        geometry: [{ lat: 48.85, lon: 2.35 }, { lat: 48.86, lon: 2.35 }, { lat: 48.86, lon: 2.36 }, { lat: 48.85, lon: 2.35 }],
        tags: { name: '旧建筑', building: 'yes', start_date: '-0051', end_date: '0120' } },
    ],
  }
  const result = await adapter.fetchTile(spec({ source: { kind: 'openhistoricalmap' } }), {
    bbox: [2.3, 48.8, 2.4, 48.9], window: time.calendarSpan(1900), limit: 7,
  }, async (url, init) => {
    calls.push([url, init])
    return Response.json(answer)
  })
  const url = new URL(calls[0][0])
  assert.equal(url.hostname, 'overpass-api.openhistoricalmap.org')
  assert.match(url.searchParams.get('data'), /48\.800000,2\.300000,48\.900000,2\.400000\);out geom qt 8/)
  assert.ok(!url.searchParams.get('data').includes('1900'), 'dates are applied locally')
  assert.equal(result.truncated, false)
  assert.deepEqual(Object.fromEntries(result.records.map((record) => [record.key, record.geometry.type])), {
    'node/11': 'Point', 'way/12': 'LineString', 'way/13': 'Polygon',
  })
  const monument = result.records.find((record) => record.key === 'node/11')
  assert.equal(monument.props.wikidata, 'Q1')
  assert.equal(monument.props.source_url, 'https://www.openhistoricalmap.org/node/11')
  assert.equal(time.overlaps(monument.time, time.calendarSpan(1901, 2, 3)), true)
  assert.equal(time.overlaps(monument.time, time.calendarSpan(1901, 2, 4)), false)
  assert.equal(result.records.find((record) => record.key === 'way/12').time.end, Infinity)
  assert.equal(result.records.find((record) => record.key === 'way/13').time.start, -51)
})

test('the online overlay loader prunes tiles outside a narrow view crossing the prime meridian', () => {
  const { tiles } = tilesForView([-0.002, 51.49, 0.002, 51.51], 14)
  assert.ok(tiles.length >= 2 && tiles.length <= 8)
  assert.ok(tiles.every((tile) => tile[2] === 14))
})

test('the OpenHistoricalMap overview uses the selected date window and undated setting', () => {
  const layer = spec({ source: { kind: 'openhistoricalmap' }, time: { mode: 'range', undated: 'hide' } })
  const matches = (window, properties) => featureFilter(ohmTileFilter(layer, window), 'layers[0].filter')
    .filter({ zoom: 8 }, { type: 1, properties })
  const city = { name: '順天府', start_decdate: 1403.00137, end_decdate: 1421.99863 }
  assert.ok(matches({ start: 1400, end: 1450 }, city))
  assert.ok(!matches(time.calendarSpan(1400), city))
  assert.ok(!matches(time.calendarSpan(1422), city))
  assert.ok(matches(time.calendarSpan(1422), { start_decdate: 1403.00137 }))
  assert.ok(!matches(undefined, { name: '年代未知' }))
  layer.time.undated = 'show'
  assert.ok(matches(time.calendarSpan(1400), { name: '年代未知' }))
  assert.ok(!matches(time.calendarSpan(1400), { type: 'motorway' }))
})

test('the OpenHistoricalMap overview opens a tile record without guessing centroid element types', () => {
  const point = { type: 'Feature', geometry: { type: 'Point', coordinates: [116.4, 39.9] },
    properties: { osm_id: 2099817340, name_zh: '顺天府', name: '順天府', start_decdate: 1403.00137 } }
  const city = ohmTileRecord(point, 'place_points_centroids')
  assert.equal(city.props.name, '顺天府')
  assert.equal(city.props.source_url, undefined)
  assert.equal(city.time.end, Infinity)
  const relation = ohmTileRecord({ ...point, properties: { ...point.properties, osm_id: -2964895 } }, 'land_ohm_centroids')
  assert.equal(relation.key, 'relation/2964895')
  assert.equal(relation.props.source_url, 'https://www.openhistoricalmap.org/relation/2964895')
})
