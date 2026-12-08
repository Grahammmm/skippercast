// R8 t_961a3328 RETURN 1 (AGE-728): on a desktop map the legend's "not for navigation" warning sat at the legend's foot, and the legend
// scrolls inside the map column while the sticky time dock covers the column's lower edge, so the warning was below the fold or under the
// dock at 1200 x 800, 1440 x 900 and 1920 x 1080. It now heads the legend: on first paint, without scrolling anything, it is on screen and
// nothing is drawn over it.
import {test, expect} from './fixtures.ts';

for (const viewport of [{width: 1200, height: 800}, {width: 1440, height: 900}, {width: 1920, height: 1080}, {width: 1024, height: 768}]) {
  test(`the legend's not-for-navigation warning is visible and uncovered at ${viewport.width} x ${viewport.height}`, async ({page, v2}, info) => {
    test.skip(info.project.name !== 'laptop', 'the desktop map column only');
    await page.setViewportSize(viewport);
    await v2.open('app', {region: 'morro-bay', profile: 'boat'});
    const warning = page.locator('.app-chrome-left > .app-legend > .app-legend-warning');
    await expect(warning).toBeVisible();
    await expect(warning).toHaveText(/not for navigation/i);
    // The first-run profile question is a dialog over the whole page, not map chrome; answer it as a visitor would.
    const keep = page.getByRole('button', {name: 'Keep Boat for now', exact: true});
    if (await keep.isVisible()) await keep.click();
    await expect(keep).toBeHidden();
    const hits = await warning.evaluate(el => {
      const r = el.getBoundingClientRect(), dock = document.querySelector('.app-dock')!.getBoundingClientRect();
      const points: [number, number][] = [[r.left + 2, r.top + 2], [r.right - 2, r.top + 2], [r.left + 2, r.bottom - 2], [r.right - 2, r.bottom - 2]];
      const covering = points.map(([x, y]) => document.elementFromPoint(x, y)).filter(e => !e || (e !== el && !el.contains(e)));
      return {inView: r.top >= 0 && r.bottom <= innerHeight, aboveDock: r.bottom <= dock.top,
        covered: covering.map(e => e ? `${e.tagName}.${String(e.className).slice(0, 40)}` : 'nothing')};
    });
    expect(hits, 'the warning is on screen, above the time dock, and no element is drawn over any of its corners').toEqual({inView: true, aboveDock: true, covered: []});
  });
}
