// AGE-5688 (J326): a first visitor searched All places for Dana Point and opened the port. Back showed the list without the words
// and without the six results. The site's own front door answers on a loopback port with a synthetic forecast; nothing else is
// reachable. The clock is fixed at Wed Dec 23, 2026, 9:45 am PT.
import type {Locator, Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, sideScroll, type GuestOrigin} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
const NOW = '2026-12-23T17:45:00Z', WORDS = /(?:dana|pillar)(?:%20|\+| )point|malibu|santa(?:%20|\+| )cruz/i;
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
// The words never leave the page, whatever a test does.
test.afterEach(({site}) => { expect(site.requests.filter(address => WORDS.test(address))).toEqual([]); });

const search = (page: Page) => page.locator('#search');
const count = (page: Page) => page.locator('.directory-head [role="status"]');
const port = (page: Page, id = 'dana-point') => page.locator(`#directory [data-do="choose:${id}"]`);
const chips = (page: Page) => page.locator('.chips');
const laptop = () => test.info().project.name === 'laptop';
/** By keyboard on the laptop, by touch on the phone. */
async function press(page: Page, target: Locator) {
  if (laptop()) { await target.focus(); await page.keyboard.press('Enter'); } else await target.tap();
}
/** The list as the guest sees it, and where the keyboard is. */
const list = (page: Page) => page.evaluate(() => ({
  words: document.querySelector<HTMLInputElement>('#search')?.value,
  count: document.querySelector('.directory-head [role="status"]')?.textContent?.trim(),
  results: document.querySelectorAll('.coast-results .row').length,
  style: [...document.querySelectorAll('#directory [data-do^="setMode:"][aria-pressed="true"]')].map(b => b.getAttribute('data-do')!.slice(8)).join(),
  label: document.querySelector('#directory [data-do="choose:dana-point"] small')?.textContent,
  focus: document.activeElement?.getAttribute('data-do') ?? null, ring: !!document.activeElement?.matches('button:focus-visible'), down: Math.round(scrollY),
}));
/** Back (or `steps` through the history) at once, without a wait for the next page. From a timer, so the call has answered
 *  before its page goes away. */
const leave = (page: Page, steps = -1) => page.evaluate(n => { setTimeout(() => history.go(n)); }, steps);
/** The words are in the state of this one entry, or nowhere. */
async function words(page: Page, kept: boolean) {
  const [state, rest] = await page.evaluate(() => [JSON.stringify(history.state), JSON.stringify([location.href, document.referrer, {...localStorage}, {...sessionStorage}, window.name])]);
  expect(WORDS.test(state!)).toBe(kept);
  expect(rest).not.toMatch(WORDS);
}
async function dana(page: Page) {
  await search(page).fill('Dana Point');
  await expect(count(page)).toHaveText('Results · 6');
  await expect(port(page)).toBeVisible();
}
const changePlace = (page: Page) => page.locator('[data-do="places"]:visible, [data-do="choosePort"]:visible').first();

for (const style of ['Spearfishing', '']) for (const cold of [false, true])
  test(`J326: Back, Forward and Back keep the search ${style ? 'in ' + style : 'with no style chosen'}${cold ? ' after a reload' : ''}`, async ({page, site, context}, info) => {
    if (style) {
      // As in the report: from a coastal page.
      await page.goto(site.scope + '#coast:g1660874:' + style);
      await press(page, page.getByRole('link', {name: 'All places'}));
    } else await page.goto(site.scope + '?view=places');
    const query = '?view=places' + (style && '&style=' + style), mode = style || 'Boat';
    await dana(page);
    await page.evaluate(() => scrollTo(0, 65));
    await press(page, port(page));
    await expect(chips(page)).toContainText(mode);
    const left = {words: 'Dana Point', count: 'Results · 6', results: 6, style: mode, label: 'Port · ' + mode, focus: 'choose:dana-point', ring: laptop(), down: 65};
    // Longer than a typing timer waits.
    await page.waitForTimeout(600);
    await words(page, false);
    const tab = await context.newPage();
    await tab.goto(site.origin + site.scope + query);
    await expect(tab.locator('#directory')).toBeVisible();
    await expect(search(tab)).toHaveValue('');
    await tab.close();
    for (const round of [1, 2]) {
      if (cold) { await page.reload(); await expect(chips(page)).toContainText(mode); }
      await page.goBack();
      await expect.poll(() => list(page), 'Back ' + round).toEqual(left);
      expect(new URL(page.url()).search).toBe(query);
      await words(page, true);
      expect(await sideScroll(page)).toBe(false);
      await page.screenshot({path: info.outputPath(`back-${round}.png`), animations: 'disabled'});
      await page.goForward();
      await expect(chips(page)).toContainText(mode);
      await words(page, false);
    }
    await page.goBack();
    await expect.poll(() => list(page)).toEqual(left);
    // The row still opens the same trip.
    await press(page, port(page));
    await expect(page).toHaveTitle(/^Dana Point/);
    await expect(chips(page)).toContainText(mode);
  });

test('J326: a style chosen on the trip is the one the list shows, with the same words', async ({page, site}) => {
  await page.goto(site.scope + '?view=places&style=Spearfishing');
  await dana(page);
  await press(page, port(page));
  await page.locator('.chips [data-do="mode"]').click();
  await page.locator('dialog [data-do="setMode:Charter"]').click();
  await expect(chips(page)).toContainText('Charter');
  for (const round of [1, 2]) {
    await page.goBack();
    await expect.poll(() => list(page), 'Back ' + round).toMatchObject({words: 'Dana Point', results: 6, style: 'Charter', label: 'Port · Charter', focus: 'choose:dana-point'});
    expect(new URL(page.url()).search).toBe('?view=places&style=Charter');
    await page.goForward();
    await expect(chips(page)).toContainText('Charter');
  }
  // A choice in the list is later still.
  await page.goBack();
  await expect(search(page)).toHaveValue('Dana Point');
  await page.locator('#directory [data-do="setMode:Shore"]').click();
  await press(page, port(page));
  await expect(chips(page)).toContainText('Shore');
  await page.goBack();
  await expect.poll(() => list(page)).toMatchObject({words: 'Dana Point', style: 'Shore', label: 'Port · Shore'});
  await page.reload();
  await expect.poll(() => list(page)).toMatchObject({words: 'Dana Point', results: 6, style: 'Shore', label: 'Port · Shore'});
});

test('J326: a pier and then a second port return to their own words, and a cleared search stays clear', async ({page, site}) => {
  await page.goto(site.scope + '?view=places');
  await dana(page);
  const pier = page.locator('.coast-results a.row', {hasText: 'Dana Point Harbor Pier'}).first(), href = await pier.getAttribute('href');
  await press(page, pier);
  await expect(page.getByRole('heading', {level: 1, name: 'Dana Point Harbor Pier'})).toBeVisible();
  await page.waitForTimeout(600);
  await page.locator('h1').click();
  await words(page, false);
  await page.goBack();
  await expect(search(page)).toHaveValue('Dana Point');
  await expect(page.locator(`.coast-results a[href="${href}"]`)).toBeFocused();
  await search(page).fill('Santa Cruz');
  await press(page, port(page, 'santa-cruz'));
  await expect(page).toHaveTitle(/^Santa Cruz/);
  await page.goBack();
  await expect(search(page)).toHaveValue('Santa Cruz');
  await expect(port(page, 'santa-cruz')).toBeFocused();
  // Clear, then open a port of another coast without words.
  await page.locator('[data-do="clearSearch"]').click();
  await page.locator('[data-do="coast:South"]').click();
  await press(page, port(page, 'oceanside'));
  await expect(page).toHaveTitle(/^Oceanside/);
  await page.goBack();
  await expect(search(page)).toHaveValue('');
  await expect(page.locator('[data-do="coast:South"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(port(page, 'oceanside')).toBeFocused();
  await words(page, false);
});

test('J326: two lists in one visit keep their own words', async ({page, site}) => {
  await page.goto(site.scope + '?view=places');
  await dana(page);
  await press(page, port(page));
  await expect(chips(page)).toBeVisible();
  await changePlace(page).click();
  await expect(search(page)).toHaveValue('');
  await words(page, false);
  await page.goBack();
  await expect(chips(page)).toBeVisible();
  await page.goBack();
  await expect(search(page)).toHaveValue('Dana Point');
  await page.goForward();
  await expect(chips(page)).toBeVisible();
  await page.goForward();
  // Nothing was typed in the second list.
  await expect(search(page)).toHaveValue('');
  await words(page, false);
  await search(page).fill('Santa Cruz');
  await press(page, port(page, 'santa-cruz'));
  await expect(page).toHaveTitle(/^Santa Cruz/);
  await page.goBack();
  await expect(search(page)).toHaveValue('Santa Cruz');
  await page.goBack();
  await expect(page).toHaveTitle(/^Dana Point/);
  await page.goBack();
  await expect(search(page)).toHaveValue('Dana Point');
});

test('J326: letters typed just before leaving stay with their list', async ({page, site}) => {
  await page.goto(site.scope + '?view=places');
  await expect(search(page)).toBeVisible();
  // The port opens at the last letter.
  await search(page).pressSequentially('Dana Point', {delay: 15});
  await page.keyboard.press('Tab');
  await port(page).click();
  await expect(chips(page)).toBeVisible();
  await page.waitForTimeout(600);
  await words(page, false);
  await changePlace(page).click();
  await expect(search(page)).toHaveValue('');
  // Leave by Back at the last letter. The timer then fires on the trip.
  await search(page).pressSequentially('Santa Cruz', {delay: 15});
  await leave(page);
  await expect(chips(page)).toBeVisible();
  await page.waitForTimeout(600);
  await words(page, false);
  await page.goBack();
  await expect.poll(() => list(page)).toMatchObject({words: 'Dana Point', results: 6, focus: 'choose:dana-point'});
  await page.waitForTimeout(600);
  await expect(search(page)).toHaveValue('Dana Point');
  await leave(page, 2);
  await expect(search(page)).toHaveValue('Santa Cruz');
});

for (const [name, delay] of [['Santa Cruz', 15], ['Pillar Point Harbor Fishing Pier', 85]] as const)
  test(`J326: ${name} typed just before leaving for another page stays with its list`, async ({page, site}) => {
    await page.goto(site.scope + '#coast:p75:Shore');
    await press(page, page.getByRole('link', {name: 'All places'}));
    await expect(page.locator('#directory')).toBeVisible();
    await search(page).pressSequentially(name, {delay});
    await leave(page);
    await expect(page.locator('#directory')).toHaveCount(0);
    await expect(page.getByRole('link', {name: 'All places'})).toBeVisible();
    await words(page, false);
    await page.goForward();
    await expect(search(page)).toHaveValue(name);
    if (delay === 85) await expect(count(page)).toHaveText('Results · 1');
  });

test('J326: a long name, its deletion and a second name typed in one go stay with their list on another page', async ({page, site, context}) => {
  await page.goto(site.scope + '#coast:p75:Shore');
  await press(page, page.getByRole('link', {name: 'All places'}));
  await expect(page.locator('#directory')).toBeVisible();
  const back = async () => {
    await leave(page);
    await expect(page.locator('#directory')).toHaveCount(0);
    await expect(page.getByRole('link', {name: 'All places'})).toBeVisible();
    await words(page, false);
  };
  await search(page).pressSequentially('Dana Point Harbor', {delay: 15});
  for (let n = 0; n < 17; n++) await page.keyboard.press('Backspace');
  await expect(search(page)).toHaveValue('');
  await search(page).pressSequentially('Santa Cruz', {delay: 15});
  await back();
  const tab = await context.newPage();
  await tab.goto(site.origin + site.scope + '?view=places');
  await expect(search(tab)).toHaveValue('');
  await words(tab, false);
  await tab.close();
  await page.goForward();
  await expect(search(page)).toHaveValue('Santa Cruz');
  // A deletion is the last word too.
  await search(page).fill('');
  await back();
  await page.goForward();
  await expect(page.locator('#directory')).toBeVisible();
  await expect(search(page)).toHaveValue('');
  await words(page, false);
});

// A burst longer than the letters kept at once. The list showed the last words on Back, but its entry had an earlier letter.
for (const [what, last] of [['changed', 'Dana Point'], ['cleared', '']] as const)
  test(`J326: 135 quick edits, ${what} just before leaving, are in the entry itself on Back and after a reload`, async ({page, site}) => {
    await page.goto(site.scope + '#coast:p75:Shore');
    await press(page, page.getByRole('link', {name: 'All places'}));
    await search(page).fill('Santa Cruz');
    await press(page, port(page, 'santa-cruz'));
    await expect(chips(page)).toContainText('Shore');
    await page.goBack();
    await expect(search(page)).toHaveValue('Santa Cruz');
    await page.evaluate(() => {
      const change = history.replaceState.bind(history);
      Object.assign(window, {writes: 0});
      history.replaceState = (...all) => { (window as unknown as {writes: number}).writes++; change(...all); };
    });
    // The edits and the way out are one task, so no timer can run between them. From a timer, as in `leave` above.
    const leave = (way: 'forward' | 'back') => search(page).evaluate((input: HTMLInputElement, [end, go]) => { setTimeout(() => {
      for (const value of [...Array.from({length: 135}, (_, n) => 'Malibu ' + n), end]) { input.value = value; input.dispatchEvent(new Event('input', {bubbles: true})); }
      history[go]();
    }); }, [last, way] as const);
    const kept = async () => {
      await expect(search(page)).toHaveValue(last);
      if (last) await expect(count(page)).toHaveText('Results · 6');
      else await expect(page.locator('.coast-results')).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => history.state?.list?.search)).toBe(last);
      expect((await list(page)).style).toBe('Shore');
      await words(page, !!last);
    };
    await leave('forward');
    await expect(page).toHaveTitle(/^Santa Cruz/);
    await page.waitForTimeout(600);
    await words(page, false);
    expect(await page.evaluate(() => (window as unknown as {writes: number}).writes), 'Safari refuses more than 100 changes in a short time').toBeLessThan(60);
    await page.goBack();
    await kept();
    await page.reload();
    await kept();
    // The coastal page before the list is another document.
    await leave('back');
    await expect(page.locator('#directory')).toHaveCount(0);
    await expect(page.getByRole('link', {name: 'All places'})).toBeVisible();
    await words(page, false);
    await page.goForward();
    await kept();
  });

test('J326: typing while a trip loads leaves no words on that trip', async ({page, site}) => {
  await page.goto(site.scope + '?view=places');
  await dana(page);
  await press(page, port(page));
  await expect(chips(page)).toBeVisible();
  await page.reload();
  await expect(chips(page)).toBeVisible();
  await page.goBack();
  await expect(search(page)).toHaveValue('Dana Point');
  await page.reload();
  await expect(search(page)).toHaveValue('Dana Point');
  // The forecast for Forward does not arrive yet.
  let go = () => {};
  const wait = new Promise<void>(done => { go = done; });
  site.hold = address => /\/data\/[a-z-]+\.json/.test(address) ? wait : undefined;
  await leave(page, 1);
  await expect.poll(() => new URL(page.url()).searchParams.get('place')).toBe('dana-point');
  await search(page).fill('Malibu');
  await words(page, false);
  await search(page).pressSequentially(' and then Santa Cruz', {delay: 15});
  await words(page, false);
  await page.waitForTimeout(600);
  await words(page, false);
  go();
  await page.goBack();
  await expect(search(page)).toHaveValue('Dana Point');
});

test('J326: names that arrive late do not move a guest who has begun something else', async ({page, site}) => {
  await page.goto(site.scope + '?view=places');
  await dana(page);
  await press(page, port(page));
  await expect(chips(page)).toBeVisible();
  // Short enough that the list scrolls even before the names arrive.
  await page.setViewportSize({...SIZES[test.info().project.name]!, height: 400});
  for (const act of ['type', 'style', 'scroll']) {
    await page.reload();
    await expect(chips(page)).toBeVisible();
    let go = () => {};
    const wait = new Promise<void>(done => { go = done; });
    site.hold = address => /\/coast-names\./.test(address) ? wait : undefined;
    await page.goBack();
    await expect(search(page)).toHaveValue('Dana Point');
    if (act === 'type') { await search(page).focus(); await page.keyboard.press('End'); await page.keyboard.type(' H'); }
    if (act === 'style') await page.locator('#directory [data-do="setMode:Boat"]').dispatchEvent('click');
    if (act === 'scroll') await page.evaluate(() => scrollTo(0, 40));
    const before = await list(page);
    go();
    await expect(page.locator('.coast-results')).toBeVisible();
    const after = await list(page);
    expect([after.words, after.focus], act).toEqual([before.words, before.focus]);
    // The page follows a style button that the results move down, as before.
    if (act !== 'style') expect(after.down, act).toBe(before.down);
    site.hold = null;
    // Put the words back for the next round.
    await dana(page);
    await press(page, port(page));
    await expect(chips(page)).toBeVisible();
  }
});

test.describe('in Spanish', () => {
  test.use({locale: 'es-MX'});
  test('J326: Back keeps the search in Spanish', async ({page, site}) => {
    await page.goto(site.scope + '?view=places&lang=es&style=Shore');
    await search(page).fill('Dana Point');
    await expect(count(page)).toHaveText('Resultados · 6');
    await press(page, port(page));
    await expect(chips(page)).toBeVisible();
    await page.goBack();
    await expect.poll(() => list(page)).toMatchObject({words: 'Dana Point', count: 'Resultados · 6', results: 6, style: 'Shore', focus: 'choose:dana-point'});
    expect(new URL(page.url()).search).toBe('?view=places&lang=es&style=Shore');
    expect(await sideScroll(page)).toBe(false);
  });
});
