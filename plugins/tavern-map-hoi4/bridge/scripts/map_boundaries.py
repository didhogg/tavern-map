"""Derive the overlay from a single, edge-matched set of province faces."""

import json
import os
import pathlib
import sqlite3
import subprocess
import tempfile

import numpy as np
import shapely
from shapely.affinity import translate
from shapely.geometry import LineString, box, mapping, shape


PARTITIONS = ('state', 'province', 'strategic_region')
WORLD = box(-180, -90, 180, 90)
COORDINATE_PRECISION = 0.000001


def read_layers(dataset, index):
    layers = {}
    for layer in index['layers']:
        if layer.get('coordinateType') == 'game_pixel_top_left' and layer.get('partitionId') in PARTITIONS:
            with open(os.path.join(dataset, layer['file']), encoding='utf-8') as handle:
                layers[layer['partitionId']] = json.load(handle)
    return layers


def memberships(db_file, revision):
    with sqlite3.connect(pathlib.Path(db_file).resolve().as_uri() + '?mode=ro', uri=True) as db:
        db.execute('BEGIN')
        current = db.execute("SELECT value FROM meta WHERE key='semanticRevision'").fetchone()
        if not current or current[0] != revision:
            raise ValueError('地图生成期间游戏区划版本已改变')
        result = {}
        for partition, region, province in db.execute(
            "SELECT partition_id, region_id, member_subject_id FROM semantic_memberships "
            "WHERE relation='province' AND partition_id IN ('state','strategic_region')"
        ):
            key = (partition, int(region.split(':')[-1]))
            result.setdefault(key, []).append(int(province.split(':')[-1]))
        return result


def matching_faces(parts, seam_width=None):
    """Node both sides of each raster boundary before turning the lines back into faces."""
    if not seam_width and shapely.coverage_is_valid(parts):
        return parts
    lines = shapely.union_all(shapely.boundary(parts))
    if seam_width:
        _, north, _, south = shapely.total_bounds(parts)
        west = lines.intersection(LineString([(0, north), (0, south)]))
        east = lines.intersection(LineString([(seam_width, north), (seam_width, south)]))
        # The two edges of the bitmap become neighbours after projection.
        lines = shapely.union_all([lines, translate(west, seam_width), translate(east, -seam_width)])
    faces = shapely.get_parts(shapely.polygonize(shapely.get_parts(lines)))
    face, source = shapely.STRtree(parts).query(shapely.point_on_surface(faces), predicate='within')
    if len(np.unique(face)) != len(face) or not np.all(np.bincount(source, minlength=len(parts)) == 1):
        raise ValueError('共边整理后出现缺失、重叠或无法归属的省份块')
    matched = faces[face[np.argsort(source)]]
    if not np.all(shapely.equals(matched, parts)) or not shapely.coverage_is_valid(matched):
        raise ValueError('共边整理改变了省份边界')
    return matched


def preserved(candidate, witnesses):
    return (
        len(candidate) == len(witnesses)
        and np.all(shapely.get_type_id(candidate) == shapely.GeometryType.POLYGON)
        and np.all(shapely.covers(candidate, witnesses))
        and shapely.coverage_is_valid(candidate)
    )


def simplify(parts, tolerance, witnesses):
    if not tolerance:
        return parts, 0
    # Leave the small faces and the arcs surrounding them at their original size.
    editable = shapely.area(parts) > (4 * tolerance) ** 2
    for step in (tolerance, tolerance * 0.75):
        candidate = parts.copy()
        candidate[editable] = shapely.coverage_simplify(parts[editable], step, simplify_boundary=False)
        if preserved(candidate, witnesses):
            return candidate, step
    return parts, 0


def smooth(parts, witnesses, node, cli, distance, timeout):
    if not cli or not distance:
        return parts, 0, 'disabled'
    # Use files because Mapshaper's CLI redirects stdin through /dev/stdin on Windows.
    with tempfile.TemporaryDirectory(prefix='hoi4-smooth-') as work:
        before = os.path.join(work, 'before.geojson')
        after = os.path.join(work, 'after.geojson')
        features = [{'type': 'Feature', 'properties': {'face': i}, 'geometry': mapping(geom)}
                    for i, geom in enumerate(parts)]
        with open(before, 'w', encoding='utf-8') as handle:
            json.dump({'type': 'FeatureCollection', 'features': features}, handle, separators=(',', ':'))
        try:
            subprocess.run([node, cli, '-i', before, '-smooth', str(distance), 'no-prefilter',
                            'max-bend-angle=35', '-o', after],
                           check=True, capture_output=True, timeout=timeout)
            with open(after, encoding='utf-8') as handle:
                features = json.load(handle)['features']
            by_face = {item['properties']['face']: shape(item['geometry']) for item in features}
            candidate = np.array([by_face[i] for i in range(len(parts))], dtype=object)
            if len(features) == len(parts) and preserved(candidate, witnesses):
                return candidate, distance, 'applied'
            return parts, 0, 'coverage_guard'
        except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
            return parts, 0, f'smoother_failed:{type(error).__name__}'


def project(geo, parts):
    # Subdivide long shared segments before applying a curved transformation.
    segment = min((field.spacing for field in geo.fields), default=32) / 4

    def position(xy):
        # Opposite traversals of one arc must feed exactly the same input to the transform.
        xy = np.round(xy, 9)
        x, y = geo.real_position(xy[:, 0], xy[:, 1])
        return np.column_stack(((x - geo.x0) * 360 / geo.W, geo.inv_lat(y)))

    try:
        closed = matching_faces(parts, geo.W)
    except ValueError as error:
        raise ValueError('位图东西接缝：' + str(error)) from error
    pieces = shapely.transform(shapely.segmentize(closed, segment), position)
    if not np.all(shapely.is_valid(pieces)):
        raise ValueError('配准后省份边界发生折叠或自交')
    wrapped = []
    for geom in pieces:
        west, _, east, _ = geom.bounds
        if west >= -180 and east <= 180:
            wrapped.append(geom)
            continue
        bands = range(int(np.floor((west + 180) / 360)), int(np.floor((east + 180) / 360)) + 1)
        candidates = [translate(geom, -360 * band).intersection(WORLD) for band in bands]
        out = [part for geom in candidates for part in shapely.get_parts(geom)
               if part.geom_type in ('Polygon', 'MultiPolygon') and not part.is_empty]
        wrapped.append(shapely.union_all(out))
    projected = shapely.set_precision(wrapped, COORDINATE_PRECISION)
    if np.any(shapely.is_empty(projected)) or not np.all(shapely.is_valid(projected)):
        raise ValueError('配准或跨 180° 切分后存在无效或空省份')
    # Cutting and snapping can introduce a vertex on only one side of a straight edge.
    # Re-node the result and verify it represents exactly the same area.
    if not shapely.coverage_is_valid(projected):
        simple, owners = shapely.get_parts(projected, return_index=True)
        try:
            aligned = matching_faces(simple)
        except ValueError as error:
            raise ValueError('经纬度接缝：' + str(error)) from error
        groups = np.split(aligned, np.flatnonzero(np.diff(owners)) + 1)
        projected = np.array([shapely.coverage_union_all(group) for group in groups], dtype=object)
        if not shapely.coverage_is_valid(projected):
            raise ValueError('配准后共有边不一致')
    return projected


def merge_layers(projected, owners, layers, relationships):
    province_ids = np.array([feature['id'] for feature in layers['province']['features']])
    grouped = {}
    for pid, piece in zip(province_ids[owners], projected):
        grouped.setdefault(int(pid), []).append(piece)
    provincials = {pid: shapely.coverage_union_all(pieces) for pid, pieces in grouped.items()}
    result = {'province': provincials}
    for partition in ('state', 'strategic_region'):
        result[partition] = {
            feature['id']: shapely.coverage_union_all(
                [provincials[pid] for pid in relationships.get((partition, feature['id']), []) if pid in provincials])
            for feature in layers[partition]['features']
        }
    for partition, geoms in result.items():
        values = list(geoms.values())
        if np.any(shapely.is_empty(values)) or not np.all(shapely.is_valid(values)) or not shapely.coverage_is_valid(values):
            raise ValueError(f'配准后的 {partition} 存在空区划或边界冲突')
    return result


def build_overlay(geo, layers, relationships, tolerance, node, cli, distance, timeout):
    source = [shape(feature['geometry']) for feature in layers['province']['features']]
    parts, owners = shapely.get_parts(source, return_index=True)
    original_count = int(shapely.get_num_coordinates(parts).sum())
    witnesses = shapely.point_on_surface(parts)
    base = matching_faces(parts)
    simplified, used_tolerance = simplify(base, tolerance, witnesses)
    smoothed, used_distance, smoothing = smooth(simplified, witnesses, node, cli, distance, timeout)
    if used_distance:
        smoothed, _ = simplify(smoothed, distance, witnesses)
    # Try the strongest successful version first. A projection failure never publishes a partial layer.
    variants = [(smoothed, used_tolerance, used_distance)]
    if used_distance:
        variants.append((simplified, used_tolerance, 0))
    if used_tolerance:
        variants.append((base, 0, 0))
    failures = []
    for candidate, tol, dist in variants:
        try:
            projected = project(geo, candidate)
            result = merge_layers(projected, owners, layers, relationships)
            display_count = int(shapely.get_num_coordinates(projected).sum())
            if tol and display_count >= original_count:
                raise ValueError('处理后的省份节点没有减少')
            return result, {'method': 'matched_province_edges', 'parts': len(parts),
                            'inputVertices': original_count,
                            'displayVertices': display_count,
                            'simplifyPixels': tol, 'smoothPixels': dist,
                            'smoothing': smoothing if dist or not used_distance else 'projection_guard',
                            'rejectedVariants': failures}
        except (ValueError, shapely.errors.GEOSException) as error:
            failures.append(str(error))
    raise ValueError('；'.join(failures))
