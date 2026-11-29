import { wikipediaPageOf } from './retrieval-wikidata'
/**
 * Real-map overlay controller: the overlay panel (the real map is the first row, every
 * overlay has two independent switches), the map time bar, record details in the right-hand inspector, and the overlay lines for the AI
 * block. Data work is delegated to overlay-read / -sources / -loader / -query / -context.
 */
import type { Map as MapLibreMap, MapMouseEvent, MapSourceDataEvent } from 'maplibre-gl'
import { download } from './layer-backup-ui'
import { readZip, writeZip } from './layer-zip'
import { globalNote, setGlobalNote } from './notes-store'
import { formatDistance } from './geo'
import {
  overlayLegLines,
  overlayNearbyLines,
  overlayPickLines,
  type OverlayLayerContext,
  type OverlayLimits,
} from './overlay-context'
import { esc, fileFieldsDialog, newOverlayId, onlineDialog, tableDialog, TIME_MODES, type FieldPreset } from './overlay-dialogs'
import { columnSignature, DESCRIPTION_READERS, recordTitle, shownFields, templateHint } from './overlay-fields'
import { OverlayTileLoader, type LoaderStatus } from './overlay-loader'
import { geometryDistance, geometryIntersectsBox, linesWithin, pointsWithin, shapesContaining, recordsInWindow, type LatLng } from './overlay-query'
import { readOverlayFile, readOverlayParts, tableRecords, type ParsedTable } from './overlay-read'
import { acceptedExtensions, detectFormat, isShapefilePart, shapefileGroups, zippedFormat } from './overlay-formats'
import { ohmAdminSourceId, ohmSourceId, OverlayRenderer } from './overlay-render'
import { onlineAdapter, SOURCE_KINDS, type NearbyResult } from './overlay-sources'
import {
  deleteOverlay,
  exportOverlay,
  getFieldTemplate,
  getOverlayFile,
  isOverlayBackup,
  listOverlays,
  readOverlayBackup,
  restoreOverlayNotes,
  saveFieldTemplate,
  saveOverlay,
  saveOverlays,
} from './overlay-store'
import {
  cursorLabel,
  cursorSpan,
  daysInMonth,
  isoOfDecimal,
  layerHasTime,
  parseTimeValue,
  positionIndex,
  spanLabel,
  stepForRange,
  stepLabel,
  stepPositions,
  timeModeOf,
  timeText,
  unionRange,
  unitForRange,
  type OverlayTimeStep,
} from './overlay-time'
import {
  overlayNoteKey,
  type OverlayCursor,
  type OverlayDisplayMode,
  type OverlayGeometryPart,
  type OverlayPrefs,
  type OverlayRecord,
  type OverlaySpec,
  type OverlayTimeSpan,
} from './overlay-types'
import type { RealRouteDraft } from './types'
import { legPath } from './real-itinerary'
import { recordTarget } from './retrieval-identify'
import { webUrl, lookupLines, type LookupTimeLayer } from './retrieval-run'
import type { LookupArea, LookupAreaEntry, LookupPick, LookupRow, LookupTarget } from './retrieval-types'

export type OverlayHost = {
  map(): MapLibreMap | null
  /** The map area (time bar lives at its bottom). */
  shell(): HTMLElement | null
  /** Top floating area: buttons row plus whichever panel is open. */
  dockTop(): HTMLElement | null
  /** The buttons row in the top floating area. */
  dockButtons(): HTMLElement | null
  position(): LatLng | null
  radiusM(): number
  /** Itinerary corridor width (metres). */
  corridorM(): number
  /** The real map's nearby / per-leg limits, used when a layer sets none. */
  limits(): OverlayLimits
  prefs(): OverlayPrefs
  savePrefs(next: OverlayPrefs): void
  /** Something that feeds the AI block or the nearby list changed. */
  changed(): void
  toast(text: string): void
  flyTo(lng: number, lat: number): void
  /** Show an element in the right-hand inspector, like place details. */
  openDetail(element: HTMLElement): void
  closeDetail(element: HTMLElement): void
  /** The itinerary shelf uses the bottom floating area. */
  routeShelfOpen(): boolean
  closeRouteShelf(): void
  /** The time-bar window changed (the lookup tab follows it). */
  timeChanged?(): void
  lookupPicks?(): LookupPick[]
  lookupDetail?(target: () => LookupTarget): HTMLElement | undefined
}

/** Overlay parts of the AI block, placed by the real-map context builder. */
export type OverlayContextParts = {
  nearby: string[]
  leg: (plan: RealRouteDraft, index: number) => string[]
  tail: string[]
}

type TimeState = {
  range: OverlayTimeSpan
  step: OverlayTimeStep
  positions: OverlayCursor[]
  cursor: OverlayCursor
  window: OverlayTimeSpan
  index: number
  layers: OverlaySpec[]
}

type Detail = { layerId: string; record: OverlayRecord; at?: LatLng; full?: Record<string, unknown>; loading?: boolean; error?: string }

const EXPANDED_KEY = 'tavern-map:overlay-expanded'

function loadExpanded(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? '[]') as unknown
    return new Set(Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

function saveExpanded(ids: Set<string>): void {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify([...ids]))
  } catch {
    // Remembering which rows are open is a convenience only.
  }
}

/** Range inputs as whole units (end shown inclusive). */
function rangeText(range: OverlayTimeSpan): [string, string] {
  const unit = unitForRange(range)
  const iso = (value: number) => isoOfDecimal(value)?.slice(0, unit === 'year' ? 4 : unit === 'month' ? 7 : 10) ?? ''
  return [iso(range.start), iso(Math.max(range.start, range.end - 1e-6))]
}

function parseRange(start: string, end: string): OverlayTimeSpan | undefined {
  const a = parseTimeValue(start.trim())
  const b = parseTimeValue(end.trim())
  return a && b && b.end > a.start ? { start: a.start, end: b.end } : undefined
}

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
  private timeChip!: HTMLButtonElement
  private panel!: HTMLElement
  private timeBar!: HTMLElement
  private card!: HTMLElement
  private fileInput!: HTMLInputElement
  private menuFor: string | undefined
  private renaming: string | undefined
  private deleting: string | undefined
  private chooserOpen = false
  private readonly ohmNear = new Map<string, { position: string; records: OverlayRecord[] }>()
  private detail: Detail | undefined
  private expanded = loadExpanded()
  private windowKey = ''
  /** The time bar gave the bottom area to something else (or the user folded it). */
  private timeFolded = false
  private panelFolded = false
  private dragId: string | undefined
  private bottomObserver: ResizeObserver | undefined
  private started = false

  private readonly host: OverlayHost

  constructor(host: OverlayHost) {
    this.host = host
    this.renderer = new OverlayRenderer(() => host.map())
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  mount(): void {
    const shell = this.host.shell()
    const top = this.host.dockTop()
    const buttons = this.host.dockButtons()
    if (!shell || !top || !buttons || this.button) return
    this.button = document.createElement('button')
    this.button.type = 'button'
    this.button.className = 'tm-dock-button tm-ov-button'
    this.button.addEventListener('click', () => this.togglePanel())
    this.timeChip = document.createElement('button')
    this.timeChip.type = 'button'
    this.timeChip.className = 'tm-dock-button tm-ov-time-chip'
    this.timeChip.hidden = true
    this.timeChip.addEventListener('click', () => this.unfoldTime())
    this.panel = document.createElement('section')
    this.panel.className = 'tm-ov-panel'
    this.panel.hidden = true
    this.panel.setAttribute('aria-label', '叠加层')
    this.timeBar = document.createElement('div')
    this.timeBar.className = 'tm-ov-time'
    this.timeBar.hidden = true
    this.card = document.createElement('section')
    this.card.className = 'tm-place tm-place-inline tm-ov-detail'
    this.fileInput = document.createElement('input')
    this.fileInput.type = 'file'
    this.fileInput.multiple = true
    this.fileInput.accept = acceptedExtensions().map((extension) => `.${extension}`).join(',')
    this.fileInput.hidden = true
    this.fileInput.addEventListener('change', () => {
      const files = [...(this.fileInput.files ?? [])]
      this.fileInput.value = ''
      if (files.length) void this.importFiles(files)
    })
    buttons.append(this.button, this.timeChip)
    top.append(this.panel)
    const bottom = shell.querySelector<HTMLElement>('.tm-dock-bottom')
    ;(bottom ?? shell).append(this.timeBar)
    // The top area never reaches into the bottom area: reserve whatever height it uses now.
    if (bottom) {
      this.bottomObserver = new ResizeObserver(() => {
        shell.style.setProperty('--tm-dock-bottom-h', `${bottom.offsetHeight}px`)
      })
      this.bottomObserver.observe(bottom)
    }
    shell.append(this.fileInput)
    this.panel.addEventListener('click', (event) => void this.onPanelClick(event))
    this.panel.addEventListener('change', (event) => this.onPanelChange(event))
    this.panel.addEventListener('keydown', (event) => this.onPanelKey(event))
    this.panel.addEventListener('dragstart', (event) => this.onDragStart(event))
    this.panel.addEventListener('dragover', (event) => event.preventDefault())
    this.panel.addEventListener('drop', (event) => void this.onDrop(event))
    this.timeBar.addEventListener('change', (event) => this.onTimeChange(event))
    this.timeBar.addEventListener('input', (event) => this.onTimeInput(event))
    this.timeBar.addEventListener('click', (event) => {
      const target = event.target as HTMLElement
      if (target.closest('[data-ov-time-fold]')) this.foldTime()
      if (target.closest('[data-ov-time-use]')) this.setCursor(this.timeState().cursor)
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

  onSourceData(event: MapSourceDataEvent): void {
    if (event.sourceDataType !== 'content' || !event.isSourceLoaded) return
    if (!this.specs.some((spec) => spec.source.kind === 'openhistoricalmap' && [ohmSourceId(spec.id), ohmAdminSourceId(spec.id)].includes(event.sourceId ?? ''))) return
    this.host.timeChanged?.()
    this.host.changed()
  }

  /** A click on the map: open an overlay record if one is under the pointer. */
  clickMap(event: MapMouseEvent): boolean {
    const hits = this.renderer.hits(event.point)
    if (!hits.length) return false
    const point = event.lngLat.wrap()
    const at = { lat: point.lat, lng: point.lng }
    if (hits.length === 1) {
      const [hit] = hits
      void this.openRecord(hit.layerId, hit.key, at, hit.record)
      return true
    }
    this.detail = undefined
    this.chooserOpen = true
    this.card.innerHTML = '<header class="tm-head"><strong>此处的叠加记录</strong><button type="button" data-ov-card-close aria-label="关闭">×</button></header>'
    const list = document.createElement('div')
    list.className = 'tm-place-body'
    for (const hit of hits) {
      const spec = this.spec(hit.layerId)
      if (!spec) continue
      const record = hit.record ?? this.allRecords(spec).find((item) => item.key === hit.key)
      if (!record) continue
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'tm-ov-near-row'
      button.textContent = `${recordTitle(spec, record)} · ${spec.name}`
      button.addEventListener('click', () => void this.openRecord(hit.layerId, hit.key, at, record))
      list.append(button)
    }
    this.card.append(list)
    this.host.openDetail(this.card)
    return true
  }

  /** Time chosen on the map, even with no dated overlay loaded. */
  timelineWindow(): OverlayTimeSpan | undefined {
    const state = this.timeState()
    return this.prefs().cursor || state.layers.some((spec) => spec.source.kind !== 'openhistoricalmap') ? state.window : undefined
  }

  lookupTimeLayers(): LookupTimeLayer[] {
    if (!this.prefs().showAll) return []
    return (this.timeState()?.layers ?? []).flatMap((spec) =>
      spec.timeRange ? [{ id: spec.id, name: spec.name, span: spec.timeRange }] : [])
  }

  lookupTargetVisible(key: string): boolean {
    return this.prefs().showAll && this.specs.some((spec) => spec.visible && key.startsWith(`overlay:${spec.id}:`))
  }

  lookupArea(area: LookupArea): LookupAreaEntry[] {
    const center = area.kind === 'circle' ? area : { lat: (area.north + area.south) / 2, lng: (area.west + area.east) / 2 }
    const entries: LookupAreaEntry[] = []
    if (!this.prefs().showAll) return entries
    for (const spec of this.specs) {
      if (!spec.visible) continue
      const records = area.kind === 'circle' ? this.nearRecords(spec, area) : this.spatialRecords(spec)
      const seen = new Set<string>()
      for (const record of recordsInWindow(spec, records, undefined)) {
        if (!record.geometry || seen.has(record.key)) continue
        const geometryPart = /Polygon$/.test(record.geometry.type) ? 'fill' : /LineString$/.test(record.geometry.type) ? 'line' : 'point'
        if (spec.display.parts?.[geometryPart] === false) continue
        if (area.kind === 'view' && !geometryIntersectsBox(record.geometry, area)) continue
        const dist = geometryDistance(record.geometry, center)
        if (!Number.isFinite(dist) || area.kind === 'circle' && dist > area.radiusM) continue
        seen.add(record.key)
        const target = this.lookupTarget(spec, record, center)
        const category = spec.fields.category ? String(record.props[spec.fields.category] ?? '').trim() : ''
        const shape = /Polygon/.test(record.geometry.type) ? '区域' : /LineString/.test(record.geometry.type) ? '道路' : '地点'
        const claims = { P31: [category || shape] }
        entries.push({ id: target.key, target, label: target.label, lat: target.lat, lng: target.lng, dist: Number.isFinite(dist) ? dist : 0,
          span: record.time, claims, rows: target.localRows })
      }
    }
    return entries
  }

  private lookupTarget(spec: OverlaySpec, record: OverlayRecord, at: LatLng): LookupTarget {
    const target = recordTarget(spec, record, at)
    const start = record.time && Number.isFinite(record.time.start) ? String(record.props.start_date || isoOfDecimal(record.time.start) || '') : undefined
    const end = record.time && Number.isFinite(record.time.end) ? String(record.props.end_date || isoOfDecimal(record.time.end - 1e-8) || '') : undefined
    const source = Object.entries(record.props).find(([key, value]) => /^(source(?:_?url)?|来源|出处)$/i.test(key) && typeof value === 'string' && /^https?:\/\//i.test(value))?.[1]
    const localRows: LookupRow[] = shownFields(spec, record.props, 'detail', spec.columns).flatMap(([name, value]) => {
      if (!value || webUrl(value) || /^(name|id|category|start_date|end_date|source(?:_?url)?|来源|出处|qid|wikidata(?:_id)?|wikipedia|lat|lon|lng|latitude|longitude)$/i.test(name)) return []
      return [{ kind: '叠加层记录', propLabel: name, value, ...(start ? { start } : {}), ...(end ? { end } : {}),
        ...(typeof source === 'string' ? { sourceUrl: source } : {}) }]
    })
    if (!localRows.length && record.time) {
      localRows.push({ kind: '存续时间', value: '', ...(start ? { start } : {}), ...(end ? { end } : {}) })
    }
    const sourceLinks = this.recordLinks(spec, record.props)
    return { ...target, ...(sourceLinks.length ? { sourceLinks } : {}), localRows }
  }

  destroy(): void {
    this.nearbyAbort.abort()
    if (this.nearbyTimer !== undefined) window.clearTimeout(this.nearbyTimer)
    for (const loader of this.loaders.values()) loader.disable()
    this.bottomObserver?.disconnect()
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
      const table = await readOverlayFile(blob, spec.source.fileName, { format: spec.source.type, part: spec.source.part })
      this.tables.set(spec.id, table)
      this.fileRecords.set(spec.id, tableRecords(table, spec.fields, spec.time))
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
      maxLevel: onlineAdapter(spec)?.maxTileLevel?.(spec),
      fetchTile: (_tile, bbox, signal) => {
        const current = this.spec(spec.id)!
        return onlineAdapter(current)!.fetchTile(current, {
          bbox,
          window: layerHasTime(current) && !onlineAdapter(current)?.filterTimeLocally ? this.timelineWindow() : undefined,
          limit: current.display.perTileLimit,
          signal,
        })
      },
      onUpdate: (_records, status) => {
        const overview = spec.source.kind === 'openhistoricalmap'
        this.loadStatus.set(spec.id, overview && status.state === 'zoom'
          ? `历史瓦片 · 放大到 ${status.minZoom} 级加载详细资料` : loaderText(status))
        this.draw(spec.id)
        this.renderMeta(spec.id)
        this.host.timeChanged?.()
      },
    })
    this.loaders.set(spec.id, loader)
    return loader
  }

  private allRecords(spec: OverlaySpec): OverlayRecord[] {
    return spec.source.kind === 'file' ? this.fileRecords.get(spec.id) ?? [] : this.loaders.get(spec.id)?.list() ?? []
  }

  private spatialRecords(spec: OverlaySpec): OverlayRecord[] {
    const details = this.allRecords(spec)
    if (spec.source.kind !== 'openhistoricalmap') return details
    const detailed = new Map(details.map((record) => [record.key, record]))
    const tiles = this.renderer.ohmRecords(spec.id).filter((record) => {
      const detail = detailed.get(record.key)
      return !detail || /Polygon$/.test(record.geometry?.type ?? '') && !/Polygon$/.test(detail.geometry?.type ?? '')
    })
    const polygonKeys = new Set(tiles.filter((record) => /Polygon$/.test(record.geometry?.type ?? '')).map((record) => record.key))
    return [...tiles.filter((record) => !polygonKeys.has(record.key) || /Polygon$/.test(record.geometry?.type ?? '')),
      ...details.filter((record) => !polygonKeys.has(record.key))]
  }

  private nearRecords(spec: OverlaySpec, center: LatLng, records = this.spatialRecords(spec)): OverlayRecord[] {
    if (spec.source.kind !== 'openhistoricalmap') return records
    const position = `${center.lat.toFixed(5)},${center.lng.toFixed(5)}`
    const cached = this.ohmNear.get(spec.id)
    const radius = this.host.radiusM()
    const near = records.filter(({ geometry }) => geometryDistance(geometry, center) <= radius)
    if (near.length && this.host.map()?.getBounds().contains([center.lng, center.lat])) {
      this.ohmNear.set(spec.id, { position, records: near })
      return near
    }
    return cached?.position === position ? cached.records : near
  }

  private shownRecords(spec: OverlaySpec, window = this.timelineWindow()): OverlayRecord[] {
    return recordsInWindow(spec, this.allRecords(spec), layerHasTime(spec) ? window : undefined)
  }

  // ── time ───────────────────────────────────────────────────────────────────

  private timeState(): TimeState {
    const prefs = this.prefs()
    const layers = prefs.showAll ? this.specs.filter((spec) => spec.visible && layerHasTime(spec) && spec.timeRange) : []
    const saved = prefs.cursor
    const year = saved?.year ?? new Date().getFullYear()
    const dataRange = unionRange(layers.map((spec) => spec.timeRange!))
    const regularRange = unionRange(layers.filter((spec) => spec.source.kind !== 'openhistoricalmap').map((spec) => spec.timeRange!))
    const range = dataRange
      ? unionRange(saved ? [dataRange, cursorSpan(saved)] : [dataRange])!
      : { start: year - 50, end: year + 51 }
    const step = stepForRange(range)
    const positions = stepPositions(range, step)
    const cursor = saved ?? (regularRange ? stepPositions(regularRange, stepForRange(regularRange))[0] : { year })
    return { range, step, positions, cursor, window: cursorSpan(cursor), index: positionIndex(positions, cursor), layers }
  }

  /** The window used by the AI block, also for time layers that are not shown. */
  private aiWindow(): OverlayTimeSpan | undefined {
    return this.timelineWindow()
  }

  private setCursor(cursor: OverlayCursor): void {
    this.savePrefs({ cursor })
    this.afterTimeChange()
  }

  private afterTimeChange(): void {
    const key = JSON.stringify(this.timelineWindow() ?? null)
    if (key !== this.windowKey) {
      this.windowKey = key
      for (const [id, loader] of this.loaders) { const owner = this.spec(id); if (owner && layerHasTime(owner) && !onlineAdapter(owner)?.filterTimeLocally) loader.reset() }
      this.drawAll()
      this.refreshOnline()
      this.host.changed()
    }
    this.host.timeChanged?.()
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
    const time = this.timelineWindow()
    const records = this.shownRecords(spec, time)
    const bounds = spec.source.kind === 'openhistoricalmap' && this.loaders.get(id)?.status().state === 'ready'
      ? this.host.map()?.getBounds() : undefined
    const box = bounds && { west: bounds.getWest(), east: bounds.getEast(), south: bounds.getSouth(), north: bounds.getNorth() }
    const detailReady = !!box && records.some(({ geometry }) => geometry && geometryIntersectsBox(geometry, box))
    this.renderer.render(spec, records, spec.visible && this.prefs().showAll, time, detailReady)
  }

  private drawAll(): void {
    this.windowKey = JSON.stringify(this.timelineWindow() ?? null)
    for (const spec of this.specs) this.draw(spec.id)
    this.renderer.order(this.specs.map((spec) => spec.id))
    const prefs = this.prefs()
    this.renderer.applyView({ baseShow: prefs.baseShow, showAll: prefs.showAll }, this.visibleIds(), this.host.map()?.getContainer())
    this.host.timeChanged?.()
  }

  private refreshOnline(): void {
    const map = this.host.map()
    if (!map) return
    const bounds = map.getBounds()
    const box: [number, number, number, number] = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()]
    const showing = this.prefs().showAll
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

  /** Overlay layers sent to the AI, with the records of the current time window. */
  private aiLayers(): OverlayLayerContext[] {
    const prefs = this.prefs()
    if (!prefs.aiAll) return []
    const window = this.aiWindow()
    const center = this.host.position()
    const radiusM = this.host.radiusM()
    return this.specs.filter((spec) => spec.ai).map((spec) => {
      const online = !!onlineAdapter(spec)
      const spatial = this.spatialRecords(spec)
      return {
        spec,
        online,
        records: recordsInWindow(spec, spatial, window),
        ...(center && spec.source.kind === 'openhistoricalmap'
          ? { around: recordsInWindow(spec, this.nearRecords(spec, center, spatial), window) } : {}),
        ...(online && center && spec.source.kind !== 'openhistoricalmap' ? { nearby: this.nearbyFor(spec, center, radiusM, window) } : {}),
      }
    })
  }

  /** Overlay lines for the AI block: nearby sections, per-leg sections, picked records. */
  contextParts(): OverlayContextParts {
    const prefs = this.prefs()
    const layers = this.aiLayers()
    const limits = this.host.limits()
    const timeLabel = this.timelineWindow() ? cursorLabel(this.timeState().cursor) : undefined
    const picks = prefs.aiAll ? prefs.picks.flatMap((pick) => {
      const spec = this.spec(pick.layerId)
      if (!spec) return []
      const row = /^row:(\d+)$/.exec(pick.key)?.[1]
      return [{ layer: spec, label: pick.label, props: pick.props, note: globalNote(overlayNoteKey(spec, { key: pick.key, row: row ? Number(row) : undefined })) }]
    }) : []
    return {
      nearby: overlayNearbyLines(layers, this.host.position(), this.host.radiusM(), limits, timeLabel, this.aiWindow()),
      leg: (plan, index) => overlayLegLines(layers, legPath(plan, index), this.host.corridorM(), limits),
      tail: [...overlayPickLines(picks), ...lookupLines(this.host.lookupPicks?.() ?? prefs.lookupPicks)],
    }
  }

  /** Is the real map itself sent to the AI (the "base" row)? */
  baseAI(): boolean {
    return this.prefs().baseAI
  }

  /** Sections for the inspector's "nearby" tab: one per shown layer, nearest first. */
  nearbySections(): HTMLElement[] {
    const prefs = this.prefs()
    const center = this.host.position()
    if (!prefs.showAll || !center) return []
    const limits = this.host.limits()
    const radiusM = this.host.radiusM()
    const sections: HTMLElement[] = []
    for (const spec of this.specs.filter((item) => item.visible)) {
      const records = recordsInWindow(spec, this.nearRecords(spec, center), this.timelineWindow())
      const areas = shapesContaining(records, center).map((record) => ({ record, distance: 0, direction: '所在区域' }))
      const roads = linesWithin(records, center, radiusM).map(({ record, distance }) => ({ record, distance, direction: '附近线路' }))
      const near = [...areas, ...pointsWithin(records, center, radiusM), ...roads]
        .filter((item, index, all) => all.findIndex((candidate) => candidate.record.key === item.record.key) === index)
      const online = !!onlineAdapter(spec)
      const server = online ? this.nearby.get(spec.id)?.value : undefined
      const total = server && typeof server === 'object' ? server.total : near.length
      if (!total && !near.length) continue
      const max = spec.display.nearbyMax ?? limits.nearbyMax
      const section = document.createElement('section')
      section.className = 'tm-ov-near'
      const cursor = layerHasTime(spec) ? this.timeState()?.cursor : undefined
      section.innerHTML = `<div class="tm-ov-near-head"><span>${esc(spec.name)}${cursor ? `（${esc(cursorLabel(cursor))}）` : ''}</span><span>${total.toLocaleString()} 条</span></div>`
      for (const { record, distance, direction } of near.slice(0, max)) {
        const row = document.createElement('button')
        row.type = 'button'
        row.className = 'tm-ov-near-row'
        row.dataset.ovLayer = spec.id
        row.dataset.ovKey = record.key
        row.innerHTML = `<span class="tm-ov-near-title">${esc(recordTitle(spec, record))}</span>
          <span class="tm-ov-near-meta">${esc([...shownFields(spec, record.props, 'list').map(([label, value]) => `${label} ${value}`), `${direction}${distance ? ` · ${formatDistance(distance)}` : ''}`].join(' · '))}</span>`
        row.addEventListener('click', () => {
          if (record.geometry?.type === 'Point') this.host.flyTo(record.geometry.coordinates[0], record.geometry.coordinates[1])
          this.showDetail({ layerId: spec.id, record, at: center })
        })
        section.append(row)
      }
      sections.push(section)
    }
    return sections
  }

  /** Service-side counts; fetched in the background, a moment after the inputs settle. */
  private nearbyFor(spec: OverlaySpec, center: LatLng, radiusM: number, window: OverlayTimeSpan | undefined): NearbyResult | 'loading' | 'unavailable' {
    const adapter = onlineAdapter(spec)
    if (!adapter?.nearby) return 'unavailable'
    const key = JSON.stringify([center.lat.toFixed(5), center.lng.toFixed(5), Math.round(radiusM), layerHasTime(spec) ? window : null, spec.fields.category, spec.updatedAt])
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
    if (!this.panel.hidden) this.panelFolded = false
    this.renderPanel()
    this.renderButton()
  }

  private renderButton(): void {
    if (!this.button) return
    const shown = this.prefs().showAll ? this.specs.filter((spec) => spec.visible).length : 0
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
      if (layerHasTime(spec)) parts.push(`当前时间段 ${this.shownRecords(spec).filter((r) => r.geometry).length.toLocaleString()} 行`)
      if (located < records.length) parts.push(`${(records.length - located).toLocaleString()} 行缺坐标`)
      if (status) parts.push(status)
      return parts.join(' · ')
    }
    const label = SOURCE_KINDS[spec.source.kind]?.label ?? spec.source.kind
    const parts = [`在线 · ${label}`]
    if (spec.timeRange) parts.push(spanLabel(spec.timeRange))
    parts.push(spec.visible ? status ?? '等待地图' : '地图上已关，不取数据')
    return parts.join(' · ')
  }

  private renderMeta(id: string): void {
    const element = this.panel?.querySelector<HTMLElement>(`[data-ov-meta="${CSS.escape(id)}"]`)
    const spec = this.spec(id)
    if (element && spec) element.textContent = this.metaText(spec)
    this.renderButton()
  }

  /** A labelled on/off switch; off is greyed out. */
  private switchButton(kind: 'show' | 'ai', on: boolean, id?: string, disabled = false): string {
    const label = kind === 'show' ? '显示' : '给 AI'
    return `<button type="button" class="tm-ov-switch${on ? ' on' : ''}" data-ov-switch="${kind}"${id ? ` data-ov-for="${esc(id)}"` : ''} aria-pressed="${on}"${disabled ? ' disabled' : ''} title="${kind === 'show' ? '在地图上显示' : '发给 AI'}">${label} ${on ? '✓' : '—'}</button>`
  }

  private renderPanel(): void {
    if (!this.panel || this.panel.hidden) { this.renderButton(); return }
    const prefs = this.prefs()
    const ordered = [...this.specs].reverse()
    const rows = ordered.map((spec) => {
      const online = !!onlineAdapter(spec)
      const open = this.expanded.has(spec.id)
      const menu = this.menuFor === spec.id
      const geometries = new Set(open ? this.allRecords(spec).map((record) => record.geometry?.type) : [])
      const parts: Array<[OverlayGeometryPart, string]> = [
        ['fill', '区域填色'], ['line', '边界与线路'], ['point', '地点'],
      ]
      const shownParts = spec.source.kind === 'openhistoricalmap' ? parts : parts.filter(([part]) => {
        const type = part === 'fill' ? 'Polygon' : part === 'line' ? 'LineString' : 'Point'
        return geometries.has(type as import('geojson').Geometry['type']) || geometries.has(`Multi${type}` as import('geojson').Geometry['type'])
      })
      const legend = open ? this.renderer.legend(spec.id) : []
      const [from, to] = spec.timeRange ? rangeText(spec.timeRange) : ['', '']
      const limits = this.host.limits()
      return `<li class="tm-ov-item${open ? ' open' : ''}" draggable="true" data-ov-id="${esc(spec.id)}">
        <div class="tm-ov-line">
          <button type="button" class="tm-ov-caret" data-ov-do="expand" aria-expanded="${open}" title="${open ? '收起设置' : '展开设置'}">${open ? '▾' : '▸'}</button>
          ${this.renaming === spec.id
            ? `<input class="tm-ov-rename" data-ov-rename value="${esc(spec.name)}">`
            : `<span class="tm-ov-name" title="${esc(spec.name)}">${esc(spec.name)}</span>`}
          <span class="tm-ov-kind">${online ? '在线' : '本地'}</span>
          ${this.switchButton('show', spec.visible, spec.id, !prefs.showAll)}
          ${this.switchButton('ai', spec.ai, spec.id, !prefs.aiAll)}
          <button type="button" data-ov-menu aria-expanded="${menu}" title="更多">⋯</button>
        </div>
        ${menu ? `<div class="tm-ov-menu" role="menu">
          <button type="button" data-ov-do="only-show">只在地图上显示这一层</button>
          <button type="button" data-ov-do="only-ai">只把这一层给 AI</button>
          <button type="button" data-ov-do="rename">重命名</button>
          <button type="button" data-ov-do="fields">${online ? '设置与字段' : '字段与列的用途'}</button>
          ${online ? '' : '<button type="button" data-ov-do="table">数据表</button>'}
          <button type="button" data-ov-do="export">导出</button>
          <button type="button" data-ov-do="delete" class="danger">删除</button>
        </div>` : ''}
        ${this.deleting === spec.id ? `<div class="tm-ov-confirm">删除这一层？（笔记保留）<button type="button" data-ov-do="delete-yes">删除</button><button type="button" data-ov-do="delete-no">取消</button></div>` : ''}
        ${open ? `<div class="tm-ov-settings">
          ${shownParts.some(([part]) => part === 'point') && spec.source.kind !== 'openhistoricalmap' ? `<label>显示方式 <select data-ov-mode>${MODE_LABELS.map(([value, label]) => `<option value="${value}"${value === spec.display.mode ? ' selected' : ''}>${label}</option>`).join('')}</select></label>` : ''}
          ${shownParts.length ? `<div class="tm-ov-geometry-parts">${shownParts.map(([part, label]) =>
            `<label class="tm-ov-check"><input type="checkbox" data-ov-part="${part}" ${spec.display.parts?.[part] !== false ? 'checked' : ''}> ${label}</label>`).join('')}</div>` : ''}
          <label>透明度 <input type="range" min="0.1" max="1" step="0.05" value="${spec.display.opacity}" data-ov-opacity> <span>${Math.round(spec.display.opacity * 100)}%</span></label>
          ${spec.display.mode === 'heat' ? `<label>热力半径 <input type="range" min="5" max="60" step="1" value="${spec.display.heatRadius}" data-ov-radius></label>` : ''}
          ${layerHasTime(spec) ? `<label>${timeModeOf(spec) === 'fixed' ? '这一层的时段' : '时间范围'} <input data-ov-range="start" value="${esc(from)}"> ～ <input data-ov-range="end" value="${esc(to)}"></label>` : ''}
          <label>时间 <span class="tm-ov-muted">${esc(TIME_MODES.find(([mode]) => mode === timeModeOf(spec))?.[1] ?? '')}（在“字段与列的用途”里改）</span></label>
          ${layerHasTime(spec) && timeModeOf(spec) !== 'fixed' ? `<label>没有时间的记录 <select data-ov-undated><option value="show"${(spec.time?.undated ?? 'show') === 'show' ? ' selected' : ''}>显示</option><option value="hide"${spec.time?.undated === 'hide' ? ' selected' : ''}>隐藏</option></select></label>` : ''}
          <label class="tm-ov-check"><input type="checkbox" data-ov-labels${spec.display.labels ? ' checked' : ''}> 名字标签</label>
          <label>标题模板 <input data-ov-template="title" value="${esc(spec.templates?.title ?? '')}" placeholder="${esc(templateHint(spec))}"></label>
          <label>AI 一行模板 <input data-ov-template="ai" value="${esc(spec.templates?.ai ?? '')}" placeholder="${esc(templateHint(spec))}"></label>
          <label>附近最多列 <input type="number" min="0" max="50" data-ov-cap="nearbyMax" value="${spec.display.nearbyMax ?? ''}" placeholder="${limits.nearbyMax}"> 条</label>
          <label>行程每段最多列 <input type="number" min="0" max="50" data-ov-cap="routeMax" value="${spec.display.routeMax ?? ''}" placeholder="${limits.routeMax}"> 条</label>
          <span class="tm-ov-order">上下顺序 <button type="button" data-ov-do="up" title="上移（画在更上面）">▲</button><button type="button" data-ov-do="down" title="下移">▼</button></span>
          <div class="tm-ov-meta" data-ov-meta="${esc(spec.id)}">${esc(this.metaText(spec))}</div>
          ${legend.length ? `<div class="tm-ov-legend">${legend.slice(0, 40).map(([name, color]) =>
            `<span><i style="background:${esc(color)}"></i>${esc(name || '(空)')}</span>`).join('')}${legend.length > 40 ? `<span>…共 ${legend.length} 类</span>` : ''}</div>` : ''}
        </div>` : ''}
      </li>`
    }).join('')
    this.panel.classList.toggle('folded', this.panelFolded)
    this.panel.innerHTML = `
      <header class="tm-head"><strong data-ov-do="unfold">叠加层</strong><div class="tm-head-actions">
        <button type="button" data-ov-do="fold" title="${this.panelFolded ? '展开' : '收起'}">${this.panelFolded ? '展开' : '收起'}</button>
        <button type="button" data-ov-close title="关闭">×</button></div></header>
      <div class="tm-ov-panel-body">
        <div class="tm-ov-base">
          <span class="tm-ov-name">基础现实数据（当前世界）</span>
          ${this.switchButton('show', prefs.baseShow)}
          ${this.switchButton('ai', prefs.baseAI)}
        </div>
        ${!prefs.showAll || !prefs.aiAll ? `<p class="tm-ov-muted tm-ov-pad">${!prefs.showAll ? '扩展设置里“显示叠加层”总开关已关，叠加层都不画。' : ''}${!prefs.aiAll ? '扩展设置里“叠加层发给 AI”总开关已关。' : ''}</p>` : ''}
        <ul class="tm-ov-list">${rows || '<li class="tm-ov-empty">还没有叠加层。导入本地文件，或添加在线数据。</li>'}</ul>
        <footer class="tm-ov-actions"><button type="button" data-ov-add="file">+ 本地文件</button><button type="button" data-ov-add="online">+ 在线数据</button></footer>
      </div>`
    this.panel.querySelector<HTMLInputElement>('[data-ov-rename]')?.focus()
    this.renderButton()
  }

  private itemId(target: EventTarget | null): string | undefined {
    return (target as HTMLElement | null)?.closest('[data-ov-id]')?.getAttribute('data-ov-id') ?? undefined
  }

  /** File layer: rebuild records after the time settings changed (fixed span, mode). */
  private rebuildRecords(id: string): void {
    const spec = this.spec(id)
    const table = this.tables.get(id)
    if (spec && table) this.fileRecords.set(id, tableRecords(table, spec.fields, spec.time))
    this.drawAll()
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
    }
    this.host.changed()
  }

  /** Flip one switch: a layer's, or the base row's (stored in the global settings). */
  private async toggleSwitch(kind: 'show' | 'ai', id: string | undefined): Promise<void> {
    if (!id) {
      const prefs = this.prefs()
      this.savePrefs(kind === 'show' ? { baseShow: !prefs.baseShow } : { baseAI: !prefs.baseAI })
      this.drawAll()
      this.host.changed()
      this.renderPanel()
      return
    }
    const spec = this.spec(id)
    if (!spec) return
    await this.updateSpec(id, kind === 'show' ? { visible: !spec.visible } : { ai: !spec.ai }, kind === 'show')
    if (kind === 'show') this.afterTimeChange()
    this.renderPanel()
  }

  /** One-off actions: switch everything else off once; nothing stays locked. */
  private async onlyThis(id: string, kind: 'show' | 'ai'): Promise<void> {
    this.savePrefs(kind === 'show' ? { baseShow: false } : { baseAI: false })
    const changed = this.specs.map((spec) => ({ ...spec, ...(kind === 'show' ? { visible: spec.id === id } : { ai: spec.id === id }), updatedAt: Date.now() }))
    this.specs = changed
    await saveOverlays(changed)
    this.drawAll()
    this.refreshOnline()
    this.afterTimeChange()
    this.host.changed()
  }

  private async move(id: string, step: 1 | -1): Promise<void> {
    const index = this.specs.findIndex((spec) => spec.id === id)
    const target = index + step
    if (index < 0 || target < 0 || target >= this.specs.length) return
    const list = [...this.specs]
    ;[list[index], list[target]] = [list[target], list[index]]
    this.specs = list.map((spec, order) => ({ ...spec, order }))
    await saveOverlays(this.specs)
    this.renderer.order(this.specs.map((spec) => spec.id))
    this.renderPanel()
  }

  private async onPanelClick(event: MouseEvent): Promise<void> {
    const target = event.target as HTMLElement
    if (target.closest('[data-ov-close]')) { this.togglePanel(false); return }
    const fold = target.closest('[data-ov-do=fold],[data-ov-do=unfold]')
    if (fold && (fold.getAttribute('data-ov-do') === 'fold' || this.panelFolded)) {
      this.panelFolded = !this.panelFolded
      this.renderPanel()
      return
    }
    const add = target.closest('[data-ov-add]')?.getAttribute('data-ov-add')
    if (add === 'file') { this.fileInput.click(); return }
    if (add === 'online') { await this.addOnline(); return }
    const switchEl = target.closest('[data-ov-switch]') as HTMLElement | null
    if (switchEl) {
      await this.toggleSwitch(switchEl.getAttribute('data-ov-switch') as 'show' | 'ai', switchEl.getAttribute('data-ov-for') ?? undefined)
      return
    }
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
    if (action === 'expand') {
      if (this.expanded.has(id)) this.expanded.delete(id)
      else this.expanded.add(id)
      saveExpanded(this.expanded)
      this.renderPanel()
      return
    }
    this.menuFor = undefined
    if (action === 'only-show') await this.onlyThis(id, 'show')
    if (action === 'only-ai') await this.onlyThis(id, 'ai')
    if (action === 'rename') this.renaming = id
    if (action === 'fields') await this.editFields(spec)
    if (action === 'table') this.openTable(spec)
    if (action === 'export') await this.exportLayer(spec)
    if (action === 'delete') this.deleting = id
    if (action === 'delete-no') this.deleting = undefined
    if (action === 'delete-yes') { await this.removeLayer(id); return }
    if (action === 'up') { await this.move(id, 1); return }
    if (action === 'down') { await this.move(id, -1); return }
    this.renderPanel()
  }

  private onPanelChange(event: Event): void {
    const target = event.target as HTMLInputElement
    const id = this.itemId(target)
    const spec = id ? this.spec(id) : undefined
    if (!spec) return
    if (target.matches('[data-ov-part]')) {
      const part = target.getAttribute('data-ov-part') as OverlayGeometryPart
      void this.updateSpec(spec.id, { display: { ...spec.display, parts: { ...spec.display.parts, [part]: target.checked } } })
    } else if (target.matches('[data-ov-mode]')) {
      void this.updateSpec(spec.id, { display: { ...spec.display, mode: target.value as OverlayDisplayMode } }).then(() => this.renderPanel())
    } else if (target.matches('[data-ov-opacity]')) {
      void this.updateSpec(spec.id, { display: { ...spec.display, opacity: Number(target.value) } }).then(() => this.renderPanel())
    } else if (target.matches('[data-ov-radius]')) {
      void this.updateSpec(spec.id, { display: { ...spec.display, heatRadius: Number(target.value) } })
    } else if (target.matches('[data-ov-cap]')) {
      const key = target.getAttribute('data-ov-cap') as 'nearbyMax' | 'routeMax'
      const value = target.value.trim() === '' ? undefined : Math.min(50, Math.max(0, Math.round(Number(target.value))))
      void this.updateSpec(spec.id, { display: { ...spec.display, [key]: Number.isFinite(value) ? value : undefined } }, false)
    } else if (target.matches('[data-ov-range]')) {
      const start = this.panel.querySelector<HTMLInputElement>(`[data-ov-id="${CSS.escape(spec.id)}"] [data-ov-range=start]`)?.value ?? ''
      const end = this.panel.querySelector<HTMLInputElement>(`[data-ov-id="${CSS.escape(spec.id)}"] [data-ov-range=end]`)?.value ?? ''
      const range = parseRange(start, end)
      const fixed = timeModeOf(spec) === 'fixed'
      if (range) {
        void this.updateSpec(spec.id, { timeRange: range, ...(fixed ? { time: { ...spec.time!, fixed: range } } : {}) })
          .then(() => { if (fixed) this.rebuildRecords(spec.id); this.afterTimeChange(); this.renderPanel() })
      } else this.renderPanel()
    } else if (target.matches('[data-ov-undated]')) {
      void this.updateSpec(spec.id, { time: { ...(spec.time ?? { mode: timeModeOf(spec) }), undated: target.value === 'hide' ? 'hide' : 'show' } })
    } else if (target.matches('[data-ov-labels]')) {
      void this.updateSpec(spec.id, { display: { ...spec.display, labels: target.checked } })
    } else if (target.matches('[data-ov-template]')) {
      const key = target.getAttribute('data-ov-template') as 'title' | 'ai'
      const templates = { ...spec.templates }
      if (target.value.trim()) templates[key] = target.value.trim()
      else delete templates[key]
      void this.updateSpec(spec.id, { templates }).then(() => this.renderPanel())
    } else if (target.matches('[data-ov-rename]')) {
      this.commitRename(spec.id, target.value)
    }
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
    if (name) void this.updateSpec(id, { name }, false).then(() => this.renderPanel())
    else this.renderPanel()
  }

  private onDragStart(event: DragEvent): void {
    this.dragId = this.itemId(event.target)
    event.dataTransfer?.setData('text/plain', this.dragId ?? '')
  }

  /** The list shows the top layer first; dropping on a row puts the dragged layer just above it. */
  private async onDrop(event: DragEvent): Promise<void> {
    event.preventDefault()
    const from = this.dragId
    const to = this.itemId(event.target)
    this.dragId = undefined
    if (!from || !to || from === to) return
    const list = [...this.specs]
    const moving = list.splice(list.findIndex((spec) => spec.id === from), 1)[0]
    list.splice(list.findIndex((spec) => spec.id === to) + 1, 0, moving)
    this.specs = list.map((spec, order) => ({ ...spec, order }))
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

  /** Remembered settings for the same set of columns, as a preset. */
  private async rememberedPreset(columns: string[]): Promise<FieldPreset | undefined> {
    const template = await getFieldTemplate(columnSignature(columns)).catch(() => undefined)
    return template ? { meta: template.fieldMeta, titleColumns: template.titleColumns, fields: template.fields, source: '上次导入同样列的设置' } : undefined
  }

  private async remember(spec: OverlaySpec): Promise<void> {
    if (!spec.columns.length) return
    await saveFieldTemplate(columnSignature(spec.columns), { fieldMeta: spec.fieldMeta, titleColumns: spec.titleColumns, fields: spec.fields }).catch(() => undefined)
  }

  /**
   * Files picked together (or packed in one zip). An overlay backup restores as-is; a zip
   * holding a shapefile is that shapefile; loose .shp/.dbf/.shx/.prj parts are packed into
   * one zip; otherwise the first file in a known format is the data and any JSON description
   * file next to it fills the fields. A file with several layers (TopoJSON objects, several
   * shapefiles) is imported as one overlay per layer.
   */
  private async importFiles(files: File[]): Promise<void> {
    try {
      type Candidate = { name: string; blob: Blob; format?: string }
      let candidates: Candidate[] = []
      for (const file of files) {
        if (!/\.zip$/i.test(file.name)) { candidates.push({ name: file.name, blob: file }); continue }
        const entries = (await readZip(file, { shouldRead: () => true })).filter((entry) => !entry.path.startsWith('__MACOSX/'))
        if (await isOverlayBackup(entries)) { await this.importBackup(file); return }
        const zipped = zippedFormat(entries.map((entry) => entry.path))
        if (zipped) candidates.push({ name: file.name, blob: file, format: zipped })
        else candidates = candidates.concat(entries.map((entry) => ({ name: entry.path, blob: entry.blob })))
      }
      for (const group of shapefileGroups(candidates)) {
        const blob = await writeZip(group.parts.map((part) => ({ path: part.name.split('/').pop() ?? part.name, blob: part.blob })))
        candidates = candidates.filter((candidate) => !group.parts.includes(candidate))
        candidates.push({ name: `${group.base.split('/').pop() ?? group.base}.zip`, blob, format: 'shapefile' })
      }
      candidates = candidates.filter((candidate) => candidate.format || !isShapefilePart(candidate.name))
      const description = (name: string) => /(datapackage|metadata|schema)[^/]*\.json$/i.test(name)
      let data: Candidate | undefined
      for (const candidate of candidates) {
        if (description(candidate.name)) continue
        candidate.format ??= await detectFormat(candidate.name, candidate.blob)
        if (candidate.format) { data = candidate; break }
      }
      if (!data) throw new Error(`没有找到数据文件：支持 ${acceptedExtensions().filter((e) => !['dbf', 'shx', 'prj', 'cpg', 'txt'].includes(e)).map((e) => `.${e}`).join(' ')}，或叠加层备份 .zip`)
      const fileName = data.name.split('/').pop() ?? data.name
      this.host.toast(`正在读取 ${fileName}…`)
      const tables = await readOverlayParts(data.blob, fileName, { format: data.format })
      let descriptions: FieldPreset | undefined
      for (const item of candidates.filter((entry) => entry !== data && /\.json$/i.test(entry.name))) {
        let json: unknown
        try { json = JSON.parse(await item.blob.text()) } catch { continue }
        for (const reader of DESCRIPTION_READERS) {
          const found = reader.read(json, fileName)
          if (found) { descriptions = { descriptions: found, source: reader.label }; break }
        }
        if (descriptions) break
      }
      for (const table of tables) await this.importTable(table, fileName, data.blob, descriptions)
    } catch (error) {
      this.host.toast(`导入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Field step and save for one table (one layer of a file). */
  private async importTable(table: ParsedTable, fileName: string, blob: Blob, descriptions?: FieldPreset): Promise<void> {
    const preset = descriptions ?? (await this.rememberedPreset(table.columns))
    const prefs = this.prefs()
    const spec = await fileFieldsDialog(this.dialogHost(), {
      table, fileName, bytes: blob.size, preset, defaults: { visible: prefs.defaultShow, ai: prefs.defaultAI },
      ...(table.part ? { layerName: `${fileName.replace(/\.[^.]+$/, '')} · ${table.part}` } : {}),
    })
    if (!spec) return
    spec.order = this.nextOrder()
    await saveOverlay(spec, blob)
    await this.remember(spec)
    this.specs.push(spec)
    this.tables.set(spec.id, table)
    this.fileRecords.set(spec.id, tableRecords(table, spec.fields, spec.time))
    this.afterAdd(spec)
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
    const prefs = this.prefs()
    const spec = await onlineDialog(this.dialogHost(), undefined, {
      defaults: { visible: prefs.defaultShow, ai: prefs.defaultAI },
      findPreset: (columns) => this.rememberedPreset(columns),
    })
    if (!spec) return
    if (spec.source.kind === 'openhistoricalmap' && this.specs.some((layer) => layer.source.kind === 'openhistoricalmap')) {
      this.host.toast('已经添加了 OpenHistoricalMap')
      return
    }
    spec.order = this.nextOrder()
    await saveOverlay(spec)
    await this.remember(spec)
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
      if (next) this.fileRecords.set(spec.id, tableRecords(table, next.fields, next.time))
    } else if (spec.source.kind === 'openhistoricalmap') {
      this.host.toast('OpenHistoricalMap 的日期和名称字段已配置，可在本层设置里调整显示和时间范围')
      return
    } else if (spec.source.kind === 'wikidata-query') {
      this.host.toast('这层来自检索结果：查询内容在检索预设里改；显示、时间、标题在这层的设置里改')
      return
    } else {
      next = await onlineDialog(this.dialogHost(), spec)
      if (next) this.loaders.get(spec.id)?.reset()
    }
    if (!next) return
    this.nearby.delete(spec.id)
    await this.updateSpec(spec.id, next)
    await this.remember(next)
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
    this.ohmNear.delete(id)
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

  /**
   * The bottom floating area holds one thing at a time. While the itinerary shelf is open
   * (or the user folded the bar), the time bar becomes a small button in the top row.
   */
  private renderTime(): void {
    if (!this.timeBar) return
    const state = this.timeState()
    const shell = this.host.shell()
    const hasSelection = !!this.timelineWindow()
    const folded = this.timeFolded || this.host.routeShelfOpen()
    this.timeChip.hidden = !folded
    this.timeChip.textContent = hasSelection ? `时间 ${cursorLabel(state.cursor)}` : '时间轴'
    this.timeBar.hidden = folded
    shell?.classList.toggle('tm-ov-has-time', !folded)
    if (folded) return
    const { cursor, step, range, positions, index, layers } = state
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
    this.timeBar.innerHTML = `
      <div class="tm-ov-time-body">
        <div class="tm-ov-time-fields">
          <strong>时间</strong>
          <select data-ov-era>${option(0, '公元', !bce)}${option(1, '公元前', bce)}</select>
          <input type="number" min="1" step="1" data-ov-year value="${shownYear}"> 年
          <select data-ov-month>${option('', '—', cursor.month === undefined)}${Array.from({ length: 12 }, (_, i) => option(i + 1, String(i + 1), cursor.month === i + 1)).join('')}</select> 月
          <select data-ov-day${cursor.month === undefined ? ' disabled' : ''}>${option('', '—', cursor.day === undefined)}${Array.from({ length: days }, (_, i) => option(i + 1, String(i + 1), cursor.day === i + 1)).join('')}</select> 日
          <span class="tm-ov-time-names">${esc(layers.map((spec) => spec.name).join(' · '))}</span>
          ${!hasSelection ? '<button type="button" data-ov-time-use>使用此时间</button>' : ''}
          <button type="button" class="tm-ov-time-fold" data-ov-time-fold title="收起成按钮">收起</button>
        </div>
        <input type="range" min="0" max="${positions.length - 1}" step="1" value="${index}" data-ov-slider aria-label="时间，每格 ${esc(stepLabel(step))}">
        <div class="tm-ov-time-ends"><span>${esc(spanLabel({ start: range.start, end: range.start + 1e-6 }))}</span><span>每格 ${esc(stepLabel(step))} · 显示 <b data-ov-window>${hasSelection ? esc(cursorLabel(cursor)) : '未选时间'}</b></span><span>${esc(spanLabel({ start: range.end - 1e-6, end: range.end }))}</span></div>
        ${bands}
      </div>`
  }

  private foldTime(): void {
    this.timeFolded = true
    this.renderTime()
  }

  /** Bring the time bar back; it takes the bottom area from the itinerary shelf. */
  private unfoldTime(): void {
    this.timeFolded = false
    if (this.host.routeShelfOpen()) this.host.closeRouteShelf()
    this.renderTime()
  }

  /** The global switches changed in the extension settings. */
  prefsChanged(): void {
    this.drawAll()
    this.refreshOnline()
    this.renderTime()
    this.renderPanel()
    this.host.timeChanged?.()
  }

  /** Called when the itinerary shelf opens or closes. */
  routeShelfChanged(): void {
    if (!this.host.routeShelfOpen()) this.timeFolded = false
    this.renderTime()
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
      const position = state.positions[Number((target as HTMLInputElement).value)]
      if (position) this.setCursor(position)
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
    const cursor = state.positions[Number(target.value)]
    if (!cursor) return
    const shown = this.timeBar.querySelector('[data-ov-window]')
    if (shown) shown.textContent = cursorLabel(cursor)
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

  placeRecords(at: LatLng, radiusM: number): Array<{ layerId: string; key: string; label: string }> {
    const result: Array<{ layerId: string; key: string; label: string }> = []
    if (!this.prefs().showAll) return result
    for (const spec of this.specs) {
      if (!spec.visible) continue
      const records = recordsInWindow(spec, this.spatialRecords(spec), this.timelineWindow())
      const near = [...shapesContaining(records, at), ...pointsWithin(records, at, radiusM).map(({ record }) => record)]
      for (const record of near) result.push({ layerId: spec.id, key: record.key, label: `${recordTitle(spec, record)} · ${spec.name}` })
    }
    return result.filter((row, index) => result.findIndex((item) => item.layerId === row.layerId && item.key === row.key) === index)
  }

  openPlaceRecord(layerId: string, key: string, at: LatLng): void {
    void this.openRecord(layerId, key, at)
  }

  private async openRecord(layerId: string, key: string, at?: LatLng, overview?: OverlayRecord): Promise<void> {
    const spec = this.spec(layerId)
    const record = spec ? this.allRecords(spec).find((item) => item.key === key) ?? overview ?? this.ohmNear.get(spec.id)?.records.find((item) => item.key === key)
      ?? (spec.source.kind === 'openhistoricalmap' ? this.renderer.ohmRecords(spec.id).find((item) => item.key === key) : undefined) : undefined
    if (!spec || !record) return
    this.showDetail({ layerId, record, at })
  }

  private showDetail(detail: Detail): void {
    const spec = this.spec(detail.layerId)
    if (!spec) return
    const adapter = onlineAdapter(spec)
    this.chooserOpen = false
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

  /** Close the record details in the inspector (also called when the host shows something else). */
  closeCard(): void {
    if (!this.detail && !this.chooserOpen) return
    this.chooserOpen = false
    this.detail = undefined
    this.host.closeDetail(this.card)
  }

  private detailProps(detail: Detail): Record<string, unknown> {
    return detail.full ?? detail.record.props
  }

  private recordLinks(spec: OverlaySpec, props: Record<string, unknown>): Array<{ label: string; url: string }> {
    const links = new Map<string, string>()
    for (const [key, value] of Object.entries(props)) {
      const url = typeof value === 'string' ? webUrl(value) : undefined
      if (url && !links.has(url)) links.set(url, key === 'source_url' ? '来源记录' : spec.fieldMeta?.[key]?.label ?? key)
    }
    const target = recordTarget(spec, { key: '', geometry: null, props }, { lat: 0, lng: 0 })
    const wikipedia = wikipediaPageOf(target.wikipedia)
    if (wikipedia) links.set(`https://${wikipedia.lang}.wikipedia.org/wiki/${encodeURIComponent(wikipedia.title)}`, '维基百科')
    if (target.wikidata) links.set(`https://www.wikidata.org/wiki/${target.wikidata}`, 'Wikidata')
    return [...links].map(([url, label]) => ({ label, url }))
  }

  /** Record details in the right-hand inspector, laid out like place details. */
  private renderCard(): void {
    const detail = this.detail
    const spec = detail ? this.spec(detail.layerId) : undefined
    if (!detail || !spec) { this.closeCard(); return }
    const props = this.detailProps(detail)
    const columns = spec.source.kind === 'file' ? spec.columns : Object.keys(props)
    const noteKey = overlayNoteKey(spec, detail.record)
    const picked = this.prefs().picks.some((pick) => pick.layerId === spec.id && pick.key === detail.record.key)
    const time = detail.record.time ? timeText(detail.record.time) : undefined
    const point = detail.record.geometry?.type === 'Point'
    const rows = shownFields({ ...spec, columns }, props, 'detail', columns)
    const links = this.recordLinks(spec, props)
    this.card.innerHTML = `
      <header class="tm-head"><strong>${esc(recordTitle(spec, { ...detail.record, props }))}</strong>
        <div class="tm-head-actions"><button type="button" data-ov-card-close title="关闭">×</button></div></header>
      <div class="tm-place-body">
        <div class="tm-place-detail-meta">${esc(spec.name)}${detail.record.row !== undefined ? ` · 第 ${detail.record.row} 行` : ''}${time ? ` · ${esc(time)}` : ''}</div>
        ${point ? '<div class="tm-place-actions"><button type="button" data-ov-card-center>居中</button></div>' : ''}
        <h4>来源资料</h4>
        ${detail.loading ? '<p class="tm-ov-muted">正在取整条记录…</p>' : ''}
        ${detail.error ? `<p class="tm-ov-warn">${esc(detail.error)}</p>` : ''}
        <table class="tm-ov-fields">${rows.filter(([, value]) => !webUrl(value)).map(([label, value]) => `<tr><th>${esc(label)}</th><td>${esc(value)}</td></tr>`).join('')}</table>
        <h4>链接</h4>
        ${links.length ? `<ul class="tm-source-links">${links.map(({ label, url }) => `<li><a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(label)} ↗</a></li>`).join('')}</ul>` : '<p class="tm-ov-muted">暂无链接</p>'}
        <div class="tm-place-note"><label>我的笔记</label>
          <textarea data-ov-note data-ov-note-key="${esc(noteKey)}" placeholder="写下这条记录的笔记…">${esc(globalNote(noteKey) ?? '')}</textarea></div>
        <label class="tm-ov-pick"><input type="checkbox" data-ov-pick${picked ? ' checked' : ''}${detail.loading ? ' disabled' : ''}> 给 AI（这一条勾了“给 AI”的列和笔记）</label>
      </div>`
    const lookup = this.host.lookupDetail?.(() => this.lookupTarget(spec, { ...detail.record, props: this.detailProps(detail) },
      detail.at ?? this.host.position() ?? { lat: 0, lng: 0 }))
    if (lookup) this.card.querySelector('.tm-place-body')?.append(lookup)
    this.host.openDetail(this.card)
  }

  private onCardClick(event: MouseEvent): void {
    const target = event.target as HTMLElement
    if (target.closest('[data-ov-card-close]')) { this.closeCard(); return }
    if (target.closest('[data-ov-card-center]')) {
      const geometry = this.detail?.record.geometry
      if (geometry?.type === 'Point') this.host.flyTo(geometry.coordinates[0], geometry.coordinates[1])
      return
    }
    const box = target.closest('[data-ov-pick]') as HTMLInputElement | null
    if (!box || !this.detail) return
    const spec = this.spec(this.detail.layerId)
    if (!spec) return
    const key = this.detail.record.key
    const others = this.prefs().picks.filter((pick) => !(pick.layerId === spec.id && pick.key === key))
    const props = this.detailProps(this.detail)
    this.savePrefs({ picks: box.checked ? [...others, { layerId: spec.id, key, label: recordTitle(spec, { ...this.detail.record, props }), props }] : others })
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
  if (status.state === 'disabled') return '地图上已关，不取数据'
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
