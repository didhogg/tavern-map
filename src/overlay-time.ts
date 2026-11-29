/**
 * Overlay time: decimal years as used by OpenHistoricalMap / maplibre-gl-dates
 * (1.0 = 1 CE New Year, 0.0 = 1 BCE, -1.0 = 2 BCE), proleptic Gregorian calendar.
 * A value without month/day covers the whole year (or month).
 */
import type { OverlayCursor, OverlayDurationUnit, OverlayFieldMap, OverlayTimeConfig, OverlayTimeMode, OverlayTimeSpan } from './overlay-types'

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
/** EDTF qualifiers: ~ approximate, ? uncertain, % both (ISO 8601-2 / EDTF level 1). */
const EDTF_QUALIFIER = /[~?%]/g
/** EDTF unspecified digits at the end of a year: 18XX (a century), 184X (a decade). */
const EDTF_UNSPECIFIED = /^\s*(-?)(\d{1,3})(X{1,3})\s*$/i

function readDateText(raw: string): OverlayTimeSpan | null {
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

type TimeReader = { name: string; read: (raw: unknown) => OverlayTimeSpan | null | undefined }

function readText(raw: string): OverlayTimeSpan | null {
  const qualified = EDTF_QUALIFIER.test(raw)
  EDTF_QUALIFIER.lastIndex = 0
  const text = raw.replace(EDTF_QUALIFIER, '')
  const unspecified = EDTF_UNSPECIFIED.exec(text)
  if (unspecified) {
    const width = 10 ** unspecified[3].length
    const base = Number(`${unspecified[1]}${unspecified[2]}`) * width
    const first = unspecified[1] ? base - width + 1 : base
    return { start: decimalYear(first), end: decimalYear(first + width), approx: true }
  }
  const date = readDateText(text)
  if (date) return qualified ? { ...date, approx: true } : date
  // EDTF / ISO 8601 interval: start/end, either side may be open ('..' or empty).
  const interval = /^\s*([^/]*)\/([^/]*)\s*$/.exec(text)
  if (interval) {
    const from = interval[1].trim() && interval[1].trim() !== '..' ? readDateText(interval[1]) : null
    const to = interval[2].trim() && interval[2].trim() !== '..' ? readDateText(interval[2]) : null
    if ((from || to) && (!from || !to || to.end > from.start)) {
      const span = { start: from?.start ?? -Infinity, end: to?.end ?? Infinity }
      return qualified ? { ...span, approx: true } : span
    }
  }
  return null
}

function firstOf(value: unknown, keys: string[]): unknown {
  if (!value || typeof value !== 'object') return undefined
  for (const key of keys) {
    const inner = (value as Record<string, unknown>)[key]
    if (inner !== undefined && inner !== null && inner !== '') return inner
  }
  return undefined
}

/**
 * Time value readers, tried in order. Strings: ISO 8601 dates and date-times, YYYY-MM-DD,
 * YYYY/MM/DD, YYYY-MM, YYYY, negative (astronomical) years, EDTF qualifiers and unspecified
 * digits, intervals. Numbers: whole years or decimal years. Objects: KML `{begin, end}`,
 * `{start, end}`, and Linked Places `when.timespans` (start/end with in / earliest / latest).
 */
export const TIME_READERS: TimeReader[] = [
  { name: 'number', read: (raw) => typeof raw === 'number' && Number.isFinite(raw)
    ? (Number.isInteger(raw) ? calendarSpan(raw) : { start: raw, end: raw + 1 / 365.2425 })
    : undefined },
  { name: 'text', read: (raw) => (typeof raw === 'string' ? readText(raw) : undefined) },
  { name: 'linked-places-when', read: (raw) => {
    const spans = firstOf(raw, ['timespans'])
    if (!Array.isArray(spans)) return undefined
    const parts = spans.map((span) => {
      const from = parseTimeValue(firstOf(firstOf(span, ['start']), ['in', 'earliest', 'latest']))
      const to = parseTimeValue(firstOf(firstOf(span, ['end']), ['in', 'latest', 'earliest']))
      return from ? { start: from.start, end: to && to.end > from.start ? to.end : from.end } : null
    }).filter((span): span is OverlayTimeSpan => !!span)
    return parts.length ? { start: Math.min(...parts.map((p) => p.start)), end: Math.max(...parts.map((p) => p.end)) } : null
  } },
  { name: 'begin-end-object', read: (raw) => {
    const from = firstOf(raw, ['begin', 'start'])
    if (from === undefined) return undefined
    return recordTime(from, firstOf(raw, ['end'])) ?? null
  } },
]

/** Read a date-like value with the registered readers; anything else is no time. */
export function parseTimeValue(raw: unknown): OverlayTimeSpan | null {
  for (const reader of TIME_READERS) {
    const span = reader.read(raw)
    if (span !== undefined) return span
  }
  return null
}

/** Start/end columns together; a missing end means the start's own span. */
export function recordTime(start: unknown, end?: unknown): OverlayTimeSpan | undefined {
  const first = parseTimeValue(start)
  if (!first) return undefined
  const last = end === undefined ? null : parseTimeValue(end)
  if (!last || !(last.end > first.start)) return first
  const approx = first.approx || last.approx
  return { start: first.start, end: last.end, ...(approx ? { approx } : {}) }
}

/** Move a decimal year forward by whole days, months or years (calendar-aware). */
export function advanceTime(value: number, amount: number, unit: OverlayDurationUnit): number {
  if (!Number.isFinite(amount) || amount <= 0) return value
  if (unit === 'year') return value + amount
  const date = dateOfDecimal(value)
  if (unit === 'month') {
    const total = date.year * 12 + (date.month - 1) + Math.round(amount)
    const year = Math.floor(total / 12)
    const month = mod(total, 12) + 1
    return decimalYear(year, month, Math.min(date.day, daysInMonth(year, month)))
  }
  return value + amount / daysInYear(date.year)
}

type TimeLayer = { fields: OverlayFieldMap; time?: OverlayTimeConfig }

/** The time mode of a layer; older layers without one get it from their time columns. */
export function timeModeOf(layer: TimeLayer): OverlayTimeMode {
  if (layer.time?.mode) return layer.time.mode
  if (layer.fields.time && layer.fields.timeEnd) return 'range'
  return layer.fields.time ? 'instant' : 'none'
}

export function layerHasTime(layer: TimeLayer): boolean {
  return timeModeOf(layer) !== 'none'
}

/** A record's time under its layer's time mode. */
export function recordTimeFor(layer: TimeLayer, props: Record<string, unknown>): OverlayTimeSpan | undefined {
  const { fields, time } = layer
  switch (timeModeOf(layer)) {
    case 'none':
      return undefined
    case 'fixed':
      return time?.fixed
    case 'range':
      return fields.time ? recordTime(props[fields.time], fields.timeEnd ? props[fields.timeEnd] : undefined) : undefined
    case 'start-duration': {
      const start = fields.time ? parseTimeValue(props[fields.time]) : null
      if (!start) return undefined
      const amount = Number(time?.durationField ? props[time.durationField] : NaN)
      const end = advanceTime(start.start, amount, time?.durationUnit ?? 'day')
      return end > start.start ? { ...start, end } : start
    }
    case 'instant': {
      const start = fields.time ? parseTimeValue(props[fields.time]) : null
      if (!start) return undefined
      if (!time?.duration) return start
      return { ...start, end: Math.max(start.end, advanceTime(start.start, time.duration, time.durationUnit ?? 'day')) }
    }
  }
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

/** How far one slider step moves: `n` days, months or years. */
export type OverlayTimeStep = { unit: OverlayTimeUnit; n: number }

/** About this many slider steps across the time range, whatever its length. */
export const STEP_TARGET = 100

/**
 * Calendar steps, shortest first (the d3-time tick ladder from day up). Past one year the
 * step is whole years of 1, 2 or 5 × 10ⁿ (d3-array tickStep).
 */
const STEP_LADDER: OverlayTimeStep[] = [
  { unit: 'day', n: 1 },
  { unit: 'day', n: 2 },
  { unit: 'day', n: 7 },
  { unit: 'month', n: 1 },
  { unit: 'month', n: 3 },
  { unit: 'year', n: 1 },
]

const UNIT_YEARS: Record<OverlayTimeUnit, number> = { day: 1 / 365.2425, month: 1 / 12, year: 1 }

function stepYears(step: OverlayTimeStep): number {
  return step.n * UNIT_YEARS[step.unit]
}

/** d3-array tickStep for a span already divided by the step count: 1, 2 or 5 × 10ⁿ. */
function niceStep(raw: number): number {
  const power = Math.floor(Math.log10(raw))
  const error = raw / 10 ** power
  const factor = error >= Math.sqrt(50) ? 10 : error >= Math.sqrt(10) ? 5 : error >= Math.sqrt(2) ? 2 : 1
  return factor * 10 ** power
}

/**
 * The step for a range, from its length: aim at STEP_TARGET steps and take the ladder
 * step nearest to span / target (by ratio), like d3-time tickInterval.
 */
export function stepForRange(range: OverlayTimeSpan, target = STEP_TARGET): OverlayTimeStep {
  const want = (range.end - range.start) / target
  const i = STEP_LADDER.findIndex((step) => stepYears(step) > want)
  if (i === -1) return { unit: 'year', n: Math.max(1, niceStep(want)) }
  if (i === 0) return STEP_LADDER[0]
  const [lower, upper] = [STEP_LADDER[i - 1], STEP_LADDER[i]]
  return want / stepYears(lower) < stepYears(upper) / want ? lower : upper
}

export function stepLabel(step: OverlayTimeStep): string {
  if (step.unit === 'day') return step.n === 7 ? '1 周' : `${step.n} 天`
  if (step.unit === 'month') return `${step.n} 个月`
  return `${step.n.toLocaleString()} 年`
}

function monthIndex(year: number, month: number): number {
  return year * 12 + (month - 1)
}

type CalendarDate = { year: number; month: number; day: number }

function addDays(date: CalendarDate, count: number): CalendarDate {
  let { year, month, day } = date
  let remaining = count
  while (remaining > 0) {
    const left = daysInMonth(year, month) - day
    if (remaining <= left) return { year, month, day: day + remaining }
    remaining -= left + 1
    ;[year, month] = nextMonth(year, month)
    day = 1
  }
  return { year, month, day }
}

function daysBetween(a: CalendarDate, b: CalendarDate): number {
  let days = 0
  if (b.year >= a.year) {
    for (let y = a.year; y < b.year; y++) days += daysInYear(y)
  } else {
    for (let y = b.year; y < a.year; y++) days -= daysInYear(y)
  }
  return days + dayOfYear(b.year, b.month, b.day) - dayOfYear(a.year, a.month, a.day)
}

/** The span covered by a cursor: its finest level, widened by `span` units when dragged. */
export function cursorSpan(cursor: OverlayCursor): OverlayTimeSpan {
  const month = cursor.month
  const day = month === undefined ? undefined : cursor.day === undefined ? undefined : Math.min(cursor.day, daysInMonth(cursor.year, month))
  const base = calendarSpan(cursor.year, month, day)
  const span = cursor.span ?? 1
  if (span <= 1) return base
  if (month === undefined) return { start: base.start, end: decimalYear(cursor.year + span) }
  if (day === undefined) {
    const next = monthIndex(cursor.year, month) + span
    return { start: base.start, end: decimalYear(Math.floor(next / 12), mod(next, 12) + 1) }
  }
  const last = addDays({ year: cursor.year, month, day }, span - 1)
  return { start: base.start, end: calendarSpan(last.year, last.month, last.day).end }
}

/**
 * Slider positions for a range. The first is the range start; the rest sit on whole steps
 * (years divisible by n, quarters, …; day steps count from the range start), so dragging
 * across the bar visits every part of the range once. Each position spans up to the next.
 */
export function stepPositions(range: OverlayTimeSpan, step: OverlayTimeStep): OverlayCursor[] {
  const first = dateOfDecimal(range.start)
  const last = dateOfDecimal(Math.max(range.start, range.end - 1e-9))
  const { unit, n } = step
  const index = (date: CalendarDate) =>
    unit === 'year' ? date.year : unit === 'month' ? monthIndex(date.year, date.month) : daysBetween(first, date)
  const toCursor = (at: number, span: number): OverlayCursor => {
    const wide = span > 1 ? { span } : {}
    if (unit === 'year') return { year: at, ...wide }
    if (unit === 'month') return { year: Math.floor(at / 12), month: mod(at, 12) + 1, ...wide }
    return { ...addDays(first, at), ...wide }
  }
  const start = index(first)
  const end = index(last) + 1
  const marks = [start]
  for (let at = start - mod(start, n) + n; at < end; at += n) marks.push(at)
  return marks.map((at, i) => toCursor(at, (marks[i + 1] ?? end) - at))
}

/** Slider position of a cursor: the last position starting at or before it. */
export function positionIndex(positions: OverlayCursor[], cursor: OverlayCursor): number {
  const at = cursorSpan(cursor).start + 1e-9
  let found = 0
  positions.forEach((position, i) => {
    if (cursorSpan(position).start <= at) found = i
  })
  return found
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
  // Open-ended spans (EDTF `1964/..`) count with their known end only.
  const starts = spans.map((span) => span.start).filter(Number.isFinite).sort((a, b) => a - b)
  const ends = spans.map((span) => span.end).filter(Number.isFinite).sort((a, b) => a - b)
  if (!starts.length || !ends.length) return undefined
  const trimStart = Math.floor(starts.length * 0.005)
  const trimEnd = Math.floor(ends.length * 0.005)
  const raw = { start: starts[trimStart], end: Math.max(starts[trimStart] + 1e-6, ends[ends.length - 1 - trimEnd]) }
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

function singleLabel(cursor: OverlayCursor): string {
  const year = cursor.year <= 0 ? `${1 - cursor.year} BCE` : String(cursor.year).padStart(4, '0')
  if (cursor.month === undefined) return year
  const month = String(cursor.month).padStart(2, '0')
  return `${year}-${month}${cursor.day !== undefined ? `-${String(cursor.day).padStart(2, '0')}` : ''}`
}

/** Compact label for AI text and status lines: 2026-03, 2026-03-15, 44 BCE, 1450～1454. */
export function cursorLabel(cursor: OverlayCursor): string {
  const first = { year: cursor.year, month: cursor.month, day: cursor.day }
  if (!cursor.span || cursor.span <= 1) return singleLabel(first)
  const lastDate = dateOfDecimal(cursorSpan(cursor).end - 1e-9)
  const last = cursor.month === undefined ? { year: lastDate.year } : cursor.day === undefined ? { year: lastDate.year, month: lastDate.month } : lastDate
  return `${singleLabel(first)}～${singleLabel(last)}`
}

/** A record's time for people: open ends shown as ～, approximate dates as 约. */
export function timeText(span: OverlayTimeSpan): string {
  // An open side keeps the precision of the known side: a whole year reads as a year.
  const whole = (value: number) => Math.abs(value - Math.round(value)) < 1e-9
  const from = (value: number) => (whole(value) ? cursorLabel({ year: Math.round(value) }) : spanLabel({ start: value, end: value + 1e-6 }))
  const until = (value: number) => (whole(value) ? cursorLabel({ year: Math.round(value) - 1 }) : spanLabel({ start: value - 1e-6, end: value }))
  const body = !Number.isFinite(span.start) && !Number.isFinite(span.end) ? '不限'
    : !Number.isFinite(span.start) ? `～${until(span.end)}`
      : !Number.isFinite(span.end) ? `${from(span.start)}～`
        : naturalLabel(span)
  return span.approx ? `约 ${body}` : body
}

/** A span at its own precision: whole years, whole months, or days. */
function naturalLabel(span: OverlayTimeSpan): string {
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-7
  const a = dateOfDecimal(span.start + 1e-9)
  const b = dateOfDecimal(span.end - 1e-9)
  const join = (left: string, right: string) => (left === right ? left : `${left}～${right}`)
  if (near(span.start, Math.round(span.start)) && near(span.end, Math.round(span.end))) {
    return join(cursorLabel({ year: a.year }), cursorLabel({ year: b.year }))
  }
  if (near(span.start, decimalYear(a.year, a.month)) && near(span.end, calendarSpan(b.year, b.month).end)) {
    return join(cursorLabel({ year: a.year, month: a.month }), cursorLabel({ year: b.year, month: b.month }))
  }
  return join(cursorLabel(a), cursorLabel(b))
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
