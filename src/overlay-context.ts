/**
 * The overlay part of the AI scene block. One format for every layer:
 *   - points around me (count, by category, nearest few),
 *   - shapes containing me and lines near me,
 *   - records the user ticked "给 AI".
 * Online counts come from the service; when they are not available the text says so
 * instead of inventing numbers.
 */
import { SCENE_HEADER, worldCoords } from './context'
import { formatDistance } from './geo'
import { isEmptyValue } from './overlay-detect'
import { countBy, linesWithin, pointsWithin, recordLabel, shapesContaining, topCategories, type LatLng } from './overlay-query'
import type { NearbyResult } from './overlay-sources'
import type { OverlayAIMode, OverlayRecord, OverlaySpec } from './overlay-types'

export const CATEGORY_MAX = 8

export type OverlayLayerContext = {
  spec: OverlaySpec
  /** Records loaded and inside the current time window. */
  records: OverlayRecord[]
  online: boolean
  /** Service-side counts around me (online layers). */
  nearby?: NearbyResult | 'loading' | 'unavailable'
}

export type OverlayContextInput = {
  /** Current time window label, when a time bar is shown. */
  timeLabel?: string
  center: LatLng | null
  radiusM: number
  nearestMax: number
  layers: OverlayLayerContext[]
  picks: Array<{ layer: string; label: string; props: Record<string, unknown>; note?: string }>
}

const clean = (value: unknown) => String(value).replace(/\s+/g, ' ').trim()

function hasPoints(records: OverlayRecord[]): boolean {
  return records.some((record) => record.geometry?.type === 'Point' || record.geometry?.type === 'MultiPoint')
}

function timeText(spec: OverlaySpec, record: OverlayRecord): string {
  const raw = spec.fields.time ? record.props[spec.fields.time] : undefined
  if (isEmptyValue(raw)) return ''
  const text = clean(raw)
  return /^\d{4}-\d{2}-\d{2}T00:00:00/.test(text) ? text.slice(0, 10) : text
}

function layerLines(layer: OverlayLayerContext, input: OverlayContextInput): string[] {
  const { spec, records } = layer
  const kind = layer.online ? 'online' : spec.display.mode === 'shape' ? 'shapes' : 'points'
  const head = `- ${clean(spec.name)} (${kind}${input.timeLabel && spec.fields.time ? `, ${input.timeLabel}` : ''})`
  const center = input.center
  if (!center) return [`${head}: ${records.length} records shown (no position set)`]
  const lines: string[] = []
  const radius = formatDistance(input.radiusM)
  if (layer.online || hasPoints(records)) {
    const near = pointsWithin(records, center, input.radiusM)
    let total: string
    let categories: Array<[string, number]>
    if (layer.online && layer.nearby !== undefined && typeof layer.nearby === 'object') {
      total = String(layer.nearby.total)
      categories = layer.nearby.byCategory
    } else if (layer.online && (layer.nearby === 'loading' || layer.nearby === 'unavailable')) {
      total = layer.nearby === 'loading' ? '(online data loading)' : '(online data unavailable)'
      categories = []
    } else {
      total = String(near.length)
      categories = countBy(near.map((item) => item.record), spec.fields.category)
    }
    lines.push(`${head}: within ${radius}: ${total}${/^\d+$/.test(total) ? ' records' : ''}`)
    if (spec.fields.category && categories.length) {
      const { top, other } = topCategories(categories, CATEGORY_MAX)
      lines.push(`    by ${clean(spec.fields.category)}: ${top.map(([name, n]) => `${clean(name)} ${n}`).join(' · ')}${other ? ` · other ${other}` : ''}`)
    }
    const nearest = near.slice(0, input.nearestMax)
    if (nearest.length) {
      lines.push(`    nearest: ${nearest.map(({ record, distance, direction }) =>
        [recordLabel(spec, record), timeText(spec, record), `${formatDistance(distance)} ${direction}`].filter(Boolean).map(clean).join(' · ')).join('; ')}`)
    }
  }
  const inside = shapesContaining(records, center)
  const nearLines = linesWithin(records, center, input.radiusM)
  if (inside.length || nearLines.length) {
    const parts: string[] = []
    if (inside.length) parts.push(`inside: ${inside.map((record) => clean(recordLabel(spec, record))).join(', ')}`)
    if (nearLines.length) {
      parts.push(`lines nearby: ${nearLines.slice(0, input.nearestMax).map(({ record, distance }) =>
        `${clean(recordLabel(spec, record))} ${formatDistance(distance)}`).join('; ')}`)
    }
    lines.push(lines.length ? `    ${parts.join('; ')}` : `${head}: ${parts.join('; ')}`)
  }
  if (!lines.length) lines.push(`${head}: nothing within ${radius}`)
  return lines
}

export function buildOverlayContext(input: OverlayContextInput): string {
  if (!input.layers.length && !input.picks.length) return ''
  const lines = [`[Overlays${input.timeLabel ? ` · ${input.timeLabel}` : ''}]`]
  for (const layer of input.layers) lines.push(...layerLines(layer, input))
  if (input.picks.length) {
    lines.push('Selected overlay records:')
    for (const pick of input.picks) {
      const fields = Object.entries(pick.props)
        .filter(([, value]) => !isEmptyValue(value) && typeof value !== 'object')
        .map(([name, value]) => `${clean(name)}=${clean(value)}`)
      lines.push(`- ${clean(pick.layer)} · ${clean(pick.label)}: ${fields.join('; ')}`)
      if (pick.note?.trim()) lines.push(`  Note: ${pick.note.trim()}`)
    }
  }
  return lines.join('\n')
}

/**
 * Combine with the real-map block. Overlays belong to the real-map context: callers only
 * use this when the real-map context is switched on.
 */
export function composeRealContext(mode: OverlayAIMode, real: string, overlay: string, position: LatLng | null): string {
  if (mode === 'none' || !overlay.trim()) return real
  if (mode === 'both') return [real.trim(), overlay.trim()].filter(Boolean).join('\n\n')
  const lines = [SCENE_HEADER]
  if (position) lines.push(`My position: ${worldCoords(position)}`)
  lines.push(overlay.trim())
  return lines.join('\n')
}
