// AGE-5688 (J299): a tab that opened before anything was saved had only the worker's answer about the map. When another tab
// saved the same departure, the first tab called it a saved trip from that answer alone, while the tab that saved it said the
// copy was not finished. The guest's real service worker runs on the loopback site of e2e/guest-home.spec.ts.
import type {BrowserContext, Page, TestInfo} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestEdition, guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers: 'allow'});

const GOT = 'Forecast & map downloaded', SAVED = 'Trip & map saved offline';
const FAILED = 'Couldn’t finish the offline copy. Try again.';
const CLOSE = 'Trip saved, but not offline yet. Close all SkipperCast tabs, then reopen while online.';
const UNSAVED = GOT + '. Trip not saved.', PENDING = 'The trip and map are not yet saved together on this device.';
const KEPT = 'This trip and map are saved for offline use. Recheck conditions online for Comfort.';
const date = (ahead: number) => new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(Date.now() + ahead * 86400e3);
const day = date(2), next = date(3);
const trip = (place = 'san-diego') => `?place=${place}&lang=en#seeDay:trip:Charter:${day}:13:reef-fish`;

const act = (page: Page, action: string) => page.locator(`[data-do="${action}"]:visible`).first();
const strip = (page: Page) => page.locator('.trip-head .snapshot');
const line = (page: Page, text: string) => expect(strip(page).getByText(text, {exact: true}).filter({visible: true})).toHaveCount(1);
const dialog = (page: Page) => page.getByRole('dialog');
const close = async (page: Page) => { await page.keyboard.press('Escape'); await expect(dialog(page)).toBeHidden(); };
const shot = (page: Page, info: TestInfo, name: string) => page.screenshot({path: info.outputPath(name + '.png'), animations: 'disabled'});
async function about(page: Page, text: string) {
  await act(page, 'sources').click();
  await expect(dialog(page)).toContainText(text, {useInnerText: true});
}
async function change(page: Page, action: 'pinTrip' | 'forgetPin') {
  await act(page, 'saveTrip').click();
  await act(page, action).click();
}
/** Look at the next day and come back, as a visitor who compares days. The minute's redraw takes the same path. */
async function compare(page: Page) {
  await act(page, 'day:' + next).click();
  await line(page, GOT);
  await act(page, 'day:' + day).click();
}

/** Every moment at which the page calls this departure a saved trip, however short. */
const watch = (context: BrowserContext) => context.addInitScript(() => addEventListener('DOMContentLoaded', () => {
  const claims: string[] = [];
  Object.assign(window, {claims});
  new MutationObserver(() => {
    const text = document.body.innerText.match(/trip (&|and) map (are |is )?saved|saved for offline/i)?.[0];
    if (text) claims.push(text);
  }).observe(document.body, {childList: true, subtree: true, characterData: true});
}));
const claims = (page: Page) => page.evaluate(() => (window as unknown as {claims: string[]}).claims);
const forget = (page: Page) => page.evaluate(() => { (window as unknown as {claims: string[]}).claims.length = 0; });

/** The app's own page goes from the worker's store. The map stays, so the worker still answers yes for it. */
const loseShell = async (page: Page, scope: string) => expect(await page.evaluate(async scope => {
  const name = (await caches.keys()).find(key => !key.includes('-regions-'))!;
  return (await caches.open(name)).delete(scope);
}, scope)).toBe(true);

/**
 * This tab's next look at the app's own page in the store reads its answer, then keeps it until `go`. Later looks are not
 * held. `heard` waits until the tab has been told of these changes to the saved departure, counted from the held look.
 */
async function holdLook(page: Page, scope: string) {
  type Look = {held: boolean; heard: string[]; go: () => void};
  await page.evaluate(scope => {
    const read = Cache.prototype.match, look: Look = {held: false, heard: [], go() {}};
    const gate = new Promise<void>(done => { look.go = done; });
    Object.assign(window, {look});
    addEventListener('storage', ({key, newValue}) => { if (key === 'rebuild-a-guest-plan-v1') look.heard.push(newValue ? 'saved' : 'removed'); });
    Cache.prototype.match = async function (this: Cache, ...args: Parameters<Cache['match']>) {
      const found = await Reflect.apply(read, this, args) as Response | undefined;
      if (args[0] === scope && !look.held) { look.held = true; look.heard = []; await gate; }
      return found;
    };
  }, scope);
  const state = () => page.evaluate(() => { const {held, heard} = (window as unknown as {look: Look}).look; return {held, heard}; });
  return {
    held: () => expect.poll(async () => (await state()).held).toBe(true),
    heard: (...changes: string[]) => expect.poll(async () => (await state()).heard).toEqual(changes),
    go: () => page.evaluate(() => (window as unknown as {look: Look}).look.go()),
  };
}
/** Two tabs, a complete copy, and a departure saved in the second. The first has read that all files are here, and not yet said so. */
async function overlap(page: Page, context: BrowserContext, site: GuestOrigin) {
  await page.goto(site.scope + trip());
  await line(page, GOT);
  const other = await context.newPage();
  await other.goto(site.scope + trip());
  const look = await holdLook(page, site.scope);
  await change(other, 'pinTrip');
  await line(other, SAVED);
  await compare(page);
  await look.held();
  expect(await claims(page)).toEqual([]);
  return {other, look};
}

/** The worker of a release before J239: its own store, an earlier app file than the page names, and no launch page of its own. */
async function earlierWorker(): Promise<(source: string) => string> {
  const {staticFiles} = await guestEdition(), apps = staticFiles.filter(file => /^app\.\w{16}\.js$/.test(file));
  const [before, now] = apps.slice(-2);
  return source => {
    const older = source.replace("'/" + now + "'", "'/" + before + "'").replace(/(const name = prefix \+ ')\w{16}/, '$1' + '0'.repeat(16))
      .replace(/then\(async cache=>\{\n[\s\S]*?\n  \}\)\);/, 'then(cache=>cache.addAll(shell.map(scoped))));');
    expect(older).toContain('cache.addAll(shell.map(scoped))');
    expect(older).toContain("'/" + before + "'");
    expect(older).not.toContain(now);
    return older;
  };
}

test.describe('a departure saved in another tab', () => {
  test.beforeEach(async ({context}, info) => {
    test.skip(!['phone', 'laptop', 'webkit'].includes(info.project.name), 'Phone and desktop widths only');
    await watch(context);
  });

  test('a complete copy is called saved in the tab that opened first, until the other tab removes it', async ({page, context, site}) => {
    await page.goto(site.scope + trip());
    await line(page, GOT);
    const other = await context.newPage();
    await other.goto(site.scope + trip());
    await change(other, 'pinTrip');
    await line(other, SAVED);
    await compare(page);
    await line(page, SAVED);
    // Checked once. Later redraws never ask the worker to save or recheck the
    // trip. The offline-rules badge may ask what protected areas are cached.
    const requests = site.requests.length;
    await page.evaluate(() => {
      const post = ServiceWorker.prototype.postMessage, asked: unknown[] = [];
      Object.assign(window, {asked});
      ServiceWorker.prototype.postMessage = function (this: ServiceWorker, ...args: unknown[]) { asked.push(args[0]); return Reflect.apply(post, this, args); };
    });
    await compare(page);
    await line(page, SAVED);
    const asked = await page.evaluate(() => (window as unknown as {asked: unknown[]}).asked);
    for (const message of asked) expect(message).toEqual({
      offlineTrip: 'san-diego', areasOnly: true, keepRules: false,
      entry: expect.stringMatching(/^\/app\.[a-f0-9]{16}\.js$/), reader: expect.stringMatching(/^\/trip-pack\.[a-f0-9]{16}\.js$/),
    });
    expect(site.requests.slice(requests).filter(path => path.startsWith('/api/daily?') || path.includes('/maps/protected-'))).toEqual([]);
    await about(page, KEPT);
    await change(other, 'forgetPin');
    await line(other, GOT);
    await expect(dialog(page)).toContainText(UNSAVED, {useInnerText: true});
    await expect(dialog(page)).not.toContainText(KEPT, {useInnerText: true});
    await close(page);
    await line(page, GOT);
  });

  test('a damaged app copy is not called saved in the tab that opened first', async ({page, context, site}, info) => {
    await page.goto(site.scope + trip());
    await line(page, GOT);
    await loseShell(page, site.scope);
    const other = await context.newPage();
    await other.goto(site.scope + trip());
    await change(other, 'pinTrip');
    await line(other, FAILED);
    await about(other, PENDING);
    await compare(page);
    await shot(page, info, 'first-tab');
    await line(page, FAILED);
    await about(page, PENDING);
    await shot(page, info, 'first-tab-about');
    await close(page);
    expect(await claims(page)).toEqual([]);
    expect(await claims(other)).toEqual([]);
    // Removed over there, this tab stops speaking of a saved trip.
    await close(other);
    await change(other, 'forgetPin');
    await expect(strip(page).locator('.saving')).toBeEmpty();
    expect(await claims(page)).toEqual([]);
  });

  test('a copy crossed by a release tells both tabs how to finish', async ({page, context, site}) => {
    site.worker = await earlierWorker();
    await page.goto(site.scope + trip());
    await line(page, GOT);
    const other = await context.newPage();
    await other.goto(site.scope + trip());
    await change(other, 'pinTrip');
    await line(other, FAILED);
    site.worker = null;
    await act(other, 'retrySave').click();
    await line(other, CLOSE);
    await compare(page);
    await line(page, CLOSE);
    await about(page, PENDING);
    expect(await claims(page)).toEqual([]);
    expect(await claims(other)).toEqual([]);
  });

  test('an earlier check does not speak for a save made later in another tab', async ({page, context, site}) => {
    await page.goto(site.scope + trip());
    await change(page, 'pinTrip');
    await line(page, SAVED);
    await change(page, 'forgetPin');
    await line(page, GOT);
    await loseShell(page, site.scope);
    await forget(page);
    const other = await context.newPage();
    await other.goto(site.scope + trip());
    await about(page, UNSAVED);
    await change(other, 'pinTrip');
    await line(other, FAILED);
    // This tab hears of the save at once, also in an open About.
    await expect(dialog(page)).toContainText(PENDING, {useInnerText: true});
    await close(page);
    await line(page, FAILED);
    // A retry here brings the map again, not the app's page.
    await act(page, 'retrySave').click();
    await line(page, 'Trip saved. It needs a connection to open. No app update yet, so try again later.');
    expect(await claims(page)).toEqual([]);
  });

  test('a map that arrives after the other tab saved is checked with the app', async ({page, context, site}) => {
    // This tab saved and removed a trip before, so it hears of later saves without a redraw.
    await page.goto(site.scope + trip());
    await change(page, 'pinTrip');
    await line(page, SAVED);
    await change(page, 'forgetPin');
    await line(page, GOT);
    await loseShell(page, site.scope);
    let arrive = () => {};
    const survey = new Promise<void>(done => { arrive = done; });
    site.hold = address => address.endsWith('/depth/morro-bay-fine.json') ? survey : undefined;
    // The same page moves on to a second coast, as Back and Forward do.
    await page.evaluate(address => { history.pushState(null, '', address); dispatchEvent(new PopStateEvent('popstate')); }, trip('morro-bay'));
    await expect(page).toHaveTitle(/^Morro Bay/);
    await forget(page);
    const other = await context.newPage();
    await other.goto(site.scope + trip('morro-bay'));
    await change(other, 'pinTrip');
    await line(page, 'Trip saved, but not offline yet. Stay online.');
    site.hold = null;
    arrive();
    await line(other, FAILED);
    await line(page, FAILED);
    expect(await claims(page)).toEqual([]);
  });

  // The other tab changes the saved departure after this one has read the files, and before it says what it found.
  test('a look from before the same departure was saved again does not speak for a damaged copy', async ({page, context, site}, info) => {
    const {other, look} = await overlap(page, context, site);
    await change(other, 'forgetPin');
    await line(other, GOT);
    await loseShell(other, site.scope);
    await change(other, 'pinTrip');
    await line(other, FAILED);
    await look.heard('removed', 'saved');
    await look.go();
    await line(page, FAILED);
    await shot(page, info, 'saved-again');
    await about(page, PENDING);
    expect(await claims(page)).toEqual([]);
  });

  test('the same departure saved again with a complete copy is still called saved', async ({page, context, site}) => {
    const {other, look} = await overlap(page, context, site);
    await change(other, 'forgetPin');
    await line(other, GOT);
    await change(other, 'pinTrip');
    await line(other, SAVED);
    await look.heard('removed', 'saved');
    expect(await claims(page)).toEqual([]);
    await look.go();
    await line(page, SAVED);
    await about(page, KEPT);
  });

  test('a departure removed during the look is not called saved', async ({page, context, site}) => {
    const {other, look} = await overlap(page, context, site);
    await change(other, 'forgetPin');
    await line(other, GOT);
    await look.heard('removed');
    await look.go();
    await line(page, GOT);
    await about(page, UNSAVED);
    expect(await claims(page)).toEqual([]);
  });

  test('a look for one departure does not speak for another that replaced it', async ({page, context, site}) => {
    const {other, look} = await overlap(page, context, site);
    await loseShell(other, site.scope);
    await act(other, 'day:' + next).click();
    await line(other, GOT);
    await change(other, 'pinTrip');
    await line(other, FAILED);
    await look.heard('saved');
    await look.go();
    // The new look finds the damage. This day is not saved, so the tab offers only the retry.
    await expect(strip(page).getByRole('button', {name: 'Retry saving the trip and map offline'})).toBeVisible();
    await expect(strip(page).locator('.saving')).toBeEmpty();
    await about(page, PENDING);
    await close(page);
    await act(page, 'day:' + next).click();
    await line(page, FAILED);
    await about(page, PENDING);
    expect(await claims(page)).toEqual([]);
  });

  test('a complete replacement is called saved on its own day only', async ({page, context, site}) => {
    const {other, look} = await overlap(page, context, site);
    await act(other, 'day:' + next).click();
    await line(other, GOT);
    await change(other, 'pinTrip');
    await line(other, SAVED);
    await look.heard('saved');
    await look.go();
    await line(page, GOT);
    await about(page, UNSAVED);
    await close(page);
    expect(await claims(page)).toEqual([]);
    await act(page, 'day:' + next).click();
    await line(page, SAVED);
    await about(page, KEPT);
  });

  test('the map’s answer from before the same departure was saved again is not used for it', async ({page, context, site}) => {
    // This tab saved and removed a trip before, so it hears of the next save without a redraw.
    await page.goto(site.scope + trip());
    await change(page, 'pinTrip');
    await line(page, SAVED);
    await change(page, 'forgetPin');
    await line(page, GOT);
    await forget(page);
    const other = await context.newPage();
    await other.goto(site.scope + trip());
    const look = await holdLook(page, site.scope);
    await change(other, 'pinTrip');
    await line(other, SAVED);
    await look.held();
    await change(other, 'forgetPin');
    await line(other, GOT);
    // The survey goes from the store and cannot come again. The app's own files stay.
    site.lose = address => address.includes('/depth/san-diego');
    expect(await other.evaluate(async () => {
      const cache = await caches.open((await caches.keys()).find(key => key.includes('-regions-'))!);
      const surveys = (await cache.keys()).filter(({url}) => url.includes('/depth/san-diego'));
      return (await Promise.all(surveys.map(survey => cache.delete(survey)))).filter(Boolean).length;
    })).toBeGreaterThan(0);
    await change(other, 'pinTrip');
    await line(other, FAILED);
    await look.heard('removed', 'saved');
    await look.go();
    await line(page, FAILED);
    await about(page, PENDING);
    expect(await claims(page)).toEqual([]);
  });

  test('a retry crossed by a later save does not announce the earlier copy', async ({page, context, site}) => {
    site.lose = address => address.includes('/depth/san-diego');
    await page.goto(site.scope + trip());
    await change(page, 'pinTrip');
    await line(page, FAILED);
    const other = await context.newPage();
    await other.goto(site.scope + trip());
    await line(other, FAILED);
    site.lose = null;
    const look = await holdLook(page, site.scope);
    await act(page, 'retrySave').click();
    await look.held();
    await loseShell(other, site.scope);
    await change(other, 'forgetPin');
    await change(other, 'pinTrip');
    await look.heard('removed', 'saved');
    await look.go();
    await line(page, 'Trip saved. It needs a connection to open. No app update yet, so try again later.');
    await about(page, PENDING);
    expect(await claims(page)).toEqual([]);
  });
});
