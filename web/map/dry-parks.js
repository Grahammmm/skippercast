import {classifyRings, VectorTile} from '@mapbox/vector-tile';
import {fromVectorTileJs, GeoJSONWrapper} from '@maplibre/vt-pbf';
import {PbfReader} from 'pbf';
import clipping from 'polygon-clipping';
import {DRY_PARKS, PARK_KINDS} from './style.ts';

const EXTENT = 4096;

function polygons(layer, kinds) {
  const result = [];
  if (!layer) return result;
  const scale = EXTENT / layer.extent;
  for (let i = 0; i < layer.length; i++) {
    const feature = layer.feature(i);
    const kind = feature.properties.kind;
    if (feature.type !== 3 || (kinds && (typeof kind !== 'string' || !kinds.includes(kind)))) continue;
    for (const polygon of classifyRings(feature.loadGeometry())) {
      result.push(polygon.map(ring => ring.map(({x, y}) => [x * scale, y * scale])));
    }
  }
  return result;
}

/** Add one cosmetic layer without rewriting any original basemap layer or its tile buffer. */
export function addDryParks(bytes) {
  const {layers} = new VectorTile(new PbfReader(bytes));
  if (!layers.earth || !layers.landuse || layers[DRY_PARKS]) return bytes;
  const parks = polygons(layers.landuse, PARK_KINDS);
  if (!parks.length) return bytes;
  const dry = clipping.intersection(parks, polygons(layers.earth));
  if (!dry.length) return bytes;
  // Inland water can lie inside the earth polygons. Use the same polygonal
  // water layer as the base style; rivers drawn as lines are not land masks.
  const features = clipping.difference(dry, polygons(layers.water)).map(polygon => ({
    type: 3, tags: null, geometry: polygon.map(ring => ring.map(([x, y]) => [Math.round(x), Math.round(y)])),
  }));
  if (!features.length) return bytes;
  const dryParks = new GeoJSONWrapper(features, {version: 2, extent: EXTENT});
  dryParks.name = DRY_PARKS;
  const layer = fromVectorTileJs({layers: {[DRY_PARKS]: dryParks}});
  // An MVT is a protobuf with a repeated layer field; concatenation appends
  // one layer and preserves all original layers byte-for-byte in the result.
  const result = new Uint8Array(bytes.length + layer.length);
  result.set(bytes);
  result.set(layer, bytes.length);
  return result;
}
