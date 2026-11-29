/**
 * Online overlay sources. Every source offers the same abilities so rendering, the
 * time bar and the AI block never ask which kind it is:
 *   fetchTile   records inside one tile (and the current time window)
 *   fetchRecord one full record, fetched only when the user opens it
 *   nearby      counts around a point, computed by the service when it can
 * New kinds are added to SOURCE_KINDS; nothing else switches on the kind.
 */
import type { Feature, FeatureCollection } from 'geojson'
import { isoOfDecimal, recordTimeFor } from './overlay-time'
import type {
  OverlayTimeConfig,
  OverlayFieldMap,
  OverlayGeoJSONUrlSource,
  OverlayRecord,
  OverlaySocrataSource,
  OverlaySource,
  OverlaySpec,
  OverlayTimeSpan,
} from './overlay-types'

export type BBox = [west: number, south: number, east: number, north: number]

export type TileQuery = { bbox: BBox; window?: OverlayTimeSpan; limit: number; signal?: AbortSignal }
export type TileResult = { records: OverlayRecord[]; truncated: boolean }
export type NearbyResult = { total: number; byCategory: Array<[string, number]> }

export type SourceAdapter<S extends OverlaySource = OverlaySource> = {
  label: string
  fetchTile(spec: OverlaySpec & { source: S }, query: TileQuery, fetcher?: typeof fetch): Promise<TileResult>
  fetchRecord?(spec: OverlaySpec & { source: S }, key: string, signal?: AbortSignal, fetcher?: typeof fetch): Promise<Record<string, unknown> | null>
  nearby?(
    spec: OverlaySpec & { source: S },
    center: { lat: number; lng: number },
    radiusM: number,
    window: OverlayTimeSpan | undefined,
    signal?: AbortSignal,
    fetcher?: typeof fetch,
  ): Promise<NearbyResult>
}

// ── Socrata (city open-data portals: data.cityofnewyork.us, data.cityofchicago.org …) ──

const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export function soqlName(name: string): string {
  return SAFE_NAME.test(name) ? name : `\`${name.replace(/`/g, '')}\``
}

export function soqlText(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** SoQL time condition for a window; undefined when the window cannot be expressed. */
export function socrataTimeWhere(fields: OverlayFieldMap, window: OverlayTimeSpan | undefined): string | undefined {
  if (!window || !fields.time) return undefined
  const start = isoOfDecimal(Math.max(window.start, 1))
  const end = isoOfDecimal(window.end)
  if (!end) return 'false'
  const from = start ?? '0001-01-01T00:00:00'
  if (fields.timeEnd) {
    return `${soqlName(fields.time)} < ${soqlText(end)} AND (${soqlName(fields.timeEnd)} >= ${soqlText(from)} OR ${soqlName(fields.timeEnd)} IS NULL)`
  }
  return `${soqlName(fields.time)} >= ${soqlText(from)} AND ${soqlName(fields.time)} < ${soqlText(end)}`
}

/** Columns fetched for map tiles: only what drawing, the time bar and identity need. */
export function socrataTileColumns(spec: OverlaySpec & { source: OverlaySocrataSource }): string[] {
  const { fields } = spec
  return [...new Set([fields.id, spec.source.pointColumn, fields.time, fields.timeEnd, fields.name, fields.category, fields.weight]
    .filter((name): name is string => !!name))]
}

export function socrataTileUrl(spec: OverlaySpec & { source: OverlaySocrataSource }, query: TileQuery): string {
  const { source } = spec
  const [west, south, east, north] = query.bbox
  const where = [`within_box(${soqlName(source.pointColumn)}, ${north}, ${west}, ${south}, ${east})`]
  const time = socrataTimeWhere(spec.fields, query.window)
  if (time) where.push(time)
  const params = new URLSearchParams({
    $select: socrataTileColumns(spec).map(soqlName).join(','),
    $where: where.join(' AND '),
    $limit: String(query.limit),
  })
  return `https://${source.domain}/resource/${source.datasetId}.geojson?${params}`
}

function socrataHeaders(source: OverlaySocrataSource): HeadersInit {
  return source.appToken ? { 'X-App-Token': source.appToken } : {}
}

async function getJson<T>(url: string, init: RequestInit, fetcher: typeof fetch): Promise<T> {
  const response = await fetcher(url, init)
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    const message = /"message"\s*:\s*"([^"]+)/.exec(text)?.[1]
    throw new Error(`HTTP ${response.status}${message ? `：${message}` : ''}`)
  }
  return (await response.json()) as T
}

export function featureRecords(features: Feature[], fields: OverlayFieldMap, keyOf: (feature: Feature, index: number) => string, time?: OverlayTimeConfig): OverlayRecord[] {
  return features.map((feature, index) => {
    const props = { ...(feature.properties ?? {}) } as Record<string, unknown>
    const span = recordTimeFor({ fields, time }, props)
    return { key: keyOf(feature, index), props, geometry: feature.geometry ?? null, ...(span ? { time: span } : {}) }
  })
}

function fallbackKey(feature: Feature, fields: OverlayFieldMap): string {
  const coordinates = feature.geometry && 'coordinates' in feature.geometry ? JSON.stringify(feature.geometry.coordinates) : ''
  const time = fields.time ? String(feature.properties?.[fields.time] ?? '') : ''
  return `${coordinates}|${time}|${feature.properties?.[fields.category ?? ''] ?? ''}`
}

const socrata: SourceAdapter<OverlaySocrataSource> = {
  label: 'Socrata 数据集',
  async fetchTile(spec, query, fetcher = fetch) {
    const data = await getJson<FeatureCollection>(socrataTileUrl(spec, query), { headers: socrataHeaders(spec.source), signal: query.signal }, fetcher)
    const features = data.features ?? []
    const idField = spec.fields.id
    const records = featureRecords(features, spec.fields, (feature) =>
      idField && feature.properties?.[idField] != null ? String(feature.properties[idField]) : fallbackKey(feature, spec.fields), spec.time)
    return { records, truncated: features.length >= query.limit }
  },
  async fetchRecord(spec, key, signal, fetcher = fetch) {
    if (!spec.fields.id) return null
    const params = new URLSearchParams({ $where: `${soqlName(spec.fields.id)}=${soqlText(key)}`, $limit: '1' })
    const rows = await getJson<Array<Record<string, unknown>>>(
      `https://${spec.source.domain}/resource/${spec.source.datasetId}.json?${params}`,
      { headers: socrataHeaders(spec.source), signal },
      fetcher,
    )
    const row = rows[0]
    if (!row) return null
    return Object.fromEntries(Object.entries(row).filter(([name]) => !name.startsWith(':')))
  },
  async nearby(spec, center, radiusM, window, signal, fetcher = fetch) {
    const where = [`within_circle(${soqlName(spec.source.pointColumn)}, ${center.lat}, ${center.lng}, ${Math.round(radiusM)})`]
    const time = socrataTimeWhere(spec.fields, window)
    if (time) where.push(time)
    const category = spec.fields.category
    const params = new URLSearchParams(category
      ? { $select: `${soqlName(category)} as c, count(*) as n`, $where: where.join(' AND '), $group: soqlName(category), $order: 'n DESC', $limit: '500' }
      : { $select: 'count(*) as n', $where: where.join(' AND ') })
    const rows = await getJson<Array<{ c?: string; n: string }>>(
      `https://${spec.source.domain}/resource/${spec.source.datasetId}.json?${params}`,
      { headers: socrataHeaders(spec.source), signal },
      fetcher,
    )
    const byCategory = rows.map((row): [string, number] => [row.c ?? '(空)', Number(row.n) || 0])
    return { total: byCategory.reduce((sum, [, n]) => sum + n, 0), byCategory: category ? byCategory : [] }
  },
}

// ── Generic GeoJSON URL ({bbox} like uMap remote data) ──

export function geojsonUrl(template: string, query: TileQuery): string {
  const [west, south, east, north] = query.bbox
  const start = query.window ? isoOfDecimal(Math.max(query.window.start, 1)) ?? '' : ''
  const end = query.window ? isoOfDecimal(query.window.end) ?? '' : ''
  return template
    .replaceAll('{bbox}', `${west},${south},${east},${north}`)
    .replaceAll('{west}', String(west))
    .replaceAll('{south}', String(south))
    .replaceAll('{east}', String(east))
    .replaceAll('{north}', String(north))
    .replaceAll('{start}', encodeURIComponent(start))
    .replaceAll('{end}', encodeURIComponent(end))
    .replaceAll('{limit}', String(query.limit))
}

const geojsonUrlSource: SourceAdapter<OverlayGeoJSONUrlSource> = {
  label: '通用 GeoJSON 网址',
  async fetchTile(spec, query, fetcher = fetch) {
    const data = await getJson<FeatureCollection | Feature[]>(geojsonUrl(spec.source.template, query), { signal: query.signal }, fetcher)
    const features = Array.isArray(data) ? data : data.features ?? []
    const idField = spec.fields.id
    const records = featureRecords(features, spec.fields, (feature) =>
      feature.id != null ? String(feature.id)
        : idField && feature.properties?.[idField] != null ? String(feature.properties[idField])
          : fallbackKey(feature, spec.fields), spec.time)
    return { records, truncated: features.length >= query.limit }
  },
}

export const SOURCE_KINDS: { [K in OverlaySource['kind']]?: SourceAdapter<Extract<OverlaySource, { kind: K }>> } = {
  socrata,
  'geojson-url': geojsonUrlSource,
}

export function onlineAdapter(spec: OverlaySpec): SourceAdapter | undefined {
  return SOURCE_KINDS[spec.source.kind] as SourceAdapter | undefined
}

// ── Socrata dataset description (column types and summaries from the portal metadata) ──

export type SocrataColumn = {
  fieldName: string
  name: string
  /** The portal's explanation of the column. */
  description?: string
  type: string
  smallest?: string
  largest?: string
  top: string[]
  /** Share of non-empty rows covered by the listed top values (0..1). */
  topShare: number
  /** Highest count among the top values. */
  topMax: number
  nonNull?: number
}

export type SocrataDescription = {
  domain: string
  datasetId: string
  title: string
  attribution?: string
  rowCount?: number
  columns: SocrataColumn[]
  pointColumns: string[]
  timeColumns: string[]
  categoryColumns: string[]
  idColumns: string[]
}

const DATASET_ID = /(?:^|[/=])([a-z0-9]{4}-[a-z0-9]{4})(?:$|[/?.#])/

export function parseSocrataUrl(input: string): { domain: string; datasetId: string } | null {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    return null
  }
  const match = DATASET_ID.exec(url.pathname + url.search)
  return match ? { domain: url.host, datasetId: match[1] } : null
}

type SocrataView = {
  name?: string
  attribution?: string
  columns?: Array<{
    fieldName: string
    name?: string
    description?: string
    dataTypeName?: string
    cachedContents?: { smallest?: unknown; largest?: unknown; top?: Array<{ item?: unknown; count?: string | number }>; non_null?: string }
  }>
}

export function describeSocrataView(domain: string, datasetId: string, view: SocrataView): SocrataDescription {
  const columns = (view.columns ?? [])
    .filter((column) => !column.fieldName.startsWith(':'))
    .map((column): SocrataColumn => {
      const cached = column.cachedContents ?? {}
      const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
      const counts = (cached.top ?? []).map((entry) => Number(entry.count) || 0)
      const nonNull = cached.non_null ? Number(cached.non_null) : undefined
      return {
        fieldName: column.fieldName,
        name: column.name ?? column.fieldName,
        ...(column.description?.trim() ? { description: column.description.trim() } : {}),
        type: column.dataTypeName ?? 'text',
        smallest: text(cached.smallest),
        largest: text(cached.largest),
        top: (cached.top ?? []).map((entry) => entry.item).filter((item): item is string => typeof item === 'string'),
        topShare: nonNull ? counts.reduce((sum, n) => sum + n, 0) / nonNull : 0,
        topMax: counts.length ? Math.max(...counts) : 0,
        nonNull,
      }
    })
  const rowCount = Math.max(0, ...columns.map((column) => column.nonNull ?? 0)) || undefined
  return {
    domain,
    datasetId,
    title: view.name ?? datasetId,
    attribution: view.attribution,
    rowCount,
    columns,
    pointColumns: columns.filter((c) => c.type === 'point' || c.type === 'location').map((c) => c.fieldName),
    timeColumns: columns.filter((c) => c.type === 'calendar_date' || c.type === 'date' || c.type === 'floating_timestamp').map((c) => c.fieldName),
    // The portal's own "top values" summary: few values covering most rows → a category;
    // every top value seen once → an id. (Its cardinality field is not reliable.)
    categoryColumns: columns.filter((c) => c.type === 'text' && c.top.length > 1 && c.topShare >= 0.5).map((c) => c.fieldName),
    idColumns: columns.filter((c) => c.type !== 'point' && c.top.length > 1 && c.topMax === 1).map((c) => c.fieldName),
  }
}

const plain = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '')

/** The portal's column names and explanations, as field descriptions. */
export function socrataDescriptions(description: SocrataDescription): Record<string, { title?: string; description?: string }> {
  return Object.fromEntries(description.columns.map((column) => [column.fieldName, {
    ...(plain(column.name) !== plain(column.fieldName) ? { title: column.name } : {}),
    ...(column.description ? { description: column.description } : {}),
  }]))
}

export async function describeSocrata(input: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<SocrataDescription> {
  const parsed = parseSocrataUrl(input)
  if (!parsed) throw new Error('网址里没找到 Socrata 数据集编号（形如 abcd-1234）')
  const view = await getJson<SocrataView>(`https://${parsed.domain}/api/views/${parsed.datasetId}.json`, { signal }, fetcher)
  return describeSocrataView(parsed.domain, parsed.datasetId, view)
}

/** Year histogram of a time column, for trimming stray years like the file rule. */
export async function socrataYearBins(
  source: Pick<OverlaySocrataSource, 'domain' | 'datasetId' | 'appToken'>,
  column: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Array<[number, number]>> {
  const params = new URLSearchParams({
    $select: `date_extract_y(${soqlName(column)}) as y, count(*) as n`,
    $group: 'y',
    $order: 'y',
    $limit: '50000',
  })
  const rows = await getJson<Array<{ y?: string; n: string }>>(
    `https://${source.domain}/resource/${source.datasetId}.json?${params}`,
    { headers: source.appToken ? { 'X-App-Token': source.appToken } : {}, signal },
    fetcher,
  )
  return rows.filter((row) => row.y !== undefined).map((row) => [Number(row.y), Number(row.n) || 0])
}
