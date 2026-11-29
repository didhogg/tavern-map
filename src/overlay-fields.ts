/**
 * How overlay columns are named and shown. Nothing here changes the data: a column keeps
 * its original name in the file, and only its display name and visibility are configured.
 *
 * Field descriptions are found automatically, in this order (FIELD_SOURCES):
 *   1. an overlay backup package (the spec already carries fieldMeta),
 *   2. a Frictionless Data Package / Table Schema file next to the data
 *      (datapackage.json: resources[].schema.fields[] { name, title, description }),
 *   3. a W3C CSVW metadata file next to the data
 *      (*-metadata.json: tableSchema.columns[] { name, titles, dc:description }),
 *   4. the open-data portal's own column descriptions (Socrata),
 *   5. the settings the user gave the same set of columns last time.
 */
import { isEmptyValue } from './overlay-detect'
import type { OverlayFieldMeta, OverlayRecord, OverlaySpec } from './overlay-types'

export type FieldDescriptions = Record<string, { title?: string; description?: string }>

type Where = 'detail' | 'ai' | 'list'
const DEFAULTS: Record<Where, boolean> = { detail: true, ai: true, list: false }

export function fieldLabel(spec: Pick<OverlaySpec, 'fieldMeta'>, column: string): string {
  return spec.fieldMeta?.[column]?.label?.trim() || column
}

export function columnShown(spec: Pick<OverlaySpec, 'fieldMeta'>, column: string, where: Where): boolean {
  return spec.fieldMeta?.[column]?.[where] ?? DEFAULTS[where]
}

const ISO_DATE_TIME = /^(-?\d{4,})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/

/** Value as shown to people: ISO date-times become "2022-01-01" or "2022-01-01 13:05". */
export function displayValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  const text = String(value)
  const match = ISO_DATE_TIME.exec(text.trim())
  if (!match) return text
  const [, y, m, d, hh, mm, ss] = match
  const time = hh === '00' && mm === '00' && (!ss || ss === '00') ? '' : ` ${hh}:${mm}`
  return `${y}-${m}-${d}${time}`
}

/** A record's title: the title columns joined, or the name/category column, or its row. */
/**
 * Fill a `{column}` template (QGIS display-name / uMap popup style) with a record's values.
 * Unknown or empty columns become empty text; separators left dangling by empty values
 * (" · ", ", ", "（）") are tidied. Returns '' when nothing was filled in.
 */
export function fillTemplate(template: string, props: Record<string, unknown>): string {
  let filled = 0
  const text = template.replace(/\{([^{}]+)\}/g, (_match, column: string) => {
    const value = props[column.trim()]
    if (isEmptyValue(value)) return ''
    filled += 1
    return displayValue(value)
  })
  if (!filled) return ''
  return text
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/(\s*[·,，;；|]\s*)+(?=\s*[·,，;；|]|\s*$)/g, '')
    .replace(/^\s*[·,，;；|]\s*/, '')
    .trim()
}

/** Example template for a layer's inputs: its title columns (or name / category) as `{column}`. */
export function templateHint(spec: OverlaySpec): string {
  const columns = spec.titleColumns?.length ? spec.titleColumns : [spec.fields.name ?? spec.fields.category, spec.fields.time].filter((c): c is string => !!c)
  return columns.length ? columns.map((column) => `{${column}}`).join(' · ') : '{列名} · {列名}'
}

export function recordTitle(spec: OverlaySpec, record: Pick<OverlayRecord, 'key' | 'props' | 'row'>): string {
  const templated = spec.templates?.title ? fillTemplate(spec.templates.title, record.props) : ''
  if (templated) return templated
  const parts = (spec.titleColumns ?? [])
    .map((column) => record.props[column])
    .filter((value) => !isEmptyValue(value))
    .map(displayValue)
  if (parts.length) return parts.join(' · ')
  for (const column of [spec.fields.name, spec.fields.category]) {
    if (column && !isEmptyValue(record.props[column])) return displayValue(record.props[column])
  }
  return record.row !== undefined ? `第 ${record.row} 行` : record.key
}

/** "label value" pairs for one place (details, AI, nearby lines), in column order. */
export function shownFields(spec: OverlaySpec, props: Record<string, unknown>, where: Where, columns = spec.columns.length ? spec.columns : Object.keys(props)): Array<[string, string]> {
  return columns
    .filter((column) => columnShown(spec, column, where))
    .filter((column) => where === 'detail' || !isEmptyValue(props[column]))
    .map((column) => [fieldLabel(spec, column), displayValue(props[column])])
}

// ── description files ───────────────────────────────────────────────────────

function text(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (Array.isArray(value)) return text(value[0])
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return text(record.und ?? record.en ?? Object.values(record)[0])
  }
  return undefined
}

function addField(out: FieldDescriptions, name: unknown, title: unknown, description: unknown): void {
  if (typeof name !== 'string' || !name) return
  const entry = { title: text(title), description: text(description) }
  if (entry.title || entry.description) out[name] = entry
}

/** Frictionless Data Package (datapackage.json) or a bare Table Schema. */
export function readFrictionless(json: unknown, dataFileName?: string): FieldDescriptions | undefined {
  if (!json || typeof json !== 'object') return undefined
  const root = json as Record<string, unknown>
  const schemas: unknown[] = []
  if (Array.isArray(root.fields)) schemas.push(root)
  if (Array.isArray(root.resources)) {
    const resources = root.resources as Array<Record<string, unknown>>
    const base = dataFileName?.split('/').pop()
    const matching = resources.filter((resource) => {
      const path = Array.isArray(resource.path) ? resource.path[0] : resource.path
      return !base || (typeof path === 'string' && path.split('/').pop() === base) || resource.name === base?.replace(/\.[^.]+$/, '')
    })
    for (const resource of matching.length ? matching : resources) if (resource.schema) schemas.push(resource.schema)
  }
  const out: FieldDescriptions = {}
  for (const schema of schemas) {
    const fields = (schema as { fields?: Array<Record<string, unknown>> }).fields ?? []
    for (const field of fields) addField(out, field.name, field.title, field.description)
  }
  return Object.keys(out).length ? out : undefined
}

/** W3C CSV on the Web metadata (csv-metadata.json / <file>-metadata.json). */
export function readCsvw(json: unknown, dataFileName?: string): FieldDescriptions | undefined {
  if (!json || typeof json !== 'object') return undefined
  const root = json as Record<string, unknown>
  const tables = Array.isArray(root.tables) ? (root.tables as Array<Record<string, unknown>>) : [root]
  const base = dataFileName?.split('/').pop()
  const matching = tables.filter((table) => !base || typeof table.url !== 'string' || table.url.split('/').pop() === base)
  const out: FieldDescriptions = {}
  for (const table of matching.length ? matching : tables) {
    const columns = (table.tableSchema as { columns?: Array<Record<string, unknown>> } | undefined)?.columns ?? []
    for (const column of columns) addField(out, column.name, column.titles, column['dc:description'] ?? column.description)
  }
  return Object.keys(out).length ? out : undefined
}

/** Registry of description-file readers, tried in order on every JSON file found with the data. */
export const DESCRIPTION_READERS: Array<{ label: string; read: (json: unknown, dataFileName?: string) => FieldDescriptions | undefined }> = [
  { label: '数据说明文件（Frictionless datapackage.json）', read: readFrictionless },
  { label: '数据说明文件（W3C CSVW）', read: readCsvw },
]

/** Fill display names and explanations from descriptions; settings the user already made win. */
export function applyDescriptions(meta: Record<string, OverlayFieldMeta> | undefined, descriptions: FieldDescriptions): Record<string, OverlayFieldMeta> {
  const next: Record<string, OverlayFieldMeta> = { ...(meta ?? {}) }
  for (const [column, entry] of Object.entries(descriptions)) {
    const current = next[column] ?? {}
    const addsLabel = !current.label && !!entry.title && entry.title !== column
    const addsDescription = !current.description && !!entry.description
    if (!addsLabel && !addsDescription) continue
    next[column] = {
      ...current,
      ...(current.label || !entry.title || entry.title === column ? {} : { label: entry.title }),
      ...(current.description || !entry.description ? {} : { description: entry.description }),
    }
  }
  return next
}

/** Same columns → same remembered field settings. */
export function columnSignature(columns: string[]): string {
  return [...columns].sort().join('\u0001')
}
