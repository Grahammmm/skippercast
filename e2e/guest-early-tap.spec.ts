// AGE-5688 (Duet task Grahammmm/duet-hermes#602, defect L06 of #562): "Find a spot" shows before the map can answer, and a tap in that
// time was lost. On the built edition, with the map file held back until the test lets it go.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, guestEdition, guestOrigin, serveGuest} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
const MAP = '?place=morro-bay&view=map';

test.describe('linked Trip before choice sheets', () => {
  for (const lang of ['en', 'es']) for (const outcome of ['slow', 'failed']) {
    test(`${lang} keeps first-screen evidence with a ${outcome} choices script`, async ({page}, info) => {
      const size = SIZES[info.project.name];
      test.skip(!size, 'Phone and desktop widths only');
      await page.setViewportSize(size);
      const now = new Date(GUEST_START * 1000);
      const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles', dateStyle: 'short'}).format(now);
      await page.clock.setFixedTime(now);
      const site = await guestOrigin(+now);
      let release = () => {}, requested = false;
      const waiting = new Promise<void>(done => { release = done; });
      const script = /\/trip-choices\.[a-f0-9]{16}\.js$/;
      const es = lang === 'es';
      const assertTrip = async () => {
        await expect(page.locator('html')).toHaveAttribute('lang', lang);
        await expect(page.locator('.decision h1')).toBeVisible();
        await expect(page.locator('.decision h1')).toHaveText(es ? 'Alerta marina' : 'Marine alert');
        await expect(page.locator('.decision .when')).toContainText(es ? '10:00 – 13:00 PT' : '10 am – 1 pm PT');
        await expect(page.locator('.decision .why')).toContainText(es ? 'Advertencia para embarcaciones pequeñas' : 'Small Craft Advisory');
        await expect(page.locator('.decision .why')).toContainText(es ? 'Comprueba las condiciones de la barra del puerto antes de cruzarla.' : 'Check the harbor bar before crossing.');
        const current = page.locator('[data-current-alerts]');
        await expect(current).toContainText(es ? 'Durante esta salida' : 'During this trip');
        await expect(current).toContainText(es ? 'Alertas en este momento' : 'Alerts now');
        await expect(current.locator('a[href*="weather.gov"]').first()).toBeVisible();
        await expect(page.locator('.snapshot .stamp')).toContainText('NOAA GFS + ECMWF');
        await expect(page.locator('.snapshot .stamp')).toContainText(es ? 'el modelo más antiguo es de' : 'oldest run');
        await expect(page.locator('.snapshot .stamp time')).toHaveText(/6:59.*PT/);
      };
      try {
        site.warning = 'Small Craft Advisory';
        // This case serves the packaged front door from its own loopback origin.
        await page.route(url => url.origin === site.origin && url.pathname.startsWith(site.scope), route => route.continue());
        await page.route(script, async route => {
          requested = true;
          await waiting;
          if (outcome === 'failed') await route.abort();
          else await route.continue();
        });
        await page.goto(`${site.origin}${site.scope}?place=morro-bay&lang=${lang}#seeDay:trip:Boat:${day}:10:reef-fish`);
        await assertTrip();
        expect(requested).toBe(false);
        await page.locator('[data-do="settings"]').click();
        await expect.poll(() => requested).toBe(true);
        await expect(page.locator('#sheet')).toBeHidden();
        await assertTrip();
        release();
        if (outcome === 'failed') {
          await expect(page.locator('#status')).toContainText(es ? 'Vuelve a conectarte' : 'Reconnect and reload');
          await expect(page.locator('#sheet')).toBeHidden();
          await assertTrip();
        } else {
          await expect(page.locator('#sheet-title')).toHaveText(es ? 'Ajustes de la salida' : 'Trip settings');
          await expect(page.locator('#sheet [data-do="mode"]')).toBeVisible();
          await page.locator('#sheet [data-do="target"]').click();
          await expect(page.locator('#sheet [data-do="setTarget:reef-fish"]')).toHaveAttribute('aria-pressed', 'true');
        }
      } finally { release(); await site.close(); }
    });
  }
});

test.describe('guest early tap', () => {
  let scope = '';
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
    scope = await serveGuest(page);
  });

  /** Open the map with its file held back. Call the result to let it through. */
  async function slowMap(page: Page, address = MAP): Promise<() => void> {
    let open = () => {};
    const ready = new Promise<void>(done => { open = done; });
    const map = (await guestEdition()).staticFiles.findLast(f => /^map\.[0-9a-f]{16}\.js$/.test(f));
    await page.route(`**${scope}${map}`, async route => { await ready; await route.fallback(); });
    await page.goto('about:blank'); // An address that differs only after # would not load again.
    // The test holds the map response until this call returns. The controls can appear before load.
    await page.goto(scope + address, {waitUntil: 'domcontentloaded'});
    return open;
  }
  const button = (page: Page, name = 'Find a spot') => page.getByRole('button', {name, exact: true}).first();
  const title = (page: Page) => page.locator('#sheet-title');

  /** The link the app itself copies for the first spot on a trip's list. The clipboard is a stand-in. */
  async function sharedPoint(page: Page, trip: string, list: string): Promise<string> {
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (text: string) => { document.documentElement.dataset.copied = text; }}}));
    await page.goto(scope + MAP + '&layer=species&lang=en#seeDay:map:' + trip);
    await expect(page.locator('#legend')).not.toBeEmpty();
    await button(page, list).click();
    await page.locator('#sheet [data-do^="pin:"]').first().click();
    await page.locator('#sheet [data-do="shareSpot"]').click();
    await page.locator('#sheet [data-do="copyPlan"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-copied', /~s1-/);
    const link = new URL((await page.locator('html').getAttribute('data-copied'))!);
    link.searchParams.delete('card'); // The address the app leaves in the bar. With `card` a picture covers the button.
    return link.search + link.hash;
  }

  // A shared trip can show the planner button before the fish guide arrives.
  // The guide used to redraw the map and lose this request in either wait.
  for (const stage of ['chart', 'weather', 'leave', 'open']) test(`plan from a dated trip during guide arrival - ${stage}`, async ({page}) => {
    let releaseGuide = () => {}, releaseMap = () => {}, waiting = false;
    const guide = new Promise<void>(done => { releaseGuide = done; });
    const chart = new Promise<void>(done => { releaseMap = done; });
    const guideURL = '**/data/guide.json';
    await page.route(guideURL, async route => { await guide; await route.fallback(); });
    const received = page.waitForResponse(guideURL).then(r => r.finished());
    if (stage === 'weather') {
      await page.route('**/api/forecast?*', async route => {
        waiting = true;
        await chart;
        await route.fulfill({status: 503, body: 'Offline weather'});
      });
    } else if (stage !== 'open') {
      await page.route(/\/map\.[a-f0-9]{16}\.js$/, async route => {
        waiting = true;
        await chart;
        await route.fallback();
      });
    }
    try {
      await page.goto(scope + '?place=morro-bay&view=trip&lang=en#seeDay:trip:Boat:2026-12-18:10:reef-fish', {waitUntil: 'domcontentloaded'});
      await expect(page.locator('[data-no-guide]')).toContainText('Loading rules');
      await page.locator('[data-do="dayPlan"]:visible').first().click();
      await expect(page.locator('#chart')).toBeVisible();
      if (stage === 'open') await expect(title(page)).toHaveText('Plan a boat day');
      else await expect.poll(() => waiting).toBe(true);
      if (stage === 'leave') await page.goBack();
      releaseGuide();
      expect(await received).toBeNull();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    } finally { releaseGuide(); releaseMap(); }
    if (stage === 'leave') {
      await expect(page.locator('[data-do="dayPlan"]:visible').first()).toBeVisible();
      await expect(page.locator('[data-no-guide]')).toHaveCount(0);
      await page.locator('[data-do="view:map"]:visible').first().click();
      await expect(page.locator('#chart[data-tiles]')).toBeVisible();
      await expect(page.locator('#sheet')).toBeHidden();
      return;
    }
    await expect(title(page)).toHaveText('Plan a boat day', {timeout: 6000});
    await expect(page.locator('dialog[open]')).toContainText('10 am');
    await page.keyboard.press('Escape');
    await expect(page.locator('#sheet')).toBeHidden();
    await expect(page.locator('#chart[data-tiles]')).toBeVisible();
  });

  test('a tap before the map is ready opens the list once it is', async ({page}) => {
    const open = await slowMap(page);
    await button(page).click();
    await expect(page.locator('#sheet')).toBeHidden();
    open();
    await expect(page.locator('#sheet-title')).toHaveText('Find a spot');
    await expect(page.locator('#sheet')).toBeVisible();
  });

  test('a later tap elsewhere wins: no list opens over it', async ({page}) => {
    const open = await slowMap(page);
    await button(page).click();
    await page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Trip', exact: true}).click();
    await expect(page.getByText('Should I go?').first()).toBeVisible();
    open();
    await page.waitForTimeout(1500);
    await expect(page.locator('#sheet')).toBeHidden();
  });

  test('with no early tap, the map opens with no list', async ({page}) => {
    (await slowMap(page))();
    await expect(page.locator('#legend')).not.toBeEmpty();
    await page.waitForTimeout(1500);
    await expect(page.locator('#sheet')).toBeHidden();
  });

  for (const [list, trip] of [['Find a spot', 'Boat:2026-12-18:7:reef-fish'], ['Shore spots', 'Shore:2026-12-18:7:surfperch'], ['Dive areas', 'Spearfishing:2026-12-18:7:lingcod']] as const) {
    test(`a link to a shared point keeps an early tap on ${list}`, async ({page}) => {
      const link = await sharedPoint(page, trip, list), frame = link.slice(link.indexOf('~'));
      (await slowMap(page, link))();
      await expect(page.locator('#sheet [data-do="shareSpot"]')).toBeVisible();
      await expect(title(page)).not.toHaveText(list);
      await expect.poll(() => page.url()).toContain(frame);

      const open = await slowMap(page, link);
      await button(page, list).click();
      open();
      await expect(title(page)).toHaveText(list);
      await page.waitForTimeout(1500);
      await expect(title(page)).toHaveText(list); // The shared point does not follow.
      expect(page.url()).not.toContain('~');

      const later = await slowMap(page, link);
      await button(page, list).click();
      await page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Trip', exact: true}).click();
      later();
      await page.waitForTimeout(1500);
      await expect(page.locator('#sheet')).toBeHidden();
    });
  }

  test('leaving the map by Forward and coming Back drops the early tap', async ({page}) => {
    const open = await slowMap(page);
    await page.getByRole('button', {name: /Morro Bay/}).first().click();
    await expect(page.locator('#search')).toBeVisible();
    await page.goBack();
    await button(page).click();
    await page.goForward();
    await expect(page.locator('#search')).toBeVisible();
    await page.goBack();
    open();
    await expect(page.locator('#legend')).not.toBeEmpty();
    await page.waitForTimeout(1500);
    await expect(page.locator('#sheet')).toBeHidden();
  });

  test('an early tap does not replace the notice that a shared boat plan is unusable', async ({page}) => {
    const open = await slowMap(page, MAP + '&layer=species&lang=en&plan=1-2-3#seeDay:map:Boat:2026-12-18:7:reef-fish');
    await button(page).click();
    open();
    await expect(title(page)).toHaveText('Recheck the stops');
    await page.waitForTimeout(1500);
    await expect(title(page)).toHaveText('Recheck the stops');
  });
});
