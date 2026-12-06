import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(s, c, next) { try { return await next(s, c) } catch (error) {' +
        ' if (s.startsWith(".") && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c); throw error } }',
    ),
)
const { itineraryRegions, polygonProblem, regionChain, regionNeighborhood, regionsAtPoint, regionsNearPolyline, withCustomRegionParents } = await import('../src/layer-regions.ts')
const { buildLayerContext } = await import('../src/layer-context.ts')
const { LayerMapUI } = await import('../src/layer-map.ts')
const { LAYER_STATE_KEY, loadLayerState } = await import('../src/layer-types.ts')
const { layerContextNeedsRefresh, layerContextRevision, loadSettings } = await import('../src/settings.ts')

const box = (id, name, x0, y0, x1, y1, parentId) => ({
  id,
  name,
  parentId,
  polygons: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]],
})

const hold = box('hold', '白漫领 Whiterun Hold', 0, 0, 1, 1)
const town = box('town', '河木镇 Riverwood', 0.4, 0.4, 0.5, 0.5, 'hold')
const tundra = box('tundra', '白漫城苔原 Whiterun Tundra', 0.6, 0.6, 0.7, 0.7)
const regions = [town, hold, tundra]

test('smallest containing region comes first', () => {
  assert.deepEqual(regionsAtPoint(regions, 0.45, 0.45).map((item) => item.region.id), ['town', 'hold'])
})

test('custom polygon rejects crossed or folded edges and accepts an inserted midpoint', () => {
  const points = (pairs) => pairs.map(([x, y]) => ({ x, y }))
  assert.match(polygonProblem(points([[0, 0], [1, 0]])), /三个/)
  assert.match(polygonProblem(points([[0, 0], [1, 1], [1, 0], [0, 1]])), /相交/)
  assert.match(polygonProblem(points([[0, 0], [1, 0], [0.5, 0], [0, 1]])), /重叠/)
  assert.equal(polygonProblem(points([[0, 0], [0.5, 0], [1, 0], [0, 1]])), '')
})

test('custom regions pick the smallest parent containing the entire outline', () => {
  const left = box('left', '西郡', 0, 0, 0.5, 1)
  const right = box('right', '东郡', 0.5, 0, 1, 1)
  const shape = { ...box('custom', '自定义', 0.2, 0.2, 0.4, 0.4), custom: true }
  const crossing = { ...box('cross', '横跨', 0.4, 0.2, 0.6, 0.4), custom: true }
  const areas = withCustomRegionParents([left, right, shape, crossing])
  assert.equal(areas[2].parentId, left.id)
  assert.equal(areas[3].parentId, undefined)
  const afterRemoval = withCustomRegionParents(areas.slice(1))
  assert.equal(afterRemoval.find((region) => region.id === shape.id).parentId, undefined)
  assert.deepEqual(regionChain([left, right, crossing], crossing, 0.45, 0.3), [crossing])
})

test('declared parent is used', () => {
  assert.deepEqual(regionChain(regions, town, 0.45, 0.45).map((r) => r.id), ['town', 'hold'])
})

test('a region without a declared parent falls back to the larger polygon around the point', () => {
  assert.deepEqual(regionChain(regions, tundra, 0.65, 0.65).map((r) => r.id), ['tundra', 'hold'])
})

test('stored Map Genie parent IDs resolve even outside the parent boundary', () => {
  const parent = box('mapgenie-region:hold', 'Hold', 0, 0, 1, 1)
  const child = box('mapgenie-region:town', 'Town', 0.9, 0.9, 1.1, 1.1, 'hold')
  assert.deepEqual(regionChain([child, parent], child, 1.05, 1.05), [child, parent])
})

test('a parent cycle stops instead of looping', () => {
  const a = box('a', 'A', 0, 0, 1, 1, 'b')
  const b = box('b', 'B', 0, 0, 1, 1, 'a')
  assert.deepEqual(regionChain([a, b], a, 0.5, 0.5).map((r) => r.id), ['a', 'b'])
})

test('the position lists neighbors at each area level and keeps radius-only areas separate', () => {
  const district = box('district', '地区', 0, 0, 0.5, 1)
  const nextDistrict = box('next district', '邻地区', 0.5, 0, 1, 1)
  const current = box('current', '小镇', 0.2, 0.2, 0.35, 0.4, district.id)
  const adjacent = box('adjacent', '邻镇', 0.35, 0.2, 0.48, 0.4)
  const corner = box('corner', '只碰角的镇', 0.35, 0.4, 0.45, 0.48)
  const overlay = box('overlay', '边缘重叠的镇', 0.3, 0.2, 0.4, 0.35, district.id)
  const inputs = [district, nextDistrict, current, adjacent, corner, overlay]
  const result = regionNeighborhood(inputs, { x: 0.28, y: 0.33 }, 0.13)
  assert.deepEqual(result.chain, [current, district])
  assert.deepEqual(result.adjacent, [{ area: current, neighbors: [adjacent] }, { area: district, neighbors: [nextDistrict] }])
  assert.deepEqual(result.nearby, [corner, overlay])
  assert.deepEqual(regionNeighborhood(inputs, { x: 0.85, y: 0.5 }, 0).adjacent,
    [{ area: nextDistrict, neighbors: [district] }])
})

test('an unassigned point still lists areas inside its radius', () => {
  const area = box('area', '区域', 0.5, 0.5, 0.7, 0.7)
  const result = regionNeighborhood([area], { x: 0.4, y: 0.6 }, 0.11)
  assert.deepEqual(result.adjacent, [])
  assert.deepEqual(result.nearby, [area])
})

test('nearest follows the boundary while directions stay relative to the containing area', () => {
  const current = box('town', '河谷镇', 0.2, 0.4, 0.4, 0.6)
  const east = box('east', '邻溪镇', 0.4, 0.4, 1, 0.6)
  const west = box('west', '西镇', 0.1, 0.4, 0.2, 0.6)
  const farm = box('farm', '牧场', 0.22, 0.63, 0.28, 0.68)
  const panel = Object.assign(Object.create(LayerMapUI.prototype), {
    pkg: { kind: 'image', width: 100, height: 100, regions: [current, east, west, farm] },
    regionLabelCache: new Map(),
    nearbyRadiusMapUnits: () => 0.2,
  })
  const nearEast = panel.buildNearbyAreas({ x: 0.39, y: 0.5 })
  assert.equal(nearEast.relativeTo, '河谷镇')
  assert.deepEqual(nearEast.adjacent[0].neighbors, [
    { name: '邻溪镇', direction: 'E', nearest: true },
    { name: '西镇', direction: 'W', nearest: undefined },
  ])
  assert.equal(nearEast.withinRadius[0].direction, 'S')
  const nearWest = panel.buildNearbyAreas({ x: 0.21, y: 0.5 })
  assert.equal(nearWest.adjacent[0].neighbors.find((item) => item.nearest)?.name, '西镇')
  assert.equal(nearWest.withinRadius[0].direction, 'S')
})

test('nearest edge honors the map aspect ratio and closes unclosed rings', () => {
  const current = box('town', 'Town', 0.3, 0.3, 0.6, 0.6)
  const east = box('east', 'East', 0.6, 0.3, 0.8, 0.6)
  east.polygons[0].pop()
  const south = box('south', 'South', 0.3, 0.6, 0.6, 0.8)
  const regions = [current, east, south]
  const point = { x: 0.5, y: 0.55 }
  assert.equal(regionNeighborhood(regions, point, 0).nearest?.id, 'south')
  assert.equal(regionNeighborhood(regions, point, 0, 3).nearest?.id, 'east')
})

test('itinerary range finds crossed and nearby polygons along the actual bent route', () => {
  const crossing = box('crossing', 'Crossing', 0.3, 0.49, 0.4, 0.51)
  const near = box('near', 'Near', 0.5, 0.53, 0.6, 0.55)
  const far = box('far', 'Far', 0.5, 0.57, 0.6, 0.59)
  const chord = box('chord', 'Chord', 0.3, 0.29, 0.4, 0.31)
  const points = [{ x: 0.1, y: 0.3 }, { x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }, { x: 0.9, y: 0.3 }]
  const options = [hold, crossing, near, far, chord]
  assert.deepEqual(regionsNearPolyline(options, points, 0.04).map((region) => region.id), ['hold', 'crossing', 'near'])
  assert.deepEqual(regionsNearPolyline(options, points, 0.04, 2).map((region) => region.id), ['hold', 'crossing'])
})

test('a region with multiple rings appears once, including when the route touches its closing edge', () => {
  const region = {
    id: 'area', name: 'Area',
    polygons: [
      [[0.3, 0.3], [0.5, 0.3], [0.5, 0.6], [0.3, 0.6]],
      [[0.4, 0.4], [0.6, 0.4], [0.6, 0.5], [0.4, 0.5]],
    ],
  }
  const start = { x: 0, y: 0.45 }
  assert.deepEqual(regionsNearPolyline([region], [start, { x: 0.3, y: 0.45 }], 0), [region])
  assert.deepEqual(regionsNearPolyline([region], [start, { x: 0.8, y: 0.45 }], 0), [region])
})

const west = box('west', 'West Hold', 0, 0, 0.5, 1)
const east = box('east', 'East Hold', 0.5, 0, 1, 1)
const westTown = box('west-town', 'West Town', 0.3, 0.2, 0.4, 0.3, west.id)
const eastTown = box('east-town', 'East Town', 0.65, 0.2, 0.75, 0.3)
const holds = [west, east, westTown, eastTown]
const path = (...points) => points.map(([x, y]) => ({ x, y }))
const listedAreas = (legs, radius = 0) => itineraryRegions(holds, legs, radius).map((leg) => leg.map((r) => r.id))

test('a single-hold route shows local areas, even when the POI band overlaps the next hold', () => {
  assert.deepEqual(listedAreas([path([0.1, 0.25], [0.48, 0.25])], 0.1), [[westTown.id]])
  assert.deepEqual(listedAreas([path([0.55, 0.25], [0.9, 0.25])]), [[eastTown.id]])
})

test('the actual bend can leave and re-enter its starting hold even with both stops inside', () => {
  assert.deepEqual(listedAreas([path([0.2, 0.4], [0.7, 0.4], [0.2, 0.6])]), [[west.id, east.id]])
  assert.deepEqual(listedAreas([path([0.1, 0.25], [0.9, 0.25])]), [[west.id, east.id, westTown.id, eastTown.id]])
})

test('tangency and travel along a boundary do not count as changing holds', () => {
  assert.deepEqual(listedAreas([path([0.2, 0.4], [0.5, 0.45], [0.5, 0.6], [0.2, 0.6])]), [[]])
})

test('a change at a waypoint is only listed on the leg entering the next hold', () => {
  assert.deepEqual(listedAreas([
    path([0.2, 0.6], [0.5, 0.6]),
    path([0.5, 0.6], [0.7, 0.6]),
    path([0.7, 0.6], [0.9, 0.6]),
  ]), [[], [west.id, east.id], []])
})

test('AI text names the enclosing areas and area notes', () => {
  const text = buildLayerContext({
    version: 1,
    context: {
      mapName: 'Skyrim',
      position: { x: 0.45, y: 0.45, region: '河木镇 Riverwood', regionParents: ['白漫领 Whiterun Hold'] },
      areaNotes: [{ name: '白漫领 Whiterun Hold', text: '内战前线' }],
      updatedAt: 1,
    },
  })
  assert.match(text, /Area: 河木镇 Riverwood \(in 白漫领 Whiterun Hold\)/)
  assert.match(text, /Area note \(白漫领 Whiterun Hold\): 内战前线/)
})

test('POI area chains keep the immediate parent and omit only the map-wide name', () => {
  const map = box('map', '整张地图', 0, 0, 1, 1)
  const district = box('west', '西郡', 0, 0, 0.6, 0.8, map.id)
  const town = box('town', '河谷镇', 0.2, 0.2, 0.4, 0.4, district.id)
  const coast = box('coast', '外海', 0.75, 0, 1, 0.45)
  const panel = Object.assign(Object.create(LayerMapUI.prototype), {
    pkg: { name: ' 整张地图 ', regions: [map, district, town] },
    markerRegionCache: new Map(),
  })
  assert.deepEqual(panel.poiAreaNames({ id: 'inn', x: 0.3, y: 0.3 }), ['河谷镇', '西郡'])
  assert.deepEqual(panel.poiAreaNames({ id: 'road', x: 0.55, y: 0.5 }), ['西郡'])
  assert.deepEqual(panel.poiAreaNames({ id: 'boundary', x: 0.61, y: 0.6, regionId: district.id }), ['西郡'])
  assert.equal(panel.poiAreaNames({ id: 'only-map', x: 0.9, y: 0.9 }), undefined)
  panel.pkg = { name: '区域地图', regions: [coast] }
  assert.deepEqual(panel.poiAreaNames({ id: 'pier', x: 0.85, y: 0.2 }), ['外海'])
  assert.equal(panel.poiAreaNames({ id: 'outside', x: 0.1, y: 0.9 }), undefined)
})

test('nearby and itinerary POI areas survive chat reload without shortening my position', () => {
  const settings = loadSettings({})
  const saved = {
    version: 1,
    packageId: 'map',
    context: {
      mapName: '整张地图',
      aiRevision: layerContextRevision(settings),
      position: { x: 0.3, y: 0.3, region: '河谷镇', regionParents: ['西郡', '整张地图'] },
      nearby: [
        { id: 'inn', name: '河边旅店', x: 0.31, y: 0.3, direction: 'E', distancePercent: 1, areaNames: ['河谷镇', '西郡'] },
        { id: 'pier', name: '旧码头', x: 0.32, y: 0.3, direction: 'E', distancePercent: 2 },
      ],
      nearbyScope: 'radius',
      itinerary: {
        start: '起点', destination: '终点', total: '5 格', stops: ['起点', '终点'],
        legs: [{ from: '起点', to: '终点', distance: '5 格',
          pois: [{ name: '山脚哨站', areaNames: ['山脚村', '东郡'], note: '附近有水' }] }],
      },
    },
  }
  const state = loadLayerState({ chatMetadata: { [LAYER_STATE_KEY]: saved } })
  const text = buildLayerContext(state)
  assert.match(text, /^My position: .* · Area: 河谷镇 \(in 西郡 · 整张地图\)$/m)
  assert.match(text, /^- 河边旅店 — 1.00% · E · Area: 河谷镇-西郡$/m)
  assert.match(text, /^- 旧码头 — 2.00% · E$/m)
  assert.match(text, /^   - 山脚哨站 · Area: 山脚村-东郡\n     Note: 附近有水$/m)
  assert.equal(layerContextNeedsRefresh(state, settings), false)
  state.context.aiRevision = state.context.aiRevision.replace(/^[^:]+:/, '3:')
  assert.equal(layerContextNeedsRefresh(state, settings), true)
})

test('saved neighboring regions stay above nearby POIs in the AI text', () => {
  const settings = loadSettings({})
  const saved = {
    version: 1,
    packageId: 'map',
    context: {
      mapName: '测试地图',
      aiRevision: layerContextRevision(settings),
      nearbyAreas: {
        relativeTo: '河谷镇',
        adjacent: [
          { area: '河谷镇', neighbors: [{ name: '邻溪镇', direction: 'E', nearest: true }] },
          { area: '西郡', neighbors: [{ name: '东郡', direction: 'NE' }] },
        ],
        withinRadius: [{ name: '牧场', direction: 'SW' }],
      },
      nearby: [{ id: 'inn', name: '河边旅店', x: 0.3, y: 0.5, direction: 'E', distancePercent: 2 }],
      nearbyScope: 'radius',
    },
  }
  const state = loadLayerState({ chatMetadata: { [LAYER_STATE_KEY]: saved } })
  assert.equal(layerContextNeedsRefresh(state, settings), false)
  assert.match(buildLayerContext(state),
    /Nearby regions \(directions relative to 河谷镇\):\n- Bordering 河谷镇: 邻溪镇 \(E, nearest\)\n- Bordering 西郡: 东郡 \(NE\)\n- Other regions within radius: 牧场 \(SW\)\nNearby \(nearest 1, within radius\):\n- 河边旅店/)
  const older = loadLayerState({ chatMetadata: { [LAYER_STATE_KEY]: {
    ...saved, context: { ...saved.context, aiRevision: saved.context.aiRevision.replace(/^[^:]+:/, '2:'),
      nearbyAreas: { adjacent: [{ area: '河谷镇', neighbors: ['邻溪镇'] }], withinRadius: ['牧场'] } },
  } } })
  assert.equal(layerContextNeedsRefresh(older, settings), true)
  assert.match(buildLayerContext(older), /- Bordering 河谷镇: 邻溪镇\n/)
})

test('a ticked area elsewhere is sent as another area note', () => {
  const text = buildLayerContext({
    version: 1,
    context: {
      mapName: 'Skyrim',
      areaNotes: [
        { name: '白漫领 Whiterun Hold', text: '内战前线' },
        { name: '裂谷城 Riften', text: '盗贼公会', other: true },
      ],
      updatedAt: 1,
    },
  })
  assert.match(text, /^Area note \(白漫领 Whiterun Hold\): 内战前线\nOther area note \(裂谷城 Riften\): 盗贼公会$/m)
})

test('itinerary areas and optional notes survive reloading the chat context', () => {
  const leg = { from: 'Start', to: 'End', distance: '5 格', pois: [] }
  const state = loadLayerState({
    chatMetadata: { [LAYER_STATE_KEY]: {
      version: 1,
      context: {
        mapName: 'Skyrim',
        itinerary: {
          start: 'Start', destination: 'End', total: '5 格', stops: ['Start', 'End'],
          legs: [{ ...leg, areas: [
            { name: '河木镇', note: '伐木场' },
            { name: '白漫领' },
            { name: '白漫城', note: 123 },
            null,
          ] }],
        },
      },
    } },
  })
  assert.match(buildLayerContext(state), /Areas in range:\n   - 河木镇 · note: 伐木场\n   - 白漫领\n   - 白漫城\n/)
})
