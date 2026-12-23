// AGE-5688 (Duet task Grahammmm/duet-hermes#424): three things a guest's link must do, on the built edition with no
// network: a region map opens on the whole region, an unknown place says so, and a fare for a past day is marked.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test, expect} from './fixtures.ts';
import {serveDraftBoats, serveGuest} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};

test.describe('guest links', () => {
  let scope = '';
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
    scope = await serveGuest(page);
  });

  for (const id of ['san-diego', 'point-reyes-pigeon']) test(`the ${id} region map opens on the whole region`, async ({page}) => {
    const {frame} = JSON.parse(await readFile(join(import.meta.dirname, '..', 'dist/client', scope, 'maps', id + '.json'), 'utf8'));
    await page.goto(scope + '?place=area-' + id + '&view=map');
    const chart = page.locator('#chart');
    await expect(chart).toHaveAttribute('data-focus', [frame[2] / 2, frame[3] / 2].map(n => n.toFixed(2)).join(','));
    // The same view "Fit region" gives, and it stays put when the window changes size.
    const span = await chart.getAttribute('data-span');
    await page.locator('[data-do="zoom:reset"]').click();
    await expect(chart).toHaveAttribute('data-span', span!);
  });

  test('a port map still opens at the port', async ({page}) => {
    await page.goto(scope + '?place=san-diego&view=map');
    await expect(page.locator('#chart')).toHaveAttribute('data-span', /^\d{1,5}$/);
    expect(Number(await page.locator('#chart').getAttribute('data-span'))).toBeLessThan(50000);
  });

  test('an unknown place says so and does not open the last port', async ({page}) => {
    await page.goto(scope);
    await page.getByRole('button', {name: 'Monterey', exact: true}).click();
    await expect(page).toHaveURL(/place=monterey/);
    await page.goto(scope + '?place=unknown');
    const notice = page.getByText('We couldn’t find that place. Choose one below.');
    await expect(notice).toBeVisible();
    await expect(page.getByRole('heading', {level: 1, name: 'Plan a fishing trip'})).toBeVisible();
    await page.getByRole('button', {name: 'Morro Bay', exact: true}).click();
    await expect(page).toHaveURL(/place=morro-bay/);
    await expect(notice).toHaveCount(0);
    await page.goto(scope + '?place=unknown&lang=es');
    await expect(page.getByText('No encontramos ese lugar. Elige uno de la lista.')).toBeVisible();
  });

  test('a fare for a day that is over is marked as past on a withheld draft', async ({page}) => {
    await serveDraftBoats(page);
    const fare = page.locator('a.card[href$="boats/avenger"] small').first();
    await page.clock.setFixedTime(new Date('2026-12-20T07:30:00Z')); // Dec 19, 11:30 pm PT
    await page.goto(scope + 'boats/all');
    await expect(fare).toHaveText('Dec 19, 2026 · 6 hours · $93.42 per adult');
    await page.clock.setFixedTime(new Date('2026-12-20T08:30:00Z')); // Dec 20, 12:30 am PT
    await page.reload();
    await expect(fare).toHaveText('6 hours · $93.42 per adult · Past fare, Dec 19, 2026');
    await page.goto(scope + 'boats/avenger');
    await expect(page.locator('#sample')).toHaveText('Dec 19, 2026 (past)');
    // The order stays, so a shared link keeps its example. Only days that are over are marked.
    await expect(page.locator('.options button small')).toHaveText(['Dec 19 · past', 'Dec 21', 'Dec 18 · past']);
  });
});
