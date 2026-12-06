import type { StContext } from './types'
import type { Hoi4MapIdentity } from './hoi4-map'
import { esc } from './overlay-dialogs'
import { bridgeAddress, fieldKind, fieldMatches, Hoi4V2, pointAt, tavernConnection, tavernConnectionMessage,
  type TavernConnection, type SharedDirectories, type Broadcast, type Checkpoint, type Field, type Point, type PositionQuery,
  type Preferences, type Query, type Reading, type Status, type Subject, type Timing, type UpdateMode,
  type SemanticGroup, type SemanticRegion, type SemanticPartition, type SemanticBinding, type SemanticChange, type GameWindow } from './hoi4-v2'
import { authorReadingEntries, authorRowKey, bindingTitle, kinds, labelField, labelPoint, labelSubject, panelText, panelTitle, readableChange, readableReading,
  readingLines, readingTitle, readingValue, recordParts, subjectTitle, subjects as subjectKinds, titleOf, unknownGroup, type Names } from './hoi4-v2-display'
import { checkboxState, covers, directoryMatches, partitionOf, updateDecisions,
  type Comparison, type Directory, type SelectionDecision, type SelectionRule } from './hoi4-selection'

const KEY = 'tavern-map-hoi4-v2'
const LEGACY_KEY = 'tavern-map-hoi4'
const CREDENTIAL_KEY = 'tavern-map.hoi4.v2.connection'
type SourceTab = 'data' | 'broadcast'
type Tab = SourceTab | 'overlay' | 'connection' | 'settings'
type ConnectionMode = 'local' | 'shared' | 'remote'
const sharedFields = ['userDataDir', 'gameDir', 'workshopDir'] as const
type Scope = 'player' | 'role' | 'watch' | 'world' | string
type Auto = { scope: Scope; data: boolean; log: boolean; diff: boolean; raw: boolean; field?: string
  logCount?: number; changeCount?: number; panels?: { id: string; name: string }[] }
type QuerySelection = SelectionRule & { group?: string; mapped?: boolean }
type ScopeObject = Subject & { relations?: string[] }
type Pick = { id: string; tab: SourceTab; subject?: string; field?: string; rule?: QuerySelection }
type Prefs = Preferences & { url: string; watches: Record<string, Subject[]>; auto: Auto; maxChars: number; feedPageSize: number; objectPageSize: number
  connectionMode?: ConnectionMode
  lastPoint?: { base: string; point: Point; comparison?: Comparison; comparisons?: Comparison[] }
  windowInterval: 'pull' | 'hour' | 'day' | 'month'; windowStep: number; windowCount: number; retention: Record<string, number> }
type Chat = { binding: string; location: Subject | null; enabled: boolean; picks: Pick[]; exclude: string[]; groups: QuerySelection[]; excludeGroups: QuerySelection[]; decisions?: SelectionDecision[]
  useAuto?: boolean; pausedAuto?: QuerySelection[] }
type Item = Reading | Broadcast
type List = { entries: Item[]; next?: string; through: number; loaded?: number; oldest?: number; total?: number; done: boolean
  previousPages?: (string | undefined)[]; cursor?: string
  pendingPanelRows?: number; unavailablePanelRows?: number; missingEndpoint?: boolean }
type PanelBlock = { children: SemanticGroup[]; main: List; extended: List }
type Host = {
  context: () => StContext; open: (panel: HTMLElement) => void; close: () => void
  realityChanged?: () => void; position?: () => PositionQuery | undefined; overlay?: () => HTMLElement;
  changed: () => void; enabled: () => boolean; preview: () => void; notice: (message: string) => void
}
const scopes = [['player', '我的国家'], ['role', '地图上的我'], ['watch', '星标关注'], ['world', '全部对象']] as const
const tabs = [['data', '当前数据'], ['broadcast', '广播'], ['overlay', '叠加层'], ['connection', '连接'], ['settings', '设置']] as const
const isSourceTab = (tab: Tab): tab is SourceTab => tab === 'data' || tab === 'broadcast'
const PAGE = 150
const GROUP_PAGE = 40
const OBJECT_PAGE_SIZES = [20, GROUP_PAGE, 80]
const GLOBAL_OBJECT: Subject = { subjectId: 'global', gameId: 'global', kind: 'global', name: '全局资料' }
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
const eventEntries = (rows: Broadcast[]): Broadcast[] => {
  const replaced = new Set(rows.flatMap((row) => row.payload.sameAs ?? []))
  return rows.filter((row) => !replaced.has(row.recordId))
}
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
  private tab: Tab = 'connection'
  private scope: Scope = 'player'
  private mappedState: Subject | null = null
  private category = 'log'
  private object: ScopeObject | null = null
  private positionResult?: { key: string; subjects: Subject[]; note: string; reusable: boolean }
  private partition = 'country'
  private partitions: SemanticPartition[] = []
  private objects: ScopeObject[] = []
  private objectCursor?: string
  private objectPage = 0
  private objectsReady = false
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
  private pullWindows: Comparison[] = []
  private selectedPullRevision?: number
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
  private connectionMode: ConnectionMode
  private localConnection?: TavernConnection
  private sharedConnection?: TavernConnection
  private sharedDirectories: SharedDirectories = { userDataDir: '' }
  private editingSharedDirectories = false
  private gameDirectory = ''
  private showGameDirectory = false
  private token = ''
  private rememberToken = false
  private savedCredential?: { base: string; token: string }
  private triedSavedConnection = false
  private connecting?: AbortController
  private editor: 'location' | 'watch' | 'field' | 'auto-field' | 'auto-panel' | null = null
  private query = ''
  private results: (Subject | Field | SemanticGroup)[] = []
  private searchCursor?: string
  private detail?: { id: string; item: Item; loaded?: Broadcast; note?: string }
  private draftAuto: Auto | null = null
  private autoCache?: { key: string; rules: QuerySelection[] }
  private autoRequest?: { key: string; promise: Promise<QuerySelection[]> }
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
      auto: saved?.auto ? { ...saved.auto, scope: saved.auto.scope === 'follow' ? 'player' : saved.auto.scope }
        : { scope: 'player', data: false, log: false, diff: false, raw: false },
      maxChars: saved?.maxChars ?? 0, feedPageSize: limitCount(saved?.feedPageSize ?? PAGE, PAGE),
      objectPageSize: OBJECT_PAGE_SIZES.find((size) => size === saved?.objectPageSize) ?? GROUP_PAGE,
      windowInterval: ['hour', 'day', 'month'].includes(saved?.windowInterval ?? '') ? saved!.windowInterval! : 'pull',
      windowStep: limitCount(saved?.windowStep ?? 1, 1), windowCount: limitCount(saved?.windowCount ?? 12, 12),
      retention: saved?.retention ?? {},
      lastPoint: saved?.lastPoint,
      connectionMode: saved?.connectionMode,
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
    this.connectionMode = saved?.connectionMode === 'local' || saved?.connectionMode === 'shared' || saved?.connectionMode === 'remote'
      ? saved.connectionMode : this.address ? 'remote' : 'local'
    this.rememberToken = !!this.credentialForAddress()
    this.button.type = 'button'
    this.button.className = 'tm-dock-button'
    this.button.textContent = '游戏监听'
    this.button.setAttribute('aria-controls', 'tm-hoi4-panel')
    this.button.setAttribute('aria-expanded', 'false')
    this.button.addEventListener('click', () => this.opened ? this.close() : this.show(this.point ? 'data' : 'connection'))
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
    this.element.addEventListener('toggle', (event) => {
      const details = event.target
      if (!(details instanceof HTMLDetailsElement) || !details.dataset.hvHint || !this.element.contains(details)) return
      if (details.open) this.expanded.add(details.dataset.hvHint)
      else this.expanded.delete(details.dataset.hvHint)
    }, true)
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
      if (field.dataset.hvSetting === 'game-directory') this.gameDirectory = field.value
      const sharedField = sharedFields.find(key => field.dataset.hvSetting === 'shared-' + key)
      if (sharedField) {
        this.sharedDirectories[sharedField] = field.value
        this.editingSharedDirectories = true
        const connect = this.element.querySelector<HTMLButtonElement>('[data-hv-action="submit-shared"]')
        if (connect) connect.disabled = !this.sharedDirectories.userDataDir.trim()
      }
      if (field.dataset.hvSetting === 'query') this.query = field.value
      if (field.dataset.hvSetting === 'object-search') this.objectSearch = field.value
      if (field.dataset.hvSetting === 'group-search') this.groupSearch = field.value
    })
    this.element.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.stopPropagation(); if (this.detail) this.closeDetail(); else this.close(); return }
      const field = event.target
      if (event.key === 'Enter' && field instanceof HTMLInputElement && field.dataset.hvSetting === 'window-count') {
        event.preventDefault()
        void this.change(field).catch((error) => this.report(error))
        return
      }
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
      if (event.key === 'Enter' && (event.target as HTMLElement).dataset.hvSetting === 'game-directory') {
        event.preventDefault()
        void this.click('submit-game-directory', '').catch((error) => this.report(error))
      }
      if (event.key === 'Enter' && (event.target as HTMLElement).dataset.hvSetting?.startsWith('shared-')) {
        event.preventDefault()
        void this.click('submit-shared', '').catch((error) => this.report(error))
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
      this.resetObjects()
      this.objectSearch = ''
      this.objectFilter = ''
    }
    this.partition = partition
    this.enterObject(region)
    this.show(this.tab === 'broadcast' ? 'broadcast' : 'data')
  }

  positionChanged(): void {
    this.positionResult = undefined
    if (this.prefs.auto.scope === 'role') {
      this.invalidate()
      this.updatePrompt()
      this.refreshAuto()
    }
    if (this.opened && this.semantic() && this.scope === 'role' && !this.object && isSourceTab(this.tab)) {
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
    if (tab === 'data' || tab === 'broadcast') this.refreshAuto()
    if (tab === 'connection' && !this.api && !this.triedSavedConnection &&
      (this.connectionMode !== 'remote' || this.credentialForAddress())) {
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
    this.resetObjects()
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
    const chat = this.chat()
    ctx.chatMetadata[KEY] = { ...chat, useAuto: this.usingAuto(chat), ...patch, binding: this.binding() }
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
    return JSON.stringify([this.binding(), this.prefs.auto, this.prefs.windowInterval, this.prefs.windowStep,
      this.prefs.maxChars, this.watches(), this.chat(),
      this.prefs.auto.scope === 'role' ? this.positionKey() : undefined])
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

  private async connect(probe: boolean, retry = false, directory?: string | SharedDirectories): Promise<void> {
    if (this.connecting) return
    if (!probe) this.triedSavedConnection = true
    const local = this.connectionMode !== 'remote'
    const shared = this.connectionMode === 'shared'
    const token = local ? '' : this.token.trim() || this.credentialForAddress() || ''
    const attempt = new AbortController()
    this.connecting = attempt
    this.render()
    let api: Hoi4V2
    let status: Status
    try {
      if (local) {
        const headers = this.host.context().getRequestHeaders
        if (!headers) throw new Error('当前酒馆环境没有本机连接入口，可以使用远程连接。')
        const deadline = Date.now() + 30_000
        const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(35_000)])
        let connection = await tavernConnection(signal, directory ? headers : undefined, directory, shared)
        const waiting = (state: TavernConnection) => state.status === 'starting' || state.status === 'probe_timeout'
        if (!shared && retry && !directory && !waiting(connection) && !['ready', 'disabled', 'access_denied'].includes(connection.status)) {
          connection = await tavernConnection(signal, headers)
        }
        while (waiting(connection) && Date.now() < deadline) {
          this.notice = tavernConnectionMessage(connection)
          this.render()
          await new Promise(resolve => setTimeout(resolve, 750))
          connection = await tavernConnection(signal, undefined, undefined, shared)
        }
        if (shared) {
          this.sharedConnection = connection
          if (connection.directories && (!this.editingSharedDirectories || (directory && connection.status === 'ready'))) {
            this.sharedDirectories = connection.directories
            this.editingSharedDirectories = false
          }
        } else this.localConnection = connection
        if (connection.status !== 'ready' || !connection.instanceId) {
          this.notice = tavernConnectionMessage(connection)
          return
        }
        api = new Hoi4V2('', '', { instanceId: connection.instanceId, headers, shared })
      } else {
        api = new Hoi4V2(this.address.trim(), token)
      }
      status = await api.connect(AbortSignal.any([attempt.signal, AbortSignal.timeout(12_000)]))
      attempt.signal.throwIfAborted()
    } finally {
      this.connecting = undefined
      this.render()
    }
    if (probe) {
      this.notice = local && this.localConnection ? tavernConnectionMessage(this.localConnection)
        : status.streamId ? 'v2 连接及认证通过。' : 'v2 连接通过，等待战役。'
      this.render()
      return
    }
    let credentialNotice = ''
    if (!local) {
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
      this.prefs.url = api.base
    }
    this.connection.abort()
    this.connection = new AbortController()
    this.api = api
    this.online = true
    this.prefs.connectionMode = this.connectionMode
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
    this.tab = shared ? 'connection' : 'data'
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
    }, this.effectiveTiming() === 'A' && this.prefs.updateMode === 'auto' ? 1_000 : 2_000)
  }

  private effectiveTiming(): Timing {
    return this.status?.coverage.sharedSource && this.prefs.timing === 'B' ? 'A' : this.prefs.timing
  }

  private async selectPoint(status: Status, initial: boolean, manual: boolean, signal: AbortSignal): Promise<Point | undefined> {
    const api = this.api
    if (!api || !status.streamId) return
    const timing = this.effectiveTiming()
    if (status.coverage.sharedSource?.status === 'disconnected' && this.point) return
    if (manual) {
      // /v2/update uses the bridge's shared timing setting. Change it only in response to an explicit request.
      if (status.settings.timing !== timing || status.settings.updateMode !== this.prefs.updateMode) {
        await api.json('/v2/settings', signal, {}, { timing, updateMode: this.prefs.updateMode })
      }
      const update = await api.json<{ checkpoint?: Checkpoint; streamId: string; settings?: Preferences }>('/v2/update', signal, {}, {})
      if (update.streamId !== status.streamId) throw new Error('游戏刚切换了战役，请再次更新。')
      if (update.settings?.timing !== timing) throw new Error('桥接的更新时机刚被改动，请再试一次。')
      if (update.checkpoint) return pointAt(status, update.checkpoint)
      status = await api.status(signal)
    }
    if (timing === 'A') return pointAt(status)
    if (timing === 'C') {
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
      const previousShare = this.status?.coverage.sharedSource
      const previousAuthor = this.status?.coverage.semanticGroups?.authorJudgement
      const shared = status.coverage.sharedSource
      const connectionChanged = shared && (JSON.stringify(previousShare) !== JSON.stringify(shared) ||
        this.status?.gameTime !== status.gameTime || this.status?.coverage.semanticGroups?.status !== status.coverage.semanticGroups?.status)
      this.status = status
      this.online = true
      if (manual || this.prefs.updateMode === 'auto') {
        const next = await this.selectPoint(status, !this.point, manual, signal)
        if (manual && this.effectiveTiming() === 'C' && next && this.point?.checkpoint === next.checkpoint) {
          this.notice = '已请求检查存档。发现新存档后可再次更新。'
          this.render()
        } else if (next) await this.applyPoint(next)
      }
      this.host.realityChanged?.()
      const author = status.coverage.semanticGroups?.authorJudgement
      if (this.opened && !this.pending && this.tab === 'broadcast' && this.category === 'diff' &&
          author?.completedForStream !== previousAuthor?.completedForStream && this.point?.streamId === status.streamId) {
        const group = this.activeGroup()
        const block = group && this.blocks.get(group.groupId)
        if (group && block && (block.main.pendingPanelRows || block.extended.pendingPanelRows)) {
          this.blocks.delete(group.groupId)
          await this.loadSemantic('normal', group)
        }
      }
      if (this.opened && !this.pending && this.tab === 'data' && this.target() && author && this.point?.revision === status.snapshotRevision &&
          (author.finished !== previousAuthor?.finished || author.status !== previousAuthor.status)) {
        const group = this.activeGroup()
        if (group) {
          if (this.pendingAuthorText(group)) {
            this.blocks.delete(group.groupId)
            await this.loadSemantic('author-text', group)
          }
        } else await this.loadSemantic('groups')
      }
      if (connectionChanged && this.tab === 'connection') this.render()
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

  private pendingAuthorText(group: SemanticGroup): boolean {
    if (group.titlePending) return true
    const block = this.blocks.get(group.groupId)
    return !!block && (block.main.entries.some((row) => isReading(row) && row.presentation?.pending) ||
      block.extended.entries.some((row) => isReading(row) && row.presentation?.pending) ||
      block.children.some((child) => this.pendingAuthorText(child)))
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
    if (changedStream || changedSemantics || previous?.revision !== next.revision) this.resetObjects()
    const saved = this.prefs.lastPoint
    const sameCampaign = saved?.base === api.base && saved.point.streamId === next.streamId
    let comparisons = sameCampaign ? [...(saved.comparisons ?? (saved.comparison ? [saved.comparison] : []))] : []
    if (previous && changedStream) this.lastComparison = undefined
    if (!changedStream && previous?.revision != null && next.revision != null && previous.revision < next.revision) {
      this.lastComparison = { fromRevision: previous.revision, toRevision: next.revision,
        fromTime: previous.gameTime, toTime: next.gameTime }
      comparisons = [...comparisons.filter((item) => item.toRevision !== next.revision), this.lastComparison].slice(-MAX_VISIBLE)
    }
    if (changedStream || previous?.catalogueRevision !== next.catalogueRevision) { this.names.fields.clear(); this.catalogues.clear() }
    if (changedStream || changedSemantics) {
      this.enterObject(null)
      this.partitions = []
      this.windowAnchors.clear()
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
          category: next.semanticRevision ? this.eventCategory() : 'log', limit: PAGE }, logSignal)) logs = eventEntries([...logs, ...page.items]).slice(-recent)
        if (view.aborted || this.scope !== scope || !this.list.done || this.tab !== 'broadcast' || this.category !== 'log') appendLog = false
        else {
          this.list.entries = eventEntries([...logs.reverse(), ...this.list.entries.filter((row): row is Broadcast => !isReading(row))]).slice(0, recent)
          this.list.total = this.list.entries.length
        }
      } catch (error) {
        if (!view.aborted) throw error
        appendLog = false
      }
    } else appendLog = false
    this.point = next
    this.player = player
    this.prefs.lastPoint = { base: api.base, point: next, comparison: this.lastComparison, comparisons }
    this.host.realityChanged?.()
    this.savePrefs()
    this.notice = ''
    if (oldBinding !== this.binding()) { this.generating = null; this.invalidate() }
    else if (!this.prepared?.previewed && !this.generating) this.prepared = undefined
    if (!appendLog && !keepData) this.resetView()
    this.updatePrompt()
    this.refreshAuto()
    if (this.opened && isSourceTab(this.tab) && !appendLog && !keepData) {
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
      this.pullWindows = []
      this.selectedPullRevision = undefined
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
      if (this.semantic()) {
        const ids = this.currentPositionResult()?.subjects.map(subject => subject.subjectId)
        return ids?.length ? ids : null
      }
      const subject = this.chat().location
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
    if (this.scope === 'world') return { partition: this.partition, search: this.objectFilter || undefined,
      includeGlobal: this.matchesGlobal() }
    if (this.scope === 'player' && this.player && ['state', 'province', 'strategic_region'].includes(this.partition))
      return { partition: this.partition, country: 'country:' + this.player, search: this.objectFilter || undefined }
  }

  private localObjects(): ScopeObject[] {
    let rows: Subject[] = []
    if (this.scope === 'watch') rows = this.watches()
    if (this.scope === 'player' && this.country()) rows = [this.country()!]
    if (this.scope === 'role') rows = this.currentPositionResult()?.subjects ?? []
    return rows.filter((row) => directoryMatches({ partition: this.partition, search: this.objectFilter || undefined }, row))
  }

  private matchesGlobal(): boolean {
    return this.scope === 'world' && directoryMatches({ partition: 'global', search: this.objectFilter || undefined }, GLOBAL_OBJECT)
  }

  private positionKey(): string | undefined {
    const point = this.point
    const source = this.sourceIdentity()
    const place = this.host.position?.()
    if (!place || !source || !point) return
    return JSON.stringify([source.api.base, source.playsetId, source.mapId, point.streamId, point.semanticRevision,
      place.lng, place.lat, this.partition, this.partition === 'country' ? point.revision : null])
  }

  private currentPositionResult(): typeof this.positionResult {
    return this.positionResult?.key === this.positionKey() ? this.positionResult : undefined
  }

  private async positionCountries(provinces: Subject[], point: Point, api: Hoi4V2, signal: AbortSignal): Promise<Subject[]> {
    if (point.revision == null) return []
    const query = this.semanticQuery(point)
    const owner = async (id: string, fieldId: string) => {
      const page = await api.page<Reading>('/v2/readings', { ...query, subjectId: id, fieldId, limit: 1 }, signal)
      const value = page.items[0]?.value
      return value && ['present', 'derived'].includes(value.status) ? value.text : undefined
    }
    const tags = await Promise.all(provinces.map(async province =>
      await owner(province.subjectId, 'province.owner') ||
      (province.parentId ? await owner(province.parentId, 'state.owner') : undefined)))
    const subjects: Subject[] = []
    for (const tag of new Set(tags.filter(Boolean))) {
      const id = 'country:' + tag
      const page = await api.page<Subject>('/v2/subjects', { streamId: point.streamId, kind: 'country', q: id, limit: GROUP_PAGE }, signal)
      const country = page.items.find(item => item.subjectId === id)
      if (country) subjects.push(country)
    }
    return subjects
  }

  private async positionDirectory(point: Point, signal: AbortSignal): Promise<void> {
    const key = this.positionKey()
    const source = this.sourceIdentity()
    const place = this.host.position?.()
    const partition = this.partition
    if (!key || !source || !place || !point.semanticRevision || this.currentPositionResult()?.reusable) return
    const located = await source.api.locate(place, { streamId: point.streamId, semanticRevision: point.semanticRevision,
      playsetId: source.playsetId, mapId: source.mapId }, signal)
    signal.throwIfAborted()
    if (key !== this.positionKey()) return
    const subjects = partition === 'country' ? await this.positionCountries(located.regions.province, point, source.api, signal)
      : located.regions[partition] ?? []
    signal.throwIfAborted()
    if (key !== this.positionKey()) return
    const reason: Record<string, string> = {
      map_not_aligned: '这套地图尚未配准到现实经纬度。',
      position_index_failed: '桥接没能准备位置索引，请查看桥接状态。',
      position_index_timeout: '桥接准备位置索引超时。',
      position_query_timeout: '位置查询超时，可以重新读取。',
    }
    const note = located.status === 'unavailable' ? reason[located.reason ?? ''] ?? '当前游戏地图还无法查位置。'
      : located.status === 'outside' ? '当前位置不在这套游戏地图的覆盖内。'
      : subjects.length === 0 ? '当前游戏资料里，这个位置没有所选区划。'
      : located.status === 'boundary' ? '当前位置落在区划边界，已列出命中的候选。' : ''
    this.positionResult = { key, subjects, note, reusable: located.status !== 'unavailable' }
  }

  private retentionKey(groupId?: string): string {
    return JSON.stringify([this.point?.streamId, this.target()?.subjectId, this.category, groupId ?? this.activeGroup()?.groupId])
  }

  private retained(groupId?: string): number { return limitCount(this.prefs.retention[this.retentionKey(groupId)] ?? 100, 100) }

  private comparison(): Comparison | undefined {
    const point = this.point
    if (this.prefs.windowInterval === 'pull') {
      return this.pullWindows.find((item) => item.toRevision === this.selectedPullRevision)
        ?? (this.lastComparison?.toRevision === point?.revision ? this.lastComparison : undefined)
    }
    return this.windowComparison(this.selectedWindow, point)
  }

  private eventCategory(): string {
    return this.status?.coverage.semanticGroups?.authorJudgement ? 'event' : 'log'
  }

  private async existingComparison(point: Point, signal: AbortSignal): Promise<void> {
    if (!this.api || this.lastComparison?.toRevision === point.revision || point.revision == null || point.revision < 2) return
    const [latest] = await this.readPullWindows(point, 1, signal)
    if (this.point === point && latest?.toRevision === point.revision) this.lastComparison = latest
  }

  private async readPullWindows(point: Point, count: number, signal: AbortSignal): Promise<Comparison[]> {
    if (!this.api || point.revision == null) return []
    const found = new Map<number, Comparison>()
    const saved = this.prefs?.lastPoint;
    for (const item of saved?.point?.streamId === point.streamId ? saved?.comparisons ?? [] : []) {
      if (item.toRevision <= point.revision) found.set(item.toRevision, item)
    }
    let throughSeq = point.through
    let span = PAGE
    while (throughSeq > 0) {
      const after = Math.max(0, throughSeq - span)
      for await (const page of this.api.pages<Broadcast>('/v2/broadcast', { streamId: point.streamId,
        category: 'diff', kind: 'save_pair', throughSeq, after, limit: PAGE }, signal)) {
        for (const row of page.items) {
          const pair = row.payload.changes
          if (!pair || pair.fromRevision >= pair.toRevision || pair.toRevision > point.revision || found.has(pair.toRevision)) continue
          found.set(pair.toRevision, { ...pair, fromTime: row.payload.saveEvents?.fromGameTime,
            toTime: row.payload.saveEvents?.toGameTime ?? row.gameTime, origin: 'existing_pair' })
        }
      }
      if ([...found.values()].filter((item) => item.origin === 'existing_pair').length >= count) break
      throughSeq = after
      span *= 2
    }
    signal.throwIfAborted()
    return [...found.values()].sort((a, b) => b.toRevision - a.toRevision).slice(0, count)
  }

  private windowComparison(item: GameWindow | undefined, point: Point | null): Comparison | undefined {
    const compare = item?.changeRequest
    if (compare && point?.revision != null && compare.toRevision <= point.revision && compare.fromRevision !== compare.toRevision) return {
      ...compare, fromTime: item.fromSampleTime, toTime: item.toSampleTime,
    }
  }

  private semanticRule(target?: Subject, group?: SemanticGroup, detail: Partial<SelectionRule> = {}): SelectionRule | undefined {
    const semanticRevision = this.point?.semanticRevision
    if (!semanticRevision || !isSourceTab(this.tab)) return
    const category = this.tab === 'broadcast' ? this.category : undefined
    const comparison = category === 'diff' ? this.comparison() : undefined
    if (category === 'diff' && (!comparison || comparison.fromRevision === comparison.toRevision)) return
    const groupItem = category !== 'log' ? group : undefined
    const groupId = groupItem?.groupId
    return { tab: this.tab, category, semanticRevision, comparison, ids: target ? [target.subjectId] : [],
      via: this.directory(), viaPanelSearch: this.groupFilter || undefined,
      gameGroup: groupId, groupName: groupItem ? panelTitle(groupItem) : undefined,
      saveSection: groupItem?.readings?.saveSection,
      dataSource: groupItem ? (groupItem.readings?.saveSection ? 'save' : 'panel') : undefined,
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

  private async *panelPages(id: string, point: Point, signal: AbortSignal, query?: string, parent?: string,
    includeEngine = true, dataSource?: SelectionRule['dataSource']): AsyncGenerator<SemanticGroup[]> {
    if (dataSource === 'save' || point.revision == null || parent?.startsWith('engine:') || parent?.startsWith('save:')) return
    if (id !== 'global' && this.status?.coverage.semanticGroups?.panelTree) {
      for await (const page of this.api!.pages<SemanticGroup>('/v2/semantics', { ...this.semanticQuery(point),
        kind: 'group', subjectId: id, parentGroupId: parent, tier: parent ? undefined : 'main', q: query, limit: PAGE }, signal)) {
        // 子组跟随游戏原有结构。主目录只放确认适用、且确实有游戏标题的面板。
        yield page.items.filter(group => group.availability?.applicable !== false &&
          (parent || (group.availability?.listing === 'available' && group.panelTitle && panelTitle(group))))
      }
    }
    if (parent || !includeEngine || !id.startsWith('country:')) return
    for await (const page of this.api!.pages<SemanticGroup>('/v2/semantics', { streamId: point.streamId,
      snapshotRevision: point.revision, kind: 'group', source: 'engine', subjectId: id, q: query, limit: PAGE }, signal)) {
      yield page.items.filter((group) => panelTitle(group) && group.availability?.observed !== false)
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

  private resetObjects(): void {
    this.objects = []
    this.objectsReady = false
    this.objectCursor = undefined
    this.objectPage = 0
  }

  private async selectObjects(signal: AbortSignal, index: number): Promise<void> {
    const directory = this.directory()
    const size = this.prefs.objectPageSize
    if (directory && (!this.objectsReady || (this.objectCursor && this.objects.length <= (index + 1) * size))) {
      const objects = new Map(this.objects.map((item) => [item.subjectId, item]))
      let next = this.objectCursor
      for await (const page of this.directoryPages(directory, this.point!, signal, next)) {
        for (const row of page.objects) {
          const existing = objects.get(row.subjectId)
          objects.set(row.subjectId, { ...row, relations: [...new Set([...(existing?.relations ?? []), ...(row.relations ?? [])])] })
        }
        next = page.next
        // One extra object proves the next display page is non-empty, even with filtered API pages.
        if (objects.size > (index + 1) * size) break
      }
      signal.throwIfAborted()
      this.objects = [...objects.values()]
      this.objectCursor = next
      this.objectsReady = true
    }
    const count = directory ? this.objects.length : this.localObjects().length
    this.objectPage = Math.min(index, Math.max(0, Math.ceil(count / size) - 1))
  }

  private async readWindows(point: Point, end: string, count: number, signal: AbortSignal): Promise<{items: GameWindow[]; anchor?: string}> {
    const interval = this.prefs.windowInterval
    const step = this.prefs.windowStep
    const key = JSON.stringify([point.streamId, interval, step])
    let anchor = this.windowAnchors.get(key)
    if (!anchor) {
      const first = await this.api!.page<GameWindow>('/v2/windows', { streamId: point.streamId, interval, step, limit: 1 }, signal)
      anchor = first.items[0]?.startGameTime
      if (!anchor) return { items: [] }
      this.windowAnchors.set(key, anchor)
    }
    if (end <= anchor) return { items: [], anchor }
    const to = new Date(end + 'Z')
    const first = new Date(anchor + 'Z')
    let from: Date
    if (interval === 'month') {
      const months = (to.getUTCFullYear() - first.getUTCFullYear()) * 12 + to.getUTCMonth() - first.getUTCMonth()
      from = new Date(first)
      from.setUTCMonth(first.getUTCMonth() + Math.max(0, Math.floor(months / step) - count) * step)
    } else {
      const stepMs = step * (interval === 'day' ? 86_400_000 : 3_600_000)
      const slots = Math.max(0, Math.floor((to.getTime() - first.getTime()) / stepMs) - count)
      from = new Date(first.getTime() + slots * stepMs)
    }
    const start = from.toISOString().slice(0, 16)
    const items: GameWindow[] = []
    for await (const page of this.api!.pages<GameWindow>('/v2/windows', { streamId: point.streamId, interval,
      step, fromGameTime: start, toGameTime: end, limit: PAGE }, signal)) items.push(...page.items)
    signal.throwIfAborted()
    return { items, anchor }
  }

  private async selectWindows(signal: AbortSignal, older = false): Promise<void> {
    const point = this.point!
    if (this.prefs.windowInterval === 'pull') {
      const recent = await this.readPullWindows(point, this.prefs.windowCount, signal)
      this.pullWindows = recent.reverse()
      this.selectedPullRevision = this.pullWindows.at(-1)?.toRevision
      return
    }
    const end = older ? this.windows[0]?.startGameTime : point.gameTime
    if (!end) return
    const { items, anchor } = await this.readWindows(point, end, this.prefs.windowCount, signal)
    this.windows = items.filter((item) => !older || item.startGameTime < end).slice(-this.prefs.windowCount)
    this.windowCursor = anchor && this.windows[0]?.startGameTime > anchor ? this.windows[0].startGameTime : undefined
    this.selectedWindow = this.windows.at(-1)
  }

  private async *semanticItems(rule: QuerySelection, point: Point, signal: AbortSignal, cursor?: string): AsyncGenerator<{ entries: Item[]; next?: string
    pendingPanelRows?: number; unavailablePanelRows?: number; missingEndpoint?: boolean }> {
    const api = this.api!
    if (rule.semanticRevision !== point.semanticRevision) return
    const scope = scopedQuery(rule.ids)
    if (rule.category === 'log') {
      for await (const page of api.pages<Broadcast>('/v2/broadcast', { streamId: point.streamId, ...scope,
        throughSeq: Math.min(rule.throughSeq ?? point.through, point.through), category: this.eventCategory(), limit: GROUP_PAGE }, signal))
        yield { entries: page.items, next: page.nextCursor ?? undefined }
      return
    }
    if (point.revision == null) return
    const saveSection = rule.saveSection
    if (saveSection && rule.tier === 'extended') return
    const engine = rule.gameGroup?.startsWith('engine:')
    if (engine && (rule.tier === 'extended' || rule.ids.length !== 1)) return
    if (engine && rule.tab === 'data') {
      // 读不懂的条目不列。作者报告里同一读数的两份（合成值和存档原值、名称别名）只留说明更多的一份。
      const entries: Reading[] = []
      const kept = new Map<string, number>()
      const notes = (row: Reading) => (authorReadingEntries(row, this.names) ?? []).reduce((n, entry) => n + entry.notes.length, 0)
      for await (const page of api.pages<Reading>('/v2/readings', { streamId: point.streamId, snapshotRevision: point.revision,
        subjectId: rule.ids[0], groupId: rule.gameGroup, fieldId: rule.field, limit: PAGE }, signal)) {
        for (const row of page.items) {
          if (!readableReading(row, this.names)) continue
          const shown = { ...row, presentation: { name: readingTitle(row, this.names), group: rule.groupName ?? '' } }
          const key = authorRowKey(row, this.names)
          const index = key ? kept.get(key) : undefined
          if (index === undefined) {
            if (key) kept.set(key, entries.length)
            entries.push(shown)
          } else if (notes(row) > notes(entries[index])) entries[index] = { ...shown, presentation: entries[index].presentation }
        }
      }
      yield { entries }
      return
    }
    if (rule.tab === 'data' && rule.gameGroup && !saveSection && rule.ids.length === 1) {
      const subjectId = rule.ids[0]
      for await (const page of api.pages<SemanticBinding>('/v2/semantics', { ...this.semanticQuery(point), kind: 'binding',
        groupId: rule.gameGroup, fieldId: rule.field, subjectId, tier: rule.tier, limit: PAGE }, signal)) {
        const entries: Reading[] = []
        for (const binding of page.items) {
          if (rule.direct && binding.groupId !== rule.gameGroup) continue
          const text = panelText(binding)
          const fieldId = binding.fieldIds[0] ?? ''
          const recordId = JSON.stringify([subjectId, binding.bindingId])
          entries.push({ recordId, subjectId, fieldId, entryOrdinal: 0, keyRaw: binding.displayName,
            value: { text, type: 'text', json: null, raw: null, status: binding.filled?.status ?? binding.bindingStatus },
            source: 'game_panel', observedAt: point.saveTime ?? point.gameTime ?? '', content: null,
            bindingIds: [binding.bindingId], groupIds: [binding.groupId], tier: binding.tier,
            presentation: { name: binding.displayName || '面板文字', group: rule.groupName ?? '', panelRow: true,
              parentBindingId: binding.parentBindingId, pending: binding.filled?.unresolved.some(item => item.reason === 'author_observation_pending') } })
        }
        yield { entries, next: page.nextCursor ?? undefined }
      }
      return
    }
    const query: Query = { ...this.semanticQuery(point), ...scope, groupId: saveSection ? undefined : rule.gameGroup,
      saveSection, fieldId: rule.field, limit: PAGE, cursor }
    const bindings = new Map<string, { binding: SemanticBinding; name: string }>()
    const compareRows = rule.gameGroup?.startsWith('group:') && rule.ids.length === 1 && this.status?.coverage.semanticGroups?.panelTree
    const unifiedComparison = compareRows && this.status?.coverage.semanticGroups?.panelRowComparison
    const coveredFields = new Set<string>()
    const remember = (binding: SemanticBinding) => {
      if (rule.direct && binding.groupId !== rule.gameGroup) return
      const name = bindingTitle(binding)
      if (!name) return
      for (const id of binding.fieldIds) {
        const previous = bindings.get(id)?.binding
        if (!previous || (previous.tier !== 'main' && binding.tier === 'main') ||
            (previous.tier === binding.tier && binding.groupId === rule.gameGroup)) bindings.set(id, { binding, name })
      }
    }
    if (!saveSection && !engine && !unifiedComparison) for await (const page of api.pages<SemanticBinding>('/v2/semantics', { ...this.semanticQuery(point), kind: 'binding',
      groupId: rule.gameGroup, fieldId: rule.field, subjectId: rule.ids.length === 1 ? rule.ids[0] : undefined, limit: PAGE }, signal)) {
      for (const binding of page.items) remember(binding)
    }
    const presentation = (fieldId: string) => {
      if (saveSection) {
        const field = labelField(fieldId, this.names, '')
        const key = fieldId === saveSection ? rule.groupName ?? fieldId : fieldId.slice(saveSection.length).replace(/^\./, '')
        return { name: field.known ? field.name : key, group: rule.groupName ?? '', unit: field.unit, rawSave: true }
      }
      const found = bindings.get(fieldId)
      if (!found || (rule.tier && rule.tier !== found.binding.tier) ||
          (rule.direct && found.binding.groupId !== rule.gameGroup)) return
      return { name: found.name, group: rule.groupName ?? '', unit: found.binding.unit ?? undefined,
        bindingId: found.binding.bindingId, parentBindingId: found.binding.parentBindingId }
    }
    if (rule.tab === 'data') {
      for await (const page of api.pages<Reading>('/v2/readings', { ...query, tier: saveSection ? undefined : rule.tier }, signal)) {
        if (saveSection) await this.fieldsFor(page.items, point, signal, saveSection)
        const entries = page.items.flatMap((row) => {
          const view = presentation(row.fieldId)
          if (!view && ((!saveSection && rule.gameGroup) || !labelField(row.fieldId, this.names, '').known)) return []
          const presented = view ? { ...row, presentation: view } : row
          return readableReading(presented, this.names) ? [presented] : []
        })
        yield { entries, next: page.nextCursor ?? undefined }
      }
      return
    }
    if (!rule.comparison) return
    const { fromRevision, toRevision, fromTime, toTime } = rule.comparison
    if (compareRows) {
      const subjectId = rule.ids[0]
      for await (const page of api.pages<SemanticBinding>('/v2/semantics', { ...this.semanticQuery(point), snapshotRevision: toRevision,
        compareFromRevision: fromRevision, kind: 'binding', groupId: rule.gameGroup, fieldId: rule.field, subjectId, tier: rule.tier, limit: PAGE }, signal)) {
        const entries: Broadcast[] = []
        let pendingPanelRows = 0
        let unavailablePanelRows = 0
        for (const binding of page.items) {
          if (unifiedComparison) remember(binding)
          const change = binding.comparison
          if (!change || (rule.direct && binding.groupId !== rule.gameGroup)) continue
          if (change.pending || change.status === 'pending') pendingPanelRows += 1
          if (change.status === 'unavailable') unavailablePanelRows += 1
          if (change.status !== 'modified') continue
          for (const field of change.changedFields ?? []) coveredFields.add(field)
          entries.push({ recordId: JSON.stringify([subjectId, binding.bindingId, fromRevision, toRevision]), seq: 0,
            category: 'diff', kind: 'field_change', title: '', source: 'game_panel_comparison', gameTime: toTime ?? null,
            observedAt: '', payload: { subjectId, old: { valueText: change.old }, new: { valueText: change.new },
              comparison: { fromRevision, toRevision, fromTime, toTime, group: rule.groupName, partial: change.partial,
                bindingId: binding.bindingId, parentBindingId: binding.parentBindingId } } })
        }
        yield { entries, pendingPanelRows, unavailablePanelRows, next: page.nextCursor ?? undefined }
      }
      if (unifiedComparison && (!bindings.size || [...bindings.keys()].every(field => coveredFields.has(field)))) return
    }
    delete query.snapshotRevision
    for await (const page of api.pages<SemanticChange>('/v2/changes', { ...query, fromRevision, toRevision }, signal)) {
      if (saveSection) await this.fieldsFor(page.items, point, signal, saveSection)
      const entries = page.items.flatMap((item): Broadcast[] => {
        if (coveredFields.has(item.fieldId)) return []
        const view = engine ? { group: rule.groupName ?? '' } : presentation(item.fieldId)
        if (!view && ((!saveSection && rule.gameGroup) || !labelField(item.fieldId, this.names, '').known)) return []
        const convert = (value: SemanticChange['old']) => value ? { ...value, valueText: value.text, valueJson: value.json, valueType: value.type } : undefined
        const row: Broadcast = { recordId: item.changeId, seq: 0, category: 'diff', kind: 'field_change', title: '', gameTime: toTime ?? null,
          observedAt: item.new?.observedAt ?? item.old?.observedAt ?? '', source: 'snapshot_diff',
          payload: { subjectId: item.subjectId, fieldId: item.fieldId, old: convert(item.old), new: convert(item.new),
            comparison: { ...item.evidence, delta: item.delta, fromTime, toTime, ...view } } }
        return readableChange(row, this.names) ? [row] : []
      })
      yield { entries, next: page.nextCursor ?? undefined, missingEndpoint: page.coverage?.status === 'engine_panel_endpoint_unavailable' }
    }
  }

  private async readList(rule: SelectionRule, signal: AbortSignal, limit?: number, cursor?: string): Promise<List> {
    const point = this.point!
    if (rule.category === 'log' && limit !== undefined) {
      const entries = await this.recentEvents(rule, point, limit, signal)
      return { entries: entries.reverse(), through: point.through, done: true }
    }
    const entries: Item[] = []
    let next: string | undefined
    let pendingPanelRows = 0
    let unavailablePanelRows = 0
    let missingEndpoint = false
    for await (const page of this.semanticItems(rule, point, signal, cursor)) {
      entries.push(...page.entries)
      pendingPanelRows += page.pendingPanelRows ?? 0
      unavailablePanelRows += page.unavailablePanelRows ?? 0
      missingEndpoint ||= page.missingEndpoint === true
      next = page.next
      if (limit !== undefined && entries.length >= limit) break
    }
    signal.throwIfAborted()
    const visible = rule.category === 'log' ? entries.reverse() : limit === undefined ? entries : entries.slice(0, limit)
    return { entries: visible, next, through: point.through, done: !next && (limit === undefined || entries.length <= limit),
      ...(pendingPanelRows ? { pendingPanelRows } : {}), ...(unavailablePanelRows ? { unavailablePanelRows } : {}),
      ...(missingEndpoint ? { missingEndpoint } : {}) }
  }

  private async loadBlock(group: SemanticGroup, signal: AbortSignal): Promise<void> {
    if (this.blocks.has(group.groupId)) return
    const directory = this.target()
    if (!directory) return
    const main = this.semanticRule(directory, group, { direct: true })
    const extended = this.semanticRule(directory, group, { tier: 'extended', direct: true })
    if (!main || !extended) return
    if (this.tab === 'data' && group.groupId.startsWith('group:') && this.status?.coverage.semanticGroups?.panelTree) {
      const point = this.point!
      const subtree = async () => {
        const groups = [group]
        for await (const page of this.api!.pages<SemanticGroup>('/v2/semantics', { ...this.semanticQuery(point),
          kind: 'group', subjectId: directory.subjectId, ancestorGroupId: group.groupId, limit: PAGE }, signal)) {
          groups.push(...page.items.filter((item) => item.availability?.applicable !== false))
        }
        return groups
      }
      const [groups, mainRows, extendedRows] = await Promise.all([
        subtree(), this.readList({ ...main, direct: false }, signal), this.readList({ ...extended, direct: false }, signal),
      ])
      signal.throwIfAborted()
      const titles = new Map(groups.map((item) => [item.groupId, panelTitle(item)]))
      const byGroup = new Map(groups.map((item) => [item.groupId, { children: [], main: emptyList(), extended: emptyList() } as PanelBlock]))
      for (const item of groups) {
        if (item.parentGroupId) byGroup.get(item.parentGroupId)?.children.push(item)
      }
      for (const [tier, rows] of [['main', mainRows], ['extended', extendedRows]] as const) {
        for (const row of rows.entries) {
          if (!isReading(row)) continue
          const owner = row.groupIds?.[0] ?? ''
          const block = byGroup.get(owner)
          if (block) block[tier].entries.push(row.presentation
            ? { ...row, presentation: { ...row.presentation, group: titles.get(owner) ?? '' } } : row)
        }
      }
      for (const [id, block] of byGroup) this.blocks.set(id, block)
      return
    }
    const limit = this.tab === 'broadcast' ? this.retained(group.groupId) : main.saveSection ? PAGE : undefined
    const [mainRows, extendedRows, children] = await Promise.all([
      this.readList(main, signal, limit), this.readList(extended, signal, limit),
      this.readGroups(directory, signal, undefined, group.groupId),
    ])
    signal.throwIfAborted()
    this.blocks.set(group.groupId, { children, main: mainRows, extended: extendedRows })
  }

  private async loadSemantic(mode = 'normal', group?: SemanticGroup, objectPage = this.objectPage): Promise<void> {
    const point = this.point
    if (!point || !this.api || this.pending || !isSourceTab(this.tab)) return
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
        let player = page.items.find((item) => item.subjectId === playerId)
        if (player && point.revision != null && (!player.name || player.name === player.gameId)) {
          try {
            const report = await this.api.page<Reading>('/v2/readings', { streamId: point.streamId,
              snapshotRevision: point.revision, subjectId: playerId, groupId: 'engine:overview', fieldId: 'engine:overview.name', limit: 1 }, signal)
            const name = report.items[0]?.value.text
            if (name) player = { ...player, name }
          } catch (error) { if (signal.aborted) throw error }
        }
        if (player) this.names.subjects.set(playerId, player)
      }
      if (!this.partitions.length) {
        const page = await this.api.page<SemanticPartition>('/v2/semantics', { ...this.semanticQuery(), kind: 'partition', limit: GROUP_PAGE }, signal)
        signal.throwIfAborted()
        this.partitions = page.items
      }
      const changes = this.tab === 'broadcast' && this.category === 'diff'
      if (mode === 'older-windows') await this.selectWindows(signal, true)
      else if (changes && (this.prefs.windowInterval === 'pull' ? !this.pullWindows.length : !this.windows.length)) await this.selectWindows(signal)
      const target = this.target()
      if (!target) {
        if (this.scope === 'role') await this.positionDirectory(point, signal)
        await this.selectObjects(signal, objectPage)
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
      let block = group ?? this.activeGroup()
      if (mode === 'author-text' && block?.titlePending) {
        const { items } = await this.api.page<SemanticGroup>('/v2/semantics', { ...this.semanticQuery(point),
          kind: 'group', groupId: block.groupId, subjectId: target.subjectId, limit: 1 }, signal)
        const updated = items[0]
        if (updated) {
          this.groupPath = this.groupPath.map(item => item.groupId === updated.groupId ? updated : item)
          this.groups = this.groups.map(item => item.groupId === updated.groupId ? updated : item)
          block = updated
        }
      }
      if (block) {
        await this.loadBlock(block, signal)
      } else if (mode === 'groups' || !this.groups.length) {
        this.groups = await this.readGroups(target, signal, this.groupFilter || undefined)
      }
    } finally {
      if (!request.aborted) { this.pending = false; this.render() }
    }
  }

  private async fieldsFor(rows: (Item | SemanticChange)[], point: Point, signal: AbortSignal, section?: string): Promise<void> {
    const missing = new Map<string, string[]>()
    for (const item of rows) {
      const { fieldId: field, subjectId: subject } = 'fieldId' in item ? item : item.payload
      if (!field || this.names.fields.has(field) || this.names.fields.has(fieldKind(field)) || !subject) continue
      if (section && labelField(field, this.names, '').known) continue
      const kind = subject.split(':')[0] ?? 'global'
      if (!missing.has(kind)) missing.set(kind, [])
      missing.get(kind)!.push(field)
    }
    await Promise.all([...missing].map(async ([kind, fields]) => {
      const key = section ? JSON.stringify([kind, section]) : kind
      if (this.catalogues.has(key)) return
      const q = section && fields.every((id) => id.startsWith(section + '.')) ? section + '.' : section
      for await (const page of this.api!.pages<Field>('/v2/catalogue', {
        streamId: point.streamId, subjectKind: kind, q, limit: 1000,
      }, signal)) {
        if (point.catalogueRevision && page.catalogueRevision !== point.catalogueRevision) throw new Error('字段名录已变更，请先更新战役。')
        for (const field of page.items) this.names.fields.set(field.fieldId, field)
      }
      this.catalogues.add(key)
    }))
  }

  private async load(reset = false): Promise<void> {
    if (reset) this.resetView()
    if (!isSourceTab(this.tab)) { this.render(); return }
    if (this.semantic()) { await this.loadSemantic(); return }
    const api = this.api
    const point = this.point
    const ids = this.scopeIds(this.scope)
    if (!api || !point || !ids || this.pending || this.list.done) { this.render(); return }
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
    if (!ids || !isSourceTab(this.tab)) return
    const entry = group ? JSON.parse(group) as [string, string] : null
    return this.tab === 'data' ? { tab: 'data', ids: entry?.[0] ? [entry[0]] : ids, field: this.field || undefined, group: entry?.[1] }
      : { tab: 'broadcast', ids, category: this.category || undefined }
  }

  private usingAuto(chat = this.chat()): boolean {
    const { data, log, diff } = this.prefs.auto
    return chat.useAuto ?? (!!chat.binding && (data || log || diff))
  }

  private autoKey(): string {
    return JSON.stringify([this.binding(), this.point, this.prefs.auto, this.prefs.windowInterval, this.prefs.windowStep, this.watches(),
      this.prefs.auto.scope === 'role' ? this.positionKey() : undefined])
  }

  private baseAutoRules(comparisons: Comparison[], includeLogs: boolean): QuerySelection[] {
    const auto = this.prefs.auto
    const ids = this.scopeIds(auto.scope)
    if (!ids) return []
    const semanticRevision = this.point?.semanticRevision
    if (semanticRevision) {
      const automatic = (tab: SourceTab, category?: string): QuerySelection[] => {
        const targets = ids.length ? ids : ['']
        const base = targets.map((id) => ({ tab, ids: id ? [id] : [], category,
          field: tab === 'data' ? auto.field : undefined, mapped: true, semanticRevision,
          directory: !id && category !== 'log' ? { partition: 'country', includeGlobal: true } : undefined,
          panelList: category !== 'log' && (tab !== 'data' || !auto.field), tier: category === 'log' ? undefined : 'main' }))
        return category === 'log' || !auto.panels?.length ? base
          : base.flatMap((rule) => auto.panels!.map(({ id, name }) => ({ ...rule, gameGroup: id, groupName: name, panelList: false })))
      }
      return [...(auto.data ? automatic('data') : []), ...(auto.log && includeLogs ? automatic('broadcast', 'log') : []),
        ...(auto.diff ? comparisons.flatMap((comparison) => automatic('broadcast', 'diff').map((rule) => ({ ...rule, comparison }))) : [])]
    }
    return [
      ...(auto.data ? [{ tab: 'data' as const, ids, field: auto.field, mapped: !auto.raw }] : []),
      ...(auto.log && includeLogs ? [{ tab: 'broadcast' as const, ids, category: 'log' }] : []),
      ...(auto.diff ? [{ tab: 'broadcast' as const, ids, category: 'diff', mapped: !auto.raw }] : []),
    ]
  }

  private autoRules(): QuerySelection[] {
    const chat = this.chat()
    if (!this.usingAuto(chat)) return chat.pausedAuto ?? []
    if (this.autoCache?.key === this.autoKey()) return this.autoCache.rules
    return this.baseAutoRules([], !this.prefs.auto.logCount)
  }

  private async recentEvents(rule: QuerySelection, point: Point, limit: number, signal: AbortSignal): Promise<Broadcast[]> {
    const found: Broadcast[] = []
    let end = Math.min(point.through, rule.throughSeq ?? point.through)
    let span = Math.max(PAGE, limit)
    // The bridge pages forward. Read successive non-overlapping ranges backwards until we have enough.
    while (end > 0 && found.length < limit) {
      const after = Math.max(0, end - span)
      const batch: Broadcast[] = []
      for await (const page of this.api!.pages<Broadcast>('/v2/broadcast', { streamId: point.streamId,
        ...scopedQuery(rule.ids), category: this.eventCategory(), after, throughSeq: end, limit: PAGE }, signal)) batch.push(...page.items)
      found.splice(0, found.length, ...eventEntries([...batch, ...found]).slice(-limit))
      end = after
      span *= 2
    }
    signal.throwIfAborted()
    return found
  }

  private loadAuto(): Promise<QuerySelection[]> {
    if (!this.usingAuto() || !this.api || !this.point) return Promise.resolve(this.autoRules())
    const key = this.autoKey()
    if (this.autoCache?.key === key) return Promise.resolve(this.autoCache.rules)
    if (this.autoRequest?.key === key) return this.autoRequest.promise
    const point = this.point
    const auto = this.prefs.auto
    const signal = AbortSignal.any([this.connection.signal, AbortSignal.timeout(90_000)])
    this.api.limitTransfer(signal, VIEW_TRANSFER)
    const promise = (async () => {
      if (auto.scope === 'role' && point.semanticRevision) await this.positionDirectory(point, signal)
      let comparisons: Comparison[] = []
      if (auto.diff && point.semanticRevision) {
        const count = auto.changeCount ?? 1
        if (this.prefs.windowInterval === 'pull') {
          await this.existingComparison(point, signal)
          const saved = this.prefs.lastPoint?.comparisons ?? (this.lastComparison ? [this.lastComparison] : [])
          const current = this.lastComparison
          comparisons = (current && !saved.some((item) => item.toRevision === current.toRevision) ? [...saved, current] : saved).slice(-count)
        } else if (point.gameTime) {
          const { items } = await this.readWindows(point, point.gameTime, count, signal)
          comparisons = items.slice(-count).flatMap((item) => this.windowComparison(item, point) ?? [])
        }
      }
      if (key !== this.autoKey()) throw new DOMException('Aborted', 'AbortError')
      const rules = this.baseAutoRules(comparisons, true)
      const limit = auto.logCount
      if (auto.log && limit) {
        const recent = new Map<string, { rule: QuerySelection; row: Broadcast }>()
        for (const rule of rules.filter((item) => item.category === 'log')) {
          for (const row of await this.recentEvents(rule, point, limit, signal)) {
            const earlier = recent.get(row.recordId)
            const ids = earlier ? [...new Set([...earlier.rule.ids, ...rule.ids])] : rule.ids
            recent.set(row.recordId, { rule: { ...rule, ids, recordId: row.recordId, sequence: row.seq }, row })
          }
        }
        const latest = [...recent.values()].sort((a, b) => b.row.seq - a.row.seq).slice(0, limit)
        rules.splice(0, rules.length, ...rules.filter((rule) => rule.category !== 'log'), ...latest.map(({ rule }) => rule))
      }
      signal.throwIfAborted()
      if (key !== this.autoKey()) throw new DOMException('Aborted', 'AbortError')
      this.autoCache = { key, rules }
      return rules
    })().finally(() => { if (this.autoRequest?.key === key) this.autoRequest = undefined })
    this.autoRequest = { key, promise }
    return promise
  }

  private refreshAuto(): void {
    if (!this.usingAuto() || !this.api || !this.point) return
    void this.loadAuto().then(() => this.render(), (error) => this.report(error))
  }

  private matches(row: Item, rule: QuerySelection, proven = false): boolean {
    if (rule.recordId && rule.recordId !== row.recordId) return false
    if (!isReading(row) && rule.throughSeq !== undefined && row.seq > rule.throughSeq) return false
    if (!proven && rule.directory) {
      const id = isReading(row) ? row.subjectId : row.payload.subjectId
      if (!id || (partitionOf(id) !== rule.directory.partition && !(id === 'global' && rule.directory.includeGlobal))) return false
    }
    if (rule.semanticRevision) {
      if (rule.semanticRevision !== this.point?.semanticRevision) return false
      const current = this.ruleForGroup()
      if (isReading(row)) {
        if (rule.tab !== 'data' || (rule.field && !fieldMatches(rule.field, row.fieldId))) return false
        const inside = proven || !rule.ids.length || rule.ids.includes(row.subjectId) ||
          (rule.ids[0] === current?.ids[0] && this.list.entries.includes(row))
        return inside && (proven || !rule.gameGroup || rule.gameGroup === current?.gameGroup || !!row.groupIds?.includes(rule.gameGroup)) &&
          (proven || !rule.tier || rule.tier === row.tier || rule.tier === current?.tier) &&
          (!rule.mapped || !!row.presentation || !!row.bindingIds?.length || labelField(row.fieldId, this.names, row.keyRaw).known)
      }
      if (rule.tab !== 'broadcast' || (row.source === 'save_record' ? 'log' : row.category) !== rule.category) return false
      const comparison = row.payload.comparison
      if (rule.comparison && (comparison?.fromRevision !== rule.comparison.fromRevision || comparison.toRevision !== rule.comparison.toRevision)) return false
      if (rule.gameGroup && rule.gameGroup !== current?.gameGroup && !proven) return false
      const subject = row.payload.subjectId ?? (row.payload.log?.countryTag ? 'country:' + row.payload.log.countryTag : '')
      return proven || !rule.ids.length || rule.ids.includes(subject) || row.payload.countryTags?.some(tag => rule.ids.includes('country:' + tag)) === true ||
        (rule.ids[0] === current?.ids[0] && this.list.entries.includes(row))
    }
    if (isReading(row)) {
      if (rule.tab !== 'data' || (rule.field && !fieldMatches(rule.field, row.fieldId))) return false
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
      this.selectRule({ ...sourceRule, field, recordId: row.recordId, sequence: isReading(row) ? undefined : row.seq }, yes)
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

  private async *inventory(rule: QuerySelection, point: Point, signal: AbortSignal): AsyncGenerator<Item> {
    if (rule.directory && !rule.ids.length) {
      const seen = new Set<string>()
      if (rule.directory.includeGlobal) yield* this.inventory({ ...rule, directory: undefined, ids: ['global'] }, point, signal)
      for await (const page of this.directoryPages(rule.directory, point, signal)) for (const found of page.objects) {
        if (seen.has(found.subjectId)) continue
        seen.add(found.subjectId)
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
      for (const id of ids) for await (const page of this.panelPages(id, point, signal, rule.panelSearch, undefined,
        rule.tab === 'data' || (rule.category === 'diff' && !!this.status?.coverage.semanticGroups?.panelTree),
        rule.dataSource ?? (rule.mapped && id.startsWith('country:') ? 'panel' : undefined)))
        for (const group of page) yield* this.inventory({ ...rule, ids: [id], panelList: false, gameGroup: group.groupId,
          groupName: panelTitle(group), saveSection: group.readings?.saveSection,
          dataSource: group.readings?.saveSection ? 'save' : 'panel' }, point, signal)
      return
    }
    if (rule.recordId && rule.category === 'log') {
      const item = await this.api!.record(rule.recordId, point.streamId, signal)
      if (item.seq > Math.min(point.through, rule.throughSeq ?? point.through)) throw new Error('所选事件晚于当前更新点，请先同步。')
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
    if (rule.recordId && rule.category === 'log') {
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
    query.throughSeq = Math.min(point.through, rule.throughSeq ?? point.through)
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
      const automatic = await this.loadAuto()
      signal.throwIfAborted()
      if (this.point !== point) throw new DOMException('Aborted', 'AbortError')
      for (const rule of [...automatic, ...chat.groups]) await this.queryInventory(rule, point, signal, chosen)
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
        labelPoint(point), ...(this.player ? [`玩家国家 ${labelSubject('country:' + this.player, this.names)}`] : [])] : []
      let chars = lines.join('\n').length
      let count = 0
      const duplicateEvents = new Set([...chosen.values()].flatMap((row) => isReading(row) ? [] : row.payload.sameAs ?? []))
      for (const row of chosen.values()) {
        if (duplicateEvents.has(row.recordId)) continue
        signal.throwIfAborted()
        let full: string[]
        if (isReading(row)) {
          if (!readableReading(row, this.names)) continue
          full = readingLines(row, this.names)
        } else {
          if (row.category === 'diff' && row.source !== 'save_record' && !readableChange(row, this.names)) continue
          const detail = (row.category !== 'diff' || row.source === 'save_record') && !row.payload.definition && !row.definition && row.payload.definitionStatus !== 'missing'
            ? await api.record(row.recordId, point.streamId, signal) : row
          full = recordParts(detail, this.names).map(({ label, text }) => [label, text].filter(Boolean).join('\n'))
        }
        if (!full.length) continue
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
    if (this.editor === 'auto-panel') {
      const page = await this.api.page<SemanticGroup>('/v2/semantics', { ...this.semanticQuery(), kind: 'group',
        tier: 'main', q: this.query.trim() || undefined, cursor: this.searchCursor, limit: GROUP_PAGE }, signal)
      if (signal.aborted) return
      this.searchCursor = page.nextCursor ?? undefined
      this.results.push(...page.items.filter((row) => !!panelTitle(row)))
      this.render()
      return
    }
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
        if (signal.aborted || this.detail?.id !== id) return
        this.detail.loaded = full
        const def = full.payload.definition ?? full.definition
        if (def?.kind === 'event' || def?.kind === 'decision') {
          this.detail.note = undefined
          this.render()
          const withEvidence = await this.api.record(item.recordId, this.point.streamId, signal, true)
          if (!signal.aborted && this.detail?.id === id) this.detail.loaded = withEvidence
        }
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
      case 'connect': await this.connect(false, true); return
      case 'choose-game': await this.connect(false, false, id); return
      case 'edit-game-directory': this.showGameDirectory = true; break
      case 'submit-game-directory':
        if (this.gameDirectory.trim()) await this.connect(false, false, this.gameDirectory.trim())
        return
      case 'submit-shared':
        if (this.sharedDirectories.userDataDir.trim()) {
          const directories = Object.fromEntries(sharedFields.map(key => [key, this.sharedDirectories[key]?.trim() || '']))
          await this.connect(false, false, directories as SharedDirectories)
        }
        return
      case 'connection-mode':
        if (id !== 'local' && id !== 'shared' && id !== 'remote') return
        await this.changeConnectionMode(id)
        return
      case 'cancel-connect': this.connecting?.abort(); this.notice = ''; break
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
        if (id !== 'data' && id !== 'broadcast' && id !== 'overlay' && id !== 'connection' && id !== 'settings') return
        if (this.tab === id) return
        this.tab = id
        this.editor = null
        this.draftAuto = null
        this.resetView()
        if (id === 'data' || id === 'broadcast') await this.load()
        if (id === 'connection' && !this.api && this.connectionMode !== 'remote' &&
          !(this.connectionMode === 'shared' ? this.sharedConnection : this.localConnection)) await this.connect(false)
        break
      case 'scope-pill':
        if (!scopes.some(([scope]) => scope === id)) return
        this.scope = id
        this.enterObject(null)
        this.resetObjects()
        this.objectSearch = ''
        this.objectFilter = ''
        await this.load()
        return
      case 'object-search':
        this.objectFilter = this.objectSearch.trim()
        this.resetView(true)
        this.resetObjects()
        await this.loadSemantic()
        return
      case 'object-page':
        await this.loadSemantic('normal', undefined, Math.max(0, this.objectPage + Number(id)))
        return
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
        this.refreshAuto()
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
        if (this.childOpen(group, this.activeGroup()?.groupId)) {
          this.expanded.delete(id)
          this.expanded.add('collapsed:' + id)
          break
        }
        this.expanded.delete('collapsed:' + id)
        this.expanded.add(id)
        if (this.blocks.has(id)) break
        await this.loadSemantic('main', group)
        return
      }
      case 'retry-panel': {
        const group = this.activeGroup()
        if (group) this.blocks.delete(group.groupId)
        await this.loadSemantic()
        return
      }
      case 'save-section-next':
      case 'save-section-prev': {
        const group = this.activeGroup()
        const target = this.target()
        if (this.tab !== 'data' || !group?.readings?.saveSection || !target || this.pending) return
        const block = this.blocks.get(group.groupId)
        const rule = this.semanticRule(target, group, { direct: true })
        if (!block || !rule) return
        const previousPages = [...(block.main.previousPages ?? [])]
        let cursor: string | undefined
        if (action === 'save-section-next') {
          if (!block.main.next) return
          previousPages.push(block.main.cursor)
          cursor = block.main.next
        } else {
          if (!previousPages.length) return
          cursor = previousPages.pop()
        }
        const signal = AbortSignal.any([this.viewRequest.signal, AbortSignal.timeout(90_000)])
        this.pending = true
        this.closeDetail(false)
        this.render()
        try {
          block.main = { ...await this.readList(rule, signal, PAGE, cursor), previousPages, cursor }
        } finally { this.pending = false; this.render() }
        return
      }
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
      case 'auto-panel':
        this.toggleEditor('auto-panel')
        if (this.editor) await this.search()
        return
      case 'search': await this.search(); return
      case 'search-more': await this.search(true); return
      case 'search-use': {
        const found = this.results.find((row) => ('groupId' in row ? row.groupId : 'fieldId' in row ? row.fieldId : row.subjectId) === id)
        if (!found) return
        if ('groupId' in found) {
          const auto = this.draftAuto ?? this.prefs.auto
          this.draftAuto = { ...auto, panels: [...(auto.panels ?? []).filter((item) => item.id !== id),
            { id, name: panelTitle(found) ?? '游戏面板' }] }
          break
        } else if ('fieldId' in found) {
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
            this.refreshAuto()
          }
        }
        this.editor = null
        if (isSourceTab(this.tab)) await this.load(true)
        break
      }
      case 'unwatch': {
        const key = this.status?.playsetId
        if (!key) return
        this.prefs.watches[key] = this.watches().filter((item) => item.subjectId !== id)
        if (this.scope === id) this.scope = 'player'
        this.savePrefs()
        this.invalidate()
        this.refreshAuto()
        await this.load(true)
        break
      }
      case 'clear-field': this.field = ''; await this.load(true); break
      case 'clear-auto-field': this.draftAuto = { ...(this.draftAuto ?? this.prefs.auto), field: undefined }; break
      case 'remove-auto-panel': {
        const auto = this.draftAuto ?? this.prefs.auto
        this.draftAuto = { ...auto, panels: auto.panels?.filter((item) => item.id !== id) }
        break
      }
      case 'edit-auto':
        await this.click('tab', 'settings')
        this.element.querySelector<HTMLElement>('#tm-hoi-global-rules')?.focus()
        return
      case 'preview':
        await this.prepare(true)
        this.host.preview()
        return
      case 'cancel-preview': this.preparation?.abort(); this.notice = '已取消准备预览。'; break
      case 'save-auto': {
        const chat = this.chat()
        const useAuto = this.usingAuto(chat)
        if (this.draftAuto) this.prefs.auto = this.draftAuto
        this.draftAuto = null
        if (chat.binding && chat.useAuto === undefined) this.saveChat({ useAuto })
        this.savePrefs()
        this.invalidate()
        this.updatePrompt()
        this.refreshAuto()
        this.notice = '已保存全局设置。'
        break
      }
      default: return
    }
    this.render()
  }

  private async changeConnectionMode(mode: ConnectionMode): Promise<void> {
    if (this.connectionMode === mode) return
    this.connectionMode = mode
    this.prefs.connectionMode = mode
    this.notice = ''
    this.savePrefs()
    this.render()
    if (mode === 'local' && !this.api && !this.localConnection) await this.connect(false)
    if (mode === 'shared' && !this.sharedConnection) await this.connect(!!this.api)
  }

  private async change(field: HTMLInputElement): Promise<void> {
    const id = field.dataset.id ?? ''
    const setting = field.dataset.hvSetting
    switch (setting) {
      case 'scope':
        this.scope = field.value
        if (this.semantic()) { this.enterObject(null); this.resetObjects() }
        await this.load(true)
        break
      case 'partition':
        this.partition = field.value
        this.objectSearch = ''
        this.objectFilter = ''
        this.resetObjects()
        this.enterObject(null)
        await this.load()
        return
      case 'object-page-size': {
        const size = OBJECT_PAGE_SIZES.find((value) => value === Number(field.value))
        if (!size) return
        this.prefs.objectPageSize = size
        this.savePrefs()
        this.resetView(true)
        await this.loadSemantic('normal', undefined, 0)
        return
      }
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
        this.refreshAuto()
        await this.load(true)
        break
      }
      case 'window-step':
        this.prefs.windowStep = limitCount(field.valueAsNumber, 1)
        this.savePrefs()
        this.invalidate()
        this.refreshAuto()
        await this.load(true)
        break
      case 'window-count':
        if (!field.validity.valid || !Number.isSafeInteger(field.valueAsNumber) || field.valueAsNumber < 1) return
        if (this.prefs.windowCount === field.valueAsNumber) return
        this.prefs.windowCount = field.valueAsNumber
        this.savePrefs()
        await this.load(true)
        break
      case 'pull-window':
        this.resetView(true)
        this.selectedPullRevision = Number(field.value)
        this.invalidate()
        await this.load()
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
      case 'use-auto':
        if (field.checked) {
          this.saveChat({ useAuto: true, pausedAuto: [], picks: [], exclude: [], groups: [], excludeGroups: [], decisions: [] })
          this.notice = '已按全局设置重算本聊天两页的勾选。'
          this.refreshAuto()
        } else {
          const rules = this.autoRules()
          this.saveChat({ useAuto: false, pausedAuto: rules.map((rule) => rule.category === 'log' && !rule.recordId
            ? { ...rule, throughSeq: rule.throughSeq ?? this.point?.through } : rule) })
          this.notice = '已暂停自动勾选，保留目前选择。'
        }
        break
      case 'max': this.prefs.maxChars = Math.max(0, Math.trunc(field.valueAsNumber || 0)); this.savePrefs(); this.invalidate(); this.updatePrompt(); break
      case 'page-size': {
        this.prefs.feedPageSize = limitCount(field.valueAsNumber, PAGE)
        this.pageVisible = this.prefs.feedPageSize
        this.savePrefs()
        break
      }
      case 'auto-scope': this.draftAuto = { ...(this.draftAuto ?? this.prefs.auto), scope: field.value }; break
      case 'auto-log-count': case 'auto-change-count': {
        const key = setting === 'auto-log-count' ? 'logCount' : 'changeCount'
        this.draftAuto = { ...(this.draftAuto ?? this.prefs.auto),
          [key]: key === 'logCount' && field.valueAsNumber === 0 ? 0 : limitCount(field.valueAsNumber, key === 'logCount' ? 0 : 1) }
        break
      }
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
    const shared = this.status?.coverage.sharedSource
    const pieces = [
      shared ? !this.online ? '酒馆桥接离线' : shared.status === 'disconnected' ? '共享目录不可读，保留上次资料'
        : shared.status === 'checking' ? '正在检查共享目录' : '共享目录已连接' :
        this.api ? this.online ? 'Windows v2 已连接' : 'Windows v2 离线' : '尚未连接游戏',
      this.point ? labelPoint(this.point) : '',
      !shared && this.prefs.timing === 'B' && this.prefs.updateMode === 'auto' && this.status && !this.status.coverage.pauseObservation?.automaticAvailable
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
    const setting = active?.dataset.hvSetting ?? ''
    const addressInput = active instanceof HTMLInputElement && (setting.startsWith('shared-') ||
      ['address', 'token', 'game-directory', 'query', 'object-search', 'group-search'].includes(setting))
    const next = this.tab === 'connection' ? this.connectionHtml() : this.tab === 'settings' ? this.settingsHtml() :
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
    if (addressInput && active.selectionStart !== null && document.activeElement instanceof HTMLInputElement) {
      document.activeElement.setSelectionRange(active.selectionStart, active.selectionEnd)
    }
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
    const panel = this.editor === 'auto-panel'
    return `<section class="tm-hoi-selected">
      <label>${panel ? '搜索面板' : field ? '查字段' : '查州、省、国家或人物'} <input type="search" data-hv-setting="query" value="${esc(this.query)}"></label>
      ${button('search', '搜索')}${this.results.length ? `<ul class="tm-hoi-list">${this.results.filter((row) => !('fieldId' in row) || labelField(row.fieldId, { ...this.names, fields: new Map([[row.fieldId, row]]) }, '').known).map((row) => 'groupId' in row ?
        (panelTitle(row) ? `<li>${button('search-use', panelTitle(row)!, row.groupId, (this.draftAuto ?? this.prefs.auto).panels?.some((item) => item.id === row.groupId))}</li>` : '') :
        'fieldId' in row ?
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

  private itemHtml(row: Item, source?: SelectionRule, hints: Item[] = [], hintRule?: SelectionRule): string {
    const id = source ? JSON.stringify([source.gameGroup, source.tier, row.recordId]) : row.recordId
    const reading = isReading(row)
    const title = reading ? readingTitle(row, this.names) : titleOf(row, this.names)
    const report = reading ? authorReadingEntries(row, this.names) : undefined
    const reportDetails = report && (report.length > 1 || report.some(entry => entry.notes.length || entry.text.includes('\n')))
    const value = reading && !reportDetails ? readingValue(row, this.names) : ''
    const panelRow = reading && row.presentation?.panelRow
    // 读不懂的行整行不显示，不写占位说明。
    if (panelRow ? !value : !title || (reading && (report ? !report.length : !value))) return ''
    const selectedRule = source ? { ...source, recordId: row.recordId, field: reading ? row.fieldId : row.payload.fieldId,
      sequence: reading ? undefined : row.seq } : undefined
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
        ${panelRow ? `<span class="tm-hoi-text">${esc(value)}</span>` : `<button type="button" class="tm-hoi-row-title" data-hv-action="detail" data-id="${esc(id)}"
          aria-expanded="${open}"${open ? ' aria-controls="tm-hoi-record-detail"' : ''}>${esc(title)}</button>`}
        ${reading && !panelRow && !reportDetails ? `<span class="tm-hoi-value">${esc(value)}</span>` : ''}
      </div>
      ${reportDetails ? `<ul class="tm-hoi-list tm-hoi-nested">${report.map(({ text, notes }) => `<li>
        <div class="tm-hoi-text">${esc(text)}</div>
        ${notes.length ? `<details><summary>说明</summary>${notes.map(note => `<p class="tm-hoi-text">${esc(note)}</p>`).join('')}</details>` : ''}
      </li>`).join('')}</ul>` : ''}
      ${reading ? '' : `<small class="tm-hoi-row-note">${esc([kinds[row.kind], row.gameTime,
        row.category === 'log' && row.source !== 'save_record' ? '实机日志' : '存档比较', ...(row.payload.hidden ? ['隐藏事件'] : [])]
        .filter(Boolean).join(' · '))}</small>`}
      ${hints.length ? `<details class="tm-hoi-nested" data-hv-hint="${esc('hint:' + id)}"${this.expanded.has('hint:' + id) ? ' open' : ''}><summary>这行的提示</summary>
        <ul class="tm-hoi-list">${hints.map((hint) => this.itemHtml(hint, hintRule)).join('')}</ul></details>` : ''}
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

  private objectChoices(): ScopeObject[] {
    const objects = this.directory() ? this.objects : this.localObjects()
    return this.matchesGlobal() ? [GLOBAL_OBJECT, ...objects] : objects
  }

  private starHtml(row: Subject): string {
    if (row.kind === 'global') return ''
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
    const objects = this.objectChoices()
    const hasGlobal = this.matchesGlobal()
    const size = this.prefs.objectPageSize
    const page = Math.min(this.objectPage, Math.max(0, Math.ceil((objects.length - Number(hasGlobal)) / size) - 1))
    const start = page * size + Number(hasGlobal)
    const items = objects.slice(start, start + size)
    if (hasGlobal) items.unshift(GLOBAL_OBJECT)
    const hasNext = objects.length > start + size
    const directory = this.directory()
    const groupTypes = [['country', '国家'], ...this.partitions.filter((p) => p.status === 'available').map((p) => [p.partitionId, p.displayName])]
    const browsable = this.tab !== 'broadcast' || this.category !== 'diff' || !!this.comparison()
    const panelList = this.tab === 'data' || this.category === 'diff'
    const any = this.semanticRule(undefined, undefined, { directory, ids: directory ? [] : objects.map((row) => row.subjectId), panelList })
    const positionNote = this.scope === 'role' ? this.currentPositionResult()?.note : undefined
    const empty = this.scope === 'role' ? positionNote || (this.host.position?.() ? '正在查找当前位置。' : '请先在现实地图选择一个位置。')
      : this.scope === 'watch' ? '这个区划还没有星标。可到「全部对象」点 ☆。'
      : this.scope === 'player' ? '这个区划暂无玩家国家关联的对象。' : '没有匹配的对象。'
    return `<div class="tm-hoi-form">
      <label class="tm-hoi-partition">区划 <select data-hv-setting="partition">${groupTypes.map(([id, label]) => option(id, label, this.partition)).join('')}</select></label>
      <div class="tm-hoi-scopes" aria-label="对象范围">
        ${scopes.map(([id, label]) => `<button type="button" data-hv-action="scope-pill" data-id="${id}"
          aria-pressed="${this.scope === id}">${label}</button>`).join('')}
      </div>
      <div class="tm-hoi-search"><input type="search" data-hv-setting="object-search" placeholder="搜索对象"
        aria-label="搜索对象" value="${esc(this.objectSearch)}">${button('object-search', '搜索', '', this.pending)}</div>
    </div>
    ${this.broadcastControls(true)}
    ${items.length && positionNote ? '<p role="status">' + esc(positionNote) + '</p>' : ''}
    ${items.length && browsable ? this.selectAll('directory', any, '全选当前筛选结果（含所有页）') : ''}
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
    ${page || hasNext ? `<nav class="tm-hoi-line" aria-label="对象列表分页">
      <label>每页 <select data-hv-setting="object-page-size" aria-label="每页对象数">
        ${OBJECT_PAGE_SIZES.map((value) => option(String(value), String(value), String(size))).join('')}</select></label>
      ${button('object-page', '上一页', '-1', this.pending || !page)}
      <span aria-live="polite">第 ${page + 1} 页</span>
      ${button('object-page', '下一页', '1', this.pending || !hasNext)}</nav>` : ''}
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
        <label>显示最近 <input type="number" min="1" max="${MAX_VISIBLE}" data-hv-setting="window-count" value="${this.prefs.windowCount}"> 个间隔</label>
        ${this.pullWindows.length ? `<label>比较区间 <select data-hv-setting="pull-window">${this.pullWindows.map((item) =>
          option(String(item.toRevision), (item.fromTime ?? '存档 ' + item.fromRevision) + ' 至 ' + (item.toTime ?? '存档 ' + item.toRevision),
            String(this.selectedPullRevision ?? ''))).join('')}</select></label>` : ''}
        ${this.windows.length ? `<label>游戏时间窗口 <select data-hv-setting="window">${this.windows.map((item) =>
          option(item.windowId, item.startGameTime + ' 至 ' + item.endGameTime + ' · ' + (windowLabels[item.coverage.status] ?? item.coverage.status) +
            (item.history === 'recomputed' ? ' · 从原存档现算，较慢' : item.history === 'unavailable' ? ' · 没有原存档，不比较' : ''), this.selectedWindow?.windowId ?? '')).join('')}</select></label>` : ''}
        ${this.windowCursor ? button('older-windows', '查看更早窗口', '', this.pending) : ''}
        <small>${esc(compare ? `实际比较 ${compare.fromTime ?? '存档 ' + compare.fromRevision} → ${compare.toTime ?? '存档 ' + compare.toRevision}`
          : this.selectedWindow?.coverage.status === 'no_new_sample' ? '这个窗口没有新采样。' : '还没有两次存档可比较，下次拉取后出现。')}</small>` : directory ? '' : this.retentionInput()}</div>`
  }

  private retentionInput(id = ''): string {
    return `<label class="tm-hoi-retention">最多显示 <input type="number" min="1" max="${MAX_VISIBLE}"
      data-hv-setting="retention" data-id="${esc(id)}" value="${this.retained(id || undefined)}"> 条</label>`
  }

  private panelDirectory(target: Subject): string {
    const search = this.groupFilter || undefined
    const rule = this.semanticRule(target, undefined, { panelList: true, panelSearch: search, dataSource: 'panel' })
    const panels = this.groups.filter((group) => panelTitle(group))
    const rows = panels.map((group) => {
      const label = panelTitle(group)!
      return `<li class="tm-hoi-row"><div class="tm-hoi-row-line">
        ${this.semanticCheck('panel:' + group.groupId, this.semanticRule(target, group), '勾选 ' + label)}
        <button type="button" class="tm-hoi-row-title tm-hoi-navigate" data-hv-action="semantic-group" data-id="${esc(group.groupId)}">${esc(label)}</button>
        </div></li>`
    }).join('')
    const empty = search ? '没有名称相符的面板。' : '这个对象当前没有可列出的面板。'
    return `<div class="tm-hoi-search"><input type="search" data-hv-setting="group-search" aria-label="按面板名查找"
      placeholder="按面板名查找" value="${esc(this.groupSearch)}">${button('group-search', '搜索', '', this.pending)}</div>
      ${panels.length ? this.selectAll('panels', rule, '全选当前面板列表') : ''}
      <ul class="tm-hoi-list">${rows}</ul>
      ${!panels.length && !this.pending ? `<p class="tm-hoi-empty">${esc(empty)}</p>` : ''}`
  }

  private childOpen(group: SemanticGroup, rootId?: string): boolean {
    return !this.expanded.has('collapsed:' + group.groupId) && (this.expanded.has(group.groupId)
      || (this.tab === 'data' && group.parentGroupId === rootId && this.blocks.has(group.groupId)))
  }

  private panelBlock(group: SemanticGroup, target: Subject, root = false): string {
    const id = group.groupId
    const block = this.blocks.get(id)
    if (!block) return this.pending || !root ? '' : button('retry-panel', '重新读取')
    const main = this.semanticRule(target, group, { direct: true })
    const advanced = this.semanticRule(target, group, { tier: 'extended', direct: true })
    const hints = new Map<string, Item[]>()
    const bindingIds = (row: Item) => isReading(row) ? row.bindingIds ?? [] : row.payload.comparison?.bindingId ? [row.payload.comparison.bindingId] : []
    const mainBindings = new Set(block.main.entries.flatMap(bindingIds))
    const extra = block.extended.entries.filter((row) => {
      const parent = isReading(row) ? row.presentation?.parentBindingId : row.payload.comparison?.parentBindingId
      if (!parent || !mainBindings.has(parent)) return true
      if (!hints.has(parent)) hints.set(parent, [])
      hints.get(parent)!.push(row)
      return false
    })
    const advancedId = 'extended:' + id
    const advancedOpen = this.expanded.has(advancedId)
    const mainRows = block.main.entries.map((row) => this.itemHtml(row, main,
      bindingIds(row).flatMap((id) => hints.get(id) ?? []), advanced)).join('')
    const empty = !mainRows.trim() && !block.children.length && !extra.length
    return `${this.tab === 'broadcast' ? this.retentionInput(id) : ''}
      ${root && mainRows.trim() && block.children.length ? '<h4 class="tm-hoi-section-title">总览</h4>' : ''}
      <ul class="tm-hoi-list">${mainRows}</ul>
      ${main?.saveSection && this.tab === 'data' && (block.main.previousPages?.length || block.main.next) ? `<div class="tm-hoi-line">
        ${button('save-section-prev', '上一页', '', this.pending || !block.main.previousPages?.length)}
        ${button('save-section-next', '下一页', '', this.pending || !block.main.next)}</div>` : ''}
      ${block.children.length ? `<ul class="tm-hoi-list">${block.children.map((child) => {
          const open = this.childOpen(child, this.activeGroup()?.groupId)
          const first = this.blocks.get(child.groupId)?.main.entries[0]
          const title = panelTitle(child)
          // 无标题的容器折叠时预览原数据行，组名和给 AI 的名称仍来自定义。
          const preview = !title && !open && first && isReading(first) ? readingValue(first, this.names) : undefined
          const name = title ?? (open ? '收起' : '展开子组')
          return `<li class="tm-hoi-fold-section"><div class="tm-hoi-row-line">
            ${this.semanticCheck('child:' + child.groupId, this.semanticRule(target, child), '勾选 ' + name)}
            ${this.fold('child-toggle', child.groupId, preview || name, open)}
            </div>${open ? `<div class="tm-hoi-nested">${this.panelBlock(child, target)}</div>` : ''}</li>`
        }).join('')}</ul>` : ''}
      ${extra.length ? `<section class="tm-hoi-fold-section"><div class="tm-hoi-row-line">
        ${this.semanticCheck(advancedId, advanced, '勾选扩展数据')}
        ${this.fold('extension-toggle', id, '扩展数据', advancedOpen)}
        </div>${advancedOpen ? `<div class="tm-hoi-nested"><ul class="tm-hoi-list">${extra.map((row) => this.itemHtml(row, advanced)).join('')}</ul></div>` : ''}</section>` : ''}
      ${empty ? `<p class="tm-hoi-empty">${block.main.missingEndpoint ? '这两份存档里有一份没有这个国家的作者报告，这段时间不比较。'
        : this.tab === 'broadcast' ? '这段时间没有变化。' : '这个面板暂时没有内容。'}</p>` : ''}`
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
      ${this.autoControls()}
      ${!target ? this.directoryHtml() : `<nav class="tm-hoi-crumb" aria-label="游戏资料位置">
        ${button('object-back', this.partition === 'country' ? '国家列表' : '区域列表')}
        <span aria-hidden="true">›</span>
        ${active && !logs ? button('panel-catalogue', subjectTitle(target)) : `<strong>${esc(subjectTitle(target))}</strong>`}
        ${active && !logs ? `<span aria-hidden="true">›</span><strong>${esc(panelTitle(active) ?? '')}</strong>` : ''}${this.starHtml(target)}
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
      </small>${this.sendControl()}
      ${this.notice ? `<p role="status">${esc(this.notice)}</p>` : ''}
      ${button('preview', '预览给 AI', '', !this.online || !!this.preparation || !this.host.context().chatMetadata)}
      ${this.preparation ? button('cancel-preview', '取消读取') : ''}</footer>`
  }

  private sourceHtml(): string {
    if (!this.point) return this.online ? '<p class="tm-hoi-empty">已连接，正在等待可读取的 HOI4 存档。</p>' :
      `<p class="tm-hoi-empty">连接游戏后就能查看资料。${button('tab', '打开连接', 'connection')}</p>`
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
    const picked = list.entries.filter((row) => this.selected(row)).length
    const meta = list.total !== undefined ? `已读取 ${list.entries.length} / ${list.total} 条` : `已读取 ${list.entries.length} 条`
    return `<div class="tm-hoi-form tm-hoi-source-controls">
      ${this.autoControls()}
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
      </small>${this.sendControl()}
      ${this.notice ? `<p role="status">${esc(this.notice)}</p>` : ''}
      ${button('preview', '预览给 AI', '', !this.online || !!this.preparation || !this.host.context().chatMetadata)}
      ${this.preparation ? button('cancel-preview', '取消读取') : ''}</div>`
  }

  private autoControls(): string {
    const chat = this.chat()
    const manual = chat.picks.length || chat.exclude.length || chat.groups.length || chat.excludeGroups.length || chat.decisions?.length
    return `<div class="tm-hoi-line tm-hoi-auto">
      <label><input type="checkbox" data-hv-setting="use-auto"${checked(this.usingAuto(chat))}
        ${!this.host.context().chatMetadata || !this.binding() ? ' disabled' : ''}>使用全局设置</label>
      ${button('edit-auto', '编辑规则')}
      ${this.autoRequest?.key === this.autoKey() ? '<small role="status">正在计算自动勾选…</small>'
        : this.usingAuto(chat) && manual ? '<small>已手动调整</small>' : ''}
    </div>`
  }

  private sendControl(): string {
    return `<label><input type="checkbox" data-hv-setting="enable"${checked(this.chat().enabled)}
      ${!this.host.context().chatMetadata || !this.binding() ? ' disabled' : ''}>本聊天把勾选资料带给 AI</label>`
  }

  private connectionHtml(): string {
    const local = this.connectionMode === 'local'
    const sharing = this.connectionMode === 'shared'
    const connecting = !!this.connecting
    const state = sharing ? this.sharedConnection : this.localConnection
    const selectable = local && state && ['choose_game', 'game_missing', 'invalid_game_directory'].includes(state.status)
    const chooseDirectory = selectable && (this.showGameDirectory || state.status !== 'choose_game')
    const modes = [['local', '本机游戏'], ['shared', '内网共享目录'], ['remote', '连接已有桥接']]
    return `<div class="tm-hoi-form">
      <div class="tm-hoi-scopes" role="group" aria-label="连接方式">
        ${modes.map(([id, label]) => `<button type="button" data-hv-action="connection-mode" data-id="${id}"
          aria-pressed="${this.connectionMode === id}"${connecting ? ' disabled' : ''}>${label}</button>`).join('')}
      </div>
      ${local ? `
        ${(state?.candidates ?? []).map((directory) => `<div class="tm-hoi-game-choice">
          <span>${esc(directory)}</span>${button('choose-game', '使用这个游戏', directory, connecting)}</div>`).join('')}
        ${chooseDirectory ? `<label>游戏目录 <input type="text" data-hv-setting="game-directory" value="${esc(this.gameDirectory)}"
          placeholder="D:/SteamLibrary/steamapps/common/Hearts of Iron IV"${connecting ? ' disabled' : ''}></label>
          ${button('submit-game-directory', '使用此目录', '', connecting)}` :
          selectable ? button('edit-game-directory', '填写其他游戏目录', '', connecting) : ''}
        ${button('connect', selectable ? '重新查找游戏' : state?.status === 'ready' ? '连接本机游戏' : '查找本机游戏', '', connecting || state?.status === 'disabled')}
      ` : sharing ? this.sharedConnectionHtml(connecting) : `
      <label>内网地址 <input type="url" data-hv-setting="address" value="${esc(this.address)}" placeholder="https://内网地址"></label>
      <label>访问令牌 <input type="password" autocomplete="off" data-hv-setting="token" placeholder="使用已保存的令牌时可留空"></label>
      <label><input type="checkbox" data-hv-setting="remember-token"${checked(this.rememberToken)}>连接时记住令牌</label>
      <div class="tm-hoi-actions">${button('probe', '测试连接', '', connecting)}
      ${button('connect', '连接', '', connecting)}</div>`}
      <div class="tm-hoi-actions">${this.api ? button('disconnect', '断开本次连接') : ''}
      ${this.connecting ? button('cancel-connect', '取消等待') : ''}
      ${!local && !sharing && this.savedCredential ? button('forget-token', '清除已保存的令牌') : ''}</div>
      ${this.notice ? `<p role="status">${esc(this.notice)}</p>` :
        (local || sharing) && state && (!sharing || state.status !== 'ready') ?
          `<p role="status">${esc(tavernConnectionMessage(state))}</p>` : ''}
    </div>`
  }

  private sharedConnectionHtml(connecting: boolean): string {
    const coverage = this.status?.coverage.sharedSource
    const definitions = coverage?.definitions
    const fields = [
      ['userDataDir', 'HOI4 用户目录', '例如 Z:/HOI4 或 /mnt/hoi4'],
      ['gameDir', '游戏安装目录（可选）', '包含 hoi4.exe、common 和 map'],
      ['workshopDir', '创意工坊目录（可选）', '包含各个模组编号的文件夹'],
    ] as const
    return `<small>在游戏电脑共享只读目录。下面填写酒馆服务器挂载后看到的路径。共享账号和密码由操作系统管理。</small>
      ${fields.map(([id, label, hint]) => `<label>${label}<input type="text" spellcheck="false" data-hv-setting="shared-${id}"
        value="${esc(this.sharedDirectories[id] ?? '')}" placeholder="${esc(hint)}"${connecting ? ' disabled' : ''}></label>`).join('')}
      ${button('submit-shared', '使用这些目录', '', connecting || !this.sharedDirectories.userDataDir.trim())}
      ${coverage ? `<ul aria-label="共享读取状态">
        <li>${coverage.status === 'disconnected' ? '共享目录当前不可读。资料停在上次成功读取的位置。'
          : coverage.status === 'checking' ? '正在检查共享目录。'
          : this.status?.gameTime ? '已读取存档。' : '目录可读，正在等待首份可读取的存档。'}
          ${this.status?.gameTime ? ` 最近存档 ${esc(this.status.gameTime)}` : ''}</li>
        <li>${coverage.log === 'available' ? '日志可读。' : coverage.log === 'waiting_for_save' ?
          '读到存档后开始关联日志。' : '当前读不到游戏日志。'}</li>
        <li>${definitions?.complete && this.status?.coverage.semanticGroups?.status === 'available' ? '已按游戏定义整理面板。'
          : definitions?.complete ? '游戏文件可读，面板索引尚未就绪或作者工具不可用。当前按存档分组。'
          : '游戏安装、启动器或模组文件不全。当前按存档分组。'}</li>
      </ul>${this.point ? button('tab', '查看数据', 'data') : ''}` : ''}
      <small>共享监听可以随日志或存档更新。暂停时机需要游戏进程状态。</small>`
  }

  private settingsHtml(): string {
    const rules = this.draftAuto ?? this.prefs.auto
    return `<div class="tm-hoi-form">
      <h4>监听更新</h4>
      <label>时机 <select data-hv-setting="timing">${option('A', 'A · 实时', this.effectiveTiming())}
        ${this.status?.coverage.sharedSource ? '' : option('B', 'B · 每次暂停', this.prefs.timing)}
        ${option('C', 'C · 每次存档', this.effectiveTiming())}</select></label>
      <label>方式 <select data-hv-setting="mode">${option('auto', '自动更新', this.prefs.updateMode)}
        ${option('manual', '手动更新', this.prefs.updateMode)}</select></label>
      ${this.semantic() ? '<small>广播每个区块的显示条数可在广播页单独设置。</small>' :
        `<label>广播每次显示 <input type="number" min="1" max="${MAX_VISIBLE}" step="1" data-hv-setting="page-size" value="${this.prefs.feedPageSize}"> 条</label>`}
      <h4 id="tm-hoi-global-rules" tabindex="-1">全局设置 · AI 自动勾选</h4>
      <label>自动勾选范围 <select data-hv-setting="auto-scope">${scopes.map(([id,label]) => option(id, label, rules.scope)).join('')}</select></label>
      <label><input type="checkbox" data-hv-setting="auto-data"${checked(rules.data)}>当前数据</label>
      <label><input type="checkbox" data-hv-setting="auto-log"${checked(rules.log)}>事件与决议</label>
      ${rules.log ? `<label>最近 <input type="number" min="0" max="${MAX_VISIBLE}" step="1" data-hv-setting="auto-log-count"
        value="${rules.logCount ?? 0}"> 条事件与决议（0 为全部）</label>` : ''}
      <label><input type="checkbox" data-hv-setting="auto-diff"${checked(rules.diff)}>面板变化</label>
      ${rules.diff && this.semantic() ? `<label>最近 <input type="number" min="1" max="${MAX_VISIBLE}" step="1" data-hv-setting="auto-change-count"
        value="${rules.changeCount ?? 1}"> 段变化（按广播里的比较方式）</label>` : ''}
      ${this.semantic() ? `<div class="tm-hoi-actions">${button('auto-panel', '选择面板', '', !this.point)}
        ${rules.panels?.length ? '' : '<small>未指定面板时使用范围内的全部面板。</small>'}</div>
        ${(rules.panels ?? []).map(({ id, name }) => `<div class="tm-hoi-line"><span>${esc(name)}</span>${button('remove-auto-panel', '移除', id)}</div>`).join('')}` : ''}
      <div class="tm-hoi-actions">${button('auto-field', rules.field ? '选择其他字段' : '指定自动勾选的字段', '', !this.point)}
        ${rules.field ? button('clear-auto-field', '清除指定字段') + `<small>${esc(labelField(rules.field, this.names, '').name)}</small>` : ''}</div>
      ${this.editorHtml()}
      <label>自定完整资料字符上限 <input type="number" min="0" step="1" data-hv-setting="max" value="${this.prefs.maxChars}"></label>
      <small>0 使用客户端上限（200 万字符）。超出上限时会提示分批预览，整条资料都不会裁剪。</small>
      ${button('save-auto', '保存全局设置')}
    </div>`
  }
}
