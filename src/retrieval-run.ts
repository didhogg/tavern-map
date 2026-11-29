/**
 * Running a lookup preset: decide its time span, give each query variable its value,
 * ask the database, and turn the rows into display text and AI lines. No DOM here.
 */
import { fillTemplate } from './overlay-fields'
import { overlaps, parseTimeValue, timeText } from './overlay-time'
import { parseWktPoint } from './overlay-detect'
import type { OverlayTimeSpan } from './overlay-types'
import { applyLanguages, bindQuery, presetSentence, sparqlItem, sparqlPoint, sparqlString } from './retrieval-presets'
import { wikipediaPageOf, type LookupDatabase } from './retrieval-wikidata'
import type { LookupLink, LookupPick, LookupPreset, LookupResult, LookupRow, LookupTarget, LookupVarSource } from './retrieval-types'

export type LookupTimeChoice = { mode: 'preset' } | { mode: 'none' } | { mode: 'custom'; span: OverlayTimeSpan } | { mode: 'layer'; id: string; span?: OverlayTimeSpan }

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
  if (choice.mode === 'none') return null
  if (choice.mode === 'custom') return choice.span
  if (choice.mode === 'layer') return context.timeLayers?.find((layer) => layer.id === choice.id)?.span ?? choice.span ?? null
  return context.timeline ?? (preset.time.follow === 'fixed' ? preset.time.fixed : preset.time.fallback) ?? null
}

export function presetUsesTime(preset: LookupPreset): boolean {
  return Object.values(preset.vars ?? {}).some((source) => source === 'time.from' || source === 'time.to')
}

const yearFrom = (span: OverlayTimeSpan | null) => (span ? Math.floor(span.start) : OPEN_FROM)
const yearTo = (span: OverlayTimeSpan | null) => (span ? Math.ceil(span.end - 1e-9) - 1 : OPEN_TO)

/** "618–907", "1949 年起", "约 1849"… for headers and the AI block. */
export function yearText(span: OverlayTimeSpan | null): string {
  if (!span) return '不限时间'
  if (!Number.isInteger(span.start) || !Number.isInteger(span.end)) return timeText(span)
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

const DATE_COLUMNS = new Set(['start', 'end', 'point'])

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

function datedValue(value: string | undefined, precision?: string): OverlayTimeSpan | null {
  if (!value) return null
  const display = cellText(value, true)
  const date = /^[+-]?\d+(?:-\d\d(?:-\d\d)?)?/.exec(value)?.[0]
  if (!date) return parseTimeValue(display)
  if (precision === '9') return parseTimeValue(date.replace(/-\d\d(?:-\d\d)?$/, ''))
  if (precision === '10') return parseTimeValue(date.replace(/(-\d\d)-\d\d$/, '$1'))
  if (precision === '11') return parseTimeValue(date)
  return parseTimeValue(display.startsWith('前') ? date.replace(/-01-01$/, '') : display)
}

const historyGroups: Array<[string, readonly string[]]> = [
  ['政权与归属', ['P17', 'P131', 'P276', 'P361']],
  ['事件', ['P571', 'P1619', 'P576', 'P3999', 'P585', 'P793', 'P1365', 'P1366']],
  ['人口', ['P1082']],
  ['文化', ['P1435', 'P37', 'P149', 'P366']],
]

/** An event date is a point in time. An explicitly recorded lifetime can have an open end. */
export function lookupRowTime(row: LookupRow): OverlayTimeSpan | undefined {
  const point = row.pointPrecision && Number(row.pointPrecision) < 9 ? null : datedValue(row.point, row.pointPrecision)
  if (point) return point
  const start = datedValue(row.start, row.startPrecision)
  const end = datedValue(row.end, row.endPrecision)
  if (start || end) {
    if (row.kind === '事件' && (!start || !end)) return start ?? end ?? undefined
    return { start: start?.start ?? -Infinity, end: end?.end ?? Infinity }
  }
  return row.valueType === 'time' ? datedValue(row.value, row.valuePrecision) ?? undefined : undefined
}

export function filterLookupRows(rows: LookupRow[], time: OverlayTimeSpan | null, historical = false): LookupRow[] {
  if (!time) return rows
  return rows.filter((row) => {
    const date = lookupRowTime(row)
    if (date) return overlaps(date, time)
    return !historical && !['P17', 'P131', 'P1082', 'P36'].includes(row.prop)
  })
}

/** Keep original values for the link and precise filtering. */
export function withWhen(rows: LookupRow[]): LookupRow[] {
  return rows.map((row) => {
    const date = lookupRowTime(row)
    const start = cellText(row.start, true)
    const end = cellText(row.end, true)
    const when = date && (row.point || row.kind === '事件' && (row.startPrecision || row.endPrecision))
      ? timeText(date)
      : start && end ? (start === end ? start : `${start}–${end}`) : start ? `${start}–` : end ? `–${end}` : ''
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
  const localRows = filterLookupRows(target?.localRows ?? [], time, preset.includePlaceHistory)
  if (preset.appliesTo === 'entity' && !entityId && !target?.localRows?.length) throw new Error('没认出点中的是哪个 Wikidata 条目，可以在上面手动输入名字或编号')
  // Links still open when the entry cannot be read (they need only a name or an id).
  const entity = entityId
    ? await database.entity(entityId, context.langs).catch((error: unknown) => { if (preset.kind === 'links' || localRows.length) return undefined; throw error })
    : undefined
  if (preset.kind === 'links') {
    // A hand-named entry only has the click position: use the entry's own coordinates.
    const place = target?.approximate && entity?.coord ? { ...target, lng: entity.coord[0], lat: entity.coord[1] } : target
    return { ...base, entity, columns: [], rows: [], links: linkUrls(preset.links ?? [], place, entityId) }
  }
  const summary = entity && preset.blocks.includes('summary') && (!time || !preset.includePlaceHistory) ? await database.text(entity).catch(() => undefined) : undefined
  if (preset.kind === 'entity' || !entity && target?.localRows?.length) {
    const rows = entity ? await database.facts(entity.id, preset.properties ?? [], context.langs).catch((error: unknown) => { if (localRows.length) return []; throw error }) : []
    return { ...base, entity, summary, columns: ['prop', 'propLabel', 'value', 'valueLabel', 'start', 'end'], rows: withWhen([...localRows, ...filterLookupRows(rows, time)]) }
  }
  const query = presetQuery(preset, variableValues(preset, target, entityId, context, time), context.langs)
  let warning: string | undefined
  const own = preset.includePlaceHistory && entity
    ? await database.facts(entity.id, historyGroups.flatMap(([, properties]) => properties), context.langs)
      .then((facts) => facts.map((row) => ({ ...row,
        kind: historyGroups.find(([, properties]) => properties.includes(row.prop))?.[0] ?? '其他',
        fact: row.propLabel,
      })))
      .catch(() => { warning = '暂时无法读取地点本身的资料。'; return [] })
    : []
  const table = await database.query(query, context.onWait).catch((error: unknown) => {
    if (!preset.includePlaceHistory && !localRows.length) throw error
    warning = [warning, '关联记录暂不可用，可重试。'].filter(Boolean).join(' ')
    return { columns: [], rows: [] }
  })
  return { ...base, entity, summary, columns: table.columns, rows: withWhen([
    ...localRows, ...filterLookupRows([...own, ...table.rows], time, preset.includePlaceHistory),
  ]), query, warning }
}

function areaTarget(context: LookupContext): LookupTarget {
  const [west = 0, south = 0, east = 0, north = 0] = context.view ?? []
  return { key: 'area', source: 'base', layer: '视野', label: '当前视野', lat: (south + north) / 2, lng: (west + east) / 2, props: {} }
}

function webUrl(value?: string): string | undefined {
  if (!value || !/^https?:\/\//i.test(value)) return undefined
  try {
    const url = new URL(value)
    return url.username || url.password ? undefined : url.href
  } catch { return undefined }
}

export function lookupRowLink(row: LookupRow): { url: string; id?: string; source?: string; wiki?: { lang: string; title: string } } | undefined {
  const otherLinks = Object.entries(row).flatMap(([key, value]) =>
    key !== 'sourceUrl' && /^https?:\/\//i.test(value) ? [value] : [])
  const values = [row.value, row.item, row.place, row.event, row.subject, row.url, row.link, row.wikipedia, ...otherLinks]
  const source = webUrl(row.sourceUrl)
  for (const value of values) {
    if (!value) continue
    const id = /^(?:(?:wd:)|(?:https?:\/\/www\.wikidata\.org\/(?:wiki|entity)\/))?(Q[1-9]\d*)$/.exec(value)?.[1]
    if (id) return { id, url: `https://www.wikidata.org/wiki/${id}`, source }
    const url = webUrl(value)
    if (url) return { url, wiki: wikipediaPageOf(url), source }
  }
  if (row.prop === 'P18' && row.value) return { url: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(row.value)}`, source }
  return source ? { url: source, wiki: wikipediaPageOf(source) } : undefined
}

export function lookupRowLabel(row: LookupRow): string {
  const props = rowProps(row)
  const caption = props.propLabel || props.fact || props.kind || '资料'
  const value = props.valueLabel || props.value || props.nameLabel || props.placeLabel
  const date = row.valueType === 'time' && row.valuePrecision ? lookupRowTime(row) : undefined
  const main = date ? timeText(date) : value
  const precision = row.valuePrecision || row.pointPrecision
  const detail = precision === '9' ? '仅知年份' : precision === '10' ? '仅知年月' : ''
  return [main ? `${caption}：${main}` : caption, props.when, detail].filter(Boolean).join(' · ')
}

export function lookupRowIdentity(result: LookupResult, row: LookupRow): string {
  return JSON.stringify([result.entity?.id ?? result.target.key, row])
}

export function cleanLookupText(value: string): string {
  return value.replace(/(?:来源|出处|Wikidata)\s*[:：][^\n]*/gi, '').replace(/https?:\/\/[^\s）)>]+/gi, '').replace(/\b[QP]\d+\b/g, '').replace(/\s+/g, ' ').trim()
}

/** AI lines of a result, written with the preset's AI-line template. */
export function resultLines(preset: Pick<LookupPreset, 'ai'>, result: LookupResult, max = 40): string[] {
  const lines: string[] = []
  if (result.entity) {
    const head = [result.entity.label ?? result.target.label, !result.time && result.entity.description].filter(Boolean).join('：')
    if (head) lines.push(cleanLookupText(head))
  }
  if (result.summary && !result.time) lines.push(cleanLookupText(result.summary).slice(0, 400))
  if (preset.ai.trim()) {
    for (const row of result.rows) {
      if (row.prop === 'P625' || row.prop === 'P18') continue
      const raw = preset.ai.includes('{fact}') ? lookupRowLabel(row) : fillTemplate(preset.ai, rowProps(row))
      const line = cleanLookupText(raw).replace(/[：:·\s]+$/g, '')
      if (row.value && !cleanLookupText(row.valueLabel ?? row.value) && !row.when) continue
      if (line && !lines.includes(line)) lines.push(line)
      if (lines.length >= max) break
    }
  }
  return lines
}

export function lookupPick(preset: LookupPreset, result: LookupResult): LookupPick {
  return {
    key: `${preset.id}|${result.entity?.id ?? result.target.key}|${JSON.stringify(result.time)}`,
    preset: preset.name,
    target: result.entity?.label ?? result.target.label,
    ...(result.time || presetUsesTime(preset) ? { time: yearText(result.time) } : {}),
    targetId: result.target.wikidata ?? result.target.key,
    window: JSON.stringify(result.time),
    lines: resultLines(preset, result),
  }
}

/** `[Lookup · 预设 · 目标 · 时间]` sections for the AI block. */
export function lookupLines(picks: LookupPick[]): string[] {
  const sent = new Set<string>()
  return picks.flatMap((pick) => {
    const lines = pick.lines.filter((line) => {
      const key = `${pick.window ?? pick.time ?? ''}|${line.trim()}`
      if (sent.has(key)) return false
      sent.add(key)
      return true
    })
    return lines.length ? [
      `[Lookup · ${[pick.preset, pick.target, pick.time].filter(Boolean).join(' · ')}]`,
      ...lines.map((line) => `- ${line}`),
    ] : []
  })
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
