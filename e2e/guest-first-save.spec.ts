// AGE-5688 (J209, J219): on a first visit "Saved on this device. Reopens before departure." stood over the hourly chart while
// nothing was stored that could open the trip, and a visitor who then lost the signal had nothing. These start at the built
// home page, as a new visitor does, and run the guest's real service worker on the loopback site of e2e/guest-home.spec.ts.
import type {BrowserContext, Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestEdition, guestOrigin, NEXT_APP, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers: 'allow'});

const WAIT = 'Trip saved, but not offline yet. Stay online.', CUT = 'Reconnect to finish saving your trip and map.';
const FAILED = 'Couldn’t finish the offline copy. Try again.', READY = 'Trip & map saved offline';
const CLOSE = 'Trip saved, but not offline yet. Close all SkipperCast tabs, then reopen while online.';
const NONE = 'Trip saved. It needs a connection to open. No app update yet, so try again later.';
const SURVEY = 'depth/morro-bay-fine.json';
interface Notice {text: string; covers: number}

/** Keep requests for one file waiting until the returned function is called. */
function hold(site: GuestOrigin, file: string): () => void {
  let go = () => {};
  const gate = new Promise<void>(done => { go = done; });
  site.hold = address => address.endsWith('/' + file) ? gate : undefined;
  return () => { site.hold = null; go(); };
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

/** A new visitor picks Morro Bay on the home page, then the second day at 1 pm, so that nothing restored can be a default. */
async function firstVisit(page: Page, context: BrowserContext, site: GuestOrigin, home = '/') {
  // Keep every text of the status line, however short, and how much of the hourly chart it hides.
  await context.addInitScript(() => addEventListener('DOMContentLoaded', () => {
    const notices: Notice[] = [], line = document.getElementById('status')!;
    Object.assign(window, {notices});
    new MutationObserver(() => {
      const plot = document.querySelector('.plot')?.getBoundingClientRect(), box = line.getBoundingClientRect();
      const shown = line.textContent && getComputedStyle(line).clipPath !== 'inset(100%)';
      const covers = plot && shown ? Math.max(0, Math.min(box.right, plot.right) - Math.max(box.left, plot.left)) * Math.max(0, Math.min(box.bottom, plot.bottom) - Math.max(box.top, plot.top)) : 0;
      if (line.textContent) notices.push({text: line.textContent, covers});
    }).observe(line, {childList: true});
  }));
  await page.goto(home, {waitUntil: 'load'});
  await page.locator('[data-do="choose:morro-bay"]:visible').first().click();
  await expect(page).toHaveURL(url => url.pathname === site.scope && url.searchParams.get('place') === 'morro-bay');
  const visit = tab(page, context, site), {act} = visit, dates = page.locator('[data-do^="day:"]');
  const day = (await dates.nth(1).getAttribute('data-do'))!, next = (await dates.nth(2).getAttribute('data-do'))!;
  await act(day).click();
  await act('window').click();
  await act('slot:13').click();
  await expect(page).toHaveURL(url => url.hash.endsWith(`:${day.slice(4)}:13:reef-fish`));
  return {...visit, day, next};
}
function tab(page: Page, context: BrowserContext, site: GuestOrigin) {
  const act = (action: string) => page.locator(`[data-do="${action}"]:visible`).first();
  return {page, context, site, act, strip: page.locator('.snapshot'), line: page.locator('.snapshot .saving'), ready: page.locator('.snapshot').getByText(/^(Trip & map saved offline|Salida y mapa guardados sin conexión)$/).filter({visible: true}),
    notices: () => page.evaluate(() => (window as unknown as {notices: Notice[]}).notices),
    async save() {
      await act('saveTrip').click();
      await act('pinTrip').click();
      await expect(act('saveTrip')).toHaveAttribute('aria-pressed', 'true');
    },
    async signal(on: boolean) { site.down = !on; await context.setOffline(!on); }};
}
type Visit = Awaited<ReturnType<typeof firstVisit>>;

/** A second trip, Santa Cruz, asked for before the first worker is there and delivered once that worker is active. */
async function lateVisit(page: Page, context: BrowserContext, site: GuestOrigin) {
  const link = site.scope + '?place=santa-cruz&lang=en';
  let arrive = () => {}, deliver = () => {};
  const worker = new Promise<void>(done => { arrive = done; }), answer = new Promise<void>(done => { deliver = done; });
  site.hold = address => address.endsWith('/sw.js') ? worker : address === link ? answer : undefined;
  const first = await firstVisit(page, context, site), other = await context.newPage();
  const opening = other.goto(`${link}#seeDay:trip:Boat:${first.day.slice(4)}:13:reef-fish`);
  await expect.poll(() => site.requests).toContain(link);
  arrive();
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
  await expect(first.strip).toHaveAttribute('data-saved', 'true');
  const quiet = (await first.notices()).length;
  site.hold = null;
  deliver();
  expect((await opening)!.fromServiceWorker(), 'it left before there was a worker').toBe(false);
  await expect(other).toHaveURL(url => url.hash.endsWith(`:${first.day.slice(4)}:13:reef-fish`));
  await other.evaluate(() => { document.body.dataset.kept = ''; });
  return {first: {...first, quiet}, second: {...tab(other, context, site), day: first.day, next: first.next}};
}

/**
 * The same second trip, opened too early for the browser to give it the worker and never taken by it. WebKit gives any page
 * that opens after activation its worker, so this one opens before, and its app arrives after. `missingWorker` must be served.
 */
async function missedVisit(page: Page, context: BrowserContext, site: GuestOrigin) {
  const arrive = hold(site, 'sw.js'), first = await firstVisit(page, context, site), other = await context.newPage();
  let asked = () => {}, deliver = () => {};
  const waiting = new Promise<void>(done => { asked = done; }), app = new Promise<void>(done => { deliver = done; });
  // Only this tab's own read waits. The worker's read of the same file does not pass here.
  await other.route(/\/app\.\w{16}\.js$/, async route => { asked(); await app; await route.continue(); });
  const opened = await other.goto(`${site.scope}?place=santa-cruz&lang=en#seeDay:trip:Boat:${first.day.slice(4)}:13:reef-fish`, {waitUntil: 'commit'});
  expect(opened!.fromServiceWorker(), 'it left before there was a worker').toBe(false);
  await waiting;
  const worker = (tab: Page) => tab.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.state);
  expect(await worker(other), 'its page opened before there was a worker').toBeUndefined();
  arrive();
  await expect.poll(() => worker(other)).toBe('activated');
  await expect(first.strip).toHaveAttribute('data-saved', 'true');
  const quiet = (await first.notices()).length;
  expect(await controlled(other), 'missed').toBe(false);
  deliver();
  await other.waitForLoadState('load');
  await expect(other).toHaveURL(url => url.hash.endsWith(`:${first.day.slice(4)}:13:reef-fish`));
  await other.evaluate(() => { document.body.dataset.kept = ''; });
  return {first: {...first, quiet}, second: {...tab(other, context, site), day: first.day, next: first.next}};
}
const controlled = (page: Page) => page.evaluate(() => !!navigator.serviceWorker.controller);

/** The real worker without its takeover while activating. It takes pages only when the second trip asks, or never. */
function missingWorker(earlier: boolean): (source: string) => string {
  const takeover = '    await worker.clients.claim();\n', request = 'event.data.claim===true';
  return source => {
    expect(source.split(takeover)).toHaveLength(2);
    expect(source.split(request)).toHaveLength(2);
    return source.replace(takeover, '').replace(request, earlier ? 'false' : request + " && event.source.url.includes('place=santa-cruz')");
  };
}

/** Without a signal, only the worker can answer a new tab. */
async function opensOffline({context}: Pick<Visit, 'context'>, address: string, day: string) {
  const page = await context.newPage(), response = await page.goto(address);
  expect(response?.fromServiceWorker()).toBe(true);
  await showsTrip(page, day);
  await page.close();
}

/** The saved departure, its forecast and its map, with no signal. */
async function showsTrip(page: Page, day: string) {
  await expect(page.locator(`[data-do="${day}"]`)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.chips .time')).toHaveText('1 pm');
  await expect(page.getByRole('main')).toContainText('Offline forecast');
  await page.locator('[data-do="view:map"]:visible').click();
  await expect(page.locator('#chart[data-tiles]'), 'the map is drawn').toBeVisible();
  await expect(page.locator('#legend')).toContainText('Reef fish');
  await expect(page.locator('#legend')).not.toContainText('unavailable');
}

test.describe('first saved trip', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  test('a trip saved before the app is stored says so, and finishes when the signal returns', async ({page, context, site}) => {
    const arrive = hold(site, 'sw.js'), visit = await firstVisit(page, context, site), {line, ready} = visit;
    await visit.save();
    await expect(line).toHaveText(WAIT);
    await expect(line, 'where the visitor just pressed Save').toBeInViewport({ratio: 1});
    // Playwright finishes going offline only when the held request ends, so wait for the page to know first.
    const gone = context.setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    site.down = true;
    arrive();
    await gone;
    await expect(line).toHaveText(CUT);
    await expect(ready).toBeHidden();
    const early = await context.newPage();
    expect(await early.goto(page.url()).catch(() => null), 'nothing is stored that could open it').toBeNull();
    await early.close();
    await visit.signal(true);
    await expect(ready).toBeVisible();
    const said = (await visit.notices()).map(n => n.text);
    expect(said.filter(text => text === READY)).toHaveLength(1);
    expect(said.indexOf(CUT)).toBeLessThan(said.indexOf(READY));
    await visit.signal(false);
    await opensOffline(visit, page.url(), visit.day);
    await opensOffline(visit, site.scope, visit.day);
  });

  test('a slow map leaves the hourly chart clear, and only the saved departure is called ready', async ({page, context, site}) => {
    const arrive = hold(site, SURVEY), visit = await firstVisit(page, context, site), {act, line, ready, day, next} = visit;
    await visit.save();
    await page.locator('.plot').evaluate(el => el.scrollIntoView({block: 'end'}));
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
    await expect.poll(async () => (await visit.notices()).map(n => n.text), 'a screen reader hears it').toContain(WAIT);
    await expect(line).toHaveText(WAIT);
    await act('view:map').click();
    await expect(page.locator('#key-panel .saving')).toHaveText(WAIT);
    await act('view:trip').click();
    // Another departure was not saved. Back on the saved one, the line returns.
    await act(next).click();
    await expect(line).toBeEmpty();
    await act(day).click();
    await expect(line).toHaveText(WAIT);
    // Another tab saves a different departure. This tab stops speaking for its own.
    const other = await context.newPage();
    await other.goto(page.url());
    await other.locator(`[data-do="${next}"]`).click();
    await other.locator('[data-do="saveTrip"]:visible').first().click();
    await other.locator('[data-do="pinTrip"]').click();
    await expect(other.locator('.snapshot .saving')).toHaveText(WAIT);
    await expect(line).toBeEmpty();
    arrive();
    await expect(other.locator('.snapshot .saving')).toHaveText(READY);
    await expect(visit.strip).toHaveAttribute('data-saved', 'true');
    const notices = await visit.notices();
    expect(notices.map(n => n.text)).not.toContain(READY);
    expect(notices.filter(n => n.covers > 0), 'over the chart').toEqual([]);
    await visit.signal(false);
    await opensOffline(visit, site.scope, next);
    await expect(ready, 'another departure is the saved one').toBeHidden();
  });

  for (const file of [SURVEY, 'art/skipper.svg']) {
    test(`a lost ${file} stops the promise until a retry brings it`, async ({page, context, site}) => {
      site.lose = address => address.endsWith('/' + file);
      const visit = await firstVisit(page, context, site), {line, ready} = visit;
      await visit.save();
      await expect(line).toHaveText(FAILED);
      await expect(ready).toBeHidden();
      site.lose = null;
      await page.getByRole('button', {name: 'Retry saving the trip and map offline'}).click();
      await expect(ready).toBeVisible();
      expect((await visit.notices()).filter(n => n.covers > 0), 'over the chart').toEqual([]);
      await visit.signal(false);
      await opensOffline(visit, page.url(), visit.day);
    });
  }

  // The worker of the last release stays until its tabs close, and it answers for the map alone.
  test('a worker that lost the app’s own page is not believed', async ({page, context, site}) => {
    const visit = await firstVisit(page, context, site), {act, line, ready, next} = visit;
    await visit.save();
    await expect(ready).toBeVisible();
    expect(await page.evaluate(async scope => {
      const name = (await caches.keys()).find(key => !key.includes('-regions-'))!;
      return (await caches.open(name)).delete(scope);
    }, site.scope)).toBe(true);
    await act(next).click();
    await visit.save();
    await expect(line).toHaveText(FAILED);
    await expect(ready).toBeHidden();
  });

  // During a release a new page can still receive the earlier worker, which stores that page beside its own app files.
  test('a copy crossed by a release says how to finish, and is confirmed only by the next worker', async ({page, context, site}) => {
    site.worker = await earlierWorker();
    const visit = await firstVisit(page, context, site), {line, ready} = visit, address = page.url();
    const retry = page.getByRole('button', {name: 'Retry saving the trip and map offline'});
    const asked = () => site.requests.filter(url => url.endsWith('/sw.js')).length;
    await visit.save();
    await expect(line).toHaveText(FAILED);
    // The site has no other worker yet. One press asks once.
    let before = asked();
    await retry.click();
    await expect(line).toHaveText(NONE);
    expect(asked()).toBe(before + 1);
    site.worker = null;
    before = asked();
    await retry.click();
    await expect(line).toHaveText(CLOSE);
    await expect.poll(async () => (await visit.notices()).at(-1)?.text, 'a screen reader hears it').toBe(CLOSE);
    expect(asked()).toBe(before + 1);
    // The next worker waits, and its complete store proves nothing for this tab.
    const workers = () => page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      return [!!reg?.waiting, reg?.active === navigator.serviceWorker.controller];
    });
    expect(await workers()).toEqual([true, true]);
    await expect(ready).toBeHidden();
    const other = await context.newPage();
    await other.goto(address);
    await expect(other.locator('.snapshot .saving'), 'without a retry').toHaveText(CLOSE);
    await page.reload();
    await expect(line).toHaveText(CLOSE);
    expect(await workers(), 'one open tab keeps the earlier worker').toEqual([true, true]);
    await other.close();
    await page.close();
    const again = await context.newPage();
    await again.goto(address);
    await expect(again.locator('.snapshot .saving')).toHaveText(READY);
    await visit.signal(false);
    await opensOffline(visit, address, visit.day);
    await opensOffline(visit, site.scope, visit.day);
  });

  // J239: the worker's file came from one release, and the launch page it then stored from the next. That page named an app
  // file that was not stored. Now the worker brings its own page, so the first save is whole.
  test('a trip saved while the next release goes out opens offline', async ({page, context, site}) => {
    const {staticFiles} = await guestEdition(), [other, now] = staticFiles.filter(file => /^app\.\w{16}\.js$/.test(file)).slice(-2) as [string, string];
    const arrive = hold(site, 'sw.js'), visit = await firstVisit(page, context, site), address = page.url();
    // Every file is still served, as after a real release. Only the launch page names a different app.
    site.launch = html => { expect(html).toContain(now); return html.replaceAll(now, other); };
    arrive();
    await visit.save();
    await expect(visit.line).toHaveText(READY);
    expect((await visit.notices()).map(n => n.text)).not.toContain(FAILED);
    expect(site.requests.filter(url => url === site.scope), 'the worker has its own').toEqual([]);
    await visit.signal(false);
    await opensOffline(visit, address, visit.day);
    await opensOffline(visit, site.scope, visit.day);
  });

  // J220: a worker takes control only of pages that have opened, once, while it activates. A page still on its way then had
  // no worker, so its trip was never stored and Retry save could not mend that. An earlier worker cannot take it later either.
  // WebKit gives a page that opens after activation its worker anyway, so the missed page is also made on purpose.
  for (const [missed, earlier] of [[false, false], [false, true], [true, false], [true, true]] as const) {
    test(`a second trip ${missed ? 'the first worker missed' : 'on its way when the first worker took over'} is saved too${earlier ? ', by an earlier worker' : ''}`, async ({page, context, site, browserName}) => {
      if (missed) site.worker = missingWorker(earlier);
      else if (earlier) site.worker = source => {
        expect(source).toContain('event.data.claim===true');
        return source.replace('event.data.claim===true', 'false');
      };
      const {first, second} = await (missed ? missedVisit : lateVisit)(page, context, site), address = second.page.url();
      await second.save();
      await expect(second.ready).toBeVisible();
      const said = (await second.notices()).map(n => n.text);
      expect(said).not.toContain(FAILED);
      // A current worker takes the page when it asks. An earlier one leaves it as the browser opened it.
      expect(await controlled(second.page)).toBe(!earlier || !missed && browserName === 'webkit');
      // Another day of the same trip was not saved. Back on the saved one, it still is.
      await second.act(second.next).click();
      await expect(second.line).toBeEmpty();
      await second.act(second.day).click();
      await expect(second.ready).toBeVisible();
      await expect(second.page.locator('body[data-kept]'), 'no reload').toBeAttached();
      expect((await first.notices()).length, 'the first tab says nothing').toBe(first.quiet);
      await first.signal(false);
      await opensOffline(second, address, second.day);
      await opensOffline(second, site.scope, second.day);
    });
  }

  test('a late second trip says when its map is lost, and a retry brings it', async ({page, context, site}) => {
    const survey = 'depth/santa-cruz-monterey-bay.json';
    site.lose = address => address.endsWith('/' + survey);
    const {second} = await lateVisit(page, context, site), address = second.page.url();
    const retry = second.page.getByRole('button', {name: 'Retry saving the trip and map offline'});
    await second.save();
    await expect(second.line).toHaveText(FAILED);
    await expect(second.ready).toBeHidden();
    site.lose = null;
    await retry.click();
    await expect(second.ready).toBeVisible();
    await second.signal(false);
    await opensOffline(second, address, second.day);
  });

  test('a late second trip under the worker of an earlier release says how to finish', async ({page, context, site}) => {
    site.worker = await earlierWorker();
    const {first, second} = await lateVisit(page, context, site), address = second.page.url();
    await second.save();
    await expect(second.line).toHaveText(FAILED);
    site.worker = null;
    await second.act('retrySave').click();
    await expect(second.line).toHaveText(CLOSE);
    await expect(second.ready).toBeHidden();
    await first.page.close();
    await second.page.close();
    const again = await context.newPage();
    await again.goto(address);
    await expect(again.locator('.snapshot .saving')).toHaveText(READY);
    await first.signal(false);
    await opensOffline(second, address, second.day);
  });

  // AGE-5688 (J298): a file of the next release was lost, then the signal. The tab said "Still trying…" for good, over a
  // whole saved copy that a reload would have opened.
  test('a tab stuck on the next release opens the saved trip and map when the signal goes', async ({page, context, site}) => {
    const visit = await firstVisit(page, context, site), address = page.url();
    await visit.save();
    await expect(visit.ready).toBeVisible();
    site.next = true;
    site.lose = asked => asked.endsWith(NEXT_APP);
    const tab = await context.newPage(), line = tab.locator('.splash p'), open = tab.getByRole('button', {name: 'Open saved copy', exact: true});
    let loads = 0;
    tab.on('domcontentloaded', () => { loads++; });
    await tab.goto(address);
    await expect(line).toHaveText('Slow connection. Still trying…');
    await expect(open, 'a reload would bring the same broken page').toHaveCount(0);
    await visit.signal(false);
    await expect(open).toBeInViewport({ratio: 1});
    await expect(line).toHaveText('Reconnect to open your coast.');
    // The signal comes back without the file, then goes again.
    await visit.signal(true);
    await expect(line).toHaveText('Slow connection. Still trying…');
    await expect(open).toHaveCount(0);
    await visit.signal(false);
    await expect(open).toBeVisible();
    expect(loads, 'nothing reloads by itself').toBe(1);
    await open.click();
    await expect(tab.locator('.chips .time')).toHaveText('1 pm');
    expect([tab.url(), loads]).toEqual([address, 2]);
    await showsTrip(tab, visit.day);
  });

  // The device can hold other stores than the one behind the worker in control, and that one can lose a file. Only what a
  // reload would open is offered.
  for (const [what, offered] of [['beside an older store of another scope', true], ['that only other stores hold', false], ['without a file that only the app names', false]] as const) {
    test(`a tab stuck on the next release ${offered ? 'is' : 'is not'} offered a saved copy ${what}`, async ({page, context, site}) => {
      const visit = await firstVisit(page, context, site), address = page.url();
      await visit.save();
      await expect(visit.ready).toBeVisible();
      site.next = true;
      site.lose = asked => asked.endsWith(NEXT_APP);
      const tab = await context.newPage(), line = tab.locator('.splash p'), open = tab.getByRole('button', {name: 'Open saved copy', exact: true});
      let loads = 0;
      tab.on('domcontentloaded', () => { loads++; });
      await tab.goto(address);
      await expect(line).toHaveText('Slow connection. Still trying…');
      const changed = await tab.evaluate(async ({what, scope}) => {
        const name = (await caches.keys()).find(key => !key.includes('-regions-'))!, own = await caches.open(name), held = await own.keys();
        if (what.startsWith('without')) return (await Promise.all(held.filter(r => /\/day\.\w+\.js$/.test(r.url)).map(r => own.delete(r)))).length;
        const waiting = name.replace(/\w{16}$/, 'f'.repeat(16)), other = name.replace(scope, '/rebuild-a/' + '0'.repeat(20) + '/');
        const move = async (from: string, to: string) => {
          const source = await caches.open(from), store = await caches.open(to);
          for (const r of held) await store.put(r, (await source.match(r))!);
          await caches.delete(from);
        };
        await move(name, waiting);
        await caches.open(other);
        if (what.startsWith('beside')) await move(waiting, name); // Now the newest.
        return (await caches.keys()).length;
      }, {what, scope: site.scope});
      expect(changed, 'the forecast store and two more, or one file').toBe(what.startsWith('without') ? 1 : 3);
      await visit.signal(false);
      await expect(line).toHaveText('Reconnect to open your coast.');
      if (offered) {
        await open.click();
        await expect(tab.locator('.chips .time')).toHaveText('1 pm');
        expect([tab.url(), loads]).toEqual([address, 2]);
        return showsTrip(tab, visit.day);
      }
      await tab.waitForTimeout(3000);
      await expect(open).toHaveCount(0);
      expect(loads, 'nothing reloads by itself').toBe(1);
      site.lose = null;
      await visit.signal(true);
      await expect(tab.locator(`script[src$="${NEXT_APP}"]`)).toHaveCount(1);
      await expect(tab.locator('.chips .time')).toHaveText('1 pm');
      expect(tab.url()).toBe(address);
    });
  }

  test('a tab stuck on the next release goes on by itself when the signal brings the file', async ({page, context, site}) => {
    const visit = await firstVisit(page, context, site), address = page.url();
    await visit.save();
    await expect(visit.ready).toBeVisible();
    site.next = true;
    site.lose = asked => asked.endsWith(NEXT_APP);
    const tab = await context.newPage();
    await tab.goto(address);
    await expect(tab.locator('.splash p')).toHaveText('Slow connection. Still trying…');
    await visit.signal(false);
    await expect(tab.getByRole('button', {name: 'Open saved copy', exact: true})).toBeVisible();
    site.lose = null;
    await visit.signal(true);
    await expect(tab.locator(`[data-do="${visit.day}"]`)).toHaveAttribute('aria-pressed', 'true');
    await expect(tab.locator('.chips .time')).toHaveText('1 pm');
    await expect(tab.locator(`script[src$="${NEXT_APP}"]`), 'the next release').toHaveCount(1);
    expect(tab.url()).toBe(address);
  });

  test('a first visit that loses the app and the signal is offered no copy, keeps its page and recovers', async ({page, context, site}) => {
    const {staticFiles} = await guestEdition(), app = staticFiles.findLast(file => /^app\.\w{16}\.js$/.test(file))!;
    site.lose = asked => asked.endsWith(app);
    const address = site.origin + site.scope + '?place=morro-bay&view=trip', line = page.locator('.splash p');
    await page.goto(address);
    await expect(line).toHaveText('Slow connection. Still trying…');
    site.down = true;
    await context.setOffline(true);
    await expect(line).toHaveText('Reconnect to open your coast.');
    // Past the ten seconds after which a page that is still loading says it is slow.
    await page.waitForTimeout(11_000);
    await expect(line).toHaveText('Reconnect to open your coast.');
    await expect(page.locator('.splash button')).toHaveCount(0);
    expect(page.url()).toBe(address);
    site.lose = null;
    site.down = false;
    await context.setOffline(false);
    await expect(page.getByRole('main')).toContainText('Fishing outlook');
  });

  test('a browser that cannot store the app never promises it', async ({page, context, site}) => {
    await context.addInitScript(() => { delete (Navigator.prototype as {serviceWorker?: unknown}).serviceWorker; });
    const visit = await firstVisit(page, context, site);
    await visit.save();
    await expect(visit.line).toHaveText('Trip saved. It needs a connection to open.');
    await expect(visit.ready).toBeHidden();
  });

  test('a Spanish page keeps its Spanish and marks the new words as English', async ({page, context, site}) => {
    const arrive = hold(site, SURVEY), visit = await firstVisit(page, context, site, '/?lang=es');
    await visit.save();
    await expect(visit.line.locator('[lang=en]')).toHaveText(WAIT);
    arrive();
    await expect(visit.ready).toHaveText('Salida y mapa guardados sin conexión');
    await expect(visit.line.locator('[lang=en]')).toHaveCount(0);
    // The failure has Spanish words, so a screen reader must not read them as English.
    expect(await page.evaluate(async scope => {
      const name = (await caches.keys()).find(key => !key.includes('-regions-'))!;
      return (await caches.open(name)).delete(scope);
    }, site.scope)).toBe(true);
    site.lose = address => address.endsWith('/sw.js');
    await visit.act(visit.next).click();
    await visit.act('saveTrip').click();
    await visit.act('pinTrip').click();
    await expect(visit.line).toHaveText(/^No se pudo guardar toda la copia/);
    await visit.act('retrySave').click();
    await expect(page.locator('#status .sr')).toHaveText(/^No se pudo guardar toda la copia/);
    await expect(page.locator('#status [lang=en]')).toHaveCount(0);
    site.lose = null;
    await visit.act('retrySave').click();
    await expect(visit.line.locator('[lang=en]')).toHaveText(NONE);
  });
});
