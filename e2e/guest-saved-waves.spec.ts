// AGE-5688 (J328): a saved Shore or dive trip that is closed and opened again without a signal keeps the nearshore waves it
// downloaded, and its fishing score. The guest edition with its real service worker, on loopback with invented readings.
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {GUEST_START, guestOrigin, type GuestOrigin} from './guest-edition.ts';

// A fixed clock. The score never goes below 1, so in a slow month (January: surfperch and reef fish) a trip with no wave
// reading scores the same as one with it, and a test on the real clock fails from December 31.
const NOW = GUEST_START * 1000;
const HOUR = 3600, FEED = '/feeds/conditions/regions/morro-bay/nearshore.json', KEY = 'rebuild-a-waves-v1', ALERT = 'High Surf Advisory';
const iso = (t: number) => new Date(t * 1000).toISOString(), day = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(NOW + 86400e3);
interface Point {hours: number[][]; coast?: number[][]; second: {coast?: number[]}}
interface Pack {points: Record<string, Point>; shore: object[]}
/** `feet` is the wave height the feed gives, or null for a failed feed. `down` drops every connection. */
interface Sea {origin: string; scope: string; feet: number | null; down: boolean; asked: number}

/** The guest site with invented weather: a dry, light wind, 8 ft seas offshore, an advisory for the shore, and the wave feed. */
async function serve(site: GuestOrigin): Promise<Sea & {close(): Promise<void>}> {
  const now = GUEST_START, first = Date.parse(day + 'T00:00:00Z') / 1000;
  const waves = (feet: number) => ({schema_version: 1, region_id: 'morro-bay', source_id: 'cdip-mop', generated_at: iso(GUEST_START),
    sources: [{id: 'cdip-SL165', issuedAt: iso(now - 1200), kind: 'forecast', outcome: 'ok'}], nearshore: [{id: 'SL165', name: 'Port San Luis', lat: 35.16219, lon: -120.74368, sourceId: 'cdip-SL165',
      issuedAt: iso(now - 1200), fetchedAt: iso(now - 80), hours: Array.from({length: 18}, (_, i) => ({at: iso(first + i * 3 * HOUR), waveFt: feet, periodS: 10, directionDeg: 225, qualityFlag: 1, secondaryFlag: 0}))}]});
  const sea = {origin: '', scope: site.scope, feet: 2.9 as number | null, down: false, asked: 0,
    close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); })};
  const server = createServer(async (request, response) => {
    if (sea.down) { response.destroy(); return; }
    const json = (body: object) => { response.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); response.end(JSON.stringify(body)); };
    if (request.url === FEED) {
      sea.asked++;
      if (sea.feet === null) { response.writeHead(503).end(); return; }
      return json(waves(sea.feet));
    }
    const headers = Object.fromEntries(['accept', 'sec-fetch-mode'].flatMap(name => request.headers[name] ? [[name, String(request.headers[name])]] : []));
    const answer = await fetch(site.origin + request.url, {headers, redirect: 'manual'});
    if (request.url === site.scope + 'data/morro-bay.json') {
      const pack = await answer.json() as Pack;
      for (const point of Object.values(pack.points)) {
        point.hours = point.hours.map(h => h.with(4, 8));
        point.coast = point.hours.map(([t]) => [t!, 4, 6, 0]);
        point.second.coast = [];
      }
      pack.shore = [{zone: 'CAZ340', checked: now - 60, events: [{name: ALERT, from: now - 180, until: now + 48 * HOUR, expires: now + 48 * HOUR}]}];
      return json(pack);
    }
    response.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => !['content-length', 'transfer-encoding', 'connection'].includes(name))));
    response.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  sea.origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return sea;
}

const test = base.extend<{sea: Sea}>({
  sea: async ({}, use) => { const site = await guestOrigin(NOW), sea = await serve(site); await use(sea); await sea.close(); await site.close(); },
  baseURL: async ({sea}, use) => { await use(sea.origin); },
});
test.use({serviceWorkers: 'allow'});
const fishing = (page: Page) => page.locator('.decision .score').first(), comfort = (page: Page) => page.locator('.decision .score').nth(1);
const waves = (page: Page, feet: string) => expect(page.locator('.card[data-style]')).toContainText(new RegExp('Waves\\s*' + feet));

/** Open the trip, save it with its map and return its address and fishing score. */
async function save(page: Page, sea: Sea, mode: string, fish: string) {
  await page.clock.setFixedTime(new Date(NOW));
  await page.goto(sea.scope + `?place=port-san-luis&lang=en#seeDay:trip:${mode}:${day}:10:${fish}`);
  await waves(page, '2.9');
  await expect(page.locator('.snapshot[data-saved=true]').first()).toBeVisible();
  await page.locator('[data-do=saveTrip]:visible').first().click();
  await page.locator('[data-do=pinTrip]:visible').first().click();
  await expect(page.locator('.snapshot').first()).toContainText('Trip & map saved offline', {useInnerText: true});
  return {address: page.url(), score: (await fishing(page).locator('.number').innerText()).trim()};
}
/** The page is marked offline, keeps the advisory and rates no comfort. */
async function saved(page: Page) {
  await expect(page.locator('.decision')).toContainText('Offline');
  await expect(page.locator('.decision')).toContainText(ALERT);
  await expect(comfort(page)).toContainText('Unavailable');
}

for (const [mode, fish] of [['Shore', 'surfperch'], ['Spearfishing', 'reef-fish']] as const) {
  test(`${mode}: a trip reopened without a signal keeps its waves and score, then asks the feed again`, async ({page, context, sea}, info) => {
    const {address, score} = await save(page, sea, mode, fish), asked = sea.asked;
    sea.down = true;
    await context.setOffline(true);
    await saved(page);
    await waves(page, '2.9');
    await expect(fishing(page)).toContainText(score);
    await page.close();
    const again = await context.newPage();
    await again.goto(address);
    await saved(again);
    await waves(again, '2.9');
    await expect(fishing(again)).toContainText(score);
    expect(sea.asked).toBe(asked);
    await again.screenshot({path: info.outputPath('reopened.png'), animations: 'disabled'});
    Object.assign(sea, {down: false, feet: 5});
    await context.setOffline(false);
    await waves(again, '5');
    await expect(again.locator('.decision')).not.toContainText('Offline');
    expect(sea.asked).toBe(asked + 1);
    // The feed fails while the forecast arrives. A page with a connection never fills that gap from the copy.
    sea.feet = null;
    await again.reload();
    await expect(again.locator('.card[data-style]')).toContainText('Nearshore waves unavailable');
    await expect(again.locator('.decision')).not.toContainText('Offline');
    await waves(again, '—');
  });

  test(`${mode}: without a usable copy the waves stay unknown, and bars without data still open the good one`, async ({page, context, sea}) => {
    const {address, score} = await save(page, sea, mode, fish);
    const copy = await page.evaluate(key => localStorage.getItem(key)!, KEY);
    sea.down = true;
    await context.setOffline(true);
    const old = copy.replace(/"generated_at":"[^"]+"/, `"generated_at":"${iso(GUEST_START - 12 * HOUR - 60)}"`);
    for (const text of [null, old, copy.slice(0, 200)]) {
      await page.evaluate(([key, text]) => { if (text) localStorage.setItem(key!, text); else localStorage.removeItem(key!); }, [KEY, text]);
      await page.goto('about:blank');
      await page.goto(address);
      await saved(page);
      await expect(page.locator('.card[data-style]')).toContainText('Nearshore waves unavailable');
      await waves(page, '—');
      await expect(fishing(page)).not.toContainText(score);
    }
    await page.evaluate(([key, text]) => localStorage.setItem(key!, text!), [KEY, copy]);
    await page.goto('about:blank');
    // The phone says that it is online, but nothing arrives.
    await context.setOffline(false);
    await page.goto(address);
    await saved(page);
    expect(await page.evaluate(() => navigator.onLine)).toBe(true);
    await waves(page, '2.9');
    await expect(fishing(page)).toContainText(score);
  });
}
