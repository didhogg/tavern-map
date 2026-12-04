import { fieldKind, type Broadcast, type Field, type LocalText, type Point, type Reading, type SemanticBinding, type SemanticGroup, type Subject, type ValueChange } from './hoi4-v2'
import { eventDefinitionNotes } from './hoi4-event-effects'

const fields: Record<string, string> = {
  'state.owner': '所有者', 'state.controller': '明确控制者', 'state.controller.effective': '有效控制者',
  'province.owner': '省份所有者', 'province.controller': '省份明确控制者', 'province.controller.effective': '省份有效控制者',
  'game.date': '游戏时间', 'game.player': '玩家国家', 'game.version': '游戏版本', 'save.version': '存档版本',
}
export const kinds: Record<string, string> = {
  game_event: '游戏事件', mod_event: '游戏事件', focus_completed: '国策完成', player_focus: '玩家国策', decision_taken: '决议',
  definition_mentioned: '日志提到', event_option_selected: '事件选项已观察', focus_started: '国策开始',
  decision_ended: '决议结束', decision_cancelled: '决议取消', mission_completed: '任务完成', mission_timed_out: '任务超时',
  state_owner_change: '领土归属变化', state_controller_change: '州控制权变化', province_controller_change: '省份控制权变化',
  variable_change: '数值变化', field_change: '读数变化', war_declared: '宣战',
}
export const subjects: Record<string, string> = { country: '国家', state: '州', province: '省份', sr: '战略区域', character: '人物', global: '全局数据' }
const statuses: Record<string, string> = { present: '已取得', explicit_empty: '明确为空', absent: '未写入', derived: '依据存档推算' }
export const unknownGroup = '未取得可读资料'
export type Names = { fields: Map<string, Field>; subjects: Map<string, Subject> }

const controlMarkup = /§[A-Za-z!]|£[A-Za-z0-9_]+(?:\|[^\s£]+)?£?/g
const slotSource = String.raw`\[\s*[?!@$]?[\w]+(?:[.\s|:<>=+\-*/?%$@!'"]+[\w]+)*\s*[.!?%]*\]|\$[A-Za-z_][\w.:]*(?:\|[^$\n]*)?\$`
const startsWithSlots = new RegExp('^(?:[\\t ]*(?:' + slotSource + '))+[\\t ]*')
const slots = () => new RegExp(slotSource, 'g')
const technicalId = /^(?:#0x[\da-f]+|(?:\w+[.:_])+\w+|\?[A-Za-z_]\w*)$/i

function plainTitle(input: string | null | undefined): string | undefined {
  const text = input?.replace(controlMarkup, '').replace(startsWithSlots, '').replace(slots(), '').trim()
  return text && /\p{L}/u.test(text) && !technicalId.test(text) && !/[{}\[\]<>]/.test(text) &&
    !/(?:^|\s)\w+\s*=\s*\S/.test(text) ? text : undefined
}

function localizedText(value: LocalText): string | undefined {
  if (value.status && value.status !== 'resolved') return undefined
  const source = value.display ?? value.rawValue
  if (!source) return undefined
  const text = source.replace(controlMarkup, '').replace(slots(), '〔游戏内称谓待解析〕')
  if (technicalId.test(text.trim()) || /(?:^|\n)\s*[A-Za-z_]\w*\s*=\s*[{\w]/.test(text)) return undefined
  return text.trim() ? text : undefined
}

const normalized = (value: string): string => value.toLowerCase().replace(/[\s_.-]+/g, '')
export function panelTitle(group: SemanticGroup): string | undefined {
  if (group.panelTitle !== undefined) return group.panelTitle?.trim() || (group.parentGroupId ? undefined : '游戏未提供面板标题')
  return group.displayName?.trim() || undefined
}

export function bindingTitle(binding: SemanticBinding): string | undefined {
  return binding.displayName?.trim() || undefined
}

export function panelText(binding: SemanticBinding): string {
  let text = binding.filled?.text || bindingTitle(binding) || '未取得面板文字'
  for (const { raw, reason } of binding.filled?.unresolved ?? []) {
    if (raw) text = text.replace(raw, reason === 'author_observation_pending' ? '〔判断中〕' : '〔未取得读数〕')
  }
  return text
}
export function labelField(id: string, names: Names, _fallback: string): { name: string; group: string; known: boolean; unit?: string } {
  const meta = names.fields.get(id) ?? names.fields.get(fieldKind(id))
  const candidate = plainTitle(meta?.displayName)
  const mapped = candidate && !slots().test(meta?.displayName ?? '') && normalized(candidate) !== normalized(meta!.originalKey) &&
    !['unknown_encoding', 'nested_container'].includes(meta!.status ?? '')
  const name = fields[id] ?? (mapped ? candidate : undefined)
  const predefined = id.startsWith('state.') || id.startsWith('province.') ? '领土与控制' : '战局信息'
  return { name: name ?? '字段名称待解析', group: fields[id] ? predefined : name ? '已识别读数' : unknownGroup,
    known: !!name, unit: meta?.unit ?? undefined }
}

export function labelSubject(id: string, names: Names): string {
  const row = names.subjects.get(id)
  const shown = plainTitle(row?.name)
  if (shown && row?.name !== row?.gameId && row?.name !== id) return shown
  const [kind, key] = id.split(':', 2)
  if (key && /^(state|province|sr)$/.test(kind) && /^\d+$/.test(key)) return (subjects[kind] ?? '区域') + ' ' + key
  return subjects[id] ?? ((subjects[kind] ?? '对象') + '名称未取得')
}

export function subjectTitle(row: Subject): string {
  return labelSubject(row.subjectId, { fields: new Map(), subjects: new Map([[row.subjectId, row]]) })
}

export function readingTitle(row: Reading, names: Names): string {
  return row.presentation?.name ?? labelField(row.fieldId, names, row.keyRaw).name
}

function displayUnit(unit: string | undefined): string {
  if (!unit) return ''
  const localized: Record<string, string> = { billion: '十亿', million: '百万', percent: '%', days: '天', hours: '小时' }
  return localized[unit] ?? (/^[\p{Script=Han}％%°]+$/u.test(unit) ? unit : '')
}

function visibleScalar(fieldId: string, text: string | null | undefined, kind: string | undefined, names: Names): string | undefined {
  if (text == null) return undefined
  if (/\.(owner|controller)(\.effective)?$/.test(fieldId) || fieldId === 'game.player') {
    return text ? labelSubject('country:' + text, names) : undefined
  }
  if (/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return text
  if (text === 'yes' || text === 'no') return text === 'yes' ? '是' : '否'
  if (kind === 'datetime' || ['game.date', 'game.version', 'save.version'].includes(fieldId)) return text.replace(controlMarkup, '')
  return plainTitle(text)
}

export function readingValue(row: Reading, names: Names): string {
  if (row.presentation?.panelRow) return row.value.text ?? '未取得读数'
  const unit = displayUnit(row.presentation?.unit ?? labelField(row.fieldId, names, row.keyRaw).unit)
  const text = visibleScalar(row.fieldId, row.value.text, row.value.type, names)
  if (text !== undefined) return text + (unit ? ' ' + unit : '')
  if (row.presentation?.rawSave && row.value.text != null) return row.value.text
  return statuses[row.value.status] ?? '未取得可读值'
}

export function readableReading(row: Reading, names: Names): boolean {
  if (row.presentation?.panelRow) return Boolean(row.value.text)
  if (row.presentation?.rawSave) return true
  return (!!row.presentation?.name || labelField(row.fieldId, names, row.keyRaw).known) &&
    (visibleScalar(row.fieldId, row.value.text, row.value.type, names) !== undefined || row.value.status === 'explicit_empty')
}

function changeValue(field: string, value: ValueChange | undefined, names: Names, rawSave?: boolean): string {
  if (!value) return '未写入'
  return visibleScalar(field, value.valueText, value.valueType, names) ?? (rawSave ? value.valueText : null) ?? statuses[value.status ?? ''] ?? '未取得'
}

export function readableChange(row: Broadcast, names: Names): boolean {
  const { fieldId, comparison, old, new: next } = row.payload
  if (row.source === 'game_panel_comparison') return !!old?.valueText && !!next?.valueText
  if (comparison?.rawSave) return Boolean(fieldId && (old || next))
  return !!fieldId && (!!comparison?.name || labelField(fieldId, names, '').known) &&
    [old, next].some((value) => visibleScalar(fieldId, value?.valueText, value?.valueType, names) !== undefined)
}

export function titleOf(row: Broadcast, names: Names): string {
  if (row.category !== 'diff' || row.source === 'save_record') return plainTitle(row.title) ?? kinds[row.kind] ?? '游戏记录'
  const { subjectId, fieldId, old, new: next, comparison } = row.payload
  if (row.source === 'game_panel_comparison') return `${old?.valueText ?? ''} → ${next?.valueText ?? ''}`
  if (!subjectId || !fieldId) return '读数变化'
  const field = labelField(fieldId, names, '')
  const unit = displayUnit(comparison?.unit)
  const suffix = unit ? ' ' + unit : ''
  const delta = comparison?.delta != null && /^[+-]?\d+(?:\.\d+)?$/.test(comparison.delta) ? '（变化量 ' + comparison.delta + suffix + '）' : ''
  return labelSubject(subjectId, names) + ' · ' + (comparison?.name ?? field.name) + '  ' +
    changeValue(fieldId, old, names, comparison?.rawSave) + ' → ' + changeValue(fieldId, next, names, comparison?.rawSave) + suffix + delta
}

export function readingLines(row: Reading, names: Names): string[] {
  const group = row.presentation?.group ? row.presentation.group + ' · ' : ''
  if (row.presentation?.panelRow) return [labelSubject(row.subjectId, names) + ' · ' + group + readingValue(row, names),
    '游戏面板 · ' + (row.observedAt || '存档时间未知')]
  return [labelSubject(row.subjectId, names) + ' · ' + group + readingTitle(row, names) + ' · ' + readingValue(row, names),
    '存档读数' + (row.observedAt ? ' · ' + row.observedAt : '')]
}

export type DetailPart = { label?: string; text: string }
export function recordParts(row: Broadcast, names: Names): DetailPart[] {
  const { log, choice, comparison } = row.payload
  if (row.category === 'diff' && row.source !== 'save_record') return [
    { text: titleOf(row, names) },
    ...(comparison ? [{ label: comparison.group || '面板变化', text: '比较 ' +
      (comparison.fromTime ?? '存档 ' + comparison.fromRevision) + ' → ' + (comparison.toTime ?? '存档 ' + comparison.toRevision) }] : []),
    { label: '来源', text: row.source === 'game_panel_comparison' ? (comparison?.partial ? '只比较两份存档都能读出的部分。' : '按两份存档分别算出的面板文字。') :
      '两份存档之间的变化，具体原因尚未观测到。' },
  ]
  const data = (row.payload.definition ?? row.definition)?.payload
  const parts: DetailPart[] = [{ text: titleOf(row, names) + ' · ' + (kinds[row.kind] ?? '游戏记录') + ' · ' + (row.gameTime ?? '游戏时间未知') }]
  if (log) {
    const name = plainTitle(log.countryName)
    parts.push({ label: '来源', text: '实机日志' + (name ? ' · ' + name : '') })
  }
  if (row.source === 'save_record') parts.push({ label: '来源', text: row.payload.timing?.status === 'computed'
    ? '按存档中的剩余时间推算' : '在两份存档之间观测到' })
  if (row.payload.hidden) parts.push({ label: '游戏定义', text: '隐藏事件' })
  const paragraphs = data?.desc?.map(localizedText).filter((text): text is string => !!text) ?? []
  for (const text of paragraphs) parts.push({ label: '游戏定义正文', text })
  if (!paragraphs.length) parts.push({ text: '暂无可读正文。' })
  for (const [i, option] of (data?.options ?? []).entries()) {
    const labels = option.name?.map(localizedText).filter((text): text is string => !!text) ?? []
    parts.push({ label: '候选选项 ' + (i + 1), text: labels.length ? labels.join('\n') : '选项名称未取得' })
    const fromBridge = option.effectSummary?.map(plainTitle).filter((text): text is string => !!text)
    const notes = [...(option.eventRoutes ?? []),
      ...(fromBridge?.length ? fromBridge : eventDefinitionNotes(option.raw ?? option.effect?.raw, 'option'))]
    if (notes.length) parts.push({ label: '候选项的定义效果', text: notes.join('\n') })
  }
  if (log || choice) {
    const selection = choice?.observed ? data?.options?.find((item) =>
      (choice.optionIndex != null && item.index === choice.optionIndex) ||
      (choice.optionId != null && (item.optionId === choice.optionId || String(item.index) === choice.optionId))) : undefined
    const label = selection?.name?.map(localizedText).filter(Boolean).join(' / ')
    parts.push({ label: '实际选择', text: choice?.observed ? label || '已观测到选择，选项名称未取得。' :
      log ? '实机日志未记录选项。' : '当前来源未记录选项。' })
  }
  if (row.payload.effectObservation?.status === 'not_observed') parts.push({ label: '实际后果', text: '当前来源未记录实际后果。' })
  if (data?.eventRoutes?.length) parts.push({ label: '定义的后续事件', text: data.eventRoutes.join('\n') })
  const causes = data?.triggerSummary?.map(plainTitle).filter((text): text is string => !!text)
  const conditions = causes?.length ? causes : eventDefinitionNotes(data?.trigger?.raw ?? data?.available, 'condition')
  if (conditions.length) parts.push({ label: '定义的触发条件', text: conditions.join('\n') })
  for (const [label, script] of [['触发时的定义效果', data?.immediate?.raw], ['结束后的定义效果', data?.after?.raw],
    ['定义效果', data?.effect?.raw], ['决议完成时的定义效果', data?.completeEffect], ['决议结束时的定义效果', data?.removeEffect]] as const) {
    const notes = eventDefinitionNotes(script, 'effect')
    if (notes.length) parts.push({ label, text: notes.join('\n') })
  }
  return parts
}

export function labelPoint(point: Point): string {
  const origin: Record<Point['origin'], string> = {
    live: '实时记录', lastSave: '最近已完成存档', partial: '部分同步 · 状态来自上次存档', pause: '暂停点', save: '存档更新点',
  }
  return origin[point.origin] + (point.gameTime ? ' · ' + point.gameTime : '')
}
