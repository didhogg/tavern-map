// Types for the part of shpjs 6.2.0 used here (lib/index.js exports `parseZip`).
declare module 'shpjs' {
  import type { FeatureCollection } from 'geojson'
  export type ShapefileCollection = FeatureCollection & { fileName?: string }
  /** Read a zipped shapefile (.shp/.dbf/.prj/.cpg); several shapefiles give an array. */
  export function parseZip(buffer: ArrayBuffer | Uint8Array, whiteList?: string[]): Promise<ShapefileCollection | ShapefileCollection[]>
}
