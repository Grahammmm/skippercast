// AGE-5688 (J229): a friend who opens a shared Spearfishing spot sees every notice for those hours on its card, and one tap
// opens their times there. Before, the card named the first one and the others were behind the map's date. On the built
// edition with invented bulletins and no network. Newport Beach's region reads three land zones, so each notice says whose it is.
import {readFile} from 'node:fs/promises';
import type {Page} from '@playwright/test';
import {test, expect, checkA11y} from './fixtures.ts';
import {GUEST_START, serveGuest, sideScroll} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {narrow: {width: 320, height: 568}, phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
/** The shared trip: Dec 18, 10 am to 1 pm PT. The page's clock starts at 6 am. */
const TEN = GUEST_START + 3 * 3600, NOON = TEN + 7200, OPENED = GUEST_START - 3600;
const TRIP_DAY = new Date(GUEST_START * 1000).toLocaleDateString('sv-SE', {timeZone: 'America/Los_Angeles'});
const MONTEREY = {port: 'monterey', region: 'monterey-point-sur', sea: ['PZZ565', 'PZZ576', 'PZZ535'], title: '1 · Monterey State Beach',
  land: {CAZ530: 'Southern Monterey Bay and Big Sur Coast'}, fish: 'kelp-greenling', spot: '~s1-1-71665-2376-x'};
/** Its first entry is inside a mapped restriction. */
const NEWPORT = {port: 'newport-beach', region: 'san-pedro-orange-county', sea: ['PZZ655', 'PZZ745'], title: '1 · Corona del Mar',
  land: {CAZ366: 'Los Angeles County Beaches', CAZ552: 'Orange County Coastal', CAZ043: 'San Diego County Coastal Areas'}, fish: 'kelp-bass', spot: '~s1-1-69260-36283-x'};
type Port = Omit<typeof MONTEREY, 'land'> & {land: Record<string, string>};
const COAST = MONTEREY.land.CAZ530, LIMIT = 'Mapped restriction · check limits', STOP = ' · no dive recommendation.';
const LOBSTER = 'Divers may take spiny lobster by hand only. Choose a finfish for spearfishing.', CRAB = 'Choose another target for spearfishing.';

interface Notice {name: string; from: number; until: number; expires: number}
type Land = Record<string, Notice[]>;
const notice = (name: string, times: Partial<Notice> = {}): Notice => ({name, from: OPENED, until: TEN + 6 * 3600, expires: TEN + 6 * 3600, ...times});
/** What the visitor met: two notices all morning, and the flood warning from noon. */
const THREE = {CAZ530: [notice('Beach Hazards Statement'), notice('Coastal Flood Advisory'), notice('Coastal Flood Warning', {from: NOON})]};

/** Serve a port's region with these land notices, and return the edition's scope. `unread` zones have no check. */
async function serve(page: Page, port: Port, land: Land, {sea = [] as Notice[], unread = [] as string[]} = {}): Promise<string> {
  await page.route('**/*', route => route.abort('blockedbyclient')); // the routes below answer the edition's own files
  const scope = await serveGuest(page), checked = (zone: string) => unread.includes(zone) ? null : OPENED;
  await page.route(`**${scope}data/${port.region}.json`, route => {
    const point = {seaAt: OPENED, windAt: OPENED, hours: Array.from({length: 24}, (_, i) => [GUEST_START + i * 3600, 4, 6, 90, 2, 10, 2, 9, 15000])};
    return route.fulfill({json: {id: port.region, saved: OPENED, buoys: [], tides: {}, points: Object.fromEntries(['monterey-peninsula', 'newport', 'dana-point'].map(id => [id, point])),
      zones: port.sea.map((zone, i) => ({zone, checked: checked(zone), events: i ? [] : sea})),
      shore: Object.entries(port.land).map(([zone, name]) => ({zone, name, checked: checked(zone), events: land[zone] ?? []}))}});
  });
  return scope;
}
const link = (scope: string, port: Port, {lang = 'en', spot = port.spot, fish = port.fish} = {}) =>
  `${scope}?place=${port.port}&view=map&layer=species&lang=${lang}#seeDay:map:Spearfishing:2026-12-18:10:${fish}${spot}`;
const card = (page: Page) => page.locator('#sheet[open]');
const row = (page: Page) => card(page).locator('[data-notices] > summary');
/** What the row says, one line for each part. */
const lines = (page: Page) => row(page).locator('strong,small').allInnerTexts();
async function arrive(page: Page, address: string, port: Port) {
  await page.goto(address);
  await expect(card(page).getByRole('heading', {name: port.title})).toBeVisible();
}

test.describe('arriving at a shared Spearfishing spot', () => {
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
  });

  test('all three notices are on the card, and their times open and close there', async ({page}, info) => {
    const scope = await serve(page, MONTEREY, THREE);
    await arrive(page, link(scope, MONTEREY), MONTEREY);
    await page.screenshot({path: info.outputPath('arrive.png')});
    for (const name of ['Beach Hazards Statement', 'Coastal Flood Advisory', 'Coastal Flood Warning'])
      await expect(card(page).getByText(name).first(), name).toBeInViewport({ratio: 1});
    await expect(row(page)).toBeInViewport({ratio: 1});
    // Worst first, as everywhere in the app. A shared line of zones and hours is said once.
    expect(await lines(page)).toEqual(['Coastal Flood Warning' + STOP, COAST + ' from 12:00 pm', 'Coastal Flood Advisory', 'Beach Hazards Statement', COAST]);
    await expect(card(page).getByRole('heading', {name: 'Set your max depth'})).toBeInViewport({ratio: 1});
    expect(await sideScroll(page)).toBe(false);
    await checkA11y(page, 'guest-dive-notices', info.project.name, '#sheet');

    // A keyboard opens the hours and the zones under the names, on the same card.
    const address = page.url(), pins = await page.locator('#spots').innerHTML(), focus = await page.locator('#chart').getAttribute('data-focus');
    const times = card(page).locator('[data-notices]');
    await expect(times.getByText('During this trip')).toBeHidden();
    await row(page).focus();
    await page.keyboard.press('Enter');
    await expect(times.getByRole('heading', {name: 'During this trip'})).toBeVisible();
    await expect(times).toContainText(/CAZ530\s*Coastal Flood Warning\s*Listed event from Dec 18 at 12:00 pm PT/);
    await expect(times).toContainText('CAZ530 · ' + COAST + ' · Checked');
    await expect(card(page).getByRole('heading', {name: MONTEREY.title})).toBeVisible();
    await page.screenshot({path: info.outputPath('times.png')});
    await checkA11y(page, 'guest-dive-notice-times', info.project.name, '#sheet');
    expect(await sideScroll(page)).toBe(false);

    // The same key closes them. The spot, the focus, the map and the address never left.
    await page.keyboard.press('Enter');
    await expect(times.getByText('During this trip')).toBeHidden();
    await expect(row(page)).toBeFocused();
    await expect(card(page).getByRole('heading', {name: MONTEREY.title})).toBeVisible();
    expect(page.url()).toBe(address);
    expect(await page.locator('#spots').innerHTML()).toBe(pins);
    expect(await page.locator('#chart').getAttribute('data-focus')).toBe(focus);
    await page.screenshot({path: info.outputPath('back.png')});
  });

  test('a restricted spot keeps its limit beside notices from two zones', async ({page}, info) => {
    const flood = 'Coastal Flood Advisory';
    const scope = await serve(page, NEWPORT, {CAZ366: [notice(flood)], CAZ552: [notice(flood, {from: TEN + 3600}), notice('Coastal Flood Warning', {until: TEN + 3600})]});
    // As a messaging app delivers it, with the choices in the query and no fragment.
    await arrive(page, `${scope}?place=newport-beach&view=map&layer=species&lang=en&card=Spearfishing.2026-12-18.10.kelp-bass.${NEWPORT.spot.slice(1)}`, NEWPORT);
    expect(await lines(page)).toEqual(['Coastal Flood Warning' + STOP, 'Orange County Coastal until 11:00 am', flood, 'Los Angeles County Beaches · Orange County Coastal from 11:00 am']);
    await expect(card(page).getByRole('heading', {name: LIMIT})).toBeInViewport({ratio: 1});
    await page.screenshot({path: info.outputPath('restricted.png')});
  });

  for (const [fish, note] of [['lobster', LOBSTER], ['dungeness', CRAB]] as const)
    test(`${fish}: five notices, the limit and the target note all stay`, async ({page}, info) => {
      const port = fish === 'lobster' ? NEWPORT : MONTEREY, five = ['Coastal Flood Warning', 'High Surf Warning', 'Coastal Flood Advisory', 'High Surf Advisory', 'Beach Hazards Statement'];
      // Spread over three zones each notice has a line of its own, the tallest card.
      const [flood, surf, advisory, high, beach] = five.map(name => notice(name)) as [Notice, Notice, Notice, Notice, Notice];
      const scope = await serve(page, port, port === MONTEREY ? {CAZ530: [flood, surf, advisory, high, beach]} :
        {CAZ366: [advisory, surf], CAZ552: [{...advisory, from: TEN + 3600}, flood, beach], CAZ043: [high]});
      await arrive(page, link(scope, port, {fish}), port);
      await page.screenshot({path: info.outputPath('five.png')});
      for (const name of five) await expect(row(page).getByText(name)).toBeInViewport({ratio: 1});
      await expect(card(page).getByRole('heading', {name: fish === 'lobster' ? LIMIT : 'Set your max depth'})).toBeInViewport({ratio: 1});
      await expect(card(page).locator('.score-cap')).toHaveText([note]);
      await expect(card(page).getByRole('link', {name: 'Health closure in the dated guide'})).toHaveCount(fish === 'dungeness' ? 1 : 0);
      expect(await sideScroll(page)).toBe(false);
    });

  test('an expired bulletin asks for a recheck, and one for other hours stays out', async ({page}, info) => {
    const scope = await serve(page, MONTEREY, {CAZ530: [
      // The bulletin ran out before this visit. Its hazard lasts through the trip.
      notice('Coastal Flood Warning', {expires: OPENED - 60}), notice('High Surf Advisory'),
      notice('Wind Advisory', {until: TEN}), notice('High Surf Warning', {from: TEN + 3 * 3600})]});
    await arrive(page, link(scope, MONTEREY), MONTEREY);
    expect(await lines(page)).toEqual(['High Surf Advisory' + STOP, COAST, 'Coastal Flood Warning', COAST + ' (Recheck)', 'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.']);
    await page.screenshot({path: info.outputPath('expired.png')});
    await row(page).click();
    await expect(card(page).getByText(/Bulletin expired Dec 18 at 5:59 am PT/)).toBeVisible();
    // The ones for other hours are named as such.
    await card(page).getByText('Other times & regional notices (2)').click();
    await expect(card(page).locator('.other-alerts')).toContainText(/Wind Advisory[\s\S]*High Surf Warning/);
  });

  test('a marine notice says when the coast was not checked', async ({page}) => {
    const scope = await serve(page, MONTEREY, {}, {sea: [notice('Small Craft Advisory')], unread: ['CAZ530']});
    await arrive(page, link(scope, MONTEREY), MONTEREY);
    expect(await lines(page)).toEqual(['Small Craft Advisory' + STOP, 'Marine waters', 'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.']);
  });

  test('a warning in one coastal zone cannot stand in for a missing check in another', async ({page}, info) => {
    const scope = await serve(page, NEWPORT, {CAZ552: [notice('Coastal Flood Warning')]},
      {sea: [notice('Small Craft Advisory')], unread: ['CAZ366']});
    await arrive(page, link(scope, NEWPORT), NEWPORT);
    expect(await lines(page)).toEqual(['Coastal Flood Warning' + STOP, NEWPORT.land.CAZ552, 'Small Craft Advisory', 'Marine waters',
      'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.']);
    await expect(row(page)).toBeInViewport({ratio: 1});
    await expect(card(page).getByRole('heading', {name: LIMIT})).toBeInViewport({ratio: 1});
    expect(await sideScroll(page)).toBe(false);
    await page.screenshot({path: info.outputPath('partial.png')});
  });

  test('offline the card still names every notice', async ({page, context}, info) => {
    const scope = await serve(page, MONTEREY, THREE);
    await arrive(page, link(scope, MONTEREY), MONTEREY);
    await page.getByRole('button', {name: 'Close'}).click();
    await context.setOffline(true);
    await page.locator('#spots .spot-pin', {hasText: '1'}).click();
    await expect(card(page).locator('.score-cap')).toHaveText('Offline. Recheck conditions before comparing.');
    expect(await lines(page)).toEqual(['Coastal Flood Warning' + STOP, COAST + ' from 12:00 pm', 'Coastal Flood Advisory', 'Beach Hazards Statement', COAST, 'Recheck marine bulletins']);
    await page.screenshot({path: info.outputPath('offline.png')});
    await row(page).click();
    await expect(card(page).getByText('During this trip')).toBeVisible();
  });

  test('without a notice the card stays as it was, with no all-clear', async ({page}, info) => {
    const scope = await serve(page, MONTEREY, {});
    await arrive(page, link(scope, MONTEREY), MONTEREY);
    await expect(card(page).locator('.score-cap')).toHaveText('Set your maximum depth to filter chart readings.');
    await expect(row(page)).toHaveCount(0);
    await expect(card(page)).not.toContainText(/alert|bulletin|clear of|safe/i);
    await page.screenshot({path: info.outputPath('quiet.png')});
  });

  test('reading the notices keeps the depth and distance a diver set', async ({page}) => {
    const scope = await serve(page, MONTEREY, THREE), limits = page.locator('#legend small');
    await page.goto(link(scope, MONTEREY, {spot: ''}));
    // Before its pins are drawn the map only answers "Map still loading."
    await expect(page.locator('#spots .spot-pin')).toBeVisible();
    await page.getByRole('button', {name: 'Dive areas'}).click();
    // The list says the same as each card it leads to.
    await expect(row(page)).toContainText('Coastal Flood Warning');
    await card(page).locator('[data-do="diveDepth"]').click();
    await card(page).locator('[data-do="diveLimit:20"]').click();
    await card(page).locator('[data-do="diveReach:200"]').click();
    await expect(limits).toHaveText('20 ft max · 200 yd');
    await card(page).locator('[data-do="pin:1"]').click();
    const depth = card(page).getByRole('heading', {name: 'No contour within 200 yd at 20 ft or shallower'});
    await expect(depth).toBeVisible();
    await row(page).click();
    await expect(card(page).getByText('During this trip')).toBeVisible();
    await row(page).click();
    await expect(card(page).getByText('During this trip')).toBeHidden();
    await expect(depth).toBeVisible();
    await expect(limits).toHaveText('20 ft max · 200 yd');
    await page.getByRole('button', {name: 'Close'}).click();
    await page.locator('#spots .spot-pin', {hasText: '1'}).click();
    await expect(depth).toBeVisible();
  });

  test('in Spanish the same notices keep their names and hours', async ({page}, info) => {
    const scope = await serve(page, MONTEREY, THREE);
    await page.goto(link(scope, MONTEREY, {lang: 'es'}));
    await expect(row(page)).toBeInViewport({ratio: 1});
    expect(await lines(page)).toEqual(['Aviso de inundación costera · no se da ninguna recomendación de buceo.', COAST + ' desde las 12:00', 'Advertencia de inundación costera',
      'Comunicado de peligros costeros', COAST]);
    await expect(row(page).locator('[lang="en"]').first()).toHaveText(COAST);
    await page.screenshot({path: info.outputPath('spanish.png')});
  });

  for (const lang of ['en', 'es'] as const) {
    const words = lang === 'en' ? {
      unknown: 'Visibility unknown.', noMatch: 'No verified bottom match at this depth point.',
      chart: 'Port forecast; pins show chart details only.', match: 'A survey shows matching bottom at this contour point.',
      rocky: 'Rocky coast', depth: 'Set your maximum depth to filter chart readings.', warning: 'Coastal Flood Warning' + STOP,
    } : {
      unknown: 'Visibilidad desconocida.', noMatch: 'No se ha verificado el tipo de fondo buscado a esta profundidad.',
      chart: 'El pronóstico es del puerto; los puntos solo muestran datos de la carta.', match: 'Un levantamiento confirma el tipo de fondo buscado en este punto de la curva.',
      rocky: 'Costa rocosa', depth: 'Fija tu profundidad máxima para filtrar las mediciones del mapa.',
      warning: 'Aviso de inundación costera · no se da ninguna recomendación de buceo.',
    };
    for (const state of ['no match', 'known match', 'active warning'] as const) {
      test(`dive comparison opening: ${lang}, ${state}`, async ({page}, info) => {
        const warning = state === 'active warning';
        const scope = await serve(page, MONTEREY, warning ? {CAZ530: [notice('Coastal Flood Warning')]} : {});
        const map = (name: string) => new URL(`../dist/client${scope}maps/${MONTEREY.region}${name}.json`, import.meta.url);
        const survey = JSON.parse(await readFile(map('.habitat'), 'utf8'));
        // Keep the actual chart, contours and restrictions; vary only the synthetic rock evidence.
        const {frame: [, , width, height]} = JSON.parse(await readFile(map(''), 'utf8'));
        survey.rock = state === 'known match' ? Array.from({length: Math.ceil(height / 2)}, (_, i) =>
          [0, i * 2, Math.ceil(width / 2), 0]).flat() : [];
        await page.route(`**${scope}maps/${MONTEREY.region}.habitat.json`, route => route.fulfill({json: survey}));
        await page.goto(`${scope}?place=monterey&view=map&layer=species&lang=${lang}#seeDay:map:Spearfishing:${TRIP_DAY}:7:reef-fish`);
        await expect(page.locator('#spots .spot-pin').first()).toBeVisible();
        await page.locator('[data-do="pin:list"]:visible').first().click();
        const cap = card(page).locator('.score-cap');
        if (!warning) await expect(cap.first()).toHaveText(words.depth);
        await card(page).locator('[data-do="diveDepth"]').click();
        await card(page).locator('[data-do="diveLimit:20"]').click();
        const rocky = card(page).locator('[data-do="pin:X"]');
        await expect(rocky).toContainText(words.rocky);
        await page.screenshot({path: info.outputPath('dive-list.png')});
        if (warning) {
          await expect(row(page).locator('strong').first()).toHaveText(words.warning);
          await expect(cap).toHaveCount(0);
        } else {
          await expect.soft(cap.first()).toHaveText(`${words.unknown} ${words.chart}`, {timeout: 1000});
        }
        await rocky.click();
        await expect(card(page).getByRole('heading', {name: new RegExp(`X · ${words.rocky}`)})).toBeVisible();
        await page.screenshot({path: info.outputPath('dive-pin.png')});
        if (warning) {
          await expect(row(page).locator('strong').first()).toHaveText(words.warning);
          await expect(cap).toHaveCount(0);
        } else {
          const missing = state === 'no match';
          await expect(card(page).getByText(missing ? words.noMatch : words.match, {exact: false}).last()).toBeVisible();
          if (!missing) await expect(card(page)).not.toContainText(words.noMatch);
          await expect.soft(cap.first()).toHaveText(`${words.unknown} ${missing ? words.noMatch + ' ' : ''}${words.chart}`, {timeout: 1000});
        }
        expect(await sideScroll(page)).toBe(false);
      });
    }
  }
});
