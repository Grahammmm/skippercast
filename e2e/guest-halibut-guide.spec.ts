// AGE-10910: a signed-out visitor can open the existing guide from the dated Trip card, not via Port or Map.
import {expect, test as base, type Page} from '@playwright/test';
import {guestOrigin, type GuestOrigin} from './guest-edition.ts';

const now = new Date('2027-01-02T14:00:00Z'); // 6 am Pacific, before all three selected windows.
const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles', dateStyle: 'short'}).format(now);
const cdfw = 'https://wildlife.ca.gov/Fishing/Ocean';
const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => {
    const site = await guestOrigin(+now);
    try { await use(site); } finally { await site.close(); }
  },
});
test.use({serviceWorkers: 'allow'});
test.beforeEach(async ({page}, info) => {
  await page.setViewportSize(info.project.name === 'phone' ? {width: 390, height: 844} : {width: 1440, height: 900});
  await page.clock.setFixedTime(now);
});

const rules = (page: Page, es = false) => page.locator('section').filter({
  has: page.getByRole('heading', {name: es ? 'Reglas y cierres' : 'Rules & closures', exact: true}),
});
const guide = (page: Page, es = false) => rules(page, es).getByRole('link', {
  name: es ? 'Guía del lenguado de California (en inglés)' : 'California halibut guide', exact: true,
});
const trip = (site: GuestOrigin, mode: string, slot: number, lang: string, target: string) =>
  `${site.origin}${site.scope}?place=morro-bay&lang=${lang}#seeDay:trip:${mode}:${day}:${slot}:${target}`;
const choose = async (page: Page, species: string) => {
  await page.locator('[data-do="target"]').click();
  await page.locator(`[data-do="setTarget:${species}"]`).click();
};
async function officialLinks(page: Page, es = false) {
  const card = rules(page, es);
  await expect(card.locator(`a[href="${cdfw}/Regulations/Fishing-Map/Central"]`)).toBeVisible();
  await expect(card.locator(`a[href="${cdfw}"]`)).toBeVisible();
  await expect(card.locator('a[href="https://wildlife.ca.gov/Conservation/Marine/MPAs/"]')).toBeVisible();
}

for (const [mode, slot, lang] of [['Boat', 7, 'en'], ['Boat', 13, 'en'], ['Shore', 10, 'es']] as const) {
  test(`Morro Bay ${mode} at ${slot} PT (${lang}): open size and go back to the selected trip`, async ({page, site, hasTouch}) => {
    const es = lang === 'es';
    const other = mode === 'Shore' ? 'surfperch' : 'reef-fish';
    if (mode === 'Boat') site.warning = 'Small Craft Advisory';
    await page.goto(trip(site, mode, slot, lang, other));
    await officialLinks(page, es);
    await expect(rules(page, es).locator('a[href$="/species/halibut"]')).toHaveCount(0);
    await choose(page, 'halibut');
    await expect(page).toHaveURL(trip(site, mode, slot, lang, 'halibut'));
    await expect(rules(page, es)).toContainText(es ? 'Lenguado de California' : 'California halibut');
    if (mode === 'Boat') await expect(page.locator('[data-current-alerts]')).toContainText('Small Craft Advisory');
    await officialLinks(page, es);

    const link = guide(page, es);
    await expect(link).toHaveAttribute('href', site.scope + 'species/halibut');
    expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    if (hasTouch) await link.tap();
    else await link.press('Enter');
    await expect(page).toHaveURL(site.origin + site.scope + 'species/halibut');
    await expect(page.getByRole('heading', {level: 1, name: 'California halibut'})).toBeVisible();
    const size = page.locator('summary').filter({hasText: 'How big does a California halibut have to be?'});
    if (hasTouch) await size.tap();
    else await size.press('Enter');
    await expect(size.locator('..')).toHaveAttribute('open', '');

    await page.goBack();
    await expect(page).toHaveURL(trip(site, mode, slot, lang, 'halibut'));
    const departure = page.locator(`[data-do="day:${day}"]`);
    await expect(departure).toHaveAttribute('aria-pressed', 'true');
    if (slot === 13) await expect(departure).toHaveAccessibleDescription(/1 pm – 4 pm PT/);
    await expect(page.locator('[data-do="target"]')).toContainText(es ? 'Lenguado de California' : 'California halibut');
    await expect(link).toBeVisible();
    await officialLinks(page, es);
  });
}

test('offline Trip preserves the missing-guide and saved-copy notices', async ({page, context, site}) => {
  const address = trip(site, 'Boat', 7, 'en', 'halibut');
  const destination = site.origin + site.scope + 'species/halibut';
  await page.goto(address);
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  expect(await page.evaluate(url => caches.match(url).then(Boolean), destination)).toBe(false);
  site.down = true;
  await context.setOffline(true);
  await guide(page).click();
  await expect(page.getByRole('heading', {name: 'Reconnect to open this guide'})).toBeVisible();
  await expect(page.getByText(/This device has no saved copy/)).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(address);
  site.down = false;
  await context.setOffline(false);
  await guide(page).click();
  await expect(page.getByRole('heading', {level: 1, name: 'California halibut'})).toBeVisible();
  await expect.poll(() => page.evaluate(url => caches.match(url).then(Boolean), destination)).toBe(true);
  await page.goBack();
  await expect(page).toHaveURL(address);
  site.down = true;
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('.top .offline')).toHaveText('Offline');
  await officialLinks(page);
  await guide(page).click();
  await expect(page).toHaveURL(destination);
  await expect(page.getByRole('note').filter({hasText: 'Saved copy.'})).toContainText('Rules may have changed since.');
  await page.goBack();
  await expect(page).toHaveURL(address);
  await expect(page.locator('.top .offline')).toHaveText('Offline');
  await expect(guide(page)).toBeVisible();
});
