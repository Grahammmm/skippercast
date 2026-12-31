// AGE-5688 (J251): a family planning Surfperch from shore for Saturday at 7 am chose Change place and a pier. The pier opened for
// today at 10 am and California halibut. The site's own front door answers on a loopback port with a synthetic forecast; nothing
// else is reachable. The clock is fixed at Wed Dec 23, 2026, 9:45 am PT.
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, sideScroll, type GuestOrigin} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
const NOW = '2026-12-23T17:45:00Z';
const PIER_LINK = 'https://www.parks.ca.gov/?page_id=600';
const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});

test.beforeEach(async ({page}, info) => {
  const size = SIZES[info.project.name];
  test.skip(!size, 'Phone and desktop widths only');
  await page.setViewportSize(size!);
  await page.clock.setFixedTime(new Date(NOW));
});

const row = (page: Page, name: string) => page.locator('.coast-results .row').filter({has: page.locator('strong', {hasText: new RegExp('^' + name + '$')})}).first();
const style = (page: Page, mode: string) => page.locator(`#water-plan [data-style="${mode}"]`);
/** The day, hour and fish above the styles. A place opened without a trip has none. */
const planned = (page: Page) => page.locator('#water-plan > strong');
const target = (page: Page) => page.locator('.coast-picker .goal summary');
const pressed = (page: Page) => page.locator('.coast-picker button[aria-pressed="true"]').evaluateAll(all => all.map(b => b.getAttribute('data-jump')));
const changed = (page: Page) => page.getByText('Target changed to');
const hash = (page: Page) => new URL(page.url()).hash;

async function pierNotice(page: Page, forecast: boolean, lang = 'en') {
  const card = page.locator('[data-shore-check]');
  const link = page.locator(`a[href="${PIER_LINK}"]:visible`);
  const note = page.locator('p:visible').filter({hasText: 'Beach House Fish'});
  if (forecast) await expect(card).toBeVisible();
  else await expect(card).toHaveCount(0);
  await expect(note).toHaveCount(1);
  await expect(link).toHaveCount(1);
  await expect(note.locator('a')).toHaveAccessibleName(lang === 'es' ? 'Parques Estatales' : 'State Parks');
  await expect(note.locator('a')).toHaveAttribute('href', PIER_LINK);
  if (forecast) {
    await expect(card.locator('p').filter({has: link})).toContainText('Beach House Fish');
    await expect(card.locator(`p:has(a[href="${PIER_LINK}"]) ~ p.adverse`).filter({hasText: lang === 'es' ?
      'Vuelve a revisar las alertas marinas antes de pescar.' : 'Recheck marine alerts before fishing.'})).toBeVisible();
  }
  expect(await sideScroll(page)).toBe(false);
}

/** Open a port trip, as a sent link does, and choose Change place. */
async function plan(page: Page, site: GuestOrigin, port: string, trip: string, lang = 'en') {
  await page.goto(`${site.scope}?place=${port}&lang=${lang}#seeDay:trip:${trip}`);
  await expect(page.locator(`[data-do="day:${trip.split(':')[1]}"]`)).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-do="places"]:visible').first().click();
  await expect(page.locator('#search')).toBeVisible();
}
/** Find a place by name and open it: by keyboard on the laptop, by touch on the phone. */
async function open(page: Page, name: string, words = name) {
  await page.locator('#search').fill(words);
  const found = row(page, name);
  await expect(found).toBeVisible();
  if (test.info().project.name === 'phone') await found.tap();
  else { await found.focus(); await page.keyboard.press('Enter'); }
  await expect(page.getByRole('heading', {level: 1, name, exact: true})).toBeVisible();
}

test('J251: Change place to a pier keeps the day, hour, style and fish', async ({page, site, context}, info) => {
  site.forecast = pack => ({...pack, zones: [], shore: []});
  let asked = 0;
  await page.exposeFunction('asked', () => { asked++; });
  await page.addInitScript(() => Object.defineProperty(navigator, 'geolocation', {value: {getCurrentPosition: () => (window as unknown as {asked(): void}).asked()}}));
  await plan(page, site, 'santa-barbara', 'Shore:2026-12-26:7:surfperch');
  const trip = await page.evaluate(() => history.length);
  await open(page, 'Ventura Pier');

  await expect(planned(page)).toHaveText('Dec 26 · 7 am PT · Surfperch');
  await expect(changed(page)).toHaveCount(0);
  await expect(style(page, 'Shore')).toHaveAttribute('aria-current', 'true');
  await expect(page.getByText('Ventura Pier is closed beyond Beach House Fish.')).toBeVisible();
  await pierNotice(page, false);
  expect(hash(page)).toBe('#coast:p86:choose:Shore:2026-12-26:7:surfperch');
  expect((await style(page, 'Shore').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await sideScroll(page)).toBe(false);
  await page.screenshot({path: info.outputPath('choose.png'), animations: 'disabled'});
  // Reloading that page, as a phone does with a tab it dropped, still has the trip.
  await page.reload();
  await expect(planned(page)).toHaveText('Dec 26 · 7 am PT · Surfperch');
  await pierNotice(page, false);

  await style(page, 'Shore').click();
  await expect(target(page)).toHaveText('Target · Surfperch');
  const link = '#coast:p86:Shore:2026-12-26:7:surfperch';
  expect(hash(page)).toBe(link);
  expect(await pressed(page)).toEqual([link, link]);
  await expect(page.locator('[data-shore-check]')).toContainText('7 am');
  await expect(page.locator('[data-shore-check]')).toContainText('Ventura Pier is closed beyond Beach House Fish.');
  await pierNotice(page, true);
  expect(await sideScroll(page)).toBe(false);
  await page.screenshot({path: info.outputPath('pier.png'), animations: 'disabled'});

  // The words and the port stay out of the address and storage, and nothing asked for a location.
  expect(await page.evaluate(() => JSON.stringify([location.href, history.state, {...sessionStorage}]))).not.toMatch(/ventura|santa-barbara/i);
  expect(asked).toBe(0);
  // Someone who gets the link sees the same trip.
  const friend = await context.newPage();
  await friend.clock.setFixedTime(new Date(NOW));
  await friend.goto(page.url());
  await expect(target(friend)).toHaveText('Target · Surfperch');
  expect(await pressed(friend)).toEqual([link, link]);
  await pierNotice(friend, true);
  await friend.reload();
  await pierNotice(friend, true);
  expect(await pressed(friend)).toEqual([link, link]);
  // The current-alert view replaces the forecast after today's last departure.
  await friend.clock.setFixedTime(new Date('2026-12-24T03:31:23Z'));
  await friend.reload();
  await pierNotice(friend, true);
  const days = friend.locator('.coast-picker .days');
  await days.locator('[data-review-today]').click();
  await expect(friend.locator('[data-today-summary]')).toBeVisible();
  await pierNotice(friend, false);
  await days.getByRole('button', {name: /Sat/}).click();
  await pierNotice(friend, true);
  expect(await pressed(friend)).toEqual([link, link]);
  await friend.close();

  await page.goBack();
  await expect(planned(page)).toHaveText('Dec 26 · 7 am PT · Surfperch');
  await pierNotice(page, false);
  expect(await page.evaluate(() => history.length)).toBe(trip + 2);
});

test('J251: Back returns to the results and then the port trip, and another result gets the same trip', async ({page, site}) => {
  await plan(page, site, 'santa-barbara', 'Shore:2026-12-26:7:surfperch');
  await open(page, 'Ventura Pier');
  await page.goBack();
  await expect(page.locator('#search')).toHaveValue('Ventura Pier');
  await expect(row(page, 'Ventura Pier')).toHaveAttribute('href', '#coast:p86');
  await page.goForward();
  await expect(planned(page)).toHaveText('Dec 26 · 7 am PT · Surfperch');
  await page.goBack();
  // A beach this time, in the style last chosen in the list.
  await page.locator('[data-do="setMode:Spearfishing"]:visible').first().click();
  await open(page, 'Olde Port Beach');
  await expect(planned(page)).toContainText('Dec 26 · 7 am PT');
  await expect(style(page, 'Spearfishing')).toHaveAttribute('aria-current', 'true');
  await page.goBack();
  await expect(page.locator('#search')).toHaveValue('Olde Port Beach');
  await page.goBack();
  await expect(page.locator('.chips .time')).toHaveText('7 am');
  await expect(page.locator('[data-do="day:2026-12-26"]')).toHaveAttribute('aria-pressed', 'true');
});

test('J251: a fish outside the usual list stays on a coast its guide covers, in every style', async ({page, site}, info) => {
  const phone = info.project.name === 'phone', trip = '2026-12-27:7:dungeness';
  await plan(page, site, 'humboldt-bay', 'Shore:' + trip);
  await open(page, 'Adorni Center Pier');
  await expect(planned(page)).toHaveText('Dec 27 · 7 am PT · Dungeness crab');
  await expect(changed(page)).toHaveCount(0);
  await expect(page.locator('#water-plan')).not.toContainText('Target ·');
  expect(hash(page)).toBe('#coast:p1:choose:Shore:' + trip);
  expect(await sideScroll(page)).toBe(false);
  await page.screenshot({path: info.outputPath('kept.png'), animations: 'disabled'});
  for (const mode of ['Shore', 'Boat', 'Spearfishing', 'Charter']) {
    if (phone) await style(page, mode).tap();
    else { await style(page, mode).focus(); await page.keyboard.press('Enter'); }
    await expect(target(page)).toHaveText('Target · Dungeness crab');
    expect(hash(page)).toBe(`#coast:p1:${mode}:${trip}`);
    await page.goBack();
    await expect(planned(page)).toHaveText('Dec 27 · 7 am PT · Dungeness crab');
  }
  // Another style chosen in the list first.
  await page.goBack();
  await page.locator('[data-do="setMode:Boat"]:visible').first().click();
  await open(page, 'Adorni Center Pier');
  await expect(planned(page)).toHaveText('Dec 27 · 7 am PT · Dungeness crab');
  expect(hash(page)).toBe('#coast:p1:choose:Boat:' + trip);
  // The guide opens the same pier for the same fish, at the next departure.
  await page.goto('about:blank');
  await page.goto(site.scope + '?view=places#target=dungeness');
  await page.locator('[data-do="setMode:Shore"]:visible').first().click();
  await open(page, 'Adorni Center Pier');
  await expect(target(page)).toHaveText('Target · Dungeness crab');
  expect(hash(page)).toBe('#coast:p1:Shore:2026-12-23:10:dungeness');
});

test('J251: a fish not offered on that coast is named before planning, and the day and hour stay', async ({page, site}, info) => {
  await plan(page, site, 'humboldt-bay', 'Shore:2026-12-27:7:dungeness');
  await open(page, 'Ventura Pier');
  await expect(planned(page)).toHaveText('Dec 27 · 7 am PT · California halibut');
  await expect(page.getByRole('status').filter({hasText: 'Target changed'})).toHaveText('Dungeness crab isn’t listed here. Target changed to California halibut.');
  await expect(page.getByText('Ventura Pier is closed beyond Beach House Fish.')).toBeVisible();
  expect(await sideScroll(page)).toBe(false);
  await page.screenshot({path: info.outputPath('replaced.png'), animations: 'disabled'});
  await style(page, 'Shore').click();
  await expect(target(page)).toHaveText('Target · California halibut');
  expect(hash(page)).toBe('#coast:p86:Shore:2026-12-27:7:halibut');
  await expect(page.locator('.coast-picker .goal')).not.toContainText('Dungeness');
  // Choosing another listed fish keeps the departure too.
  await target(page).click();
  await page.locator('.coast-picker .goal a').filter({hasText: 'Surfperch'}).click();
  await expect(target(page)).toHaveText('Target · Surfperch');
  expect(hash(page)).toBe('#coast:p86:Shore:2026-12-27:7:surfperch');
});

test('J251: a boat trip shows each style\'s fish before it is chosen', async ({page, site}) => {
  await plan(page, site, 'santa-barbara', 'Boat:2026-12-26:13:yellowtail');
  await open(page, 'Ventura Pier');
  await expect(planned(page)).toHaveText('Dec 26 · 1 pm PT · California yellowtail');
  await expect(changed(page)).toHaveCount(0);
  await expect(style(page, 'Shore')).toContainText('Target · Surfperch');
  await style(page, 'Shore').click();
  await expect(target(page)).toHaveText('Target · Surfperch');
  expect(hash(page)).toBe('#coast:p86:Shore:2026-12-26:13:surfperch');
});

test('J251: a departure that passes while the list is open is not carried in silence', async ({page, site}) => {
  await plan(page, site, 'santa-barbara', 'Shore:2026-12-23:10:surfperch');
  await page.clock.setFixedTime(new Date('2026-12-23T18:30:00Z'));
  await open(page, 'Ventura Pier');
  await expect(page.getByText('That time has passed or is outside this week. Showing the next trip.')).toBeVisible();
  await expect(planned(page)).toHaveText('Dec 23 · 1 pm PT · Surfperch');
});

test('Today opens current alerts after the last named coastal departure', async ({page, site}, info) => {
  const now=Date.parse('2026-12-29T03:31:23Z')/1000;
  await page.clock.setFixedTime(new Date(now*1000));
  for(const [name,id,zone] of [
    ['Ocean Beach','g229920','PZZ545'],
    ['Moss Landing','g1659184','PZZ535'],
    ['Oxnard Beach','g1661163','PZZ650'],
  ]){
    site.forecast=pack=>({...pack,saved:now,shore:[],zones:[
      {zone,checked:now,events:[{name:'Marine Weather Statement',from:now-3600,until:now+7200,expires:now+7200}]},
    ]});
    const departure=`#coast:${id}:Boat:2026-12-29:7:reef-fish`;
    await page.goto(`${site.scope}?view=places&lang=en${departure}`);
    await expect(page.getByRole('heading',{name,exact:true})).toBeVisible();
    await expect(page.locator('[data-forecast]')).toBeVisible();
    const days=page.locator('.coast-picker .days');
    const today=days.getByRole('button',{name:/Today/}), tomorrow=days.getByRole('button',{name:/Tue/});
    await expect(today).toBeEnabled();
    await expect(tomorrow).toHaveAttribute('aria-pressed','true');
    if(info.project.name==='phone')await today.tap();
    else { await today.focus(); await page.keyboard.press('Enter'); }
    await expect(today).toBeFocused();
    await expect(today).toHaveAttribute('aria-pressed','true');
    await expect(tomorrow).toHaveAttribute('aria-pressed','false');
    const summary=page.locator('[data-today-summary]');
    await expect(summary).toContainText('Today’s departure times have passed.');
    await expect(summary).toContainText('Marine Weather Statement');
    await expect(summary.getByRole('link',{name:'Warnings may be incomplete.'})).toHaveAttribute('href','https://www.weather.gov/marine/');
    await expect(page.locator('[data-forecast]')).toHaveCount(0);
    await expect(page.getByRole('group',{name:'Starting hour'})).toHaveCount(0);
    expect(hash(page)).toBe(departure);
    await tomorrow.click();
    await expect(tomorrow).toHaveAttribute('aria-pressed','true');
    await expect(summary).toHaveCount(0);
    await expect(page.locator('[data-forecast]')).toBeVisible();
    expect(hash(page)).toBe(departure);
  }
  await page.clock.setFixedTime(new Date('2026-12-28T20:00:00Z'));
  await page.goto(`${site.scope}?view=places&lang=en#coast:g1661163:Boat:2026-12-29:7:reef-fish`);
  await page.locator('.coast-picker .days').getByRole('button',{name:/Today/}).click();
  await expect(page.locator('[data-forecast]')).toContainText(/1 pm – 4 pm PT/i);
  await expect(page.locator('[data-today-summary]')).toHaveCount(0);
});

/** Ventura Pier opened without a trip: it asks for a style and offers the next departure. */
async function plain(page: Page) {
  await expect(page.getByRole('heading', {name: 'How are you fishing?'})).toBeVisible();
  await expect(planned(page)).toHaveCount(0);
  await expect(changed(page)).toHaveCount(0);
  expect(hash(page)).toBe('#coast:p86');
  await expect(style(page, 'Shore')).toHaveAttribute('href', '#coast:p86:Shore:2026-12-23:10');
  await pierNotice(page, false);
}
test('J251: without an open trip, a place still asks and starts with the next departure', async ({page, site}) => {
  // A sent address, then a new search from the home address.
  await page.goto(site.scope + '?view=places#coast:p86');
  await plain(page);
  await page.goto('/');
  await open(page, 'Ventura Pier');
  await plain(page);
  // A guide's own list names its fish and style, as before.
  await page.goto('about:blank');
  await page.goto(site.scope + '?view=places#target=lingcod');
  await page.locator('[data-do="setMode:Shore"]:visible').first().click();
  await open(page, 'Ventura Pier');
  await expect(target(page)).toHaveText('Target · Lingcod');
  expect(hash(page)).toBe('#coast:p86:Shore:2026-12-23:10:lingcod');
});

test('J251: an address put in by hand over a carried trip is opened as written', async ({page, site}) => {
  await plan(page, site, 'santa-barbara', 'Shore:2026-12-26:7:surfperch');
  await open(page, 'Santa Cruz Wharf');
  await expect(planned(page)).toContainText('Dec 26');
  await page.evaluate(() => { location.hash = '#coast:p86'; });
  await expect(page.getByRole('heading', {level: 1, name: 'Ventura Pier'})).toBeVisible();
  await plain(page);
});

test.describe('in Spanish', () => {
  test.use({locale: 'es-MX'});
  test('J404: the carried Shore forecast shows one linked closure before the marine recheck', async ({page, site}) => {
    site.forecast = pack => ({...pack, zones: [], shore: []});
    const departure = 'Shore:2026-12-26:7:surfperch';
    await plan(page, site, 'santa-barbara', departure, 'es');
    await open(page, 'Ventura Pier');
    expect(hash(page)).toBe('#coast:p86:choose:' + departure);
    await pierNotice(page, false, 'es');
    await style(page, 'Shore').click();
    const link = '#coast:p86:' + departure;
    await expect(target(page)).toContainText('Perca de superficie');
    expect(await pressed(page)).toEqual([link, link]);
    await pierNotice(page, true, 'es');
    await page.reload();
    await pierNotice(page, true, 'es');
    expect(await pressed(page)).toEqual([link, link]);
  });

  test('J251: the pier keeps the departure and names a fish it does not list', async ({page, site}) => {
    await plan(page, site, 'humboldt-bay', 'Shore:2026-12-27:7:dungeness', 'es');
    await open(page, 'Ventura Pier');
    await expect(page.locator('#water-plan > [role="status"]')).toHaveText(/^Cangrejo Dungeness: no figura en este lugar\. Nueva especie: .+\.$/);
    expect(hash(page)).toBe('#coast:p86:choose:Shore:2026-12-27:7:halibut');
    expect(await sideScroll(page)).toBe(false);
  });
});
