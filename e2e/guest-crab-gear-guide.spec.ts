// AGE-10912: the full Trip card links to the existing gear question without replacing health or official notices.
import {expect, test as base, type Page} from '@playwright/test';
import {guestOrigin, type GuestOrigin} from './guest-edition.ts';

const now = new Date('2027-01-02T14:00:00Z'); // 6 am Pacific; the 7 am trip is still ahead.
const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles', dateStyle: 'short'}).format(now);
const cdfw = 'https://wildlife.ca.gov/Fishing/Ocean';
const health = 'Health closure in the dated guide';
const gear = 'Dungeness crab traps and hoop nets';
const gearES = 'Trampas y redes de aro para cangrejo Dungeness (en inglés)';
const warning = 'Small Craft Advisory';
const species = 'species/dungeness';
const anchor = '#question-3';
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
const guide = (page: Page, es = false) => rules(page, es).getByRole('link', {name: es ? gearES : gear, exact: true});
const trip = (site: GuestOrigin, place: string, lang: string, target: string) =>
  `${site.origin}${site.scope}?place=${place}&lang=${lang}#seeDay:trip:Boat:${day}:7:${target}`;

async function notices(page: Page, site: GuestOrigin, area: string, es = false) {
  const card = rules(page, es);
  const healthLink = card.getByRole('link', {name: es ? 'Cierre por motivos de salud en la guía fechada' : health, exact: true});
  await expect(healthLink).toBeVisible();
  await expect(healthLink).toHaveAttribute('href', site.scope + species);
  for (const href of [cdfw + '/Health-Advisories', cdfw + '/Regulations/Fishing-Map/' + area, cdfw,
    'https://wildlife.ca.gov/Conservation/Marine/MPAs/']) {
    await expect(card.locator(`a[href="${href}"]`)).toBeVisible();
  }
}

for (const [place, lang, area] of [['morro-bay', 'en', 'Central'], ['morro-bay', 'es', 'Central'], ['crescent-city', 'en', 'Northern']] as const) {
  test(`${place} Boat (${lang}): reach the gear question and return to the selected trip`, async ({page, site, hasTouch}) => {
    const es = lang === 'es';
    const warningLabel = es ? 'Advertencia para embarcaciones pequeñas' : warning;
    site.warning = warning;
    await page.goto(trip(site, place, lang, 'reef-fish'));
    await expect(rules(page, es)).toBeVisible();
    await expect(rules(page, es).locator(`a[href*="/${species}"]`)).toHaveCount(0);
    await page.locator('[data-do="target"]').click();
    await page.locator('[data-do="setTarget:dungeness"]').click();
    const selected = trip(site, place, lang, 'dungeness');
    await expect(page).toHaveURL(selected);
    await expect(page.locator('[data-current-alerts]')).toContainText(warningLabel);
    await notices(page, site, area, es);

    const link = guide(page, es);
    await expect(link).toHaveAttribute('href', site.scope + species + anchor);
    expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    if (hasTouch) await link.tap();
    else await link.press('Enter');
    await expect(page).toHaveURL(site.origin + site.scope + species + anchor);
    const question = page.locator('details' + anchor);
    const summary = question.locator('summary');
    await expect(summary).toHaveText('Can I use a crab trap or a hoop net?');
    await expect(summary).toBeInViewport();
    if (await question.getAttribute('open') === null) {
      if (hasTouch) await summary.tap();
      else await summary.press('Enter');
    }
    await expect(question).toHaveAttribute('open', '');
    await expect(question.locator(`a[href="${cdfw}/Regulations/Inseason"]`)).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(selected);
    await expect(page.locator(`[data-do="day:${day}"]`)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-do="target"]')).toContainText(/Dungeness/);
    await expect(page.locator('[data-current-alerts]')).toContainText(warningLabel);
    await expect(link).toBeVisible();
    await notices(page, site, area, es);
  });
}

test('offline Trip preserves both the uncached and saved guide notices', async ({page, context, site}) => {
  const address = trip(site, 'morro-bay', 'en', 'dungeness');
  const destination = site.origin + site.scope + species;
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
  await expect(page.locator('details' + anchor + ' summary')).toHaveText('Can I use a crab trap or a hoop net?');
  await expect.poll(() => page.evaluate(url => caches.match(url).then(Boolean), destination)).toBe(true);
  await page.goBack();
  site.down = true;
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('.top .offline')).toHaveText('Offline');
  await notices(page, site, 'Central');
  await guide(page).click();
  await expect(page).toHaveURL(destination + anchor);
  await expect(page.locator('details' + anchor + ' summary')).toBeInViewport();
  await expect(page.getByRole('note').filter({hasText: 'Saved copy.'})).toContainText('Rules may have changed since.');
  await page.goBack();
  await expect(page).toHaveURL(address);
  await expect(page.locator('.top .offline')).toHaveText('Offline');
  await expect(guide(page)).toBeVisible();
});
