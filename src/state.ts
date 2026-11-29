import { validRealRoute } from './real-itinerary'
import { flushGlobalNotes } from './notes-store'
import {
  layerPositionChatKey,
  saveStoredRealPosition,
  storedRealPosition,
} from './layer-positions'
import type { MapState, RouteItinerary, StContext } from './types'

function validItinerary(raw: unknown): RouteItinerary | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Partial<RouteItinerary>
  const from = value.from
  const to = value.to
  if (
    !from ||
    !to ||
    typeof from.name !== 'string' ||
    typeof to.name !== 'string' ||
    !Number.isFinite(from.lat) ||
    !Number.isFinite(from.lng) ||
    !Number.isFinite(to.lat) ||
    !Number.isFinite(to.lng)
  ) {
    return undefined
  }
  const steps = Array.isArray(value.steps)
    ? value.steps
        .filter(
          (step) =>
            step &&
            typeof step.instruction === 'string' &&
            Number.isFinite(step.distance) &&
            Number.isFinite(step.duration),
        )
        .slice(0, 40)
        .map((step) => ({
          instruction: step.instruction,
          name: typeof step.name === 'string' ? step.name : undefined,
          road: typeof step.road === 'string' ? step.road : undefined,
          distance: step.distance,
          duration: step.duration,
          pois: Array.isArray(step.pois)
            ? step.pois
                .filter(
                  (poi) =>
                    poi &&
                    typeof poi.id === 'string' &&
                    typeof poi.name === 'string' &&
                    Number.isFinite(poi.lat) &&
                    Number.isFinite(poi.lng),
                )
                .slice(0, 30)
                .map((poi) => ({
                  id: poi.id,
                  name: poi.name,
                  nameZh: typeof poi.nameZh === 'string' ? poi.nameZh : undefined,
                  category: typeof poi.category === 'string' ? poi.category : undefined,
                  address: typeof poi.address === 'string' ? poi.address : undefined,
                  lat: poi.lat,
                  lng: poi.lng,
                  distanceM: typeof poi.distanceM === 'number' ? poi.distanceM : undefined,
                  alongM: typeof poi.alongM === 'number' ? poi.alongM : undefined,
                  cuisine: typeof poi.cuisine === 'string' ? poi.cuisine : undefined,
                  openingHours: typeof poi.openingHours === 'string' ? poi.openingHours : undefined,
                }))
            : [],
        }))
    : []
  return {
    from: {
      id: typeof from.id === 'string' ? from.id : undefined,
      name: from.name,
      lat: from.lat,
      lng: from.lng,
    },
    to: {
      id: typeof to.id === 'string' ? to.id : undefined,
      name: to.name,
      lat: to.lat,
      lng: to.lng,
    },
    distance: Number.isFinite(value.distance) ? Number(value.distance) : 0,
    duration: Number.isFinite(value.duration) ? Number(value.duration) : 0,
    profile:
      value.profile === 'driving' || value.profile === 'transit' || value.profile === 'foot'
        ? value.profile
        : 'foot',
    steps,
    fallback: Boolean(value.fallback),
    plan: validRealRoute(value.plan),
    progress: typeof value.progress === 'number' && Number.isFinite(value.progress)
      ? Math.max(0, Math.min(1, value.progress))
      : undefined,
    showToAI: Boolean(value.showToAI),
    updatedAt: Number.isFinite(value.updatedAt) ? Number(value.updatedAt) : Date.now(),
  }
}

export const DEFAULT_STATE: MapState = {
  version: 1,
  enabled: true,
  center: { lat: 35.6595, lng: 139.7005 },
  zoom: 14,
  nearby: [],
  wiki: [],
  stars: [],
  savedPlaces: [],
  placeNotes: {},
  poiBriefs: [],
  poiAllToAI: false,
  updatedAt: Date.now(),
}

export function loadState(ctx: StContext): MapState {
  const base = structuredClone(DEFAULT_STATE)
  const raw = ctx.chatMetadata?.['tavern-map']
  const fallback = storedRealPosition(ctx)
  if (!raw || typeof raw !== 'object' || (raw as MapState).version !== 1) {
    if (fallback) {
      base.center = { lat: fallback.lat, lng: fallback.lng }
      if (fallback.zoom != null) base.zoom = fallback.zoom
      base.centerUpdatedAt = fallback.updatedAt
    }
    return base
  }

  const value = raw as Partial<MapState>
  const useFallback = Boolean(
    fallback &&
      (layerPositionChatKey(ctx) === 'default' ||
        (fallback.updatedAt ?? 0) > (value.centerUpdatedAt ?? value.updatedAt ?? 0)),
  )
  const center = useFallback ? fallback : value.center
  return {
    ...base,
    ...value,
    enabled: typeof value.enabled === 'boolean' ? value.enabled : base.enabled,
    center:
      center && Number.isFinite(center.lat) && Number.isFinite(center.lng)
        ? { lat: center.lat, lng: center.lng }
        : base.center,
    zoom:
      useFallback && fallback?.zoom != null
        ? fallback.zoom
        : typeof value.zoom === 'number' && Number.isFinite(value.zoom)
          ? value.zoom
          : base.zoom,
    centerUpdatedAt: useFallback
      ? fallback?.updatedAt
      : typeof value.centerUpdatedAt === 'number' && Number.isFinite(value.centerUpdatedAt)
        ? value.centerUpdatedAt
        : undefined,
    place:
      value.place && typeof value.place.name === 'string' && Number.isFinite(value.place.lat) && Number.isFinite(value.place.lng)
        ? value.place
        : undefined,
    nearby: Array.isArray(value.nearby)
      ? value.nearby.filter(
          (place) => place && typeof place.name === 'string' && Number.isFinite(place.lat) && Number.isFinite(place.lng),
        )
      : [],
    wiki: Array.isArray(value.wiki)
      ? value.wiki
          .filter(
            (candidate) =>
              candidate &&
              typeof candidate.title === 'string' &&
              Number.isFinite(candidate.pageId) &&
              Number.isFinite(candidate.dist),
          )
          .map((candidate) => ({
            ...candidate,
            lang: typeof candidate.lang === 'string' ? candidate.lang : 'en',
          }))
      : [],
    stars: Array.isArray(value.stars)
      ? value.stars
          .filter((page) => page && typeof page.title === 'string')
          .map((page) => {
            const lang = typeof page.lang === 'string' ? page.lang : 'en'
            const pageId = Number.isFinite(Number(page.pageId)) ? Number(page.pageId) : 0
            return {
              ...page,
              pageId,
              lang,
              note: typeof page.note === 'string' ? page.note : '',
              savedAt: typeof page.savedAt === 'number' ? page.savedAt : Date.now(),
              contextMode: page.contextMode === 'full' ? 'full' : 'intro',
              fullText: typeof page.fullText === 'string' ? page.fullText : undefined,
              aiLang: typeof page.aiLang === 'string' ? page.aiLang : undefined,
              aiTitle: typeof page.aiTitle === 'string' ? page.aiTitle : undefined,
              aiExtract: typeof page.aiExtract === 'string' ? page.aiExtract : undefined,
              aiFullText: typeof page.aiFullText === 'string' ? page.aiFullText : undefined,
              extract: typeof page.extract === 'string' ? page.extract : '',
              url:
                typeof page.url === 'string'
                  ? page.url
                  : `https://${lang}.wikipedia.org/?curid=${pageId}`,
            }
          })
      : [],
    savedPlaces: Array.isArray(value.savedPlaces)
      ? value.savedPlaces
          .filter(
            (place) =>
              place && typeof place.name === 'string' && Number.isFinite(place.lat) && Number.isFinite(place.lng),
          )
          .map((place) => ({
            ...place,
            note: typeof place.note === 'string' ? place.note : '',
            savedAt: typeof place.savedAt === 'number' ? place.savedAt : Date.now(),
          }))
      : [],
    placeNotes:
      value.placeNotes && typeof value.placeNotes === 'object'
        ? Object.fromEntries(
            Object.entries(value.placeNotes)
              .filter(
                ([key, note]) =>
                  typeof key === 'string' &&
                  note &&
                  typeof note === 'object' &&
                  typeof (note as { note?: unknown }).note === 'string' &&
                  typeof (note as { name?: unknown }).name === 'string' &&
                  Number.isFinite((note as { lat?: unknown }).lat) &&
                  Number.isFinite((note as { lng?: unknown }).lng),
              )
              .map(([key, note]) => {
                const value = note as {
                  note: string
                  name: string
                  nameZh?: unknown
                  lat: number
                  lng: number
                  updatedAt?: unknown
                }
                return [
                  key,
                  {
                    note: value.note,
                    name: value.name,
                    nameZh: typeof value.nameZh === 'string' ? value.nameZh : undefined,
                    lat: value.lat,
                    lng: value.lng,
                    updatedAt:
                      typeof value.updatedAt === 'number' ? value.updatedAt : Date.now(),
                  },
                ]
              }),
          )
        : {},
    poiBriefs: Array.isArray(value.poiBriefs)
      ? value.poiBriefs
          .filter(
            (brief) =>
              brief && typeof brief.id === 'string' && typeof brief.name === 'string',
          )
          .map((brief) => ({
            id: brief.id,
            name: brief.name,
            nameZh: typeof brief.nameZh === 'string' ? brief.nameZh : undefined,
            category: typeof brief.category === 'string' ? brief.category : undefined,
            address: typeof brief.address === 'string' ? brief.address : undefined,
            distanceM: typeof brief.distanceM === 'number' ? brief.distanceM : undefined,
            cuisine: typeof brief.cuisine === 'string' ? brief.cuisine : undefined,
            openingHours: typeof brief.openingHours === 'string' ? brief.openingHours : undefined,
            addedAt: typeof brief.addedAt === 'number' ? brief.addedAt : Date.now(),
          }))
      : [],
    poiAllToAI: typeof value.poiAllToAI === 'boolean' ? value.poiAllToAI : false,
    view:
      value.view &&
      value.view.center &&
      Number.isFinite(value.view.center.lat) &&
      Number.isFinite(value.view.center.lng) &&
      typeof value.view.zoom === 'number' &&
      Number.isFinite(value.view.zoom)
        ? {
            center: { lat: value.view.center.lat, lng: value.view.center.lng },
            zoom: value.view.zoom,
          }
        : undefined,
    lastMapMode:
      value.lastMapMode === 'layer' || value.lastMapMode === 'real'
        ? value.lastMapMode
        : undefined,
    lastTab:
      value.lastTab === 'nearby' ||
      value.lastTab === 'wiki' ||
      value.lastTab === 'saved' ||
      value.lastTab === 'lookup' ||
      value.lastTab === 'route'
        ? value.lastTab
        : undefined,
    lastWiki:
      value.lastWiki &&
      typeof value.lastWiki.lang === 'string' &&
      typeof value.lastWiki.title === 'string' &&
      Number.isFinite(value.lastWiki.pageId)
        ? {
            lang: value.lastWiki.lang,
            pageId: value.lastWiki.pageId,
            title: value.lastWiki.title,
            lat: typeof value.lastWiki.lat === 'number' ? value.lastWiki.lat : undefined,
            lng: typeof value.lastWiki.lng === 'number' ? value.lastWiki.lng : undefined,
          }
        : undefined,
    lastWikiMode:
      value.lastWikiMode === 'intro' || value.lastWikiMode === 'full' ? value.lastWikiMode : undefined,
    wikiOpen: typeof value.wikiOpen === 'boolean' ? value.wikiOpen : undefined,
    itinerary: validItinerary(value.itinerary),
    routeDraft: validRealRoute(value.routeDraft),
    positionCleared: value.positionCleared === true,
    viewedPlace: value.viewedPlace && typeof value.viewedPlace.name === 'string' &&
      Number.isFinite(value.viewedPlace.lat) && Number.isFinite(value.viewedPlace.lng)
      ? value.viewedPlace
      : undefined,
  }
}

export function saveState(ctx: StContext, state: MapState): void {
  state.updatedAt = Date.now()
  if (state.centerUpdatedAt) {
    saveStoredRealPosition(ctx, {
      lat: state.center.lat,
      lng: state.center.lng,
      zoom: state.zoom,
      updatedAt: state.centerUpdatedAt,
    })
  }
  if (!ctx.chatMetadata) return
  // Notes are global; do not copy them into the chat file.
  ctx.chatMetadata['tavern-map'] = {
    ...state,
    placeNotes: {},
    savedPlaces: [],
    poiBriefs: [],
    poiAllToAI: false,
    stars: [],
  }
  void flushGlobalNotes()
  if (ctx.saveMetadata) {
    try {
      const result = ctx.saveMetadata()
      if (result && typeof result.catch === 'function') void result.catch(() => undefined)
    } catch {
      ctx.saveMetadataDebounced?.()
    }
  } else {
    ctx.saveMetadataDebounced?.()
  }
}
