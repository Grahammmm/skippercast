// AGE-5688 (J319): the page of Ventura Pier named the closed section and where to check. Trip, Port and the list of map spots
// for Ventura only gave a date. They now say the same words, in both languages. On the built edition with an invented
// forecast and no network.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, guestEdition, serveGuest, sideScroll} from './guest-edition.ts';

const VENTURA = 'https://www.parks.ca.gov/?page_id=600', TAMARACK = 'https://www.parks.ca.gov/?page_id=653';
const WORDS = {en: 'Ventura Pier is closed beyond Beach House Fish. Check State Parks for reopening.', es: /^El muelle de Ventura está cerrado más allá de Beach House Fish\. Consulta a .+ para confirmar la reapertura\.$/};
const PIER = /Ventura Pier (is )?closed|muelle de Ventura est|Beach House Fish/, DAY = '2026-12-18:7:';
const STYLES = [['Shore', 'surfperch'], ['Spearfishing', 'kelp-bass']] as const;

/** Every address outside the edition is refused. Each port has a light, steady forecast. */
async function serve(page: Page): Promise<string> {
  await page.context().route('**/*', route => route.abort('blockedbyclient')); // the page's own routes below answer first
  const scope = await serveGuest(page), {directory} = await guestEdition(), saved = GUEST_START - 3600;
  await page.route('**' + scope + 'data/*.json', route => {
    const area = directory.areas.find(a => route.request().url().endsWith('/' + a.region + '.json'));
    if (!area) return route.fallback();
    const point = {windAt: saved, seaAt: saved, hours: Array.from({length: 48}, (_, i) => [saved + i * 3600, 4, 6, 90, 2, 10, 2, 9, 15000])};
    return route.fulfill({json: {id: area.region, saved, buoys: [], tides: {}, shore: [], zones: area.zones.map(zone => ({zone, checked: saved, events: []})),
      points: Object.fromEntries([area, ...directory.ports.filter(p => p.region === area.region)].map(p => [p.point, point]))}});
  });
  return scope;
}

/** The one line on the open screen with this link to State Parks. WebKit's innerText drops the space where a line wraps. */
async function line(page: Page, href: string): Promise<string> {
  const note = page.locator('p.caption:visible, p.adverse:visible').filter({has: page.locator(`a[href="${href}"]`)});
  await expect(note).toHaveCount(1);
  expect(await sideScroll(page)).toBe(false);
  return (await note.textContent() ?? '').replace(/\s+/g, ' ').trim();
}

/** Read the note on Trip, Port and the list of map spots for this port. */
async function screens(page: Page, scope: string, port: string, lang: string, [style, fish]: readonly [string, string], href: string): Promise<string[]> {
  const notes: string[] = [];
  await page.goto(scope + '?place=' + port + '&lang=' + lang + '#seeDay:trip:' + style + ':' + DAY + fish);
  await expect(page.locator(`[data-style="${style}"]`)).toBeVisible();
  notes.push(await line(page, href));
  await page.locator('[data-do="view:port"]:visible').last().click();
  await expect(page.locator('#access')).toBeVisible();
  notes.push(await line(page, href));
  await page.locator('[data-do="view:map"]:visible').last().click();
  await page.locator('[data-do="pin:list"]:visible').first().click();
  const sheet = page.locator('dialog[open]');
  await expect(sheet.locator(`a[href="${href}"]`)).toBeVisible();
  notes.push(await line(page, href));
  return notes;
}

for (const lang of ['en', 'es'] as const) {
  test(`Trip, Port and the map name the closed section of Ventura Pier as its own page does (${lang})`, async ({page}) => {
    const scope = await serve(page);
    await page.goto(scope + '?lang=' + lang + '#coast:p86:Shore:' + DAY + 'surfperch');
    await expect(page.locator('.coast-picker')).toBeVisible();
    const link = `a[href="${VENTURA}"]`;
    await expect(page.locator(`[data-shore-check] ${link}`)).toBeVisible();
    await expect(page.locator(`${link}:visible`)).toHaveCount(1);
    const pier = await line(page, VENTURA);
    expect(pier).toMatch(WORDS[lang]);
    for (const style of STYLES) expect(await screens(page, scope, 'ventura', lang, style, VENTURA), style[0]).toEqual([pier, pier, pier]);
  });
}

test('Oceanside keeps its own dated note and never names Ventura Pier', async ({page}) => {
  const scope = await serve(page), note = 'Carlsbad · Tamarack lot closed to vehicles as of Dec 17, 2026. Check State Parks';
  for (const style of STYLES) {
    expect(await screens(page, scope, 'oceanside', 'en', style, TAMARACK), style[0]).toEqual([note, note, note]);
    await expect(page.locator('body')).not.toContainText(PIER);
  }
});
