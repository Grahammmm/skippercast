// AGE-5688 (duet #648, from #611): one file that is slow or lost must not take the rest of the guest app with it. The map
// says it is opening, weather and alerts stand without the fish guide, and the chart opens without its bottom survey but
// never without its closed areas. A phone with a connection is not called offline.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Page, Route} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {guestEdition, serveGuest, sideScroll} from './guest-edition.ts';

const TRIP = '?place=morro-bay&view=trip', PORT = '?place=morro-bay&view=port', MAP = '?place=morro-bay&view=map';
const lost = (route: Route) => route.fulfill({status: 503, body: 'error'});
const SURVEY = '**/maps/morro-bay.habitat.json', CLOSED = '**/maps/morro-bay.closed.json', GUIDE = '**/data/guide.json';
const NO_SURVEY = 'Bottom survey didn’t load. Closed areas are shown.';
const chart = (page: Page) => page.locator('#chart[data-tiles]');
/** Morro Bay's served survey, or its small closed-area copy, with the list of closed areas changed. */
const areas = async (kind: 'habitat' | 'closed', change: (rings: number[][]) => unknown) => {
  const {scope} = await guestEdition();
  const file = JSON.parse(await readFile(join(import.meta.dirname, '../dist/client', scope, `maps/morro-bay.${kind}.json`), 'utf8'));
  return {...file, exclusions: {...file.exclusions, rings: change(file.exclusions.rings)}};
};
/** Where the built front door sends a visitor who opens the home page with this query. The local Worker has no guest entry at `/`. */
const fromHome = async (search: string): Promise<string> => {
  const {frontDoor} = await import(new URL('../dist/server/worker/front-door.mjs', import.meta.url).href);
  const edition = await guestEdition();
  const site = frontDoor({fetch() { throw Error('The shared link fell through to the older app'); }}, edition, 'candidate');
  const sent = await site.fetch(new Request('https://skippercast.com/' + search, {headers: {Accept: 'text/html'}}));
  expect(sent.status).toBe(302);
  const target = sent.headers.get('Location');
  expect(target).toBe(edition.scope + search);
  return target;
};
/** Share of the chart's pixels that are the closed-area red wash: red well above green and blue. */
const red = (page: Page) => page.locator('#chart').evaluate((node: HTMLCanvasElement) => {
  const {data} = node.getContext('2d')!.getImageData(0, 0, node.width, node.height);
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i]! > data[i + 1]! + 60 && data[i]! > data[i + 2]! + 40) n++;
  return n;
});

test.describe('guest app with one file slow or lost', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  test('the map says it is opening, then that the link is slow, until the chart is drawn', async ({page}) => {
    const scope = await serveGuest(page);
    let release = () => {};
    const held = new Promise<void>(done => { release = done; });
    await page.route('**/maps/morro-bay.webp', async route => { await held; await route.fallback(); });
    await page.goto(scope + MAP);
    const note = page.locator('.map-opening');
    await expect(note).toBeVisible();
    await expect(note).toHaveText('Opening map…');
    await expect(note).toHaveText('Slow connection. Still trying…', {timeout: 12_000});
    release();
    await expect(chart(page)).toBeVisible();
    await expect(note).toBeHidden();
  });

  const dated = TRIP + '#seeDay:trip:Boat:2026-12-18:10:reef-fish';
  test('a dated trip shows its marine warning before the fish guide and keeps the bulletin open', async ({page}) => {
    const scope = await serveGuest(page, {warning: 'Small Craft Advisory'});
    let release = () => {};
    const held = new Promise<void>(done => { release = done; });
    await page.route(GUIDE, async route => { await held; await route.fallback(); });
    const guide = page.waitForResponse(GUIDE).then(response => response.finished());
    const warning = page.locator('.decision [data-do="warnings"]'), note = page.locator('[data-no-guide]');
    const panel = page.locator('dialog[open]');
    try {
      await page.goto(scope + dated, {waitUntil: 'domcontentloaded'});
      await expect(warning).toContainText('Small Craft Advisory');
      await expect(page.locator('.days [aria-pressed="true"]')).toHaveAttribute('data-do', 'day:2026-12-18');
      await expect(page.locator('.chips')).toContainText(/Reef fish\s*10 am/);
      await expect(note).toContainText('Loading rules, access and catch notes');
      await expect(note.getByRole('button')).toHaveCount(0);
      await expect(page.locator('#catch, #access, .access-row, [data-do="access"]')).toHaveCount(0);
      await expect(page.locator('main')).not.toContainText('No verified');
      await warning.click();
      await expect(panel).toContainText('Small Craft Advisory');
    } finally {
      release();
      expect(await guide).toBeNull();
    }
    await expect(panel).toContainText('Small Craft Advisory');
    await panel.locator('[data-do="dismiss"]').click();
    await expect(page.locator('#catch')).toBeVisible();
    await expect(note).toHaveCount(0);
    await expect(warning).toContainText('Small Craft Advisory');
    expect(await sideScroll(page)).toBe(false);
  });

  test('a dated trip distinguishes a slow guide from a failed one, then retries', async ({page}) => {
    const scope = await serveGuest(page, {warning: 'Gale Warning'});
    await page.route(GUIDE, lost);
    await page.goto(scope + dated);
    const note = page.locator('[data-no-guide]');
    await expect(note).toContainText('Fish guide didn’t load.', {timeout: 20_000});
    await expect(page.locator('.decision')).toContainText('Gale Warning');
    await expect(page.locator('#catch')).toHaveCount(0);
    await page.unroute(GUIDE);
    await note.getByRole('button', {name: 'Retry'}).click();
    await expect(page.locator('#catch')).toBeVisible();
    await expect(note).toHaveCount(0);
    await expect(page.locator('.decision')).toContainText('Gale Warning');
  });

  test('a species search waits for guide coverage before choosing or saving the port', async ({page}) => {
    const scope = await serveGuest(page);
    let release = () => {};
    const held = new Promise<void>(done => { release = done; });
    await page.route(GUIDE, async route => { await held; await route.fallback(); });
    await page.goto(scope + '?view=places#target=lingcod');
    const button = page.locator('[data-do="choose:morro-bay"]:visible').first();
    const weather = page.waitForResponse('**/data/morro-bay.json');
    try {
      await page.locator('#search').fill('Morro Bay');
      await button.click();
      expect(await (await weather).finished()).toBeNull();
      await expect(button).toHaveAttribute('aria-busy', 'true');
      await expect(page.locator('.decision')).toHaveCount(0);
      expect(await page.evaluate(() => localStorage.getItem('rebuild-a-preferences-v1'))).toBeNull();
    } finally {
      release();
    }
    await expect(page.locator('.chips')).toContainText('Lingcod');
    await expect(page.locator('#catch')).toBeVisible();
  });

  for (const [name, view] of [['trip', TRIP], ['port', PORT]] as const)
    test(`a lost fish guide leaves the forecast and the alert on the ${name} page, and says what is missing`, async ({page}) => {
      const scope = await serveGuest(page, {warning: 'Gale Warning'});
      await page.route(GUIDE, lost);
      await page.goto(scope + view);
      const main = page.getByRole('main');
      await expect(main).toContainText('Fish guide didn’t load. Rules, access and catch notes are missing.', {timeout: 20_000});
      await expect(main).toContainText('Gale Warning');
      await expect(main).toContainText('Tide turns');
      await expect(page.getByText('Coast unavailable')).toHaveCount(0);
      // A missing guide must not read as a checked "none here".
      await expect(main).not.toContainText('No verified');
      expect(await sideScroll(page)).toBe(false);
      await page.unroute(GUIDE);
      await main.locator('[data-no-guide]').getByRole('button', {name: 'Retry'}).click();
      await expect(page.locator('.decision, .port-lead').first()).toBeVisible();
      await expect(page.locator('[data-no-guide]')).toHaveCount(0);
    });

  test('without the fish guide a sand fish is still mapped on sand, with the same spots', async ({page}) => {
    const scope = await serveGuest(page), sand = `${MAP}#seeDay:map:Boat:2026-12-18:7:halibut`;
    const spots = page.locator('#spots button');
    // Pins under the taller sheet are not drawn, so compare the whole list, with its scores.
    const shown = async () => {
      const legend = await page.locator('#legend').innerHTML();
      await page.getByRole('button', {name: 'Find a spot'}).click();
      await expect(page.locator('dialog[open]')).toContainText('/10');
      return [legend, await page.locator('dialog[open]').innerText()];
    };
    await page.goto(scope + sand);
    await expect(chart(page)).toBeVisible();
    await expect(spots.first()).toBeAttached();
    const before = await shown();
    await page.route(GUIDE, lost);
    await page.goto('about:blank');
    await page.goto(scope + sand);
    await expect(page.locator('[data-no-guide]')).toBeVisible({timeout: 20_000});
    await expect(chart(page)).toBeVisible();
    await expect(spots.first()).toBeAttached();
    expect(await shown()).toEqual(before);
  });

  test('with neither the guide nor a forecast there is nothing to show, and the page says so', async ({page}) => {
    const scope = await serveGuest(page);
    await page.route('**/data/**', route => /places\.json/.test(route.request().url()) ? route.fallback() : lost(route));
    await page.goto(scope + TRIP);
    await expect(page.getByRole('heading', {name: 'Coast unavailable'})).toBeVisible({timeout: 20_000});
  });

  for (const failure of ['missing file', 'wrong region', 'both layers']) test(`lost depth contours can be retried on the chart (${failure})`, async ({page}, info) => {
    const both = failure === 'both layers', es = both && info.project.name === 'phone';
    const scope = await serveGuest(page), depth = '**/depth/morro-bay.json';
    const panel = page.locator('#key-panel'), retry = panel.getByRole('button', {name: es ? 'Volver a intentar' : 'Try again', exact: true});
    const label = es ? 'Profundidad no disponible' : 'Depth unavailable';
    await page.route(depth, failure === 'wrong region' ? route => route.fulfill({json: {id: 'san-diego'}}) : lost);
    if (both) await page.route(SURVEY, lost);
    await page.goto(scope + MAP + (es ? '&lang=es' : ''));
    await expect(chart(page)).toHaveAttribute('data-contours', 'missing');
    await expect(panel).toContainText(label);
    if (both) await expect(panel).toContainText(es ? 'Se ven las zonas cerradas.' : NO_SURVEY);
    await expect.poll(() => red(page)).toBeGreaterThan(200);
    await expect(retry).toBeInViewport({ratio: 1});
    expect(await sideScroll(page)).toBe(false);
    const before = await page.evaluate(() => [location.href, performance.timeOrigin]);
    const initial = Number(await chart(page).getAttribute('data-span'));
    await page.getByRole('button', {name: es ? 'Acercar' : 'Zoom in', exact: true}).click();
    await expect.poll(async () => Number(await chart(page).getAttribute('data-span'))).toBeLessThan(initial);
    const span = await chart(page).getAttribute('data-span');
    await page.unroute(depth);
    if (both) await page.unroute(SURVEY);
    await retry.click();
    await expect(chart(page)).toHaveAttribute('data-contours', /^[1-9]/);
    await expect(chart(page)).toHaveAttribute('data-span', span!);
    await expect(retry).toHaveCount(0);
    await expect(panel).not.toContainText(label);
    expect(await page.evaluate(() => [location.href, performance.timeOrigin])).toEqual(before);
  });

  test('a lost bottom survey leaves the chart with its closed areas, and offers no spots', async ({page}) => {
    const scope = await serveGuest(page), panel = page.locator('#key-panel');
    await page.goto(scope + MAP);
    await expect(chart(page)).toBeVisible();
    await expect.poll(() => red(page)).toBeGreaterThan(200);
    await page.route(SURVEY, lost);
    await page.reload();
    await expect(chart(page)).toBeVisible();
    await expect(panel).toContainText(NO_SURVEY);
    await expect.poll(() => red(page), 'closed areas stay red').toBeGreaterThan(200);
    await expect(page.locator('#spots button')).toHaveCount(0);
    // A tap on open water must not say that a survey found nothing there.
    await page.locator('#chart').click();
    await expect(page.locator('#map-detail')).toContainText('Bottom survey didn’t load.');
    await page.unroute(SURVEY);
    await panel.getByRole('button', {name: 'Try again', exact: true}).click();
    await expect(page.locator('#spots button').first()).toBeAttached();
    await expect(panel).not.toContainText('didn’t load');
  });

  // Every way to open the chart, the button that must keep working without the survey, and what it then says.
  const link = (mode: string, target: string, layer = 'species') => `${MAP}&layer=${layer}#seeDay:map:${mode}:2026-12-19:10:${target}`;
  const JOURNEYS: [name: string, url: string, action: string, says?: string][] = [
    ['Boat', link('Boat', 'reef-fish'), 'Find a spot', 'Bottom survey didn’t load.'],
    ['Boat, open water', link('Boat', 'bluefin'), 'Search zones', 'No recent surface reading'],
    ['Boat, beach fish', link('Boat', 'surfperch'), 'Find a spot', 'Choose Shore for beach access.'],
    ['Charter', link('Charter', 'lingcod'), 'Find a spot', 'Bottom survey didn’t load.'],
    ['Kayak', link('Kayak', 'reef-fish'), 'Find a spot', 'Bottom survey didn’t load.'],
    ['Shore', link('Shore', 'surfperch'), 'Shore spots', 'Morro Strand'],
    ['Spearfishing', link('Spearfishing', 'lingcod'), 'Dive areas', 'Morro Strand'],
    ['No species', link('Boat', 'reef-fish', 'base'), 'Conditions'],
  ];
  for (const [name, url, action, says] of JOURNEYS)
    test(`${name} map: a lost bottom survey is named, and another try keeps the trip`, async ({page}) => {
      const scope = await serveGuest(page), panel = page.locator('#key-panel'), sheet = page.getByRole('dialog');
      await page.route(SURVEY, lost);
      await page.goto(scope + url);
      if (name === 'Kayak') await sheet.getByRole('button', {name: 'Close'}).click();
      await expect(chart(page)).toBeVisible();
      await expect(panel).toContainText(NO_SURVEY);
      const retry = panel.getByRole('button', {name: 'Try again', exact: true}), own = panel.getByRole('button', {name: action});
      await expect(retry).toBeInViewport({ratio: 1});
      await expect(own).toBeInViewport({ratio: 1});
      expect(await sideScroll(page)).toBe(false);
      if (says) {
        await own.click();
        await expect(sheet).toContainText(says);
        await expect(sheet).not.toContainText('No survey');
        await sheet.getByRole('button', {name: 'Close'}).click();
      }
      await page.getByRole('button', {name: 'Fit region'}).click();
      await expect.poll(() => red(page), 'closed areas are drawn').toBeGreaterThan(200);

      const trip = async () => [page.url(), await page.locator('.map-mode').innerText(), await page.locator('.map-clock').innerText(),
        await page.locator('#legend b').innerText()];
      const before = await trip();
      expect(before[0]).toContain(':2026-12-19:10:');
      // Lost again: still named, with the same trip.
      const second = page.waitForResponse(SURVEY);
      await retry.click();
      expect((await second).status()).toBe(503);
      await expect(chart(page)).toBeVisible();
      await expect(panel).toContainText(NO_SURVEY);
      expect(await trip()).toEqual(before);
      await page.unroute(SURVEY);
      await retry.click();
      await expect(retry).toHaveCount(0);
      await expect(chart(page)).toBeVisible();
      await expect(panel).not.toContainText('didn’t load');
      expect(await trip()).toEqual(before);
    });

  test('a diver’s depth limit survives another try for the bottom survey', async ({page}) => {
    const scope = await serveGuest(page), panel = page.locator('#key-panel');
    await page.route(SURVEY, lost);
    await page.goto(scope + link('Spearfishing', 'lingcod'));
    await expect(chart(page)).toBeVisible();
    await panel.getByRole('button', {name: 'Dive areas'}).click();
    await page.getByRole('button', {name: /Filter by approximate contour depth/}).click();
    await page.getByRole('button', {name: '30 ft', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Close'}).click();
    await expect(panel).toContainText('30 ft max');
    await expect(panel).toContainText(NO_SURVEY);
    await page.unroute(SURVEY);
    await panel.getByRole('button', {name: 'Try again', exact: true}).click();
    await expect(page.locator('[data-no-survey]')).toHaveCount(0);
    await expect(chart(page)).toBeVisible();
    await expect(panel).toContainText('30 ft max');
  });

  test('a shared spot waits for the bottom survey instead of being called changed', async ({page}) => {
    await page.addInitScript(() => { if (navigator.clipboard) navigator.clipboard.writeText = async text => { document.documentElement.dataset.copied = text; }; });
    const scope = await serveGuest(page), panel = page.locator('#key-panel'), sheet = page.getByRole('dialog');
    const spot = sheet.getByRole('heading', {name: 'Spot B', exact: true});
    await page.goto(scope + link('Charter', 'halibut'));
    await expect(chart(page)).toBeVisible();
    await panel.getByRole('button', {name: 'Find a spot'}).click();
    await sheet.locator('[data-do="pin:B"]').click();
    await sheet.getByRole('button', {name: 'Share this spot'}).click();
    await sheet.getByRole('button', {name: 'Copy link'}).click();
    await expect(page.locator('html')).toHaveAttribute('data-copied', /~s1-B-/);
    const shared = new URL((await page.locator('html').getAttribute('data-copied'))!);
    expect(shared.origin).toBe(new URL(page.url()).origin);
    // Keep checking old links after the app starts copying the home address. The browser
    // keeps the original fragment when the redirect has none.
    expect([scope, '/']).toContain(shared.pathname);
    for (const path of [scope, '/']) {
      const target = path === '/' ? await fromHome(shared.search) : path + shared.search;
      await page.route(SURVEY, lost);
      await page.goto('about:blank');
      await page.goto(target + shared.hash);
      await expect(chart(page), path).toBeVisible();
      await expect(panel, path).toContainText(NO_SURVEY);
      await expect(sheet, path).toHaveCount(0);
      const second = page.waitForResponse(SURVEY);
      await panel.getByRole('button', {name: 'Try again', exact: true}).click();
      expect((await second).status(), path).toBe(503);
      await expect(panel, path).toContainText(NO_SURVEY);
      await expect(sheet, path).toHaveCount(0);
      await page.unroute(SURVEY);
      await panel.getByRole('button', {name: 'Try again', exact: true}).click();
      await expect(spot, path).toBeVisible();
      await expect(page, path).toHaveURL(url => url.hash === shared.hash);
    }
  });

  test('a chart that goes blank stops saying its closed areas are shown', async ({page}) => {
    const scope = await serveGuest(page), panel = page.locator('#key-panel');
    await page.route(SURVEY, lost);
    await page.goto(scope + link('Shore', 'surfperch'));
    await expect(chart(page)).toBeVisible();
    await expect(panel).toContainText(NO_SURVEY);
    // As when a phone drops the canvas from graphics memory.
    await page.locator('#chart').evaluate((node: HTMLCanvasElement) => { node.width += 0; node.dataset.tiles = 'gone'; });
    await expect(panel).toContainText('Map unavailable');
    await expect(panel).not.toContainText('Closed areas are shown');
    await expect(panel.getByRole('button', {name: 'Try again', exact: true})).toHaveCount(1);
  });

  for (const [how, answer] of [['lost', lost], ['cut short', (route: Route) => route.fulfill({contentType: 'application/json', body: '{"id":"morro-bay","missing":true,"exclu'})],
    ['empty', async (route: Route) => route.fulfill({json: await areas('closed', () => [])})]] as const)
    test(`with its closed areas ${how} the chart stays shut on every map`, async ({page}) => {
      const scope = await serveGuest(page);
      await page.route(SURVEY, lost);
      await page.route(CLOSED, answer);
      for (const url of [MAP, ...JOURNEYS.map(([, address]) => address)]) {
        await page.goto('about:blank');
        await page.goto(scope + url);
        await expect(page.locator('#legend'), url).toContainText('Map unavailable');
        await expect(chart(page), url).toHaveCount(0);
        await expect(page.locator('.map-opening'), url).toHaveCount(0);
        await expect(page.locator('#key-panel'), url).not.toContainText('Closed areas are shown');
      }
    });

  test('a bottom survey that arrives without its closed areas counts as lost, and another try recovers', async ({page}) => {
    const scope = await serveGuest(page), panel = page.locator('#key-panel'), retry = panel.getByRole('button', {name: 'Try again', exact: true});
    await page.route(SURVEY, async route => route.fulfill({json: await areas('habitat', () => [])}));
    await page.goto(scope + MAP);
    await expect(chart(page)).toBeVisible();
    await expect(panel).toContainText(NO_SURVEY);
    await expect.poll(() => red(page), 'closed areas come from the small copy').toBeGreaterThan(200);
    await expect(page.locator('#spots button')).toHaveCount(0);
    // In place: the page must not hold on to the bad survey.
    await page.unroute(SURVEY);
    await retry.click();
    await expect(page.locator('#spots button').first()).toBeAttached();
    await expect(panel).not.toContainText('didn’t load');

    // The small copy is bad as well: one ring has half a pair.
    await page.route(SURVEY, lost);
    await page.route(CLOSED, async route => route.fulfill({json: await areas('closed', ([first, ...rest]) => [...rest, first!.slice(1)])}));
    await page.reload();
    await expect(page.locator('#legend')).toContainText('Map unavailable');
    await expect(chart(page)).toHaveCount(0);
    await expect(panel).not.toContainText('Closed areas are shown');
    await page.unroute(CLOSED);
    await retry.click();
    await expect(chart(page)).toBeVisible();
    await expect(panel).toContainText(NO_SURVEY);
    await expect.poll(() => red(page)).toBeGreaterThan(200);
  });

  // Neat, closed rings that hold no water, each after good ones: out and back, a line, and a real ring folded flat.
  test('a closed area with nothing inside keeps the chart shut, and another try recovers', async ({page}) => {
    const scope = await serveGuest(page), panel = page.locator('#key-panel');
    const fold = (r: number[]) => [...r, ...r.map((_, i) => r[r.length - 2 - i + i % 2 * 2]!)];
    await page.route(SURVEY, lost);
    for (const flat of [() => [0, 0, 10, 0, 10, 0, 0, 0], () => [5, 5, 10, 10, 15, 15, 5, 5], fold]) {
      await page.route(CLOSED, async route => route.fulfill({json: await areas('closed', ([first, ...rest]) => [...rest, flat(first!)])}));
      await page.goto('about:blank');
      await page.goto(scope + MAP);
      await expect(page.locator('#legend')).toContainText('Map unavailable');
      await expect(chart(page)).toHaveCount(0);
      await expect(panel).not.toContainText('Closed areas are shown');
      await page.unroute(CLOSED);
      await panel.getByRole('button', {name: 'Try again', exact: true}).click();
      await expect(chart(page)).toBeVisible();
      await expect(panel).toContainText(NO_SURVEY);
      await expect.poll(() => red(page)).toBeGreaterThan(200);
    }
  });

  test('a lost forecast on a connected phone is not called offline; a lost link is', async ({page, context}) => {
    const scope = await serveGuest(page);
    await page.route('**/data/morro-bay.json', lost);
    await page.route('**/data/backup/**', lost);
    await page.goto(scope + TRIP);
    const pill = page.locator('.tools .offline');
    await expect(pill).toHaveText('No forecast');
    await expect(page.getByRole('main')).toContainText('Forecast update failed.');
    await context.setOffline(true);
    await expect(pill).toHaveText('Offline');
    await expect(page.getByRole('main')).toContainText('No saved forecast here.');
  });
});
