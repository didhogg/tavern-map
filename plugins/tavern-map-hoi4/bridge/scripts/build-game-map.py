#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import pathlib
import sqlite3
import sys
import time

import cv2
import numpy as np
from affine import Affine
from rasterio.features import rasterize, shapes
from shapely.geometry import mapping, shape
from shapely.ops import unary_union


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def rounded(value):
    if isinstance(value, float):
        return round(value, 3)
    if isinstance(value, (list, tuple)):
        return [rounded(v) for v in value]
    if isinstance(value, dict):
        return {k: rounded(v) for k, v in value.items()}
    return value


def geometry_json(geom, tolerance):
    simplified = geom.simplify(tolerance, preserve_topology=True) if tolerance else geom
    return rounded(mapping(simplified))


def load_definitions(path):
    lut = np.zeros(1 << 24, dtype=np.uint16)
    conflicts = []
    max_id = 0
    unsupported_ids = set()
    with open(path, encoding='utf-8-sig') as handle:
        for line in handle:
            parts = line.strip().split(';')
            if len(parts) < 4:
                continue
            try:
                province_id = int(parts[0])
                r = int(parts[1])
                g = int(parts[2])
                b = int(parts[3])
            except ValueError:
                continue
            if province_id <= 0:
                continue
            if province_id > np.iinfo(lut.dtype).max:
                unsupported_ids.add(province_id)
                continue
            key = (r << 16) | (g << 8) | b
            if lut[key] and lut[key] != province_id:
                conflicts.append({ 'color': [r, g, b], 'a': int(lut[key]), 'b': province_id })
            lut[key] = province_id
            max_id = max(max_id, province_id)
    if unsupported_ids:
        raise ValueError(f'地图定义中有 {len(unsupported_ids)} 个编号超过地图读取器的容量，最大编号为 {max(unsupported_ids)}')
    return lut, conflicts, max_id


def collect_shapes(label_image, mask, connectivity=4):
    grouped = {}
    count = 0
    for geom, value in shapes(label_image.astype(np.int32), mask=mask, connectivity=connectivity, transform=Affine.identity()):
        ident = int(value)
        if ident <= 0:
            continue
        grouped.setdefault(ident, []).append(shape(geom))
        count += 1
    return grouped, count


def build_layer(name, partition_id, grouped, names, tolerance, width, height, source, revision, extra_props=None):
    features = []
    missing = []
    source_ids = set(names)
    for ident in sorted(source_ids):
        parts = grouped.get(ident)
        if not parts:
            missing.append(ident)
            continue
        geom = unary_union(parts)
        if geom.is_empty:
            missing.append(ident)
            continue
        label = names[ident] or f'{partition_id}:{ident}'
        props = {
            'partitionId': partition_id,
            'regionId': f'{partition_id}:{ident}',
            'subjectId': f'{partition_id}:{ident}',
            'name': label,
            'semanticRevision': revision,
        }
        if extra_props:
            props.update(extra_props.get(ident, {}))
        features.append({
            'type': 'Feature',
            'id': ident,
            'properties': props,
            'geometry': geometry_json(geom, tolerance),
        })
    features.sort(key=lambda f: f['id'])
    return {
        'type': 'FeatureCollection',
        'tavernMapHoi4': {
            'version': 1,
            'layerId': name,
            'partitionId': partition_id,
            'coordinateType': 'game_pixel_top_left',
            'pixelOrigin': 'top_left',
            'yAxis': 'down',
            'width': width,
            'height': height,
            'geometryAccuracy': 'game_raster',
            'source': source,
            'semanticRevision': revision,
            'coverage': {
                'status': 'complete' if not missing else 'partial',
                'coveredRegions': len(features),
                'totalRegions': len(source_ids),
                'missingIds': missing,
                'missingCount': len(missing),
            },
        },
        'features': features,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--map-dir', required=True)
    # The active provinces.bmp and definition.csv may come from different mods.
    parser.add_argument('--provinces')
    parser.add_argument('--definition')
    parser.add_argument('--db', required=True)
    parser.add_argument('--out-dir', required=True)
    parser.add_argument('--playset-id', required=True)
    parser.add_argument('--map-id', required=True)
    parser.add_argument('--provinces-sha256', required=True)
    parser.add_argument('--definition-sha256', required=True)
    args = parser.parse_args()
    started = time.time()
    os.makedirs(args.out_dir, exist_ok=True)

    image = cv2.imread(args.provinces or os.path.join(args.map_dir, 'provinces.bmp'), cv2.IMREAD_UNCHANGED)
    if image is None:
        raise SystemExit('could not read provinces.bmp')
    height, width = image.shape[:2]
    definition, conflicts, max_province = load_definitions(args.definition or os.path.join(args.map_dir, 'definition.csv'))
    rgb = (image[:, :, 2].astype(np.uint32) << 16) | (image[:, :, 1].astype(np.uint32) << 8) | image[:, :, 0].astype(np.uint32)
    province_image = definition[rgb]
    province_values = np.unique(province_image)
    raster_province_ids = [int(v) for v in province_values if v > 0]

    conn = sqlite3.connect(pathlib.Path(args.db).resolve().as_uri() + '?mode=ro', uri=True)
    conn.execute('BEGIN')
    cursor = conn.cursor()
    semantic_revision = cursor.execute("SELECT value FROM meta WHERE key='semanticRevision'").fetchone()
    semantic_revision = semantic_revision[0] if semantic_revision else None
    state_names = {int(row[0].split(':')[1]): row[1] for row in cursor.execute("SELECT region_id, display_name FROM semantic_regions WHERE partition_id='state'")}
    province_names = {int(row[0].split(':')[1]): row[1] for row in cursor.execute("SELECT region_id, display_name FROM semantic_regions WHERE partition_id='province'")}
    sr_names = {int(row[0].split(':')[1]): row[1] for row in cursor.execute("SELECT region_id, display_name FROM semantic_regions WHERE partition_id='strategic_region'")}
    province_to_state = {}
    for province_id, state_id in cursor.execute("SELECT CAST(substr(member_subject_id, 10) AS INTEGER), CAST(substr(region_id, 7) AS INTEGER) FROM semantic_memberships WHERE partition_id='state' AND relation='province'"):
        province_to_state[province_id] = state_id
    sr_provinces = {}
    for sr_id, province_id in cursor.execute("SELECT CAST(substr(region_id, 4) AS INTEGER), CAST(substr(member_subject_id, 10) AS INTEGER) FROM semantic_memberships WHERE partition_id='strategic_region' AND relation='province'"):
        sr_provinces.setdefault(sr_id, set()).add(province_id)
    conn.close()

    state_lut = np.zeros(65536, dtype=np.uint16)
    unsupported_states = {state for state in province_to_state.values() if state > np.iinfo(state_lut.dtype).max}
    if unsupported_states:
        raise ValueError(f'区划定义有 {len(unsupported_states)} 个州编号超过地图读取器的容量，最大编号为 {max(unsupported_states)}')
    for province_id, state_id in province_to_state.items():
        if 0 < province_id < 65536 and state_id < 65536:
            state_lut[province_id] = state_id
    state_image = state_lut[province_image]
    unassigned_state_pixels = int(np.count_nonzero((province_image > 0) & (state_image == 0)))

    province_grouped, province_shape_count = collect_shapes(province_image, province_image > 0)
    state_grouped, state_shape_count = collect_shapes(state_image, state_image > 0)
    province_geoms = {}
    for province_id, parts in province_grouped.items():
        geom = unary_union(parts)
        if not geom.is_empty:
            province_geoms[province_id] = geom
    sr_grouped = {}
    for sr_id, province_ids in sr_provinces.items():
        parts = [province_geoms[pid] for pid in province_ids if pid in province_geoms]
        if parts:
            sr_grouped[sr_id] = [unary_union(parts)]

    for province_id in province_grouped.keys():
        province_names.setdefault(province_id, f'省 {province_id}')
    state_layer = build_layer('state-game-pixel', 'state', state_grouped, state_names, 0.0, width, height, 'active map/provinces.bmp + map/definition.csv + history/states membership', semantic_revision, {sid: {'membershipCount': 0} for sid in state_names})
    province_layer = build_layer('province-game-pixel', 'province', province_grouped, province_names, 0.0, width, height, 'active map/provinces.bmp + map/definition.csv', semantic_revision)
    sr_layer = build_layer('strategic_region-game-pixel', 'strategic_region', sr_grouped, sr_names, 0.0, width, height, 'active map/strategicregions membership + active province geometry', semantic_revision, {sid: {'provinceCount': len(sr_provinces.get(sid, []))} for sid in sr_names})

    state_shapes = [(feature['geometry'], feature['id']) for feature in state_layer['features']]
    state_rt = rasterize(state_shapes, out_shape=(height, width), transform=Affine.identity(), fill=0, dtype='uint16')
    state_pixel_mismatch = int(np.count_nonzero((state_image != state_rt) & ((state_image > 0) | (state_rt > 0))))
    state_pixel_covered = int(np.count_nonzero((state_image > 0) & (state_rt > 0)))
    state_pixel_total = int(np.count_nonzero(state_image > 0))
    province_shapes = [(feature['geometry'], feature['id']) for feature in province_layer['features']]
    province_rt = rasterize(province_shapes, out_shape=(height, width), transform=Affine.identity(), fill=0, dtype='uint16')
    province_pixel_mismatch = int(np.count_nonzero((province_image != province_rt) & ((province_image > 0) | (province_rt > 0))))
    province_pixel_total = int(np.count_nonzero(province_image > 0))

    for layer in (state_layer, province_layer, sr_layer):
        layer['tavernMapHoi4']['playsetId'] = args.playset_id
        layer['tavernMapHoi4']['mapId'] = args.map_id
        layer['tavernMapHoi4']['sourceHashes'] = {
            'provinces.bmp': args.provinces_sha256,
            'definition.csv': args.definition_sha256,
        }

    files = {
        'state-game-pixel': 'state-game-pixel.geojson',
        'province-game-pixel': 'province-game-pixel.geojson',
        'strategic_region-game-pixel': 'strategic_region-game-pixel.geojson',
    }
    for layer_id, filename in files.items():
        layer = {'state-game-pixel': state_layer, 'province-game-pixel': province_layer, 'strategic_region-game-pixel': sr_layer}[layer_id]
        with open(os.path.join(args.out_dir, filename), 'w', encoding='utf-8') as handle:
            json.dump(layer, handle, ensure_ascii=False, separators=(',', ':'))
            handle.write('\n')

    index = {
        'version': 1,
        'playsetId': args.playset_id,
        'mapId': args.map_id,
        'semanticRevision': semantic_revision,
        'generatedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'width': width,
        'height': height,
        'coordinateType': 'game_pixel_top_left',
        'sourceHashes': {
            'provinces.bmp': args.provinces_sha256,
            'definition.csv': args.definition_sha256,
        },
        'layers': [
            {'layerId': 'state-game-pixel', 'partitionId': 'state', 'file': files['state-game-pixel'], 'coordinateType': 'game_pixel_top_left', 'geometryAccuracy': 'game_raster', 'coverage': state_layer['tavernMapHoi4']['coverage']},
            {'layerId': 'province-game-pixel', 'partitionId': 'province', 'file': files['province-game-pixel'], 'coordinateType': 'game_pixel_top_left', 'geometryAccuracy': 'game_raster', 'coverage': province_layer['tavernMapHoi4']['coverage']},
            {'layerId': 'strategic_region-game-pixel', 'partitionId': 'strategic_region', 'file': files['strategic_region-game-pixel'], 'coordinateType': 'game_pixel_top_left', 'geometryAccuracy': 'game_raster', 'coverage': sr_layer['tavernMapHoi4']['coverage']},
        ],
        'diagnostics': {
            'provinceDefinitions': max_province,
            'provinceColors': int(np.count_nonzero(definition)),
            'colorConflicts': conflicts,
            'provinceValuesInRaster': len(raster_province_ids),
            'stateShapes': state_shape_count,
            'provinceShapes': province_shape_count,
            'unassignedStatePixels': unassigned_state_pixels,
            'statePixelTotal': state_pixel_total,
            'statePixelCovered': state_pixel_covered,
            'statePixelMismatch': state_pixel_mismatch,
            'provincePixelTotal': province_pixel_total,
            'provincePixelMismatch': province_pixel_mismatch,
            'elapsedMs': int((time.time() - started) * 1000),
        },
    }
    with open(os.path.join(args.out_dir, 'map-index.json'), 'w', encoding='utf-8') as handle:
        json.dump(index, handle, ensure_ascii=False, indent=2)
        handle.write('\n')
    print(json.dumps(index, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
