/**
 * Questions asked of loaded overlay records: what is in the current time window, what is
 * near me, which shapes contain me. Pure functions shared by file and online layers.
 */
import type { Geometry, Position } from 'geojson'
import { direction } from './context'
import { haversine } from './geo'
import { layerHasTime, overlaps, timeModeOf } from './overlay-time'
import type { OverlayRecord, OverlaySpec, OverlayTimeSpan } from './overlay-types'
import { isEmptyValue } from './overlay-detect'
import { recordTitle } from './overlay-fields'

export type LatLng = { lat: number; lng: number }

/**
 * Records shown for a window (OGC API Features rule: a record matches when its time overlaps
 * the window; records without a time match too unless the layer hides them). "Accumulate"
 * keeps every record that started before the window ends (QGIS temporal setting).
 */
export function recordsInWindow(spec: OverlaySpec, records: OverlayRecord[], window: OverlayTimeSpan | undefined): OverlayRecord[] {
  if (!layerHasTime(spec)) return records
  const showUndated = (spec.time?.undated ?? 'show') === 'show'
  const accumulate = timeModeOf(spec) === 'instant' && !!spec.time?.accumulate
  return records.filter((record) => {
    if (!record.time) return showUndated
    if (spec.timeRange && !overlaps(record.time, spec.timeRange)) return false
    if (!window) return true
    return accumulate ? record.time.start < window.end : overlaps(record.time, window)
  })
}

function pointOfGeometry(geometry: Geometry | null): Position | null {
  if (!geometry) return null
  if (geometry.type === 'Point') return geometry.coordinates
  if (geometry.type === 'MultiPoint') return geometry.coordinates[0] ?? null
  return null
}

/** Metres from a point to a segment, using a local equirectangular projection. */
function segmentDistance(p: LatLng, a: Position, b: Position): number {
  const k = Math.cos((p.lat * Math.PI) / 180) * 111320
  const ax = (a[0] - p.lng) * k, ay = (a[1] - p.lat) * 110540
  const bx = (b[0] - p.lng) * k, by = (b[1] - p.lat) * 110540
  const dx = bx - ax, dy = by - ay
  const t = dx || dy ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy))) : 0
  return Math.hypot(ax + t * dx, ay + t * dy)
}

function lineDistance(p: LatLng, lines: Position[][]): number {
  let best = Infinity
  for (const line of lines) for (let i = 1; i < line.length; i++) best = Math.min(best, segmentDistance(p, line[i - 1], line[i]))
  return best
}

function ringContains(ring: Position[], p: LatLng): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j]
    if ((yi > p.lat) !== (yj > p.lat) && p.lng < ((xj - xi) * (p.lat - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function polygons(geometry: Geometry | null): Position[][][] {
  if (!geometry) return []
  if (geometry.type === 'Polygon') return [geometry.coordinates]
  if (geometry.type === 'MultiPolygon') return geometry.coordinates
  if (geometry.type === 'GeometryCollection') return geometry.geometries.flatMap(polygons)
  return []
}

function lines(geometry: Geometry | null): Position[][] {
  if (!geometry) return []
  if (geometry.type === 'LineString') return [geometry.coordinates]
  if (geometry.type === 'MultiLineString') return geometry.coordinates
  if (geometry.type === 'GeometryCollection') return geometry.geometries.flatMap(lines)
  return []
}

export function containsPoint(geometry: Geometry | null, p: LatLng): boolean {
  return polygons(geometry).some(([outer, ...holes]) => !!outer && ringContains(outer, p) && !holes.some((hole) => ringContains(hole, p)))
}

export type NearRecord = { record: OverlayRecord; distance: number; direction: string }

/** Point records within the radius, nearest first. */
export function pointsWithin(records: OverlayRecord[], center: LatLng, radiusM: number): NearRecord[] {
  const result: NearRecord[] = []
  for (const record of records) {
    const point = pointOfGeometry(record.geometry)
    if (!point) continue
    const distance = haversine(center.lat, center.lng, point[1], point[0])
    if (distance <= radiusM) result.push({ record, distance, direction: direction(center, { lat: point[1], lng: point[0] }) })
  }
  return result.sort((a, b) => a.distance - b.distance)
}

export function shapesContaining(records: OverlayRecord[], center: LatLng): OverlayRecord[] {
  return records.filter((record) => containsPoint(record.geometry, center))
}

export function linesWithin(records: OverlayRecord[], center: LatLng, radiusM: number): Array<{ record: OverlayRecord; distance: number }> {
  return records
    .map((record) => ({ record, distance: lineDistance(center, lines(record.geometry)) }))
    .filter((item) => item.distance <= radiusM)
    .sort((a, b) => a.distance - b.distance)
}

export function geometryDistance(geometry: Geometry | null, point: LatLng): number {
  if (!geometry) return Infinity
  if (geometry.type === 'GeometryCollection') return Math.min(Infinity, ...geometry.geometries.map((part) => geometryDistance(part, point)))
  if (geometry.type === 'Point') return haversine(point.lat, point.lng, geometry.coordinates[1], geometry.coordinates[0])
  if (geometry.type === 'MultiPoint') {
    return geometry.coordinates.reduce((distance, [lng, lat]) => Math.min(distance, haversine(point.lat, point.lng, lat, lng)), Infinity)
  }
  if (containsPoint(geometry, point)) return 0
  return lineDistance(point, [...lines(geometry), ...polygons(geometry).flat()])
}

export function geometryIntersectsBox(geometry: Geometry | null, box: { west: number; south: number; east: number; north: number }): boolean {
  if (!geometry) return false
  if (geometry.type === 'GeometryCollection') return geometry.geometries.some((part) => geometryIntersectsBox(part, box))
  const inside = ([x, y]: Position) => x >= box.west && x <= box.east && y >= box.south && y <= box.north
  if (geometry.type === 'Point') return inside(geometry.coordinates)
  if (geometry.type === 'MultiPoint') return geometry.coordinates.some(inside)
  // A segment intersects the rectangle if the allowed portions on each axis overlap.
  const crosses = (a: Position, b: Position) => {
    let from = 0
    let to = 1
    for (const [axis, low, high] of [[0, box.west, box.east], [1, box.south, box.north]]) {
      const delta = b[axis] - a[axis]
      if (delta === 0) {
        if (a[axis] < low || a[axis] > high) return false
        continue
      }
      const start = (low - a[axis]) / delta
      const end = (high - a[axis]) / delta
      from = Math.max(from, Math.min(start, end))
      to = Math.min(to, Math.max(start, end))
      if (to < from) return false
    }
    return true
  }
  return containsPoint(geometry, { lat: box.south, lng: box.west })
    || [...lines(geometry), ...polygons(geometry).flat()].some((line) =>
      line.some((point, index) => inside(point) || index > 0 && crosses(line[index - 1], point)))
}

/** Category counts, largest first; at most `max` named entries plus the rest summed. */
export function topCategories(counts: Array<[string, number]>, max: number): { top: Array<[string, number]>; other: number } {
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  return { top: sorted.slice(0, max), other: sorted.slice(max).reduce((sum, [, n]) => sum + n, 0) }
}

export function countBy(records: OverlayRecord[], field: string | undefined): Array<[string, number]> {
  if (!field) return []
  const counts = new Map<string, number>()
  for (const record of records) {
    const raw = record.props[field]
    const value = isEmptyValue(raw) ? '(空)' : String(raw)
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  return [...counts]
}

/** Short label of a record (its title columns, else name/category, else its row). */
export function recordLabel(spec: OverlaySpec, record: Pick<OverlayRecord, 'key' | 'props' | 'row'>): string {
  return recordTitle(spec, record)
}
