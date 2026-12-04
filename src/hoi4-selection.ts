import { fieldMatches, type Subject } from './hoi4-v2'

export type Directory = {
  partition: string
  search?: string
  country?: string
  includeGlobal?: boolean
}
export type Comparison = { fromRevision: number; toRevision: number; fromTime?: string | null; toTime?: string | null; origin?: 'existing_pair' }
export type SelectionRule = {
  tab: 'data' | 'broadcast'; ids: string[]; category?: string; semanticRevision?: string
  gameGroup?: string; groupName?: string; ancestors?: string[]; tier?: string; field?: string
  saveSection?: string
  dataSource?: 'panel' | 'save'
  comparison?: Comparison; directory?: Directory; via?: Directory; panelSearch?: string; viaPanelSearch?: string
  panelList?: boolean; direct?: boolean; recordId?: string; throughSeq?: number; sequence?: number
}
export type SelectionDecision = { rule: SelectionRule; checked: boolean }

export function partitionOf(id: string): string {
  const prefix = id.split(':', 1)[0]
  return prefix === 'sr' ? 'strategic_region' : prefix
}

function sameComparison(a?: Comparison, b?: Comparison): boolean {
  return a?.fromRevision === b?.fromRevision && a?.toRevision === b?.toRevision
}

const sameDirectory = (a?: Directory, b?: Directory): boolean => a?.partition === b?.partition &&
  a?.country === b?.country && a?.search === b?.search

export function directoryMatches(directory: Directory, subject: Subject): boolean {
  return partitionOf(subject.subjectId) === directory.partition &&
    (!directory.search || (subject.name + ' ' + subject.subjectId).toLocaleLowerCase().includes(directory.search.toLocaleLowerCase()))
}

/** Scope containment is shared by the checkbox state and clearing saved decisions. */
export function covers(outer: SelectionRule, inner: SelectionRule): boolean {
  if (outer.tab !== inner.tab || outer.semanticRevision !== inner.semanticRevision ||
      outer.category !== inner.category || !sameComparison(outer.comparison, inner.comparison)) return false
  if (outer.directory) {
    if (inner.directory?.includeGlobal && !outer.directory.includeGlobal) return false
    if (!sameDirectory(outer.directory, inner.directory ?? inner.via) &&
        (outer.directory.search || outer.directory.country || !inner.ids.length ||
          !inner.ids.every((id) => partitionOf(id) === outer.directory!.partition ||
            (id === 'global' && outer.directory!.includeGlobal)))) return false
  } else if (outer.ids.length && (!inner.ids.length || inner.ids.some((id) => !outer.ids.includes(id)))) return false
  if (outer.panelSearch && outer.panelSearch !== (inner.panelSearch ?? inner.viaPanelSearch)) return false
  if (outer.dataSource && outer.dataSource !== inner.dataSource) return false
  if (outer.gameGroup && outer.gameGroup !== inner.gameGroup &&
      (outer.direct || !inner.ancestors?.includes(outer.gameGroup))) return false
  if (outer.direct && (!inner.direct || outer.gameGroup !== inner.gameGroup)) return false
  if (outer.tier && outer.tier !== inner.tier) return false
  if (outer.field && (!inner.field || !fieldMatches(outer.field, inner.field))) return false
  if (outer.throughSeq !== undefined &&
      (inner.sequence ?? inner.throughSeq ?? Infinity) > outer.throughSeq) return false
  return !outer.recordId || outer.recordId === inner.recordId
}

export function checkboxState(rules: SelectionDecision[], target: SelectionRule): 'none' | 'some' | 'all' {
  let state: 'none' | 'some' | 'all' = 'none'
  for (const { rule, checked } of rules) {
    if (covers(rule, target)) state = checked ? 'all' : 'none'
    else if (covers(target, rule) && (checked ? state !== 'all' : state !== 'none')) state = 'some'
  }
  return state
}

export function updateDecisions(rules: SelectionDecision[], target: SelectionRule, checked: boolean): SelectionDecision[] {
  // Clearing a whole default panel also clears individually selected extensions.
  const rule = !checked && !target.direct && !target.recordId && target.tier === 'main'
    ? { ...target, tier: undefined } : target
  return [...rules.filter((old) => !covers(rule, old.rule)), { rule, checked }]
}
