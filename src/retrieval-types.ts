/**
 * Unified data retrieval (0.16.0). Click anything shown on the map, work out which
 * database entry it is, then run the selected lookup preset against that database.
 *
 * A preset is data, never code: built-in presets ship as JSON files (src/presets) in the
 * same shape a user exports. SPARQL presets are Wikidata Query Service queries carrying
 * the official `#TEMPLATE=` comment; their variables take their values from BIND(… AS ?var)
 * lines that the plugin rewrites before running (the WDQS Query Helper does the same).
 */
import type { OverlayTimeSpan } from './overlay-types'

/** Something under the click: a real-map place, an overlay record or a base-map label. */
export type LookupTarget = {
  /** Stable within one click: `${source}:${layer}:${id}`. */
  key: string
  source: 'real' | 'overlay' | 'base'
  /** Layer name shown in "这里有". */
  layer: string
  label: string
  lat: number
  lng: number
  /** Every attribute the thing carries (OSM tags, overlay columns, tile properties). */
  props: Record<string, unknown>
  /** Wikidata id written in the data itself (OSM `wikidata`, an overlay id column). */
  wikidata?: string
  /** Wikipedia link written in the data (OSM `wikipedia` = "lang:Title", or a URL). */
  wikipedia?: string
  /** lat/lng is only where the user clicked, not the thing's own place (a hand-named entry). */
  approximate?: boolean
  localRows?: LookupRow[]
  noteKey?: string
  sourceLinks?: LookupLink[]
}

/** Where a query variable takes its value from (the registry is VARIABLE_SOURCES). */
export type LookupVarSource =
  | 'target.id'
  | 'target.name'
  | 'target.coord'
  | 'view.sw'
  | 'view.ne'
  | 'position'
  | 'radius'
  | 'time.from'
  | 'time.to'

/**
 * Time of a preset. `timeline` follows the overlay time bar while a timed overlay is shown,
 * otherwise uses `fallback` (null = no limit). `fixed` always uses `fixed`.
 */
export type LookupTimeRule = {
  follow: 'timeline' | 'fixed'
  fallback?: OverlayTimeSpan | null
  fixed?: OverlayTimeSpan | null
}

/** How results are shown (registry: LOOKUP_BLOCKS). */
export type LookupBlock = 'summary' | 'facts' | 'list' | 'count'

/**
 * sparql – a WDQS query (vars bound through BIND lines);
 * entity – listed properties of the entry, read from the entity API (not rate-limited like WDQS);
 * links  – web addresses filled with the target's name / id / coordinates (QGIS "open URL" action).
 */
export type LookupPresetKind = 'sparql' | 'entity' | 'links'

/** entity: the target itself is needed; any: a name is enough; area: only view / position / time. */
export type LookupAppliesTo = 'entity' | 'any' | 'area'

export type LookupLink = { label: string; url: string }

/**
 * Searching an area (the 【检索】 tab): which entries in the circle / view the list keeps
 * (registry AREA_FILTERS). all – every entry with coordinates; any – entries that have at
 * least one of `properties`; value – entries whose `property` has a value (one of `values`
 * when given).
 */
export type LookupAreaRule =
  | { keep: 'all' }
  | { keep: 'any'; properties: string[] }
  | { keep: 'value'; property: string; values?: string[] }

/**
 * Filter tags of the area list (registry LIST_GROUPINGS): the values of a property
 * ("是什么"), the century of a date property ("建立年代"), or the distance.
 */
export type LookupListTags =
  | { by: 'value'; property: string }
  | { by: 'century'; property: string }
  | { by: 'distance' }

/** A named group of properties, the tags of an entity preset's result. */
export type LookupSection = { label: string; properties: string[] }

/**
 * Filter tags of one entry's result (registry RESULT_GROUPINGS): the preset's property
 * sections, the values of a result column (a query's `kind`), or none.
 */
export type LookupResultTags =
  | { by: 'none' }
  | { by: 'sections'; sections: LookupSection[] }
  | { by: 'column'; column: string }

export type LookupPreset = {
  id: string
  name: string
  /** Shipped with the plugin (cannot be deleted; an edited copy can be reset). */
  builtin?: boolean
  appliesTo: LookupAppliesTo
  kind: LookupPresetKind
  /** sparql: the query, starting with its `#TEMPLATE={…}` line. */
  query?: string
  /** Also read dated statements about the selected place from the entity API. */
  includePlaceHistory?: boolean
  /** sparql: value source of each BIND variable, e.g. { "?item": "target.id" }. */
  vars?: Record<string, LookupVarSource>
  /** entity: property ids in display order. */
  properties?: string[]
  /** entity / links: the plain-language sentence (`?item` stands for the target). */
  template?: string
  links?: LookupLink[]
  time: LookupTimeRule
  blocks: LookupBlock[]
  /** One AI line per result row, `{column}` placeholders (same syntax as overlay AI lines). */
  ai: string
  /** Area search: entries kept (missing = all). */
  area?: LookupAreaRule
  /** Area search: list tags (missing = by "是什么" P31). */
  listTags?: LookupListTags
  /** One entry: result tags (missing = none). */
  resultTags?: LookupResultTags
}

/** An entry found in an area, with the claims the area rules and tags read. */
export type LookupAreaEntry = {
  id: string
  label: string
  description?: string
  lat: number
  lng: number
  /** Metres from the area's centre. */
  dist: number
  /** Simplified main values per property: item ids, dates (astronomical) or text. */
  claims: Record<string, string[]>
  target?: LookupTarget
  wikipedia?: string
  span?: OverlayTimeSpan
  evidence?: OverlayTimeSpan[]
  rows?: LookupRow[]
}

/** Where an area search looks: around a point, or inside the map view. */
export type LookupArea =
  | { kind: 'circle'; lat: number; lng: number; radiusM: number }
  | { kind: 'view'; west: number; south: number; east: number; north: number }

/** One result row with every column flattened to text: `value` = id, `valueLabel` = its name. */
export type LookupRow = Record<string, string>

export type LookupEntity = {
  id: string
  label?: string
  description?: string
  /** Sitelink of the first wiki language that has one. */
  wiki?: { lang: string; title: string }
  coord?: [lng: number, lat: number]
}

export type LookupResult = {
  presetId: string
  presetName: string
  target: LookupTarget
  entity?: LookupEntity
  /** Wikipedia intro of the entity, when the preset shows a summary. */
  summary?: string
  columns: string[]
  rows: LookupRow[]
  links?: LookupLink[]
  /** Time span the query ran with (null = no limit). */
  time: OverlayTimeSpan | null
  /** The query text that ran (sparql presets), kept for "变成叠加层" and "打开 Wikidata". */
  query?: string
  warning?: string
  fetchedAt: number
}

/** A result picked for the AI: the lines are kept as text so the block survives reloads. */
export type LookupPick = {
  key: string
  preset: string
  target: string
  time?: string
  window?: string
  scopeKey?: string
  recordKey?: string
  fromArea?: boolean
  targetId?: string
  lines: string[]
}

/** File marker of an exported preset. */
export const PRESET_FILE_KEY = 'tavernMapLookupPreset'
export const PRESET_FILE_VERSION = 1
