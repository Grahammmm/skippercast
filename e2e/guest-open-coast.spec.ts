// AGE-5688: a Shore or Spearfishing plan that stays open names a notice posted later, on the page as the visitor left it.
// On the built edition with invented answers and a simulated page clock. tests/test_guest_open_coast.mjs has the rule for each
// kind of answer; here is what needs a real page: focus, the open list, the scroll position, going offline, and moving on.
import type {Page, Request} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, serveGuest, sideScroll} from './guest-edition.ts';

const OPENED = GUEST_START - 3600, link = (mode: string, spot = 'olde-port-beach') => `#coast:${spot}:${mode}:2026-12-20:13`;
const STYLES = [{mode: 'Shore', card: '[data-shore-check]', notice: 'High Surf Advisory', land: true}, {mode: 'Spearfishing', card: '[data-dive-check]', notice: 'Gale Warning', land: false}];

interface Feed {posted: boolean; age: number; down: boolean; asked: number; waiting: number; minute: number; hold: Promise<void> | null}
/** Open a plan. `feed` is what the forecast server says now: a notice or none, `age` minutes old. It counts what the page asks. */
async function open(page: Page, {mode, notice, land}: typeof STYLES[number]): Promise<Feed> {
  const feed: Feed = {posted: false, age: 0, down: false, asked: 0, waiting: 0, minute: 0, hold: null};
  await page.route('**/*', route => route.abort('blockedbyclient')); // the routes below answer the edition's own files
  await page.clock.install({time: new Date(OPENED * 1000)});
  const scope = await serveGuest(page);
  await page.clock.setSystemTime(new Date(OPENED * 1000)); // serveGuest holds the clock still
  const forecast = (request: Request) => request.url().endsWith(scope + 'data/morro-bay.json');
  page.on('request', request => { if (forecast(request)) feed.waiting++; });
  for (const end of ['requestfinished', 'requestfailed'] as const) page.on(end as 'requestfinished', request => { if (forecast(request)) feed.waiting--; });
  await page.route('**' + scope + 'data/morro-bay.json', async route => {
    feed.asked++;
    if (feed.down) return route.fulfill({status: 503});
    const checked = OPENED + (feed.minute - feed.age) * 60, events = feed.posted ? [{name: notice, from: OPENED, until: OPENED + 4 * 86400, expires: OPENED + 2 * 86400}] : [];
    const point = {seaAt: OPENED, windAt: OPENED, hours: Array.from({length: 96}, (_, i) => [GUEST_START + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
    const json = {id: 'morro-bay', saved: checked, points: {avila: point, central: point, north: point, south: point}, buoys: [], tides: {},
      zones: ['PZZ645', 'PZZ670'].map(zone => ({zone, checked, events: land ? [] : events})), shore: [{zone: 'CAZ340', checked, events: land ? events : []}]};
    await feed.hold;
    return route.fulfill({json}).catch(() => {});
  });
  await page.goto(scope + link(mode));
  await expect(page.locator('[data-forecast]')).toBeVisible();
  // The clock would also run out the time limit of the bottom survey.
  if (mode === 'Spearfishing') await expect(page.getByText('Mapped protected areas excluded.')).toBeVisible();
  return feed;
}
/** Pass minutes on the page's clock. It also runs the page's 12 s request limit, so step 4 s and let each read end first. */
async function pass(page: Page, minutes: number, feed: Feed) {
  for (let i = 0; i < minutes; i++) {
    for (let step = 0; step < 15; step++) {
      await page.clock.runFor(4_000);
      await page.evaluate(() => 0);
      if (!feed.hold) await expect.poll(() => feed.waiting, {intervals: [5, 20, 50]}).toBe(0);
    }
    feed.minute++; // only whole minutes, so that no check is dated ahead of the page's clock
  }
}

test.describe('open coast plan', () => {
  for (const style of STYLES) {
    const {mode, card, notice} = style;
    test(`${mode}: a new notice appears by itself and leaves the visitor's place, and only a newer check clears it`, async ({page}) => {
      const feed = await open(page, style), warning = page.locator(card).getByText(notice).first(), address = page.url();
      await expect(warning).toHaveCount(0);
      const target = page.locator('details.goal'), day = page.locator('.days button[aria-pressed="true"]');
      await target.locator('summary').click();
      if (mode === 'Spearfishing') await page.locator('#dive-local-depth').selectOption('30');
      await day.focus();
      const down = await page.evaluate(() => { scrollTo(0, 160); return scrollY; });
      feed.posted = true;
      await pass(page, 11, feed);
      await expect(warning).toBeVisible();
      expect(feed.asked).toBe(2);
      await expect(day).toBeFocused();
      await expect(target).toHaveAttribute('open', '');
      if (mode === 'Spearfishing') await expect(page.locator('#dive-local-depth')).toHaveValue('30');
      expect(page.url()).toBe(address);
      expect(await page.evaluate(() => scrollY)).toBe(down);
      expect(await sideScroll(page)).toBe(false);
      // An all-clear from before the notice, then no answer at all.
      Object.assign(feed, {posted: false, age: 15});
      await pass(page, 11, feed); await expect(warning).toBeVisible();
      feed.down = true;
      await pass(page, 11, feed); await expect(warning).toBeVisible();
      await expect(page.getByText(/on file\. Recheck for updates\./).first()).toBeVisible();
      await expect(day).toBeFocused();
      Object.assign(feed, {down: false, age: 0});
      await pass(page, 2, feed); await expect(warning).toHaveCount(0);
      feed.posted = true;
      await page.reload(); await expect(warning).toBeVisible();
    });

    test(`${mode}: back online it reads at once, and an answer for a plan that was left stays away`, async ({page, context}) => {
      const feed = await open(page, style), warning = page.getByText(notice);
      // Reconnect just after a minute tick, even on a fast test machine.
      await page.clock.pauseAt(new Date((OPENED + 62) * 1000));
      await context.setOffline(true);
      await pass(page, 2, feed);
      await expect(page.getByText('Saved conditions. Check again when connected.')).toBeVisible();
      expect(feed.asked).toBe(1);
      feed.posted = true;
      await context.setOffline(false);
      // No minute passes here: the phone's own word is enough.
      await expect(page.locator(card).getByText(notice).first()).toBeVisible();
      expect(feed.asked).toBe(2);
      feed.posted = false;
      await pass(page, 11, feed); await expect(warning).toHaveCount(0);
      // The next read is still under way when the visitor opens a place in another region.
      let release = () => {};
      Object.assign(feed, {posted: true, hold: new Promise<void>(done => { release = done; })});
      const {asked} = feed;
      expect(asked).toBe(3);
      // The ten minutes start when the answer arrives. The next minute tick can be up to
      // a minute later. Fire it once without also running out the held request's 12 s limit.
      await page.clock.fastForward(11 * 60_000);
      await expect.poll(() => feed.asked).toBe(asked + 1);
      expect(feed.waiting).toBe(1);
      await page.evaluate(hash => { location.hash = hash; }, link(mode, 'g236700'));
      await expect(page.locator('h1')).toHaveText('Twin Lakes Beach');
      await expect(page.locator('[data-forecast]')).toBeVisible();
      feed.hold = null; release();
      await pass(page, 1, feed);
      await expect(page.locator('h1')).toHaveText('Twin Lakes Beach');
      await expect(warning).toHaveCount(0);
      expect(feed.asked).toBe(asked + 1);
    });
  }
});
