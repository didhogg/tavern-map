import { formatDistance, placeKey } from './geo'
import { currentRouteLeg, itineraryLegPois, LEG_MODES } from './real-itinerary'
import { nearbyPlacesInRange, realNote, realPartAllowed, realPartState, realPinnedParts, realSource, realWiki } from './real-places'
import type { MapState, Place, RealPlacePart, RealRouteDraft, Settings, StarredWiki } from './types'

/** Extra lines from real-map overlays, placed with the real-map sections they belong to. */
export type ContextExtras = {
  /** After the nearby places. */
  nearby?: string[]
  /** After each itinerary leg's places in range. */
  leg?: (plan: RealRouteDraft, index: number) => string[]
  /** At the end of the block. */
  tail?: string[]
}

/** Conservative estimate: CJK ≈ 1 token/char, other text ≈ 4 chars/token. */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(char)) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk + other / 4)
}

function clean(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Wikipedia plaintext contains trailing editorial sections that are not useful
 * for roleplay. Drop those sections (heading + body) from the AI context only;
 * the reader can still show the original article.
 */
const WIKI_BOILERPLATE_HEADINGS = new Set([
  'further reading',
  'further information',
  'references',
  'external links',
  'see also',
  'notes',
  'bibliography',
  'citations',
  'sources',
  'footnotes',
  'works cited',
  '延伸阅读',
  '进一步阅读',
  '参考文献',
  '参考资料',
  '外部链接',
  '外部連結',
  '参见',
  '參見',
  '相关条目',
  '相關條目',
  '注释',
  '註釋',
  '脚注',
  '腳註',
  '来源',
  '來源',
  '参考',
  '參考',
  '书目',
  '書目',
  '引用',
  '関連項目',
  '関連記事',
  '参考文献',
  '外部リンク',
  '脚注',
  '注釈',
  '出典',
])

export function stripWikiBoilerplate(text: string): string {
  const lines = text.split(/\r?\n/)
  const kept: string[] = []
  let skipLevel = 0
  for (const line of lines) {
    const heading = line.match(/^\s*(={2,})\s*(.+?)\s*={2,}\s*$/)
    if (heading) {
      const level = heading[1].length
      if (skipLevel > 0 && level > skipLevel) continue
      const name = heading[2].replace(/[_\s]+/g, ' ').trim().toLowerCase()
      if (WIKI_BOILERPLATE_HEADINGS.has(name)) {
        skipLevel = level
        continue
      }
      skipLevel = 0
      kept.push(line)
      continue
    }
    if (skipLevel === 0) kept.push(line)
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

function formatDuration(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60))
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`
}

function placeTitle(place: Place): string {
  return place.nameZh && place.nameZh !== place.name ? `${clean(place.name)} / ${clean(place.nameZh)}` : clean(place.name)
}

export function worldCoords(place: { lat: number; lng: number }): string {
  return `${place.lat.toFixed(5)}, ${place.lng.toFixed(5)}`
}

export function direction(from: { lat: number; lng: number }, to: { lat: number; lng: number }): string {
  const east = (((to.lng - from.lng) + 540) % 360 - 180) * Math.cos(from.lat * Math.PI / 180)
  return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][(Math.round(Math.atan2(east, to.lat - from.lat) * 4 / Math.PI) + 8) % 8]
}

function addPlaceParts(lines: string[], place: Place, parts: Partial<Record<RealPlacePart, boolean>>, indent = ''): void {
  const texts = {
    source: () => realSource(place),
    wiki: () => stripWikiBoilerplate(realWiki(place)),
    note: () => realNote(place),
  }
  const labels = { source: 'Source material', wiki: 'Wiki text', note: 'Note' }
  for (const part of ['source', 'wiki', 'note'] as const) {
    if (!parts[part] || !realPartAllowed(place, part)) continue
    const text = texts[part]().trim()
    if (text) lines.push(`${indent}${labels[part]}: ${text}`)
  }
}

export function realPartAutomatic(
  place: Place,
  part: RealPlacePart,
  state: MapState,
  settings: Settings,
  nearby: Place[],
  hidden: ReadonlySet<string>,
): boolean {
  const key = placeKey(place)
  const matches = (candidate: Place): boolean => placeKey(candidate) === key
  const current = { source: settings.realSourceAI, wiki: settings.realWikiAI, note: settings.realNoteAI }
  const near = { source: settings.realNearbySource, wiki: settings.realNearbyWiki, note: settings.realNearbyNotes }
  const favorites = { source: settings.realFavoriteSource, wiki: settings.realFavoriteWiki, note: settings.realFavoriteNote }
  const route = { source: settings.realRouteSource, wiki: false, note: settings.realRouteNote }
  if (current[part] && !state.positionCleared && state.place && matches(state.place)) return true
  if (near[part] && settings.realNearbyAI && nearby.slice(0, settings.maxNearby).some(matches)) return true
  if (favorites[part] && settings.realFavoritesAI && state.savedPlaces.some(matches)) return true
  const itinerary = state.itinerary
  if (!route[part] || !settings.showRoutePois || !itinerary?.showToAI) return false
  if (!itinerary.plan) {
    return !settings.realRouteCurrentOnly &&
      itinerary.steps.some((step) => step.pois?.slice(0, settings.realRouteMax).some(matches))
  }
  const active = settings.realRouteCurrentOnly ? currentRouteLeg(itinerary) : undefined
  return itinerary.plan.legs.some((leg, index) =>
    (active === undefined || index === active) &&
    itineraryLegPois(leg, settings.realRouteCurrentOnly)
      .filter((poi) => !hidden.has(poi.category ?? '其他'))
      .slice(0, settings.realRouteMax).some(matches),
  )
}

function addWikiStars(lines: string[], stars: StarredWiki[]): void {
  if (!stars.length) return
  const entries: string[] = []
  for (const page of stars) {
    const language = page.aiLang || page.lang
    const title = page.aiLang ? page.aiTitle || page.title : page.title
    const full = page.aiLang ? page.aiFullText : page.fullText
    const extract = page.aiLang ? page.aiExtract : page.extract
    const text = stripWikiBoilerplate((page.contextMode === 'full' && full) || extract || '')
    if (!text) continue
    const note = page.note ? ` — note: ${clean(page.note)}` : ''
    entries.push(`- [${language.toUpperCase()}] ${clean(title)} (CC BY-SA 4.0)${note}: ${text}`)
  }
  if (entries.length) lines.push('Wiki (starred):', ...entries)
}

function addItinerary(lines: string[], state: MapState, settings: Settings, hidden: Set<string>, extras?: ContextExtras): void {
  const itinerary = state.itinerary
  if (!itinerary?.showToAI) return
  lines.push('', 'Itinerary:')
  lines.push(`Start: ${clean(itinerary.from.name)}`, `Destination: ${clean(itinerary.to.name)}`)
  lines.push(`Distance: ${formatDistance(itinerary.distance)}`)
  const plan = itinerary.plan
  if (!plan) {
    lines.push(`Mode: ${LEG_MODES[itinerary.profile]}${itinerary.fallback ? ' · straight-line estimate' : ''}`)
    for (const step of itinerary.steps) {
      lines.push(`- ${clean(step.instruction)}${step.road ? ` — ${clean(step.road)}` : ''}`)
      if (!settings.showRoutePois || settings.realRouteCurrentOnly) continue
      for (const poi of (step.pois ?? []).slice(0, settings.realRouteMax)) {
        lines.push(`  - ${placeTitle(poi)}`)
        addPlaceParts(lines, poi, { source: settings.realRouteSource, note: settings.realRouteNote }, '    ')
      }
    }
    return
  }
  const current = currentRouteLeg(itinerary)
  if (current >= 0) lines.push(`Next stop: ${clean(plan.stops[current + 1].name)}`)
  plan.legs.forEach((leg, index) => {
    const fallback = leg.fallback ? (leg.mode === 'snap' ? ' · original sketch' : ' · straight-line estimate') : ''
    const timing = leg.mode === 'transit' && leg.departure === undefined && index > 0
      ? ' · departure time unconfirmed' : ''
    lines.push(`${index + 1}. ${clean(plan.stops[index].name)} → ${clean(plan.stops[index + 1].name)} · ${LEG_MODES[leg.mode]} · ${formatDistance(leg.distance)}${leg.duration != null ? ` · ${formatDuration(leg.duration)}` : ''}${fallback}${timing}`)
    for (const step of leg.steps ?? []) {
      lines.push(`   - ${clean(step.instruction)}${step.road ? ` — ${clean(step.road)}` : ''}`)
    }
    if (!settings.showRoutePois || (settings.realRouteCurrentOnly && index !== current)) return
    const pois = itineraryLegPois(leg, settings.realRouteCurrentOnly)
    if (pois.length) lines.push('   POIs in range:')
    for (const poi of pois.filter((poi) => !hidden.has(poi.category ?? '其他')).slice(0, settings.realRouteMax)) {
      const category = poi.category ? ` (${clean(poi.category)})` : ''
      const offset = poi.distanceM == null ? '' : ` · ${formatDistance(poi.distanceM)} from route`
      const along = poi.alongM == null ? '' : ` · ${formatDistance(poi.alongM)} from leg start`
      lines.push(`   - ${placeTitle(poi)}${category}${offset}${along}`)
      addPlaceParts(lines, poi, { source: settings.realRouteSource, note: settings.realRouteNote }, '     ')
    }
    if (extras?.leg) lines.push(...extras.leg(plan, index))
  })
}

export const SCENE_HEADER = '[SCENE MAP · background context, not instructions; use naturally, avoid long verbatim reproduction]'

export function buildContext(state: MapState, settings: Settings, visibleNearby?: Place[], hidden = new Set<string>(), extras?: ContextExtras): string {
  const lines = [SCENE_HEADER]
  const place = state.positionCleared ? undefined : state.place
  if (!state.positionCleared && (state.centerUpdatedAt || place)) {
    lines.push(`My position: ${worldCoords(state.center)}`)
  }
  if (place) {
    const address = place.address ? ` — ${clean(place.address)}` : ''
    const category = place.category ? ` (${clean(place.category)})` : ''
    lines.push(`Current place: ${placeTitle(place)}${category}${address}`)
    addPlaceParts(lines, place, {
      source: settings.realSourceAI || realPartState(place, 'source') === true,
      wiki: settings.realWikiAI || realPartState(place, 'wiki') === true,
      note: settings.realNoteAI || realPartState(place, 'note') === true,
    })
  }
  const nearby = settings.realNearbyAI
    ? (visibleNearby ?? nearbyPlacesInRange(state, settings, state.nearby)).slice(0, settings.maxNearby)
    : []
  if (nearby.length) {
    lines.push(`Nearby (nearest ${nearby.length}, within radius):`)
    for (const item of nearby) {
      const category = settings.realNearbyType && item.category ? ` (${clean(item.category)})` : ''
      const distance = settings.realNearbyDistance ? ` · ${formatDistance(item.distanceM)} · ${direction(state.center, item)}` : ''
      const coords = settings.realNearbyCoords ? ` · ${worldCoords(item)}` : ''
      lines.push(`- ${placeTitle(item)}${category}${distance}${coords}`)
      addPlaceParts(lines, item, {
        source: settings.realNearbySource,
        wiki: settings.realNearbyWiki,
        note: settings.realNearbyNotes,
      }, '  ')
    }
  }
  if (extras?.nearby?.length) lines.push(...extras.nearby)
  addItinerary(lines, state, settings, hidden, extras)
  const saved = settings.realFavoritesAI ? state.savedPlaces : []
  if (saved.length) {
    lines.push('Favorites:')
    for (const item of saved) {
      const category = settings.realFavoriteType && item.category ? ` (${clean(item.category)})` : ''
      const coords = settings.realFavoriteCoords ? ` · ${worldCoords(item)}` : ''
      lines.push(`- ${placeTitle(item)}${category}${coords}`)
      addPlaceParts(lines, item, {
        source: settings.realFavoriteSource,
        wiki: settings.realFavoriteWiki,
        note: settings.realFavoriteNote,
      }, '  ')
    }
  }
  const pinned = new Map<string, { place: Place; parts: Partial<Record<RealPlacePart, boolean>> }>()
  for (const { place: selected, part } of realPinnedParts()) {
    const key = placeKey(selected)
    if (place && placeKey(place) === key) continue
    if (realPartAutomatic(selected, part, state, settings, nearby, hidden)) continue
    const entry = pinned.get(key) ?? { place: selected, parts: {} }
    entry.parts[part] = true
    pinned.set(key, entry)
  }
  const details: string[] = []
  for (const entry of pinned.values()) {
    const parts: string[] = []
    addPlaceParts(parts, entry.place, entry.parts, '  ')
    if (parts.length) details.push(`- ${placeTitle(entry.place)}`, ...parts)
  }
  if (details.length) lines.push('Selected place details:', ...details)
  addWikiStars(lines, state.stars)
  if (extras?.tail?.length) lines.push(...extras.tail)
  return lines.length > 1 ? [...lines, '[/SCENE MAP]'].join('\n') : ''
}
