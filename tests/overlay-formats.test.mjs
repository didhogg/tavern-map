// 0.14.0 formats and time modes, read from real upstream sample files (tests/fixtures/formats).
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import { DOMParser } from '@xmldom/xmldom'

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(s, c, next) { try { return await next(s, c) } catch (error) {' +
        ' if (s.startsWith(".") && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c); throw error } }',
    ),
)
globalThis.window ??= globalThis
// The browser has DOMParser; Node tests use xmldom in its place (dev dependency only).
globalThis.DOMParser ??= DOMParser

const formats = await import('../src/overlay-formats.ts')
const { readOverlayParts, readOverlayFile, tableRecords } = await import('../src/overlay-read.ts')
const { detectFields } = await import('../src/overlay-detect.ts')
const time = await import('../src/overlay-time.ts')
const query = await import('../src/overlay-query.ts')
const { fillTemplate, recordTitle } = await import('../src/overlay-fields.ts')

const FIXTURES = new URL('./fixtures/formats/', import.meta.url)
const blobOf = (name) => new Blob([readFileSync(new URL(name, FIXTURES))])
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`)

test('formats are detected by extension and by content', async () => {
  assert.equal(await formats.detectFormat('a.kml', blobOf('timespan.kml')), 'kml')
  assert.equal(await formats.detectFormat('a.gpx', blobOf('run.gpx')), 'gpx')
  assert.equal(await formats.detectFormat('a.fgb', blobOf('countries.fgb')), 'flatgeobuf')
  // A .json file is checked for TopoJSON before it is taken as GeoJSON.
  assert.equal(await formats.detectFormat('countries.json', blobOf('countries-110m.topo.json')), 'topojson')
  assert.equal(await formats.detectFormat('x.json', new Blob(['{"type":"FeatureCollection","features":[]}'])), 'geojson')
  // No telling extension: content decides.
  assert.equal(await formats.detectFormat('download', blobOf('countries.fgb')), 'flatgeobuf')
  assert.equal(await formats.detectFormat('download', blobOf('wpt.gpx')), 'gpx')
  assert.equal(formats.zippedFormat(['a/countries.shp', 'a/countries.dbf']), 'shapefile')
  assert.equal(formats.zippedFormat(['data.csv', 'datapackage.json']), undefined)
  const groups = formats.shapefileGroups([{ name: 'x/countries.shp' }, { name: 'x/countries.dbf' }, { name: 'other.dbf' }])
  assert.deepEqual(groups.map((group) => [group.base, group.parts.length]), [['x/countries', 2]])
})

test('KML: polygons, ExtendedData / Schema columns, TimeSpan as begin/end columns', async () => {
  const [span] = await readOverlayParts(blobOf('timespan.kml'), 'timespan.kml')
  assert.equal(span.format, 'kml')
  assert.equal(span.rows.length, 1)
  assert.equal(span.geometries[0].type, 'Polygon')
  // KML <TimeSpan><begin>0725</begin><end>0733</end> → two columns, nothing dropped.
  assert.ok(span.columns.includes('timespan.begin') && span.columns.includes('timespan.end'))
  const { fields } = detectFields(span.columns, span.rows)
  assert.equal(fields.time, 'timespan.begin')
  assert.equal(fields.timeEnd, 'timespan.end')
  const [record] = tableRecords(span, fields)
  near(record.time.start, 725)
  near(record.time.end, 734)
  const [extended] = await readOverlayParts(blobOf('extended_data.kml'), 'extended_data.kml')
  assert.ok(extended.columns.includes('foo'), 'ExtendedData kept as a column')
  const [schema] = await readOverlayParts(blobOf('schema.kml'), 'schema.kml')
  assert.ok(schema.columns.length >= 10, 'Schema / SimpleData columns kept')
})

test('GPX: a track and 40 waypoints', async () => {
  const [run] = await readOverlayParts(blobOf('run.gpx'), 'run.gpx')
  assert.equal(run.geometries[0].type, 'LineString')
  const [waypoints] = await readOverlayParts(blobOf('wpt.gpx'), 'wpt.gpx')
  assert.equal(waypoints.rows.length, 40)
  assert.ok(waypoints.geometries.every((geometry) => geometry.type === 'Point'))
})

test('Shapefile zip: Natural Earth countries with every column kept', async () => {
  assert.equal(await formats.detectFormat('ne.zip', blobOf('ne_110m_admin_0_countries.zip')), undefined, 'a zip is decided by its entries, not here')
  const [table] = await readOverlayParts(blobOf('ne_110m_admin_0_countries.zip'), 'ne.zip', { format: 'shapefile' })
  assert.equal(table.format, 'shapefile')
  assert.equal(table.rows.length, 177)
  assert.ok(table.columns.length >= 150, `${table.columns.length} columns`)
  assert.ok(table.columns.includes('ADMIN') && table.columns.includes('POP_EST'))
  assert.ok(table.geometries.every((geometry) => ['Polygon', 'MultiPolygon'].includes(geometry.type)))
  // .prj read: coordinates stay in longitude / latitude.
  const [lng, lat] = table.geometries[0].coordinates.flat(3).slice(0, 2)
  assert.ok(Math.abs(lng) <= 180 && Math.abs(lat) <= 90)
})

test('FlatGeobuf and TopoJSON (one layer per TopoJSON object)', async () => {
  const [fgb] = await readOverlayParts(blobOf('countries.fgb'), 'countries.fgb')
  assert.equal(fgb.rows.length, 179)
  assert.deepEqual(fgb.columns, ['id', 'name'])
  const parts = await readOverlayParts(blobOf('countries-110m.topo.json'), 'countries-110m.json')
  assert.deepEqual(parts.map((part) => part.part), ['countries', 'land'])
  assert.equal(parts[0].rows.length, 177)
  const land = await readOverlayFile(blobOf('countries-110m.topo.json'), 'countries-110m.json', { format: 'topojson', part: 'land' })
  assert.equal(land.part, 'land')
})

test('nested attributes: simple objects become columns, complex values stay as they are', () => {
  const flat = formats.flattenProps({ timespan: { begin: '1600', end: '1700' }, coordinateProperties: { times: ['a', 'b'] }, name: 'x' })
  assert.deepEqual(Object.keys(flat), ['timespan.begin', 'timespan.end', 'coordinateProperties', 'name'])
  assert.deepEqual(flat.coordinateProperties, { times: ['a', 'b'] })
})

test('time values: EDTF, decimal years, intervals, KML and Linked Places objects', () => {
  const circa = time.parseTimeValue('1849~')
  near(circa.start, 1849)
  assert.equal(circa.approx, true)
  const century = time.parseTimeValue('18XX')
  near(century.start, 1800)
  near(century.end, 1900)
  assert.equal(century.approx, true)
  const decade = time.parseTimeValue('184X')
  near(decade.start, 1840)
  near(decade.end, 1850)
  const decimal = time.parseTimeValue(1855.5)
  near(decimal.start, 1855.5)
  const interval = time.parseTimeValue('1964/2008')
  near(interval.start, 1964)
  near(interval.end, 2009)
  const open = time.parseTimeValue('1964/..')
  assert.equal(open.end, Infinity)
  assert.equal(time.timeText(open), '1964～')
  // YYYY/MM is still a month, not an interval.
  const month = time.parseTimeValue('2022/03')
  near(month.start, time.decimalYear(2022, 3))
  const kmlSpan = time.parseTimeValue({ begin: '0725', end: '0733' })
  near(kmlSpan.start, 725)
  const when = time.parseTimeValue({ timespans: [{ start: { in: '1600' }, end: { in: '1699' } }, { start: { earliest: '1700' } }] })
  near(when.start, 1600)
  near(when.end, 1701)
  assert.equal(time.parseTimeValue('01:12:00'), null)
  assert.equal(time.timeText(circa), '约 1849')
})

const layer = (extra) => ({
  id: 'L', name: 'L', columns: [], fields: {}, display: { mode: 'point', opacity: 1, heatRadius: 20, minZoom: 12, perTileLimit: 100 },
  visible: true, ai: true, order: 0, createdAt: 0, updatedAt: 0, source: { kind: 'file', fileName: 'x.csv', type: 'csv', bytes: 1 }, ...extra,
})

test('time modes (QGIS): old layers keep working, five modes give record times', () => {
  // Old layers without a time setting get the mode from their columns.
  assert.equal(time.timeModeOf(layer({ fields: { time: 'a', timeEnd: 'b' } })), 'range')
  assert.equal(time.timeModeOf(layer({ fields: { time: 'a' } })), 'instant')
  assert.equal(time.timeModeOf(layer({ fields: {} })), 'none')
  const props = { day: '2022-03-07', until: '2022-03-20', days: 3 }
  assert.equal(time.recordTimeFor({ fields: {}, time: { mode: 'none' } }, props), undefined)
  const fixed = time.recordTimeFor({ fields: {}, time: { mode: 'fixed', fixed: { start: 618, end: 908 } } }, props)
  assert.deepEqual(fixed, { start: 618, end: 908 })
  const lasting = time.recordTimeFor({ fields: { time: 'day' }, time: { mode: 'instant', duration: 2, durationUnit: 'month' } }, props)
  near(lasting.end, time.decimalYear(2022, 5, 7))
  const range = time.recordTimeFor({ fields: { time: 'day', timeEnd: 'until' }, time: { mode: 'range' } }, props)
  near(range.end, time.decimalYear(2022, 3, 21))
  const startDuration = time.recordTimeFor({ fields: { time: 'day' }, time: { mode: 'start-duration', durationField: 'days', durationUnit: 'day' } }, props)
  near(startDuration.end, time.decimalYear(2022, 3, 10))
})

test('records without a time are shown by default (OGC rule), hidden on request; accumulate keeps the past', () => {
  const records = [
    { key: 'a', props: {}, geometry: null, time: { start: 2022, end: 2022.1 } },
    { key: 'b', props: {}, geometry: null },
    { key: 'c', props: {}, geometry: null, time: { start: 2023, end: 2023.1 } },
  ]
  const window = { start: 2023, end: 2024 }
  const keys = (spec) => query.recordsInWindow(spec, records, window).map((record) => record.key)
  assert.deepEqual(keys(layer({ fields: { time: 't' } })), ['b', 'c'])
  assert.deepEqual(keys(layer({ fields: { time: 't' }, time: { mode: 'instant', undated: 'hide' } })), ['c'])
  assert.deepEqual(keys(layer({ fields: { time: 't' }, time: { mode: 'instant', accumulate: true } })), ['a', 'b', 'c'])
  assert.deepEqual(keys(layer({ fields: {} })), ['a', 'b', 'c'])
})

test('title and AI-line templates fill {column} and tidy empty parts', () => {
  assert.equal(fillTemplate('{boro} · {date}', { boro: 'BRONX', date: '2022-01-01' }), 'BRONX · 2022-01-01')
  assert.equal(fillTemplate('{boro} · {date}', { boro: 'BRONX' }), 'BRONX')
  assert.equal(fillTemplate('{name}（{year}）', { name: '长安' }), '长安')
  assert.equal(fillTemplate('{missing}', {}), '')
  const spec = layer({ templates: { title: '{ADMIN} ({CONTINENT})' }, titleColumns: ['NAME'] })
  assert.equal(recordTitle(spec, { key: 'k', props: { ADMIN: 'France', CONTINENT: 'Europe', NAME: 'Fr' } }), 'France (Europe)')
  assert.equal(recordTitle(spec, { key: 'k', props: { NAME: 'Fr' } }), 'Fr', 'empty template falls back to the title columns')
})

test('a plain year-like column (Natural Earth POP_YEAR) does not make a layer time-based', async () => {
  const [table] = await readOverlayParts(blobOf('ne_110m_admin_0_countries.zip'), 'ne.zip', { format: 'shapefile' })
  const { fields } = detectFields(table.columns, table.rows)
  assert.equal(fields.time, undefined)
})
