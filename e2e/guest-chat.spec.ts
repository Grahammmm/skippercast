// AGE-6168: the guest page asks once whether Chat is on, and loads none of its files before a yes. The front door here has
// no Chat. Each case answers for Chat's Worker with invented replies.
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestEdition, guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
const STATUS = '/rebuild-a/chat/status', TRIP = '?place=morro-bay&view=trip', trip = (page: Page) => page.locator('.screen-trip');
const asked = (site: GuestOrigin) => site.requests.filter(address => address === STATUS).length;
const files = (site: GuestOrigin) => site.requests.filter(address => address.startsWith(site.scope + 'chat/'));
const tab = (page: Page) => page.locator('#buddy-tab'), room = (page: Page) => page.locator('.buddy-room');
/** Answer as Chat's Worker does while its switch is on. Returns the answers it gave. */
async function turnOn(page: Page): Promise<string[]> {
  const start = (await guestEdition()).staticFiles.find(name => name.startsWith('chat/start.'))!, given: string[] = [];
  await page.route('**/rebuild-a/chat/*', route => {
    given.push(new URL(route.request().url()).pathname.split('/').pop()!);
    return route.fulfill({status: 204, headers: {'X-Chat-Start': start, 'Cache-Control': 'no-store'}});
  });
  return given;
}
/** Come back to the open page this many minutes from now. */
async function back(page: Page, minutes: number): Promise<void> {
  await page.clock.setFixedTime(Date.now() + minutes * 60_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
}
async function question(page: Page, text: string): Promise<string> {
  await room(page).getByRole('textbox').fill(text);
  await room(page).getByRole('button', {name: 'Ask', exact: true}).click();
  await expect(room(page)).not.toHaveAttribute('aria-busy', 'true');
  await expect(room(page).locator('.bubble').nth(-2)).toHaveText(text);
  return room(page).locator('.bubble').last().innerText();
}

test.describe('guest app and the switch of Chat', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  test('off: one question per visit, no Chat, and Chat appears on a return after it is turned on', async ({page, site, context}) => {
    let questions = 0; // The site's own answer while Chat is off (tests/test_guest_chat.mjs).
    await page.route('**' + STATUS, route => { questions++; return route.fulfill({status: 200, body: ''}); });
    await page.goto(site.scope + TRIP);
    await expect(trip(page)).toBeVisible();
    await expect.poll(() => questions).toBe(1);
    await back(page, 1);
    await back(page, 14);
    expect(questions).toBe(1);
    await back(page, 16);
    await expect.poll(() => questions).toBe(2);
    expect(files(site)).toEqual([]);
    await expect(tab(page)).toHaveCount(0);
    expect(await context.cookies()).toEqual([]);
    await turnOn(page);
    await back(page, 32);
    await expect(tab(page)).toBeVisible();
    expect(files(site).length).toBeGreaterThan(5);
  });

  test('no answer: the trip works, and the next return asks again', async ({page, site}) => {
    site.lose = address => address === STATUS;
    await page.goto(site.scope + TRIP);
    await expect(trip(page)).toBeVisible();
    await expect.poll(() => asked(site)).toBeGreaterThan(0);
    await page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Port', exact: true}).click();
    await expect(page).toHaveURL(/view=port/);
    const before = asked(site);
    site.lose = null;
    await back(page, 1);
    await expect.poll(() => asked(site)).toBeGreaterThan(before);
    expect(files(site)).toEqual([]);
  });

  test('an answer that never comes, then an error: each next return asks again, until Chat opens', async ({page, site}) => {
    let release = () => {};
    const held = new Promise<void>(done => { release = done; });
    site.hold = address => address === STATUS ? held : undefined;
    await page.goto(site.scope + TRIP);
    await expect(trip(page)).toBeVisible();
    await expect.poll(() => asked(site)).toBe(1);
    await back(page, 1); // Still waiting for the first answer.
    const gaveUp = page.waitForEvent('requestfailed', request => request.url().endsWith(STATUS));
    await page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Port', exact: true}).click();
    await expect(page).toHaveURL(/view=port/);
    expect(asked(site)).toBe(1);
    await gaveUp;
    release();
    let errors = 0;
    await page.route('**' + STATUS, route => { errors++; return route.fulfill({status: 503}); });
    await back(page, 2);
    await expect.poll(() => errors).toBe(1);
    await expect(tab(page)).toHaveCount(0);
    await page.unroute('**' + STATUS);
    await turnOn(page);
    await back(page, 3);
    await expect(tab(page)).toBeVisible();
  });

  test('on: Chat answers about the open trip', async ({page, site}) => {
    const given = await turnOn(page);
    await page.goto(site.scope + TRIP);
    await tab(page).click();
    await expect(room(page).locator('.buddy-emergency')).toHaveText('Emergency: call 911. On the water: VHF channel 16. Coast Guard, 24 hours: (800) 246-7236.');
    await room(page).locator('[data-buddy="rate"]').click();
    await expect(room(page).locator('.reply').last()).toContainText(/Fishing [\d.]+\/10/);
    expect(new Set(given)).toEqual(new Set(['status', 'rules']));
  });

  // These answers have no coastal land zones, so the planner itself rates the boat trip and not the one from shore.
  for (const [mode, target, rated] of [['Boat', 'reef-fish', true], ['Shore', 'surfperch', false]] as const)
    test(`on: ${mode} at a place on the coast has only the planner's own score, and none without a forecast`, async ({page, site}) => {
      const day = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(Date.now() + 86400_000);
      const place = `?view=places#coast:olde-port-beach:${mode}:${day}:10:${target}`, score = page.locator('#water-plan .coast-score').first();
      await turnOn(page);
      await page.goto(site.scope + place);
      await tab(page).waitFor();
      await expect(score).toHaveCount(rated ? 1 : 0);
      const shown = rated ? await score.locator('span').last().innerText() : 'Check the planner for current scores.';
      await tab(page).click();
      await room(page).locator('[data-buddy="rate"]').click();
      await expect(room(page).locator('.reply').last()).toContainText(shown);

      site.lose = address => address.includes('/data/') && !/\/(places|guide)\.json$/.test(address);
      await page.goto('about:blank');
      await page.goto(site.scope + place);
      await tab(page).click();
      await room(page).locator('[data-buddy="rate"]').click();
      await expect(room(page).locator('.reply').last()).toContainText('Check the planner for current scores.');
      expect(await question(page, 'When is high tide?')).toMatch(/tide/i);
    });
});
