/**
 * Overlay time: decimal years as used by OpenHistoricalMap / maplibre-gl-dates
 * (1.0 = 1 CE New Year, 0.0 = 1 BCE, -1.0 = 2 BCE), proleptic Gregorian calendar.
 * A value without month/day covers the whole year (or month).
 */
import type { OverlayCursor, OverlayTimeSpan } from './overlay-types'

export type OverlayTimeUnit = 'year' | 'month' | 'day'

const mod = (value: number, by: number): number => ((value % by) + by) % by

export function isLeapYear(year: number): boolean {
  return mod(year, 4) === 0 && (mod(year, 100) !== 0 || mod(year, 400) === 0)
}

export function daysInYear(year: number): number {
  return isLeapYear(year) ? 366 : 365
}

export function daysInMonth(year: number, month: number): number {
  return [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
}

function dayOfYear(year: number, month: number, day: number): number {
  let days = day - 1
  for (let m = 1; m < month; m++) days += daysInMonth(year, m)
  return days
}

/** Decimal year of the start of a day. */
export function decimalYear(year: number, month = 1, day = 1): number {
  return year + dayOfYear(year, month, day) / daysInYear(year)
}

/** Calendar date containing a decimal year. */
export function dateOfDecimal(value: number): { year: number; month: number; day: number } {
  const year = Math.floor(value)
  let remaining = Math.min(daysInYear(year) - 1, Math.max(0, Math.floor((value - year) * daysInYear(year) + 1e-9)))
  let month = 1
  while (remaining >= daysInMonth(year, month)) {
    remaining -= daysInMonth(year, month)
    month += 1
  }
  return { year, month, day: remaining + 1 }
}

function nextMonth(year: number, month: number): [number, number] {
  return month === 12 ? [year + 1, 1] : [year, month + 1]
}

/** The span covered by a calendar value of the given precision. */
export function calendarSpan(year: number, month?: number, day?: number): OverlayTimeSpan {
  if (month === undefined) return { start: decimalYear(year), end: decimalYear(year + 1) }
  if (day === undefined) {
    const [y, m] = nextMonth(year, month)
    return { start: decimalYear(year, month), end: decimalYear(y, m) }
  }
  const start = decimalYear(year, month, day)
  if (day < daysInMonth(year, month)) return { start, end: decimalYear(year, month, day + 1) }
  const [y, m] = nextMonth(year, month)
  return { start, end: decimalYear(y, m) }
}

const DATE_TEXT = /^\s*([+-]?\d{1,6})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?(?:[T\s].*)?\s*$/

/**
 * Read a date-like cell: ISO dates and date-times, YYYY-MM-DD, YYYY/MM/DD, YYYY-MM, YYYY,
 * negative (astronomical) years, or a plain integer year. Anything else is no time.
 */
export function parseTimeValue(raw: unknown): OverlayTimeSpan | null {
  if (typeof raw === 'number') return Number.isInteger(raw) ? calendarSpan(raw) : null
  if (typeof raw !== 'string') return null
  const match = DATE_TEXT.exec(raw)
  if (!match) return null
  const year = Number(match[1])
  const month = match[2] === undefined ? undefined : Number(match[2])
  const day = match[3] === undefined ? undefined : Number(match[3])
  if (!Number.isInteger(year)) return null
  if (month !== undefined && (month < 1 || month > 12)) return null
  if (day !== undefined && (day < 1 || day > daysInMonth(year, month!))) return null
  // A bare 5–6 digit number is more likely an id than a year.
  if (month === undefined && /^\s*\d{5,}\s*$/.test(raw)) return null
  return calendarSpan(year, month, day)
}

/** Start/end columns together; a missing end means the start's own span. */
export function recordTime(start: unknown, end?: unknown): OverlayTimeSpan | undefined {
  const first = parseTimeValue(start)
  if (!first) return undefined
  const last = end === undefined ? null : parseTimeValue(end)
  return last && last.end > first.start ? { start: first.start, end: last.end } : first
}

export function overlaps(span: OverlayTimeSpan | undefined, window: OverlayTimeSpan | undefined): boolean {
  if (!window) return true
  if (!span) return false
  return span.start < window.end && span.end > window.start
}

/** Over 2 years: drag by year; over 2 months: by month; otherwise by day. */
export function unitForRange(range: OverlayTimeSpan): OverlayTimeUnit {
  const years = range.end - range.start
  if (years > 2) return 'year'
  if (years > 2 / 12) return 'month'
  return 'day'
}

/** Time shown for a cursor: the finest level the user filled in. */
export function cursorSpan(cursor: OverlayCursor): OverlayTimeSpan {
  const month = cursor.month
  const day = month === undefined ? undefined : cursor.day === undefined ? undefined : Math.min(cursor.day, daysInMonth(cursor.year, month))
  return calendarSpan(cursor.year, month, day)
}

function monthIndex(year: number, month: number): number {
  return year * 12 + (month - 1)
}

/** Slider position of a cursor in units counted from the start of the range. */
export function cursorIndex(cursor: OverlayCursor, unit: OverlayTimeUnit, range: OverlayTimeSpan): number {
  const first = dateOfDecimal(range.start)
  if (unit === 'year') return cursor.year - first.year
  if (unit === 'month') return monthIndex(cursor.year, cursor.month ?? 1) - monthIndex(first.year, first.month)
  const current = decimalYear(cursor.year, cursor.month ?? 1, cursor.day ?? 1)
  return Math.round(daysBetween(first, dateOfDecimal(current)))
}

function daysBetween(a: { year: number; month: number; day: number }, b: { year: number; month: number; day: number }): number {
  let days = 0
  if (b.year >= a.year) {
    for (let y = a.year; y < b.year; y++) days += daysInYear(y)
  } else {
    for (let y = b.year; y < a.year; y++) days -= daysInYear(y)
  }
  return days + dayOfYear(b.year, b.month, b.day) - dayOfYear(a.year, a.month, a.day)
}

/** Number of slider steps covering the range. */
export function unitCount(range: OverlayTimeSpan, unit: OverlayTimeUnit): number {
  const last = dateOfDecimal(Math.max(range.start, range.end - 1e-9))
  return Math.max(1, cursorIndex({ year: last.year, month: last.month, day: last.day }, unit, range) + 1)
}

/**
 * Move the cursor to a slider position. Only the dragged unit changes; the finer
 * levels the user filled in stay as they were (day clamped to the month length).
 */
export function cursorAtIndex(index: number, unit: OverlayTimeUnit, range: OverlayTimeSpan, cursor?: OverlayCursor): OverlayCursor {
  const first = dateOfDecimal(range.start)
  if (unit === 'year') {
    const year = first.year + index
    const month = cursor?.month
    const day = month !== undefined && cursor?.day !== undefined ? Math.min(cursor.day, daysInMonth(year, month)) : undefined
    return { year, ...(month !== undefined ? { month } : {}), ...(day !== undefined ? { day } : {}) }
  }
  if (unit === 'month') {
    const total = monthIndex(first.year, first.month) + index
    const year = Math.floor(total / 12)
    const month = mod(total, 12) + 1
    const day = cursor?.day !== undefined ? Math.min(cursor.day, daysInMonth(year, month)) : undefined
    return { year, month, ...(day !== undefined ? { day } : {}) }
  }
  let date = { ...first }
  let remaining = index
  while (remaining > 0) {
    const left = daysInMonth(date.year, date.month) - date.day
    if (remaining <= left) { date.day += remaining; remaining = 0; break }
    remaining -= left + 1
    const [y, m] = nextMonth(date.year, date.month)
    date = { year: y, month: m, day: 1 }
  }
  return date
}

/** Default cursor: the start of the range at the unit's own precision. */
export function defaultCursor(range: OverlayTimeSpan, unit: OverlayTimeUnit): OverlayCursor {
  const first = dateOfDecimal(range.start)
  if (unit === 'year') return { year: first.year }
  if (unit === 'month') return { year: first.year, month: first.month }
  return first
}

/** Round a span outward to whole units. */
export function roundOut(span: OverlayTimeSpan, unit: OverlayTimeUnit): OverlayTimeSpan {
  const a = dateOfDecimal(span.start)
  const b = dateOfDecimal(Math.max(span.start, span.end - 1e-9))
  if (unit === 'year') return { start: decimalYear(a.year), end: decimalYear(b.year + 1) }
  if (unit === 'month') return { start: decimalYear(a.year, a.month), end: calendarSpan(b.year, b.month).end }
  return { start: decimalYear(a.year, a.month, a.day), end: calendarSpan(b.year, b.month, b.day).end }
}

/**
 * Default time range of a layer: drop up to 0.5% stray values at each end, then round
 * outward to the drag unit. Records outside stay in the data; only the bar ignores them.
 */
export function autoRange(spans: OverlayTimeSpan[]): { range: OverlayTimeSpan; outside: number } | undefined {
  if (!spans.length) return undefined
  const starts = spans.map((span) => span.start).sort((a, b) => a - b)
  const ends = spans.map((span) => span.end).sort((a, b) => a - b)
  const trim = Math.floor(spans.length * 0.005)
  const raw = { start: starts[trim], end: ends[ends.length - 1 - trim] }
  const range = roundOut(raw, unitForRange(raw))
  return { range, outside: spans.filter((span) => !overlaps(span, range)).length }
}

/** The same rule for a server-side histogram of years: [year, count]. */
export function autoRangeFromYears(bins: Array<[number, number]>): OverlayTimeSpan | undefined {
  const sorted = bins.filter(([, count]) => count > 0).sort((a, b) => a[0] - b[0])
  const total = sorted.reduce((sum, [, count]) => sum + count, 0)
  if (!total) return undefined
  const trim = Math.floor(total * 0.005)
  let low = 0
  let dropped = 0
  while (low < sorted.length - 1 && dropped + sorted[low][1] <= trim) dropped += sorted[low++][1]
  let high = sorted.length - 1
  dropped = 0
  while (high > low && dropped + sorted[high][1] <= trim) dropped += sorted[high--][1]
  return { start: decimalYear(sorted[low][0]), end: decimalYear(sorted[high][0] + 1) }
}

export function unionRange(ranges: OverlayTimeSpan[]): OverlayTimeSpan | undefined {
  if (!ranges.length) return undefined
  return { start: Math.min(...ranges.map((r) => r.start)), end: Math.max(...ranges.map((r) => r.end)) }
}

/** Astronomical year → human label. */
export function yearLabel(year: number): string {
  return year <= 0 ? `公元前 ${1 - year} 年` : `${year} 年`
}

/** Compact label for AI text and status lines: 2026-03, 2026-03-15, 44 BCE. */
export function cursorLabel(cursor: OverlayCursor): string {
  const year = cursor.year <= 0 ? `${1 - cursor.year} BCE` : String(cursor.year).padStart(4, '0')
  if (cursor.month === undefined) return year
  const month = String(cursor.month).padStart(2, '0')
  return `${year}-${month}${cursor.day !== undefined ? `-${String(cursor.day).padStart(2, '0')}` : ''}`
}

export function spanLabel(span: OverlayTimeSpan): string {
  const unit = unitForRange(span)
  const a = dateOfDecimal(span.start)
  const b = dateOfDecimal(Math.max(span.start, span.end - 1e-9))
  const one = (d: { year: number; month: number; day: number }) =>
    cursorLabel(unit === 'year' ? { year: d.year } : unit === 'month' ? { year: d.year, month: d.month } : d)
  const left = one(a)
  const right = one(b)
  return left === right ? left : `${left}～${right}`
}

/** ISO floating timestamp for APIs (years 1..9999 only). */
export function isoOfDecimal(value: number): string | undefined {
  const { year, month, day } = dateOfDecimal(value + 1e-9)
  if (year < 1 || year > 9999) return undefined
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00`
}
