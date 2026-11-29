/**
 * Guess which column plays which role in a local file. Every rule lives in the
 * registry below; nothing names a particular dataset. The guess only fills the
 * import preview defaults, and the user can change each one.
 */
import type { Geometry } from 'geojson'
import type { OverlayFieldMap } from './overlay-types'
import { parseTimeValue } from './overlay-time'

/** Cell texts treated as empty when detecting and counting. The data itself keeps them. */
export const EMPTY_VALUES = new Set(['', '(null)', 'null', 'NULL', 'Null', 'N/A', 'n/a', 'NA', 'NaN', 'none', 'None', '-'])

export function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'number') return !Number.isFinite(value)
  return typeof value === 'string' && EMPTY_VALUES.has(value.trim())
}

const WKT_POINT = /^\s*POINT\s*Z?\s*\(\s*([+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s+([+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i

export function parseWktPoint(value: unknown): [number, number] | null {
  if (typeof value !== 'string') return null
  const match = WKT_POINT.exec(value)
  if (!match) return null
  const point: [number, number] = [Number(match[1]), Number(match[2])]
  return validLngLat(point[0], point[1]) ? point : null
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || isEmptyValue(value)) return null
  const number = Number(value.trim())
  return Number.isFinite(number) ? number : null
}

/** A usable coordinate: in range and not the 0,0 "no location" placeholder. */
export function validLngLat(lng: number, lat: number): boolean {
  return Number.isFinite(lng) && Number.isFinite(lat) && lng >= -180 && lng <= 180 && lat >= -90 && lat <= 90 && !(lng === 0 && lat === 0)
}

export function pointOf(props: Record<string, unknown>, fields: OverlayFieldMap): Geometry | null {
  if (fields.lng && fields.lat) {
    const lng = toNumber(props[fields.lng])
    const lat = toNumber(props[fields.lat])
    if (lng !== null && lat !== null && validLngLat(lng, lat)) return { type: 'Point', coordinates: [lng, lat] }
  }
  if (fields.wkt) {
    const point = parseWktPoint(props[fields.wkt])
    if (point) return { type: 'Point', coordinates: point }
  }
  return null
}

export type ColumnStats = {
  column: string
  filled: number
  distinct: number
  /** Distinct count stops growing here. */
  distinctCapped: boolean
  samples: string[]
  latRatio: number
  lngRatio: number
  numberRatio: number
  timeRatio: number
  /** Share of whole numbers that could be years (-9999..9999). */
  yearRatio: number
  wktRatio: number
  unique: boolean
}

const DISTINCT_CAP = 1000

export function columnStats(columns: string[], rows: Array<Record<string, unknown>>): ColumnStats[] {
  return columns.map((column) => {
    let filled = 0, lat = 0, lng = 0, numbers = 0, zeros = 0, times = 0, years = 0, wkt = 0
    const distinct = new Set<string>()
    let capped = false
    const samples: string[] = []
    for (const row of rows) {
      const value = row[column]
      if (isEmptyValue(value)) continue
      filled += 1
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      if (samples.length < 3 && !samples.includes(text)) samples.push(text)
      if (!capped) {
        distinct.add(text)
        if (distinct.size > DISTINCT_CAP) capped = true
      }
      const number = toNumber(value)
      if (number !== null) {
        numbers += 1
        if (number === 0) zeros += 1
        if (number >= -90 && number <= 90 && number !== 0) lat += 1
        if (number >= -180 && number <= 180 && number !== 0) lng += 1
        if (Number.isInteger(number) && number >= -9999 && number <= 9999) years += 1
      }
      if (number === null && parseTimeValue(value)) times += 1
      if (parseWktPoint(value)) wkt += 1
    }
    const ratio = (count: number) => (filled ? count / filled : 0)
    // 0 is the usual "no location" placeholder: it neither supports nor refutes a coordinate column.
    const coordRatio = (count: number) => (filled - zeros > 0 ? count / (filled - zeros) : 0)
    return {
      column,
      filled,
      distinct: distinct.size,
      distinctCapped: capped,
      samples,
      latRatio: coordRatio(lat),
      lngRatio: coordRatio(lng),
      numberRatio: ratio(numbers),
      timeRatio: ratio(times),
      yearRatio: ratio(years),
      wktRatio: ratio(wkt),
      unique: !capped ? distinct.size === filled && filled === rows.length : false,
    }
  })
}

type Rule = {
  field: keyof OverlayFieldMap
  /** Column-name pattern; tried first. */
  names?: RegExp
  /** Content test; a column must pass it (with or without a name match). */
  accept: (stats: ColumnStats, rowCount: number) => boolean
  /** May a column be chosen by content alone, without a name match? */
  contentOnly?: boolean
}

const MOSTLY = 0.9
const datedOrYears = (s: ColumnStats) => s.filled > 0 && (s.timeRatio >= MOSTLY || s.yearRatio >= MOSTLY)

/** The detection registry. Order matters only for tie-breaking within one field. */
export const FIELD_RULES: Rule[] = [
  { field: 'lat', names: /^(lat|latitude|y|纬度|緯度)$|(^|_)(lat|latitude)($|_)/i, accept: (s) => s.filled > 0 && s.latRatio >= MOSTLY },
  { field: 'lng', names: /^(lon|lng|long|longitude|x|经度|經度)$|(^|_)(lon|lng|longitude)($|_)/i, accept: (s) => s.filled > 0 && s.lngRatio >= MOSTLY },
  { field: 'wkt', names: /geom|geometry|the_geom|geocoded|wkt|location|point/i, accept: (s) => s.filled > 0 && s.wktRatio >= MOSTLY, contentOnly: true },
  // Time: a start-like name wins over any other date column; an end-like one becomes the end
  // column. Only start/end-named columns may hold plain whole years (KML "0725"): a column such
  // as POP_YEAR (year of an estimate) must not turn a layer into a time layer by itself.
  { field: 'time', names: /(^|[._\s-])(start|begin|from|since)($|[._\s-]|date|time|year)|起始|开始|開始|始/i, accept: datedOrYears },
  { field: 'time', names: /date|time|_dt$|^dt$|year|day|month|日期|时间|時間|年份|年/i, accept: (s) => s.filled > 0 && s.timeRatio >= MOSTLY },
  { field: 'time', accept: (s) => s.filled > 0 && s.timeRatio >= MOSTLY, contentOnly: true },
  { field: 'timeEnd', names: /(^|[._\s-])(end|until|till|to)($|[._\s-]|date|time|year)|结束|結束|终止|止/i, accept: datedOrYears },
  { field: 'name', names: /^(name|title|label|名称|名字|名稱|标题)$/i, accept: (s) => s.filled > 0 },
  { field: 'wikidata', names: /^(wikidata|wikidata[._\s-]?id|qid|wd[._-]?id|wikipedia|wiki)$|wikidata/i, accept: (s) => s.filled > 0 && s.samples.some((sample) => /\bQ[1-9]\d*\b|wikipedia\.org\/wiki\/|^[a-z]{2,3}:\S/.test(sample)) },
  { field: 'category', names: /type|category|class|kind|desc|flag|status|类|類|类型|分类/i, accept: (s) => !s.distinctCapped && s.distinct >= 2 && s.distinct <= 200 && s.numberRatio < MOSTLY, contentOnly: true },
  { field: 'id', names: /(^|_)(id|key|num|uid|code)($|_)|编号|編號/i, accept: (s) => s.unique, contentOnly: true },
]

export function detectFields(columns: string[], rows: Array<Record<string, unknown>>): { fields: OverlayFieldMap; stats: ColumnStats[] } {
  const stats = columnStats(columns, rows)
  const fields: OverlayFieldMap = {}
  const used = new Set<string>()
  for (const rule of FIELD_RULES) {
    if (fields[rule.field]) continue
    if (rule.field === 'wkt' && fields.lat && fields.lng) continue
    if (rule.field === 'timeEnd' && !fields.time) continue
    const byName = stats.find((s) => !used.has(s.column) && rule.names?.test(s.column) && rule.accept(s, rows.length))
    const byContent = rule.contentOnly ? stats.find((s) => !used.has(s.column) && rule.accept(s, rows.length)) : undefined
    const chosen = byName ?? byContent
    if (!chosen) continue
    fields[rule.field] = chosen.column
    used.add(chosen.column)
  }
  if (!(fields.lat && fields.lng)) {
    delete fields.lat
    delete fields.lng
  }
  return { fields, stats }
}
