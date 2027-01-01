// AGE-5688: a trip with a complete, current main forecast names that forecast and its age, also when the file lists backup readings.
// The built guest edition with an invented San Diego forecast. No request leaves the test.
import type {Page, TestInfo} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, guestEdition, serveGuest, sideScroll} from './guest-edition.ts';

const HOUR = 3600, READ = GUEST_START - HOUR, RUN = READ - 13 * HOUR; // Read at 6 am, from runs 13 hours old.
const MAIN = 'NOAA GFS + ECMWF · oldest run 13h old', ROUGHER = 'Backup wind or seas exceed the reference boat limits. Check marine bulletins.';
const dated = (word: string, line = 'NOAA GFS \\+ ECMWF · oldest run 13h old') => new RegExp(`^\\s*${word} Dec 18 6:00 am PT\\s+${line}`);
const STANDS_IN = 'NOAA GFS · 13h old\\s*ECMWF WAM · 13h old';
interface Feed {list: boolean; gap?: boolean; swellGaps?: number[]; readings?: number[]; visibility?: (number | null)[]; rain?: number; old?: boolean; noSeaTime?: boolean; single?: boolean; primaryAt?: number; secondaryAt?: number; seas?: number; unread?: boolean; warning?: string; down?: boolean; recovery?: boolean; asked: number}

/** Serve a synthetic region from `feed`, which a test can change between answers. */
async function serve(page: Page, feed: Feed, region = 'san-diego'): Promise<string> {
  await page.route('**/*', route => route.fulfill({status: 404}));
  const scope = await serveGuest(page), {directory} = await guestEdition(), area = directory.areas.find(a => a.region === region)!;
  const pack = (recovery = false) => {
    const {list, gap, old, single, primaryAt, secondaryAt = RUN, seas = 2, unread, warning} = feed;
    const times = Array.from({length: 12}, (_, i) => GUEST_START + i * HOUR), main = primaryAt ?? (old ? READ - 19 * HOUR : RUN);
    const run = (key: string, name: string, value: number, alternate = false) => ({key, name, issued: RUN, alternate, values: times.map(t => [t, value])});
    // The gap is 11 am, inside the 10 am trip.
    const point = {seaAt: feed.noSeaTime ? null : main, windAt: main, second: single ? {seaAt: null, windAt: null, missing: []} : {seaAt: secondaryAt, windAt: secondaryAt, missing: []},
      ...feed.rain != null ? {coast: times.map(t => [t, 4, 6, feed.rain])} : {},
      hours: times.map((t, i) => feed.readings ? [t, ...feed.readings] :
        [t, 4, 6, 90, gap && t === GUEST_START + 4 * HOUR ? null : 2, 10,
          ...(feed.swellGaps?.includes(i) ? [null, null] : [2, 9]), feed.visibility && i < feed.visibility.length ? feed.visibility[i] : 9000]),
      ...list ? {backup: [run('wind', 'NOAA GFS', 4), run('seas', 'ECMWF WAM', seas, true)]} : {}};
    const events = warning ? [{name: warning, from: READ, until: GUEST_START + 12 * HOUR, expires: GUEST_START + 12 * HOUR}] : [];
    return {id: region, saved: READ, buoys: [], tides: {}, shore: feed.rain != null ? [{zone: region === 'morro-bay' ? 'CAZ340' : 'CAZ043', checked: READ, events: []}] : [],
      zones: area.zones.map(zone => ({zone, checked: unread || recovery ? null : READ, events})), ...recovery ? {recovery} : {},
      points: Object.fromEntries([area, ...directory.ports.filter(p => p.region === region)].map(p => [p.point, point]))};
  };
  await page.route('**' + scope + `data/${region}.json`, route => {
    feed.asked++;
    return feed.down ? route.fulfill({status: 503}) : route.fulfill({json: pack()});
  });
  await page.route('**' + scope + `data/backup/${region}.json`, route => feed.recovery ? route.fulfill({json: pack(true)}) : route.fulfill({status: 503}));
  return scope;
}
const trip = (mode: string, lang = 'en') => `?place=san-diego&view=trip&lang=${lang}#seeDay:trip:${mode}:2026-12-18:10:reef-fish`;
const heading = (page: Page) => page.locator('.decision .hero-top').first(), stamp = (page: Page) => page.locator('.trip-head .snapshot [data-do=sources]');
const comfort = (page: Page) => page.locator('.decision .score').nth(1), again = (page: Page) => page.locator('.trip-head .snapshot [data-do=refresh]');
const shot = (page: Page, info: TestInfo, name: string) => page.screenshot({path: info.outputPath(name + '.png'), animations: 'disabled'});
const sizes = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}} as const;
test.beforeEach(async ({page}, info) => page.setViewportSize(sizes[info.project.name as keyof typeof sizes] ?? sizes.phone));

/** The trip as from its main forecast: no failure in the heading, no save in the date, and the models with their age. */
async function current(page: Page, line?: string) {
  await expect(heading(page)).toContainText('Should I go?');
  await expect(stamp(page)).toHaveText(dated('Forecast ·', line));
  await expect(page.locator('.trip-head .snapshot')).not.toHaveClass(/held/);
}

for (const [mode, score] of [['Boat', '10/10'], ['Charter', '9/10']] as const) {
  test(`${mode}: a list of backup readings does not rename a complete forecast`, async ({page, v2}, info) => {
    const feed: Feed = {list: false, asked: 0}, scope = await serve(page, feed);
    await page.goto(scope + trip(mode));
    await expect(comfort(page)).toContainText(score);
    await current(page);
    const scores = await page.locator('.decision .scores').innerText(), why = await page.locator('.decision .why').innerText();
    feed.list = true;
    await page.reload();
    await expect(comfort(page)).toContainText(score);
    await current(page);
    expect([await page.locator('.decision .scores').innerText(), await page.locator('.decision .why').innerText()]).toEqual([scores, why]);
    // The list itself stays on the page, for reference.
    const list = page.locator('.stack .card', {has: page.getByRole('heading', {name: 'Backup forecast'})});
    await expect(list).toContainText('For reference only. Check current marine bulletins.');
    await expect(page.locator('.readings')).toContainText('Peak wind and seas');
    expect(await sideScroll(page)).toBe(false);
    await expect(again(page)).toBeInViewport({ratio: 1});
    await v2.a11y('guest forecast label ' + mode, '.snapshot');
    await shot(page, info, 'both');
    await stamp(page).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('All times are Pacific. Forecast · Dec 18 at 6:00 am PT. The trip and map are not yet saved together on this device.');
    await shot(page, info, 'about');
    await page.keyboard.press('Escape');
    await page.locator('.readings [data-do=hours]').click();
    await expect(dialog.locator('.snapshot')).toContainText(MAIN);
    await page.keyboard.press('Escape');
    // The direct check asks once more and changes nothing here.
    const asked = feed.asked;
    await again(page).click();
    await expect.poll(() => feed.asked).toBe(asked + 1);
    await current(page);
    await page.locator('.tabs [data-do="view:port"]').click();
    await expect(page.locator('#main > .snapshot [data-do=sources]')).toHaveText(dated('Forecast ·'));
    await shot(page, info, 'port');
  });

  test(`${mode}: a gap or an old run keeps the backup heading until a complete answer arrives`, async ({page}, info) => {
    const feed: Feed = {list: true, asked: 0}, scope = await serve(page, feed);
    for (const name of ['gap', 'old'] as const) {
      Object.assign(feed, {gap: name === 'gap', old: name === 'old'});
      // Each page is complete before the next one opens, so no request is cut off.
      if (name === 'gap') await page.goto(scope + trip(mode));
      else await page.reload();
      await expect(page.locator('.decision')).toContainText('Backup forecast');
      await expect(stamp(page)).toHaveText(dated('Checked', STANDS_IN));
      await expect(stamp(page)).not.toContainText('oldest run');
      await expect(comfort(page)).not.toContainText(score);
      await expect(page.locator('.readings')).toContainText('See the backup forecast for this window.');
      await shot(page, info, name);
    }
    feed.old = false;
    await again(page).click();
    await expect(comfort(page)).toContainText(score);
    await current(page);
  });
}

for (const mode of ['Shore', 'Spearfishing']) {
  test(`J418: ${mode} keeps the saved trip time and model age in Hours after a signal loss`, async ({page, context}, info) => {
    const scope = await serve(page, {list: true, asked: 0});
    await page.goto(scope + trip(mode));
    const hours = page.locator('.readings [data-do=hours]');
    const panel = page.getByRole('dialog');
    await expect(stamp(page)).toContainText(MAIN);
    // One visitor is reading the table as service drops. The other opens it later.
    if (mode === 'Shore') {
      await hours.click();
      await expect(panel).toContainText('Hourly coast forecast');
    }
    await context.setOffline(true);
    await expect(stamp(page)).toContainText('Saved Dec 18 6:00 am PT');
    if (mode !== 'Shore') await hours.click();
    await expect(panel).toContainText('Hourly coast forecast');
    const source = panel.locator('.snapshot .stamp');
    await expect(source).toContainText('Saved Dec 18 6:00 am PT');
    await expect(source).toContainText(MAIN);
    await expect(panel.getByRole('row')).toHaveCount(25);
    await expect(comfort(page)).toContainText('Unavailable');
    await expect(panel.getByRole('heading', {name: 'Trip', exact: true})).toBeVisible();
    await panel.locator('.snapshot').scrollIntoViewIfNeeded();
    await expect(source).toBeInViewport();
    expect(await sideScroll(page)).toBe(false);
    await shot(page, info, mode + '-hours');
    await context.setOffline(false);
    await expect(stamp(page)).toContainText('Forecast ·');
    await expect(panel).toContainText('Hourly coast forecast');
    await expect(panel).not.toContainText('Saved Dec');
  });
}

test('J418: the offline hourly view names the trip source only when it can date it', async ({page, context}) => {
  const feed: Feed = {list: true, gap: true, asked: 0};
  const scope = await serve(page, feed);
  const source = page.getByRole('dialog').locator('.snapshot .stamp');
  const open = async (lang = 'en') => {
    await page.goto(scope + trip('Shore', lang));
    const hours = page.locator('.readings [data-do=hours]');
    await expect(hours).toBeVisible();
    await context.setOffline(true);
    await expect(comfort(page)).toContainText(lang === 'es' ? 'Sin datos' : 'Unavailable');
    await hours.click();
    await expect(source).toBeVisible();
  };
  await open();
  await expect(source).toContainText(new RegExp(STANDS_IN));
  await expect(source).not.toContainText('oldest run');
  await page.keyboard.press('Escape');
  await context.setOffline(false);
  Object.assign(feed, {list: false, gap: false, noSeaTime: true});
  await page.goto('about:blank');
  await open();
  await expect(source).toContainText('Dec 18 6:00 am PT');
  await expect(source).not.toContainText(/oldest run|h old/);
  await page.keyboard.press('Escape');
  await context.setOffline(false);
  Object.assign(feed, {noSeaTime: false, single: true});
  await page.goto('about:blank');
  await open('es');
  await expect(source).toContainText('Guardado');
  await expect(source).toContainText('NOAA GFS · el modelo más antiguo es de hace 13 h');
  await expect(source).not.toContainText('ECMWF');
});

test('a missing bulletin check still says so and stays one tap away', async ({page}, info) => {
  const feed: Feed = {list: true, unread: true, warning: 'Small Craft Advisory', asked: 0}, scope = await serve(page, feed);
  await page.goto(scope + trip('Charter'));
  await expect(comfort(page)).toContainText('Unavailable');
  await expect(page.locator('.decision .why')).toContainText('Small Craft Advisory');
  await current(page);
  await comfort(page).click();
  await expect(page.getByRole('dialog').locator('[data-why]').first()).toContainText('Marine bulletins need a fresh check.');
  await page.keyboard.press('Escape');
  await shot(page, info, 'unread');
  feed.unread = false;
  await again(page).click();
  await expect(comfort(page)).toContainText('1/10');
  await expect(page.locator('.decision .why')).toContainText('Small Craft Advisory');
});

test('without ECMWF only NOAA is named, and the ride is not rated', async ({page}) => {
  const scope = await serve(page, {list: true, single: true, asked: 0});
  await page.goto(scope + trip('Charter'));
  await expect(comfort(page)).toContainText('Unavailable');
  await current(page, 'NOAA GFS · oldest run 13h old');
});

test('a rougher backup warns above a Charter score', async ({page}, info) => {
  const scope = await serve(page, {list: true, seas: 6.6, asked: 0});
  await page.goto(scope + trip('Charter'));
  await expect(comfort(page)).toContainText('9/10');
  await expect(heading(page)).toContainText(ROUGHER);
  await expect(stamp(page)).toHaveText(dated('Checked'));
  await expect(again(page)).toBeVisible();
  expect(await sideScroll(page)).toBe(false);
  await shot(page, info, 'rougher');
});

test('a lost signal and a recovered copy say so and name what they show', async ({page, context}, info) => {
  const feed: Feed = {list: true, asked: 0}, scope = await serve(page, feed);
  await page.goto(scope + trip('Charter'));
  await current(page);
  await context.setOffline(true);
  await expect(heading(page)).toContainText('Offline forecast');
  await expect(stamp(page)).toHaveText(dated('Saved'));
  await expect(comfort(page)).toContainText('Unavailable');
  await shot(page, info, 'offline');
  await context.setOffline(false);
  await expect(comfort(page)).toContainText('9/10');
  await current(page);
  // With a gap, the backup readings are the ones on the page.
  feed.gap = true;
  await page.reload();
  await expect(heading(page)).toContainText('Backup forecast');
  await context.setOffline(true);
  await expect(heading(page)).toContainText('Saved backup forecast');
  await expect(stamp(page)).toHaveText(dated('Saved', STANDS_IN));
  await shot(page, info, 'offline-gap');
  await context.setOffline(false);
  // The forecast fails on arrival and the recovery copy answers.
  Object.assign(feed, {gap: false, down: true, recovery: true});
  await page.goto('about:blank');
  await page.goto(scope + trip('Charter'));
  await expect(heading(page)).toContainText('Backup forecast');
  await expect(stamp(page)).toHaveText(dated('Backup ·'));
  await expect(comfort(page)).toContainText('Unavailable');
  await expect(again(page)).toBeVisible();
  await shot(page, info, 'recovery');
});

test('the Spanish page names the forecast and its age', async ({page}) => {
  const scope = await serve(page, {list: true, asked: 0});
  await page.goto(scope + trip('Boat', 'es'));
  await expect(stamp(page)).toHaveText(/^\s*Pronóstico · .* PT\s+NOAA GFS \+ ECMWF · .*13/);
  await expect(heading(page)).not.toContainText('alternativo');
  await expect(stamp(page)).not.toContainText('Guardado');
});

const planRuns: {age: number; single?: boolean; unread?: boolean; warning?: string}[] = [
  {age: 0.5}, // Both models have run within the last hour.
  {age: 3, warning: 'Small Craft Advisory'},
  {age: 65, unread: true, warning: 'Gale Warning'},
  {age: 1, single: true},
  {age: -1}, // A future model timestamp cannot supply a run age.
];
for (const {age, single, unread, warning} of planRuns) {
  test(`AGE-10939: Morro Bay boat plan source (${age}h case)`, async ({page}, info) => {
    const phone = info.project.name === 'phone', lang = phone ? 'en' : 'es';
    const fresh = age > 0 && age < 1;
    const feed: Feed = {list: false, asked: 0, single, unread, warning,
      primaryAt: READ - (fresh ? HOUR / 4 : HOUR), secondaryAt: READ - age * HOUR, readings: [21, 38, 90, 15.6, 16, 2, 9, 20000]};
    const day = new Date(GUEST_START * 1000).toLocaleDateString('sv-SE', {timeZone: 'America/Los_Angeles'});
    const scope = await serve(page, feed, 'morro-bay');
    await page.goto(scope + `?place=morro-bay&lang=${lang}#seeDay:trip:Boat:${day}:10:halibut`);
    const runAge = phone ? (fresh ? 'under 1h old' : `${age}h old`) : (fresh ? 'hace menos de 1 h' : `hace ${age} h`);
    const source = `NOAA GFS${single ? '' : ' + ECMWF'} · ${phone ? 'oldest run' : 'el modelo más antiguo es de'} ${runAge}`;
    const anyAge = /NOAA GFS|ECMWF|oldest run|modelo más antiguo/;
    if (age > 0) await expect(stamp(page)).toContainText(source);
    else {
      await expect(stamp(page)).toBeVisible();
      await expect(stamp(page)).not.toContainText(anyAge);
    }
    const open = page.getByRole('button', {name: phone ? /^Plan a boat day/ : /^Planea un día en lancha/});
    if (phone) await open.tap();
    else await open.press('Enter');
    const plan = page.getByRole('dialog'), decision = plan.locator('[data-day-output] .score-cap');
    await expect(plan.getByRole('combobox', {name: phone ? 'Launch' : 'Rampa'}).locator('option:checked')).toContainText(/Morro Bay/);
    await expect(decision).toContainText(phone ? 'Comparison only. No schedule or sharing.' : 'Solo para comparar. Sin horario ni opción de compartir.');
    await expect(decision).toContainText(phone ? 'gusts of 38 kt' : 'ráfagas de 38 kt');
    await expect(decision).toContainText('15.6 ft');
    if (age > 0) await expect(decision).toContainText(source);
    else await expect(decision).not.toContainText(anyAge);
    await expect(decision).not.toContainText(/6:00 am|06:00|downloaded|descargad/i);
    if (warning) await expect(decision).toContainText(phone ? warning : age === 65 ? /galerna/i : /embarcaciones pequeñas/i);
    if (unread) await expect(plan).toContainText(phone ? 'Marine bulletins need a fresh check.' : 'Vuelve a consultar los boletines marinos.');
    await expect(plan.locator('[data-share-route]')).toHaveCount(0);
    expect(feed.asked).toBe(1);
    expect(await sideScroll(page)).toBe(false);
  });
}

test('the Spanish hourly heading for seas matches the summary and stays distinct from swell', async ({page}) => {
  const scope = await serve(page, {list: false, asked: 0, readings: [9.4, 12.6, 310, 3.7, 12, 2.3, 9, 20000]});
  for (const lang of ['en', 'es']) {
    await page.goto(scope + trip('Boat', lang));
    const summary = page.locator('.readings');
    await expect(summary.locator('.measures small').nth(2)).toHaveText(lang === 'es' ? 'Oleaje' : 'Seas');
    await expect(summary.locator('.measures strong')).toHaveText(['9.4 kt', '12.6 kt', '3.7 ft', '12 s']);
    await summary.locator('[data-do=hours]').click();
    const table = page.getByRole('dialog').getByRole('table');
    await expect(table).toBeVisible();
    const compact = (s: string) => s.replace(/\s+/g, ' ').trim();
    const labels = (await table.locator('thead th').allInnerTexts()).map(compact);
    expect(labels.slice(2, 4)).toEqual(lang === 'es' ? ['Oleaje ft / s', 'Mar de fondo ft / s'] : ['Sea ft / s', 'Swell ft / s']);
    const cells = table.locator('tr.chosen').first().locator('td');
    expect((await cells.allInnerTexts()).slice(0, 3).map(compact)).toEqual(['9.4 12.6', '3.7 12', '2.3 9']);
    expect(await sideScroll(page)).toBe(false);
  }
});

for (const lang of ['en', 'es']) {
  test(`Trip readings keep the missing swell and local marine links in reach (${lang})`, async ({page}) => {
    const es = lang === 'es', missing = es ? 'Faltan datos del mar de fondo.' : 'Missing swell data.';
    const feed: Feed = {list: false, asked: 0, swellGaps: es ? [4] : [3, 4, 5], warning: es ? 'Gale Warning' : undefined};
    const scope = await serve(page, feed, 'morro-bay');
    const readings = page.locator('.readings'), check = readings.locator('.marine-check');
    const url = (zone: string) => `https://forecast.weather.gov/shmrn.php?mz=${zone.toLowerCase()}`;
    const checkLinks = async (parent: typeof readings, zones: string[]) => {
      await expect(parent.getByRole('link')).toHaveCount(zones.length);
      for (const zone of zones) await expect(parent.getByRole('link', {name: zone, exact: true})).toHaveAttribute('href', url(zone));
    };
    await page.goto(scope + trip('Boat', lang).replace('san-diego', 'morro-bay'));
    await expect(readings.getByText(missing, {exact: true})).toBeVisible();
    await expect(check).toContainText(es ? 'Pronóstico marino actual' : 'Current marine forecast');
    await checkLinks(check, ['PZZ645', 'PZZ670']);
    if (es) await expect(page.locator('[data-current-alerts]')).toContainText(/galerna/i);
    else await expect(page.locator('[data-current-alerts] strong')).toHaveCount(0);
    await expect(readings).not.toContainText(/Gale Warning|galerna/i);
    await check.getByRole('link', {name: 'PZZ645', exact: true}).focus();
    await page.keyboard.press('Tab');
    await expect(check.getByRole('link', {name: 'PZZ670', exact: true})).toBeFocused();
    await readings.locator('[data-do=hours]').click();
    const dialog = page.getByRole('dialog'), table = dialog.locator('.hourly-table');
    await expect(table.locator('tbody tr')).toHaveCount(24);
    await expect(table.locator('tr.chosen')).toHaveCount(3);
    await expect(table.locator('tr.chosen td:nth-child(4)')).toHaveText(es ? ['2 9', '— —', '2 9'] : ['— —', '— —', '— —'], {useInnerText: true});
    await expect(dialog.locator('.selected-hours')).toContainText(missing);
    await checkLinks(dialog.locator('.marine-check'), ['PZZ645', 'PZZ670']);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(await sideScroll(page)).toBe(false);

    // Go to a second port with a gap as well. The new links must not use the previous port's zones.
    await serve(page, feed);
    await page.goto(scope + trip('Boat', lang));
    const {directory} = await guestEdition();
    const zones = directory.areas.find(a => a.region === 'san-diego')!.zones;
    await expect(readings.getByText(missing, {exact: true})).toBeVisible();
    await checkLinks(check, zones);
    await expect(check.getByRole('link', {name: 'PZZ645', exact: true})).toHaveCount(0);
    await expect(check.getByRole('link', {name: 'PZZ670', exact: true})).toHaveCount(0);
  });
}

test('the Boat visibility minimum agrees with Comfort and keeps the threshold and advice', async ({page}) => {
  // The zeroes are at 9 am and 1 pm, just outside this three-hour window.
  const feed: Feed = {list: false, asked: 0, visibility: [7000, 7000, 0, 5000, 1931, 4000, 0]};
  const scope = await serve(page, feed);
  for (const lang of ['en', 'es']) {
    const es = lang === 'es';
    await page.goto(scope + trip('Boat', lang));
    await expect(page.locator('.decision .why')).toHaveText(es ?
      'El modelo indica una visibilidad inferior a 1.9 mi (mínima de 1.2 mi). Revisa las condiciones locales.' :
      'Model visibility falls below 1.9 mi (low of 1.2 mi). Check local conditions.');
    await expect(comfort(page)).toContainText('2/10');
    expect(await sideScroll(page)).toBe(false);
    await comfort(page).click();
    await expect(page.getByRole('dialog').locator('[data-why]').first()).toContainText(es ? 'visibilidad mínima de 1.2 mi' : 'visibility down to 1.2 mi');
  }
});

test('the Boat limit uses metres before rounding, skips gaps and gives alerts priority', async ({page}) => {
  const feed: Feed = {list: false, asked: 0};
  const scope = await serve(page, feed), why = page.locator('.decision .why');
  for (const [values, miles] of [
    [[2990, 3016, 3200], '1.86'], [[null, -1, 1931], '1.2'], [[5000, 0, null], '0'], [[5000, 4000, 1], '<0.1']
  ] as const) {
    feed.visibility = [7000, 7000, 0, ...values, 0];
    await page.goto('about:blank');
    await page.goto(scope + trip('Boat'));
    await expect(why).toContainText('below 1.9 mi (low of ' + miles + ' mi)');
    await comfort(page).click();
    await expect(page.getByRole('dialog').locator('[data-why]').first()).toContainText('visibility down to ' + miles + ' mi');
  }
  for (const value of [3000, null]) {
    feed.visibility = [7000, 7000, 0, value, value, value, 0];
    await page.goto('about:blank');
    await page.goto(scope + trip('Boat'));
    await expect(why).toBeVisible();
    await expect(why).not.toContainText('visibility');
  }
  feed.visibility = Array(12).fill(1931);
  feed.warning = 'Small Craft Advisory';
  await page.goto(scope + trip('Boat'));
  await expect(why).toContainText('Small Craft Advisory');
  await expect(comfort(page)).toContainText('1/10');
});

test('Shore still shows inches for three hours of rain and for each hour', async ({page}) => {
  const scope = await serve(page, {list: false, asked: 0, rain: 2.54});
  for (const lang of ['en', 'es']) {
    await page.goto(scope + trip('Shore', lang).replace('reef-fish', 'surfperch'));
    await expect(page.locator('.decision .why')).toContainText(lang === 'es' ? '0.3 in de lluvia' : '0.3 in of rain');
    await page.locator('.readings [data-do=hours]').click();
    const sheet = page.getByRole('dialog');
    await expect(sheet).toContainText(lang === 'es' ? 'Lluvia en pulgadas' : 'Rain in inches');
    await expect(sheet.locator('tr.chosen td:nth-child(3)')).toHaveText(['0.1', '0.1', '0.1']);
  }
});

const shoreTrip = (lang: string) => {
  const day = new Date(GUEST_START * 1000).toLocaleDateString('sv-SE', {timeZone: 'America/Los_Angeles'});
  return `?place=morro-bay&view=trip&lang=${lang}#seeDay:trip:Shore:${day}:10:surfperch`;
};
const shoreRater = /\/conditions\.[a-f0-9]{16}\.js$/;
const shoreWaves = '**/feeds/conditions/regions/morro-bay/nearshore.json';
const hourlyButton = (page: Page) => page.locator('.readings [data-do=hours]');
const hourlyTable = (page: Page) => page.locator('dialog[open] .hourly-table');
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return {wait, release};
}

function nearshore() {
  const iso = (t: number) => new Date(t * 1000).toISOString(), issuedAt = iso(RUN), first = GUEST_START - 3 * HOUR;
  return {schema_version: 1, region_id: 'morro-bay', source_id: 'cdip-mop', generated_at: iso(READ),
    sources: [{id: 'cdip-SL345', kind: 'forecast', outcome: 'ok', issuedAt}], nearshore: [{id: 'SL345', sourceId: 'cdip-SL345',
      name: 'Morro Rock', lat: 35.36503, lon: -120.87659, issuedAt, fetchedAt: iso(READ),
      hours: Array.from({length: 8}, (_, i) => ({at: iso(first + i * 3 * HOUR), waveFt: 1, periodS: 8, qualityFlag: 1, secondaryFlag: 0}))}]};
}

for (const lang of ['en', 'es']) {
  test(`J435: the first Shore Hourly tap waits for the same rows and scores (${lang})`, async ({page}) => {
    const es = lang === 'es';
    const feed: Feed = {list: false, asked: 0, rain: 2.54};
    const scope = await serve(page, feed, 'morro-bay'), rater = gate(), waves = gate();
    await page.route(shoreRater, async route => { await rater.wait; await route.fallback(); });
    await page.route(shoreWaves, async route => {
      await waves.wait;
      await route.fulfill({json: nearshore()});
    });
    await page.goto(scope + shoreTrip(lang));
    const dialog = page.getByRole('dialog'), table = hourlyTable(page);
    try {
      await hourlyButton(page).click();
      await expect(dialog.getByRole('status')).toHaveText(es ? 'Consultando el pronóstico…' : 'Checking the forecast…');
      await expect(table).toHaveCount(0);
      rater.release();
      await expect(dialog.getByRole('status')).toHaveText(es ? 'Consultando el modelo de oleaje costero…' : 'Checking the nearshore wave model…');
      await expect(table).toHaveCount(0);
    } finally {
      rater.release();
      waves.release();
    }
    await expect(table.locator('thead')).toContainText(es ? 'Lluvia' : 'Rain');
    await expect(table.locator('thead')).not.toContainText(/Swell|Mar de fondo/);
    await expect(table.locator('tr.chosen td:nth-child(3)')).toHaveText(['0.1', '0.1', '0.1']);
    await expect(table.locator('tr.chosen td:nth-child(4)')).toHaveText(['1', '1', '1']);
    const scores = await table.locator('tr.chosen td:nth-child(n+5)').allInnerTexts();
    expect(scores).toHaveLength(6);
    expect(scores.every(score => /^\d+(\.\d+)?$/.test(score))).toBe(true);
    const rows = await table.locator('tbody tr').allInnerTexts(); // Includes both score columns.
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-style=Shore]')).toContainText('Morro Rock');
    await hourlyButton(page).click();
    await expect(table.locator('tbody tr')).toHaveText(rows, {useInnerText: true});
    expect(await sideScroll(page)).toBe(false);
  });

  test(`J435: a held coastal reader keeps the last Shore departure and its scores (${lang})`, async ({page}) => {
    const es = lang === 'es', rater = gate();
    const scope = await serve(page, {list: false, asked: 0, rain: 2.54}, 'morro-bay');
    await page.route(shoreRater, async route => { await rater.wait; await route.fallback(); });
    await page.route(shoreWaves, route => route.fulfill({json: nearshore()}));
    const dialog = page.getByRole('dialog'), table = hourlyTable(page);
    const waiting = es ? 'Consultando el pronóstico…' : 'Checking the forecast…';
    try {
      await page.goto(scope + shoreTrip(lang));
      await hourlyButton(page).click();
      await expect(dialog.getByRole('status')).toHaveText(waiting);
      await expect(table).toHaveCount(0);
      await page.keyboard.press('Escape');
      await page.locator('.chips [data-do=window]').click();
      await dialog.locator('[data-do="slot:13"]').click();
      await hourlyButton(page).click();
      await expect(dialog.getByRole('status')).toHaveText(waiting);
      await expect(table).toHaveCount(0);
    } finally { rater.release(); }

    await expect(table.locator('thead')).toContainText(es ? 'Lluvia' : 'Rain');
    await expect(table.locator('thead')).not.toContainText(/Swell|Mar de fondo/);
    const chosen = table.locator('tr.chosen');
    await expect(chosen.locator('th')).toHaveText(es ? ['13:00', '14:00', '15:00'] : ['1:00 pm', '2:00 pm', '3:00 pm']);
    await expect(chosen.locator('td:nth-child(3)')).toHaveText(['0.1', '0.1', '0.1']);
    await expect(chosen.locator('td:nth-child(4)')).toHaveText(['1', '1', '1']);
    const scores = await chosen.locator('td:nth-child(n+5)').allInnerTexts();
    expect(scores).toHaveLength(6);
    expect(scores.every(score => /^\d+(\.\d+)?$/.test(score))).toBe(true);
    const rows = await chosen.allInnerTexts();
    await page.keyboard.press('Escape');
    await hourlyButton(page).click();
    await expect(chosen).toHaveText(rows, {useInnerText: true});
  });

  test(`J435: a failed wave reading does not replace the latest Shore time with offshore Hourly (${lang})`, async ({page}) => {
    const es = lang === 'es';
    const scope = await serve(page, {list: false, asked: 0, rain: 2.54}, 'morro-bay'), waves = gate();
    await page.route(shoreWaves, async route => { await waves.wait; await route.fulfill({status: 503}); });
    await page.goto(scope + shoreTrip(lang));
    const dialog = page.getByRole('dialog'), table = hourlyTable(page);
    try {
      await hourlyButton(page).click();
      await expect(dialog.getByRole('status')).toHaveText(es ? 'Consultando el modelo de oleaje costero…' : 'Checking the nearshore wave model…');
      await page.keyboard.press('Escape');
      await page.locator('.chips [data-do=window]').click();
      await dialog.locator('[data-do="slot:13"]').click();
      await hourlyButton(page).click();
      await expect(table).toHaveCount(0);
    } finally { waves.release(); }
    await expect(dialog).toContainText(es ? 'Sin datos de oleaje costero' : 'Nearshore waves unavailable');
    await expect(table.locator('thead')).toContainText(es ? 'Lluvia' : 'Rain');
    await expect(table.locator('tr.chosen').first().locator('th')).toHaveText(es ? '13:00' : '1:00 pm');
    await expect(table.locator('tr.chosen td:nth-child(4)')).toHaveText(['—', '—', '—']);
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-style=Shore]')).toContainText(es ? 'Comprueba la rompiente, el acceso y la marea en el lugar.' : 'Check breaking waves, access and the tide at your spot.');
  });

  test(`J435: when the coastal reader fails, the open Shore sheet says unavailable (${lang})`, async ({page}) => {
    const es = lang === 'es';
    const scope = await serve(page, {list: false, asked: 0, rain: 2.54}, 'morro-bay'), rater = gate();
    await page.route(shoreRater, async route => { await rater.wait; await route.fulfill({status: 503}); });
    await page.goto(scope + shoreTrip(lang));
    const dialog = page.getByRole('dialog');
    try {
      await hourlyButton(page).click();
      await expect(dialog.getByRole('status')).toHaveText(es ? 'Consultando el pronóstico…' : 'Checking the forecast…');
    } finally { rater.release(); }
    await expect(dialog.getByRole('heading')).toHaveText(es ? 'Pronóstico costero por hora' : 'Hourly coast forecast');
    await expect(dialog.getByRole('status')).toHaveText(es ? 'Pronóstico no disponible.' : 'Forecast unavailable.');
    await expect(hourlyTable(page)).toHaveCount(0);
  });
}

// Intersection alone reports headings behind the sticky sheet title as visible.
const unreadableHeadings = (page: Page, columns?: number[]) => page.locator('dialog[open] .hourly-table thead th').evaluateAll((headers, columns) =>
  headers.filter((_, i) => !columns || columns.includes(i)).flatMap(th => {
    const walker = document.createTreeWalker(th, NodeFilter.SHOW_TEXT), hidden: string[] = [];
    let text: Node | null;
    while ((text = walker.nextNode())) {
      if (!text.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const box of range.getClientRects()) {
        if (![0.25, 0.5, 0.75].every(x => [1, box.height / 2, box.height - 1].every(y =>
          th.contains(document.elementFromPoint(box.left + box.width * x, box.top + y))))) hidden.push(text.textContent);
      }
    }
    return hidden;
  }), columns);

for (const lang of ['en', 'es']) {
  test(`J428: Morro Bay Boat headings stay readable beside the source (${lang})`, async ({page, context}, info) => {
    const phone = info.project.name === 'phone';
    await page.setViewportSize({width: phone ? 390 : 1366, height: 844});
    const scope = await serve(page, {list: false, asked: 0, readings: [9.4, 12.6, 310, 3.7, 12, 2.3, 9, 20000]}, 'morro-bay');
    await page.goto(scope + trip('Boat', lang).replace('san-diego', 'morro-bay'));
    const open = page.locator('.readings [data-do=hours]');
    const waveHelp = page.locator('.readings').getByText(lang === 'es' ? /El oleaje combina.*Una ráfaga/ : /Seas combine.*A gust is/);
    await expect(waveHelp).toHaveCount(1);
    const dialog = page.getByRole('dialog'), close = dialog.locator('[data-do=dismiss]');
    const scroll = dialog.locator('.hourly-table'), source = dialog.locator('.snapshot .stamp');
    const rows = scroll.locator('tbody tr'), chosen = scroll.locator('tr.chosen');
    const readings = () => chosen.first().locator('td').allInnerTexts();
    const chosenHour = lang === 'es' ? '10h' : '10am';
    const reveal = async () => {
      await source.evaluate(e => e.scrollIntoView({block: 'center', behavior: 'instant'}));
      await expect(source).toBeInViewport({ratio: 1});
      await expect(close).toBeInViewport({ratio: 1});
      await expect.poll(() => unreadableHeadings(page)).toEqual([]);
    };
    if (phone) await open.tap();
    else await open.press('Enter');
    await expect(rows).toHaveCount(24);
    await expect(chosen.first().locator('th')).toContainText(chosenHour);
    const original = (await readings()).slice(0, 3);
    expect(original.map(value => value.replace(/\s+/g, ' '))).toEqual(['9.4 12.6', '3.7 12', '2.3 9']);
    await expect(scroll.locator('thead')).toContainText('ft / s');
    await scroll.evaluate(e => { e.scrollTop = 0; });
    await expect(rows.first()).toBeInViewport({ratio: 1});
    await expect.poll(() => unreadableHeadings(page)).toEqual([]);
    await reveal();
    await shot(page, info, 'online-source');
    await scroll.press('End');
    // The fractional height of the scrollport can leave part of a pixel at the end.
    await expect(rows.last()).toBeInViewport({ratio: 0.98});
    await expect.poll(() => unreadableHeadings(page)).toEqual([]);

    await context.setOffline(true);
    await expect(source).toContainText(lang === 'es' ? 'Guardado' : 'Saved');
    await reveal();
    expect((await readings()).slice(0, 3)).toEqual(original);
    await expect(chosen.first().locator('th')).toContainText(chosenHour);
    await shot(page, info, 'saved-source');
    if (phone && lang === 'es') {
      // Exercise horizontal overflow with larger table text, while keeping the first column pinned.
      await page.setViewportSize({width: 320, height: 568});
      await scroll.locator('table').evaluate(table => { (table as HTMLElement).style.fontSize = '24px'; });
      expect(await scroll.evaluate(e => e.scrollWidth - e.clientWidth)).toBeGreaterThan(0);
      await scroll.press('ArrowRight');
      await expect.poll(() => scroll.evaluate(e => e.scrollLeft)).toBeGreaterThan(0);
      await scroll.evaluate(e => { e.scrollLeft = e.scrollWidth; });
      await expect.poll(() => unreadableHeadings(page, [0, 5])).toEqual([]);
      expect(await sideScroll(page)).toBe(false);
      await shot(page, info, 'horizontal-scroll');
    }
    await close.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(waveHelp).toHaveCount(1);
  });
}
