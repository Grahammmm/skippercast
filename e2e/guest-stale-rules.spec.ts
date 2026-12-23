// AGE-5688, AGE-7408: the rules card on Trip and Port, on the built guest edition with synthetic receipts and no network.
// The card must warn when the daily check of the official rules is stale, say nothing when a receipt cannot be read, and
// never carry one coast's warning to another. The check comes with reasons.js, which every trip
// already loads after its first screen. No screen may load another file for it, or read a receipt before the card is near.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, serveGuest, sideScroll} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
const WORDS = 'Rules may have changed. Check CDFW.';
const CENTRAL = ['big-sur-coast', 'cambria-san-simeon', 'monterey-point-sur', 'morro-bay', 'point-arguello-conception', 'santa-cruz-monterey-bay', 'south-big-sur-san-simeon'];
/** The page's clock stands one hour before the saved forecast. */
const checked = (hours: number) => new Date((GUEST_START - 3600 - hours * 3600) * 1000).toISOString();
const current = {checked_at: checked(5), rules_watch: {state: 'unchanged', species: [], areas: []}};
const stale = {checked_at: checked(5), rules_watch: {state: 'stale', species: ['Lingcod'], areas: []}};

/** `asked` holds the regions whose receipt was read, `modules` the downloads of the files that read them now (reasons) or did before (conditions). */
interface Feed {asked: string[]; modules: string[]; answer: (region: string) => object | null | Promise<object | null>}
/** Serve the edition. A receipt that `answer` gives as null fails. Every other address on the site is refused. */
async function serve(page: Page, answer: Feed['answer']): Promise<{scope: string; feed: Feed}> {
  const feed: Feed = {asked: [], modules: [], answer};
  await page.route('**/*', route => route.abort('blockedbyclient'));
  const scope = await serveGuest(page);
  page.on('request', request => { feed.modules.push(...request.url().match(/(?<=\/)(reasons|conditions)(?=\.[0-9a-f]+\.js$)/g) ?? []); });
  await page.route('**/feeds/**', async route => {
    const region = new URL(route.request().url()).pathname.match(/^\/feeds\/data\/regions\/([a-z-]+)\/regulations-health\.json$/)?.[1];
    if (!region) return route.fulfill({status: 404});
    feed.asked.push(region);
    const receipt = await feed.answer(region);
    return receipt ? route.fulfill({json: receipt}) : route.fulfill({status: 503});
  });
  return {scope, feed};
}
const card = (page: Page) => page.locator('section.card', {has: page.locator('a[href*="/Regulations/Fishing-Map/"]')});
const warning = (page: Page) => card(page).locator('[data-rules-watch]');
const areaLink = (page: Page, area: string) => card(page).getByRole('link', {name: new RegExp(`^CDFW · ${area} rules near`)});
const reach = (page: Page) => card(page).evaluate(e => e.scrollIntoView({block: 'center'}));
async function unasked(page: Page, feed: Feed, why: string, modules = ['reasons']) {
  await page.waitForLoadState('networkidle');
  expect([feed.asked, feed.modules], why).toEqual([[], modules]);
}
async function changePlace(page: Page, from: string, to: string) {
  await page.getByRole('button', {name: 'Change place, ' + from}).click();
  await page.getByRole('searchbox', {name: 'Beach, pier, island, town or port'}).fill(to);
  await page.getByRole('button', {name: new RegExp('^' + to)}).first().click();
}

test.describe('guest stale rules', () => {
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
  });

  test('from the front page to the warning on Trip and on Port', async ({page}, info) => {
    const {scope, feed} = await serve(page, region => region === 'point-arguello-conception' ? stale : current);
    await page.goto(scope);
    await expect(page.getByRole('heading', {level: 1, name: 'Plan a fishing trip'})).toBeVisible();
    await unasked(page, feed, 'the front page has no rules card', []);
    await page.getByRole('button', {name: 'Morro Bay', exact: true}).click();
    await expect(page).toHaveURL(/place=morro-bay.*#seeDay:trip:Boat:/);
    // The card stands below the first screen on Trip.
    const top = await card(page).evaluate(e => e.getBoundingClientRect().top + scrollY);
    info.annotations.push({type: 'card top', description: `${Math.round(top)} px of ${page.viewportSize()!.height}`});
    expect(top).toBeGreaterThan(page.viewportSize()!.height);
    await unasked(page, feed, 'the card on Trip is below the screen');
    await reach(page);
    await expect(warning(page)).toHaveText(WORDS);
    await expect(warning(page)).toBeInViewport();
    await expect(warning(page).getByRole('link', {name: WORDS})).toHaveAttribute('href', 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Fishing-Map/Central');
    await expect(areaLink(page, 'Central')).toBeVisible();
    await expect(card(page).getByRole('link', {name: /^Current ocean rules/})).toBeVisible();
    expect(await warning(page).evaluate(e => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await card(page).screenshot({path: info.outputPath('rules-card.png')});
    await page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Port'}).click();
    await expect(page).toHaveURL(/#seeDay:port:/);
    await reach(page);
    await expect(warning(page)).toHaveText(WORDS);
    await page.goBack();
    await expect(page).toHaveURL(/#seeDay:trip:/);
    await reach(page);
    await expect(warning(page)).toHaveText(WORDS);
    // One read of each region of the area serves both tabs, and Back.
    expect(feed.asked.toSorted()).toEqual(CENTRAL);
    expect(feed.modules, 'the warning loads no file of its own').toEqual(['reasons']);
    expect(await sideScroll(page)).toBe(false);
  });

  test('the Boat map asks for no rules check, and the keyboard brings the warning without losing its place', async ({page}) => {
    const {scope, feed} = await serve(page, () => stale);
    await page.goto(scope + '?place=morro-bay&view=map#seeDay:map:Boat:2026-12-18:7:reef-fish');
    await expect(page.locator('#chart')).toBeVisible();
    await unasked(page, feed, 'the map has no rules card');
    await page.goto('about:blank');
    feed.modules = [];
    await page.goto(scope + '?place=morro-bay');
    await expect(areaLink(page, 'Central')).toBeVisible();
    await unasked(page, feed, 'the card on Trip is below the screen');
    // From the last control before the card, one Tab lands in it.
    await card(page).evaluate(e => {
      const before = [...document.querySelectorAll<HTMLElement>('a[href],button,summary')].filter(x => x.checkVisibility() && e.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_PRECEDING);
      before.at(-1)!.focus({preventScroll: true});
    });
    await page.keyboard.press('Tab');
    await expect(areaLink(page, 'Central')).toBeFocused();
    await expect(warning(page)).toHaveText(WORDS);
    await expect(areaLink(page, 'Central')).toBeFocused();
    await expect(areaLink(page, 'Central')).toBeInViewport();
  });

  test('a receipt past three days warns, a stale notice is named as text, and current or unread receipts add nothing', async ({page}) => {
    const {scope, feed} = await serve(page, () => current), trip = scope + '?place=morro-bay';
    const read = async (answer: Feed['answer']) => {
      feed.answer = answer;
      feed.asked = [];
      await page.goto('about:blank');
      await page.goto(trip);
      await expect(areaLink(page, 'Central')).toBeVisible();
      await reach(page);
      await expect.poll(() => feed.asked.length).toBe(CENTRAL.length);
      await page.waitForLoadState('networkidle');
    };
    await read(() => current);
    await expect(warning(page)).toHaveCount(0);
    await read(() => null);
    await expect(warning(page)).toHaveCount(0);
    await expect(areaLink(page, 'Central')).toBeVisible();
    await read(region => region === 'morro-bay' ? {...current, checked_at: checked(73)} : current);
    await expect(warning(page)).toHaveText(WORDS);
    await read(region => region === 'morro-bay' ? {...current, rules_watch: {state: 'stale', species: [], areas: ['Access <b>notice</b>']}} : current);
    await expect(warning(page)).toHaveText('Access <b>notice</b>: ' + WORDS);
    await expect(warning(page).locator('b')).toHaveCount(0);
    await page.goto('about:blank');
    await page.goto(trip + '&lang=es');
    await expect(card(page)).toBeVisible();
    await reach(page);
    await expect(warning(page)).toHaveText('Access <b>notice</b>: Las reglas pueden haber cambiado. Consulta a CDFW.');
  });

  test('a late answer for one coast never marks the card of another', async ({page}) => {
    const held = Promise.withResolvers<void>();
    const {scope, feed} = await serve(page, async region => {
      if (!CENTRAL.includes(region)) return current;
      await held.promise;
      return stale;
    });
    await page.goto(scope);
    await page.getByRole('button', {name: 'Morro Bay', exact: true}).click();
    await expect(areaLink(page, 'Central')).toBeVisible();
    await reach(page);
    await expect.poll(() => feed.asked.length).toBe(CENTRAL.length);
    await changePlace(page, 'Morro Bay', 'San Diego');
    await expect(areaLink(page, 'Southern')).toBeVisible();
    expect(feed.asked, 'the new card is below the screen').toHaveLength(CENTRAL.length);
    await reach(page);
    await expect.poll(() => feed.asked.includes('san-diego')).toBe(true);
    const answered = page.waitForResponse(/\/morro-bay\/regulations-health\.json$/);
    held.resolve();
    await answered;
    await page.waitForLoadState('networkidle');
    await expect(areaLink(page, 'Southern')).toBeVisible();
    await expect(warning(page)).toHaveCount(0);
    // Back on the first coast the answer is already known.
    await changePlace(page, 'San Diego', 'Morro Bay');
    await expect(areaLink(page, 'Central')).toBeVisible();
    await reach(page);
    await expect(warning(page)).toHaveText(WORDS);
    expect(feed.asked.filter(region => region === 'morro-bay')).toHaveLength(1);
  });

  test('a check still downloading when the place changes marks only the new card, once it comes near', async ({page}) => {
    const held = Promise.withResolvers<void>(), {scope, feed} = await serve(page, region => CENTRAL.includes(region) ? stale : current);
    await page.route('**/reasons.*.js', async route => { await held.promise; await route.fallback(); });
    await page.goto(scope + '?place=morro-bay');
    await expect(areaLink(page, 'Central')).toBeVisible();
    await reach(page);
    await expect.poll(() => feed.modules.length).toBe(1);
    await changePlace(page, 'Morro Bay', 'San Diego');
    await expect(areaLink(page, 'Southern')).toBeVisible();
    const arrived = page.waitForResponse(/\/reasons\./);
    held.resolve();
    await arrived;
    await unasked(page, feed, 'the new card is below the screen');
    await reach(page);
    await expect.poll(() => feed.asked.includes('san-diego')).toBe(true);
    await page.waitForLoadState('networkidle');
    await expect(warning(page)).toHaveCount(0);
    expect(feed.asked.filter(region => CENTRAL.includes(region)), 'nothing was asked for the first coast').toEqual([]);
    await changePlace(page, 'San Diego', 'Morro Bay');
    await expect(areaLink(page, 'Central')).toBeVisible();
    await reach(page);
    await expect(warning(page)).toHaveText(WORDS);
  });

  test('a late file marks a card already in view, and a lost one leaves its links alone', async ({page}) => {
    const held = Promise.withResolvers<void>(), {scope, feed} = await serve(page, () => stale), errors: Error[] = [];
    let lost = false;
    page.on('pageerror', error => errors.push(error));
    await page.route('**/reasons.*.js', async route => { if (lost) return route.abort(); await held.promise; return route.fallback(); });
    await page.goto(scope + '?place=morro-bay');
    await expect(areaLink(page, 'Central')).toBeVisible();
    await reach(page);
    await areaLink(page, 'Central').focus();
    await expect(warning(page)).toHaveCount(0);
    held.resolve();
    await expect(warning(page)).toHaveText(WORDS);
    await expect(areaLink(page, 'Central')).toBeFocused();
    lost = true;
    feed.asked = [];
    await page.goto('about:blank');
    await page.goto(scope + '?place=morro-bay');
    await expect(areaLink(page, 'Central')).toBeVisible();
    await reach(page);
    // Drawn again without the file.
    await page.evaluate(() => { dispatchEvent(new Event('offline')); });
    await page.waitForLoadState('networkidle');
    await expect(areaLink(page, 'Central')).toHaveAttribute('href', /\/Fishing-Map\/Central$/);
    await expect(card(page).getByRole('link', {name: /^Current ocean rules/})).toBeVisible();
    await expect(warning(page)).toHaveCount(0);
    expect([feed.asked, errors]).toEqual([[], []]);
  });

  test('a redraw or a return to the tab keeps the warning in view, with at most one card watched', async ({page}) => {
    await page.addInitScript(() => {
      const live = new Set<IntersectionObserver>(), Real = IntersectionObserver;
      Object.assign(window, {live, IntersectionObserver: class extends Real {
        override observe(target: Element) { if (target.matches('section.card')) live.add(this); super.observe(target); }
        override disconnect() { live.delete(this); super.disconnect(); }
      }});
    });
    const watched = () => page.evaluate(() => (window as unknown as {live: Set<unknown>}).live.size), {scope, feed} = await serve(page, () => stale);
    await page.goto(scope + '?place=morro-bay');
    await expect(areaLink(page, 'Central')).toBeVisible();
    // Redrawn below the screen, more than once: still one watch and no read.
    for (const event of ['offline', 'online', 'offline']) await page.evaluate(name => { dispatchEvent(new Event(name)); }, event);
    await unasked(page, feed, 'redrawn below the screen');
    expect(await watched()).toBe(1);
    await reach(page);
    await expect(warning(page)).toHaveText(WORDS);
    expect(await watched()).toBe(0);
    // The same card drawn again an hour or more later, as the guest returns to the tab.
    await page.clock.setFixedTime(new Date((GUEST_START + 2 * 3600) * 1000));
    const old = await card(page).elementHandle();
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(await old!.evaluate(e => e.isConnected), 'the card was drawn again').toBe(false);
    await expect(warning(page)).toHaveText(WORDS);
    await expect.poll(() => feed.asked.length).toBe(2 * CENTRAL.length);
    // A known answer is back before the next frame, so the line does not blink.
    await page.clock.setFixedTime(new Date((GUEST_START + 2.5 * 3600) * 1000));
    const frames = await page.evaluate(async () => {
      const node = document.querySelector('[data-rules-watch]'), seen: boolean[] = [];
      document.dispatchEvent(new Event('visibilitychange'));
      for (let i = 0; i < 4; i++) { await new Promise(requestAnimationFrame); seen.push(!!document.querySelector('[data-rules-watch]')); }
      return {redrawn: !node!.isConnected, seen};
    });
    expect(frames).toEqual({redrawn: true, seen: [true, true, true, true]});
    expect(await watched()).toBe(0);
    await page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Map'}).click();
    await expect(page.locator('#chart')).toBeVisible();
    expect(await watched()).toBe(0);
    // A coast page draws itself, without the app's own redraw. It has no rules card.
    await page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Trip'}).click();
    await expect.poll(watched).toBe(1);
    await page.evaluate(() => { history.pushState(null, '', '?view=places#coast:g271081:Boat:2026-12-18:7:reef-fish'); dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.getByRole('heading', {level: 1, name: 'Estero Bay'})).toBeVisible();
    expect(await watched()).toBe(0);
  });

  for (const [name, short] of [['a page short enough to show the card at once', true], ['a browser that cannot watch the card', false]] as const) test(name + ' checks without a scroll', async ({page}) => {
    if (short) await page.setViewportSize({width: page.viewportSize()!.width, height: 3000});
    else await page.addInitScript(() => { Reflect.deleteProperty(window, 'IntersectionObserver'); });
    const {scope, feed} = await serve(page, () => stale);
    await page.goto(scope);
    await expect(page.getByRole('button', {name: 'Morro Bay', exact: true})).toBeVisible();
    await unasked(page, feed, 'the front page has no rules card', []);
    await page.goto(scope + '?place=morro-bay');
    await expect(warning(page)).toHaveText(WORDS);
    expect(await page.evaluate(() => scrollY)).toBe(0);
    expect(feed.asked.toSorted()).toEqual(CENTRAL);
  });
});
