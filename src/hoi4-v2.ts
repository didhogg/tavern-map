export type Timing = 'A' | 'B' | 'C'
export type UpdateMode = 'auto' | 'manual'
export type Preferences = { timing: Timing; updateMode: UpdateMode }
export type Status = {
  ready: boolean
  buildStage: string
  streamId: string | null
  playsetId: string | null
  snapshotRevision: number | null
  catalogueRevision: string | null
  semanticRevision?: string | null
  latestSeq: number
  gameTime: string | null
  sourceUpdatedAt: { gameLog: string | null; save: string | null }
  settings: Preferences
  coverage: {
    sharedSource?: {
      status: 'checking' | 'readable' | 'disconnected'
      log: string
      definitions?: { complete: boolean; gameMounted: boolean; gameReadable: boolean; launcherReadable: boolean
        unreadableDescriptors: number; unreadableMods: number } | null
    }
    semanticGroups?: { status?: string; panelTree?: boolean; panelRowComparison?: boolean; authorJudgement?: { status: string; finished: number; total: number | null
      completedForStream?: number } }
    realtime?: { status?: string }
    pauseObservation?: { automaticAvailable?: boolean }
    savePublish?: { latestCheckpoint?: string | null }
    pauseCheckpoint?: { latestCheckpoint?: string | null }
    mapPartition?: { mapId?: string | null; status?: string }
    gameFollow?: { status?: string; subject?: Subject }
  }
}
export type Checkpoint = {
  checkpointId: string; checkpointSeq: number; kind: 'pause' | 'save'; gameTime: string | null
  source: string
  capturedAt: string; throughSeq: number; snapshotRevision: number | null; snapshotObservedAt: string | null
  status: string; completeness: { samePointSnapshot?: string }
}
export type Point = {
  streamId: string; catalogueRevision: string | null; revision: number | null; through: number
  semanticRevision?: string | null
  gameTime: string | null; saveTime: string | null; logTime: string | null; checkpoint: string | null
  origin: 'live' | 'lastSave' | 'partial' | 'pause' | 'save'
}
export type Page<T> = {
  streamId: string; items: T[]; hasMore: boolean; nextCursor: string | null
  snapshotRevision?: number; catalogueRevision?: string; total?: number
  semanticRevision?: string; fromRevision?: number; toRevision?: number
  throughSeq?: number; nextAfter?: number
  coverage?: { status: string }
}
export type Subject = { subjectId: string; kind: string; gameId: string; name: string; tag?: string | null; parentId?: string | null }
export type PositionQuery = { lat: number; lng: number }
export type LocatedRegions = {
  streamId: string | null; semanticRevision: string | null; playsetId: string | null; mapId: string | null
  status: 'preparing' | 'found' | 'boundary' | 'outside' | 'unavailable'; reason?: string
  regions: Record<string, Subject[]>
}
export type Field = { fieldId: string; originalKey: string; displayName: string | null; group: string; unit?: string | null; status?: string }

// A field's kind as the bridge's field catalogue lists it: every `@<id>` part (a
// record's own id, or the target in a flag name such as x@GER) written as `@*`.
export function fieldKind(fieldId: string): string {
  return fieldId.includes('@') ? fieldId.replace(/@[^.]*/g, '@*') : fieldId
}

// Does a field rule (an exact field id, or a kind from the catalogue) take this field?
export function fieldMatches(rule: string, fieldId: string): boolean {
  return rule === fieldId || (rule.includes('@*') && fieldKind(fieldId) === rule)
}
export type ContentRef = { contentId: string; offset?: number | null; length?: number | null }
export type AuthorLabels = Record<string, string>
export type Reading = {
  recordId: string; subjectId: string; fieldId: string; entryOrdinal: number; keyRaw: string
  value: { type: string; text: string | null; json: unknown; raw: string | null; status: string; labels?: AuthorLabels }
  source: string; observedAt: string; content: ContentRef | null
  bindingIds?: string[]; groupIds?: string[]; tier?: string
  presentation?: { name: string; group: string; unit?: string; panelRow?: boolean; rawSave?: boolean; parentBindingId?: string | null; pending?: boolean }
}
export type ValueChange = {
  revision?: number; valueText?: string | null; valueType?: string; valueJson?: unknown
  status?: string; observedAt?: string; contentId?: string | null; contentOffset?: number | null; contentLength?: number | null
  labels?: AuthorLabels
}
export type LocalText = { display?: string; rawValue?: string; raw?: string; ref?: string; status?: string; sourceFile?: string; sourceLine?: number }
export type Script = { raw?: string | null; contentId?: string; rawStart?: number; rawEnd?: number }
type Option = { name?: LocalText[]; raw?: string | null; index?: number; optionId?: string; effect?: Script | null; effectSummary?: string[]; eventRoutes?: string[] }
export type Definition = {
  key: string; raw: string | null; kind?: string
  payload: { triggerSummary?: string[]; title?: LocalText[]; desc?: LocalText[]; options?: Option[]; trigger?: Script | null; immediate?: Script | null; after?: Script | null; effect?: Script | null; eventRoutes?: string[]
    available?: string | null; completeEffect?: string | null; removeEffect?: string | null }
}
export type Broadcast = {
  recordId: string; seq: number; category: 'log' | 'diff'; kind: string; title: string; source: string
  gameTime: string | null; observedAt: string; definition?: Definition; content?: ContentRef | null
  payload: {
    subjectId?: string; fieldId?: string; old?: ValueChange; new?: ValueChange
    comparison?: SemanticChange['evidence'] & { delta?: string | null; unit?: string; name?: string; group?: string; fromTime?: string | null; toTime?: string | null
      bindingId?: string; parentBindingId?: string | null; rawSave?: boolean; partial?: boolean }
    log?: { countryName?: string; countryTag?: string | null; eventKey?: string; action?: string }
    raw?: ContentRef
    definition?: Definition | null; definitionStatus?: string
    choice?: { observed: boolean; status: string; optionId?: string; optionIndex?: number; actor?: string; evidence?: string }
    effectObservation?: { status: string }
    sameAs?: string[]; hidden?: boolean; countryTags?: string[]
    timing?: { status: string; fromGameTime?: string; toGameTime?: string }
    changes?: { fromRevision: number; toRevision: number }
    saveEvents?: { fromGameTime?: string; toGameTime?: string }
  }
}
export type SemanticGroup = {
  groupId: string; parentGroupId: string | null; displayName: string; tier: string
  elementName?: string; elementType?: string; presentationRole?: string; panelTitle?: string | null; titlePending?: boolean
  availability?: { status: string; observed: boolean; observedInSubgroups?: boolean; observedRecords: number; applicable?: boolean
    listing?: 'available' | 'unconfirmed' | 'excluded'; authorCategory?: { status: string; hidden?: boolean } }
  readings?: { saveSection?: string }
}
export type SemanticBinding = {
  bindingId: string; groupId: string; fieldIds: string[]; displayName: string
  tier: string; unit: string | null; bindingStatus: string
  elementName?: string; expression?: string; sourceRefs?: { kind: string; rawValue?: string }[]
  parentBindingId?: string | null
  filled?: { text: string; status: string; unresolved: { raw: string; reason: string }[] }
  comparison?: { status: 'pending' | 'unavailable' | 'unchanged' | 'modified'; old: string | null; new: string | null;
    partial?: boolean; pending?: boolean; changedFields?: string[] }
}
export type SemanticRegion = {
  regionId: string; partitionId: string; parentRegionId: string | null; displayName: string
  subjectId: string | null
}
export type SemanticPartition = { partitionId: string; displayName: string; status: string }
type ChangeEnd = {
  text?: string | null; json?: unknown; type?: string; observedAt?: string; status?: string
  contentId?: string | null; contentOffset?: number | null; contentLength?: number | null
  labels?: AuthorLabels
}
export type SemanticChange = {
  changeId: string; subjectId: string; fieldId: string; bindingIds: string[]; groupIds: string[]; tier?: string
  displayName?: string
  old: ChangeEnd | null; new: ChangeEnd | null; delta: string | null
  evidence: { fromRevision: number; toRevision: number }
}
export type GameWindow = {
  windowId: string; startGameTime: string; endGameTime: string
  fromSampleTime: string | null; toSampleTime: string | null
  coverage: { status: string }
  changeRequest: { fromRevision: number; toRevision: number } | null
  // stored: both samples' values are kept; recomputed: the bridge works the change
  // out from the archived saves (slower); unavailable: an archived save is missing.
  history?: 'stored' | 'recomputed' | 'unavailable' | null
}
export type MapLayer = {
  layerId: string; partitionId: string; mapId: string; coordinateType: string; geometryAccuracy: string
  contentId: string; contentLength: number; sha256: string
  coverage: { status: string; coveredRegions?: number; totalRegions?: number; validatedLatRange?: number[] }
}
export type MapManifest = {
  streamId: string; playsetId: string; semanticRevision: string; mapId: string; stale: boolean; maps: MapLayer[]
}
export const MAP_LIMIT = 40 * 1024 * 1024
const RESPONSE_LIMIT = 16 * 1024 * 1024

async function boundedBody(response: Response, limit: number): Promise<ArrayBuffer> {
  const declared = response.headers.get('Content-Length')
  if (declared !== null && Number(declared) > limit) {
    await response.body?.cancel()
    throw new Error('单次资料体积超过客户端读取上限。请缩小范围后重试。')
  }
  const reader = response.body?.getReader()
  if (!reader) return new ArrayBuffer(0)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new Error('单次资料体积超过客户端读取上限。请缩小范围后重试。')
      }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const joined = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return joined.buffer
}

export type Query = Record<string, string | number | string[] | undefined>

export function bridgeAddress(value: string): string {
  const url = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!(url.protocol === 'https:' || (loopback && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash) {
    throw new Error('请使用私网 HTTPS 或本机 HTTP，地址中不能带凭据。')
  }
  return url.href.replace(/\/$/, '')
}

function search(query: Query): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const item of value) params.append(key, item)
    else params.set(key, String(value))
  }
  return params.size ? '?' + params.toString() : ''
}

const TAVERN_BRIDGE = '/api/plugins/tavern-map-hoi4'
const localMessages: Record<string, string> = {
  disabled: '这台酒馆还没加载 HOI4 本机组件。装好 Windows 套件并重启酒馆后再试。',
  local_setup: '先查找本机的 HOI4 安装。',
  starting: '正在启动桥接，酒馆可以继续使用。',
  probe_timeout: '桥接暂未响应，正在再试。',
  offline: '本机桥接已离线，可以重新连接。',
  bridge_unavailable: '本机桥接没有响应，可以重新连接。',
  game_missing: '没找到 HOI4 安装。请填写游戏目录。',
  choose_game: '请选择要监听的 HOI4 安装。',
  invalid_game_directory: '这个目录没有找到 HOI4。请选择含 hoi4.exe、common 和 map 的本机目录。',
  port_conflict: '桥接端口已被占用，或该端口的桥接和配置不一致。',
  bridge_auth_failed: '酒馆无法验证本机桥接，请核对服务端配置。',
  start_failed: '本机桥接启动失败，请查看酒馆服务端日志。',
  start_timeout: '等待桥接超时，可以重新连接。',
  configuration_error: '本机桥接配置无效，请查看酒馆服务端日志。',
  access_denied: '当前酒馆连接没有访问本机桥接的权限。',
  csrf_required: '酒馆未启用写入请求保护，当前无法操作本机桥接。',
  shared_setup: '填写酒馆服务器上已经挂载的共享目录。',
  shared_busy: '共享连接正在启动，请稍后再试。',
  invalid_shared_path: '请填写酒馆服务器上的绝对路径，例如 Z:/HOI4 或 /mnt/hoi4。',
  shared_mount_timeout: '酒馆等不到共享目录响应。请检查挂载后重试。',
  shared_saves_unreadable: '酒馆无法读取这个目录下的「save games」。请检查路径和读取权限。',
  shared_game_unreadable: '游戏安装目录不可读，或缺少 hoi4.exe、common 或 map。',
  shared_workshop_unreadable: '酒馆无法读取填写的创意工坊目录。',
  shared_in_use: '另一酒馆进程正在使用此共享桥接。请关闭那边的桥接后再更换目录。',
}
export type SharedDirectories = { userDataDir: string; gameDir?: string | null; workshopDir?: string | null }
export type TavernConnection = { status: string; source?: 'existing' | 'started'; instanceId?: string; candidates?: string[]
  directories?: SharedDirectories }
type TavernHeaders = () => HeadersInit

export function tavernConnectionMessage(state: TavernConnection): string {
  if (state.status === 'ready') return state.source === 'existing' ? '已连接，使用已有桥接。' : '已连接，桥接由酒馆启动。'
  return localMessages[state.status] ?? '本机桥接无法连接。'
}

export async function tavernConnection(signal: AbortSignal, headers?: TavernHeaders, directory?: string | SharedDirectories,
  shared = false): Promise<TavernConnection> {
  const endpoint = shared ? '/shared/connection' : directory ? '/game-directory' : '/connection'
  const body = typeof directory === 'string' ? { directory } : directory
  const response = await fetch(TAVERN_BRIDGE + endpoint, {
    signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    method: headers ? 'POST' : 'GET', headers: headers?.(), body: body ? JSON.stringify(body) : undefined,
  })
  if (response.status === 404) return { status: 'disabled' }
  const state = await response.json().catch(() => null) as TavernConnection | null
  if (state && typeof state.status === 'string') return state
  return { status: response.status === 401 || response.status === 403 ? 'access_denied' : 'bridge_unavailable' }
}

export class Hoi4V2 {
  readonly base: string
  private readonly token: string
  private readonly tavernHeaders?: TavernHeaders
  private readonly sharedInstance?: string
  private readonly transfer = new WeakMap<AbortSignal, number>()
  constructor(address: string, token: string, local?: { instanceId: string; headers: TavernHeaders; shared?: boolean }) {
    if (local) {
      if (!/^[a-f0-9]{64}$/.test(local.instanceId)) throw new Error('酒馆返回的本机桥接身份无效。')
      this.base = 'tavern-hoi4:' + local.instanceId
      this.tavernHeaders = local.headers
      if (local.shared) this.sharedInstance = local.instanceId
    } else {
      this.base = bridgeAddress(address)
      if (!token || /[^!-~]/.test(token)) throw new Error('请填写 Windows v2 的访问令牌。')
    }
    this.token = token
  }

  limitTransfer(signal: AbortSignal, bytes: number): void {
    this.transfer.set(signal, bytes)
  }

  private async body(response: Response, limit: number, signal: AbortSignal): Promise<ArrayBuffer> {
    const remaining = this.transfer.get(signal)
    const buffer = await boundedBody(response, remaining === undefined ? limit : Math.min(limit, remaining))
    if (remaining !== undefined) this.transfer.set(signal, remaining - buffer.byteLength)
    return buffer
  }

  private async request(path: string, signal: AbortSignal, options?: { method?: string; body?: unknown; range?: string }): Promise<Response> {
    const local = !!this.tavernHeaders
    const headers = new Headers(options?.method === 'POST' ? this.tavernHeaders?.() : undefined)
    if (this.sharedInstance) headers.set('X-HOI4-Bridge-Instance', this.sharedInstance)
    if (!local && path !== '/v2/health') headers.set('Authorization', 'Bearer ' + this.token)
    if (options?.range) headers.set('Range', options.range)
    if (options?.body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await fetch((local ? TAVERN_BRIDGE + (this.sharedInstance ? '/shared' : '') : this.base) + path, {
      method: options?.method ?? 'GET', body: options?.body === undefined ? undefined : JSON.stringify(options.body),
      headers, signal, cache: 'no-store', credentials: local ? 'same-origin' : 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    })
    if (!response.ok) {
      if (this.sharedInstance && response.status === 409 && (await response.clone().json().catch(() => null))?.status === 'shared_source_changed') {
        throw new Error('酒馆已切换共享目录，请到连接页重新连接。')
      }
      const label: Record<number, string> = {
        401: local ? localMessages.access_denied : 'Windows v2 令牌未通过',
        403: local ? localMessages.access_denied : 'Windows 桥拒绝此酒馆来源',
        404: path === '/v2/health' ? '此地址没有发布 HOI4 v2，私网可能仍指向 v1' : 'v2 找不到指定的记录或版本',
        410: '这一版存档的完整数值已按留存设置删除（只留最近和每月一个点）；它和别的版本之间的变化仍可从原存档现算',
        503: 'Windows v2 尚在准备数据',
      }
      if (path.startsWith('/v2/locate?') && response.status === 409) throw new Error('游戏地图已更新，请重新读取战役后再查。')
      if (path.startsWith('/v2/locate?') && response.status === 404) throw new Error('当前桥接没有这一版地图查点入口，或战役已切换。')
      throw new Error(label[response.status] ?? `Windows v2 返回 HTTP ${response.status}`)
    }
    return response
  }

  async json<T>(path: string, signal: AbortSignal, query: Query = {}, body?: unknown): Promise<T> {
    const response = await this.request(path + search(query), signal, body === undefined ? undefined : { method: 'POST', body })
    const value = JSON.parse(new TextDecoder().decode(await this.body(response, RESPONSE_LIMIT, signal)))
    if (value?.protocolVersion !== 2) throw new Error('返回的资料不是 HOI4 v2 协议。')
    return value as T
  }

  async connect(signal: AbortSignal): Promise<Status> {
    const health = await this.json<{ game?: string }>('/v2/health', signal)
    if (health.game !== 'hoi4') throw new Error('这个服务没有提供钢铁雄心 IV。')
    return this.status(signal)
  }

  async locate(position: PositionQuery, identity: { streamId: string; semanticRevision: string; playsetId: string; mapId?: string },
    signal: AbortSignal): Promise<LocatedRegions> {
    const { streamId, semanticRevision, playsetId, mapId } = identity
    const lng = Math.abs(position.lng) > 180 ? ((position.lng + 180) % 360 + 360) % 360 - 180 : position.lng
    for (;;) {
      signal.throwIfAborted()
      const result = await this.json<LocatedRegions>('/v2/locate', signal, { streamId, semanticRevision, playsetId, mapId, lon: lng, lat: position.lat })
      signal.throwIfAborted()
      if (result.streamId !== streamId || result.semanticRevision !== semanticRevision || result.playsetId !== playsetId ||
          (mapId && result.mapId && result.mapId !== mapId)) throw new Error('查点结果属于另一套地图，请更新后再查。')
      if (!result.regions || !Array.isArray(result.regions.province) || !Array.isArray(result.regions.state) ||
          !Array.isArray(result.regions.strategic_region)) throw new Error('桥接回传的区划资料不完整。')
      if (result.status !== 'preparing') return result
      await new Promise(resolve => setTimeout(resolve, 750))
    }
  }

  async status(signal: AbortSignal): Promise<Status> {
    const status = await this.json<Status>('/v2/status', signal)
    if (!status.ready) throw new Error('Windows 正在准备战役资料。' + (status.buildStage ? `（${status.buildStage}）` : ''))
    if (!Number.isSafeInteger(status.latestSeq) || status.latestSeq < 0) throw new Error('Windows 回传的序号无效。')
    return status
  }

  async page<T>(path: string, query: Query, signal: AbortSignal): Promise<Page<T>> {
    const page = await this.json<Page<T>>(path, signal, query)
    if (!Array.isArray(page.items) || typeof page.hasMore !== 'boolean' ||
        (query.streamId && page.streamId !== query.streamId) || (page.hasMore && !page.nextCursor)) {
      throw new Error('分页信息不完整，已暂停这次读取。')
    }
    if (query.snapshotRevision !== undefined && page.snapshotRevision !== query.snapshotRevision) {
      throw new Error('读取过程中返回了不同快照，请重试。')
    }
    if (query.semanticRevision !== undefined && page.semanticRevision !== query.semanticRevision) {
      throw new Error('游戏分组版本已改变，请重新连接或更新。')
    }
    if (path === '/v2/changes' && (page.fromRevision !== query.fromRevision || page.toRevision !== query.toRevision)) {
      throw new Error('Windows 返回了不同的比较端点。')
    }
    if (query.throughSeq !== undefined && page.throughSeq !== query.throughSeq) {
      throw new Error('读取过程中返回了不同广播范围，请重试。')
    }
    return page
  }

  async *pages<T>(path: string, query: Query, signal: AbortSignal): AsyncGenerator<Page<T>> {
    const cursors = new Set<string>()
    const readings = new Set<string>()
    let lastSequence = typeof query.after === 'number' ? query.after : 0
    let cursor = typeof query.cursor === 'string' ? query.cursor : undefined
    let count = 0
    if (cursor) cursors.add(cursor)
    for (;;) {
      const page = await this.page<T>(path, { ...query, cursor }, signal)
      if (path === '/v2/readings') for (const item of page.items as Reading[]) {
        if (!item.recordId || readings.has(item.recordId)) throw new Error('Windows 分页返回了重复或缺失的读数编号。')
        readings.add(item.recordId)
      }
      if (path === '/v2/broadcast') for (const item of page.items as Broadcast[]) {
        if (!Number.isSafeInteger(item.seq) || item.seq <= lastSequence || item.seq > (page.throughSeq ?? -1)) {
          throw new Error('Windows 广播序号不在已固定的读取范围。')
        }
        lastSequence = item.seq
      }
      count += page.items.length
      yield page
      // A broadcast page can advertise later events outside the already pinned range.
      const reached = path === '/v2/broadcast' && page.nextAfter === page.throughSeq
      if (!page.hasMore || reached) {
        if (!query.cursor && page.total !== undefined && count !== page.total) throw new Error('读数总数和实际页数不符。')
        return
      }
      cursor = page.nextCursor ?? undefined
      if (!cursor || cursors.has(cursor)) throw new Error('Windows 返回了重复游标，未将资料标为完整。')
      cursors.add(cursor)
    }
  }

  async newestCheckpoint(status: Status, kind: 'pause' | 'save', signal: AbortSignal): Promise<Checkpoint | undefined> {
    const target = kind === 'pause' ? status.coverage.pauseCheckpoint?.latestCheckpoint : status.coverage.savePublish?.latestCheckpoint
    if (!target || !status.streamId) return
    for await (const page of this.pages<Checkpoint>('/v2/checkpoints', { streamId: status.streamId, kind, limit: 1000 }, signal)) {
      for (const checkpoint of page.items) {
        if (checkpoint.checkpointId === target) return checkpoint
      }
    }
    throw new Error('Windows 报告的检查点尚无法读取。')
  }

  async record(recordId: string, streamId: string, signal: AbortSignal, authorEvidence = false): Promise<Broadcast> {
    const result = await this.json<{ streamId: string; record: Broadcast }>('/v2/records/' + encodeURIComponent(recordId), signal,
      { streamId, ...(authorEvidence ? { authorEvidence: 'true' } : {}) })
    if (result.streamId !== streamId || result.record?.recordId !== recordId) throw new Error('事件详情与选中的战役记录不一致。')
    return result.record
  }

  async bytes(ref: ContentRef, signal: AbortSignal, limit = RESPONSE_LIMIT): Promise<Uint8Array> {
    const hash = ref.contentId.replace(/^sha256:/, '')
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('原文引用无效。')
    const path = '/v2/content/' + hash
    const isRange = ref.offset != null
    if (isRange && (!Number.isSafeInteger(ref.offset) || ref.offset! < 0 ||
        !Number.isSafeInteger(ref.length) || ref.length! <= 0 || !Number.isSafeInteger(ref.offset! + ref.length!))) {
      throw new Error('原始内容的字节范围无效。')
    }
    const end = isRange ? ref.offset! + ref.length! - 1 : undefined
    const response = await this.request(path, signal, isRange ? { range: `bytes=${ref.offset}-${end}` } : undefined)
    const buffer = await this.body(response, Math.min(ref.length ?? limit, limit), signal)
    const length = response.headers.get('Content-Length')
    if ((length !== null && Number(length) !== buffer.byteLength) || (ref.length != null && ref.length !== buffer.byteLength) ||
        response.headers.get('X-Content-SHA256') !== hash) throw new Error('原始内容与 Windows 提供的长度或标识不一致。')
    if (isRange) {
      if (response.status !== 206 || !response.headers.get('Content-Range')?.startsWith(`bytes ${ref.offset}-${end}/`)) {
        throw new Error('Windows 未返回请求的完整字节范围。')
      }
    } else {
      const digest = await crypto.subtle.digest('SHA-256', buffer)
      const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
      if (hex !== hash) throw new Error('原始内容的 SHA-256 核对失败。')
    }
    return new Uint8Array(buffer)
  }
}

export function pointAt(status: Status, checkpoint?: Checkpoint, fallback = false): Point {
  if (!status.streamId) throw new Error('Windows 尚未读到战役。')
  const origin = checkpoint ? checkpoint.kind === 'save' ? 'save' : checkpoint.status === 'complete' &&
    checkpoint.completeness.samePointSnapshot !== 'not_confirmed' ? 'pause' : 'partial' : fallback ? 'lastSave' : 'live'
  return {
    streamId: status.streamId, catalogueRevision: status.catalogueRevision, semanticRevision: status.semanticRevision,
    revision: checkpoint ? checkpoint.snapshotRevision : status.snapshotRevision,
    through: checkpoint ? checkpoint.throughSeq : status.latestSeq,
    gameTime: checkpoint ? checkpoint.gameTime : status.gameTime,
    saveTime: checkpoint ? checkpoint.snapshotObservedAt : status.sourceUpdatedAt?.save ?? null,
    logTime: status.sourceUpdatedAt?.gameLog ?? null, checkpoint: checkpoint?.checkpointId ?? null, origin,
  }
}
