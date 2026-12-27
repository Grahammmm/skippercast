// AGE-5688 (J299): the guest keeps the forecast and map of a region it opens, and said "Trip & map saved offline" for that.
// Opened again without a signal it showed the port picker, because no departure had been saved. These read what is on the
// screen, with the guest's real service worker on the loopback site of e2e/guest-home.spec.ts.
import type {BrowserContext, Page, TestInfo} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers: 'allow'});

const GOT = 'Forecast & map downloaded', UNSAVED = GOT + '. Trip not saved.', SAVED = 'Trip & map saved offline';
const PENDING = 'The trip and map are not yet saved together on this device.';
const KEPT = 'This trip and map are saved for offline use. Recheck conditions online for Comfort.';
/** Any wording that calls this departure a saved trip, in either language. */
const CLAIM = /trip (&|and) map (are |is )?saved|trip saved|saved for offline|salida y (el )?mapa (están )?guardados/i;
const date = (ahead: number) => new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(Date.now() + ahead * 86400e3);
const day = date(2), next = date(3);
const trip = (lang = 'en') => `?place=san-diego&lang=${lang}#seeDay:trip:Charter:${day}:13:reef-fish`;

const act = (page: Page, action: string) => page.locator(`[data-do="${action}"]:visible`).first();
const strip = (page: Page) => page.locator('.trip-head .snapshot');
const dialog = (page: Page) => page.getByRole('dialog');
const shot = (page: Page, info: TestInfo, name: string) => page.screenshot({path: info.outputPath(name + '.png'), animations: 'disabled'});

/** The line under the forecast, as rendered: exactly one of the two, and no other claim on the page. */
async function line(page: Page, text: typeof GOT | typeof SAVED) {
  await expect(strip(page)).toContainText(text, {useInnerText: true});
  await expect(strip(page).getByText(text, {exact: true}).filter({visible: true})).toHaveCount(1);
  if (text === GOT) await expect(page.locator('body')).not.toContainText(CLAIM, {useInnerText: true});
  else await expect(strip(page)).not.toContainText(GOT, {useInnerText: true});
}
async function about(page: Page, text: string) {
  await act(page, 'sources').click();
  await expect(dialog(page)).toContainText(text, {useInnerText: true});
  if (text === UNSAVED) await expect(dialog(page)).not.toContainText(CLAIM, {useInnerText: true});
  else await expect(dialog(page)).not.toContainText(GOT, {useInnerText: true});
}
const close = async (page: Page) => { await page.keyboard.press('Escape'); await expect(dialog(page)).toBeHidden(); };
async function choices(page: Page) {
  await expect(page).toHaveTitle(/^San Diego/);
  await expect(page.locator(`[data-do="day:${day}"]`)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.chips .time')).toHaveText('1 pm');
  await expect(page.locator('.chips')).toContainText(/Charter[\s\S]*Reef fish/);
}
async function open(context: BrowserContext, address: string, offline = false) {
  const page = await context.newPage(), response = await page.goto(address);
  if (offline) expect(response?.fromServiceWorker()).toBe(true);
  return page;
}
async function signal(site: GuestOrigin, context: BrowserContext, on: boolean) { site.down = !on; await context.setOffline(!on); }

test.describe('downloaded files and a saved departure', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop', 'webkit'].includes(info.project.name), 'Phone and desktop widths only'); });

  test('a first visit says what was downloaded, and only a departure the visitor saves is called saved', async ({page, context, site}, info) => {
    const address = site.scope + trip();
    await page.goto(address);
    await expect(strip(page)).toHaveAttribute('data-saved', 'true');
    await line(page, GOT);
    await shot(page, info, 'first');
    await about(page, UNSAVED);
    await shot(page, info, 'about');
    await close(page);
    await act(page, 'saveTrip').click();
    await expect(act(page, 'pinTrip')).toHaveText('Save on this device');
    await close(page);

    // Without a signal the app itself has no trip to open. Its address does.
    await signal(site, context, false);
    const picker = await open(context, site.scope, true);
    await expect(picker.locator('[data-do^="choose:"]:visible').first()).toBeVisible();
    await expect(picker.locator('body')).not.toContainText(CLAIM, {useInnerText: true});
    await picker.close();
    const exact = await open(context, address, true);
    await choices(exact);
    await expect(exact.getByRole('main')).toContainText('Offline', {useInnerText: true});
    await line(exact, GOT);
    await shot(exact, info, 'offline');
    await about(exact, UNSAVED);
    await exact.close();
    await signal(site, context, true);

    await act(page, 'saveTrip').click();
    await act(page, 'pinTrip').click();
    await line(page, SAVED);
    await shot(page, info, 'saved');
    await about(page, KEPT);
    await close(page);
    // The next day has the same files and was not saved.
    await act(page, 'day:' + next).click();
    await line(page, GOT);
    await about(page, UNSAVED);
    await close(page);
    await act(page, 'day:' + day).click();
    await line(page, SAVED);

    await signal(site, context, false);
    const home = await open(context, site.scope, true);
    await choices(home);
    await line(home, SAVED);
    await about(home, KEPT);
    await home.close();
    await signal(site, context, true);
    // The address people shared before the guest app had its own.
    const older = await open(context, '/' + trip());
    await choices(older);
    await line(older, SAVED);
  });

  test('a departure removed in another tab is no longer called saved here, also in an open About', async ({page, context, site}) => {
    await page.goto(site.scope + trip());
    await line(page, GOT);
    await act(page, 'saveTrip').click();
    await act(page, 'pinTrip').click();
    await line(page, SAVED);
    await about(page, KEPT);
    const other = await open(context, site.scope + trip());
    await line(other, SAVED);
    await act(other, 'saveTrip').click();
    await act(other, 'forgetPin').click();
    await line(other, GOT);
    await expect(dialog(page)).toContainText(UNSAVED, {useInnerText: true});
    await close(page);
    await line(page, GOT);
    // Saved again over there, it is saved here too.
    await act(other, 'saveTrip').click();
    await act(other, 'pinTrip').click();
    await line(other, SAVED);
    await line(page, SAVED);
    await act(other, 'saveTrip').click();
    await act(other, 'forgetPin').click();
    await line(page, GOT);
    await signal(site, context, false);
    const home = await open(context, site.scope, true);
    await expect(home.locator('[data-do^="choose:"]:visible').first()).toBeVisible();
  });

  test('a retry without a saved departure brings the files and claims no trip', async ({page, site}) => {
    site.lose = address => address.includes('/depth/san-diego');
    await page.addInitScript(() => addEventListener('DOMContentLoaded', () => {
      const said: string[] = [], status = document.getElementById('status')!;
      Object.assign(window, {said});
      new MutationObserver(() => { if (status.innerText) said.push(status.innerText); }).observe(status, {childList: true});
    }));
    await page.goto(site.scope + trip());
    const retry = page.getByRole('button', {name: 'Retry saving the trip and map offline'});
    await expect(retry).toBeVisible();
    await expect(strip(page)).not.toContainText(GOT, {useInnerText: true});
    await about(page, PENDING);
    await close(page);
    site.lose = null;
    await retry.click();
    await line(page, GOT);
    const said = () => page.evaluate(() => (window as unknown as {said: string[]}).said);
    await expect.poll(said).toContain('Forecast checked.');
    expect((await said()).join(' ')).not.toMatch(CLAIM);
  });

  test('a Spanish page marks the new words as English and keeps its own for a saved trip', async ({page, site}) => {
    await page.goto(site.scope + trip('es'));
    await line(page, GOT);
    await expect(strip(page).locator('[lang=en]').filter({visible: true})).toHaveText(GOT);
    await act(page, 'sources').click();
    await expect(dialog(page).locator('[lang=en]').filter({hasText: GOT})).toHaveText(UNSAVED);
    await close(page);
    await act(page, 'saveTrip').click();
    await act(page, 'pinTrip').click();
    await expect(strip(page)).toContainText('Salida y mapa guardados sin conexión', {useInnerText: true});
    await expect(strip(page)).not.toContainText(GOT, {useInnerText: true});
    await act(page, 'sources').click();
    await expect(dialog(page)).toContainText('La salida y el mapa están guardados para usarlos sin conexión.', {useInnerText: true});
  });
});
