/**
 * Lookup presets: the file format, the built-in list, reading the WDQS `#TEMPLATE` line and
 * binding variables. Binding follows the WDQS Query Helper: a template variable's value is the
 * expression in its `BIND(… AS ?var)` line, so the stored query always runs as it is when
 * pasted into query.wikidata.org, and the plugin only swaps those expressions.
 */
import general from './presets/general.json' with { type: 'json' }
import history from './presets/history.json' with { type: 'json' }
import tourism from './presets/tourism.json' with { type: 'json' }
import sameType from './presets/same-type.json' with { type: 'json' }
import links from './presets/links.json' with { type: 'json' }
import {
  PRESET_FILE_KEY,
  PRESET_FILE_VERSION,
  type LookupAppliesTo,
  type LookupAreaRule,
  type LookupBlock,
  type LookupListTags,
  type LookupResultTags,
  type LookupPreset,
  type LookupPresetKind,
  type LookupTimeRule,
  type LookupVarSource,
} from './retrieval-types'
import type { OverlayTimeSpan } from './overlay-types'
import { readZip, writeZip } from './layer-zip'

/** Value sources a variable can take (editor dropdown + binding). */
export const VARIABLE_SOURCES: Array<{ id: LookupVarSource; label: string }> = [
  { id: 'target.id', label: '点中的东西（Wikidata 编号）' },
  { id: 'target.name', label: '点中的东西的名字' },
  { id: 'target.coord', label: '点中的位置' },
  { id: 'view.sw', label: '视野西南角' },
  { id: 'view.ne', label: '视野东北角' },
  { id: 'position', label: '我的位置' },
  { id: 'radius', label: '附近范围（公里）' },
  { id: 'time.from', label: '时间段起（年）' },
  { id: 'time.to', label: '时间段止（年）' },
]

export const LOOKUP_BLOCKS: Array<{ id: LookupBlock; label: string }> = [
  { id: 'summary', label: '摘要' },
  { id: 'facts', label: '属性表' },
  { id: 'list', label: '列表' },
  { id: 'count', label: '统计' },
]

export const PRESET_KINDS: Array<{ id: LookupPresetKind; label: string }> = [
  { id: 'entity', label: '条目属性（不经过查询服务）' },
  { id: 'sparql', label: '查询语句（SPARQL）' },
  { id: 'links', label: '打开网址' },
]

export const APPLIES_TO: Array<{ id: LookupAppliesTo; label: string }> = [
  { id: 'entity', label: '认出的条目' },
  { id: 'any', label: '任何东西（有名字就行）' },
  { id: 'area', label: '一块区域（不需要点中东西）' },
]

/** Which entries an area search keeps (editor radio + area rules). */
export const AREA_FILTERS: Array<{ id: LookupAreaRule['keep']; label: string }> = [
  { id: 'all', label: '圈里全部' },
  { id: 'any', label: '有这些资料之一的' },
  { id: 'value', label: '某项资料有值的（可限定取值）' },
]

/** How the area list is tagged. */
export const LIST_GROUPINGS: Array<{ id: LookupListTags['by']; label: string }> = [
  { id: 'value', label: '某项资料的值' },
  { id: 'century', label: '某个时间按年代' },
  { id: 'distance', label: '距离远近' },
]

/** How one entry's result is tagged. */
export const RESULT_GROUPINGS: Array<{ id: LookupResultTags['by']; label: string }> = [
  { id: 'none', label: '不分标签' },
  { id: 'sections', label: '预设里的属性分组' },
  { id: 'column', label: '查询结果的某一列' },
]

const PROPERTY = /^P[1-9]\d*$/
const ITEM = /^Q[1-9]\d*$/

const propertyList = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && PROPERTY.test(id)))] : []

export function areaRule(value: unknown): LookupAreaRule | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (raw.keep === 'all') return { keep: 'all' }
  if (raw.keep === 'any') { const properties = propertyList(raw.properties); return properties.length ? { keep: 'any', properties } : undefined }
  if (raw.keep === 'value' && typeof raw.property === 'string' && PROPERTY.test(raw.property)) {
    const values = Array.isArray(raw.values) ? raw.values.filter((id): id is string => typeof id === 'string' && ITEM.test(id)) : []
    return { keep: 'value', property: raw.property, ...(values.length ? { values } : {}) }
  }
  return undefined
}

export function listTags(value: unknown): LookupListTags | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (raw.by === 'distance') return { by: 'distance' }
  if ((raw.by === 'value' || raw.by === 'century') && typeof raw.property === 'string' && PROPERTY.test(raw.property)) return { by: raw.by, property: raw.property }
  return undefined
}

export function resultTags(value: unknown): LookupResultTags | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (raw.by === 'none') return { by: 'none' }
  if (raw.by === 'column' && typeof raw.column === 'string' && /^\w+$/.test(raw.column)) return { by: 'column', column: raw.column }
  if (raw.by === 'sections' && Array.isArray(raw.sections)) {
    const sections = raw.sections.flatMap((section) => {
      if (!section || typeof section !== 'object') return []
      const { label, properties } = section as Record<string, unknown>
      return typeof label === 'string' && label.trim() ? [{ label: label.trim(), properties: propertyList(properties) }] : []
    })
    return sections.length ? { by: 'sections', sections } : undefined
  }
  return undefined
}

/** The rules a preset uses, with the defaults of files that do not name them. */
export const presetArea = (preset: LookupPreset): LookupAreaRule => preset.area ?? { keep: 'all' }
export const presetListTags = (preset: LookupPreset): LookupListTags => preset.listTags ?? { by: 'value', property: 'P31' }
export const presetResultTags = (preset: LookupPreset): LookupResultTags => preset.resultTags ?? { by: 'none' }

const isOneOf = <T extends string>(list: Array<{ id: T }>, value: unknown): value is T =>
  typeof value === 'string' && list.some((item) => item.id === value)

function span(value: unknown): OverlayTimeSpan | null | undefined {
  if (value === null) return null
  if (!value || typeof value !== 'object') return undefined
  const { start, end } = value as Record<string, unknown>
  return typeof start === 'number' && typeof end === 'number' && end > start ? { start, end } : undefined
}

function timeRule(value: unknown): LookupTimeRule {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const follow = raw.follow === 'fixed' ? 'fixed' : 'timeline'
  const fallback = span(raw.fallback)
  const fixed = span(raw.fixed)
  return {
    follow,
    ...(fallback !== undefined ? { fallback } : {}),
    ...(fixed !== undefined ? { fixed } : {}),
  }
}

/** Read one preset from a parsed file. Throws with a plain message when it is not a preset. */
export function parsePreset(value: unknown): LookupPreset {
  if (!value || typeof value !== 'object') throw new Error('不是检索预设文件')
  const raw = value as Record<string, unknown>
  if (raw[PRESET_FILE_KEY] === undefined) throw new Error('不是检索预设文件（缺少 tavernMapLookupPreset 标记）')
  if (typeof raw[PRESET_FILE_KEY] !== 'number' || raw[PRESET_FILE_KEY] > PRESET_FILE_VERSION) throw new Error('预设文件版本比插件新，请先更新插件')
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : ''
  if (!name) throw new Error('预设没有名字')
  if (!isOneOf(PRESET_KINDS, raw.kind)) throw new Error(`预设“${name}”的类型无法识别`)
  const kind = raw.kind
  const preset: LookupPreset = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : '',
    name,
    appliesTo: isOneOf(APPLIES_TO, raw.appliesTo) ? raw.appliesTo : 'entity',
    kind,
    time: timeRule(raw.time),
    blocks: Array.isArray(raw.blocks) ? raw.blocks.filter((block): block is LookupBlock => isOneOf(LOOKUP_BLOCKS, block)) : [],
    ai: typeof raw.ai === 'string' ? raw.ai : '',
  }
  if (raw.builtin === true) preset.builtin = true
  const area = areaRule(raw.area)
  if (area) preset.area = area
  const list = listTags(raw.listTags)
  if (list) preset.listTags = list
  const result = resultTags(raw.resultTags)
  if (result) preset.resultTags = result
  if (typeof raw.template === 'string') preset.template = raw.template
  if (kind === 'sparql') {
    if (typeof raw.query !== 'string' || !/\bSELECT\b/i.test(raw.query)) throw new Error(`预设“${name}”没有查询语句`)
    preset.query = raw.query
    if (raw.includePlaceHistory === true) preset.includePlaceHistory = true
    const vars = raw.vars && typeof raw.vars === 'object' ? (raw.vars as Record<string, unknown>) : {}
    preset.vars = Object.fromEntries(Object.entries(vars).filter(([name, source]) => /^\?\w+$/.test(name) && isOneOf(VARIABLE_SOURCES, source))) as Record<string, LookupVarSource>
  }
  if (kind === 'entity') {
    preset.properties = Array.isArray(raw.properties) ? raw.properties.filter((id): id is string => typeof id === 'string' && /^P\d+$/.test(id)) : []
    if (!preset.properties.length) throw new Error(`预设“${name}”没有列出属性`)
  }
  if (kind === 'links') {
    preset.links = Array.isArray(raw.links)
      ? raw.links.flatMap((link) => link && typeof link.label === 'string' && typeof link.url === 'string' ? [{ label: link.label, url: link.url }] : [])
      : []
  }
  return preset
}

/** The file text of one preset (the same shape the built-in files use). */
export function presetFileText(preset: LookupPreset): string {
  const { builtin: _builtin, ...rest } = preset
  return `${JSON.stringify({ [PRESET_FILE_KEY]: PRESET_FILE_VERSION, ...rest }, null, 2)}\n`
}

export const BUILTIN_PRESETS: LookupPreset[] = [general, history, tourism, sameType, links].map((file) => parsePreset(file))
export const DEFAULT_PRESET_ID = BUILTIN_PRESETS[0].id

export function builtinPreset(id: string): LookupPreset | undefined {
  return BUILTIN_PRESETS.find((preset) => preset.id === id)
}

/** Built-ins (edited copies replace them) followed by the user's own presets. */
export function mergePresets(stored: LookupPreset[]): LookupPreset[] {
  const byId = new Map(stored.map((preset) => [preset.id, preset]))
  const builtins = BUILTIN_PRESETS.map((preset) => {
    const edited = byId.get(preset.id)
    return edited ? { ...preset, ...edited, builtin: true } : preset
  })
  const own = stored.filter((preset) => !builtinPreset(preset.id)).map(({ builtin: _builtin, ...preset }) => preset)
  return [...builtins, ...own]
}

export function isEditedBuiltin(preset: LookupPreset, stored: LookupPreset[]): boolean {
  return !!builtinPreset(preset.id) && stored.some((item) => item.id === preset.id)
}

// ── #TEMPLATE ────────────────────────────────────────────────────────────────

/**
 * Language of the plugin interface (always Chinese): preset sentences are read in it.
 * Result labels use the reader's wiki languages instead (the data language).
 */
export const UI_LANGS = ['zh', 'en']

export type PresetTemplate = { text: string; variables: string[] }

/** The WDQS `#TEMPLATE={…}` line: `template` is a string or a language map. */
export function readTemplate(query: string, langs: string[] = UI_LANGS): PresetTemplate | undefined {
  const line = /^\s*#\s*TEMPLATE\s*=\s*(\{.*\})\s*$/m.exec(query)?.[1]
  if (!line) return undefined
  try {
    const data = JSON.parse(line) as { template?: unknown; variables?: Record<string, unknown> }
    const template = data.template
    const text = typeof template === 'string'
      ? template
      : template && typeof template === 'object'
        ? (langs.map((lang) => (template as Record<string, unknown>)[lang]).find((value) => typeof value === 'string')
            ?? Object.values(template).find((value) => typeof value === 'string')) as string | undefined
        : undefined
    return text ? { text, variables: Object.keys(data.variables ?? {}) } : undefined
  } catch {
    return undefined
  }
}

/** The plain-language sentence of any preset. */
export function presetSentence(preset: LookupPreset, langs: string[] = UI_LANGS): string {
  if (preset.kind === 'sparql' && preset.query) return readTemplate(preset.query, langs)?.text ?? preset.template ?? preset.name
  return preset.template ?? preset.name
}

/** Replace the template's text of a query, keeping its variables entry. */
export function writeTemplate(query: string, text: string, lang = 'zh'): string {
  const current = /^\s*#\s*TEMPLATE\s*=\s*(\{.*\})\s*$/m.exec(query)
  let data: { template?: unknown; variables?: unknown } = {}
  if (current) {
    try { data = JSON.parse(current[1]) } catch { data = {} }
  }
  const template = data.template && typeof data.template === 'object' ? { ...(data.template as Record<string, string>), [lang]: text } : { [lang]: text }
  const variables = data.variables && typeof data.variables === 'object'
    ? data.variables
    : Object.fromEntries([...new Set(text.match(/\?\w+/g) ?? [])].map((name) => [name, {}]))
  const line = `#TEMPLATE=${JSON.stringify({ template, variables })}`
  return current ? query.replace(current[0].trim(), line) : `${line}\n${query}`
}

// ── binding ──────────────────────────────────────────────────────────────────

/** Variables that have a BIND line in the query, in order of appearance. */
export function boundVariables(query: string): string[] {
  return [...new Set([...query.matchAll(/\bAS\s+(\?\w+)\s*\)/gi)].map((match) => match[1]))]
    .filter((name) => bindSpans(query, name).length > 0)
}

/** [start, end) of each `BIND(<expr> AS ?name)` for a variable. */
function bindSpans(query: string, name: string): Array<[number, number]> {
  const starts = [...query.matchAll(/\bBIND\s*\(/gi)].map((match) => match.index!)
  const spans: Array<[number, number]> = []
  const as = new RegExp(`\\s+AS\\s+\\${name}\\s*\\)`, 'gi')
  for (const match of query.matchAll(as)) {
    const start = starts.filter((index) => index < match.index!).pop()
    if (start === undefined) continue
    const between = query.slice(start, match.index)
    // The BIND must be the innermost one: no other `AS ?x)` closes in between.
    if (/\bAS\s+\?\w+\s*\)/i.test(between)) continue
    spans.push([start, match.index! + match[0].length])
  }
  return spans
}

/** Swap the expression of each BIND line; variables without a value keep the stored example. */
export function bindQuery(query: string, values: Record<string, string>): string {
  let text = query
  for (const [name, expression] of Object.entries(values)) {
    for (const [start, end] of bindSpans(text, name).reverse()) {
      text = `${text.slice(0, start)}BIND(${expression} AS ${name})${text.slice(end)}`
    }
  }
  return text
}

/**
 * The label-service language list: `[AUTO_LANGUAGE]` (the WDQS user-language macro) becomes the
 * reader's wiki languages; the list is de-duplicated and ends with `mul` / `en` fallbacks.
 */
export function applyLanguages(query: string, langs: string[]): string {
  return query.replace(/(wikibase:language\s+")([^"]*)(")/g, (_match, open: string, list: string, close: string) => {
    const codes = list.split(',').map((code) => code.trim()).flatMap((code) => (code === '[AUTO_LANGUAGE]' ? langs : [code]))
    return `${open}${[...new Set([...codes, 'mul', 'en'].filter(Boolean))].join(',')}${close}`
  }).replaceAll('[AUTO_LANGUAGE]', langs[0] ?? 'en')
}

export function sparqlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`
}

export function sparqlPoint(lng: number, lat: number): string {
  return `"Point(${lng.toFixed(6)} ${lat.toFixed(6)})"^^geo:wktLiteral`
}

export function sparqlItem(id: string): string {
  if (!/^Q\d+$/.test(id)) throw new Error(`不是 Wikidata 编号：${id}`)
  return `wd:${id}`
}

// ── files: import / export ───────────────────────────────────────────────────

export function newPresetId(): string {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

const fileName = (preset: LookupPreset) => `${preset.name.replace(/[\\/:*?"<>|]+/g, '_')}.json`

/** Presets in a picked file: one `.json`, or a `.zip` of them (what "全部导出" writes). */
export async function readPresetFiles(file: Blob, name: string): Promise<{ presets: LookupPreset[]; errors: string[] }> {
  const texts: Array<[string, string]> = []
  if (/\.zip$/i.test(name)) {
    for (const entry of await readZip(file, { shouldRead: (path) => /\.json$/i.test(path) })) if (/\.json$/i.test(entry.path)) texts.push([entry.path, await entry.blob.text()])
  } else texts.push([name, await file.text()])
  const presets: LookupPreset[] = []
  const errors: string[] = []
  for (const [path, text] of texts) {
    try {
      presets.push(parsePreset(JSON.parse(text)))
    } catch (error) {
      errors.push(`${path}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { presets, errors }
}

/** An imported preset never replaces a built-in or another preset: clashing ids get a new one. */
export function importedPreset(preset: LookupPreset, existing: LookupPreset[]): LookupPreset {
  const { builtin: _builtin, ...rest } = preset
  const clash = !rest.id || existing.some((item) => item.id === rest.id)
  return { ...rest, id: clash ? newPresetId() : rest.id }
}

export function presetFile(preset: LookupPreset): { name: string; blob: Blob } {
  return { name: fileName(preset), blob: new Blob([presetFileText(preset)], { type: 'application/json' }) }
}

export async function presetsZip(presets: LookupPreset[]): Promise<Blob> {
  const used = new Set<string>()
  return writeZip(presets.map((preset) => {
    let path = fileName(preset)
    for (let index = 2; used.has(path); index += 1) path = fileName({ ...preset, name: `${preset.name} ${index}` })
    used.add(path)
    return { path, blob: new Blob([presetFileText(preset)], { type: 'application/json' }) }
  }))
}

/** A new preset to start from: a WDQS query skeleton with the clicked entry as ?item. */
export function blankPreset(): LookupPreset {
  return {
    id: newPresetId(),
    name: '新预设',
    appliesTo: 'entity',
    kind: 'sparql',
    query: [
      '#TEMPLATE={"template":{"zh":"?item 的……"},"variables":{"?item":{}}}',
      'SELECT ?value ?valueLabel ?start ?end WHERE {',
      '  BIND(wd:Q1151087 AS ?item)',
      '  ?item wdt:P131 ?value .',
      '  SERVICE wikibase:label { bd:serviceParam wikibase:language "[AUTO_LANGUAGE],en". }',
      '}',
    ].join('\n'),
    vars: { '?item': 'target.id' },
    time: { follow: 'timeline', fallback: null },
    blocks: ['list'],
    ai: '{valueLabel}（{when}）',
  }
}
