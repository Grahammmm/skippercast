import {test, expect} from './fixtures.ts';
import {pngPixels} from './p04-paint-evidence.ts';

const FALLBACK = 'depth-contours-label-fallback';
const NATIVE = 'depth-contours-label';
type TestWindow = Window & {__contourTestMap?: import('maplibre-gl').Map};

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
    if (mixed) {
      // Keep the real ft-v3 provenance and tier contract. Replace the geometry
      // with a 290px straight run and a separate, sharply zigzagging index line.
      await page.route(/\/regions\/point-arguello-conception\/depth-contours(?:-overview)?\.geojson$/, async route => {
        const response = await route.fetch();
        const data = await response.json();
        const feature = (depth: number, coordinates: number[][]) => ({type: 'Feature',
          properties: data.features.find((f: {properties: {tier: string; depth_ft: number}}) =>
            f.properties.tier === 'z11' && f.properties.depth_ft === depth).properties,
          geometry: {type: 'LineString', coordinates}});
        data.features = [feature(150, [ll(-145, -64), ll(145, -64)]),
          feature(60, Array.from({length: 11}, (_, i) => ll(-35 + 7 * i, 64 + (i % 2 ? 9 : -9))))];
        await route.fulfill({response, json: data});
      });
    }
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
