// AGE-5688 (Duet task Grahammmm/duet-hermes#602, defect L06 of #562): "Find a spot" shows before the map can answer, and a tap in that
// time was lost. On the built edition, with the map file held back until the test lets it go.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {guestEdition, serveGuest} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};

test.describe('guest early tap', () => {
  let scope = '';
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
    scope = await serveGuest(page);
  });

  /** Open the map with its file held back. Call the result to let it through. */
  async function slowMap(page: Page): Promise<() => void> {
    let open = () => {};
    const ready = new Promise<void>(done => { open = done; });
    const map = (await guestEdition()).staticFiles.findLast(f => /^map\.[0-9a-f]{16}\.js$/.test(f));
    await page.route(`**${scope}${map}`, async route => { await ready; await route.fallback(); });
    await page.goto(scope + '?place=morro-bay&view=map');
    return open;
  }
  const button = (page: Page) => page.getByRole('button', {name: 'Find a spot', exact: true}).first();

  test('a tap before the map is ready opens the list once it is', async ({page}) => {
    const open = await slowMap(page);
    await button(page).click();
    await expect(page.locator('#sheet')).toBeHidden();
    open();
    await expect(page.locator('#sheet-title')).toHaveText('Find a spot');
    await expect(page.locator('#sheet')).toBeVisible();
  });

  test('a later tap elsewhere wins: no list opens over it', async ({page}) => {
    const open = await slowMap(page);
    await button(page).click();
    await page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Trip', exact: true}).click();
    await expect(page.getByText('Should I go?').first()).toBeVisible();
    open();
    await page.waitForTimeout(1500);
    await expect(page.locator('#sheet')).toBeHidden();
  });

  test('with no early tap, the map opens with no list', async ({page}) => {
    (await slowMap(page))();
    await expect(page.locator('#legend')).not.toBeEmpty();
    await page.waitForTimeout(1500);
    await expect(page.locator('#sheet')).toBeHidden();
  });
});
