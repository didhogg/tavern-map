/**
 * Read a local overlay file into rows. CSV goes through Papa Parse (quoted commas and
 * newlines, delimiter sniffing); GeoJSON is read as-is. Every column and row is kept.
 */
import Papa from 'papaparse'
import type { Feature, Geometry } from 'geojson'
import { pointOf } from './overlay-detect'
import { recordTime } from './overlay-time'
import type { OverlayFieldMap, OverlayRecord } from './overlay-types'

export type ParsedTable = {
  type: 'csv' | 'geojson'
  columns: string[]
  rows: Array<Record<string, unknown>>
  /** GeoJSON only: the geometry of each row. */
  geometries?: Array<Geometry | null>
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

export function parseGeoJsonText(text: string): ParsedTable {
  const data = JSON.parse(text) as unknown
  const features: Feature[] = Array.isArray(data)
    ? (data as Feature[])
    : (data as { type?: string }).type === 'FeatureCollection'
      ? ((data as { features?: Feature[] }).features ?? [])
      : (data as { type?: string }).type === 'Feature'
        ? [data as Feature]
        : []
  if (!features.length && !(data as { type?: string }).type) throw new Error('不是 GeoJSON：没有 FeatureCollection / Feature')
  const columns: string[] = []
  const seen = new Set<string>()
  const rows = features.map((feature) => {
    const props = { ...(feature.properties ?? {}) } as Record<string, unknown>
    for (const key of Object.keys(props)) if (!seen.has(key)) { seen.add(key); columns.push(key) }
    return props
  })
  return { type: 'geojson', columns, rows, geometries: features.map((feature) => feature.geometry ?? null), errors: [] }
}

export async function readOverlayFile(file: Blob, name: string, options: ReadOptions = {}): Promise<ParsedTable> {
  const type = overlayFileType(name)
  const text = await file.text()
  if (options.signal?.aborted) throw new DOMException('已取消', 'AbortError')
  if (type === 'geojson') return parseGeoJsonText(text)
  if (type === 'csv') return parseCsvText(text, options)
  throw new Error(`不支持的文件类型：${name}`)
}

/** Turn a parsed table into records using the column roles of a layer. */
export function tableRecords(table: ParsedTable, fields: OverlayFieldMap): OverlayRecord[] {
  return table.rows.map((props, index) => {
    const geometry = table.geometries ? table.geometries[index] : pointOf(props, fields)
    const time = fields.time ? recordTime(props[fields.time], fields.timeEnd ? props[fields.timeEnd] : undefined) : undefined
    return { key: `row:${index + 1}`, row: index + 1, props, geometry, ...(time ? { time } : {}) }
  })
}
