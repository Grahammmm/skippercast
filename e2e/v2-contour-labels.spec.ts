import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {pngPixels} from './p04-paint-evidence.ts';

const FALLBACK = 'depth-contours-label-fallback';
const NATIVE = 'depth-contours-label';
type TestWindow = Window & {__contourTestMap?: import('maplibre-gl').Map};

// These cases read the ft-v3 label contract. A paired metre release keeps the region's ft-v3 pair as its feet reference
// (region.json contour_reference.feet and feet_overview), so read those exact bytes from whichever file the repo ships
// them in, check the SHA-256 before any browser opens, and serve them at the contour URLs under a legacy listing.
const REGION = new URL('../dist/regions/point-arguello-conception/', import.meta.url);
const FT_V3 = {
  'depth-contours.geojson': ['depth-reference.geojson', '92e23e3efdb79b40d69ff303654665536e39b86e8e13cff1ddef5f5c9301bea5'],
  'depth-contours-overview.geojson': ['depth-reference-overview.geojson', 'ded4984d29a833ab0d670dc6c5bfc1d220ee5b643dd5308702bef7edddf9883e'],
} as const;
type ContourFile = keyof typeof FT_V3;
const FT_V3_BYTES = Object.fromEntries(Object.entries(FT_V3).map(([file, [reference, sha256]]) => {
  const bytes = readFileSync(new URL(existsSync(new URL(reference, REGION)) ? reference : file, REGION));
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`Point Arguello ft-v3 fixture not qualified: ${file} drift`);
  return [file, bytes];
})) as Record<ContourFile, Buffer>;

async function serveFtV3(page: Page, edit?: (data: {features: unknown[]}) => void) {
  // A legacy listing names only the two contour files, so the app reads them as the region's own chart.
  await page.route('**/regions/point-arguello-conception/region.json', async route => {
    const response = await route.fetch();
    const index = await response.json();
    delete index.contour_reference;
    index.chart_files = index.chart_files.filter((file: string) => !file.startsWith('depth-reference'));
    await route.fulfill({response, json: index});
  });
  await page.route(/\/regions\/point-arguello-conception\/depth-contours(?:-overview)?\.geojson$/, route => {
    const bytes = FT_V3_BYTES[new URL(route.request().url()).pathname.split('/').pop() as ContourFile];
    if (!edit) return route.fulfill({body: bytes, contentType: 'application/geo+json'});
    const data = JSON.parse(bytes.toString('utf8'));
    edit(data);
    return route.fulfill({json: data, contentType: 'application/geo+json'});
  });
}

for (const [description, view, mixed] of [
  // The phone status column now starts below the measured (preview) top strip, so it covers the one 300 ft number that
  // -120.80 exposed only while the column hid under the strip; -120.76 keeps index numbers on open chart on every project.
  ['Point Arguello shows a depth number on the index contours at z11', '34.66000,-120.76000,11', false],
  ['Point Arguello shows a depth number on the index contours at z13', '35.04500,-120.64000,13', false],
  ['Native and fallback depth numbers paint on separate contours simultaneously', '34.66000,-120.80000,11', true],
] as const) {
  test(description, async ({page, pageErrors, v2}, info) => {
    if (info.project.name === 'laptop') await page.setViewportSize({width: 1440, height: 900});
    await page.clock.setFixedTime(new Date('2026-12-02T21:00:00Z'));
    // Route only the loopback MapLibre adapter. Production code does not expose the map.
    await page.route(/\/assets\/maplibre\.[a-f0-9]+\.js$/, async route => {
      const response = await route.fetch();
      await route.fulfill({response, body: await response.text() + `\n;import(import.meta.url).then(ns => {
        const lib = Object.values(ns).find(v => typeof v?.Map === 'function' && typeof v?.getVersion === 'function');
        if (!lib) return;
        const addSource = lib.Map.prototype.addSource;
        lib.Map.prototype.addSource = function(id, source) {
          if (id === 'depth-contours') window.__contourTestMap = this;
          return addSource.call(this, id, source);
        };
      });\n`});
    });
    const lon = -120.8, lat = 34.66, d = 360 / 2 ** 20, dy = d * Math.cos(lat * Math.PI / 180);
    const ll = (x: number, y: number): [number, number] => [lon + x * d, lat - y * dy];
    // Keep the real ft-v3 provenance and tier contract. The mixed case replaces the geometry
    // with a 290px straight run and a separate, sharply zigzagging index line.
    await serveFtV3(page, mixed ? data => {
      const feature = (depth: number, coordinates: number[][]) => ({type: 'Feature',
        properties: (data.features as {properties: {tier: string; depth_ft: number}}[]).find(f =>
          f.properties.tier === 'z11' && f.properties.depth_ft === depth)!.properties,
        geometry: {type: 'LineString', coordinates}});
      data.features = [feature(150, [ll(-145, -64), ll(145, -64)]),
        feature(60, Array.from({length: 11}, (_, i) => ll(-35 + 7 * i, 64 + (i % 2 ? 9 : -9))))];
    } : undefined);
    await v2.open('app', {region: 'point-arguello-conception', layout: 'chart', presentation: 'chart', profile: 'boat', diagnostics: '1', view});
    const keep = page.getByRole('button', {name: 'Keep Boat for now', exact: true});
    if (await keep.isVisible()) await keep.click();
    const anchor = () => page.evaluate(({fallback, native, mixed}) => {
      const map = (window as TestWindow).__contourTestMap;
      if (!map?.getLayer(fallback) || !map.getLayer('depth-contours-line-index')) return null;
      const canvas = map.getCanvas(), bounds = canvas.getBoundingClientRect();
      if (mixed) {
        const labels = map.queryRenderedFeatures({layers: [native]});
        if (!labels.some(f => f.properties.depth_ft === 150) || labels.some(f => f.properties.depth_ft === 60)) return null;
      }
      for (const f of map.queryRenderedFeatures({layers: [fallback]})) {
        if (f.geometry.type !== 'Point' || mixed && f.properties.depth_ft !== 60) continue;
        const [lon, lat] = f.geometry.coordinates;
        const pos = map.project([lon!, lat!]);
        // Match the line at the label anchor, not a same-depth line across the chart.
        const nearby = map.queryRenderedFeatures([[pos.x - 2, pos.y - 2], [pos.x + 2, pos.y + 2]], {
          layers: ['depth-contours-line-index'],
        });
        if (!nearby.some(line => line.properties.depth_ft === f.properties.depth_ft)) continue;
        const x = Math.round(bounds.left + pos.x), y = Math.round(bounds.top + pos.y);
        if (document.elementFromPoint(x, y) === canvas) return {x, y};
      }
      return null;
    }, {fallback: FALLBACK, native: NATIVE, mixed});
    await expect.poll(anchor, {message: 'the fallback number should be on its exposed index stroke, alongside native text in the mixed view'}).not.toBeNull();
    const {x, y} = (await anchor())!;
    const fallbackClip = {x: x - 20, y: y - 8, width: 40, height: 16};
    const nativeClip = mixed ? await page.evaluate(center => {
      const map = (window as TestWindow).__contourTestMap!;
      const pos = map.project(center), bounds = map.getCanvas().getBoundingClientRect();
      return {x: Math.round(bounds.left + pos.x) - 150, y: Math.round(bounds.top + pos.y) - 8, width: 300, height: 16};
    }, ll(0, -64)) : null;
    const clips = [[FALLBACK, fallbackClip], ...nativeClip ? [[NATIVE, nativeClip] as const] : []] as const;
    // Snapshot each label while both layers are still painted.
    const visible = await Promise.all(clips.map(async ([, clip]) => pngPixels(await page.screenshot({clip, scale: 'css'}))));
    for (const [i, [layer, clip]] of clips.entries()) {
      const withText = visible[i]!;
      await page.evaluate(layer => {
        const map = (window as TestWindow).__contourTestMap!;
        return new Promise<void>(resolve => {
          map.once('idle', () => resolve());
          map.setPaintProperty(layer, 'text-opacity-transition', {duration: 0});
          map.setPaintProperty(layer, 'text-opacity', 0);
        });
      }, layer);
      const hidden = pngPixels(await page.screenshot({clip, scale: 'css'}));
      let pixels = 0;
      for (let row = 0; row < withText.height; row++) for (let col = 0; col < withText.width; col++) {
        if (withText.pixel(col, row).some((v, i) => v !== hidden.pixel(col, row)[i])) pixels++;
      }
      expect(pixels, `${layer} paints pixels in the composed page`).toBeGreaterThan(50);
    }
    expect(pageErrors).toEqual([]);
  });
}
