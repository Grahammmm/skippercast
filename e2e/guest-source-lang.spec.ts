// AGE-6431 (duet #284, audit #262 finding 5): on a Spanish guest page, English rule and
// source titles (such as "Title 14 CCR sections …") were read with Spanish pronunciation
// (WCAG 3.1.2 Language of Parts). They now carry lang="en"; translated labels do not.
// Checked at phone (390 px) and desktop (1440 px) width.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';

const dist = join(import.meta.dirname, '..', 'dist');
const start = Date.parse('2026-12-18T15:00:00Z') / 1000;

/** Serve the built guest edition with a synthetic saved forecast (values invented). */
async function guest(page: Page, withCredits = false) {
  const source = await readFile(join(dist, 'server/edition.mjs'), 'utf8');
  const {scope, staticFiles, html} = JSON.parse(source.slice('export default '.length).trim().slice(0, -1));
  await page.clock.setFixedTime(new Date((start - 3600) * 1000));
  await page.route('**' + scope + '**', async route => {
    const key = new URL(route.request().url()).pathname.slice(scope.length);
    if (!key || (!key.includes('.') && !key.includes('/'))) return route.fulfill({contentType: 'text/html', body: html});
    const region = key.match(/^data\/([a-z-]+)\.json$/);
    if (region && !staticFiles.includes(key)) {
      const point = {seaAt: start - 3600, windAt: start - 3600, second: {seaAt: start - 3600, windAt: start - 3600, missing: []}, hours: [0, 1, 2, 3, 4, 5].map(i => [start + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
      if (withCredits) {
        point.hours[0][1] = 7;
        point.hours[3][2] = 14;
        point.hours[1][4] = 5;
        point.hours[2][5] = 8;
      }
      const origins = withCredits ? {[start]: [2, 0, 1, 1], [start + 3600]: [1, 1, 1, 1],
        [start + 7200]: [1, 1, 1, 2], [start + 10800]: [1, 3, 1, 1]} : undefined;
      const forecast = {...point, origins};
      return route.fulfill({json: {id: region[1], saved: start - 3600, points: {central: forecast, north: forecast, south: forecast}, buoys: [], zones: [], tides: {}}});
    }
    if (!staticFiles.includes(key)) return route.fulfill({status: 404});
    return route.fulfill({path: join(dist, 'client', scope, key)});
  });
  return scope as string;
}

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};

for (const es of [false, true]) test(`Trip forecast credits trace each reading in ${es ? 'Spanish' : 'English'}`, async ({page}, info) => {
  const size = SIZES[info.project.name];
  test.skip(!size, 'Phone and desktop widths only');
  await page.setViewportSize(size);
  const scope = await guest(page, true);
  await page.goto(scope + `?view=trip&place=morro-bay&lang=${es ? 'es' : 'en'}`);
  await page.getByRole('button', {name: es ? /Fuentes del pronóstico/ : /Forecast credits/}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(es ? 'Tiempo, agua y mareas' : 'Weather, water & tides', {exact: true}).click();
  const credits = dialog.getByRole('region', {name: es ? 'Fuentes de las lecturas de la salida' : 'Sources for trip readings'});
  await expect(credits).toContainText('Estero Bay');
  const rows = credits.getByRole('listitem');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText(es ? /Viento 7 kt.*ECMWF IFS.*07:00 PT/ : /Wind 7 kt.*ECMWF IFS.*7:00 am PT/);
  await expect(rows.nth(1)).toContainText(es ? /Ráfagas 14 kt.*NOAA GFS \+ ECMWF IFS.*09:00 PT.*10:00 PT/ : /Gusts 14 kt.*NOAA GFS \+ ECMWF IFS.*9:00 am PT.*10:00 am PT/);
  await expect(rows.nth(2)).toContainText(es ? /Oleaje 5 ft.*NOAA GFS-Wave.*08:00 PT/ : /Seas 5 ft.*NOAA GFS-Wave.*8:00 am PT/);
  await expect(rows.nth(3)).toContainText(es ? /Periodo más corto 8 s.*ECMWF WAM.*09:00 PT/ : /Shortest period 8 s.*ECMWF WAM.*9:00 am PT/);
  await expect(dialog.locator('a[href="https://www.weather.gov/marine/"]')).toBeVisible();
});

test('English rule titles on a Spanish trip are marked lang="en"', async ({page}, info) => {
  const size = SIZES[info.project.name];
  test.skip(!size, 'Phone and desktop widths only');
  await page.setViewportSize(size);
  const scope = await guest(page);
  await page.goto(scope + '?place=morro-bay&lang=es');
  await expect(page.locator('.splash')).toHaveCount(0);
  const rules = page.locator('a.external', {hasText: /^Title 14 CCR sections/});
  expect(await rules.count()).toBeGreaterThan(0);
  for (const rule of await rules.all()) await expect(rule).toHaveAttribute('lang', 'en');
  // Spanish labels, including a filled-in template, keep the page language.
  for (const text of ['Reglas vigentes de pesca en el mar', 'Resumen de la flota de 2025']) {
    const own = page.locator('a.external', {hasText: text});
    await expect(own).toHaveCount(1);
    await expect(own).not.toHaveAttribute('lang', /.*/);
  }
  const width = size.width;
  const section = rules.first().locator('xpath=ancestor::section[1]');
  await section.evaluate(e => { e.querySelectorAll('details').forEach(d => { d.open = true; }); e.scrollIntoView(); });
  await page.screenshot({path: info.outputPath(`trip-rules-es-${width}.png`)});
  await info.attach(`trip-rules-es-${width}.png`, {path: info.outputPath(`trip-rules-es-${width}.png`), contentType: 'image/png'});
});

test('an English trip marks no source title', async ({page}, info) => {
  test.skip(info.project.name !== 'phone', 'Language only');
  const scope = await guest(page);
  await page.goto(scope + '?place=morro-bay&lang=en');
  await expect(page.locator('.splash')).toHaveCount(0);
  await expect(page.locator('a.external', {hasText: /^Title 14 CCR sections/}).first()).toBeAttached();
  await expect(page.locator('a.external[lang], span[lang="en"]')).toHaveCount(0);
});

test('the Spanish closure warning on Ventura shore access is not marked English', async ({page}, info) => {
  const size = SIZES[info.project.name];
  test.skip(!size, 'Phone and desktop widths only');
  await page.setViewportSize(size);
  const scope = await guest(page);
  await page.goto(scope + '?view=port&place=ventura&lang=es');
  await expect(page.locator('.splash')).toHaveCount(0);
  const link = page.locator('.access-row a.external', {hasText: 'comprueba el cierre'});
  await expect(link).toHaveCount(1);
  await expect(link).not.toHaveAttribute('lang', /.*/);
  const name = link.locator('span[lang="en"]');
  await expect(name).toHaveCount(1);
  await expect(name).not.toContainText('comprueba');
});
