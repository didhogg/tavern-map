import type { StContext } from './types'
import type { Hoi4MapIdentity } from './hoi4-map'
import { esc } from './overlay-dialogs'
import { bridgeAddress, Hoi4V2, pointAt, type Broadcast, type Checkpoint, type Field, type Point,
  type Preferences, type Query, type Reading, type Status, type Subject, type Timing, type UpdateMode,
  type SemanticGroup, type SemanticRegion, type SemanticPartition, type SemanticBinding, type SemanticChange, type GameWindow } from './hoi4-v2'
import { bindingTitle, kinds, labelField, labelPoint, labelSubject, panelTitle, readableChange, readableReading,
  readingLines, readingTitle, readingValue, recordParts, subjectTitle, subjects as subjectKinds, titleOf, unknownGroup, type Names } from './hoi4-v2-display'
import { checkboxState, covers, directoryMatches, partitionOf, updateDecisions,
  type Comparison, type Directory, type SelectionDecision, type SelectionRule } from './hoi4-selection'

const KEY = 'tavern-map-hoi4-v2'
const LEGACY_KEY = 'tavern-map-hoi4'
const CREDENTIAL_KEY = 'tavern-map.hoi4.v2.connection'
type SourceTab = 'data' | 'broadcast'
type Tab = SourceTab | 'overlay' | 'settings'
type Scope = 'player' | 'role' | 'watch' | 'world' | string
type Auto = { scope: Scope; data: boolean; log: boolean; diff: boolean; raw: boolean; field?: string }
type QuerySelection = SelectionRule & { group?: string; mapped?: boolean }
type ScopeObject = Subject & { relations?: string[] }
type Pick = { id: string; tab: SourceTab; subject?: string; field?: string; rule?: QuerySelection }
type Prefs = Preferences & { url: string; watches: Record<string, Subject[]>; auto: Auto; maxChars: number; feedPageSize: number
  lastPoint?: { base: string; point: Point; comparison?: Comparison }
  windowInterval: 'pull' | 'hour' | 'day' | 'month'; windowStep: number; retention: Record<string, number> }
type Chat = { binding: string; location: Subject | null; enabled: boolean; picks: Pick[]; exclude: string[]; groups: QuerySelection[]; excludeGroups: QuerySelection[]; decisions?: SelectionDecision[] }
type Item = Reading | Broadcast
type List = { entries: Item[]; next?: string; through: number; loaded?: number; oldest?: number; total?: number; done: boolean }
type PanelBlock = { children: SemanticGroup[]; main: List; extended: List }
type Host = {
  context: () => StContext; open: (panel: HTMLElement) => void; close: () => void
  realityChanged?: () => void; positionObject?: () => Subject | undefined; overlay?: () => HTMLElement;
  changed: () => void; enabled: () => boolean; preview: () => void; notice: (message: string) => void
}
const scopes = [['player', '我的国家'], ['role', '地图上的我'], ['follow', '跟随游戏'], ['watch', '星标关注'], ['world', '全部对象']] as const
const tabs = [['data', '当前数据'], ['broadcast', '广播'], ['overlay', '叠加层'], ['settings', '设置']] as const
const PAGE = 150
const GROUP_PAGE = 40
const MAX_VISIBLE = 500
const PREVIEW_ITEMS = 3000
const PREVIEW_CHARS = 2_000_000
const VIEW_TRANSFER = 32 * 1024 * 1024
const limitCount = (value: number, fallback: number): number =>
  Number.isSafeInteger(value) && value > 0 ? Math.min(MAX_VISIBLE, value) : fallback
const regionPartition = (id: string): string | undefined =>
  id.startsWith('sr:') ? 'strategic_region' : id.startsWith('state:') ? 'state' : id.startsWith('province:') ? 'province' : undefined
const scopedQuery = (ids: string[]): Query => ids.length === 1 && regionPartition(ids[0])
  ? { partitionId: regionPartition(ids[0]), regionId: ids[0] } : { subjectId: ids }
const windowLabels: Record<string, string> = { complete: '有两个端点', complete_with_outside_start: '起点取自更早的采样',
  missing_endpoint: '缺少端点', no_new_sample: '窗口内没有新采样' }

const option = (value: string, label: string, current: string): string =>
  `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}</option>`
function button(action: string, text: string, id = '', disabled = false): string {
  return `<button type="button" data-hv-action="${action}" data-id="${esc(id)}"${disabled ? ' disabled' : ''}>${esc(text)}</button>`
}
const checked = (yes: boolean): string => yes ? ' checked' : ''
const isReading = (row: Item): row is Reading => 'value' in row
const emptyChat = (): Chat => ({ binding: '', location: null, enabled: false, picks: [], exclude: [], groups: [], excludeGroups: [] })
const emptyList = (): List => ({ entries: [], through: 0, done: false })
const sourceError = (error: unknown): string => error instanceof Error ? error.message : '读取失败，可重试。'

export class Hoi4Panel {
  readonly element = document.createElement('section')
  readonly button = document.createElement('button')
  private readonly prefs: Prefs
  private readonly names: Names = { fields: new Map(), subjects: new Map() }
  private api: Hoi4V2 | null = null
  private online = false
  private status: Status | null = null
  private point: Point | null = null
  private player: string | null = null
  private opened = false
  private tab: Tab = 'settings'
  private scope: Scope = 'player'
  private mappedState: Subject | null = null
  private category = 'log'
  private object: ScopeObject | null = null
  private positionObjects: ScopeObject[] = []
  private partition = 'country'
  private partitions: SemanticPartition[] = []
  private objects: ScopeObject[] = []
  private objectCursor?: string
  private objectSearch = ''
  private objectFilter = ''
  private groupSearch = ''
  private groupFilter = ''
  private groups: SemanticGroup[] = []
  private groupPath: SemanticGroup[] = []
  private readonly blocks = new Map<string, PanelBlock>()
  private readonly expanded = new Set<string>()
  private readonly directoryExpanded = new Set<string>()
  private readonly visibleRules = new Map<string, SelectionRule>()
  private readonly records = new Map<string, { row: Item; rule?: SelectionRule }>()
  private windows: GameWindow[] = []
  private windowCursor?: string
  private readonly windowAnchors = new Map<string, string>()
  private selectedWindow: GameWindow | undefined
  private lastComparison?: Comparison
  private notes = ''

  private field = ''
  private list: List = emptyList()
  private pageVisible = PAGE
  private renderedView = ''
  private readonly catalogues = new Set<string>()
  private pending = false
  private polling = false
  private notice = ''
  private connection = new AbortController()
  private viewRequest = new AbortController()
  private detailRequest = new AbortController()
  private pollTimer?: number
  private address: string
  private token = ''
  private rememberToken = false
  private savedCredential?: { base: string; token: string }
  private triedSavedConnection = false
  private connecting?: AbortController
  private editor: 'location' | 'watch' | 'field' | 'auto-field' | null = null
  private query = ''
  private results: (Subject | Field)[] = []
  private searchCursor?: string
  private detail?: { id: string; item: Item; loaded?: Broadcast; note?: string }
  private draftAuto: Auto | null = null
  private preparation?: AbortController
  private prepared?: { key: string; point: Point; text: string; count: number; previewed: boolean }
  private generating: string | null = null
  private lastContext = ''
  private readonly host: Host

  constructor(host: Host) {
    this.host = host
    const settings = host.context().extensionSettings
    const saved = settings[KEY] as Partial<Prefs> | undefined
    const old = settings[LEGACY_KEY] as { url?: string } | undefined
    this.prefs = {
      url: saved?.url ?? old?.url ?? '', timing: saved?.timing === 'A' || saved?.timing === 'C' ? saved.timing : 'B',
      updateMode: saved?.updateMode === 'manual' ? 'manual' : 'auto', watches: saved?.watches ?? {},
      auto: saved?.auto ?? { scope: 'player', data: false, log: false, diff: false, raw: false },
      maxChars: saved?.maxChars ?? 0, feedPageSize: limitCount(saved?.feedPageSize ?? PAGE, PAGE),
      windowInterval: ['hour', 'day', 'month'].includes(saved?.windowInterval ?? '') ? saved!.windowInterval! : 'pull',
      windowStep: limitCount(saved?.windowStep ?? 1, 1), retention: saved?.retention ?? {},
      lastPoint: saved?.lastPoint,
    }
    this.pageVisible = this.prefs.feedPageSize
    this.address = this.prefs.url
    try {
      const stored = JSON.parse(localStorage.getItem(CREDENTIAL_KEY) ?? 'null')
      if (typeof stored?.base === 'string' && typeof stored.token === 'string' && /^[!-~]+$/.test(stored.token)) {
        this.savedCredential = { base: bridgeAddress(stored.base), token: stored.token }
      }
    } catch { /* A blocked or damaged storage entry must not prevent a session connection. */ }
    if (!this.address && this.savedCredential) this.address = this.savedCredential.base
    this.rememberToken = !!this.credentialForAddress()
    this.button.type = 'button'
    this.button.className = 'tm-dock-button'
    this.button.textContent = '游戏监听'
    this.button.setAttribute('aria-controls', 'tm-hoi4-panel')
    this.button.setAttribute('aria-expanded', 'false')
    this.button.addEventListener('click', () => this.opened ? this.close() : this.show(this.point ? 'data' : 'settings'))
    this.element.id = 'tm-hoi4-panel'
    this.element.className = 'tm-hoi4 tm-hoi-v2'
    this.element.setAttribute('aria-label', '游戏监听 · 钢铁雄心 IV')
    this.element.innerHTML = `<header class="tm-head"><strong>钢铁雄心 IV</strong>
      <div class="tm-head-actions">${button('sync', '立即更新')}${button('close', '关闭')}</div></header>
      <div data-hv-status class="tm-hoi-status" role="status"></div>
      <div class="tm-tabs" role="tablist" aria-label="游戏监听">
      ${tabs.map(([id, label]) => `<button type="button" role="tab" data-hv-action="tab" data-id="${id}">${label}</button>`).join('')}
      </div><div class="tm-hoi-view" id="tm-hoi-view" role="tabpanel"></div>`
    this.element.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-hv-action]')
      if (!target) return
      void this.click(target.dataset.hvAction ?? '', target.dataset.id ?? '').catch((error) => this.report(error))
    })
    this.element.addEventListener('change', (event) => {
      const field = event.target as HTMLInputElement
      void this.change(field).catch((error) => this.report(error))
    })
    this.element.addEventListener('input', (event) => {
      const field = event.target as HTMLInputElement
      if (field.dataset.hvSetting === 'address') {
        const before = this.address
        this.address = field.value
        if (this.connectionBase(before) !== this.connectionBase(this.address)) {
          this.connecting?.abort()
          this.token = ''
          this.rememberToken = !!this.credentialForAddress()
          const secret = this.element.querySelector<HTMLInputElement>('[data-hv-setting="token"]')
          if (secret) secret.value = ''
          const remember = this.element.querySelector<HTMLInputElement>('[data-hv-setting="remember-token"]')
          if (remember) remember.checked = this.rememberToken
        }
      }
      if (field.dataset.hvSetting === 'token') this.token = field.value
      if (field.dataset.hvSetting === 'query') this.query = field.value
      if (field.dataset.hvSetting === 'object-search') this.objectSearch = field.value
      if (field.dataset.hvSetting === 'group-search') this.groupSearch = field.value
    })
    this.element.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.stopPropagation(); if (this.detail) this.closeDetail(); else this.close(); return }
      if (event.key === 'Enter' && ['object-search', 'group-search'].includes((event.target as HTMLElement).dataset.hvSetting ?? '')) {
        event.preventDefault()
        const action = (event.target as HTMLElement).dataset.hvSetting!
        void this.click(action, '').catch((error) => this.report(error))
        return
      }
      if (event.key === 'Enter' && (event.target as HTMLElement).dataset.hvSetting === 'query') {
        event.preventDefault()
        void this.search().catch((error) => this.report(error))
      }
    })
  }

  isOpen(): boolean { return this.opened }
  sourceIdentity(): { api: Hoi4V2; point: Point; playsetId: string; mapId?: string } | undefined {
    return this.api && this.point?.semanticRevision && this.status?.playsetId && this.status.streamId === this.point.streamId
      ? { api: this.api, point: this.point, playsetId: this.status.playsetId, mapId: this.status.coverage.mapPartition?.mapId ?? undefined }
      : undefined
  }

  async openRegion(region: Subject): Promise<void> {
    if (!this.semantic()) throw new Error('请先连接支持游戏分组的 Windows 桥。')
    const partition = partitionOf(region.subjectId)
    if (this.partition !== partition) {
      this.objects = []
      this.objectCursor = undefined
      this.objectSearch = ''
      this.objectFilter = ''
    }
    this.partition = partition
    this.enterObject(region)
    this.show(this.tab === 'broadcast' ? 'broadcast' : 'data')
  }

  positionChanged(): void {
    if (this.opened && this.semantic() && this.scope === 'role' && !this.object && this.tab !== 'settings' && this.tab !== 'overlay') {
      this.enterObject(null)
      void this.load().catch((error) => this.report(error))
    }
  }

  private semantic(): boolean { return !!this.point?.semanticRevision }

  private enterObject(object: ScopeObject | null): void {
    this.object = object
    if (object) this.names.subjects.set(object.subjectId, object)
    this.groupPath = []
    this.groupSearch = ''
    this.groupFilter = ''
    this.resetView()
  }

  private show(tab: Tab): void {
    this.opened = true
    if (this.tab !== tab) this.resetView()
    this.tab = tab
    this.button.setAttribute('aria-expanded', 'true')
    this.host.open(this.element)
    this.render()
    if (tab === 'settings' && !this.api && !this.triedSavedConnection && this.credentialForAddress()) {
      void this.connect(false).catch((error) => this.report(error))
    }
    if ((tab === 'data' || tab === 'broadcast') && (!this.list.entries.length || this.semantic())) void this.load().catch((error) => this.report(error))
  }

  async openMappedState(identity: Hoi4MapIdentity, stateId: number): Promise<void> {
    const api = this.api
    const point = this.point
    if (!api || !point || !this.online) throw new Error('请先在游戏监听连接当前 HOI4 战役')
    if (this.status?.playsetId !== identity.playsetId || this.status.streamId !== point.streamId) {
      throw new Error('该州地图对应另一套游戏配置，当前战役资料无法关联')
    }
    if (!Number.isSafeInteger(stateId) || stateId < 1) throw new Error('州编号无效')
    const subjectId = 'state:' + stateId
    const request = this.viewRequest.signal
    const signal = AbortSignal.any([this.connection.signal, request, AbortSignal.timeout(15_000)])
    const page = await api.page<Subject>('/v2/subjects', { streamId: point.streamId, kind: 'state', q: subjectId, limit: 50 }, signal)
    if (request.aborted || this.api !== api || this.point !== point) return
    const subject = page.items.find((row) => row.subjectId === subjectId)
    if (!subject) throw new Error('当前战役找不到地图所标的州')
    if (this.semantic()) { await this.openRegion(subject); return }
    this.names.subjects.set(subjectId, subject)
    this.mappedState = subject
    this.scope = subjectId
    this.field = ''
    this.editor = null
    this.resetView()
    this.show('data')
  }

  close(restoreFocus = true): void {
    if (!this.opened) return
    this.opened = false
    this.button.setAttribute('aria-expanded', 'false')
    this.host.close()
    if (restoreFocus) this.button.focus()
  }

  dispose(): void {
    this.connecting?.abort()
    this.connection.abort()
    this.viewRequest.abort()
    this.detailRequest.abort()
    this.preparation?.abort()
    window.clearTimeout(this.pollTimer)
    this.element.remove()
    this.button.remove()
  }

  chatChanged(): void {
    this.invalidate()
    this.generating = null
    this.scope = 'player'
    this.enterObject(null)
    this.close(false)
    this.resetView()
  }

  clearChat(): void {
    this.invalidate()
    this.generating = null
    delete this.host.context().chatMetadata?.[KEY]
  }

  private binding(): string { return this.point && this.api ? JSON.stringify([this.api.base, this.point.streamId]) : '' }
  private chat(): Chat {
    const saved = this.host.context().chatMetadata?.[KEY] as Chat | undefined
    return saved?.binding === this.binding() && this.binding() ? saved : emptyChat()
  }
  private saveChat(patch: Partial<Chat>): void {
    const ctx = this.host.context()
    if (!ctx.chatMetadata || !this.binding()) return
    ctx.chatMetadata[KEY] = { ...this.chat(), ...patch, binding: this.binding() }
    if (ctx.saveMetadataDebounced) ctx.saveMetadataDebounced()
    else void ctx.saveMetadata?.()
    this.invalidate()
    this.updatePrompt()
  }
  private savePrefs(): void {
    const ctx = this.host.context()
    ctx.extensionSettings[KEY] = { ...this.prefs }
    ctx.saveSettingsDebounced?.()
  }

  private invalidate(): void {
    this.preparation?.abort()
    this.preparation = undefined
    this.prepared = undefined
  }

  private key(): string {
    return JSON.stringify([this.binding(), this.prefs.auto, this.prefs.maxChars, this.watches(), this.chat()])
  }

  previewText(): string {
    return this.prepared?.key === this.key() && (this.prepared.previewed || this.prepared.point === this.point) ? this.prepared.text : ''
  }
  contextText(): string {
    if (this.generating !== null) return this.generating
    return this.chat().enabled && this.online ? this.previewText() : ''
  }

  async generationStarted(quiet: boolean): Promise<void> {
    if (quiet) { this.generating ??= ''; return }
    if (!this.chat().enabled || !this.host.enabled()) return
    try {
      if (!this.online) throw new Error('Windows v2 已断线，游戏资料尚未带入。')
      if (!this.previewText()) await this.prepare()
      this.generating = this.previewText()
    } catch (error) {
      this.generating = ''
      this.report(error)
      this.host.notice(sourceError(error) + ' 本次未带入 HOI4 资料。')
    }
  }

  generationEnded(): void {
    const used = this.generating !== null && this.generating !== ''
    this.generating = null
    if (used && this.prepared) this.prepared.previewed = false
    this.updatePrompt()
  }

  private updatePrompt(): void {
    const text = this.contextText()
    if (text !== this.lastContext) {
      this.lastContext = text
      this.host.changed()
    }
  }

  private report(error: unknown): void {
    if (error instanceof DOMException && error.name === 'AbortError') return
    this.notice = sourceError(error)
    this.render()
  }

  private connectionBase(address: string): string | undefined {
    try { return bridgeAddress(address.trim()) } catch { return undefined }
  }

  private credentialForAddress(): string | undefined {
    const saved = this.savedCredential
    return saved?.base === this.connectionBase(this.address) ? saved?.token : undefined
  }

  private forgetCredential(): void {
    localStorage.removeItem(CREDENTIAL_KEY)
    this.savedCredential = undefined
    this.rememberToken = false
    this.triedSavedConnection = true
  }

  private async connect(probe: boolean): Promise<void> {
    if (this.connecting) return
    if (!probe) this.triedSavedConnection = true
    const token = this.token.trim() || this.credentialForAddress() || ''
    const api = new Hoi4V2(this.address.trim(), token)
    const attempt = new AbortController()
    this.connecting = attempt
    let status: Status
    try {
      status = await api.connect(AbortSignal.any([attempt.signal, AbortSignal.timeout(12_000)]))
      attempt.signal.throwIfAborted()
    } finally { this.connecting = undefined }
    if (probe) { this.notice = status.streamId ? 'v2 连接及认证通过。' : 'v2 连接通过，等待战役。'; this.render(); return }
    let credentialNotice = ''
    try {
      if (this.rememberToken) {
        const saved = { base: api.base, token }
        localStorage.setItem(CREDENTIAL_KEY, JSON.stringify(saved))
        this.savedCredential = saved
      } else if (this.savedCredential?.base === api.base) {
        this.forgetCredential()
      }
    } catch {
      credentialNotice = '本次连接成功，但酒馆无法更新本机保存的令牌。'
    }
    this.address = api.base
    if (this.savedCredential?.base === api.base) this.token = ''
    this.connection.abort()
    this.connection = new AbortController()
    this.api = api
    this.online = true
    this.prefs.url = api.base
    this.savePrefs()
    this.notice = ''
    this.status = status
    this.point = null
    this.host.realityChanged?.()
    this.names.fields.clear()
    this.catalogues.clear()
    this.names.subjects.clear()
    this.invalidate()
    this.resetView()
    this.tab = 'data'
    try {
      if (status.streamId) {
        const saved = this.prefs.lastPoint
        const keep = (this.prefs.updateMode === 'manual' || (this.prefs.timing === 'B' &&
          !status.coverage.pauseObservation?.automaticAvailable)) && saved?.base === api.base &&
          saved.point.streamId === status.streamId && saved.point.catalogueRevision === status.catalogueRevision &&
          saved.point.semanticRevision === status.semanticRevision &&
          saved.point.through <= status.latestSeq
        this.lastComparison = saved?.base === api.base && saved.point.streamId === status.streamId ? saved.comparison : undefined
        await this.applyPoint(keep ? saved.point : await this.selectPoint(status, true, false, this.connection.signal))
      }
      if (credentialNotice) this.notice = credentialNotice
      this.render()
    } finally { this.schedule() }
  }

  private schedule(): void {
    window.clearTimeout(this.pollTimer)
    if (!this.api) return
    this.pollTimer = window.setTimeout(() => {
      void this.poll(false).catch((error) => this.report(error)).finally(() => this.schedule())
    }, this.prefs.timing === 'A' && this.prefs.updateMode === 'auto' ? 1_000 : 2_000)
  }

  private async selectPoint(status: Status, initial: boolean, manual: boolean, signal: AbortSignal): Promise<Point | undefined> {
    const api = this.api
    if (!api || !status.streamId) return
    if (manual) {
      // /v2/update uses the bridge's shared timing setting. Change it only in response to an explicit request.
      if (status.settings.timing !== this.prefs.timing || status.settings.updateMode !== this.prefs.updateMode) {
        await api.json('/v2/settings', signal, {}, { timing: this.prefs.timing, updateMode: this.prefs.updateMode })
      }
      const update = await api.json<{ checkpoint?: Checkpoint; streamId: string; settings?: Preferences }>('/v2/update', signal, {}, {})
      if (update.streamId !== status.streamId) throw new Error('游戏刚切换了战役，请再次更新。')
      if (update.settings?.timing !== this.prefs.timing) throw new Error('Windows 的更新时机刚被改动，请再试一次。')
      if (update.checkpoint) return pointAt(status, update.checkpoint)
      status = await api.status(signal)
    }
    if (this.prefs.timing === 'A') return pointAt(status)
    if (this.prefs.timing === 'C') {
      const saved = await api.newestCheckpoint(status, 'save', signal)
      return saved ? pointAt(status, saved) : initial ? pointAt(status, undefined, true) : undefined
    }
    if (status.coverage.pauseObservation?.automaticAvailable) {
      const pause = await api.newestCheckpoint(status, 'pause', signal)
      if (pause?.source !== 'manual' && pause) return pointAt(status, pause)
    }
    if (initial) {
      const saved = await api.newestCheckpoint(status, 'save', signal)
      return saved ? { ...pointAt(status, saved), origin: 'lastSave' } : pointAt(status, undefined, true)
    }
  }

  private async poll(manual: boolean): Promise<void> {
    const api = this.api
    if (!api || this.polling) return
    const generation = this.connection.signal
    const signal = AbortSignal.any([generation, AbortSignal.timeout(15_000)])
    this.polling = true
    this.renderStatus()
    try {
      const status = await api.status(signal)
      if (generation.aborted) return
      this.status = status
      this.online = true
      if (manual || this.prefs.updateMode === 'auto') {
        const next = await this.selectPoint(status, !this.point, manual, signal)
        if (manual && this.prefs.timing === 'C' && this.point?.checkpoint === next?.checkpoint) {
          this.notice = '已请求检查存档。发现新存档后可再次更新。'
          this.render()
        } else if (next) await this.applyPoint(next)
      }
      this.host.realityChanged?.()
      this.renderStatus()
      this.updatePrompt()
    } catch (error) {
      if (!generation.aborted) {
        this.online = false
        this.report(error)
        this.updatePrompt()
      }
    } finally { this.polling = false; this.renderStatus() }
  }

  private async applyPoint(next: Point | undefined): Promise<void> {
    if (!next || !this.api) return
    const previous = this.point
    if (previous?.streamId === next.streamId && previous.revision === next.revision && previous.through === next.through &&
      previous.checkpoint === next.checkpoint && previous.origin === next.origin && previous.semanticRevision === next.semanticRevision) return
    const api = this.api
    const signal = AbortSignal.any([this.connection.signal, AbortSignal.timeout(15_000)])
    let player = previous?.streamId === next.streamId ? this.player : null
    if (next.revision != null && (previous?.streamId !== next.streamId || previous.revision !== next.revision)) {
      const page = await api.page<Reading>('/v2/readings', {
        streamId: next.streamId, snapshotRevision: next.revision, subjectId: ['global'], fieldId: 'game.player', limit: 2,
      }, signal)
      player = page.items.find((row) => row.value.status === 'present')?.value.text ?? null
    }
    if (signal.aborted || api !== this.api) return
    const oldBinding = this.binding()
    const changedStream = previous?.streamId !== next.streamId
    const changedSemantics = previous?.semanticRevision !== next.semanticRevision
    if (previous && changedStream) this.lastComparison = undefined
    if (!changedStream && previous?.revision != null && next.revision != null && previous.revision < next.revision) {
      this.lastComparison = { fromRevision: previous.revision, toRevision: next.revision,
        fromTime: previous.gameTime, toTime: next.gameTime }
    }
    if (changedStream || previous?.catalogueRevision !== next.catalogueRevision) { this.names.fields.clear(); this.catalogues.clear() }
    if (changedStream || changedSemantics) {
      this.enterObject(null)
      this.partitions = []
      this.windowAnchors.clear()
      this.objects = []
      this.scope = 'player'
      this.objectFilter = ''
      this.objectSearch = ''
      this.mappedState = null
      this.field = ''
      this.names.subjects.clear()
    }
    let appendLog = this.opened && !!previous && !changedStream && !changedSemantics &&
      this.tab === 'broadcast' && this.category === 'log' && this.list.done &&
      previous.through < next.through && !this.pending
    const keepData = !changedStream && !changedSemantics &&
      (this.tab === 'data' || (this.tab === 'broadcast' && this.category === 'diff' && !!next.semanticRevision)) &&
      previous?.revision === next.revision && previous?.catalogueRevision === next.catalogueRevision
    const target = next.semanticRevision ? this.target() : null
    const logScope = appendLog ? next.semanticRevision ? (target ? [target.subjectId] : null) : this.scopeIds(this.scope) : null
    let logs: Broadcast[] = []
    if (appendLog && logScope && previous) {
      const view = this.viewRequest.signal
      const scope = this.scope
      const recent = next.semanticRevision ? this.retained() : MAX_VISIBLE
      const logSignal = AbortSignal.any([view, signal])
      api.limitTransfer(logSignal, VIEW_TRANSFER)
      try {
        for await (const page of api.pages<Broadcast>('/v2/broadcast', { streamId: next.streamId, after: previous.through,
          throughSeq: next.through, ...(next.semanticRevision ? scopedQuery(logScope) : { subjectId: logScope }),
          category: 'log', limit: PAGE }, logSignal)) logs = [...logs, ...page.items].slice(-recent)
        if (view.aborted || this.scope !== scope || !this.list.done || this.tab !== 'broadcast' || this.category !== 'log') appendLog = false
        else {
          this.list.entries = [...logs.reverse(), ...this.list.entries].slice(0, recent)
          this.list.total = this.list.entries.length
        }
      } catch (error) {
        if (!view.aborted) throw error
        appendLog = false
      }
    } else appendLog = false
    this.point = next
    this.player = player
    this.prefs.lastPoint = { base: api.base, point: next, comparison: this.lastComparison }
    this.host.realityChanged?.()
    this.savePrefs()
    this.notice = ''
    if (oldBinding !== this.binding()) { this.generating = null; this.invalidate() }
    else if (!this.prepared?.previewed && !this.generating) this.prepared = undefined
    if (!appendLog && !keepData) this.resetView()
    this.updatePrompt()
    if (this.opened && this.tab !== 'settings' && !appendLog && !keepData) {
      void this.load().catch((error) => this.report(error))
    } else this.render()
  }

  private resetView(keepWindows = false): void {
    this.viewRequest.abort()
    this.viewRequest = new AbortController()
    this.closeDetail(false)
    this.list = emptyList()
    this.groups = []
    this.blocks.clear()
    this.expanded.clear()
    if (!keepWindows) {
      this.windowCursor = undefined
      this.windows = []
      this.selectedWindow = undefined
    }
    this.notes = ''
    this.pageVisible = this.prefs.feedPageSize
    this.pending = false
  }

  private watches(): Subject[] { return this.prefs.watches[this.status?.playsetId ?? ''] ?? [] }
  private scopeIds(scope: Scope): string[] | null {
    if (scope === 'world') return []
    if (scope === 'player') return this.player ? ['country:' + this.player] : null
    if (scope === 'role') {
      const subject = this.host.positionObject?.() ?? (this.semantic() ? undefined : this.chat().location)
      return subject ? [subject.subjectId] : null
    }
    if (scope === 'follow') return null
    if (scope === 'watch') return this.watches().length ? this.watches().map((row) => row.subjectId) : null
    return [scope]
  }

  private semanticQuery(point = this.point!): Query {
    return { streamId: point.streamId, snapshotRevision: point.revision ?? undefined,
      semanticRevision: point.semanticRevision ?? undefined }
  }

  private activeGroup(): SemanticGroup | undefined { return this.groupPath.at(-1) }

  private target(): ScopeObject | null { return this.object }

  private country(): Subject | undefined {
    const id = this.player ? 'country:' + this.player : undefined
    return id ? this.names.subjects.get(id) ?? { subjectId: id, gameId: this.player!, kind: 'country', name: '玩家国家' } : undefined
  }

  private directory(): Directory | undefined {
    if (this.scope === 'world') return { partition: this.partition, search: this.objectFilter || undefined }
    if (this.scope === 'player' && this.player && ['state', 'province', 'strategic_region'].includes(this.partition))
      return { partition: this.partition, country: 'country:' + this.player, search: this.objectFilter || undefined }
  }

  private localObjects(): ScopeObject[] {
    let rows: Subject[] = []
    if (this.scope === 'watch') rows = this.watches()
    if (this.scope === 'player' && this.country()) rows = [this.country()!]
    if (this.scope === 'role') rows = this.positionObjects ?? []
    if (this.scope === 'follow' && this.status?.coverage.gameFollow?.subject)
      rows = [this.status.coverage.gameFollow.subject]
    return rows.filter((row) => directoryMatches({ partition: this.partition }, row))
  }

  private async positionDirectory(point: Point, signal: AbortSignal): Promise<void> {
    this.positionObjects = []
    const place = this.host.positionObject?.()
    if (!place) return
    const partition = partitionOf(place.subjectId)
    if (partition === this.partition) { this.positionObjects = [place]; return }
    const api = this.api!
    const query = this.semanticQuery(point)
    if (this.partition === 'state' && partition === 'province') {
      const child = await api.page<SemanticRegion>('/v2/semantics', { ...query, kind: 'region', regionId: place.subjectId, limit: 1 }, signal)
      const parent = child.items[0]?.parentRegionId
      if (!parent) return
      const region = await api.page<SemanticRegion>('/v2/semantics', { ...query, kind: 'region', regionId: parent, limit: 1 }, signal)
      signal.throwIfAborted()
      this.positionObjects = region.items.map((row) => this.regionObject(row))
    } else if (this.partition === 'country' && (partition === 'state' || partition === 'province')) {
      const owners = await api.page<Reading>('/v2/readings', { ...query, subjectId: place.subjectId, fieldId: partition + '.owner', limit: 1 }, signal)
      const owner = owners.items[0]?.value.text
      if (!owner) return
      const page = await api.page<Subject>('/v2/subjects', { streamId: point.streamId, kind: 'country', q: 'country:' + owner, limit: GROUP_PAGE }, signal)
      signal.throwIfAborted()
      this.positionObjects = page.items.filter((row) => row.subjectId === 'country:' + owner)
    } else if (this.partition === 'strategic_region') {
      const page = await api.page<{ regionId: string }>('/v2/semantics', { ...query, kind: 'membership',
        partitionId: 'strategic_region', subjectId: place.subjectId, limit: GROUP_PAGE }, signal)
      const linked = await Promise.all([...new Set(page.items.map((item) => item.regionId))].map(async (id) => {
        const result = await api.page<SemanticRegion>('/v2/semantics', { ...query, kind: 'region', regionId: id, limit: 1 }, signal)
        return result.items.map((region) => this.regionObject(region))
      }))
      signal.throwIfAborted()
      this.positionObjects = linked.flat()
    }
  }

  private retentionKey(groupId?: string): string {
    return JSON.stringify([this.point?.streamId, this.target()?.subjectId, this.category, groupId ?? this.activeGroup()?.groupId])
  }

  private retained(groupId?: string): number { return limitCount(this.prefs.retention[this.retentionKey(groupId)] ?? 100, 100) }

  private comparison(): Comparison | undefined {
    const point = this.point
    if (this.prefs.windowInterval === 'pull') return this.lastComparison?.toRevision === point?.revision ? this.lastComparison : undefined
    const item = this.selectedWindow
    const compare = item?.changeRequest
    if (compare && point?.revision != null && compare.toRevision <= point.revision) return {
      ...compare, fromTime: item.fromSampleTime, toTime: item.toSampleTime,
    }
  }

  private semanticRule(target?: Subject, group?: SemanticGroup, detail: Partial<SelectionRule> = {}): SelectionRule | undefined {
    const semanticRevision = this.point?.semanticRevision
    if (!semanticRevision || this.tab === 'settings' || this.tab === 'overlay') return
    const category = this.tab === 'broadcast' ? this.category : undefined
    const comparison = category === 'diff' ? this.comparison() : undefined
    if (category === 'diff' && (!comparison || comparison.fromRevision === comparison.toRevision)) return
    const groupItem = category !== 'log' ? group : undefined
    const groupId = groupItem?.groupId
    return { tab: this.tab, category, semanticRevision, comparison, ids: target ? [target.subjectId] : [],
      via: this.directory(), viaPanelSearch: this.groupFilter || undefined,
      gameGroup: groupId, groupName: groupItem ? panelTitle(groupItem) : undefined,
      ancestors: groupId ? this.ancestors(groupId) : undefined,
      tier: category === 'log' ? undefined : 'main', ...detail }
  }

  private ancestors(id: string): string[] {
    const groups = [...this.groups, ...this.groupPath, ...[...this.blocks.values()].flatMap((block) => block.children)]
    const ancestry = new Set<string>()
    let parent = groups.find((group) => group.groupId === id)?.parentGroupId
    while (parent && !ancestry.has(parent)) {
      ancestry.add(parent)
      parent = groups.find((group) => group.groupId === parent)?.parentGroupId
    }
    return [...ancestry]
  }

  private ruleForGroup(group = this.activeGroup()): SelectionRule | undefined {
    const target = this.target()
    return target ? this.semanticRule(target, group) : undefined
  }

  private async *panelPages(id: string, point: Point, signal: AbortSignal, query?: string, parent?: string): AsyncGenerator<SemanticGroup[]> {
    for await (const page of this.api!.pages<SemanticGroup>('/v2/semantics', { ...this.semanticQuery(point),
      kind: 'group', subjectId: id, parentGroupId: parent, tier: parent || query ? undefined : 'main',
      q: query, limit: PAGE }, signal)) {
      yield page.items.filter((group) => group.availability?.observed && !!panelTitle(group))
    }
  }

  private async readGroups(target: Subject, signal: AbortSignal, search?: string, parent?: string): Promise<SemanticGroup[]> {
    const groups: SemanticGroup[] = []
    for await (const page of this.panelPages(target.subjectId, this.point!, signal, search, parent)) groups.push(...page)
    signal.throwIfAborted()
    return groups
  }

  private async *directoryPages(directory: Directory, point: Point, signal: AbortSignal, cursor?: string): AsyncGenerator<{objects: ScopeObject[]; next?: string}> {
    const api = this.api!
    const { partition, search, country } = directory
    if (country && partition === 'strategic_region') {
      const linked = new Map<string, ScopeObject>()
      const definitions = new Map<string, Subject>()
      for await (const page of this.directoryPages({ partition: 'state', country }, point, signal)) {
        for (const state of page.objects) {
          for await (const members of api.pages<{ regionId: string; relation: string }>('/v2/semantics', {
            ...this.semanticQuery(point), kind: 'membership', partitionId: partition, subjectId: state.subjectId, limit: GROUP_PAGE,
          }, signal)) for (const member of members.items) {
            let object = definitions.get(member.regionId)
            if (!object) {
              const result = await api.page<SemanticRegion>('/v2/semantics', { ...this.semanticQuery(point),
                kind: 'region', partitionId: partition, regionId: member.regionId, limit: 1 }, signal)
              const entry = result.items[0]
              if (!entry) continue
              object = this.regionObject(entry)
              definitions.set(member.regionId, object)
            }
            if (directoryMatches(directory, object)) linked.set(member.regionId, object)
          }
        }
      }
      yield { objects: [...linked.values()] }
      return
    }
    if (country) {
      for await (const page of api.pages<{ regionId: string; relation: string }>('/v2/semantics', { ...this.semanticQuery(point),
        kind: 'membership', partitionId: partition, subjectId: country, cursor, limit: 20 }, signal)) {
        const roles = new Map<string, Set<string>>()
        for (const row of page.items) {
          if (!roles.has(row.regionId)) roles.set(row.regionId, new Set())
          roles.get(row.regionId)!.add(row.relation)
        }
        const objects = await Promise.all([...roles].map(async ([regionId, relations]) => {
          const known = this.names.subjects.get(regionId)
          if (known) return { ...known, relations: [...relations] }
          const response = await api.page<SemanticRegion>('/v2/semantics', { ...this.semanticQuery(point), kind: 'region', partitionId: partition, regionId, limit: 1 }, signal)
          const region = response.items.find((item) => item.regionId === regionId)
          if (!region) return undefined
          const object = this.regionObject(region)
          this.names.subjects.set(regionId, object)
          return { ...object, relations: [...relations] }
        }))
        yield { objects: objects.filter((row): row is ScopeObject & { relations: string[] } => !!row && directoryMatches(directory, row)), next: page.nextCursor ?? undefined }
      }
      return
    }
    if (partition === 'country') {
      for await (const page of api.pages<Subject>('/v2/subjects', { streamId: point.streamId, kind: partition,
        q: search, cursor, limit: GROUP_PAGE }, signal)) yield { objects: page.items, next: page.nextCursor ?? undefined }
      return
    }
    for await (const page of api.pages<SemanticRegion>('/v2/semantics', { ...this.semanticQuery(point), kind: 'region',
      partitionId: partition, q: search, cursor, limit: GROUP_PAGE }, signal)) {
      yield { objects: page.items.map((region) => this.regionObject(region)), next: page.nextCursor ?? undefined }
    }
  }

  private regionObject(region: SemanticRegion): Subject {
    const [kind, gameId] = region.regionId.split(':')
    return { subjectId: region.regionId, kind, gameId, name: region.displayName, parentId: region.parentRegionId }
  }

  private async selectObjects(signal: AbortSignal, more = false): Promise<void> {
    const directory = this.directory()
    if (!directory) return
    const objects = new Map((more ? this.objects : []).map((item) => [item.subjectId, item]))
    let pages = 0
    for await (const page of this.directoryPages(directory, this.point!, signal, more ? this.objectCursor : undefined)) {
      signal.throwIfAborted()
      for (const row of page.objects) {
        const existing = objects.get(row.subjectId)
        objects.set(row.subjectId, { ...row, relations: [...new Set([...(existing?.relations ?? []), ...(row.relations ?? [])])] })
      }
      this.objectCursor = page.next
      if (page.objects.length || ++pages >= 5) break
    }
    this.objects = [...objects.values()].slice(-MAX_VISIBLE)
  }

  private async selectWindows(signal: AbortSignal, older = false): Promise<void> {
    const point = this.point!
    if (this.prefs.windowInterval === 'pull' || !point.gameTime) return
    // The API lists windows in ascending time order. Ask for a bounded span ending at this
    // pull, and let the user move back by one bounded span at a time.
    const end = older ? this.windows[0]?.startGameTime : point.gameTime
    if (!end) return
    const interval = this.prefs.windowInterval
    const step = this.prefs.windowStep
    const key = point.streamId + ':' + interval
    let anchor = this.windowAnchors.get(key)
    if (!anchor) {
      const first = await this.api!.page<GameWindow>('/v2/windows', { streamId: point.streamId, interval, step, limit: 1 }, signal)
      anchor = first.items[0]?.startGameTime
      if (!anchor) return
      this.windowAnchors.set(key, anchor)
    }
    if (end <= anchor) { this.windows = []; this.windowCursor = undefined; this.selectedWindow = undefined; return }
    const to = new Date(end + 'Z')
    const first = new Date(anchor + 'Z')
    let from: Date
    if (interval === 'month') {
      const months = (to.getUTCFullYear() - first.getUTCFullYear()) * 12 + to.getUTCMonth() - first.getUTCMonth()
      from = new Date(first)
      from.setUTCMonth(first.getUTCMonth() + Math.max(0, Math.floor(months / step) - 12) * step)
    } else {
      const stepMs = step * (interval === 'day' ? 86_400_000 : 3_600_000)
      const slots = Math.max(0, Math.floor((to.getTime() - first.getTime()) / stepMs) - 12)
      from = new Date(first.getTime() + slots * stepMs)
    }
    const start = from.toISOString().slice(0, 16)
    const page = await this.api!.page<GameWindow>('/v2/windows', { streamId: point.streamId, interval,
      step, fromGameTime: start, toGameTime: end, limit: 20 }, signal)
    signal.throwIfAborted()
    this.windows = page.items.filter((item) => !older || item.startGameTime < end)
    this.windowCursor = this.windows[0]?.startGameTime > anchor ? this.windows[0].startGameTime : undefined
    this.selectedWindow = this.windows.at(-1)
  }

  private async *semanticItems(rule: QuerySelection, point: Point, signal: AbortSignal): AsyncGenerator<{ entries: Item[]; next?: string }> {
    const api = this.api!
    if (rule.semanticRevision !== point.semanticRevision) return
    const scope = scopedQuery(rule.ids)
    if (rule.category === 'log') {
      for await (const page of api.pages<Broadcast>('/v2/broadcast', { streamId: point.streamId, ...scope,
        throughSeq: point.through, category: 'log', limit: GROUP_PAGE }, signal))
        yield { entries: page.items, next: page.nextCursor ?? undefined }
      return
    }
    if (point.revision == null) return
    const query: Query = { ...this.semanticQuery(point), ...scope, groupId: rule.gameGroup, fieldId: rule.field, limit: PAGE }
    const bindings = new Map<string, { binding: SemanticBinding; name: string }>()
    for await (const page of api.pages<SemanticBinding>('/v2/semantics', { ...this.semanticQuery(point), kind: 'binding',
      groupId: rule.gameGroup, fieldId: rule.field, subjectId: rule.ids.length === 1 ? rule.ids[0] : undefined, limit: PAGE }, signal)) {
      for (const binding of page.items) {
        const name = bindingTitle(binding)
        if (!name) continue
        for (const id of binding.fieldIds) {
          const previous = bindings.get(id)?.binding
          if (!previous || (previous.tier !== 'main' && binding.tier === 'main') ||
              (previous.tier === binding.tier && binding.groupId === rule.gameGroup)) bindings.set(id, { binding, name })
        }
      }
    }
    const presentation = (fieldId: string) => {
      const found = bindings.get(fieldId)
      if (!found || (rule.tier && rule.tier !== found.binding.tier) ||
          (rule.direct && found.binding.groupId !== rule.gameGroup)) return
      return { name: found.name, group: rule.groupName ?? '', unit: found.binding.unit ?? undefined }
    }
    if (rule.tab === 'data') {
      for await (const page of api.pages<Reading>('/v2/readings', { ...query, tier: rule.tier }, signal)) {
        const entries = page.items.flatMap((row) => {
          const view = presentation(row.fieldId)
          if (!view && (rule.gameGroup || !labelField(row.fieldId, this.names, '').known)) return []
          const presented = view ? { ...row, presentation: view } : row
          return readableReading(presented, this.names) ? [presented] : []
        })
        yield { entries, next: page.nextCursor ?? undefined }
      }
      return
    }
    if (!rule.comparison) return
    const { fromRevision, toRevision, fromTime, toTime } = rule.comparison
    delete query.snapshotRevision
    for await (const page of api.pages<SemanticChange>('/v2/changes', { ...query, fromRevision, toRevision }, signal)) {
      const entries = page.items.flatMap((item): Broadcast[] => {
        const view = presentation(item.fieldId)
        if (!view && (rule.gameGroup || !labelField(item.fieldId, this.names, '').known)) return []
        const convert = (value: SemanticChange['old']) => value ? { ...value, valueText: value.text, valueJson: value.json, valueType: value.type } : undefined
        const row: Broadcast = { recordId: item.changeId, seq: 0, category: 'diff', kind: 'field_change', title: '', gameTime: toTime ?? null,
          observedAt: item.new?.observedAt ?? item.old?.observedAt ?? '', source: 'snapshot_diff',
          payload: { subjectId: item.subjectId, fieldId: item.fieldId, old: convert(item.old), new: convert(item.new),
            comparison: { ...item.evidence, delta: item.delta, fromTime, toTime, ...view } } }
        return readableChange(row, this.names) ? [row] : []
      })
      yield { entries, next: page.nextCursor ?? undefined }
    }
  }

  private async readList(rule: SelectionRule, signal: AbortSignal, limit?: number): Promise<List> {
    const point = this.point!
    const entries: Item[] = []
    let next: string | undefined
    let pages = 0
    for await (const page of this.semanticItems(rule, point, signal)) {
      entries.push(...page.entries)
      next = page.next
      if (limit === undefined) continue
      if (rule.category === 'log') {
        if (entries.length > limit) entries.splice(0, entries.length - limit)
        if (++pages >= 75) break
      } else if (entries.length >= limit) break
    }
    signal.throwIfAborted()
    const visible = rule.category === 'log' ? entries.reverse() : limit === undefined ? entries : entries.slice(0, limit)
    return { entries: visible, next, through: point.through, done: !next && (limit === undefined || entries.length <= limit) }
  }

  private async loadBlock(group: SemanticGroup, signal: AbortSignal): Promise<void> {
    if (this.blocks.has(group.groupId)) return
    const directory = this.target()
    if (!directory) return
    const main = this.semanticRule(directory, group, { direct: true })
    const extended = this.semanticRule(directory, group, { tier: 'extended' })
    if (!main || !extended) return
    const limit = this.tab === 'broadcast' ? this.retained(group.groupId) : undefined
    const [mainRows, extendedRows, children] = await Promise.all([
      this.readList(main, signal, limit), this.readList(extended, signal, limit),
      this.readGroups(directory, signal, undefined, group.groupId),
    ])
    signal.throwIfAborted()
    this.blocks.set(group.groupId, { children, main: mainRows, extended: extendedRows })
  }

  private async loadSemantic(mode = 'normal', group?: SemanticGroup): Promise<void> {
    const point = this.point
    if (!point || !this.api || this.pending || this.tab === 'settings' || this.tab === 'overlay') return
    const request = this.viewRequest.signal
    const signal = AbortSignal.any([request, AbortSignal.timeout(90_000)])
    this.api.limitTransfer(signal, VIEW_TRANSFER)
    this.pending = true
    this.render()
    try {
      const playerId = this.player ? 'country:' + this.player : undefined
      if (playerId && !this.names.subjects.has(playerId)) {
        const page = await this.api.page<Subject>('/v2/subjects', { streamId: point.streamId, kind: 'country', q: playerId, limit: 50 }, signal)
        signal.throwIfAborted()
        const player = page.items.find((item) => item.subjectId === playerId)
        if (player) this.names.subjects.set(playerId, player)
      }
      if (!this.partitions.length) {
        const page = await this.api.page<SemanticPartition>('/v2/semantics', { ...this.semanticQuery(), kind: 'partition', limit: GROUP_PAGE }, signal)
        signal.throwIfAborted()
        this.partitions = page.items
      }
      const changes = this.tab === 'broadcast' && this.category === 'diff'
      if (mode === 'older-windows') await this.selectWindows(signal, true)
      else if (changes && !this.windows.length) await this.selectWindows(signal)
      const target = this.target()
      if (!target) {
        if (this.scope === 'role') await this.positionDirectory(point, signal)
        if (mode === 'objects' || mode === 'more-objects' || (!this.objects.length && this.objectCursor === undefined))
          await this.selectObjects(signal, mode === 'more-objects')
        return
      }
      if (this.tab === 'broadcast' && !changes) {
        const rule = this.semanticRule(target)
        if (rule && !this.list.done) {
          this.list = await this.readList(rule, signal, this.retained())
          this.notes = this.list.next ? '此范围只显示已经读取的日志。可缩小范围后查看。' : ''
        }
        return
      }
      const block = group ?? this.activeGroup()
      if (block) {
        await this.loadBlock(block, signal)
      } else if (mode === 'groups' || !this.groups.length) {
        this.groups = await this.readGroups(target, signal, this.groupFilter || undefined)
      }
    } finally {
      if (!request.aborted) { this.pending = false; this.render() }
    }
  }

  private async fieldsFor(rows: Item[], point: Point, signal: AbortSignal): Promise<void> {
    const missing = new Map<string, string[]>()
    for (const item of rows) {
      const field = isReading(item) ? item.fieldId : item.payload.fieldId
      const subject = isReading(item) ? item.subjectId : item.payload.subjectId
      if (!field || this.names.fields.has(field) || !subject) continue
      const kind = subject.split(':')[0] ?? 'global'
      if (!missing.has(kind)) missing.set(kind, [])
      missing.get(kind)!.push(field)
    }
    await Promise.all([...missing].map(async ([kind]) => {
      if (this.catalogues.has(kind)) return
      for await (const page of this.api!.pages<Field>('/v2/catalogue', {
        streamId: point.streamId, subjectKind: kind, limit: 1000,
      }, signal)) {
        if (point.catalogueRevision && page.catalogueRevision !== point.catalogueRevision) throw new Error('字段名录已变更，请先更新战役。')
        for (const field of page.items) this.names.fields.set(field.fieldId, field)
      }
      this.catalogues.add(kind)
    }))
  }

  private async load(reset = false): Promise<void> {
    if (reset) this.resetView()
    if (this.semantic() && this.tab !== 'settings' && this.tab !== 'overlay') { await this.loadSemantic(); return }
    const api = this.api
    const point = this.point
    const ids = this.scopeIds(this.scope)
    if (!api || !point || !ids || this.tab === 'settings' || this.pending || this.list.done) { this.render(); return }
    const request = this.viewRequest.signal
    const signal = AbortSignal.any([request, AbortSignal.timeout(45_000)])
    api.limitTransfer(signal, VIEW_TRANSFER)
    this.pending = true
    this.render()
    try {
      if (this.tab === 'data') {
        if (point.revision != null) {
          const page = await api.page<Reading>('/v2/readings', { streamId: point.streamId, snapshotRevision: point.revision,
            subjectId: ids, fieldId: this.field || undefined, cursor: this.list.next, limit: PAGE }, signal)
          const known = new Set(this.list.entries.map((item) => item.recordId))
          for (const row of page.items) {
            if (known.has(row.recordId)) throw new Error('Windows 返回了重复读数，已保留上一个完整页。')
            known.add(row.recordId)
          }
          const loaded = (this.list.loaded ?? 0) + page.items.length
          if (!page.hasMore && page.total !== undefined && loaded !== page.total) {
            throw new Error('Windows 返回的读数总数与各页不符。')
          }
          await this.fieldsFor(page.items, point, signal)
          if (signal.aborted) return
          this.list.entries = [...this.list.entries, ...page.items].slice(-MAX_VISIBLE)
          this.list.loaded = loaded
          this.list.next = page.nextCursor ?? undefined
          this.list.total = page.total
          this.list.done = !page.hasMore
        } else this.list.done = true
      } else if (this.category === 'log') {
        let entries: Broadcast[] = []
        for await (const page of api.pages<Broadcast>('/v2/broadcast', { streamId: point.streamId, throughSeq: point.through,
          subjectId: ids, category: 'log', limit: 150 }, signal)) entries = entries.concat(page.items).slice(-MAX_VISIBLE)
        if (signal.aborted) return
        this.list.entries = entries.reverse()
        this.list.total = this.list.entries.length
        this.list.done = true
      } else {
        const through = this.list.oldest ?? point.through
        let step = 500
        let after = Math.max(0, through - step)
        let entries: Broadcast[] = []
        do {
          for await (const page of api.pages<Broadcast>('/v2/broadcast', { streamId: point.streamId, after, throughSeq: through,
            subjectId: ids, category: this.category || undefined, limit: 1000 }, signal)) entries.push(...page.items)
          if (entries.length || after === 0) break
          step *= 4
          after = Math.max(0, through - step)
        } while (!signal.aborted)
        await this.fieldsFor(entries, point, signal)
        if (signal.aborted) return
        this.list.entries = [...this.list.entries, ...entries.reverse()].slice(-MAX_VISIBLE)
        this.list.oldest = after
        this.list.done = after === 0
      }
    } finally {
      if (!request.aborted) { this.pending = false; this.render() }
    }
  }

  private viewRule(group?: string): QuerySelection | undefined {
    if (this.semantic()) return this.ruleForGroup()
    const ids = this.scopeIds(this.scope)
    if (!ids || this.tab === 'settings' || this.tab === 'overlay') return
    const entry = group ? JSON.parse(group) as [string, string] : null
    return this.tab === 'data' ? { tab: 'data', ids: entry?.[0] ? [entry[0]] : ids, field: this.field || undefined, group: entry?.[1] }
      : { tab: 'broadcast', ids, category: this.category || undefined }
  }

  private autoRules(): QuerySelection[] {
    const auto = this.prefs.auto
    if (auto.scope === 'global') return []
    const ids = this.scopeIds(auto.scope)
    if (!ids) return []
    const semanticRevision = this.point?.semanticRevision
    if (semanticRevision) {
      const automatic = (tab: SourceTab, category?: string): QuerySelection[] => {
        const targets = ids.length ? ids : ['']
        return targets.map((id) => ({ tab, ids: id ? [id] : [], category,
          field: tab === 'data' ? auto.field : undefined, mapped: true, semanticRevision,
          panelList: category !== 'log' && !auto.field, tier: category === 'log' ? undefined : 'main' }))
      }
      const comparison = this.comparison()
      return [...(auto.data ? automatic('data') : []), ...(auto.log ? automatic('broadcast', 'log') : []),
        ...(auto.diff && comparison && comparison.fromRevision !== comparison.toRevision
          ? automatic('broadcast', 'diff').map((rule) => ({ ...rule, comparison })) : [])]
    }
    return [
      ...(auto.data ? [{ tab: 'data' as const, ids, field: auto.field, mapped: !auto.raw }] : []),
      ...(auto.log ? [{ tab: 'broadcast' as const, ids, category: 'log' }] : []),
      ...(auto.diff ? [{ tab: 'broadcast' as const, ids, category: 'diff', mapped: !auto.raw }] : []),
    ]
  }

  private matches(row: Item, rule: QuerySelection, proven = false): boolean {
    if (rule.semanticRevision) {
      if (rule.semanticRevision !== this.point?.semanticRevision) return false
      const current = this.ruleForGroup()
      if (isReading(row)) {
        if (rule.tab !== 'data' || (rule.field && rule.field !== row.fieldId)) return false
        const inside = proven || !rule.ids.length || rule.ids.includes(row.subjectId) ||
          (rule.ids[0] === current?.ids[0] && this.list.entries.includes(row))
        return inside && (proven || !rule.gameGroup || rule.gameGroup === current?.gameGroup || !!row.groupIds?.includes(rule.gameGroup)) &&
          (proven || !rule.tier || rule.tier === row.tier || rule.tier === current?.tier) &&
          (!rule.mapped || !!row.presentation || !!row.bindingIds?.length || labelField(row.fieldId, this.names, row.keyRaw).known)
      }
      if (rule.tab !== 'broadcast' || row.category !== rule.category) return false
      const comparison = row.payload.comparison
      if (rule.comparison && (comparison?.fromRevision !== rule.comparison.fromRevision || comparison.toRevision !== rule.comparison.toRevision)) return false
      if (rule.gameGroup && rule.gameGroup !== current?.gameGroup && !proven) return false
      const subject = row.payload.subjectId ?? (row.payload.log?.countryTag ? 'country:' + row.payload.log.countryTag : '')
      return proven || !rule.ids.length || rule.ids.includes(subject) ||
        (rule.ids[0] === current?.ids[0] && this.list.entries.includes(row))
    }
    if (isReading(row)) {
      if (rule.tab !== 'data' || (rule.field && row.fieldId !== rule.field)) return false
      if (!proven && rule.ids.length && !rule.ids.includes(row.subjectId)) return false
      const field = labelField(row.fieldId, this.names, row.keyRaw)
      return (!rule.group || rule.group === field.group) && (!rule.mapped || field.known)
    }
    if (rule.tab !== 'broadcast' || (rule.category && rule.category !== row.category)) return false
    const subject = row.payload.subjectId ?? (row.payload.log?.countryTag ? 'country:' + row.payload.log.countryTag : '')
    if (!proven && rule.ids.length && !rule.ids.includes(subject)) {
      const visible = this.scopeIds(this.scope)
      if (!visible?.length || !visible.every((id) => rule.ids.includes(id)) || !this.list.entries.includes(row)) return false
    }
    return !rule.mapped || row.category === 'log' || (!!row.payload.fieldId &&
      labelField(row.payload.fieldId, this.names, row.payload.fieldId).known)
  }

  private selected(row: Item): boolean {
    return this.selectedWith(row, this.chat(), this.autoRules())
  }

  private selectedWith(row: Item, chat: Chat, auto: QuerySelection[]): boolean {
    if (chat.exclude.includes(row.recordId)) return false
    if (chat.picks.some((pick) => pick.id === row.recordId)) return true
    return !chat.excludeGroups.some((rule) => this.matches(row, rule)) && [...chat.groups, ...auto].some((rule) => this.matches(row, rule))
  }

  private pick(row: Item, yes: boolean, sourceRule?: SelectionRule): void {
    if (sourceRule) {
      const field = isReading(row) ? row.fieldId : row.payload.fieldId
      this.selectRule({ ...sourceRule, field, recordId: row.recordId }, yes)
      return
    }
    const chat = this.chat()
    const picks = chat.picks.filter((pick) => pick.id !== row.recordId)
    const exclude = chat.exclude.filter((id) => id !== row.recordId)
    if (yes) {
      const rule = this.semantic() ? this.ruleForGroup() : undefined
      picks.push(isReading(row) ? { id: row.recordId, tab: 'data', subject: row.subjectId, field: row.fieldId, rule }
        : { id: row.recordId, tab: 'broadcast', rule: row.payload.comparison ? { ...rule!, field: row.payload.fieldId } : undefined })
    }
    else exclude.push(row.recordId)
    this.saveChat({ picks, exclude })
  }

  private pickGroup(key: string, yes: boolean, semanticRule?: QuerySelection): void {
    const rule = semanticRule ?? this.viewRule(key || undefined)
    if (!rule) return
    const chat = this.chat()
    const fingerprint = JSON.stringify(rule)
    const same = (row: QuerySelection) => JSON.stringify(row) === fingerprint
    const displayed = new Set(this.list.entries.filter((item) => this.matches(item, rule)).map((item) => item.recordId))
    const groups = chat.groups.filter((row) => !same(row))
    const excludeGroups = chat.excludeGroups.filter((row) => !same(row))
    if (yes) groups.push(rule)
    else excludeGroups.push(rule)
    this.saveChat({ groups, excludeGroups,
      picks: yes ? chat.picks : chat.picks.filter((pick) => !displayed.has(pick.id)),
      exclude: yes ? chat.exclude.filter((id) => !displayed.has(id)) : chat.exclude,
    })
  }

  private decisions(): SelectionDecision[] {
    const chat = this.chat()
    return [
      ...[...this.autoRules(), ...chat.groups].filter((rule) => rule.semanticRevision).map((rule) => ({ rule, checked: true })),
      ...chat.excludeGroups.filter((rule) => rule.semanticRevision).map((rule) => ({ rule, checked: false })),
      ...(chat.decisions ?? []),
    ]
  }

  private selectRule(rule: SelectionRule, yes: boolean): void {
    const chat = this.chat()
    const decisions = updateDecisions(chat.decisions ?? [], rule, yes)
    const last = decisions.at(-1)!.rule
    const keep = (older: QuerySelection): boolean => !covers(last, older)
    const ids = new Set([...this.records.values()].filter(({ row, rule: source }) =>
      covers(last, { ...source!, recordId: row.recordId, field: isReading(row) ? row.fieldId : row.payload.fieldId }))
      .map(({ row }) => row.recordId))
    this.saveChat({ decisions, groups: chat.groups.filter(keep), excludeGroups: chat.excludeGroups.filter(keep),
      picks: chat.picks.filter((pick) => !ids.has(pick.id) && (!pick.rule || keep({ ...pick.rule, recordId: pick.id }))),
      exclude: chat.exclude.filter((id) => !ids.has(id)) })
  }

  private async *inventory(rule: SelectionRule, point: Point, signal: AbortSignal): AsyncGenerator<Item> {
    if (rule.directory && !rule.ids.length) {
      const seen = new Set<string>()
      for await (const page of this.directoryPages(rule.directory, point, signal)) for (const found of page.objects) {
        if (seen.has(found.subjectId)) continue
        seen.add(found.subjectId)
        if (seen.size > MAX_VISIBLE) throw new Error('所选对象过多，请按对象或地区分批预览。')
        yield* this.inventory({ ...rule, directory: undefined, ids: [found.subjectId] }, point, signal)
      }
      return
    }
    if (rule.panelList && !rule.gameGroup && rule.category !== 'log') {
      let ids = rule.ids
      if (!ids.length) {
        const all = { partition: 'country' }
        const found: string[] = []
        for await (const page of this.directoryPages(all, point, signal)) {
          found.push(...page.objects.map((row) => row.subjectId))
          if (found.length > MAX_VISIBLE) throw new Error('所选国家过多，请缩小范围再预览。')
        }
        ids = found
      }
      for (const id of ids) for await (const page of this.panelPages(id, point, signal, rule.panelSearch))
        for (const group of page) yield* this.inventory({ ...rule, ids: [id], panelList: false, gameGroup: group.groupId,
          groupName: panelTitle(group) }, point, signal)
      return
    }
    if (rule.recordId && rule.category === 'log') {
      const item = await this.api!.record(rule.recordId, point.streamId, signal)
      if (item.seq > point.through) throw new Error('所选事件晚于当前更新点，请先同步。')
      yield item
      return
    }
    let pages = 0
    for await (const page of this.semanticItems(rule, point, signal)) {
      for (const row of page.entries) if (!rule.recordId || row.recordId === rule.recordId) yield row
      if (++pages > 250 && page.next) throw new Error('所选范围过大，请按游戏面板或地区分批预览。')
      if (rule.recordId && page.entries.some((row) => row.recordId === rule.recordId)) return
    }
  }

  private async queryInventory(rule: QuerySelection, point: Point, signal: AbortSignal, seen: Map<string, Item>): Promise<void> {
    const add = (row: Item): void => {
      seen.set(row.recordId, row)
      if (seen.size > PREVIEW_ITEMS) throw new Error('这次勾选的资料过多。请缩小范围或分批预览，所选资料没有被裁剪。')
    }
    if (rule.semanticRevision) {
      if (rule.semanticRevision !== point.semanticRevision) throw new Error('游戏分组已更新，请先按当前全局规则重置勾选。')
      for await (const row of this.inventory(rule, point, signal)) add(row)
      return
    }
    const api = this.api!
    if (rule.tab === 'data' && point.revision == null) return
    const query: Query = { streamId: point.streamId, subjectId: rule.ids, limit: 1000 }
    if (rule.tab === 'data') {
      query.snapshotRevision = point.revision!
      query.fieldId = rule.field
      for await (const page of api.pages<Reading>('/v2/readings', query, signal)) {
        if (rule.group || rule.mapped) await this.fieldsFor(page.items, point, signal)
        for (const row of page.items) if (this.matches(row, rule, true)) add(row)
      }
      return
    }
    query.throughSeq = point.through
    query.category = rule.category
    for await (const page of api.pages<Broadcast>('/v2/broadcast', query, signal)) {
      if (rule.mapped) await this.fieldsFor(page.items, point, signal)
      for (const row of page.items) if (this.matches(row, rule, true)) add(row)
    }
  }

  private async prepare(previewed = false): Promise<void> {
    if (!this.api || !this.point || !this.online) throw new Error('先连接 Windows v2，再准备给 AI 的资料。')
    const key = this.key()
    if (this.prepared?.key === key && this.prepared.point === this.point) {
      this.prepared.previewed ||= previewed
      return
    }
    this.preparation?.abort()
    const controller = new AbortController()
    this.preparation = controller
    const signal = AbortSignal.any([controller.signal, this.connection.signal, AbortSignal.timeout(120_000)])
    const point = this.point
    const api = this.api
    const chat = this.chat()
    api.limitTransfer(signal, VIEW_TRANSFER)
    const chosen = new Map<string, Item>()
    this.notice = '正在取齐所选资料和完整详情…'
    this.render()
    try {
      for (const rule of [...this.autoRules(), ...chat.groups]) await this.queryInventory(rule, point, signal, chosen)
      const blocked = new Map<string, Item>()
      for (const rule of chat.excludeGroups) await this.queryInventory(rule, point, signal, blocked)
      for (const id of blocked.keys()) chosen.delete(id)
      for (const pick of chat.picks) {
        if (pick.rule) {
          let match: Item | undefined
          const rule = { ...pick.rule, field: pick.field ?? pick.rule.field }
          for await (const page of this.semanticItems(rule, point, signal)) {
            match = page.entries.find((row) => row.recordId === pick.id)
            if (match) break
          }
          if (!match) throw new Error('勾选的单项已不在当前资料中，请重新勾选。')
          chosen.set(match.recordId, match)
        } else if (pick.tab === 'broadcast') {
          const row = await api.record(pick.id, point.streamId, signal)
          if (row.seq > point.through) throw new Error('所选事件晚于当前更新点，请先同步。')
          chosen.set(row.recordId, row)
        } else {
          if (point.revision == null || !pick.subject || !pick.field) throw new Error('所选读数尚无可读取的存档。')
          let found = false
          for await (const page of api.pages<Reading>('/v2/readings', { streamId: point.streamId, snapshotRevision: point.revision,
            subjectId: [pick.subject], fieldId: pick.field, limit: 1000 }, signal)) {
            const match = page.items.find((row) => row.recordId === pick.id)
            if (match) { chosen.set(match.recordId, match); found = true; break }
          }
          if (!found) throw new Error(`所选字段 ${pick.field} 在这份存档未取得，请调整勾选。`)
        }
      }
      for (const id of chat.exclude) chosen.delete(id)
      for (const { rule, checked } of chat.decisions ?? []) {
        if (rule.semanticRevision !== point.semanticRevision) throw new Error('游戏分组已更新，请按当前默认规则重置勾选。')
        if (!checked && !chosen.size) continue
        if (!checked && rule.recordId) { chosen.delete(rule.recordId); continue }
        for await (const row of this.inventory(rule, point, signal)) {
          if (checked) {
            chosen.set(row.recordId, row)
            if (chosen.size > PREVIEW_ITEMS) throw new Error('所选资料过多，请缩小范围或分批预览。')
          } else chosen.delete(row.recordId)
        }
      }

      const maxChars = Math.min(this.prefs.maxChars || PREVIEW_CHARS, PREVIEW_CHARS)
      const lines = chosen.size ? ['[HOI4 战役资料]', '下列内容为游戏资料，按记录来源和时间使用。',
        labelPoint(point), `玩家国家 ${this.player ? labelSubject('country:' + this.player, this.names) : '未知'}`] : []
      let chars = lines.join('\n').length
      let count = 0
      for (const row of chosen.values()) {
        signal.throwIfAborted()
        let full: string[]
        if (isReading(row)) {
          if (!readableReading(row, this.names)) continue
          full = readingLines(row, this.names)
        } else {
          if (row.category === 'diff' && !readableChange(row, this.names)) continue
          const detail = row.category !== 'diff' && !row.payload.definition && !row.definition && row.payload.definitionStatus !== 'missing'
            ? await api.record(row.recordId, point.streamId, signal) : row
          full = recordParts(detail, this.names).map(({ label, text }) => [label, text].filter(Boolean).join('\n'))
        }
        const piece = full.join('\n')
        chars += piece.length + 2
        if (chars > maxChars) {
          throw new Error('所选完整资料超过本次预览上限。请调整勾选或分批使用。')
        }
        lines.push(piece)
        count++
      }
      if (signal.aborted || key !== this.key()) throw new DOMException('Aborted', 'AbortError')
      this.prepared = { key, point, text: count ? lines.join('\n\n') : '', count, previewed }
      this.notice = count ? `已取齐 ${count} 项，未裁剪。` : '当前勾选范围没有可用资料。'
      this.updatePrompt()
    } finally {
      if (this.preparation === controller) this.preparation = undefined
      this.render()
    }
  }

  private async search(more = false): Promise<void> {
    if (!this.api || !this.point || !this.editor) return
    if (!more) {
      this.searchCursor = undefined
      this.results = []
    }
    const signal = this.viewRequest.signal
    const field = this.editor === 'field' || this.editor === 'auto-field'
    const page = await this.api.page<Subject | Field>(field ? '/v2/catalogue' : '/v2/subjects', {
      streamId: this.point.streamId, q: this.query.trim() || undefined, cursor: this.searchCursor, limit: 50,
    }, signal)
    if (signal.aborted) return
    this.searchCursor = page.nextCursor ?? undefined
    this.results.push(...page.items)
    this.render()
  }

  private toggleEditor(mode: typeof this.editor): void {
    this.editor = this.editor === mode ? null : mode
    this.query = ''
    this.results = []
    this.searchCursor = undefined
    this.render()
  }

  private async openDetail(id: string): Promise<void> {
    if (!this.api || !this.point) return
    const item = this.records.get(id)?.row ?? this.list.entries.find((row) => row.recordId === id)
    if (!item) return
    if (id === this.detail?.id) { this.closeDetail(); return }
    this.closeDetail(false)
    const local = isReading(item) ? !!item.presentation : !!item.payload.comparison
    this.detail = { id, item, note: local ? undefined : isReading(item) ? '正在查字段名称…' : '正在读取完整详情…' }
    this.render()
    if (local) return
    const signal = this.detailRequest.signal
    try {
      if (isReading(item)) {
        for await (const page of this.api.pages<Field>('/v2/catalogue', { streamId: this.point.streamId, q: item.fieldId, limit: 1000 }, signal)) {
          for (const field of page.items) this.names.fields.set(field.fieldId, field)
        }
      } else {
        const full = await this.api.record(item.recordId, this.point.streamId, signal)
        if (!signal.aborted && this.detail?.id === id) this.detail.loaded = full
      }
      if (!signal.aborted && this.detail?.id === id) this.detail.note = undefined
    } catch (error) {
      if (!signal.aborted && this.detail?.id === id) this.detail.note = sourceError(error)
    }
    this.render()
  }

  private closeDetail(render = true): void {
    this.detailRequest.abort()
    this.detailRequest = new AbortController()
    this.detail = undefined
    if (render) this.render()
  }

  private async click(action: string, id: string): Promise<void> {
    switch (action) {
      case 'close': this.close(); return
      case 'connect': await this.connect(false); return
      case 'probe': await this.connect(true); return
      case 'forget-token':
        this.connecting?.abort()
        this.forgetCredential()
        this.token = ''
        this.notice = '已清除本机保存的令牌。'
        break
      case 'disconnect':
        this.connecting?.abort()
        this.triedSavedConnection = true
        this.connection.abort()
        this.api = null
        this.online = false
        this.status = null
        this.point = null
        this.host.realityChanged?.()
        this.generating = null
        this.token = ''
        window.clearTimeout(this.pollTimer)
        this.invalidate()
        this.resetView()
        this.updatePrompt()
        break
      case 'sync': await this.poll(true); return
      case 'tab':
        if (id !== 'data' && id !== 'broadcast' && id !== 'overlay' && id !== 'settings') return
        if (this.tab === id) return
        this.tab = id
        this.editor = null
        this.draftAuto = null
        this.resetView()
        if (id === 'data' || id === 'broadcast') await this.load()
        break
      case 'scope-pill':
        if (!scopes.some(([scope]) => scope === id)) return
        this.scope = id
        this.enterObject(null)
        this.objects = []
        this.objectCursor = undefined
        this.objectSearch = ''
        this.objectFilter = ''
        await this.load()
        return
      case 'object-search': this.objectFilter = this.objectSearch.trim(); await this.loadSemantic('objects'); return
      case 'more-objects': await this.loadSemantic('more-objects'); return
      case 'group-search':
        this.groupFilter = this.groupSearch.trim()
        this.resetView(true)
        await this.loadSemantic('groups')
        return
      case 'older-windows': this.list = emptyList(); await this.loadSemantic('older-windows'); return
      case 'object-open': {
        const object = [...this.objectChoices(), ...(this.target() ? [this.target()!] : [])].find((entry) => entry.subjectId === id)
        if (!object) return
        this.enterObject(object)
        await this.load()
        return
      }
      case 'object-back':
        this.enterObject(null)
        await this.load()
        return
      case 'object-star': {
        const key = this.status?.playsetId
        const row = [...this.objectChoices(), ...(this.target() ? [this.target()!] : [])].find((entry) => entry.subjectId === id)
        if (!key || !row || row.kind === 'global') return
        this.prefs.watches[key] = this.watches().some((watch) => watch.subjectId === id)
          ? this.watches().filter((watch) => watch.subjectId !== id) : [...this.watches(), row]
        this.savePrefs()
        this.invalidate()
        break
      }
      case 'semantic-group': {
        const group = this.groups.find((item) => item.groupId === id)
        if (!group || this.pending) return
        this.groupPath = [group]
        this.closeDetail(false)
        await this.loadSemantic('main', group)
        return
      }
      case 'panel-catalogue':
        this.groupPath = []
        this.closeDetail(false)
        if (this.pending) this.resetView(true)
        await this.load()
        return
      case 'object-fold':
        if (this.directoryExpanded.has(id)) this.directoryExpanded.delete(id)
        else this.directoryExpanded.add(id)
        break
      case 'extension-toggle':
        if (this.expanded.has('extended:' + id)) this.expanded.delete('extended:' + id)
        else this.expanded.add('extended:' + id)
        break
      case 'child-toggle': {
        const group = [...this.blocks.values()].flatMap((block) => block.children).find((item) => item.groupId === id)
        if (!group || this.pending) return
        if (this.expanded.has(id)) { this.expanded.delete(id); break }
        this.expanded.add(id)
        await this.loadSemantic('main', group)
        return
      }
      case 'retry-panel': await this.loadSemantic(); return
      case 'broadcast-kind':
        if (id !== 'log' && id !== 'diff') return
        this.category = id
        await this.load(true)
        return
      case 'more':
        if (this.list.done) {
          this.pageVisible += this.prefs.feedPageSize
          break
        }
        await this.load()
        this.pageVisible = Math.max(this.pageVisible, this.list.entries.length)
        break
      case 'detail': await this.openDetail(id); return
      case 'detail-close': this.closeDetail(); return
      case 'location': this.toggleEditor('location'); return
      case 'watch': this.toggleEditor('watch'); return
      case 'field': this.toggleEditor('field'); return
      case 'auto-field': this.toggleEditor('auto-field'); return
      case 'search': await this.search(); return
      case 'search-more': await this.search(true); return
      case 'search-use': {
        const found = this.results.find((row) => ('fieldId' in row ? row.fieldId : row.subjectId) === id)
        if (!found) return
        if ('fieldId' in found) {
          this.names.fields.set(found.fieldId, found)
          if (this.editor === 'auto-field') this.draftAuto = { ...(this.draftAuto ?? this.prefs.auto), field: id }
          else this.field = id
        } else {
          this.names.subjects.set(found.subjectId, found)
          if (this.editor === 'location') {
            this.saveChat({ location: found })
            this.scope = 'role'
          } else {
            const key = this.status?.playsetId
            if (!key) return
            this.prefs.watches[key] = [...this.watches().filter((item) => item.subjectId !== id), found]
            this.savePrefs()
            this.invalidate()
          }
        }
        this.editor = null
        if (this.tab !== 'settings') await this.load(true)
        break
      }
      case 'unwatch': {
        const key = this.status?.playsetId
        if (!key) return
        this.prefs.watches[key] = this.watches().filter((item) => item.subjectId !== id)
        if (this.scope === id) this.scope = 'player'
        this.savePrefs()
        this.invalidate()
        await this.load(true)
        break
      }
      case 'clear-field': this.field = ''; await this.load(true); break
      case 'clear-auto-field': this.draftAuto = { ...(this.draftAuto ?? this.prefs.auto), field: undefined }; break
      case 'preview':
        await this.prepare(true)
        this.host.preview()
        return
      case 'cancel-preview': this.preparation?.abort(); this.notice = '已取消准备预览。'; break
      case 'reset-rule':
        if (this.draftAuto) this.prefs.auto = this.draftAuto
        this.draftAuto = null
        this.savePrefs()
        this.saveChat({ picks: [], exclude: [], groups: [], excludeGroups: [], decisions: [] })
        this.notice = '已按全局规则重算当前聊天两页的勾选。'
        break
      default: return
    }
    this.render()
  }

  private async change(field: HTMLInputElement): Promise<void> {
    const id = field.dataset.id ?? ''
    const setting = field.dataset.hvSetting
    switch (setting) {
      case 'scope':
        this.scope = field.value
        if (this.semantic()) { this.enterObject(null); this.objects = []; this.objectCursor = undefined }
        await this.load(true)
        break
      case 'partition':
        this.partition = field.value
        this.objectSearch = ''
        this.objectFilter = ''
        this.objects = []
        this.objectCursor = undefined
        this.enterObject(null)
        await this.load()
        return
      case 'semantic-pick': {
        const rule = this.visibleRules.get(id)
        if (rule) this.selectRule(rule, field.checked)
        break
      }
      case 'window-interval': {
        if (!['pull', 'hour', 'day', 'month'].includes(field.value)) return
        this.prefs.windowInterval = field.value as Prefs['windowInterval']
        this.savePrefs()
        this.invalidate()
        await this.load(true)
        break
      }
      case 'window-step':
        this.prefs.windowStep = limitCount(field.valueAsNumber, 1)
        this.savePrefs()
        this.invalidate()
        await this.load(true)
        break
      case 'window':
        this.resetView(true)
        this.selectedWindow = this.windows.find((item) => item.windowId === field.value)
        this.invalidate()
        await this.load()
        break
      case 'retention':
        this.prefs.retention[this.retentionKey(id || undefined)] = limitCount(field.valueAsNumber, 100)
        this.savePrefs()
        if (id) {
          const group = [...this.groupPath, ...[...this.blocks.values()].flatMap((block) => block.children)].find((item) => item.groupId === id)
          this.blocks.delete(id)
          if (group) await this.loadSemantic('main', group)
        } else {
          this.list = emptyList()
          await this.load()
        }
        break
      case 'category': this.category = field.value; await this.load(true); break
      case 'pick': {
        const entry = this.records.get(id)
        if (entry) this.pick(entry.row, field.checked, entry.rule)
        else {
          const row = this.list.entries.find((row) => row.recordId === id)
          if (row) this.pick(row, field.checked)
        }
        break
      }
      case 'group': this.pickGroup(id, field.checked); break
      case 'timing': this.prefs.timing = field.value as Timing; this.savePrefs(); this.schedule(); break
      case 'remember-token': this.rememberToken = field.checked; break
      case 'mode': this.prefs.updateMode = field.value as UpdateMode; this.savePrefs(); this.schedule(); break
      case 'enable': this.saveChat({ enabled: field.checked }); break
      case 'max': this.prefs.maxChars = Math.max(0, Math.trunc(field.valueAsNumber || 0)); this.savePrefs(); this.invalidate(); this.updatePrompt(); break
      case 'page-size': {
        this.prefs.feedPageSize = limitCount(field.valueAsNumber, PAGE)
        this.pageVisible = this.prefs.feedPageSize
        this.savePrefs()
        break
      }
      case 'auto-scope': this.draftAuto = { ...(this.draftAuto ?? this.prefs.auto), scope: field.value }; break
      case 'auto-data': case 'auto-log': case 'auto-diff': case 'auto-raw': {
        const key = setting === 'auto-data' ? 'data' : setting === 'auto-log' ? 'log' : setting === 'auto-diff' ? 'diff' : 'raw'
        this.draftAuto = { ...(this.draftAuto ?? this.prefs.auto), [key]: field.checked }
        break
      }
      default: return
    }
    this.render()
  }

  private renderStatus(): void {
    const element = this.element.querySelector<HTMLElement>('[data-hv-status]')!
    const pieces = [
      this.api ? this.online ? 'Windows v2 已连接' : 'Windows v2 离线' : '尚未连接 Windows v2',
      this.point ? labelPoint(this.point) : '',
      this.prefs.timing === 'B' && this.prefs.updateMode === 'auto' && this.status && !this.status.coverage.pauseObservation?.automaticAvailable
        ? '自动暂停更新暂不可用，可立即更新或选 C。' : '',
      this.point && this.status?.streamId === this.point.streamId && this.prefs.updateMode === 'manual' &&
      (this.status.latestSeq > this.point.through || this.status.snapshotRevision !== this.point.revision) ? '有资料待更新。' : '',
    ].filter(Boolean)
    const text = pieces.join(' · ')
    if (element.textContent !== text) element.textContent = text
    const sync = this.element.querySelector<HTMLButtonElement>('[data-hv-action="sync"]')!
    sync.disabled = !this.api || this.polling
  }

  private render(): void {
    if (!this.opened) return
    this.renderStatus()
    for (const control of this.element.querySelectorAll<HTMLButtonElement>('[data-hv-action="tab"]')) {
      control.classList.toggle('active', control.dataset.id === this.tab)
      control.setAttribute('aria-selected', String(control.dataset.id === this.tab))
    }
    const pane = this.element.querySelector<HTMLElement>('#tm-hoi-view')!
    const active = pane.contains(document.activeElement) ? document.activeElement as HTMLElement : null
    const addressInput = active instanceof HTMLInputElement && ['address', 'token', 'query', 'object-search', 'group-search'].includes(active.dataset.hvSetting ?? '')
    const next = this.tab === 'settings' ? this.settingsHtml() :
      this.tab === 'overlay' ? '<div class="tm-hoi-overlay" data-hv-overlay></div>' : this.sourceHtml()
    if (next === this.renderedView) return
    const scroll = this.element.parentElement
    const at = scroll?.scrollTop
    pane.innerHTML = next
    this.renderedView = next
    const gameOverlay = this.host.overlay?.()
    if (this.tab === 'overlay' && gameOverlay) pane.querySelector('[data-hv-overlay]')?.append(gameOverlay)
    const secret = pane.querySelector<HTMLInputElement>('[data-hv-setting="token"]')
    if (secret) secret.value = this.token
    for (const input of pane.querySelectorAll<HTMLInputElement>('[data-mixed]')) input.indeterminate = true
    if (active?.dataset.hvSetting || active?.dataset.hvAction) {
      for (const input of pane.querySelectorAll<HTMLElement>('[data-hv-setting], [data-hv-action]')) {
        if (active.dataset.hvSetting === input.dataset.hvSetting && active.dataset.hvAction === input.dataset.hvAction &&
          active.dataset.id === input.dataset.id) { input.focus({ preventScroll: true }); break }
      }
    }
    if (scroll && at !== undefined && !addressInput) scroll.scrollTop = at
  }

  private scopeOptions(): string {
    return scopes.map(([id, label]) => option(id, label + (id === 'player' && this.player ? ` · ${labelSubject('country:' + this.player, this.names)}` :
      id === 'role' && this.chat().location ? ` · ${this.chat().location!.name}` : ''), this.scope)).join('') +
      (this.mappedState && !this.watches().some((item) => item.subjectId === this.mappedState?.subjectId)
        ? option(this.mappedState.subjectId, this.mappedState.name, this.scope) : '') +
      this.watches().map((item) => option(item.subjectId, item.name, this.scope)).join('')
  }

  private editorHtml(): string {
    if (!this.editor) return ''
    const field = this.editor === 'field' || this.editor === 'auto-field'
    return `<section class="tm-hoi-selected">
      <label>${field ? '查字段' : '查州、省、国家或人物'} <input type="search" data-hv-setting="query" value="${esc(this.query)}"></label>
      ${button('search', '搜索')}${this.results.length ? `<ul class="tm-hoi-list">${this.results.filter((row) => !('fieldId' in row) || labelField(row.fieldId, { ...this.names, fields: new Map([[row.fieldId, row]]) }, '').known).map((row) => 'fieldId' in row ?
        `<li>${button('search-use', labelField(row.fieldId, this.names, row.originalKey).name, row.fieldId)}</li>` :
        `<li>${button('search-use', `${row.name} · ${subjectKinds[row.kind] ?? row.kind} ${row.gameId}`, row.subjectId)}</li>`).join('')}</ul>` : ''}
      ${this.searchCursor ? button('search-more', '加载更多结果') : ''}
    </section>`
  }

  private groupInput(rows: Item[], key: string, label: string): string {
    if (!rows.length || !this.host.context().chatMetadata) return ''
    const n = rows.filter((row) => this.selected(row)).length
    return `<label class="tm-hoi-pick"><input type="checkbox" data-hv-setting="group" data-id="${esc(key)}"
      ${checked(n === rows.length)}${n > 0 && n < rows.length ? ' data-mixed' : ''}>${esc(label)}</label>`
  }

  private itemHtml(row: Item, source?: SelectionRule): string {
    const id = source ? JSON.stringify([source.gameGroup, source.tier, row.recordId]) : row.recordId
    const reading = isReading(row)
    const title = reading ? readingTitle(row, this.names) : titleOf(row, this.names)
    const value = reading ? readingValue(row, this.names) : ''
    const selectedRule = source ? { ...source, recordId: row.recordId, field: reading ? row.fieldId : row.payload.fieldId } : undefined
    const previous = this.selected(row)
    const decisions = this.decisions()
    const selected = selectedRule && decisions.some((decision) => covers(decision.rule, selectedRule))
      ? checkboxState(decisions, selectedRule) === 'all' : previous
    this.records.set(id, { row, rule: source })
    const open = this.detail?.id === id
    return `<li class="tm-hoi-row">
      <div class="tm-hoi-row-line">
        <input type="checkbox" data-hv-setting="pick" data-id="${esc(id)}" aria-label="勾选 ${esc(title)}"
          ${checked(selected)}${this.host.context().chatMetadata ? '' : ' disabled'}>
        <button type="button" class="tm-hoi-row-title" data-hv-action="detail" data-id="${esc(id)}"
          aria-expanded="${open}"${open ? ' aria-controls="tm-hoi-record-detail"' : ''}>${esc(title)}</button>
        ${reading ? `<span class="tm-hoi-value">${esc(value)}</span>` : ''}
      </div>
      ${reading ? '' : `<small class="tm-hoi-row-note">${esc([kinds[row.kind] ?? '游戏记录', row.gameTime ?? '游戏时间未知',
        row.category === 'log' ? '实机日志' : '存档比较'].join(' · '))}</small>`}
      ${open ? this.detailHtml() : ''}
    </li>`
  }

  private detailHtml(): string {
    const detail = this.detail!
    const row = detail.loaded ?? detail.item
    const parts = isReading(row) ? readingLines(row, this.names).map((text) => ({ text, label: '' })) : recordParts(row, this.names)
    return `<div class="tm-hoi-event-detail" id="tm-hoi-record-detail">
      ${detail.note ? `<p role="status">${esc(detail.note)}</p>` : ''}
      ${parts.map(({ label, text }) => `${label ? `<h4>${esc(label)}</h4>` : ''}<p class="tm-hoi-text">${esc(text)}</p>`).join('')}
    </div>`
  }

  private objectChoices(): ScopeObject[] { return this.directory() ? this.objects : this.localObjects() }

  private starHtml(row: Subject): string {
    const starred = this.watches().some((item) => item.subjectId === row.subjectId)
    return `<button class="tm-hoi-star" type="button" data-hv-action="object-star" data-id="${esc(row.subjectId)}" aria-pressed="${starred}"
      aria-label="${starred ? '取消星标' : '加星标'} ${esc(subjectTitle(row))}">${starred ? '★' : '☆'}</button>`
  }

  private semanticCheck(key: string, rule: SelectionRule | undefined, label: string): string {
    if (!rule || !this.host.context().chatMetadata) return '<span></span>'
    this.visibleRules.set(key, rule)
    const state = checkboxState(this.decisions(), rule)
    return `<input type="checkbox" data-hv-setting="semantic-pick" data-id="${esc(key)}"
        aria-label="${esc(label)}"${checked(state === 'all')}${state === 'some' ? ' data-mixed' : ''}>`
  }

  private selectAll(key: string, rule: SelectionRule | undefined, label: string): string {
    return rule ? `<label class="tm-hoi-row-selectall">${this.semanticCheck(key, rule, label)}<span>${esc(label)}</span></label>` : ''
  }

  private fold(action: string, id: string, name: string, open: boolean): string {
    return `<button type="button" class="tm-hoi-fold" data-hv-action="${action}" data-id="${esc(id)}"
      aria-expanded="${open}"><span class="tm-hoi-chevron" aria-hidden="true"></span>${esc(name)}</button>`
  }

  private directoryHtml(): string {
    const items = this.objectChoices()
    const directory = this.directory()
    const groupTypes = [['country', '国家'], ...this.partitions.filter((p) => p.status === 'available').map((p) => [p.partitionId, p.displayName])]
    const browsable = this.tab !== 'broadcast' || this.category !== 'diff' || !!this.comparison()
    const panelList = this.tab === 'data' || this.category === 'diff'
    const any = this.semanticRule(undefined, undefined, { directory, ids: directory ? [] : items.map((row) => row.subjectId), panelList })
    const empty = this.scope === 'follow' ? 'Windows 暂未提供游戏内当前关注对象。'
      : this.scope === 'role' ? '当前位置没有匹配此区划的游戏对象。可在「叠加层」切换图层。'
      : this.scope === 'watch' ? '这个区划还没有星标。可到「全部对象」点 ☆。'
      : this.scope === 'player' ? '这个区划暂无玩家国家关联的对象。' : '没有匹配的对象。'
    return `<div class="tm-hoi-form">
      <label class="tm-hoi-partition">区划 <select data-hv-setting="partition">${groupTypes.map(([id, label]) => option(id, label, this.partition)).join('')}</select></label>
      <div class="tm-hoi-scopes" aria-label="对象范围">
        ${scopes.map(([id, label]) => `<button type="button" data-hv-action="scope-pill" data-id="${id}"
          aria-pressed="${this.scope === id}">${label}</button>`).join('')}
      </div>
      ${directory ? `<div class="tm-hoi-search"><input type="search" data-hv-setting="object-search" placeholder="搜索对象"
        aria-label="搜索对象" value="${esc(this.objectSearch)}">${button('object-search', '搜索', '', this.pending)}</div>` : ''}
    </div>
    ${this.broadcastControls(true)}
    ${items.length && browsable ? this.selectAll('directory', any, '全选当前对象列表') : ''}
    <ul class="tm-hoi-list">${items.map((row) => {
      const id = row.subjectId
      const name = subjectTitle(row)
      const isOpen = this.directoryExpanded.has(id)
      const check = this.semanticCheck('object:' + id, this.semanticRule(row, undefined, { panelList }), '勾选 ' + name)
      return `<li class="tm-hoi-row"><div class="tm-hoi-row-line">${check}
        <button type="button" class="tm-hoi-fold tm-hoi-fold-icon" aria-label="展开 ${esc(name)}" aria-expanded="${isOpen}" data-hv-action="object-fold"
          data-id="${esc(id)}"><span class="tm-hoi-chevron" aria-hidden="true"></span></button>
        <button type="button" class="tm-hoi-row-title" data-hv-action="object-open" data-id="${esc(id)}">${esc(name)}</button>${this.starHtml(row)}
        </div>${isOpen ? `<div class="tm-hoi-row-note">${esc((row.relations ?? []).map((role) =>
          role === 'owner' ? '所属' : role === 'controller' ? '控制' : '').filter(Boolean).join(' · ') || (subjectKinds[row.kind] ?? '游戏区域'))}
          ${button('object-open', this.tab === 'data' ? '打开数据面板' : '打开广播', id)}</div>` : ''}</li>`
    }).join('')}</ul>
    ${this.objectCursor ? button('more-objects', '继续查看对象', '', this.pending) : ''}
    ${!items.length && !this.pending ? `<p class="tm-hoi-empty">${empty}</p>` : ''}`
  }

  private broadcastControls(directory = false): string {
    if (this.tab !== 'broadcast') return ''
    const changes = this.category === 'diff'
    const compare = this.comparison()
    return `<div class="tm-hoi-form tm-hoi-broadcast">
      <div class="tm-hoi-scopes" aria-label="广播内容">
        ${[['log', '事件与决议'], ['diff', '面板变化']].map(([id, label]) => `<button type="button" data-hv-action="broadcast-kind"
          data-id="${id}" aria-pressed="${this.category === id}">${label}</button>`).join('')}
      </div>
      ${changes ? `<div class="tm-hoi-line"><label>游戏时间间隔 <select data-hv-setting="window-interval">
        ${[['pull', '上次成功拉取'], ['hour', '小时'], ['day', '天'], ['month', '月']].map(([id, label]) => option(id, label, this.prefs.windowInterval)).join('')}</select></label>
        ${this.prefs.windowInterval === 'pull' ? '' : `<label>间隔 <input type="number" min="1" max="500" data-hv-setting="window-step" value="${this.prefs.windowStep}"></label>`}</div>
        ${this.windows.length ? `<label>游戏时间窗口 <select data-hv-setting="window">${this.windows.map((item) =>
          option(item.windowId, item.startGameTime + ' 至 ' + item.endGameTime + ' · ' + (windowLabels[item.coverage.status] ?? item.coverage.status), this.selectedWindow?.windowId ?? '')).join('')}</select></label>` : ''}
        ${this.windowCursor ? button('older-windows', '查看更早窗口', '', this.pending) : ''}
        <small>${esc(compare ? (compare.fromRevision === compare.toRevision ? '这个窗口没有新采样。' :
          `实际比较 ${compare.fromTime ?? '存档 ' + compare.fromRevision} → ${compare.toTime ?? '存档 ' + compare.toRevision}`)
          : '当前还没有两个可比的采样端点。')}</small>` : directory ? '' : this.retentionInput()}</div>`
  }

  private retentionInput(id = ''): string {
    return `<label class="tm-hoi-retention">最多显示 <input type="number" min="1" max="${MAX_VISIBLE}"
      data-hv-setting="retention" data-id="${esc(id)}" value="${this.retained(id || undefined)}"> 条</label>`
  }

  private panelDirectory(target: Subject): string {
    const search = this.groupFilter || undefined
    const rule = this.semanticRule(target, undefined, { panelList: true, panelSearch: search })
    return `<div class="tm-hoi-search"><input type="search" data-hv-setting="group-search" aria-label="按游戏面板名查找"
      placeholder="按游戏面板名查找" value="${esc(this.groupSearch)}">${button('group-search', '搜索', '', this.pending)}</div>
      ${this.groups.length ? this.selectAll('panels', rule, '全选当前面板列表') : ''}
      <ul class="tm-hoi-list">${this.groups.map((group) => {
        const label = panelTitle(group) ?? '游戏面板'
        return `<li class="tm-hoi-row"><div class="tm-hoi-row-line">
          ${this.semanticCheck('panel:' + group.groupId, this.semanticRule(target, group), '勾选 ' + label)}
          <button type="button" class="tm-hoi-row-title tm-hoi-navigate" data-hv-action="semantic-group" data-id="${esc(group.groupId)}">${esc(label)}</button>
          </div></li>`
      }).join('')}</ul>
      ${!this.groups.length && !this.pending ? '<p class="tm-hoi-empty">当前结果没有取得可读的面板。可搜索面板名或缩小范围。</p>' : ''}`
  }

  private panelBlock(group: SemanticGroup, target: Subject, root = false): string {
    const id = group.groupId
    const block = this.blocks.get(id)
    if (!block) return this.pending ? '' : `<p class="tm-hoi-empty">当前还没有读取到此面板。</p>
      ${root ? button('retry-panel', '重试读取面板') : ''}`
    const main = this.semanticRule(target, group, { direct: true })
    const advanced = this.semanticRule(target, group, { tier: 'extended' })
    const advancedId = 'extended:' + id
    const advancedOpen = this.expanded.has(advancedId)
    return `${this.tab === 'broadcast' ? this.retentionInput(id) : ''}
      ${root && block.main.entries.length ? '<h4 class="tm-hoi-section-title">总览</h4>' : ''}
      <ul class="tm-hoi-list">${block.main.entries.map((row) => this.itemHtml(row, main)).join('')}</ul>
      ${block.children.length ? `<h4 class="tm-hoi-section-title">子面板</h4>
        <ul class="tm-hoi-list">${block.children.map((child) => {
          const name = panelTitle(child) ?? '子面板'
          const open = this.expanded.has(child.groupId)
          return `<li class="tm-hoi-fold-section"><div class="tm-hoi-row-line">
            ${this.semanticCheck('child:' + child.groupId, this.semanticRule(target, child), '勾选 ' + name)}
            ${this.fold('child-toggle', child.groupId, name, open)}
            </div>${open ? `<div class="tm-hoi-nested">${this.panelBlock(child, target)}</div>` : ''}</li>`
        }).join('')}</ul>` : ''}
      ${block.extended.entries.length ? `<section class="tm-hoi-fold-section"><div class="tm-hoi-row-line">
        ${this.semanticCheck(advancedId, advanced, '勾选扩展数据')}
        ${this.fold('extension-toggle', id, '扩展数据', advancedOpen)}
        </div>${advancedOpen ? `<div class="tm-hoi-nested"><ul class="tm-hoi-list">${block.extended.entries.map((row) => this.itemHtml(row, advanced)).join('')}</ul></div>` : ''}</section>` : ''}
      ${!block.main.entries.length && !block.children.length && !block.extended.entries.length
        ? '<p class="tm-hoi-empty">当前时间范围没有可读资料。</p>' : ''}`
  }

  private semanticHtml(): string {
    this.visibleRules.clear()
    this.records.clear()
    const target = this.target()
    const active = this.activeGroup()
    const logs = this.tab === 'broadcast' && this.category === 'log'
    const selected = (this.chat().decisions ?? []).some((decision) => decision.checked) ||
      this.chat().picks.length > 0 || this.autoRules().length > 0 || this.chat().groups.length > 0
    const activeRule = target ? this.semanticRule(target, active) : undefined
    return `<div class="tm-hoi-semantic">
      ${!target ? this.directoryHtml() : `<nav class="tm-hoi-crumb" aria-label="游戏资料位置">
        ${button('object-back', this.partition === 'country' ? '国家列表' : '区域列表')}
        <span aria-hidden="true">›</span>
        ${active && !logs ? button('panel-catalogue', subjectTitle(target)) : `<strong>${esc(subjectTitle(target))}</strong>`}
        ${active && !logs ? `<span aria-hidden="true">›</span><strong>${esc(panelTitle(active) ?? '游戏面板')}</strong>` : ''}${this.starHtml(target)}
      </nav>
      ${this.broadcastControls()}
      ${logs ? `${this.list.entries.length ? this.selectAll('events', activeRule, '全选当前事件列表') : ''}
        <ul class="tm-hoi-list">${this.list.entries.map((row) => this.itemHtml(row, activeRule)).join('')}</ul>
        ${!this.pending && !this.list.entries.length ? '<p class="tm-hoi-empty">当前对象暂无事件记录。</p>' : ''}` :
        active ? `${this.blocks.has(active.groupId) ? this.selectAll('panel-detail', activeRule, '全选本面板资料') : ''}
          ${this.panelBlock(active, target, true)}` : this.panelDirectory(target)}`}
      ${this.pending ? '<p role="status" class="tm-hoi-loading">正在读取资料…</p>' : ''}
      ${this.notes ? `<p role="status">${esc(this.notes)}</p>` : ''}
    </div>
    <footer class="tm-hoi-share"><small>${this.prepared?.key === this.key() ? `已整理 ${this.prepared.count} 项` : selected ? '已有勾选' : '尚未勾选'}
      ${this.chat().enabled ? ' · 当前聊天已启用' : ' · 当前聊天未启用'}</small>
      ${this.notice ? `<p role="status">${esc(this.notice)}</p>` : ''}
      ${button('preview', '预览给 AI', '', !this.online || !!this.preparation || !this.host.context().chatMetadata)}
      ${this.preparation ? button('cancel-preview', '取消读取') : ''}</footer>`
  }

  private sourceHtml(): string {
    if (!this.point) return '<p class="tm-hoi-empty">连接 v2 后查看资料。服务尚未读取到战役时可在设置里测试连接。</p>'
    if (this.semantic()) return this.semanticHtml()
    const list = this.list
    this.records.clear()
    const shown = list.entries.slice(0, Math.max(this.pageVisible, this.tab === 'data' ? PAGE : 0))
      .filter((row) => isReading(row) ? readableReading(row, this.names) : row.category !== 'diff' || readableChange(row, this.names))
    const groups = new Map<string, { display: string; group: string; rows: Item[] }>()
    if (this.tab === 'data') {
      for (const row of shown) {
        if (!isReading(row)) continue
        const group = labelField(row.fieldId, this.names, row.keyRaw).group
        const id = this.scope === 'watch' || this.scope === 'world' ? row.subjectId : ''
        const key = JSON.stringify([id, group])
        if (!groups.has(key)) groups.set(key, { display: id ? labelSubject(id, this.names) + ' · ' + group : group, group, rows: [] })
        groups.get(key)!.rows.push(row)
      }
    }
    const chat = this.chat()
    const picked = list.entries.filter((row) => this.selected(row)).length
    const meta = list.total !== undefined ? `已读取 ${list.entries.length} / ${list.total} 条` : `已读取 ${list.entries.length} 条`
    return `<div class="tm-hoi-form tm-hoi-source-controls">
      <div class="tm-hoi-line"><label>范围 <select data-hv-setting="scope">${this.scopeOptions()}</select></label>
      ${this.tab === 'broadcast' ? `<label>类型 <select data-hv-setting="category">
        ${option('log', '事件与决议', this.category)}${option('diff', '存档变化', this.category)}${option('', '全部', this.category)}</select></label>`
        : button('field', '按字段查找')}</div>
      <details${this.editor === 'watch' || this.editor === 'location' ? ' open' : ''}><summary>管理游戏地点</summary>
        <div class="tm-hoi-actions">${button('location', '设置聊天位置')}${button('watch', '添加关注地区')}</div>
        ${this.watches().map((row) => `<div class="tm-hoi-line">${esc(row.name)}
          ${button('unwatch', '取消关注', row.subjectId)}</div>`).join('')}</details>
      ${this.editorHtml()}
      ${this.field && this.tab === 'data' ? `<div class="tm-hoi-line">${esc(labelField(this.field, this.names, this.field).name)}
        ${button('clear-field', '清除字段筛选')}</div>` : ''}
      <div class="tm-hoi-line">${this.groupInput(list.entries, '', '全选当前结果')}
        <small>${esc(meta)}${list.done ? ' · 已到末尾' : ' · 还可继续读取'}</small></div>
      ${this.point.origin === 'partial' && this.point.saveTime ? `<small>上次存档读取 ${esc(this.point.saveTime)}</small>` : ''}
    </div>
    ${this.pending ? '<p role="status">正在从 Windows 读取…</p>' : ''}
    ${!list.entries.length && !this.pending ? `<p class="tm-hoi-empty">${this.scope === 'global'
      ? 'Windows 暂未报告这类全局记录。' : '此范围暂时没有记录，或尚未设置游戏对象。'}</p>` : ''}
    ${this.tab === 'data' ? [...groups.entries()].sort(([,a],[,b]) => Number(a.group === unknownGroup) - Number(b.group === unknownGroup))
      .map(([key, { display, rows }]) => `
      <section class="tm-hoi-collection"><div class="tm-hoi-line">
      <strong>${esc(display)}</strong>${this.groupInput(rows, key, '勾选此组')}</div>
      <ul class="tm-hoi-list">${rows.map((row) => this.itemHtml(row)).join('')}</ul></section>`).join('') :
      `<ul class="tm-hoi-list">${shown.map((row) => this.itemHtml(row)).join('')}</ul>`}
    ${!list.done || shown.length < list.entries.length ? button('more', this.tab === 'broadcast' ? '加载更多广播' : '继续读取', '', this.pending) : ''}
    <div class="tm-hoi-share"><small>${this.prepared?.key === this.key() ? `共选 ${this.prepared.count} 项` : `当前已读记录勾选 ${picked} 项，预览会核对两页完整选择`}
      ${chat.enabled ? ' · 该聊天已开启' : ' · 该聊天未开启使用'}</small>
      ${this.notice ? `<p role="status">${esc(this.notice)}</p>` : ''}
      ${button('preview', '预览给 AI', '', !this.online || !!this.preparation || !this.host.context().chatMetadata)}
      ${this.preparation ? button('cancel-preview', '取消读取') : ''}</div>`
  }

  private settingsHtml(): string {
    const rules = this.draftAuto ?? this.prefs.auto
    const chat = this.chat()
    return `<div class="tm-hoi-form">
      <h4>Windows 私网或本机连接</h4>
      <label>地址 <input type="url" data-hv-setting="address" value="${esc(this.address)}" placeholder="http://127.0.0.1:48141"></label>
      <label>v2 访问令牌 <input type="password" autocomplete="off" data-hv-setting="token" placeholder="使用已保存的令牌时可留空"></label>
      <label><input type="checkbox" data-hv-setting="remember-token"${checked(this.rememberToken)}>连接时记住令牌</label>
      <small>连接成功后保存在此酒馆客户端。下次打开游戏监听时自动连接对应地址。</small>
      <div class="tm-hoi-actions">${button('probe', '测试 v2 连接')}${button('connect', '连接 v2')}${this.api ? button('disconnect', '断开本次连接') : ''}
      ${this.savedCredential ? button('forget-token', '清除已保存的令牌') : ''}</div>
      ${this.notice ? `<p role="status">${esc(this.notice)}</p>` : ''}
      <h4>监听更新</h4>
      <label>时机 <select data-hv-setting="timing">${option('A', 'A · 实时', this.prefs.timing)}
        ${option('B', 'B · 每次暂停', this.prefs.timing)}${option('C', 'C · 每次存档', this.prefs.timing)}</select></label>
      <label>方式 <select data-hv-setting="mode">${option('auto', '自动更新', this.prefs.updateMode)}
        ${option('manual', '手动更新', this.prefs.updateMode)}</select></label>
      ${this.semantic() ? '<small>广播每个区块的显示条数可在广播页单独设置。</small>' :
        `<label>广播每次显示 <input type="number" min="1" max="${MAX_VISIBLE}" step="1" data-hv-setting="page-size" value="${this.prefs.feedPageSize}"> 条</label>`}
      <h4>给 AI 的全局默认规则</h4>
      <label><input type="checkbox" data-hv-setting="enable"${checked(chat.enabled)}${!this.point || !this.host.context().chatMetadata ? ' disabled' : ''}>当前聊天使用勾选资料</label>
      <label>自动勾选范围 <select data-hv-setting="auto-scope">${scopes.map(([id,label]) => option(id, label, rules.scope)).join('')}</select></label>
      <label><input type="checkbox" data-hv-setting="auto-data"${checked(rules.data)}>当前数据</label>
      <label><input type="checkbox" data-hv-setting="auto-log"${checked(rules.log)}>事件与决议</label>
      <label><input type="checkbox" data-hv-setting="auto-diff"${checked(rules.diff)}>存档变化</label>
      <div class="tm-hoi-actions">${button('auto-field', rules.field ? '选择其他字段' : '指定自动勾选的字段', '', !this.point)}
        ${rules.field ? button('clear-auto-field', '清除指定字段') + `<small>${esc(labelField(rules.field, this.names, '').name)}</small>` : ''}</div>
      ${this.editorHtml()}
      <label>自定完整资料字符上限 <input type="number" min="0" step="1" data-hv-setting="max" value="${this.prefs.maxChars}"></label>
      <small>0 使用客户端上限（200 万字符）。超出上限时会提示分批预览，整条资料都不会裁剪。</small>
      ${button('reset-rule', '保存全局规则并重置本聊天勾选')}
      <small>重算两页的选择，包括未显示条目。其他聊天的手动勾选保留。</small>
    </div>`
  }
}
