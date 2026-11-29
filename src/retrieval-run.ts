/**
 * Running a lookup preset: decide its time span, give each query variable its value,
 * ask the database, and turn the rows into display text and AI lines. No DOM here.
 */
import { fillTemplate } from './overlay-fields'
import { parseWktPoint } from './overlay-detect'
import type { OverlayTimeSpan } from './overlay-types'
import { applyLanguages, bindQuery, presetSentence, sparqlItem, sparqlPoint, sparqlString } from './retrieval-presets'
import type { LookupDatabase } from './retrieval-wikidata'
import type { LookupLink, LookupPick, LookupPreset, LookupResult, LookupRow, LookupTarget, LookupVarSource } from './retrieval-types'

export type LookupTimeChoice = { mode: 'preset' } | { mode: 'none' } | { mode: 'custom'; span: OverlayTimeSpan } | { mode: 'layer'; id: string }

export type LookupTimeLayer = { id: string; name: string; span: OverlayTimeSpan }

export type LookupContext = {
  langs: string[]
  /** Window of the overlay time bar while a timed overlay is shown. */
  timeline?: OverlayTimeSpan
  timeLayers?: LookupTimeLayer[]
  /** [west, south, east, north] of the map view. */
  view?: [number, number, number, number]
  position?: { lat: number; lng: number } | null
  radiusM: number
  /** The lookup tab's time switch; `preset` = the preset's own rule. */
  time?: LookupTimeChoice
  onWait?: (seconds: number) => void
}

/** Wide year bounds used for "no time limit". */
const OPEN_FROM = -10000
const OPEN_TO = 10000

/** The span a preset runs with (null = no limit), following the rules in its time setting. */
export function lookupTime(preset: LookupPreset, context: Pick<LookupContext, 'timeline' | 'time' | 'timeLayers'>): OverlayTimeSpan | null {
  const choice = context.time ?? { mode: 'preset' }
  if (preset.time.follow === 'fixed') return preset.time.fixed ?? null
  if (choice.mode === 'none') return null
  if (choice.mode === 'custom') return choice.span
  if (choice.mode === 'layer') return context.timeLayers?.find((layer) => layer.id === choice.id)?.span ?? null
  return context.timeline ?? preset.time.fallback ?? null
}

export function presetUsesTime(preset: LookupPreset): boolean {
  return Object.values(preset.vars ?? {}).some((source) => source === 'time.from' || source === 'time.to')
}

const yearFrom = (span: OverlayTimeSpan | null) => (span ? Math.floor(span.start) : OPEN_FROM)
const yearTo = (span: OverlayTimeSpan | null) => (span ? Math.ceil(span.end - 1e-9) - 1 : OPEN_TO)

/** "618–907", "1949 年起", "约 1849"… for headers and the AI block. */
export function yearText(span: OverlayTimeSpan | null): string {
  if (!span) return '不限时间'
  const from = yearFrom(span)
  const to = yearTo(span)
  const year = (value: number) => (value <= 0 ? `前${1 - value}` : String(value))
  return from === to ? `${year(from)} 年` : `${year(from)}–${year(to)}`
}

/** SPARQL expression of each variable source; throws a plain message when a value is missing. */
export function variableValues(preset: LookupPreset, target: LookupTarget | undefined, entityId: string | undefined, context: LookupContext, time: OverlayTimeSpan | null): Record<string, string> {
  const need = (what: string): never => { throw new Error(`这个预设需要${what}`) }
  const view = context.view
  const value: Record<LookupVarSource, () => string> = {
    'target.id': () => sparqlItem(entityId ?? need('先认出点中的是哪个条目')),
    'target.name': () => sparqlString(target?.label ?? need('先在地图上点中一个东西')),
    'target.coord': () => (target ? sparqlPoint(target.lng, target.lat) : need('先在地图上点中一个东西')),
    'view.sw': () => (view ? sparqlPoint(view[0], view[1]) : need('地图视野')),
    'view.ne': () => (view ? sparqlPoint(view[2], view[3]) : need('地图视野')),
    position: () => (context.position ? sparqlPoint(context.position.lng, context.position.lat) : need('先放置“我”的位置')),
    radius: () => String(Math.max(0.05, context.radiusM / 1000)),
    'time.from': () => String(yearFrom(time)),
    'time.to': () => String(yearTo(time)),
  }
  return Object.fromEntries(Object.entries(preset.vars ?? {}).map(([name, source]) => [name, value[source]()]))
}

/** The query that runs: variables bound, label languages filled in. */
export function presetQuery(preset: LookupPreset, values: Record<string, string>, langs: string[]): string {
  return applyLanguages(bindQuery(preset.query ?? '', values), langs)
}

// ── display ──────────────────────────────────────────────────────────────────

const DATE_COLUMNS = new Set(['start', 'end'])

/**
 * A cell as text: "unknown value" blank nodes named, ISO dateTimes shortened (WDQS gives
 * year-precision dates as YYYY-01-01). Plain numbers are dates only in date columns.
 */
export function cellText(value: string | undefined, isDate = false): string {
  if (value === undefined) return ''
  if (/\.well-known\/genid\//.test(value)) return '（未知）'
  const date = /^([+-]?\d{1,6})(?:-(\d\d)(?:-(\d\d))?)?(T\d\d:\d\d:\d\dZ?)?$/.exec(value.trim())
  if (!date || !(date[4] || isDate)) return value
  const year = Number(date[1])
  const yearLabel = year <= 0 ? `前${1 - year}` : String(year)
  if (!date[2] || (date[2] === '01' && (!date[3] || date[3] === '01') && date[4])) return yearLabel
  return date[3] ? `${yearLabel}-${date[2]}-${date[3]}` : `${yearLabel}-${date[2]}`
}

/** Adds `when` ("1996–", "618–907") and shortens date columns, keeping the raw values too. */
export function withWhen(rows: LookupRow[]): LookupRow[] {
  return rows.map((row) => {
    const start = cellText(row.start, true)
    const end = cellText(row.end, true)
    const when = start && end ? (start === end ? start : `${start}–${end}`) : start ? `${start}–` : end ? `–${end}` : ''
    return { ...row, ...(when ? { when } : {}) }
  })
}

/** Row values for templates: dates as text. */
export function rowProps(row: LookupRow): Record<string, string> {
  const timeValue = row.valueType === 'time'
  return Object.fromEntries(Object.entries(row).map(([key, value]) =>
    [key, cellText(value, DATE_COLUMNS.has(key) || (timeValue && (key === 'value' || key === 'valueLabel')))]))
}

/** Column holding WKT points, if the rows can be drawn on the map. */
export function pointColumn(result: Pick<LookupResult, 'columns' | 'rows'>): string | undefined {
  return result.columns.find((column) => result.rows.some((row) => parseWktPoint(row[column])))
}

/** Title of a list row: the first `…Label` column, or the first column. */
export function rowTitle(row: LookupRow, columns: string[]): string {
  const label = columns.find((column) => column.endsWith('Label') && row[column]) ?? Object.keys(row).find((key) => key.endsWith('Label') && row[key])
  return cellText(label ? row[label] : row[columns[0]]) || '（无名）'
}

export function linkUrls(links: LookupLink[], target: LookupTarget | undefined, entityId: string | undefined): LookupLink[] {
  const props: Record<string, string> = {
    name: target?.label ?? '',
    id: entityId ?? '',
    lat: target ? target.lat.toFixed(5) : '',
    lng: target ? target.lng.toFixed(5) : '',
  }
  const encoded = Object.fromEntries(Object.entries(props).map(([key, value]) => [key, value ? encodeURIComponent(value) : '']))
  return links.flatMap((link) => {
    const placeholders = [...link.url.matchAll(/\{(\w+)\}/g)].map((match) => match[1])
    if (placeholders.some((name) => !encoded[name])) return []
    return [{ label: link.label, url: link.url.replace(/\{(\w+)\}/g, (_match, name: string) => encoded[name]) }]
  })
}

// ── run ──────────────────────────────────────────────────────────────────────

export async function runPreset(
  preset: LookupPreset,
  target: LookupTarget | undefined,
  entityId: string | undefined,
  context: LookupContext,
  database: LookupDatabase,
): Promise<LookupResult> {
  const time = lookupTime(preset, context)
  const base = { presetId: preset.id, presetName: preset.name, target: target ?? areaTarget(context), time, fetchedAt: Date.now() }
  if (preset.appliesTo === 'entity' && !entityId) throw new Error('没认出点中的是哪个 Wikidata 条目，可以在上面手动输入名字或编号')
  // Links still open when the entry cannot be read (they need only a name or an id).
  const entity = entityId
    ? await database.entity(entityId, context.langs).catch((error: unknown) => { if (preset.kind === 'links') return undefined; throw error })
    : undefined
  if (preset.kind === 'links') {
    // A hand-named entry only has the click position: use the entry's own coordinates.
    const place = target?.approximate && entity?.coord ? { ...target, lng: entity.coord[0], lat: entity.coord[1] } : target
    return { ...base, entity, columns: [], rows: [], links: linkUrls(preset.links ?? [], place, entityId) }
  }
  const summary = entity && preset.blocks.includes('summary') ? await database.text(entity).catch(() => undefined) : undefined
  if (preset.kind === 'entity') {
    const rows = await database.facts(entityId!, preset.properties ?? [], context.langs)
    return { ...base, entity, summary, columns: ['prop', 'propLabel', 'value', 'valueLabel', 'start', 'end'], rows: withWhen(rows) }
  }
  const query = presetQuery(preset, variableValues(preset, target, entityId, context, time), context.langs)
  const table = await database.query(query, context.onWait)
  return { ...base, entity, summary, columns: table.columns, rows: withWhen(table.rows), query }
}

function areaTarget(context: LookupContext): LookupTarget {
  const [west = 0, south = 0, east = 0, north = 0] = context.view ?? []
  return { key: 'area', source: 'base', layer: '视野', label: '当前视野', lat: (south + north) / 2, lng: (west + east) / 2, props: {} }
}

/** AI lines of a result, written with the preset's AI-line template. */
export function resultLines(preset: Pick<LookupPreset, 'ai'>, result: LookupResult, max = 40): string[] {
  const lines: string[] = []
  if (result.entity) {
    const head = [result.entity.label ?? result.target.label, result.entity.description].filter(Boolean).join('：')
    if (head) lines.push(head)
  }
  if (result.summary) lines.push(result.summary.replace(/\s+/g, ' ').slice(0, 400))
  if (preset.ai.trim()) {
    for (const row of result.rows) {
      const line = fillTemplate(preset.ai, rowProps(row))
      if (line && !lines.includes(line)) lines.push(line)
      if (lines.length >= max) break
    }
  }
  return lines
}

export function lookupPick(preset: LookupPreset, result: LookupResult): LookupPick {
  return {
    key: `${preset.id}|${result.entity?.id ?? result.target.key}|${yearText(result.time)}`,
    preset: preset.name,
    target: result.entity?.label ?? result.target.label,
    ...(presetUsesTime(preset) ? { time: yearText(result.time) } : {}),
    lines: resultLines(preset, result),
  }
}

/** `[Lookup · 预设 · 目标 · 时间]` sections for the AI block. */
export function lookupLines(picks: LookupPick[]): string[] {
  return picks.flatMap((pick) => [
    `[Lookup · ${[pick.preset, pick.target, pick.time].filter(Boolean).join(' · ')}]`,
    ...pick.lines.map((line) => `- ${line}`),
  ])
}

/** The preset sentence split into text and variables, with each variable's current value. */
export function sentenceParts(preset: LookupPreset, values: Record<string, string>): Array<{ text: string; variable?: string }> {
  const sentence = presetSentence(preset)
  const parts: Array<{ text: string; variable?: string }> = []
  let last = 0
  for (const match of sentence.matchAll(/\?\w+/g)) {
    if (match.index! > last) parts.push({ text: sentence.slice(last, match.index) })
    parts.push({ text: values[match[0]] ?? match[0], variable: match[0] })
    last = match.index! + match[0].length
  }
  if (last < sentence.length) parts.push({ text: sentence.slice(last) })
  return parts
}
