/** Nearby datasets and single-entry lookup share preset, time, and result controls. */
import { esc } from './overlay-dialogs'
import { formatDistance } from './geo'
import { areaEntryLine, areaEntryTime, areaTags, lookupResultTags, matchAreaEntry, resultTags } from './retrieval-area'
import type { OverlayFieldMap, OverlayPrefs, OverlayTimeSpan, OverlayWikidataQuerySource } from './overlay-types'
import { deleteStoredPreset, listStoredPresets, saveStoredPreset } from './overlay-store'
import { presetEditor, presetManager } from './retrieval-dialogs'
import { DEFAULT_PRESET_ID, LOOKUP_BLOCKS, isEditedBuiltin, mergePresets } from './retrieval-presets'
import {
  cellText,
  lookupPick,
  lookupTime,
  pointColumn,
  presetUsesTime,
  rowProps,
  rowTitle,
  runPreset,
  sentenceParts,
  yearText,
  type LookupContext,
  type LookupTimeChoice,
} from './retrieval-run'
import type { LookupArea, LookupAreaEntry, LookupPreset, LookupResult, LookupTarget } from './retrieval-types'
import { RateLimitError, queryPause, wikidata, wikidataIdOf, reconcile, type AreaResult, type LinkResult } from './retrieval-wikidata'
import { parseRangeInputs, rangeInputs } from './overlay-dialogs'
import { parseWktPoint } from './overlay-detect'

export type LookupLayerDraft = {
  name: string
  source: OverlayWikidataQuerySource
  columns: string[]
  fields: OverlayFieldMap
  rows: Array<Record<string, string>>
}

export type LookupHost = {
  langs(): string[]
  /** View, position, radius and the overlay time-bar window (when a timed overlay is shown). */
  context(): Omit<LookupContext, 'langs' | 'time' | 'onWait'>
  prefs(): OverlayPrefs
  savePrefs(patch: Partial<OverlayPrefs>): void
  /** Something sent to the AI changed. */
  changed(): void
  toast(text: string): void
  flyTo(lng: number, lat: number): void
  openWiki(lang: string, title: string): void
  addLayer(draft: LookupLayerDraft): Promise<void>
  addAreaLayer(name: string, entries: LookupAreaEntry[], labels: ReadonlyMap<string, string>): Promise<void>
  showArea(entries: readonly LookupAreaEntry[], selected?: string): void
  dialogHost(): HTMLElement
}

type Link = { state: 'linking' } | { state: 'done'; result?: LinkResult } | { state: 'error'; message: string }
type Run = { state: 'running'; wait?: number } | { state: 'done'; result: LookupResult } | { state: 'error'; message: string; limited?: boolean }

const viewKey = (view?: [number, number, number, number]) => (view ? view.map((value) => value.toFixed(3)).join(',') : '')

export class LookupPanel {
  readonly element: HTMLElement
  private targets: LookupTarget[] = []
  private selected = 0
  private click: { lat: number; lng: number } | undefined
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
  private areaKey = ''
  private areaTimer: number | undefined
  private areaGeneration = 0
  private areaResult?: AreaResult
  private areaError?: string
  private areaLabels = new Map<string, string>()
  private areaSelected?: string
  private areaTag = ''
  private resultTag = ''
  private timeNotice = ''
  private detailKey?: string
  private candidates = new Map<string, LookupAreaEntry[]>()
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
    return this.targets[this.selected]
  }

  /** A map click: the new "这里有" list (local, no network). */
  setTargets(targets: LookupTarget[], click: { lat: number; lng: number }): void {
    this.targets = targets
    this.click = click
    this.selected = 0
    this.resultTag = ''
    this.runView = undefined
    this.manual = false
    this.render()
    this.ensure()
  }

  showArea(): void {
    if (!this.areaMode) {
      this.areaMode = true
      this.detailKey = undefined
      const entry = this.areaResult?.entries.find((item) => item.id === this.areaSelected)
      this.setTargets(entry ? [this.areaTarget(entry)] : [], entry ?? this.host.context().position ?? { lat: 0, lng: 0 })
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
      this.host.showArea([])
      section.append(this.element)
      this.setTargets([item], item)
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
      this.geometryChanged()
      this.render()
      this.ensure()
    } else {
      this.host.showArea([])
      this.areaGeneration++
      if (this.areaTimer !== undefined) window.clearTimeout(this.areaTimer)
      this.areaTimer = undefined
      if (!this.areaResult) this.areaKey = ''
    }
  }

  geometryChanged(): void {
    if (!this.active || !this.areaMode) return
    if (this.areaTimer !== undefined) window.clearTimeout(this.areaTimer)
    this.areaTimer = window.setTimeout(() => {
      this.areaTimer = undefined
      void this.loadArea()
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

  private async loadArea(force = false): Promise<void> {
    if (!this.active || !this.areaMode) return
    const area = this.geography()
    const langs = this.host.langs()
    const key = area ? JSON.stringify([area, langs]) : ''
    if (!force && key === this.areaKey) return
    this.areaKey = key
    const generation = ++this.areaGeneration
    this.areaResult = undefined
    this.areaError = undefined
    this.areaLabels = new Map()
    this.render()
    if (!area) return
    try {
      const result = await wikidata.area(area, langs, force)
      if (generation !== this.areaGeneration) return
      this.areaResult = result
      this.refreshAreaLabels()
    } catch (error) {
      if (generation !== this.areaGeneration) return
      this.areaError = error instanceof Error ? error.message : String(error)
    }
    this.render()
  }

  private refreshAreaLabels(): void {
    const result = this.areaResult
    if (!result) return
    const tag = this.preset().listTags ?? { by: 'value', property: 'P31' }
    const ids = result.entries.flatMap((entry) => [...entry.claims.P31 ?? [],
      ...(tag.by === 'value' ? entry.claims[tag.property] ?? [] : [])]).filter((id) => /^Q[1-9]\d*$/.test(id))
    void wikidata.labels(ids, this.host.langs()).then((labels) => {
      if (result !== this.areaResult) return
      for (const [id, label] of labels) this.areaLabels.set(id, label)
      this.render()
    }).catch(() => undefined)
  }

  showMarkers(): void {
    if (this.active && this.areaMode) this.host.showArea(this.visibleEntries(), this.areaSelected)
  }

  private areaTarget(entry: LookupAreaEntry): LookupTarget {
    return { key: `area:${entry.id}`, source: 'base', layer: '附近数据', label: entry.label,
      lat: entry.lat, lng: entry.lng, props: entry.claims, wikidata: entry.id }
  }

  selectArea(id: string, scroll = false): void {
    const entry = this.visibleEntries().find((item) => item.id === id)
    if (!entry || !this.active || !this.areaMode) return
    this.areaSelected = entry.id
    this.setTargets([this.areaTarget(entry)], entry)
    if (scroll) this.element.querySelector('[data-lookup-entry][aria-expanded=true]')?.scrollIntoView({ block: 'nearest' })
  }

  private matchingEntries(): LookupAreaEntry[] {
    const preset = this.preset()
    const time = lookupTime(preset, this.context())
    return (this.areaResult?.entries ?? []).filter((entry) => matchAreaEntry(entry, preset, time))
  }

  private visibleEntries(): LookupAreaEntry[] {
    const grouping = this.preset().listTags
    return this.matchingEntries().filter((entry) => !this.areaTag || areaTags(entry, grouping).includes(this.areaTag))
  }

  private label(value: string): string {
    return this.areaLabels.get(value) ?? value
  }

  private areaHtml(): string {
    const matching = this.matchingEntries()
    const entries = this.visibleEntries()
    const grouping = this.preset().listTags
    const groups = new Map<string, number>()
    for (const entry of matching) for (const tag of areaTags(entry, grouping)) groups.set(tag, (groups.get(tag) ?? 0) + 1)
    const keys = [...groups.entries()].sort((a, b) => b[1] - a[1] || this.label(a[0]).localeCompare(this.label(b[0]), 'zh'))
    const tag = (key: string, name: string, count: number) =>
      `<button type="button" class="tm-mini-btn" aria-pressed="${key === this.areaTag}" data-lookup-area-tag="${esc(key)}">${esc(name)} ${count}</button>`
    const at = this.host.context()
    const status = this.areaError || (!this.geography() ? '先放置“我”，或选择当前视野。' : !this.areaResult
      ? '正在检索范围内的 Wikidata 条目…' : entries.length ? `显示 ${entries.length} / ${matching.length} 条` : '这个范围和预设下没有匹配的数据。')
    return `<section class="tm-lookup-here">
      <div class="tm-ov-row"><label>范围 <select data-lookup-scope>
        <option value="circle"${this.scope === 'circle' ? ' selected' : ''}>我周围 ${esc(formatDistance(at.radiusM))}</option>
        <option value="view"${this.scope === 'view' ? ' selected' : ''}>当前视野</option>
      </select></label><button type="button" class="tm-mini-btn" data-lookup-area-refresh>刷新</button>
      <button type="button" class="tm-mini-btn" data-lookup-manual>${this.manual ? '收起' : '手动指定'}</button></div>
      <p class="${this.areaError ? 'tm-ov-warn' : 'tm-ov-muted'}" role="status">${esc(status)}${this.areaResult?.truncated ? ' · 服务只返回前 500 条，放大地图或缩小范围可看更多。' : ''}</p>
      ${keys.length ? `<div class="tm-lookup-tags">${tag('', '全部', matching.length)}
        ${keys.slice(0, 8).map(([key, count]) => tag(key, this.label(key), count)).join('')}
        ${keys.length > 8 ? `<label>更多 <select data-lookup-extra-tag><option value="">选择标签</option>${keys.slice(8).map(([key, count]) =>
          `<option value="${esc(key)}"${key === this.areaTag ? ' selected' : ''}>${esc(this.label(key))} ${count}</option>`).join('')}</select></label>` : ''}</div>` : ''}
      ${entries.length ? `<div class="tm-lookup-actions"><label><input type="checkbox" data-lookup-area-pick${this.host.prefs().lookupPicks.some((item) => item.key === 'area:selection') ? ' checked' : ''}> 全部给 AI</label>
        <button type="button" class="tm-mini-btn" data-lookup-area-layer>变成叠加层</button></div>` : ''}
      </section>`
  }

  private areaListHtml(card: string): string {
    return this.visibleEntries().map((entry) => {
      const active = entry.id === this.areaSelected
      const type = (entry.claims.P31 ?? []).map((value) => this.label(value))
      const time = areaEntryTime(entry)
      return `<div class="tm-lookup-area-entry"><button type="button" class="tm-lookup-area-row" data-lookup-entry="${entry.id}" aria-expanded="${active}">
        <strong>◆ ${esc(entry.label)}</strong><span>${esc([type.join('、') || entry.description, time && Number.isFinite(time.start) ? `起于 ${Math.floor(time.start)}` : '', formatDistance(entry.dist)].filter(Boolean).join(' · '))} · 资料 ${Object.keys(entry.claims).length} 项</span></button>
        ${active ? card : ''}</div>`
    }).join('')
  }

  private syncAreaPick(checked: boolean): void {
    const key = 'area:selection'
    const existing = this.host.prefs().lookupPicks
    const others = existing.filter((item) => item.key !== key)
    const lines = this.visibleEntries().map((entry) => areaEntryLine(entry, (entry.claims.P31 ?? []).map((value) => this.label(value))))
    const preset = this.preset()
    const title = this.scope === 'circle' ? `我周围 ${formatDistance(this.host.context().radiusM)}` : '当前视野'
    const next = checked && lines.length ? [...others, { key, preset: preset.name, target: title + (this.areaTag ? ` · ${this.label(this.areaTag)}` : ''),
      time: yearText(lookupTime(preset, this.context())), lines }] : others
    if (JSON.stringify(existing) === JSON.stringify(next)) return
    this.host.savePrefs({ lookupPicks: next })
    this.host.changed()
  }

  private checkTimeLayer(): void {
    const time = this.time
    if (time.mode === 'layer' && !this.host.context().timeLayers?.some((layer) => layer.id === time.id)) {
      this.time = { mode: 'none' }
      this.timeNotice = '所选叠加层已隐藏或移除，已改为不限。'
    }
  }

  timeChanged(): void {
    if (!this.active) return
    this.checkTimeLayer()
    if (this.timeTimer !== undefined) window.clearTimeout(this.timeTimer)
    this.timeTimer = window.setTimeout(() => { this.render(); this.ensure() }, 450)
  }

  destroy(): void {
    this.setActive(false)
    if (this.timeTimer !== undefined) window.clearTimeout(this.timeTimer)
  }

  private context(): LookupContext {
    const context = this.host.context()
    const time = this.time.mode === 'preset' && !context.timeline ? { mode: 'none' as const } : this.time
    return { ...context, view: this.usesView() ? this.runView ?? context.view : context.view, langs: this.host.langs(), time }
  }

  private usesView(preset = this.preset()): boolean {
    return Object.values(preset.vars ?? {}).some((source) => source.startsWith('view.'))
  }

  private runKey(preset: LookupPreset, target: LookupTarget | undefined, entityId: string | undefined): string {
    const time = presetUsesTime(preset) ? yearText(lookupTime(preset, this.context())) : ''
    const view = this.usesView(preset) ? viewKey(this.context().view) : ''
    return [preset.id, entityId ?? target?.key ?? 'area', time, view, this.host.langs().join(',')].join('|')
  }

  /** Start whatever the visible state needs: linking, then the preset run. */
  private ensure(): void {
    if (!this.active) return
    const preset = this.preset()
    if (this.areaMode && this.areaSelected && !this.visibleEntries().some((entry) => entry.id === this.areaSelected)) return
    const target = this.target()
    if (!target && (this.areaMode || preset.appliesTo !== 'area')) return
    if (this.usesView(preset) && !this.runView) this.runView = this.host.context().view
    let entityId: string | undefined
    if (target && preset.appliesTo !== 'area') {
      const link = this.links.get(target.key)
      if (!link) { void this.link(target); return }
      if (link.state !== 'done') return
      entityId = link.result?.id
      if (!entityId && preset.appliesTo === 'entity') return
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
      if (!result && this.detailKey && this.active && !this.areaMode) {
        const position = this.host.context().position
        if (position) void wikidata.area({ kind: 'circle', ...position, radiusM: this.host.context().radiusM }, this.host.langs())
          .then(({ entries }) => {
            this.candidates.set(target.key, entries)
            if (this.active && this.target()?.key === target.key) this.render()
          }).catch(() => undefined)
      }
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
      const result = await runPreset(preset, target, entityId, context, wikidata)
      this.runs.set(key, { state: 'done', result })
    } catch (error) {
      this.runs.set(key, { state: 'error', message: error instanceof Error ? error.message : String(error), limited: error instanceof RateLimitError })
    }
    this.render()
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
    const kept = active instanceof HTMLInputElement && this.element.contains(active)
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
    const visible = this.active && this.areaMode ? this.visibleEntries() : []
    if (this.active && this.areaMode) {
      this.host.showArea(visible, this.areaSelected)
      if (this.areaResult && this.host.prefs().lookupPicks.some((pick) => pick.key === 'area:selection')) this.syncAreaPick(true)
    }
    const card = (item = target) => `<div class="tm-lookup-entry-card">
      ${item ? `<div class="tm-lookup-link">${this.linkText(linkFor(item))}
        <button type="button" class="tm-mini-btn" data-lookup-manual>手动指定</button></div>` : ''}
      <p class="tm-lookup-sentence">${this.sentenceHtml(preset, item, entityId)}</p>
      ${this.usesView(preset) ? '<button type="button" class="tm-mini-btn" data-lookup-view>按当前视野重查</button>' : ''}
      <section class="tm-lookup-result" aria-live="polite">${this.resultHtml(preset, item, linkFor(item), run)}</section></div>`
    const linkFor = (item: LookupTarget | undefined) => item ? this.links.get(item.key) : undefined
    const selectedLink = linkFor(target)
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
        `${card()}${target && selectedLink?.state === 'done' && !selectedLink.result ? this.suggestions(target) : ''}`}`
  }

  private suggestions(target: LookupTarget): string {
    const suggestions = (this.candidates.get(target.key) ?? this.areaResult?.entries ?? []).slice(0, 5)
    if (!suggestions.length) return ''
    return `<div class="tm-lookup-tags"><span>当前范围里的候选</span>${suggestions.map((entry) =>
      `<button type="button" class="tm-mini-btn" data-lookup-candidate="${entry.id}" title="${esc(target.label)}">${esc(entry.label)}</button>`).join('')}</div>`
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
    if (preset.time.follow === 'fixed') {
      const fixed = preset.time.fixed
      return fixed || presetUsesTime(preset) ? `<p class="tm-ov-muted">预设固定时间 · ${esc(yearText(fixed ?? null))}</p>` : ''
    }
    const { timeline, timeLayers } = this.host.context()
    const editing = this.time.mode === 'custom' || this.timeEditing
    const selected = editing ? 'custom' : this.time.mode === 'layer' ? `layer:${this.time.id}` :
      this.time.mode === 'preset' && !timeline ? 'none' : this.time.mode
    const option = (value: string, label: string) => `<option value="${esc(value)}"${selected === value ? ' selected' : ''}>${esc(label)}</option>`
    const shown = this.time.mode === 'custom' ? this.time.span : lookupTime(preset, this.context())
    const fields = shown ? rangeInputs(shown) : ['', '']
    return `<div class="tm-ov-row tm-lookup-time"><label>时间 <select data-lookup-time>
      ${timeline ? option('preset', `时间轴当前格 · ${yearText(timeline)}`) : ''}
      ${(timeLayers ?? []).map((layer) => option(`layer:${layer.id}`, `${layer.name} · ${yearText(layer.span)}`)).join('')}
      ${option('none', '不限')}${option('custom', '自己填…')}</select></label>${this.timeNotice ? `<span role="status">${esc(this.timeNotice)}</span>` : ''}</div>
      ${editing ? `<div class="tm-ov-row tm-lookup-time"><input data-lookup-from value="${esc(fields[0])}" aria-label="起始时间" placeholder="起，如 618"> – <input data-lookup-to value="${esc(fields[1])}" aria-label="结束时间" placeholder="止，如 907">
        <button type="button" class="tm-mini-btn" data-lookup-time-apply>查询</button></div>` : ''}`
  }

  private resultHtml(preset: LookupPreset, target: LookupTarget | undefined, link: Link | undefined, run: Run | undefined): string {
    if (!target && preset.appliesTo !== 'area') return ''
    if (!this.active) return '<p class="tm-ov-muted">打开这个标签时才联网查询。</p>'
    if (preset.appliesTo === 'entity' && link?.state === 'done' && !link.result) {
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
    const picked = this.host.prefs().lookupPicks.some((pick) => pick.key === lookupPick(preset, result).key)
    const tags = lookupResultTags(result, preset)
    const filtered = this.resultTag && tags.includes(this.resultTag)
      ? { ...result, rows: result.rows.filter((row) => resultTags(row, preset).includes(this.resultTag)) } : result
    const blocks = preset.blocks.map((block) => this.blockHtml(block, filtered)).join('')
    const point = pointColumn(result)
    const entity = result.entity
    return `
      <div class="tm-lookup-card">
        <header class="tm-lookup-card-head"><strong>${esc(entity?.label ?? result.target.label)}</strong>
          ${entity ? `<span class="tm-ov-muted">${esc(entity.id)}${entity.description ? ` · ${esc(entity.description)}` : ''}</span>` : ''}
          ${presetUsesTime(preset) ? `<span class="tm-ov-muted">时间：${esc(yearText(result.time))}</span>` : ''}</header>
        ${tags.length ? `<div class="tm-lookup-tags">${['', ...tags].map((tag) =>
          `<button type="button" class="tm-mini-btn" data-lookup-result-tag="${esc(tag)}" aria-pressed="${this.resultTag === tag}">${esc(tag || '全部')}</button>`).join('')}</div>` : ''}
        ${blocks}
        ${result.links ? `<ul class="tm-lookup-links">${result.links.map((item) =>
          `<li><a href="${esc(item.url)}" target="_blank" rel="noreferrer">${esc(item.label)}</a></li>`).join('') || '<li class="tm-ov-muted">没有能打开的网址（缺名字或编号）</li>'}</ul>` : ''}
        ${!result.rows.length && !result.links && !result.summary ? '<p class="tm-ov-muted">没有查到结果。</p>' : ''}
        <footer class="tm-lookup-actions">
          ${preset.kind !== 'links' ? `<label class="tm-ov-pick"><input type="checkbox" data-lookup-pick${picked ? ' checked' : ''}> 给 AI</label>` : ''}
          ${point && result.query ? '<button type="button" class="tm-mini-btn" data-lookup-layer>变成叠加层</button>' : ''}
          ${result.entity?.coord || !result.target.approximate ? '<button type="button" class="tm-mini-btn" data-lookup-target-fly>在地图上看</button>' : ''}
          ${entity ? `<a class="tm-mini-btn" href="${esc(wikidata.entityUrl(entity.id))}" target="_blank" rel="noreferrer">打开 Wikidata</a>` : ''}
          ${entity?.wiki ? '<button type="button" class="tm-mini-btn" data-lookup-wiki>维基百科</button>' : ''}
          ${result.query ? `<a class="tm-mini-btn" href="${esc(wikidata.queryUrl(result.query))}" target="_blank" rel="noreferrer">查看查询</a>` : ''}
        </footer>
      </div>`
  }

  private blockHtml(block: LookupPreset['blocks'][number], result: LookupResult): string {
    const title = LOOKUP_BLOCKS.find((item) => item.id === block)?.label ?? block
    if (block === 'summary') {
      return result.summary ? `<div class="tm-lookup-block"><div class="tm-lookup-title">${title}</div><p class="tm-lookup-summary">${esc(result.summary.slice(0, 600))}${result.summary.length > 600 ? '…' : ''}</p></div>` : ''
    }
    if (!result.rows.length) return ''
    if (block === 'facts') {
      const groups = new Map<string, string[]>()
      for (const row of result.rows) {
        const props = rowProps(row)
        const name = props.propLabel || props.kind || props.prop || '属性'
        // Rows that are a date themselves (建立 / 废止) show the date as their value.
        const main = props.valueLabel || props.value
        const value = main ? [main, props.when ? `（${props.when}）` : ''].join('') : props.when ?? ''
        if (!value) continue
        groups.set(name, [...(groups.get(name) ?? []), value])
      }
      return `<div class="tm-lookup-block"><div class="tm-lookup-title">${title}</div><table class="tm-ov-fields">${[...groups].map(([name, values]) =>
        `<tr><th>${esc(name)}</th><td>${values.map(esc).join('<br>')}</td></tr>`).join('')}</table></div>`
    }
    if (block === 'list') {
      const point = pointColumn(result)
      return `<div class="tm-lookup-block"><div class="tm-lookup-title">${title} · ${result.rows.length} 条</div><ol class="tm-lookup-list">${result.rows.slice(0, 200).map((row, index) => {
        const props = rowProps(row)
        const extra = [props.when, ...Object.entries(props).filter(([key]) => key.endsWith('Description')).map(([, value]) => value)].filter(Boolean).join(' · ')
        const at = point ? parseWktPoint(row[point]) : null
        return `<li><span>${esc(rowTitle(row, result.columns))}</span>${extra ? `<span class="tm-ov-muted"> ${esc(extra)}</span>` : ''}${at ? ` <button type="button" class="tm-mini-btn" data-lookup-fly="${esc(row[point!] ?? String(index))}">定位</button>` : ''}</li>`
      }).join('')}</ol></div>`
    }
    const counts = new Map<string, number>()
    for (const row of result.rows) {
      const key = cellText(row.kind ?? row.typeLabel ?? row.propLabel ?? '') || '结果'
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return `<div class="tm-lookup-block"><div class="tm-lookup-title">${title}</div><p>${[...counts].map(([key, count]) => `${esc(key)} ${count}`).join(' · ')}（共 ${result.rows.length} 条）</p></div>`
  }

  // ── events ─────────────────────────────────────────────────────────────────

  private onChange(event: Event): void {
    const target = event.target as HTMLInputElement | HTMLSelectElement
    if (target.matches('[data-lookup-scope]')) {
      this.scope = target.value === 'view' ? 'view' : 'circle'
      this.areaSelected = undefined
      this.areaTag = ''
      this.setTargets([], this.host.context().position ?? { lat: 0, lng: 0 })
      void this.loadArea()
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
      this.time = choice.startsWith('layer:') ? { mode: 'layer', id: choice.slice(6) } : { mode: choice === 'preset' ? 'preset' : 'none' }
      this.render()
      this.ensure()
    }
  }

  private choosePreset(id: string): void {
    this.host.savePrefs({ lookupPreset: id })
    this.areaTag = ''
    this.resultTag = ''
    this.runView = undefined
    this.refreshAreaLabels()
    this.render()
    this.ensure()
  }

  private changeAreaTag(tag: string): void {
    this.areaTag = tag
    if (!this.visibleEntries().some((entry) => entry.id === this.areaSelected)) {
      this.areaSelected = undefined
      this.setTargets([], this.host.context().position ?? { lat: 0, lng: 0 })
    }
    this.render()
  }

  private applyTime(): void {
    const from = this.element.querySelector<HTMLInputElement>('[data-lookup-from]')?.value ?? ''
    const to = this.element.querySelector<HTMLInputElement>('[data-lookup-to]')?.value ?? ''
    const span: OverlayTimeSpan | undefined = parseRangeInputs(from || to, to || from)
    if (!span) { this.host.toast('时间写法看不懂，例如 618 和 907，或 1900-01 和 1950-12'); return }
    this.time = { mode: 'custom', span }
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
    const id = wikidataIdOf(text)
    // "手动指定" names another thing: it becomes its own entry at the top of "这里有".
    const at = this.target() ?? this.click ?? this.host.context().position ?? { lat: 0, lng: 0 }
    const target: LookupTarget = { key: `manual:${text}`, source: 'base', layer: '手动指定', label: text, lat: at.lat, lng: at.lng, props: {}, approximate: true }
    this.areaSelected = undefined
    this.resultTag = ''
    this.targets = [target]
    this.runView = undefined
    this.selected = 0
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
    const areaTag = element.closest<HTMLElement>('[data-lookup-area-tag]')?.dataset.lookupAreaTag
    if (areaTag !== undefined) { this.changeAreaTag(areaTag); return }
    const resultTag = element.closest<HTMLElement>('[data-lookup-result-tag]')?.dataset.lookupResultTag
    if (resultTag !== undefined) { this.resultTag = resultTag; this.render(); return }
    const entry = element.closest<HTMLElement>('[data-lookup-entry]')?.dataset.lookupEntry
    if (entry) {
      if (entry === this.areaSelected) {
        this.areaSelected = undefined
        this.setTargets([], this.host.context().position ?? { lat: 0, lng: 0 })
      } else this.selectArea(entry)
      return
    }
    const candidate = element.closest<HTMLElement>('[data-lookup-candidate]')?.dataset.lookupCandidate
    if (candidate) {
      const entries = this.candidates.get(this.target()?.key ?? '') ?? this.areaResult?.entries
      const entry = entries?.find((item) => item.id === candidate)
      if (entry) this.setTargets([this.areaTarget(entry)], entry)
      return
    }
    if (element.closest('[data-lookup-area-refresh]')) { await this.loadArea(true); return }
    const pick = element.closest<HTMLInputElement>('[data-lookup-area-pick]')
    if (pick) { this.syncAreaPick(pick.checked); return }
    if (element.closest('[data-lookup-area-layer]')) {
      const entries = this.visibleEntries()
      if (entries.length) {
        try { await this.host.addAreaLayer(`${this.preset().name} · ${this.areaTag ? this.label(this.areaTag) : '附近数据'}`, entries, this.areaLabels) }
        catch (error) { this.host.toast(`叠加层保存失败：${String(error)}`) }
      }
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
    if (element.closest('[data-lookup-pick]')) {
      const box = element.closest('[data-lookup-pick]') as HTMLInputElement
      const pick = lookupPick(this.preset(), result)
      const others = this.host.prefs().lookupPicks.filter((item) => item.key !== pick.key)
      this.host.savePrefs({ lookupPicks: box.checked ? [...others, pick] : others })
      this.host.changed()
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
    if (element.closest('[data-lookup-layer]')) {
      try { await this.makeLayer(result) } catch (error) { this.host.toast(`叠加层保存失败：${String(error)}`) }
    }
  }

  /** Keep a result as an online layer: the query with the entry bound; view and time stay variables. */
  private async makeLayer(result: LookupResult): Promise<void> {
    const preset = this.preset()
    const point = pointColumn(result)
    if (!point || !preset.query) return
    const values = Object.entries(preset.vars ?? {})
    const dynamic = Object.fromEntries(values.filter(([, source]) => source.startsWith('view.') || source.startsWith('time.'))) as OverlayWikidataQuerySource['vars']
    // The kept query is the one that ran: the entry stays bound, while each tile request
    // rebinds the view / time BIND lines (they are still in the text).
    const source: OverlayWikidataQuerySource = { kind: 'wikidata-query', query: result.query!, vars: dynamic, point, preset: preset.name }
    const label = result.columns.find((column) => column.endsWith('Label'))
    const key = result.columns.find((column) => column !== point && result.rows.some((row) => /^Q\d+$/.test(row[column] ?? '')))
    const columns = [...new Set([...result.columns, 'when'])].filter((column) => result.rows.some((row) => row[column] !== undefined))
    const fields: OverlayFieldMap = {
      ...(label ? { name: label } : {}),
      ...(columns.includes('start') ? { time: 'start' } : {}),
      ...(columns.includes('end') ? { timeEnd: 'end' } : {}),
      ...(key ? { id: key, wikidata: key } : {}),
    }
    const name = `${preset.name} · ${result.entity?.label ?? result.target.label}`
    await this.host.addLayer({ name, source, columns, fields, rows: result.rows })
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
