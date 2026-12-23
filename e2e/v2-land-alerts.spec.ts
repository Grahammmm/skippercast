// K-23: the Kayak, Shore and Spear screens at /map name the posted surf and coastal flood notices before anything
// else, say when they were not checked, and show nothing new when none is posted. The answer is NWS's own for
// CAZ340 on December 22, 2026 (tests/fixtures/nws-land-alerts), read by the Worker's reader; the forecast is synthetic.
import {readFileSync} from 'node:fs';
import {landAlerts} from '../server/land-alerts.ts';
import {test, expect} from './fixtures.ts';

const saved = readFileSync(new URL('../tests/fixtures/nws-land-alerts/CAZ340.json', import.meta.url), 'utf8');
const AT = Math.floor(Date.parse(JSON.parse(saved).updated) / 1000) + 5, NOW = AT * 1000, HOUR = 3_600_000;
const posted = () => landAlerts('morro-bay', async () => new Response(saved, {headers: {'Content-Type': 'application/geo+json', Date: new Date(NOW).toUTCString()}}), () => AT);
const checked = new Date(NOW - 10 * 60_000).toISOString();
const daily = {schema_version: 1, generated_at: checked, region_id: 'morro-bay', landing_names: [], reports: [],
  sources: {'nws-alerts': {id: 'nws-alerts', name: 'NWS marine alerts', kind: 'advisory', url: 'https://api.weather.gov/alerts/active?zone=PZZ645', checked_at: checked, status: 'ok', data: {alerts: []}}}};

/** A calm synthetic /api/forecast from two hours before the clock, eight days long. */
function forecast() {
  const t0 = (NOW - NOW % HOUR - 2 * HOUR) / 1000, time = Array.from({length: 8 * 24}, (_, i) => t0 + i * 3600);
  const points = [['north', 35.45, -121.02], ['central', 35.36, -120.94], ['offshore-1-0', 35.3, -121.25]];
  const model = (values: Record<string, [number, string]>) => ({meta: {last_run_initialisation_time: t0 - 3600, data_end_time: time.at(-1)}, data: points.map(() => ({utc_offset_seconds: 0,
    hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.entries(values).map(([k, [, u]]) => [k, u]))}, hourly: {time, ...Object.fromEntries(Object.entries(values).map(([k, [v]]) => [k, time.map(() => v)]))}}))});
  const wind = model({wind_speed_10m: [5, 'kn'], wind_gusts_10m: [7, 'kn'], wind_direction_10m: [270, '°'], temperature_2m: [60, '°F'], cloud_cover: [20, '%']}), wave = model({wave_height: [1.5, 'ft'], wave_period: [9, 's']});
  return {region_id: 'morro-bay', retrieved: NOW - 20 * 60_000, requested_points: points, models: {gfs_global: wind, ncep_gfswave016: wave, ecmwf_ifs025: wind, ecmwf_wam: wave}};
}

test.beforeEach(async ({page, v2}) => {
  await page.clock.setFixedTime(NOW);
  await v2.feed('**/feeds/data/regions/morro-bay/latest.json', daily);
  await page.route('**/api/forecast?*', route => route.fulfill({json: forecast()}));
  await page.route('**/api/coast/report', route => route.fulfill({status: 503, json: {error: 'Offline UI test'}}));
});

for (const profile of ['kayak', 'shore', 'spear']) test(`${profile}: a posted High Surf Advisory leads, a failed check is said and a clear one adds nothing`, async ({page, v2, isMobile}, info) => {
  let answer: {status?: number; json: unknown} = {json: {schema_version: 1, region_id: 'morro-bay', zones: await posted()}};
  await page.route('**/api/land-alerts?*', route => route.fulfill(answer));
  const answered = page.locator(isMobile ? '.app-sheet-brief' : 'aside.app-brief').locator('.app-verdict'), notice = answered.locator('.app-beach-notice');
  // No hour chosen: the lead answers for tomorrow, so the advisory that ends first is said to be in effect now. Then the dock's
  // hour before the hazard ends at 3 am, and the one after.
  for (const [hour, says] of [['', /^High Surf Advisory in effect now, until Wed 3 am\. Coastal Flood Advisory in effect\.$/], ['2026-12-23T10:00Z', /^High Surf Advisory in effect\. Coastal Flood Advisory in effect\.$/],
    ['2026-12-23T12:00Z', /^Coastal Flood Advisory in effect\.$/]] as const) {
    await v2.open('app', {region: 'morro-bay', profile, ...hour && {hour}});
    await expect(notice).toHaveText(says);
    await expect(answered).not.toContainText(/Freeze|Cold|not checked/);
    // Before anything else in the answer, and on screen without moving the phone's sheet.
    expect(await answered.evaluate(el => el.firstElementChild!.className)).toBe('app-beach-notice');
    await expect(notice).toBeInViewport({ratio: 1});
    await expect(answered.locator('.app-verdict-word')).toBeInViewport({ratio: 1});
    await page.screenshot({path: info.outputPath(`${profile}-posted-${hour.slice(11, 13) || 'now'}.png`)});
  }
  answer = {status: 503, json: {error: 'Land alert check unavailable'}};
  await v2.open('app', {region: 'morro-bay', profile});
  await expect(notice).toHaveText('Surf and beach alerts were not checked. See weather.gov.');
  await expect(notice).toBeInViewport({ratio: 1});
  await page.screenshot({path: info.outputPath(`${profile}-not-checked.png`)});
  answer = {json: {schema_version: 1, region_id: 'morro-bay', zones: (await posted())!.map(z => ({...z, events: []}))}};
  await v2.open('app', {region: 'morro-bay', profile});
  await expect(answered.locator('.app-verdict-limit')).toHaveText(/\S/);
  await expect(notice).toHaveCount(0);
  await expect(answered).not.toContainText(/not checked|Advisory/i);
  await page.screenshot({path: info.outputPath(`${profile}-none-posted.png`)});
});

test('boat never asks for the land zones', async ({page, v2, isMobile}, info) => {
  let asked = 0;
  await page.route('**/api/land-alerts?*', route => { asked++; return route.fulfill({status: 503, json: {}}); });
  await v2.open('app', {region: 'morro-bay', profile: 'boat'});
  const limit = page.locator(isMobile ? '.app-sheet-brief' : 'aside.app-brief').locator('.app-verdict-limit').first();
  await expect(limit).toHaveText(/\S/);
  await expect(limit).not.toContainText(/surf and beach|High Surf/i);
  await page.screenshot({path: info.outputPath('boat.png')});
  expect(asked).toBe(0);
});
