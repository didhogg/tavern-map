import { hoi4ReadingChanges, type Hoi4Change } from './hoi4-briefing'
import { hoi4ComparePage, readHoi4Frame, type Hoi4Event, type Hoi4Frame } from './hoi4'

type Connection = { base: string; token: string; demo: boolean }
export type Hoi4ConnectionState = 'idle' | 'connecting' | 'online' | 'offline'
export const HOI4_DEMO_PATH = '/__tm_hoi4_demo'

export function hoi4Connection(base: string, token: string, demo = false): Connection {
  let url: URL
  try { url = new URL(base) } catch { throw new Error('填写完整的服务地址，例如 https://<Windows 私有地址>') }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('使用 HTTPS 私网地址，或同机 HTTP 回环地址。地址里请勿放令牌')
  }
  token = token.trim()
  if (!token || token.length > 512 || /[^!-~]/.test(token)) throw new Error('请填写有效的访问令牌')
  return { base: url.href.replace(/\/$/, ''), token, demo }
}

async function readJson(response: Response, max: number): Promise<unknown> {
  if (!response.ok) {
    if (response.status === 401) throw new Error('令牌未通过，请在设置里重新填写')
    if (response.status === 403) throw new Error('服务拒绝酒馆访问，请核对来源白名单')
    throw new Error(`服务返回 HTTP ${response.status}`)
  }
  if (Number(response.headers.get('Content-Length')) > max || !response.body) throw new Error('服务数据太大或响应为空')
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  const decoded: string[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > max) throw new Error('服务数据超过浏览器读取上限')
      decoded.push(decoder.decode(value, { stream: true }))
    }
    decoded.push(decoder.decode())
    return JSON.parse(decoded.join(''))
  } finally {
    void reader.cancel().catch(() => {})
  }
}

async function request(connection: Connection, path: string, max: number, signal: AbortSignal, publicHealth = false): Promise<unknown> {
  const response = await fetch(connection.base + path, {
    signal, cache: path.startsWith('/v1/maps/') ? 'default' : 'no-store',
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: publicHealth ? undefined : { Authorization: `Bearer ${connection.token}` },
  })
  return readJson(response, max)
}

async function health(connection: Connection, signal: AbortSignal): Promise<void> {
  const result = await request(connection, '/v1/health', 65_536, signal, true) as Record<string, unknown> | null
  if (result?.game !== 'hoi4' || result.schemaVersion !== 1 || result.ok !== true) throw new Error('服务健康检查未返回有效的 HOI4 v1 数据')
}

export async function probeHoi4(connection: Connection, signal: AbortSignal): Promise<Hoi4Frame> {
  await health(connection, signal)
  return readHoi4Frame(await request(connection, '/v1/frame', 8 * 1024 * 1024, signal))
}

export class Hoi4Bridge {
  state: Hoi4ConnectionState = 'idle'
  frame: Hoi4Frame | null = null
  events: Hoi4Event[] = []
  unread = new Set<number>()
  changes: Hoi4Change[] = []
  unreadChanges = new Set<string>()
  message = ''
  gap = false
  private connection: Connection | null = null
  private previousBase = ''
  private retain = 100
  private timer: number | undefined
  private pending: AbortController | null = null
  private failures = 0
  private readonly changed: () => void

  constructor(changed: () => void) { this.changed = changed }

  get url(): string { return this.connection?.base ?? this.previousBase }
  get demo(): boolean { return this.connection?.demo ?? false }

  start(connection: Connection): void {
    this.cancel()
    if (connection.base !== this.previousBase) {
      this.frame = null
      this.events = []
      this.changes = []
      this.unread.clear()
      this.unreadChanges.clear()
      this.gap = false
    }
    this.previousBase = connection.base
    this.connection = connection
    this.failures = 0
    this.state = 'connecting'
    this.message = ''
    this.changed()
    this.refresh()
  }

  stop(): void {
    this.cancel()
    this.connection = null
    this.state = 'idle'
    this.message = ''
    this.changed()
  }

  private cancel(): void {
    window.clearTimeout(this.timer)
    this.pending?.abort()
    this.pending = null
  }

  setRetain(retain: number): void {
    this.retain = retain
    this.trim()
  }

  private trim(): void {
    const removed = this.events.splice(0, Math.max(0, this.events.length - this.retain))
    for (const event of removed) this.unread.delete(event.seq)
    const oldChanges = this.changes.splice(0, Math.max(0, this.changes.length - this.retain))
    for (const change of oldChanges) this.unreadChanges.delete(change.id)
  }

  refresh(): void {
    if (!this.connection || this.pending) return
    window.clearTimeout(this.timer)
    void this.pull(this.connection)
  }

  async geometry(mapId: string, signal: AbortSignal): Promise<unknown> {
    if (!this.connection) throw new Error('尚未连接')
    return request(this.connection, `/v1/maps/${encodeURIComponent(mapId)}/states.geojson`, 24 * 1024 * 1024, signal)
  }

  private async pull(connection: Connection): Promise<void> {
    const controller = new AbortController()
    this.pending = controller
    const timeout = window.setTimeout(() => controller.abort(), 10_000)
    let delay = 2_000
    try {
      if (!this.frame || this.state === 'connecting') await health(connection, controller.signal)
      const current = this.frame
      const query = current?.streamId ? '?' + new URLSearchParams({ streamId: current.streamId, after: String(current.nextAfter) }) : ''
      const frame = readHoi4Frame(await request(connection, '/v1/frame' + query, 8 * 1024 * 1024, controller.signal))
      if (this.pending !== controller) return
      const newStream = hoi4ComparePage(current, frame)
      if (newStream) {
        this.events = []
        this.changes = []
        this.unread.clear()
        this.unreadChanges.clear()
      }
      for (const change of hoi4ReadingChanges(current, frame)) {
        this.changes.push(change)
        this.unreadChanges.add(change.id)
      }
      if (frame.gap || newStream) this.gap = frame.gap
      if (!newStream && current?.snapshot && frame.snapshot?.revision === current.snapshot.revision) {
        frame.snapshot = current.snapshot
      }
      for (const event of frame.events) {
        if (!newStream && current && event.seq <= current.nextAfter) continue
        this.events.push(event)
        if (!newStream) this.unread.add(event.seq)
      }
      this.trim()
      this.frame = frame
      this.state = 'online'
      this.message = ''
      this.failures = 0
      if (frame.hasMore) delay = 30
    } catch (error) {
      if (this.pending !== controller) return
      this.state = 'offline'
      this.message = controller.signal.aborted ? '连接超时，正在重试' : error instanceof TypeError
        ? '连不到游戏服务。请检查桥接器、私网连接和酒馆来源权限'
        : error instanceof Error ? error.message : '读取游戏数据失败'
      this.failures += 1
      delay = Math.min(30_000, 2_000 * 2 ** Math.min(4, this.failures))
    } finally {
      window.clearTimeout(timeout)
      if (this.pending === controller) {
        this.pending = null
        this.timer = window.setTimeout(() => this.refresh(), delay)
        this.changed()
      }
    }
  }
}
