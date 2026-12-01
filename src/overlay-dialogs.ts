/**
 * Overlay dialogs: file import preview / column roles, adding an online layer, the data
 * table. Dialogs only collect choices; all counting comes from the overlay modules.
 */
import { columnStats, detectFields, type ColumnStats } from './overlay-detect'
import { applyDescriptions, columnShown, displayValue, fieldLabel, type FieldDescriptions } from './overlay-fields'
import { tableRecords, type ParsedTable } from './overlay-read'
import { describeSocrata, socrataDescriptions, socrataYearBins, type SocrataDescription } from './overlay-sources'
import {
  autoRange,
  autoRangeFromYears,
  calendarSpan,
  dateOfDecimal,
  layerHasTime,
  overlaps,
  timeModeOf,
  parseTimeValue,
  unitForRange,
} from './overlay-time'
import {
  DEFAULT_OVERLAY_DISPLAY,
  type OverlayDisplayMode,
  type OverlayFieldMap,
  type OverlayFieldMeta,
  type OverlayDurationUnit,
  type OverlayTimeConfig,
  type OverlayTimeMode,
  type OverlayRecord,
  type OverlaySpec,
  type OverlayTimeSpan,
} from './overlay-types'

export const esc = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export function newOverlayId(): string {
  return `o${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

type Dialog = { root: HTMLElement; body: HTMLElement; close: () => void }

export function openDialog(host: HTMLElement, title: string, wide = false): Dialog {
  const root = document.createElement('div')
  root.className = 'tm-ov-dialog'
  root.innerHTML = `<div class="tm-ov-dialog-card${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <header class="tm-head"><strong>${esc(title)}</strong><div class="tm-head-actions"><button type="button" data-ov-close title="关闭">×</button></div></header>
    <div class="tm-ov-dialog-body"></div></div>`
  host.append(root)
  const close = () => root.remove()
  return { root, body: root.querySelector('.tm-ov-dialog-body') as HTMLElement, close }
}

const MODES: Array<[OverlayDisplayMode, string]> = [['point', '点'], ['heat', '热力'], ['shape', '线面']]

function modePills(mode: OverlayDisplayMode): string {
  return MODES.map(([value, label]) =>
    `<label class="tm-ov-pill"><input type="radio" name="ov-mode" value="${value}"${value === mode ? ' checked' : ''}> ${label}</label>`).join('')
}

/** Example values per column, for the dropdowns and the field table. */
type Samples = Map<string, string[]>

function samplesOf(stats: ColumnStats[]): Samples {
  return new Map(stats.map((s) => [s.column, s.samples]))
}

/** Options read "显示名（原列名）· 例：…", so a column is recognisable before it is renamed. */
function columnOptions(columns: string[], selected: string | undefined, samples?: Samples, empty = '（不用）', meta?: Record<string, OverlayFieldMeta>): string {
  return [`<option value="">${esc(empty)}</option>`, ...columns.map((column) => {
    const label = meta?.[column]?.label?.trim()
    const example = samples?.get(column)?.[0]
    const text = `${label ? `${label}（${column}）` : column}${example ? ` · 例：${displayValue(example).slice(0, 30)}` : ''}`
    return `<option value="${esc(column)}"${column === selected ? ' selected' : ''}>${esc(text)}</option>`
  })].join('')
}

/** The field step: display name, where each column shows, example, explanation; and the title. */
function fieldsSection(columns: string[], meta: Record<string, OverlayFieldMeta>, titleColumns: string[], samples: Samples, source: string | undefined): string {
  const spec = { fieldMeta: meta }
  const box = (column: string, where: 'detail' | 'ai' | 'list') =>
    `<input type="checkbox" data-ov-meta-flag="${where}" data-ov-col="${esc(column)}"${columnShown(spec, column, where) ? ' checked' : ''}>`
  const titlePick = (index: number) =>
    `<select data-ov-title="${index}">${columnOptions(columns, titleColumns[index], samples, '（无）', meta)}</select>`
  return `<details class="tm-ov-fields-step" open>
    <summary>字段 <span class="tm-ov-muted">字段来源：${esc(source ?? '原列名（没有找到说明）')}</span></summary>
    <div class="tm-ov-row">标题用 ${titlePick(0)} + ${titlePick(1)}
      <button type="button" data-ov-fields="detail-all">详情全选</button>
      <button type="button" data-ov-fields="reset">恢复成原列名</button></div>
    <div class="tm-ov-table-wrap"><table class="tm-ov-table tm-ov-field-table">
      <thead><tr><th>原列名</th><th>显示成</th><th>详情</th><th>给 AI</th><th>附近列表</th><th>例子</th></tr></thead>
      <tbody>${columns.map((column) => `<tr>
        <td>${esc(column)}</td>
        <td><input data-ov-label="${esc(column)}" value="${esc(meta[column]?.label ?? '')}" placeholder="${esc(column)}"></td>
        <td>${box(column, 'detail')}</td><td>${box(column, 'ai')}</td><td>${box(column, 'list')}</td>
        <td>${esc(displayValue(samples.get(column)?.[0] ?? '').slice(0, 40))}</td></tr>
        ${meta[column]?.description ? `<tr class="tm-ov-field-note"><td></td><td colspan="5">说明：${esc(meta[column]!.description)}</td></tr>` : ''}`).join('')}</tbody>
    </table></div></details>`
}

type FieldState = { meta: Record<string, OverlayFieldMeta>; titleColumns: string[] }

/** Apply one change from the field step; true when something changed. */
function onFieldEvent(target: HTMLElement, columns: string[], state: FieldState): boolean {
  const column = target.getAttribute('data-ov-col') ?? target.getAttribute('data-ov-label')
  if (target.matches('[data-ov-label]') && column) {
    const label = (target as HTMLInputElement).value.trim()
    state.meta = { ...state.meta, [column]: { ...state.meta[column], label: label || undefined } }
    return true
  }
  if (target.matches('[data-ov-meta-flag]') && column) {
    const where = target.getAttribute('data-ov-meta-flag') as 'detail' | 'ai' | 'list'
    state.meta = { ...state.meta, [column]: { ...state.meta[column], [where]: (target as HTMLInputElement).checked } }
    return true
  }
  if (target.matches('[data-ov-title]')) {
    const index = Number(target.getAttribute('data-ov-title'))
    const next = [...state.titleColumns]
    next[index] = (target as HTMLSelectElement).value
    state.titleColumns = next.filter((value, i) => value || i < next.length - 1).filter(Boolean)
    return true
  }
  if (target.matches('[data-ov-fields=detail-all]')) {
    state.meta = Object.fromEntries(columns.map((c) => [c, { ...state.meta[c], detail: true }]))
    return true
  }
  if (target.matches('[data-ov-fields=reset]')) {
    state.meta = Object.fromEntries(Object.entries(state.meta).map(([c, m]) => [c, { ...m, label: undefined }]))
    return true
  }
  return false
}

function defaultTitle(fields: OverlayFieldMap): string[] {
  return [fields.name ?? fields.category, fields.time].filter((value): value is string => !!value)
}

/** Pre-filled field settings handed to an import dialog. */
export type FieldPreset = {
  meta?: Record<string, OverlayFieldMeta>
  titleColumns?: string[]
  fields?: OverlayFieldMap
  descriptions?: FieldDescriptions
  source?: string
}

/** Switches a new layer starts with (from the extension settings). */
export type NewLayerDefaults = { visible: boolean; ai: boolean }

/** Text for a range input: whole-unit dates (end shown inclusive). */
export function rangeInputs(range: OverlayTimeSpan): [string, string] {
  const unit = unitForRange(range)
  const fmt = (d: { year: number; month: number; day: number }) =>
    unit === 'year' ? String(d.year) : unit === 'month' ? `${d.year}-${String(d.month).padStart(2, '0')}` : `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`
  return [fmt(dateOfDecimal(range.start)), fmt(dateOfDecimal(Math.max(range.start, range.end - 1e-9)))]
}

export function parseRangeInputs(start: string, end: string): OverlayTimeSpan | undefined {
  const a = parseTimeValue(start.trim())
  const b = parseTimeValue(end.trim())
  return a && b && b.end > a.start ? { start: a.start, end: b.end } : undefined
}

/** Bars of record counts per year / month / day, at most 40 bars. */
export function histogram(spans: OverlayTimeSpan[], range: OverlayTimeSpan | undefined): Array<[string, number]> {
  if (!spans.length || !range) return []
  const unit = unitForRange(range)
  const bins = new Map<string, number>()
  for (const span of spans) {
    if (!overlaps(span, range)) continue
    const d = dateOfDecimal(span.start)
    const key = unit === 'year' ? String(d.year) : unit === 'month' ? `${d.year}-${String(d.month).padStart(2, '0')}` : `${d.month}-${d.day}`
    bins.set(key, (bins.get(key) ?? 0) + 1)
  }
  const entries = [...bins]
  if (entries.length <= 40) return entries
  const size = Math.ceil(entries.length / 40)
  const merged: Array<[string, number]> = []
  for (let i = 0; i < entries.length; i += size) {
    const slice = entries.slice(i, i + size)
    merged.push([`${slice[0][0]}…`, slice.reduce((sum, [, n]) => sum + n, 0)])
  }
  return merged
}

function bars(entries: Array<[string, number]>): string {
  if (!entries.length) return '<span class="tm-ov-muted">没有可读的时间</span>'
  const max = Math.max(...entries.map(([, n]) => n))
  return `<div class="tm-ov-bars">${entries.map(([label, n]) =>
    `<span class="tm-ov-bar" title="${esc(label)}：${n}"><i style="height:${Math.max(4, Math.round((n / max) * 100))}%"></i></span>`).join('')}</div>
    <div class="tm-ov-muted">${esc(entries[0][0])} … ${esc(entries[entries.length - 1][0])}</div>`
}

const FIELD_LABELS: Array<[keyof OverlayFieldMap, string]> = [
  ['lng', '经度'], ['lat', '纬度'], ['wkt', 'WKT 点'], ['time', '时间'], ['timeEnd', '结束时间'],
  ['category', '分类'], ['name', '名称'], ['weight', '热力加权'], ['wikidata', 'Wikidata 编号 / 维基链接'],
]

export const TIME_MODES: Array<[OverlayTimeMode, string]> = [
  ['none', '不受时间轴影响'],
  ['instant', '按单个日期'],
  ['range', '开始 + 结束'],
  ['start-duration', '开始 + 时长'],
  ['fixed', '整层一个固定时段'],
]
const DURATION_UNITS: Array<[OverlayDurationUnit, string]> = [['day', '天'], ['month', '月'], ['year', '年']]

/** Time section of a layer dialog (QGIS vector temporal settings): mode first, then only
 * the inputs that mode uses. Returns the HTML; events go through `onTimeEvent`. */
export function timeSection(columns: string[], fields: OverlayFieldMap, time: OverlayTimeConfig, samples: Samples, meta: Record<string, OverlayFieldMeta>): string {
  const select = (field: 'time' | 'timeEnd', label: string) =>
    `<label>${label}<select data-ov-field="${field}">${columnOptions(columns, fields[field], samples, '（不用）', meta)}</select></label>`
  const unit = (value: OverlayDurationUnit | undefined) =>
    `<select data-ov-time="durationUnit">${DURATION_UNITS.map(([id, label]) => `<option value="${id}"${(value ?? 'day') === id ? ' selected' : ''}>${label}</option>`).join('')}</select>`
  const mode = time.mode
  const inputs = mode === 'instant'
    ? `${select('time', '日期列')}
       <label>每条持续<span class="tm-ov-inline"><input type="number" min="0" step="1" data-ov-time="duration" value="${time.duration ?? ''}" placeholder="按日期本身">${unit(time.durationUnit)}</span></label>
       <label class="tm-ov-check"><input type="checkbox" data-ov-time="accumulate"${time.accumulate ? ' checked' : ''}> 累积显示（发生过的一直显示）</label>`
    : mode === 'range'
      ? `${select('time', '开始列')}${select('timeEnd', '结束列')}`
      : mode === 'start-duration'
        ? `${select('time', '开始列')}
           <label>时长列<select data-ov-time="durationField">${columnOptions(columns, time.durationField, samples, '（不用）', meta)}</select></label>
           <label>时长单位${unit(time.durationUnit)}</label>`
        : ''
  const undated = mode === 'none' || mode === 'fixed' ? '' : `
    <div class="tm-ov-row">没有时间的记录
      <label><input type="radio" name="ov-undated" value="show"${(time.undated ?? 'show') === 'show' ? ' checked' : ''}> 显示</label>
      <label><input type="radio" name="ov-undated" value="hide"${time.undated === 'hide' ? ' checked' : ''}> 隐藏</label></div>`
  return `
    <div class="tm-ov-grid">
      <label>时间<select data-ov-time="mode">${TIME_MODES.map(([id, label]) => `<option value="${id}"${id === mode ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
      ${inputs}
    </div>${undated}`
}

/** Apply a change from `timeSection`; true when it was one of its inputs. */
export function onTimeEvent(target: HTMLInputElement | HTMLSelectElement, time: OverlayTimeConfig): boolean {
  if (target.matches('input[name=ov-undated]')) { time.undated = target.value === 'hide' ? 'hide' : 'show'; return true }
  const key = target.getAttribute('data-ov-time')
  if (!key) return false
  if (key === 'mode') time.mode = target.value as OverlayTimeMode
  else if (key === 'duration') { const n = Number(target.value); if (target.value && n > 0) time.duration = n; else delete time.duration }
  else if (key === 'durationUnit') time.durationUnit = target.value as OverlayDurationUnit
  else if (key === 'durationField') { if (target.value) time.durationField = target.value; else delete time.durationField }
  else if (key === 'accumulate') time.accumulate = (target as HTMLInputElement).checked
  return true
}

/** Import preview / column roles of a local file layer. */
export function fileFieldsDialog(host: HTMLElement, options: {
  table: ParsedTable
  fileName: string
  bytes: number
  spec?: OverlaySpec
  preset?: FieldPreset
  defaults?: NewLayerDefaults
  /** Default layer name (one layer of a multi-layer file). */
  layerName?: string
}): Promise<OverlaySpec | null> {
  const { table } = options
  const editing = !!options.spec
  const preset = options.preset
  const detected = editing ? { fields: options.spec!.fields } : detectFields(table.columns, table.rows)
  const samples = samplesOf(columnStats(table.columns, table.rows))
  let fields: OverlayFieldMap = { ...detected.fields, ...(editing ? {} : preset?.fields) }
  const time: OverlayTimeConfig = { ...(options.spec?.time ?? { mode: timeModeOf({ fields }), undated: 'show' }) }
  const state: FieldState = {
    meta: options.spec?.fieldMeta ?? applyDescriptions(preset?.meta, preset?.descriptions ?? {}),
    titleColumns: options.spec?.titleColumns ?? preset?.titleColumns ?? defaultTitle(fields),
  }
  const source = options.spec?.fieldSource ?? preset?.source
  let range: OverlayTimeSpan | undefined = options.spec?.timeRange
  let rangeTouched = editing
  const dialog = openDialog(host, editing ? '列的用途' : '导入叠加层', true)
  const geo = table.type === 'geojson'
  return new Promise((resolve) => {
    const finish = (value: OverlaySpec | null) => { dialog.close(); resolve(value) }
    const render = () => {
      if (time.mode === 'fixed') time.fixed = range
      const records = tableRecords(table, fields, time)
      const located = records.filter((record) => record.geometry).length
      const spans = records.map((record) => record.time).filter((span): span is OverlayTimeSpan => !!span)
      const hasTime = time.mode !== 'none'
      if (hasTime && time.mode !== 'fixed' && !rangeTouched) range = autoRange(spans)?.range
      if (!hasTime) range = undefined
      const outside = range ? records.filter((record) => record.time && !overlaps(record.time, range)).length : 0
      const noTime = hasTime && time.mode !== 'fixed' ? records.length - spans.length : 0
      const [from, to] = range ? rangeInputs(range) : ['', '']
      const mode = (dialog.body.querySelector<HTMLInputElement>('input[name=ov-mode]:checked')?.value as OverlayDisplayMode | undefined)
        ?? options.spec?.display.mode ?? (geo && records.some((r) => r.geometry && r.geometry.type !== 'Point') ? 'shape'
          : table.hoi4Map ? 'point' : DEFAULT_OVERLAY_DISPLAY.mode)
      const name = dialog.body.querySelector<HTMLInputElement>('[data-ov-name]')?.value ?? options.spec?.name ?? options.layerName ?? options.fileName.replace(/\.[^.]+$/, '')
      dialog.body.innerHTML = `
        <p class="tm-ov-muted">文件 ${esc(options.fileName)} · ${records.length.toLocaleString()} 行 · ${table.columns.length} 列${table.errors.length ? ` · ${table.errors.length} 处读取提示` : ''}</p>
        ${table.hoi4Map ? `<p>钢铁雄心 IV 州地图 · ${esc(table.hoi4Map.mapId)} · ${esc(table.hoi4Map.source)}</p>` : ''}
        ${geo ? `<p>位置：用文件自带的几何 · ${located.toLocaleString()} 行可用 · ${(records.length - located).toLocaleString()} 行没有几何</p>` : `
        <div class="tm-ov-grid">
          ${FIELD_LABELS.slice(0, 3).map(([field, label]) => `<label>${label}<select data-ov-field="${field}">${columnOptions(table.columns, fields[field], samples, '（不用）', state.meta)}</select></label>`).join('')}
        </div>
        <p>${located.toLocaleString()} 行可用 · ${(records.length - located).toLocaleString()} 行缺坐标（照样保存，只是不画）</p>`}
        <div class="tm-ov-grid">
          ${FIELD_LABELS.slice(3).filter(([field]) => field !== 'time' && field !== 'timeEnd').map(([field, label]) => `<label>${label}<select data-ov-field="${field}">${columnOptions(table.columns, fields[field], samples, '（不用）', state.meta)}</select></label>`).join('')}
        </div>
        ${timeSection(table.columns, fields, time, samples, state.meta)}
        ${hasTime ? `
          ${time.mode === 'fixed' ? '' : `<div class="tm-ov-time-preview">${bars(histogram(spans, range))}</div>`}
          <div class="tm-ov-grid">
            <label>${time.mode === 'fixed' ? '这一层的时段 起' : '时间范围起'}<input data-ov-range="start" value="${esc(from)}" placeholder="2022 / 2022-01 / -479"></label>
            <label>止<input data-ov-range="end" value="${esc(to)}"></label>
          </div>
          ${time.mode === 'fixed' ? (range ? '' : '<p class="tm-ov-warn">填上起止，这一层才会随时间轴出现。</p>') : `<p class="tm-ov-muted">范围外 ${outside.toLocaleString()} 行 · 没有时间 ${noTime.toLocaleString()} 行（${(time.undated ?? 'show') === 'show' ? '一直显示' : '隐藏'}；都照样保存，数据表里能看到）</p>`}` : '<p class="tm-ov-muted">这一层不随时间变，不出现时间轴。</p>'}
        ${fieldsSection(table.columns, state.meta, state.titleColumns, samples, source)}
        <div class="tm-ov-row">显示 ${modePills(mode)}</div>
        <label class="tm-ov-wide">名称<input data-ov-name value="${esc(name)}"></label>
        ${records.length > 200_000 ? '<p class="tm-ov-warn">行数多，地图可能变慢；仍可导入。</p>' : ''}
        ${table.errors.length ? `<details><summary>读取提示</summary><pre>${esc(table.errors.join('\n'))}</pre></details>` : ''}
        <footer class="tm-ov-actions"><button type="button" data-ov-cancel>取消</button><button type="button" class="tm-primary" data-ov-ok${located ? '' : ' disabled'}>${editing ? '保存' : '导入'}</button></footer>`
    }
    render()
    dialog.root.addEventListener('change', (event) => {
      const target = event.target as HTMLInputElement | HTMLSelectElement
      if (target.matches('[data-ov-field]')) {
        const field = target.getAttribute('data-ov-field') as keyof OverlayFieldMap
        fields = { ...fields, [field]: target.value || undefined }
        if (field === 'time' || field === 'timeEnd') rangeTouched = false
        render()
      } else if (onTimeEvent(target, time)) {
        if (target.getAttribute('data-ov-time') === 'mode') {
          rangeTouched = time.mode === 'fixed'
          if (time.mode === 'fixed') range = time.fixed
        }
        render()
      } else if (target.matches('[data-ov-range]')) {
        const start = dialog.body.querySelector<HTMLInputElement>('[data-ov-range=start]')!.value
        const end = dialog.body.querySelector<HTMLInputElement>('[data-ov-range=end]')!.value
        const parsed = parseRangeInputs(start, end)
        if (parsed) { range = parsed; rangeTouched = true }
        render()
      } else if (onFieldEvent(target, table.columns, state)) {
        render()
      }
    })
    dialog.root.addEventListener('click', (event) => {
      const target = event.target as HTMLElement
      if (target.closest('[data-ov-close],[data-ov-cancel]')) finish(null)
      const fieldButton = target.closest('[data-ov-fields]') as HTMLElement | null
      if (fieldButton && onFieldEvent(fieldButton, table.columns, state)) { render(); return }
      if (!target.closest('[data-ov-ok]')) return
      const mode = (dialog.body.querySelector<HTMLInputElement>('input[name=ov-mode]:checked')?.value ?? 'heat') as OverlayDisplayMode
      const name = dialog.body.querySelector<HTMLInputElement>('[data-ov-name]')!.value.trim() || options.fileName
      const now = Date.now()
      const base = options.spec
      finish({
        id: base?.id ?? newOverlayId(),
        name,
        source: base?.source ?? { kind: 'file', fileName: options.fileName, type: table.format ?? table.type, bytes: options.bytes, ...(table.part ? { part: table.part } : {}) },
        ...(table.hoi4Map ? { hoi4Map: table.hoi4Map } : {}),
        columns: table.columns,
        fields: Object.fromEntries(Object.entries(fields).filter(([, value]) => value)) as OverlayFieldMap,
        fieldMeta: state.meta,
        titleColumns: state.titleColumns,
        ...(source ? { fieldSource: source } : {}),
        display: { ...(base?.display ?? DEFAULT_OVERLAY_DISPLAY), mode },
        ...(range ? { timeRange: range } : {}),
        time: { ...time, ...(time.mode === 'fixed' && range ? { fixed: range } : {}) },
        visible: base?.visible ?? options.defaults?.visible ?? true,
        ai: base?.ai ?? options.defaults?.ai ?? true,
        order: base?.order ?? now,
        rowCount: table.rows.length,
        createdAt: base?.createdAt ?? now,
        updatedAt: now,
      })
    })
  })
}

function openHistoricalMapPreset(defaults?: NewLayerDefaults): OverlaySpec {
  const now = Date.now()
  const year = new Date(now).getFullYear()
  return {
    id: newOverlayId(),
    name: 'OpenHistoricalMap',
    source: { kind: 'openhistoricalmap' },
    columns: ['name', 'category', 'start_date', 'end_date', 'wikidata', 'wikipedia', 'source_url'],
    fields: { name: 'name', id: 'id', category: 'category', time: 'start_date', timeEnd: 'end_date', wikidata: 'wikidata' },
    fieldMeta: { source_url: { label: 'OpenHistoricalMap 原记录', ai: false }, wikidata: { ai: false }, wikipedia: { ai: false } },
    titleColumns: ['name'],
    fieldSource: 'OpenHistoricalMap',
    display: { ...DEFAULT_OVERLAY_DISPLAY, mode: 'shape', minZoom: 12, perTileLimit: 650, labels: true },
    time: { mode: 'range', undated: 'show' },
    timeRange: { start: -4000, end: year + 1 },
    visible: defaults?.visible ?? true,
    ai: defaults?.ai ?? true,
    order: now,
    createdAt: now,
    updatedAt: now,
  }
}

/** Add or edit an online layer (Socrata dataset or generic GeoJSON URL). */
export function onlineDialog(host: HTMLElement, spec?: OverlaySpec, options: {
  defaults?: NewLayerDefaults
  /** Settings remembered for the same columns, if any. */
  findPreset?: (columns: string[]) => Promise<FieldPreset | undefined>
} = {}): Promise<OverlaySpec | null> {
  const dialog = openDialog(host, spec ? '在线叠加层设置' : '添加在线叠加层', true)
  const state: FieldState = { meta: spec?.fieldMeta ?? {}, titleColumns: spec?.titleColumns ?? [] }
  let source = spec?.fieldSource
  let samples: Samples = new Map()
  let kind: 'socrata' | 'geojson-url' = spec?.source.kind === 'geojson-url' ? 'geojson-url' : 'socrata'
  let description: SocrataDescription | undefined
  let fields: OverlayFieldMap = { ...(spec?.fields ?? {}) }
  let pointColumn = spec?.source.kind === 'socrata' ? spec.source.pointColumn : ''
  let range = spec?.timeRange
  let message = ''
  let controller: AbortController | undefined
  const url = spec?.source.kind === 'socrata' ? `https://${spec.source.domain}/resource/${spec.source.datasetId}` : ''
  const template = spec?.source.kind === 'geojson-url' ? spec.source.template : ''
  return new Promise((resolve) => {
    const finish = (value: OverlaySpec | null) => { controller?.abort(); dialog.close(); resolve(value) }
    const value = (selector: string) => dialog.body.querySelector<HTMLInputElement>(selector)?.value.trim() ?? ''
    const render = () => {
      const mode = spec?.display.mode ?? 'heat'
      const name = value('[data-ov-name]') || spec?.name || description?.title || ''
      const [from, to] = range ? rangeInputs(range) : ['', '']
      const columns = description?.columns.map((c) => c.fieldName) ?? spec?.columns ?? []
      const pick = (field: keyof OverlayFieldMap, label: string, list: string[]) =>
        `<label>${label}<select data-ov-field="${field}">${columnOptions(list.length ? list : columns, fields[field], samples, '（不用）', state.meta)}</select></label>`
      dialog.body.innerHTML = `
        ${!spec ? `<div class="tm-ov-row"><button type="button" class="tm-primary" data-ov-add-ohm>加入 OpenHistoricalMap</button>
          <span class="tm-ov-muted">按视野显示历史区域、道路和地点 · 放大加载详细资料</span></div>` : ''}
        <div class="tm-ov-row">类型
          <label class="tm-ov-pill"><input type="radio" name="ov-kind" value="socrata"${kind === 'socrata' ? ' checked' : ''}${spec ? ' disabled' : ''}> Socrata 数据集</label>
          <label class="tm-ov-pill"><input type="radio" name="ov-kind" value="geojson-url"${kind === 'geojson-url' ? ' checked' : ''}${spec ? ' disabled' : ''}> 通用 GeoJSON 网址</label>
        </div>
        ${kind === 'socrata' ? `
          <label class="tm-ov-wide">数据集网址<input data-ov-url value="${esc(value('[data-ov-url]') || url)}" placeholder="https://data.cityofnewyork.us/…/5uac-w243"${spec ? ' disabled' : ''}></label>
          ${spec ? '' : '<button type="button" data-ov-describe>读取数据集</button>'}
          ${description ? `<p>读到：${esc(description.title)}${description.rowCount ? ` · 约 ${description.rowCount.toLocaleString()} 条` : ''}${description.attribution ? ` · 来源 ${esc(description.attribution)}` : ''}</p>` : ''}
          ${description || spec ? `<div class="tm-ov-grid">
            <label>位置列<select data-ov-point>${columnOptions(description?.pointColumns.length ? description.pointColumns : columns, pointColumn, samples, '（选择）', state.meta)}</select></label>
            ${pick('time', '时间', description?.timeColumns ?? [])}
            ${pick('timeEnd', '结束时间', description?.timeColumns ?? [])}
            ${pick('category', '分类', description?.categoryColumns ?? [])}
            ${pick('id', '记录编号', description?.idColumns ?? [])}
            ${pick('name', '名称', [])}
          </div>
          <label class="tm-ov-wide">app token（选填）<input data-ov-token value="${esc(spec?.source.kind === 'socrata' ? spec.source.appToken ?? '' : '')}"></label>` : ''}` : `
          <label class="tm-ov-wide">网址模板<input data-ov-template value="${esc(value('[data-ov-template]') || template)}" placeholder="https://example.org/data.geojson?bbox={bbox}"></label>
          <p class="tm-ov-muted">可用占位：{bbox}（西,南,东,北）、{west} {south} {east} {north}、{start} {end}（当前时间段）、{limit}。返回 GeoJSON。</p>
          <div class="tm-ov-grid">
            ${(['time', 'timeEnd', 'category', 'id', 'name'] as const).map((field) =>
              `<label>${({ time: '时间属性', timeEnd: '结束时间属性', category: '分类属性', id: '编号属性', name: '名称属性' })[field]}<input data-ov-prop="${field}" value="${esc(fields[field] ?? '')}"></label>`).join('')}
          </div>`}
        ${fields.time ? `<div class="tm-ov-grid">
          <label>时间范围起<input data-ov-range="start" value="${esc(from)}"></label>
          <label>止<input data-ov-range="end" value="${esc(to)}"></label></div>` : ''}
        ${columns.length ? fieldsSection(columns, state.meta, state.titleColumns, samples, source) : ''}
        <div class="tm-ov-row">显示 ${modePills(mode)}
          <label>放大到 <select data-ov-minzoom>${[8, 10, 11, 12, 13, 14, 15, 16].map((z) =>
            `<option value="${z}"${z === (spec?.display.minZoom ?? DEFAULT_OVERLAY_DISPLAY.minZoom) ? ' selected' : ''}>${z}</option>`).join('')}</select> 级以上才取数据</label>
        </div>
        <label class="tm-ov-wide">名称<input data-ov-name value="${esc(name)}"></label>
        ${message ? `<p class="tm-ov-warn">${esc(message)}</p>` : ''}
        <footer class="tm-ov-actions"><button type="button" data-ov-cancel>取消</button><button type="button" class="tm-primary" data-ov-ok>${spec ? '保存' : '添加'}</button></footer>`
    }
    const describe = async () => {
      controller?.abort()
      controller = new AbortController()
      message = '正在读取数据集说明…'
      render()
      try {
        description = await describeSocrata(value('[data-ov-url]'), controller.signal)
        pointColumn = description.pointColumns[0] ?? ''
        fields = {
          time: description.timeColumns[0],
          category: description.categoryColumns[0],
          id: description.idColumns[0],
        }
        const columnNames = description.columns.map((c) => c.fieldName)
        samples = new Map(description.columns.map((c) => [c.fieldName, c.top]))
        const remembered = await options.findPreset?.(columnNames)
        if (remembered) {
          state.meta = remembered.meta ?? {}
          state.titleColumns = remembered.titleColumns ?? []
          fields = { ...fields, ...remembered.fields }
          source = remembered.source
        } else {
          state.meta = applyDescriptions({}, socrataDescriptions(description))
          source = '数据平台的列说明（Socrata）'
        }
        if (!state.titleColumns.length) state.titleColumns = defaultTitle(fields)
        message = ''
        await updateRange()
      } catch (error) {
        message = `读取失败：${error instanceof Error ? error.message : String(error)}`
      }
      render()
    }
    const updateRange = async () => {
      if (!description || !fields.time) { range = undefined; return }
      const column = description.columns.find((c) => c.fieldName === fields.time)
      const smallest = parseTimeValue(column?.smallest)
      const largest = parseTimeValue(column?.largest)
      range = smallest && largest ? { start: smallest.start, end: largest.end } : undefined
      try {
        const bins = await socrataYearBins(description, fields.time, controller?.signal)
        const trimmed = autoRangeFromYears(bins)
        if (trimmed && range) range = { start: Math.max(range.start, trimmed.start), end: Math.min(range.end, trimmed.end) }
        else if (trimmed) range = trimmed
      } catch {
        // The metadata range stays; trimming stray years is only a refinement.
      }
    }
    render()
    dialog.root.addEventListener('change', (event) => {
      const target = event.target as HTMLInputElement
      if (target.name === 'ov-kind') { kind = target.value as typeof kind; render(); return }
      if (target.matches('[data-ov-point]')) pointColumn = target.value
      if (target.matches('[data-ov-field]')) {
        const field = target.getAttribute('data-ov-field') as keyof OverlayFieldMap
        fields = { ...fields, [field]: target.value || undefined }
        if (field === 'time') { void updateRange().then(render); return }
        render()
      }
      if (target.matches('[data-ov-prop]')) {
        const field = target.getAttribute('data-ov-prop') as keyof OverlayFieldMap
        fields = { ...fields, [field]: target.value.trim() || undefined }
        if (field === 'time' && !range) {
          const year = new Date().getFullYear()
          range = { ...calendarSpan(year - 1), end: calendarSpan(year).end }
        }
        render()
      }
      if (target.matches('[data-ov-range]')) {
        const parsed = parseRangeInputs(value('[data-ov-range=start]'), value('[data-ov-range=end]'))
        if (parsed) range = parsed
        render()
      }
      const columns = description?.columns.map((c) => c.fieldName) ?? spec?.columns ?? []
      if (onFieldEvent(target, columns, state)) render()
    })
    dialog.root.addEventListener('click', (event) => {
      const target = event.target as HTMLElement
      if (target.closest('[data-ov-close],[data-ov-cancel]')) { finish(null); return }
      if (target.closest('[data-ov-add-ohm]') && !spec) { finish(openHistoricalMapPreset(options.defaults)); return }
      if (target.closest('[data-ov-describe]')) { void describe(); return }
      const fieldButton = target.closest('[data-ov-fields]') as HTMLElement | null
      if (fieldButton && onFieldEvent(fieldButton, description?.columns.map((c) => c.fieldName) ?? spec?.columns ?? [], state)) { render(); return }
      if (!target.closest('[data-ov-ok]')) return
      const mode = (dialog.body.querySelector<HTMLInputElement>('input[name=ov-mode]:checked')?.value ?? 'heat') as OverlayDisplayMode
      const minZoom = Number(value('[data-ov-minzoom]')) || DEFAULT_OVERLAY_DISPLAY.minZoom
      const now = Date.now()
      let dataSource: OverlaySpec['source']
      if (kind === 'socrata') {
        const base = spec?.source.kind === 'socrata' ? spec.source : description
        if (!base || !pointColumn) { message = '先读取数据集并选好位置列'; render(); return }
        dataSource = {
          kind: 'socrata',
          domain: base.domain,
          datasetId: base.datasetId,
          pointColumn,
          title: description?.title ?? (spec?.source.kind === 'socrata' ? spec.source.title : undefined),
          ...(value('[data-ov-token]') ? { appToken: value('[data-ov-token]') } : {}),
        }
      } else {
        const text = value('[data-ov-template]')
        if (!/^https?:\/\//.test(text)) { message = '网址模板要以 http:// 或 https:// 开头'; render(); return }
        dataSource = { kind: 'geojson-url', template: text }
      }
      finish({
        id: spec?.id ?? newOverlayId(),
        name: value('[data-ov-name]') || description?.title || '在线叠加层',
        source: dataSource,
        columns: description?.columns.map((c) => c.fieldName) ?? spec?.columns ?? [],
        fields: Object.fromEntries(Object.entries(fields).filter(([, v]) => v)) as OverlayFieldMap,
        fieldMeta: state.meta,
        titleColumns: state.titleColumns.length ? state.titleColumns : defaultTitle(fields),
        ...(source ? { fieldSource: source } : {}),
        display: { ...(spec?.display ?? DEFAULT_OVERLAY_DISPLAY), mode, minZoom },
        ...(fields.time && range ? { timeRange: range } : {}),
        visible: spec?.visible ?? options.defaults?.visible ?? true,
        ai: spec?.ai ?? options.defaults?.ai ?? true,
        order: spec?.order ?? now,
        ...(description?.rowCount ? { rowCount: description.rowCount } : spec?.rowCount ? { rowCount: spec.rowCount } : {}),
        createdAt: spec?.createdAt ?? now,
        updatedAt: now,
      })
    })
  })
}

type TableFilter = 'all' | 'window' | 'outside' | 'nolocation'

/** Data table of a file layer: 100 rows per page, filter and search. */
export function tableDialog(host: HTMLElement, spec: OverlaySpec, records: OverlayRecord[], window: OverlayTimeSpan | undefined, onOpen: (record: OverlayRecord) => void): void {
  const dialog = openDialog(host, `数据表 · ${spec.name}`, true)
  let filter: TableFilter = 'all'
  let query = ''
  let page = 0
  const render = () => {
    const needle = query.toLowerCase()
    const list = records.filter((record) => {
      if (filter === 'window' && !(record.time ? overlaps(record.time, window) : !layerHasTime(spec) || (spec.time?.undated ?? 'show') === 'show')) return false
      if (filter === 'outside' && !(spec.timeRange && record.time && !overlaps(record.time, spec.timeRange))) return false
      if (filter === 'nolocation' && record.geometry) return false
      return !needle || spec.columns.some((column) => String(record.props[column] ?? '').toLowerCase().includes(needle))
    })
    const pages = Math.max(1, Math.ceil(list.length / 100))
    page = Math.min(page, pages - 1)
    const slice = list.slice(page * 100, page * 100 + 100)
    dialog.body.innerHTML = `
      <div class="tm-ov-row">
        <select data-ov-filter>${([['all', '全部'], ['window', '在当前时间内'], ['outside', '范围外'], ['nolocation', '缺坐标']] as const).map(([v, l]) =>
          `<option value="${v}"${v === filter ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <input type="search" data-ov-search value="${esc(query)}" placeholder="搜索">
        <span class="tm-ov-muted">${list.length.toLocaleString()} 行 · 第 ${page + 1}/${pages} 页</span>
        <button type="button" data-ov-page="-1"${page ? '' : ' disabled'}>上一页</button>
        <button type="button" data-ov-page="1"${page < pages - 1 ? '' : ' disabled'}>下一页</button>
      </div>
      <div class="tm-ov-table-wrap"><table class="tm-ov-table"><thead><tr><th>#</th>${spec.columns.map((c) => `<th title="${esc(c)}">${esc(fieldLabel(spec, c))}</th>`).join('')}</tr></thead>
      <tbody>${slice.map((record) => `<tr data-ov-key="${esc(record.key)}"${record.geometry ? '' : ' class="nolocation"'}><td>${record.row ?? ''}</td>${spec.columns.map((c) =>
        `<td>${esc(displayValue(record.props[c]))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
  }
  render()
  dialog.root.addEventListener('change', (event) => {
    const target = event.target as HTMLSelectElement
    if (target.matches('[data-ov-filter]')) { filter = target.value as TableFilter; page = 0; render() }
  })
  dialog.root.addEventListener('input', (event) => {
    const target = event.target as HTMLInputElement
    if (!target.matches('[data-ov-search]')) return
    query = target.value
    page = 0
    render()
    const input = dialog.body.querySelector<HTMLInputElement>('[data-ov-search]')
    input?.focus()
    input?.setSelectionRange(query.length, query.length)
  })
  dialog.root.addEventListener('click', (event) => {
    const target = event.target as HTMLElement
    if (target.closest('[data-ov-close]')) { dialog.close(); return }
    const step = target.closest('[data-ov-page]')?.getAttribute('data-ov-page')
    if (step) { page += Number(step); render(); return }
    const key = target.closest('[data-ov-key]')?.getAttribute('data-ov-key')
    const record = key ? records.find((item) => item.key === key) : undefined
    if (record) { dialog.close(); onOpen(record) }
  })
}

