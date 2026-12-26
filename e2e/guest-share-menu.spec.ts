// AGE-5688: the share menu's choice between a whole boat plan and its forecast lives in sharing.js, which loads on the first
// Share. On the built guest edition with an invented forecast. Links stay in the page and no request leaves the test.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, serveBoatRouting, serveGuest, sharedGuestURL, sideScroll} from './guest-edition.ts';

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

for (const [reading, wind, seas] of [['seas', 4, 4.1], ['wind', 10.1, 2]] as const) test(`a boat plan is shared at the backup limits, and only compared once backup ${reading} pass them`, async ({page}, info) => {
  const scope = await serveGuest(page, {warning: null}), read = GUEST_START - 3600, times = Array.from({length: 12}, (_, i) => GUEST_START + i * 3600);
  await serveBoatRouting(page);
  // The main forecast stays light until the last visit. Before that only the backup readings change.
  let backup = {wind: 10, seas: 4}, own = {wind: 4, seas: 2};
  await page.route('**' + scope + 'data/morro-bay.json', route => {
    const run = {issued: read - 3600}, point = {windAt: read, seaAt: read, second: {windAt: read, seaAt: read, missing: []}, hours: times.map(t => [t, own.wind, own.wind + 2, 90, own.seas, 10, 2, 9, 20000]),
      backup: [{...run, key: 'wind', name: 'NOAA GFS', alternate: false, values: times.map(t => [t, backup.wind])}, {...run, key: 'seas', name: 'ECMWF WAM', alternate: true, values: times.map(t => [t, backup.seas])}]};
    return route.fulfill({json: {id: 'morro-bay', saved: read, points: {central: point, north: point, south: point}, buoys: [], tides: {},
      zones: ['PZZ645', 'PZZ670'].map(zone => ({zone, checked: read, events: []})), shore: [{zone: 'CAZ340', checked: read, events: []}]}});
  });
  const SAID = 'Comparison only. No schedule or sharing. Backup wind or seas exceed the reference boat limits. Check marine bulletins.';
  const main = page.getByRole('main'), dialog = page.getByRole('dialog'), copy = dialog.getByRole('button', {name: 'Copy link'}), nav = page.getByRole('navigation', {name: 'Main'});
  const trip = scope + `?place=morro-bay#seeDay:trip:Boat:${DAY}:10:reef-fish`, planner = page.getByRole('dialog', {name: 'Plan a boat day'});

  await page.goto(trip);
  await expect(page.locator('.decision').first()).not.toContainText('Above comfort limits');
  await page.getByRole('button', {name: /^Plan a boat day/}).click();
  await planner.getByRole('combobox', {name: 'Back by'}).selectOption('14');
  await expect(planner).toContainText('Leave at');
  await planner.getByRole('button', {name: 'Share this plan'}).click();
  await expect(dialog.getByRole('heading', {name: 'Share this boat plan'})).toBeVisible();
  await expect(dialog.locator('[data-picture]')).toBeVisible();
  const order = (await dialog.getByText(/ · Morro Bay Public Launch · 12 kt$/).innerText()).split(' · ')[0]!;
  await copy.click();
  await expect(dialog.getByText('Link copied')).toBeVisible();
  const link = new URL(await copied(page));
  expect(link.searchParams.get('plan')).toMatch(/^v1-/);

  // The same link after the backup changed. The stops are there, with Trip's own warning in place of a schedule.
  backup = {wind, seas};
  await page.goto('about:blank');
  await page.goto(await sharedGuestURL(link));
  await expect(main.getByText(order, {exact: true})).toBeVisible();
  await expect(main).toContainText('Draft · Recheck');
  const compared = async () => {
    await expect(dialog.getByRole('heading', {name: 'Comparison only'})).toBeVisible();
    await expect(dialog).toContainText(SAID);
    await expect(copy).toHaveCount(0);
    await expect(dialog.locator('[data-picture], [data-do="sharePlan"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  };
  await page.getByRole('button', {name: 'Share or save map'}).click();
  await page.screenshot({path: info.outputPath('received.png'), animations: 'disabled'});
  await compared();
  await nav.getByRole('button', {name: 'Trip'}).click();
  await expect(page.locator('.decision').first()).toContainText('Backup wind or seas exceed the reference boat limits.');
  await page.screenshot({path: info.outputPath('trip.png'), animations: 'disabled'});
  await page.getByRole('button', {name: 'Share or save trip'}).click();
  await compared();

  // Planned again: the same comparison, which the map still opens. Without the route, the departure is shared as usual.
  await page.goto('about:blank');
  await page.goto(trip);
  await expect(page.locator('.decision').first()).toContainText('Above comfort limits');
  await page.getByRole('button', {name: /^Plan a boat day/}).click();
  await planner.getByRole('combobox', {name: 'Back by'}).selectOption('14');
  await expect(planner).toContainText(SAID);
  await expect(planner).not.toContainText(/Leave at|Back around|Share this plan|Above limits|Limits unknown/);
  await expect(planner).toContainText('Planning estimate · Not for navigation');
  await page.screenshot({path: info.outputPath('planner.png'), animations: 'disabled'});
  await planner.getByRole('button', {name: /^Show .+ on map$/}).click();
  await expect(main).toContainText('Draft · Recheck');
  expect(await sideScroll(page)).toBe(false);
  await page.getByRole('button', {name: /^Edit stop order/}).click();
  await planner.getByRole('button', {name: 'Hide route'}).click();
  await nav.getByRole('button', {name: 'Trip'}).click();
  await page.getByRole('button', {name: 'Share or save trip'}).click();
  await expect(dialog.getByRole('heading', {name: 'Share this trip'})).toBeVisible();
  await copy.click();
  await expect(dialog.getByText('Link copied')).toBeVisible();
  const departure = new URL(await copied(page));
  expect([departure.searchParams.has('plan'), departure.hash]).toEqual([false, `#seeDay:trip:Boat:${DAY}:10:reef-fish`]);

  // Once the main forecast has the same reading, the planner explains it once and still offers no schedule.
  own = {wind, seas};
  await page.goto('about:blank');
  await page.goto(trip);
  await page.getByRole('button', {name: /^Plan a boat day/}).click();
  await planner.getByRole('combobox', {name: 'Back by'}).selectOption('14');
  await expect(planner).toContainText(/Comparison only\. No schedule or sharing\. Conditions exceed the reference boat’s limits\. Compare another day\. At \d+ am, expect (seas of 4\.1 ft|wind of 10\.1 kt)/);
  await expect(planner).not.toContainText(/Backup wind or seas|Leave at|Share this plan/);
  await page.screenshot({path: info.outputPath('once.png'), animations: 'disabled'});
});

test('a boat day left open follows a newer forecast on Trip, and is shared as before when nothing changed', async ({page}, info) => {
  const scope = await serveGuest(page, {warning: null}), read = GUEST_START - 3600, last = GUEST_START + 7 * 3600;
  await serveBoatRouting(page);
  // Only the 2 pm hour, the return, gets rougher. The departure window stays light.
  let saved = read, seas = 2;
  await page.route('**' + scope + 'data/morro-bay.json', route => {
    const hours = Array.from({length: 12}, (_, i) => GUEST_START + i * 3600).map(t => [t, 4, 6, 90, t === last ? seas : 2, 10, 2, 9, 20000]);
    const point = {windAt: read, seaAt: read, second: {windAt: read, seaAt: read, missing: []}, hours};
    return route.fulfill({json: {id: 'morro-bay', saved, points: {central: point, north: point, south: point}, buoys: [], tides: {},
      zones: ['PZZ645', 'PZZ670'].map(zone => ({zone, checked: saved, events: []})), shore: [{zone: 'CAZ340', checked: saved, events: []}]}});
  });
  /** The page's own half-hourly check, `minutes` after it opened. */
  const check = async (minutes: number) => {
    saved = read + (minutes - 1) * 60;
    await page.clock.setFixedTime(new Date((read + minutes * 60) * 1000));
    const answer = page.waitForResponse(response => response.url().endsWith('data/morro-bay.json'));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await (await answer).finished();
  };
  const dialog = page.getByRole('dialog'), copy = dialog.getByRole('button', {name: 'Copy link'}), trip = page.locator('.decision').first(), stamp = page.locator('.snapshot time').first();
  const nav = page.getByRole('navigation', {name: 'Main'}), share = page.getByRole('button', {name: 'Share or save trip'});
  await page.goto(scope + `?place=morro-bay#seeDay:trip:Boat:${DAY}:10:reef-fish`);
  await page.getByRole('button', {name: /^Plan a boat day/}).click();
  await dialog.getByRole('combobox', {name: 'Back by'}).selectOption('14');
  await dialog.getByRole('button', {name: /^Show .+ on map$/}).click();
  await expect(page.getByRole('main')).toContainText('Weather used on all legs');
  await nav.getByRole('button', {name: 'Trip'}).click();
  const shared = async () => {
    await share.click();
    await expect(dialog.getByRole('heading', {name: 'Share this boat plan'})).toBeVisible();
    await copy.click();
    await expect(dialog.getByText('Link copied')).toBeVisible();
    await dialog.locator('[data-picture] summary').click();
    const picture = await dialog.locator('canvas[role=img]').getAttribute('aria-label');
    return {link: await copied(page), picture};
  };
  const before = await shared();
  expect(new URL(before.link).searchParams.get('plan')).toMatch(/^v1-/);
  expect(before.picture).toMatch(/Est\. return .*Lowest hourly comfort is \d+ out of 10/);

  // The same readings, checked again, with the menu and its picture open. The menu closes. The plan is the same.
  await check(31);
  await expect(dialog).toHaveCount(0);
  await expect(stamp).toHaveText(/6:30/);
  await expect(trip).toContainText('Includes your return.');
  expect(await shared()).toEqual(before);

  // A rougher return.
  seas = 4.2;
  await check(62);
  await expect(dialog).toHaveCount(0);
  await expect(stamp).toHaveText(/7:01/);
  await expect(trip).toContainText('Rough ride');
  await expect(trip).toContainText('Draft only. Conditions exceed the reference boat’s limits.');
  await page.screenshot({path: info.outputPath('trip.png'), animations: 'disabled'});
  const compared = async () => {
    await expect(dialog.getByRole('heading', {name: 'Comparison only'})).toBeVisible();
    await expect(dialog).toContainText('Comparison only. No schedule or sharing. Conditions exceed the reference boat’s limits.');
    await expect(copy).toHaveCount(0);
    await expect(dialog.locator('[data-picture], [data-do="sharePlan"]')).toHaveCount(0);
  };
  await share.click();
  await compared();
  await page.screenshot({path: info.outputPath('menu.png'), animations: 'disabled'});
  await page.keyboard.press('Escape');

  // The map keeps the stops to compare. With the forecast light again, its open menu offers the plan again.
  await nav.getByRole('button', {name: 'Map'}).click();
  await expect(page.getByRole('main')).toContainText('Draft · Rough ride');
  await expect(page.getByRole('button', {name: /^Edit stop order/})).toBeVisible();
  await page.getByRole('button', {name: 'Share or save map'}).click();
  await compared();
  seas = 2;
  await check(93);
  await expect(dialog.getByRole('heading', {name: 'Share this boat plan'})).toBeVisible();
  // Rough once more, with that menu open.
  seas = 4.2;
  await check(124);
  await compared();
  expect(await copied(page)).toBe(before.link);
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
