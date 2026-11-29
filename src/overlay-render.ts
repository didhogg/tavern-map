/**
 * Draw overlays on the real map. One GeoJSON source per layer (`tm-ov-<id>`); layers sit
 * above the base map and below the extension's own `tm-` layers (radius, POI, route).
 * Heatmap → circles at high zoom follows MapLibre's "Create a heatmap layer" example.
 */
import type { Feature, FeatureCollection } from 'geojson'
import type { ExpressionSpecification, GeoJSONSource, Map as MapLibreMap, PointLike } from 'maplibre-gl'
import { colorFor } from './layer-import'
import { isEmptyValue } from './overlay-detect'
import { recordTitle } from './overlay-fields'
import type { OverlayRecord, OverlaySpec } from './overlay-types'

const PREFIX = 'tm-ov-'
const POINT_FILTER: ExpressionSpecification = ['==', ['geometry-type'], 'Point']
const LINE_FILTER: ExpressionSpecification = ['in', ['geometry-type'], ['literal', ['LineString', 'Polygon']]]
const FILL_FILTER: ExpressionSpecification = ['==', ['geometry-type'], 'Polygon']
const PARTS = ['fill', 'line', 'heat', 'point', 'label'] as const
type Part = (typeof PARTS)[number]

export const overlaySourceId = (id: string) => `${PREFIX}${id}`
const layerId = (id: string, part: Part) => `${PREFIX}${id}-${part}`

export function overlayIdOfLayer(layer: string): string | undefined {
  if (!layer.startsWith(PREFIX)) return undefined
  const rest = layer.slice(PREFIX.length)
  const dash = rest.lastIndexOf('-')
  return dash > 0 ? rest.slice(0, dash) : undefined
}

/**
 * Category → colour. Colours are handed out in order of first appearance and never
 * change afterwards, so an online layer's colours stay put while tiles arrive.
 */
export function assignCategoryColors(known: Map<string, string>, spec: OverlaySpec, records: OverlayRecord[]): Map<string, string> {
  const field = spec.fields.category
  if (!field) return known
  for (const record of records) {
    const raw = record.props[field]
    const value = isEmptyValue(raw) ? '' : String(raw)
    if (!known.has(value)) known.set(value, colorFor(known.size))
  }
  return known
}

export function overlayFeatures(spec: OverlaySpec, records: OverlayRecord[]): FeatureCollection {
  const category = spec.fields.category
  const weight = spec.fields.weight
  const features: Feature[] = []
  for (const record of records) {
    if (!record.geometry) continue
    const raw = category ? record.props[category] : undefined
    const w = weight ? Number(record.props[weight]) : 1
    features.push({
      type: 'Feature',
      geometry: record.geometry,
      properties: {
        _k: record.key,
        _c: isEmptyValue(raw) ? '' : String(raw),
        _w: Number.isFinite(w) ? w : 0,
        ...(spec.display.labels ? { _t: recordTitle(spec, record) } : {}),
      },
    })
  }
  return { type: 'FeatureCollection', features }
}

function colorExpression(colors: Array<[string, string]>): ExpressionSpecification | string {
  if (!colors.length) return colorFor(2)
  return ['match', ['get', '_c'], ...colors.flat(), '#9e9e9e'] as unknown as ExpressionSpecification
}

export class OverlayRenderer {
  private hiddenBase = new Map<string, 'visible' | 'none'>()
  private showOverlays = true
  private colors = new Map<string, Map<string, string>>()
  private styled = new Map<string, string>()

  private readonly getMap: () => MapLibreMap | null

  constructor(getMap: () => MapLibreMap | null) {
    this.getMap = getMap
  }

  private map(): MapLibreMap | null {
    const map = this.getMap()
    if (!map) return null
    try {
      return map.getStyle()?.layers ? map : null
    } catch {
      return null
    }
  }

  /** Legend of a layer: category → colour as currently drawn. */
  legend(id: string): Array<[string, string]> {
    return [...(this.colors.get(id) ?? new Map<string, string>())]
  }

  /** The style was replaced: every source and layer is gone. */
  styleReset(): void {
    this.styled.clear()
    this.hiddenBase.clear()
  }

  /** First extension layer that is not an overlay: overlays go below it. */
  private beforeId(map: MapLibreMap): string | undefined {
    return map.getStyle().layers.find((layer) => layer.id.startsWith('tm-') && !layer.id.startsWith(PREFIX))?.id
  }

  render(spec: OverlaySpec, records: OverlayRecord[], visible: boolean): void {
    const map = this.map()
    if (!map) return
    const sourceId = overlaySourceId(spec.id)
    const data = overlayFeatures(spec, records)
    const source = map.getSource(sourceId) as GeoJSONSource | undefined
    if (source) source.setData(data)
    else {
      map.addSource(sourceId, { type: 'geojson', data })
      this.styled.delete(spec.id)
    }
    const known = assignCategoryColors(this.colors.get(spec.id) ?? new Map<string, string>(), spec, records)
    this.colors.set(spec.id, known)
    const colors = [...known]
    const maxWeight = spec.fields.weight
      ? Math.max(1, ...data.features.map((feature) => Number(feature.properties?._w) || 0))
      : 1
    const signature = JSON.stringify([spec.display.mode, spec.display.opacity, spec.display.heatRadius, spec.display.labels, spec.fields.category, spec.fields.weight, colors.length, maxWeight])
    if (this.styled.get(spec.id) !== signature || !map.getLayer(layerId(spec.id, 'point'))) {
      this.ensureLayers(map, spec, colors, maxWeight)
      this.styled.set(spec.id, signature)
    }
    this.setVisible(spec.id, visible && this.showOverlays)
  }

  private ensureLayers(map: MapLibreMap, spec: OverlaySpec, colors: Array<[string, string]>, maxWeight: number): void {
    const sourceId = overlaySourceId(spec.id)
    const before = this.beforeId(map)
    const opacity = spec.display.opacity
    const color = colorExpression(colors)
    const mode = spec.display.mode
    const wanted = new Set<Part>(['fill', 'line', 'point'])
    if (mode === 'heat') wanted.add('heat')
    if (spec.display.labels) wanted.add('label')
    for (const part of PARTS) {
      const id = layerId(spec.id, part)
      if (!wanted.has(part) && map.getLayer(id)) map.removeLayer(id)
    }
    const add = (part: Part, layer: Parameters<MapLibreMap['addLayer']>[0]) => {
      const id = layerId(spec.id, part)
      if (map.getLayer(id)) map.removeLayer(id)
      map.addLayer({ ...layer, id, source: sourceId } as Parameters<MapLibreMap['addLayer']>[0], before)
    }
    add('fill', { id: '', type: 'fill', source: sourceId, filter: FILL_FILTER, paint: { 'fill-color': color, 'fill-opacity': opacity * 0.35 } })
    add('line', { id: '', type: 'line', source: sourceId, filter: LINE_FILTER, paint: { 'line-color': color, 'line-width': 2, 'line-opacity': opacity } })
    if (mode === 'heat') {
      const r = spec.display.heatRadius
      add('heat', {
        id: '', type: 'heatmap', source: sourceId, filter: POINT_FILTER, maxzoom: 17,
        paint: {
          'heatmap-weight': spec.fields.weight ? ['interpolate', ['linear'], ['get', '_w'], 0, 0, maxWeight, 1] : 1,
          'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 10, Math.max(2, r * 0.3), 15, r],
          'heatmap-opacity': ['interpolate', ['linear'], ['zoom'], 14, opacity, 16, 0],
        },
      })
    }
    add('point', {
      id: '', type: 'circle', source: sourceId, filter: POINT_FILTER,
      paint: {
        'circle-color': color,
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 2, 16, 6],
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 0.6,
        'circle-opacity': mode === 'heat' ? ['interpolate', ['linear'], ['zoom'], 14, 0, 15, opacity] : opacity,
        'circle-stroke-opacity': mode === 'heat' ? ['interpolate', ['linear'], ['zoom'], 14, 0, 15, opacity] : opacity,
      },
    })
    if (spec.display.labels) {
      // Same font as the base map's own labels (OpenFreeMap "Noto Sans"), so no extra glyphs.
      add('label', {
        id: '', type: 'symbol', source: sourceId,
        minzoom: mode === 'heat' ? 14 : 0,
        layout: {
          'text-field': ['get', '_t'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 12,
          'text-offset': [0, 0.9],
          'text-anchor': 'top',
          'text-optional': true,
          'text-max-width': 10,
        },
        paint: { 'text-color': '#1d2733', 'text-halo-color': '#ffffff', 'text-halo-width': 1.4, 'text-opacity': opacity },
      })
    }
  }

  setVisible(id: string, visible: boolean): void {
    const map = this.map()
    if (!map) return
    for (const part of PARTS) {
      const layer = layerId(id, part)
      if (map.getLayer(layer)) map.setLayoutProperty(layer, 'visibility', visible ? 'visible' : 'none')
    }
  }

  remove(id: string): void {
    this.styled.delete(id)
    this.colors.delete(id)
    const map = this.map()
    if (!map) return
    for (const part of PARTS) if (map.getLayer(layerId(id, part))) map.removeLayer(layerId(id, part))
    if (map.getSource(overlaySourceId(id))) map.removeSource(overlaySourceId(id))
  }

  /** Bottom-to-top order of overlay ids. */
  order(ids: string[]): void {
    const map = this.map()
    if (!map) return
    const before = this.beforeId(map)
    for (const id of ids) {
      for (const part of PARTS) if (map.getLayer(layerId(id, part))) map.moveLayer(layerId(id, part), before)
    }
  }

  /**
   * The real map is a layer too: `baseShow` false hides the base map style and the POI
   * points (my marker, radius and route stay). `showAll` false hides every overlay.
   * Visibility hidden here is restored when switched back.
   */
  applyView(options: { baseShow: boolean; showAll: boolean }, visibleIds: Set<string>, container?: HTMLElement): void {
    this.showOverlays = options.showAll
    const map = this.map()
    container?.classList.toggle('tm-ov-only', !options.baseShow)
    if (!map) return
    for (const layer of map.getStyle().layers) {
      const overlay = overlayIdOfLayer(layer.id)
      if (overlay) {
        map.setLayoutProperty(layer.id, 'visibility', options.showAll && visibleIds.has(overlay) ? 'visible' : 'none')
        continue
      }
      const base = !layer.id.startsWith('tm-') || layer.id.startsWith('tm-poi')
      if (!base) continue
      if (!options.baseShow) {
        if (!this.hiddenBase.has(layer.id)) {
          this.hiddenBase.set(layer.id, (map.getLayoutProperty(layer.id, 'visibility') as 'visible' | 'none' | undefined) ?? 'visible')
        }
        map.setLayoutProperty(layer.id, 'visibility', 'none')
      } else if (this.hiddenBase.has(layer.id)) {
        map.setLayoutProperty(layer.id, 'visibility', this.hiddenBase.get(layer.id)!)
      }
    }
    if (options.baseShow) this.hiddenBase.clear()
  }

  /** Overlay record under a click, if any. */
  hit(point: PointLike): { layerId: string; key: string } | undefined {
    return this.hits(point)[0]
  }

  /** Every overlay record under a click, topmost first, each once. */
  hits(point: PointLike): Array<{ layerId: string; key: string }> {
    const map = this.map()
    if (!map) return []
    const layers = map.getStyle().layers
      .filter((layer) => layer.id.startsWith(PREFIX) && !layer.id.endsWith('-heat') && map.getLayoutProperty(layer.id, 'visibility') !== 'none')
      .map((layer) => layer.id)
    if (!layers.length) return []
    const seen = new Set<string>()
    return map.queryRenderedFeatures(point, { layers }).flatMap((feature) => {
      const layerId = overlayIdOfLayer(feature.layer.id)
      if (!layerId || feature.properties?._k === undefined) return []
      const key = String(feature.properties._k)
      if (seen.has(`${layerId}|${key}`)) return []
      seen.add(`${layerId}|${key}`)
      return [{ layerId, key }]
    })
  }
}
