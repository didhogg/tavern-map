import type { Feature, FeatureCollection, MultiPolygon, Point, Polygon, Position } from 'geojson'
import type { GeoJSONSource, Map as MapLibreMap, PointLike } from 'maplibre-gl'
import { colorFor } from './layer-import'
import type { Hoi4Event, Hoi4Prefs, Hoi4State } from './hoi4'

type StateFeature = Feature<Point | Polygon | MultiPolygon, { stateId: number }>
export type Hoi4MapIdentity = { version: 1; playsetId: string; mapId: string; source: string }
type StateMap = { features: StateFeature[]; points: Map<number, [number, number]>; regions: Map<number, StateFeature> }
type DrawOptions = Pick<Hoi4Prefs, 'territory' | 'markers' | 'opacity' | 'colorBy'>
const STATE_SOURCE = 'tm-hoi4-states'
const EVENT_SOURCE = 'tm-hoi4-events'
const FILL = 'tm-hoi4-fill'
const BORDER = 'tm-hoi4-border'
const POINT = 'tm-hoi4-point'
const EVENT = 'tm-hoi4-event'
const EMPTY = { type: 'FeatureCollection', features: [] } as const
const NO_STATES: Hoi4State[] = []

/** Optional GeoJSON foreign member for linking a file layer to the current HOI4 playset. */
export function readHoi4MapIdentity(value: unknown): Hoi4MapIdentity | undefined {
  const file = value as { tavernMapHoi4?: unknown; crs?: unknown; features?: unknown[] } | null
  if (!file || file.tavernMapHoi4 === undefined) return
  const identity = file.tavernMapHoi4 as Partial<Hoi4MapIdentity> | null
  if (identity?.version !== 1 || typeof identity.playsetId !== 'string' || !identity.playsetId.trim() ||
      typeof identity.mapId !== 'string' || !identity.mapId.trim() ||
      typeof identity.source !== 'string' || !identity.source.trim()) {
    throw new Error('HOI4 地图缺少有效的版本、战役配置、地图编号或坐标来源')
  }
  if (file.crs !== undefined) throw new Error('HOI4 地图请先导出为 WGS 84 经纬度 GeoJSON')
  const map = readStateMap(value)
  if (!map.features.length || map.features.length !== file.features?.length) {
    throw new Error('HOI4 地图包含无效州编号或坐标，请检查 Feature.id、stateId 和几何')
  }
  return { version: 1, playsetId: identity.playsetId, mapId: identity.mapId, source: identity.source }
}

function position(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 && Number.isFinite(value[0]) && Number.isFinite(value[1]) &&
    Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90
}

function polygon(value: unknown): value is Position[][] {
  return Array.isArray(value) && value.length > 0 && value.every((ring) => Array.isArray(ring) && ring.length >= 4 &&
    ring.every(position) && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1])
}

export function readStateMap(value: unknown): StateMap {
  const collection = value as { type?: string; features?: unknown[] } | null
  if (collection?.type !== 'FeatureCollection' || !Array.isArray(collection.features) || collection.features.length > 50_000) {
    throw new Error('游戏地图格式无效')
  }
  const points = new Map<number, [number, number]>()
  const regions = new Map<number, StateFeature>()
  const features: StateFeature[] = []
  for (const item of collection.features) {
    const input = item as { type?: string; id?: number; properties?: { stateId?: number }; geometry?: {
      type?: string; coordinates?: unknown
    } } | null
    const id = input?.properties?.stateId
    if (input?.type !== 'Feature' || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || input.id !== id) continue
    const geom = input.geometry
    if (!geom) continue
    const coordinates = geom.coordinates
    let geometry: StateFeature['geometry']
    if (geom.type === 'Point' && position(coordinates)) {
      geometry = { type: 'Point', coordinates }
      if (!points.has(id)) points.set(id, coordinates)
    } else if (geom.type === 'Polygon' && polygon(coordinates)) {
      geometry = { type: 'Polygon', coordinates }
    } else if (geom.type === 'MultiPolygon' && Array.isArray(coordinates) && coordinates.length && coordinates.every(polygon)) {
      geometry = { type: 'MultiPolygon', coordinates }
    } else continue
    const feature: StateFeature = { type: 'Feature', properties: { stateId: id }, geometry }
    if (geometry.type !== 'Point') regions.set(id, feature)
    features.push(feature)
  }
  if (collection.features.length && !features.length) throw new Error('游戏地图没有有效的州坐标')
  return { features, points, regions }
}

function color(tag: string | null | undefined): string {
  if (!tag) return '#686c76'
  let hash = 0
  for (const char of tag) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return colorFor(hash % 192)
}

export class Hoi4Map {
  geometry: StateMap | null = null
  private stateData: FeatureCollection = { ...EMPTY, features: [] }
  private eventData: FeatureCollection = { ...EMPTY, features: [] }
  private lastStates: Hoi4State[] = NO_STATES
  private lastGeometry: StateMap | null = null
  private lastColor: Hoi4Prefs['colorBy'] | null = null
  private readonly map: () => MapLibreMap | null

  constructor(map: () => MapLibreMap | null) { this.map = map }

  update(states: Hoi4State[] | undefined, events: Hoi4Event[], options: DrawOptions): void {
    const map = this.map()
    if (!map) return
    states ??= NO_STATES
    const stateChanged = this.lastStates !== states || this.lastGeometry !== this.geometry || this.lastColor !== options.colorBy
    if (stateChanged) {
      this.lastGeometry = this.geometry
      this.lastStates = states
      this.lastColor = options.colorBy
      const byId = new Map(states.map((state) => [state.id, state]))
      this.stateData = { type: 'FeatureCollection', features: (this.geometry?.features ?? []).map((feature) => ({
        ...feature, properties: { ...feature.properties, color: color(byId.get(feature.properties.stateId)?.[options.colorBy]) },
      })) }
    }
    const features: Feature<Point>[] = events.flatMap((event) => {
      const point = this.eventPoint(event)
      return point ? [{ type: 'Feature', properties: { seq: event.seq }, geometry: { type: 'Point', coordinates: point } }] : []
    })
    const eventChanged = features.length !== this.eventData.features.length || features.some((feature, index) => {
      const previous = this.eventData.features[index]
      const coords = previous?.geometry.type === 'Point' ? previous.geometry.coordinates : []
      return previous?.properties?.seq !== feature.properties?.seq ||
        feature.geometry.coordinates[0] !== coords[0] || feature.geometry.coordinates[1] !== coords[1]
    })
    if (eventChanged) this.eventData = { type: 'FeatureCollection', features }
    if (map.getSource(STATE_SOURCE)) {
      if (stateChanged) (map.getSource(STATE_SOURCE) as GeoJSONSource).setData(this.stateData)
    } else if (this.stateData.features.length) {
      map.addSource(STATE_SOURCE, { type: 'geojson', data: this.stateData })
      const before = map.getLayer('tm-poi-point') ? 'tm-poi-point' : undefined
      map.addLayer({ id: FILL, source: STATE_SOURCE, type: 'fill',
        filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': ['get', 'color'], 'fill-opacity': options.opacity / 100 },
      }, before)
      map.addLayer({ id: BORDER, source: STATE_SOURCE, type: 'line',
        filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'line-color': ['get', 'color'], 'line-width': 2 },
      }, before)
      map.addLayer({ id: POINT, source: STATE_SOURCE, type: 'circle',
        filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-color': ['get', 'color'], 'circle-radius': 5, 'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5 },
      }, before)
    }
    if (map.getSource(EVENT_SOURCE)) {
      if (eventChanged) (map.getSource(EVENT_SOURCE) as GeoJSONSource).setData(this.eventData)
    } else if (this.eventData.features.length) {
      map.addSource(EVENT_SOURCE, { type: 'geojson', data: this.eventData })
      map.addLayer({ id: EVENT, source: EVENT_SOURCE, type: 'circle',
        paint: { 'circle-color': '#2b464c', 'circle-radius': 7, 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 },
      })
    }
    for (const id of [FILL, BORDER, POINT, EVENT]) {
      if (!map.getLayer(id)) continue
      const visibility = (id === EVENT ? options.markers : options.territory) ? 'visible' : 'none'
      if (map.getLayoutProperty(id, 'visibility') !== visibility) map.setLayoutProperty(id, 'visibility', visibility)
    }
    if (map.getLayer(FILL) && map.getPaintProperty(FILL, 'fill-opacity') !== options.opacity / 100) {
      map.setPaintProperty(FILL, 'fill-opacity', options.opacity / 100)
    }
  }

  eventPoint(event: Hoi4Event): [number, number] | undefined {
    return event.stateIds.length === 1 ? this.geometry?.points.get(event.stateIds[0]!) : undefined
  }

  locateEvent(event: Hoi4Event): void {
    const center = this.eventPoint(event)
    if (center) this.map()?.easeTo({ center, zoom: 7 })
  }

  canLocateState(id: number): boolean {
    return !!(this.geometry?.points.has(id) || this.geometry?.regions.has(id))
  }

  locateState(id: number): void {
    const map = this.map()
    if (!map) return
    const center = this.geometry?.points.get(id)
    if (center) {
      map.easeTo({ center, zoom: 6 })
      return
    }
    const geometry = this.geometry?.regions.get(id)?.geometry
    if (!geometry || geometry.type === 'Point') return
    const bounds: [number, number, number, number] = [180, 90, -180, -90]
    const rings = geometry.type === 'Polygon' ? [geometry.coordinates[0]!] : geometry.coordinates.map((part) => part[0]!)
    for (const ring of rings) for (const [x, y] of ring) {
      bounds[0] = Math.min(bounds[0], x)
      bounds[1] = Math.min(bounds[1], y)
      bounds[2] = Math.max(bounds[2], x)
      bounds[3] = Math.max(bounds[3], y)
    }
    map.fitBounds(bounds, { padding: 35, maxZoom: 8 })
  }

  hit(point: PointLike): { event?: number; state?: number } | undefined {
    const map = this.map()
    const layers = [EVENT, POINT, FILL].filter((id) => map?.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none')
    if (!map || !layers.length) return undefined
    const hits = map.queryRenderedFeatures(point, { layers })
    const feature = hits.find((item) => item.layer.id === EVENT) ?? hits[0]
    if (!feature) return undefined
    return feature.layer.id === EVENT ? { event: Number(feature.properties.seq) } : { state: Number(feature.properties.stateId) }
  }
}
