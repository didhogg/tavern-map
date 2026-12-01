/** The Windows bridge keeps the full game data. The extension consumes bounded, attributed records. */
export type Hoi4Value = string | number | boolean | null
export type Hoi4Scope = 'global' | 'country' | 'state' | 'province' | 'character'
export type Hoi4Coverage = 'available' | 'partial' | 'unavailable'
export type Hoi4Observation = {
  key: string
  label?: string
  scope: Hoi4Scope
  id?: string
  value: Hoi4Value
  unit?: string
  name?: string
  description?: string
  source: string
  gameTime?: string
}
export type Hoi4State = { id: number; name: string; ownerTag: string | null; controllerTag: string | null }
export type Hoi4Event = {
  seq: number
  kind: string
  source: 'game_log' | 'save_diff'
  gameTime: string | null
  observedAt: string
  previousGameTime?: string
  eventKey?: string
  title: string
  description?: string
  countryName?: string
  note?: string
  option?: string
  stateIds: number[]
  provinceIds: number[]
  countryTags: string[]
  beforeTag?: string
  afterTag?: string
  effects?: Hoi4Observation[]
}
export type Hoi4Frame = {
  streamId: string | null
  playsetId: string
  mapId: string | null
  gameVersion: string
  capabilities: {
    gameLog: Hoi4Coverage; saveSnapshots: Hoi4Coverage; earthGeometry: Hoi4Coverage; eventCoverage: string[]
  }
  sourceUpdatedAt: { gameLog: string | null; save: string | null }
  snapshot: {
    revision: number; gameTime: string | null; observedAt: string; playerTag: string | null; states: Hoi4State[]
  } | null
  telemetry: {
    gameTime: string | null; observedAt: string; playerTag: string | null; metrics: Record<string, Hoi4Value>
  } | null
  observations: Hoi4Observation[]
  oldestEventSeq: number | null
  nextAfter: number
  gap: boolean
  hasMore: boolean
  events: Hoi4Event[]
}
export const HOI4_CATEGORIES = ['territory', 'readings', 'changes', 'events'] as const
export type Hoi4Category = typeof HOI4_CATEGORIES[number]
export type Hoi4Area = 'player' | 'world' | `country:${string}` | `state:${number}` | `province:${number}`
export type Hoi4Watch = { playsetId: string; areas: Hoi4Area[] }
export type Hoi4Rule = {
  mode: 'manual' | 'auto' | 'mixed'
  delivery: 'once' | 'continuous'
  scopes: ('player' | 'watch' | 'world')[]
  categories: Hoi4Category[]
  limits: Record<Hoi4Category, number>
  fullEvents: boolean
}
export type Hoi4Prefs = {
  url: string; retain: number; notify: 'match' | 'off'
  territory: boolean; markers: boolean; markerScope: 'match' | 'all'
  colorBy: 'controllerTag' | 'ownerTag'; opacity: number
  watches: Hoi4Watch[]
  rule: Hoi4Rule
}
export type Hoi4Chat = {
  binding: string
  continuous: boolean
  selected: string[]
  excluded: string[]
  formats: Record<string, 'summary' | 'full'>
  rule: Hoi4Rule | null
}

export const HOI4_CHAT_KEY = 'tavern-map-hoi4'
export const HOI4_EVENT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  player_focus: '玩家国策', focus_completed: '国策完成', decision_taken: '决议',
  war_declared: '宣战', state_owner_change: '领土归属', state_controller_change: '州控制权',
  province_controller_change: '省份控制权', mod_event: '模组事件',
})
const SCOPES = new Set(['global', 'country', 'state', 'province', 'character'])
const MAP_ID = /^[a-zA-Z0-9_-]{1,128}$/

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function plain(value: unknown, max = 180): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max) : ''
}

function readableText(value: unknown, max: number): string {
  return typeof value === 'string'
    ? value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max)
    : ''
}

function legacyDescription(value: unknown): { countryName?: string; description?: string } {
  const text = readableText(value, 8_000)
  const match = /^日志国家名[:：]\s*([^；\n]+)(?:[；\n]([\s\S]*))?$/.exec(text)
  return match
    ? { countryName: plain(match[1]), description: match[2]?.trim() || undefined }
    : { description: text || undefined }
}

function integer(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}

export function bounded(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback
}

function ids(value: unknown, limit = 120): number[] {
  return Array.isArray(value) ? [...new Set(value.filter((item) => integer(item, 1)))].slice(0, limit) : []
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.slice(0, 120).map((item) => plain(item, 100)).filter(Boolean))] : []
}

function scalar(value: unknown): Hoi4Value | undefined {
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
  return typeof value === 'string' ? plain(value, 1200) : undefined
}

function coverage(value: unknown): Hoi4Coverage {
  return value === 'available' || value === 'partial' ? value : 'unavailable'
}

function observations(value: unknown, limit = 1200): Hoi4Observation[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, limit).flatMap((item) => {
    const row = object(item)
    const key = plain(row?.key, 140)
    const scope = plain(row?.scope, 20)
    const val = scalar(row?.value)
    if (!row || !key || !SCOPES.has(scope) || val === undefined) return []
    return [{
      key, scope: scope as Hoi4Scope, value: val, id: plain(row.id, 120) || (integer(row.id, 1) ? String(row.id) : undefined),
      label: plain(row.label) || undefined, unit: plain(row.unit, 32) || undefined,
      name: plain(row.name) || undefined, description: readableText(row.description, 4_000) || undefined,
      gameTime: plain(row.gameTime, 40) || undefined, source: plain(row.source, 100) || '来源未标注',
    }]
  })
}

function stateRows(value: unknown): Hoi4State[] {
  if (!Array.isArray(value) || value.length > 50_000) throw new Error('州数据格式无效')
  const seen = new Set<number>()
  return value.map((item) => {
    const row = object(item)
    if (!row || !integer(row.id, 1) || seen.has(row.id)) throw new Error('州编号无效或重复')
    seen.add(row.id)
    return {
      id: row.id, name: plain(row.name) || `州 #${row.id}`,
      ownerTag: plain(row.ownerTag, 16) || null, controllerTag: plain(row.controllerTag, 16) || null,
    }
  })
}

export function readHoi4Frame(value: unknown): Hoi4Frame {
  const data = object(value)
  const streamId = data?.streamId === null ? null : plain(data?.streamId, 128)
  const playsetId = plain(data?.playsetId, 128)
  if (!data || data.schemaVersion !== 1 || data.game !== 'hoi4' || streamId === '' || !playsetId) {
    throw new Error('服务返回的不是 HOI4 v1 数据')
  }
  const mapId = data.mapId == null ? null : plain(data.mapId, 128)
  if (mapId !== null && !MAP_ID.test(mapId)) throw new Error('游戏地图编号无效')
  const { nextAfter, oldestEventSeq, gap, hasMore } = data
  if (!integer(nextAfter) || !(oldestEventSeq === null || integer(oldestEventSeq, 1)) ||
      typeof gap !== 'boolean' || typeof hasMore !== 'boolean' || !Array.isArray(data.events) || data.events.length > 100) {
    throw new Error('事件游标格式无效')
  }
  let previous = 0
  const events = data.events.map((item): Hoi4Event => {
    const row = object(item)
    const kind = plain(row?.kind, 100)
    const title = plain(row?.title)
    if (!row || !integer(row.seq, 1) || row.seq <= previous || !kind || !title ||
        (row.source !== 'game_log' && row.source !== 'save_diff')) throw new Error('事件顺序或来源无效')
    previous = row.seq
    const legacy = legacyDescription(row.description)
    const note = readableText(row.note, 8_000) || (row.source === 'save_diff' ? legacy.description : undefined)
    return { seq: row.seq, kind, title, source: row.source,
      gameTime: plain(row.gameTime, 40) || null, observedAt: plain(row.observedAt, 40),
      previousGameTime: plain(row.previousGameTime, 40) || undefined,
      eventKey: plain(row.eventKey, 160) || undefined,
      description: row.source === 'game_log' ? legacy.description : undefined,
      countryName: plain(row.countryName) || legacy.countryName, note,
      option: plain(row.option, 180) || undefined, effects: observations(row.effects, 30),
      stateIds: ids(row.stateIds), provinceIds: ids(row.provinceIds), countryTags: strings(row.countryTags),
      beforeTag: plain(row.beforeTag, 16) || undefined, afterTag: plain(row.afterTag, 16) || undefined,
    }
  })
  if ((events.length && (nextAfter !== previous || oldestEventSeq === null || events[0]!.seq < oldestEventSeq)) ||
      (hasMore && !events.length)) throw new Error('事件页与游标不一致')
  if (streamId === null && (data.snapshot !== null || events.length || nextAfter !== 0 || oldestEventSeq !== null)) {
    throw new Error('服务返回了没有战役标识的游戏数据')
  }
  const snap = object(data.snapshot)
  if (data.snapshot !== null && (!snap || !integer(snap.revision))) throw new Error('战局快照格式无效')
  const telemetry = object(data.telemetry)
  const cap = object(data.capabilities)
  const updated = object(data.sourceUpdatedAt)
  return {
    streamId, playsetId, mapId, gameVersion: plain(data.gameVersion, 70),
    nextAfter, oldestEventSeq, gap, hasMore, events,
    capabilities: { gameLog: coverage(cap?.gameLog), saveSnapshots: coverage(cap?.saveSnapshots),
      earthGeometry: coverage(cap?.earthGeometry), eventCoverage: strings(cap?.eventCoverage) },
    sourceUpdatedAt: { gameLog: plain(updated?.gameLog, 40) || null, save: plain(updated?.save, 40) || null },
    snapshot: snap ? { revision: snap.revision as number, gameTime: plain(snap.gameTime, 40) || null,
      observedAt: plain(snap.observedAt, 40), playerTag: plain(snap.playerTag, 16) || null, states: stateRows(snap.states) } : null,
    telemetry: telemetry ? { gameTime: plain(telemetry.gameTime, 40) || null, observedAt: plain(telemetry.observedAt, 40),
      playerTag: plain(telemetry.playerTag, 16) || null, metrics: Object.fromEntries(
        Object.entries(object(telemetry.metrics) ?? {}).slice(0, 120).flatMap(([key, value]) => {
          const val = scalar(value)
          const name = plain(key, 140)
          return val === undefined || !name ? [] : [[name, val]]
        }),
      ) } : null,
    observations: observations(data.observations),
  }
}

export function hoi4Area(value: unknown): Hoi4Area | undefined {
  if (typeof value !== 'string') return
  if (value === 'player' || value === 'world') return value
  if (/^country:[A-Z0-9_]{1,16}$/.test(value) || /^(state|province):[1-9]\d{0,9}$/.test(value)) return value as Hoi4Area
}

export function readHoi4Rule(value: unknown): Hoi4Rule {
  const saved = object(value)
  const limits = object(saved?.limits)
  const scopes = ['player', 'watch', 'world'] as const
  const values = Array.isArray(saved?.scopes) ? saved.scopes : ['player']
  const categories = Array.isArray(saved?.categories) ? saved.categories : HOI4_CATEGORIES
  return {
    mode: saved?.mode === 'auto' || saved?.mode === 'mixed' ? saved.mode : 'manual',
    delivery: saved?.delivery === 'continuous' ? 'continuous' : 'once',
    scopes: scopes.filter((scope) => values.includes(scope)),
    categories: HOI4_CATEGORIES.filter((category) => categories.includes(category)),
    limits: { territory: bounded(limits?.territory, 5, 0, 50), readings: bounded(limits?.readings, 5, 0, 50),
      changes: bounded(limits?.changes, 5, 0, 50), events: bounded(limits?.events, 5, 0, 50) },
    fullEvents: saved?.fullEvents === true,
  }
}

export function readHoi4Prefs(value: unknown): Hoi4Prefs {
  const saved = object(value)
  const filter = object(saved?.filter)
  const legacy = plain(filter?.playsetId, 128)
  const watches = Array.isArray(saved?.watches) ? saved.watches.slice(0, 30).flatMap((item) => {
    const row = object(item)
    const playsetId = plain(row?.playsetId, 128)
    if (!playsetId || !Array.isArray(row?.areas)) return []
    const areas = row.areas.slice(0, 120).map(hoi4Area).filter((area): area is Hoi4Area => !!area && area !== 'world' && area !== 'player')
    return [{ playsetId, areas: [...new Set(areas)] }]
  }) : legacy ? [{ playsetId: legacy, areas: ids(filter?.watch).map((id): Hoi4Area => `state:${id}`) }] : []
  return {
    url: plain(saved?.url, 600), retain: bounded(saved?.retain, 100, 0, 500), notify: saved?.notify === 'off' ? 'off' : 'match',
    territory: saved?.territory !== false, markers: saved?.markers !== false,
    markerScope: saved?.markerScope === 'all' ? 'all' : 'match',
    colorBy: saved?.colorBy === 'ownerTag' ? 'ownerTag' : 'controllerTag',
    opacity: bounded(saved?.opacity, 60, 10, 100), watches, rule: readHoi4Rule(saved?.rule),
  }
}

const MAX_CHOICES = 53_000
function recordKeys(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.slice(0, MAX_CHOICES).filter(
    (key): key is string => typeof key === 'string' && key.length <= 800 && /^(event|state|reading|change):/.test(key),
  ))] : []
}

export function readHoi4Chat(value: unknown): Hoi4Chat {
  const saved = object(value)
  const formats = object(saved?.formats)
  return {
    binding: plain(saved?.binding, 1024), continuous: saved?.continuous === true,
    selected: Array.isArray(saved?.selected) ? recordKeys(saved.selected) : ids(saved?.picks, 20).map((seq) => `event:${seq}`),
    excluded: recordKeys(saved?.excluded),
    formats: Object.fromEntries(Object.entries(formats ?? {}).slice(0, MAX_CHOICES).filter(
      ([key, mode]) => key.startsWith('event:') && (mode === 'summary' || mode === 'full'),
    )) as Hoi4Chat['formats'],
    rule: object(saved?.rule) ? readHoi4Rule(saved?.rule) : null,
  }
}

export function hoi4ComparePage(previous: Hoi4Frame | null, frame: Hoi4Frame): boolean {
  if (!previous || previous.streamId !== frame.streamId) return true
  if (previous.playsetId !== frame.playsetId || (previous.mapId && frame.mapId && previous.mapId !== frame.mapId) ||
      frame.nextAfter < previous.nextAfter ||
      (previous.snapshot && frame.snapshot && frame.snapshot.revision < previous.snapshot.revision)) {
    throw new Error('战役或存档已重置，等待服务更新战役标识')
  }
  return false
}

export function hoi4ChatBinding(url: string, frame: Hoi4Frame): string {
  return JSON.stringify([url, frame.playsetId, frame.streamId])
}

export function hoi4Value(value: Hoi4Value): string {
  if (value === null) return '未知'
  if (typeof value === 'boolean') return value ? '是' : '否'
  return String(value)
}
