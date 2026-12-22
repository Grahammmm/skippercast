// AGE-5688 (Duet task Grahammmm/duet-hermes#453): guest labels say what the visitor gets. On the built edition, no network.
import {test, expect} from './fixtures.ts';
import {serveGuest, sideScroll} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};

test.describe('guest labels', () => {
  let scope = '';
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
    scope = await serveGuest(page, {warning: null});
  });

  test('the marine forecast links open the zones for this trip', async ({page}) => {
    await page.goto(scope + '?place=morro-bay&view=trip');
    await page.locator('.why[data-do="warnings"]').click();
    for (const zone of ['PZZ645', 'PZZ670'])
      await expect(page.locator('.marine-check').getByRole('link', {name: zone})).toHaveAttribute('href', 'https://forecast.weather.gov/shmrn.php?mz=' + zone.toLowerCase());
    expect(await sideScroll(page)).toBe(false);
  });

  test('bluefin tuna from shore is called an offshore fish, and only there', async ({page}) => {
    const note = page.getByText('Bluefin tuna live offshore and are not a usual catch from shore.');
    await page.goto(scope + '?place=morro-bay&view=trip#seeDay:trip:Shore:2026-12-19:7:bluefin');
    await expect(note).toBeVisible();
    await page.goto(scope + '?place=morro-bay&view=trip#seeDay:trip:Boat:2026-12-19:7:bluefin');
    await expect(page.locator('.decision')).toBeVisible();
    await expect(note).toHaveCount(0);
  });

  test('the map names its pins and both colors', async ({page}) => {
    await page.goto(scope + '?place=morro-bay&view=map#seeDay:map:Boat:2026-12-19:7:reef-fish');
    // By name, not position: other pins, such as the launch, can come before Spot A.
    await expect(page.getByRole('button', {name: /^Spot A, .+ mi .+, Fishing [\d.]+ out of 10$/})).toBeVisible();
    await expect(page.locator('#legend')).toContainText('Orange · surveyed rock');
    await expect(page.locator('#legend')).toContainText('Violet · estimated rock');
    await page.goto(scope + '?place=morro-bay&view=map#seeDay:map:Shore:2026-12-19:7:surfperch');
    const pins = page.getByRole('group', {name: 'Shore spots'}).getByRole('button');
    await expect(pins.first()).toBeVisible();
    for (const pin of await pins.all()) expect(await pin.getAttribute('aria-label')).toMatch(/^Spot [A-Z], .{3,}/);
  });

  test('an exact port lines up with the other results', async ({page}) => {
    await page.goto(scope + '?view=places');
    await page.locator('#search').fill('morro bay');
    const rows = page.locator('.coast-results .row');
    await expect(rows.nth(1)).toBeVisible();
    const left = (row: number, part: string) => rows.nth(row).locator(part).first().evaluate(node => node.getBoundingClientRect().left);
    for (const part of ['.symbol', '.symbol svg', 'strong']) expect(Math.abs(await left(0, part) - await left(1, part)), part).toBeLessThan(1.5);
    await rows.first().click();
    await expect(page).toHaveURL(/place=morro-bay/);
  });
});
