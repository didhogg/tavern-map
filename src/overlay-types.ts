/**
 * Real-map overlays (0.12.0). An overlay never converts its data: a file layer keeps the
 * original file as-is, an online layer keeps only how to query the service. `OverlaySpec`
 * only records how to read the data (which column is what, how to draw it).
 */
import type { Geometry } from 'geojson'
import type { LookupPick } from './retrieval-types'
import type { Hoi4MapIdentity } from './hoi4-map'

/**
 * Decimal years (astronomical numbering: 0 = 1 BCE). `end` is exclusive. `approx` marks an
 * uncertain / approximate date (EDTF `~ ? %` or unspecified digits `18XX`).
 */
export type OverlayTimeSpan = { start: number; end: number; approx?: boolean }

/**
 * How records of a layer get their time (QGIS vector temporal settings):
 * none – not affected by the time bar; fixed – the whole layer covers one span;
 * instant – one date column (optionally lasting a fixed duration, or accumulating);
 * range – start and end columns; start-duration – start column plus a duration column.
 */
export type OverlayTimeMode = 'none' | 'fixed' | 'instant' | 'range' | 'start-duration'
export type OverlayDurationUnit = 'day' | 'month' | 'year'

export type OverlayTimeConfig = {
  mode: OverlayTimeMode
  /** fixed: the span of the whole layer. */
  fixed?: OverlayTimeSpan
  /** instant: each record lasts this long (unset = its own date precision). */
  duration?: number
  /** Unit of `duration` and of the duration column. */
  durationUnit?: OverlayDurationUnit
  /** start-duration: the column holding each record's duration. */
  durationField?: string
  /** instant: keep showing records once they happened (QGIS "accumulate features"). */
  accumulate?: boolean
  /** Records without a time: shown (OGC API Features rule, default) or hidden. */
  undated?: 'show' | 'hide'
}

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
  /** Wikidata id (Q123 or an entity URL) or Wikipedia link of each record, used by the lookup tab. */
  wikidata?: string
}

/** `type` is the format id from the registry (overlay-formats.ts); `part` picks one layer
 * of a multi-layer file (a TopoJSON object, one shapefile of several in a zip). */
export type OverlayFileSource = { kind: 'file'; fileName: string; type: string; bytes: number; part?: string }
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
/**
 * A lookup result kept as a layer (0.16.0): the query with the clicked entry already bound;
 * `vars` are re-bound for each request from the view / time window. No data is stored.
 */
export type OverlayWikidataQuerySource = {
  kind: 'wikidata-query'
  query: string
  vars: Record<string, 'view.sw' | 'view.ne' | 'time.from' | 'time.to'>
  /** Column holding the WKT point of each row. */
  point: string
  /** Name of the preset the query came from. */
  preset: string
}
export type OverlayOpenHistoricalMapSource = { kind: 'openhistoricalmap' }
export type OverlaySource = OverlayOpenHistoricalMapSource | OverlayFileSource | OverlaySocrataSource | OverlayGeoJSONUrlSource | OverlayWikidataQuerySource
export type OverlaySourceKind = OverlaySource['kind']

export type OverlayGeometryPart = 'fill' | 'line' | 'point'

export type OverlayDisplayMode = 'point' | 'heat' | 'shape'

export type OverlayDisplay = {
  mode: OverlayDisplayMode
  parts?: Partial<Record<OverlayGeometryPart, boolean>>
  /** 0..1 */
  opacity: number
  /** Heatmap radius in pixels at zoom 15. */
  heatRadius: number
  /** Online layers request data only at or above this zoom. */
  minZoom: number
  /** Online layers: maximum records per tile request. */
  perTileLimit: number
  /** Most records listed in "nearby" for this layer; unset = the real map's nearby limit. */
  nearbyMax?: number
  /** Most records listed per itinerary leg; unset = the real map's per-leg limit. */
  routeMax?: number
  /** Draw each record's title as a map label. */
  labels?: boolean
}

/** How one column is shown. The data itself is never changed. */
export type OverlayFieldMeta = {
  /** Display name; unset = the original column name. */
  label?: string
  /** Explanation from a data-description file or the portal. */
  description?: string
  /** Shown in the record details (default yes). */
  detail?: boolean
  /** Sent to the AI with a picked record (default yes). */
  ai?: boolean
  /** Shown in nearby / along-route lines (default no). */
  list?: boolean
}

export type OverlaySpec = {
  id: string
  name: string
  source: OverlaySource
  hoi4Map?: Hoi4MapIdentity
  /** Column names in source order. */
  columns: string[]
  fields: OverlayFieldMap
  /** Per-column display settings, keyed by original column name. */
  fieldMeta?: Record<string, OverlayFieldMeta>
  /** Columns joined to make a record's title. */
  titleColumns?: string[]
  /** Where the field settings came from (shown in the import preview). */
  fieldSource?: string
  display: OverlayDisplay
  /** Time range shown on the time bar; records outside are kept but not drawn. */
  timeRange?: OverlayTimeSpan
  /** Time mode (0.14.0). Missing on older layers: worked out from the time columns. */
  time?: OverlayTimeConfig
  /**
   * Text templates with `{column}` placeholders (QGIS display name / uMap popup style):
   * `title` – a record's title; `ai` – a record's line in nearby / along-route AI lists.
   */
  templates?: { title?: string; ai?: string }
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


/**
 * Time bar cursor. `year` is astronomical; month/day are optional and 1-based.
 * `span` (set by dragging) widens the window to that many units of the finest level,
 * so one slider step shows the whole stretch up to the next step.
 */
export type OverlayCursor = { year: number; month?: number; day?: number; span?: number }

/** A record whose full fields go to the AI. */
export type OverlayPick = { layerId: string; key: string; label: string; props: Record<string, unknown> }

/**
 * Global overlay settings. The real map itself is treated as one more layer ("base"),
 * with the same two independent switches as every overlay: shown on the map, sent to the AI.
 */
export type OverlayPrefs = {
  /** Master switch: draw overlays at all. */
  showAll: boolean
  /** Master switch: send overlays to the AI at all. */
  aiAll: boolean
  /** Base map tiles and POI points shown. */
  baseShow: boolean
  /** The real-map scene block sent to the AI. */
  baseAI: boolean
  /** Switches a newly added overlay starts with. */
  defaultShow: boolean
  defaultAI: boolean
  /** Older installations saved one shared date. Retain it for settings compatibility. */
  cursor?: OverlayCursor
  layerCursors?: Record<string, OverlayCursor>
  picks: OverlayPick[]
  /** Lookup tab (0.16.0): the selected preset, and lookup results picked for the AI. */
  lookupPreset?: string
  lookupContent?: string[]
  lookupPicks: LookupPick[]
}

export const DEFAULT_OVERLAY_PREFS: OverlayPrefs = {
  showAll: true, aiAll: true, baseShow: true, baseAI: true, defaultShow: true, defaultAI: true, picks: [], lookupPicks: [],
}

export const DEFAULT_OVERLAY_DISPLAY: OverlayDisplay = {
  mode: 'heat',
  opacity: 0.8,
  heatRadius: 20,
  minZoom: 12,
  perTileLimit: 5000,
}

export function normalizeOverlayPrefs(value: unknown): OverlayPrefs {
  if (!value || typeof value !== 'object') return { ...DEFAULT_OVERLAY_PREFS, picks: [], lookupPicks: [] }
  const raw = value as Partial<OverlayPrefs> & { view?: unknown; ai?: unknown }
  // 0.12.0 stored three-way modes; map them onto the independent switches.
  const legacyView = raw.view === 'only' || raw.view === 'hidden' || raw.view === 'both' ? raw.view : undefined
  const legacyAI = raw.ai === 'only' || raw.ai === 'none' || raw.ai === 'both' ? raw.ai : undefined
  const flag = (input: unknown, fallback: boolean) => (typeof input === 'boolean' ? input : fallback)
  const normalizeCursor = (cursor: OverlayCursor | undefined) => cursor && Number.isInteger(cursor.year)
    ? {
        year: cursor.year,
        ...(Number.isInteger(cursor.month) && cursor.month! >= 1 && cursor.month! <= 12 ? { month: cursor.month } : {}),
        ...(Number.isInteger(cursor.day) && cursor.day! >= 1 && cursor.day! <= 31 ? { day: cursor.day } : {}),
        ...(Number.isInteger(cursor.span) && cursor.span! > 1 ? { span: cursor.span } : {}),
      }
    : undefined
  const cursor = normalizeCursor(raw.cursor)
  const layerCursors = Object.fromEntries(Object.entries(raw.layerCursors ?? {}).flatMap(([id, saved]) => {
    const selected = normalizeCursor(saved)
    return selected ? [[id, selected]] : []
  }))
  const picks = Array.isArray(raw.picks)
    ? raw.picks.filter((pick): pick is OverlayPick =>
        !!pick && typeof pick.layerId === 'string' && typeof pick.key === 'string' && !!pick.props && typeof pick.props === 'object')
        .map((pick) => ({ ...pick, label: typeof pick.label === 'string' ? pick.label : pick.key }))
    : []
  const lookupPicks = Array.isArray(raw.lookupPicks)
    ? raw.lookupPicks.filter((pick): pick is LookupPick =>
        !!pick && typeof pick.key === 'string' && typeof pick.preset === 'string' && typeof pick.target === 'string'
        && Array.isArray(pick.lines) && pick.lines.every((line: unknown) => typeof line === 'string'))
    : []
  return {
    showAll: flag(raw.showAll, legacyView !== 'hidden'),
    aiAll: flag(raw.aiAll, legacyAI !== 'none'),
    baseShow: flag(raw.baseShow, legacyView !== 'only'),
    baseAI: flag(raw.baseAI, legacyAI !== 'only'),
    defaultShow: flag(raw.defaultShow, true),
    defaultAI: flag(raw.defaultAI, true),
    ...(cursor ? { cursor } : {}),
    ...(Object.keys(layerCursors).length ? { layerCursors } : {}),
    picks,
    ...(typeof raw.lookupPreset === 'string' ? { lookupPreset: raw.lookupPreset } : {}),
    lookupPicks,
    ...(Array.isArray(raw.lookupContent) ? { lookupContent: raw.lookupContent.filter((field): field is string => typeof field === 'string') } : {}),
  }
}

export function overlayNoteKey(layer: OverlaySpec, record: Pick<OverlayRecord, 'key' | 'row'>): string {
  return layer.source.kind === 'file' && record.row !== undefined
    ? `overlay:${layer.id}:row:${record.row}`
    : `overlay:${layer.id}:key:${record.key}`
}

export function overlayNotePrefix(layerId: string): string {
  return `overlay:${layerId}:`
}
