// Exercise the generated private copy with no Worker, account or live agency requests.
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {test, expect} from './fixtures.ts';

test('ocean rules clear a prior limit on an invalid date or a changed source', async ({page}, info) => {
  await page.clock.setFixedTime(new Date('2026-12-12T03:45:00Z'));
  const db = JSON.parse(readFileSync('catalog/advisor/ocean-rules.json', 'utf8'));
  const sources = Object.fromEntries(Object.entries<{sha256: string}>(db.sources).map(([key, s]) =>
    [key, {sha256: s.sha256, checked: '2026-12-11', state: 'current'}]));
  const file = info.outputPath('watch.json');
  const render = async () => {
    writeFileSync(file, JSON.stringify({version: 1, sources}));
    await page.setContent(execFileSync(process.execPath, ['scripts/advisor/ocean-rules-view.mjs', file], {encoding: 'utf8'}));
  };
  await render();
  const cards = page.locator('#rules');
  await expect(cards).toContainText('22 inches');
  await expect(cards).toContainText('Rules checked 2026-12-11 · official source');
  await expect(cards.locator('a').first()).toHaveAttribute('href', db.sources.book.url);
  await page.locator('#date').fill('10000-01-01');
  await expect(page.locator('#notice')).toContainText('Select a valid trip date');
  await expect(cards).toBeEmpty();
  await page.locator('#date').fill('2026-12-11');
  await expect(cards).toContainText('22 inches');
  sources.book!.state = 'changed';
  await render();
  await expect(page.locator('#notice')).toContainText('changed - check');
  await expect(cards).not.toContainText('22 inches');
});
