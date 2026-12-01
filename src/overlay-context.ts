/**
 * Overlay lines for the AI scene block. Overlay records are treated like nearby places:
 * they use the real map's nearby radius and itinerary corridor, and each layer gets its
 * own small section with its own limit (the layer's own setting, else the real map's).
 * Online counts come from the service; when they are not available the text says so.
 */
import { SCENE_HEADER, worldCoords } from './context'
import { formatDistance } from './geo'
import { isEmptyValue } from './overlay-detect'
import { fieldLabel, fillTemplate, recordTitle, shownFields } from './overlay-fields'
import { layerHasTime, timeText } from './overlay-time'
import { countBy, linesWithin, pointsWithin, shapesContaining, shapeDistanceToPath, topCategories, type LatLng } from './overlay-query'
import type { NearbyResult } from './overlay-sources'
import type { OverlayRecord, OverlaySpec, OverlayTimeSpan } from './overlay-types'
import type { RoutePoi } from './types'
import { assignRoutePoisToSteps } from './poi'

export const CATEGORY_MAX = 8

export type OverlayLayerContext = {
  spec: OverlaySpec
  /** Records loaded and inside the current time window. */
  records: OverlayRecord[]
  around?: OverlayRecord[]
  online: boolean
  timeLabel?: string
  window?: OverlayTimeSpan
  /** Service-side counts around me (online layers). */
  nearby?: NearbyResult | 'loading' | 'unavailable'
}

export type OverlayLimits = { nearbyMax: number; routeMax: number }

const clean = (value: unknown) => String(value).replace(/\s+/g, ' ').trim()

function header(spec: OverlaySpec, timeLabel?: string): string {
  return `[Overlay: ${clean(spec.name)}${timeLabel && layerHasTime(spec) ? ` · ${timeLabel}` : ''}]`
}

function hasPoints(records: OverlayRecord[]): boolean {
  return records.some((record) => record.geometry?.type === 'Point' || record.geometry?.type === 'MultiPoint')
}

/** One record as a list line: title, the columns ticked for lists, then distance. */
export function recordLine(spec: OverlaySpec, record: OverlayRecord, tail: string): string {
  const templated = spec.templates?.ai ? fillTemplate(spec.templates.ai, record.props) : ''
  if (templated) return [templated, tail].filter(Boolean).map(clean).join(' · ')
  const extra = shownFields(spec, record.props, 'list').filter(([, value]) => !/^https?:\/\//i.test(value)).map(([label, value]) => `${label} ${value}`)
  return [recordTitle(spec, record), ...extra, tail].filter(Boolean).map(clean).join(' · ')
}

function categoryLine(spec: OverlaySpec, counts: Array<[string, number]>, indent: string): string | undefined {
  if (!spec.fields.category || !counts.length) return undefined
  const { top, other } = topCategories(counts, CATEGORY_MAX)
  return `${indent}by ${clean(fieldLabel(spec, spec.fields.category))}: ${top.map(([name, n]) => `${clean(name)} ${n}`).join(' · ')}${other ? ` · other ${other}` : ''}`
}

/** Sections that go right after the real map's nearby places. */
export function overlayNearbyLines(layers: OverlayLayerContext[], center: LatLng | null, radiusM: number, limits: OverlayLimits): string[] {
  const lines: string[] = []
  for (const layer of layers) {
    const { spec, timeLabel, window } = layer
    const records = layer.around ?? layer.records
    const head = header(spec, timeLabel)
    if (!center) { lines.push(`${head} ${records.length} records shown (no position set)`); continue }
    const max = spec.display.nearbyMax ?? limits.nearbyMax
    const radius = formatDistance(radiusM)
    let wrote = false
    if (layer.online || hasPoints(records)) {
      const near = pointsWithin(records, center, radiusM)
      let total: string
      let counts: Array<[string, number]>
      if (layer.online && layer.nearby && typeof layer.nearby === 'object') {
        total = `${layer.nearby.total} records`
        counts = layer.nearby.byCategory
      } else if (layer.online && layer.nearby) {
        total = layer.nearby === 'loading' ? '(online data loading)' : '(online data unavailable)'
        counts = []
      } else {
        total = `${near.length} records`
        counts = countBy(near.map((item) => item.record), spec.fields.category)
      }
      lines.push(`${head} within ${radius}: ${total}`)
      const byCategory = categoryLine(spec, counts, '  ')
      if (byCategory) lines.push(byCategory)
      for (const { record, distance, direction } of near.slice(0, max)) {
        lines.push(`- ${recordLine(spec, record, `${formatDistance(distance)} · ${direction}`)}`)
      }
      wrote = true
    }
    const inside = shapesContaining(records, center)
    const nearLines = linesWithin(records, center, radiusM)
    if (inside.length) {
      const names = inside.map((record) => {
        const name = clean(recordTitle(spec, record))
        if (!window || !record.time || record.time.start <= window.start && record.time.end >= window.end) return name
        return `${name} (${timeText({ start: Math.max(window.start, record.time.start), end: Math.min(window.end, record.time.end) })})`
      })
      lines.push(`${wrote ? '  ' : `${head} `}inside: ${[...new Set(names)].join(', ')}`)
    }
    if (nearLines.length) {
      lines.push(`${wrote || inside.length ? '  ' : `${head} `}lines within ${radius}: ${nearLines.slice(0, max).map(({ record, distance }) =>
        `${clean(recordTitle(spec, record))} ${formatDistance(distance)}`).join('; ')}`)
    }
    if (!wrote && !inside.length && !nearLines.length) lines.push(`${head} nothing within ${radius}`)
  }
  return lines
}

/** Section for one itinerary leg: overlay records inside the leg's corridor, nearest first. */
export function overlayLegLines(layers: OverlayLayerContext[], path: Array<[number, number]>, corridorM: number, limits: OverlayLimits): string[] {
  if (path.length < 2) return []
  const lines: string[] = []
  for (const { spec, records, timeLabel } of layers) {
    const points: RoutePoi[] = records.flatMap((record) => {
      const geometry = record.geometry
      if (geometry?.type !== 'Point') return []
      return [{ id: record.key, name: recordTitle(spec, record), lng: geometry.coordinates[0], lat: geometry.coordinates[1] }]
    })
    const byDistance: RoutePoi[][] = [[]]
    assignRoutePoisToSteps([{ coordinates: path }], points, corridorM, byDistance)
    const along = byDistance[0] ?? []
    const max = spec.display.routeMax ?? limits.routeMax
    const byKey = new Map(records.map((record) => [record.key, record]))
    if (along.length) {
      lines.push(`   ${header(spec, timeLabel)} along this leg: ${along.length} records`)
      const byCategory = categoryLine(spec, countBy(along.map((item) => byKey.get(item.id)!), spec.fields.category), '     ')
      if (byCategory) lines.push(byCategory)
      for (const item of along.slice(0, max)) {
        lines.push(`   - ${recordLine(spec, byKey.get(item.id)!, item.distanceM == null ? '' : `${formatDistance(item.distanceM)} from route`)}`)
      }
    }
    const shapes = new Map<string, { record: OverlayRecord; distance: number }>()
    for (const record of records) {
      if (!record.geometry || !/Polygon|LineString/.test(record.geometry.type)) continue
      const distance = shapeDistanceToPath(record.geometry, path, corridorM)
      if (distance <= corridorM && distance < (shapes.get(record.key)?.distance ?? Infinity)) shapes.set(record.key, { record, distance })
    }
    for (const [type, label] of [['Polygon', 'areas'], ['LineString', 'lines']]) {
      const group = [...shapes.values()].filter(({ record }) => record.geometry?.type.includes(type)).sort((a, b) => a.distance - b.distance)
      if (group.length) lines.push(`   ${header(spec)} ${label} along this leg: ${group.slice(0, max).map(({ record }) => clean(recordTitle(spec, record))).join(', ')}`)
    }
  }
  return lines
}

export type OverlayPickContext = { layer: OverlaySpec; label: string; props: Record<string, unknown>; note?: string }

/** Records the user ticked "give to AI": their columns ticked for the AI, plus the note. */
export function overlayPickLines(picks: OverlayPickContext[]): string[] {
  if (!picks.length) return []
  const lines = ['Selected overlay records:']
  for (const pick of picks) {
    const fields = shownFields(pick.layer, pick.props, 'ai').filter(([, value]) => !/^https?:\/\//i.test(value)).map(([label, value]) => `${clean(label)}=${clean(value)}`)
    lines.push(`- ${clean(pick.layer.name)} · ${clean(pick.label)}: ${fields.join('; ')}`)
    if (pick.note?.trim()) lines.push(`  Note: ${pick.note.trim()}`)
  }
  return lines
}

/**
 * The block used when the real map itself is not sent to the AI: position plus overlay
 * sections, or nothing when there are no overlay lines.
 */
export function overlayOnlyBlock(position: LatLng | null, lines: string[]): string {
  const content = lines.filter((line) => line.trim())
  if (!content.length) return ''
  return [SCENE_HEADER, ...(position ? [`My position: ${worldCoords(position)}`] : []), ...content, '[/SCENE MAP]'].join('\n')
}

export { isEmptyValue }
