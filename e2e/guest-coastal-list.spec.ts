// AGE-5688: what a visitor reads on a Shore or Spearfishing trip when the answer has lost, swapped or damaged one of the
// coastal zones of its region, and when it has them all. tests/test_guest_coastal_list.mjs has the rule for each region.
// On the built edition with invented answers and a fixed clock. No network.
import type {Locator, Page, TestInfo} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, guestEdition, guestOrigin, serveGuest, sideScroll} from './guest-edition.ts';

const REGION = 'santa-cruz-monterey-bay', ZONES = ['CAZ509', 'CAZ529', 'CAZ530'], READ = GUEST_START - 3600;
const FLOOD = {name: 'Coastal Flood Warning', from: READ, until: READ + 3 * 86400, expires: READ + 86400};
const NOT_CHECKED = 'Coastal land alerts not checked. See weather.gov for flood and surf notices.', INCLUDED = 'Coastal land zones included.';
type Row = {zone: string; checked: number | null; events: object[]} | null;
const row = (zone: string, events: object[] = []): Row => ({zone, checked: READ, events});
const all = (events: object[] = []): Row[] => ZONES.map((zone, i) => row(zone, i ? [] : events));
/** Each keeps the first zone, which has the warning. */
const SHORT: Record<string, (list: Row[]) => Row[]> = {
  missing: list => list.slice(0, 2), swapped: list => [...list.slice(0, 2), row('CAZ043')], damaged: list => [...list.slice(0, 2), null],
};

/** Serve the week. `feed.shore` is the coastal list of the next answer. */
async function serve(page: Page, feed: {shore: Row[]}): Promise<string> {
  await page.route('**/*', route => route.abort('blockedbyclient')); // the routes below answer the edition's own files
  const scope = await serveGuest(page), {directory} = await guestEdition(), area = directory.areas.find(a => a.region === REGION)!;
  const point = {windAt: READ, seaAt: READ, second: {windAt: READ, seaAt: READ, missing: []}, hours: Array.from({length: 96}, (_, i) => [READ + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000]), coast: Array.from({length: 96}, (_, i) => [READ + i * 3600, 4, 6, 0])};
  await page.route('**' + scope + 'data/' + REGION + '.json', route => route.fulfill({json: {id: REGION, saved: READ, buoys: [], tides: {}, shore: feed.shore,
    points: Object.fromEntries([area, ...directory.ports.filter(p => p.region === REGION)].map(p => [p.point, point])), zones: area.zones.map(zone => row(zone))}}));
  return scope;
}
const trip = (mode: string) => `?place=santa-cruz#seeDay:trip:${mode}:2026-12-18:10:${mode === 'Shore' ? 'surfperch' : 'reef-fish'}`;
const shot = (page: Page, info: TestInfo, name: string) => page.screenshot({path: info.outputPath(name + '.png'), fullPage: true});
/** Open the alert sheet from Trip. */
async function alerts(page: Page): Promise<Locator> {
  await page.locator('[data-do="warnings"]').first().click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('During this trip');
  return sheet;
}

test('Morro Bay Shore names a matching county flood advisory and shows uncertainty in an older pack', async ({page}) => {
  const t = (iso: string) => Date.parse(iso) / 1000;
  const beforeTrip = t('2026-12-30T19:55:00Z');
  const site = await guestOrigin(beforeTrip * 1000);
  try {
    let county=false;
    site.forecast = pack => ({...pack, shore: [{zone: 'CAZ340', checked: pack.saved, events: [{
      name: 'High Surf Warning', from: t('2026-12-30T11:00:00Z'), until: t('2027-01-02T22:00:00Z'), expires: t('2027-01-02T22:00:00Z'),
    }]}], county:county?[{zone:'CAC079',checked:pack.saved,events:[{
      name:'Flood Advisory',from:beforeTrip-3600,until:beforeTrip+8*3600,expires:beforeTrip+8*3600,
      shape:[[[[-121,35],[-120,35],[-120,36],[-121,36],[-121,35]]]],
    }]}]:undefined});
    await page.route(site.origin + '/**', route => route.continue());
    await page.clock.setFixedTime(new Date(beforeTrip * 1000));
    for (const [lang, prefix, incomplete] of [
      ['en', 'Coastal land zones included.', 'Warnings may be incomplete.'],
      ['es', 'Incluye las zonas costeras en tierra.', 'Puede que falten alertas.'],
    ]) {
      await page.goto(`${site.origin}${site.scope}?place=morro-bay&lang=${lang}#seeDay:trip:Shore:2026-12-30:13:surfperch`);
      await page.locator('[data-style="Shore"] [data-do="warnings"]').click();
      const sheet = page.getByRole('dialog');
      await expect(sheet).toContainText('CAZ340');
      await expect(sheet).not.toContainText('CAC079');
      if (lang === 'en') await expect(sheet).toContainText('High Surf Warning');
      await expect(sheet.locator('.caption').filter({hasText: prefix})).toBeVisible();
      await expect(sheet).toContainText(incomplete);
    }
    county=true;
    await page.goto('about:blank');
    await page.goto(`${site.origin}${site.scope}?place=morro-bay&lang=en#seeDay:trip:Shore:2026-12-30:13:surfperch`);
    await page.locator('[data-style="Shore"] [data-do="warnings"]').click();
    const sheet=page.getByRole('dialog');
    await expect(sheet.getByText('Flood Advisory',{exact:true})).toBeVisible();
    await expect(sheet).toContainText('CAC079');
  } finally { await site.close(); }
});

test('Dive comfort stays at 1/10 with its reason when only the check of a named notice lapses', async ({page}, info) => {
  const ADVISORY = {...FLOOD, name: 'Coastal Flood Advisory'}, unchecked = (list: Row[]) => list.map(z => z && {...z, checked: null});
  const feed = {shore: all([ADVISORY])}, scope = await serve(page, feed), tile = page.locator('.score[data-do="comfort"]'), card = page.locator('[data-style="Spearfishing"]');
  const visit = async (shore: Row[]) => { feed.shore = shore; await page.goto('about:blank'); await page.goto(scope + trip('Spearfishing')); await expect(card).toBeVisible(); };
  await visit(all([ADVISORY]));
  await expect(tile).toContainText('1/10');
  await expect(card).not.toContainText('Recheck marine bulletins');
  await shot(page, info, 'dive-checked');
  await visit(unchecked(all([ADVISORY])));
  await expect(page.locator('.decision')).toContainText('Coastal Flood Advisory');
  await expect(card).toContainText('Recheck marine bulletins');
  await shot(page, info, 'dive-lapsed');
  await expect(tile).toContainText('1/10');
  await tile.click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.locator('[data-why]').first()).toHaveText('A marine alert (Coastal Flood Advisory) sets this to 1/10. Marine alerts need a fresh check. Check the Coastal Flood Advisory and watch the entry with your buddy.');
  await expect(sheet).toContainText('Dive comfort 1/10');
  await page.screenshot({path: info.outputPath('dive-lapsed-reason.png')});
  expect(await sideScroll(page)).toBe(false);
  // Without a notice an unchecked dive keeps its own limit.
  await visit(unchecked(all()));
  await expect(tile).toContainText('3/10');
  await expect(card).toContainText('Check marine bulletins');
});

for (const mode of ['Shore', 'Spearfishing']) test.describe(mode, () => {
  const card = (page: Page) => page.locator(`[data-style="${mode}"]`);

  test(`${mode}: with every coastal zone the trip is checked, and a warning is shown as current`, async ({page}, info) => {
    const feed = {shore: all().reverse()}, scope = await serve(page, feed);
    await page.goto(scope + trip(mode));
    await expect(card(page)).toBeVisible();
    await expect(page.getByText(/not checked|Check marine bulletins|Recheck marine bulletins/)).toHaveCount(0);
    await shot(page, info, 'full');
    feed.shore = all([FLOOD]);
    await page.goto('about:blank');
    await page.goto(scope + trip(mode));
    await expect(card(page).locator('[data-do="warnings"]')).toContainText('Coastal Flood Warning');
    await expect(card(page)).not.toContainText('Recheck marine bulletins');
    const sheet = await alerts(page);
    await expect(sheet).toContainText(INCLUDED);
    await expect(sheet).not.toContainText('need a fresh check');
    await shot(page, info, 'full-warning');
  });

  for (const [why, edit] of Object.entries(SHORT)) test(`${mode}: with a coastal zone ${why} the trip asks for a check and keeps the warning`, async ({page}, info) => {
    const feed = {shore: edit(all())}, scope = await serve(page, feed);
    await page.goto(scope + trip(mode));
    await expect(card(page)).toContainText('Check marine bulletins');
    if (mode === 'Shore') await expect(page.locator('.decision')).toContainText('Coastal flood and surf alerts were not checked.');
    let sheet = await alerts(page);
    await expect(sheet).toContainText('Marine bulletins need a fresh check.');
    await expect(sheet).toContainText(NOT_CHECKED);
    await expect(sheet).not.toContainText('No listed alert overlaps this window.');
    await shot(page, info, why);
    feed.shore = edit(all([FLOOD]));
    await page.goto('about:blank');
    await page.goto(scope + trip(mode));
    await expect(page.locator('.decision')).toContainText('Coastal Flood Warning');
    await expect(card(page).locator('[data-do="warnings"]')).toContainText('Coastal Flood Warning');
    await expect(card(page)).toContainText('Recheck marine bulletins');
    expect(await sideScroll(page)).toBe(false);
    sheet = await alerts(page);
    await expect(sheet).toContainText('Coastal Flood Warning');
    await expect(sheet).toContainText(NOT_CHECKED);
    await shot(page, info, why + '-warning');
    // The next visit gets the whole list.
    feed.shore = all();
    await page.goto('about:blank');
    await page.goto(scope + trip(mode));
    await expect(card(page)).toBeVisible();
    await expect(page.getByText(/not checked|Check marine bulletins|Coastal Flood Warning/)).toHaveCount(0);
  });

  test(`${mode}: an open trip keeps the warning through a wrong zone or a false time, and the next full answer settles it`, async ({page}) => {
    const feed = {shore: all([FLOOD])}, scope = await serve(page, feed), at = (list: Row[], checked: number) => list.map(z => z && {...z, checked});
    await page.goto(scope + trip(mode));
    await expect(card(page).locator('[data-do="warnings"]')).toContainText('Coastal Flood Warning');
    let now = READ;
    // Each answer has the same weather time.
    const recheck = async (shore: (now: number) => Row[]) => {
      await page.clock.setFixedTime(new Date((now += 600) * 1000));
      feed.shore = shore(now);
      const answered = page.waitForResponse(reply => reply.url().endsWith(REGION + '.json'));
      await page.locator('[data-do="settings"]').first().click();
      await page.getByRole('dialog').locator('[data-do="refresh"]').click();
      await answered;
    };
    for (const first of [{zone: 'CAZ043'}, {checked: READ + 86400}, {checked: 'today' as unknown as number}]) {
      await recheck(now => at(all([FLOOD]), now - 60));
      await expect(card(page)).not.toContainText('Recheck marine bulletins');
      await expect(card(page).locator('[data-do="warnings"]')).toContainText('Coastal Flood Warning');
      await recheck(now => { const [one, ...rest] = at(all(), now - 60); return [{...one!, ...first}, ...rest]; });
      await expect(card(page)).toContainText('Recheck marine bulletins');
      await expect(page.locator('.decision')).toContainText('Coastal Flood Warning');
      await recheck(now => at(all(), now - 60));
      await expect(page.getByText(/not checked|Check marine bulletins|Recheck marine bulletins|Coastal Flood Warning/)).toHaveCount(0);
      await expect(card(page)).toBeVisible();
    }
  });
});
