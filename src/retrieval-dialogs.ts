/**
 * Preset dialogs: the manager (list, use, new, copy, edit, delete / reset, import, export)
 * and the editor. Dialogs only collect choices; reading files and checking presets live in
 * retrieval-presets.
 */
import { download } from './layer-backup-ui'
import { esc, openDialog, parseRangeInputs, rangeInputs } from './overlay-dialogs'
import type { OverlayTimeSpan } from './overlay-types'
import {
  APPLIES_TO,
  LOOKUP_BLOCKS,
  PRESET_KINDS,
  VARIABLE_SOURCES,
  blankPreset,
  boundVariables,
  importedPreset,
  newPresetId,
  presetFile,
  presetSentence,
  presetsZip,
  readPresetFiles,
  writeTemplate,
} from './retrieval-presets'
import type { LookupBlock, LookupPreset, LookupVarSource } from './retrieval-types'

export type ManagerApi = {
  presets(): LookupPreset[]
  edited(preset: LookupPreset): boolean
  selected(): string
  edit(preset: LookupPreset): Promise<LookupPreset | null>
  save(preset: LookupPreset): Promise<void>
  remove(preset: LookupPreset): Promise<void>
  select(preset: LookupPreset): void
  toast(text: string): void
}

const kindLabel = (preset: LookupPreset) => PRESET_KINDS.find((kind) => kind.id === preset.kind)?.label ?? preset.kind

export function presetManager(host: HTMLElement, api: ManagerApi): void {
  const dialog = openDialog(host, '检索预设', true)
  let current = api.selected()
  let confirming = false
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = '.json,.zip,application/json,application/zip'
  input.hidden = true
  dialog.root.append(input)

  const render = () => {
    const presets = api.presets()
    if (!presets.some((preset) => preset.id === current)) current = presets[0]?.id ?? ''
    const chosen = presets.find((preset) => preset.id === current)
    const edited = chosen ? api.edited(chosen) : false
    dialog.body.innerHTML = `
      <ul class="tm-lookup-presets" role="listbox" aria-label="检索预设">${presets.map((preset) => `
        <li role="option" aria-selected="${preset.id === current}" data-preset="${esc(preset.id)}" class="${preset.id === current ? 'active' : ''}">
          <strong>${esc(preset.name)}</strong>
          <span class="tm-ov-muted">${preset.builtin ? (api.edited(preset) ? '内置 · 已改过' : '内置') : '我的'} · ${esc(kindLabel(preset))}${preset.id === api.selected() ? ' · 正在用' : ''}</span>
          <span class="tm-lookup-preset-sentence">${esc(presetSentence(preset))}</span>
        </li>`).join('')}</ul>
      ${chosen ? `<div class="tm-ov-row">
        <button type="button" class="tm-primary" data-pm="use">使用</button>
        <button type="button" data-pm="edit">编辑</button>
        <button type="button" data-pm="copy">复制</button>
        ${chosen.builtin
          ? `<button type="button" data-pm="reset"${edited ? '' : ' disabled title="内置预设不能删除；改过才能恢复默认"'}>恢复默认</button>`
          : `<button type="button" data-pm="delete">${confirming ? '确认删除？' : '删除'}</button>`}
        <button type="button" data-pm="export">导出</button>
      </div>` : ''}
      <div class="tm-ov-row">
        <button type="button" data-pm="new">新建</button>
        <button type="button" data-pm="import">导入…</button>
        <button type="button" data-pm="export-all">全部导出</button>
        <span class="tm-ov-muted">导入：一个预设 .json，或“全部导出”的 .zip</span>
      </div>`
  }

  const chosen = () => api.presets().find((preset) => preset.id === current)

  const editAndSave = async (preset: LookupPreset) => {
    const next = await api.edit(preset)
    if (!next) return
    await api.save(next)
    current = next.id
    render()
  }

  dialog.root.addEventListener('click', async (event) => {
    const target = event.target as HTMLElement
    if (target.closest('[data-ov-close]')) { dialog.close(); return }
    const row = target.closest<HTMLElement>('[data-preset]')
    if (row) { current = row.dataset.preset!; confirming = false; render(); return }
    const action = target.closest<HTMLElement>('[data-pm]')?.dataset.pm
    const preset = chosen()
    try {
      if (action === 'use' && preset) { api.select(preset); render() }
      if (action === 'edit' && preset) await editAndSave(preset)
      if (action === 'copy' && preset) {
        const { builtin: _builtin, ...rest } = preset
        await editAndSave({ ...rest, id: newPresetId(), name: `${preset.name} 副本` })
      }
      if (action === 'new') await editAndSave(blankPreset())
      if ((action === 'reset' || action === 'delete') && preset) {
        if (action === 'delete' && !confirming) { confirming = true; render(); return }
        confirming = false
        await api.remove(preset)
        api.toast(action === 'reset' ? `已恢复“${preset.name}”的默认设置` : `已删除“${preset.name}”`)
        render()
      }
      if (action === 'export' && preset) { const file = presetFile(preset); download(file.blob, file.name) }
      if (action === 'export-all') download(await presetsZip(api.presets()), 'tavern-map-lookup-presets.zip')
      if (action === 'import') input.click()
    } catch (error) {
      api.toast(`操作失败：${error instanceof Error ? error.message : String(error)}`)
    }
  })

  input.addEventListener('change', async () => {
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    try {
      const { presets, errors } = await readPresetFiles(file, file.name)
      for (const preset of presets) await api.save(importedPreset(preset, api.presets()))
      api.toast(`导入了 ${presets.length} 个预设${errors.length ? `；${errors.length} 个没导入：${errors[0]}` : ''}`)
      render()
    } catch (error) {
      api.toast(`导入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  })

  render()
}

export type EditorOptions = {
  /** Run the draft against the current click; returns a short result text. */
  tryRun(draft: LookupPreset): Promise<string>
}

/** Edit one preset. Resolves with the saved preset, or null when cancelled. */
export function presetEditor(host: HTMLElement, preset: LookupPreset, options: EditorOptions): Promise<LookupPreset | null> {
  return new Promise((resolve) => {
    const dialog = openDialog(host, `编辑预设：${preset.name}`, true)
    let draft: LookupPreset = structuredClone(preset)
    let message = ''
    let warn = false
    const finish = (value: LookupPreset | null) => { dialog.close(); resolve(value) }

    const spanInputs = (name: string, span: OverlayTimeSpan | null | undefined) => {
      const [from, to] = span ? rangeInputs(span) : ['', '']
      return `<input data-pe-span="${name}" data-pe-end="start" value="${esc(from)}" placeholder="不限"> – <input data-pe-span="${name}" data-pe-end="end" value="${esc(to)}" placeholder="不限">`
    }

    const render = () => {
      const sentence = presetSentence(draft)
      const bound = draft.kind === 'sparql' ? boundVariables(draft.query ?? '') : []
      dialog.body.innerHTML = `
        <label class="tm-ov-wide">名字<input data-pe="name" value="${esc(draft.name)}"></label>
        <div class="tm-ov-grid">
          <label>类型<select data-pe="kind"${draft.builtin ? ' disabled' : ''}>${PRESET_KINDS.map((kind) =>
            `<option value="${kind.id}"${kind.id === draft.kind ? ' selected' : ''}>${esc(kind.label)}</option>`).join('')}</select></label>
          <label>用于<select data-pe="appliesTo">${APPLIES_TO.map((item) =>
            `<option value="${item.id}"${item.id === draft.appliesTo ? ' selected' : ''}>${esc(item.label)}</option>`).join('')}</select></label>
        </div>
        <label class="tm-ov-wide">人话模板<input data-pe="sentence" value="${esc(sentence)}"></label>
        <p class="tm-ov-muted">?item 代表点中的东西；查询语句里用到的其他 ?变量 也可以写进来，显示时换成当前的值。</p>
        ${draft.kind === 'sparql' ? `
          <div class="tm-lookup-vars"><div class="tm-lookup-title">变量（语句里 BIND(… AS ?变量) 那一行的值换成）</div>
            ${bound.length ? bound.map((name) => `<label>${esc(name)} ← <select data-pe-var="${esc(name)}">
              <option value="">保持语句里的示例值</option>
              ${VARIABLE_SOURCES.map((source) => `<option value="${source.id}"${draft.vars?.[name] === source.id ? ' selected' : ''}>${esc(source.label)}</option>`).join('')}
            </select></label>`).join('') : '<p class="tm-ov-muted">语句里还没有 BIND(… AS ?变量) 行。</p>'}
          </div>
          <details class="tm-lookup-advanced"${preset.kind === 'sparql' && !preset.builtin ? ' open' : ''}><summary>高级：查询语句（SPARQL，可以整段复制到 query.wikidata.org 去跑）</summary>
            <textarea data-pe="query" rows="14" spellcheck="false">${esc(draft.query ?? '')}</textarea></details>` : ''}
        ${draft.kind === 'entity' ? `
          <label class="tm-ov-wide">属性（Wikidata 属性编号，逗号或空格分开，按这个顺序显示）
            <textarea data-pe="properties" rows="3" spellcheck="false">${esc((draft.properties ?? []).join(' '))}</textarea></label>` : ''}
        ${draft.kind === 'links' ? `
          <label class="tm-ov-wide">网址（一行一个：名字 | 网址；可用 {name} {id} {lat} {lng}）
            <textarea data-pe="links" rows="5" spellcheck="false">${esc((draft.links ?? []).map((link) => `${link.label} | ${link.url}`).join('\n'))}</textarea></label>` : ''}
        ${draft.kind === 'sparql' ? `
          <div class="tm-ov-row">时间
            <label class="tm-ov-pill"><input type="radio" name="pe-follow" value="timeline"${draft.time.follow === 'timeline' ? ' checked' : ''}> 跟随时间轴</label>
            <label class="tm-ov-pill"><input type="radio" name="pe-follow" value="fixed"${draft.time.follow === 'fixed' ? ' checked' : ''}> 固定时间</label></div>
          <div class="tm-ov-row">${draft.time.follow === 'timeline'
            ? `没有时间轴时用 ${spanInputs('fallback', draft.time.fallback)}`
            : `固定为 ${spanInputs('fixed', draft.time.fixed)}`}
            <span class="tm-ov-muted">年份如 618；空着 = 不限。只有语句里的变量取了“时间段起 / 止”才会用到。</span></div>` : ''}
        ${draft.kind !== 'links' ? `
          <div class="tm-ov-row">展示 ${LOOKUP_BLOCKS.map((block) =>
            `<label class="tm-ov-pill"><input type="checkbox" data-pe-block="${block.id}"${draft.blocks.includes(block.id) ? ' checked' : ''}> ${esc(block.label)}</label>`).join('')}</div>
          <label class="tm-ov-wide">给 AI 的一行<input data-pe="ai" value="${esc(draft.ai)}" placeholder="{valueLabel}（{when}）"></label>
          <p class="tm-ov-muted">{列名} 换成结果里那一列；{when} 是起止时间。</p>` : ''}
        ${message ? `<p class="${warn ? 'tm-ov-warn' : 'tm-ov-muted'}">${esc(message)}</p>` : ''}
        <footer class="tm-ov-actions"><button type="button" data-pe-try>试跑</button><button type="button" data-pe-cancel>取消</button><button type="button" class="tm-primary" data-pe-ok>保存</button></footer>`
    }

    const read = (): LookupPreset => {
      const value = (selector: string) => dialog.body.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(selector)?.value
      const next: LookupPreset = { ...draft, name: value('[data-pe="name"]')?.trim() || draft.name }
      const sentence = value('[data-pe="sentence"]') ?? ''
      if (next.kind === 'sparql') {
        next.query = value('[data-pe="query"]') ?? next.query ?? ''
        if (sentence && sentence !== presetSentence({ ...next, template: undefined })) next.query = writeTemplate(next.query, sentence)
        const vars: Record<string, LookupVarSource> = {}
        for (const select of dialog.body.querySelectorAll<HTMLSelectElement>('[data-pe-var]')) {
          if (select.value) vars[select.dataset.peVar!] = select.value as LookupVarSource
        }
        next.vars = vars
      } else next.template = sentence
      if (next.kind === 'entity') next.properties = (value('[data-pe="properties"]') ?? '').split(/[\s,，]+/).filter((id) => /^P\d+$/.test(id))
      if (next.kind === 'links') {
        next.links = (value('[data-pe="links"]') ?? '').split('\n').flatMap((line) => {
          const [label, ...rest] = line.split('|')
          const url = rest.join('|').trim()
          return label?.trim() && url ? [{ label: label.trim(), url }] : []
        })
      }
      const ai = value('[data-pe="ai"]')
      if (ai !== undefined) next.ai = ai
      next.blocks = [...dialog.body.querySelectorAll<HTMLInputElement>('[data-pe-block]')].filter((box) => box.checked).map((box) => box.dataset.peBlock as LookupBlock)
      const span = (name: string): OverlayTimeSpan | null => {
        const from = dialog.body.querySelector<HTMLInputElement>(`[data-pe-span="${name}"][data-pe-end="start"]`)?.value ?? ''
        const to = dialog.body.querySelector<HTMLInputElement>(`[data-pe-span="${name}"][data-pe-end="end"]`)?.value ?? ''
        if (!from.trim() && !to.trim()) return null
        const parsed = parseRangeInputs(from || to, to || from)
        if (!parsed) throw new Error('时间写法看不懂，例如 618 和 907')
        return parsed
      }
      if (next.kind === 'sparql') {
        if (next.time.follow === 'timeline' && dialog.body.querySelector('[data-pe-span="fallback"]')) next.time = { follow: 'timeline', fallback: span('fallback') }
        if (next.time.follow === 'fixed' && dialog.body.querySelector('[data-pe-span="fixed"]')) next.time = { follow: 'fixed', fixed: span('fixed') }
      }
      return next
    }

    const check = (next: LookupPreset): string | undefined => {
      if (next.kind === 'sparql' && !/\bSELECT\b/i.test(next.query ?? '')) return '查询语句里没有 SELECT'
      if (next.kind === 'entity' && !next.properties?.length) return '至少写一个属性编号，例如 P31'
      if (next.kind === 'links' && !next.links?.length) return '至少写一行“名字 | 网址”'
      return undefined
    }

    dialog.root.addEventListener('change', (event) => {
      const target = event.target as HTMLInputElement | HTMLSelectElement
      try {
        if (target.matches('[data-pe="kind"]')) {
          draft = { ...read(), kind: target.value as LookupPreset['kind'] }
          if (draft.kind === 'sparql' && !draft.query) draft = { ...blankPreset(), ...draft, query: blankPreset().query, vars: blankPreset().vars }
          render()
        } else if (target.name === 'pe-follow') {
          draft = read()
          draft.time = target.value === 'fixed' ? { follow: 'fixed', fixed: draft.time.fixed ?? null } : { follow: 'timeline', fallback: draft.time.fallback ?? null }
          render()
        } else if (target.matches('[data-pe="query"]')) {
          draft = read()
          render()
        }
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
        warn = true
        render()
      }
    })

    dialog.root.addEventListener('click', async (event) => {
      const target = event.target as HTMLElement
      if (target.closest('[data-ov-close], [data-pe-cancel]')) { finish(null); return }
      if (!target.closest('[data-pe-ok], [data-pe-try]')) return
      try {
        draft = read()
        const problem = check(draft)
        if (problem) throw new Error(problem)
        if (target.closest('[data-pe-ok]')) { finish(draft); return }
        message = '试跑中…'
        warn = false
        render()
        message = `试跑结果：${await options.tryRun(draft)}`
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
        warn = true
      }
      render()
    })

    render()
  })
}
