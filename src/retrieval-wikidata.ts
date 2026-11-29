/**
 * Wikidata adapter of the retrieval module. Every database adapter offers the same four
 * abilities (LookupDatabase), so presets and the lookup tab never ask which database it is:
 *   link     work out which entry a clicked thing is
 *   entity   the entry itself, and listed properties of it (entity API, batches of 50)
 *   query    a SPARQL query (Wikidata Query Service), one at a time, cached
 *   text     the Wikipedia intro of the entry
 *
 * Request URLs and response shapes come from wikibase-sdk. Requests to wikidata.org carry an
 * `Api-User-Agent` naming the plugin only (Wikimedia User-Agent policy; browsers cannot set
 * User-Agent). The query service rate-limits per client; a 429 pauses all queries until the
 * time the server asks for, and the lookup tab shows the wait.
 */
import { WBK, simplifyClaims, simplifyPropertyClaims, simplifySparqlResults } from 'wikibase-sdk'
import { parseTimeValue } from './overlay-time'
import { cacheGet, cachePut } from './cache'
import { wikiNearby, wikiPage } from './wiki'
import { haversine } from './geo'
import type { LookupArea, LookupAreaEntry, LookupEntity, LookupRow, LookupTarget } from './retrieval-types'

export const WIKIDATA_SPARQL = 'https://query.wikidata.org/sparql'
const RECONCILE = 'https://wikidata-reconciliation.wmcloud.org'
const USER_AGENT = 'TavernMap/0.16 (SillyTavern extension)'
const HEADERS = { 'Api-User-Agent': USER_AGENT }
const TIMEOUT_MS = 30000
const CACHE_DAYS = 3
/** A wait the queue sits out by itself; longer ones are reported and not retried. */
const AUTO_WAIT_S = 90

const wbk = WBK({ instance: 'https://www.wikidata.org', sparqlEndpoint: WIKIDATA_SPARQL })

export type QueryTable = { columns: string[]; rows: LookupRow[] }

export type LinkResult = { id: string; via: string }

/** Dates qualifying a fact can make a place relevant even without a recorded opening date. */
function datedClaims(claims: ApiEntity['claims']): NonNullable<LookupAreaEntry['evidence']> {
  const time = (value?: unknown) => {
    const item = value as { datavalue?: { value?: { time?: string; precision?: number } } } | undefined
    const raw = item?.datavalue?.value
    const parts = /^([+-]?\d+)-(\d\d)-(\d\d)T/.exec(raw?.time ?? '')
    if (!parts || !raw?.precision || raw.precision < 9) return null
    const year = Number(parts[1]) + (parts[1].startsWith('-') ? 1 : 0)
    const precision = raw.precision
    const date = [year, ...(precision >= 10 ? [parts[2]] : []), ...(precision >= 11 ? [parts[3]] : [])].join('-')
    return parseTimeValue(date)
  }
  return ['P793', 'P1435', 'P1082', 'P17', 'P131', 'P37', 'P366'].flatMap((property) =>
    (claims?.[property] ?? []).flatMap((raw) => {
      const statement = raw as { rank?: string; qualifiers?: Record<string, unknown[]> }
      if (statement.rank === 'deprecated') return []
      const start = time(statement.qualifiers?.P580?.[0])
      const end = time(statement.qualifiers?.P582?.[0])
      const point = time(statement.qualifiers?.P585?.[0])
      if (point) return [point]
      if (start && end && start.start < end.end) return [{ start: start.start, end: end.end }]
      return start ? [start] : end ? [end] : []
    }))
}

/** Entries of an area; `truncated` = the service returned its maximum and more may exist. */
export type AreaResult = { entries: LookupAreaEntry[]; truncated: boolean }

export type LookupDatabase = {
  id: string
  label: string
  link(target: LookupTarget, langs: string[], signal?: AbortSignal): Promise<LinkResult | undefined>
  entity(id: string, langs: string[]): Promise<LookupEntity>
  facts(id: string, properties: string[], langs: string[]): Promise<LookupRow[]>
  query(sparql: string, onWait?: (seconds: number) => void): Promise<QueryTable>
  /** Every entry with coordinates in an area, with its claims (not the rate-limited query service). */
  area(area: LookupArea, langs: string[], refresh?: boolean): Promise<AreaResult>
  /** Names of item / property ids in the reader's languages. */
  labels(ids: string[], langs: string[]): Promise<Map<string, string>>
  text(entity: LookupEntity): Promise<string | undefined>
  entityUrl(id: string): string
  queryUrl(sparql: string): string
}

export class RateLimitError extends Error {
  readonly until: number
  constructor(until: number) {
    super(`查询服务限速中，约 ${Math.max(1, Math.ceil((until - Date.now()) / 60000))} 分钟后可以再查`)
    this.until = until
    this.name = 'RateLimitError'
  }
}

async function request(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  const outer = init.signal
  outer?.addEventListener('abort', () => controller.abort(), { once: true })
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await request(url, init)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return (await response.json()) as T
}

const QID = /\bQ[1-9]\d*\b/

/** A Wikidata id from a cell: `Q123`, `wd:Q123` or an entity URL. */
export function wikidataIdOf(value: unknown): string | undefined {
  return typeof value === 'string' ? QID.exec(value.trim())?.[0] : undefined
}

/** A Wikipedia page from OSM `lang:Title` or an article URL. */
export function wikipediaPageOf(value: unknown): { lang: string; title: string } | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const text = value.trim()
  const url = /^https?:\/\/([a-z][a-z0-9-]*)\.(?:m\.)?wikipedia\.org\/wiki\/([^?#]+)/i.exec(text)
  if (url) {
    try { return { lang: url[1].toLowerCase(), title: decodeURIComponent(url[2]).replaceAll('_', ' ') } }
    catch { return undefined }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return undefined
  const tag = /^([a-z][a-z0-9-]{1,11}):(.+)$/i.exec(text)
  return tag ? { lang: tag[1].toLowerCase(), title: tag[2].trim() } : undefined
}

// ── link: which entry is it (tried in order, first hit wins) ──────────────────

type Linker = { id: string; label: string; run(target: LookupTarget, langs: string[], signal?: AbortSignal): Promise<string | undefined> }

const normal = (text: string) => text.toLowerCase().replace(/[\s·・()（）'’"“”,，.-]/g, '')

async function idFromSitelink(lang: string, title: string): Promise<string | undefined> {
  const url = wbk.getEntitiesFromSitelinks({ titles: title, sites: `${lang}wiki` as never, props: ['info'] })
  const data = await getJson<{ entities?: Record<string, { id?: string; missing?: string }> }>(url, { headers: HEADERS })
  return Object.values(data.entities ?? {}).find((entity) => entity.id && entity.missing === undefined)?.id
}

type ReconcileCandidate = { id: string; name: string; score: number; match: boolean; features?: Array<{ id: string; value: number }> }

/** W3C reconciliation with the coordinates as a property hint (scores distance). */
export async function reconcile(name: string, lat: number, lng: number, lang: string, signal?: AbortSignal): Promise<ReconcileCandidate[]> {
  const queries = JSON.stringify({ q0: { query: name, limit: 5, properties: [{ pid: 'P625', v: `${lat},${lng}` }] } })
  const body = new URLSearchParams({ queries })
  const data = await getJson<{ q0?: { result?: ReconcileCandidate[] } }>(`${RECONCILE}/${lang}/api`, { method: 'POST', body, signal })
  return data.q0?.result ?? []
}

/** Accept a reconciliation candidate: the service says it matches, or name and place both agree. */
export function acceptCandidate(candidates: ReconcileCandidate[]): ReconcileCandidate | undefined {
  const best = candidates[0]
  if (!best) return undefined
  const place = best.features?.find((feature) => feature.id === 'P625')?.value ?? 0
  return best.match || (best.score >= 80 && place >= 50) ? best : undefined
}

export const LINKERS: Linker[] = [
  { id: 'data', label: '数据自带编号', run: async (target) => target.wikidata },
  {
    id: 'wikipedia',
    label: '数据自带维基链接',
    run: async (target) => {
      const page = wikipediaPageOf(target.wikipedia)
      return page ? idFromSitelink(page.lang, page.title) : undefined
    },
  },
  {
    id: 'reconcile',
    label: '名字 + 位置对照',
    run: async (target, langs, signal) => {
      if (!target.label.trim()) return undefined
      return acceptCandidate(await reconcile(target.label, target.lat, target.lng, langs[0] ?? 'en', signal))?.id
    },
  },
  {
    id: 'nearby-wiki',
    label: '附近维基条目同名',
    run: async (target, langs) => {
      const name = normal(target.label)
      if (!name) return undefined
      const candidates = await wikiNearby(target.lat, target.lng, 500, langs)
      const hit = candidates
        .filter((candidate) => { const title = normal(candidate.title); return title.includes(name) || name.includes(title) })
        .sort((a, b) => a.dist - b.dist)[0]
      return hit ? idFromSitelink(hit.lang, hit.title) : undefined
    },
  },
]

// ── entity / facts ──────────────────────────────────────────────────────────

type ApiEntity = {
  id: string
  missing?: string
  labels?: Record<string, { value: string }>
  descriptions?: Record<string, { value: string }>
  claims?: Record<string, unknown[]>
  sitelinks?: Record<string, { title: string }>
}

const pickText = (texts: Record<string, { value: string }> | undefined, langs: string[]) =>
  texts ? (langs.map((lang) => texts[lang]?.value).find(Boolean) ?? texts.mul?.value ?? texts.en?.value ?? Object.values(texts)[0]?.value) : undefined

const languageList = (langs: string[]) => [...new Set([...langs, 'mul', 'en'])]

const entityKey = (id: string, langs: string[]) => `wd-entity:${id}:${langs.join(',')}`

async function cachedEntity(id: string, langs: string[]): Promise<ApiEntity | undefined> {
  const cached = await cacheGet<{ at: number; entity: ApiEntity }>(entityKey(id, langs))
  return cached && Date.now() - cached.at < CACHE_DAYS * 864e5 ? cached.entity : undefined
}

/** Many entries in full, 50 per request (the entity API limit); each one is cached like fullEntity. */
async function manyEntities(ids: string[], langs: string[]): Promise<Map<string, ApiEntity>> {
  const result = new Map<string, ApiEntity>()
  const missing: string[] = []
  await Promise.all([...new Set(ids)].map(async (id) => {
    const cached = await cachedEntity(id, langs)
    if (cached) result.set(id, cached)
    else missing.push(id)
  }))
  if (!missing.length) return result
  const urls = wbk.getManyEntities({ ids: missing as Array<`Q${number}`>, languages: languageList(langs), props: ['labels', 'descriptions', 'claims', 'sitelinks'] })
  for (const url of urls) {
    const data = await getJson<{ entities?: Record<string, ApiEntity> }>(url, { headers: HEADERS })
    const writes: Array<Promise<void>> = []
    for (const entity of Object.values(data.entities ?? {})) {
      if (!entity.id || entity.missing !== undefined) continue
      result.set(entity.id, entity)
      writes.push(cachePut(entityKey(entity.id, langs), { at: Date.now(), entity }))
    }
    await Promise.all(writes)
  }
  return result
}

async function fullEntity(id: string, langs: string[]): Promise<ApiEntity> {
  const entity = (await manyEntities([id], langs)).get(id)
  if (!entity) throw new Error(`Wikidata 没有 ${id}`)
  return entity
}

/** Names already read in this session (item and property names hardly change). */
const labelMemory = new Map<string, string>()

/** Labels of many ids, 50 per request (the entity API limit). */
async function labels(ids: string[], langs: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const memo = (id: string) => `${langs.join(',')}:${id}`
  const unique = [...new Set(ids)].filter((id) => /^[QP]\d+$/.test(id))
  const missing = unique.filter((id) => { const known = labelMemory.get(memo(id)); if (known) result.set(id, known); return !known })
  if (!missing.length) return result
  const urls = wbk.getManyEntities({ ids: missing as Array<`Q${number}`>, languages: languageList(langs), props: ['labels'] })
  for (const url of urls) {
    const data = await getJson<{ entities?: Record<string, ApiEntity> }>(url, { headers: HEADERS })
    for (const entity of Object.values(data.entities ?? {})) {
      const label = pickText(entity.labels, langs)
      if (!label) continue
      result.set(entity.id, label)
      labelMemory.set(memo(entity.id), label)
    }
  }
  return result
}

// ── area: entries with coordinates around a point or inside the view ─────────

/** GeoData limits on wikidata.org (gsradius 10–10000 m, gslimit ≤ 500, bounding box ≈ 20 km). */
export const AREA_MAX_RADIUS_M = 10000
const AREA_LIMIT = 500

type GeoHit = { title: string; lat: number; lon: number; dist?: number }

/** The GeoData `list=geosearch` request of an area (the API behind Special:Nearby). */
export function geosearchUrl(area: LookupArea): string {
  const params = new URLSearchParams({ action: 'query', list: 'geosearch', gslimit: String(AREA_LIMIT), gsnamespace: '0', format: 'json', origin: '*' })
  if (area.kind === 'circle') {
    params.set('gscoord', `${area.lat}|${area.lng}`)
    params.set('gsradius', String(Math.round(Math.min(AREA_MAX_RADIUS_M, Math.max(10, area.radiusM)))))
  } else params.set('gsbbox', `${area.north}|${area.west}|${area.south}|${area.east}`)
  return `https://www.wikidata.org/w/api.php?${params}`
}

/** Centre of an area, where distances are measured from. */
export function areaCentre(area: LookupArea): { lat: number; lng: number } {
  return area.kind === 'circle' ? { lat: area.lat, lng: area.lng } : { lat: (area.south + area.north) / 2, lng: (area.west + area.east) / 2 }
}

type TypedValue = { value: unknown; datatype?: string }

/** Main (best-rank) values of every property as text: ids, astronomical dates, other values. */
export function claimValues(claims: Record<string, unknown[]> | undefined): Record<string, string[]> {
  if (!claims) return {}
  const simple = simplifyClaims(claims as never, { keepTypes: true, timeConverter: 'simple-day' }) as unknown as Record<string, TypedValue[]>
  return Object.fromEntries(Object.entries(simple).map(([property, values]) => [property, values.flatMap(({ value, datatype }) => {
    if (value === null || value === undefined) return []
    if (Array.isArray(value)) return [value.join(',')]
    if (typeof value === 'object') return []
    return [datatype === 'time' ? astronomicalDay(String(value)) : String(value)]
  })]))
}

/** Entries of an area from geosearch hits and their entity records. */
export function areaEntries(hits: GeoHit[], entities: Map<string, ApiEntity>, area: LookupArea, langs: string[]): LookupAreaEntry[] {
  const centre = areaCentre(area)
  return hits.flatMap((hit) => {
    const entity = entities.get(hit.title)
    if (!entity) return []
    const wiki = toEntity(entity, langs).wiki
    return [{
      id: hit.title,
      label: pickText(entity.labels, langs) ?? hit.title,
      ...(pickText(entity.descriptions, langs) ? { description: pickText(entity.descriptions, langs) } : {}),
      lat: hit.lat,
      lng: hit.lon,
      dist: hit.dist ?? haversine(centre.lat, centre.lng, hit.lat, hit.lon),
      claims: claimValues(entity.claims),
      evidence: datedClaims(entity.claims),
      ...(wiki ? { wikipedia: `${wiki.lang}:${wiki.title}` } : {}),
    }]
  }).sort((a, b) => a.dist - b.dist)
}

async function area(where: LookupArea, langs: string[], refresh = false): Promise<AreaResult> {
  type Answer = { query?: { geosearch?: GeoHit[] }; error?: { code?: string; info?: string } }
  const url = geosearchUrl(where)
  const key = `wd-area:${url}`
  const cached = await cacheGet<{ at: number; data: Answer }>(key)
  const data = !refresh && cached && Date.now() - cached.at < CACHE_DAYS * 864e5
    ? cached.data : await getJson<Answer>(url, { headers: HEADERS })
  if (data.error) {
    if (data.error.code === 'cirrussearch-too-busy-error') throw new Error('Wikidata 范围检索暂时繁忙，可以稍后刷新。')
    if (data.error.code === 'toobig' || /bounding box.*too big/i.test(data.error.info ?? '')) throw new Error('视野太大，放大地图后再查（最多约 20 公里见方）')
    throw new Error(`按坐标找条目失败：${data.error.info ?? data.error.code}`)
  }
  if (!cached || cached.data !== data) await cachePut(key, { at: Date.now(), data })
  const hits = (data.query?.geosearch ?? []).filter((hit) => /^Q[1-9]\d*$/.test(hit.title) && Number.isFinite(hit.lat) && Number.isFinite(hit.lon))
  const entities = await manyEntities(hits.map((hit) => hit.title), langs)
  return { entries: areaEntries(hits, entities, where, langs), truncated: hits.length >= AREA_LIMIT }
}

function toEntity(raw: ApiEntity, langs: string[]): LookupEntity {
  const lang = [...langs, 'en'].find((code) => raw.sitelinks?.[`${code}wiki`])
    ?? Object.keys(raw.sitelinks ?? {}).find((key) => /^[a-z-]+wiki$/.test(key) && !['commonswiki', 'specieswiki', 'wikidatawiki'].includes(key))?.slice(0, -4)
  const coord = raw.claims?.P625 ? simplifyPropertyClaims(raw.claims.P625 as never)[0] : undefined
  return {
    id: raw.id,
    label: pickText(raw.labels, langs),
    description: pickText(raw.descriptions, langs),
    ...(lang ? { wiki: { lang, title: raw.sitelinks![`${lang}wiki`].title } } : {}),
    ...(Array.isArray(coord) ? { coord: [Number(coord[1]), Number(coord[0])] as [number, number] } : {}),
  }
}

type SimpleClaim = { value: unknown; datatype?: string; qualifiers?: Record<string, unknown[]> }

/**
 * Entity-API dates use traditional numbering (1 BCE = -1, no year 0); WDQS and the rest of the
 * plugin use XSD 1.1 / astronomical numbering (1 BCE = 0). See the Wikibase RDF dump format.
 */
export function astronomicalDay(value: string): string {
  return value.replace(/^-(\d+)/, (_match, year: string) => String(1 - Number(year)))
}

/** Rows {prop, propLabel, value, valueLabel, start, end} – the same columns a facts query returns. */
async function facts(id: string, properties: string[], langs: string[]): Promise<LookupRow[]> {
  const raw = await fullEntity(id, langs)
  const claims = properties.flatMap((property) => {
    const list = raw.claims?.[property]
    if (!list) return []
    return list.flatMap((statement) => {
      const simple = simplifyPropertyClaims([statement] as never, { keepQualifiers: true, keepTypes: true, keepNonDeprecated: true, timeConverter: 'simple-day' }) as unknown as SimpleClaim[]
      const raw = statement as {
        mainsnak?: { datavalue?: { value?: { precision?: number } } }
        qualifiers?: Record<string, Array<{ datavalue?: { value?: { precision?: number } } }>>
        references?: Array<{ snaks?: { P854?: Array<{ datavalue?: { value?: string } }> } }>
      }
      return simple.map((claim) => ({ property, claim, raw }))
    })
  })
  const ids = [...properties, ...claims.map(({ claim }) => claim.value).filter((value): value is string => typeof value === 'string' && /^[QP]\d+$/.test(value))]
  const names = await labels(ids, langs)
  const day = (value: unknown): string | undefined => {
    // With keepTypes, qualifier values come as { value, datatype } too.
    const raw = value && typeof value === 'object' && 'value' in value ? (value as { value: unknown }).value : value
    return raw === undefined || raw === null ? undefined : astronomicalDay(String(raw))
  }
  return claims.map(({ property, claim, raw }) => {
    const isTime = claim.datatype === 'time'
    const value = Array.isArray(claim.value) ? claim.value.join(', ') : isTime ? day(claim.value) ?? '' : String(claim.value ?? '')
    const first = (qualifier: string) => claim.qualifiers?.[qualifier]?.[0]
    const point = day(first('P585'))
    const start = day(first('P580'))
    const end = day(first('P582'))
    const precision = (prop: string) => raw.qualifiers?.[prop]?.[0]?.datavalue?.value?.precision
    const sourceUrl = raw.references?.flatMap((ref) => ref.snaks?.P854 ?? [])
      .map((url) => url.datavalue?.value).find((url) => typeof url === 'string' && /^https?:\/\//i.test(url))
    const valuePrecision = raw.mainsnak?.datavalue?.value?.precision
    return {
      prop: property,
      propLabel: names.get(property) ?? property,
      value,
      valueLabel: names.get(value) ?? value,
      ...(isTime ? { valueType: 'time' } : {}),
      ...(start !== undefined ? { start, ...(precision('P580') ? { startPrecision: String(precision('P580')) } : {}) } : {}),
      ...(end !== undefined ? { end, ...(precision('P582') ? { endPrecision: String(precision('P582')) } : {}) } : {}),
      ...(point !== undefined ? { point, ...(precision('P585') ? { pointPrecision: String(precision('P585')) } : {}) } : {}),
      ...(isTime && valuePrecision ? { valuePrecision: String(valuePrecision) } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
    }
  })
}

// ── query: one at a time, cached, paused after a 429 ──────────────────────────

let queue: Promise<unknown> = Promise.resolve()
let blockedUntil = 0

/** FNV-1a, enough for a cache key of a query text. */
function hash(text: string): string {
  let value = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) value = Math.imul(value ^ text.charCodeAt(index), 0x01000193)
  return (value >>> 0).toString(36) + text.length.toString(36)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function sparqlOnce(sparql: string): Promise<QueryTable> {
  const url = wbk.sparqlQuery(sparql)
  const init: RequestInit = url.length < 6000
    ? { headers: { ...HEADERS, Accept: 'application/sparql-results+json' } }
    : { method: 'POST', headers: { ...HEADERS, Accept: 'application/sparql-results+json' }, body: new URLSearchParams({ query: sparql, format: 'json' }) }
  let response: Response
  try {
    response = await request(url.length < 6000 ? url : WIKIDATA_SPARQL, init)
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('查询超时（查询太大或服务繁忙）')
    throw new Error('查询服务没有回应：网络不通，或者被限速了（限速时浏览器看不到原因）')
  }
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After')) || 60
    blockedUntil = Date.now() + seconds * 1000
    throw new RateLimitError(blockedUntil)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    const reason = /(?:MalformedQueryException|QueryTimeoutException|Exception): ?([^\n]{0,160})/.exec(text)?.[0]
    throw new Error(`查询失败 HTTP ${response.status}${reason ? `：${reason}` : ''}`)
  }
  return tableOf(await response.json())
}

/** Flatten simplified SPARQL results: `?place` + `?placeLabel` become `place` / `placeLabel` columns. */
export function tableOf(json: unknown): QueryTable {
  const head = (json as { head?: { vars?: string[] } }).head?.vars ?? []
  const simple = simplifySparqlResults(json as never) as Array<Record<string, unknown>>
  const rows = simple.map((row) => {
    const flat: LookupRow = {}
    for (const [key, value] of Object.entries(row)) {
      if (value && typeof value === 'object') {
        const rich = value as Record<string, unknown>
        if (rich.value !== undefined) flat[key] = String(rich.value)
        for (const [part, text] of Object.entries(rich)) {
          if (part !== 'value' && text !== undefined) flat[`${key}${part[0].toUpperCase()}${part.slice(1)}`] = String(text)
        }
      } else if (value !== undefined && value !== null) flat[key] = String(value)
    }
    return flat
  })
  return { columns: head, rows }
}

async function query(sparql: string, onWait?: (seconds: number) => void): Promise<QueryTable> {
  const key = `wd-sparql:${hash(sparql)}`
  const cached = await cacheGet<{ at: number; query: string; table: QueryTable }>(key)
  if (cached && cached.query === sparql && Date.now() - cached.at < CACHE_DAYS * 864e5) return cached.table
  const run = async (): Promise<QueryTable> => {
    for (let attempt = 0; ; attempt += 1) {
      const wait = blockedUntil - Date.now()
      if (wait > AUTO_WAIT_S * 1000) throw new RateLimitError(blockedUntil)
      if (wait > 0) {
        for (let left = Math.ceil(wait / 1000); left > 0; left -= 1) { onWait?.(left); await sleep(1000) }
        onWait?.(0)
      }
      try {
        const table = await sparqlOnce(sparql)
        await cachePut(key, { at: Date.now(), query: sparql, table })
        return table
      } catch (error) {
        if (!(error instanceof RateLimitError) || attempt >= 1 || error.until - Date.now() > AUTO_WAIT_S * 1000) throw error
      }
    }
  }
  const next = queue.then(run, run)
  queue = next.catch(() => undefined)
  return next
}

/** Is the query service paused after a 429? (ms left, 0 = free) */
export function queryPause(): number {
  return Math.max(0, blockedUntil - Date.now())
}

export const wikidata: LookupDatabase = {
  id: 'wikidata',
  label: 'Wikidata',
  async link(target, langs, signal) {
    for (const linker of LINKERS) {
      try {
        const id = await linker.run(target, langs, signal)
        if (id && QID.test(id)) return { id: QID.exec(id)![0], via: linker.label }
      } catch (error) {
        if (signal?.aborted) throw error
        console.warn(`[tavern-map] lookup linker ${linker.id} failed`, error)
      }
    }
    return undefined
  },
  async entity(id, langs) {
    return toEntity(await fullEntity(id, langs), langs)
  },
  facts,
  query,
  area,
  labels,
  async text(entity) {
    if (!entity.wiki) return undefined
    const page = await wikiPage({ lang: entity.wiki.lang, title: entity.wiki.title, pageId: 0, dist: 0 })
    return page.extract
  },
  entityUrl: (id) => `https://www.wikidata.org/wiki/${id}`,
  queryUrl: (sparql) => `https://query.wikidata.org/#${encodeURIComponent(sparql)}`,
}
