// AGE-5688 (J233): a first visitor typed "Santa Cruz fishing pier" and "Santa Cruz Municipal Wharf" at the home address and
// found nothing, while "Santa Cruz pier" listed another town's wharf first. The site's own front door answers on a loopback
// port with a synthetic forecast; nothing else is reachable.
import type {Locator, Page} from '@playwright/test';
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

test.describe('AGE-11028: a coastal search keeps its port choice', () => {
  const names = /\/coast-names\.[0-9a-f]{16}\.js$/;
  const port = (page: Page, id: string) => page.locator(`#directory [data-do="choose:${id}"]`);
  const wait = (page: Page) => page.getByText(/^(Looking along the coast|Buscando en la costa)…$/);
  const open = async (page: Page, site: GuestOrigin, list: string, lang: string) => {
    await page.setViewportSize(SIZES.phone!);
    await page.goto(list === 'home' ? '/?lang=' + lang : site.scope + '?view=places&lang=' + lang);
  };
  const hold = async (page: Page) => {
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    await page.route(names, async route => { await ready; await route.fallback(); });
    return release;
  };
  const aim = async (choice: Locator) => {
    await expect(choice).toBeEnabled();
    await expect(choice).toBeInViewport();
    const {x, y, width, height} = (await choice.boundingBox())!;
    return {x: Math.round(x + width / 2), y: Math.round(y + height * 0.65)};
  };
  const under = (page: Page, at: {x: number; y: number}) => page.evaluate(({x, y}) => {
    const control = document.elementFromPoint(x, y)?.closest('button, a');
    return control?.getAttribute('data-do') ?? control?.getAttribute('href');
  }, at);

  for (const list of ['home', 'places']) for (const lang of ['en', 'es']) {
    test(`${list} ${lang}: the aimed-at Santa Barbara port still opens after names arrive`, async ({page, site}, info) => {
      test.skip(info.project.name !== 'phone', 'The reported pointer race uses the 390 px phone');
      const release = await hold(page);
      await open(page, site, list, lang);
      await page.locator('#search').fill('Santa Barbara');
      await expect(wait(page)).toBeVisible();
      const choice = port(page, 'santa-barbara'), at = await aim(choice);
      expect(await under(page, at)).toBe('choose:santa-barbara');
      await expect(rows(page)).toHaveCount(1);
      await page.mouse.move(at.x, at.y);
      release();
      await expect(wait(page)).toHaveCount(0);
      await expect(page.locator('.directory-head [role="status"]')).toHaveText(`${lang === 'es' ? 'Resultados' : 'Results'} · 15`);
      await expect(page.locator('#directory .coast-results .row, #directory .port-grid .port-button')).toHaveCount(15);
      await expect(rows(page).filter({hasText: 'Santa Barbara Point'})).toBeVisible();
      expect(await under(page, at)).toBe('choose:santa-barbara');
      await page.touchscreen.tap(at.x, at.y);
      await expect(page).toHaveURL(/place=santa-barbara(?:[&#]|$)/);
      await expect(page).not.toHaveURL(/#coast:/);
    });

    test(`${list} ${lang}: a newer Morro Bay query keeps its position and keyboard focus`, async ({page, site}, info) => {
      test.skip(info.project.name !== 'phone', 'Keep the same 390 px viewport');
      const release = await hold(page);
      await open(page, site, list, lang);
      const search = page.locator('#search');
      await search.fill('Santa Barbara');
      await expect(wait(page)).toBeVisible();
      await search.fill('Morro Bay');
      await page.keyboard.press('Tab'); // Clear search.
      await page.keyboard.press('Tab'); // The leading port.
      const choice = port(page, 'morro-bay'), at = await aim(choice);
      await expect(choice).toBeFocused();
      release();
      await expect(wait(page)).toHaveCount(0);
      await expect(search).toHaveValue('Morro Bay');
      await expect(page.locator('#directory')).not.toContainText('Santa Barbara');
      await expect(choice).toBeFocused();
      expect(await under(page, at)).toBe('choose:morro-bay');
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/place=morro-bay(?:[&#]|$)/);
    });
  }

  for (const delivery of ['fast', 'late', 'missing']) test(`coastal names ${delivery}: a partial query settles and the port opens`, async ({page, site}, info) => {
    test.skip(info.project.name !== 'phone', 'Keep the same 390 px viewport');
    const release = delivery === 'late' ? await hold(page) : undefined;
    if (delivery === 'missing') await page.route(names, route => route.abort());
    await open(page, site, 'places', 'en');
    await page.locator('#search').fill('Santa Bar');
    if (release) {
      await expect(wait(page)).toBeVisible();
      await expect(page.locator('#directory [data-do^="choose:"], #directory a.row')).toHaveCount(0);
      release();
    }
    await expect(wait(page)).toHaveCount(0);
    const point = rows(page).filter({hasText: 'Santa Barbara Point'});
    if (delivery === 'missing') {
      await expect(page.getByText('Reconnect and reload for beaches and islands.')).toBeVisible();
      await expect(point).toHaveCount(0);
    } else await expect(point).toBeVisible();
    await port(page, 'santa-barbara').tap();
    await expect(page).toHaveURL(/place=santa-barbara(?:[&#]|$)/);
  });
});

// Arm the action before pressing a key; navigation can destroy an in-flight evaluate.
// The input events and navigation still run together, before any debounce timer can fire.
async function typeAndLeave(page: Page, search: Locator, words: readonly string[], way: 'forward' | 'back' | 'coverage') {
  await search.evaluate((input: HTMLInputElement, [all, go]) => {
    window.addEventListener('keydown', event => {
      if (event.key !== 'F8') return;
      for (const value of all) { input.value = value; input.dispatchEvent(new Event('input', {bubbles: true})); }
      if (go === 'coverage') location.assign('/coverage');
      else history[go]();
    }, {once: true});
  }, [[...words], way] as const);
  await page.keyboard.press('F8');
}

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
    // Shore was chosen, so the wharf opens in it (J323).
    expect([...opened]).toEqual([site.origin + site.scope + '#coast:p75:Shore']);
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
    // Navigation can finish before the directory has painted its first controls.
    await expect(search).toBeVisible();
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
      await typeAndLeave(page, search, words, 'forward');
      await expect(wharf(page)).toBeVisible();
      expect(await page.evaluate(() => JSON.stringify([location.href, document.referrer, history.state, window.name, {...localStorage}, {...sessionStorage}]))).not.toMatch(/avila|capitola|municipal/i);
      await page.goBack();
      await expect(page.getByRole('heading', {level: 1, name: 'Plan a fishing trip'})).toBeVisible();
      await expect(search).toHaveValue(last);
      if (last) await expect(rows(page).first().locator('strong')).toHaveText('Capitola Wharf');
      else await expect(rows(page)).toHaveCount(0);
      expect(await list(page)).toMatchObject({address: '/', words: last, style: ['setMode:Shore'], pin: '#coast:map:morro-bay::Shore'});
      // Leaving through a link is the same. The next page and a new visit have none of it.
      await typeAndLeave(page, search, ['Avila', 'Avila Pier'], 'coverage');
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

// J243: "Plan a trip for Lingcod" opens the same list with the fish kept. There the search left out every pier and beach, and
// a coastal page opened for a fish that is not on that style's usual list changed it to another one.
test.describe('names for a pier from a species guide', () => {
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size!);
  });
  const style = (page: Page, mode: string) => page.locator(`[data-do="setMode:${mode}"]:visible`).first();
  const plan = async (page: Page, site: GuestOrigin, id: string, name: string) => {
    await page.goto(site.scope + 'species/' + id);
    await page.getByRole('link', {name: 'Plan a trip for ' + name}).click();
    await expect(page.getByRole('heading', {level: 1, name: 'Plan for ' + name})).toBeVisible();
  };
  const target = (page: Page) => page.locator('.coast-picker .goal summary');
  const list = (page: Page) => page.evaluate(() => ({address: location.pathname + location.search + location.hash,
    title: document.querySelector('h1')?.innerText, words: document.querySelector<HTMLInputElement>('#search')?.value,
    style: [...document.querySelectorAll('[data-do^="setMode:"][aria-pressed="true"]')].map(b => b.getAttribute('data-do')),
    shown: document.querySelector<HTMLElement>('#directory')?.innerText, down: Math.round(scrollY)}));

  test('J243: the wharf opens with the fish and style already chosen, and Back returns to the same list', async ({page, site}, info) => {
    const search = page.locator('#search'), row = rows(page).first(), laptop = info.project.name === 'laptop';
    // The visitor's own way there.
    await page.goto('/');
    await page.getByRole('link', {name: 'California port guides'}).click();
    await page.locator('a[href$="/ports/santa-cruz"]').first().click();
    await page.locator('a[href$="/species/lingcod"]').first().click();
    await page.getByRole('link', {name: 'Plan a trip for Lingcod'}).click();
    await expect(page.getByRole('heading', {level: 1, name: 'Plan for Lingcod'})).toBeVisible();
    await expect(search).toHaveAccessibleName('Beach, pier, island, town or port');
    await style(page, 'Shore').click();
    for (const [name, found] of [['Santa Cruz Wharf', 3], ['Santa Cruz fishing pier', 2], ['Santa Cruz Municipal Wharf', 1]] as const) {
      await search.fill(name);
      await count(page, found);
      await expect(row.locator('strong'), name).toHaveText('Santa Cruz Wharf');
      expect(await rows(page).count() + await page.locator('.port-grid .port-button').count(), name).toBe(found);
      expect(await sideScroll(page)).toBe(false);
      await page.evaluate(() => scrollTo(0, 40));
      if (laptop) {
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        await expect(row).toBeFocused();
      }
      const left = await list(page);
      expect(left).toMatchObject({address: site.scope + '?view=places#target=lingcod', title: 'Plan for Lingcod', words: name, style: ['setMode:Shore']});
      if (laptop) await page.keyboard.press('Enter');
      else await row.tap();
      await expect(wharf(page)).toBeVisible();
      await expect(page).toHaveURL(/\?view=places#coast:p75:Shore:20\d\d-\d\d-\d\d:(7|10|13):lingcod$/);
      await expect(target(page)).toHaveText('Target · Lingcod');
      // The words stay with the list. The trip, its address and storage do not have them.
      expect(await page.evaluate(() => JSON.stringify([location.href, history.state, {...localStorage}, {...sessionStorage}]))).not.toMatch(/municipal|wharf|pier/i);
      await expect(page.locator('[data-shore-check]')).toContainText('Confirm the bottom and check the rules for each species.');
      expect(await sideScroll(page)).toBe(false);
      for (const again of [false, true]) {
        if (again) {
          await page.goForward();
          await expect(target(page)).toHaveText('Target · Lingcod');
        }
        await page.goBack();
        await expect.poll(() => list(page)).toEqual(left);
        await expect(row, 'the row that was opened').toBeFocused();
      }
      expect(await row.evaluate(node => node.matches(':focus-visible'))).toBe(laptop);
    }

    // The port in the same list keeps working, and Back from it returns here too. So does a reload.
    await search.fill('Santa Cruz Wharf');
    await count(page, 3);
    await style(page, 'Shore').click();
    const left = await list(page);
    await page.reload();
    await expect.poll(async () => ({...await list(page), down: 0})).toEqual({...left, down: 0});
    await page.locator('[data-do="choose:santa-cruz"]').click();
    await expect(page).toHaveURL(/place=santa-cruz.*#seeDay:trip:Shore:[^:]+:\d+:lingcod$/);
    await page.goBack();
    await expect.poll(async () => ({...await list(page), down: 0})).toEqual({...left, down: 0});

    // Without the fish it is the ordinary list, whose rows still ask how the guest is fishing.
    await page.getByRole('button', {name: 'Clear species'}).click();
    await expect(page.getByRole('heading', {level: 1, name: 'Plan for Lingcod'})).toHaveCount(0);
    await search.fill('Santa Cruz Wharf');
    await expect(row).toHaveAttribute('href', '#coast:p75');
  });

  // A trip from this list opens in the same page, so nothing is unloaded when the guest goes Forward within the half second
  // that a letter may wait. The last words then came back only in part, or an old timer could write them to the trip.
  for (const [what, words] of [['changed', ['Avila', 'Capitola fishing pier']], ['cleared', ['Avila', '']],
    ['typed at length', [...Array.from({length: 135}, (_, n) => 'Avila ' + n), 'Capitola fishing pier']]] as const)
    test(`J243: a guide search ${what} just before Forward is there on the next Back`, async ({page, context, site}) => {
      const said: string[] = [], search = page.locator('#search'), last = words.at(-1)!, word = /avila|capitola|municipal/i;
      context.on('console', message => said.push(message.text()));
      // Every address and state that any entry is given, with the entry it was given to.
      await page.addInitScript(() => {
        const log: [string, string][] = [];
        Object.assign(window, {written: log});
        for (const name of ['pushState', 'replaceState'] as const) {
          const change = history[name].bind(history);
          history[name] = (state, title, url) => { change(state, title, url); log.push([location.href, JSON.stringify(history.state)]); };
        }
      });
      const written = () => page.evaluate(() => (window as unknown as {written: [string, string][]}).written);
      const kept = () => page.evaluate(() => history.state?.list?.search);
      const elsewhere = () => page.evaluate(() => JSON.stringify([location.href, document.referrer, history.state, window.name, document.cookie, {...localStorage}, {...sessionStorage}]));
      const leave = (all: readonly string[], way: 'forward' | 'back') => typeAndLeave(page, search, all, way);
      await plan(page, site, 'lingcod', 'Lingcod');
      await style(page, 'Shore').click();
      await search.fill('Santa Cruz Municipal Wharf');
      await count(page, 1);
      await rows(page).first().click();
      await expect(wharf(page)).toBeVisible();
      const trip = page.url();
      await page.evaluate(() => { Object.assign(window, {same: true}); });
      await page.goBack();
      await expect(search).toHaveValue('Santa Cruz Municipal Wharf');
      await count(page, 1);
      await expect(rows(page).first()).toBeFocused();

      const before = (await written()).length;
      await leave(words, 'forward');
      await expect(wharf(page)).toBeVisible();
      // Longer than a letter may wait. The trip must not be given the words then.
      await page.waitForTimeout(600);
      expect(page.url()).toBe(trip);
      expect(await elsewhere()).not.toMatch(word);
      await expect(target(page)).toHaveText('Target · Lingcod');
      const during = (await written()).slice(before);
      expect(during.filter(([address, state]) => word.test(address) || address === trip && word.test(state))).toEqual([]);
      expect(during.length, 'Safari refuses more than 100 changes in a short time').toBeLessThan(10);

      const back = async (value: string) => {
        await page.goBack();
        await expect(page.getByRole('heading', {level: 1, name: 'Plan for Lingcod'})).toBeVisible();
        await expect(search).toHaveValue(value);
        expect(await list(page)).toMatchObject({address: site.scope + '?view=places#target=lingcod', words: value, style: ['setMode:Shore']});
        expect(await kept(), 'the entry itself has the last words again').toBe(value);
      };
      const results = async () => {
        if (!last) return expect(rows(page)).toHaveCount(0);
        await expect(rows(page).first().locator('strong')).toHaveText('Capitola Wharf');
        await expect(rows(page).first()).toHaveAttribute('href', /^#coast:p14:Shore:20\d\d-\d\d-\d\d:(7|10|13):lingcod$/);
      };
      await back(last);
      await results();
      expect(await page.evaluate(() => 'same' in window), 'all of this was one document').toBe(true);
      // A new document has only what the entry kept.
      await page.reload();
      await expect(search).toHaveValue(last);
      await results();

      // Another trip, quickly: the trip opens and closes again before the old letter was due.
      await leave(['Avila', 'Avila Pier'], 'forward');
      await expect(wharf(page)).toBeVisible();
      await back('Avila Pier');
      // Then a letter that waits while the guest leaves for another document.
      await leave(['Capitola', 'Capitola Wharf'], 'back');
      await expect(page).toHaveURL(/\/species\/lingcod$/);
      expect(await page.evaluate(() => JSON.stringify(history.state))).not.toMatch(word);
      await page.goForward();
      await expect(search).toHaveValue('Capitola Wharf');
      expect(site.requests.filter(address => word.test(address))).toEqual([]);
      expect(said.filter(text => word.test(text))).toEqual([]);
    });

  test('J243: each guide list keeps its own words, and a new one opens without any', async ({page, site}) => {
    const search = page.locator('#search'), heading = (name: string) => page.getByRole('heading', {level: 1, name: 'Plan for ' + name});
    const type = (words: string[], next: string) => search.evaluate((input: HTMLInputElement, [all, hash]) => {
      for (const value of all) { input.value = value; input.dispatchEvent(new Event('input', {bubbles: true})); }
      if (hash) location.hash = hash; else history.back();
    }, [words, next] as const);
    await plan(page, site, 'lingcod', 'Lingcod');
    await style(page, 'Shore').click();
    // Both lists are left with a letter waiting, in one document.
    await type(['Avila', 'Capitola Wharf'], '#target=cabezon');
    await expect(heading('Cabezon')).toBeVisible();
    await expect(search).toHaveValue('');
    await page.waitForTimeout(600);
    expect(await page.evaluate(() => JSON.stringify(history.state))).not.toMatch(/avila|capitola/i);
    await type(['Monterey', 'Santa Cruz Wharf'], '');
    await expect(heading('Lingcod')).toBeVisible();
    await expect(search).toHaveValue('Capitola Wharf');
    await page.waitForTimeout(600);
    expect(await page.evaluate(() => history.state.list.search)).toBe('Capitola Wharf');
    await page.goForward();
    await expect(heading('Cabezon')).toBeVisible();
    await expect(search).toHaveValue('Santa Cruz Wharf');
    expect(await page.evaluate(() => history.state.list.search)).toBe('Santa Cruz Wharf');
  });

  test('J243: a fish is offered only on the coasts its guide covers', async ({page, site}) => {
    const search = page.locator('#search'), names = rows(page).locator('strong'), none = page.getByRole('heading', {name: 'No matching place'});
    await plan(page, site, 'kelp-bass', 'Calico bass');
    await style(page, 'Shore').click();
    for (const name of ['Santa Cruz Wharf', 'Santa Cruz Warf', 'Richmond']) {
      await search.fill(name);
      await expect(none, name).toBeVisible();
      await count(page, 0);
      await expect(rows(page), name).toHaveCount(0);
    }
    await search.fill('Newport Pier');
    await expect(names).toHaveText(['Newport Beach Pier', 'Balboa Pier, Newport']);
    await rows(page).first().click();
    await expect(target(page)).toHaveText('Target · Calico bass');
    await expect(page).toHaveURL(/:Shore:[^:]+:\d+:kelp-bass$/);

    await plan(page, site, 'kelp-greenling', 'Kelp greenling');
    await search.fill('Newport Pier');
    await expect(none).toBeVisible();
    // A slip in the name still finds the pier on a covered coast, and a closed one keeps its label.
    await search.fill('Santa Cruz Warf');
    await expect(names).toHaveText(['Santa Cruz Wharf']);
    await search.fill('Avila fishing pier');
    await expect(rows(page).filter({has: page.locator('strong', {hasText: /^Avila Pier$/})}).locator('small')).toContainText('Listed closed');
  });

  test('J243: slow or missing files keep the ports usable and never drop the fish', async ({page, site}) => {
    const search = page.locator('#search'), row = rows(page).first(), waiting = page.getByText('Looking along the coast…');
    let release = () => {};
    const gate = new Promise<void>(done => { release = done; });
    await page.route(/\/day\.[0-9a-f]{16}\.js$/, async route => { await gate; await route.fallback(); });
    await plan(page, site, 'lingcod', 'Lingcod');
    // Nothing coastal is asked for before the guest types.
    expect(site.requests.filter(address => /coast-names|beaches/.test(address))).toEqual([]);
    await style(page, 'Shore').click();
    await search.fill('Santa Cruz Wharf');
    await expect(waiting).toBeVisible();
    await expect.poll(() => site.requests.some(address => address.includes('/coast-names.'))).toBe(true);
    await page.keyboard.press('Tab');
    await expect(rows(page)).toHaveCount(0);
    release();
    await expect(row).toHaveAttribute('href', /^#coast:p75:Shore:20\d\d-\d\d-\d\d:(7|10|13):lingcod$/);
    await expect(waiting).toHaveCount(0);
    await expect(page.getByRole('button', {name: 'Clear search'})).toBeFocused();

    await page.route(/\/coast-names\.[0-9a-f]{16}\.js$/, route => route.abort());
    await plan(page, site, 'lingcod', 'Lingcod');
    await search.fill('Santa Cruz');
    await expect(page.getByText('Reconnect and reload for beaches and islands.')).toBeVisible();
    await page.locator('[data-do="choose:santa-cruz"]').click();
    await expect(page).toHaveURL(/place=santa-cruz.*:lingcod$/);
  });

  test('J243: a sent link keeps the fish, a change of style says so, and older links open as before', async ({page, site}) => {
    const now = Date.parse('2026-12-30T15:30:00Z'), open = async (hash: string) => {
      await page.goto('about:blank');
      await page.goto(site.scope + '?view=places' + hash);
      await expect(wharf(page)).toBeVisible();
    };
    await page.clock.setFixedTime(new Date(now));
    await open('#coast:p75:Shore:2027-01-02:10:lingcod');
    await expect(target(page)).toHaveText('Target · Lingcod');
    const closed = page.getByText('Closed to boats January 1 through March 31');
    await expect(closed).toHaveCount(0);
    // Every style in the menu keeps a fish the guide brought. By boat, the winter closure comes with it.
    await page.locator('.coast-picker .section-line a').click();
    await expect(page.getByRole('main')).toContainText('Jan 2 · 10 am PT · Lingcod');
    for (const mode of ['Shore', 'Spearfishing', 'Boat', 'Charter'])
      await expect(page.locator(`[data-style="${mode}"]`)).toHaveAttribute('href', `#coast:p75:${mode}:2027-01-02:10:lingcod`);
    await page.locator('[data-style="Boat"]').click();
    await expect(target(page)).toHaveText('Target · Lingcod');
    await expect(closed).toBeVisible();
    await page.locator('.days button').nth(1).click();
    await expect(page).toHaveURL(/2026-12-31/);
    await expect(closed).toHaveCount(0);

    await open('#coast:p75');
    await expect(page.getByRole('heading', {name: 'How are you fishing?'})).toBeVisible();
    await expect(page.locator('[data-style="Shore"]')).toHaveAttribute('href', /^#coast:p75:Shore:2026-12-30:10$/);
    await open('#coast:p75:Shore');
    await expect(target(page)).toHaveText('Target · California halibut');
    await open('#coast:p75:Shore:2027-01-02:10:surfperch');
    await expect(target(page)).toHaveText('Target · Surfperch');
    await page.locator('.coast-picker .section-line a').click();
    await expect(page.locator('[data-style="Boat"]')).toContainText('Target · Reef fish');
    // A fish this coast does not have still falls back to one that it does.
    await open('#coast:p75:Shore:2027-01-02:10:kelp-bass');
    await expect(target(page)).toHaveText('Target · Surfperch');
  });

  test.describe('in Spanish', () => {
    test.use({locale: 'es-MX'});
    test('J243: the wharf keeps the fish and style', async ({page, site}) => {
      await page.goto(site.scope + '?view=places#target=lingcod');
      await style(page, 'Shore').click();
      await page.locator('#search').fill('Santa Cruz Wharf');
      await expect(page.locator('.directory-head [role="status"]')).toHaveText('Resultados · 3');
      const left = await list(page);
      await rows(page).first().click();
      await expect(wharf(page)).toBeVisible();
      await expect(page).toHaveURL(/:Shore:[^:]+:\d+:lingcod$/);
      await page.goBack();
      await expect.poll(() => list(page)).toEqual(left);
      await expect(rows(page).first()).toBeFocused();
    });
  });
});
