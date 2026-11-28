/**
 * Real-map overlay controller: the overlay panel, the time bar (shown only while a
 * visible layer has time), the record card and the AI block. Data work is delegated to
 * overlay-read / overlay-sources / overlay-loader / overlay-query / overlay-context.
 */
import type { Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl'
import { download } from './layer-backup-ui'
import { globalNote, setGlobalNote } from './notes-store'
import { buildOverlayContext, type OverlayLayerContext } from './overlay-context'
import { esc, fileFieldsDialog, onlineDialog, tableDialog } from './overlay-dialogs'
import { OverlayTileLoader, type LoaderStatus } from './overlay-loader'
import { recordLabel, recordsInWindow, type LatLng } from './overlay-query'
import { overlayFileType, readOverlayFile, tableRecords, type ParsedTable } from './overlay-read'
import { OverlayRenderer } from './overlay-render'
import { onlineAdapter, SOURCE_KINDS, type NearbyResult } from './overlay-sources'
import {
  deleteOverlay,
  exportOverlay,
  getOverlayFile,
  listOverlays,
  readOverlayBackup,
  restoreOverlayNotes,
  saveOverlay,
  saveOverlays,
} from './overlay-store'
import {
  cursorAtIndex,
  cursorIndex,
  cursorLabel,
  cursorSpan,
  daysInMonth,
  defaultCursor,
  overlaps,
  spanLabel,
  unionRange,
  unitCount,
  unitForRange,
  type OverlayTimeUnit,
} from './overlay-time'
import {
  overlayNoteKey,
  type OverlayAIMode,
  type OverlayCursor,
  type OverlayDisplayMode,
  type OverlayPrefs,
  type OverlayRecord,
  type OverlaySpec,
  type OverlayTimeSpan,
  type OverlayView,
} from './overlay-types'
import { newOverlayId } from './overlay-dialogs'

export type OverlayHost = {
  map(): MapLibreMap | null
  /** The element the overlay button, time bar and dialogs live in (the map shell). */
  shell(): HTMLElement | null
  position(): LatLng | null
  radiusM(): number
  prefs(): OverlayPrefs
  savePrefs(next: OverlayPrefs): void
  /** Something that feeds the AI block changed. */
  changed(): void
  toast(text: string): void
  flyTo(lng: number, lat: number): void
}

type TimeState = {
  range: OverlayTimeSpan
  unit: OverlayTimeUnit
  cursor: OverlayCursor
  window: OverlayTimeSpan
  count: number
  index: number
  layers: OverlaySpec[]
}

type Detail = { layerId: string; record: OverlayRecord; full?: Record<string, unknown>; loading?: boolean; error?: string }

const VIEW_LABELS: Array<[OverlayView, string]> = [['both', '现实+叠加'], ['only', '只看叠加层'], ['hidden', '隐藏叠加层']]
const AI_LABELS: Array<[OverlayAIMode, string]> = [['both', '叠加+现实'], ['only', '只给叠加层'], ['none', '不给叠加层']]
const MODE_LABELS: Array<[OverlayDisplayMode, string]> = [['point', '点'], ['heat', '热力'], ['shape', '线面']]

export class OverlayController {
  private specs: OverlaySpec[] = []
  private fileRecords = new Map<string, OverlayRecord[]>()
  private tables = new Map<string, ParsedTable>()
  private loaders = new Map<string, OverlayTileLoader>()
  private loadStatus = new Map<string, string>()
  private nearby = new Map<string, { key: string; value: NearbyResult | 'loading' | 'unavailable' }>()
  private nearbyTimer: number | undefined
  private nearbyAbort = new AbortController()
  private renderer: OverlayRenderer
  private button!: HTMLButtonElement
  private panel!: HTMLElement
  private timeBar!: HTMLElement
  private card!: HTMLElement
  private fileInput!: HTMLInputElement
  private menuFor: string | undefined
  private renaming: string | undefined
  private deleting: string | undefined
  private detail: Detail | undefined
  private windowKey = ''
  private timeOpen = false
  private dragId: string | undefined
  private started = false

  private readonly host: OverlayHost

  constructor(host: OverlayHost) {
    this.host = host
    this.renderer = new OverlayRenderer(() => host.map())
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  mount(): void {
    const shell = this.host.shell()
    if (!shell || this.button) return
    this.button = document.createElement('button')
    this.button.type = 'button'
    this.button.className = 'tm-ov-button'
    this.button.addEventListener('click', () => this.togglePanel())
    this.panel = document.createElement('section')
    this.panel.className = 'tm-ov-panel'
    this.panel.hidden = true
    this.panel.setAttribute('aria-label', '叠加层')
    this.timeBar = document.createElement('div')
    this.timeBar.className = 'tm-ov-time'
    this.timeBar.hidden = true
    this.card = document.createElement('section')
    this.card.className = 'tm-ov-card'
    this.card.hidden = true
    this.fileInput = document.createElement('input')
    this.fileInput.type = 'file'
    this.fileInput.accept = '.csv,.tsv,.txt,.geojson,.json,.zip'
    this.fileInput.hidden = true
    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files?.[0]
      this.fileInput.value = ''
      if (file) void this.importFile(file)
    })
    shell.append(this.button, this.panel, this.timeBar, this.fileInput)
    // The record card uses the whole map window so long records stay readable on small maps.
    ;((shell.closest('.tm-panel') as HTMLElement | null) ?? shell).append(this.card)
    this.panel.addEventListener('click', (event) => void this.onPanelClick(event))
    this.panel.addEventListener('change', (event) => this.onPanelChange(event))
    this.panel.addEventListener('input', (event) => this.onPanelInput(event))
    this.panel.addEventListener('keydown', (event) => this.onPanelKey(event))
    this.panel.addEventListener('dragstart', (event) => this.onDragStart(event))
    this.panel.addEventListener('dragover', (event) => event.preventDefault())
    this.panel.addEventListener('drop', (event) => void this.onDrop(event))
    this.timeBar.addEventListener('change', (event) => this.onTimeChange(event))
    this.timeBar.addEventListener('input', (event) => this.onTimeInput(event))
    this.timeBar.addEventListener('click', (event) => {
      if ((event.target as HTMLElement).closest('[data-ov-time-toggle]')) {
        this.timeOpen = !this.timeOpen
        this.renderTime()
      }
    })
    this.card.addEventListener('click', (event) => this.onCardClick(event))
    this.card.addEventListener('input', (event) => this.onCardInput(event))
    this.renderButton()
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    try {
      this.specs = await listOverlays()
    } catch (error) {
      this.host.toast(`叠加层读取失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    for (const spec of this.specs) if (onlineAdapter(spec)) this.ensureLoader(spec)
    this.renderAll()
    await Promise.all(this.specs.filter((spec) => spec.source.kind === 'file').map((spec) => this.loadFile(spec)))
    this.renderAll()
    this.host.changed()
  }

  /** The map style finished loading (also after a style reload): draw everything again. */
  onStyleLoad(): void {
    this.renderer.styleReset()
    this.drawAll()
    this.refreshOnline()
  }

  onMoveEnd(): void {
    this.refreshOnline()
  }

  /** A click on the map: open an overlay record if one is under the pointer. */
  clickMap(event: MapMouseEvent): boolean {
    const hit = this.renderer.hit(event.point)
    if (!hit) return false
    void this.openRecord(hit.layerId, hit.key)
    return true
  }

  destroy(): void {
    this.nearbyAbort.abort()
    if (this.nearbyTimer !== undefined) window.clearTimeout(this.nearbyTimer)
    for (const loader of this.loaders.values()) loader.disable()
  }

  // ── data ───────────────────────────────────────────────────────────────────

  private spec(id: string): OverlaySpec | undefined {
    return this.specs.find((spec) => spec.id === id)
  }

  private prefs(): OverlayPrefs {
    return this.host.prefs()
  }

  private savePrefs(patch: Partial<OverlayPrefs>): void {
    this.host.savePrefs({ ...this.prefs(), ...patch })
  }

  private async loadFile(spec: OverlaySpec): Promise<void> {
    if (spec.source.kind !== 'file') return
    try {
      const blob = await getOverlayFile(spec.id)
      if (!blob) throw new Error('本机找不到原文件')
      const table = await readOverlayFile(blob, spec.source.fileName)
      this.tables.set(spec.id, table)
      this.fileRecords.set(spec.id, tableRecords(table, spec.fields))
      this.loadStatus.delete(spec.id)
    } catch (error) {
      this.loadStatus.set(spec.id, `读取失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private ensureLoader(spec: OverlaySpec): OverlayTileLoader {
    const existing = this.loaders.get(spec.id)
    if (existing) {
      existing.setMinZoom(spec.display.minZoom)
      return existing
    }
    const loader = new OverlayTileLoader({
      minZoom: spec.display.minZoom,
      fetchTile: (_tile, bbox, signal) => {
        const current = this.spec(spec.id)!
        return onlineAdapter(current)!.fetchTile(current, {
          bbox,
          window: current.fields.time ? this.timeState()?.window : undefined,
          limit: current.display.perTileLimit,
          signal,
        })
      },
      onUpdate: (_records, status) => {
        this.loadStatus.set(spec.id, loaderText(status))
        this.draw(spec.id)
        this.renderMeta(spec.id)
      },
    })
    this.loaders.set(spec.id, loader)
    return loader
  }

  private allRecords(spec: OverlaySpec): OverlayRecord[] {
    return spec.source.kind === 'file' ? this.fileRecords.get(spec.id) ?? [] : this.loaders.get(spec.id)?.list() ?? []
  }

  private shownRecords(spec: OverlaySpec, window = this.timeState()?.window): OverlayRecord[] {
    return recordsInWindow(spec, this.allRecords(spec), spec.fields.time ? window : undefined)
  }

  // ── time ───────────────────────────────────────────────────────────────────

  private timeState(): TimeState | undefined {
    const layers = this.specs.filter((spec) => spec.visible && spec.fields.time && spec.timeRange)
    const range = unionRange(layers.map((spec) => spec.timeRange!))
    if (!range) return undefined
    const unit = unitForRange(range)
    let cursor = this.prefs().cursor
    if (!cursor || !overlaps(cursorSpan(cursor), range)) cursor = defaultCursor(range, unit)
    const count = unitCount(range, unit)
    const index = Math.min(count - 1, Math.max(0, cursorIndex(cursor, unit, range)))
    return { range, unit, cursor, window: cursorSpan(cursor), count, index, layers }
  }

  /** The window used by the AI block, also for time layers that are not shown. */
  private aiWindow(): OverlayTimeSpan | undefined {
    const state = this.timeState()
    if (state) return state.window
    const cursor = this.prefs().cursor
    return cursor ? cursorSpan(cursor) : undefined
  }

  private setCursor(cursor: OverlayCursor): void {
    this.savePrefs({ cursor })
    this.afterTimeChange()
  }

  private afterTimeChange(): void {
    const key = JSON.stringify(this.timeState()?.window ?? null)
    if (key !== this.windowKey) {
      this.windowKey = key
      for (const [id, loader] of this.loaders) if (this.spec(id)?.fields.time) loader.reset()
      this.drawAll()
      this.refreshOnline()
      this.host.changed()
    }
    this.renderTime()
    this.renderPanel()
  }

  // ── drawing ────────────────────────────────────────────────────────────────

  private visibleIds(): Set<string> {
    return new Set(this.specs.filter((spec) => spec.visible).map((spec) => spec.id))
  }

  private draw(id: string): void {
    const spec = this.spec(id)
    if (!spec) return
    this.renderer.render(spec, this.shownRecords(spec), spec.visible && this.prefs().view !== 'hidden')
  }

  private drawAll(): void {
    this.windowKey = JSON.stringify(this.timeState()?.window ?? null)
    for (const spec of this.specs) this.draw(spec.id)
    this.renderer.order(this.specs.map((spec) => spec.id))
    this.renderer.applyView(this.prefs().view, this.visibleIds(), this.host.map()?.getContainer())
  }

  private refreshOnline(): void {
    const map = this.host.map()
    if (!map) return
    const bounds = map.getBounds()
    const box: [number, number, number, number] = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()]
    const showing = this.prefs().view !== 'hidden'
    for (const [id, loader] of this.loaders) {
      const spec = this.spec(id)
      if (spec?.visible && showing) {
        loader.enable()
        void loader.update(box, map.getZoom())
      } else loader.disable()
    }
  }

  private renderAll(): void {
    this.renderButton()
    this.renderPanel()
    this.renderTime()
    this.drawAll()
  }

  // ── AI ─────────────────────────────────────────────────────────────────────

  contextText(): string {
    const prefs = this.prefs()
    if (prefs.ai === 'none') return ''
    const window = this.aiWindow()
    const center = this.host.position()
    const radiusM = this.host.radiusM()
    const layers: OverlayLayerContext[] = this.specs.filter((spec) => spec.ai).map((spec) => {
      const online = !!onlineAdapter(spec)
      return {
        spec,
        online,
        records: this.shownRecords(spec, window),
        ...(online && center ? { nearby: this.nearbyFor(spec, center, radiusM, window) } : {}),
      }
    })
    const picks = prefs.picks.flatMap((pick) => {
      const spec = this.spec(pick.layerId)
      if (!spec) return []
      const row = /^row:(\d+)$/.exec(pick.key)?.[1]
      return [{ layer: spec.name, label: pick.label, props: pick.props, note: globalNote(overlayNoteKey(spec, { key: pick.key, row: row ? Number(row) : undefined })) }]
    })
    const hasTime = layers.some((layer) => layer.spec.fields.time)
    const cursor = this.timeState()?.cursor ?? prefs.cursor
    return buildOverlayContext({
      timeLabel: hasTime && cursor ? cursorLabel(cursor) : undefined,
      center,
      radiusM,
      nearestMax: prefs.nearestMax,
      layers,
      picks,
    })
  }

  aiMode(): OverlayAIMode {
    return this.prefs().ai
  }

  /** Service-side counts; fetched in the background, a moment after the inputs settle. */
  private nearbyFor(spec: OverlaySpec, center: LatLng, radiusM: number, window: OverlayTimeSpan | undefined): NearbyResult | 'loading' | 'unavailable' {
    const adapter = onlineAdapter(spec)
    if (!adapter?.nearby) return 'unavailable'
    const key = JSON.stringify([center.lat.toFixed(5), center.lng.toFixed(5), Math.round(radiusM), spec.fields.time ? window : null, spec.fields.category, spec.updatedAt])
    const cached = this.nearby.get(spec.id)
    if (cached?.key === key) return cached.value
    this.nearby.set(spec.id, { key, value: 'loading' })
    if (this.nearbyTimer !== undefined) window_clearTimeout(this.nearbyTimer)
    this.nearbyTimer = globalThis.setTimeout(() => {
      this.nearbyTimer = undefined
      this.nearbyAbort.abort()
      this.nearbyAbort = new AbortController()
      const signal = this.nearbyAbort.signal
      for (const [id, entry] of this.nearby) {
        if (entry.value !== 'loading') continue
        const current = this.spec(id)
        const currentAdapter = current ? onlineAdapter(current) : undefined
        if (!current || !currentAdapter?.nearby) continue
        const entryKey = entry.key
        const [lat, lng, radius, span] = JSON.parse(entryKey) as [string, string, number, OverlayTimeSpan | null]
        void currentAdapter.nearby(current, { lat: Number(lat), lng: Number(lng) }, radius, span ?? undefined, signal)
          .then((result) => ({ ok: true as const, result }))
          .catch((error: unknown) => ({ ok: false as const, error }))
          .then((answer) => {
            if (signal.aborted || this.nearby.get(id)?.key !== entryKey) return
            this.nearby.set(id, { key: entryKey, value: answer.ok ? answer.result : 'unavailable' })
            this.host.changed()
          })
      }
    }, 600) as unknown as number
    return 'loading'
  }

  // ── panel ──────────────────────────────────────────────────────────────────

  private togglePanel(force?: boolean): void {
    this.panel.hidden = force === undefined ? !this.panel.hidden : !force
    this.button.setAttribute('aria-expanded', String(!this.panel.hidden))
    if (!this.panel.hidden) this.renderPanel()
  }

  private renderButton(): void {
    if (!this.button) return
    const shown = this.prefs().view === 'hidden' ? 0 : this.specs.filter((spec) => spec.visible).length
    this.button.innerHTML = `叠加层${shown ? ` <span class="tm-badge">${shown}</span>` : ''}`
    this.button.setAttribute('aria-expanded', String(!this.panel?.hidden))
  }

  private metaText(spec: OverlaySpec): string {
    const status = this.loadStatus.get(spec.id)
    if (spec.source.kind === 'file') {
      const records = this.fileRecords.get(spec.id)
      if (!records) return status ?? '正在读取…'
      const located = records.filter((record) => record.geometry).length
      const parts = [`${records.length.toLocaleString()} 行`]
      if (spec.timeRange) parts.push(spanLabel(spec.timeRange))
      if (spec.fields.time && spec.visible) parts.push(`当前 ${this.shownRecords(spec).filter((r) => r.geometry).length.toLocaleString()} 行`)
      if (located < records.length) parts.push(`${(records.length - located).toLocaleString()} 行缺坐标`)
      if (status) parts.push(status)
      return parts.join(' · ')
    }
    const label = SOURCE_KINDS[spec.source.kind]?.label ?? spec.source.kind
    const parts = [`在线 · ${label}`]
    if (spec.timeRange) parts.push(spanLabel(spec.timeRange))
    parts.push(spec.visible ? status ?? '等待地图' : '已隐藏，不取数据')
    return parts.join(' · ')
  }

  private renderMeta(id: string): void {
    const element = this.panel?.querySelector<HTMLElement>(`[data-ov-meta="${CSS.escape(id)}"]`)
    const spec = this.spec(id)
    if (element && spec) element.textContent = this.metaText(spec)
    this.renderButton()
  }

  private renderPanel(): void {
    if (!this.panel || this.panel.hidden) { this.renderButton(); return }
    const prefs = this.prefs()
    const pills = <T extends string>(name: string, items: Array<[T, string]>, current: T) =>
      items.map(([value, label]) => `<label class="tm-ov-pill"><input type="radio" name="${name}" value="${value}"${value === current ? ' checked' : ''}> ${label}</label>`).join('')
    const rows = this.specs.map((spec) => {
      const online = !!onlineAdapter(spec)
      const menu = this.menuFor === spec.id
      const legend = menu ? this.renderer.legend(spec.id) : []
      return `<li class="tm-ov-item" draggable="true" data-ov-id="${esc(spec.id)}">
        <div class="tm-ov-line">
          <label title="显示"><input type="checkbox" data-ov-visible${spec.visible ? ' checked' : ''}></label>
          <label title="给 AI"><input type="checkbox" data-ov-ai${spec.ai ? ' checked' : ''}${prefs.ai === 'none' ? ' disabled' : ''}></label>
          <span class="tm-ov-grip" title="拖动调整上下顺序">≡</span>
          ${this.renaming === spec.id
            ? `<input class="tm-ov-rename" data-ov-rename value="${esc(spec.name)}">`
            : `<span class="tm-ov-name" title="${esc(spec.name)}">${online ? '🌐' : '📄'} ${esc(spec.name)}</span>`}
          <select data-ov-mode title="显示方式">${MODE_LABELS.map(([value, label]) => `<option value="${value}"${value === spec.display.mode ? ' selected' : ''}>${label}</option>`).join('')}</select>
          <input type="range" min="0.1" max="1" step="0.05" value="${spec.display.opacity}" data-ov-opacity title="透明度 ${Math.round(spec.display.opacity * 100)}%">
          <button type="button" data-ov-menu aria-expanded="${menu}" title="更多">⋯</button>
        </div>
        <div class="tm-ov-meta" data-ov-meta="${esc(spec.id)}">${esc(this.metaText(spec))}</div>
        ${this.deleting === spec.id ? `<div class="tm-ov-confirm">删除这一层？（笔记保留）<button type="button" data-ov-do="delete-yes">删除</button><button type="button" data-ov-do="delete-no">取消</button></div>` : ''}
        ${menu ? `<div class="tm-ov-menu" role="menu">
          <button type="button" data-ov-do="rename">重命名</button>
          <button type="button" data-ov-do="fields">${online ? '设置' : '列的用途'}</button>
          ${spec.display.mode === 'heat' ? `<label>热力半径 <input type="range" min="5" max="60" step="1" value="${spec.display.heatRadius}" data-ov-radius></label>` : ''}
          ${online ? '' : '<button type="button" data-ov-do="table">数据表</button>'}
          <button type="button" data-ov-do="export">导出</button>
          <button type="button" data-ov-do="delete" class="danger">删除</button>
          ${legend.length ? `<div class="tm-ov-legend">${legend.slice(0, 40).map(([name, color]) =>
            `<span><i style="background:${esc(color)}"></i>${esc(name || '(空)')}</span>`).join('')}${legend.length > 40 ? `<span>…共 ${legend.length} 类</span>` : ''}</div>` : ''}
        </div>` : ''}
      </li>`
    }).join('')
    this.panel.innerHTML = `
      <header class="tm-head"><strong>叠加层</strong><div class="tm-head-actions"><button type="button" data-ov-close title="关闭">×</button></div></header>
      <div class="tm-ov-modes"><span>视图</span>${pills('ov-view', VIEW_LABELS, prefs.view)}</div>
      <div class="tm-ov-modes"><span>给 AI</span>${pills('ov-ai', AI_LABELS, prefs.ai)}</div>
      <ul class="tm-ov-list">${rows || '<li class="tm-ov-empty">还没有叠加层。导入本地文件，或添加在线数据。</li>'}</ul>
      <footer class="tm-ov-actions"><button type="button" data-ov-add="file">+ 本地文件</button><button type="button" data-ov-add="online">+ 在线数据</button></footer>`
    this.panel.querySelector<HTMLInputElement>('[data-ov-rename]')?.focus()
    this.renderButton()
  }

  private itemId(target: EventTarget | null): string | undefined {
    return (target as HTMLElement | null)?.closest('[data-ov-id]')?.getAttribute('data-ov-id') ?? undefined
  }

  private async updateSpec(id: string, patch: Partial<OverlaySpec>, redraw = true): Promise<void> {
    const index = this.specs.findIndex((spec) => spec.id === id)
    if (index < 0) return
    const next = { ...this.specs[index], ...patch, updatedAt: Date.now() }
    this.specs[index] = next
    await saveOverlay(next).catch((error) => this.host.toast(`保存失败：${error instanceof Error ? error.message : String(error)}`))
    if (redraw) {
      this.drawAll()
      this.refreshOnline()
      this.renderTime()
      this.host.changed()
    }
  }

  private async onPanelClick(event: MouseEvent): Promise<void> {
    const target = event.target as HTMLElement
    if (target.closest('[data-ov-close]')) { this.togglePanel(false); return }
    const add = target.closest('[data-ov-add]')?.getAttribute('data-ov-add')
    if (add === 'file') { this.fileInput.click(); return }
    if (add === 'online') { await this.addOnline(); return }
    const id = this.itemId(target)
    if (!id) return
    if (target.closest('[data-ov-menu]')) {
      this.menuFor = this.menuFor === id ? undefined : id
      this.renderPanel()
      return
    }
    const action = target.closest('[data-ov-do]')?.getAttribute('data-ov-do')
    if (!action) return
    const spec = this.spec(id)!
    if (action === 'rename') { this.renaming = id; this.menuFor = undefined; this.renderPanel() }
    if (action === 'fields') { this.menuFor = undefined; await this.editFields(spec) }
    if (action === 'table') this.openTable(spec)
    if (action === 'export') await this.exportLayer(spec)
    if (action === 'delete') { this.deleting = id; this.menuFor = undefined; this.renderPanel() }
    if (action === 'delete-no') { this.deleting = undefined; this.renderPanel() }
    if (action === 'delete-yes') await this.removeLayer(id)
  }

  private onPanelChange(event: Event): void {
    const target = event.target as HTMLInputElement
    if (target.name === 'ov-view') {
      this.savePrefs({ view: target.value as OverlayView })
      this.drawAll()
      this.refreshOnline()
      this.renderTime()
      this.renderButton()
      return
    }
    if (target.name === 'ov-ai') {
      this.savePrefs({ ai: target.value as OverlayAIMode })
      this.renderPanel()
      this.host.changed()
      return
    }
    const id = this.itemId(target)
    const spec = id ? this.spec(id) : undefined
    if (!spec) return
    if (target.matches('[data-ov-visible]')) {
      void this.updateSpec(spec.id, { visible: target.checked }).then(() => { this.afterTimeChange(); this.renderPanel() })
    } else if (target.matches('[data-ov-ai]')) {
      void this.updateSpec(spec.id, { ai: target.checked }, false).then(() => this.host.changed())
    } else if (target.matches('[data-ov-mode]')) {
      void this.updateSpec(spec.id, { display: { ...spec.display, mode: target.value as OverlayDisplayMode } })
    } else if (target.matches('[data-ov-opacity]')) {
      void this.updateSpec(spec.id, { display: { ...spec.display, opacity: Number(target.value) } })
    } else if (target.matches('[data-ov-radius]')) {
      void this.updateSpec(spec.id, { display: { ...spec.display, heatRadius: Number(target.value) } })
    } else if (target.matches('[data-ov-rename]')) {
      this.commitRename(spec.id, target.value)
    }
  }

  private onPanelInput(event: Event): void {
    const target = event.target as HTMLInputElement
    if (!target.matches('[data-ov-opacity]')) return
    target.title = `透明度 ${Math.round(Number(target.value) * 100)}%`
  }

  private onPanelKey(event: KeyboardEvent): void {
    const target = event.target as HTMLInputElement
    if (!target.matches('[data-ov-rename]')) return
    if (event.key === 'Escape') { this.renaming = undefined; this.renderPanel() }
    if (event.key === 'Enter') this.commitRename(this.itemId(target)!, target.value)
  }

  private commitRename(id: string, value: string): void {
    if (this.renaming !== id) return
    this.renaming = undefined
    const name = value.trim()
    if (name) void this.updateSpec(id, { name }, false).then(() => { this.renderPanel(); this.host.changed() })
    else this.renderPanel()
  }

  private onDragStart(event: DragEvent): void {
    this.dragId = this.itemId(event.target)
    event.dataTransfer?.setData('text/plain', this.dragId ?? '')
  }

  private async onDrop(event: DragEvent): Promise<void> {
    event.preventDefault()
    const from = this.dragId
    const to = this.itemId(event.target)
    this.dragId = undefined
    if (!from || !to || from === to) return
    const list = [...this.specs]
    const moving = list.splice(list.findIndex((spec) => spec.id === from), 1)[0]
    list.splice(list.findIndex((spec) => spec.id === to), 0, moving)
    this.specs = list.map((spec, index) => ({ ...spec, order: index }))
    await saveOverlays(this.specs)
    this.renderer.order(this.specs.map((spec) => spec.id))
    this.renderPanel()
  }

  // ── adding, editing, removing ──────────────────────────────────────────────

  /** Dialogs cover the whole map window, not just the (possibly small) map area. */
  private dialogHost(): HTMLElement {
    const shell = this.host.shell()
    return (shell?.closest('.tm-panel') as HTMLElement | null) ?? shell ?? document.body
  }

  private async importFile(file: File): Promise<void> {
    const type = overlayFileType(file.name)
    try {
      if (type === 'zip') { await this.importBackup(file); return }
      if (!type) throw new Error('只支持 .csv .tsv .txt .geojson .json，或叠加层备份 .zip')
      this.host.toast(`正在读取 ${file.name}…`)
      const table = await readOverlayFile(file, file.name)
      const spec = await fileFieldsDialog(this.dialogHost(), { table, fileName: file.name, bytes: file.size })
      if (!spec) return
      spec.order = this.nextOrder()
      await saveOverlay(spec, file)
      this.specs.push(spec)
      this.tables.set(spec.id, table)
      this.fileRecords.set(spec.id, tableRecords(table, spec.fields))
      this.afterAdd(spec)
    } catch (error) {
      this.host.toast(`导入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async importBackup(file: File): Promise<void> {
    const backup = await readOverlayBackup(file)
    const exists = !!this.spec(backup.spec.id)
    const spec: OverlaySpec = {
      ...backup.spec,
      ...(exists ? { id: newOverlayId(), name: `${backup.spec.name}（导入）` } : {}),
      order: this.nextOrder(),
      updatedAt: Date.now(),
    }
    await saveOverlay(spec, backup.file)
    const notes = restoreOverlayNotes(spec.id, backup.notes, globalNote)
    this.specs.push(spec)
    if (spec.source.kind === 'file') await this.loadFile(spec)
    else this.ensureLoader(spec)
    this.afterAdd(spec)
    this.host.toast(`已导入叠加层「${spec.name}」${notes ? `，笔记 ${notes} 条` : ''}`)
  }

  private async addOnline(): Promise<void> {
    const spec = await onlineDialog(this.dialogHost())
    if (!spec) return
    spec.order = this.nextOrder()
    await saveOverlay(spec)
    this.specs.push(spec)
    this.ensureLoader(spec)
    this.afterAdd(spec)
  }

  private nextOrder(): number {
    return this.specs.reduce((max, spec) => Math.max(max, spec.order), -1) + 1
  }

  private afterAdd(spec: OverlaySpec): void {
    this.togglePanel(true)
    this.renderAll()
    this.afterTimeChange()
    this.refreshOnline()
    this.host.changed()
    const records = this.fileRecords.get(spec.id)
    const first = records?.find((record) => record.geometry?.type === 'Point')
    if (first && first.geometry?.type === 'Point') this.host.flyTo(first.geometry.coordinates[0], first.geometry.coordinates[1])
  }

  private async editFields(spec: OverlaySpec): Promise<void> {
    let next: OverlaySpec | null
    if (spec.source.kind === 'file') {
      const table = this.tables.get(spec.id)
      if (!table) { this.host.toast('原文件还没读完'); return }
      next = await fileFieldsDialog(this.dialogHost(), { table, fileName: spec.source.fileName, bytes: spec.source.bytes, spec })
      if (next) this.fileRecords.set(spec.id, tableRecords(table, next.fields))
    } else {
      next = await onlineDialog(this.dialogHost(), spec)
      if (next) this.loaders.get(spec.id)?.reset()
    }
    if (!next) return
    this.nearby.delete(spec.id)
    await this.updateSpec(spec.id, next)
    this.ensureLoaderIfOnline(next)
    this.afterTimeChange()
    this.renderPanel()
  }

  private ensureLoaderIfOnline(spec: OverlaySpec): void {
    if (onlineAdapter(spec)) this.ensureLoader(spec)
  }

  private openTable(spec: OverlaySpec): void {
    this.menuFor = undefined
    this.renderPanel()
    tableDialog(this.dialogHost(), spec, this.fileRecords.get(spec.id) ?? [], this.timeState()?.window, (record) => {
      if (record.geometry?.type === 'Point') this.host.flyTo(record.geometry.coordinates[0], record.geometry.coordinates[1])
      this.showDetail({ layerId: spec.id, record })
    })
  }

  private async exportLayer(spec: OverlaySpec): Promise<void> {
    this.menuFor = undefined
    this.renderPanel()
    try {
      const file = spec.source.kind === 'file' ? await getOverlayFile(spec.id) : undefined
      const blob = await exportOverlay(spec, file)
      download(blob, `${spec.name.replace(/[\\/:*?"<>|]+/g, '_')}.tavern-map.zip`)
    } catch (error) {
      this.host.toast(`导出失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async removeLayer(id: string): Promise<void> {
    this.deleting = undefined
    try {
      await deleteOverlay(id)
    } catch (error) {
      this.host.toast(`删除失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.loaders.get(id)?.disable()
    this.loaders.delete(id)
    this.fileRecords.delete(id)
    this.tables.delete(id)
    this.nearby.delete(id)
    this.renderer.remove(id)
    this.specs = this.specs.filter((spec) => spec.id !== id)
    const picks = this.prefs().picks.filter((pick) => pick.layerId !== id)
    this.savePrefs({ picks })
    if (this.detail?.layerId === id) this.closeCard()
    this.renderAll()
    this.afterTimeChange()
    this.host.changed()
  }

  // ── time bar ───────────────────────────────────────────────────────────────

  private renderTime(): void {
    if (!this.timeBar) return
    const state = this.timeState()
    if (!state || this.prefs().view === 'hidden') {
      this.timeBar.hidden = true
      this.host.shell()?.classList.remove('tm-ov-has-time')
      return
    }
    this.timeBar.hidden = false
    this.host.shell()?.classList.add('tm-ov-has-time')
    const { cursor, unit, range, count, index, layers } = state
    const bce = cursor.year <= 0
    const shownYear = bce ? 1 - cursor.year : cursor.year
    const days = cursor.month ? daysInMonth(cursor.year, cursor.month) : 31
    const option = (value: number | '', label: string, selected: boolean) => `<option value="${value}"${selected ? ' selected' : ''}>${label}</option>`
    const bands = layers.length > 1
      ? `<div class="tm-ov-bands">${layers.map((spec) => {
          const left = ((spec.timeRange!.start - range.start) / (range.end - range.start)) * 100
          const width = ((spec.timeRange!.end - spec.timeRange!.start) / (range.end - range.start)) * 100
          return `<div class="tm-ov-band" title="${esc(spec.name)}：${esc(spanLabel(spec.timeRange!))}"><span>${esc(spec.name)}</span><i style="left:${left}%;width:${Math.max(1, width)}%"></i></div>`
        }).join('')}</div>`
      : ''
    this.timeBar.classList.toggle('open', this.timeOpen)
    this.timeBar.innerHTML = `
      <button type="button" class="tm-ov-time-toggle" data-ov-time-toggle aria-expanded="${this.timeOpen}">⏱ ${esc(cursorLabel(cursor))} ▾</button>
      <div class="tm-ov-time-body">
        <div class="tm-ov-time-fields">
          <span>⏱</span>
          <select data-ov-era>${option(0, '公元', !bce)}${option(1, '公元前', bce)}</select>
          <input type="number" min="1" step="1" data-ov-year value="${shownYear}"> 年
          <select data-ov-month>${option('', '—', cursor.month === undefined)}${Array.from({ length: 12 }, (_, i) => option(i + 1, String(i + 1), cursor.month === i + 1)).join('')}</select> 月
          <select data-ov-day${cursor.month === undefined ? ' disabled' : ''}>${option('', '—', cursor.day === undefined)}${Array.from({ length: days }, (_, i) => option(i + 1, String(i + 1), cursor.day === i + 1)).join('')}</select> 日
          <span class="tm-ov-time-names">${esc(layers.map((spec) => spec.name).join(' · '))}</span>
        </div>
        <input type="range" min="0" max="${count - 1}" step="1" value="${index}" data-ov-slider aria-label="按${unit === 'year' ? '年' : unit === 'month' ? '月' : '日'}拖动">
        <div class="tm-ov-time-ends"><span>${esc(spanLabel({ start: range.start, end: range.start + 1e-6 }))}</span><span>按${unit === 'year' ? '年' : unit === 'month' ? '月' : '日'}拖动</span><span>${esc(spanLabel({ start: range.end - 1e-6, end: range.end }))}</span></div>
        ${bands}
      </div>`
  }

  private fieldCursor(): OverlayCursor | undefined {
    const value = (selector: string) => this.timeBar.querySelector<HTMLInputElement | HTMLSelectElement>(selector)?.value ?? ''
    const shown = Number(value('[data-ov-year]'))
    if (!Number.isInteger(shown) || shown < 1) return undefined
    const year = value('[data-ov-era]') === '1' ? 1 - shown : shown
    const month = value('[data-ov-month]') ? Number(value('[data-ov-month]')) : undefined
    const dayRaw = value('[data-ov-day]') ? Number(value('[data-ov-day]')) : undefined
    const day = month !== undefined && dayRaw !== undefined ? Math.min(dayRaw, daysInMonth(year, month)) : undefined
    return { year, ...(month !== undefined ? { month } : {}), ...(day !== undefined ? { day } : {}) }
  }

  private onTimeChange(event: Event): void {
    const target = event.target as HTMLElement
    const state = this.timeState()
    if (!state) return
    if (target.matches('[data-ov-slider]')) {
      this.setCursor(cursorAtIndex(Number((target as HTMLInputElement).value), state.unit, state.range, state.cursor))
      return
    }
    const cursor = this.fieldCursor()
    if (cursor) this.setCursor(cursor)
    else this.renderTime()
  }

  /** While dragging, only the labels follow; the data changes when the thumb is released. */
  private onTimeInput(event: Event): void {
    const target = event.target as HTMLInputElement
    if (!target.matches('[data-ov-slider]')) return
    const state = this.timeState()
    if (!state) return
    const cursor = cursorAtIndex(Number(target.value), state.unit, state.range, state.cursor)
    const toggle = this.timeBar.querySelector('[data-ov-time-toggle]')
    if (toggle) toggle.textContent = `⏱ ${cursorLabel(cursor)} ▾`
    const year = this.timeBar.querySelector<HTMLInputElement>('[data-ov-year]')
    const era = this.timeBar.querySelector<HTMLSelectElement>('[data-ov-era]')
    const month = this.timeBar.querySelector<HTMLSelectElement>('[data-ov-month]')
    const day = this.timeBar.querySelector<HTMLSelectElement>('[data-ov-day]')
    if (year) year.value = String(cursor.year <= 0 ? 1 - cursor.year : cursor.year)
    if (era) era.value = cursor.year <= 0 ? '1' : '0'
    if (month) month.value = cursor.month ? String(cursor.month) : ''
    if (day) day.value = cursor.day ? String(cursor.day) : ''
  }

  // ── record card ────────────────────────────────────────────────────────────

  private async openRecord(layerId: string, key: string): Promise<void> {
    const spec = this.spec(layerId)
    const record = spec ? this.allRecords(spec).find((item) => item.key === key) : undefined
    if (!spec || !record) return
    this.showDetail({ layerId, record })
  }

  private showDetail(detail: Detail): void {
    const spec = this.spec(detail.layerId)
    if (!spec) return
    const adapter = onlineAdapter(spec)
    this.detail = detail
    if (adapter?.fetchRecord && spec.fields.id && !detail.full) {
      detail.loading = true
      const record = detail.record
      void adapter.fetchRecord(spec, record.key).then((full) => {
        if (this.detail !== detail) return
        detail.loading = false
        detail.full = full ?? undefined
        if (!full) detail.error = '服务没有返回这条记录'
        this.renderCard()
      }).catch((error: unknown) => {
        if (this.detail !== detail) return
        detail.loading = false
        detail.error = `取整条失败：${error instanceof Error ? error.message : String(error)}`
        this.renderCard()
      })
    }
    this.renderCard()
  }

  private closeCard(): void {
    this.detail = undefined
    this.card.hidden = true
  }

  private detailProps(detail: Detail): Record<string, unknown> {
    return detail.full ?? detail.record.props
  }

  private renderCard(): void {
    const detail = this.detail
    const spec = detail ? this.spec(detail.layerId) : undefined
    if (!detail || !spec) { this.closeCard(); return }
    const props = this.detailProps(detail)
    const columns = spec.source.kind === 'file' ? spec.columns : Object.keys(props)
    const noteKey = overlayNoteKey(spec, detail.record)
    const picked = this.prefs().picks.some((pick) => pick.layerId === spec.id && pick.key === detail.record.key)
    const time = spec.fields.time ? props[spec.fields.time] : undefined
    this.card.hidden = false
    this.card.innerHTML = `
      <header class="tm-head"><strong>${esc(recordLabel(spec, { ...detail.record, props }))}</strong>
        <div class="tm-head-actions"><button type="button" data-ov-card-close title="关闭">×</button></div></header>
      <div class="tm-ov-card-meta">${esc(spec.name)}${detail.record.row !== undefined ? ` · 第 ${detail.record.row} 行` : ''}${time ? ` · ${esc(time)}` : ''}</div>
      ${detail.loading ? '<p class="tm-ov-muted">正在取整条记录…</p>' : ''}
      ${detail.error ? `<p class="tm-ov-warn">${esc(detail.error)}</p>` : ''}
      <table class="tm-ov-fields">${columns.map((column) => {
        const value = props[column]
        return `<tr><th>${esc(column)}</th><td>${esc(value !== null && typeof value === 'object' ? JSON.stringify(value) : value ?? '')}</td></tr>`
      }).join('')}</table>
      <label class="tm-ov-note">我的笔记<textarea data-ov-note data-ov-note-key="${esc(noteKey)}">${esc(globalNote(noteKey) ?? '')}</textarea></label>
      <label class="tm-ov-pick"><input type="checkbox" data-ov-pick${picked ? ' checked' : ''}${detail.loading ? ' disabled' : ''}> 给 AI（这一条的全部列和笔记）</label>`
  }

  private onCardClick(event: MouseEvent): void {
    const target = event.target as HTMLElement
    if (target.closest('[data-ov-card-close]')) { this.closeCard(); return }
    const box = target.closest('[data-ov-pick]') as HTMLInputElement | null
    if (!box || !this.detail) return
    const spec = this.spec(this.detail.layerId)
    if (!spec) return
    const key = this.detail.record.key
    const others = this.prefs().picks.filter((pick) => !(pick.layerId === spec.id && pick.key === key))
    const props = this.detailProps(this.detail)
    this.savePrefs({ picks: box.checked ? [...others, { layerId: spec.id, key, label: recordLabel(spec, { ...this.detail.record, props }), props }] : others })
    this.host.changed()
  }

  private onCardInput(event: Event): void {
    const target = event.target as HTMLTextAreaElement
    if (!target.matches('[data-ov-note]')) return
    setGlobalNote(target.getAttribute('data-ov-note-key')!, target.value)
    this.host.changed()
  }
}

function loaderText(status: LoaderStatus): string {
  if (status.state === 'disabled') return '已隐藏，不取数据'
  if (status.state === 'zoom') return `放大到 ${status.minZoom} 级以上显示`
  const parts: string[] = []
  if (status.state === 'loading') parts.push('正在取数据…')
  parts.push(`已取 ${status.records.toLocaleString()} 条`)
  if (status.truncated) parts.push(`${status.truncated} 格数据太多，放大查看完整`)
  if (status.state === 'error' && status.error) parts.push(`失败：${status.error}`)
  return parts.join(' · ')
}

function window_clearTimeout(id: number): void {
  globalThis.clearTimeout(id)
}
