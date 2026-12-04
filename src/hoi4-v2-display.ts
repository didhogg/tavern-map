import { fieldKind, type AuthorLabels, type Broadcast, type Field, type LocalText, type Point, type Reading, type SemanticBinding, type SemanticGroup, type Subject, type ValueChange } from './hoi4-v2'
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
// 这里翻译作者报告的固定栏目。游戏和模组的名称、说明仍来自作者的本地化结果。
const reportFields: Record<string, string> = {
  name: '名称', note: '说明', ruling_party: '执政党', ruling_party_name: '执政党名称', capital: '首都',
  'save.capital': '首都州编号', capital_name: '首都名称', focus_tree: '国策树', tree: '国策树',
  major: '主要国家', political_power: '政治点数', command_power: '指挥点数',
  stability_base: '基础稳定度', war_support_base: '基础战争支持度',
  laws: '法律', advisors: '顾问', national_spirits: '民族精神', spirits: '民族精神详情',
  other_ideas: '其他政策', 'save.other_ideas': '存档中的其他政策', popularity: '各党支持率',
  last_election: '上次选举', elections_allowed: '允许选举', election_frequency_months: '选举间隔',
  economy: '经济法', trade_laws: '贸易法', mobilization_laws: '征兵法',
  production_lines: '生产线', military_factories_assigned: '已分配军用工厂', dockyards_assigned: '已分配船坞',
  production_short_of: '短缺资源', construction_queue: '建造队列', construction_queued: '建造项目数',
  divisions: '师数', average_strength: '平均兵力', avg_strength: '平均兵力',
  average_organisation: '平均组织度', avg_organisation: '平均组织度', unassigned_divisions: '未编入集团军的师',
  stockpile: '装备库存', army_groups: '集团军群', army_list: '集团军列表', armies: '集团军',
  leader: '指挥官', orders: '命令', executing_divisions: '执行命令的师',
  fuel: '燃油存量', max_fuel: '燃油容量', convoys_total: '运输船数量', ships: '舰艇数量',
  wars: '战争', relations: '外交关系', at_war: '交战中', faction: '所属阵营', factions: '阵营',
  members: '成员', ideology: '意识形态', template: '模板', ours: '我方阵营', with: '相关国家', since: '开始时间',
  direction: '方向', type: '类型', current: '当前国策', current_name: '当前国策名称', progress_days: '已进行天数',
  paused: '已暂停', completed: '已完成国策', recently_completed: '最近完成',
  slots: '科研槽', slots_total: '科研槽总数', research_slots: '科研槽',
  researching: '正在研究', idle_slots: '空闲科研槽', researched: '已研究科技数',
  tech: '科技', research_points: '科研点数', approx_progress: '估计进度', date: '日期',
  lines: '生产线', short_of_resources: '短缺资源', queue: '建造队列', queued: '建造项目数',
  kind: '类型', variant: '装备编号', factories: '已分配工厂', requested: '需要工厂',
  efficiency: '生产效率', priority: '优先级', amount: '数量', unit_cost: '单位成本',
  produced_partial: '在制进度', short_of: '短缺资源', equipment: '装备', building: '建筑',
  state: '状态', state_name: '州名称', province: '省份编号', building_name: '建筑名称', progress: '建造进度',
  active: '进行中', taken: '已执行', in_effect: '生效中', targeted_available: '可针对目标的决议数', days_left: '剩余天数',
  owned: '拥有的州数', list: '州列表', totals: '合计', category: '类别',
  civ: '民用工厂', mil: '军用工厂', dock: '船坞', infra: '基础设施', manpower: '人力', demilitarized: '非军事区',
  slot: '职位', character: '人物',
}
const reportTerms: Record<string, string> = {
  military: '军用', naval: '海军', timed_decision: '限时决议', active: '进行中',
  from_us: '我方发起', to_us: '对方发起', market_access_rights: '市场准入', embargo: '禁运',
  war_relation: '战争', puppet: '附属关系', guarantee: '保障独立', military_access: '军事通行权',
  non_aggression_pact: '互不侵犯条约', lend_lease: '租借', expeditionary_force: '远征军', docking_rights: '港口停靠权',
}
// 作者报告自带的固定英文说明。作者改了措辞时照原文显示。
const reportNoteText: Record<string, string> = {
  'stability and war support here are the saved base values; the screen and telemetry show the effective values with modifiers':
    '这里的稳定度和战争支持度是存档里的基础值；游戏界面显示的是加上各项修正后的实际值。',
  'decisions that can be taken now are shown in the decisions panel (shift+q); the save keeps only timed and targeted ones':
    '现在能执行的决议请看游戏里的决议面板（Shift+Q）；存档只保存限时决议和针对目标的决议。',
}
const reportFormats: Record<string, { multiplier?: number; unit: string }> = {
  days_left: { unit: '天' }, progress_days: { unit: '天' }, election_frequency_months: { unit: '个月' },
  popularity: { unit: '%' }, stability_base: { multiplier: 100, unit: '%' }, war_support_base: { multiplier: 100, unit: '%' },
  approx_progress: { multiplier: 100, unit: '%' },
}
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
  if (value.status && value.status !== 'resolved' && value.status !== 'dynamic_unresolved') return undefined
  const source = value.display ?? value.rawValue
  if (!source) return undefined
  const text = source.replace(controlMarkup, '')
  const known = text.replace(slots(), '').trim()
  if (!known || technicalId.test(known) || /(?:^|\n)\s*[A-Za-z_]\w*\s*=\s*[{\w]/.test(known)) return undefined
  // 游戏运行时才填的称谓算不出来时用省略号代替，不写占位说明。
  const shown = withoutSlots(text)
  return readable(shown) ? shown : undefined
}

function withoutSlots(text: string): string {
  return text.replace(slots(), '…').replace(/…(?:[ \t]*…)+/g, '…')
}

// 页面上只出现读得懂的文字：占位词、游戏内部代号、没替换的变量和格式符号一律不显示。
const placeholderWords = /〔|〕|待解析|未取得|无法解释|无法读取|无法显示|待核实|未提供|游戏条目|UNKNOWN_TOKEN|#0x[\da-f]|�/i
const rawMarkup = /[§£]|\$[A-Za-z_][\w.:]*\$?|\[\s*[?!@$]?[A-Za-z_][^\]]*\]/
const codeName = /(?:^|[^\p{L}\p{N}])(?:[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[a-z][a-z0-9_]*\.\d+(?:\.[a-z]+)?)(?![\p{L}\p{N}])/u
export function readable(text: string | null | undefined): text is string {
  return !!text?.trim() && !placeholderWords.test(text) && !rawMarkup.test(text) && !codeName.test(text)
}

const normalized = (value: string): string => value.toLowerCase().replace(/[\s_.-]+/g, '')
export function panelTitle(group: SemanticGroup): string | undefined {
  const title = group.panelTitle !== undefined ? group.panelTitle?.trim() : group.displayName?.trim()
  return readable(title) ? title : undefined
}

export function bindingTitle(binding: SemanticBinding): string | undefined {
  return binding.displayName?.trim() || undefined
}

export function panelText(binding: SemanticBinding): string {
  let text = binding.filled?.text || bindingTitle(binding) || ''
  for (const { raw } of binding.filled?.unresolved ?? []) {
    if (raw) text = text.replace(raw, '…')
  }
  text = withoutSlots(text).replace(/[ \t]{2,}/g, ' ').trim()
  return readable(text) && text !== '…' ? text : ''
}
export function labelField(id: string, names: Names, _fallback: string): { name: string; group: string; known: boolean; unit?: string } {
  const meta = names.fields.get(id) ?? names.fields.get(fieldKind(id))
  const candidate = plainTitle(meta?.displayName)
  const mapped = candidate && !slots().test(meta?.displayName ?? '') && normalized(candidate) !== normalized(meta!.originalKey) &&
    !['unknown_encoding', 'nested_container'].includes(meta!.status ?? '')
  const name = fields[id] ?? (mapped ? candidate : undefined)
  const predefined = id.startsWith('state.') || id.startsWith('province.') ? '领土与控制' : '战局信息'
  return { name: name ?? '', group: fields[id] ? predefined : name ? '已识别读数' : unknownGroup,
    known: !!name, unit: meta?.unit ?? undefined }
}

export function labelSubject(id: string, names: Names): string {
  const row = names.subjects.get(id)
  const shown = plainTitle(row?.name)
  if (shown && row?.name !== row?.gameId && row?.name !== id) return shown
  const [kind, key] = id.split(':', 2)
  if (key && /^(state|province|sr)$/.test(kind) && /^\d+$/.test(key)) return (subjects[kind] ?? '区域') + ' ' + key
  return subjects[id] ?? subjects[kind] ?? '对象'
}

function countryName(tag: string, names?: Names): string | undefined {
  const row = names?.subjects.get('country:' + tag)
  const shown = plainTitle(row?.name)
  return shown && row?.name !== row?.gameId && row?.name !== tag && readable(shown) ? shown : undefined
}

export function subjectTitle(row: Subject): string {
  return labelSubject(row.subjectId, { fields: new Map(), subjects: new Map([[row.subjectId, row]]) })
}

export function readingTitle(row: Reading, names: Names): string {
  const title = row.presentation?.name ?? (row.fieldId.startsWith('engine:') ? reportLabel(row.keyRaw, row.value.labels)
    : labelField(row.fieldId, names, row.keyRaw).name)
  return readable(title) ? title : ''
}

function authorText(key: string, labels?: AuthorLabels): string | undefined {
  if (!labels || !Object.hasOwn(labels, key)) return undefined
  const text = labels[key]
  return text !== key ? localizedText({ display: text }) : undefined
}

function reportLabel(key: string, labels?: AuthorLabels): string | undefined {
  return Object.hasOwn(reportFields, key) ? reportFields[key] : authorText(key, labels)
}

function reportKey(fieldId: string): string {
  return fieldId.slice(fieldId.indexOf('.') + 1)
}

// 有文字或数字才算有内容。只有空列表、null 和 false 的条目（如作者报告里的空阵营位）不显示。
function hasContent(value: unknown): boolean {
  if (typeof value === 'string') return !!value.trim()
  if (typeof value === 'number') return true
  if (Array.isArray(value)) return value.some(hasContent)
  return !!value && typeof value === 'object' && Object.values(value).some(hasContent)
}

const formatNumber = (value: number): string => value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })

function reportText(value: string, key: string, labels?: AuthorLabels, names?: Names): string | undefined {
  const text = value.trim()
  if (!text) return undefined
  const translated = authorText(text, labels)
  if (translated) return translated
  if (key === 'note' && Object.hasOwn(reportNoteText, text)) return reportNoteText[text]
  if (/^\d{1,4}(?:[.\-]\d{1,2}){2,3}$/.test(text) || /^[+-]?\d+(?:\.\d+)?$/.test(text)) return text
  if (['kind', 'type', 'state', 'direction'].includes(key) && Object.hasOwn(reportTerms, text)) return reportTerms[text]
  if (/^[A-Z][A-Z0-9]{2}$/.test(text)) return countryName(text, names)
  // 只有游戏编号、游戏里查不到名称的条目不显示。
  if (/^[A-Za-z_][\w.\-]*$/.test(text) && (/[_.\d]/.test(text) || /^[a-z]/.test(text))) return undefined
  const shown = withoutSlots(text.replace(controlMarkup, '')).trim()
  return readable(shown) && shown !== '…' ? shown : undefined
}

function reportValue(value: unknown, key: string, labels?: AuthorLabels, names?: Names): string | undefined {
  if (value == null) return undefined
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'number') {
    const format = Object.hasOwn(reportFormats, key) ? reportFormats[key] : undefined
    if (!format) return formatNumber(value)
    return formatNumber(format.multiplier ? value * format.multiplier : value) + (format.unit === '%' ? '' : ' ') + format.unit
  }
  if (typeof value === 'string') return reportText(value, key, labels, names)
  if (Array.isArray(value)) {
    const items = value.filter(hasContent)
    if (!items.length) return '无'
    const shown = items.map((item) => reportValue(item, key, labels, names)).filter((text): text is string => !!text)
    if (shown.length === 1 && !shown[0].includes('\n')) return shown[0]
    return shown.length ? shown.map((text) => '• ' + text.replaceAll('\n', '\n  ')).join('\n') : undefined
  }
  if (typeof value !== 'object') return undefined
  const entries = Object.entries(value)
  if (!entries.length) return '无'
  const named = entries.find(([field, item]) => field === 'name' && typeof item === 'string' && item.trim())
  const title = named ? reportValue(named[1], 'name', labels, names) : undefined
  // 有名称栏但名称读不出来的条目整条不显示，免得只剩一串没有主语的数字。
  if (named && !title) return undefined
  const lines = entries.flatMap(([field, item]) => {
    if (field === 'name' && named) return []
    if (named && ['id', 'variant', 'tech', 'equipment', 'character'].includes(field)) return []
    const peer = entries.find(([other]) => other === field + '_name')?.[1]
    if (typeof peer === 'string' && peer.trim() && typeof item === 'string') return []
    const label = reportLabel(field, labels)
    const text = reportValue(item, key === 'popularity' ? key : field, labels, names)
    if (!label || text === undefined) return []
    return [label + (text.includes('\n') ? '\n  ' + text.replaceAll('\n', '\n  ') : '  ' + text)]
  })
  const shown = title ? [title, ...lines] : lines
  return shown.length ? shown.join('\n') : undefined
}

function reportNotes(value: unknown, labels?: AuthorLabels): string[] {
  if (!labels) return []
  const notes = new Set<string>()
  const visit = (item: unknown) => {
    if (Array.isArray(item)) {
      item.forEach(visit)
    } else if (item && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) {
        visit(key)
        visit(child)
      }
    } else if (typeof item === 'string') {
      const note = authorText(item + '_desc', labels)
      if (note) {
        const title = authorText(item, labels)
        notes.add(title ? title + '\n' + note : note)
      }
    }
  }
  visit(value)
  return [...notes]
}

export function authorReadingEntries(row: Reading, names?: Names): { text: string; notes: string[] }[] | undefined {
  if (!row.fieldId.startsWith('engine:')) return
  const { json, labels } = row.value
  const items = Array.isArray(json) ? json.filter(hasContent) : [json]
  if (Array.isArray(json) && !items.length) return [{ text: '无', notes: [] }]
  return items.flatMap((value) => {
    const text = reportValue(value, row.keyRaw, labels, names)
    return text ? [{ text, notes: reportNotes(value, labels) }] : []
  })
}

// 作者报告里同一读数常有两份（如 capital 与 capital_name、avg_strength 与 average_strength），面板里只留一份。
export function authorRowKey(row: Reading, names: Names): string | undefined {
  if (!row.fieldId.startsWith('engine:')) return
  const base = row.keyRaw.replace(/^save\./, '').replace(/_name$/, '')
  return (reportLabel(base, row.value.labels) ?? readingTitle(row, names)) + '\u0000' + readingValue(row, names)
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
  const shown = plainTitle(text)
  return readable(shown) ? shown : undefined
}

export function readingValue(row: Reading, names: Names): string {
  if (row.presentation?.panelRow) return readable(row.value.text) ? row.value.text : ''
  if (row.fieldId.startsWith('engine:')) return reportValue(row.value.json, row.keyRaw, row.value.labels, names) ?? ''
  const unit = displayUnit(row.presentation?.unit ?? labelField(row.fieldId, names, row.keyRaw).unit)
  const text = visibleScalar(row.fieldId, row.value.text, row.value.type, names)
  if (text !== undefined) return text + (unit ? ' ' + unit : '')
  if (row.presentation?.rawSave && readable(row.value.text)) return row.value.text
  return row.value.status === 'explicit_empty' ? '无' : ''
}

export function readableReading(row: Reading, names: Names): boolean {
  if (row.presentation?.panelRow) return !!readingValue(row, names)
  if (!readingTitle(row, names)) return false
  const entries = authorReadingEntries(row, names)
  return entries ? entries.length > 0 : !!readingValue(row, names)
}

function changeValue(field: string, value: ValueChange | undefined, names: Names, rawSave?: boolean): string | undefined {
  if (!value) return '无'
  if (field.startsWith('engine:')) {
    return reportValue(value.valueJson, reportKey(field), value.labels, names) ?? (value.valueJson == null ? '无' : undefined)
  }
  const shown = visibleScalar(field, value.valueText, value.valueType, names) ?? (rawSave && readable(value.valueText) ? value.valueText : undefined)
  return shown ?? (value.status === 'explicit_empty' || value.status === 'absent' ? '无' : undefined)
}

export function readableChange(row: Broadcast, names: Names): boolean {
  return !!titleOf(row, names)
}

// 把一段多行显示文字切成顶层条目：列表的每一项，或对象的每一栏（含它缩进的下级行）。
function topBlocks(text: string): string[] {
  if (text === '无') return []
  const blocks: string[] = []
  for (const line of text.split('\n')) {
    if (blocks.length && line.startsWith('  ')) blocks[blocks.length - 1] += '\n' + line
    else blocks.push(line.replace(/^• /, ''))
  }
  return blocks
}

const blockHead = (block: string): string => block.split('\n')[0].replace(/^• /, '').split('  ')[0]

function blockChange(before: string, after: string): string {
  const head = blockHead(before)
  const [firstOld, ...restOld] = before.split('\n')
  const [firstNew, ...restNew] = after.split('\n')
  const valueOf = (line: string) => line.replace(/^• /, '').slice(head.length).trim() || '无'
  const parts: string[] = []
  if (firstOld !== firstNew) parts.push(valueOf(firstOld) + ' → ' + valueOf(firstNew))
  if (restOld.length || restNew.length) {
    const dedent = (lines: string[]) => lines.map((line) => line.slice(2)).join('\n') || '无'
    const inner = changeDetails(dedent(restOld), dedent(restNew))
    parts.push(...inner.changed, ...inner.added.map((block) => '新增 ' + block.replace(/\n\s*/g, '，')),
      ...inner.removed.map((block) => '移除 ' + block.replace(/\n\s*/g, '，')))
  }
  return head + '  ' + parts.join('；')
}

// 两份作者报告之间逐条比较：同名条目写成“旧值 → 新值”，其余列为新增或移除。
export function changeDetails(before: string, after: string): { changed: string[]; added: string[]; removed: string[] } {
  const old = topBlocks(before)
  const next = topBlocks(after)
  const oldSet = new Set(old)
  const nextSet = new Set(next)
  const fresh = new Map<string, string[]>()
  for (const block of next.filter((item) => !oldSet.has(item))) {
    const head = blockHead(block)
    fresh.set(head, [...(fresh.get(head) ?? []), block])
  }
  const changed: string[] = []
  const removed: string[] = []
  for (const block of old.filter((item) => !nextSet.has(item))) {
    const pair = fresh.get(blockHead(block))?.shift()
    if (pair === undefined) removed.push(block)
    else changed.push(blockChange(block, pair))
  }
  return { changed, added: [...fresh.values()].flat(), removed }
}

function changeSummary(before: string, after: string): string {
  const { changed, added, removed } = changeDetails(before, after)
  const single = [...changed, ...added.map((block) => '新增 ' + block), ...removed.map((block) => '移除 ' + block)]
  if (single.length === 1 && !single[0].includes('\n')) return single[0]
  return [...(changed.length ? ['变化：' + changed.map(blockHead).join('、')] : []),
    ...(added.length ? ['新增：' + added.map(blockHead).join('、')] : []),
    ...(removed.length ? ['移除：' + removed.map(blockHead).join('、')] : [])].join('；')
}

function signedNumber(delta: string, key: string): string {
  const format = Object.hasOwn(reportFormats, key) ? reportFormats[key] : undefined
  const value = Number(delta) * (format?.multiplier ?? 1)
  return (value > 0 ? '+' : '') + formatNumber(value) + (format ? (format.unit === '%' ? '' : ' ') + format.unit : '')
}

export function titleOf(row: Broadcast, names: Names): string {
  if (row.category !== 'diff' || row.source === 'save_record') {
    const observed = plainTitle(row.title)
    if (observed && !slots().test(row.title) && readable(observed)) return observed
    const titles = (row.payload.definition ?? row.definition)?.payload.title
    const named = titles?.length === 1 ? localizedText(titles[0]) : undefined
    const title = named ?? observed
    return readable(title) ? title : ''
  }
  const { subjectId, fieldId, old, new: next, comparison } = row.payload
  if (row.source === 'game_panel_comparison') {
    const before = old?.valueText
    const after = next?.valueText
    return readable(before) && readable(after) && before !== after ? `${before} → ${after}` : ''
  }
  if (!subjectId || !fieldId) return ''
  const subject = labelSubject(subjectId, names)
  if (fieldId.startsWith('engine:')) {
    const key = reportKey(fieldId)
    const label = reportLabel(key, next?.labels ?? old?.labels)
    const before = changeValue(fieldId, old, names)
    const after = changeValue(fieldId, next, names)
    if (!label || before === undefined || after === undefined || before === after) return ''
    const title = subject + ' · ' + label
    if (before.includes('\n') || after.includes('\n')) {
      const summary = changeSummary(before, after)
      return summary ? title + '  ' + summary : ''
    }
    const delta = comparison?.delta
    const shownDelta = delta != null && /^[+-]?\d+(?:\.\d+)?$/.test(delta) ? '（变化量 ' + signedNumber(delta, key) + '）' : ''
    return title + '  ' + before + ' → ' + after + shownDelta
  }
  const name = comparison?.name ?? labelField(fieldId, names, '').name
  const before = changeValue(fieldId, old, names, comparison?.rawSave)
  const after = changeValue(fieldId, next, names, comparison?.rawSave)
  if (!readable(name) || before === undefined || after === undefined || before === after) return ''
  const unit = displayUnit(comparison?.unit)
  const suffix = unit ? ' ' + unit : ''
  const delta = comparison?.delta != null && /^[+-]?\d+(?:\.\d+)?$/.test(comparison.delta) ? '（变化量 ' + comparison.delta + suffix + '）' : ''
  return subject + ' · ' + name + '  ' + before + ' → ' + after + suffix + delta
}

export function readingLines(row: Reading, names: Names): string[] {
  const group = row.presentation?.group ? row.presentation.group + ' · ' : ''
  const subject = labelSubject(row.subjectId, names)
  if (row.presentation?.panelRow) {
    const text = readingValue(row, names)
    return text ? [subject + ' · ' + group + text, ...(row.observedAt ? ['游戏面板 · ' + row.observedAt] : [])] : []
  }
  const title = readingTitle(row, names)
  const entries = authorReadingEntries(row, names)
  if (entries) return title && entries.length ? [subject + ' · ' + group + title,
    ...entries.flatMap(({ text, notes }) => [text, ...notes]), '作者工具报告' + (row.observedAt ? ' · ' + row.observedAt : '')] : []
  const value = readingValue(row, names)
  return title && value ? [subject + ' · ' + group + title + ' · ' + value, '存档读数' + (row.observedAt ? ' · ' + row.observedAt : '')] : []
}

export type DetailPart = { label?: string; text: string }
const readableLines = (lines: (string | undefined)[] | undefined): string[] => (lines ?? []).filter((text): text is string => readable(text))

export function recordParts(row: Broadcast, names: Names): DetailPart[] {
  const { log, choice, comparison } = row.payload
  const { fieldId, old, new: next } = row.payload
  const title = titleOf(row, names)
  if (!title) return []
  if (row.category === 'diff' && row.source !== 'save_record') {
    const parts: DetailPart[] = [{ text: title }]
    const before = fieldId?.startsWith('engine:') ? changeValue(fieldId, old, names) : undefined
    const after = fieldId?.startsWith('engine:') ? changeValue(fieldId, next, names) : undefined
    if (before !== undefined && after !== undefined && (before.includes('\n') || after.includes('\n'))) {
      const { changed, added, removed } = changeDetails(before, after)
      if (changed.length) parts.push({ label: '变化', text: changed.join('\n') })
      if (added.length) parts.push({ label: '新增', text: added.join('\n') })
      if (removed.length) parts.push({ label: '移除', text: removed.join('\n') })
    } else if (before !== undefined && after !== undefined) {
      parts.push({ label: '变化前', text: before }, { label: '变化后', text: after })
    }
    if (comparison && (comparison.fromTime || comparison.toTime)) parts.push({ label: comparison.group || '比较时间',
      text: '比较 ' + (comparison.fromTime ?? '存档 ' + comparison.fromRevision) + ' → ' + (comparison.toTime ?? '存档 ' + comparison.toRevision) })
    return parts
  }
  const data = (row.payload.definition ?? row.definition)?.payload
  const parts: DetailPart[] = [{ text: [title, kinds[row.kind], row.gameTime].filter(Boolean).join(' · ') }]
  if (log) {
    const name = plainTitle(log.countryName)
    parts.push({ label: '来源', text: '实机日志' + (name && readable(name) ? ' · ' + name : '') })
  }
  if (row.source === 'save_record') parts.push({ label: '来源', text: row.payload.timing?.status === 'computed'
    ? '按存档中的剩余时间推算' : '在两份存档之间观测到' })
  if (row.payload.hidden) parts.push({ label: '游戏定义', text: '隐藏事件' })
  for (const text of readableLines(data?.desc?.map(localizedText))) parts.push({ label: '游戏定义正文', text })
  for (const [i, option] of (data?.options ?? []).entries()) {
    const labels = readableLines(option.name?.map(localizedText))
    const fromBridge = readableLines(option.effectSummary?.map(plainTitle))
    const notes = readableLines([...(option.eventRoutes ?? []),
      ...(fromBridge.length ? fromBridge : eventDefinitionNotes(option.raw ?? option.effect?.raw, 'option'))])
    if (labels.length) parts.push({ label: '候选选项 ' + (i + 1), text: labels.join('\n') })
    if (notes.length) parts.push({ label: labels.length ? '候选项的定义效果' : '候选选项 ' + (i + 1), text: notes.join('\n') })
  }
  if (choice?.observed) {
    const selection = data?.options?.find((item) =>
      (choice.optionIndex != null && item.index === choice.optionIndex) ||
      (choice.optionId != null && (item.optionId === choice.optionId || String(item.index) === choice.optionId)))
    const label = readableLines(selection?.name?.map(localizedText)).join(' / ')
    if (label) parts.push({ label: '实际选择', text: label })
  }
  const routes = readableLines(data?.eventRoutes)
  if (routes.length) parts.push({ label: '定义的后续事件', text: routes.join('\n') })
  const causes = readableLines(data?.triggerSummary?.map(plainTitle))
  const conditions = causes.length ? causes : readableLines(eventDefinitionNotes(data?.trigger?.raw ?? data?.available, 'condition'))
  if (conditions.length) parts.push({ label: '定义的触发条件', text: conditions.join('\n') })
  for (const [label, script] of [['触发时的定义效果', data?.immediate?.raw], ['结束后的定义效果', data?.after?.raw],
    ['定义效果', data?.effect?.raw], ['决议完成时的定义效果', data?.completeEffect], ['决议结束时的定义效果', data?.removeEffect]] as const) {
    const notes = readableLines(eventDefinitionNotes(script, 'effect'))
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
