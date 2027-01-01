// AGE-5688: a guest who opens a score reads why this trip has it, comfort first, with the rules one closed disclosure below.
// The built guest edition with an invented rough morning. The readings are made up.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, serveGuest, sideScroll} from './guest-edition.ts';

const TRIP = '?place=morro-bay&view=trip#seeDay:trip:Boat:2026-12-18:7:reef-fish';
const COMFORT = 'At 8 am, NOAA forecasts waves from the northwest every 12 seconds. With seas of 6.6 ft and gusts of 18 kt, the ride should feel rough.';
type Row = [wind: number, gust: number | null, seas: number];
const ROUGH: Row[] = [[9, 14, 6.1], [10, 16, 6.6], [11, 18, 6.4]], QUIET: Row[] = [[4, 6, 2], [4, 6, 2], [4, 6, 2]];

/** Serve the edition with these three hours, both zones checked, and `models` read. */
async function serve(page: Page, rows: Row[], models: 'both' | 'NOAA' = 'both', warning: string | null = null, start = GUEST_START, read = start - 3600): Promise<string> {
  const scope = await serveGuest(page, {warning});
  if (start !== GUEST_START) await page.clock.setFixedTime(new Date(read * 1000));
  // The file dates the peak gust of an hour at its end. A last row holds the gust of the last hour, and nothing else.
  const hours = [...rows, [null, null, null]].map(([wind, , seas], i) => [start + i * 3600, wind, rows[i - 1]?.[1] ?? null, 310, seas, 12, 1, 9, 20000]), at = rows.map((_, i) => start + i * 3600);
  const point = {seaAt: read, windAt: read, hours, waveFrom: at.map(t => [t, 300]),
    second: models === 'both' ? {seaAt: read, windAt: read, missing: [], coast: []} : {seaAt: null, windAt: null, missing: at, coast: at}};
  const events = warning ? [{name: warning, from: read - 3600, until: start + 43200, expires: start + 43200}] : [];
  await page.route('**/data/morro-bay.json', route => route.fulfill({json: {id: 'morro-bay', saved: read, points: {central: point, north: point, south: point}, buoys: [], tides: {},
    zones: ['PZZ645', 'PZZ670'].map(zone => ({zone, checked: read, events})), shore: [{zone: 'CAZ340', checked: read, events: []}],
    county: [{zone: 'CAC079', checked: read, events: []}]}}));
  return scope;
}
const sizes = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}} as const;
test.beforeEach(async ({page}, info) => page.setViewportSize(sizes[info.project.name as keyof typeof sizes] ?? sizes.phone));

test('a noon return labels a stronger following hour without counting it in the boat plan', async ({page}, info) => {
  // Increasing seas put the roughest reading at the selected return.
  const scope = await serve(page, [...QUIET, [9, 14, 3], [10, 22.3, 4], [12, 25.8, 12.1], [12, 18, 13],
    [12, 18.02, 14], [12, null, 15]], 'both', 'Small Craft Advisory');
  for (const lang of info.project.name === 'phone' ? ['en', 'es'] : ['en']) {
    const es = lang === 'es', gust = es ? 'ráfagas de' : 'gusts of';
    const late = /Si te retrasas|If you run late/;
    const interval = (hour: number) => es
      ? `hora que termina a las ${hour}:00 PT. El pronóstico por hora muestra la hora que empieza entonces.`
      : `hour ending at ${hour === 12 ? 12 : hour - 12}:00 pm PT. Hourly shows the hour starting then.`;
    await page.goto(scope + TRIP.replace('#', `&lang=${lang}#`).replace(':7:', ':10:'));
    await page.getByRole('button', {name: es ? /^Planea un día en lancha/ : /^Plan a boat day/}).click();
    const dialog = page.getByRole('dialog'), back = dialog.locator('select[name=back]');
    await back.selectOption('12');
    const caution = dialog.locator('.score-cap').first();
    await expect(caution).toContainText(es ? 'Solo para comparar. Sin horario ni opción de compartir. Advertencia para embarcaciones pequeñas.'
      : 'Comparison only. No schedule or sharing. Small Craft Advisory.');
    await expect(caution).toContainText(`${gust} 22.3 kt`);
    await expect(caution).toContainText(`${interval(12)} ${es ? 'Si te retrasas, las ráfagas podrían alcanzar los 25.8 kt durante esa hora.'
      : 'If you run late, gusts could reach 25.8 kt in that hour.'}`);
    // Lower next gust, a difference too small to display, then no next gust.
    for (const [hour, speed] of [[13, 25.8], [14, 18], [15, 18]]) {
      await back.selectOption(String(hour));
      await expect(caution).toContainText(interval(hour));
      await expect(caution).toContainText(`${gust} ${speed} kt`);
      await expect(caution).not.toContainText(late);
    }
    await expect(dialog.locator('[data-share-route]')).toHaveCount(0);
    expect(await sideScroll(page)).toBe(false);
  }
});

test('Boat Trip explains the sustained wind limit before opening Comfort', async ({page}, info) => {
  const es = info.project.name === 'laptop', lang = es ? 'es' : 'en';
  const visit = async (wind: number) => {
    const scope = await serve(page, [[wind, 11, 2], [wind, 11, 2], [wind, 11, 2]]);
    await page.goto(scope + TRIP.replace('#', `&lang=${lang}#`));
  };
  const why = page.locator('.decision [data-do=warnings]'), comfort = page.locator('.decision [data-do=comfort]');
  const sheet = page.getByRole('dialog');
  const reason = es ? 'El viento sostenido alcanza 10,1 kt, por encima del límite de comodidad de 10 kt de la lancha de referencia.'
    : 'Sustained wind reaches 10.1 kt, above the reference boat’s 10 kt comfort limit.';
  await visit(10);
  await expect(comfort.locator('.number')).toHaveText('5/10');
  await expect(why).not.toContainText(/above the reference boat|por encima del límite/);
  await page.unroute('**/data/morro-bay.json');
  await visit(10.1);
  await expect(comfort.locator('.number')).toHaveText('2/10');
  await expect(why).toContainText(reason);
  await expect(sheet).not.toBeVisible();
  await expect(why.locator('strong')).toContainText(es ? /barra del puerto/ : /harbor bar/);
  await why.locator('span').first().evaluate(span => {
    const els = [span, ...span.querySelectorAll('strong')] as HTMLElement[];
    const sizes = els.map(el => parseFloat(getComputedStyle(el).fontSize));
    els.forEach((el, i) => el.style.setProperty('font-size', 2 * sizes[i] + 'px', 'important'));
  });
  expect(await sideScroll(page)).toBe(false);
  expect(await why.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await why.click();
  await expect(sheet).toContainText(es ? /barra del puerto/ : /harbor bar/);
  await page.keyboard.press('Escape');
  await comfort.click();
  await expect(sheet.locator('[data-why]').first()).toContainText(es ? /viento de 10[.,]1 kt/ : /wind of 10\.1 kt/);
  await page.keyboard.press('Escape');
  await expect(sheet).not.toBeVisible();
});

test('each score opens on its own reason, and the keyboard opens the rules', async ({page, v2}) => {
  const scope = await serve(page, ROUGH);
  await page.goto(scope + TRIP);
  await expect(page.locator('.decision .why')).toContainText('Seas peak at 6.6 ft and gusts at 18 kt. Expect it to feel rough.');
  const dialog = page.getByRole('dialog'), reasons = dialog.locator('[data-why]'), rules = dialog.locator('details.spot-score');
  for (const i of [0, 1]) {
    await page.locator('.decision .score').nth(i).focus();
    await page.keyboard.press('Enter');
    await expect(reasons).toHaveText([COMFORT, 'Fishing looks less promising with seas and wind. December is usually just fair for reef fish here.']);
    await expect(dialog.locator('h3').first()).toContainText('Comfort 2/10');
    await expect(dialog.locator('.outlook-top').last()).toContainText('1.6/10');
    await expect(rules).not.toHaveAttribute('open');
    await expect(dialog.getByText('our reference boat scores 10')).toBeHidden();
    // Both reasons and the way to the rules fit without scrolling.
    for (const part of [reasons.first(), reasons.last(), rules.locator('summary')]) await expect(part).toBeInViewport({ratio: 1});
    expect(await sideScroll(page)).toBe(false);
    await v2.a11y('guest score reasons', 'dialog');
    // Tab reaches the disclosure from the top of the sheet.
    for (let n = 0; n < 4 && !await rules.locator('summary').evaluate(e => e === document.activeElement); n++) await page.keyboard.press('Tab');
    await expect(rules.locator('summary')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog.getByText('our reference boat scores 10')).toBeVisible();
    await expect(dialog.getByText('We average three hourly scores')).toBeVisible();
    await expect(rules.locator('.factors')).toContainText('−2.3');
    expect(await dialog.evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  }
});

test('one model or an alert never reads as a calm trip', async ({page}) => {
  let scope = await serve(page, QUIET, 'NOAA');
  await page.goto(scope + TRIP);
  const dialog = page.getByRole('dialog'), reasons = dialog.locator('[data-why]');
  await page.locator('.decision .score').nth(1).click();
  await expect(reasons.first()).toHaveText('Some hours or readings are missing. Even with seas of 2 ft and wind of 4 kt, the estimate stops at 5/10, so don’t count on calm.');
  scope = await serve(page, QUIET, 'both', 'Gale Warning');
  await page.reload();
  await page.locator('.decision .score').nth(1).click();
  await expect(reasons).toHaveText(['The Gale Warning makes this a poor time to head out by boat.', 'This marine alert limits the fishing outlook: Gale Warning.']);
});

test('a slow or lost reasons file leaves the rules open, and the reasons follow when it arrives', async ({page}) => {
  const scope = await serve(page, ROUGH);
  let lost = true, release = () => {};
  const held = new Promise<void>(done => { release = done; });
  await page.route('**/reasons.*.js', async route => { if (lost) return route.abort(); await held; return route.fallback(); });
  await page.goto(scope + TRIP);
  const dialog = page.getByRole('dialog'), rules = dialog.locator('details.spot-score');
  await page.locator('.decision .score').nth(1).click();
  await expect(rules).toHaveAttribute('open');
  await expect(dialog.getByText('our reference boat scores 10')).toBeVisible();
  await expect(dialog.locator('[data-why]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  // A browser remembers a failed module for the life of the page, so a new visit asks again.
  lost = false;
  await page.reload();
  await page.locator('.decision .score').nth(1).focus();
  await page.keyboard.press('Enter');
  await expect(rules).toHaveAttribute('open');
  release();
  await expect(dialog.locator('[data-why]').first()).toHaveText(COMFORT);
  await expect(rules).not.toHaveAttribute('open');
  expect(await dialog.evaluate(e => e.contains(document.activeElement)), 'the keyboard stays in the sheet').toBe(true);
});

const SHORE = '#coast:g1872399:Shore:2026-12-18:7:surfperch', BOAT = '#coast:g271081:Boat:2026-12-18:7:reef-fish';
const FALLBACK = 'Without wave and rain readings, shore comfort is limited to 5/10.';
/** Shore comfort reads the gust at the end of each hour, so three hours need a fourth row. */
const CALM: Row[] = [...QUIET, [4, 6, 2]];

test('the coast kayak fishing reason uses the selected winter trip date', async ({page}) => {
  const selected = '2027-01-01';
  const scope = await serve(page, CALM, 'both', null, Date.parse(`${selected}T15:00:00Z`) / 1000, Date.parse('2027-01-01T07:00:00Z') / 1000);
  for (const [lang, words] of [
    ['en', 'Season rules limit what you can keep. Check the rules for this trip.'],
    ['es', 'Las reglas de temporada limitan lo que puedes llevarte. Consulta las reglas de esta salida.'],
  ]) {
    await page.goto(`${scope}?lang=${lang}#coast:g271081:Kayak:${selected}:7:reef-fish:k1.own.2.9.W`);
    await expect(page.getByRole('heading', {level: 1, name: 'Estero Bay'})).toBeVisible();
    await expect(page.locator('.coast-score')).toBeVisible();
    await expect(page.locator('[data-why]').last()).toHaveText(words);
  }
});

/** Open the list of places, then a coast page in the same document, with the reasons file held or lost. */
async function openCoast(page: Page, lost = false) {
  const scope = await serve(page, CALM);
  let file = '', free = () => {};
  const held = new Promise<void>(done => { free = done; });
  await page.route('**/reasons.*.js', async route => { file = route.request().url(); if (lost) return route.abort(); await held; return route.fallback(); });
  await page.goto(scope + '?view=places');
  await expect(page.locator('#search')).toBeVisible();
  await page.evaluate(hash => { location.hash = hash; }, SHORE);
  await expect(page.getByRole('heading', {level: 1, name: 'Quarry Cove'})).toBeVisible();
  await expect(page.locator('.coast-score')).toContainText('Shore comfort 5/10');
  await expect(page.getByText(FALLBACK)).toBeVisible();
  await expect(page.locator('[data-why]')).toHaveCount(0);
  await expect.poll(() => file).toContain('/reasons.');
  /** Let the file through, and return once everything that waited for it has run. */
  return async () => {
    free();
    await page.evaluate(async url => { await import(url); await new Promise(done => requestAnimationFrame(done)); }, file);
  };
}

test('a coast page opens without the reasons file, and late reasons join it in place', async ({page}) => {
  const release = await openCoast(page);
  const scores = await page.locator('.coast-score').textContent(), services = page.getByRole('link', {name: 'See port services'});
  // Someone reading below the scores keeps the line and the control they are on.
  await services.focus();
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  await expect(page.locator('.coast-score')).not.toBeInViewport();
  const place = () => page.evaluate(() => [location.href, history.length, Math.round(document.activeElement!.getBoundingClientRect().top)]);
  const before = await place();
  await release();
  await expect(page.locator('[data-why]')).toHaveText([/hold this to 5\/10/, /^Some forecast readings are missing or old\..*surfperch/i]);
  await expect(page.getByText(FALLBACK)).toHaveCount(0);
  await expect(page.locator('.coast-score')).toHaveText(scores!);
  await expect(services).toBeFocused();
  expect(await place()).toEqual(before);
  expect(await sideScroll(page)).toBe(false);
  await page.locator('.days button').nth(2).click();
  await expect(page).toHaveURL(/:Shore:2026-12-20:7:surfperch$/);
});

test('a coast page keeps its scores when the reasons file is lost', async ({page}) => {
  await openCoast(page, true);
  await page.evaluate(hash => { location.hash = hash; }, BOAT);
  await expect(page.getByRole('heading', {level: 1, name: 'Estero Bay'})).toBeVisible();
  await expect(page.locator('.coast-score')).toContainText('Boat comfort 10/10');
  await expect(page.locator('[data-why]')).toHaveCount(0);
});

test('reasons that arrive after a visitor left a coast page never touch the newer screen', async ({page}) => {
  const release = await openCoast(page);
  await page.goBack();
  const search = page.locator('#search');
  await search.fill('mont');
  // The first search also fetches beach names. Compare the complete list before letting the score reasons through.
  await expect(page.getByRole('link', {name: /^Montara Town/})).toBeVisible();
  const shown = await page.locator('main').evaluateHandle(e => ({main: e, was: e.innerHTML}));
  await release();
  expect(await shown.evaluate(({main, was}) => main.isConnected && main.innerHTML === was), 'the list of places is untouched').toBe(true);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('mont');
  await expect(page).toHaveURL(/\?view=places$/);
});

test('a second coast page gets only its own reasons, and the first has them on return', async ({page}) => {
  const release = await openCoast(page), title = page.getByRole('heading', {level: 1}), why = page.locator('[data-why]');
  await page.evaluate(hash => { location.hash = hash; }, BOAT);
  await expect(title).toHaveText('Estero Bay');
  await expect(page.locator('.coast-score')).toContainText('Boat comfort 10/10');
  const main = await page.locator('main').elementHandle();
  await release();
  await expect(why).toHaveText([/December is usually .* for reef fish here\./]);
  await expect(title).toHaveText('Estero Bay');
  await expect(page.locator('.coast-score')).toContainText('Boat comfort 10/10');
  expect(await main!.evaluate(e => e.isConnected), 'the screen is not drawn again').toBe(true);
  await page.goBack();
  await expect(title).toHaveText('Quarry Cove');
  await expect(why).toHaveCount(2);
});
