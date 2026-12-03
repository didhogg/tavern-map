'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// Display names follow the layer's own partition and coordinates; nothing names a mod.
const PARTITION_NAMES = { state: '州', province: '省份', strategic_region: '战略区域' };
const COORDINATE_NAMES = { game_pixel_top_left: '游戏像素坐标', WGS84: '经纬度' };
function layerName(layer) {
  const partition = PARTITION_NAMES[layer.partitionId] || layer.partitionId;
  const coordinates = COORDINATE_NAMES[layer.coordinateType] || layer.coordinateType;
  return `${partition}（${coordinates}）`;
}

class MapDataset {
  constructor(config, db, content, options = {}) {
    this.config = config;
    this.db = db;
    this.content = content;
    this.playsetId = options.playsetId || null;
    this.semanticRevision = options.semanticRevision || null;
    this.playset = options.playset || null;
    this.log = options.log || (() => {});
    // The dataset of the active playset (MapBuilder decides which one and builds it
    // when missing); without one, `error` says why (e.g. map_building).
    this.indexPath = options.indexPath || null;
    this.index = null;
    this.layers = [];
    this.error = options.indexPath ? null : options.error || 'map_artifact_missing';
    this.mapChanged = false;
    this.mapChangeReason = null;
  }

  checkActiveMapFiles() {
    if (!this.index || !this.playset) return;
    const files = [
      ['map/provinces.bmp', 'provinces.bmp'],
      ['map/definition.csv', 'definition.csv'],
    ];
    for (const [relativePath, key] of files) {
      const expected = this.index.sourceHashes && this.index.sourceHashes[key];
      if (!expected) continue;
      const active = this.playset.resolveFile(relativePath);
      if (!active) {
        this.mapChanged = true;
        this.mapChangeReason = `active_map_file_missing:${relativePath}`;
        return;
      }
      if (sha256(fs.readFileSync(active)) !== expected) {
        this.mapChanged = true;
        this.mapChangeReason = `active_map_file_changed:${relativePath}`;
        return;
      }
    }
  }

  loadLayer(layer) {
    const file = path.join(path.dirname(this.indexPath), layer.file);
    if (!fs.existsSync(file)) throw new Error(`map layer missing: ${layer.file}`);
    const text = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || parsed.type !== 'FeatureCollection' || !parsed.tavernMapHoi4) {
      throw new Error(`map layer is not a Tavern Map FeatureCollection: ${layer.file}`);
    }
    if (parsed.tavernMapHoi4.playsetId !== this.playsetId) {
      throw new Error(`map layer playset mismatch: ${layer.file}`);
    }
    const contentInfo = this.content.put(Buffer.from(text, 'utf8'), {
      contentType: 'application/geo+json; charset=utf-8',
      source: `map:${this.index.mapId}:${layer.layerId}`,
    });
    const coverage = { ...(layer.coverage || {}) };
    if (coverage.coveredRegions != null && coverage.coveredStates == null) coverage.coveredStates = coverage.coveredRegions;
    if (coverage.totalRegions != null && coverage.totalStates == null) coverage.totalStates = coverage.totalRegions;
    if (coverage.coveredStates != null && coverage.coveredRegions == null) coverage.coveredRegions = coverage.coveredStates;
    if (coverage.totalStates != null && coverage.totalRegions == null) coverage.totalRegions = coverage.totalStates;
    return {
      ...layer,
      coverage,
      mapId: layer.mapId || this.index.mapId,
      playsetId: this.playsetId,
      semanticRevision: this.index.semanticRevision,
      generatedAt: this.index.generatedAt,
      sourceHashes: this.index.sourceHashes,
      contentId: contentInfo.contentId,
      contentLength: contentInfo.length,
      sha256: sha256(text),
      geometryType: parsed.features && parsed.features[0] && parsed.features[0].geometry ? parsed.features[0].geometry.type : null,
      width: parsed.tavernMapHoi4.width || this.index.width,
      height: parsed.tavernMapHoi4.height || this.index.height,
      coordinateType: parsed.tavernMapHoi4.coordinateType || layer.coordinateType,
      geometryAccuracy: parsed.tavernMapHoi4.geometryAccuracy || layer.geometryAccuracy,
      source: parsed.tavernMapHoi4.source || null,
    };
  }

  load() {
    if (!this.indexPath) return this;
    try {
      this.index = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
      if (!this.index || this.index.playsetId !== this.playsetId) throw new Error('map index playset mismatch');
      this.checkActiveMapFiles();
      this.layers = (this.index.layers || []).map((layer) => this.loadLayer(layer));
      const gameLayers = this.layers.filter((layer) => layer.coordinateType === 'game_pixel_top_left');
      const wgs84Layers = this.layers.filter((layer) => layer.coordinateType === 'WGS84');
      const complete = (list) => list.every((layer) => layer.coverage && layer.coverage.status === 'complete');
      const wgs84 = !wgs84Layers.length ? 'unavailable' : complete(wgs84Layers) ? 'available' : 'partial';
      this.coverage = {
        status: !wgs84Layers.length ? 'game_pixel_only' : wgs84,
        gameGeometry: complete(gameLayers) ? 'complete' : 'partial',
        wgs84,
        // How the real-world layers were placed (scripts/georeference-map.py), or why not.
        georeference: this.index.georeference
          ? { status: this.index.georeference.status, method: this.index.georeference.method,
            solver: this.index.georeference.solver, geometry: this.index.georeference.geometry,
            overlap: this.index.georeference.overlap, params: this.index.georeference.params }
          : null,
        layers: this.layers.map((layer) => ({
          layerId: layer.layerId,
          partitionId: layer.partitionId,
          coordinateType: layer.coordinateType,
          status: layer.coverage ? layer.coverage.status : null,
          coveredRegions: layer.coverage ? layer.coverage.coveredRegions : null,
          totalRegions: layer.coverage ? layer.coverage.totalRegions : null,
        })),
      };
      return this;
    } catch (error) {
      this.error = error.message;
      this.log(`map dataset load failed: ${error.stack || error.message}`);
      return this;
    }
  }

  available() {
    return Boolean(this.layers.length && !this.error);
  }

  stale() {
    return Boolean(this.mapChanged || (this.index && this.playsetId && this.index.playsetId !== this.playsetId) || (this.index && this.semanticRevision && this.index.semanticRevision !== this.semanticRevision));
  }

  manifest(params = {}) {
    if (!this.available()) {
      return {
        protocolVersion: 2,
        streamId: params.streamId || null,
        playsetId: this.playsetId,
        status: 'unavailable',
        reason: this.error || 'map_artifact_missing',
        maps: [],
      };
    }
    const partitionId = params.partitionId || null;
    const layers = partitionId ? this.layers.filter((layer) => layer.partitionId === partitionId) : this.layers;
    if (partitionId && !layers.length) {
      return {
        protocolVersion: 2,
        streamId: params.streamId || null,
        playsetId: this.playsetId,
        semanticRevision: params.semanticRevision || this.index.semanticRevision,
        snapshotRevision: params.snapshotRevision || null,
        status: 'not_found',
        reason: 'partition_not_in_map_dataset',
        partitionId,
        maps: [],
      };
    }
    const status = this.stale() ? 'stale_map' : this.coverage.status;
    return {
      protocolVersion: 2,
      streamId: params.streamId || null,
      playsetId: this.playsetId,
      mapId: this.index.mapId,
      semanticRevision: params.semanticRevision || this.index.semanticRevision,
      snapshotRevision: params.snapshotRevision || null,
      coordinateType: this.coverage.wgs84 === 'unavailable' ? 'game_pixel_top_left' : 'mixed',
      status,
      stale: this.stale(),
      staleReason: this.mapChanged ? this.mapChangeReason : this.stale() ? (this.index && this.semanticRevision && this.index.semanticRevision !== this.semanticRevision ? 'semantic_revision_changed' : 'playset_changed') : null,
      coverage: this.coverage,
      sourceHashes: this.index.sourceHashes,
      generatedAt: this.index.generatedAt,
      maps: layers.map((layer) => ({
        layerId: layer.layerId,
        partitionId: layer.partitionId,
        displayName: layer.displayName || layerName(layer),
        geometryType: layer.geometryType,
        coordinateType: layer.coordinateType,
        geometryAccuracy: layer.geometryAccuracy,
        status: this.stale() ? 'stale_map' : layer.coverage ? layer.coverage.status : 'available',
        coverage: layer.coverage,
        relations: layer.partitionId === 'state' ? ['owner', 'controller'] : [],
        contentId: layer.contentId,
        contentLength: layer.contentLength,
        sha256: layer.sha256,
        source: layer.source,
        mapId: layer.mapId,
        playsetId: this.playsetId,
        semanticRevision: this.index.semanticRevision,
        generatedAt: this.index.generatedAt,
        width: layer.width,
        height: layer.height,
      })),
    };
  }
}

module.exports = { MapDataset };
