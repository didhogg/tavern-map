/** Read the option/effect block without evaluating the game script or changing its text. */
type ScriptValue = string | ScriptEntry[]
type ScriptEntry = { key: string; operator: string; value: ScriptValue }

function parseEntries(source: string): ScriptEntry[] | undefined {
  const tokens = (source.match(/"(?:\\.|[^"\\])*"|#[^\r\n]*|[{}]|[<>!?=]=?|[^\s{}<>=!?#"]+/g) ?? [])
    .filter((token) => !token.startsWith('#'))
  let cursor = 0
  const block = (depth: number, nested: boolean): ScriptEntry[] => {
    if (depth > 80) throw Error('script nesting')
    const entries: ScriptEntry[] = []
    while (cursor < tokens.length) {
      const key = tokens[cursor++]
      if (key === '}' && nested) return entries
      const operator = tokens[cursor++]
      if (!operator || !/^[<>!?=]=?$/.test(operator)) throw Error('script assignment')
      const token = tokens[cursor++]
      if (token === undefined || token === '}') throw Error('script value')
      const value = token === '{' ? block(depth + 1, true) : token
      entries.push({ key, operator, value })
    }
    if (nested) throw Error('script block')
    return entries
  }
  try {
    if (tokens[0] === '{') {
      cursor++
      const entries = block(0, true)
      return cursor === tokens.length ? entries : undefined
    }
    return block(0, false)
  } catch { return undefined }
}

// Engine commands shared by all playsets. A fraction in a stability or war-support
// effect is a change in percentage points. Scope/conditional blocks are not evaluated.
const scalarEffects: Record<string, { label: string; points?: boolean }> = {
  add_political_power: { label: '政治点数' },
  add_stability: { label: '稳定度', points: true },
  add_war_support: { label: '战争支持度', points: true },
  add_manpower: { label: '人力' },
  add_command_power: { label: '指挥点数' },
  add_army_experience: { label: '陆军经验' },
  add_navy_experience: { label: '海军经验' },
  add_air_experience: { label: '空军经验' },
}
const optionMetadata = new Set(['name', 'ai_chance', 'trigger', 'highlight', 'original_recipient_only', 'default'])
const bookkeeping = new Set(['log'])

function signedAmount(value: string, points = false): string {
  if (!points) return value.startsWith('-') ? value : '+' + value
  const negative = value.startsWith('-')
  const [whole, fraction = ''] = value.replace(/^-/, '').split('.')
  const widened = (whole + fraction.padEnd(2, '0').slice(0, 2)).replace(/^0+(?=\d)/, '')
  const rest = fraction.slice(2).replace(/0+$/, '')
  return (negative ? '−' : '+') + (widened || '0') + (rest ? '.' + rest : '') + ' 个百分点'
}

const booleanConditions: Record<string, [string, string]> = {
  is_ai: ['由游戏 AI 操控', '由玩家操控'],
  has_war: ['处于战争中', '处于和平状态'],
  is_in_faction: ['已加入阵营', '尚未加入阵营'],
  has_capitulated: ['已投降', '尚未投降'],
  is_subject: ['是附属国', '不是附属国'],
}

function conditionNotes(rows: ScriptEntry[]): string[] {
  const conditions: string[] = []
  let unknown = false
  for (const entry of rows) {
    const labels = booleanConditions[entry.key]
    if (entry.operator === '=' && labels && (entry.value === 'yes' || entry.value === 'no')) {
      conditions.push(labels[entry.value === 'yes' ? 0 : 1])
    } else if (entry.operator === '=' && typeof entry.value === 'string' && entry.key === 'has_completed_focus') {
      conditions.push('须完成指定国策，国策名称未取得。')
    } else unknown = true
  }
  if (unknown) conditions.push('另有定义条件暂无法解释。')
  return conditions
}

export function eventDefinitionNotes(raw: string | null | undefined, type: 'option' | 'effect' | 'condition'): string[] {
  if (!raw?.trim()) return []
  const entries = parseEntries(raw)
  if (!entries) return [type === 'condition' ? '部分定义条件暂无法解释。' : '部分定义效果暂无法解释。']
  const outer = entries.length === 1 && Array.isArray(entries[0].value) ? entries[0] : undefined
  const rows = outer && ['option', 'effect', 'immediate', 'after', 'trigger', 'available', 'allowed', 'complete_effect', 'remove_effect'].includes(outer.key)
    ? outer.value as ScriptEntry[] : entries
  if (type === 'condition') return conditionNotes(rows)
  const notes: string[] = []
  let unhandled = false
  const conditions: string[] = []
  for (const entry of rows) {
    if (type === 'option' && optionMetadata.has(entry.key)) {
      if (entry.key === 'trigger') {
        conditions.push(...(Array.isArray(entry.value) ? conditionNotes(entry.value) : ['条件暂无法解释。']))
      }
      continue
    }
    if (bookkeeping.has(entry.key)) continue
    const rule = scalarEffects[entry.key]
    if (rule && entry.operator === '=' && typeof entry.value === 'string' && /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(entry.value)) {
      notes.push(rule.label + ' ' + signedAmount(entry.value, rule.points))
    } else {
      unhandled = true
    }
  }
  if (conditions.length) notes.unshift(...conditions.map((condition) => '候选项条件 · ' + condition))
  if (unhandled) notes.push('另有定义效果暂无法解释。')
  return notes
}
