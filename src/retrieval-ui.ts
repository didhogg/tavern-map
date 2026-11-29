/**
 * The 【检索】 tab: "这里有" (everything under the last click), the preset list (one preset at
 * a time), the preset sentence with its values, the time switch, and the result card.
 * Network lookups run only while the tab is open. All querying lives in retrieval-run /
 * retrieval-wikidata; this file only keeps view state and draws.
 */
import { esc } from './overlay-dialogs'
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
import type { LookupPreset, LookupResult, LookupTarget } from './retrieval-types'
import { RateLimitError, queryPause, wikidata, wikidataIdOf, reconcile, type LinkResult } from './retrieval-wikidata'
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
    this.manual = false
    this.render()
    this.ensure()
  }

  setActive(active: boolean): void {
    this.active = active
    if (active) { this.render(); this.ensure() }
  }

  /** The overlay time bar moved: re-run presets that follow it, after the bar rests. */
  timeChanged(): void {
    if (!this.active || this.time.mode !== 'preset') return
    const preset = this.preset()
    if (preset.time.follow !== 'timeline' || !presetUsesTime(preset)) return
    if (this.timeTimer !== undefined) window.clearTimeout(this.timeTimer)
    this.timeTimer = window.setTimeout(() => { this.render(); this.ensure() }, 900)
  }

  destroy(): void {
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
    const time = presetUsesTime(preset) ? yearText(lookupTime(preset, this.context())) : ''
    const view = this.usesView(preset) ? viewKey(this.context().view) : ''
    return [preset.id, entityId ?? target?.key ?? 'area', time, view].join('|')
  }

  /** Start whatever the visible state needs: linking, then the preset run. */
  private ensure(): void {
    if (!this.active) return
    const preset = this.preset()
    const target = this.target()
    if (!target && preset.appliesTo !== 'area') return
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
    const preset = this.preset()
    const target = this.target()
    const { run, entityId } = this.currentRun()
    const link = target ? this.links.get(target.key) : undefined
    this.element.innerHTML = `
      <section class="tm-lookup-here">
        <div class="tm-lookup-title">这里有</div>
        ${this.targets.length ? this.targets.map((item, index) => `
          <label class="tm-lookup-target"><input type="radio" name="tm-lookup-target" value="${index}"${index === this.selected ? ' checked' : ''}>
            <span class="tm-lookup-layer">${esc(item.layer)}</span><span class="tm-lookup-name">${esc(item.label)}</span></label>`).join('')
          : '<p class="tm-ov-muted">在地图上点任何东西：现实地点、叠加层里的记录、底图上的地名；也可以点“手动指定”直接输入名字。</p>'}
        <div class="tm-lookup-link">${target ? this.linkText(link) : '<span></span>'}
          <button type="button" class="tm-mini-btn" data-lookup-manual title="输入名字或 Q 编号，查一个没在地图上点到的东西">${this.manual ? '收起' : '手动指定'}</button></div>
        ${this.manual ? `<div class="tm-ov-row"><input data-lookup-manual-input placeholder="名字或 Q 编号，回车确认" value="">
          <button type="button" data-lookup-manual-ok>确认</button></div>` : ''}
      </section>
      <section class="tm-lookup-preset">
        <div class="tm-ov-row"><label>预设 <select data-lookup-preset>${this.presets.map((item) =>
          `<option value="${esc(item.id)}"${item.id === preset.id ? ' selected' : ''}>${esc(item.name)}${item.builtin ? '' : '（我的）'}</option>`).join('')}</select></label>
          <button type="button" class="tm-mini-btn" data-lookup-manage>管理预设…</button></div>
        <p class="tm-lookup-sentence">${this.sentenceHtml(preset, target, entityId)}</p>
        ${presetUsesTime(preset) ? this.timeHtml(preset) : ''}
        ${this.usesView(preset) ? '<div class="tm-ov-row"><button type="button" class="tm-mini-btn" data-lookup-view>按当前视野重查</button></div>' : ''}
      </section>
      <section class="tm-lookup-result" aria-live="polite">${this.resultHtml(preset, target, link, run)}</section>`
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
    const timeline = this.host.context().timeline
    const presetLabel = preset.time.follow === 'fixed'
      ? `按预设（${yearText(preset.time.fixed ?? null)}）`
      : timeline ? `跟随时间轴（${yearText(timeline)}）` : `按预设（没有时间轴：${yearText(preset.time.fallback ?? null)}）`
    const editing = this.time.mode === 'custom' || this.timeEditing
    const shown = this.time.mode === 'custom' ? this.time.span : lookupTime(preset, { ...this.context(), time: { mode: 'preset' } })
    const custom = shown ? rangeInputs(shown) : ['', '']
    const option = (mode: LookupTimeChoice['mode'], label: string) =>
      `<label class="tm-ov-pill"><input type="radio" name="tm-lookup-time" value="${mode}"${(mode === 'custom' ? editing : !this.timeEditing && this.time.mode === mode) ? ' checked' : ''}> ${esc(label)}</label>`
    return `<div class="tm-ov-row tm-lookup-time">时间 ${option('preset', presetLabel)}${option('none', '不限')}${option('custom', '自己填')}</div>
      ${editing ? `<div class="tm-ov-row tm-lookup-time"><input data-lookup-from value="${esc(custom[0])}" placeholder="起，如 618"> – <input data-lookup-to value="${esc(custom[1])}" placeholder="止，如 907">
        <button type="button" class="tm-mini-btn" data-lookup-time-apply>查询</button></div>` : ''}`
  }

  private resultHtml(preset: LookupPreset, target: LookupTarget | undefined, link: Link | undefined, run: Run | undefined): string {
    if (!target && preset.appliesTo !== 'area') return ''
    if (!this.active) return '<p class="tm-ov-muted">打开这个标签时才联网查询。</p>'
    if (preset.appliesTo === 'entity' && link?.state === 'done' && !link.result) {
      return '<p class="tm-ov-warn">没认出是哪个 Wikidata 条目。点“手动指定”输入名字或 Q 编号，或换成“打开网址”预设。</p>'
    }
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
    const blocks = preset.blocks.map((block) => this.blockHtml(block, result)).join('')
    const point = pointColumn(result)
    const entity = result.entity
    return `
      <div class="tm-lookup-card">
        <header class="tm-lookup-card-head"><strong>${esc(entity?.label ?? result.target.label)}</strong>
          ${entity ? `<span class="tm-ov-muted">${esc(entity.id)}${entity.description ? ` · ${esc(entity.description)}` : ''}</span>` : ''}
          ${presetUsesTime(preset) ? `<span class="tm-ov-muted">时间：${esc(yearText(result.time))}</span>` : ''}</header>
        ${blocks}
        ${result.links ? `<ul class="tm-lookup-links">${result.links.map((item) =>
          `<li><a href="${esc(item.url)}" target="_blank" rel="noreferrer">${esc(item.label)}</a></li>`).join('') || '<li class="tm-ov-muted">没有能打开的网址（缺名字或编号）</li>'}</ul>` : ''}
        ${!result.rows.length && !result.links && !result.summary ? '<p class="tm-ov-muted">没有查到结果。</p>' : ''}
        <footer class="tm-lookup-actions">
          ${preset.kind !== 'links' ? `<label class="tm-ov-pick"><input type="checkbox" data-lookup-pick${picked ? ' checked' : ''}> 给 AI</label>` : ''}
          ${point && result.query ? '<button type="button" class="tm-mini-btn" data-lookup-layer>变成叠加层</button>' : ''}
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
        return `<li><span>${esc(rowTitle(row, result.columns))}</span>${extra ? `<span class="tm-ov-muted"> ${esc(extra)}</span>` : ''}${at ? ` <button type="button" class="tm-mini-btn" data-lookup-fly="${index}">定位</button>` : ''}</li>`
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
    if (target.name === 'tm-lookup-target') { this.selected = Number(target.value); this.render(); this.ensure(); return }
    if (target.matches('[data-lookup-preset]')) {
      this.host.savePrefs({ lookupPreset: target.value })
      this.runView = undefined
      this.render()
      this.ensure()
      return
    }
    if (target.name === 'tm-lookup-time') {
      const mode = target.value as LookupTimeChoice['mode']
      if (mode === 'custom') {
        // Open the boxes only; the query runs on 查询 / Enter (the service allows few requests).
        this.timeEditing = true
        this.render()
        this.element.querySelector<HTMLInputElement>('[data-lookup-from]')?.focus()
        return
      }
      this.timeEditing = false
      this.time = { mode }
      this.render()
      this.ensure()
    }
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
    this.targets = [target, ...this.targets.filter((item) => item.key !== target.key)]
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
    if (element.closest('[data-lookup-manual]')) { this.manual = !this.manual; this.render(); this.element.querySelector<HTMLInputElement>('[data-lookup-manual-input]')?.focus(); return }
    if (element.closest('[data-lookup-manual-ok]')) { void this.manualLink(); return }
    if (element.closest('[data-lookup-time-apply]')) { this.applyTime(); return }
    if (element.closest('[data-lookup-manage]')) { this.openManager(); return }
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
    if (element.closest('[data-lookup-wiki]') && result.entity?.wiki) { this.host.openWiki(result.entity.wiki.lang, result.entity.wiki.title); return }
    const fly = element.closest<HTMLElement>('[data-lookup-fly]')?.dataset.lookupFly
    if (fly !== undefined) {
      const column = pointColumn(result)
      const at = column ? parseWktPoint(result.rows[Number(fly)]?.[column]) : null
      if (at) this.host.flyTo(at[0], at[1])
      return
    }
    if (element.closest('[data-lookup-layer]')) await this.makeLayer(result)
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
      select: (preset) => { this.host.savePrefs({ lookupPreset: preset.id }); this.render(); this.ensure() },
      toast: (text) => this.host.toast(text),
    })
  }

  private async reload(): Promise<void> {
    this.runs.clear()
    await this.loadPresets()
    this.ensure()
  }
}
