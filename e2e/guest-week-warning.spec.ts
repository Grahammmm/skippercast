// AGE-5688: a guest on Friday sees which other day has a marine notice at the chosen hours, before opening that day.
// The built guest edition with invented weather and notices. Every request is answered here or refused.
import type {Locator, Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, serveGuest, sideScroll} from './guest-edition.ts';

const HOUR = 3600, SAT = GUEST_START + 27 * HOUR, DAY = 24 * HOUR, now = GUEST_START - HOUR;   // Saturday, Dec 19, 10 am
interface Feed {events: [from: number, until: number][]; coast?: [from: number, until: number][]; hours?: number; checked?: number | null; missing?: boolean; notice?: string; windLimit?: boolean}

async function serve(page: Page, feed: Feed): Promise<string> {
  await page.route('**/*', route => route.abort('blockedbyclient'));
  const scope = await serveGuest(page);
  await page.route('**' + scope + 'data/morro-bay.json', route => {
    if (feed.missing) return route.fulfill({status: 503});
    const {events, hours = 200, checked = now} = feed;
    const point = {seaAt: now, windAt: now, second: {seaAt: now, windAt: now, missing: []}, hours: Array.from({length: hours}, (_, i) => [
      GUEST_START + i * HOUR, feed.windLimit && i < 24 ? 10.1 : 10, feed.windLimit ? 11 : 15, 90, feed.windLimit ? 2 : 4, 10, 2, 9, 9000])};
    return route.fulfill({json: {id: 'morro-bay', saved: now, points: {central: point, north: point, south: point, avila: point}, buoys: [], tides: {},
      county: [{zone: 'CAC079', checked, events: []}],
      shore: feed.coast ? [{zone: 'CAZ340', checked, events: feed.coast.map(([from, until]) => ({name: 'Coastal Flood Advisory', from, until, expires: until}))}] : [], zones: ['PZZ645', 'PZZ670'].map((zone, i) =>
      ({zone, checked, events: i ? [] : events.map(([from, until]) => ({name: feed.notice ?? 'Small Craft Advisory', from, until, expires: until}))}))}});
  });
  return scope;
}
const trip = (mode: string, day = '2026-12-18', lang = 'en') => `?place=morro-bay&lang=${lang}#seeDay:trip:${mode}:${day}:10:reef-fish`;
const week = (page: Page) => page.locator('.trip-head .days button');
const marked = (page: Page) => page.locator('.trip-head .days button:has(svg)').evaluateAll(all => all.map(b => b.getAttribute('data-do')!.slice(-2)).join(' '));

for (const width of [390, 1440]) for (const lang of ['en', 'es']) test(`selected fishing score follows the Trip at ${width} px in ${lang}`, async ({page, context}) => {
  await page.setViewportSize({width, height: 844});
  const feed: Feed = {events: [[SAT, SAT + 3 * HOUR]], hours: 60, notice: 'Gale Warning'}, scope = await serve(page, feed);
  const label = page.locator('.trip-head .week-label'), selected = page.locator('.trip-head .days [aria-pressed=true] strong');
  const outlook = page.locator('.decision [data-do=scores] .number');
  const fishing = lang === 'es' ? 'Pesca' : 'Fishing';
  const match = async (value: string, window: string) => {
    await expect(selected).toHaveText(value);
    await expect(outlook).toHaveText(value + '/10');
    await expect(label).toContainText(`${fishing} ${value}/10 · ${window} PT`);
    await expect(label).not.toContainText(`${fishing} /10`);
    await expect(week(page)).toHaveCount(7);
  };
  const morning = lang === 'es' ? '10:00 – 13:00' : '10 am – 1 pm';
  const afternoon = lang === 'es' ? '13:00 – 16:00' : '1 pm – 4 pm';
  await page.goto(scope + trip('Boat', '2026-12-18', lang));
  await expect(selected).toHaveText(/^\d+\.\d$/);
  const friday = await selected.innerText();
  await match(friday, morning);
  await expect(label).toContainText(lang === 'es' ? 'Datos limitados' : 'Limited data');
  const saturday = week(page).nth(1);
  await saturday.press('Enter');
  await match('1', morning);
  await expect(saturday).toBeFocused();
  await expect(saturday.locator('svg')).toBeVisible();
  await page.locator('.chips [data-do=window]').click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.locator('.week-label')).toContainText(`${fishing} 1/10 · ${morning} PT`);
  await sheet.locator('[data-do="slot:13"]').click();
  await expect(selected).not.toHaveText('1');
  await match(await selected.innerText(), afternoon);

  const avila = scope + trip('Boat', '2026-12-19', lang).replace('place=morro-bay', 'place=port-san-luis');
  await page.goto(avila);
  await expect(page).toHaveURL(/place=port-san-luis/);
  await match('1', morning);
  await label.evaluate(el => { (el as HTMLElement).style.fontSize = `${parseFloat(getComputedStyle(el).fontSize) * 2}px`; });
  expect(await sideScroll(page)).toBe(false);

  // The comparison remembers scores the visitor actually opened.
  await outlook.click();
  const fishingHeading = page.getByRole('heading', {name: lang === 'es' ? 'Pronóstico de pesca' : 'Fishing outlook', exact: true});
  await expect(sheet.locator('.outlook-top').filter({has: fishingHeading}).locator('b')).toHaveText('1/10');
  await page.keyboard.press('Escape');
  await page.locator('.chips [data-do=target]').click();
  await sheet.locator('[data-do="setTarget:halibut"]').click();
  await match('1', morning);
  await outlook.click();
  await expect(sheet.locator('.fish-pair dd')).toHaveText(['1/10', '1/10']);
  await page.keyboard.press('Escape');
  await context.setOffline(true);
  await expect(label).toContainText(lang === 'es' ? 'Guía sin conexión' : 'Offline guide');
  await match('1', morning);
  await context.setOffline(false);

  feed.missing = true;
  await page.goto('about:blank');
  await page.goto(avila);
  await expect(label).toContainText(lang === 'es' ? 'Sin pronóstico · guía de temporada' : 'No forecast · season guide');
  await expect(selected).toHaveText(/^[1-9]\d?(?:\.\d)?$/);
  await match(await selected.innerText(), morning);
});

for (const lang of ['en', 'es']) test(`the Trip summary omits an absent score in ${lang}`, async ({page}) => {
  const scope = await serve(page, {events: [], missing: true});
  // Missing weather still gives a season-guide score. Inject a genuinely absent
  // value at the built renderer boundary without changing its template.
  await page.route(url => url.pathname.startsWith(scope) && /\/views\.[a-f0-9]+\.js$/.test(url.pathname) && !url.search, route => {
    const original = JSON.stringify(route.request().url() + '?unmodified');
    return route.fulfill({contentType: 'text/javascript', body: `
      export * from ${original};
      import {shell as render} from ${original};
      export function shell(ctx, ...rest) {
        return render(ctx.view === 'trip' ? {...ctx, r: {...ctx.r, fishing: {...ctx.r.fishing, score: null}}} : ctx, ...rest);
      }`});
  });
  await page.goto(scope + trip('Boat', '2026-12-18', lang));
  const english = lang === 'en';
  await expect(page.locator('.decision [data-do=scores] .number')).toHaveText(english ? 'Unavailable' : 'Sin datos');
  const label = page.locator('.trip-head .week-label');
  await expect(label).toHaveText(english ? 'No forecast · season guide · 10 am – 1 pm PT' :
    'Sin pronóstico · guía de temporada · 10:00 – 13:00 PT', {useInnerText: true});
  await expect(label).not.toContainText(/\/10|\b(?:Fishing|Pesca)\b/);
  await expect(week(page)).toHaveCount(7);
  await expect(week(page).and(page.locator('[aria-pressed=true]')).locator('small')).toHaveCount(0);
});

/** Each mark lies inside its own button, clear of the date and the score, and the week needs no scrolling. */
async function fits(page: Page): Promise<void> {
  const rows = await week(page).evaluateAll(all => all.map(b => {
    const box = (r: DOMRect) => ({left: r.left, right: r.right, top: r.top, bottom: r.bottom}), icon = b.querySelector('svg'), text = document.createRange();
    text.selectNodeContents(b.querySelector('b')!.firstChild!);
    return {button: box(b.getBoundingClientRect()), date: box(text.getBoundingClientRect()), score: box(b.querySelector('strong')!.getBoundingClientRect()),
      name: box(b.querySelector('span')!.getBoundingClientRect()), icon: icon && box(icon.getBoundingClientRect())};
  }));
  expect(rows).toHaveLength(7);
  for (const {button, date, score, name, icon} of rows) {
    expect(button.bottom - button.top).toBeCloseTo(rows[0].button.bottom - rows[0].button.top, 1);
    expect(Math.abs((date.left + date.right) / 2 - (button.left + button.right) / 2), 'the date stays centered').toBeLessThan(1);
    if (!icon) continue;
    expect(icon.left).toBeGreaterThanOrEqual(date.right - .5);
    expect(icon.right).toBeLessThanOrEqual(button.right + .5);
    expect(icon.top).toBeGreaterThanOrEqual(name.bottom - 2);
    expect(icon.bottom).toBeLessThanOrEqual(score.top + 1);
  }
  expect(await page.locator('.trip-head .days').evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
  expect(await sideScroll(page)).toBe(false);
}

const sizes = [[320, 568], [390, 844], [1280, 800]] as const;
test('Trip settings and About open the public cost answer in one tap', async ({page}) => {
  const scope = await serve(page, {events: []});
  await page.goto(scope + trip('Boat'));
  await page.locator('.top [data-do=settings]').click();
  const sheet = page.getByRole('dialog'), cost = sheet.getByRole('link', {name: 'Cost and accounts'});
  await expect(cost).toHaveAttribute('href', '/about#cost');
  await sheet.locator('[data-do=sources]').click();
  await expect(cost).toHaveAttribute('href', '/about#cost');
  await expect(sheet.getByRole('link', {name: 'how the scores work'})).toBeVisible();
});

test('the sustained wind reason follows the selected day and yields to a Gale Warning at return', async ({page}, info) => {
  const es = info.project.name === 'laptop', lang = es ? 'es' : 'en';
  const day = (t: number) => new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles', dateStyle: 'short'}).format(t * 1000);
  const friday = day(GUEST_START), saturday = day(SAT), back = GUEST_START + 6 * HOUR;
  const feed: Feed = {events: [], notice: 'Gale Warning', windLimit: true}, scope = await serve(page, feed);
  const why = page.locator('.decision [data-do=warnings]'), score = page.locator('.decision [data-do=comfort] .number');
  const wind = es ? /viento sostenido alcanza 10,1 kt/ : /Sustained wind reaches 10\.1 kt/;
  const bar = es ? /barra del puerto/ : /harbor bar/;
  const gale = es ? /Aviso de galerna.*13:00/ : /Gale Warning from 1:00 pm/;
  await page.goto(scope + trip('Boat', friday, lang));
  await expect(score).toHaveText('2/10');
  await expect(why).toContainText(wind);
  const sat = week(page).and(page.locator(`[data-do="day:${saturday}"]`));
  await sat.click();
  await expect(sat).toHaveAttribute('aria-pressed', 'true');
  await expect(score).toHaveText('5/10');
  await expect(why).not.toContainText(wind);
  feed.events = [[back, back + HOUR]];
  await page.goto('about:blank');
  await page.goto(scope + trip('Boat', friday, lang));
  await expect(score).toHaveText('1/10');
  await expect(why).toContainText(gale);
  await expect(why).toContainText(bar);
  await expect(why).not.toContainText(wind);
  await why.press('Enter');
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText(gale);
  await expect(sheet).toContainText(bar);
});

test('a late explanation of the bar never delays or replaces the advisory', async ({page}) => {
  const scope = await serve(page, {events: [[GUEST_START, SAT]]});
  const held = Promise.withResolvers<void>();
  await page.route('**/reasons.*.js', async route => { await held.promise; await route.fallback(); });
  await page.goto(scope + trip('Boat'), {waitUntil: 'domcontentloaded'});
  await page.locator('.decision .why').press('Enter');
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('Small Craft Advisory');
  await expect(sheet).not.toContainText('shallow water');
  held.resolve();
  await expect(sheet).toContainText('The harbor bar is shallow water');
  await expect(sheet).toContainText('PZZ670 covers 10 to 60 nautical miles offshore.');
  await expect(sheet).toContainText('Small Craft Advisory');
  expect(await sheet.evaluate(el => el.contains(document.activeElement))).toBe(true);
});

// AGE-10947: replay the Dec 30 Ventura 7 am case with the reported peaks and
// an equivalent Gale Warning. All dates and checks use the same fixed clock.
async function roughWarning(page: Page, place: string, lang: string, weather = 'rough') {
  await page.route('**/*', route => route.abort('blockedbyclient'));
  const scope = await serveGuest(page), region = place === 'ventura' ? 'santa-barbara-channel' : 'morro-bay';
  const start = GUEST_START + 12 * DAY, read = start - HOUR;
  const day = (offset: number) => new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles'}).format((start + offset * DAY) * 1000);
  await page.clock.setFixedTime(new Date(read * 1000));
  const run = weather === 'old' ? read - DAY : read;
  const point = {seaAt: run, windAt: run, second: {seaAt: run, windAt: run, missing: []},
    hours: Array.from({length: 33}, (_, i) => [start + i * HOUR, weather === 'calm' ? 4 : 11,
      weather === 'calm' ? 6 : i < 24 ? 22.8 : 19, 90, weather === 'calm' ? 2 : weather === 'incomplete' && i === 1 ? null : i < 24 ? 8.3 : 6.1,
      10, 2, 9, weather === 'fog' ? 900 : 9000])};
  const zones = place === 'ventura' ? ['PZZ650', 'PZZ673'] : ['PZZ645', 'PZZ670'];
  await page.route(`**/data/${region}.json`, route => route.fulfill({json: {
    id: region, saved: read, points: {ventura: point, central: point, north: point, south: point}, buoys: [], tides: {},
    zones: zones.map((zone, i) => ({zone, checked: read, events: i ? [] : [{name: 'Gale Warning', from: start, until: start + 2 * DAY, expires: start + 2 * DAY}]})),
  }}));
  return {url: scope + `?place=${place}&lang=${lang}#seeDay:trip:Boat:${day(0)}:7:reef-fish`, next: week(page).and(page.locator(`[data-do="day:${day(1)}"]`)), zones};
}

const roughReason = (es: boolean, next = false) => es
  ? 'Oleaje de 8.3 ft y ráfagas de 22.8 kt también harán que se sienta agitado.'
  : `Seas of ${next ? '6.1' : '8.3'} ft and gusts of ${next ? '19' : '22.8'} kt will feel rough too.`;

for (const place of ['ventura', 'morro-bay']) test(`the main Boat warning shares the existing rough-seas reason in ${place}`, async ({page}, info) => {
  const es = info.project.name === 'laptop', {url, zones} = await roughWarning(page, place, es ? 'es' : 'en');
  await page.setViewportSize({width: 320, height: 700});
  const held = Promise.withResolvers<void>();
  await page.route('**/reasons.*.js', async route => { await held.promise; await route.fallback(); });
  const decision = page.locator('.decision'), warning = decision.locator('[data-do=warnings]'), sheet = page.getByRole('dialog');
  const gale = es ? 'Aviso de galerna' : 'Gale Warning', hours = es ? '7:00 – 10:00 PT' : '7 am – 10 am PT';
  const reason = roughReason(es);
  try {
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    await expect(warning).toContainText(gale);
    await expect(decision.locator('.when')).toContainText(hours);
    await expect(decision.locator('[data-do=comfort] .number')).toHaveText('1/10');
    await expect(warning).not.toContainText(reason);
    await expect(sheet).not.toBeVisible();
    await warning.focus();
  } finally { held.resolve(); }
  await expect(warning).toContainText(reason);
  await expect(warning).toBeFocused();
  expect((await warning.innerText()).split(gale)).toHaveLength(2);
  await enlarge(decision, 2);
  expect(await sideScroll(page)).toBe(false);
  expect(await warning.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await warning.press('Enter');
  await expect(sheet.locator('.zone').first()).toContainText(gale);
  await expect(sheet).toContainText(es ? 'Consultado el' : 'Checked');
  for (const zone of zones) await expect(sheet.getByRole('link', {name: zone, exact: true}))
    .toHaveAttribute('href', `https://forecast.weather.gov/shmrn.php?mz=${zone.toLowerCase()}`);
  await page.keyboard.press('Escape');
  await decision.locator('[data-do=scores]').click();
  await expect(sheet.locator('[data-why]').first()).toContainText(reason);
});

test('a late rough-seas reason follows the new day and never changes the warning', async ({page}) => {
  const {url, next} = await roughWarning(page, 'ventura', 'en');
  const held = Promise.withResolvers<void>();
  await page.route('**/reasons.*.js', async route => { await held.promise; await route.fallback(); });
  const warning = page.locator('.decision [data-do=warnings]');
  try {
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    await expect(warning).toContainText('Gale Warning');
    await next.press('Enter');
    await expect(next).toHaveAttribute('aria-pressed', 'true');
    await expect(warning).toContainText('Gale Warning');
    await expect(warning).not.toContainText(/will feel rough/);
  } finally { held.resolve(); }
  await expect(warning).toContainText(roughReason(false, true));
  await expect(warning).not.toContainText(roughReason(false));
  await expect(next).toBeFocused();
});

for (const weather of ['unavailable', 'calm', 'old', 'incomplete', 'offline', 'fog']) test(`the main Boat warning stands alone with ${weather} explanation inputs`, async ({page, context}) => {
  const {url} = await roughWarning(page, 'ventura', 'en', weather);
  if (weather === 'unavailable') await page.route('**/reasons.*.js', route => route.abort());
  const requested = weather === 'unavailable' ? page.waitForEvent('requestfailed', {predicate: request => /\/reasons\./.test(request.url())}) :
    page.waitForResponse(response => /\/reasons\./.test(response.url()) && response.ok());
  const decision = page.locator('.decision'), warning = decision.locator('[data-do=warnings]');
  await page.goto(url);
  await requested;
  await expect(warning).toContainText('Gale Warning');
  if (weather === 'offline') {
    await expect(warning).toContainText(roughReason(false));
    await context.setOffline(true);
    await expect(decision.locator('h1')).toHaveText('Recheck the warning');
  }
  await expect(warning).toContainText('Gale Warning');
  await expect(warning).not.toContainText(/will feel rough/);
  if (weather === 'fog') {
    await expect(warning).not.toContainText(/visibility down/i);
    await decision.locator('[data-do=scores]').click();
    await expect(page.getByRole('dialog').locator('[data-why]').first()).toContainText('Visibility down');
    await page.keyboard.press('Escape');
  }
  await warning.click();
  await expect(page.getByRole('dialog')).toContainText('Gale Warning');
});

test('a Shore score opened before coastal readings arrive keeps its warning without offering boat limits', async ({page}) => {
  const scope = await serve(page, {events: [], coast: [[GUEST_START, SAT]]});
  const held = Promise.withResolvers<void>();
  await page.route('**/conditions.*.js', async route => { await held.promise; await route.fallback(); });
  const score = page.locator('.decision [data-do=scores]'), sheet = page.getByRole('dialog');
  try {
    await page.goto(scope + trip('Shore'), {waitUntil: 'domcontentloaded'});
    await score.click();
    await expect(sheet.locator('[data-why]').first()).toBeVisible();
    await sheet.locator('details.spot-score summary').click();
    await expect(sheet).toContainText('Coastal Flood Advisory');
    await expect(sheet).not.toContainText('our reference boat scores');
    await expect(sheet).toContainText('details for this fishing style');
  } finally { held.resolve(); }
  await page.keyboard.press('Escape');
  await expect(page.locator('.decision [data-do=comfort]')).toContainText('Shore comfort');
  await score.click();
  await expect(sheet).toContainText('Coastal Flood Advisory');
  await expect(sheet).not.toContainText('details for this fishing style');
  await expect(sheet).not.toContainText('our reference boat scores');
});

test('the weather link keeps words together at double text size with several notices', async ({page}) => {
  await page.setViewportSize({width: 320, height: 650});
  const scope = await serve(page, {events: [[now - HOUR, now + DAY]], coast: [[now - HOUR, now + HOUR]]});
  await page.goto(scope + trip('Boat'));
  const strip = page.locator('[data-current-alerts]');
  await expect(strip).toContainText('Coastal Flood Advisory');
  const link = strip.getByRole('link', {name: 'National Weather Service'});
  await expect(link).toBeVisible();
  const layout = await link.evaluate(a => {
    const box = a.closest<HTMLElement>('[data-current-alerts]')!;
    const sizes = [box, ...box.querySelectorAll<HTMLElement>('*')].map(el => [el, parseFloat(getComputedStyle(el).fontSize)] as const);
    for (const [el, size] of sizes) el.style.setProperty('font-size', 2 * size + 'px', 'important');
    const text = a.firstChild!, range = document.createRange();
    const lines = [...text.textContent!.matchAll(/\S+/g)].map(word => {
      range.setStart(text, word.index!);
      range.setEnd(text, word.index! + word[0].length);
      return range.getClientRects().length;
    });
    return {lines, overflow: box.scrollWidth - box.clientWidth};
  });
  expect(layout).toEqual({lines: [1, 1, 1], overflow: 0});
});

for (const mode of ['Charter', 'Boat']) for (const [width, height] of sizes) test(`${mode} at ${width} px: Saturday's notice shows on Friday and stays put`, async ({page}, info) => {
  await page.setViewportSize({width, height});
  const feed: Feed = {events: []}, scope = await serve(page, feed), sat = page.locator('.trip-head [data-do="day:2026-12-19"]');
  const open = async (link: string) => { await page.goto('about:blank'); await page.goto(scope + link); await expect(page.locator('.decision [data-do=comfort] .number')).toBeVisible(); };
  const shot = (name: string) => page.screenshot({path: info.outputPath(name + '.png'), animations: 'disabled'});
  await open(trip(mode));
  await expect(sat).not.toHaveAccessibleDescription(/Small Craft/);
  const key = page.locator('.trip-head .week-label span').filter({hasText: 'Alert'});
  await expect(key).toBeHidden();
  expect(await marked(page)).toBe('');
  const [height0, name, score] = [(await sat.boundingBox())!.height, await sat.getAttribute('aria-label'), await sat.locator('strong').textContent()];
  await expect(sat).toHaveAccessibleName(`${name} Poor`);
  await shot('friday-clear');

  // The same fishing number, and now a mark on Saturday alone.
  feed.events = [[SAT, SAT + 3 * HOUR]];
  await open(trip(mode));
  await expect(sat).toHaveAttribute('aria-pressed', 'false');
  await expect(sat).toHaveAccessibleName(`${name} Poor`);
  await expect(sat).toHaveAccessibleDescription(/^December 19, 2026 · 10 am – 1 pm PT · .*Small Craft Advisory/);
  await expect(key).toBeVisible();
  await expect(sat.locator('strong')).toHaveCSS('background-color', 'rgb(243, 246, 242)');
  expect([await marked(page), await sat.locator('strong').textContent(), (await sat.boundingBox())!.height]).toEqual(['19', score, height0]);
  await fits(page);
  await shot('friday-warned');
  await sat.focus();
  await page.keyboard.press('Enter');
  await expect(sat).toHaveAttribute('aria-pressed', 'true');
  await expect(sat.locator('strong')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(sat.locator('b svg')).toHaveCSS('color', 'rgb(255, 207, 117)');
  await expect(sat).toBeFocused();
  await expect(page.locator('.decision')).toContainText('Small Craft Advisory');
  await expect(page.locator('.decision [data-do=comfort] .number')).toHaveText('1/10');
  expect(await marked(page)).toBe('19');
  await fits(page);
  await shot('saturday-open');
  await week(page).first().click();
  await expect(week(page).first()).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.decision')).not.toContainText('Small Craft Advisory');
  expect(await marked(page)).toBe('19');

  // Another departure on the same day, whose hours the notice does not reach.
  await page.locator('.chips [data-do=window]').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('.days button:has(svg)')).toHaveCount(1);
  await shot('hours-sheet');
  await dialog.locator('[data-do$=":13"]').click();
  await expect(page.locator('.trip-head .week-label')).toContainText('1 pm – 4 pm');
  expect(await marked(page)).toBe('');

  // A whole week of notices, some days without weather.
  Object.assign(feed, {events: [[now, now + 9 * DAY]], hours: 60});
  for (const lang of ['en', 'es']) {
    await open(trip(mode, '2026-12-19', lang));
    await expect.poll(() => marked(page)).toBe('18 19 20 21 22 23 24');
    await expect(sat).toHaveAccessibleDescription(lang === 'en' ? /Small Craft Advisory/ : /^19 de diciembre de 2026 .*Advertencia para embarcaciones pequeñas/);
    await expect(page.locator('.trip-head [data-limited]').first()).toBeVisible();
    await fits(page);
    await shot('whole-week-' + lang);
  }
});

/** Larger text alone, from each element's own size. The icons keep theirs. */
const enlarge = (days: Locator, scale: number) => days.evaluate((strip, by) => {
  const all = [...strip.querySelectorAll<HTMLElement>('button, button :is(span, b, strong, small)')];
  const sizes = all.map(e => Number(e.dataset.size ??= String(parseFloat(getComputedStyle(e).fontSize))));
  all.forEach((e, i) => e.style.setProperty('font-size', sizes[i] * by + 'px', 'important'));
}, scale);

for (const [width, height] of sizes) for (const lang of ['en', 'es']) test(`poor ratings are visible before a tap at ${width} px in ${lang}`, async ({page}) => {
  await page.setViewportSize({width, height});
  await page.route('**/*', route => route.abort('blockedbyclient'));
  const scope = await serveGuest(page), region = 'santa-barbara-channel';
  const point = {seaAt: now, windAt: now, second: {seaAt: now, windAt: now, missing: []}, hours: Array.from({length: 54}, (_, i) => [
    GUEST_START + i * HOUR, i < 24 ? 4 : 28, i < 24 ? 6 : 32, 90, i < 24 ? 2 : 8, 10, 2, 9, 9000])};
  const sunday = GUEST_START + 2 * DAY, advisory = 'Gale Warning';
  await page.route('**' + scope + 'data/' + region + '.json', route => route.fulfill({json: {
    id: region, saved: now, points: {ventura: point, 'santa-barbara': point}, buoys: [],
    tides: {checked: now, turns: [[now, 'L', 1], [GUEST_START + 4 * HOUR, 'H', 5]]},
    zones: ['PZZ650', 'PZZ673'].map((zone, i) => ({zone, checked: now,
      events: i ? [] : [{name: advisory, from: sunday, until: sunday + 3 * HOUR, expires: sunday + 3 * HOUR}]})),
  }}));

  const poor = lang === 'es' ? 'Malo' : 'Poor', word = new RegExp(` ${poor}$`);
  const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles'}).format(GUEST_START * 1000);
  for (const place of ['ventura', 'santa-barbara']) {
    await page.goto(scope + `?place=${place}&lang=${lang}#seeDay:trip:Boat:${day}:7:halibut`);
    const days = week(page), [today, rough, warned, missing] = [0, 1, 2, 3].map(i => days.nth(i));
    await expect(today).toHaveAttribute('aria-pressed', 'true');
    await expect(rough.locator('strong')).toHaveText('1.5');
    await expect(rough.locator('small')).toHaveText(poor);
    await expect(rough.locator('small')).toBeVisible();
    await expect(rough).toHaveAccessibleName(word);
    await expect(rough).not.toHaveAttribute('data-limited', '');
    await expect(rough.locator('strong')).toHaveCSS('background-color', 'rgb(243, 246, 242)');
    await expect(rough.locator('svg')).toHaveCount(0);
    await expect(today.locator('strong')).toHaveText('4.8');
    await expect(today.locator('small')).toHaveCount(0);
    await expect(days.locator('small')).toHaveCount(6);
    await expect(warned.locator('svg')).toBeVisible();
    await expect(warned.locator('small')).toHaveText(poor);
    await expect(warned).toHaveAccessibleDescription(lang === 'es' ? /Aviso de galerna/ : /Gale Warning/);
    await expect(missing).toHaveAttribute('data-limited', '');
    await expect(missing).toHaveAccessibleDescription(lang === 'es' ? /Datos limitados/ : /Limited data/);
    await expect(missing.locator('svg')).toHaveCount(0);
    await fits(page);

    await enlarge(page.locator('.trip-head .days'), 2);
    expect(await sideScroll(page)).toBe(false);
    for (const button of await days.all()) {
      await button.scrollIntoViewIfNeeded();
      await button.focus();
      await expect(button).toBeFocused();
      await expect(button).toBeInViewport({ratio: .99});
      const label = button.locator('small');
      if (await label.count()) expect(await label.evaluate(el => {
        const word = el.getBoundingClientRect(), box = el.closest('button')!.getBoundingClientRect();
        return word.left >= box.left && word.right <= box.right && word.bottom <= box.bottom;
      })).toBe(true);
    }
    await rough.press('Enter');
    await expect(rough).toHaveAttribute('aria-pressed', 'true');
    await expect(rough).toBeFocused();
    await expect(today).toHaveAttribute('aria-pressed', 'false');
    await expect(warned.locator('svg')).toBeVisible();
  }
});

// Bug caught: with larger text the marks left their own buttons, by up to 10 px, and stood at the next date.
for (const width of [320, 390]) for (const lang of ['en', 'es']) test(`larger text at ${width} px in ${lang}: each mark stays in its own day`, async ({page}, info) => {
  await page.setViewportSize({width, height: 844});
  const feed: Feed = {events: []}, scope = await serve(page, feed);
  for (const [name, until, count] of [['one', SAT + 3 * HOUR, 1], ['seven', now + 9 * DAY, 7]] as const) {
    feed.events = [[count === 1 ? SAT : now, until]];
    await page.goto('about:blank');
    await page.goto(scope + trip('Boat', '2026-12-18', lang));
    await expect(week(page).locator('svg')).toHaveCount(count);
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.locator('.chips [data-do=window]').click();
    const sheet = page.getByRole('dialog').locator('.days');
    await expect(sheet.locator('svg')).toHaveCount(count);
    for (const days of [sheet, page.locator('.trip-head .days')]) {
      const place = days === sheet ? 'sheet' : 'trip';
      if (place === 'trip') { await page.keyboard.press('Escape'); await expect(sheet).toHaveCount(0); }
      for (const scale of [1, 1.25, 1.5, 2]) {
        await enlarge(days, scale);
        const seen = await days.evaluate(strip => ({scroll: strip.scrollWidth - strip.clientWidth, buttons: [...strip.querySelectorAll('button')].map(button => {
          const box = button.getBoundingClientRect(), text = (e: Element) => { const r = document.createRange(); r.selectNodeContents(e.firstChild!); return r.getBoundingClientRect(); };
          const [name, date, score] = ['span', 'b', 'strong'].map(tag => text(button.querySelector(tag)!)), icon = button.querySelector('svg')?.getBoundingClientRect();
          return {width: box.width, height: box.height, center: (date.left + date.right - box.left - box.right) / 2,
            // The least room between each text and the button's edges, then around the mark: date, edge, weekday, score.
            text: Math.min(...[name, date, score].flatMap(r => [r.left - box.left, box.right - r.right, r.top - box.top, box.bottom - r.bottom])),
            icon: icon && [icon.left - date.right, box.right - icon.right, icon.top - name.bottom, score.top - icon.bottom]};
        })}));
        const at = `${name} ${place} ${scale}`;
        await info.attach(at, {body: JSON.stringify(seen), contentType: 'application/json'});
        expect(seen.buttons, at).toHaveLength(7);
        for (const {height, center, text, icon} of seen.buttons) {
          expect(height, at).toBeCloseTo(seen.buttons[0].height, 1);
          expect(Math.abs(center), at + ': the date stays centered').toBeLessThan(1);
          expect(text, at + ': no text is cut off').toBeGreaterThanOrEqual(-.1);
          if (icon) expect(Math.min(...icon), at + ': the mark is inside').toBeGreaterThanOrEqual(-.1);
        }
        if (scale === 1) {
          expect(seen.scroll, at).toBeLessThanOrEqual(0);
          for (const button of seen.buttons) expect(Math.abs(button.width - seen.buttons[0].width), at + ': equal days').toBeLessThan(.1);
        }
        expect(await sideScroll(page), at).toBe(false);
        await page.screenshot({path: info.outputPath(at.replaceAll(' ', '-') + '.png'), animations: 'disabled'});
      }
    }
    // The last day can still be reached and opened at twice the size.
    const last = week(page).last();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport({ratio: .99});
    await page.screenshot({path: info.outputPath(name + '-trip-2-end.png'), animations: 'disabled'});
    await last.click();
    await expect(last).toHaveAttribute('aria-pressed', 'true');
  }
});

test('single-digit dates, a missed check and a saved copy keep the mark without calling the notice current', async ({page, context}, info) => {
  await page.setViewportSize({width: 320, height: 568});
  const feed: Feed = {events: [[SAT, SAT + 3 * HOUR]], checked: null}, scope = await serve(page, feed), sat = page.locator('.trip-head [data-do="day:2026-12-19"]');
  await page.goto(scope + trip('Boat'));
  await expect(sat).toHaveAccessibleDescription(/ · Check alerts · Small Craft Advisory on file — treat this as a poor time to head out until you check for updates\.$/);
  await fits(page);
  await context.setOffline(true);
  await expect(sat).toHaveAccessibleDescription(/ · Offline · Small Craft Advisory on file/);
  await fits(page);
  await page.screenshot({path: info.outputPath('offline.png'), animations: 'disabled'});
  await context.setOffline(false);
  // No notice and no check: nothing is marked, and the week does not say it is clear.
  feed.events = [];
  await page.goto('about:blank');
  await page.goto(scope + trip('Boat'));
  await expect(sat).toHaveAccessibleDescription(/ · Check alerts$/);
  expect(await marked(page)).toBe('');
  // New Year's week, from a page opened two weeks later.
  const later = GUEST_START + 14 * DAY;
  await page.clock.setFixedTime(new Date((later - HOUR) * 1000));
  feed.events = [[later, later + 9 * DAY]];
  await page.goto('about:blank');
  await page.goto(scope + trip('Charter', '2027-01-02'));
  await expect.poll(() => marked(page)).toBe('01 02 03 04 05 06 07');
  await expect(sat).toHaveCount(0);
  await fits(page);
  await page.screenshot({path: info.outputPath('single-digits.png'), animations: 'disabled'});
});

// The visitor can compare a beach or dive before opening the date, even while a marine notice is listed first.
for (const mode of ['Shore','Spearfishing']) test('coastal warnings follow the chosen hours for '+mode,async({page},info)=>{
  const feed:Feed={events:[[SAT,SAT+3*HOUR]]},scope=await serve(page,feed),sat=week(page).nth(1);
  const open=async()=>{
    await page.goto('about:blank');
    await page.goto(scope+trip(mode));
    await expect(sat).toBeVisible();
    await expect(page.locator('.decision')).toBeVisible();
    await page.evaluate(async()=>{await document.fonts.ready;});
  };
  const shot=(name:string)=>page.screenshot({path:info.outputPath(mode+'-'+name+'.png'),animations:'disabled'});
  await open();
  await expect(sat).not.toHaveAccessibleDescription(/Small Craft/);
  expect(await marked(page)).toBe('');
  const score=await sat.locator('strong').textContent();
  await shot('marine-only');
  feed.coast=[[SAT,SAT+3*HOUR]];
  await open();
  await expect(sat).toHaveAttribute('aria-pressed','false');
  await expect(sat).toHaveAccessibleDescription(/10 am – 1 pm PT .*Coastal Flood Advisory/);
  await expect(sat).toHaveAccessibleDescription(/Small Craft/);
  expect([await marked(page),await sat.locator('strong').textContent()]).toEqual(['19',score]);
  await fits(page);
  await shot('coast');
  await sat.focus();
  await page.keyboard.press('Enter');
  await expect(sat).toHaveAttribute('aria-pressed','true');
  await expect(sat).toBeFocused();
  expect(await marked(page)).toBe('19');
  await shot('saturday');
  await page.locator('.chips [data-do=window]').click();
  const sheet=page.getByRole('dialog');
  await expect(sheet.locator('.days button:has(svg)')).toHaveAccessibleDescription(/Coastal Flood Advisory/);
  await shot('hours');
  await sheet.locator('[data-do$=":13"]').click();
  await expect(page.locator('.trip-head .week-label')).toContainText('1 pm – 4 pm');
  expect(await marked(page)).toBe('');
  await expect(sat).not.toHaveAccessibleDescription(/Coastal Flood Advisory/);
  await shot('afternoon');
  feed.events=[];
  await open();
  await expect(sat).toHaveAccessibleDescription(/Coastal Flood Advisory/);
  await expect(sat).not.toHaveAccessibleDescription(/Small Craft/);
  await fits(page);
  await shot('coast-alone');
});
