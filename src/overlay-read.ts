/**
 * Read a local overlay file into rows. CSV goes through Papa Parse (quoted commas and
 * newlines, delimiter sniffing); GeoJSON is read as-is; every other format goes through the
 * format registry (overlay-formats.ts) and arrives as GeoJSON features. Every column and row
 * is kept.
 */
import Papa from 'papaparse'
import type { Feature, Geometry } from 'geojson'
import { pointOf } from './overlay-detect'
import { readHoi4MapIdentity, type Hoi4MapIdentity } from './hoi4-map'
import { detectFormat, flattenProps, formatById } from './overlay-formats'
import { recordTimeFor } from './overlay-time'
import type { OverlayFieldMap, OverlayRecord, OverlayTimeConfig } from './overlay-types'

export type ParsedTable = {
  /** 'csv': rows with coordinate columns; 'geojson': rows that carry their own geometry. */
  type: 'csv' | 'geojson'
  /** Format id from the registry ('csv', 'geojson', 'kml', 'shapefile', …). */
  format?: string
  /** Which layer of a multi-layer file (TopoJSON object, shapefile in a zip). */
  part?: string
  columns: string[]
  rows: Array<Record<string, unknown>>
  /** GeoJSON only: the geometry of each row. */
  geometries?: Array<Geometry | null>
  hoi4Map?: Hoi4MapIdentity
  /** Papa Parse row errors (kept for the preview; the rows are still read). */
  errors: string[]
}

export type ReadOptions = {
  signal?: AbortSignal
  onProgress?: (fraction: number) => void
}

export function overlayFileType(name: string): 'csv' | 'geojson' | 'zip' | undefined {
  const extension = name.split('.').pop()?.toLowerCase() ?? ''
  if (['csv', 'tsv', 'txt'].includes(extension)) return 'csv'
  if (['geojson', 'json'].includes(extension)) return 'geojson'
  if (extension === 'zip') return 'zip'
  return undefined
}

export function parseCsvText(text: string, options: ReadOptions = {}): Promise<ParsedTable> {
  return new Promise((resolve, reject) => {
    const rows: Array<Record<string, unknown>> = []
    const errors: string[] = []
    let columns: string[] = []
    const total = text.length || 1
    Papa.parse<Record<string, unknown>>(text, {
      header: true,
      skipEmptyLines: 'greedy',
      chunkSize: 1024 * 512,
      chunk: (results: Papa.ParseResult<Record<string, unknown>>, parser: Papa.Parser) => {
        if (options.signal?.aborted) {
          parser.abort()
          return
        }
        if (!columns.length && results.meta.fields) columns = results.meta.fields
        for (const row of results.data) rows.push(row)
        for (const error of results.errors.slice(0, 20 - errors.length)) errors.push(`第 ${(error.row ?? 0) + 1} 行：${error.message}`)
        options.onProgress?.(Math.min(1, results.meta.cursor / total))
      },
      complete: () => {
        if (options.signal?.aborted) reject(new DOMException('已取消', 'AbortError'))
        else resolve({ type: 'csv', columns, rows, errors })
      },
      error: (error: Error) => reject(error),
    })
  })
}

/** Features to a table; columns in first-seen order. */
export function featuresTable(features: Feature[], extra: Pick<ParsedTable, 'format' | 'part'> = {}, flatten = false): ParsedTable {
  const columns: string[] = []
  const seen = new Set<string>()
  const rows = features.map((feature) => {
    const props = flatten ? flattenProps(feature.properties) : ({ ...(feature.properties ?? {}) } as Record<string, unknown>)
    for (const key of Object.keys(props)) if (!seen.has(key)) { seen.add(key); columns.push(key) }
    return props
  })
  return { type: 'geojson', ...extra, columns, rows, geometries: features.map((feature) => feature.geometry ?? null), errors: [] }
}

export function parseGeoJsonText(text: string): ParsedTable {
  const data = JSON.parse(text) as unknown
  const hoi4Map = readHoi4MapIdentity(data)
  const features: Feature[] = Array.isArray(data)
    ? (data as Feature[])
    : (data as { type?: string }).type === 'FeatureCollection'
      ? ((data as { features?: Feature[] }).features ?? [])
      : (data as { type?: string }).type === 'Feature'
        ? [data as Feature]
        : []
  if (!features.length && !(data as { type?: string }).type) throw new Error('不是 GeoJSON：没有 FeatureCollection / Feature')
  return { ...featuresTable(features, { format: 'geojson' }), ...(hoi4Map ? { hoi4Map } : {}) }
}

export type FileReadOptions = ReadOptions & {
  /** Format id stored with the layer; detected from the name and content when missing. */
  format?: string
  /** Part of a multi-layer file to return (`readOverlayFile` only). */
  part?: string
}

/** Every layer in a file (one for most formats). */
export async function readOverlayParts(file: Blob, name: string, options: FileReadOptions = {}): Promise<ParsedTable[]> {
  const format = options.format ?? (await detectFormat(name, file))
  if (options.signal?.aborted) throw new DOMException('已取消', 'AbortError')
  if (format === 'geojson') return [parseGeoJsonText(await file.text())]
  if (format === 'csv') return [{ ...(await parseCsvText(await file.text(), options)), format: 'csv' }]
  const entry = format ? formatById(format) : undefined
  if (!entry) throw new Error(`不支持的文件类型：${name}`)
  const parts = await entry.parse(file)
  return parts.map((part) => featuresTable(part.features, { format: entry.id, ...(part.part ? { part: part.part } : {}) }, true))
}

/** One layer of a file: the stored part, or the first one. */
export async function readOverlayFile(file: Blob, name: string, options: FileReadOptions = {}): Promise<ParsedTable> {
  const parts = await readOverlayParts(file, name, options)
  const table = options.part ? parts.find((item) => item.part === options.part) : parts[0]
  if (!table) throw new Error(options.part ? `文件里找不到「${options.part}」这一层` : `文件里没有数据：${name}`)
  return table
}

/** Turn a parsed table into records using the column roles of a layer. */
export function tableRecords(table: ParsedTable, fields: OverlayFieldMap, time?: OverlayTimeConfig): OverlayRecord[] {
  return table.rows.map((props, index) => {
    const geometry = table.geometries ? table.geometries[index] : pointOf(props, fields)
    const span = recordTimeFor({ fields, time }, props)
    return { key: `row:${index + 1}`, row: index + 1, props, geometry, ...(span ? { time: span } : {}) }
  })
}
