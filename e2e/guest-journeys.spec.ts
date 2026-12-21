// AGE-5688 (Duet task Grahammmm/duet-hermes#306): the AAA journeys of the guest edition, at phone (390 px) and desktop
// (1440 px) width, so that parallel fixes cannot silently break each other. Each test walks one journey end to end on the
// built edition with a synthetic saved forecast and no network (e2e/guest-edition.ts):
//   1. first visit: the place picker, its modes and ports, and no sideways scroll;
//   2. plan a shore trip: Shore → Morro Bay opens the shore day (breakers, shore conditions, shore rules);
//   3. plan a boat trip: the boat-day planner routes the first leg around mapped boundaries, and with no weather routing
//      the share is blocked ("Comparison only. No schedule or sharing.");
//   4. plan a charter: Charter → Morro Bay says ask the landing, and the fleet leads to the port's boats;
//   5. open a shared link: a boat guide link keeps the party and rental gear; an expired shared boat plan asks to recheck;
//   6. Spanish first screen (?lang=es);
//   7. port page → boat profile;
//   8. the share picture carries the day's warnings.
// Assertions name what a person sees (roles and visible words), not layout, so restyling does not break them.
import {test, expect} from './fixtures.ts';
import {serveGuest, sideScroll} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
const DAY = '2026-12-18';

test.describe('guest AAA journeys', () => {
  let scope = '';
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
    scope = await serveGuest(page);
  });

  test('first visit: choose how and where to fish', async ({page}) => {
    await page.goto(scope);
    await expect(page.getByRole('heading', {level: 1, name: 'Plan a fishing trip'})).toBeVisible();
    await expect(page.getByRole('searchbox', {name: 'Beach, pier, island, town or port'})).toBeVisible();
    const modes = page.getByRole('group', {name: 'Fishing from'});
    for (const mode of ['Shore', 'Spearfishing', 'Boat', 'Charter']) await expect(modes.getByRole('button', {name: mode, exact: true})).toBeVisible();
    await expect(modes.getByRole('button', {name: 'Boat', exact: true})).toHaveAttribute('aria-pressed', 'true');
    for (const port of ['Santa Cruz', 'Monterey', 'Morro Bay', 'Port San Luis']) await expect(page.getByRole('button', {name: port, exact: true})).toBeVisible();
    await expect(page.getByRole('link', {name: 'Terms'})).toBeVisible();
    expect(await sideScroll(page)).toBe(false);
  });

  test('plan a shore trip', async ({page}) => {
    await page.goto(scope);
    await page.getByRole('group', {name: 'Fishing from'}).getByRole('button', {name: 'Shore', exact: true}).click();
    await page.getByRole('button', {name: 'Morro Bay', exact: true}).click();
    await expect(page).toHaveURL(new RegExp(`place=morro-bay.*#seeDay:trip:Shore:${DAY}:`));
    await expect(page.getByRole('heading', {level: 1, name: 'Check the breakers'})).toBeVisible();
    await expect(page.getByRole('heading', {name: 'Shore conditions'})).toBeVisible();
    await expect(page.getByRole('group', {name: 'Departure date'}).getByRole('button', {pressed: true})).toHaveCount(1);
    await expect(page.getByText(/^Dec 18 · Shore · /)).toBeVisible();
    await expect(page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Trip'})).toBeVisible();
    expect(await sideScroll(page)).toBe(false);
  });

  test('plan a boat trip: a routed leg, and no share while weather routing is unavailable', async ({page}) => {
    await page.goto(scope + '?place=morro-bay');
    await page.getByRole('button', {name: /^Plan a boat day/}).click();
    const plan = page.getByRole('dialog', {name: 'Plan a boat day'});
    await expect(plan).toBeVisible();
    await expect(plan.getByRole('combobox', {name: 'Launch'})).toHaveValue(/.+/);
    await expect(plan.getByRole('combobox', {name: 'Back by'})).toBeVisible();
    await expect(plan.getByText('Planning estimate · Not for navigation')).toBeVisible();
    // The first leg is routed clear of the mapped boundaries, and the planner says by how much.
    await expect(plan.getByText(/Offshore start to A adds \d+(\.\d)? nm to keep clear of mapped boundaries\./)).toBeVisible();
    await expect(plan.getByText('No harbor or bar route.', {exact: false})).toBeVisible();
    // The synthetic forecast has no weather-routing feed: the plan is a comparison only and sharing is withheld.
    await expect(plan.getByText('Comparison only. No schedule or sharing.')).toBeVisible();
    await plan.getByRole('button', {name: /^Show .+ on map$/}).click();
    await expect(page.getByRole('main')).toContainText('Not for navigation');
    await page.getByRole('button', {name: 'Share or save map'}).click();
    const blocked = page.getByRole('dialog', {name: 'Comparison only'});
    await expect(blocked).toBeVisible();
    await expect(blocked).toContainText('No schedule or sharing.');
    await expect(blocked).toContainText('Weather routing unavailable');
    await expect(blocked.getByRole('button', {name: /Copy link|^Share /})).toHaveCount(0);
    await expect(blocked.getByRole('button', {name: 'Choose a new departure'})).toBeVisible();
  });

  test('plan a charter: ask the landing, then explore the fleet', async ({page}) => {
    await page.goto(scope);
    await page.getByRole('group', {name: 'Fishing from'}).getByRole('button', {name: 'Charter', exact: true}).click();
    await page.getByRole('button', {name: 'Morro Bay', exact: true}).click();
    await expect(page).toHaveURL(new RegExp(`#seeDay:trip:Charter:${DAY}:`));
    await expect(page.getByRole('heading', {level: 1, name: 'Ask the landing'})).toBeVisible();
    await expect(page.getByRole('heading', {name: 'Before you board'})).toBeVisible();
    await page.getByRole('button', {name: /^Explore the fleet/}).click();
    await expect(page).toHaveURL(/view=port.*#seeDay:port:Charter:/);
    await expect(page.getByRole('link', {name: 'Explore boats in this area'})).toHaveAttribute('href', /boats\/near-morro-bay#from=morro-bay:Charter:/);
  });

  test('open a shared link: the party and gear come back; an expired boat plan asks to recheck', async ({page}) => {
    // A boat guide link as "Share boat" hands it on, with 3 adults and 1 rod rental.
    await page.goto(scope + `boats/endeavor#adults=3&rods=1&from=morro-bay%3ACharter%3A${DAY}%3A7%3Areef-fish`);
    const estimate = page.getByRole('region', {name: 'Trip estimate'});
    await expect(estimate.getByRole('heading', {name: 'Estimate for 3 adults'})).toBeVisible();
    await estimate.getByText('Edit seats & gear').click();
    await expect(page.getByRole('spinbutton', {name: 'Adults'})).toHaveValue('3');
    await expect(page.getByRole('checkbox', {name: /^Rod & reel/})).toBeChecked();
    await expect(page.getByRole('combobox', {name: 'Rod rentals'})).toHaveValue('1');
    await expect(estimate).toContainText('in extras');
    await expect(estimate).toContainText('Confirm seats, fees and changes with the operator.');
    // The way back keeps the same party.
    await expect(page.getByRole('link', {name: /Morro Bay boats/})).toHaveAttribute('href', /adults=3&rods=1/);
    // A shared boat-day plan whose stops no longer hold is never shown as current: it asks to recheck.
    await page.goto(scope + `?place=morro-bay&view=map&layer=species&plan=v1-1465-17-18-CBA-1ec9y1nx-1eb9y1nx-1ed9y1nx#seeDay:map:Boat:${DAY}:7:reef-fish`);
    const recheck = page.getByRole('dialog', {name: 'Recheck the stops'});
    await expect(recheck).toBeVisible();
    await expect(recheck).toContainText('Choose a new plan for the current conditions.');
    await expect(page.getByRole('group', {name: 'Ranked fishing spots'}).getByRole('button')).toHaveCount(0);
  });

  test('Spanish first screen (?lang=es)', async ({page}) => {
    await page.goto(scope + '?lang=es');
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expect(page.getByRole('heading', {level: 1, name: 'Planea una salida de pesca'})).toBeVisible();
    await expect(page.getByRole('searchbox', {name: 'Playa, muelle, isla, ciudad o puerto'})).toBeVisible();
    const modes = page.getByRole('group', {name: '¿Cómo vas a pescar?'});
    await expect(modes.getByRole('button')).toHaveCount(4);
    await expect(modes.getByRole('button', {name: 'Lancha', exact: true})).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', {name: 'English', exact: true})).toBeVisible();
    await expect(page.getByRole('link', {name: 'Términos'})).toBeVisible();
    // No English left on the first screen's headings and controls.
    await expect(page.getByText('Plan a fishing trip')).toHaveCount(0);
    expect(await sideScroll(page)).toBe(false);
  });

  test('port page to a boat profile', async ({page}) => {
    await page.goto(scope + `?place=morro-bay&view=port#seeDay:port:Charter:${DAY}:7:reef-fish`);
    await expect(page.getByRole('heading', {level: 1, name: 'Morro Bay'})).toBeVisible();
    await page.getByRole('link', {name: /^Endeavor See a fishing day/}).click();
    await expect(page).toHaveURL(/boats\/endeavor#from=morro-bay/);
    await expect(page.getByRole('heading', {level: 1, name: 'Endeavor'})).toBeVisible();
    await expect(page.getByRole('region', {name: 'Trip estimate'}).getByRole('heading', {name: /^Estimate for \d+ adults?$/})).toBeVisible();
    await expect(page.getByRole('link', {name: 'Check trips with the operator'})).toHaveAttribute('href', /^https:\/\//);
    await expect(page.getByText('The captain decides whether to sail and where to fish.')).toBeVisible();
    await expect(page.getByRole('link', {name: 'Port forecast'})).toHaveAttribute('href', /place=morro-bay&view=port/);
  });

  test('the share picture carries the day’s warnings', async ({page}) => {
    await page.goto(scope + `?place=morro-bay#seeDay:trip:Boat:${DAY}:7:reef-fish`);
    await page.getByRole('button', {name: 'Share or save trip'}).click();
    const sheet = page.getByRole('dialog', {name: 'Share this trip'});
    await expect(sheet.getByRole('button', {name: 'Copy link'})).toBeVisible();
    await sheet.locator('summary').filter({hasText: 'Share an image'}).click();
    const picture = sheet.getByRole('img', {name: /^Morro Bay\. /});
    await expect(picture).toBeVisible();
    const words = await picture.getAttribute('aria-label') ?? await picture.getAttribute('alt') ?? '';
    // What the picture says, read from its text alternative: the day, the mode, and every warning the Trip screen gives.
    expect(words).toContain('Boat trip');
    expect(words).toContain('Check before you go.');
    expect(words).toContain('Marine alerts need a fresh check.');
    expect(words).toContain('Check local conditions and current rules.');
    await expect(sheet.getByRole('status').filter({hasText: /1080 × 1350 · PNG/})).toBeVisible();
    await expect(sheet.getByRole('button', {name: 'Download PNG'})).toBeEnabled();
  });
});
