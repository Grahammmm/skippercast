// AGE-5688 (J306): a saved dive trip said how much rain the port model has in the 72 hours before departure. Reopened without
// a signal it said nothing about that rain, only that wind may disturb the surface, so a wet week looked like a dry one. On the
// built edition with its real service worker, on the loopback site of e2e/guest-first-save.spec.ts, with an invented forecast.
import type {BrowserContext, Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers: 'allow'});

const HOUR = 3600, now = () => Math.floor(Date.now() / 1000);
const RUNOFF = 'Rain runoff can cloud shallow water.', WIND = 'Wind may disturb the surface.', RECHECK = 'Check for recent runoff.';
const NONE = 'No pre-trip rain history here.', LABEL = /Saved forecast · .+ PT\. Port rain model/;
const rain = (inches: string, hours = 72) => `Port rain model · ${inches} in across ${hours} of 72 hours before departure.`;

/** Rain in inches over the 72 hours before `start`, none during the trip, and wind that can disturb the surface. */
interface Rain {inches?: number; hours?: number; windAt?: number; seaAt?: number; saved?: number}
function forecast(start: number, {inches, hours = 72, windAt, seaAt, saved}: Rain) {
  return (pack: any) => {
    for (const point of Object.values<any>(pack.points)) {
      const first = point.hours[0][0];
      point.hours = point.hours.map((row: number[]) => [row[0], 12, 14, ...row.slice(3)]);
      if (inches !== undefined) point.coast = Array.from({length: 192}, (_, i) => first + i * HOUR)
        .filter(t => t >= start || t >= start - hours * HOUR).map(t => [t, 12, 14, t < start ? inches * 25.4 / 72 : 0]);
      if (windAt) point.windAt = windAt;
      if (seaAt) point.seaAt = seaAt;
    }
    return {...pack, saved: saved ?? pack.saved};
  };
}

/** 10 am PT four days from now, so that all 72 hours before it are in the forecast. */
async function departure(page: Page) {
  return page.evaluate(() => {
    const at = new Date(Date.now() + 4 * 86400_000), day = at.toLocaleDateString('en-CA', {timeZone: 'America/Los_Angeles'});
    const noon = Date.parse(day + 'T12:00:00Z'), shown = Number(new Date(noon).toLocaleString('en-US', {timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false}));
    return {day, start: noon / 1000 + (10 - shown) * 3600};
  });
}
const entry = (page: Page) => page.locator('section[data-style="Spearfishing"]');
const act = (page: Page, name: string) => page.locator(`[data-do="${name}"]:visible`).first();
const signal = async (context: BrowserContext, site: GuestOrigin, on: boolean) => { site.down = !on; await context.setOffline(!on); };
/** Wait until the whole trip is on the device, then return its address. */
async function save(page: Page, site: GuestOrigin, day: string, lang = 'en') {
  await page.goto(`${site.scope}?place=morro-bay&lang=${lang}#seeDay:trip:Spearfishing:${day}:10:halibut`);
  await expect(entry(page)).toBeVisible();
  // Start this comparison from a downloaded forecast, before choosing a departure to keep.
  await expect(page.locator('.snapshot')).toHaveAttribute('data-saved', 'true');
  await expect(act(page, 'saveTrip')).toHaveAttribute('aria-pressed', 'false');
  await act(page, 'saveTrip').click();
  await act(page, 'pinTrip').click();
  await expect(act(page, 'saveTrip')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.snapshot').getByText(/^(Trip & map saved offline|Salida y mapa guardados sin conexión)$/).filter({visible: true})).toBeVisible();
  return page.url();
}
/** The saved day, hour and style, without a comfort number. */
async function reopened(page: Page, day: string) {
  await expect(page.locator(`[data-do="day:${day}"]`)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.chips .time')).toHaveText('10 am');
  await expect(page.getByRole('main')).toContainText(/Offline forecast|Forecast out of date/);
  await expect(page.locator('.scores')).toContainText(/Dive comfort\s*Unavailable/);
}

test.describe('rain before a saved dive', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  test('stays with the trip when the signal goes, says it is saved, and gives way to a new forecast', async ({page, context, site}) => {
    await page.goto('/llms.txt');
    const {day, start} = await departure(page);
    // J415: the original rain run, wave run and save must be distinguishable.
    const saved = now() - 60, windAt = saved - 5 * HOUR, seaAt = saved - 2 * HOUR;
    const stamp = (at: number, join: string) => {
      const date = new Date(at * 1000), timeZone = 'America/Los_Angeles';
      const day = date.toLocaleDateString('en-US', {timeZone, month: 'short', day: 'numeric'});
      const time = date.toLocaleTimeString('en-US', {timeZone, hour: 'numeric', minute: '2-digit'}).toLowerCase();
      return day + join + time.replace(/\s/g, ' ') + ' PT';
    };
    const caption = 'Saved forecast · model run ' + stamp(windAt, ' · ') + '. ' + rain('0.53');
    site.forecast = forecast(start, {inches: .53, windAt, seaAt, saved});
    const address = await save(page, site, day), card = entry(page);
    const online = async (p: Page) => {
      await expect(entry(p)).toContainText(rain('0.53'));
      await expect(entry(p)).toContainText(RUNOFF);
      await expect(entry(p)).not.toContainText('Saved forecast');
    };
    await online(page);
    await expect(card.locator('.measures')).toContainText(/Rain\s*0 in/);

    // The open tab, then new tabs that only the worker can answer.
    await signal(context, site, false);
    for (const link of [null, address, site.scope]) {
      const tab = link ? await context.newPage() : page;
      if (link) expect((await tab.goto(link))?.fromServiceWorker()).toBe(true);
      await reopened(tab, day);
      await expect(entry(tab)).toContainText(caption);
      await expect(tab.locator('.trip-head .snapshot')).toContainText('Saved ' + stamp(saved, ' '));
      await expect(entry(tab)).toContainText(rain('0.53'));
      await expect(entry(tab)).toContainText(RUNOFF);
      await expect(entry(tab)).toContainText(/Underwater visibility.*Unknown/s);
      await expect(entry(tab)).not.toContainText(WIND);
      const line = entry(tab).getByText('Port rain model');
      expect(await line.evaluate(e => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth)).toBe(true);
      if (link === site.scope) {
        await tab.getByRole('button', {name: /^Share or save/}).click();
        await tab.getByRole('dialog').locator('[data-picture] summary').click();
        const picture = tab.getByRole('dialog').locator('canvas[role=img]');
        for (const text of [rain('0.53'), RUNOFF, 'Saved forecast', 'Offline snapshot. Recheck the forecast and all marine alerts.'])
          await expect(picture).toHaveAttribute('aria-label', new RegExp(text.replace(/\.$/, '').replace(/[.]/g, '\\.')));
        await tab.locator('[data-do="dismiss"]:visible').first().click();
        await act(tab, 'view:map').click();
        await act(tab, 'pin:list').click();
        await expect(tab.getByRole('dialog')).toContainText('Offline. Recheck conditions before comparing.');
        await expect(tab.getByRole('dialog')).toContainText(caption);
        await expect(tab.getByRole('dialog')).toContainText(RUNOFF);
      }
      if (link) await tab.close();
    }

    // Back online with a newer, wetter forecast.
    site.forecast = forecast(start, {inches: 1.2, saved: now(), windAt: now()});
    await signal(context, site, true);
    await expect(card).toContainText(rain('1.2'));
    await expect(card).not.toContainText('Saved forecast');
    await expect(page.locator('.scores')).toContainText(/Dive comfort\s*\d/);
  });

  // What is unknown says so. It is never the dry hours of the trip, or no word at all.
  for (const [title, before, says, never] of [
    ['part of the hours', {inches: .72, hours: 37}, [/Saved forecast · .+ PT\./, 'in across 37 of 72 hours before departure.', RECHECK, RUNOFF], [NONE]],
    ['no rain history', {}, [NONE, RECHECK], ['Port rain model', RUNOFF]],
    ['a wind and rain run from the future', {inches: .53, windAt: now() + 6 * HOUR}, [NONE, RECHECK], ['Port rain model', RUNOFF]],
    ['a run past its age limit', {inches: .53, windAt: now() - 19 * HOUR}, [NONE, RECHECK], ['Port rain model', RUNOFF]],
    ['72 dry hours', {inches: 0}, [LABEL, rain('0')], [NONE, RECHECK, RUNOFF]],
  ] as [string, Rain, (string | RegExp)[], string[]][])
    test(`a saved trip with ${title} says the same without a signal`, async ({page, context, site}) => {
      await page.goto('/llms.txt');
      const {day, start} = await departure(page);
      site.forecast = forecast(start, before);
      await save(page, site, day);
      await signal(context, site, false);
      const tab = await context.newPage();
      await tab.goto(site.scope);
      await reopened(tab, day);
      for (const text of says) await expect(entry(tab)).toContainText(text);
      for (const text of never) await expect(entry(tab)).not.toContainText(text);
    });

  test('a copy older than 18 hours no longer gives its rain, and a Spanish one is labelled in Spanish', async ({page, context, site}) => {
    await page.goto('/llms.txt');
    const {day, start} = await departure(page);
    site.forecast = forecast(start, {inches: .53});
    const address = await save(page, site, day, 'es');
    await signal(context, site, false);
    const fresh = await context.newPage();
    await fresh.goto(address);
    await expect(entry(fresh)).toContainText(/Pronóstico guardado · .+ PT\. Modelo de lluvia del puerto · 0\.53 in en 72 de las 72 horas/);
    const old = await context.newPage();
    await old.clock.setFixedTime(new Date(Date.now() + 19 * HOUR * 1000));
    await old.goto(address.replace('lang=es', 'lang=en'));
    await expect(entry(old)).toContainText(NONE + ' ' + RECHECK);
    await expect(entry(old)).not.toContainText('Port rain model');
    await expect(old.locator('.scores')).toContainText(/Dive comfort\s*Unavailable/);
  });
});
