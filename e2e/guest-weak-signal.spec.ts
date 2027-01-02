// AGE-5128: a weak signal loses single files. The guest app asks again, reopens only when the file is there, and a map
// that cannot open says so with a way back. The site's front door writes each page, so its early scripts and script
// policy are the real ones.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, guestEdition, guestOrigin, serveBoatRouting, serveGuest, sharedGuestURL} from './guest-edition.ts';

const active = async (id: string): Promise<string> => (await guestEdition()).staticFiles.findLast(f => new RegExp(`^${id}\\.[0-9a-f]{16}\\.js$`).test(f))!;
async function serveOpening(page: Page, scope: string, render: (html: string) => string) {
  const {frontDoor} = await import(new URL('../dist/server/worker/front-door.mjs', import.meta.url).href);
  const site = frontDoor({fetch() { throw Error('The guest page fell through to the older app'); }}, await guestEdition(), 'candidate');
  await page.route(url => url.pathname === scope, async route => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const sent = await site.fetch(new Request('https://skippercast.com' + scope + new URL(route.request().url()).search, {headers: {Accept: 'text/html'}}));
    return route.fulfill({contentType: 'text/html', headers: {'Content-Security-Policy': sent.headers.get('Content-Security-Policy')}, body: render(await sent.text())});
  });
}

/** Open the guest app at `search` and drop `id`.js while `lost` says so, then wait for `held`. Counts the page's loads, and the drops before each. */
async function weak(page: Page, search: string, id: string, lost: (drops: number) => boolean, slowStarter = false, held?: Promise<void>) {
  const seen = {loads: [] as number[], drops: 0}, scope = await serveGuest(page, held && {warning: null});
  await serveOpening(page, scope, html => { seen.loads.push(seen.drops); return html; });
  let dropped = () => {};
  const first = new Promise<void>(done => { dropped = done; });
  await page.route(`**${scope}${await active(id)}`, async route => {
    if (!lost(seen.drops)) {
      await held;
      return route.fallback();
    }
    seen.drops++;
    dropped();
    return route.abort('connectionreset');
  });
  if (slowStarter) await page.route(`**${scope}${await active('slow-start')}`, async route => {
    // The worst order: the app's own failure is on screen before the starter is there. Sometimes the list stays up instead.
    if (seen.loads.length === 1) await first.then(() => page.waitForSelector('[data-reopen] .splash [data-do=reload]', {timeout: 2000})).catch(() => {});
    return route.fallback();
  });
  await page.goto(scope + search);
  return seen;
}
/** A lost module is an uncaught error by nature. Nothing else may go wrong. */
const onlyLost = (errors: string[]) => { for (const e of errors.splice(0)) expect(e).toMatch(/dynamically imported module/); };
const MAP = '?place=morro-bay&view=map';
/** Note for every trip card the page draws whether it has the warning. */
const watchCards = (page: Page) => page.addInitScript(() => {
  const shown: boolean[] = [];
  Object.assign(window, {shown});
  new MutationObserver(() => {
    const text = document.querySelector('.decision')?.textContent;
    if (text) shown.push(text.includes('Gale Warning'));
  }).observe(document, {childList: true, subtree: true});
});
async function alwaysWarned(page: Page) {
  await expect(page.locator('.decision')).toContainText('Gale Warning');
  const shown = await page.evaluate(() => (window as unknown as {shown: boolean[]}).shown);
  expect(shown.length).toBeGreaterThan(0);
  expect(shown.every(Boolean), 'the clear reply was on screen').toBe(true);
}

test.describe('guest app on a weak signal', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  test('tapping the startup retry opens the requested planner after its app file returns', async ({page}, info) => {
    test.skip(info.project.name !== 'phone', 'Touch retry');
    let gone = true;
    await page.exposeFunction('restoreStartupFile', () => { gone = false; });
    await page.addInitScript(() => document.addEventListener('click', event => {
      if (event.isTrusted && event.target instanceof HTMLButtonElement && event.target.textContent === 'Try again') {
        void (window as unknown as {restoreStartupFile: () => Promise<void>}).restoreStartupFile();
      }
    }, {capture: true}));
    const search = '?place=morro-bay&view=trip';
    const seen = await weak(page, search, 'app', () => gone);
    const address = page.url(), splash = page.locator('main.splash');
    const retry = splash.getByRole('button', {name: 'Try again', exact: true});
    await expect(retry).toBeInViewport();
    expect(seen.drops).toBeGreaterThan(0);
    expect(seen.loads).toEqual([0]);
    await retry.tap();
    await expect(page.getByRole('main')).toContainText('Fishing outlook');
    await expect(page.getByRole('main')).toContainText('Morro Bay');
    await expect(page).toHaveURL(address);
    await expect(retry).toHaveCount(0);
    expect(seen.loads).toEqual([0, seen.drops]);
  });

  // The port list page does not name the planner's files. The starter finds them in the app, even if it arrives last.
  test('a planner file that keeps dropping under the port list arrives before the page reopens', async ({page, pageErrors, browserName}) => {
    // WebKit's error does not name the file. So note every script that failed, and the errors before the page reopened.
    const failed = new Set<string>(), early: string[] = [];
    let documents = 0;
    page.on('request', request => { if (request.isNavigationRequest()) documents++; });
    page.on('requestfailed', request => { if (request.resourceType() === 'script') failed.add(new URL(request.url()).pathname); });
    page.on('response', reply => { if (!reply.ok() && reply.request().resourceType() === 'script') failed.add(new URL(reply.url()).pathname); });
    page.on('pageerror', error => { if (documents === 1) early.push(String(error)); });
    const seen = await weak(page, '', 'outlook', drops => drops < 7, true);
    await expect.poll(() => seen.loads.length, {timeout: 40_000}).toBe(2);
    await page.getByRole('button', {name: /^Morro Bay/}).first().click();
    await expect(page).toHaveURL(/place=morro-bay/);
    await expect(page.getByRole('main')).toContainText('Fishing outlook');
    expect(seen.loads, 'one reopening, after the last drop').toEqual([0, 7]);
    if (browserName === 'webkit') {
      expect([...failed], 'only the dropped file failed').toEqual([(await guestEdition()).scope + await active('outlook')]);
      expect(early, 'one lost import, before the page reopened').toEqual(['TypeError: Importing a module script failed.']);
      expect(pageErrors.splice(0), 'no other error').toEqual(early);
    } else onlyLost(pageErrors);
  });

  for (const early of [true, false]) test(`linked Trip keeps the advisory with the first reader ${early ? 'present' : 'missing'}`, async ({page}) => {
    const scope = await serveGuest(page, {warning: 'Small Craft Advisory'});
    await serveOpening(page, scope, html => early ? html : html.replace(/<script data-reads="[^"]+">[^<]*<\/script>/, ''));
    const files: string[] = [];
    page.on('request', r => files.push(new URL(r.url()).pathname.slice(scope.length)));
    let release = () => {};
    const waiting = new Promise<void>(done => { release = done; });
    await page.route(`**${scope}${await active('app')}`, async route => { await waiting; await route.fallback(); });
    const forecast = 'data/morro-bay.json', guide = 'data/guide.json';
    const day = '2026-12-18';
    try {
      await page.goto(scope + '?place=morro-bay&view=trip#seeDay:trip:Boat:' + day + ':10:reef-fish', {waitUntil: 'commit'});
      if (early) {
        await expect.poll(() => files.includes(forecast) && files.includes(guide)).toBe(true);
        await expect(page.locator('.decision')).toHaveCount(0);
      }
    } finally { release(); }
    await expect(page.locator('.decision .why')).toContainText('Small Craft Advisory');
    await expect(page.locator('.decision .when')).toContainText('10 am – 1 pm');
    await expect(page.locator('[data-do="day:' + day + '"]')).toHaveAttribute('aria-pressed', 'true');
    for (const file of [forecast, guide]) expect(files.filter(name => name === file)).toHaveLength(1);
    expect(files).not.toContain(await active('reads'));
  });

  for (const early of [true, false]) test(`home list tap opens Trip with the first reader ${early ? 'present' : 'missing'}`, async ({page}, info) => {
    const now = new Date((GUEST_START - 3600) * 1000);
    const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles'}).format(now);
    const site = await guestOrigin(+now), {scope} = site;
    const forecast = scope + 'data/morro-bay.json', guide = scope + 'data/guide.json';
    const reads = () => [forecast, guide].map(file => site.requests.filter(name => name === file).length);
    let release = () => {};
    const held = new Promise<void>(done => { release = done; });
    try {
      site.warning = 'Small Craft Advisory';
      await page.clock.setFixedTime(now);
      await page.route(site.origin + '/**', route => route.continue()); // Count requests without browser cache hits.
      await page.goto(site.origin + '/');
      const port = page.getByRole('button', {name: /^Morro Bay/}).first();
      await expect(port).toBeVisible();
      site.requests.length = 0;
      const app = scope + await active('app');
      site.hold = address => address === app ? held : undefined;
      if (!early) site.launch = html => html.replace(/<script data-reads="[^"]+">[^<]*<\/script>/, '');
      await (info.project.name === 'phone' ? port.tap() : port.click());
      await page.waitForURL(site.origin + scope + '?place=morro-bay&lang=en#seeDay:trip:Boat:' + day + ':7:reef-fish', {waitUntil: 'commit'});
      await expect.poll(() => site.requests.includes(app)).toBe(true);
      if (early) await expect.poll(reads).toEqual([1, 1]);
      else expect(reads()).toEqual([0, 0]);
      await expect(page.locator('.decision')).toHaveCount(0);
      release();
      await expect(page.locator('.decision .why')).toContainText('Small Craft Advisory');
      await expect(page.locator('.decision .when')).toContainText('7 am – 10 am');
      await expect(page.locator('[data-do="day:' + day + '"]')).toHaveAttribute('aria-pressed', 'true');
      expect(reads()).toEqual([1, 1]);
      expect(site.requests).not.toContain(scope + await active('reads'));
    } finally { release(); await site.close(); }
  });

  test('an old map fragment still opens its map on a bare place link', async ({page}) => {
    const scope = await serveGuest(page);
    await serveOpening(page, scope, html => html);
    await page.goto(scope + '?place=morro-bay#seeDay:map:Boat:2026-12-18:7:reef-fish');
    await expect(page.locator('#chart[data-tiles]')).toBeVisible();
  });

  test('Copy link starts the forecast without a second reader, even if the fragment is lost', async ({page, browser}) => {
    const bulletin = {warning: 'Small Craft Advisory'};
    await page.route('**/*', route => route.abort());
    const scope = await serveGuest(page, bulletin);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'share', {value: undefined});
      Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (text: string) => { document.body.dataset.copied = text; }}});
    });
    const day = '2026-12-18', fragment = '#seeDay:trip:Boat:' + day + ':10:reef-fish';
    await page.goto(scope + '?place=morro-bay&view=trip&lang=en' + fragment);
    await expect(page.locator('.decision .why')).toContainText(bulletin.warning);
    const stamp = page.locator('.snapshot .stamp').first();
    await expect(stamp).toContainText('Dec 18 6:00 am PT');
    const saved = await stamp.innerText();
    await page.getByRole('button', {name: 'Share or save trip'}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Copy link'}).click();
    const copied = await page.locator('body[data-copied]').getAttribute('data-copied');
    const link = new URL(copied!.split(/\s+/).find(part => /^https?:\/\//.test(part))!);
    expect(link.search).toBe('?place=morro-bay&lang=en&card=Boat.' + day + '.10.reef-fish');
    expect(link.hash).toBe(fragment);
    for (const hash of [fragment, '']) {
      link.hash = hash;
      const guest = await browser.newPage({serviceWorkers: 'block', viewport: page.viewportSize(), timezoneId: 'America/Los_Angeles'});
      try {
        await guest.route('**/*', route => route.abort());
        await serveGuest(guest, bulletin);
        await serveOpening(guest, scope, html => html);
        const sharing = await active('sharing');
        await guest.route('**/' + sharing, route => route.abort());
        const files: string[] = [];
        guest.on('request', r => files.push(new URL(r.url()).pathname.slice(scope.length)));
        await guest.goto(await sharedGuestURL(link));
        await expect(guest.locator('.decision .why')).toContainText(bulletin.warning);
        await expect(guest.locator('.decision .when')).toContainText('10 am – 1 pm');
        await expect(guest.locator('[data-do="day:' + day + '"]')).toHaveAttribute('aria-pressed', 'true');
        await expect(guest.locator('.snapshot .stamp').first()).toHaveText(saved, {useInnerText: true});
        for (const file of ['data/morro-bay.json', 'data/guide.json']) expect(files.filter(name => name === file)).toHaveLength(1);
        expect(files).not.toContain(await active('reads'));
        expect(files).not.toContain(sharing);
      } finally { await guest.close(); }
    }
  });

  for (const kind of ['conflict', 'older page', 'other trip']) {
    test('the original reader checks a copied trip on ' + kind, async ({page}) => {
      const scope = await serveGuest(page, {warning: 'Small Craft Advisory'});
      const card = '?place=morro-bay&lang=en&card=Boat.2026-12-18.10.reef-fish';
      const fragment = '#seeDay:trip:Boat:2026-12-18:7:reef-fish';
      await serveOpening(page, scope, html => {
        if (kind === 'older page') return html.replace(/<meta name="skippercast-trip"[^>]+>/, '');
        if (kind === 'other trip') return html.replace(/<meta name="skippercast-trip"[^>]+>/, tag => tag.replace('.7.', '.10.').replace(':7:', ':10:'));
        return html;
      });
      const sharing = await active('sharing'), files: string[] = [];
      page.on('request', r => files.push(new URL(r.url()).pathname.slice(scope.length)));
      await page.goto(scope + (kind === 'other trip' ? card.replace('.10.', '.7.') : card) + (kind === 'conflict' ? fragment : ''));
      if (kind === 'conflict') {
        await expect(page.getByRole('dialog')).toContainText('Check the trip link');
        expect(new URL(page.url()).hash).toBe('#seeDay:invalid');
      } else {
        await expect(page.locator('.decision .when')).toContainText(kind === 'other trip' ? '7 am – 10 am' : '10 am – 1 pm');
        await expect(page.locator('.decision .why')).toContainText('Small Craft Advisory');
      }
      expect(files.filter(name => name === sharing)).toHaveLength(1);
    });
  }

  test('the external reader on an old port link can be lost without blocking the trip', async ({page, pageErrors}) => {
    const seen = await weak(page, '?place=morro-bay&view=port', 'reads', () => true);
    await expect(page.getByRole('main')).toContainText('Fishing outlook');
    expect(seen.drops).toBeGreaterThan(0);
    expect(seen.loads).toHaveLength(1);
    onlyLost(pageErrors);
  });

  // The page holds its early forecast until the app arrives. Another tab can accept a warning in that time.
  for (const later of [0, 1200]) test(`a warning another tab took in, ${later ? 'with a newer' : 'with the same'} forecast, is there from the first card on`, async ({page, pageErrors}) => {
    await watchCards(page);
    let arrive = () => {};
    const opening = weak(page, '?place=morro-bay&view=trip', 'app', () => false, false, new Promise(done => { arrive = done; }));
    await page.waitForFunction(() => 'firstReads' in window);
    await page.evaluate(async seconds => {
      const reads = (window as unknown as {firstReads: Map<string, Promise<Response>>}).firstReads;
      const [path, reply] = [...reads].find(([name]) => name.endsWith('/data/morro-bay.json'))!, pack = await (await reply).clone().json();
      const at = pack.zones[0].checked, gale = {name: 'Gale Warning', from: at, until: at + 86400, expires: at + 86400};
      await (await caches.open('another-tab')).put(path, Response.json({...pack, saved: pack.saved + seconds,
        zones: pack.zones.map((zone: object) => ({...zone, checked: at + 60, events: [gale]}))}));
    }, later);
    arrive();
    await opening;
    await alwaysWarned(page);
    onlyLost(pageErrors);
  });

  // The page has read the last accepted copy and not drawn it. The worker takes in the warning then: it waits for the
  // page, and the page lets it go first. No message from the worker arrives here at all.
  test('a warning that arrives while the page compares is there from the first card on', async ({page, pageErrors}) => {
    await watchCards(page);
    await page.addInitScript(url => {
      const {locks} = navigator, ask = window.fetch;
      let stored: object | undefined;
      Object.defineProperty(navigator.serviceWorker, 'controller', {value: {scriptURL: location.origin + url, postMessage() {}}});
      window.fetch = async (path, init) => {
        const reply = await ask(path, init);
        if (!new Headers(init?.headers).has('X-SC-Accepted')) return reply;
        if (stored) return Response.json(stored);
        const pack = await reply.json(), at = pack.zones[0].checked, gale = {name: 'Gale Warning', from: at, until: at + 86400, expires: at + 86400};
        const update = {...pack, zones: pack.zones.map((zone: object) => ({...zone, checked: at + 60, events: [gale]}))};
        void locks.request('forecast:' + path, () => { stored = update; });
        for (let i = 0; i < 200 && !stored && !(await locks.query()).pending?.length; i++) await new Promise(next => setTimeout(next, 5));
        return Response.json(pack);
      };
    }, (await guestEdition()).scope + 'sw.js');
    await weak(page, '?place=morro-bay&view=trip', 'app', () => false, false, Promise.resolve());
    await alwaysWarned(page);
    onlyLost(pageErrors);
  });

  test('a map script lost once is asked for again, without a reload', async ({page, pageErrors}) => {
    const seen = await weak(page, MAP, 'depth', drops => drops < 1);
    await expect(page.locator('#chart[data-tiles]')).toBeVisible();
    await expect(page.locator('#legend')).not.toContainText('unavailable');
    expect([seen.drops, seen.loads.length]).toEqual([1, 1]);
    onlyLost(pageErrors);
  });

  test('a map script that stays lost: the map says so, and Try again brings it back', async ({page, pageErrors}) => {
    let gone = true;
    const seen = await weak(page, MAP, 'depth', () => gone);
    const again = page.getByRole('button', {name: 'Try again', exact: true});
    await expect(again).toBeVisible();
    await expect(page.locator('#legend')).toHaveText('Map unavailable. Reconnect to open the overview.');
    await page.waitForTimeout(2500);
    const loads = seen.loads.length;
    expect(loads, 'no reload loop').toBeLessThan(3);
    gone = false;
    await again.click();
    await expect(page.locator('#chart[data-tiles]')).toBeVisible();
    await expect(page.getByText('Map unavailable')).toHaveCount(0);
    expect(seen.loads).toHaveLength(loads + 1);
    onlyLost(pageErrors);
  });

  // A phone short of memory can drop the chart's picture. The launch, R, stands beside the chart, after the navigation note.
  // The button that edited the stops then says and is named "Try again", for a screen reader too.
  for (const [lang, show, lost, again, edit, planner] of [
    ['en', /^Show .+ on map$/, 'Map unavailable. Reconnect to open the overview.', 'Try again', 'Edit stop order', 'Plan a boat day'],
    ['es', /^Ver .+ en el mapa$/, 'Mapa no disponible. Vuelve a conectarte para abrir la vista general.', 'Volver a intentar', 'Cambiar el orden de las paradas', 'Planea un día en lancha'],
  ] as const) test(`a chart lost under a saved boat trip takes its launch marker along, names its retry, and the trip reopens (${lang})`, async ({page}) => {
    const scope = await serveGuest(page, {warning: null});
    await serveBoatRouting(page);
    await page.goto(scope + `?place=morro-bay&lang=${lang}#seeDay:trip:Boat:2026-12-18:10:reef-fish`);
    await page.locator('[data-do="dayPlan"]:visible').first().click();
    await page.getByRole('dialog').getByRole('button', {name: show}).click();
    await expect(page).toHaveURL(/plan=v1-/);
    const saved = page.url(), chart = page.locator('#chart[data-tiles]'), legend = page.locator('#legend');
    const retry = page.getByRole('button', {name: again, exact: true}), stops = page.getByRole('button', {name: new RegExp(`^${edit} [ABC]( → [ABC])*$`)});
    const lose = async (check: () => Promise<void>) => {
      // Keep this canvas blank even if a late tile or resize paints it again.
      const loss = await chart.evaluateHandle((canvas: HTMLCanvasElement) => {
        const clear = () => { canvas.width = canvas.width; };
        const paint = new MutationObserver(clear);
        paint.observe(canvas, {attributeFilter: ['data-tiles']});
        clear();
        canvas.dataset.tiles = 'lost';
        return paint;
      });
      try { await check(); }
      finally {
        await loss.evaluate(paint => paint.disconnect());
        await loss.dispose();
      }
    };
    const note = page.locator('#ocean .nav-warning'), launch = page.locator('[data-do="pin:R"]');

    // Open the address again, as a saved link does.
    await page.goto('about:blank');
    await page.goto(saved);
    await expect(chart).toBeVisible();
    await expect(stops).toBeVisible();
    await expect(note).toBeVisible();
    const order = await stops.innerText(), route = page.getByRole('button', {name: `${edit} ${order}`, exact: true});
    await page.evaluate(() => {
      document.querySelector('#key-panel')!.insertAdjacentHTML('beforeend', '<button class="spot-pin" data-do="pin:other" style="display:none">Other</button>');
    });
    await expect(launch).toBeVisible();

    await lose(() => expect(legend).toHaveText(lost));
    await expect(launch).toHaveCount(0);
    await expect(page.locator('#spots .spot-pin')).toHaveCount(0);
    await expect(note, 'the caution stays').toBeVisible();
    await expect(page.locator('[data-do="pin:other"]'), 'a pin off the chart stays').toHaveCount(1);
    expect(page.url(), 'the trip stays in the address').toBe(saved);

    await expect(retry).toHaveText(again);
    await expect(stops, 'no longer named for the stops').toHaveCount(0);

    // The chart, its pins and the edit button come back: after the reload, and when the map is drawn again in the same page.
    const reopened = async () => {
      await expect(route).toHaveText(order);
      await expect(retry).toHaveCount(0);
      await expect(chart).toBeVisible();
      await expect(launch).toBeVisible();
      await expect(legend).not.toHaveText(lost);
      await expect(note).toBeVisible();
      await expect(page.locator('#spots .spot-pin').first()).toBeVisible();
      expect(page.url()).toBe(saved);
      await route.click();
      await expect(page.getByRole('dialog', {name: planner})).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    };
    await retry.click();
    await reopened();
    await lose(() => expect(retry).toBeVisible());
    await expect(launch).toHaveCount(0);
    await page.locator('.tabs [data-do="view:trip"]:visible').first().click();
    await page.locator('.tabs [data-do="view:map"]:visible').first().click();
    await reopened();
  });
});
