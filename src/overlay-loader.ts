/**
 * On-demand tile loading for online overlays.
 *
 * Ported from mapbox-gl-arcgis-featureserver 0.0.8 (Rowan Winsemius, Apache-2.0,
 * https://github.com/rowanwins/mapbox-gl-arcgis-featureserver), methods `_findAndMapData`,
 * `_loadTiles`, `_iterateItems` and `_doesTileOverlapBbox`:
 *   - snap the zoom down to an even level so neighbouring zooms reuse the same tiles;
 *   - cover the view with tiles of that level (children of the smallest enclosing tile);
 *   - skip tiles already requested (quadkey index per level), request only the missing ones;
 *   - merge results, de-duplicating by record id, then hand one collection to the map.
 * Changes for Tavern Map:
 *   - the query is built by the source adapter (Socrata / GeoJSON URL) instead of ArcGIS;
 *   - `reset()` (time window or filter change) clears the indices, like the library's
 *     `_clearAndRefreshTiles`, and a generation counter drops answers from before the reset;
 *   - at most `maxTiles` tiles are kept; the oldest tile's records are dropped first;
 *   - a failed tile is forgotten so the next move retries it.
 * The class is map-agnostic: it takes bounds and zoom, and reports through `onUpdate`.
 */
import { bboxToTile, getChildren, tileToBBOX, tileToQuadkey } from '@mapbox/tilebelt'
import type { BBox, TileResult } from './overlay-sources'
import type { OverlayRecord } from './overlay-types'

type Tile = [number, number, number]

export type LoaderState = 'idle' | 'zoom' | 'loading' | 'ready' | 'error' | 'disabled'

export type LoaderStatus = {
  state: LoaderState
  records: number
  tiles: number
  /** Tiles whose answer hit the per-tile limit (zoom in to see all). */
  truncated: number
  minZoom: number
  error?: string
}

export type LoaderOptions = {
  minZoom: number
  /** Coarsest-allowed tiling: requests use tiles no deeper than this level (rate-limited services). */
  maxLevel?: number
  maxTiles?: number
  fetchTile: (tile: Tile, bbox: BBox, signal: AbortSignal) => Promise<TileResult>
  onUpdate: (records: OverlayRecord[], status: LoaderStatus) => void
}

export function tilesForView(bounds: BBox, zoom: number, maxLevel = Infinity): { level: number; tiles: Tile[] } {
  const level = Math.min(2 * Math.floor(zoom / 2), maxLevel)
  const primary = bboxToTile(bounds) as Tile
  if (primary[2] >= level) return { level, tiles: [primary] }
  let candidates: Tile[] = [primary]
  for (let z = primary[2]; z < level && candidates.length; z++) {
    candidates = candidates.flatMap((tile) => (getChildren(tile) as Tile[]).filter((child) => tileOverlaps(child, bounds)))
  }
  return { level, tiles: candidates }
}

export function tileOverlaps(tile: Tile, bounds: BBox): boolean {
  const box = tileToBBOX(tile)
  if (box[2] < bounds[0]) return false
  if (box[0] > bounds[2]) return false
  if (box[3] < bounds[1]) return false
  if (box[1] > bounds[3]) return false
  return true
}

export class OverlayTileLoader {
  private generation = 0
  private enabled = true
  /** quadkey → record keys first delivered by that tile, in request order. */
  private tiles = new Map<string, string[]>()
  private records = new Map<string, OverlayRecord>()
  private truncatedTiles = new Set<string>()
  private controller = new AbortController()
  private state: LoaderState = 'idle'
  private error: string | undefined
  private readonly maxTiles: number
  private readonly options: LoaderOptions

  constructor(options: LoaderOptions) {
    this.options = options
    this.maxTiles = options.maxTiles ?? 256
  }

  setMinZoom(minZoom: number): void {
    this.options.minZoom = minZoom
  }

  list(): OverlayRecord[] {
    return [...this.records.values()]
  }

  status(): LoaderStatus {
    return {
      state: this.enabled ? this.state : 'disabled',
      records: this.records.size,
      tiles: this.tiles.size,
      truncated: this.truncatedTiles.size,
      minZoom: this.options.minZoom,
      ...(this.error ? { error: this.error } : {}),
    }
  }

  disable(): void {
    this.enabled = false
    this.controller.abort()
    this.controller = new AbortController()
    this.emit()
  }

  enable(): void {
    this.enabled = true
  }

  /** Time window / filter changed: forget everything and refetch on the next update. */
  reset(): void {
    this.generation += 1
    this.controller.abort()
    this.controller = new AbortController()
    this.tiles.clear()
    this.records.clear()
    this.truncatedTiles.clear()
    this.state = 'idle'
    this.error = undefined
    this.emit()
  }

  async update(bounds: BBox, zoom: number): Promise<void> {
    if (!this.enabled) return
    if (zoom < this.options.minZoom) {
      this.state = 'zoom'
      this.emit()
      return
    }
    const { tiles } = tilesForView(bounds, zoom, this.options.maxLevel)
    const missing = tiles.filter((tile) => !this.tiles.has(tileToQuadkey(tile)))
    if (!missing.length) {
      if (this.state === 'zoom' || this.state === 'idle') this.state = 'ready'
      this.emit()
      return
    }
    for (const tile of missing) this.tiles.set(tileToQuadkey(tile), [])
    const generation = this.generation
    const signal = this.controller.signal
    this.state = 'loading'
    this.emit()
    const answers = await Promise.all(missing.map(async (tile) => {
      try {
        return { tile, result: await this.options.fetchTile(tile, tileToBBOX(tile) as BBox, signal) }
      } catch (error) {
        return { tile, error }
      }
    }))
    if (generation !== this.generation) return
    let failure: string | undefined
    for (const answer of answers) {
      const quadkey = tileToQuadkey(answer.tile)
      if ('error' in answer) {
        this.tiles.delete(quadkey)
        if (!(answer.error instanceof DOMException && answer.error.name === 'AbortError')) {
          failure = answer.error instanceof Error ? answer.error.message : String(answer.error)
        }
        continue
      }
      const delivered: string[] = []
      for (const record of answer.result.records) {
        if (this.records.has(record.key)) continue
        this.records.set(record.key, record)
        delivered.push(record.key)
      }
      this.tiles.set(quadkey, delivered)
      if (answer.result.truncated) this.truncatedTiles.add(quadkey)
    }
    this.evict()
    this.state = failure ? 'error' : 'ready'
    this.error = failure
    this.emit()
  }

  private evict(): void {
    while (this.tiles.size > this.maxTiles) {
      const [oldest, keys] = this.tiles.entries().next().value as [string, string[]]
      this.tiles.delete(oldest)
      this.truncatedTiles.delete(oldest)
      for (const key of keys) this.records.delete(key)
    }
  }

  private emit(): void {
    this.options.onUpdate(this.list(), this.status())
  }
}
