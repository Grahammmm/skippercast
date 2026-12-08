// R8 t_febd442e RETURN 1 (AGE-727): on a phone the map's status notes, including the depth-shading "NOT FOR NAVIGATION"
// line, sat under the top strip. The presentation column started at a fixed --app-strip offset, but a long region
// name, the preview reason or a taller card makes the strip deeper (production Crescent City at 390 x 844: strip foot
// y 282, column top y 152). The column (Chart/2D/3D switch and every status note) now starts below the strip's
// measured height; a one-line strip keeps the old offset.
import {test, expect} from './fixtures.ts';

for (const region of ['crescent-city', 'point-arena-bodega', 'morro-bay']) {
  test(`the phone map's status column starts below the top strip in ${region}`, async ({page, v2}, info) => {
    test.skip(info.project.name !== 'phone', 'the phone layout only');
    for (const viewport of [{width: 390, height: 844}, {width: 360, height: 740}]) {
      await page.setViewportSize(viewport);
      await v2.open('app', {region, profile: 'boat'});
      const keep = page.getByRole('button', {name: 'Keep Boat for now', exact: true});
      if (await keep.isVisible()) await keep.click();
      await expect(keep).toBeHidden();
      await expect(page.locator(`.app-top .app-location[data-region="${region}"]`)).toBeVisible();
      await expect(page.locator('.app-presentation .ui-segmented')).toBeVisible();
      await expect.poll(() => page.evaluate(() => {
        const strip = document.querySelector('.app-top')!.getBoundingClientRect();
        const column = document.querySelector('.app-presentation')!.getBoundingClientRect();
        return {stripFoot: Math.ceil(strip.bottom), below: column.top >= strip.bottom};
      }), `${viewport.width} x ${viewport.height}: the status column starts below the top strip`).toMatchObject({below: true});
    }
    if (region === 'morro-bay') {
      // One-line strip: the column keeps its designed offset (strip + touch row + gap).
      await page.setViewportSize({width: 390, height: 844});
      await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('.app-presentation')!.getBoundingClientRect().top))).toBe(152);
    }
  });
}
