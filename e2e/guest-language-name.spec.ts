// AGE-6431 (duet #284, audit #262 finding 3): the guest Trip header's language button
// shows "ES" (or "EN") but was named "Español" ("English"), so a speech-input user
// saying "click ES" reached nothing (WCAG 2.5.3 Label in Name). Its name now starts
// with the visible text. axe's label-content-name-mismatch rule checks it at phone
// and desktop width, in English and Spanish.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';

const dist = join(import.meta.dirname, '..', 'dist');
const start = Date.parse('2026-12-18T15:00:00Z') / 1000;

/** Serve the built guest edition with a synthetic saved forecast (values invented). */
async function guest(page: Page) {
  const source = await readFile(join(dist, 'server/edition.mjs'), 'utf8');
  const {scope, staticFiles, html} = JSON.parse(source.slice('export default '.length).trim().slice(0, -1));
  await page.clock.setFixedTime(new Date((start - 3600) * 1000));
  await page.route('**' + scope + '**', async route => {
    const key = new URL(route.request().url()).pathname.slice(scope.length);
    if (!key || (!key.includes('.') && !key.includes('/'))) return route.fulfill({contentType: 'text/html', body: html});
    const region = key.match(/^data\/([a-z-]+)\.json$/);
    if (region && !staticFiles.includes(key)) {
      const point = {seaAt: start - 3600, windAt: start - 3600, second: {seaAt: start - 3600, windAt: start - 3600, missing: []}, hours: [0, 1, 2, 3, 4, 5].map(i => [start + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
      return route.fulfill({json: {id: region[1], saved: start - 3600, points: {central: point, north: point, south: point}, buoys: [], zones: [], tides: {}}});
    }
    if (!staticFiles.includes(key)) return route.fulfill({status: 404});
    return route.fulfill({path: join(dist, 'client', scope, key)});
  });
  return scope as string;
}

// Phone at 390 px, desktop at 1440 px (the laptop project, resized).
const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};

for (const lang of ['en', 'es']) {
  {
    test(`the Trip language button is named by its visible text (${lang})`, async ({page}, info) => {
      const size = SIZES[info.project.name];
      test.skip(!size, 'Phone and desktop widths only');
      const width = size.width;
      await page.setViewportSize(size);
      const scope = await guest(page);
      await page.goto(scope + '?place=morro-bay&lang=' + lang);
      await expect(page.locator('.splash')).toHaveCount(0);
      const button = page.locator('header button.language');
      const [code, name] = lang === 'es' ? ['EN', 'English'] : ['ES', 'Español'];
      await expect(button).toHaveText(code);
      await expect(button).toHaveAccessibleName(`${code}, ${name}`);
      const axe = await new AxeBuilder({page}).include('header').withRules(['label-content-name-mismatch']).analyze();
      expect(axe.violations.flatMap(v => v.nodes.map(n => v.id + ' ' + n.target.join(' ')))).toEqual([]);
      // The rule really ran on the button, so an empty list is a pass, not a skip.
      expect(axe.passes.concat(axe.incomplete).flatMap(v => v.nodes.map(n => n.target.join(' '))).some(t => t.includes('language'))).toBe(true);
      await page.screenshot({path: info.outputPath(`trip-language-${lang}-${width}.png`)});
      await info.attach(`trip-language-${lang}-${width}.png`, {path: info.outputPath(`trip-language-${lang}-${width}.png`), contentType: 'image/png'});
    });
  }
}
