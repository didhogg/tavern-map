import { formatDistance } from './geo'
import { overlaps, parseTimeValue } from './overlay-time'
import type { OverlayTimeSpan } from './overlay-types'
import type { LookupAreaEntry, LookupListTags, LookupPreset, LookupResult, LookupRow } from './retrieval-types'

const START = ['P571', 'P1619', 'P580']
const END = ['P576', 'P3999', 'P582']

export function areaEntryTime(entry: LookupAreaEntry): OverlayTimeSpan | undefined {
  if (entry.span) return entry.span
  const dates = (properties: string[]) => properties.flatMap((property) =>
    (entry.claims[property] ?? []).flatMap((value) => parseTimeValue(value) ?? []))
  const starts = dates(START)
  const ends = dates(END)
  if (starts.length || ends.length) {
    return { start: starts.length ? Math.min(...starts.map((span) => span.start)) : -Infinity,
      end: ends.length ? Math.max(...ends.map((span) => span.end)) : Infinity }
  }
  const events = dates(['P585'])
  return events.length ? { start: Math.min(...events.map((span) => span.start)), end: Math.max(...events.map((span) => span.end)) } : undefined
}

export function matchAreaEntry(entry: LookupAreaEntry, preset: LookupPreset, span: OverlayTimeSpan | null): boolean {
  const rule = preset.area
  const has = (property: string) => Boolean(entry.claims[property]?.length)
  if (rule?.keep === 'any' && !entry.span && !rule.properties.some(has)) return false
  if (rule?.keep === 'value') {
    const values = entry.claims[rule.property] ?? []
    const matches = values.some((value) => !rule.values?.length || rule.values.includes(value)
      || (preset.id === 'builtin-tourism' && entry.target && /景点|遗址|博物馆|雕像|古迹|公园|museum|monument|sculpture|landmark|park|attraction|historic/i.test(value)))
    if (!matches) return false
  }
  if (!span) return true
  if (entry.evidence?.some((date) => overlaps(date, span))) return true
  if (!entry.span && ![...START, ...END].some(has) && entry.claims.P585?.length) {
    return entry.claims.P585.some((value) => {
      const date = parseTimeValue(value)
      return !!date && overlaps(date, span)
    })
  }
  return overlaps(areaEntryTime(entry), span)
}

export function areaTags(entry: LookupAreaEntry, grouping: LookupListTags = { by: 'value', property: 'P31' }): string[] {
  if (grouping.by === 'distance') {
    return [entry.dist < 100 ? '100 米内' : entry.dist < 500 ? '100–499 米' : entry.dist < 1000 ? '500–999 米' : '1 公里以上']
  }
  const values = entry.claims[grouping.property] ?? []
  if (grouping.by === 'value') return values.length ? [...new Set(values)] : ['未分类']
  const years = values.flatMap((value) => {
    const date = parseTimeValue(value)
    if (!date) return []
    const year = Math.floor(date.start)
    return [year <= 0 ? `公元前 ${Math.ceil((1 - year) / 100)} 世纪` : `${Math.floor(year / 100) * 100}年代`]
  })
  return years.length ? [...new Set(years)] : ['未标年份']
}

export function resultTags(row: LookupRow, preset: LookupPreset): string[] {
  const rule = preset.resultTags
  if (rule?.by === 'column') return [row[rule.column] || '其他']
  if (rule?.by !== 'sections') return []
  const labels = rule.sections.filter((section) => section.properties.includes(row.prop)).map((section) => section.label)
  return labels.length ? [...new Set(labels)] : ['其他']
}

export function lookupResultTags(result: LookupResult, preset: LookupPreset): string[] {
  return [...new Set(result.rows.flatMap((row) => resultTags(row, preset)))]
}

export function areaEntryLine(entry: LookupAreaEntry, types: string[]): string {
  return [entry.label, types.join('、') || entry.description, formatDistance(entry.dist)].filter(Boolean).join(' · ')
}
