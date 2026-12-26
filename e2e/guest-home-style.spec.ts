// AGE-5688 (J323, J113): a first visitor chose Spearfishing at the home address and opened Laguna Beach. The town asked for a
// style again, and All places then opened Dana Point as a boat trip. The site's own front door answers on a loopback port with a
// synthetic forecast; nothing else is reachable. The clock is fixed at Wed Dec 23, 2026, 9:45 am PT.
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, sideScroll, type GuestOrigin} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
const NOW = '2026-12-23T17:45:00Z', TIME = '2026-12-23:10';
const NAMES: Record<string, string> = {Shore: 'Shore / pier', Spearfishing: 'Spearfishing / dive', Boat: 'My boat', Charter: 'Charter', Kayak: 'Kayak'};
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

const hash = (page: Page) => new URL(page.url()).hash;
const query = (page: Page) => new URL(page.url()).search;
const row = (page: Page, name: string) => page.locator('.coast-results a.row').filter({has: page.locator('strong', {hasText: new RegExp('^' + name + '$')})}).first();
/** Styles shown as chosen in the list. A closed sheet keeps its old buttons. */
const pressed = (page: Page) => page.locator('#directory [data-do^="setMode:"][aria-pressed="true"]').evaluateAll(all => all.map(b => b.getAttribute('data-do')!.slice(8)));
const pick = (page: Page, mode: string) => page.locator(`[data-do="setMode:${mode}"]:visible`).first().click();
/** The style named at the top of a coastal plan. It opens the five styles. */
const method = (page: Page) => page.locator('.coast-picker .section-line a');
const style = (page: Page, mode: string) => page.locator(`#water-plan [data-style="${mode}"]`);
const heading = (page: Page, name: string) => page.getByRole('heading', {level: 1, name, exact: true});
const allPlaces = (page: Page) => page.getByRole('link', {name: /^(All places|Todos los lugares)$/});
const port = (page: Page) => page.locator('.coast-results [data-do="choose:dana-point"]');

/** Find a place by name and open it: by keyboard on the laptop, by touch on the phone. */
async function open(page: Page, name: string) {
  await page.locator('#search').fill(name);
  await expect(row(page, name)).toBeVisible();
  if (test.info().project.name === 'phone') await row(page, name).tap();
  else { await row(page, name).focus(); await page.keyboard.press('Enter'); }
  await expect(heading(page, name)).toBeVisible();
}
/** All places, by keyboard on the laptop. */
async function list(page: Page) {
  if (test.info().project.name === 'phone') await allPlaces(page).tap();
  else { await allPlaces(page).focus(); await page.keyboard.press('Enter'); }
  await expect(page.locator('#search')).toHaveValue('');
}
/** Dana Point's own row names the style, and its trip has that style. */
async function dana(page: Page, mode: string, target = mode === 'Shore' ? 'surfperch' : 'reef-fish') {
  await page.locator('#search').fill('Dana Point');
  await expect(port(page).locator('small')).toHaveText('Port · ' + mode);
  await port(page).click();
  await expect(page.locator('.chips')).toContainText(mode);
  expect(hash(page)).toBe(`#seeDay:trip:${mode}:${TIME}:${target}`);
}

for (const [mode, place, id] of [['Spearfishing', 'Laguna Beach', 'g1660874'], ['Shore', 'Pismo Beach Pier', 'p62'], ['Boat', 'Laguna Beach', 'g1660874'], ['Charter', 'Laguna Beach', 'g1660874']] as const)
  test(`J323: ${mode} chosen at home stays at ${place}, in All places and at the port`, async ({page}, info) => {
    await page.goto('/');
    await pick(page, mode);
    await open(page, place);
    await expect(method(page)).toHaveText(NAMES[mode]!);
    await expect(page.getByRole('heading', {name: 'How are you fishing?'})).toHaveCount(0);
    expect(hash(page)).toBe(`#coast:${id}:${mode}`);
    if (id === 'g1660874') await expect(page.getByText('Near or inside protected water.').first()).toBeVisible();
    expect((await method(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await sideScroll(page)).toBe(false);
    await page.screenshot({path: info.outputPath('place.png'), animations: 'disabled'});
    // One tap shows the five styles, with this one marked.
    await method(page).click();
    await expect(page.locator('#water-plan [data-style]')).toHaveCount(5);
    await expect(page.locator('#water-plan [aria-current="true"]')).toHaveText(new RegExp(NAMES[mode]!));
    await page.goBack();
    await expect(method(page)).toHaveText(NAMES[mode]!);

    await list(page);
    expect(query(page)).toBe('?view=places&style=' + mode);
    await expect.poll(() => pressed(page)).toEqual([mode]);
    // Nothing about the visit is stored, and the words went nowhere.
    expect(await page.evaluate(() => JSON.stringify([location.href, history.state, {...localStorage}, {...sessionStorage}, window.name]))).not.toMatch(/laguna|pismo/i);
    expect(await page.evaluate(() => JSON.stringify([{...localStorage}, {...sessionStorage}]))).not.toContain(mode);
    await page.locator('#search').fill('Dana Point');
    await expect(port(page)).toBeVisible();
    expect(await sideScroll(page)).toBe(false);
    await page.screenshot({path: info.outputPath('list.png'), animations: 'disabled'});
    await dana(page, mode);
  });

test('J323: a style changed at the town, then in the list, is the one that counts', async ({page}) => {
  await page.goto('/');
  await pick(page, 'Spearfishing');
  await open(page, 'Laguna Beach');
  await method(page).click();
  await style(page, 'Shore').click();
  await expect(method(page)).toHaveText(NAMES.Shore!);
  await list(page);
  await expect.poll(() => pressed(page)).toEqual(['Shore']);
  await page.locator('#search').fill('Dana Point');
  await expect(port(page).locator('small')).toHaveText('Port · Shore');
  await pick(page, 'Charter');
  expect(query(page)).toBe('?view=places&style=Charter');
  await expect(page.locator('#search')).toHaveValue('Dana Point');
  await dana(page, 'Charter');
  // Back shows the list with its last style, and so does a reload.
  await page.goBack();
  await expect.poll(() => pressed(page)).toEqual(['Charter']);
  await page.reload();
  await expect.poll(() => pressed(page)).toEqual(['Charter']);
  // Another place opened from there has it too.
  await open(page, 'Laguna Beach');
  await expect(method(page)).toHaveText('Charter');
  await page.goBack();
  await expect.poll(() => pressed(page)).toEqual(['Charter']);
  // A style changed on the port's own trip is later still.
  await dana(page, 'Charter');
  await page.locator('.chips [data-do="mode"]').click();
  await page.locator('dialog [data-do="setMode:Boat"]').click();
  await expect(page.locator('.chips')).toContainText('Boat');
  await page.goBack();
  await expect.poll(() => pressed(page)).toEqual(['Boat']);
  expect(query(page)).toBe('?view=places&style=Boat');
});

test('J113: with no style chosen the place still asks, and its answer reaches the port', async ({page}) => {
  await page.goto('/');
  await open(page, 'Laguna Beach');
  await expect(page.getByRole('heading', {name: 'How are you fishing?'})).toBeVisible();
  await expect(page.locator('#water-plan [aria-current]')).toHaveCount(0);
  expect(hash(page)).toBe('#coast:g1660874');
  await list(page);
  expect(query(page)).toBe('?view=places');
  await expect.poll(() => pressed(page)).toEqual(['Boat']);
  // My boat is only the first one shown. It is not passed on as a choice.
  await open(page, 'Laguna Beach');
  expect(hash(page)).toBe('#coast:g1660874');
  await style(page, 'Spearfishing').click();
  await expect(method(page)).toHaveText(NAMES.Spearfishing!);
  await list(page);
  await expect.poll(() => pressed(page)).toEqual(['Spearfishing']);
  await dana(page, 'Spearfishing');
});

test('J323: Back and Forward keep the style and the row, and a new visit starts afresh', async ({page, context}, info) => {
  await page.goto('/');
  await pick(page, 'Shore');
  await open(page, 'Pismo Beach Pier');
  await page.goBack();
  expect(page.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  await expect(page.locator('#search')).toHaveValue('Pismo Beach Pier');
  await expect.poll(() => pressed(page)).toEqual(['Shore']);
  await expect(row(page, 'Pismo Beach Pier')).toBeFocused();
  expect(await row(page, 'Pismo Beach Pier').evaluate(node => node.matches(':focus-visible'))).toBe(info.project.name === 'laptop');
  await page.goForward();
  await expect(method(page)).toHaveText(NAMES.Shore!);
  await list(page);
  // Another tab and a new visit to the home address know nothing of it.
  const tab = await context.newPage();
  await tab.clock.setFixedTime(new Date(NOW));
  await tab.goto('/');
  await expect.poll(() => pressed(tab)).toEqual(['Boat']);
  await tab.close();
  await page.goto('/');
  await expect.poll(() => pressed(page)).toEqual(['Boat']);
  await expect(page.locator('#search')).toHaveValue('');
  await open(page, 'Pismo Beach Pier');
  expect(hash(page)).toBe('#coast:p62');
});

test('J323: Avalon and a dropped pin keep the style without a search', async ({page}) => {
  await page.goto('/');
  await page.locator('[data-do="coast:South"]').click();
  const avalon = page.getByRole('link', {name: 'Avalon', exact: true});
  await expect(avalon).toHaveAttribute('href', '#coast:avalon');
  await pick(page, 'Spearfishing');
  await expect(avalon).toHaveAttribute('href', '#coast:avalon:Spearfishing');
  await avalon.click();
  await expect(method(page)).toHaveText(NAMES.Spearfishing!);
  await page.goBack();
  await expect.poll(() => pressed(page)).toEqual(['Spearfishing']);
  await expect(avalon).toHaveAttribute('href', '#coast:avalon:Spearfishing');
  await expect(avalon).toBeFocused();
  // The map of the coast has its own All places.
  await page.locator('[data-pick-coast]').click();
  await expect(page.locator('#drop-pin')).toBeVisible();
  await list(page);
  await expect.poll(() => pressed(page)).toEqual(['Spearfishing']);
});

test('J323: Kayak stays a coastal style and is never handed over as another one', async ({page}) => {
  await page.goto('/');
  await pick(page, 'Spearfishing');
  await open(page, 'Laguna Beach');
  await method(page).click();
  await style(page, 'Kayak').click();
  await expect(method(page)).toHaveText('Kayak');
  await list(page);
  // The list has four styles. It starts as for a new visitor, and a place asks again.
  expect(query(page)).toBe('?view=places');
  await expect(page.locator('[data-do^="setMode:"]')).toHaveText(['Shore', 'Spearfishing', 'Boat', 'Charter']);
  await expect.poll(() => pressed(page)).toEqual(['Boat']);
  await open(page, 'Laguna Beach');
  expect(hash(page)).toBe('#coast:g1660874');
  await expect(page.getByRole('heading', {name: 'How are you fishing?'})).toBeVisible();
});

test('J323: an unknown or repeated style in an address is ignored', async ({page, site}) => {
  for (const bad of ['Kayak', 'Pier', 'shore', 'constructor', '', 'Shore%20', '%3Cb%3E', 'Shore&style=Charter']) {
    await page.goto(site.scope + '?view=places&style=' + bad);
    await expect.poll(() => pressed(page), bad).toEqual(['Boat']);
    await page.locator('#search').fill('Laguna Beach');
    await expect(row(page, 'Laguna Beach'), bad).toHaveAttribute('href', '#coast:g1660874');
  }
  // The next choice replaces whatever was there.
  await pick(page, 'Shore');
  expect(query(page)).toBe('?view=places&style=Shore');
  await expect(row(page, 'Laguna Beach')).toHaveAttribute('href', '#coast:g1660874:Shore');
});

test('J323: a place outside the forecast area hands the style to the nearest ones', async ({page}) => {
  await page.goto('/');
  await pick(page, 'Charter');
  await open(page, 'Tiburon');
  await expect(page.getByText('This place is outside our coastal forecast area.')).toBeVisible();
  const near = page.locator('#water-plan a.row');
  await expect(near).toHaveCount(3);
  for (const href of await near.evaluateAll(all => all.map(a => a.getAttribute('href')))) expect(href).toMatch(new RegExp(`^(#coast:[a-z0-9-]+|/rebuild-a/\\w+/\\?place=[a-z-]+#seeDay:trip):Charter:${TIME}$`));
  await list(page);
  await expect.poll(() => pressed(page)).toEqual(['Charter']);
});

test('J417: a nearby place keeps Kayak instead of opening a boat trip', async ({page, site}, info) => {
  // Pillar Point has no Kayak forecast. Its plain port link opened My boat.
  const outside = site.scope + '#coast:g277593:Kayak:' + TIME;
  const near = page.locator('#water-plan a.row');
  for (const [index, id] of ['p106', 'g229920'].entries()) {
    await page.goto(outside);
    await expect(near.locator('strong')).toHaveText(['Agua Vista Pier', 'Ocean Beach']);
    const next = near.nth(index);
    const target = '#coast:' + id + ':Kayak:' + TIME;
    await expect(next).toHaveAttribute('href', target);
    if (info.project.name === 'phone') await next.tap();
    else await next.press('Enter');
    await expect(method(page)).toHaveText('Kayak');
    expect(hash(page)).toBe(target);
  }
  await page.goto(site.scope + '#coast:g277593:Boat:' + TIME);
  await expect(near).toHaveCount(3);
  await expect(near.filter({hasText: 'Pillar Point'})).toHaveAttribute('href', site.scope + '?place=pillar-point#seeDay:trip:Boat:' + TIME);
});

test('J323: older coastal links open as they did', async ({page, site}) => {
  const visit = async (address: string) => { await page.goto('about:blank'); await page.goto(site.scope + address); };
  await visit('#coast:p75');
  await expect(page.getByRole('heading', {name: 'How are you fishing?'})).toBeVisible();
  await visit('?view=places#coast:p75:Shore:2026-12-26:7:surfperch');
  await expect(method(page)).toHaveText(NAMES.Shore!);
  await expect(page.locator('.coast-picker strong').first()).toContainText('Dec 26');
  await list(page);
  await expect.poll(() => pressed(page)).toEqual(['Shore']);
  await visit('?view=places');
  await expect.poll(() => pressed(page)).toEqual(['Boat']);
});

test.describe('in Spanish', () => {
  test.use({locale: 'es-MX'});
  test('J323: the style goes along in Spanish and through a change of language', async ({page}) => {
    await page.goto('/');
    await pick(page, 'Spearfishing');
    await open(page, 'Laguna Beach');
    await expect(method(page)).toBeVisible();
    expect(hash(page)).toBe('#coast:g1660874:Spearfishing');
    await list(page);
    expect(query(page)).toBe('?view=places&lang=es&style=Spearfishing');
    await expect.poll(() => pressed(page)).toEqual(['Spearfishing']);
    expect(await sideScroll(page)).toBe(false);
    await page.getByRole('button', {name: 'English'}).click();
    await expect(heading(page, 'Plan a fishing trip')).toBeVisible();
    await expect.poll(() => pressed(page)).toEqual(['Spearfishing']);
  });
});
