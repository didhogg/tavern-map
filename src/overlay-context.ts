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
import { layerHasTime } from './overlay-time'
import { countBy, linesWithin, pointsWithin, shapesContaining, topCategories, type LatLng } from './overlay-query'
import type { NearbyResult } from './overlay-sources'
import type { OverlayRecord, OverlaySpec } from './overlay-types'
import type { RoutePoi } from './types'
import { assignRoutePoisToSteps } from './poi'

export const CATEGORY_MAX = 8

export type OverlayLayerContext = {
  spec: OverlaySpec
  /** Records loaded and inside the current time window. */
  records: OverlayRecord[]
  online: boolean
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
  const extra = shownFields(spec, record.props, 'list').map(([label, value]) => `${label} ${value}`)
  return [recordTitle(spec, record), ...extra, tail].filter(Boolean).map(clean).join(' · ')
}

function categoryLine(spec: OverlaySpec, counts: Array<[string, number]>, indent: string): string | undefined {
  if (!spec.fields.category || !counts.length) return undefined
  const { top, other } = topCategories(counts, CATEGORY_MAX)
  return `${indent}by ${clean(fieldLabel(spec, spec.fields.category))}: ${top.map(([name, n]) => `${clean(name)} ${n}`).join(' · ')}${other ? ` · other ${other}` : ''}`
}

/** Sections that go right after the real map's nearby places. */
export function overlayNearbyLines(layers: OverlayLayerContext[], center: LatLng | null, radiusM: number, limits: OverlayLimits, timeLabel?: string): string[] {
  const lines: string[] = []
  for (const layer of layers) {
    const { spec, records } = layer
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
    if (inside.length) lines.push(`${wrote ? '  ' : `${head} `}inside: ${inside.map((record) => clean(recordTitle(spec, record))).join(', ')}`)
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
  for (const { spec, records } of layers) {
    const points: RoutePoi[] = records.flatMap((record) => {
      const geometry = record.geometry
      if (geometry?.type !== 'Point') return []
      return [{ id: record.key, name: recordTitle(spec, record), lng: geometry.coordinates[0], lat: geometry.coordinates[1] }]
    })
    if (!points.length) continue
    const byDistance: RoutePoi[][] = [[]]
    assignRoutePoisToSteps([{ coordinates: path }], points, corridorM, byDistance)
    const along = byDistance[0] ?? []
    if (!along.length) continue
    const byKey = new Map(records.map((record) => [record.key, record]))
    lines.push(`   ${header(spec)} along this leg: ${along.length} records`)
    const byCategory = categoryLine(spec, countBy(along.map((item) => byKey.get(item.id)!), spec.fields.category), '     ')
    if (byCategory) lines.push(byCategory)
    for (const item of along.slice(0, spec.display.routeMax ?? limits.routeMax)) {
      const record = byKey.get(item.id)!
      lines.push(`   - ${recordLine(spec, record, item.distanceM == null ? '' : `${formatDistance(item.distanceM)} from route`)}`)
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
    const fields = shownFields(pick.layer, pick.props, 'ai').map(([label, value]) => `${clean(label)}=${clean(value)}`)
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
