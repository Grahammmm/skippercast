// AGE-5105 (Duet task Grahammmm/duet-hermes#416): an open guest page looks for a newer forecast by itself. Before, a tab
// left open made no forecast request for hours and still looked current. On the built edition with a fake clock:
//   1. nothing is asked in the first 29 minutes, then a newer forecast is fetched and shown without a tap;
//   2. a failed check marks the page as a saved copy, and the next good answer clears that within minutes;
//   3. a hidden page asks for nothing, and asks as soon as it is seen again;
//   5. an answer with older weather still brings its warning, and opening another port in the region keeps it;
//   4. an answer with the same forecast stamp still brings its new warning, and an earlier bulletin arriving late keeps it.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, serveGuest} from './guest-edition.ts';

const OPENED = GUEST_START - 3600;

/**
 * Count what the page waits for outside its clock: fetch, a reply's body, the saved copies and the forecast lock. A check
 * uses them all, and one that takes over 3 s of the page's clock is late: the page then asks again early. `settled`
 * resolves once nothing is left. The lock counts until it is granted; the page lets go of it on its own timer.
 */
function trackWork() {
  const work = new Set<Promise<unknown>>();
  const track = <T,>(promise: Promise<T>): Promise<T> => {
    const ended: Promise<unknown> = promise.then(() => {}, () => {}).then(() => work.delete(ended));
    work.add(ended);
    return promise;
  };
  const wrap = (owner: object, name: string) => {
    const own = Reflect.get(owner, name) as (...args: unknown[]) => Promise<unknown>;
    Object.defineProperty(owner, name, {configurable: true, writable: true, value(this: unknown, ...args: unknown[]) { return track(own.apply(this, args)); }});
  };
  wrap(window, 'fetch');
  wrap(Response.prototype, 'json');
  wrap(CacheStorage.prototype, 'match');
  wrap(LockManager.prototype, 'query');
  const request = LockManager.prototype.request as (...args: unknown[]) => Promise<unknown>;
  LockManager.prototype.request = function (this: LockManager, ...args: unknown[]) {
    const use = args.pop() as (lock: Lock | null) => unknown;
    let granted = () => {};
    void track(new Promise<void>(done => { granted = done; }));
    const held = request.call(this, ...args, (lock: Lock | null) => { granted(); return use(lock); });
    held.then(granted, granted);
    return held;
  } as LockManager['request'];
  const settled = async () => {
    // A new task each time: the page has then acted on every reply so far.
    do {
      await Promise.all(work);
      await new Promise<void>(next => { const {port1, port2} = new MessageChannel(); port1.onmessage = () => { port1.close(); next(); }; port2.postMessage(0); });
    } while (work.size);
  };
  Object.assign(window, {settled});
}

test.describe('guest forecast recheck', () => {
  test.beforeEach(({}, info) => { test.skip(info.project.name !== 'phone', 'The page timer does not depend on width'); });

  /** Open Morro Bay's trip. `feed.saved` is the forecast the server has; null means it fails. `asked` counts the requests. */
  async function openTrip(page: Page, zones: object[] = []) {
    const feed: {saved: number | null; asked: number; zones: object[]} = {saved: OPENED, asked: 0, zones};
    await page.addInitScript(trackWork);
    await page.clock.install({time: new Date(OPENED * 1000)});
    const scope = await serveGuest(page);
    // serveGuest holds the clock still. Let it follow the timers again.
    await page.clock.setSystemTime(new Date(OPENED * 1000));
    await page.route('**' + scope + 'data/morro-bay.json', route => {
      feed.asked++;
      const {saved} = feed;
      if (saved === null) return route.fulfill({status: 503});
      const point = {seaAt: saved, windAt: saved, second: {seaAt: saved, windAt: saved, missing: []}, hours: Array.from({length: 24}, (_, i) => [GUEST_START + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
      return route.fulfill({json: {id: 'morro-bay', saved, points: {central: point, north: point, south: point}, buoys: [], zones: feed.zones, tides: {}}});
    });
    await page.goto(scope + '?place=morro-bay');
    await expect(page.locator('.snapshot time')).toHaveText(/6:00\s?am PT/);
    // From here only `pass` moves the clock, however slow the machine is.
    await page.clock.pauseAt(new Date((OPENED + 60) * 1000));
    feed.asked = 0;
    return feed;
  }
  /** Pass minutes on the page's clock. It also runs the page's 12 s request and 3 s reply limits, so step 2 s and let each check end first. */
  async function pass(page: Page, minutes: number) {
    for (let i = 0; i < minutes * 30; i++) {
      await page.clock.runFor(2_000);
      await page.evaluate(() => (window as unknown as {settled(): Promise<void>}).settled());
    }
  }

  test('a newer forecast appears without a tap', async ({page}) => {
    const feed = await openTrip(page);
    feed.saved = OPENED + 1200;
    await pass(page, 28);
    expect(feed.asked).toBe(0);
    await pass(page, 4);
    await expect(page.locator('.snapshot time')).toHaveText(/6:20\s?am PT/);
    expect(feed.asked).toBe(1);
  });

  test('a failed check shows a saved copy until the next good answer', async ({page}) => {
    const feed = await openTrip(page);
    const offline = page.locator('.snapshot').getByText('Offline forecast').or(page.locator('.decision').getByText('Offline forecast')).first();
    await expect(offline).toHaveCount(0);
    feed.saved = null;
    await pass(page, 33);
    await expect(offline).toBeVisible();
    feed.saved = OPENED + 2400;
    await pass(page, 7);
    await expect(page.locator('.snapshot time')).toHaveText(/6:40\s?am PT/);
    await expect(offline).toHaveCount(0);
  });

  test('a hidden page waits, then asks when it is seen again', async ({page}) => {
    const feed = await openTrip(page);
    const show = (hidden: boolean) => page.evaluate(value => {
      Object.defineProperty(document, 'hidden', {configurable: true, get: () => value});
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    await show(true);
    feed.saved = OPENED + 3000;
    await pass(page, 45);
    expect(feed.asked).toBe(0);
    await show(false);
    await expect(page.locator('.snapshot time')).toHaveText(/6:50\s?am PT/);
    expect(feed.asked).toBe(1);
  });

  test('a new warning with the same forecast stamp appears, and a late earlier bulletin does not remove it', async ({page}) => {
    const bulletin = (checked: number, warning?: string) => ['PZZ645', 'PZZ670'].map(zone => ({zone, checked,
      events: warning ? [{name: warning, from: GUEST_START - 7200, until: GUEST_START + 43200, expires: GUEST_START + 43200}] : []}));
    const feed = await openTrip(page, bulletin(OPENED));
    const warning = page.locator('#main').getByText('Gale Warning').first();
    await expect(warning).toHaveCount(0);
    feed.zones = bulletin(OPENED + 1500, 'Gale Warning');
    await pass(page, 32);
    expect(feed.asked).toBe(1);
    await expect(page.locator('.snapshot time')).toHaveText(/6:00\s?am PT/);
    await expect(warning).toBeVisible();
    // The answer made before the warning arrives last.
    feed.zones = bulletin(OPENED + 600);
    await pass(page, 31);
    expect(feed.asked).toBe(2);
    await expect(warning).toBeVisible();
    // Only a later check clears it.
    feed.zones = bulletin(OPENED + 5000);
    await pass(page, 31);
    expect(feed.asked).toBe(3);
    await expect(warning).toHaveCount(0);
  });

  test('a warning in an answer with older weather appears, and opening the next port keeps it', async ({page}) => {
    const bulletin = (checked: number, warning?: string) => ['PZZ645', 'PZZ670'].map(zone => ({zone, checked,
      events: warning ? [{name: warning, from: GUEST_START - 7200, until: GUEST_START + 43200, expires: GUEST_START + 43200}] : []}));
    const feed = await openTrip(page, bulletin(OPENED));
    const warning = page.locator('#main').getByText('Gale Warning').first();
    await expect(warning).toHaveCount(0);
    feed.saved = OPENED - 1800;
    feed.zones = bulletin(OPENED + 1500, 'Gale Warning');
    await pass(page, 32);
    await expect(warning).toBeVisible();
    // The newer weather stays. The check failed, so the page says it is a saved copy.
    await expect(page.locator('.snapshot time')).toHaveText(/6:00\s?am PT/);
    // Port San Luis reads the same region. Its answer was made before the warning.
    feed.saved = OPENED;
    feed.zones = bulletin(OPENED + 600);
    const asked = feed.asked;
    await page.getByRole('button', {name: 'Change place, Morro Bay'}).click();
    await page.getByRole('button', {name: 'Port San Luis', exact: true}).click();
    await expect(page).toHaveURL(/place=port-san-luis/);
    await expect.poll(() => feed.asked).toBeGreaterThan(asked);
    await expect(warning).toBeVisible();
  });
});
