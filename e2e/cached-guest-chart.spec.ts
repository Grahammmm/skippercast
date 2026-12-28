import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test, expect} from './fixtures.ts';

// A new tab has a current shell but its controlling worker still serves
// the last numbered chart. Exercise the old callback and the new sheet.
test('the cached chart opens the selected numbered spot after the new chart fails', async ({page}) => {
  const dist = join(import.meta.dirname, '..', 'dist');
  const source = await readFile(join(dist, 'server/edition.mjs'), 'utf8');
  const {scope, staticFiles, html} = JSON.parse(source.slice('export default '.length).trim().slice(0, -1));
  const prior = 'map.50830bab97aea190.js';
  const current = staticFiles.findLast((name: string) => /^map\.[a-f0-9]+\.js$/.test(name));
  expect(staticFiles).toContain(prior);
  expect(current).not.toBe(prior);
  const start = Date.parse('2026-12-18T15:00:00Z') / 1000;
  await page.clock.setFixedTime(new Date((start - 3600) * 1000));
  await page.addInitScript(path => {
    // Playwright routes requests, so the browser does not install a worker.
    Object.defineProperty(navigator.serviceWorker, 'controller', {value: {scriptURL: location.origin + path}});
  }, scope + 'sw.js');
  const seen: string[] = [];
  await page.route('**' + scope + '**', async route => {
    const key = new URL(route.request().url()).pathname.slice(scope.length);
    if (!key) return route.fulfill({contentType:'text/html',body:html.replace('<html ', '<html data-preview ')});
    if (key === current) {
      seen.push('failed');
      return route.abort('internetdisconnected');
    }
    if (key === prior) seen.push('cached');
    if (key === 'data/morro-bay.json') {
      const point = {seaAt:start-3600,windAt:start-3600,second: {seaAt: start-3600, windAt: start-3600, missing: []}, hours:[0,1,2].map(i=>[start+i*3600,4,6,90,2,10,2,9,9000])};
      return route.fulfill({json:{id:'morro-bay',saved:start-3600,points:{central:point},buoys:[],zones:[],tides:{}}});
    }
    if (!staticFiles.includes(key)) return route.fulfill({status:404});
    return route.fulfill({path:join(dist, 'client', scope, key)});
  });
  await page.goto(scope + '?place=morro-bay#seeDay:trip:Boat:2026-12-18:7:lingcod');
  const chart = page.locator('[data-do="view:map"]:visible').first();
  await expect(chart).toBeVisible();
  await page.evaluate(async ([store, name]) => {
    const cache = await caches.open(store!);
    await cache.add(new URL(name!, location.href));
  }, ['sc-rebuild-' + scope + '-0123456789abcdef', prior]);
  seen.length = 0;
  await chart.click();
  const sheet = page.locator('#sheet');
  await expect(page.locator('.spot-pin[data-do="pin:0"]')).toBeVisible();
  await page.getByRole('button', {name:'Find a spot'}).click();
  await expect(sheet.getByText('Saved chart', {exact:true})).toBeVisible();
  await expect(sheet).toContainText('Tap a number');
  await expect(sheet).toContainText('Reconnect');
  await page.keyboard.press('Escape');
  for (const index of [0, 1]) {
    await page.locator('.spot-pin[data-do="pin:' + index + '"]').click();
    expect(seen).toEqual(['failed','cached']);
    await expect(sheet.getByText('Spot ' + (index + 1), {exact:true})).toBeVisible();
    await expect(sheet).not.toContainText('undefined');
    await expect(sheet.locator('h3').first()).toBeVisible();
    await expect(sheet).not.toContainText('<h3>');
    await page.keyboard.press('Escape');
  }
  // The numbered chart predates ordered courses. It cannot interpret a
  // shared Boat day, even though it can answer ordinary pin taps.
  const plan = 'v1-1465-17-18-CBA-1ec9y1nx-1eb9y1nx-1ed9y1nx';
  await page.goto(scope + '?place=morro-bay&view=map&layer=species&plan=' + plan +
    '#seeDay:map:Boat:2026-12-18:7:reef-fish');
  await expect(sheet.getByText('Couldn’t load this plan', {exact:true})).toBeVisible();
  expect(new URL(page.url()).searchParams.get('plan')).toBe(plan);
  await expect(page.locator('.spot-pin')).toHaveCount(0);
});
