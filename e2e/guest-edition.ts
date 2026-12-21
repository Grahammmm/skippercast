// Serve the built guest edition (dist/server/edition.mjs) to a Playwright page with no network: every request under the
// edition scope is answered from dist/client, a region forecast is a small synthetic saved forecast (values invented),
// and anything else under the scope answers 404. Extracted for the AAA journey pack (e2e/guest-journeys.spec.ts); the
// same routing as e2e/guest-language-name.spec.ts, plus the boat guide pages (`boats/<id>` is served from `<id>.html`,
// as the Worker's asset handling does).
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Page} from '@playwright/test';

const dist = join(import.meta.dirname, '..', 'dist');
/** The fixed clock: Fri Dec 18, 2026, 6 am PT, one hour before the saved forecast's first hour. */
export const GUEST_START = Date.parse('2026-12-18T15:00:00Z') / 1000;

export interface GuestEdition {scope: string; staticFiles: string[]}

export async function guestEdition(): Promise<GuestEdition & {html: string}> {
  const source = await readFile(join(dist, 'server/edition.mjs'), 'utf8');
  return JSON.parse(source.slice('export default '.length).trim().slice(0, -1));
}

/** Route the edition, fix the clock, and return the scope (`/rebuild-a/<build>/`). */
export async function serveGuest(page: Page): Promise<string> {
  const {scope, staticFiles, html} = await guestEdition();
  const start = GUEST_START;
  await page.clock.setFixedTime(new Date((start - 3600) * 1000));
  await page.route('**' + scope + '**', async route => {
    const key = new URL(route.request().url()).pathname.slice(scope.length);
    if (!key || (!key.includes('.') && !key.includes('/'))) return route.fulfill({contentType: 'text/html', body: html});
    const region = key.match(/^data\/([a-z-]+)\.json$/);
    if (region && !staticFiles.includes(key)) {
      // Light wind and small seas for twelve hours: [time, wind, gust, direction, seas, period, swell, swell period, visibility].
      const point = {seaAt: start - 3600, windAt: start - 3600, hours: Array.from({length: 12}, (_, i) => [start + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
      return route.fulfill({json: {id: region[1], saved: start - 3600, points: {central: point, north: point, south: point}, buoys: [], zones: [], tides: {}}});
    }
    if (!staticFiles.includes(key)) return route.fulfill({status: 404});
    if (!key.includes('.')) return route.fulfill({path: join(dist, 'client', scope, key + '.html'), contentType: 'text/html'});
    return route.fulfill({path: join(dist, 'client', scope, key)});
  });
  return scope;
}

/** True when the page scrolls sideways (a layout that does not fit the width). */
export const sideScroll = (page: Page): Promise<boolean> =>
  page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
