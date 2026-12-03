# Georeference one game-map dataset automatically (bridge 2.8): find where the game
# map lies on the real Earth by aligning its land/sea outline with real coastlines
# (Natural Earth land polygons), then write WGS84 copies of the game layers.
#
# Model. HOI4 maps are drawn in a Miller cylindrical projection spanning 360 degrees
# of longitude:  lon = (x - x0) * 360 / W,  lat = inverse Miller((yeq - y) / (s * W / 2pi)).
# Three numbers are fitted per map (x0, yeq, s); every pixel counts with the real
# area it covers, so the poles do not dominate. Some maps move whole regions (vanilla
# moves the Americas by more than ten degrees), so a smooth local correction follows,
# found tile by tile, coarse to fine, and kept free of folds.
#
# The result is accepted only when the area-weighted land overlap reaches
# --min-overlap; otherwise the dataset stays game-pixel only and map-index.json says
# why. No control points or per-mod data are used.
#
# usage: georeference-map.py --dataset <folder with map-index.json> --provinces <bmp>
#                            --definition <csv> --land <ne_50m_land.geojson> --db <db>

import argparse
import hashlib
import json
import math
import os
import sys
import time

import cv2
import numpy as np
from affine import Affine
from rasterio.features import rasterize
from shapely.geometry import mapping, shape
from map_boundaries import PARTITIONS, build_overlay, memberships, read_layers
from map_projection import Field, Projection

RES = 0.1                      # real land grid: degrees per cell
NX, NY = int(360 / RES), int(180 / RES)
METHOD = 'coastline_miller_v2'


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as handle:
        for block in iter(lambda: handle.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def game_land(provinces, definition):
    img = cv2.imread(provinces, cv2.IMREAD_UNCHANGED)
    if img is None:
        raise SystemExit(f'could not read {provinces}')
    rgb = (img[:, :, 2].astype(np.uint32) << 16) | (img[:, :, 1].astype(np.uint32) << 8) | img[:, :, 0].astype(np.uint32)
    lut = np.zeros(1 << 24, dtype=np.uint8)
    with open(definition, encoding='utf-8-sig', errors='replace') as handle:
        for line in handle:
            p = line.strip().split(';')
            if len(p) < 5 or not p[0].isdigit() or p[0] == '0':
                continue
            try:
                key = (int(p[1]) << 16) | (int(p[2]) << 8) | int(p[3])
            except ValueError:
                continue
            if p[4].strip().lower() == 'land':
                lut[key] = 1
    return lut[rgb].astype(np.float32)


def real_land(path):
    with open(path, encoding='utf-8') as handle:
        data = json.load(handle)
    shapes = [(shape(f['geometry']), 1) for f in data['features'] if f.get('geometry')]
    return rasterize(shapes, out_shape=(NY, NX), transform=Affine(RES, 0, -180, 0, -RES, 90), fill=0, dtype='uint8').astype(np.float32)


class Georef(Projection):
    def __init__(self, land, real):
        height, width = land.shape
        super().__init__(width, height)
        self.land, self.real = land, real

    def sample_real(self, lon, lat):
        ry = np.clip(((90.0 - lat) / RES).astype(np.int64), 0, NY - 1)
        rx = (((lon + 180.0) % 360.0) / RES).astype(np.int64) % NX
        return self.real[ry, rx]

    @staticmethod
    def weight(lat):
        # real area of one Miller pixel, relative to the equator
        return np.cos(np.radians(lat)) * np.cos(0.8 * np.radians(lat))

    def down(self, f):
        h, w = self.H // f, self.W // f
        return cv2.resize(self.land[:h * f, :w * f], (w, h), interpolation=cv2.INTER_AREA)

    # ---- step 1: the three numbers ------------------------------------------------
    def search(self, f, yeqs, ss):
        G = (self.down(f) >= 0.5).astype(np.float32)
        h, w = G.shape
        FG = np.fft.rfft(G, axis=1)
        lon0 = ((np.arange(w) + 0.5) * f * 360.0 / self.W) % 360.0
        rx = (((lon0 + 180.0) % 360.0) / RES).astype(np.int64) % NX
        ys = (np.arange(h) + 0.5) * f
        best = (-1.0, None)
        for s in ss:
            for yeq in yeqs:
                lat = self.inv_lat(ys, yeq, s)
                ry = np.clip(((90.0 - lat) / RES).astype(np.int64), 0, NY - 1)
                P = (self.real[ry][:, rx] >= 0.5).astype(np.float32)
                wt = self.weight(lat)[:, None]
                corr = (np.fft.irfft(FG * np.conj(np.fft.rfft(P, axis=1)), n=w, axis=1) * wt).sum(axis=0)
                k = int(np.argmax(corr))
                overlap = corr[k] / ((G * wt).sum() + (P * wt).sum() - corr[k])
                if overlap > best[0]:
                    best = (float(overlap), (k * f, float(yeq), float(s)))
        return best

    def fit_global(self):
        H = self.H
        _, (x0, yeq, s) = self.search(8, np.arange(0.25 * H, 0.75 * H, 8), np.arange(0.90, 1.1001, 0.01))
        _, (x0, yeq, s) = self.search(4, np.arange(yeq - 12, yeq + 12.01, 1), np.arange(s - 0.0125, s + 0.01251, 0.0025))
        # longitude origin to one pixel
        G = (self.land >= 0.5).astype(np.float32)
        lat = self.inv_lat(np.arange(H) + 0.5, yeq, s)
        lon0 = ((np.arange(self.W) + 0.5) * 360.0 / self.W) % 360.0
        P = (self.real[np.clip(((90.0 - lat) / RES).astype(np.int64), 0, NY - 1)][:, (((lon0 + 180.0) % 360.0) / RES).astype(np.int64) % NX] >= 0.5).astype(np.float32)
        wt = self.weight(lat)[:, None]
        corr = (np.fft.irfft(np.fft.rfft(G, axis=1) * np.conj(np.fft.rfft(P, axis=1)), n=self.W, axis=1) * wt).sum(axis=0)
        self.x0, self.yeq, self.s = float(np.argmax(corr)), float(yeq), float(s)

    # ---- step 2: local correction, coarse to fine ------------------------------------
    @staticmethod
    def edges(a):
        b = cv2.GaussianBlur(a, (0, 0), 1.5)
        gx = cv2.Sobel(b, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(b, cv2.CV_32F, 0, 1, ksize=3)
        return np.sqrt(gx * gx + gy * gy)

    def level(self, f, T, STEP, S, tol):
        h, w = self.H // f, self.W // f
        G = self.down(f)
        yy, xx = np.mgrid[0:h, 0:w]
        lon, lat = self.to_lonlat((xx + 0.5) * f, (yy + 0.5) * f)
        P = self.sample_real(lon, lat)
        EG, EP = self.edges(G), self.edges(P)
        EPv = np.pad(EP, ((S, S), (0, 0)), mode='constant')
        centers, shifts, weights = [], [], []
        for ty in range(0, h - T + 1, STEP):
            for tx in range(0, w, STEP):
                g = EG[ty:ty + T][:, np.arange(tx, tx + T) % w]
                if g.sum() < 0.6 * T:
                    continue
                win = EPv[ty:ty + T + 2 * S][:, np.arange(tx - S, tx + T + S) % w]
                res = cv2.matchTemplate(np.ascontiguousarray(win, dtype=np.float32), np.ascontiguousarray(g, dtype=np.float32), cv2.TM_CCORR_NORMED)
                _, peak, _, loc = cv2.minMaxLoc(res)
                if abs(loc[0] - S) >= S - 1 or abs(loc[1] - S) >= S - 1:
                    continue  # best match on the edge of the search window: not found
                shifts.append((loc[0] - S, loc[1] - S))
                centers.append((ty + T / 2, tx + T / 2))
                weights.append(peak * min(float(g.sum()), 6.0 * T))
        info = {'downsample': f, 'tileDegrees': round(T * f * 360 / self.W, 1), 'searchDegrees': round(S * f * 360 / self.W, 1), 'tiles': len(shifts)}
        if not shifts:
            info['kept'] = 0
            return info
        centers = np.array(centers)
        shifts = np.array(shifts, dtype=float)
        weights = np.array(weights)
        keep = np.zeros(len(shifts), bool)
        for i, ((cy, cx), d) in enumerate(zip(centers, shifts)):
            dxs = np.abs(centers[:, 1] - cx)
            dxs = np.minimum(dxs, w - dxs)
            near = (np.abs(centers[:, 0] - cy) <= 1.5 * STEP) & (dxs <= 1.5 * STEP)
            if near.sum() >= 3:
                keep[i] = np.hypot(*(d - np.median(shifts[near], axis=0))) <= tol
        grid = max(1, STEP // 4)
        gy, gx = np.mgrid[0:h + grid:grid, 0:w:grid]
        out = np.zeros(gy.shape + (2,))
        den = np.zeros(gy.shape)
        sig = 0.75 * STEP
        for (cy, cx), d, wt, k in zip(centers, shifts, weights, keep):
            if not k:
                continue
            ddx = np.abs(gx - cx)
            ddx = np.minimum(ddx, w - ddx)
            gw = wt * np.exp(-((gy - cy) ** 2 + ddx ** 2) / (2 * sig * sig))
            out += gw[..., None] * d
            den += gw
        F = out / np.maximum(den, 1e-12)[..., None] * f
        spacing = grid * f
        columns = math.ceil(self.W / spacing)
        F, jmin, rounds = unfold(F[:, :columns], spacing, width=self.W)
        self.fields.append(Field(F, spacing, self.W))
        info.update({'kept': int(keep.sum()), 'maxShiftDegrees': round(float(np.abs(F).max() * 360 / self.W), 2),
                     'minAreaRatio': round(jmin, 3), 'unfoldRounds': rounds})
        return info

    def overlap(self, f=4):
        h, w = self.H // f, self.W // f
        G = self.down(f) >= 0.5
        yy, xx = np.mgrid[0:h, 0:w]
        lon, lat = self.to_lonlat((xx + 0.5) * f, (yy + 0.5) * f)
        P = self.sample_real(lon, lat) >= 0.5
        wt = self.weight(lat)
        union = (wt * (G | P)).sum()
        return float((wt * (G & P)).sum() / union) if union else 0.0

    def optical_flow(self, f=8):
        """Use OpenCV for the local correction after the geographic projection."""
        game = self.down(f)
        h, w = game.shape
        if min(h, w) < 32:
            return None
        yy, xx = np.mgrid[0:h, 0:w]
        lon, lat = self.to_lonlat((xx + 0.5) * f, (yy + 0.5) * f)
        earth = self.sample_real(lon, lat)
        # Give the solver real neighbours at both ends of the longitude seam.
        pad = w // 4

        def prepare(mask):
            expanded = np.pad(mask, ((0, 0), (pad, pad)), mode='wrap')
            return np.round(255 * cv2.GaussianBlur(expanded, (0, 0), 1)).astype(np.uint8)

        dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
        flow = dis.calc(prepare(game), prepare(earth), None)[:, pad:-pad]
        spacing = f * 4
        grid = flow[::4, ::4] * f
        if not np.all(np.isfinite(grid)):
            return None
        grid, ratio, rounds = unfold(grid, spacing, width=self.W)
        if ratio <= 0:
            return None
        return Field(grid, spacing, self.W), {'minAreaRatio': round(ratio, 4), 'unfoldRounds': rounds}


def cell_jacobian(F, spacing, width):
    # A bilinear cell's area ratio reaches its minimum at a corner.
    strides = np.full(F.shape[1], spacing, dtype=float)
    strides[-1] = width - spacing * (F.shape[1] - 1)
    horizontal = (np.roll(F, -1, axis=1) - F) / strides[None, :, None]
    vertical = np.diff(F, axis=0) / spacing
    right = np.roll(vertical, -1, axis=1)

    def area(dx, dy):
        return (1 + dx[..., 0]) * (1 + dy[..., 1]) - dx[..., 1] * dy[..., 0]

    top = np.minimum(area(horizontal[:-1], vertical), area(horizontal[:-1], right))
    bottom = np.minimum(area(horizontal[1:], vertical), area(horizontal[1:], right))
    cells = np.minimum(top, bottom)
    return np.minimum(np.pad(cells, ((0, 1), (0, 0)), mode='edge'),
                      np.pad(cells, ((1, 0), (0, 0)), mode='edge'))


def unfold(F, spacing, width, floor=0.3, limit=80):
    """Smooth the field only where the mapping folds or nearly folds, until it does not."""
    F = F.copy()
    for rounds in range(limit):
        J = cell_jacobian(F, spacing, width)
        bad = J < floor
        if not bad.any():
            return F, float(J.min()), rounds
        wrapped_bad = np.pad(bad, ((0, 0), (2, 2)), mode='wrap')
        mask = cv2.dilate(wrapped_bad.astype(np.uint8), np.ones((5, 5), np.uint8))[:, 2:-2] > 0
        pad = 8
        wrapped = np.concatenate([F[:, -pad:], F, F[:, :pad]], axis=1).astype(np.float32)
        blurred = cv2.GaussianBlur(wrapped, (0, 0), 2.0, borderType=cv2.BORDER_REPLICATE)[:, pad:-pad]
        F[mask] = blurred[mask]
    return F, float(cell_jacobian(F, spacing, width).min()), limit


def rounded_coords(coords):
    if coords and isinstance(coords[0], (float, int)):
        return [round(value, 6) for value in coords]
    return [rounded_coords(ring) for ring in coords]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--dataset', required=True)
    parser.add_argument('--provinces', required=True)
    parser.add_argument('--definition', required=True)
    parser.add_argument('--land', required=True)
    parser.add_argument('--db', required=True)
    parser.add_argument('--simplify-pixels', type=float, default=1)
    parser.add_argument('--smooth-pixels', type=float, default=0.5)
    parser.add_argument('--mapshaper')
    parser.add_argument('--node', default='node')
    parser.add_argument('--smoother-timeout', type=float, default=60)
    parser.add_argument('--min-overlap', type=float, default=0.85)
    parser.add_argument('--compare-optical-flow', action='store_true')
    args = parser.parse_args()
    started = time.time()
    index_path = os.path.join(args.dataset, 'map-index.json')
    with open(index_path, encoding='utf-8') as handle:
        index = json.load(handle)
    geo = Georef(game_land(args.provinces, args.definition), real_land(args.land))
    if geo.W != index.get('width') or geo.H != index.get('height'):
        raise SystemExit('provinces.bmp does not match the dataset size')
    geo.fit_global()
    global_overlap = geo.overlap()
    flow_overlap = None
    if args.compare_optical_flow:
        for scale in (8, 16):
            try:
                flow = geo.optical_flow(scale)
            except (cv2.error, AttributeError):
                break
            if flow is not None:
                geo.fields = [flow[0]]
                flow_overlap = geo.overlap()
                geo.fields = []
                break
    levels = [geo.level(16, 24, 12, 26, 3), geo.level(4, 64, 32, 28, 4)]
    final_overlap = geo.overlap()
    overlay = None
    diagnostics = None
    if final_overlap >= args.min_overlap:
        layers = read_layers(args.dataset, index)
        relationships = memberships(args.db, index['semanticRevision'])
        overlay, diagnostics = build_overlay(geo, layers, relationships, args.simplify_pixels, args.node,
                                             args.mapshaper, args.smooth_pixels, args.smoother_timeout)
    summary = {
        'method': METHOD,
        'status': 'aligned' if final_overlap >= args.min_overlap else 'not_aligned',
        'projection': 'miller_cylindrical_360',
        'params': {'x0': geo.x0, 'yeq': geo.yeq, 's': geo.s},
        'solver': 'coastline_tiles',
        'overlap': {'global': round(global_overlap, 4), 'final': round(final_overlap, 4), 'required': args.min_overlap},
        'levels': levels,
        'geometry': diagnostics,
        'land': {'source': 'Natural Earth 1:50m land (public domain)', 'file': os.path.basename(args.land), 'sha256': sha256_file(args.land)},
        'generatedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
    }
    if args.compare_optical_flow:
        summary['comparison'] = {'coastlineTiles': round(final_overlap, 4),
                                 'opencvDis': None if flow_overlap is None else round(flow_overlap, 4)}
    index['layers'] = [l for l in index.get('layers', []) if l.get('coordinateType') != 'WGS84']
    if summary['status'] == 'aligned':
        for layer in [l for l in index['layers'] if l.get('coordinateType') == 'game_pixel_top_left' and l.get('partitionId') in PARTITIONS]:
            with open(os.path.join(args.dataset, layer['file']), encoding='utf-8') as handle:
                source = json.load(handle)
            features = []
            for feature in source['features']:
                geometry = mapping(overlay[layer['partitionId']][feature['id']])
                geometry['coordinates'] = rounded_coords(geometry['coordinates'])
                props = dict(feature.get('properties') or {})
                props['registration'] = METHOD
                features.append({**feature, 'properties': props, 'geometry': geometry})
            layer_id = f"{layer['partitionId']}-wgs84"
            total = (layer.get('coverage') or {}).get('totalRegions', len(source['features']))
            coverage = {**(layer.get('coverage') or {}), 'status': 'complete' if len(features) == total else 'partial',
                        'coveredRegions': len(features), 'totalRegions': total}
            meta = dict(source.get('tavernMapHoi4') or {})
            meta.update({'layerId': layer_id, 'coordinateType': 'WGS84', 'geometryAccuracy': 'calibrated_game_raster',
                         'source': 'Shared province boundaries of the active game map, merged by game membership and aligned to Natural Earth coastlines.',
                         'coverage': coverage, 'registration': {k: summary[k] for k in ('method', 'solver', 'params', 'overlap')}})
            for key in ('pixelOrigin', 'yAxis', 'width', 'height'):
                meta.pop(key, None)
            name = f'{layer_id}.geojson'
            with open(os.path.join(args.dataset, name), 'w', encoding='utf-8') as handle:
                json.dump({'type': 'FeatureCollection', 'tavernMapHoi4': meta, 'features': features}, handle, ensure_ascii=False, separators=(',', ':'))
                handle.write('\n')
            index['layers'].append({'layerId': layer_id, 'partitionId': layer['partitionId'], 'file': name, 'coordinateType': 'WGS84',
                                    'geometryAccuracy': 'calibrated_game_raster', 'coverage': coverage, 'mapId': index.get('mapId')})
    summary['ms'] = int((time.time() - started) * 1000)
    index['georeference'] = summary
    with open(os.path.join(args.dataset, 'georeference.json'), 'w', encoding='utf-8') as handle:
        json.dump({**summary, 'fields': [{'spacing': f.spacing, 'shape': list(f.v.shape), 'values': np.round(f.v, 2).tolist()} for f in geo.fields]}, handle)
    # The bridge may read the index at any time: replace it in one step.
    with open(index_path + '.tmp', 'w', encoding='utf-8') as handle:
        json.dump(index, handle, ensure_ascii=False, indent=2)
        handle.write('\n')
    os.replace(index_path + '.tmp', index_path)
    print(json.dumps({k: summary[k] for k in ('status', 'params', 'overlap', 'ms')}, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except Exception as error:  # the bridge reports the last stderr line
        print(f'{type(error).__name__}: {error}', file=sys.stderr)
        sys.exit(1)
