// AGE-5688 · J391: the first tap on Share or save trip was lost if the page drew the same trip again before the menu's file arrived.
// On the built guest edition, served by its own front door on a loopback port with invented weather. The file waits until the test lets
// it go, so no case depends on time. No request leaves that site, nothing is copied and nothing is saved.
import type {Page, Request} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {GUEST_START, guestOrigin, type GuestOrigin} from './guest-edition.ts';

const NOW = GUEST_START - 3600, HOUR = 3600, SHARING = /\/sharing\.[0-9a-f]{16}\.js$/, RECONNECT = 'Reconnect to share this trip.';
const TRIP = '?place=san-diego&lang=en#seeDay:trip:Charter:2026-12-20:13:reef-fish';
interface Gate {asked: Promise<void>; release: () => void}
/** Holds the first request for a matching file. `asked` settles when the site has that request. */
function gate(site: GuestOrigin, file: RegExp): Gate {
  let release = () => {}, arrived = () => {};
  const wait = new Promise<void>(done => { release = done; }), asked = new Promise<void>(done => { arrived = done; }), next = site.hold;
  site.hold = address => { if (!file.test(address)) return next?.(address); arrived(); return wait; };
  return {asked, release};
}
const test = base.extend<{site: GuestOrigin; menu: Gate}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
  menu: async ({site}, use) => { const menu = gate(site, SHARING); await use(menu); menu.release(); },
});
/** The weather file. A later one can bring a warning. */
function weather(site: GuestOrigin, saved = NOW, warning = '') {
  const hours = Array.from({length: 120}, (_, i) => [GUEST_START + i * HOUR, 4, 6, 90, 2, 10, 2, 9, 9000]);
  const point = {windAt: saved, seaAt: saved, second: {windAt: saved, seaAt: saved, missing: []}, hours};
  const events = warning ? [{name: warning, from: NOW - HOUR, until: NOW + 96 * HOUR, expires: NOW + 96 * HOUR}] : [];
  site.forecast = pack => ({...pack, saved, points: Object.fromEntries(Object.keys(pack.points).map(key => [key, point])), zones: pack.zones.map((zone: object) => ({...zone, checked: saved, events}))});
}
type Seen = {seen: {opened: number; sent: number}};
test.beforeEach(async ({page, site}) => {
  await page.clock.setFixedTime(new Date(NOW * 1000));
  await page.addInitScript(() => {
    const seen = {opened: 0, sent: 0}, open = HTMLDialogElement.prototype.showModal;
    Object.assign(window, {seen});
    HTMLDialogElement.prototype.showModal = function () { seen.opened++; open.call(this); };
    Object.defineProperty(navigator, 'share', {value: async () => { seen.sent++; }});
    Object.defineProperty(navigator, 'clipboard', {value: {writeText: async () => { seen.sent++; }}});
  });
  weather(site);
});
const act = (page: Page, action: string) => page.locator(`[data-do="${action}"]:visible`).first();
const title = (page: Page) => page.locator('#sheet[open] h2');
const seen = (page: Page) => page.evaluate(() => ({...(window as unknown as Seen).seen, saved: localStorage.getItem('rebuild-a-guest-plan-v1')}));
async function open(page: Page, site: GuestOrigin, address = TRIP) {
  await page.goto(site.scope + address);
  await expect(act(page, 'saveTrip')).toBeVisible();
}
/** The page draws itself again after `cause`. Waits until the old screen is gone. */
async function redraw(page: Page, cause: () => Promise<unknown>) {
  await page.locator('#main').evaluate(node => { node.dataset.old = 'yes'; });
  await cause();
  await expect(page.locator('[data-old]')).toHaveCount(0);
}
const say = (page: Page, name: 'offline' | 'online' | 'pagehide' | 'visibilitychange') =>
  page.evaluate(type => { (type === 'visibilitychange' ? document : window).dispatchEvent(new Event(type)); }, name);
/** Lets the file go, or loses it, and returns once the app has had the answer: how often the app asked for it. */
async function settle(page: Page, site: GuestOrigin, menu: Gate, lost = false) {
  const path = site.requests.find(address => SHARING.test(address))!;
  if (lost) site.lose = address => SHARING.test(address);
  const mine = {predicate: (request: Request) => SHARING.test(request.url())};
  const over = lost ? page.waitForEvent('requestfailed', mine) : page.waitForEvent('requestfinished', mine);
  menu.release();
  await over;
  const asked = site.requests.filter(address => SHARING.test(address)).length;
  // The app asked for this module first, so its own answer comes before this one.
  await page.evaluate(async url => { await import(url).catch(() => {}); await new Promise(done => setTimeout(done)); }, path);
  return asked;
}

// A Charter visit can already show Share while conditions.js is on the way.
// Keep the click across its first redraw without a second tap or a network change.
test('the first Share tap survives the initial Charter conditions', async ({page, site, menu}) => {
  const conditions = gate(site, /\/conditions\.[0-9a-f]{16}\.js$/);
  try {
    await open(page, site);
    await conditions.asked;
    const address = page.url();
    await act(page, 'saveTrip').click();
    await menu.asked;
    await redraw(page, async () => conditions.release());
    await expect(title(page)).toHaveCount(0);
    await settle(page, site, menu);
    await expect(act(page, 'pinTrip')).toBeVisible();
    expect(await seen(page)).toEqual({opened: 1, sent: 0, saved: null});
    expect(page.url()).toBe(address);
  } finally {
    conditions.release();
  }
});

for (const kind of ['an offline event', 'a real loss of signal', 'a late forecast'] as const)
  test(`the first tap opens the menu once after ${kind}`, async ({page, site, menu, context}) => {
    await open(page, site);
    const address = page.url();
    let data: Gate | undefined;
    if (kind === 'a late forecast') {
      await redraw(page, () => say(page, 'offline'));
      weather(site, NOW + 60, 'Gale Warning');
      data = gate(site, /\/data\/san-diego[a-z-]*\.json$/);
      await say(page, 'online');
      await data.asked;
    }
    await act(page, 'saveTrip').click();
    await menu.asked;
    if (data) {
      await redraw(page, async () => data.release());
      await expect(page.locator('#main')).toContainText('Gale Warning');
    } else if (kind === 'an offline event') await redraw(page, () => say(page, 'offline'));
    else {
      await redraw(page, () => context.setOffline(true));
      await expect(page.locator('.offline')).toBeVisible();
      await redraw(page, () => context.setOffline(false));
      // Once the forecast is checked again. An open menu is drawn again with new weather, as before.
      await expect(page.locator('.offline')).toHaveCount(0);
    }
    await expect(title(page)).toHaveCount(0);
    // Counted before the test's own import, for which WebKit now and then asks again.
    expect(await settle(page, site, menu)).toBe(1);
    await expect(title(page)).toHaveText('Share this trip');
    await expect(act(page, 'pinTrip')).toBeVisible();
    expect(await seen(page)).toEqual({opened: 1, sent: 0, saved: null});
    expect(page.url()).toBe(address);
    await page.keyboard.press('Escape');
    await expect(title(page)).toHaveCount(0);
    if (kind === 'an offline event') await redraw(page, () => say(page, 'online'));
    expect((await seen(page)).opened).toBe(1);
  });

test('after a redraw a lost file still gets its explanation', async ({page, site, menu}) => {
  await open(page, site);
  await act(page, 'saveTrip').click();
  await menu.asked;
  await redraw(page, () => say(page, 'offline'));
  await settle(page, site, menu, true);
  await expect(page.locator('#status')).toHaveText(RECONNECT);
  expect((await seen(page)).opened).toBe(0);
});

test('two taps open one menu', async ({page, site, menu}) => {
  await open(page, site);
  await act(page, 'saveTrip').click();
  await menu.asked;
  await redraw(page, () => say(page, 'offline'));
  await act(page, 'saveTrip').click();
  await settle(page, site, menu);
  await expect(title(page)).toHaveText('Share this trip');
  expect((await seen(page)).opened).toBe(1);
});

test('Share on Port keeps the tap too', async ({page, site, menu}) => {
  await open(page, site, TRIP.replace('&lang', '&view=port&lang').replace(':trip:', ':port:'));
  await act(page, 'saveTrip').click();
  await menu.asked;
  await redraw(page, () => say(page, 'offline'));
  await settle(page, site, menu);
  await expect(title(page)).toHaveText('Share this port');
});

test('the trip link asked for in Settings opens selected', async ({page, site, menu}) => {
  await open(page, site);
  await act(page, 'settings').click();
  await act(page, 'tripLink').click();
  await menu.asked;
  await redraw(page, () => say(page, 'offline'));
  await settle(page, site, menu);
  await expect(title(page)).toHaveText('Copy link manually');
  const [chosen, whole] = await page.locator('#trip-link').evaluate((e: HTMLTextAreaElement) => [e.selectionEnd - e.selectionStart, e.value.length]);
  expect(chosen).toBe(whole);
  await expect(page.locator('#trip-link')).toBeFocused();
  expect((await seen(page)).sent).toBe(0);
});

/** What a guest can do instead while the file is on its way. Each ends the earlier request. */
const later: Record<string, (page: Page) => Promise<unknown>> = {
  'Port': page => act(page, 'view:port').click(),
  'Map': page => act(page, 'view:map').click(),
  'another place': async page => { await act(page, 'places').click(); await expect(page.locator('#search')).toBeVisible(); },
  'the departure window': page => act(page, 'window').click(),
  'another hour': async page => { await act(page, 'window').click(); await act(page, 'slot:7').click(); },
  'another day': page => page.locator('#main [data-do="day:2026-12-21"]').click(),
  'another style': async page => { await act(page, 'mode').click(); await act(page, 'setMode:Boat').click(); },
  'another fish': async page => { await act(page, 'target').click(); await page.locator('#sheet [data-do^="setTarget:"][aria-pressed="false"]').first().click(); },
  'a sheet opened and closed': async page => { await act(page, 'window').click(); await page.keyboard.press('Escape'); },
  'Port and back to Trip': async page => { await act(page, 'view:port').click(); await act(page, 'view:trip').click(); },
  'Back': async page => { await page.goBack(); await expect(page).toHaveURL(/view=port/); },
  'Back and Forward': async page => {
    await page.goBack(); await expect(page).toHaveURL(/view=port/);
    await page.goForward(); await expect(page).not.toHaveURL(/view=port/);
  },
  'leaving the page': page => say(page, 'pagehide'),
  'the departure passing': async page => { await page.clock.setFixedTime(new Date((NOW + 73 * HOUR) * 1000)); await say(page, 'visibilitychange'); },
};
for (const [name, leave] of Object.entries(later)) for (const lost of [false, true])
  test(`${name} ends the wait, also if the file ${lost ? 'is lost' : 'arrives'}`, async ({page, site, menu}) => {
    await open(page, site);
    // Trip, Port and the same Trip again, for Back.
    await act(page, 'view:port').click();
    await act(page, 'view:trip').click();
    await act(page, 'saveTrip').click();
    await menu.asked;
    await leave(page);
    if (!['another place', 'Map'].includes(name)) await redraw(page, () => say(page, 'offline'));
    const state = () => page.evaluate(text => ({url: location.href, sheet: document.querySelector('#sheet[open]')?.textContent, heading: document.querySelector('h1')?.textContent,
      focus: document.activeElement?.getAttribute('data-do'), opened: (window as unknown as Seen).seen.opened, reconnect: document.getElementById('status')?.textContent?.includes(text)}), RECONNECT);
    const before = await state();
    await settle(page, site, menu, lost);
    // Read at once: a message goes away by itself.
    expect(await state()).toEqual({...before, reconnect: false});
    // A new tap still works.
    if (name === 'leaving the page' && !lost) {
      await act(page, 'saveTrip').click();
      await expect(title(page)).toHaveText('Share this trip');
    }
  });

test('Back to an address that names no departure ends the wait', async ({page, site, menu}) => {
  await open(page, site, '?place=san-diego&lang=en');
  const address = page.url();
  await page.getByRole('link', {name: 'Skip to content'}).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#main$/);
  await act(page, 'saveTrip').click();
  await menu.asked;
  await redraw(page, () => page.goBack());
  expect(page.url()).toBe(address);
  await settle(page, site, menu);
  expect((await seen(page)).opened).toBe(0);
});

test('a spot whose card a redraw closed is not swapped for the whole map', async ({page, site, menu}) => {
  await page.goto(site.scope + '?place=santa-barbara&view=map&layer=species&lang=en#seeDay:map:Charter:2026-12-18:7:halibut');
  await page.locator('#chart[data-tiles]').waitFor();
  await act(page, 'pin:list').click();
  await page.locator('#sheet [data-do="pin:A"]').click();
  await act(page, 'shareSpot').click();
  await menu.asked;
  await say(page, 'offline');
  await settle(page, site, menu);
  // Either the card stayed and its own menu opens, or nothing does.
  const sheets = await title(page).allTextContents();
  expect(sheets.filter(text => /^Share this (?!spot)/.test(text))).toEqual([]);
  expect((await seen(page)).sent).toBe(0);
});
