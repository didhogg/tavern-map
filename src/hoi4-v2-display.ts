import { fieldKind, type Broadcast, type Field, type LocalText, type Point, type Reading, type SemanticBinding, type SemanticGroup, type Subject, type ValueChange } from './hoi4-v2'
import { eventDefinitionNotes } from './hoi4-event-effects'

const fields: Record<string, string> = {
  'state.owner': '所有者', 'state.controller': '明确控制者', 'state.controller.effective': '有效控制者',
  'province.owner': '省份所有者', 'province.controller': '省份明确控制者', 'province.controller.effective': '省份有效控制者',
  'game.date': '游戏时间', 'game.player': '玩家国家', 'game.version': '游戏版本', 'save.version': '存档版本',
}
export const kinds: Record<string, string> = {
  mod_event: '游戏事件', focus_completed: '国策完成', player_focus: '玩家国策', decision_taken: '决议',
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
const controlCue = /拖拽.{0,12}(?:顺序|优先级)|点击(?:此处|切换|开启|关闭)|按住|在.{0,18}(?:上|内)开启[／/]关闭|(?:^|\s)(?:click|drag) to /iu
export function panelTitle(group: SemanticGroup): string | undefined {
  if (group.readings?.saveSection) return plainTitle(group.displayName)
  if (group.presentationRole && group.presentationRole !== 'panel') return undefined
  const text = plainTitle(group.displayName)
  if (!text || text.length > 54 || /\n|[。！？!?；;%]/.test(text) || controlCue.test(text)) return undefined
  if (group.elementName && normalized(text) === normalized(group.elementName) &&
      (!group.presentationRole || group.presentationRole !== 'panel')) return undefined
  if (group.elementType && !/window|container/i.test(group.elementType) && group.presentationRole !== 'panel') return undefined
  return text.replace(/[：:]+$/, '').trim() || undefined
}

export function bindingTitle(binding: SemanticBinding): string | undefined {
  if (binding.bindingStatus !== 'resolved') return undefined
  const text = plainTitle(binding.displayName)
  if (text && text.length <= 90 && !/\n|[。！？!?；]/.test(text) && !controlCue.test(text) &&
      (!binding.elementName || normalized(text) !== normalized(binding.elementName)) &&
      (!binding.expression || normalized(text) !== normalized(binding.expression))) return text.replace(/[：:]+$/, '')
  // Use the author’s tooltip label only at a colon or percentage next to the exact
  // reference. A nearby label for a different expression is not a fallback.
  const expression = binding.expression
  if (!expression) return undefined
  for (const ref of binding.sourceRefs ?? []) {
    if (ref.kind !== 'localisation' || !ref.rawValue) continue
    for (const line of ref.rawValue.replace(/\\n/g, '\n').split('\n')) {
      const raw = line.replace(controlMarkup, '')
      const tokens = [...raw.matchAll(/\$?\[\?([\w.^:@-]+)(?:\|[^\]\n]+)?\]\$?/g)]
      for (const [index, token] of tokens.entries()) {
        if (token[1] !== expression || token.index === undefined) continue
        const previous = tokens[index - 1]
        const following = tokens[index + 1]
        const before = raw.slice(previous ? previous.index! + previous[0].length : 0, token.index).trim()
        const after = raw.slice(token.index + token[0].length, following?.index).trim()
        const named = /[：:]$/.test(before) ? before.replace(/^[%％]\s*|[：:]$/g, '') :
          /^[%％]/.test(after) && binding.unit === 'percent' ? after.replace(/^[%％]\s*|[：:]$/g, '') : ''
        const label = plainTitle(named)
        if (label && label.length <= 60 && !/[。！？!?；]/.test(label) && !controlCue.test(label)) return label
      }
    }
  }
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
  const unit = displayUnit(row.presentation?.unit ?? labelField(row.fieldId, names, row.keyRaw).unit)
  const text = visibleScalar(row.fieldId, row.value.text, row.value.type, names)
  return text !== undefined ? text + (unit ? ' ' + unit : '') : statuses[row.value.status] ?? '未取得可读值'
}

export function readableReading(row: Reading, names: Names): boolean {
  return (!!row.presentation?.name || labelField(row.fieldId, names, row.keyRaw).known) &&
    (visibleScalar(row.fieldId, row.value.text, row.value.type, names) !== undefined || row.value.status === 'explicit_empty')
}

function changeValue(field: string, value: ValueChange | undefined, names: Names): string {
  return visibleScalar(field, value?.valueText, value?.valueType, names) ?? statuses[value?.status ?? ''] ?? '未取得'
}

export function readableChange(row: Broadcast, names: Names): boolean {
  const { fieldId, comparison, old, new: next } = row.payload
  return !!fieldId && (!!comparison?.name || labelField(fieldId, names, '').known) &&
    [old, next].some((value) => visibleScalar(fieldId, value?.valueText, value?.valueType, names) !== undefined)
}

export function titleOf(row: Broadcast, names: Names): string {
  if (row.category !== 'diff') return plainTitle(row.title) ?? kinds[row.kind] ?? '游戏记录'
  const { subjectId, fieldId, old, new: next, comparison } = row.payload
  if (!subjectId || !fieldId) return '读数变化'
  const field = labelField(fieldId, names, '')
  const unit = displayUnit(comparison?.unit)
  const suffix = unit ? ' ' + unit : ''
  const delta = comparison?.delta != null && /^[+-]?\d+(?:\.\d+)?$/.test(comparison.delta) ? '（变化量 ' + comparison.delta + suffix + '）' : ''
  return labelSubject(subjectId, names) + ' · ' + (comparison?.name ?? field.name) + '  ' +
    changeValue(fieldId, old, names) + ' → ' + changeValue(fieldId, next, names) + suffix + delta
}

export function readingLines(row: Reading, names: Names): string[] {
  const group = row.presentation?.group ? row.presentation.group + ' · ' : ''
  return [labelSubject(row.subjectId, names) + ' · ' + group + readingTitle(row, names) + ' · ' + readingValue(row, names),
    '存档读数' + (row.observedAt ? ' · ' + row.observedAt : '')]
}

export type DetailPart = { label?: string; text: string }
export function recordParts(row: Broadcast, names: Names): DetailPart[] {
  const { log, choice, comparison } = row.payload
  if (row.category === 'diff') return [
    { text: titleOf(row, names) },
    ...(comparison ? [{ label: comparison.group || '面板变化', text: '比较 ' +
      (comparison.fromTime ?? '存档 ' + comparison.fromRevision) + ' → ' + (comparison.toTime ?? '存档 ' + comparison.toRevision) }] : []),
    { label: '来源', text: '两份存档之间的变化，具体原因尚未观测到。' },
  ]
  const data = (row.payload.definition ?? row.definition)?.payload
  const parts: DetailPart[] = [{ text: titleOf(row, names) + ' · ' + (kinds[row.kind] ?? '游戏记录') + ' · ' + (row.gameTime ?? '游戏时间未知') }]
  if (log) {
    const name = plainTitle(log.countryName)
    parts.push({ label: '来源', text: '实机日志' + (name ? ' · ' + name : '') })
  }
  const paragraphs = data?.desc?.map(localizedText).filter((text): text is string => !!text) ?? []
  for (const text of paragraphs) parts.push({ label: '游戏定义正文', text })
  if (!paragraphs.length) parts.push({ text: '暂无可读正文。' })
  for (const [i, option] of (data?.options ?? []).entries()) {
    const labels = option.name?.map(localizedText).filter((text): text is string => !!text) ?? []
    parts.push({ label: '候选选项 ' + (i + 1), text: labels.length ? labels.join('\n') : '选项名称未取得' })
    const fromBridge = option.effectSummary?.map(plainTitle).filter((text): text is string => !!text)
    const notes = fromBridge?.length ? fromBridge : eventDefinitionNotes(option.raw ?? option.effect?.raw, 'option')
    if (notes.length) parts.push({ label: '候选项的定义效果', text: notes.join('\n') })
  }
  if (log || choice) {
    const selection = choice?.observed ? data?.options?.find((item) =>
      item.optionId === choice.optionId || (item.index !== undefined && String(item.index) === choice.optionId)) : undefined
    const label = selection?.name?.map(localizedText).filter(Boolean).join(' / ')
    parts.push({ label: '实际选择', text: choice?.observed ? label || '已观测到选择，选项名称未取得。' : '实机日志未记录选项。' })
  }
  const causes = data?.triggerSummary?.map(plainTitle).filter((text): text is string => !!text)
  const conditions = causes?.length ? causes : eventDefinitionNotes(data?.trigger?.raw, 'condition')
  if (conditions.length) parts.push({ label: '定义的触发条件', text: conditions.join('\n') })
  for (const [label, script] of [['触发时的定义效果', data?.immediate], ['结束后的定义效果', data?.after], ['定义效果', data?.effect]] as const) {
    const notes = eventDefinitionNotes(script?.raw, 'effect')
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
