// AGE-5688 (J303): a first visitor typed "Half Moon Bay", the second name printed on the Pillar Point port card. With Boat chosen the
// port was the fifth result, under four coastal places and the filters. The site's own front door answers on a loopback port with a
// synthetic forecast; nothing else is reachable. The clock is fixed at Wed Dec 23, 2026, 9:45 am PT.
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestEdition, guestOrigin, sideScroll, type GuestOrigin} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.beforeEach(async ({page}, info) => {
  const size = SIZES[info.project.name];
  test.skip(!size, 'Phone and desktop widths only');
  await page.setViewportSize(size!);
  await page.clock.setFixedTime(new Date('2026-12-23T17:45:00Z'));
});
// The words never leave the page.
test.afterEach(({site}) => { expect(site.requests.filter(address => /half(?:%20|\+| )moon|san(?:%20|\+| )pedro|avila/i.test(address))).toEqual([]); });

const search = (page: Page) => page.locator('#search');
const style = (page: Page, mode: string) => page.locator(`[data-do="setMode:${mode}"]:visible`);
const port = (page: Page, id = 'pillar-point') => page.locator(`#directory [data-do="choose:${id}"]`);
const settled = (page: Page) => expect(page.getByText('Looking along the coast…')).toHaveCount(0);
/** Every destination in the order a screen reader or Tab meets it. The style ends a coastal address, so it is left out. */
const order = (page: Page) => page.evaluate(() => [...document.querySelectorAll('#directory a.row, #directory [data-do^="choose:"]')]
  .map(row => row.getAttribute('data-do') ?? row.getAttribute('href')!.replace(/:(Boat|Charter|Shore|Spearfishing)$/, '')));
async function find(page: Page, words: string) { await search(page).fill(words); await settled(page); return order(page); }

test('J430: extra spaces keep the same ports and coast order without changing the field or Back', async ({page, site}) => {
  await page.goto('/');
  for (const mode of ['Boat', 'Charter', 'Shore', 'Spearfishing']) {
    await style(page, mode).click();
    for (const [plain, typed, id] of [
      ['Half Moon Bay', 'Half  Moon Bay', 'pillar-point'],
      ['Morro Bay', 'Morro  Bay', 'morro-bay'],
      ['San Pedro', 'San\u00a0Pedro', 'long-beach'],
    ] as const) {
      const expected = await find(page, plain);
      expect(expected).toContain('choose:' + id);
      expect(await find(page, typed), mode + ' ' + plain).toEqual(expected);
      await expect(search(page)).toHaveValue(typed);
    }
  }
  await style(page, 'Boat').click();
  const typed = 'Half  Moon Bay', expected = await find(page, typed);
  await port(page).click();
  await expect(page).toHaveTitle(/^Pillar Point/);
  await page.goBack();
  await expect(search(page)).toHaveValue(typed);
  await expect(port(page)).toBeFocused();
  await settled(page);
  expect(await order(page)).toEqual(expected);

  // Keep the guide's region restriction even when its guest pastes a nonbreaking space.
  await page.goto(site.scope + '?view=places#target=kelp-bass');
  await style(page, 'Boat').click();
  expect(await find(page, typed)).not.toContain('choose:pillar-point');
  expect((await find(page, 'San\u00a0Pedro'))[0]).toBe('choose:long-beach');
  expect(site.requests.map(path => decodeURIComponent(path.replaceAll('+', ' '))).join('\n')).not.toMatch(/half\s+moon|morro\s+bay|san\s+pedro/i);
});

/** Each port with two places in its own name, read from the port list. */
async function pairs() {
  const {ports} = (await guestEdition()).directory as unknown as {ports: {id: string; name: string}[]};
  return ports.map(({id, name}) => ({id, names: name.split(/ [·/] /)})).filter(p => p.names.length > 1);
}

test('J303: the second name of a port lists it first by boat and charter, and moves nothing else', async ({page}, info) => {
  await page.goto('/');
  const known = await pairs();
  expect(known.map(p => p.names[1])).toEqual(['Fort Bragg', 'Half Moon Bay', 'Avila Beach', 'Channel Islands', 'San Pedro']);
  for (const {id, names: [name, second]} of known) {
    // Shore and Spearfishing keep the exact coastal places first.
    await style(page, 'Shore').click();
    const shore = await find(page, second!), own = 'choose:' + id;
    expect(shore[0], second).toMatch(/^#coast:/);
    expect(shore.filter(row => row === own), second).toHaveLength(1);
    await style(page, 'Spearfishing').click();
    expect(await order(page), second).toEqual(shore);
    for (const mode of ['Boat', 'Charter']) {
      // The port joins the results above the style buttons. The pressed one stays in sight, and in place if the page can scroll that far.
      const top = await style(page, mode).evaluate(node => { node.scrollIntoView({block: 'nearest'}); return node.getBoundingClientRect().top; });
      await style(page, mode).click();
      await expect(style(page, mode)).toBeFocused();
      await expect(style(page, mode)).toBeInViewport({ratio: 0.95});
      expect((await order(page))[0]).toBe(own);
      if (id === 'pillar-point') {
        expect(Math.abs((await style(page, mode).boundingBox())!.y - top)).toBeLessThan(2);
        await expect(port(page, id)).toBeInViewport({ratio: 0.95});
      }
      for (const words of [second!, `  ${second!.toUpperCase()} `]) {
        expect(await find(page, words), mode + ' ' + words).toEqual([own, ...shore.filter(row => row !== own)]);
        await expect(port(page, id)).toHaveText(new RegExp(`^\\s*${name}\\s*Port · ${second} · ${mode}\\s*$`));
      }
      await page.evaluate(() => scrollTo(0, 0));
      await expect(port(page, id)).toBeInViewport({ratio: 1});
      expect(await sideScroll(page)).toBe(false);
      if (id === 'pillar-point' || id === 'ventura') await page.screenshot({path: info.outputPath(`${id}-${mode}.png`), animations: 'disabled'});
    }
    // Back to Shore with the words still there.
    await style(page, 'Shore').click();
    expect(await order(page), second).toEqual(shore);
  }
});

test('J303: part of a name, a forecast station, a pier or a first name keeps its own order', async ({page}) => {
  await page.goto('/');
  for (const words of ['Half Moon', 'Half Moon Ba', 'Oxnard', 'Avila', 'San Pedro Bay', 'Halfmoon Bay Jetty East', 'Pillar Point Harbor Fishing Pier', 'Santa Cruz Wharf', 'Ventura / Channel Islands']) {
    await style(page, 'Spearfishing').click();
    const before = await find(page, words);
    await style(page, 'Boat').click();
    expect(await order(page), words).toEqual(before);
    if (words !== 'Ventura / Channel Islands') expect(before[0], words).toMatch(/^#coast:/);
  }
  for (const mode of ['Boat', 'Shore']) {
    await style(page, mode).click();
    expect((await find(page, 'Pillar Point'))[0]).toBe('choose:pillar-point');
    await expect(port(page)).toHaveText(new RegExp(`^\\s*Pillar Point\\s*Port · ${mode}\\s*$`));
  }
  // Without words the list of ports is as before.
  await page.getByRole('button', {name: 'Clear search'}).click();
  await expect(page.locator('.coast-results')).toHaveCount(0);
  await expect(port(page, 'morro-bay')).toHaveCount(1);
});

test('J303: the port opens from the first row, and Back returns to it', async ({page, site}, info) => {
  await page.goto('/');
  await style(page, 'Charter').click();
  await find(page, 'Half Moon Bay');
  if (info.project.name === 'laptop') {
    await search(page).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', {name: 'Clear search'})).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(port(page)).toBeFocused();
    await page.keyboard.press('Enter');
  } else await port(page).tap();
  await expect(page).toHaveTitle(/^Pillar Point/);
  await expect(page.locator('.chips')).toContainText('Charter');
  const trip = new URL(page.url());
  expect([trip.pathname, trip.searchParams.get('place')]).toEqual([site.scope, 'pillar-point']);
  expect(page.url()).not.toMatch(/half/i);
  await page.goBack();
  await expect(search(page)).toHaveValue('Half Moon Bay');
  await expect(port(page)).toBeFocused();
  await settled(page);
  expect((await order(page))[0]).toBe('choose:pillar-point');
  await expect(style(page, 'Charter')).toHaveAttribute('aria-pressed', 'true');
});

test('J303: coastal names that arrive late never show the port twice or lose the keyboard', async ({page, site}) => {
  let go = () => {};
  const wait = new Promise<void>(done => { go = done; });
  site.hold = address => /\/coast-names\./.test(address) ? wait : undefined;
  await page.goto('/');
  await search(page).fill('Half Moon Bay');
  await expect(page.getByText('Looking along the coast…')).toBeVisible();
  await expect(port(page)).toHaveCount(1);
  await port(page).focus();
  await page.evaluate(() => {
    const seen: number[] = [], count = () => { seen.push(document.querySelectorAll('[data-do="choose:pillar-point"]').length); };
    Object.assign(window, {seen});
    new MutationObserver(count).observe(document.querySelector('#directory')!, {childList: true, subtree: true});
  });
  go();
  await settled(page);
  await expect(port(page)).toBeFocused();
  expect((await order(page))[0]).toBe('choose:pillar-point');
  const seen = await page.evaluate(() => (window as unknown as {seen: number[]}).seen);
  expect(seen.length).toBeGreaterThan(0);
  expect(new Set(seen)).toEqual(new Set([1]));
});

test('J303: a species guide keeps its fish, and only ports on its coasts lead', async ({page, site}) => {
  await page.goto(site.scope + '?view=places#target=kelp-bass');
  await style(page, 'Boat').click();
  expect(await find(page, 'Half Moon Bay')).not.toContain('choose:pillar-point');
  expect((await find(page, 'San Pedro'))[0]).toBe('choose:long-beach');
  await port(page, 'long-beach').click();
  await expect(page).toHaveURL(/place=long-beach.*#seeDay:trip:Boat:[^:]+:\d+:kelp-bass$/);
});

test.describe('in Spanish', () => {
  test.use({locale: 'es-MX'});
  test('J303: the port leads with its label in Spanish', async ({page}) => {
    await page.goto('/');
    await style(page, 'Charter').click();
    await search(page).fill('Half Moon Bay');
    await expect(page.locator('.coast-results .row').first()).toHaveAttribute('data-do', 'choose:pillar-point');
    await expect(port(page).locator('strong')).toHaveText('Pillar Point');
    await expect(port(page).locator('small')).toHaveText(/^Puerto · Half Moon Bay · (?!Charter$)\S/);
    expect(await sideScroll(page)).toBe(false);
  });
});
