import {test, expect} from './fixtures.ts';
import {pngPixels} from './p04-paint-evidence.ts';

const FALLBACK = 'depth-contours-label-fallback';
type TestWindow = Window & {__contourTestMap?: import('maplibre-gl').Map};

// Route only the loopback MapLibre adapter in these tests. Production code does not expose the map.
for (const [zoom, view] of [[11, '34.66000,-120.80000,11'], [13, '35.04500,-120.64000,13']] as const) {
  test(`Point Arguello shows a depth number on the index contours at z${zoom}`, async ({page, pageErrors, v2}, info) => {
    if (info.project.name === 'laptop') await page.setViewportSize({width: 1440, height: 900});
    await page.clock.setFixedTime(new Date('2026-12-02T21:00:00Z'));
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
    await v2.open('app', {region: 'point-arguello-conception', layout: 'chart', presentation: 'chart', profile: 'boat', diagnostics: '1', view});
    const keep = page.getByRole('button', {name: 'Keep Boat for now', exact: true});
    if (await keep.isVisible()) await keep.click();
    const anchor = () => page.evaluate(layer => {
      const map = (window as TestWindow).__contourTestMap;
      if (!map?.getLayer(layer) || !map.getLayer('depth-contours-line-index')) return null;
      const canvas = map.getCanvas(), bounds = canvas.getBoundingClientRect();
      for (const f of map.queryRenderedFeatures({layers: [layer]})) {
        if (f.geometry.type !== 'Point') continue;
        const [lon, lat] = f.geometry.coordinates;
        const pos = map.project([lon!, lat!]);
        // Check the line at the label anchor, not an unrelated line of the same depth across the chart.
        const nearby = map.queryRenderedFeatures([[pos.x - 2, pos.y - 2], [pos.x + 2, pos.y + 2]], {
          layers: ['depth-contours-line-index'],
        });
        if (!nearby.some(line => line.properties.depth_ft === f.properties.depth_ft)) continue;
        const x = Math.round(bounds.left + pos.x), y = Math.round(bounds.top + pos.y);
        if (document.elementFromPoint(x, y) === canvas) return {x, y};
      }
      return null;
    }, FALLBACK);
    await expect.poll(anchor, {message: 'matching depth text should be on an exposed index stroke'}).not.toBeNull();
    const {x, y} = (await anchor())!;
    const clip = {x: x - 20, y: y - 8, width: 40, height: 16};
    const visible = pngPixels(await page.screenshot({clip, scale: 'css'}));
    await page.evaluate(layer => {
      const map = (window as TestWindow).__contourTestMap!;
      return new Promise<void>(resolve => {
        map.once('idle', () => resolve());
        map.setLayoutProperty(layer, 'visibility', 'none');
      });
    }, FALLBACK);
    const hidden = pngPixels(await page.screenshot({clip, scale: 'css'}));
    let pixels = 0;
    for (let row = 0; row < visible.height; row++) for (let col = 0; col < visible.width; col++) {
      if (visible.pixel(col, row).some((v, i) => v !== hidden.pixel(col, row)[i])) pixels++;
    }
    expect(pixels, 'the label has painted pixels in the composed page').toBeGreaterThan(50);
    expect(pageErrors).toEqual([]);
  });
}
