// AGE-5688 (J310, J313): after Save, nothing said how to open the trip again without a connection. The page's own address
// works. The home address and a copied link do not, because no worker covers them. These save a trip, open that address in a
// new tab with the signal gone, and check that no other page gets the advice. Real service worker, loopback site, synthetic
// forecast. The copy action is caught in the page.
import type {BrowserContext, Page, TestInfo} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, sideScroll, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers: 'allow'});

const CUE = 'Bookmark this page to reopen offline.';
const MORE = 'To reopen the trip offline, bookmark the Trip page in this browser. The home page and shared links need a connection.';
const SAVED = 'Trip & map saved offline', GOT = 'Forecast & map downloaded';
const KEPT = 'This trip and map are saved for offline use. Recheck conditions online for Comfort.';
const date = (ahead: number) => new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(Date.now() + ahead * 86400e3);
const day = date(1), next = date(2);
const trip = (lang = 'en') => `?place=dana-point&lang=${lang}#seeDay:trip:Charter:${day}:10:reef-fish`;

const act = (page: Page, action: string) => page.locator(`[data-do="${action}"]:visible`).first();
const strip = (page: Page) => page.locator('.snapshot');
const dialog = (page: Page) => page.getByRole('dialog');
const cue = (page: Page) => page.getByText(CUE, {exact: true}).filter({visible: true});
const shot = (page: Page, info: TestInfo, name: string) => page.screenshot({path: info.outputPath(name + '.png'), animations: 'disabled'});
const close = async (page: Page) => { await page.keyboard.press('Escape'); await expect(dialog(page)).toBeHidden(); };
async function save(page: Page) { await act(page, 'saveTrip').click(); await act(page, 'pinTrip').click(); }
async function forget(page: Page) { await act(page, 'saveTrip').click(); await act(page, 'forgetPin').click(); }
async function signal(site: GuestOrigin, context: BrowserContext, on: boolean) { site.down = !on; await context.setOffline(!on); }

/** No part of the page tells the visitor to bookmark it, and neither does About. */
async function silent(page: Page, info?: TestInfo, name = '') {
  await expect(cue(page)).toHaveCount(0);
  await act(page, 'sources').click();
  await expect(dialog(page)).toContainText('All times are Pacific.');
  await expect(dialog(page)).not.toContainText(/bookmark/i, {useInnerText: true});
  if (info) await shot(page, info, name);
  await close(page);
}
async function choices(page: Page) {
  await expect(page).toHaveTitle(/^Dana Point/);
  await expect(page.locator(`[data-do="day:${day}"]`)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.chips .time')).toHaveText('10 am');
  await expect(page.locator('.chips')).toContainText(/Charter[\s\S]*Reef fish/);
}

test.describe('how to reopen a saved trip', () => {
  test.beforeEach(async ({context}, info) => {
    test.skip(!['phone', 'laptop'].includes(info.project.name.replace('webkit-', '')), 'Phone and desktop widths only');
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'share', {value: undefined});
      Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (text: string) => { Object.assign(window, {copied: text}); }}});
    });
  });

  test('the saved page says to bookmark it, and that bookmark opens the same trip offline', async ({page, context, site, browser}, info) => {
    await page.goto(site.scope + trip());
    await expect(strip(page)).toContainText(GOT, {useInnerText: true});
    await silent(page);
    await save(page);
    await expect(strip(page)).toContainText(SAVED, {useInnerText: true});
    await shot(page, info, 'saved');
    await expect(cue(page)).toHaveCount(1);
    await expect(cue(page)).toBeInViewport({ratio: 1});
    // Under the status it belongs to, inside its row, clear of the forecast above and the card below.
    const box = async (selector: string) => (await page.locator(selector).filter({visible: true}).first().boundingBox())!;
    const [row, status, line, card] = [await box('.snapshot'), await box('.saving'), (await cue(page).boundingBox())!, await box('.decision')];
    expect(line.y).toBeGreaterThanOrEqual(status.y + status.height - 1);
    expect(line.y + line.height).toBeLessThanOrEqual(row.y + row.height + 1);
    expect(card.y + card.height).toBeLessThanOrEqual(row.y + 1);
    expect(await sideScroll(page)).toBe(false);
    const bookmark = page.url();

    await act(page, 'sources').click();
    await expect(dialog(page)).toContainText(KEPT + ' ' + MORE, {useInnerText: true});
    await shot(page, info, 'about');
    expect(await sideScroll(page)).toBe(false);
    await close(page);

    // Port and Map have addresses of their own. "This page" is said on Trip alone.
    for (const view of ['port', 'map']) {
      await act(page, 'view:' + view).click();
      await expect(page).toHaveURL(url => url.searchParams.get('view') === view);
      await expect(cue(page)).toHaveCount(0);
    }
    await act(page, 'view:trip').click();
    await expect(cue(page)).toHaveCount(1);
    expect(page.url()).toBe(bookmark);

    // The public link stays as it was.
    await act(page, 'saveTrip').click();
    await act(page, 'copyPlan').click();
    await expect(page.locator('#share-status')).toHaveText('Link copied');
    const link = await page.evaluate(() => (window as unknown as {copied: string}).copied);
    expect(link).toBe(`${site.origin}/?place=dana-point&lang=en&card=Charter.${day}.10.reef-fish#seeDay:trip:Charter:${day}:10:reef-fish`);
    await close(page);

    await signal(site, context, false);
    for (const address of [bookmark, site.origin + site.scope]) {
      const tab = await context.newPage();
      expect((await tab.goto(address))?.fromServiceWorker()).toBe(true);
      await choices(tab);
      await expect(tab.getByRole('main')).toContainText('Offline forecast');
      await expect(strip(tab)).toContainText(SAVED, {useInnerText: true});
      if (address === bookmark) await shot(tab, info, 'offline');
      await tab.close();
    }
    for (const address of [link, site.origin + '/']) {
      const tab = await context.newPage();
      expect(await tab.goto(address).catch(() => null), 'as the directions say').toBeNull();
      await tab.close();
    }
    await signal(site, context, true);

    // Someone else, connected, gets the trip and no word about a copy they do not have. Once they save it, their page works too.
    const theirs = await browser.newContext({baseURL: site.origin, serviceWorkers: 'allow', viewport: page.viewportSize()});
    const friend = await theirs.newPage();
    await friend.goto(link);
    await choices(friend);
    await expect(strip(friend)).toContainText(GOT, {useInnerText: true});
    await silent(friend);
    await save(friend);
    await expect(cue(friend)).toHaveCount(1);
    const own = friend.url();
    await signal(site, theirs, false);
    const again = await theirs.newPage();
    expect((await again.goto(own))?.fromServiceWorker()).toBe(true);
    await choices(again);
    await theirs.close();
  });

  test('another day, a removed trip and another tab’s trip get no directions', async ({page, context, site}, info) => {
    await page.goto(site.scope + trip());
    await expect(strip(page)).toContainText(GOT, {useInnerText: true});
    await save(page);
    await expect(cue(page)).toHaveCount(1);
    await act(page, 'day:' + next).click();
    await expect(strip(page)).toContainText(GOT, {useInnerText: true});
    await silent(page, info, 'about-unsaved');
    await act(page, 'day:' + day).click();
    await expect(cue(page)).toHaveCount(1);

    // Another tab saves the next day instead. Neither tab has to be reloaded.
    const other = await context.newPage();
    await other.goto(site.scope + trip());
    await expect(cue(other)).toHaveCount(1);
    await act(other, 'day:' + next).click();
    await save(other);
    await expect(cue(other)).toHaveCount(1);
    await expect(strip(page)).toContainText(GOT, {useInnerText: true});
    await silent(page);
    await forget(other);
    await silent(other);

    await save(page);
    await expect(cue(page)).toHaveCount(1);
    await act(page, 'sources').click();
    await expect(dialog(page)).toContainText(MORE, {useInnerText: true});
    await forget(other);
    await expect(dialog(page), 'an open About follows it').not.toContainText(/bookmark/i, {useInnerText: true});
    await close(page);
    await expect(strip(page)).toContainText(GOT, {useInnerText: true});
    await shot(page, info, 'removed');
    await silent(page);
  });

  test('an unfinished copy gets no directions until a retry completes it', async ({page, site}, info) => {
    site.lose = address => address.includes('/depth/san-pedro-orange-county');
    await page.goto(site.scope + trip());
    await save(page);
    await expect(strip(page)).toContainText('Couldn’t finish the offline copy. Try again.', {useInnerText: true});
    await shot(page, info, 'failed');
    await silent(page);
    site.lose = null;
    await act(page, 'retrySave').click();
    await expect(strip(page)).toContainText(SAVED, {useInnerText: true});
    await expect(cue(page)).toHaveCount(1);
  });

  test('a Spanish page keeps its own words and marks the directions as English', async ({page, site}, info) => {
    await page.goto(site.scope + trip('es'));
    await expect(strip(page)).toContainText(GOT, {useInnerText: true});
    await save(page);
    await expect(strip(page)).toContainText('Salida y mapa guardados sin conexión', {useInnerText: true});
    await expect(cue(page)).toHaveAttribute('lang', 'en');
    await act(page, 'sources').click();
    await expect(dialog(page)).toContainText('La salida y el mapa están guardados para usarlos sin conexión.', {useInnerText: true});
    await expect(dialog(page).getByText(MORE, {exact: true})).toHaveAttribute('lang', 'en');
    await shot(page, info, 'spanish');
  });

  test('the installed app, which has no bookmarks, does not ask for one', async ({page, site}) => {
    await page.goto(site.scope + trip());
    await expect(strip(page)).toContainText(GOT, {useInnerText: true});
    await save(page);
    await expect(cue(page)).toHaveCount(1);
    // No browser here can pretend to be installed. Let the rule for the installed app apply to this tab instead.
    expect(await page.evaluate(() => {
      const rules = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules])
        .filter((rule): rule is CSSMediaRule => rule instanceof CSSMediaRule && /display-mode:\s*standalone/.test(rule.media.mediaText));
      for (const rule of rules) rule.media.mediaText = '(display-mode: browser)';
      return rules.length;
    })).toBe(1);
    await expect(strip(page)).toContainText(SAVED, {useInnerText: true});
    await silent(page);
  });
});
