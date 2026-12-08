import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test, expect} from '@playwright/test';
import {fromVectorTileJs, GeoJSONWrapper, type Feature} from '@maplibre/vt-pbf';
import type {LayerSpecification} from 'maplibre-gl';
import {attachBottomRelief} from '../web/map/bottom-relief.ts';
import {basemapProtocol} from '../web/map/engine.ts';
import {readPalette} from '../web/map/palette.ts';
import {basemapStyle} from '../web/map/style.ts';
import pointer from '../tests/fixtures/relief/pointer-style/v1.json' with {type: 'json'};

const dist = dirname(fileURLToPath(import.meta.resolve('maplibre-gl')));
const archive = 'https://render.test/feeds/tiles/basemap/fixture.pmtiles';
const viewport = {width: 480, height: 360};

function vectorTile(z: number, x: number, y: number) {
  const mid = 2 ** (z - 1), zoom = 2 ** (z - 10);
  const p = (u: number, v: number): [number, number] => [u * zoom - (x - mid) * 4096, v * zoom - (y - mid) * 4096];
  const box = (a: number, b: number, c: number, d: number, tags = {}): Feature => ({
    type: 3, tags, geometry: [[p(a,b), p(c,b), p(c,d), p(a,d), p(a,b)]],
  });
  const layer = (name: string, ...features: Feature[]) => Object.assign(new GeoJSONWrapper(features, {extent: 4096, version: 2}), {name});
  return fromVectorTileJs({layers: {
    earth: layer('earth', box(-4096, -4096, 0, 4096)),
    water: layer('water', box(0, -4096, 4096, 4096), box(-830, -150, -610, 150)),
    landuse: layer('landuse', box(-1000, -315, 900, 315, {kind: 'park'})),
  }});
}

// The broken heads either tinted the marine park (false depth edge) or let the
// opaque earth mask erase the dry park. Exercise the actual layer builder and
// tile protocol in a browser, including the lake hole and two sides of a tile seam.
for (const zoom of [10, 11]) test(`Chart preserves only dry park tint at z${zoom}`, async ({page}) => {
  const palette: Record<string, string> = {'--map-water': '#102050', '--map-land': '#a09070', '--map-park': '#308030', '--map-coast': '#dfbf9f'};
  const undo = (name: string, value: unknown) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {value, configurable: true});
    return () => old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name);
  };
  const resetDoc = undo('document', {documentElement: {dataset: {theme: 'light'}}});
  const resetStyle = undo('getComputedStyle', () => ({getPropertyValue: (key: string) => palette[key] ?? (/opacity|width/.test(key) ? '1' : '#eeeeee')}));
  let base, overlay: readonly LayerSpecification[] = [], before: string | readonly string[] | undefined;
  try {
    base = basemapStyle(readPalette(), {archive, assets: ''});
    await new Promise<void>((ready, unavailable) => {
      const engine = {setOverlay(_id: string, value: {layers: readonly LayerSpecification[]} | null, anchor: string) {
        if (value) { overlay = value.layers; before = anchor; }
      }} as Parameters<typeof attachBottomRelief>[0]['engine'];
      const handle = attachBottomRelief({engine, region: 'morro-bay', page: 'https://fixture.test/map',
        library: {addProtocol() {}}, fetchFn: async () => Response.json(pointer), seafloorOn: () => false, fieldOn: () => false,
        ready() { queueMicrotask(() => { handle.destroy(); ready(); }); }, unavailable});
    });
  } finally { resetStyle(); resetDoc(); }
  const layers = base.layers.filter(l => ['background', 'earth', 'parks', 'water', 'boundaries'].includes(l.id));
  const protocol = basemapProtocol(async ({url}) => {
    const xyz = /\/(\d+)\/(\d+)\/(\d+)$/.exec(url);
    if (!xyz) throw new Error('fixture tile needs z/x/y');
    return {data: vectorTile(Number(xyz[1]), Number(xyz[2]), Number(xyz[3]))};
  });
  await page.setViewportSize(viewport);
  await page.route('https://render.test/', route => route.fulfill({contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="map" style="position:absolute;inset:0"></div>'}));
  await page.route('https://render.test/lib/*', route => route.fulfill({contentType: 'text/javascript', path: join(dist, new URL(route.request().url()).pathname.split('/').pop()!)}));
  await page.route('https://render.test/feeds/tiles/basemap/**', async route => {
    const {data} = await protocol({url: `pmtiles://${route.request().url()}`}, new AbortController());
    if (!(data instanceof Uint8Array)) throw new Error('fixture tile did not return bytes');
    await route.fulfill({contentType: 'application/vnd.mapbox-vector-tile', body: Buffer.from(data)});
  });
  await page.goto('https://render.test/');
  type Pixel = number[];
  type Sample = Record<'landNorth' | 'landSouth' | 'landControl' | 'lake' | 'ocean' | 'oceanControl', Pixel>;
  const pixels = await page.evaluate<{plain: Sample; relief: Sample}, string>(async payload => {
    const {layers, overlay, before, archive, zoom} = JSON.parse(payload);
    const lib = '/lib/maplibre-gl.mjs';
    const maplibre = await import(lib);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#6090c0'; ctx.fillRect(0, 0, 16, 16);
    async function render(withRelief: boolean) {
      const renderLayers = [...layers];
      const sources: Record<string, unknown> = {basemap: {type: 'vector', tiles: [`${archive}/{z}/{x}/{y}`]}};
      if (withRelief) {
        const raster = overlay[0] as {source: string};
        sources[raster.source] = {type: 'image', url: canvas.toDataURL(), coordinates: [[0,.2],[.2,.2],[.2,-.2],[0,-.2]]};
        renderLayers.splice(renderLayers.findIndex((l: {id: string}) => l.id === before), 0, ...overlay);
      }
      const map = new maplibre.Map({container: 'map', style: {version: 8, sources, layers: renderLayers},
        center: [0, 0], zoom, fadeDuration: 0, interactive: false, attributionControl: false,
        canvasContextAttributes: {preserveDrawingBuffer: true}});
      try {
        await new Promise<void>((resolve, reject) => { map.once('idle', resolve); map.once('error', (e: {error: Error}) => reject(e.error)); });
        const gl = map.getCanvas().getContext('webgl2');
        if (!gl) throw new Error('MapLibre did not render to WebGL');
        const pixel = (lon: number, lat: number) => {
          const {x, y} = map.project([lon, lat]);
          const rgba = new Uint8Array(4);
          gl.readPixels(Math.round(x), gl.drawingBufferHeight - 1 - Math.round(y), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
          return Array.from(rgba);
        };
        return {landNorth: pixel(-.035, .008), landSouth: pixel(-.035, -.008), landControl: pixel(-.035,.034),
          lake: pixel(-.061, 0), ocean: pixel(.035,.008), oceanControl: pixel(.035,.034)};
      } finally { map.remove(); }
    }
    return {plain: await render(false), relief: await render(true)};
  }, JSON.stringify({layers, overlay, before, archive, zoom}));
  expect(pixels.plain.landNorth).not.toEqual(pixels.plain.landControl);
  expect(pixels.relief.landNorth).toEqual(pixels.plain.landNorth);
  expect(pixels.relief.landSouth).toEqual(pixels.plain.landSouth);
  expect(pixels.relief.landControl).toEqual(pixels.plain.landControl);
  expect(pixels.relief.lake).toEqual(pixels.relief.landControl); // no park tint through the earth mask
  expect(pixels.relief.ocean).toEqual(pixels.relief.oceanControl);
  expect(pixels.relief.ocean).toEqual([96, 144, 192, 255]); // not a blank or basemap-only result
});
