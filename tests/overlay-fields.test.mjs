import assert from 'node:assert/strict'
import test from 'node:test'
import { register } from 'node:module'

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(s, c, next) { try { return await next(s, c) } catch (error) {' +
        ' if (s.startsWith(".") && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c); throw error } }',
    ),
)
globalThis.window ??= globalThis

const fields = await import('../src/overlay-fields.ts')
const { overlayNearbyLines, overlayLegLines, overlayPickLines, overlayOnlyBlock } = await import('../src/overlay-context.ts')
const { parseCsvText, tableRecords } = await import('../src/overlay-read.ts')
const { DEFAULT_OVERLAY_DISPLAY, normalizeOverlayPrefs } = await import('../src/overlay-types.ts')
const { buildContext } = await import('../src/context.ts')
const { DEFAULT_SETTINGS } = await import('../src/settings.ts')

function spec(patch = {}) {
  return {
    id: 'cafes',
    name: 'Cafés',
    source: { kind: 'file', fileName: 'cafes.csv', type: 'csv', bytes: 1 },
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

const CSV = [
  'shop_id,opened,kind,seats,latitude,longitude',
  '1,2022-01-01T00:00:00.000,espresso,12,40.7500,-73.9400',
  '2,2022-02-01T00:00:00.000,tea,30,40.7505,-73.9402',
  '3,2022-03-01T00:00:00.000,espresso,8,40.7510,-73.9405',
  '4,2022-04-01T00:00:00.000,bakery,20,40.9000,-73.5000',
].join('\n')

test('field descriptions: Frictionless datapackage.json and W3C CSVW are both read', () => {
  const frictionless = fields.readFrictionless({
    resources: [
      { name: 'other', path: 'other.csv', schema: { fields: [{ name: 'x', title: 'Wrong file' }] } },
      { name: 'cafes', path: 'data/cafes.csv', schema: { fields: [{ name: 'kind', title: 'Kind of café', description: 'What it mainly sells' }] } },
    ],
  }, 'cafes.csv')
  assert.deepEqual(frictionless, { kind: { title: 'Kind of café', description: 'What it mainly sells' } })
  const bareSchema = fields.readFrictionless({ fields: [{ name: 'seats', title: 'Seats' }] })
  assert.deepEqual(bareSchema, { seats: { title: 'Seats', description: undefined } })
  const csvw = fields.readCsvw({
    url: 'cafes.csv',
    tableSchema: { columns: [{ name: 'opened', titles: ['Opening date'], 'dc:description': 'Day the café opened' }] },
  }, 'cafes.csv')
  assert.deepEqual(csvw, { opened: { title: 'Opening date', description: 'Day the café opened' } })
  assert.equal(fields.readCsvw({ nothing: true }), undefined)
})

test('descriptions fill names but never overwrite what the user already set', () => {
  const meta = fields.applyDescriptions({ kind: { label: '种类' } }, {
    kind: { title: 'Kind', description: 'What it sells' },
    seats: { title: 'Seats' },
    opened: { title: 'opened' },
  })
  assert.equal(meta.kind.label, '种类')
  assert.equal(meta.kind.description, 'What it sells')
  assert.equal(meta.seats.label, 'Seats')
  assert.equal(meta.opened, undefined, 'a title equal to the column name adds nothing')
  assert.equal(fields.columnSignature(['b', 'a']), fields.columnSignature(['a', 'b']))
})

test('display: names, which columns show where, titles and readable dates', () => {
  const layer = spec({ columns: ['shop_id', 'opened', 'kind', 'seats'], fieldMeta: { kind: { label: '种类', list: true }, shop_id: { detail: false, ai: false } }, titleColumns: ['kind', 'opened'] })
  assert.equal(fields.fieldLabel(layer, 'kind'), '种类')
  assert.equal(fields.fieldLabel(layer, 'seats'), 'seats')
  assert.equal(fields.displayValue('2022-01-01T00:00:00.000'), '2022-01-01')
  assert.equal(fields.displayValue('2022-01-01T13:05:00'), '2022-01-01 13:05')
  assert.equal(fields.displayValue('espresso'), 'espresso')
  const props = { shop_id: '1', opened: '2022-01-01T00:00:00.000', kind: 'espresso', seats: '' }
  assert.equal(fields.recordTitle(layer, { key: 'row:1', row: 1, props }), 'espresso · 2022-01-01')
  assert.deepEqual(fields.shownFields(layer, props, 'detail').map(([label]) => label), ['opened', '种类', 'seats'])
  assert.deepEqual(fields.shownFields(layer, props, 'ai'), [['opened', '2022-01-01'], ['种类', 'espresso']])
  assert.deepEqual(fields.shownFields(layer, props, 'list'), [['种类', 'espresso']])
})

test('nearby: one section per layer, its own limit, names from the field settings', async () => {
  const table = await parseCsvText(CSV)
  const layer = spec({ columns: table.columns, fields: { lat: 'latitude', lng: 'longitude', time: 'opened', category: 'kind' },
    fieldMeta: { kind: { label: '种类' } }, titleColumns: ['kind'], display: { ...DEFAULT_OVERLAY_DISPLAY, nearbyMax: 1 } })
  const records = tableRecords(table, layer.fields)
  const online = spec({ id: 'o', name: 'Parks online', source: { kind: 'socrata', domain: 'x', datasetId: 'abcd-1234', pointColumn: 'p' }, fields: { category: 'c' } })
  const lines = overlayNearbyLines([
    { spec: layer, records, online: false, timeLabel: '2022' },
    { spec: online, records: [], online: true, nearby: 'unavailable' },
  ], { lat: 40.75, lng: -73.94 }, 250, { nearbyMax: 5, routeMax: 8 })
  const text = lines.join('\n')
  assert.match(text, /\[Overlay: Cafés · 2022\] within 250m: 3 records/)
  assert.match(text, /by 种类: espresso 2 · tea 1/)
  assert.equal(lines.filter((line) => line.startsWith('- ')).length, 1, 'the layer limit (1) wins over the real-map limit (5)')
  assert.match(text, /\[Overlay: Parks online\] within 250m: \(online data unavailable\)/)
  const none = overlayNearbyLines([{ spec: layer, records, online: false }], null, 250, { nearbyMax: 5, routeMax: 8 })
  assert.match(none[0], /no position set/)
})

test('nearby sections label each overlay with its own selected date', () => {
  const layers = [
    { spec: spec({ name: 'Old roads', fields: { time: 'year' } }), records: [], online: false, timeLabel: '1600' },
    { spec: spec({ name: 'Modern roads', fields: { time: 'year' } }), records: [], online: false, timeLabel: '2024' },
  ]
  const text = overlayNearbyLines(layers, null, 250, { nearbyMax: 5, routeMax: 8 }).join('\n')
  assert.match(text, /\[Overlay: Old roads · 1600\]/)
  assert.match(text, /\[Overlay: Modern roads · 2024\]/)
})

test('itinerary: records inside a leg corridor are listed under that leg', async () => {
  const table = await parseCsvText(CSV)
  const layer = spec({ columns: table.columns, fields: { lat: 'latitude', lng: 'longitude', category: 'kind' }, titleColumns: ['kind'] })
  const records = tableRecords(table, layer.fields)
  const path = [[-73.9400, 40.7495], [-73.9405, 40.7515]]
  const lines = overlayLegLines([{ spec: layer, records, online: false }], path, 100, { nearbyMax: 5, routeMax: 2 })
  assert.match(lines[0], /\[Overlay: Cafés\] along this leg: 3 records/)
  assert.equal(lines.filter((line) => line.trimStart().startsWith('- ')).length, 2, 'per-leg limit')
  assert.deepEqual(overlayLegLines([{ spec: layer, records, online: false }], [[0, 0], [0.001, 0]], 100, { nearbyMax: 5, routeMax: 2 }), [])
})

test('real-map block carries overlay lines in place; picks respect the AI column choice', () => {
  const layer = spec({ columns: ['shop_id', 'kind'], fieldMeta: { shop_id: { ai: false }, kind: { label: '种类' } } })
  const pick = overlayPickLines([{ layer, label: 'espresso', props: { shop_id: '1', kind: 'espresso' }, note: 'good coffee' }])
  assert.deepEqual(pick, ['Selected overlay records:', '- Cafés · espresso: 种类=espresso', '  Note: good coffee'])
  const state = { center: { lat: 1, lng: 2 }, centerUpdatedAt: 1, nearby: [], savedPlaces: [], stars: [], wiki: [] }
  const text = buildContext(state, { ...DEFAULT_SETTINGS }, [], new Set(), { nearby: ['[Overlay: Cafés] within 250m: 3 records'], tail: pick })
  assert.match(text, /My position: 1\.00000, 2\.00000\n\[Overlay: Cafés\] within 250m: 3 records/)
  assert.match(text, /Selected overlay records:[\s\S]*\[\/SCENE MAP\]$/)
  const only = overlayOnlyBlock({ lat: 1, lng: 2 }, ['[Overlay: Cafés] within 250m: 3 records'])
  assert.match(only, /^\[SCENE MAP[^\n]*\]\nMy position: 1\.00000, 2\.00000\n\[Overlay: Cafés\]/)
  assert.equal(overlayOnlyBlock(null, []), '')
})

test('settings: 0.12.0 three-way modes become the independent switches', () => {
  assert.deepEqual(
    (({ showAll, aiAll, baseShow, baseAI }) => ({ showAll, aiAll, baseShow, baseAI }))(normalizeOverlayPrefs({ view: 'only', ai: 'none' })),
    { showAll: true, aiAll: false, baseShow: false, baseAI: true },
  )
  const hidden = normalizeOverlayPrefs({ view: 'hidden', ai: 'only' })
  assert.equal(hidden.showAll, false)
  assert.equal(hidden.baseAI, false)
  const fresh = normalizeOverlayPrefs(undefined)
  assert.equal(fresh.baseShow && fresh.baseAI && fresh.defaultShow && fresh.defaultAI, true)
  const kept = normalizeOverlayPrefs({ baseShow: false, defaultAI: false, cursor: { year: -43, month: 13 }, picks: [{ layerId: 'a', key: 'k', props: {} }, { bad: 1 }] })
  assert.equal(kept.baseShow, false)
  assert.equal(kept.defaultAI, false)
  assert.deepEqual(kept.cursor, { year: -43 })
  assert.equal(kept.picks.length, 1)
  const dates = normalizeOverlayPrefs({ layerCursors: { a: { year: 1600 }, b: { year: 2024, month: 2 }, bad: { year: 'late' } } })
  assert.deepEqual(dates.layerCursors, { a: { year: 1600 }, b: { year: 2024, month: 2 } })
})

test('route crossing a historical area or line uses the geometry, even when neither stop is inside', () => {
  const layer = spec({ fields: { name: 'name' } })
  const records = [
    { key: 'area', props: { name: 'Historic district' }, geometry: { type: 'Polygon', coordinates: [[[0.004, -0.001], [0.006, -0.001], [0.006, 0.001], [0.004, 0.001], [0.004, -0.001]]] } },
    { key: 'road', props: { name: 'Trade road' }, geometry: { type: 'LineString', coordinates: [[0.008, -0.001], [0.008, 0.001]] } },
    { key: 'far-road', props: { name: 'Distant road' }, geometry: { type: 'LineString', coordinates: [[0.008, 0.01], [0.008, 0.02]] } },
  ]
  const text = overlayLegLines([{ spec: layer, records, online: false }], [[0, 0], [0.01, 0]], 20, { nearbyMax: 5, routeMax: 5 }).join('\n')
  assert.match(text, /areas along this leg: Historic district/)
  assert.match(text, /lines along this leg: Trade road/)
  assert.doesNotMatch(text, /Distant road/)
})
