/**
 * Map features and detail records share the same lookup target.
 */
import type { MapGeoJSONFeature } from 'maplibre-gl'
import { displayValue, recordTitle } from './overlay-fields'
import { placeKey } from './geo'
import { overlayNoteKey, type OverlayRecord, type OverlaySpec } from './overlay-types'
import type { LookupTarget } from './retrieval-types'
import { wikidataIdOf, wikipediaPageOf } from './retrieval-wikidata'
import type { Place } from './types'

/** Attribute names that carry an entry link when no column was chosen (OSM tags, common exports). */
const WIKIDATA_KEYS = /^(wikidata|wikidata[._\s-]?id|qid|wd[._-]?id|item)$/i
const WIKIPEDIA_KEYS = /^(wikipedia|wiki|wikipedia[._\s-]?(url|link|title))$/i

function linksOf(props: Record<string, unknown>, column?: string): Pick<LookupTarget, 'wikidata' | 'wikipedia'> {
  const chosen = column ? props[column] : undefined
  const wikidata = wikidataIdOf(chosen) ?? Object.entries(props).map(([key, value]) => (WIKIDATA_KEYS.test(key) ? wikidataIdOf(value) : undefined)).find(Boolean)
  const wikipediaCell = (chosen !== undefined && wikipediaPageOf(chosen) ? chosen : undefined)
    ?? Object.entries(props).find(([key, value]) => WIKIPEDIA_KEYS.test(key) && wikipediaPageOf(value))?.[1]
  return {
    ...(wikidata ? { wikidata } : {}),
    ...(typeof wikipediaCell === 'string' ? { wikipedia: wikipediaCell } : {}),
  }
}

/** A real-map place (OSM POI, reverse-geocoded point). */
export function placeTarget(place: Place): LookupTarget {
  const props: Record<string, unknown> = { ...(place.tags ?? {}), ...(place.category ? { category: place.category } : {}) }
  return {
    key: `real:${place.id}`,
    noteKey: `place:${placeKey(place)}`,
    source: 'real',
    layer: '现实地图',
    label: place.nameZh || place.name,
    lat: place.lat,
    lng: place.lng,
    props,
    localRows: [place.category ? { kind: '现实资料', propLabel: '类型', value: place.category } : undefined,
      place.address ? { kind: '现实资料', propLabel: '地址', value: place.address } : undefined]
      .filter((row): row is NonNullable<typeof row> => !!row),
    ...linksOf(props),
  }
}

/** An overlay record. Points use their own position, other shapes the click position. */
export function recordTarget(spec: OverlaySpec, record: OverlayRecord, click: { lat: number; lng: number }): LookupTarget {
  const coordinates = record.geometry
  const point = coordinates?.type === 'Point' ? coordinates.coordinates
    : coordinates?.type === 'LineString' ? coordinates.coordinates[0]
      : coordinates?.type === 'MultiLineString' ? coordinates.coordinates[0]?.[0] : undefined
  const name = spec.fields.name ? record.props[spec.fields.name] : undefined
  return {
    key: `overlay:${spec.id}:${record.key}`,
    noteKey: overlayNoteKey(spec, record),
    source: 'overlay',
    layer: spec.name,
    label: name !== undefined && name !== null && name !== '' ? displayValue(name) : recordTitle(spec, record),
    lat: point ? point[1] : click.lat,
    lng: point ? point[0] : click.lng,
    props: record.props,
    ...linksOf(record.props, spec.fields.wikidata),
  }
}

/** Base-map layers named for people (OpenMapTiles source-layer ids); others show their own id. */
const BASE_LAYER_NAMES: Record<string, string> = {
  place: '地名', poi: '地点', water_name: '水体', waterway: '河流', transportation_name: '道路',
  mountain_peak: '山峰', park: '公园', aerodrome_label: '机场', housenumber: '门牌', landuse: '用地', landcover: '地表',
}

/** A labelled base-map feature under the click. */
export function baseTarget(feature: MapGeoJSONFeature, click: { lat: number; lng: number }, langs: string[]): LookupTarget | undefined {
  const props = (feature.properties ?? {}) as Record<string, unknown>
  const label = [...langs.map((lang) => props[`name:${lang}`]), props.name, props['name:latin'], props['name:en']]
    .find((value): value is string => typeof value === 'string' && !!value.trim())
  if (!label) return undefined
  const sourceLayer = feature.sourceLayer ?? feature.layer.id
  const point = feature.geometry.type === 'Point' ? feature.geometry.coordinates : undefined
  return {
    key: `base:${sourceLayer}:${feature.id ?? label}`,
    source: 'base',
    layer: `底图 · ${BASE_LAYER_NAMES[sourceLayer] ?? sourceLayer}`,
    label,
    lat: point ? point[1] : click.lat,
    lng: point ? point[0] : click.lng,
    props,
    ...linksOf(props),
  }
}

/** One entry per thing: the same label on the same layer counts once. */
export function uniqueTargets(targets: LookupTarget[]): LookupTarget[] {
  const seen = new Set<string>()
  return targets.filter((target) => {
    const key = `${target.layer}|${target.label}`
    if (seen.has(key) || seen.has(target.key)) return false
    seen.add(key)
    seen.add(target.key)
    return true
  })
}
