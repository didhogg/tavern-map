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
}
export type Subject = { subjectId: string; kind: string; gameId: string; name: string; tag?: string | null; parentId?: string | null }
export type Field = { fieldId: string; originalKey: string; displayName: string | null; group: string; unit?: string | null; status?: string }
export type ContentRef = { contentId: string; offset?: number | null; length?: number | null }
export type Reading = {
  recordId: string; subjectId: string; fieldId: string; entryOrdinal: number; keyRaw: string
  value: { type: string; text: string | null; json: unknown; raw: string | null; status: string }
  source: string; observedAt: string; content: ContentRef | null
  bindingIds?: string[]; groupIds?: string[]; tier?: string; presentation?: { name: string; group: string; unit?: string }
}
export type ValueChange = {
  revision?: number; valueText?: string | null; valueType?: string; valueJson?: unknown
  status?: string; observedAt?: string; contentId?: string | null; contentOffset?: number | null; contentLength?: number | null
}
export type LocalText = { display?: string; rawValue?: string; raw?: string; ref?: string; status?: string; sourceFile?: string; sourceLine?: number }
export type Script = { raw?: string | null; contentId?: string; rawStart?: number; rawEnd?: number }
type Option = { name?: LocalText[]; raw?: string | null; index?: number; optionId?: string; effect?: Script | null; effectSummary?: string[] }
export type Definition = {
  key: string; raw: string | null
  payload: { triggerSummary?: string[]; title?: LocalText[]; desc?: LocalText[]; options?: Option[]; trigger?: Script | null; immediate?: Script | null; after?: Script | null; effect?: Script | null }
}
export type Broadcast = {
  recordId: string; seq: number; category: 'log' | 'diff'; kind: string; title: string; source: string
  gameTime: string | null; observedAt: string; definition?: Definition; content?: ContentRef | null
  payload: {
    subjectId?: string; fieldId?: string; old?: ValueChange; new?: ValueChange
    comparison?: SemanticChange['evidence'] & { delta?: string | null; unit?: string; name?: string; group?: string; fromTime?: string | null; toTime?: string | null }
    log?: { countryName?: string; countryTag?: string | null; eventKey?: string; action?: string }
    raw?: ContentRef
    definition?: Definition | null; definitionStatus?: string
    choice?: { observed: boolean; status: string; optionId?: string; actor?: string; evidence?: string }
  }
}
export type SemanticGroup = {
  groupId: string; parentGroupId: string | null; displayName: string; tier: string
  elementName?: string; elementType?: string; presentationRole?: string
  availability?: { status: string; observed: boolean; observedRecords: number }
}
export type SemanticBinding = {
  bindingId: string; groupId: string; fieldIds: string[]; displayName: string
  tier: string; unit: string | null; bindingStatus: string
  elementName?: string; expression?: string; sourceRefs?: { kind: string; rawValue?: string }[]
}
export type SemanticRegion = {
  regionId: string; partitionId: string; parentRegionId: string | null; displayName: string
  subjectId: string | null
}
export type SemanticPartition = { partitionId: string; displayName: string; status: string }
type ChangeEnd = {
  text?: string | null; json?: unknown; type?: string; observedAt?: string; status?: string
  contentId?: string | null; contentOffset?: number | null; contentLength?: number | null
}
export type SemanticChange = {
  changeId: string; subjectId: string; fieldId: string; bindingIds: string[]; groupIds: string[]; tier?: string
  old: ChangeEnd | null; new: ChangeEnd | null; delta: string | null
  evidence: { fromRevision: number; toRevision: number }
}
export type GameWindow = {
  windowId: string; startGameTime: string; endGameTime: string
  fromSampleTime: string | null; toSampleTime: string | null
  coverage: { status: string }
  changeRequest: { fromRevision: number; toRevision: number } | null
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

export class Hoi4V2 {
  readonly base: string
  private readonly token: string
  private readonly transfer = new WeakMap<AbortSignal, number>()
  constructor(address: string, token: string) {
    this.base = bridgeAddress(address)
    if (!token || /[^!-~]/.test(token)) throw new Error('请填写 Windows v2 的访问令牌。')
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
    const headers = new Headers()
    if (path !== '/v2/health') headers.set('Authorization', 'Bearer ' + this.token)
    if (options?.range) headers.set('Range', options.range)
    if (options?.body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await fetch(this.base + path, {
      method: options?.method ?? 'GET', body: options?.body === undefined ? undefined : JSON.stringify(options.body),
      headers, signal, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    })
    if (!response.ok) {
      const label: Record<number, string> = {
        401: 'Windows v2 令牌未通过', 403: 'Windows 桥拒绝此酒馆来源',
        404: path === '/v2/health' ? '此地址没有发布 HOI4 v2，私网可能仍指向 v1' : 'v2 找不到指定的记录或版本',
        503: 'Windows v2 尚在准备数据',
      }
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

  async record(recordId: string, streamId: string, signal: AbortSignal): Promise<Broadcast> {
    const result = await this.json<{ streamId: string; record: Broadcast }>('/v2/records/' + encodeURIComponent(recordId), signal, { streamId })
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
