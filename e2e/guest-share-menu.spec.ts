// AGE-5688: the share menu's choice between a whole boat plan and its forecast lives in sharing.js, which loads on the first
// Share. On the built guest edition with an invented forecast. Links stay in the page and no request leaves the test.
import {readFile} from 'node:fs/promises';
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

// An advisory that begins after the departure forecast but before the planned return
// (one second after the 1 pm return of the three-hour trip, whose own instant is included)
// belongs on the local comparison. It must never unlock a schedule, copy, or share.
for (const sample of ['en', 'es', 'another zone missing', 'after return'] as const) test(`J426: download the warning for the entire boat day (${sample})`, async ({page}, info) => {
  const es = sample === 'es', partial = sample === 'another zone missing', later = sample === 'after return';
  const scope = await serveGuest(page, {warning: null}), saved = GUEST_START - 3600;
  await serveBoatRouting(page);
  const advisory = es ? 'Advertencia para embarcaciones pequeñas' : 'Small Craft Advisory';
  const from = GUEST_START + (later ? 7 : 6) * 3600 + 1, until = from + 7200;
  await page.route('**' + scope + 'data/morro-bay.json', route => {
    // The late event must not produce a picture even when rough seas at the return keep this a draft.
    const hours = Array.from({length: 12}, (_, i) => [GUEST_START + i * 3600, 4, 6, 90, later && i === 7 ? 4.2 : 2, 10, 2, 9, 20000]);
    const point = {windAt: saved, seaAt: saved, second: {windAt: saved, seaAt: saved, missing: []}, hours};
    const events = [{name: 'Small Craft Advisory', from, until, expires: until}];
    if (partial) events.push({name: 'Gale Warning', from: from + 3599, until, expires: until});
    return route.fulfill({json: {id: 'morro-bay', saved, points: {central: point, north: point, south: point}, buoys: [], tides: {},
      zones: (partial ? ['PZZ645'] : ['PZZ645', 'PZZ670']).map(zone => ({zone, checked: saved, events})), shore: [{zone: 'CAZ340', checked: saved, events: []}]}});
  });
  await page.goto(scope + `?place=morro-bay&lang=${es ? 'es' : 'en'}#seeDay:trip:Boat:${DAY}:10:reef-fish`);
  const dialog = page.getByRole('dialog'), trip = page.locator('.decision').first();
  await expect(trip).toBeVisible();
  await expect(trip).not.toContainText(advisory);
  await page.locator('[data-do="dayPlan"]:visible').first().click();
  await dialog.getByRole('combobox', {name: es ? 'Límite de regreso' : 'Back by'}).selectOption('14');
  if (!later) await expect(dialog).toContainText(advisory);
  await dialog.getByRole('button', {name: es ? /^Ver .+ en el mapa$/ : /^Show .+ on map$/}).click();
  await page.locator('.tabs [data-do="view:trip"]:visible').first().click();
  if (!later) await expect(trip).toContainText(advisory);
  await page.getByRole('button', {name: es ? 'Compartir o guardar la salida' : 'Share or save trip'}).click();
  if (later) {
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toContainText(advisory);
    await expect(dialog.locator('[data-warning-picture]')).toHaveCount(0);
    await expect(dialog).toContainText('Comparison only. No schedule or sharing. Conditions exceed the reference boat’s limits.');
    await expect(dialog.locator('[data-picture], [data-do="copyPlan"], [data-do="sharePlan"]')).toHaveCount(0);
    return;
  }
  const blocked = async () => {
    await expect(dialog.getByRole('heading', {name: es ? 'Solo para comparar' : 'Comparison only'})).toBeVisible();
    await expect(dialog).toContainText(advisory);
    await expect(dialog.locator('[data-do="copyPlan"], [data-do="sharePlan"], [data-picture-share], [data-picture]')).toHaveCount(0);
    expect(await copied(page)).toBe('');
  };
  await blocked();
  const warning = dialog.locator('[data-warning-picture]');
  await warning.locator('summary').click({timeout: 5000});
  const image = warning.getByRole('img');
  await expect(image).toHaveAccessibleName(new RegExp(advisory));
  if (partial) {
    await expect(image).toHaveAccessibleName(/Gale Warning from 2:00 pm/);
    await expect(image).toHaveAccessibleName(/Recheck the warning/);
  }
  await expect(image).toHaveAccessibleName(es ? /10:00–14:00 PT/ : /10 am–2 pm PT/);
  await expect(image).toHaveAccessibleName(es ? /desde las 13:00/ : /from 1:00 pm/);
  await expect(image).toHaveAccessibleName(es ? /No usar para navegar/ : /Not for navigation/);
  await expect(image).not.toHaveAccessibleName(/order|Cruise|A → B|12 kt|\d+\.\d+ nmi/);
  const button = warning.getByRole('button', {name: es ? 'Descargar PNG' : 'Download PNG'});
  await expect(button).toBeEnabled();
  await expect(button).toBeInViewport({ratio: 1});
  expect(await sideScroll(page)).toBe(false);
  await page.screenshot({path: info.outputPath('comparison.png')});
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  expect(download.suggestedFilename()).toMatch(/^skippercast-comparison-.*\.png$/);
  const savedImage = info.outputPath('warning.png');
  await download.saveAs(savedImage);
  // Check the downloaded file itself. A blank or stale PNG could pass the label check.
  const encoded = (await readFile(savedImage)).toString('base64');
  expect(await image.evaluate(async (art: HTMLCanvasElement, encoded) => {
    const file = new Image();
    file.src = 'data:image/png;base64,' + encoded;
    await file.decode();
    const {width, height} = art;
    if (file.naturalWidth !== width || file.naturalHeight !== height || width !== 1080) return false;
    const board = document.createElement('canvas');
    board.width = width;
    board.height = height;
    const paint = board.getContext('2d')!;
    paint.drawImage(file, 0, 0);
    const actual = paint.getImageData(0, 0, width, height).data;
    const expected = art.getContext('2d')!.getImageData(0, 0, width, height).data;
    return actual.some((v, i) => i % 4 === 0 && v !== actual[0]) && actual.every((v, i) => v === expected[i]);
  }, encoded)).toBe(true);
  await blocked();
  // Keeping the menu open is not permission to use an outdated image.
  await page.clock.setFixedTime(new Date((GUEST_START + 3 * 3600) * 1000));
  await button.click();
  await expect(button).toBeDisabled();
  await expect(image).toHaveCount(0);
  await blocked();
});

for (const lang of ['en', 'es'] as const) test(`a later return comparison stays out of the forecast link (${lang})`, async ({page}) => {
  const es = lang === 'es', scope = await serveGuest(page, {warning: null}), saved = GUEST_START - 3600;
  const day = new Date(GUEST_START * 1000).toLocaleDateString('sv-SE', {timeZone: 'America/Los_Angeles'});
  const hash = `#seeDay:trip:Boat:${day}:10:halibut`;
  await page.route('**' + scope + 'data/morro-bay.json', route => {
    const hours = Array.from({length: 12}, (_, i) => [GUEST_START + i * 3600, 4, 6, 90, 12, 16, 2, 9, 20000]);
    const point = {windAt: saved, seaAt: saved, second: {windAt: saved, seaAt: saved, missing: []}, hours};
    return route.fulfill({json: {id: 'morro-bay', saved, points: {central: point, north: point, south: point}, buoys: [], tides: {},
      zones: ['PZZ645', 'PZZ670'].map(zone => ({zone, checked: saved, events: []})), shore: [{zone: 'CAZ340', checked: saved, events: []}]}});
  });

  const dialog = page.getByRole('dialog'), share = page.getByRole('button', {name: es ? 'Compartir o guardar la salida' : 'Share or save trip'});
  const forecast = es ? '10:00 – 13:00 PT' : '10 am – 1 pm PT';
  const local = es ? 'El enlace solo incluye el pronóstico de tres horas, hasta las 13:00. La comparación con regreso a las 14:00 se queda en este dispositivo.'
    : 'The link only includes the three-hour forecast, through 1 pm. The 2 pm return comparison stays on this device.';
  const open = async () => {
    await share.click();
    await expect(dialog.getByRole('heading', {name: es ? 'Compartir esta salida' : 'Share this trip'})).toBeVisible();
    await expect(dialog).toContainText(forecast);
    await expect(dialog.locator('[data-switch-share]')).toHaveCount(0);
  };
  const copy = async (count: number) => {
    await dialog.locator('[data-do="copyPlan"]').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as Kept).kept.links.length)).toBe(count);
    return new URL(await copied(page));
  };

  await page.goto(scope + `?place=morro-bay&lang=${lang}` + hash);
  await open();
  await expect(dialog.getByText(local, {exact: true})).toHaveCount(0);
  const plain = await copy(1);
  await page.keyboard.press('Escape');

  await page.locator('[data-do="dayPlan"]:visible').first().click();
  await dialog.getByRole('combobox', {name: es ? 'Límite de regreso' : 'Back by'}).selectOption('14');
  await expect(dialog.locator('[data-day-period]')).toHaveText(es ? '10:00–14:00' : '10 am–2 pm');
  await expect(dialog).toContainText(es ? 'Solo para comparar. Sin horario ni opción de compartir.' : 'Comparison only. No schedule or sharing.');
  await expect(dialog.locator('[data-share-route]')).toHaveCount(0);
  await page.keyboard.press('Escape'); // The planner opened on Map; leave the comparison unplotted.
  await page.locator('.tabs [data-do="view:trip"]:visible').first().click();
  await open();
  await expect(dialog.getByText(local, {exact: true})).toBeVisible();
  expect(await sideScroll(page)).toBe(false);
  const link = await copy(2);
  expect(link.href).toBe(plain.href);
  expect(link.searchParams.has('plan')).toBe(false);
  expect(link.hash).toBe(hash);

  // Follow the real public link parser in memory. A fresh document sees only the original forecast.
  await page.goto(await sharedGuestURL(link));
  await open();
  await expect(dialog.getByText(local, {exact: true})).toHaveCount(0);
});

for (const lang of ['en', 'es'] as const) test(`J434: both unsent pictures carry Trip’s seasonal caution (${lang})`, async ({page}, info) => {
  const es = lang === 'es', scope = await serveGuest(page);
  const start = Date.parse('2027-01-01T15:00:00Z') / 1000, saved = start - 3600;
  const day = new Date(start * 1000).toLocaleDateString('sv-SE', {timeZone: 'America/Los_Angeles'});
  await page.clock.setFixedTime(new Date(saved * 1000));
  await page.route('**' + scope + 'data/morro-bay.json', route => {
    const hours = Array.from({length: 12}, (_, i) => [start + i * 3600, 4, 6, 90, 2, 10, 2, 9, 20000]);
    const second = saved - (es ? 19 : 20) * 3600;
    const point = {windAt: saved - 3600, seaAt: saved - 3600, second: {windAt: second, seaAt: second, missing: []}, hours};
    // A current marine advisory that ends before the selected 1 pm departure.
    const event = {name: 'Small Craft Advisory', from: saved - 60, until: start + 3600, expires: start + 3600};
    return route.fulfill({json: {id: 'morro-bay', saved, points: {central: point, north: point, south: point}, buoys: [], tides: {},
      zones: ['PZZ645', 'PZZ670'].map(zone => ({zone, checked: saved, events: [event]})), shore: [{zone: 'CAZ340', checked: saved, events: []}]}});
  });
  type Preview = HTMLCanvasElement & {lines?: {text: string; top: number; bottom: number; fits: boolean}[]};
  await page.addInitScript(() => {
    const draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      if (this.canvas.width === 1080) {
        const m = this.measureText(text);
        ((this.canvas as Preview).lines ??= []).push({text, top: y - m.actualBoundingBoxAscent,
          bottom: y + m.actualBoundingBoxDescent, fits: m.width <= (maxWidth ?? Infinity) && x + m.width <= this.canvas.width});
      }
      return maxWidth === undefined ? draw.call(this, text, x, y) : draw.call(this, text, x, y, maxWidth);
    };
  });

  const privateNote = 'Private boat note, not for pictures';
  await page.goto(scope + `?place=morro-bay&lang=${lang}&note=${encodeURIComponent(privateNote)}#seeDay:trip:Boat:${day}:13:reef-fish`);
  const warning = page.locator('.decision p.data-warning strong');
  await expect(warning).toContainText(es ? 'Cerrado para la pesca desde embarcación' : 'Closed to boats through March 31');
  const caution = await warning.innerText();
  const name = new RegExp(caution.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const run = es ? 'NOAA GFS + ECMWF · el modelo más antiguo es de hace 19 h' : 'NOAA GFS + ECMWF · oldest run 20h old';
  await expect(page.locator('.trip-head .snapshot [data-do="sources"]').first()).toContainText(run);
  await info.attach('trip', {body: await page.screenshot(), contentType: 'image/png'});
  await page.locator('[data-do="saveTrip"]:visible').first().click();
  const picture = page.getByRole('dialog').locator('[data-picture]');
  await picture.locator('summary').click();
  for (const [height, format] of [[1350, 'post'], [1920, 'story']] as const) {
    await picture.locator(`[data-height="${height}"]`).click();
    await expect(picture.locator('[role=status]').filter({hasText: `1080 × ${height} · PNG`}).first()).toBeVisible();
    const canvas = picture.locator(`canvas[role=img][height="${height}"][width="1080"]`);
    const {drawn, png} = await canvas.evaluate((art: Preview) => ({drawn: art.lines!, png: art.toDataURL().split(',')[1]!}));
    const lines = drawn.map(line => line.text).join(' ');
    await info.attach(format, {body: Buffer.from(png, 'base64'), contentType: 'image/png'});
    await expect.soft(canvas).toHaveAccessibleName(name, {timeout: 1000});
    expect.soft(lines).toContain(caution);
    const alt = await canvas.getAttribute('aria-label');
    expect(alt).toContain(run);
    for (const text of [es ? 'Advertencia para embarcaciones pequeñas' : 'Small Craft Advisory',
      es ? 'barra del puerto' : 'harbor bar']) {
      expect(alt).toContain(text);
      expect(lines).toContain(text);
    }
    const savedTime = es ? /Pronóstico guardado el .* a las 0?6:00 PT/ : /Forecast saved Jan 1 at 6:00 am PT/;
    expect(lines).toMatch(savedTime);
    expect(alt).toMatch(savedTime);
    const stamp = drawn.find(line => savedTime.test(line.text))!;
    const provenance = drawn.find(line => line.text === run)!;
    const recheck = drawn.at(-1)!; // Final local-conditions caution, below the models.
    expect(provenance.fits).toBe(true);
    expect(stamp.bottom).toBeLessThan(provenance.top);
    expect(provenance.bottom).toBeLessThan(recheck.top);
    expect(recheck.bottom).toBeLessThan(height);
    expect(lines).not.toContain(privateNote);
    expect(alt).not.toContain(privateNote);
  }
  expect(await copied(page)).toBe('');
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
