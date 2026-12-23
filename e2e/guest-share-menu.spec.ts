// AGE-5688: the share menu's choice between a whole boat plan and its forecast lives in sharing.js, which loads on the first
// Share. On the built guest edition with an invented forecast. Links stay in the page and no request leaves the test.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {serveBoatRouting, serveGuest} from './guest-edition.ts';

const DAY = '2026-12-18', SHARING = /\/sharing\.[0-9a-f]{16}\.js$/;
const sizes = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}} as const;
test.beforeEach(async ({page}, info) => {
  await page.setViewportSize(sizes[info.project.name as keyof typeof sizes] ?? sizes.phone);
  await page.route('**/*', route => route.abort('blockedbyclient')); // the routes each test adds answer the edition's own files
  await page.addInitScript(() => {
    const kept = {links: [] as string[], refuse: false};
    Object.assign(window, {kept});
    Object.defineProperty(navigator, 'share', {value: undefined});
    Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (url: string) => { if (kept.refuse) throw Error('refused'); kept.links.push(url); }}});
  });
});
type Kept = {kept: {links: string[]; refuse: boolean}};
const copied = (page: Page) => page.evaluate(() => (window as unknown as Kept).kept.links.at(-1) ?? '');
const refuse = (page: Page, on: boolean) => page.evaluate(value => { (window as unknown as Kept).kept.refuse = value; }, on);
const loads = (page: Page) => {
  const seen: string[] = [];
  page.on('request', request => { if (SHARING.test(new URL(request.url()).pathname)) seen.push(request.url()); });
  return seen;
};

test('a boat plan shared from Trip offers the plan or the forecast alone, one choice at a time', async ({page}, info) => {
  const asked = loads(page), scope = await serveGuest(page, {warning: null});
  await serveBoatRouting(page);
  await page.goto(scope + `?place=morro-bay#seeDay:trip:Boat:${DAY}:10:reef-fish`);
  await page.getByRole('button', {name: /^Plan a boat day/}).click();
  await page.getByRole('dialog', {name: 'Plan a boat day'}).getByRole('button', {name: /^Show .+ on map$/}).click();
  await expect(page.getByRole('main')).toContainText('Weather used on all legs');
  await page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Trip'}).click();
  expect(asked).toEqual([]);

  const share = page.getByRole('button', {name: 'Share or save trip'}), dialog = page.getByRole('dialog'), choice = dialog.locator('[data-switch-share]');
  const copy = async () => {
    await dialog.getByRole('button', {name: 'Copy link'}).click();
    await expect(dialog.getByText('Link copied')).toBeVisible();
    return new URL(await copied(page));
  };
  const manual = async () => {
    await refuse(page, true);
    await dialog.getByRole('button', {name: 'Copy link'}).click();
    await expect(dialog.getByRole('heading', {name: 'Copy link manually'})).toBeVisible();
    const text = await dialog.locator('#trip-link').inputValue();
    expect(await dialog.locator('#trip-link').evaluate((e: HTMLTextAreaElement) => e.selectionEnd - e.selectionStart)).toBe(text.length);
    await expect(dialog.getByRole('button', {name: 'Select whole link'})).toBeVisible();
    await refuse(page, false);
    return text;
  };

  // The whole plan first.
  await share.click();
  await expect(dialog.getByRole('heading', {name: 'Share this boat plan'})).toBeVisible();
  await expect(choice).toHaveText(['Share forecast only']);
  await page.screenshot({path: info.outputPath('plan.png'), animations: 'disabled'});
  const plan = await copy();
  expect(plan.searchParams.get('plan')).toMatch(/^v1-/);
  expect(plan.hash).toBe(`#seeDay:map:Boat:${DAY}:10:reef-fish`);

  // The forecast alone, by the clipboard and by hand, then the plan again.
  await choice.click();
  await expect(dialog.getByRole('heading', {name: 'Share this trip'})).toBeVisible();
  await expect(choice).toHaveText(['Include boat plan']);
  await expect(choice).toBeFocused();
  await page.screenshot({path: info.outputPath('forecast.png'), animations: 'disabled'});
  const forecast = await copy();
  expect(forecast.searchParams.has('plan')).toBe(false);
  expect(forecast.hash).toBe(`#seeDay:trip:Boat:${DAY}:10:reef-fish`);
  await choice.click();
  await expect(choice).toHaveText(['Share forecast only']);
  expect((await copy()).href).toBe(plan.href);
  expect(await manual()).toBe(plan.href);
  await page.keyboard.press('Escape');
  await share.click();
  await expect(choice).toHaveText(['Share forecast only']);
  await choice.click();
  expect(await manual()).toBe(forecast.href);
  await page.screenshot({path: info.outputPath('manual.png'), animations: 'disabled'});

  // The map still holds the plan, and the menu came once.
  await page.keyboard.press('Escape');
  await page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Map'}).click();
  await expect(page.getByRole('main')).toContainText('Weather used on all legs');
  expect(asked).toHaveLength(1);
});

test('a trip with no plan is saved and shared with no choice to make', async ({page}) => {
  const asked = loads(page), scope = await serveGuest(page, {warning: null});
  await page.goto(scope + `?place=morro-bay#seeDay:trip:Charter:${DAY}:10:reef-fish`);
  const share = page.getByRole('button', {name: 'Share or save trip'}), dialog = page.getByRole('dialog');
  await share.click();
  await expect(dialog.getByRole('heading', {name: 'Share this trip'})).toBeVisible();
  await expect(dialog.locator('[data-switch-share]')).toHaveCount(0);
  await dialog.getByRole('button', {name: 'Save on this device'}).click();
  await expect(page.locator('.snapshot .saving')).toHaveText(/^Trip saved|offline copy/); // No service worker in this spec.
  await expect(share).toHaveAttribute('aria-pressed', 'true');
  await share.click();
  await expect(dialog.getByText('Saved on this device')).toBeVisible();
  await expect(dialog.getByRole('button', {name: 'Save on this device'})).toHaveCount(0);
  await expect(dialog.getByRole('button', {name: 'Forget saved trip'})).toBeVisible();
  expect(asked).toHaveLength(1);
});

test('without the menu’s file, Share opens nothing and says to reconnect', async ({page}) => {
  const scope = await serveGuest(page, {warning: null});
  let down = true;
  await page.route(url => SHARING.test(url.pathname), route => down ? route.abort() : route.fallback());
  await page.goto(scope + `?place=morro-bay#seeDay:trip:Boat:${DAY}:10:reef-fish`);
  const share = page.getByRole('button', {name: 'Share or save trip'});
  await share.click();
  await expect(page.getByText('Reconnect to share this trip.')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  down = false;
  await page.reload();
  await share.click();
  await expect(page.getByRole('dialog').getByRole('heading', {name: 'Share this trip'})).toBeVisible();
});
