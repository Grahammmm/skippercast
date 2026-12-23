// AGE-5688: a guest who opens a score reads why this trip has it, comfort first, with the rules one closed disclosure below.
// The built guest edition with an invented rough morning. The readings are made up.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, serveGuest, sideScroll} from './guest-edition.ts';

const TRIP = '?place=morro-bay&view=trip#seeDay:trip:Boat:2026-12-18:7:reef-fish';
const COMFORT = 'At 8 am, NOAA forecasts waves from the northwest every 12 seconds. With seas of 6.6 ft and gusts of 18 kt, the ride should feel rough.';
type Row = [wind: number, gust: number, seas: number];
const ROUGH: Row[] = [[9, 14, 6.1], [10, 16, 6.6], [11, 18, 6.4]], QUIET: Row[] = [[4, 6, 2], [4, 6, 2], [4, 6, 2]];

/** Serve the edition with these three hours, both zones checked, and `models` read. */
async function serve(page: Page, rows: Row[], models: 'both' | 'NOAA' = 'both', warning: string | null = null): Promise<string> {
  const scope = await serveGuest(page, {warning}), read = GUEST_START - 3600;
  const hours = rows.map(([wind, gust, seas], i) => [GUEST_START + i * 3600, wind, gust, 310, seas, 12, 1, 9, 20000]), at = hours.map(h => h[0]);
  const point = {seaAt: read, windAt: read, hours, waveFrom: at.map(t => [t, 300]),
    second: models === 'both' ? {seaAt: read, windAt: read, missing: [], coast: []} : {seaAt: null, windAt: null, missing: at, coast: at}};
  const events = warning ? [{name: warning, from: read - 3600, until: GUEST_START + 43200, expires: GUEST_START + 43200}] : [];
  await page.route('**/data/morro-bay.json', route => route.fulfill({json: {id: 'morro-bay', saved: read, points: {central: point, north: point, south: point}, buoys: [], tides: {},
    zones: ['PZZ645', 'PZZ670'].map(zone => ({zone, checked: read, events})), shore: [{zone: 'CAZ340', checked: read, events: []}]}}));
  return scope;
}
const sizes = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}} as const;
test.beforeEach(async ({page}, info) => page.setViewportSize(sizes[info.project.name as keyof typeof sizes] ?? sizes.phone));

test('each score opens on its own reason, and the keyboard opens the rules', async ({page, v2}) => {
  const scope = await serve(page, ROUGH);
  await page.goto(scope + TRIP);
  await expect(page.locator('.decision .why')).toContainText('Seas peak at 6.6 ft and gusts at 18 kt. Expect it to feel rough.');
  const dialog = page.getByRole('dialog'), reasons = dialog.locator('[data-why]'), rules = dialog.locator('details.spot-score');
  for (const i of [0, 1]) {
    await page.locator('.decision .score').nth(i).focus();
    await page.keyboard.press('Enter');
    await expect(reasons).toHaveText([COMFORT, /^For reef fish in December, the starting score is 3\.7, .*minus [\d.]+ for seas and wind\.$/]);
    await expect(dialog.locator('h3').first()).toContainText('Comfort 2/10');
    await expect(rules).not.toHaveAttribute('open');
    await expect(dialog.getByText('our reference boat scores 10')).toBeHidden();
    // Both reasons and the way to the rules fit without scrolling.
    for (const part of [reasons.first(), reasons.last(), rules.locator('summary')]) await expect(part).toBeInViewport({ratio: 1});
    expect(await sideScroll(page)).toBe(false);
    await v2.a11y('guest score reasons', 'dialog');
    // Tab reaches the disclosure from the top of the sheet.
    for (let n = 0; n < 4 && !await rules.locator('summary').evaluate(e => e === document.activeElement); n++) await page.keyboard.press('Tab');
    await expect(rules.locator('summary')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog.getByText('our reference boat scores 10')).toBeVisible();
    await expect(dialog.getByText('We average three hourly scores')).toBeVisible();
    expect(await dialog.evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  }
});

test('one model or an alert never reads as a calm trip', async ({page}) => {
  let scope = await serve(page, QUIET, 'NOAA');
  await page.goto(scope + TRIP);
  const dialog = page.getByRole('dialog'), reasons = dialog.locator('[data-why]');
  await page.locator('.decision .score').nth(1).click();
  await expect(reasons.first()).toHaveText('Some hours or readings are missing. Even with seas of 2 ft and wind of 4 kt, the estimate stops at 5/10, so don’t count on calm.');
  scope = await serve(page, QUIET, 'both', 'Gale Warning');
  await page.reload();
  await page.locator('.decision .score').nth(1).click();
  await expect(reasons).toHaveText(['The Gale Warning makes this a poor time to head out by boat.', 'A marine alert (Gale Warning) limits fishing to 1/10.']);
});

test('a slow or lost reasons file leaves the rules open, and the reasons follow when it arrives', async ({page}) => {
  const scope = await serve(page, ROUGH);
  let lost = true, release = () => {};
  const held = new Promise<void>(done => { release = done; });
  await page.route('**/reasons.*.js', async route => { if (lost) return route.abort(); await held; return route.fallback(); });
  await page.goto(scope + TRIP);
  const dialog = page.getByRole('dialog'), rules = dialog.locator('details.spot-score');
  await page.locator('.decision .score').nth(1).click();
  await expect(rules).toHaveAttribute('open');
  await expect(dialog.getByText('our reference boat scores 10')).toBeVisible();
  await expect(dialog.locator('[data-why]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  // A browser remembers a failed module for the life of the page, so a new visit asks again.
  lost = false;
  await page.reload();
  await page.locator('.decision .score').nth(1).focus();
  await page.keyboard.press('Enter');
  await expect(rules).toHaveAttribute('open');
  release();
  await expect(dialog.locator('[data-why]').first()).toHaveText(COMFORT);
  await expect(rules).not.toHaveAttribute('open');
  expect(await dialog.evaluate(e => e.contains(document.activeElement)), 'the keyboard stays in the sheet').toBe(true);
});
