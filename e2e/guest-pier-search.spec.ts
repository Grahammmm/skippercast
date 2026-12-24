// AGE-5688 (J233): a first visitor typed "Santa Cruz fishing pier" and "Santa Cruz Municipal Wharf" at the home address and
// found nothing, while "Santa Cruz pier" listed another town's wharf first. The site's own front door answers on a loopback
// port with a synthetic forecast; nothing else is reachable.
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, sideScroll, type GuestOrigin} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});

const rows = (page: Page) => page.locator('.coast-results .row');
const wharf = (page: Page) => page.getByRole('heading', {level: 1, name: 'Santa Cruz Wharf', exact: true});
/** The count a screen reader hears, once the coastal names have arrived. */
const count = (page: Page, n: number) => expect(page.locator('.directory-head [role="status"]')).toHaveText('Results · ' + n);

test.describe('names for a pier', () => {
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size!);
    await page.goto('/');
  });
  /** Choose Shore, as the visitor did. The home page starts again from My boat after Back. */
  const shore = (page: Page) => page.locator('[data-do="setMode:Shore"]:visible').first().click();

  test('J233: four names for Santa Cruz Wharf open the same trip, and Back returns to the list', async ({page, site}, info) => {
    const search = page.locator('#search'), opened = new Set<string>();
    for (const [name, found] of [['Santa Cruz fishing pier', 2], ['Santa Cruz Municipal Wharf', 1], ['Santa Cruz pier', 2], ['Santa Cruz Wharf', 3]] as const) {
      await shore(page);
      await search.fill(name);
      await count(page, found);
      await expect(rows(page).first().locator('strong'), name).toHaveText('Santa Cruz Wharf');
      expect(await rows(page).count() + await page.locator('.port-grid .port-button').count(), name).toBe(found);
      expect(await sideScroll(page)).toBe(false);
      if (info.project.name === 'phone') await rows(page).first().tap();
      else await rows(page).first().click();
      await expect(wharf(page)).toBeVisible();
      opened.add(page.url());
      await page.goBack();
      await expect(page.getByRole('heading', {level: 1, name: 'Plan a fishing trip'})).toBeVisible();
      expect(page.url()).toBe(site.origin + '/');
    }
    expect([...opened]).toEqual([site.origin + site.scope + '#coast:p75']);
  });

  test('J233: the wharf is found and opened by keyboard, and stays listed while the name is typed', async ({page}) => {
    const search = page.locator('#search');
    await shore(page);
    await search.focus();
    await page.keyboard.type('Santa Cruz fi');
    for (const letter of 'shing pier') {
      await expect(rows(page).first().locator('strong')).toHaveText('Santa Cruz Wharf');
      await page.keyboard.type(letter);
    }
    await count(page, 2);
    await expect(search).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', {name: 'Clear search'})).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(rows(page).first()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(wharf(page)).toBeVisible();
  });

  test('J233: other towns, closures and unknown words keep their own answers', async ({page}) => {
    const search = page.locator('#search'), names = rows(page).locator('strong');
    await shore(page);
    await search.fill('Capitola fishing pier');
    await expect(names).toHaveText(['Capitola Wharf']);
    await search.fill('Avila fishing pier');
    await expect(rows(page).filter({has: page.locator('strong', {hasText: /^Avila Pier$/})}).locator('small')).toContainText('Listed closed');
    for (const name of ['Santa Cruz fishing license', 'Capitola Municipal Wharf', 'Davenport fishing pier']) {
      await search.fill(name);
      await expect(page.getByRole('heading', {name: 'No matching place'}), name).toBeVisible();
      await count(page, 0);
    }
  });
});
