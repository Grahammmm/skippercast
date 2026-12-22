// AGE-5688 (Duet task Grahammmm/duet-hermes#452): a guest who mistypes a place, picks a town outside the forecast area
// or opens the rules from a species page always has a way on. On the built edition, with no network.
import {join} from 'node:path';
import {test, expect} from './fixtures.ts';
import {serveGuest, sideScroll} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};

test.describe('guest place help', () => {
  let scope = '';
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
    scope = await serveGuest(page);
  });

  test('a typo offers the nearest names and they open', async ({page}) => {
    await page.goto(scope + '?view=places');
    const search = page.locator('#search'), close = page.locator('.empty .coast-results .row');
    for (const [typo, name] of [['montery', 'Monterey'], ['san deigo', 'San Diego']]) {
      await search.fill(typo);
      await expect(page.getByText('Did you mean one of these?')).toBeVisible();
      await expect(close.first().locator('strong')).toHaveText(name);
      await expect(close.first().locator('small')).toHaveText('Port');
    }
    expect(await sideScroll(page)).toBe(false);
    await close.first().click();
    await expect(page).toHaveURL(/place=san-diego/);

    await page.goto(scope + '?view=places');
    await search.fill('pismo beech');
    await close.first().click();
    await expect(page.getByRole('heading', {level: 1, name: 'Pismo Beach', exact: true})).toBeVisible();
  });

  test('a closed pier keeps its closure label as a suggestion', async ({page}) => {
    await page.goto(scope + '?view=places');
    const search = page.locator('#search');
    for (const [name, typo, id, label] of [['avila pier', 'avila peir', 'Avila Pier', 'Listed closed'],
      ['ocean beach pier', 'ocean beach peir', 'Ocean Beach Pier', 'Pier closed'], ['ventura pier', 'ventura peir', 'Ventura Pier', 'Closure notice']]) {
      for (const query of [name, typo]) {
        await search.fill(query);
        const row = page.locator('.coast-results a.row').filter({has: page.locator('strong', {hasText: new RegExp('^' + id + '$')})});
        await expect(row.locator('small'), query).toContainText(label);
      }
      await expect(page.getByText('Did you mean one of these?')).toBeVisible();
    }
  });

  test('a real match and a word like nothing on the coast get no guesses', async ({page}) => {
    await page.goto(scope + '?view=places');
    await page.locator('#search').fill('monterey');
    await expect(page.locator('.coast-results').getByText('Monterey', {exact: true}).first()).toBeVisible();
    await expect(page.getByText('Did you mean one of these?')).toHaveCount(0);
    await page.locator('#search').fill('xyzzyqq');
    await expect(page.getByRole('heading', {name: 'No matching place'})).toBeVisible();
    await expect(page.getByText('Did you mean one of these?')).toHaveCount(0);
  });

  test('San Francisco leads to the nearest covered pier, beach and port', async ({page}) => {
    await page.goto(scope + '#coast:g277593');
    await expect(page.getByText('This place is outside our coastal forecast area.')).toBeVisible();
    const rows = page.locator('#water-plan a.row');
    await expect(rows.locator('strong')).toHaveText(['Agua Vista Pier', 'Ocean Beach', 'Pillar Point']);
    expect(await sideScroll(page)).toBe(false);
    await rows.nth(1).click();
    await expect(page.getByRole('heading', {level: 1, name: 'Ocean Beach'})).toBeVisible();
    await expect(page.getByText('This place is outside our coastal forecast area.')).toHaveCount(0);
    await page.goBack();
    await rows.nth(2).click();
    await expect(page).toHaveURL(/place=pillar-point/);
  });

  test('a species page names its rules link for what it opens', async ({page}) => {
    // The shared fixture answers one-word addresses with the app; the Worker serves this one from its own file.
    await page.route('**' + scope + 'rules', route => route.fulfill({contentType: 'text/html',
      path: join(import.meta.dirname, '..', 'dist/client', scope, 'rules.html')}));
    await page.goto(scope + 'species/lingcod');
    await page.getByRole('link', {name: 'Official rules'}).click();
    await expect(page.getByRole('heading', {level: 1, name: 'Check current rules'})).toBeVisible();
    await expect(page.getByRole('link', {name: 'California ocean rules'})).toHaveAttribute('href', 'https://wildlife.ca.gov/Fishing/Ocean');
  });
});
