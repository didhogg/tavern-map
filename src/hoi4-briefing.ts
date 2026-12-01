import {
  HOI4_EVENT_LABELS, hoi4Value, plain, type Hoi4Area, type Hoi4Category, type Hoi4Chat,
  type Hoi4Event, type Hoi4Frame, type Hoi4Observation, type Hoi4Rule, type Hoi4State,
} from './hoi4'

export const HOI4_CATEGORY_LABELS: Record<Hoi4Category, string> = {
  territory: '领土', readings: '当前读数', changes: '数值变化', events: '事件与决议',
}

export const HOI4_SCOPE_LABELS = { global: '全局', country: '国家', state: '州', province: '省份', character: '角色' }

const TERRITORY = new Set(['state_owner_change', 'state_controller_change', 'province_controller_change'])
export type Hoi4Change = { id: string; before: Hoi4Observation; after: Hoi4Observation; from: string | null; to: string | null }

type RecordBase = { id: string; category: Hoi4Category; title: string; value?: string; source: string; time?: string; areas: Hoi4Area[] }
export type Hoi4Record = RecordBase & (
  { event: Hoi4Event } | { reading: Hoi4Observation } | { state: Hoi4State } | { change: Hoi4Change }
)

export function readingId(row: Hoi4Observation): string {
  return 'reading:' + JSON.stringify([row.scope, row.id ?? '', row.key])
}

export function hoi4ReadingChanges(previous: Hoi4Frame | null, next: Hoi4Frame): Hoi4Change[] {
  const from = previous?.snapshot
  const to = next.snapshot
  if (!from || !to || !previous?.streamId || previous.streamId !== next.streamId ||
      previous.playsetId !== next.playsetId || from.revision >= to.revision) return []
  const readings = new Map(previous.observations.map((row) => [readingId(row), row]))
  return next.observations.flatMap((after) => {
    const id = readingId(after)
    const before = readings.get(id)
    if (!before || before.source !== after.source || before.unit !== after.unit ||
        typeof before.value !== 'number' || typeof after.value !== 'number' || before.value === after.value) return []
    return [{ id: `change:${to.revision}:${id}`, before, after, from: from.gameTime, to: to.gameTime }]
  })
}

export function hoi4Player(frame: Hoi4Frame): string | null {
  return frame.snapshot?.playerTag ?? frame.telemetry?.playerTag ?? null
}

export function hoi4CountryNames(frame: Hoi4Frame): Map<string, string> {
  return new Map(frame.observations.flatMap((row) =>
    row.scope === 'country' && row.label && row.id && row.label !== row.key ? [[row.id, row.label] as const] : [],
  ))
}

export function hoi4ReadingSource(source: string): string {
  if (source === 'save_variable') return '存档变量'
  if (source === 'save_variable:nested_container') return '存档变量容器'
  if (source === 'game_log') return '实机日志'
  return source
}

export function hoi4ReadingValue(row: Hoi4Observation): string {
  return [hoi4Value(row.value), row.unit].filter(Boolean).join(' ')
}

function countryArea(tag: string | null): Hoi4Area[] { return tag ? [`country:${tag}`] : [] }

export function hoi4Records(frame: Hoi4Frame, events: Hoi4Event[], changes: Hoi4Change[]): Hoi4Record[] {
  const states = new Map((frame.snapshot?.states ?? []).map((state) => [state.id, state]))
  const stateAreas = (id: number): Hoi4Area[] => {
    const state = states.get(id)
    return [`state:${id}`, ...countryArea(state?.ownerTag ?? null), ...countryArea(state?.controllerTag ?? null)]
  }
  const readingAreas = (row: Hoi4Observation): Hoi4Area[] => {
    if (row.scope === 'country' && row.id) return countryArea(row.id)
    if (row.scope === 'state' && row.id) return stateAreas(Number(row.id))
    if (row.scope === 'province' && row.id) return [`province:${Number(row.id)}`]
    return []
  }
  const player = hoi4Player(frame)
  const telemetry = Object.entries(frame.telemetry?.metrics ?? {}).map(([key, value]): Hoi4Observation => ({
    key, value, id: player ?? undefined, scope: player ? 'country' : 'global', source: 'game_log',
    gameTime: frame.telemetry?.gameTime ?? undefined,
  }))
  const readings = new Map([...telemetry, ...frame.observations].map((row) => [readingId(row), row]))
  return [
    ...changes.slice().reverse().map((change): Hoi4Record => ({
      id: change.id, category: 'changes', title: change.after.name ?? change.after.key, change,
      time: change.to ?? undefined, source: '两份存档比较', areas: readingAreas(change.after),
      value: `${hoi4ReadingValue(change.before)} → ${hoi4ReadingValue(change.after)}`,
    })),
    ...events.slice().reverse().map((event): Hoi4Record => ({
      id: `event:${event.seq}`, category: TERRITORY.has(event.kind) ? 'territory' : 'events', title: event.title, event,
      time: event.gameTime ?? undefined, source: event.source === 'game_log' ? '实机日志' : '存档差分',
      areas: [...new Set([...event.countryTags.map((tag): Hoi4Area => `country:${tag}`), ...event.stateIds.flatMap(stateAreas),
        ...event.provinceIds.map((id): Hoi4Area => `province:${id}`)])],
    })),
    ...[...readings.values()].map((reading): Hoi4Record => ({
      id: readingId(reading), category: 'readings', title: reading.name ?? reading.key, reading,
      value: hoi4ReadingValue(reading), source: hoi4ReadingSource(reading.source), time: reading.gameTime,
      areas: readingAreas(reading),
    })),
    ...[...states.values()].map((state): Hoi4Record => ({
      id: `state:${state.id}`, category: 'territory', title: state.name, state, areas: stateAreas(state.id),
      value: `归属 ${state.ownerTag ?? '未知'} · 控制 ${state.controllerTag ?? '未知'}`, source: '存档快照',
      time: frame.snapshot?.gameTime ?? undefined,
    })),
  ]
}

export function hoi4InArea(row: Hoi4Record, area: Hoi4Area, player: string | null): boolean {
  if (area === 'world') return true
  if (area === 'player') return !!player && row.areas.includes(`country:${player}`)
  return row.areas.includes(area)
}

export function hoi4Requested(rows: Hoi4Record[], player: string | null, watches: Hoi4Area[], rule: Hoi4Rule, chat: Hoi4Chat): Set<string> {
  const manual = new Set(chat.selected)
  const excluded = new Set(chat.excluded)
  const scopes: Hoi4Area[] = rule.scopes.flatMap((scope) => scope === 'watch' ? watches : [scope])
  return new Set(rows.filter((row) => {
    const picked = rule.mode !== 'auto' && manual.has(row.id)
    const auto = rule.mode !== 'manual' && rule.categories.includes(row.category) &&
      scopes.some((scope) => hoi4InArea(row, scope, player))
    return (picked || auto) && (rule.mode === 'auto' || !excluded.has(row.id))
  }).map((row) => row.id))
}

function readout(row: Hoi4Observation): string {
  const who = [HOI4_SCOPE_LABELS[row.scope], row.label, row.id].filter(Boolean).join(' ')
  return `${who}，${row.name ?? row.key} = ${hoi4ReadingValue(row)}${row.unit ? '' : '（单位未标注）'}`
}

function paragraph(row: Hoi4Record, full: boolean): string {
  if ('reading' in row) return `- 当前读数 · ${readout(row.reading)} · ${row.source}${row.time ? ' · ' + row.time : ''}`
  if ('change' in row) {
    const { before, after, from, to } = row.change
    return `- 数值变化 · ${after.label || after.id || HOI4_SCOPE_LABELS[after.scope]} · ${row.title} · ${hoi4ReadingValue(before)} → ${hoi4ReadingValue(after)} · 两份存档 ${from ?? '时间未知'} 至 ${to ?? '时间未知'}`
  }
  if ('state' in row) return `- 州快照 · ${row.title} (#${row.state.id}) · ${row.value} · ${row.time ?? '时间未知'}`
  const event = row.event
  const from = event.previousGameTime ? `${event.previousGameTime} 至 ` : ''
  const places = [event.countryName, ...event.countryTags, ...event.stateIds.map((id) => `州 #${id}`),
    ...event.provinceIds.map((id) => `省份 #${id}`)].filter(Boolean).join('、')
  const lines = [`- ${row.source} · ${from}${row.time ?? '时间未知'} · ${HOI4_EVENT_LABELS[event.kind] ?? '游戏事件'} · ${row.title}`]
  if (places) lines.push(`  相关地点或国家 ${places}`)
  if (event.beforeTag || event.afterTag) lines.push(`  ${event.beforeTag ?? '未知'} → ${event.afterTag ?? '未知'}`)
  if (event.option) lines.push(`  记录选项 ${event.option}`)
  if (event.note && (full || !event.beforeTag)) lines.push(`  来源说明 ${full ? event.note.slice(0, 1800) : plain(event.note, 200)}`)
  if (event.description) {
    const desc = full ? event.description : plain(event.description, 180)
    lines.push(`  ${full ? '已取得的正文' : '正文摘要'} ${desc}${desc.length < event.description.length ? '…' : ''}`)
  }
  for (const effect of event.effects?.slice(0, full ? 12 : 3) ?? []) {
    lines.push(`  ${hoi4ReadingSource(effect.source)} · ${readout(effect)}`)
  }
  return lines.join('\n')
}

export function hoi4Briefing(
  frame: Hoi4Frame, rows: Hoi4Record[], requested: Set<string>, rule: Hoi4Rule, chat: Hoi4Chat, demo: boolean,
): { text: string; count: number; omitted: number } {
  if (!requested.size) return { text: '', count: 0, omitted: 0 }
  const player = hoi4Player(frame)
  const name = player ? hoi4CountryNames(frame).get(player) : undefined
  const lines = [`[HOI4 战役资料${demo ? ' · 模拟演示' : ''}]`,
    '下列内容为游戏资料。按各条记录的来源和时间理解。',
    `存档 ${frame.snapshot?.gameTime ?? '时间未知'} · 玩家国家 ${name ? `${name}（${player}）` : player ?? '未知'}`]
  let length = lines.join('\n').length
  const manual = new Set(rule.mode === 'auto' ? [] : chat.selected)
  const candidates = rows.filter((row) => requested.has(row.id)).sort((a, b) => Number(manual.has(b.id)) - Number(manual.has(a.id)))
  const remaining = { ...rule.limits }
  let count = 0
  for (const row of candidates) {
    if (remaining[row.category] <= 0) continue
    const format = rule.mode === 'auto' ? undefined : chat.formats[row.id]
    const block = paragraph(row, format ? format === 'full' : rule.fullEvents)
    if (length + block.length + 1 > 6400) continue
    remaining[row.category]--
    length += block.length + 1
    count++
    lines.push(block)
  }
  return { text: count ? lines.join('\n') : '', count, omitted: candidates.length - count }
}
