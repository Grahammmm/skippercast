// Profiles applied across the app (FE-30, docs/plans/front-end/dev-plan.md; design § 8): the
// Boat / Shore / Spear switch changes the Chart's reef marks, the target menu (shared by the
// Chart and the terrain) and the terrain's species and depth limit; the link's ?profile= and
// Fish's ?mode= win over the stored profile. The coast data bridge is held open, so the terrain
// mounts and waits; marks come from the committed Morro Bay atlas. FE-54: the menu groups the
// search plans, the profile's own species and the coast targets, and its search field narrows it.
// CI6-02: each option reads its state from region data, and the region's unavailable targets list disabled.
import {readFileSync} from 'node:fs';
import type {Locator, Page} from '@playwright/test';
import {expect, test} from './fixtures.ts';

const TINY = readFileSync(new URL('../tests/fixtures/basemap/tiny.pmtiles', import.meta.url));
const ARCHIVE = 'tiles/basemap/ca-coast-fixture.pmtiles';
const VIEW = '35.164314,-120.843179,12';

test.beforeEach(async ({page, v2: _v2}) => {
  await page.addInitScript(() => { try { localStorage.setItem('skippercast-profile-v1', 'boat'); } catch { /* storage blocked */ } });
  await page.route('**/feeds/tiles/basemap/manifest.json', route => route.fulfill({json: {schema_version: 1, key: ARCHIVE}}));
  await page.route(`**/feeds/${ARCHIVE}`, route => {
    const range = /bytes=(\d+)-(\d+)/.exec(route.request().headers().range ?? '');
    if (!range) return route.fulfill({body: TINY, headers: {'Accept-Ranges': 'bytes'}});
    const start = Number(range[1]), end = Math.min(Number(range[2]), TINY.length - 1);
    return route.fulfill({status: 206, body: TINY.subarray(start, end + 1),
      headers: {'Content-Range': `bytes ${start}-${end}/${TINY.length}`, 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream'}});
  });
  await page.route(/\/(?:api\/coast|coast-data)\//, () => { /* never answered */ });
});

const profileChip = (page: Page, name: string) => page.locator('[aria-label="Profile"] button', {hasText: name});
const params = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);
/** The target menu's selectable values in order; on a phone it sits at the end of the brief sheet. */
async function targets(page: Page): Promise<string[]> {
  const select = page.locator('label:has-text("Target") select');
  return select.locator('option:not([disabled])').evaluateAll(options => options.map(o => (o as HTMLOptionElement).value));
}
/** CI6-02: the region's unavailable targets, which a picker lists but cannot select. */
const unavailable = (select: Locator) => select.locator('option[disabled]').evaluateAll(options => options.map(o => (o as HTMLOptionElement).value));
/** CI6-02: what each option reads, name then state, keyed by value. */
const optionTexts = (select: Locator) => select.locator('option').evaluateAll(options => Object.fromEntries(options.map(o => [(o as HTMLOptionElement).value, o.textContent])));
const marks = async (page: Page) => Number(await page.locator('.app-chart').getAttribute('data-marks'));

test('target plan follows the selector from Conditions and keeps its source text', async ({page, v2}) => {
  await v2.open('app', {region: 'morro-bay', profile: 'boat', target: 'halibut', view: 'conditions'});
  if (page.viewportSize()!.width < 1024) await page.locator('.ui-sheet-handle').press('End');
  const link = page.locator('.app-conditions-notes').getByRole('link', {name: /Plan for .*halibut/i});
  await expect(link).toHaveAttribute('href', /view=plan/);
  await link.click();
  const plan = page.locator('.app-plan');
  await expect(plan.getByRole('heading', {level: 2})).toHaveText('California halibut');
  await expect(plan.getByRole('heading', {name: 'What to search for'})).toBeVisible();
  const index = JSON.parse(readFileSync(new URL('../dist/regions/morro-bay/search-plan-index.json', import.meta.url), 'utf8'));
  await expect(plan).toContainText(index.profiles.halibut.search_for);
  await expect(plan.getByRole('heading', {level: 2})).toBeFocused();
  await page.locator('label:has-text("Target") select').first().selectOption('reef');
  await expect(plan.getByRole('heading', {level: 2})).toHaveText('Lingcod & rockfish');
  await expect(plan.locator('.app-plan-rules')).toContainText('Lingcod & rockfish');
  await v2.a11y('target-plan');
  await page.locator('[data-view="conditions"]').filter({visible: true}).first().click();
  await expect(page.locator('.app-conditions-notes').getByRole('link', {name: 'Plan for Lingcod & rockfish'})).toBeVisible();
});

test('linked unresearched target shows the region reason and rules without a search plan', async ({page, v2}) => {
  await v2.open('app', {region: 'morro-bay', profile: 'boat', target: 'lobster', view: 'plan'});
  const plan = page.locator('.app-plan');
  const data = JSON.parse(readFileSync(new URL('../dist/regions/morro-bay/region.json', import.meta.url), 'utf8'));
  await expect(plan).toContainText(data.map.unavailable_targets.lobster);
  await expect(plan.getByRole('heading', {name: 'Rules', exact: true})).toBeVisible();
  await expect(plan.getByRole('heading', {name: 'What to search for'})).toHaveCount(0);
  await expect(plan).not.toContainText(/\b(?:prohibit|illegal|not allowed)\b/i);
  await v2.a11y('unresearched-target-plan');
});

for (const lang of ['en', 'es']) test(`AGE-9231: complete guest Plan limits fit a phone (${lang})`, async ({page, v2}) => {
  await page.clock.setFixedTime(new Date('2026-12-26T20:00:00Z'));
  for (const [region, target, area] of [['monterey-point-sur', 'halibut', 'Central'], ['san-diego', 'sand-bass', 'Southern']]) {
    const {species} = JSON.parse(readFileSync(new URL(`../dist/regions/${region}/regulations-startup.json`, import.meta.url), 'utf8'));
    await v2.open('app', {region, profile: 'boat', target, view: 'plan', lang}, 'phone');
    const rules = page.locator('.app-plan-rules');
    for (const text of [species[target].bag, species[target].size]) {
      const line = rules.getByText(text, {exact: true});
      await expect(line).toBeVisible();
      await line.scrollIntoViewIfNeeded();
      await expect(line).toBeInViewport({ratio: 1});
      expect(await line.evaluate(e => {
        const range = document.createRange();
        range.selectNodeContents(e);
        const box = e.getBoundingClientRect();
        return [...range.getClientRects()].every(r => r.left >= 0 && r.right <= innerWidth && r.bottom <= box.bottom + 1);
      })).toBe(true);
      if (lang === 'es') await expect(line).toHaveAttribute('lang', 'en');
    }
    if (lang === 'es') await expect(rules.getByText('El texto de las reglas se muestra tal como se publica, en inglés.')).toBeVisible();
    await expect(rules).not.toContainText('exceptions below');
    await expect(rules.getByRole('link')).toHaveAttribute('href', `https://wildlife.ca.gov/Fishing/Ocean/Regulations/Fishing-Map/${area}`);
  }
});

test('AGE-9362: the December SF boat plans link to the official conflict source at phone width', async ({page, v2}) => {
  await page.clock.setFixedTime(new Date('2026-12-26T20:05:32Z'));
  for (const region of ['bodega-point-reyes', 'point-arena-bodega', 'point-reyes-pigeon']) {
    for (const [lang, label, reason] of [['en', 'Check rules', /California and federal guidance differ/], ['es', 'Revisa las reglas', /California y las federales difieren/]] as const) {
      await v2.open('app', {region, profile: 'boat', target: 'reef', view: 'plan', lang}, 'phone');
      const rules = page.locator('.app-plan-rules');
      await expect(rules).toBeVisible();
      await expect(rules.locator('.app-mark-regs-badge')).toHaveText(label);
      await expect(rules).toContainText(reason);
      await expect(rules.getByRole('link')).toHaveAttribute('href', 'https://www.govinfo.gov/content/pkg/FR-2026-06-23/pdf/2026-12566.pdf');
      await expect(rules).not.toContainText(/\b(?:Open|All depths|Verified|Abierto|Todas las profundidades|Verificado)\b/);
    }
  }
});

test('AGE-9362: January boat calendar shows a separate cabezon and kelp greenling notice at phone width', async ({page, v2}) => {
  await page.clock.setFixedTime(new Date('2027-01-01T20:00:00Z'));
  for (const [lang, month, label, reason] of [['en', 'Jan', 'Check rules', /cabezon and kelp greenling/], ['es', 'ene', 'Revisa las reglas', /cabezón y la linga de algas/]] as const) {
    await v2.open('app', {region: 'bodega-point-reyes', profile: 'boat', target: 'reef', view: 'conditions', lang}, 'phone');
    const january = page.locator('.app-season li').first();
    await expect(january).toBeVisible();
    await expect(january.locator('span').first()).toHaveText(month);
    const review = january.locator('.app-season-review');
    await expect(review.getByText(label, {exact: true})).toBeVisible();
    await expect(review).toContainText(reason);
    await expect(review.getByRole('link')).toHaveAttribute('href', 'https://fgc.ca.gov/Regulations/2027-New-and-Proposed');
  }
});

test('Shore hides reef marks and lists surfperch first on the Chart and in the terrain; Spear keeps marks within 60 ft', async ({page, pageErrors, v2}) => {
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', target: 'lingcod', view: VIEW});
  const chart = page.locator('.app-chart');
  await expect(chart).toHaveAttribute('data-marks', /^[1-9]\d*$/);
  const boat = await marks(page);

  await profileChip(page, 'Shore').click();
  await expect.poll(() => params(page).profile).toBe('shore');
  expect(params(page).target, 'the switch drops the boat target').toBeUndefined();
  await expect(chart).toHaveAttribute('data-marks', '0');
  await expect.poll(() => targets(page)).toEqual(expect.arrayContaining(['surfperch']));
  expect((await targets(page))[0]).toBe('surfperch');

  await page.getByRole('group', {name: 'Map presentation'}).getByRole('button', {name: '3D', exact: true}).click();
  await expect(page.locator('.app-terrain')).toBeVisible();
  expect((await targets(page))[0], 'the one menu serves the terrain too').toBe('surfperch');
  await page.getByRole('group', {name: 'Map presentation'}).getByRole('button', {name: 'Chart', exact: true}).click();

  // Spear with the same reef target: only marks whose nearby depths stay within 60 ft.
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', profile: 'spear', target: 'lingcod', view: VIEW});
  await expect(chart).toHaveAttribute('data-marks', /^\d+$/);
  await expect.poll(() => marks(page)).toBeLessThan(boat);
  await expect(page.locator('label:has-text("Target") select'), 'the link\'s target stays chosen').toHaveValue('lingcod');
  expect(pageErrors).toEqual([]);
});

test('?profile= and Fish ?mode= win over the stored profile; an unsupported target stays explicit', async ({page, pageErrors, v2}) => {
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', mode: 'shore'});
  await expect(profileChip(page, 'Shore')).toHaveAttribute('aria-pressed', 'true');
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', profile: 'spear', mode: 'shore'});
  await expect(profileChip(page, 'Spear')).toHaveAttribute('aria-pressed', 'true');
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', profile: 'shore', target: 'yellowtail'});
  await expect.poll(() => targets(page)).toEqual(['yellowtail', 'surfperch', 'halibut']);
  await expect.poll(() => unavailable(page.locator('label:has-text("Target") select')), 'listed, not selectable').toEqual(['lobster']);
  await expect(page.locator('label:has-text("Target") select option[value="yellowtail"]'), 'Shore has no plan for it here').toHaveText('Yellowtail · not researched in this region');
  await expect(page.locator('label:has-text("Target") select')).toHaveValue('yellowtail');
  expect(params(page).target).toBe('yellowtail');
  expect(pageErrors).toEqual([]);
});

test('the target menu groups plans by method and coast targets, and search narrows it (FE-54)', async ({page, pageErrors, v2}) => {
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', profile: 'boat', target: 'lingcod'});
  const select = page.locator('label:has-text("Target") select');
  const groups = () => select.locator('optgroup').evaluateAll(gs => gs.map(g => [(g as HTMLOptGroupElement).label, [...(g as HTMLOptGroupElement).children].map(o => (o as HTMLOptionElement).value)]));
  await expect.poll(groups).toEqual([
    ['Boat targets', ['lingcod']],
    ['Search plans · Boat', ['reef', 'halibut', 'salmon', 'albacore', 'bluefin', 'dungeness']],
    ['Coast habitat targets', ['rockfish-reef', 'gopher-rockfish', 'cabezon-shallow-reef']],
    ['Other targets', ['lobster']],
  ]);
  // CI6-02: each target reads its state beside its name, in the command bar and in the rail's Look for
  // (shown in the phone's sheet only, the same menu); the region's unavailable target is listed, never selectable.
  const states = {
    lingcod: 'Lingcod · ranked by mapped habitat',
    reef: 'Lingcod & rockfish · ranked by mapped habitat',
    halibut: 'California halibut · search plan only',
    salmon: 'Chinook salmon · search plan only',
    albacore: 'Albacore tuna · search plan only',
    bluefin: 'Pacific bluefin tuna · search plan only',
    dungeness: 'Dungeness crab · search plan only',
    'rockfish-reef': 'Reef rockfish · ranked by mapped habitat',
    'gopher-rockfish': 'Gopher rockfish · ranked by mapped habitat',
    'cabezon-shallow-reef': 'Cabezon · ranked by mapped habitat',
    lobster: 'Lobster · not researched in this region',
  };
  const lookFor = page.locator('.app-rail-look select');
  await expect.poll(() => optionTexts(select)).toEqual(states);
  expect(await unavailable(select)).toEqual(['lobster']);
  await page.getByRole('searchbox', {name: 'Find a target'}).fill('salm');
  await expect.poll(() => targets(page)).toEqual(['lingcod', 'salmon']);
  expect(await unavailable(select), 'search narrows the unavailable targets too').toEqual([]);
  await expect(select, 'the chosen target stays listed and chosen').toHaveValue('lingcod');
  await select.selectOption('salmon');
  await expect.poll(() => params(page).target).toBe('salmon');
  await page.getByRole('searchbox', {name: 'Find a target'}).fill('');
  await expect.poll(async () => (await targets(page)).length).toBe(10);
  expect(await unavailable(select)).toEqual(['lobster']);
  await expect(select.locator('option[value="salmon"]')).toHaveText('Chinook salmon · search plan only');
  // The rail's Look for lists the same menu (mounted in the phone's Layers sheet; hidden on a computer).
  if (page.viewportSize()!.width < 1024) {
    // RF1935-4: leave target editing before reaching chrome behind the expanded sheet.
    await page.getByRole('searchbox', {name: 'Find a target'}).press('Tab');
    await page.getByRole('button', {name: 'Layers'}).click();
  }
  await expect.poll(() => optionTexts(lookFor)).toEqual(states);
  expect(await unavailable(lookFor)).toEqual(['lobster']);
  await expect(lookFor, 'both pickers follow the one ?target=').toHaveValue('salmon');
  if (page.viewportSize()!.width < 1024) {
    // AGE-2481: the sheet shows the chosen target's name and state on two lines inside the box (one line clipped them),
    // and the transparent select lies over the whole box, so a tap anywhere on it opens the list.
    const face = await page.locator('.app-rail-look .app-rail-pick').evaluate(pick => {
      const box = (e: Element) => e.getBoundingClientRect(), f = pick.querySelector('.app-rail-face')!, s = pick.querySelector('select')!;
      const lines = [...f.querySelectorAll('b, small')];
      return {
        words: lines.map(e => e.textContent), covered: ['left', 'top', 'right', 'bottom'].every(k => Math.abs(box(s)[k as 'left'] - box(f)[k as 'left']) < 1),
        inside: lines.every(e => e.scrollWidth <= e.clientWidth && box(e).right <= box(f).right && box(e).bottom <= box(f).bottom) && box(f).right <= innerWidth,
      };
    });
    expect(face).toEqual({words: ['Chinook salmon', 'search plan only'], covered: true, inside: true});
  }
  expect(pageErrors).toEqual([]);
});
