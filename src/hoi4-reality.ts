import type { FeatureCollection, MultiPolygon, Polygon } from 'geojson'
import type { Map as RealMap, PointLike } from 'maplibre-gl'
import { containsPoint } from './overlay-query'
import { esc } from './overlay-dialogs'
import { MAP_LIMIT, type Hoi4V2, type MapLayer, type MapManifest, type Point, type Reading, type Subject } from './hoi4-v2'

const SOURCE = 'tm-hoi4-reality'
const FILL = SOURCE + '-fill'
const LINE = SOURCE + '-line'
// Calibrated raster edges can overshoot the map seam by a fraction of a pixel.
const SEAM_TOLERANCE_DEGREES = 0.005
const partitions: Record<string, string> = { state: '州', province: '省份', strategic_region: '战略区域' }
type FeatureProps = { regionId: string; partitionId: string; name: string; role?: string }
type Geometry = FeatureCollection<Polygon | MultiPolygon, FeatureProps>
type Identity = { api: Hoi4V2; point: Point; playsetId: string; mapId?: string }
type ColorMode = 'outline' | 'owner' | 'controller'

export function realLayers(manifest: MapManifest): MapLayer[] {
  if (manifest.stale || !Array.isArray(manifest.maps)) return []
  return manifest.maps.filter((layer) => layer.mapId === manifest.mapId &&
    layer.coordinateType === 'WGS84' && layer.geometryAccuracy === 'calibrated_game_raster' &&
    Object.hasOwn(partitions, layer.partitionId) && /^[a-f0-9]{64}$/.test(layer.contentId) &&
    layer.contentId === layer.sha256 && Number.isSafeInteger(layer.contentLength) && layer.contentLength > 0)
}

export function realGeometry(value: unknown, manifest: MapManifest, layer: MapLayer): Geometry {
  const data = value as Geometry & { tavernMapHoi4?: Partial<MapLayer & MapManifest> }
  const meta = data?.tavernMapHoi4
  if (data?.type !== 'FeatureCollection' || !Array.isArray(data.features) || meta?.mapId !== manifest.mapId ||
      meta.playsetId !== manifest.playsetId || meta.semanticRevision !== manifest.semanticRevision ||
      meta.coordinateType !== 'WGS84' || meta.layerId !== layer.layerId || meta.partitionId !== layer.partitionId ||
      meta.geometryAccuracy !== layer.geometryAccuracy || data.features.length !== layer.coverage.coveredRegions) {
    throw new Error('地图片的身份或覆盖数量与 Windows 清单不一致。')
  }
  const strategic = layer.partitionId === 'strategic_region'
  const pattern = new RegExp('^' + (strategic ? '(?:sr|strategic_region)' : layer.partitionId) + ':[0-9]+$')
  const ids = new Set<string>()
  for (const feature of data.features) {
    const props = feature.properties
    if (!props || typeof props.regionId !== 'string' || !pattern.test(props.regionId) ||
        props.partitionId !== layer.partitionId || typeof props.name !== 'string' ||
        !['Polygon', 'MultiPolygon'].includes(feature.geometry?.type)) throw new Error('地图片包含无法关联的区域。')
    if (strategic) props.regionId = props.regionId.replace(/^strategic_region:/, 'sr:')
    if (ids.has(props.regionId)) throw new Error('地图片包含重复的区域编号。')
    ids.add(props.regionId)
    const polygons = feature.geometry.type === 'Polygon' ? [feature.geometry.coordinates] : feature.geometry.coordinates
    for (const polygon of polygons) for (const ring of polygon) for (const point of ring) {
      const [longitude, latitude] = point
      if (!Number.isFinite(longitude) || !Number.isFinite(latitude) ||
          Math.abs(longitude) > 180 + SEAM_TOLERANCE_DEGREES || Math.abs(latitude) > 90)
        throw new Error('地图片的坐标不在经纬度范围内。')
      if (Math.abs(longitude) > 180) point[0] = Math.sign(longitude) * 180
    }
  }
  return data
}

export class Hoi4Reality {
  readonly element = document.createElement('section')
  private manifest?: MapManifest
  private visible = false
  private partition = 'state'
  private color: ColorMode = 'outline'
  private request = new AbortController()
  private contextKey = ''
  private data?: { geometry: Geometry; layer: MapLayer; colorKey?: string }
  private drawn?: Geometry
  private located?: { key: string; subject?: Subject }
  private note = ''
  private busy = false

  private readonly host: {
    map: () => RealMap | null
    identity: () => Identity | undefined
    open: (region: Subject) => Promise<void>
    positionChanged: () => void
  }

  constructor(host: Hoi4Reality['host']) {
    this.host = host
    this.element.className = 'tm-hoi-map-control'
    this.element.addEventListener('click', (event) => {
      if (!(event.target as HTMLElement).closest('[data-hm-toggle]')) return
      this.visible = !this.visible
      if (!this.visible) { this.stop(true); return }
      void this.load()
    })
    this.element.addEventListener('change', (event) => {
      const field = event.target as HTMLSelectElement
      if (field.hasAttribute('data-hm-partition')) this.partition = field.value
      if (field.hasAttribute('data-hm-color')) this.color = field.value as ColorMode
      void this.load()
    })
    this.render()
  }

  changed(): void {
    const context = this.host.identity()
    const key = context ? JSON.stringify([context.api.base, context.point.streamId, context.playsetId, context.point.semanticRevision, context.mapId]) : ''
    if (key !== this.contextKey) {
      this.contextKey = key
      this.stop(true)
      if (this.visible && context) void this.load()
    } else if (this.visible && !this.busy && this.data && this.color !== 'outline' &&
        this.data.colorKey !== this.colorKey(context)) void this.load()
  }

  private colorKey(context?: Identity): string {
    return this.color === 'outline' || this.partition === 'strategic_region' ? 'outline' : this.color + ':' + context?.point.revision
  }

  private stop(clearManifest: boolean): void {
    this.request.abort()
    if (clearManifest) this.manifest = undefined
    this.data = undefined
    this.located = undefined
    this.busy = false
    this.note = ''
    this.draw()
    this.host.positionChanged()
    this.render()
  }

  private async load(): Promise<void> {
    if (!this.visible) return
    const context = this.host.identity()
    if (!context) { this.note = '先连接支持游戏分组的 Windows 桥。'; this.render(); return }
    this.request.abort()
    this.request = new AbortController()
    const signal = AbortSignal.any([this.request.signal, AbortSignal.timeout(60_000)])
    const cancelled = this.request.signal
    const { api, point, playsetId } = context
    api.limitTransfer(signal, 64 * 1024 * 1024)
    const partition = this.partition
    this.busy = true
    this.note = ''
    this.render()
    try {
      const manifest = this.manifest ?? await api.json<MapManifest>('/v2/maps', signal, { streamId: point.streamId,
        semanticRevision: point.semanticRevision ?? undefined })
      signal.throwIfAborted()
      this.manifest = manifest
      if (manifest.streamId !== point.streamId || manifest.playsetId !== playsetId ||
          (context.mapId && manifest.mapId !== context.mapId) ||
          manifest.semanticRevision !== point.semanticRevision) throw new Error('地图清单对应另一套游戏资料。')
      const layers = realLayers(manifest)
      const layer = layers.find((item) => item.partitionId === partition)
      if (!layer) throw new Error(manifest.stale ? 'Windows 地图已过期，请重新生成。' : '这套游戏配置未发布校准过的现实地图。')
      if (layer.contentLength > MAP_LIMIT) throw new Error('这层地图超过 40 MiB，请由桥接端提供更小的图层或瓦片。')
      if (this.data?.layer.contentId !== layer.contentId) {
        this.data = undefined
        this.draw()
        const bytes = await api.bytes({ contentId: layer.contentId, length: layer.contentLength }, signal, MAP_LIMIT)
        signal.throwIfAborted()
        this.data = { geometry: realGeometry(JSON.parse(new TextDecoder().decode(bytes)), manifest, layer), layer }
      }
      const { geometry } = this.data
      const key = this.colorKey(context)
      if (key !== 'outline' && this.data.colorKey !== key && point.revision != null) {
        const fieldId = partition + (this.color === 'owner' ? '.owner' : '.controller.effective')
        const colors = new Map<string, string>()
        for await (const page of api.pages<Reading>('/v2/readings', { streamId: point.streamId,
          snapshotRevision: point.revision, semanticRevision: point.semanticRevision ?? undefined, fieldId, limit: 1000 }, signal)) {
          for (const row of page.items) if (row.value.text && ['present', 'derived'].includes(row.value.status))
            colors.set(row.subjectId, row.value.text)
        }
        signal.throwIfAborted()
        for (const feature of geometry.features) feature.properties.role = colors.get(feature.properties.regionId)
      }
      this.data.colorKey = key
      this.draw(true)
      this.host.positionChanged()
    } catch (error) {
      if (!cancelled.aborted) {
        this.note = error instanceof Error ? error.message : '这层地图暂时无法读取。'
        if (this.data?.layer.partitionId !== partition) { this.data = undefined; this.draw() }
      }
    } finally { if (!cancelled.aborted) { this.busy = false; this.render() } }
  }

  draw(refresh = false): void {
    const map = this.host.map()
    if (!map) { this.drawn = undefined; return }
    const geometry = this.visible ? this.data?.geometry : undefined
    if (!geometry) {
      for (const id of [LINE, FILL]) if (map.getLayer(id)) map.removeLayer(id)
      if (map.getSource(SOURCE)) map.removeSource(SOURCE)
      this.drawn = undefined
      return
    }
    const source = map.getSource<import('maplibre-gl').GeoJSONSource>(SOURCE)
    if (source) {
      if (refresh || this.drawn !== geometry) void source.setData(geometry)
    } else map.addSource(SOURCE, { type: 'geojson', data: geometry })
    const colored = this.data?.colorKey && this.data.colorKey !== 'outline'
    const roles = [...new Set(geometry.features.map((feature) => feature.properties.role).filter((role): role is string => !!role))]
    const color = (tag: string): string => {
      let hash = 0
      for (const ch of tag) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0
      return 'hsl(' + hash % 360 + ', 62%, 48%)'
    }
    const fill: import('maplibre-gl').DataDrivenPropertyValueSpecification<string> = colored && roles.length
      ? ['match', ['get', 'role'], roles[0], color(roles[0]), ...roles.slice(1).flatMap((role) => [role, color(role)]), '#8b949e'] : '#daac61'
    if (!map.getLayer(FILL)) map.addLayer({ id: FILL, type: 'fill', source: SOURCE, paint: { 'fill-opacity': 0.22, 'fill-color': fill } })
    else map.setPaintProperty(FILL, 'fill-color', fill)
    if (!map.getLayer(LINE)) map.addLayer({ id: LINE, type: 'line', source: SOURCE, paint: { 'line-color': '#885e26', 'line-width': 1.3, 'line-opacity': .8 } })
    this.drawn = geometry
  }

  atPosition(position: { lat: number; lng: number }): Subject | undefined {
    if (!this.visible || !this.data) return
    const key = `${this.data.layer.contentId}:${position.lng}:${position.lat}`
    if (this.located?.key === key) return this.located.subject
    const feature = this.data.geometry.features.find((entry) => containsPoint(entry.geometry, position))
    const subject = feature ? this.subject(feature.properties) : undefined
    this.located = { key, subject }
    return subject
  }

  private subject(props: FeatureProps): Subject {
    const [kind, gameId] = props.regionId.split(':')
    return { subjectId: props.regionId, kind, gameId, name: props.name || props.regionId }
  }

  at(point: PointLike): Subject | undefined {
    const map = this.host.map()
    if (!this.visible || !map?.getLayer(FILL)) return
    const feature = map.queryRenderedFeatures(point, { layers: [FILL] })[0]
    const props = feature?.properties
    if (typeof props?.regionId !== 'string') return
    return this.subject(props as FeatureProps)
  }

  hit(point: PointLike, position: { lat: number; lng: number }): boolean {
    const region = this.at(point) ?? this.atPosition(position)
    if (!region) return false
    void this.host.open(region).catch((error) => {
      this.note = error instanceof Error ? error.message : '无法打开该区域。'
      this.render()
    })
    return true
  }

  dispose(): void { this.visible = false; this.stop(true) }

  private render(): void {
    const layers = this.manifest ? realLayers(this.manifest) : []
    const current = this.data?.layer
    const count = current?.coverage
    const selected = (id: string, value: string): string => id === value ? ' selected' : ''
    this.element.innerHTML = `<div class="tm-hoi-line"><strong>钢铁雄心 IV</strong>
      <button type="button" data-hm-toggle aria-pressed="${this.visible}">${this.visible ? '隐藏' : '显示'}</button></div>
      ${this.visible ? `<label>区划 <select data-hm-partition>${Object.entries(partitions).map(([id, label]) =>
        `<option value="${id}"${selected(id, this.partition)}${layers.length && !layers.some((item) => item.partitionId === id) ? ' disabled' : ''}>${label}</option>`).join('')}</select></label>
      <label>填色 <select data-hm-color${this.partition === 'strategic_region' ? ' disabled' : ''}>
        <option value="outline"${selected('outline', this.color)}>区界</option>
        <option value="owner"${selected('owner', this.color)}>所有者</option>
        <option value="controller"${selected('controller', this.color)}>有效控制者</option></select></label>
      <small role="status">${esc(this.busy ? '正在读取所选图层…' : this.note || (count
        ? `覆盖 ${count.coveredRegions} / ${count.totalRegions}${count.validatedLatRange ? ' · 已校验纬度 ' + count.validatedLatRange.join(' 至 ') : ''} · ${(current!.contentLength / 1048576).toFixed(1)} MiB` : ''))}</small>` : ''}`
  }
}
