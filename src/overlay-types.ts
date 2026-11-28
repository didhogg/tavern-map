/**
 * Real-map overlays (0.12.0). An overlay never converts its data: a file layer keeps the
 * original file as-is, an online layer keeps only how to query the service. `OverlaySpec`
 * only records how to read the data (which column is what, how to draw it).
 */
import type { Geometry } from 'geojson'

/** Decimal years (astronomical numbering: 0 = 1 BCE). `end` is exclusive. */
export type OverlayTimeSpan = { start: number; end: number }

/** Which column plays which role. Every column of the source is kept either way. */
export type OverlayFieldMap = {
  lng?: string
  lat?: string
  /** A column holding `POINT (x y)` text, used when there are no lng/lat columns. */
  wkt?: string
  time?: string
  /** Optional end column for start/end data; single-date data leaves it empty. */
  timeEnd?: string
  name?: string
  category?: string
  weight?: string
  /** Stable record id (online sources need it to fetch one full record). */
  id?: string
}

export type OverlayFileSource = { kind: 'file'; fileName: string; type: 'csv' | 'geojson'; bytes: number }
export type OverlaySocrataSource = {
  kind: 'socrata'
  domain: string
  datasetId: string
  /** Location column of the dataset (Socrata `point` / `location` type). */
  pointColumn: string
  title?: string
  appToken?: string
}
export type OverlayGeoJSONUrlSource = { kind: 'geojson-url'; template: string }
export type OverlaySource = OverlayFileSource | OverlaySocrataSource | OverlayGeoJSONUrlSource
export type OverlaySourceKind = OverlaySource['kind']

export type OverlayDisplayMode = 'point' | 'heat' | 'shape'

export type OverlayDisplay = {
  mode: OverlayDisplayMode
  /** 0..1 */
  opacity: number
  /** Heatmap radius in pixels at zoom 15. */
  heatRadius: number
  /** Online layers request data only at or above this zoom. */
  minZoom: number
  /** Online layers: maximum records per tile request. */
  perTileLimit: number
}

export type OverlaySpec = {
  id: string
  name: string
  source: OverlaySource
  /** Column names in source order. */
  columns: string[]
  fields: OverlayFieldMap
  display: OverlayDisplay
  /** Time range shown on the time bar; records outside are kept but not drawn. */
  timeRange?: OverlayTimeSpan
  visible: boolean
  ai: boolean
  order: number
  /** File layers: number of data rows; online layers: rows reported by the service. */
  rowCount?: number
  createdAt: number
  updatedAt: number
}

/** One data row / feature, the same shape for every source. */
export type OverlayRecord = {
  key: string
  /** 1-based data row of a file layer. */
  row?: number
  props: Record<string, unknown>
  geometry: Geometry | null
  time?: OverlayTimeSpan
}

export type OverlayView = 'both' | 'only' | 'hidden'
export type OverlayAIMode = 'both' | 'only' | 'none'

/** Time bar cursor. `year` is astronomical; month/day are optional and 1-based. */
export type OverlayCursor = { year: number; month?: number; day?: number }

/** A record whose full fields go to the AI. */
export type OverlayPick = { layerId: string; key: string; label: string; props: Record<string, unknown> }

export type OverlayPrefs = {
  view: OverlayView
  ai: OverlayAIMode
  cursor?: OverlayCursor
  nearestMax: number
  picks: OverlayPick[]
}

export const DEFAULT_OVERLAY_PREFS: OverlayPrefs = { view: 'both', ai: 'both', nearestMax: 5, picks: [] }

export const DEFAULT_OVERLAY_DISPLAY: OverlayDisplay = {
  mode: 'heat',
  opacity: 0.8,
  heatRadius: 20,
  minZoom: 12,
  perTileLimit: 5000,
}

export function normalizeOverlayPrefs(value: unknown): OverlayPrefs {
  if (!value || typeof value !== 'object') return { ...DEFAULT_OVERLAY_PREFS, picks: [] }
  const raw = value as Partial<OverlayPrefs>
  const view: OverlayView = raw.view === 'only' || raw.view === 'hidden' ? raw.view : 'both'
  const ai: OverlayAIMode = raw.ai === 'only' || raw.ai === 'none' ? raw.ai : 'both'
  const cursor = raw.cursor && Number.isInteger(raw.cursor.year)
    ? {
        year: raw.cursor.year,
        ...(Number.isInteger(raw.cursor.month) && raw.cursor.month! >= 1 && raw.cursor.month! <= 12 ? { month: raw.cursor.month } : {}),
        ...(Number.isInteger(raw.cursor.day) && raw.cursor.day! >= 1 && raw.cursor.day! <= 31 ? { day: raw.cursor.day } : {}),
      }
    : undefined
  const nearestMax = typeof raw.nearestMax === 'number' && Number.isFinite(raw.nearestMax)
    ? Math.min(20, Math.max(0, Math.round(raw.nearestMax))) : DEFAULT_OVERLAY_PREFS.nearestMax
  const picks = Array.isArray(raw.picks)
    ? raw.picks.filter((pick): pick is OverlayPick =>
        !!pick && typeof pick.layerId === 'string' && typeof pick.key === 'string' && !!pick.props && typeof pick.props === 'object')
        .map((pick) => ({ ...pick, label: typeof pick.label === 'string' ? pick.label : pick.key }))
    : []
  return { view, ai, ...(cursor ? { cursor } : {}), nearestMax, picks }
}

export function overlayNoteKey(layer: OverlaySpec, record: Pick<OverlayRecord, 'key' | 'row'>): string {
  return layer.source.kind === 'file' && record.row !== undefined
    ? `overlay:${layer.id}:row:${record.row}`
    : `overlay:${layer.id}:key:${record.key}`
}

export function overlayNotePrefix(layerId: string): string {
  return `overlay:${layerId}:`
}
