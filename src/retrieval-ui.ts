/** Nearby datasets and single-entry lookup share preset, time, and result controls. */
import { esc } from './overlay-dialogs'
import { formatDistance } from './geo'
import { areaEntryTime, areaTags, lookupResultTags, matchAreaEntry, resultTags } from './retrieval-area'
import type { OverlayPrefs, OverlayTimeSpan } from './overlay-types'
import { deleteStoredPreset, listStoredPresets, saveStoredPreset } from './overlay-store'
import { presetEditor, presetManager } from './retrieval-dialogs'
import { DEFAULT_PRESET_ID, LOOKUP_BLOCKS, isEditedBuiltin, mergePresets } from './retrieval-presets'
import {
  cellText,
  lookupPick,
  lookupTime,
  cleanLookupText,
  lookupRowIdentity,
  lookupRowLabel,
  lookupRowLink,
  pointColumn,
  presetUsesTime,
  rowTitle,
  runPreset,
  sentenceParts,
  webUrl,
  yearText,
  type LookupContext,
  type LookupTimeChoice,
} from './retrieval-run'
import type { LookupArea, LookupAreaEntry, LookupPick, LookupPreset, LookupResult, LookupRow, LookupTarget } from './retrieval-types'
import { RateLimitError, queryPause, wikidata, wikidataIdOf, reconcile, type LinkResult } from './retrieval-wikidata'
import { parseRangeInputs, rangeInputs } from './overlay-dialogs'
import { wikiPageFull } from './wiki'
import { globalNote, setGlobalNote } from './notes-store'
import { parseWktPoint } from './overlay-detect'

export type LookupHost = {
  langs(): string[]
  /** View, position, radius and the overlay time-bar window (when a timed overlay is shown). */
  context(): Omit<LookupContext, 'langs' | 'time' | 'onWait'>
  entries(area: LookupArea): LookupAreaEntry[]
  targetVisible(key: string): boolean
  prefs(): OverlayPrefs
  savePrefs(patch: Partial<OverlayPrefs>): void
  /** Something sent to the AI changed. */
  changed(): void
  toast(text: string): void
  flyTo(lng: number, lat: number): void
  openWiki(lang: string, title: string): void
  dialogHost(): HTMLElement
}

type Link = { state: 'linking' } | { state: 'done'; result?: LinkResult } | { state: 'error'; message: string }
type RowArticle = { state: 'loading' } | { state: 'done'; url: string; text?: string; wiki?: { lang: string; title: string }; full?: boolean } | { state: 'error'; url: string }

type Run = { state: 'running'; wait?: number } | { state: 'done'; result: LookupResult } | { state: 'error'; message: string; limited?: boolean }

function articleParagraphs(text: string): string[] {
  return text.split(/\n\s*\n/).flatMap((paragraph) => paragraph.trim().match(/[\s\S]{1,1500}/g) ?? [])
}

const CONTENT_FIELDS = [
  ['name', '名称与类型'], ['dates', '起始、结束与关键年份'], ['events', '事件'],
  ['jurisdiction', '当时归属'], ['culture', '人口与文化'], ['summary', '资料简介'],
  ['text', '已读取的正文'], ['facts', '其他资料'], ['notes', '我的笔记'],
] as const

const viewKey = (view?: [number, number, number, number]) => (view ? view.map((value) => value.toFixed(3)).join(',') : '')

export class LookupPanel {
  readonly element: HTMLElement
  private currentTarget?: LookupTarget
  private presets: LookupPreset[] = mergePresets([])
  private stored: LookupPreset[] = []
  private links = new Map<string, Link>()
  private runs = new Map<string, Run>()
  private time: LookupTimeChoice = { mode: 'preset' }
  /** "自己填" is open: the boxes are shown, nothing runs until 查询 / Enter. */
  private timeEditing = false
  private active = false
  private areaMode = true
  private scope: 'circle' | 'view' = 'circle'
  private areaTimer: number | undefined
  private areaEntries: LookupAreaEntry[] = []
  private areaSelected?: string
  private areaTag = ''
  private showContentFilters = false
  private includeUndated = false
  private resultTag = ''
  private openRow?: string
  private readerScroll?: { element: HTMLElement; top: number }
  private articles = new Map<string, RowArticle>()
  private timeNotice = ''
  private detailKey?: string
  private manual = false
  private timeTimer: number | undefined
  /** View used by the last view-dependent run (the user re-runs it on purpose). */
  private runView: [number, number, number, number] | undefined
  private readonly host: LookupHost

  constructor(host: LookupHost) {
    this.host = host
    this.element = document.createElement('div')
    this.element.className = 'tm-lookup'
    this.element.addEventListener('click', (event) => void this.onClick(event))
    this.element.addEventListener('change', (event) => this.onChange(event))
    this.element.addEventListener('input', (event) => {
      const field = event.target
      if (field instanceof HTMLTextAreaElement && field.dataset.lookupNote) {
        setGlobalNote(field.dataset.lookupNote, field.value)
        this.host.changed()
      }
    })
    this.element.addEventListener('keydown', (event) => this.onKey(event))
    void this.loadPresets()
  }

  private async loadPresets(): Promise<void> {
    try {
      this.stored = await listStoredPresets()
    } catch (error) {
      this.host.toast(`检索预设读取失败：${error instanceof Error ? error.message : String(error)}`)
    }
    this.presets = mergePresets(this.stored)
    this.render()
    this.ensure()
  }

  private preset(): LookupPreset {
    const id = this.host.prefs().lookupPreset ?? DEFAULT_PRESET_ID
    return this.presets.find((preset) => preset.id === id) ?? this.presets[0]
  }

  private target(): LookupTarget | undefined {
    return this.currentTarget
  }

  private selectTarget(target?: LookupTarget): void {
    this.currentTarget = target
    this.resultTag = ''
    this.openRow = undefined
    this.runView = undefined
    this.manual = false
    this.render()
    this.ensure()
  }

  showArea(): void {
    if (!this.areaMode) {
      this.areaMode = true
      this.detailKey = undefined
      const entry = this.areaEntries.find((item) => item.id === this.areaSelected)
      this.selectTarget(entry ? this.areaTarget(entry) : undefined)
    }
    this.setActive(true)
  }

  detail(target: () => LookupTarget): HTMLElement {
    const section = document.createElement('section')
    section.className = 'tm-real-content tm-lookup-detail'
    const title = document.createElement('strong')
    title.textContent = '数据检索'
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'tm-mini-btn'
    button.textContent = '检索这个地点的数据'
    section.append(title, button)
    button.addEventListener('click', () => {
      const item = target()
      this.areaMode = false
      this.detailKey = item.key
      section.append(this.element)
      this.selectTarget(item)
      this.setActive(true)
    })
    const item = target()
    if (!this.areaMode && this.detailKey === item.key) section.append(this.element)
    return section
  }

  isDetailWithin(container: HTMLElement, key?: string): boolean {
    return !this.areaMode && (!key || key === this.detailKey) && container.contains(this.element)
  }

  setActive(active: boolean): void {
    if (this.active === active) {
      if (active && this.areaMode) this.geometryChanged()
      return
    }
    this.active = active
    if (active) {
      if (this.areaMode) this.loadArea()
      else { this.render(); this.ensure() }
    } else {
      if (this.areaTimer !== undefined) window.clearTimeout(this.areaTimer)
      this.areaTimer = undefined
    }
  }

  geometryChanged(): void {
    if (!this.active || !this.areaMode) return
    if (this.areaTimer !== undefined) window.clearTimeout(this.areaTimer)
    this.areaTimer = window.setTimeout(() => {
      this.areaTimer = undefined
      this.loadArea()
    }, 280)
  }

  private geography(): LookupArea | undefined {
    const { position, radiusM, view } = this.host.context()
    if (this.scope === 'circle') {
      return position ? { kind: 'circle', lat: +position.lat.toFixed(5), lng: +position.lng.toFixed(5), radiusM } : undefined
    }
    if (!view) return undefined
    const [west, south, east, north] = view.map((value) => +value.toFixed(4))
    return { kind: 'view', west, south, east, north }
  }

  private loadArea(): void {
    if (!this.active || !this.areaMode) return
    const area = this.geography()
    this.areaEntries = area ? this.host.entries(area) : []
    if (this.areaSelected && !this.visibleEntries().some((entry) => entry.id === this.areaSelected)) {
      this.areaSelected = undefined
      this.currentTarget = undefined
      this.openRow = undefined
    }
    if (this.preset().id === 'builtin-same-type' && this.currentRun().run?.state === 'done') this.runs.delete(this.currentRun().key)
    this.render()
    this.ensure()
    this.host.changed()
  }

  private areaTarget(entry: LookupAreaEntry): LookupTarget {
    if (entry.target) return entry.target
    return { key: `area:${entry.id}`, source: 'base', layer: '附近数据', label: entry.label,
      lat: entry.lat, lng: entry.lng, props: entry.claims, wikidata: entry.id }
  }

  private selectArea(id: string): void {
    const entry = this.visibleEntries().find((item) => item.id === id)
    if (!entry || !this.active || !this.areaMode) return
    this.areaSelected = entry.id
    this.selectTarget(this.areaTarget(entry))
  }

  private matchingEntries(): LookupAreaEntry[] {
    const preset = this.preset()
    const time = lookupTime(preset, this.context())
    return this.areaEntries.filter((entry) => this.host.targetVisible(entry.target?.key ?? entry.id) &&
      (matchAreaEntry(entry, preset, time) || this.includeUndated && !!time && !areaEntryTime(entry) &&
        (preset.includePlaceHistory || matchAreaEntry(entry, preset, null)))).sort((a, b) => a.dist - b.dist)
  }

  private visibleEntries(): LookupAreaEntry[] {
    const grouping = this.preset().listTags
    return this.matchingEntries().filter((entry) => !this.areaTag || areaTags(entry, grouping).includes(this.areaTag))
  }

  private areaHtml(): string {
    const matching = this.matchingEntries()
    const entries = this.visibleEntries()
    const grouping = this.preset().listTags
    const groups = new Map<string, number>()
    for (const entry of matching) for (const tag of areaTags(entry, grouping)) groups.set(tag, (groups.get(tag) ?? 0) + 1)
    const keys = [...groups.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
    const tag = (key: string, name: string, count: number) =>
      `<button type="button" class="tm-mini-btn" aria-pressed="${key === this.areaTag}" data-lookup-area-tag="${esc(key)}">${esc(name)} ${count}</button>`
    const at = this.host.context()
    const status = !this.geography() ? '先放置“我”，或选择当前视野。'
      : entries.length ? `显示 ${entries.length} / ${matching.length} 条` : '已显示的图层在此范围和时间内没有匹配数据。'
    return `<section class="tm-lookup-here">
      <div class="tm-ov-row"><label>范围 <select data-lookup-scope>
        <option value="circle"${this.scope === 'circle' ? ' selected' : ''}>我周围 ${esc(formatDistance(at.radiusM))}</option>
        <option value="view"${this.scope === 'view' ? ' selected' : ''}>当前视野</option>
      </select></label><button type="button" class="tm-mini-btn" data-lookup-area-refresh>刷新</button>
      </div>
      ${lookupTime(this.preset(), this.context()) ? `<label class="tm-ov-check">
        <input type="checkbox" data-lookup-undated ${this.includeUndated ? 'checked' : ''}> 同时查看年代待查的地点
      </label>` : ''}
      <p class="tm-ov-muted" role="status">${esc(status)}</p>
      ${keys.length ? `<div class="tm-lookup-tags">${tag('', '全部', matching.length)}
        ${keys.slice(0, 8).map(([key, count]) => tag(key, key, count)).join('')}
        ${keys.length > 8 ? `<label>更多 <select data-lookup-extra-tag><option value="">选择标签</option>${keys.slice(8).map(([key, count]) =>
          `<option value="${esc(key)}"${key === this.areaTag ? ' selected' : ''}>${esc(key)} ${count}</option>`).join('')}</select></label>` : ''}</div>` : ''}
      ${entries.length ? `<div class="tm-lookup-actions"><label><input type="checkbox" data-lookup-area-pick${this.host.prefs().lookupPicks.some((item) => item.key === 'area:selection' && item.scopeKey === this.selectionKey()) ? ' checked' : ''}> 全部给 AI</label>
        <button type="button" class="tm-mini-btn" data-lookup-content aria-expanded="${this.showContentFilters}">AI 内容筛选…</button>
        <button type="button" class="tm-mini-btn" data-lookup-area-clear>清除本次勾选</button></div>
        ${this.showContentFilters ? `<fieldset class="tm-lookup-content-filter"><legend>全部给 AI 时包含</legend>
          ${CONTENT_FIELDS.map(([field, label]) => `<label><input type="checkbox" data-lookup-content-field="${field}" ${this.contentFields().has(field) ? 'checked' : ''}> ${label}</label>`).join('')}
        </fieldset>` : ''}` : ''}
      </section>`
  }

  private areaListHtml(card: string): string {
    const window = lookupTime(this.preset(), this.context())
    return this.visibleEntries().map((entry) => {
      const active = entry.id === this.areaSelected
      const type = entry.claims.P31 ?? []
      const time = areaEntryTime(entry)
      const overlap = time && window && (time.start > window.start || time.end < window.end)
        ? { start: Math.max(time.start, window.start), end: Math.min(time.end, window.end) } : undefined
      const dates = time ? yearText(time) : window ? '年代待查' : ''
      const recordTime = overlap && overlap.start < overlap.end ? `${dates}（范围内 ${yearText(overlap)}）` : dates
      return `<div class="tm-lookup-area-entry"><button type="button" class="tm-lookup-area-row" data-lookup-entry="${esc(entry.id)}" aria-expanded="${active}">
        <strong>${esc(entry.label)}</strong><span>${esc([entry.target?.layer, type.join('、') || entry.description, recordTime, formatDistance(entry.dist)].filter(Boolean).join(' · '))}</span></button>
        ${active ? card : ''}</div>`
    }).join('')
  }

  private selectionKey(): string {
    return JSON.stringify([this.preset().id, this.geography(), lookupTime(this.preset(), this.context()), this.areaTag,
      this.visibleEntries().map(({ id }) => id).sort()])
  }

  private contentFields(): Set<string> {
    return new Set(this.host.prefs().lookupContent ?? ['name', 'dates', 'events', 'jurisdiction', 'culture', 'summary', 'facts'])
  }

  private bulkLines(): string[] {
    const fields = this.contentFields()
    const preset = this.preset()
    const time = lookupTime(preset, this.context())
    const window = JSON.stringify(time)
    const read = new Map<string, LookupResult>()
    for (const run of this.runs.values()) {
      if (run.state === 'done' && run.result.presetId === preset.id && JSON.stringify(run.result.time) === window) {
        read.set(run.result.target.key, run.result)
      }
    }
    return this.visibleEntries().flatMap((entry) => {
      const result = read.get(this.areaTarget(entry).key)
      if (time && !matchAreaEntry(entry, preset, time)) return []
      const span = areaEntryTime(entry)
      const type = (entry.claims.P31 ?? []).join('、')
      const dates = fields.has('dates') && span ? yearText(span) : ''
      const head = fields.has('name') ? [entry.label, type, dates].filter(Boolean).join(' · ') : dates
      const facts = (result?.rows ?? entry.rows ?? []).flatMap((row) => {
        const kind = row.kind ?? ''
        const field = /归属|政权|行政区/.test(kind) ? 'jurisdiction'
          : /人口|文化|语言/.test(kind) ? 'culture'
            : /事件|纪年/.test(kind) ? 'events'
              : /起始|时间|年代|启用|废止|关闭|建立/.test(kind) || row.valueType === 'time' ? 'dates' : 'facts'
        if (!fields.has(field) || /^https?:\/\//i.test(row.value ?? '')) return []
        return [lookupRowLabel(row)]
      })
      const text = fields.has('text') && result ? result.rows.flatMap((row) => {
        const article = this.articles.get(lookupRowIdentity(result, row))
        return article?.state === 'done' && article.text ? [article.text.slice(0, 1200)] : []
      }) : []
      const note = fields.has('notes') ? globalNote(this.noteKey(this.areaTarget(entry))) : undefined
      const content = [head, ...(fields.has('summary') ? [result?.summary ?? entry.description] : []), ...facts, ...text, note]
        .map((line) => cleanLookupText(line ?? '')).filter(Boolean)
      return content.length ? [content.join(' · ')] : []
    })
  }

  private syncAreaPick(checked: boolean): void {
    const key = 'area:selection'
    const others = this.host.prefs().lookupPicks.filter((item) => item.key !== key)
    const time = lookupTime(this.preset(), this.context())
    const title = this.scope === 'circle' ? `我周围 ${formatDistance(this.host.context().radiusM)}` : '当前视野'
    this.host.savePrefs({ lookupPicks: checked ? [...others, { key, preset: this.preset().name,
      target: title + (this.areaTag ? ` · ${this.areaTag}` : ''), time: yearText(time), window: JSON.stringify(time),
      fromArea: true, scopeKey: this.selectionKey(), lines: [] }] : others })
    this.host.changed()
  }

  private noteKey(target: LookupTarget): string {
    return target.noteKey ?? `lookup-note:${target.key}`
  }

  private checkTimeLayer(): void {
    const time = this.time
    if (time.mode === 'layer' && !this.host.context().timeLayers?.some((layer) => layer.id === time.id)) {
      this.timeNotice = '所选叠加层已隐藏或移除，保留原时段。'
    }
  }

  timeChanged(): void {
    this.host.changed()
    if (!this.active) return
    this.checkTimeLayer()
    if (this.timeTimer !== undefined) window.clearTimeout(this.timeTimer)
    this.timeTimer = window.setTimeout(() => { if (this.areaMode) this.loadArea(); else { this.render(); this.ensure() } }, 450)
  }

  destroy(): void {
    this.setActive(false)
    if (this.timeTimer !== undefined) window.clearTimeout(this.timeTimer)
  }

  private context(): LookupContext {
    const context = this.host.context()
    return { ...context, view: this.usesView() ? this.runView ?? context.view : context.view, langs: this.host.langs(), time: this.time }
  }

  private usesView(preset = this.preset()): boolean {
    return Object.values(preset.vars ?? {}).some((source) => source.startsWith('view.'))
  }

  private runKey(preset: LookupPreset, target: LookupTarget | undefined, entityId: string | undefined): string {
    const time = JSON.stringify(lookupTime(preset, this.context()))
    const view = this.usesView(preset) ? viewKey(this.context().view) : ''
    return [preset.id, entityId ?? target?.key ?? 'area', time, view, this.host.context().radiusM, this.host.langs().join(',')].join('|')
  }

  /** Start whatever the visible state needs: linking, then the preset run. */
  private targetVisible(target: LookupTarget): boolean {
    return this.host.targetVisible(target.key)
  }

  private ensure(): void {
    if (!this.active) return
    const preset = this.preset()
    if (this.areaMode && this.areaSelected && !this.visibleEntries().some((entry) => entry.id === this.areaSelected)) return
    const target = this.target()
    if (!target || !this.targetVisible(target)) return
    if (this.usesView(preset) && !this.runView) this.runView = this.host.context().view
    let entityId: string | undefined
    const localSameType = preset.id === 'builtin-same-type' && !isEditedBuiltin(preset, this.stored)
    if (!localSameType && preset.appliesTo !== 'area') {
      const link = this.links.get(target.key)
      if (!link) { void this.link(target); return }
      if (link.state !== 'done') return
      entityId = link.result?.id
      if (!entityId && preset.appliesTo === 'entity' && !target.localRows?.length) return
    }
    const key = this.runKey(preset, target, entityId)
    if (this.runs.has(key)) return
    void this.run(key, preset, target, entityId)
  }

  private async link(target: LookupTarget): Promise<void> {
    this.links.set(target.key, { state: 'linking' })
    this.render()
    try {
      const result = await wikidata.link(target, this.host.langs())
      this.links.set(target.key, { state: 'done', result })
    } catch (error) {
      this.links.set(target.key, { state: 'error', message: error instanceof Error ? error.message : String(error) })
    }
    this.render()
    this.ensure()
  }

  private async run(key: string, preset: LookupPreset, target: LookupTarget | undefined, entityId: string | undefined): Promise<void> {
    const state: Run = { state: 'running' }
    this.runs.set(key, state)
    this.render()
    const context = { ...this.context(), onWait: (seconds: number) => { state.wait = seconds; this.render() } }
    try {
      const result = preset.id === 'builtin-same-type' && preset.builtin && !isEditedBuiltin(preset, this.stored) && target
        ? this.sameTypeInView(preset, target)
        : await runPreset(preset, target, entityId, context, wikidata)
      this.runs.set(key, { state: 'done', result })
    } catch (error) {
      this.runs.set(key, { state: 'error', message: error instanceof Error ? error.message : String(error), limited: error instanceof RateLimitError })
    }
    this.render()
    this.host.changed()
  }

  private sameTypeInView(preset: LookupPreset, target: LookupTarget): LookupResult {
    const context = this.context()
    const time = lookupTime(preset, context)
    const view = context.view
    const entries = view ? this.host.entries({ kind: 'view', west: view[0], south: view[1], east: view[2], north: view[3] }) : []
    const selected = entries.find((entry) => entry.target?.key === target.key)
    const categories = new Set(selected?.claims.P31 ?? [])
    const rows = entries.filter((entry) => entry.target?.key !== target.key &&
      entry.claims.P31?.some((category) => categories.has(category)) && matchAreaEntry(entry, preset, time))
      .map((entry): LookupRow => ({
        itemLabel: entry.label,
        valueLabel: entry.label,
        propLabel: '类型',
        kind: (entry.claims.P31 ?? []).join('、'),
        ...(entry.target?.wikidata ? { item: entry.target.wikidata } : {}),
        ...(entry.target?.wikipedia ? { wikipedia: entry.target.wikipedia } : {}),
        ...(entry.target?.sourceLinks?.[0]?.url ? { sourceUrl: entry.target.sourceLinks[0].url } : {}),
      }))
    return { presetId: preset.id, presetName: preset.name, target, time,
      fetchedAt: Date.now(), columns: ['itemLabel', 'kind'], rows }
  }

  private currentRun(): { key: string; run?: Run; entityId?: string } {
    const preset = this.preset()
    const target = this.target()
    const link = target ? this.links.get(target.key) : undefined
    const entityId = link?.state === 'done' ? link.result?.id : undefined
    const key = this.runKey(preset, target, entityId)
    return { key, run: this.runs.get(key), entityId }
  }

  // ── drawing ────────────────────────────────────────────────────────────────

  /**
   * Redraw everything, keeping the box being typed in: its focus, value and caret survive,
   * so finishing one time box (a change event) does not wipe the other one mid-typing.
   */
  render(): void {
    const active = document.activeElement
    const kept = (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement && ['text', 'search'].includes(active.type)) && this.element.contains(active)
      ? { name: active.getAttributeNames().find((name) => name.startsWith('data-lookup-')), value: active.value, start: active.selectionStart, end: active.selectionEnd }
      : undefined
    this.draw()
    if (!kept?.name) return
    const again = this.element.querySelector<HTMLInputElement>(`[${kept.name}]`)
    if (!again) return
    again.value = kept.value
    again.focus()
    if (kept.start !== null && kept.end !== null) again.setSelectionRange(kept.start, kept.end)
  }

  private draw(): void {
    if (this.active) this.checkTimeLayer()
    const preset = this.preset()
    const target = this.target()
    const { run, entityId } = this.currentRun()
    if (this.openRow && run?.state === 'done' && target && this.targetVisible(target)) {
      const row = run.result.rows.findIndex((item) => lookupRowIdentity(run.result, item) === this.openRow)
      if (row >= 0) {
        this.element.innerHTML = this.readerHtml(run.result, row)
        return
      }
    }
    const card = (item = target) => `<div class="tm-lookup-entry-card">
      ${item ? `<div class="tm-lookup-link">${this.linkText(linkFor(item))}
        <button type="button" class="tm-mini-btn" data-lookup-manual>手动指定</button></div>` : ''}
      <p class="tm-lookup-sentence">${this.sentenceHtml(preset, item, entityId)}</p>
      ${this.usesView(preset) ? '<button type="button" class="tm-mini-btn" data-lookup-view>按当前视野重查</button>' : ''}
      <section class="tm-lookup-result" aria-live="polite">${this.resultHtml(preset, item, linkFor(item), run)}</section></div>`
    const linkFor = (item: LookupTarget | undefined) => item ? this.links.get(item.key) : undefined
    this.element.innerHTML = `
      <section class="tm-lookup-preset">
        <div class="tm-ov-row"><label>预设 <select data-lookup-preset>${this.presets.map((item) =>
          `<option value="${esc(item.id)}"${item.id === preset.id ? ' selected' : ''}>${esc(item.name)}${item.builtin ? '' : '（我的）'}</option>`).join('')}</select></label>
          <button type="button" class="tm-mini-btn" data-lookup-manage>管理预设…</button></div>
        ${this.timeHtml(preset)}
      </section>
      ${this.areaMode ? this.areaHtml() : ''}
      ${this.manual ? `<div class="tm-ov-row"><input data-lookup-manual-input placeholder="名字或 Q 编号" aria-label="名字或 Q 编号">
        <button type="button" data-lookup-manual-ok>确认</button></div>` : ''}
      ${this.areaMode ? `${target && !this.areaSelected ? card() : ''}<div class="tm-lookup-area-list">${this.areaListHtml(card())}</div>` :
        `${card()}`}`
  }

  private linkText(link: Link | undefined): string {
    if (!link || link.state === 'linking') return '<span class="tm-ov-muted">正在认出是哪个 Wikidata 条目…</span>'
    if (link.state === 'error') return `<span class="tm-ov-warn">认不出：${esc(link.message)}</span>`
    return link.result
      ? `<span>Wikidata <a href="${esc(wikidata.entityUrl(link.result.id))}" target="_blank" rel="noreferrer">${esc(link.result.id)}</a> · ${esc(link.result.via)}</span>`
      : '<span class="tm-ov-warn">没认出是哪个条目</span>'
  }

  private sentenceHtml(preset: LookupPreset, target: LookupTarget | undefined, entityId: string | undefined): string {
    const time = lookupTime(preset, this.context())
    const span = (value: number) => (value <= 0 ? `前${1 - value}` : String(value))
    const values: Record<string, string> = {
      '?item': target?.label ?? '（点中的东西）',
      '?from': time ? span(Math.floor(time.start)) : '不限',
      '?to': time ? span(Math.ceil(time.end - 1e-9) - 1) : '不限',
    }
    for (const [name, source] of Object.entries(preset.vars ?? {})) {
      if (source === 'target.id' || source === 'target.name') values[name] = target?.label ?? '（点中的东西）'
      if (source === 'time.from') values[name] = values['?from']
      if (source === 'time.to') values[name] = values['?to']
      if (source.startsWith('view.')) values[name] = '视野'
    }
    void entityId
    return sentenceParts(preset, values).map((part) => part.variable
      ? `<button type="button" class="tm-lookup-var" data-lookup-var="${esc(part.variable)}">${esc(part.text)}</button>`
      : esc(part.text)).join('')
  }

  private timeHtml(preset: LookupPreset): string {
    const { timeline, timeLayers } = this.host.context()
    const editing = this.time.mode === 'custom' || this.timeEditing
    const selected = editing ? 'custom' : this.time.mode === 'layer' ? `layer:${this.time.id}` :
      this.time.mode
    const option = (value: string, label: string) => `<option value="${esc(value)}"${selected === value ? ' selected' : ''}>${esc(label)}</option>`
    const shown = this.time.mode === 'custom' ? this.time.span : lookupTime(preset, this.context())
    const fields = shown ? rangeInputs(shown) : ['', '']
    return `<div class="tm-ov-row tm-lookup-time"><label>时间 <select data-lookup-time>
      ${option('preset', `${timeline ? '跟随叠加层' : '预设默认时间'} · ${yearText(lookupTime(preset, { timeline }))}`)}
      ${this.time.mode === 'layer' && !timeLayers?.some((layer) => layer.id === (this.time.mode === 'layer' ? this.time.id : '')) ? option(`layer:${this.time.id}`, `已保存的叠加层时段 · ${yearText(this.time.span ?? null)}`) : ''}
      ${(timeLayers ?? []).map((layer) => option(`layer:${layer.id}`, `${layer.name} · ${yearText(layer.span)}`)).join('')}
      ${option('none', '不限')}${option('custom', '自己填…')}</select></label>${this.timeNotice ? `<span role="status">${esc(this.timeNotice)}</span>` : ''}</div>
      ${editing ? `<div class="tm-ov-row tm-lookup-time"><input data-lookup-from value="${esc(fields[0])}" aria-label="起始时间" placeholder="起，如 618"> – <input data-lookup-to value="${esc(fields[1])}" aria-label="结束时间" placeholder="止，如 907">
        <button type="button" class="tm-mini-btn" data-lookup-time-apply>查询</button></div>` : ''}`
  }

  private resultHtml(preset: LookupPreset, target: LookupTarget | undefined, link: Link | undefined, run: Run | undefined): string {
    if (!target && preset.appliesTo !== 'area') return ''
    if (target && !this.targetVisible(target)) return '<p class="tm-ov-muted">这条记录所在的图层已隐藏。</p>'
    if (!this.active) return '<p class="tm-ov-muted">打开这个标签时才联网查询。</p>'
    if (preset.appliesTo === 'entity' && link?.state === 'done' && !link.result && !target?.localRows?.length) {
      return '<p class="tm-ov-warn">没认出是哪个 Wikidata 条目。点“手动指定”输入名字或 Q 编号，或换成“打开网址”预设。</p>'
    }
    if (link?.state === 'error') return '<button type="button" class="tm-mini-btn" data-lookup-link-retry>重试识别</button>'
    if (!run) return ''
    if (run.state === 'running') {
      const pause = Math.ceil(queryPause() / 1000)
      return `<p class="tm-ov-muted">${run.wait ? `查询服务限速，${run.wait} 秒后自动重试…` : pause ? `排队中（限速，约 ${pause} 秒）…` : '正在查询…'}</p>`
    }
    if (run.state === 'error') {
      return `<p class="tm-ov-warn">${esc(run.message)}</p><button type="button" class="tm-mini-btn" data-lookup-retry>重试</button>`
    }
    const result = run.result
    const tags = lookupResultTags(result, preset)
    const filtered = this.filteredResult(preset, result)
    const picked = this.host.prefs().lookupPicks.some((pick) => pick.key === this.cardPick(preset, result).key)
    const blocks = preset.blocks.map((block) => this.blockHtml(block, filtered, result.rows, preset)).join('')
    const entity = result.entity
    const links = new Map((result.target.sourceLinks ?? []).map(({ url, label }) => [url, label]))
    for (const row of result.rows) {
      const source = webUrl(row.sourceUrl)
      if (source && !links.has(source)) links.set(source, '来源资料')
      const wikipedia = webUrl(row.wikipedia)
      if (wikipedia && !links.has(wikipedia)) links.set(wikipedia, '维基百科')
    }
    return `
      <div class="tm-lookup-card">
        <header class="tm-lookup-card-head"><strong>${esc(entity?.label ?? result.target.label)}</strong>
          ${entity ? `<span class="tm-ov-muted">${esc(entity.id)}${entity.description && !result.time ? ` · ${esc(entity.description)}` : ''}</span>` : ''}
          ${result.time || presetUsesTime(preset) ? `<span class="tm-ov-muted">时间：${esc(yearText(result.time))}</span>` : ''}</header>
        ${tags.length ? `<div class="tm-lookup-tags">${['', ...tags].map((tag) =>
          `<button type="button" class="tm-mini-btn" data-lookup-result-tag="${esc(tag)}" aria-pressed="${this.resultTag === tag}">${esc(tag || '全部')}</button>`).join('')}</div>` : ''}
        ${result.warning ? `<p class="tm-ov-warn">${esc(result.warning)} <button type="button" class="tm-mini-btn" data-lookup-retry>重试</button></p>` : ''}
        <h4>来源资料</h4>
        ${blocks}
        ${!result.rows.length && !result.links && !result.summary ? '<p class="tm-ov-muted">没有查到结果。</p>' : ''}
        <footer class="tm-lookup-actions">
          ${preset.kind !== 'links' ? `<label class="tm-ov-pick"><input type="checkbox" data-lookup-pick${picked ? ' checked' : ''}> 给 AI</label>` : ''}
          ${result.entity?.coord || !result.target.approximate ? '<button type="button" class="tm-mini-btn" data-lookup-target-fly>在地图上看</button>' : ''}
        </footer>
        <h4>链接</h4>
        ${result.links ? `<ul class="tm-lookup-links">${result.links.map((item) =>
          `<li><a href="${esc(item.url)}" target="_blank" rel="noreferrer">${esc(item.label)}</a></li>`).join('') || '<li class="tm-ov-muted">没有能打开的网址（缺名字或编号）</li>'}</ul>` : ''}
        <div class="tm-lookup-actions">
          ${[...links].map(([url, label]) => `<a class="tm-mini-btn" href="${esc(url)}" target="_blank" rel="noreferrer">${esc(label)} ↗</a>`).join('')}
          ${entity ? `<a class="tm-mini-btn" href="${esc(wikidata.entityUrl(entity.id))}" target="_blank" rel="noreferrer">打开 Wikidata</a>` : ''}
          ${entity?.wiki ? '<button type="button" class="tm-mini-btn" data-lookup-wiki>维基百科</button>' : ''}
          ${result.query ? `<a class="tm-mini-btn" href="${esc(wikidata.queryUrl(result.query))}" target="_blank" rel="noreferrer">查看查询</a>` : ''}
        </div>
        <label class="tm-place-note">我的笔记<textarea data-lookup-note="${esc(this.noteKey(result.target))}">${esc(globalNote(this.noteKey(result.target)) ?? '')}</textarea></label>
      </div>`
  }

  private blockHtml(block: LookupPreset['blocks'][number], result: LookupResult, allRows: LookupRow[], preset: LookupPreset): string {
    const title = LOOKUP_BLOCKS.find((item) => item.id === block)?.label ?? block
    if (block === 'summary') {
      return result.summary ? `<div class="tm-lookup-block"><div class="tm-lookup-title">${title}</div><p class="tm-lookup-summary">${esc(result.summary.slice(0, 600))}${result.summary.length > 600 ? '…' : ''}</p></div>` : ''
    }
    if (!result.rows.length) return ''
    if (block === 'facts' || block === 'list') {
      const groups = new Map<string, LookupRow[]>()
      for (const row of result.rows) {
        const group = preset.includePlaceHistory ? row.kind || '其他' : ''
        const groupRows = groups.get(group) ?? []
        groupRows.push(row)
        groups.set(group, groupRows)
      }
      const renderRow = (row: LookupRow) => this.rowHtml(preset, result, row, allRows.indexOf(row), block === 'facts')
      return `<div class="tm-lookup-block">${[...groups].map(([group, rows]) =>
        `<div class="tm-lookup-title">${esc(group || title)}</div><div class="tm-lookup-list">${rows.slice(0, 200).map(renderRow).join('')}</div>`).join('')}</div>`
    }
    const counts = new Map<string, number>()
    for (const row of result.rows) {
      const key = cellText(row.kind ?? row.typeLabel ?? row.propLabel ?? '') || '结果'
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return `<div class="tm-lookup-block"><div class="tm-lookup-title">${title}</div><p>${[...counts].map(([key, count]) => `${esc(key)} ${count}`).join(' · ')}（共 ${result.rows.length} 条）</p></div>`
  }

  private filteredResult(preset: LookupPreset, result: LookupResult): LookupResult {
    return this.resultTag && lookupResultTags(result, preset).includes(this.resultTag)
      ? { ...result, summary: undefined, rows: result.rows.filter((row) => resultTags(row, preset).includes(this.resultTag)) }
      : result
  }

  private cardPick(preset: LookupPreset, result: LookupResult): LookupPick {
    const pick = lookupPick(preset, this.filteredResult(preset, result))
    return { ...pick, key: `${pick.key}|tag:${this.resultTag}` }
  }

  private rowHtml(preset: LookupPreset, result: LookupResult, row: LookupRow, index: number, facts: boolean): string {
    const key = lookupRowIdentity(result, row)
    const itemKey = lookupPick(preset, result).key + '|row:' + key
    const picks = this.host.prefs().lookupPicks
    const checked = (suffix = '') => picks.some((pick) => pick.key === itemKey + suffix) ? ' checked' : ''
    const link = lookupRowLink(row)
    const point = pointColumn(result)
    const wkt = point && parseWktPoint(row[point]) ? row[point] : ''
    const label = facts ? lookupRowLabel(row) : [rowTitle(row, result.columns), row.when].filter(Boolean).join(' · ')
    return `<div class="tm-lookup-fact"><div class="tm-lookup-fact-line">
      <input type="checkbox" data-lookup-row-pick="${index}"${checked()} aria-label="给 AI：${esc(label)}">
      ${link ? `<a href="${esc(link.url)}" data-lookup-row-open="${index}">${esc(label)} ›</a>` : `<span>${esc(label)}</span>`}
      ${wkt ? `<button type="button" class="tm-mini-btn" data-lookup-fly="${esc(wkt)}">定位</button>` : ''}
    </div></div>`
  }

  private readerHtml(result: LookupResult, index: number): string {
    const row = result.rows[index]
    const link = lookupRowLink(row)!
    const key = lookupRowIdentity(result, row)
    const article = this.articles.get(key)
    const done = article?.state === 'done' ? article : undefined
    const noteKey = `lookup-note:${link.url}`
    const picked = lookupPick(this.preset(), result).key + '|row:' + key
    const url = done?.url ?? link.url
    return `<section class="tm-lookup-card tm-lookup-reader">
      <header class="tm-lookup-actions">
        <button type="button" class="tm-mini-btn" data-lookup-reader-back>‹ 返回结果</button>
        <button type="button" class="tm-mini-btn" data-lookup-reader-mode="${index}" aria-pressed="${!done?.full}">简介</button>
        <button type="button" class="tm-mini-btn" data-lookup-reader-mode="${index}" data-full aria-pressed="${!!done?.full}">全文</button>
      </header>
      <h3>${esc(row.valueLabel || rowTitle(row, result.columns))}</h3>
      <h4>来源资料</h4>
      ${article?.state === 'loading' ? '<p role="status">正在读取资料…</p>' : ''}
      ${article?.state === 'error' || done && !done.text ? '<p class="tm-ov-warn">此网页暂时无法读取正文，可打开原网页。</p>' : ''}
      ${articleParagraphs(done?.text ?? '').map((part, paragraph) => `<section class="tm-lookup-reading-text">
        <p>${esc(part)}</p><label><input type="checkbox" data-lookup-row-text="${index}" data-lookup-paragraph="${paragraph}"
          ${this.host.prefs().lookupPicks.some((pick) => pick.key === picked + '|text:' + Number(!!done?.full) + ':' + paragraph) ? 'checked' : ''}> 给 AI 这段文字</label>
      </section>`).join('')}
      <h4>链接</h4>
      <ul><li><a href="${esc(url)}" target="_blank" rel="noreferrer">打开原网页 ↗</a></li>
        ${url !== link.url ? `<li><a href="${esc(link.url)}" target="_blank" rel="noreferrer">条目链接 ↗</a></li>` : ''}
        ${link.source && link.source !== url && link.source !== link.url ? `<li><a href="${esc(link.source)}" target="_blank" rel="noreferrer">来源链接 ↗</a></li>` : ''}</ul>
      <label>我的笔记<textarea data-lookup-note="${esc(noteKey)}">${esc(globalNote(noteKey) ?? '')}</textarea></label>
    </section>`
  }

  private async openRowArticle(result: LookupResult, row: LookupRow, full: boolean): Promise<void> {
    const link = lookupRowLink(row)
    if (!link) return
    const key = lookupRowIdentity(result, row)
    this.openRow = key
    const pending: RowArticle = { state: 'loading' }
    this.articles.set(key, pending)
    this.render()
    try {
      const langs = this.host.langs()
      const entity = link.wiki ? { id: link.id ?? '', wiki: link.wiki } : link.id ? await wikidata.entity(link.id, langs) : undefined
      const article = entity?.wiki
      const text = article ? (full ? await wikiPageFull(article.lang, article.title) : await wikidata.text(entity))?.trim()
        : !link.id ? await this.readPage(link.url, full) : undefined
      const url = article ? `https://${article.lang}.wikipedia.org/wiki/${encodeURIComponent(article.title.replace(/ /g, '_'))}` : link.url
      if (this.articles.get(key) === pending) this.articles.set(key, { state: 'done', text, url, wiki: article, full })
    } catch {
      if (this.articles.get(key) === pending) this.articles.set(key, { state: 'error', url: link.url })
    }
    if (this.openRow === key) this.render()
    this.host.changed()
  }

  private async readPage(url: string, full: boolean): Promise<string> {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 12000)
    let html: string
    try {
      const response = await fetch(url, { mode: 'cors', credentials: 'omit', signal: controller.signal })
      if (!response.ok) throw new Error('网页暂不可读')
      const type = response.headers.get('content-type') ?? ''
      if (type.startsWith('text/plain')) {
        const text = (await response.text()).trim()
        return full ? text : text.slice(0, 1200)
      }
      if (!type.includes('html')) throw new Error('资料不是网页正文')
      html = await response.text()
    } finally {
      window.clearTimeout(timer)
    }
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const description = doc.querySelector<HTMLMetaElement>('meta[name="description"], meta[property="og:description"]')?.content
    if (!full && description) return description
    const body = doc.querySelector('article, main, [role="main"]') ?? doc.body
    body.querySelectorAll('script, style, nav, footer, aside, form, noscript').forEach((node) => node.remove())
    const text = Array.from(body.querySelectorAll('h2, h3, p, li')).map((node) => node.textContent?.trim()).filter(Boolean).join('\n\n')
    return full ? text : text.slice(0, 1200)
  }

  private saveLookupPick(pick: LookupPick, checked: boolean): void {
    const others = this.host.prefs().lookupPicks.filter((item) => item.key !== pick.key)
    const target = this.target()
    this.host.savePrefs({ lookupPicks: checked && pick.lines.length && target
      ? [...others, { ...pick, recordKey: target.key, ...(this.areaMode ? { scopeKey: this.selectionKey() } : {}) }] : others })
    this.host.changed()
  }

  aiPicks(): LookupPick[] {
    const window = JSON.stringify(lookupTime(this.preset(), this.context()))
    const picks = this.host.prefs().lookupPicks.filter((pick) => pick.window === window || !pick.window && window === 'null' && !pick.time)
    const scope = this.selectionKey()
    return picks.filter((pick) => {
      if (pick.fromArea) return pick.scopeKey === scope
      if (!pick.recordKey) return false
      return this.host.targetVisible(pick.recordKey)
    }).map((pick) => pick.key === 'area:selection' ? { ...pick, lines: this.bulkLines() } : pick)
  }

  // ── events ─────────────────────────────────────────────────────────────────

  private onChange(event: Event): void {
    const target = event.target as HTMLInputElement | HTMLSelectElement
    if (target instanceof HTMLInputElement && target.dataset.lookupContentField) {
      const fields = this.contentFields()
      if (target.checked) fields.add(target.dataset.lookupContentField)
      else fields.delete(target.dataset.lookupContentField)
      this.host.savePrefs({ lookupContent: [...fields] })
      this.host.changed()
      return
    }
    if (target instanceof HTMLInputElement && target.matches('[data-lookup-undated]')) {
      this.includeUndated = target.checked
      this.loadArea()
      this.element.querySelector<HTMLElement>('[data-lookup-undated]')?.focus()
      return
    }
    if (target.matches('[data-lookup-scope]')) {
      this.scope = target.value === 'view' ? 'view' : 'circle'
      this.areaSelected = undefined
      this.areaTag = ''
      this.selectTarget()
      this.loadArea()
      return
    }
    if (target.matches('[data-lookup-extra-tag]')) { this.changeAreaTag(target.value); return }
    if (target.matches('[data-lookup-preset]')) {
      this.choosePreset(target.value)
      return
    }
    if (target.matches('[data-lookup-time]')) {
      const choice = target.value
      this.timeNotice = ''
      if (choice === 'custom') {
        this.timeEditing = true
        this.render()
        this.element.querySelector<HTMLInputElement>('[data-lookup-from]')?.focus()
        return
      }
      this.timeEditing = false
      if (choice.startsWith('layer:')) {
        const layer = this.host.context().timeLayers?.find((item) => item.id === choice.slice(6))
        if (layer) this.time = { mode: 'layer', id: layer.id, span: layer.span }
      } else this.time = { mode: choice === 'preset' ? 'preset' : 'none' }
      this.host.changed()
      this.render()
      this.ensure()
    }
  }

  private choosePreset(id: string): void {
    this.host.savePrefs({ lookupPreset: id })
    this.areaTag = ''
    this.resultTag = ''
    this.openRow = undefined
    this.runView = undefined
    this.render()
    this.ensure()
  }

  private changeAreaTag(tag: string): void {
    this.areaTag = tag
    if (!this.visibleEntries().some((entry) => entry.id === this.areaSelected)) {
      this.areaSelected = undefined
      this.selectTarget()
    }
    this.render()
  }

  private applyTime(): void {
    const from = this.element.querySelector<HTMLInputElement>('[data-lookup-from]')?.value ?? ''
    const to = this.element.querySelector<HTMLInputElement>('[data-lookup-to]')?.value ?? ''
    const span: OverlayTimeSpan | undefined = parseRangeInputs(from || to, to || from)
    if (!span) { this.host.toast('时间写法看不懂，例如 618 和 907，或 1900-01 和 1950-12'); return }
    this.time = { mode: 'custom', span }
    this.host.changed()
    this.timeEditing = false
    this.render()
    this.ensure()
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key !== 'Enter') return
    const target = event.target as HTMLElement
    if (target.matches('[data-lookup-manual-input]')) { event.preventDefault(); void this.manualLink() }
    if (target.matches('[data-lookup-from], [data-lookup-to]')) { event.preventDefault(); this.applyTime() }
  }

  private async manualLink(): Promise<void> {
    const input = this.element.querySelector<HTMLInputElement>('[data-lookup-manual-input]')
    const text = input?.value.trim() ?? ''
    if (!text) return
    const target = this.target()
    if (!target || !this.targetVisible(target)) return
    const id = wikidataIdOf(text)
    this.runView = undefined
    for (const key of this.runs.keys()) if (key.includes(target.key)) this.runs.delete(key)
    if (id) {
      this.links.set(target.key, { state: 'done', result: { id, via: '手动输入编号' } })
    } else {
      this.links.set(target.key, { state: 'linking' })
      this.render()
      try {
        const candidates = await reconcile(text, target.lat, target.lng, this.host.langs()[0] ?? 'en')
        const best = candidates[0]
        this.links.set(target.key, { state: 'done', result: best ? { id: best.id, via: `手动输入名字 → ${best.name}` } : undefined })
      } catch (error) {
        this.links.set(target.key, { state: 'error', message: error instanceof Error ? error.message : String(error) })
      }
    }
    this.manual = false
    this.render()
    this.ensure()
  }

  private async onClick(event: MouseEvent): Promise<void> {
    const element = event.target as HTMLElement
    if (element.closest('[data-lookup-reader-back]')) {
      const { run } = this.currentRun()
      const index = run?.state === 'done' ? run.result.rows.findIndex((row) => lookupRowIdentity(run.result, row) === this.openRow) : -1
      this.openRow = undefined
      this.render()
      this.element.querySelector<HTMLElement>(`[data-lookup-row-open="${index}"]`)?.focus({ preventScroll: true })
      if (this.readerScroll) this.readerScroll.element.scrollTop = this.readerScroll.top
      this.readerScroll = undefined
      return
    }
    const areaTag = element.closest<HTMLElement>('[data-lookup-area-tag]')?.dataset.lookupAreaTag
    if (areaTag !== undefined) { this.changeAreaTag(areaTag); return }
    const resultTag = element.closest<HTMLElement>('[data-lookup-result-tag]')?.dataset.lookupResultTag
    if (resultTag !== undefined) { this.resultTag = resultTag; this.render(); this.host.changed(); return }
    const entry = element.closest<HTMLElement>('[data-lookup-entry]')?.dataset.lookupEntry
    if (entry) {
      if (entry === this.areaSelected) {
        this.areaSelected = undefined
        this.selectTarget()
      } else this.selectArea(entry)
      return
    }
    if (element.closest('[data-lookup-area-refresh]')) { this.loadArea(); return }
    const pick = element.closest<HTMLInputElement>('[data-lookup-area-pick]')
    if (pick) { this.syncAreaPick(pick.checked); return }
    if (element.closest('[data-lookup-content]')) {
      this.showContentFilters = !this.showContentFilters
      this.render()
      this.element.querySelector<HTMLElement>('[data-lookup-content]')?.focus()
      return
    }
    if (element.closest('[data-lookup-area-clear]')) {
      this.host.savePrefs({ lookupPicks: this.host.prefs().lookupPicks.filter((item) => item.scopeKey !== this.selectionKey()) })
      this.render()
      this.host.changed()
      return
    }
    if (element.closest('[data-lookup-manual]')) { this.manual = !this.manual; this.render(); this.element.querySelector<HTMLInputElement>('[data-lookup-manual-input]')?.focus(); return }
    if (element.closest('[data-lookup-manual-ok]')) { void this.manualLink(); return }
    if (element.closest('[data-lookup-time-apply]')) { this.applyTime(); return }
    if (element.closest('[data-lookup-manage]')) { this.openManager(); return }
    if (element.closest('[data-lookup-link-retry]')) { const target = this.target(); if (target) void this.link(target); return }
    if (element.closest('[data-lookup-retry]')) { this.runs.delete(this.currentRun().key); this.ensure(); return }
    if (element.closest('[data-lookup-view]')) { this.runView = this.host.context().view; this.render(); this.ensure(); return }
    const variable = element.closest<HTMLElement>('[data-lookup-var]')?.dataset.lookupVar
    if (variable) {
      const source = this.preset().vars?.[variable]
      if (source === 'time.from' || source === 'time.to' || variable === '?from' || variable === '?to') {
        this.timeEditing = true
        this.render()
        this.element.querySelector<HTMLInputElement>('[data-lookup-from]')?.focus()
      } else { this.manual = true; this.render(); this.element.querySelector<HTMLInputElement>('[data-lookup-manual-input]')?.focus() }
      return
    }
    const { run } = this.currentRun()
    if (run?.state !== 'done') return
    const result = run.result
    const rowControl = element.closest<HTMLElement>('[data-lookup-row-open], [data-lookup-reader-mode], [data-lookup-row-pick], [data-lookup-row-text]')
    if (rowControl) {
      const row = result.rows[Number(rowControl.dataset.lookupRowOpen ?? rowControl.dataset.lookupReaderMode ?? rowControl.dataset.lookupRowPick ?? rowControl.dataset.lookupRowText)]
      if (!row) return
      if (rowControl.hasAttribute('data-lookup-row-open') || rowControl.hasAttribute('data-lookup-reader-mode')) {
        event.preventDefault()
        if (rowControl.hasAttribute('data-lookup-row-open')) {
          let scroller = this.element.parentElement
          while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement
          if (scroller) this.readerScroll = { element: scroller, top: scroller.scrollTop }
        }
        const reading = this.openRowArticle(result, row, rowControl.hasAttribute('data-full'))
        if (this.readerScroll) this.readerScroll.element.scrollTop = 0
        this.element.querySelector<HTMLElement>('[data-lookup-reader-back]')?.focus({ preventScroll: true })
        await reading
        return
      }
      if (rowControl instanceof HTMLInputElement) {
        const word = rowControl.hasAttribute('data-lookup-row-text')
        const key = lookupRowIdentity(result, row)
        const reading = this.articles.get(key)
        const paragraph = Number(rowControl.dataset.lookupParagraph ?? 0)
        const text = word && reading?.state === 'done' ? articleParagraphs(reading.text ?? '')[paragraph] : lookupRowLabel(row)
        const base = lookupPick(this.preset(), result)
        const content = cleanLookupText(text ?? '')
        this.saveLookupPick({ ...base, fromArea: this.areaMode, key: base.key + '|row:' + key + (word ? '|text:' + Number(reading?.state === 'done' && !!reading.full) + ':' + paragraph : ''), lines: content ? [content] : [] }, rowControl.checked)
      }
      return
    }
    if (element.closest('[data-lookup-pick]')) {
      const box = element.closest('[data-lookup-pick]') as HTMLInputElement
      this.saveLookupPick({ ...this.cardPick(this.preset(), result), fromArea: this.areaMode }, box.checked)
      return
    }
    if (element.closest('[data-lookup-target-fly]')) {
      const at = result.entity?.coord ?? [result.target.lng, result.target.lat]
      this.host.flyTo(at[0], at[1])
      return
    }
    if (element.closest('[data-lookup-wiki]') && result.entity?.wiki) { this.host.openWiki(result.entity.wiki.lang, result.entity.wiki.title); return }
    const fly = element.closest<HTMLElement>('[data-lookup-fly]')?.dataset.lookupFly
    if (fly !== undefined) {
      const at = parseWktPoint(fly)
      if (at) this.host.flyTo(at[0], at[1])
      return
    }
  }

  private openManager(): void {
    presetManager(this.host.dialogHost(), {
      presets: () => this.presets,
      edited: (preset) => isEditedBuiltin(preset, this.stored),
      selected: () => this.preset().id,
      edit: (preset) => presetEditor(this.host.dialogHost(), preset, {
        tryRun: async (draft) => {
          const target = this.target()
          const link = target ? this.links.get(target.key) : undefined
          const entityId = link?.state === 'done' ? link.result?.id : undefined
          const result = await runPreset(draft, target, entityId, { ...this.context(), view: this.host.context().view }, wikidata)
          return result.links ? `${result.links.length} 个网址` : `${result.rows.length} 条结果${result.summary ? '，有摘要' : ''}`
        },
      }),
      save: async (preset) => { await saveStoredPreset(preset); await this.reload() },
      remove: async (preset) => { await deleteStoredPreset(preset.id); if (this.host.prefs().lookupPreset === preset.id) this.host.savePrefs({ lookupPreset: DEFAULT_PRESET_ID }); await this.reload() },
      select: (preset) => this.choosePreset(preset.id),
      toast: (text) => this.host.toast(text),
    })
  }

  private async reload(): Promise<void> {
    this.runs.clear()
    await this.loadPresets()
    this.ensure()
  }
}
