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
  /** Choose Shore, as the visitor did. */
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

  // J240: a trip is a page of its own, so Back loads the home address again. It came back with an empty search and My boat.
  /** The list as a guest sees it: words, style, where Drop a pin leads, every result, and how far down the page is. */
  const list = (page: Page) => page.evaluate(() => ({
    address: location.pathname + location.search + location.hash, words: document.querySelector<HTMLInputElement>('#search')?.value,
    style: [...document.querySelectorAll('[data-do^="setMode:"][aria-pressed="true"]')].map(b => b.getAttribute('data-do')),
    pin: document.querySelector('[data-pick-coast]')?.getAttribute('href'),
    shown: document.querySelector<HTMLElement>('#directory')?.innerText, down: Math.round(scrollY)}));
  const home = {address: '/', words: '', style: ['setMode:Boat'], pin: '#coast:map:morro-bay', down: 0};
  /** Go Back, and wait for the list to be as it was left. */
  const back = async (page: Page, left: object) => { await page.goBack(); await expect.poll(() => list(page)).toEqual(left); };

  test('J240: Back from a pier returns to the same search, style, results and place on the page', async ({page}, info) => {
    const search = page.locator('#search'), row = rows(page).first();
    await shore(page);
    for (const [name, found] of [['Santa Cruz pier', 2], ['Santa Cruz fishing pier', 2], ['Santa Cruz Municipal Wharf', 1], ['Santa Cruz Wharf', 3]] as const) {
      await search.fill(name);
      await count(page, found);
      await page.evaluate(() => scrollTo(0, 60));
      if (info.project.name === 'laptop') {
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        await expect(row).toBeFocused();
      }
      const left = await list(page);
      expect(left).toMatchObject({address: '/', words: name, style: ['setMode:Shore'], pin: '#coast:map:morro-bay::Shore'});
      if (info.project.name === 'laptop') await page.keyboard.press('Enter');
      else await row.tap();
      await expect(wharf(page)).toBeVisible();
      await back(page, left);
      await expect(row, 'the row that was opened').toBeFocused();
      // A key press shows the focus ring again. A tap never had one.
      expect(await row.evaluate(node => node.matches(':focus-visible'))).toBe(info.project.name === 'laptop');
      expect(await sideScroll(page)).toBe(false);
      // Forward and Back again, with nothing chosen in between.
      await page.goForward();
      await expect(wharf(page)).toBeVisible();
      await back(page, left);
    }
    // The choice still counts for the next trip.
    await search.fill('Morro Bay');
    await page.locator('[data-do="choose:morro-bay"]').first().click();
    await expect(page).toHaveURL(/place=morro-bay.*#seeDay:trip:Shore:[^:]+:\d+:surfperch$/);
  });

  test('J240: a changed or cleared search stays that way, and the words stay in their own entry', async ({page, context, site}) => {
    const said: string[] = [], search = page.locator('#search'), row = rows(page).first();
    context.on('console', message => said.push(message.text()));
    const open = async (name: string) => { await row.click(); await expect(page.getByRole('heading', {level: 1, name, exact: true})).toBeVisible(); };
    const fresh = await list(page);
    expect(fresh).toMatchObject(home);
    await shore(page);
    await search.fill('Santa Cruz Municipal Wharf');
    await count(page, 1);
    await open('Santa Cruz Wharf');

    // Nothing outside that entry has the words: not the trip, storage, an address, a request or another tab.
    const elsewhere = () => page.evaluate(() => JSON.stringify([location.href, document.referrer, history.state, window.name, document.cookie, {...localStorage}, {...sessionStorage}]));
    expect(await elsewhere()).not.toMatch(/municipal/i);
    const tab = await context.newPage();
    await tab.goto('/');
    await expect.poll(() => list(tab)).toEqual(fresh);
    await tab.close();
    // Nor does a new visit to the home address in this tab. The first entry is still two steps back.
    await page.goto('/');
    await expect.poll(() => list(page)).toEqual(fresh);
    await page.goBack();
    await expect(wharf(page)).toBeVisible();
    await page.goBack();
    await expect(search).toHaveValue('Santa Cruz Municipal Wharf');
    await count(page, 1);

    await search.fill('Capitola fishing pier');
    await count(page, 1);
    const changed = await list(page);
    await open('Capitola Wharf');
    await back(page, changed);
    // Cleared with the button, then by hand. Each time a guide is opened, so that no result is chosen.
    const guides = page.getByRole('link', {name: 'California port guides'});
    const guide = async () => { await guides.click(); await expect(page).toHaveURL(/\/coverage$/); };
    await page.getByRole('button', {name: 'Clear search'}).click();
    await guide();
    await page.goBack();
    await expect(guides).toBeFocused();
    expect(await list(page)).toMatchObject({...home, style: ['setMode:Shore'], pin: '#coast:map:morro-bay::Shore', down: expect.any(Number)});
    await search.fill('Avila');
    await guide();
    await page.goBack();
    await expect(search).toHaveValue('Avila');
    await search.press('ControlOrMeta+a');
    await search.press('Delete');
    await page.goForward();
    await expect(page).toHaveURL(/\/coverage$/);
    await page.goBack();
    await expect(page.getByRole('heading', {level: 1, name: 'Plan a fishing trip'})).toBeVisible();
    await expect(search).toHaveValue('');
    expect(await elsewhere()).not.toMatch(/municipal|capitola|avila/i);
    expect(site.requests.filter(address => /municipal|fishing.{1,3}pier|avila/i.test(address))).toEqual([]);
    expect(said.filter(text => /municipal|capitola|avila/i.test(text))).toEqual([]);
  });

  // The words are written at most twice a second. Forward in between lost the last of them.
  for (const [what, words] of [['changed', ['Avila', 'Capitola fishing pier']], ['cleared', ['Avila', '']],
    ['typed at length', [...Array.from({length: 130}, (_, n) => 'Avila ' + n), 'Capitola fishing pier']]] as const)
    test(`J240: a search ${what} just before Forward is there on the next Back`, async ({page, site}) => {
      const search = page.locator('#search'), last = words.at(-1)!;
      await shore(page);
      await search.fill('Santa Cruz Municipal Wharf');
      await count(page, 1);
      await rows(page).first().click();
      await expect(wharf(page)).toBeVisible();
      await page.goBack();
      await expect(search).toHaveValue('Santa Cruz Municipal Wharf');
      await count(page, 1);
      await expect(rows(page).first()).toBeFocused();
      // The edits and Forward happen in one task, so no timer can run between them.
      await search.evaluate((input: HTMLInputElement, all) => {
        for (const value of all) { input.value = value; input.dispatchEvent(new Event('input', {bubbles: true})); }
        history.forward();
      }, [...words]);
      await expect(wharf(page)).toBeVisible();
      expect(await page.evaluate(() => JSON.stringify([location.href, document.referrer, history.state, window.name, {...localStorage}, {...sessionStorage}]))).not.toMatch(/avila|capitola|municipal/i);
      await page.goBack();
      await expect(page.getByRole('heading', {level: 1, name: 'Plan a fishing trip'})).toBeVisible();
      await expect(search).toHaveValue(last);
      if (last) await expect(rows(page).first().locator('strong')).toHaveText('Capitola Wharf');
      else await expect(rows(page)).toHaveCount(0);
      expect(await list(page)).toMatchObject({address: '/', words: last, style: ['setMode:Shore'], pin: '#coast:map:morro-bay::Shore'});
      // Leaving through a link is the same. The next page and a new visit have none of it.
      await search.evaluate((input: HTMLInputElement) => {
        for (const value of ['Avila', 'Avila Pier']) { input.value = value; input.dispatchEvent(new Event('input', {bubbles: true})); }
        location.assign('/coverage');
      });
      await expect(page).toHaveURL(/\/coverage$/);
      expect(await page.evaluate(() => JSON.stringify(history.state))).not.toMatch(/avila|capitola|municipal/i);
      await page.goto('/');
      await expect.poll(() => list(page)).toMatchObject(home);
      await page.goBack();
      await expect(page).toHaveURL(/\/coverage$/);
      await page.goBack();
      await expect(search).toHaveValue('Avila Pier');
      expect(site.requests.filter(address => /avila|capitola|municipal/i.test(address))).toEqual([]);
    });

  test('J240: names that arrive late after Back do not move a guest who has scrolled', async ({page}) => {
    await page.setViewportSize({width: page.viewportSize()!.width, height: 500});
    const last = rows(page).last(), waiting = page.getByText('Looking along the coast…');
    await shore(page);
    await page.locator('#search').fill('santa');
    await expect(waiting).toHaveCount(0);
    await last.scrollIntoViewIfNeeded();
    const left = await list(page);
    expect(left.down).toBeGreaterThan(90);
    const trip = page.getByRole('heading', {level: 1, name: await last.locator('strong').innerText(), exact: true});
    await last.click();
    await expect(trip).toBeVisible();
    for (const scrolled of [true, false]) {
      let release = () => {};
      const gate = new Promise<void>(done => { release = done; });
      await page.route(/\/coast-names\.[0-9a-f]+\.js$/, async route => { await gate; await route.fallback(); }, {times: 1});
      await page.goBack();
      await expect(waiting).toBeVisible();
      if (scrolled) await page.evaluate(() => scrollTo(0, 90));
      release();
      await expect(waiting).toHaveCount(0);
      expect(await list(page)).toEqual(scrolled ? {...left, down: 90} : left);
      if (scrolled) await expect(last).not.toBeFocused();
      else await expect(last).toBeFocused();
      await page.goForward();
      await expect(trip).toBeVisible();
    }
  });

  test('J240: Back keeps another coast and a port chosen by location, and never asks for the location again', async ({page}) => {
    let asked = 0;
    await page.exposeFunction('asked', () => { asked++; });
    await page.addInitScript(() => Object.defineProperty(navigator, 'geolocation', {value: {getCurrentPosition: (ok: (at: object) => void) => {
      (window as unknown as {asked(): void}).asked();
      ok({coords: {latitude: 32.72, longitude: -117.22}});
    }}}));
    await page.goto('/');
    await page.locator('[data-do="coast:South"]').click();
    const left = await list(page), locate = page.locator('[data-do="locate"]');
    expect(left.shown).toContain('San Diego');
    await locate.click();
    await expect(page).toHaveURL(/place=san-diego/);
    await expect(page.getByRole('main')).toContainText('Fishing outlook');
    await page.goBack();
    await expect(locate).toBeFocused();
    expect(await list(page)).toEqual({...left, down: expect.any(Number)});
    await expect(page.locator('[aria-busy]')).toHaveCount(0);
    await expect(page.locator('#status')).toHaveText('');
    expect(asked).toBe(1);
  });

  test.describe('in Spanish', () => {
    test.use({locale: 'es-MX'});
    test('J240: Back from a pier returns to the same search and style', async ({page}) => {
      await shore(page);
      await page.locator('#search').fill('Santa Cruz fishing pier');
      await expect(page.locator('.directory-head [role="status"]')).toHaveText('Resultados · 2');
      const left = await list(page);
      await rows(page).first().click();
      await expect(wharf(page)).toBeVisible();
      await back(page, left);
      await expect(rows(page).first()).toBeFocused();
      await expect(page.getByRole('heading', {level: 1, name: 'Planea una salida de pesca'})).toBeVisible();
    });
  });
});
