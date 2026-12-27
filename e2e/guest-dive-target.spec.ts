// AGE-5688 J265: the app tells a diver on the map to choose another target for crab, salmon or lobster. The same words have
// to be in the species list, on Trip, in the saved trip, on both pictures and on a friend's screen, beside the dated guide
// notice and any weather warning. On the built edition, with a synthetic week and no network.
import type {Locator, Page} from '@playwright/test';
import {landZones} from '../release/rebuild-a/server/worker/regions.mjs';
import {test, expect} from './fixtures.ts';
import {guestEdition, serveGuest, sharedGuestURL, sideScroll} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
/** Tue Dec 22, 9 pm PT. */
const NOW = Date.parse('2026-12-23T05:00:00Z') / 1000;
/** Sun Dec 27, 10 am PT. */
const START = Date.parse('2026-12-27T18:00:00Z') / 1000;
const TARGET = 'Choose another target for spearfishing.';
const LOBSTER = 'Divers may take spiny lobster by hand only. Choose a finfish for spearfishing.';
const GUIDE = 'The dated guide lists a health closure. Check CDFW notices.';
const GUIDE_LINK = 'Health closure in the dated guide';
const GALE = {name: 'Gale Warning', from: START - 3600, until: START + 6 * 3600, expires: START + 6 * 3600};

/** Knots, feet, and inches of rain in the 72 hours before START and in the three hours from it. Without `before` the forecast has no rain. */
interface Weather {wind?: number | null; gust?: number; seas?: number | null; before?: number; during?: number}
/** The marine zones have `events`, the first land zone `land`. Chart files named in `lost` answer 404. */
async function serveWeek(page: Page, events: object[] = [], land: object[] = [], lost?: RegExp, {wind = 4, gust = 6, seas = 2, before, during = 0}: Weather = {}): Promise<string> {
  const scope = await serveGuest(page), {directory} = await guestEdition();
  await page.clock.setFixedTime(new Date(NOW * 1000));
  await page.route('**/feeds/**', route => route.fulfill({status: 404}));
  await page.route('**' + scope + 'data/*.json', route => {
    const region = new URL(route.request().url()).pathname.match(/([a-z-]+)\.json$/)![1]!, area = directory.areas.find(a => a.region === region);
    if (!area) return route.fallback();
    const times = Array.from({length: 180}, (_, i) => NOW + i * 3600);
    const point = {windAt: NOW, seaAt: NOW, hours: times.map(t => [t, wind, gust, 90, seas, 10, 2, 9, 15000]),
      ...before !== undefined && {coast: times.map(t => [t, wind, gust, 25.4 * (t < START ? before / 72 : during / 3)])}};
    return route.fulfill({json: {id: region, saved: NOW, buoys: [], tides: {}, points: Object.fromEntries([area, ...directory.ports.filter(p => p.region === region)].map(p => [p.point, point])),
      zones: area.zones.map(zone => ({zone, checked: NOW, events})), shore: landZones.get(region)!.map((zone,i) => ({zone, checked: NOW, events: i ? [] : land}))}});
  });
  if (lost) await page.route(lost, route => route.fulfill({status: 404}));
  await page.addInitScript(() => {
    // Nothing leaves the page. Keep the copied link, and what each picture really draws: its text alternative is written separately.
    const drawn = new WeakMap<HTMLCanvasElement, object[]>(), draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, limit) {
      const width = this.measureText(text).width, size = Number(this.font.match(/([\d.]+)px/)![1]);
      drawn.set(this.canvas, [...drawn.get(this.canvas) ?? [], {text, x, y, width, limit: limit ?? width, size, align: this.textAlign, base: this.textBaseline}]);
      return limit === undefined ? draw.call(this, text, x, y) : draw.call(this, text, x, y, limit);
    };
    Object.assign(window, {copied: '', drawnOn: (canvas: HTMLCanvasElement) => drawn.get(canvas) ?? []});
    Object.defineProperty(navigator, 'share', {value: undefined});
    Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (text: string) => { Object.assign(window, {copied: text}); }}});
  });
  return scope;
}

interface Line {text: string; x: number; y: number; width: number; limit: number; size: number; align: string; base: string}
/** Open the picture in the share sheet and check both formats: `says` is drawn whole, in the frame, clear of other words, and in the text alternative. */
async function pictures(page: Page, says: string[], never: string[] = []): Promise<void> {
  const sheet = page.getByRole('dialog');
  await sheet.locator('[data-picture] summary').click();
  for (const [format, height] of [['Post', 1350], ['Story', 1920]] as const) {
    await sheet.locator(`[data-height="${height}"]`).click();
    const picture = sheet.locator(`canvas[role=img][height="${height}"]`);
    await expect(picture).toBeVisible();
    await expect(sheet.locator('[data-picture] [role=status]')).toHaveText(`1080 × ${height} · PNG`);
    const alt = await picture.getAttribute('aria-label') ?? '';
    const lines = (await picture.evaluate(canvas => (window as unknown as {drawnOn(c: Element): Line[]}).drawnOn(canvas))).filter(l => l.base !== 'middle' && l.text);
    const words = lines.map(l => l.text).join(' ');
    expect(words, format).not.toContain('…');
    for (const text of says) {
      expect(words, format).toContain(text);
      expect(alt, format).toContain(text.replace(/\.$/, ''));
    }
    for (const text of never) { expect(words, format).not.toContain(text); expect(alt, format).not.toContain(text.replace(/\.$/, '')); }
    const boxes = lines.map(l => {
      const width = Math.min(l.width, l.limit), left = l.align === 'right' ? l.x - width : l.align === 'center' ? l.x - width / 2 : l.x;
      return {...l, left, right: left + width, top: l.y - l.size * .74, bottom: l.y + l.size * .2};
    });
    for (const [i, a] of boxes.entries()) {
      expect(a.left >= 0 && a.right <= 1080 && a.top >= 0 && a.bottom <= height, format + ' frame: ' + a.text).toBe(true);
      if (says.some(text => text.includes(a.text))) expect(a.width, format + ' squeezed: ' + a.text).toBeLessThanOrEqual(a.limit + 1);
      for (const b of boxes.slice(i + 1))
        expect(a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom, format + ' overlap: ' + a.text + ' / ' + b.text).toBe(false);
    }
  }
}

test.describe('guest dive target', () => {
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
  });
  const trip = (target: string, mode = 'Spearfishing', view = 'trip') => `#seeDay:${view}:${mode}:2026-12-27:10:${target}`;
  const act = (page: Page, name: string) => page.locator(`[data-do="${name}"]:visible`).first().click();
  const share = (page: Page) => page.getByRole('button', {name: /^Share or save/}).click();
  /** The words are on screen: laid out, not clipped sideways. */
  const reads = async (box: Locator, text: string) => {
    const line = box.getByText(text, {exact: true}).first();
    await expect(line).toBeVisible();
    expect(await line.evaluate(e => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth)).toBe(true);
  };

  test('one check from the species list to the saved trip, both pictures and a friend', async ({page, browser}, info) => {
    const scope = await serveWeek(page), main = page.getByRole('main'), sheet = page.getByRole('dialog');
    await page.goto(scope + '?place=santa-cruz' + trip('reef-fish'));
    await expect(main.getByRole('heading', {level: 1})).toBeVisible();
    await expect(main).not.toContainText(TARGET);
    await act(page, 'target');
    await expect(sheet.getByRole('button', {name: 'Dungeness crab ' + TARGET})).toBeVisible();
    await expect(sheet.getByText(TARGET)).toHaveCount(await sheet.locator('[data-do="setTarget:dungeness"], [data-do="setTarget:salmon"], [data-do="setTarget:lobster"]').count());
    await act(page, 'setTarget:dungeness');

    // The guest's own choice stays, with its scores.
    await expect(page).toHaveURL(new RegExp(trip('dungeness') + '$'));
    await reads(main, TARGET);
    await expect(main.locator('.scores')).toContainText(/Fishing outlook\s*\d/);
    await expect(main.getByRole('link', {name: GUIDE_LINK})).toBeVisible();
    await act(page, 'scores');
    await reads(sheet, TARGET);
    await act(page, 'dismiss');

    await share(page);
    await reads(sheet, TARGET);
    await expect(sheet.getByRole('link', {name: GUIDE_LINK})).toBeVisible();
    await pictures(page, [TARGET, GUIDE]);
    await sheet.getByRole('button', {name: 'Copy link'}).click();
    const tripLink = await page.evaluate(() => (window as unknown as {copied: string}).copied);
    await act(page, 'pinTrip');
    await expect(main.locator('.snapshot .saving')).toHaveText(/^Trip saved|offline copy/); // No service worker in this spec.

    // The saved departure reopens from the app's own address, with its own day, hour, style and target.
    await page.goto(scope);
    await expect(main.locator('.days [aria-pressed=true]')).toHaveAttribute('data-do', 'day:2026-12-27');
    await expect(main.locator('.chips')).toContainText(/Spearfishing\s*Dungeness crab\s*10 am/);
    await reads(main, TARGET);
    await share(page);
    await expect(sheet.getByText('Saved on this device')).toBeVisible();
    await reads(sheet, TARGET);
    await act(page, 'dismiss');

    await page.getByRole('navigation').getByRole('button', {name: 'Map'}).click();
    await reads(page.locator('#legend'), TARGET);
    await act(page, 'pin:list');
    await reads(sheet, TARGET);
    await expect(sheet.getByRole('link', {name: GUIDE_LINK})).toBeVisible();
    await sheet.getByRole('button', {name: /Twin Lakes/}).click();
    await expect(sheet.getByRole('heading', {level: 2})).toContainText('Twin Lakes');
    await reads(sheet, TARGET);
    await expect(sheet.getByRole('link', {name: GUIDE_LINK})).toBeVisible();
    await act(page, 'shareSpot');
    await reads(sheet, TARGET);
    await pictures(page, [TARGET, GUIDE]);
    await sheet.getByRole('button', {name: 'Copy link'}).click();
    const spotLink = await page.evaluate(() => (window as unknown as {copied: string}).copied);
    await act(page, 'dismiss');
    expect(await sideScroll(page)).toBe(false);

    // A friend with nothing saved gets the same choice and the same words, from either link.
    for (const [link, spot] of [[tripLink, false], [spotLink, true]] as const) {
      const context = await browser.newContext({viewport: SIZES[info.project.name], serviceWorkers: 'block'}), friend = await context.newPage();
      // The second browser has no test fixtures. Only serve the built files and the week below.
      await context.route(/^https?:/, route => route.abort('blockedbyclient'));
      expect(new URL(link).origin).toBe(new URL(page.url()).origin);
      await serveWeek(friend);
      await friend.goto(await sharedGuestURL(new URL(link)));
      const seen = spot ? friend.getByRole('dialog') : friend.getByRole('main');
      if (spot) await expect(seen.getByRole('heading', {level: 2})).toContainText('Twin Lakes');
      await reads(seen, TARGET);
      await expect(seen.getByRole('link', {name: GUIDE_LINK})).toBeVisible();
      await expect(friend).toHaveURL(new RegExp(trip('dungeness', 'Spearfishing', spot ? 'map' : 'trip')));
      await context.close();
    }
  });

  test('a gale stays beside the target check on every form', async ({page}) => {
    const scope = await serveWeek(page, [GALE]), main = page.getByRole('main'), sheet = page.getByRole('dialog');
    const gale = 'Check the Gale Warning and watch the entry with your buddy.';
    await page.goto(scope + '?place=santa-cruz' + trip('dungeness'));
    await reads(main, TARGET);
    await expect(main.getByText(gale).first()).toBeVisible();
    await share(page);
    await pictures(page, [TARGET, GUIDE, gale]);
    await act(page, 'dismiss');
    await page.getByRole('navigation').getByRole('button', {name: 'Map'}).click();
    await act(page, 'pin:list');
    await reads(sheet, TARGET);
    await reads(sheet, 'Gale Warning · no dive recommendation.');
    // A target the check has nothing to say about keeps only the gale.
    await page.goto(scope + '?place=santa-cruz' + trip('halibut'));
    await expect(main.getByText(gale).first()).toBeVisible();
    await expect(main).not.toContainText(TARGET);
    await share(page);
    await pictures(page, [gale], [TARGET, GUIDE]);
  });

  test('other targets and other styles are not given the dive check', async ({page}) => {
    const scope = await serveWeek(page), main = page.getByRole('main'), sheet = page.getByRole('dialog');
    for (const [target, mode] of [['reef-fish', 'Spearfishing'], ['dungeness', 'Shore'], ['dungeness', 'Boat']] as const) {
      const crab = target === 'dungeness';
      await page.goto(scope + '?place=santa-cruz' + trip(target, mode));
      await expect(main.locator('.scores')).toContainText('/10');
      await expect(main).not.toContainText(TARGET);
      await expect(main.getByRole('link', {name: GUIDE_LINK})).toHaveCount(crab ? 1 : 0);
      if (crab) {
        await act(page, 'target');
        await expect(sheet.locator('[data-do="setTarget:dungeness"]')).toBeVisible();
        await expect(sheet).not.toContainText(TARGET);
        await act(page, 'dismiss');
      }
      await share(page);
      await expect(sheet).not.toContainText(TARGET);
      await pictures(page, crab ? [GUIDE] : [], crab ? [TARGET] : [TARGET, GUIDE]);
    }
  });

  test('the longer lobster check fits, in both languages and from an older link', async ({page}) => {
    const scope = await serveWeek(page, [GALE]), main = page.getByRole('main');
    await page.goto(scope + '?place=san-diego' + trip('lobster'));
    await reads(main, LOBSTER);
    await share(page);
    await pictures(page, [LOBSTER, 'Check the Gale Warning and watch the entry with your buddy.'], [GUIDE]);
    await page.goto(scope + '?place=san-diego&lang=es' + trip('lobster'));
    const spanish = 'Al bucear solo se permite capturar langosta espinosa con la mano. Para pescar con arpón, elige un pez.';
    await reads(main, spanish);
    await act(page, 'saveTrip');
    await pictures(page, [spanish]);
    expect(await sideScroll(page)).toBe(false);
  });

  // J230: the card and the link of Corona del Mar said it is inside a mapped restriction. Its Post and Story did not.
  const LIMIT = 'Mapped restriction · check limits', STOP = ' · no dive recommendation.', LIMIT_ES = 'Restricción en el mapa · comprueba los límites';
  const land = (name: string) => ({...GALE, name});
  const open = async (page: Page, pin: string) => {
    await page.locator('#spots .spot-pin', {hasText: pin}).click();
    await expect(page.getByRole('dialog').locator('[data-do="shareSpot"]')).toBeVisible();
  };

  test('both pictures of a restricted spot say so, and not those of the next spot or of the day', async ({page}) => {
    const scope = await serveWeek(page), sheet = page.getByRole('dialog'), map = scope + '?place=newport-beach&view=map&layer=species' + trip('kelp-bass', 'Spearfishing', 'map');
    await page.goto(map);
    await open(page, '1');
    await reads(sheet, LIMIT);
    await act(page, 'shareSpot');
    await pictures(page, [LIMIT, '1 · Corona del Mar'], [STOP]);
    await act(page, 'dismiss');
    // The same page moves on to a port whose first entry is on the same chart, outside its restrictions.
    await page.locator('.top .place').click();
    await page.locator('#search').fill('dana point');
    await page.locator('.coast-results').getByText('Dana Point').first().click();
    await expect(page.locator('.top .place')).toContainText('Dana Point');
    await page.getByRole('navigation').getByRole('button', {name: 'Map'}).click();
    await open(page, '1');
    await expect(sheet).not.toContainText(LIMIT);
    await act(page, 'shareSpot');
    await pictures(page, ['1 · '], [LIMIT, 'Corona del Mar', STOP]);
    await act(page, 'dismiss');
    // Back at Corona del Mar. Once its card is closed, the day shared from Trip is not about that spot.
    await page.goto(map);
    await open(page, '1');
    await act(page, 'dismiss');
    await page.getByRole('navigation').getByRole('button', {name: 'Trip'}).click();
    await share(page);
    await pictures(page, ['Newport Beach'], [LIMIT, 'Corona del Mar', STOP]);
  });

  test('the restriction stays whole beside several notices, the target check and a lost bottom survey', async ({page}) => {
    const four = ['Coastal Flood Warning', 'High Surf Warning', 'Coastal Flood Advisory', 'Beach Hazards Statement'];
    // The bottom survey is lost. The closed areas come in their own small file.
    const scope = await serveWeek(page, [], four.map(land), /\.habitat\.json$/), sheet = page.getByRole('dialog');
    const spot = (target: string, lang = 'en') => scope + `?place=newport-beach&view=map&layer=species&lang=${lang}` + trip(target, 'Spearfishing', 'map');
    for (const [target, lang, says] of [['kelp-bass', 'en', [LIMIT, ...four]], ['lobster', 'en', [LIMIT, LOBSTER, ...four]],
      ['kelp-bass', 'es', [LIMIT_ES, 'no se da ninguna recomendación de buceo.']]] as const) {
      await page.goto(spot(target, lang));
      await open(page, '1');
      // The picture leads with the notice that leads the card.
      const first = await sheet.locator('[data-notices] strong').first().innerText();
      expect(first).toContain(lang === 'es' ? 'no se da ninguna' : STOP);
      await act(page, 'shareSpot');
      await pictures(page, [first, ...says], target === 'kelp-bass' ? [TARGET, GUIDE] : []);
      await act(page, 'dismiss');
    }
  });

  // J293 and J294: a notice took the place of the wind and the seas on a dive picture, and a dry window hid the rain before it.
  const ROUGH = {wind: 25.7, gust: 37.5, seas: 13.4}, WEATHER = ['Wind up to 25.7 kt · gusts of 37.5 kt', 'Offshore seas up to 13.4 ft'];
  const RAIN = 'Port rain model · 3.43 in across 72 of 72 hours before departure.', RUNOFF = 'Rain runoff can cloud shallow water.', DRY = 'no rain forecast';
  const FOUR = ['Coastal Flood Warning', 'High Surf Warning', 'Coastal Flood Advisory', 'Beach Hazards Statement'];

  test('a dive picture gives the wind, gusts and seas beside a notice, for the day and for a spot', async ({page}) => {
    const scope = await serveWeek(page, [], [land('Coastal Flood Advisory')], undefined, {...ROUGH, before: 0});
    const says = ['Coastal Flood Advisory' + STOP, ...WEATHER, 'Check the Coastal Flood Advisory and watch the entry with your buddy.', 'Recheck the entry'];
    await page.goto(scope + '?place=bodega-bay' + trip('reef-fish'));
    await share(page);
    await pictures(page, [...says, 'Check local conditions and current rules.'], [DRY, 'Port rain model', RUNOFF]);
    await page.goto(scope + '?place=bodega-bay&view=map&layer=species' + trip('reef-fish', 'Spearfishing', 'map'));
    await open(page, '1');
    await act(page, 'shareSpot');
    // WebKit sets the footer, which is as before, 2 px wider than its box. Look for a part of it, so that its width is not checked.
    await pictures(page, [...says, '1 · ', 'Check conditions and current rules.'], [DRY, 'Port rain model', RUNOFF, LIMIT]);
    // The same day from shore keeps its own words.
    await page.goto(scope + '?place=bodega-bay' + trip('surfperch', 'Shore'));
    await share(page);
    await pictures(page, ['Check the Coastal Flood Advisory before going to the shore.'], [STOP, ...WEATHER]);
  });

  for (const [title, before, says, never] of [['rain before a dry dive window has its own sentence', 3.43, [RAIN, RUNOFF], []],
    ['a dry dive window after dry days says nothing about runoff', 0, [], ['Port rain model', RUNOFF]]] as const)
    test(title, async ({page}) => {
      const scope = await serveWeek(page, [], [], undefined, {before});
      await page.goto(scope + '?place=bodega-bay&view=map&layer=species' + trip('reef-fish', 'Spearfishing', 'map'));
      await open(page, '1');
      await act(page, 'shareSpot');
      await pictures(page, ['Wind up to 4 kt and ' + DRY, 'Offshore seas up to 2 ft. Gusts of 6 kt.', ...says], [STOP, ...never]);
    });

  test('a restricted spot with four notices, rough water, rain and a target check still has every word', async ({page}) => {
    const scope = await serveWeek(page, [], FOUR.map(land), undefined, {...ROUGH, before: 3.43, during: .24});
    for (const [target, lang, says] of [['lobster', 'en', [LIMIT, LOBSTER, WEATHER[0] + ' · Rain 0.24 in', WEATHER[1]!, RAIN, RUNOFF, ...FOUR, 'Coastal Flood Warning' + STOP]],
      ['lobster', 'es', [LIMIT_ES, 'Viento de hasta 25.7 kt · ráfagas de 37.5 kt', 'Oleaje mar adentro de hasta 13.4 ft', '3.43 in en 72 de las 72 horas previas a la salida.', 'puede enturbiar las zonas poco profundas.']]] as const) {
      await page.goto(scope + `?place=newport-beach&view=map&layer=species&lang=${lang}` + trip(target, 'Spearfishing', 'map'));
      await open(page, '1');
      await act(page, 'shareSpot');
      await pictures(page, [...says]);
      await act(page, 'dismiss');
    }
  });
});
