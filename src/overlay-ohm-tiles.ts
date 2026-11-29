import type { Feature } from 'geojson'
import type { ExpressionSpecification, FilterSpecification } from 'maplibre-gl'
import type { OverlayRecord, OverlaySpec, OverlayTimeSpan } from './overlay-types'

export const OHM_ADMIN_TILES = 'https://vtiles.openhistoricalmap.org/maps/ohm_admin/{z}/{x}/{y}'
export const OHM_TILES = 'https://vtiles.openhistoricalmap.org/maps/ohm/{z}/{x}/{y}.pbf'

// General tileset layers. Boundaries and settlements are available at regional scales,
// with streets and individual sites added by the tileset at closer zooms.
export const OHM_PARTS = [
  ['boundaries', 'fill'],
  ['land_ohm_lines', 'line'],
  ['place_areas', 'fill'],
  ['landuse_areas', 'fill'],
  ['other_areas', 'fill'],
  ['amenity_areas', 'fill'],
  ['buildings', 'fill'],
  ['transport_lines', 'line'],
  ['land_ohm_centroids', 'circle'],
  ['place_points_centroids', 'circle'],
  ['landuse_points_centroids', 'circle'],
  ['other_points_centroids', 'circle'],
  ['amenity_points_centroids', 'circle'],
  ['buildings_points_centroids', 'circle'],
] as const

export function ohmTileFilter(spec: OverlaySpec, window?: OverlayTimeSpan): FilterSpecification {
  const dated: ExpressionSpecification = ['any', ['has', 'start_decdate'], ['has', 'end_decdate']]
  const overlaps = (span: OverlayTimeSpan): ExpressionSpecification => ['all',
    ['any', ['!', ['has', 'start_decdate']], ['<', ['number', ['get', 'start_decdate']], span.end]],
    ['any', ['!', ['has', 'end_decdate']], ['>=', ['number', ['get', 'end_decdate']], span.start]],
  ]
  const filters: ExpressionSpecification[] = [dated]
  if (spec.timeRange) filters.push(overlaps(spec.timeRange))
  if (window) filters.push(overlaps(window))
  const inTime: ExpressionSpecification = ['all', ...filters]
  if ((spec.time?.undated ?? 'show') === 'hide') return inTime
  return ['any', inTime, ['all', ['!', dated], ['has', 'name']]]
}

/** Tile features contain simplified geometry and fewer fields than the detail API. */
export function ohmTileRecord(feature: Feature, sourceLayer: string): OverlayRecord | undefined {
  const p = feature.properties
  if (!p || !feature.geometry || !Number.isSafeInteger(p.osm_id) || !p.osm_id) return undefined
  // Negative IDs are relations. A positive centroid ID can refer to either a node or a way.
  const kind = p.osm_id < 0 ? 'relation' : feature.geometry.type !== 'Point' ? 'way' : undefined
  const key = kind ? `${kind}/${Math.abs(p.osm_id)}` : `tile:${sourceLayer}:${p.osm_id}`
  const start = p.start_decdate ?? -Infinity
  const end = p.end_decdate ?? Infinity
  const category = sourceLayer === 'boundaries' ? '历史区域' : p.type || p.class || '历史要素'
  return {
    key,
    geometry: feature.geometry,
    props: {
      id: key,
      name: p.name_zh || p.name || p.name_en || category,
      category,
      wikidata: p.wikidata,
      wikipedia: p.wikipedia,
      start_date: p.start_date,
      end_date: p.end_date,
      ...(kind ? { source_url: `https://www.openhistoricalmap.org/${key}` } : {}),
    },
    ...(start < end && (Number.isFinite(start) || Number.isFinite(end)) ? { time: { start, end } } : {}),
  }
}
