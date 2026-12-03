"""Serve position queries from the original game province boundaries."""

import json
import pathlib
import sys

import numpy as np
import shapely
from shapely.geometry import Point, shape

from map_boundaries import project
from map_projection import Projection


class ProvinceIndex:
    def __init__(self, province_ids, pieces):
        polygons, owners = shapely.get_parts(pieces, return_index=True)
        self.ids = np.asarray(province_ids)[owners]
        self.tree = shapely.STRtree(polygons)

    @classmethod
    def load(cls, index_file):
        folder = index_file.parent
        index = json.loads(index_file.read_bytes())
        settings = json.loads((folder / 'georeference.json').read_bytes())
        if settings['method'] != index['georeference']['method'] or settings['status'] != 'aligned':
            raise ValueError('地图配准记录与图层不匹配')
        layer = next(item for item in index['layers'] if item['layerId'] == 'province-game-pixel')
        original = json.loads((folder / layer['file']).read_bytes())
        regions = original['features']
        if original['tavernMapHoi4']['mapId'] != index['mapId'] or not regions or len(regions) != layer['coverage']['coveredRegions']:
            raise ValueError('原始省份图与地图清单不匹配')
        pieces, owners = shapely.get_parts([shape(region['geometry']) for region in regions], return_index=True)
        ids = np.array([region['id'] for region in regions])[owners]
        return cls(ids, project(Projection.from_index(index, settings), pieces))

    def locate(self, longitude, latitude):
        meridians = (-180, 180) if abs(longitude) == 180 else (longitude,)
        hits = {int(self.ids[i]) for meridian in meridians
                for i in self.tree.query(Point(meridian, latitude), predicate='covered_by')}
        return sorted(hits)


def send(value):
    print(json.dumps(value, ensure_ascii=False, separators=(',', ':')), flush=True)


if __name__ == '__main__':
    try:
        provinces = ProvinceIndex.load(pathlib.Path(sys.argv[1]))
    except (OSError, ValueError, TypeError, KeyError, StopIteration, shapely.errors.GEOSException) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
    send({'ready': True})
    for line in sys.stdin:
        query = json.loads(line)
        send({'id': query['id'], 'provinces': provinces.locate(query['lon'], query['lat'])})
