/**
 * Overlay file formats (0.14.0). One registry entry per format, shaped like a loaders.gl
 * loader object: id, name, extensions, a content test and a parse function. Every format is
 * read by an existing library and ends up as GeoJSON features; the rest of the overlay code
 * (field step, storage, drawing, AI) only ever sees those features. The stored file is the
 * original, unchanged.
 */
import { gpx, kml } from '@tmcw/togeojson'
import { deserialize as deserializeFgb } from 'flatgeobuf/lib/mjs/geojson.js'
import { parseZip as parseShapefileZip } from 'shpjs'
import { feature as topoFeature } from 'topojson-client'
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import type { Topology } from 'topojson-specification'
import { readZip } from './layer-zip'

/** One layer read from a file. Formats holding several layers (TopoJSON objects, several
 * shapefiles in one zip) return one part each; `part` names it so it can be read again. */
export type FormatPart = { part?: string; features: Feature[] }

export type OverlayFormat = {
  id: string
  name: string
  extensions: string[]
  /** Content check on the start of the file, for files without a telling extension. */
  test?: (head: string, bytes: Uint8Array) => boolean
  /** Is a zip with these entry paths one file of this format (e.g. a zipped shapefile)? */
  zipped?: (paths: string[]) => boolean
  parse: (blob: Blob) => Promise<FormatPart[]>
}

function xmlDocument(text: string): Document {
  const Parser = (globalThis as { DOMParser?: typeof DOMParser }).DOMParser
  if (!Parser) throw new Error('当前环境不能解析 XML')
  return new Parser().parseFromString(text, 'text/xml')
}

const extensionOf = (name: string) => name.split('.').pop()?.toLowerCase() ?? ''

async function parseKmlText(text: string): Promise<FormatPart[]> {
  return [{ features: kml(xmlDocument(text)).features as Feature[] }]
}

/** The format registry. JSON-based formats are told apart by content (see `test`). */
export const OVERLAY_FORMATS: OverlayFormat[] = [
  {
    id: 'kml',
    name: 'KML',
    extensions: ['kml'],
    test: (head) => /<kml[\s>]/i.test(head),
    parse: async (blob) => parseKmlText(await blob.text()),
  },
  {
    id: 'kmz',
    name: 'KMZ',
    extensions: ['kmz'],
    parse: async (blob) => {
      const entries = await readZip(blob, { shouldRead: (path) => extensionOf(path) === 'kml' })
      const doc = entries.find((entry) => /(^|\/)doc\.kml$/i.test(entry.path)) ?? entries.find((entry) => extensionOf(entry.path) === 'kml')
      if (!doc) throw new Error('KMZ 里没有 .kml 文件')
      return parseKmlText(await doc.blob.text())
    },
  },
  {
    id: 'gpx',
    name: 'GPX',
    extensions: ['gpx'],
    test: (head) => /<gpx[\s>]/i.test(head),
    parse: async (blob) => [{ features: gpx(xmlDocument(await blob.text())).features as Feature[] }],
  },
  {
    id: 'shapefile',
    name: 'Shapefile',
    extensions: [],
    zipped: (paths) => paths.some((path) => extensionOf(path) === 'shp'),
    parse: async (blob) => {
      const result = (await parseShapefileZip(await blob.arrayBuffer())) as (FeatureCollection & { fileName?: string }) | Array<FeatureCollection & { fileName?: string }>
      const collections = Array.isArray(result) ? result : [result]
      return collections.map((collection) => ({ part: collections.length > 1 ? collection.fileName : undefined, features: collection.features }))
    },
  },
  {
    id: 'flatgeobuf',
    name: 'FlatGeobuf',
    extensions: ['fgb'],
    test: (_head, bytes) => bytes[0] === 0x66 && bytes[1] === 0x67 && bytes[2] === 0x62,
    parse: async (blob) => {
      const features: Feature[] = []
      for await (const item of deserializeFgb(new Uint8Array(await blob.arrayBuffer()))) features.push(item as unknown as Feature)
      return [{ features }]
    },
  },
  {
    id: 'topojson',
    name: 'TopoJSON',
    extensions: ['topojson'],
    test: (head) => /"type"\s*:\s*"Topology"/.test(head),
    parse: async (blob) => {
      const topology = JSON.parse(await blob.text()) as Topology
      if (topology.type !== 'Topology' || !topology.objects) throw new Error('不是 TopoJSON：没有 Topology / objects')
      const names = Object.keys(topology.objects)
      return names.map((name) => {
        const result = topoFeature(topology, topology.objects[name]) as FeatureCollection | Feature
        const features = result.type === 'FeatureCollection' ? result.features : [result]
        return { part: names.length > 1 ? name : undefined, features }
      })
    },
  },
]

/** CSV and GeoJSON keep their own readers (overlay-read.ts); they are listed for detection. */
export const TABLE_FORMATS = [
  { id: 'csv', name: 'CSV / TSV', extensions: ['csv', 'tsv', 'txt'] },
  { id: 'geojson', name: 'GeoJSON', extensions: ['geojson', 'json'] },
] as const

/** Every file name extension the import accepts, for the file picker and messages. */
export function acceptedExtensions(): string[] {
  return [
    ...TABLE_FORMATS.flatMap((format) => format.extensions),
    ...OVERLAY_FORMATS.flatMap((format) => format.extensions),
    'zip',
    'shp', 'dbf', 'shx', 'prj', 'cpg',
  ]
}

export function formatById(id: string): OverlayFormat | undefined {
  return OVERLAY_FORMATS.find((format) => format.id === id)
}

const HEAD_BYTES = 2048

/**
 * Which format a file is: by extension first, then by content. JSON files are checked
 * for TopoJSON before falling back to GeoJSON.
 */
export async function detectFormat(name: string, blob: Blob): Promise<string | undefined> {
  const extension = extensionOf(name)
  const bytes = new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer())
  const head = new TextDecoder().decode(bytes)
  const byExtension = OVERLAY_FORMATS.find((format) => format.extensions.includes(extension))
  if (byExtension) return byExtension.id
  if (extension === 'json' || extension === 'geojson') {
    if (OVERLAY_FORMATS.find((format) => format.id === 'topojson')!.test!(head, bytes)) return 'topojson'
    return 'geojson'
  }
  if (TABLE_FORMATS[0].extensions.includes(extension as 'csv')) return 'csv'
  return OVERLAY_FORMATS.find((format) => format.test?.(head, bytes))?.id
}

/** Is this zip one file of a zipped format (rather than a folder of files)? */
export function zippedFormat(paths: string[]): string | undefined {
  return OVERLAY_FORMATS.find((format) => format.zipped?.(paths))?.id
}

const SHAPEFILE_PARTS = ['shp', 'shx', 'dbf', 'prj', 'cpg']

/** Loose shapefile parts picked together, grouped by base name. */
export function shapefileGroups<T extends { name: string }>(items: T[]): Array<{ base: string; parts: T[] }> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const extension = extensionOf(item.name)
    if (!SHAPEFILE_PARTS.includes(extension)) continue
    const base = item.name.slice(0, -(extension.length + 1))
    groups.set(base, [...(groups.get(base) ?? []), item])
  }
  return [...groups].filter(([, parts]) => parts.some((part) => extensionOf(part.name) === 'shp')).map(([base, parts]) => ({ base, parts }))
}

export function isShapefilePart(name: string): boolean {
  return SHAPEFILE_PARTS.includes(extensionOf(name))
}

/**
 * Flatten one level of nested attributes so they become columns: a value that is a plain
 * object of simple values (KML `timespan: {begin, end}`) becomes `timespan.begin`,
 * `timespan.end`. Anything more complex (arrays, deeper objects) is kept as it is.
 */
export function flattenProps(props: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const entries = Object.entries(value as Record<string, unknown>)
      if (entries.length && entries.every(([, inner]) => inner === null || ['string', 'number', 'boolean'].includes(typeof inner))) {
        for (const [inner, innerValue] of entries) out[`${key}.${inner}`] = innerValue
        continue
      }
    }
    out[key] = value
  }
  return out
}

export type { Geometry }
