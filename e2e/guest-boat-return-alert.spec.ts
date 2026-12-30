import {test, expect} from './fixtures.ts';
import {serveGuest} from './guest-edition.ts';

const hour = 3600, day = '2026-12-29';
const start = Date.parse(`${day}T13:00:00-08:00`) / 1000, back = start + 3 * hour, now = start - 87 * 60;

for (const {place, region, language, width} of [
  {place: 'morro-bay', region: 'morro-bay', language: 'en', width: 390},
  {place: 'area-point-arguello-conception', region: 'point-arguello-conception', language: 'es', width: 1440},
]) test(`${region}: the Boat return gale is named on Trip, Post and Story (${language})`, async ({page}) => {
  const es = language === 'es';
  const gale = es ? 'Aviso de galerna' : 'Gale Warning';
  const advisory = es ? 'Advertencia para embarcaciones pequeñas' : 'Small Craft Advisory';
  await page.setViewportSize({width, height: 844});
  await page.route('**/*', route => route.abort('blockedbyclient'));
  const scope = await serveGuest(page);
  await page.clock.setFixedTime(new Date(now * 1000));
  const zones = (region === 'morro-bay' ? ['PZZ645', 'PZZ670'] : ['PZZ645', 'PZZ670', 'PZZ673']).map(zone => {
    const onset = zone === 'PZZ673' ? back + 6 * hour : back;
    return {zone, checked: now, events: [
      {name: 'Small Craft Advisory', from: now - 15 * 60, until: onset, expires: back + 4 * hour},
      {name: 'Gale Warning', from: onset, until: onset + 12 * hour, expires: back + 4 * hour},
    ]};
  });
  const point = {windAt: now, seaAt: now, second: {windAt: now, seaAt: now, missing: []},
    hours: Array.from({length: 11}, (_, i) => [start + (i - 4) * hour, 4, 6, 90, 2, 10, 2, 9, 9000])};
  for (const id of new Set([region, 'morro-bay'])) {
    await page.route(`**${scope}data/${id}.json`, route => route.fulfill({json: {
      id, saved: now, zones: id === 'morro-bay' ? zones.filter(z => z.zone !== 'PZZ673') : zones,
      buoys: [], tides: {}, points: {central: point, north: point, south: point},
    }}));
  }
  await page.addInitScript(() => {
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      if (this.canvas.width === 1080) this.canvas.dataset.ink = (this.canvas.dataset.ink || '') + ' ' + text;
      if (maxWidth === undefined) fill.call(this, text, x, y);
      else fill.call(this, text, x, y, maxWidth);
    };
  });
  await page.goto(`${scope}?place=${place}&lang=${language}#seeDay:trip:Boat:${day}:13:reef-fish`);
  const strip = page.locator('[data-current-alerts]');
  const returnGale = es ? /Aviso de galerna desde las 16:00/ : /Gale Warning from 4:00 pm/;
  await expect(strip).toContainText(returnGale);
  await expect(strip).toContainText(es ? /Durante esta salida.*Advertencia para embarcaciones pequeñas/ : /During this trip.*Small Craft Advisory/);
  await expect(strip).toContainText(es ? 'Alertas en este momento' : 'Alerts now');
  const decision = page.locator('.decision');
  await expect(decision).toContainText(returnGale);
  await expect(decision).not.toContainText(/Calmer at this point|Mar más tranquilo en este punto/);
  await page.locator('.decision .why').click();
  const sheet = page.getByRole('dialog');
  const namedGales = sheet.locator('.zone:visible').filter({hasText: gale});
  const laterGales = sheet.locator(es ? 'h3:text-is("Después de este viaje") ~ .zone:visible' : 'h3:text-is("After this trip") ~ .zone:visible').filter({hasText: gale});
  await expect(namedGales).toHaveCount(es ? 3 : 2);
  await expect(laterGales).toHaveCount(es ? 1 : 0);
  if (es) {
    await expect(laterGales).toContainText('PZZ673');
    await expect(laterGales).toContainText('22:00');
  }
  const selectedGales = namedGales.filter({hasNotText: 'PZZ673'});
  await expect(selectedGales).toHaveCount(2);
  await expect(selectedGales.nth(0)).toContainText('PZZ645');
  await expect(selectedGales.nth(1)).toContainText('PZZ670');
  await page.keyboard.press('Escape');

  await page.locator('[data-do=saveTrip]').click();
  const pictures = sheet.locator('details[data-picture]');
  await pictures.locator('summary').click();
  for (const height of [1350, 1920]) {
    await pictures.locator(`[data-height="${height}"]`).click();
    const canvas = pictures.locator(`canvas[height="${height}"]`);
    await expect(canvas).toHaveAccessibleName(new RegExp(`${gale}.*${advisory}`, 's'));
    await expect(canvas).toHaveAccessibleName(returnGale);
    await expect(canvas).toHaveAttribute('data-ink', new RegExp(`${gale}.*${advisory}`, 's'));
    if (!es) await expect(canvas).toHaveAccessibleName(/harbor bar/);
  }
  await page.keyboard.press('Escape');

  // Point Sal is a regional forecast without a launch; replay the Morro plan in both languages.
  if (es) await page.goto(`${scope}?place=morro-bay&lang=${language}#seeDay:trip:Boat:${day}:13:reef-fish`);
  await page.locator('[data-do=dayPlan]').click();
  const plan = page.locator('.boat-editor'), returns = plan.locator('select[name=back]');
  await returns.selectOption('15');
  await expect(plan).not.toContainText(gale);
  await returns.selectOption('16');
  await expect(plan).toContainText(returnGale);
  await expect(plan).toContainText(es ? 'Orden de las paradas' : 'Stop order');
  await expect(plan).toContainText(es ? `${advisory} hasta las 16:00` : `${advisory} until 4:00 pm`);
  await expect(plan).toContainText(es ? 'No usar para navegar' : 'Not for navigation');
});
