import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, serveGuest, sideScroll} from './guest-edition.ts';

const HOUR = 3600, NOW = GUEST_START - HOUR, DAY = '2026-12-18';
const SMALL = 'Small Craft Advisory', GALE = 'Gale Warning';
const bulletin = (name: string, expires = NOW + 12 * HOUR) => ({name, from: NOW - HOUR, until: NOW + 12 * HOUR, expires});

async function trip(page: Page, lang: string, events: ReturnType<typeof bulletin>[], {missing = false, saved = false} = {}) {
  await page.context().route('**/*', route => route.abort('blockedbyclient'));
  const scope = await serveGuest(page);
  const point = {windAt: NOW, seaAt: NOW, second: {windAt: NOW, seaAt: NOW, missing: []},
    hours: Array.from({length: 24}, (_, i) => [GUEST_START + i * HOUR, 4, 6, 90, 2, 10, 2, 9, 9000])};
  const zones = [{zone: 'PZZ645', checked: saved ? NOW - 7 * HOUR : NOW, events}];
  if (!missing) zones.push({zone: 'PZZ670', checked: NOW, events: []});
  await page.route(`**${scope}data/morro-bay.json`, route => route.fulfill({json: {
    id: 'morro-bay', saved: NOW, points: {central: point, north: point, south: point}, zones,
    shore: [{zone: 'CAZ340', checked: NOW, events: []}], buoys: [], tides: {},
  }}));
  await page.goto(`${scope}?place=morro-bay&lang=${lang}#seeDay:trip:Boat:${DAY}:10:reef-fish`);
  await expect(page.locator('.decision').first()).toBeVisible();
}

const clock = (page: Page) => page.locator('.map-clock');
const name = (page: Page) => clock(page).locator('.map-notice');
const sheet = (page: Page) => page.locator('#sheet[open]');
const planner = (page: Page) => page.locator('[data-do="dayPlan"]:visible').first();
async function openMap(page: Page) {
  await page.locator('.tabs [data-do="view:map"]:visible').first().click();
  await expect(clock(page)).toHaveAttribute('data-do', 'window');
  await expect(sheet(page)).toHaveCount(0);
}

for (const [lang, notices, primary, hours, hint] of [
  ['en', [bulletin(SMALL)], SMALL, /10 am.+1 pm PT/, 'Check marine notice'],
  ['es', [bulletin(SMALL), bulletin(GALE)], 'Aviso de galerna', /10:00.+13:00 PT/, 'Revisa el boletín marino'],
] as const) test(`the ordinary Boat map names the selected notice before a tap (${lang})`, async ({page}, info) => {
  await trip(page, lang, [...notices]);
  await planner(page).click();
  await expect(sheet(page).locator('.boat-editor')).toBeVisible();
  await page.keyboard.press('Escape');
  await openMap(page);
  await expect(name(page)).toHaveText(primary);
  await expect(name(page)).toBeInViewport({ratio: 1});
  await expect(clock(page).locator('[data-map-period]')).toBeVisible();
  await expect(clock(page)).toHaveAccessibleDescription(hours);
  await expect(clock(page)).toHaveAccessibleName(new RegExp(`${primary}.*${hint}`));
  await expect(page.locator('.map-mode')).toBeVisible();
  expect(await sideScroll(page)).toBe(false);

  if (info.project.use.hasTouch) await clock(page).tap();
  else await clock(page).press('Enter');
  const details = sheet(page).locator('[data-do="warnings"]');
  await expect(details).toContainText(primary);
  if (lang === 'es') await expect(details).toContainText('Advertencia para embarcaciones pequeñas');
  await details.press('Enter');
  await expect(sheet(page).locator('a[href*="mz=pzz645"]')).toBeVisible();
  await expect(sheet(page)).toContainText(primary);
});

for (const [caseName, events, options, expected, incomplete] of [
  ['incomplete with a saved notice', [bulletin(GALE)], {missing: true, saved: true}, `${GALE} (Saved bulletin)`, true],
  ['expired', [bulletin(SMALL, NOW - 1)], {}, `${SMALL} (Bulletin expired)`, true],
  ['missing with no notice', [], {missing: true}, '', true],
  ['checked with no notice', [], {}, '', false],
] as const) test(`the ordinary Boat map preserves ${caseName}`, async ({page}) => {
  await trip(page, 'en', [...events], options);
  await openMap(page);
  if (expected) {
    await expect(name(page)).toHaveText(expected);
    await expect(name(page)).toBeInViewport({ratio: 1});
  } else await expect(name(page)).toHaveCount(0);
  if (incomplete) await expect(clock(page).getByText('Warnings may be incomplete.', {exact: true})).toBeVisible();
  else await expect(clock(page)).not.toContainText(/Warnings may be incomplete|Check marine notice/);
  await expect(clock(page)).not.toContainText(/all clear|safe to go/i);
  await expect(clock(page)).toHaveAccessibleDescription(/10 am.+1 pm PT/);
  expect(await sideScroll(page)).toBe(false);
});

test('a shown Boat comparison keeps its existing draft warning without a second label', async ({page}) => {
  await trip(page, 'en', [bulletin(GALE)]);
  await planner(page).click();
  await sheet(page).getByRole('combobox', {name: 'Back by'}).selectOption('14');
  await sheet(page).getByRole('button', {name: /^Show .+ on map$/}).click();
  await expect(clock(page)).toHaveAttribute('data-do', 'warnings');
  await expect(clock(page).getByText('Draft · Gale Warning', {exact: true})).toBeVisible();
  await expect(name(page)).toHaveCount(0);
});
