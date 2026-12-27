// AGE-7073: the built guest log keeps synthetic catches and blank trips on this device.
import {readFile} from 'node:fs/promises';
import {test as base, expect} from './fixtures.ts';
import {guestEdition, guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); try { await use(site); } finally { await site.close(); } },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers: 'allow'});

test('the guest map log records, reopens offline, exports and deletes on this device only', async ({page, context, site}) => {
  const assets = (await guestEdition()).staticFiles.filter(name => /^trip-log\.[a-f0-9]{16}\.(js|css)$/.test(name));
  expect(assets).toHaveLength(2);
  const paths: string[] = [];
  context.on('request', request => paths.push(request.url() + ' ' + (request.postData() ?? '')));
  const chart = `${site.scope}?place=morro-bay&lang=en&view=map`;
  await page.goto(`${site.scope}?place=morro-bay&lang=en&view=trip`);
  await expect(page.getByRole('button', {name: 'Share or save trip'})).toBeVisible();
  await expect(page.locator('#log-bar')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await page.goto(chart);
  const bar = page.locator('#log-bar');
  const log = page.getByRole('dialog', {name: 'My trip log'});
  await bar.getByRole('button', {name: 'Log a catch now'}).click();
  await expect(bar).toContainText('Catch saved on this device.');
  await bar.getByRole('button', {name: 'Chart center'}).click();
  await expect(bar).toContainText('chart center');
  await bar.getByRole('button', {name: 'My log'}).click();
  await expect(log).toContainText('Never sent or added to shared maps');
  const caught = log.locator('.log-entry').filter({has: page.locator('summary').getByText('Catch', {exact: true})});
  await caught.locator('summary').click();
  await caught.getByLabel('Count').fill('17');
  await caught.getByRole('button', {name: 'Save changes'}).click();
  await expect(caught.getByLabel('Count')).toHaveValue('17');
  const record = page.waitForEvent('download');
  await log.getByRole('button', {name: 'Download JSON'}).click();
  const exported = JSON.parse(await readFile(await (await record).path(), 'utf8'));
  expect(exported.entries).toMatchObject([{outcome:'catch', count:17, pos:{from:'chart'}}]);
  expect(exported.entries[0]).not.toHaveProperty('owner');
  const position = exported.entries[0].pos;
  const privatePair = `${position.lat.toFixed(4)}, ${position.lon.toFixed(4)}`;
  await log.getByRole('button', {name: 'Close'}).click();

  await context.setOffline(true);
  try {
    await page.close();
    const fresh = await context.newPage();
    await fresh.goto(site.origin + chart);
    expect(await fresh.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await fresh.getByRole('button', {name: 'Log a blank trip now'}).click();
    await expect(fresh.locator('#log-bar')).toContainText('Blank trip saved');
    await fresh.getByRole('button', {name: 'My log'}).click();
    const reopened = fresh.getByRole('dialog', {name: 'My trip log'});
    await expect(reopened.locator('.log-entry')).toHaveCount(2);
    const blank = reopened.locator('.log-entry').filter({has: fresh.locator('summary').getByText('Blank trip', {exact: true})});
    await blank.locator('summary').click();
    await blank.getByRole('button', {name: 'Delete', exact: true}).click();
    await expect(blank.locator('[data-log="ask"]')).toBeHidden();
    await expect(blank.getByText('Delete this entry for good?', {exact: true})).toBeVisible();
    await blank.getByRole('button', {name: 'Delete', exact: true}).click();
    await expect(reopened.locator('.log-entry')).toHaveCount(1);
    await expect(reopened).toContainText('Catch');
    expect(await fresh.evaluate(async names => (await Promise.all(names.map(name => caches.match(new URL(name, location.href))))).every(Boolean), assets)).toBe(true);
    await fresh.close();
  } finally { await context.setOffline(false); }
  expect(paths.join('\n')).not.toContain(privatePair);
  expect(paths.join('\n')).not.toContain(encodeURIComponent(privatePair));
  expect(paths.join('\n')).not.toMatch(/\/(?:position|dock|member)\.js(?:\?|\s)/);
});
