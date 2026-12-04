import { readFile, writeFile } from 'node:fs/promises'
import { register } from 'node:module'
import { parseArgs } from 'node:util'

// 直接载入插件源码，和仓库现有 HOI4 测试使用同一个模块解析办法。
register('data:text/javascript,' + encodeURIComponent(String.raw`
  export async function resolve(s, c, next) {
    try { return await next(s, c) }
    catch (e) { if (s.startsWith('.') && !/\.[a-z]+$/.test(s)) return next(s + '.ts', c); throw e }
  }
`))

const { Hoi4Panel } = await import('../src/hoi4-panel.ts')
const { Hoi4V2, pointAt } = await import('../src/hoi4-v2.ts')
const { authorReadingEntries, panelTitle, readingTitle, readingValue, recordParts, subjectTitle } = await import('../src/hoi4-v2-display.ts')

const { values: args } = parseArgs({ options: {
  url: { type: 'string' }, 'token-file': { type: 'string' }, subject: { type: 'string' },
  out: { type: 'string' }, interval: { type: 'string', default: 'pull' },
  windows: { type: 'string', default: '3' }, step: { type: 'string', default: '1' },
  events: { type: 'string', default: '100' }, changes: { type: 'string', default: '100' },
  raw: { type: 'boolean' }, objects: { type: 'boolean' }, 'author-effects': { type: 'boolean' },
  mode: { type: 'string', default: 'all' }, 'strict-display': { type: 'boolean' },
} })
const positive = key => {
  const value = Number(args[key])
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`--${key} 须为正整数`)
  return value
}
if (!args.url || !args.out || !(args['token-file'] || process.env.HOI4_BRIDGE_TOKEN)) {
  throw new Error('请提供 --url、--out 和 --token-file（也可从 HOI4_BRIDGE_TOKEN 读令牌）')
}
if (!['pull', 'hour', 'day', 'month'].includes(args.interval)) throw new Error('无效的时间间隔')
if (!['all', 'data', 'broadcast', 'events'].includes(args.mode)) throw new Error('无效的导出模式')

const api = new Hoi4V2(args.url, (args['token-file']
  ? await readFile(args['token-file'], 'utf8') : process.env.HOI4_BRIDGE_TOKEN).trim())
const signal = AbortSignal.timeout(5 * 60_000)
const status = await api.status(signal)
const point = pointAt(status)
const names = { fields: new Map(), subjects: new Map() }
const context = { chatMetadata: {}, extensionSettings: {} }

// 此处只装配浏览器平时提供的状态。所有请求、目录、分页、提示归属及显示仍由插件完成。
const panel = Object.assign(Object.create(Hoi4Panel.prototype), {
  api, status, point, names, host: { context: () => context },
  tab: 'data', category: 'log', scope: 'world', groups: [], groupPath: [], groupFilter: '', groupSearch: '',
  list: { entries: [] }, viewRequest: new AbortController(), partitions: [],
  expanded: new Set(), blocks: new Map(), records: new Map(), visibleRules: new Map(),
  windowAnchors: new Map(), windows: [], pullWindows: [],
  detailRequest: new AbortController(), render() {},
  prefs: { windowInterval: args.interval, windowStep: positive('step'), windowCount: positive('windows'), retention: {},
    auto: { scope: 'player', data: false, log: false, diff: false, raw: false }, watches: {} },
})

const e = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch])
const unescape = value => value.replace(/&(lt|gt|amp|quot|#39);/g, (_, name) => ({
  lt: '<', gt: '>', amp: '&', quot: '"', '#39': "'",
})[name])
function textFromHtml(html) {
  return unescape(html.replace(/<\/(?:p|h[1-6]|li|summary|div|section|ul|nav)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replace(/[^\S\r\n]+/g, ' ').replace(/^ +| +$/gm, '')
    .replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim())
}

let subjectId = args.subject
if (!subjectId) {
  const result = await api.page('/v2/readings', {
    streamId: point.streamId, snapshotRevision: point.revision, fieldId: 'game.player', limit: 1,
  }, signal)
  const player = result.items[0]?.value.text
  if (!player) throw new Error('这一版没有读到玩家国家，请用 --subject 指定对象')
  subjectId = 'country:' + player
}
const kind = subjectId.split(':')[0]
const partition = kind === 'sr' ? 'strategic_region' : kind
const target = subjectId === 'global' ? { subjectId, kind: 'global', name: '全局数据', gameId: 'global' }
  : await (async () => {
      for await (const page of panel.directoryPages({ partition }, point, signal)) {
        const found = page.objects.find(row => row.subjectId === subjectId)
        if (found) return found
      }
    })()
if (!target) throw new Error(`这一版的对象列表里没有 ${subjectId}`)
panel.partition = partition
let shownTarget = target
if (partition === 'country' && (!target.name || target.name === target.gameId)) {
  const playerInfo = await api.page('/v2/readings', { streamId: point.streamId, snapshotRevision: point.revision,
    fieldId: 'game.player', limit: 1 }, signal)
  if (playerInfo.items[0]?.value.text === target.gameId) {
    panel.player = target.gameId
    panel.object = target
    await panel.loadSemantic()
    shownTarget = names.subjects.get(subjectId) ?? target
  }
}
panel.object = shownTarget
names.subjects.set(subjectId, shownTarget)

const stats = { subjectId, time: point.gameTime, revision: point.revision,
  author: status.coverage.semanticGroups?.authorJudgement?.status, sections: [] }
const errors = []
const displayIssues = []
const coverageGaps = []
const output = []
// 页面上不该出现的东西：占位说明、游戏内部代号、没替换的变量和格式符号。
const displayMarkers = /〔|〕|待解析|未取得|无法读取|无法显示|无法解释|待核实|未提供|游戏条目|UNKNOWN_TOKEN|#0x[\da-f]|�|[§£]|\[\s*[?!@$]?[A-Za-z_][^\]]*\]|(?:^|[^\p{L}\p{N}])[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+/u
function auditVisibleRows(group, comparison) {
  if (group.readings?.saveSection) return
  const where = { group: group.groupId, ...comparison }
  if (group.panelTitle === null || !panelTitle(group)) displayIssues.push({ ...where, problem: '面板没有正式标题' })
  for (const { row } of panel.records.values()) {
    if (!row.value) continue
    const name = readingTitle(row, names)
    const value = readingValue(row, names)
    const record = { ...where, field: row.fieldId, record: row.recordId, text: value }
    if (displayMarkers.test(value)) displayIssues.push({ ...record, problem: '读数或提示含未解析文字' })
    if (!row.presentation?.panelRow && name === row.keyRaw && /^[a-z][a-z0-9_.]*$/i.test(name)) {
      displayIssues.push({ ...record, problem: '字段直接显示内部键', name })
    }
    if (row.fieldId.startsWith('engine:') && (name === '游戏条目' || /名称未取得|未提供名称/.test(value))) {
      displayIssues.push({ ...record, problem: '作者报告有条目缺少可读名称', name })
    }
    for (const entry of authorReadingEntries(row) ?? []) for (const note of entry.notes) {
      if (displayMarkers.test(note)) displayIssues.push({ ...record, problem: '作者报告说明含未解析文字', text: note })
    }
    const payload = row.value.json ?? row.value.text
    const hasContent = payload != null && (typeof payload !== 'object' || Object.keys(payload).length > 0)
    if (hasContent && value === '已取得') displayIssues.push({ ...record, problem: '已有内容被状态字替代', name })
  }
}
async function section(title, load) {
  signal.throwIfAborted()
  try {
    const html = await load()
    output.push(`<section><h2>${e(title)}</h2>${html}</section>`)
  } catch (error) {
    signal.throwIfAborted()
    errors.push({ section: title, error: error.message })
    output.push(`<section><h2>${e(title)}</h2><p>读取失败：${e(error.message)}</p></section>`)
  }
}

async function panelBodies(groups, comparison) {
  const parts = []
  for (const group of groups) {
    const title = panelTitle(group) ?? '游戏面板'
    const id = group.groupId
    signal.throwIfAborted()
    try {
      panel.groupPath = [group]
      panel.expanded.clear()
      panel.blocks.clear()
      panel.records.clear()
      panel.visibleRules.clear()
      const queue = [group]
      const loaded = new Set()
      for (const entry of queue) {
        if (loaded.has(entry.groupId)) throw new Error('面板组关系重复或循环')
        loaded.add(entry.groupId)
        panel.expanded.add(entry.groupId)
        panel.expanded.add('extended:' + entry.groupId)
        panel.prefs.retention[panel.retentionKey(entry.groupId)] = positive('changes')
        await panel.loadBlock(entry, signal)
        const block = panel.blocks.get(entry.groupId)
        if (!block) throw new Error('插件未取得面板内容')
        if (args.raw && entry.readings?.saveSection && panel.tab === 'data') {
          block.main = await panel.readList(panel.semanticRule(target, entry, { direct: true }), signal)
        }
        queue.push(...block.children)
      }
      const blocks = [...panel.blocks.values()]
      let html = panel.panelBlock(group, target, true)
      if (comparison) {
        const details = []
        for (const [id, { row }] of panel.records) {
          if (row.value || row.category !== 'diff') continue
          panel.detail = { id, item: row }
          details.push(`<details><summary>展开变化详情</summary>${panel.detailHtml()}</details>`)
        }
        panel.detail = undefined
        html += details.join('\n')
      }
      auditVisibleRows(group, comparison)
      stats.sections.push({ ...comparison, group: id, title, children: loaded.size - 1,
        rows: blocks.reduce((n, b) => n + b.main.entries.length + b.extended.entries.length, 0),
        unnamed: group.panelTitle === null,
        hiddenObjects: [...panel.records.values()].filter(({ row }) => row.value?.type === 'object' &&
          row.value?.json != null && Object.keys(row.value.json).length > 0 && readingValue(row, names) === '已取得').length,
        empty: blocks.every(b => !b.main.entries.length && !b.extended.entries.length),
        unresolvedRows: [...panel.records.values()].filter(({ row }) => row.presentation?.panelRow &&
          /〔判断中〕|〔未取得读数〕|未取得面板文字/.test(row.value?.text ?? '')).length,
      })
      parts.push(`<section data-group="${e(id)}"><h3>${e(title)}</h3>${html}</section>`)
    } catch (error) {
      signal.throwIfAborted()
      errors.push({ section: title, group: id, error: error.message })
      parts.push(`<section><h3>${e(title)}</h3><p>读取失败：${e(error.message)}</p></section>`)
    }
  }
  return parts.join('\n')
}

async function listObjects() {
  await section('对象列表 · 全局', async () => '<ul><li>全局数据 (global)</li></ul>')
  const partitions = await api.page('/v2/semantics', { ...panel.semanticQuery(), kind: 'partition', limit: 100 }, signal)
  for (const id of new Set(['country', ...partitions.items.filter(p => p.status === 'available').map(p => p.partitionId)])) {
    await section(`对象列表 ${id}`, async () => {
      const objects = new Map()
      for await (const page of panel.directoryPages({ partition: id }, point, signal)) {
        for (const row of page.objects) objects.set(row.subjectId, row)
      }
      return `<ul>${[...objects.values()].map(row => `<li>${e(subjectTitle(row))} (${e(row.subjectId)})</li>`).join('')}</ul>`
    })
  }
}

async function captureData() {
  if (stats.author === 'pending') coverageGaps.push('读取面板目录时，作者工具仍有待判断的窗口和分类')
  const groups = await panel.readGroups(target, signal)
  panel.groups = groups
  await section('当前数据 · 面板列表', async () => panel.panelDirectory(target))
  await section('当前数据 · 面板详情', async () => panelBodies(groups.filter(g => args.raw || !g.readings?.saveSection)))
  if (!stats.sections.some(s => s.rows > 0)) coverageGaps.push('这个对象没有可供核对的面板行')
}

async function captureBroadcast(eventsOnly = false) {
  panel.tab = 'broadcast'
  panel.category = 'log'
  panel.groupPath = []
  await section('广播 · 事件与决议', async () => {
    const rule = panel.semanticRule(target)
    const list = await panel.readList(rule, signal, positive('events'))
    panel.list = list
    stats.events = list.entries.length
    if (!list.entries.length) coverageGaps.push('这个对象在所选存档范围内没有可供核对的事件与决议')
    const parts = []
    for (const item of list.entries) {
      panel.records.clear()
      const head = panel.itemHtml(item)
      try {
        // 每条首先取酒馆点开时的完整记录。作者效果分析是可选的第二次请求。
        const loaded = await api.record(item.recordId, point.streamId, signal, args['author-effects'])
        panel.detail = { id: item.recordId, item, loaded }
        parts.push(head + panel.detailHtml())
        for (const part of recordParts(loaded, names)) {
          if (displayMarkers.test(part.text)) displayIssues.push({ record: item.recordId, title: item.title,
            problem: '广播显示缺少文字或效果', label: part.label, text: part.text })
        }
      } catch (error) {
        signal.throwIfAborted()
        errors.push({ section: '事件与决议', record: item.recordId, error: error.message })
        parts.push(head + `<p>详情读取失败：${e(error.message)}</p>`)
      } finally { panel.detail = undefined }
    }
    return parts.length ? `<ul>${parts.map(part => `<li>${part}</li>`).join('')}</ul>` : '<p>当前对象暂无事件记录。</p>'
  })
  if (eventsOnly) return
  panel.category = 'diff'
  await panel.selectWindows(signal)
  const windows = args.interval === 'pull' ? panel.pullWindows : panel.windows
  stats.windows = windows.length
  let compared = 0
  if (!windows.length) output.push('<section><h2>广播 · 面板变化</h2><p>当前还没有两个可比的采样端点。</p></section>')
  for (const window of windows) {
    panel.groupPath = []
    panel.selectedWindow = args.interval === 'pull' ? undefined : window
    panel.selectedPullRevision = args.interval === 'pull' ? window.toRevision : undefined
    const comparison = panel.comparison()
    const start = window.startGameTime ?? window.fromTime ?? `存档 ${window.fromRevision}`
    const end = window.endGameTime ?? window.toTime ?? `存档 ${window.toRevision}`
    await section(`广播 · 面板变化 · ${start} → ${end}`, async () => {
      if (!comparison) return '<p>当前还没有两个可比的采样端点。</p>'
      compared += 1
      const groups = await panel.readGroups(target, signal)
      panel.groups = groups
      return panelBodies(groups.filter(g => args.raw || !g.readings?.saveSection), {
        from: comparison.fromRevision, to: comparison.toRevision,
      })
    })
  }
  if (!compared) coverageGaps.push('此范围没有可供核对的面板变化端点')
}

try {
  if (args.objects) await listObjects()
  if (args.mode === 'all' || args.mode === 'data') await captureData()
  if (args.mode !== 'data') await captureBroadcast(args.mode === 'events')
} catch (error) {
  const message = signal.aborted ? '导出达到五分钟上限，以下仅有已经完成的部分。' : error.message
  errors.push({ section: '导出中断', error: message })
  output.unshift(`<p role="alert">${e(message)}</p>`)
}

const title = `${subjectTitle(shownTarget)} · ${point.gameTime ?? '游戏时间未知'} · 版本 ${point.revision ?? '未知'}`
const html = `<h1>${e(title)}</h1>\n${output.join('\n')}`
// 最后按页面实际文字再查一遍，覆盖面板列表、行、展开的说明和变化详情。
for (const line of textFromHtml(html).split('\n')) {
  if (displayMarkers.test(line)) displayIssues.push({ problem: '页面文字含读不懂的内容', text: line.slice(0, 200) })
}
await writeFile(args.out + '.html', `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${e(title)}</title><body>${html}</body></html>`, { flag: 'wx' })
await writeFile(args.out + '.txt', textFromHtml(html) + '\n', { flag: 'wx' })
await writeFile(args.out + '.json', JSON.stringify({ ...stats, errors, displayIssues, coverageGaps }, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ subject: title, sections: stats.sections.length, events: stats.events, windows: stats.windows,
  errors: errors.length, displayIssues: displayIssues.length, coverageGaps: coverageGaps.length }))
if (errors.length || (args['strict-display'] && (displayIssues.length || coverageGaps.length))) process.exitCode = 1
