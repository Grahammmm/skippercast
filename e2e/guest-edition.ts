// Serve the built guest edition (dist/server/edition.mjs) to a Playwright page with no network: every request under the
// edition scope is answered from dist/client, a region forecast is a small synthetic saved forecast (values invented),
// and anything else under the scope answers 404. Extracted for the AAA journey pack (e2e/guest-journeys.spec.ts); the
// same routing as e2e/guest-language-name.spec.ts, plus the boat guide pages (`boats/<id>` is served from `<id>.html`,
// as the Worker's asset handling does).
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {expect, type Page} from '@playwright/test';
import {draftBoats} from '../scripts/guest-boats.mjs';

const dist = join(import.meta.dirname, '..', 'dist');
/** The fixed clock: Fri Dec 18, 2026, 6 am PT, one hour before the saved forecast's first hour. */
export const GUEST_START = Date.parse('2026-12-18T15:00:00Z') / 1000;

interface GuestPlace {id: string; region: string; point: string}
export interface GuestEdition {scope: string; staticFiles: string[]; directory: {ports: GuestPlace[]; areas: (GuestPlace & {zones: string[]})[]}}

export async function guestEdition(): Promise<GuestEdition & {html: string}> {
  const source = await readFile(join(dist, 'server/edition.mjs'), 'utf8');
  return JSON.parse(source.slice('export default '.length).trim().slice(0, -1));
}

// Local development serves the old homepage at /. Check the built site's
// redirect for the actual copied URL before following it in the fixture.
// A redirect with no fragment keeps the one from the original link.
export async function sharedGuestURL(link: URL): Promise<string> {
  const edition = await guestEdition();
  expect(link.pathname).toBe('/');
  const {frontDoor} = await import(pathToFileURL(join(dist, 'server/worker/front-door.mjs')).href);
  const home = frontDoor({fetch() { throw Error('The shared link fell through to the older app'); }}, edition, 'candidate');
  const redirect = await home.fetch(new Request('https://skippercast.com' + link.pathname + link.search, {headers: {Accept: 'text/html'}}));
  expect(redirect.status).toBe(302);
  const target = redirect.headers.get('Location');
  expect(target).toBe(edition.scope + link.search);
  return new URL(target + link.hash, link.origin).href;
}

/** The 33 boats whose profiles are withheld until each owner approves in writing (AGE-5688). */
export const withheldBoats = async (): Promise<{id: string; name: string}[]> =>
  JSON.parse(await readFile(join(import.meta.dirname, '..', 'scripts/guest-boats/list.json'), 'utf8'));

/** Serve the withheld profiles from memory, over the edition. The build does not contain them. Call after serveGuest. */
export async function serveDraftBoats(page: Page): Promise<void> {
  const edition = await guestEdition(), files = await draftBoats(edition, []);
  const types: Record<string, string> = {css: 'text/css', js: 'text/javascript', webp: 'image/webp'};
  await page.route('**' + edition.scope + 'boats/**', route => {
    const key = new URL(route.request().url()).pathname.slice(edition.scope.length), file = files.get(key);
    return file ? route.fulfill({contentType: types[key.split('.')[1] ?? ''] ?? 'text/html', body: file.bytes}) : route.fallback();
  });
}

/** Morro Bay's marine zones: near shore, and Point Piedras Blancas to Point Arguello offshore (data/places.json). */
const MORRO_BAY_ZONES = ['PZZ645', 'PZZ670'];
/** What the saved forecast says about marine bulletins. Without it no zone was checked. Change `warning` and reload for a new bulletin. */
export interface GuestBulletins {warning: string | null}

/** Route the edition, fix the clock, and return the scope (`/rebuild-a/<build>/`). With `bulletins`, both Morro Bay zones were just checked. */
export async function serveGuest(page: Page, bulletins?: GuestBulletins): Promise<string> {
  const {scope, staticFiles, html} = await guestEdition();
  const start = GUEST_START;
  const zones = () => bulletins ? MORRO_BAY_ZONES.map(zone => ({zone, checked: start - 3600,
    events: bulletins.warning ? [{name: bulletins.warning, from: start - 7200, until: start + 43200, expires: start + 43200}] : []})) : [];
  await page.clock.setFixedTime(new Date((start - 3600) * 1000));
  await page.route('**' + scope + '**', async route => {
    const key = new URL(route.request().url()).pathname.slice(scope.length);
    if (!key || (!key.includes('.') && !key.includes('/'))) return route.fulfill({contentType: 'text/html', body: html});
    const region = key.match(/^data\/([a-z-]+)\.json$/);
    if (region && !staticFiles.includes(key)) {
      // Light wind and small seas for twelve hours: [time, wind, gust, direction, seas, period, swell, swell period, visibility].
      const point = {seaAt: start - 3600, windAt: start - 3600, second: {seaAt: start - 3600, windAt: start - 3600, missing: []}, hours: Array.from({length: 12}, (_, i) => [start + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
      return route.fulfill({json: {id: region[1], saved: start - 3600, points: {central: point, north: point, south: point}, buoys: [], zones: zones(), shore: bulletins ? [{zone: 'CAZ340', checked: start - 3600, events: []}] : [], tides: {}}});
    }
    if (!staticFiles.includes(key)) return route.fulfill({status: 404});
    if (!key.includes('.')) return route.fulfill({path: join(dist, 'client', scope, key + '.html'), contentType: 'text/html'});
    return route.fulfill({path: join(dist, 'client', scope, key)});
  });
  return scope;
}

/**
 * The public feeds the boat planner routes with, for Morro Bay: GFS wind, GFS-Wave seas and the same from ECMWF (/api/forecast) and WCOFS
 * surface current tiles, light and steady all day (values invented). Without this the planner gives a comparison only.
 */
export async function serveBoatRouting(page: Page): Promise<void> {
  const region = 'morro-bay', saved = GUEST_START - 3600, issue = GUEST_START - 3 * 3600;
  const iso = (t: number) => new Date(t * 1000).toISOString();
  const time = Array.from({length: 16}, (_, i) => GUEST_START + i * 3600);
  const model = (fields: [name: string, unit: string, value: number][]) => ({meta: {last_run_initialisation_time: issue, cycle_iso: iso(issue)}, data: [{
    longitude: -120.95, latitude: 35.36, utc_offset_seconds: 0, hourly_units: {time: 'unixtime', ...Object.fromEntries(fields.map(([name, unit]) => [name, unit]))},
    hourly: {time, ...Object.fromEntries(fields.map(([name, , value]) => [name, time.map(() => value)]))}}]});
  await page.route(url => url.pathname === '/api/forecast', route => route.fulfill({json: {region_id: region, retrieved: saved * 1000, requested_points: [['north', 35.36, -120.95]], models: {
    gfs_global: model([['wind_speed_10m', 'kn', 4], ['wind_gusts_10m', 'kn', 6], ['wind_direction_10m', '°', 90], ['visibility', 'm', 20000]]),
    ncep_gfswave016: model([['wave_height', 'ft', 2], ['wave_period', 's', 10], ['wave_direction', '°', 290], ['swell_wave_height', 'ft', 2], ['swell_wave_period', 's', 9], ['swell_wave_direction', '°', 290]]),
    ecmwf_ifs025: model([['wind_speed_10m', 'kn', 4], ['wind_gusts_10m', 'kn', 6]]), ecmwf_wam: model([['wave_height', 'ft', 2], ['wave_period', 's', 10]])}}}));

  const id = 'wcofs-surface-forecast', fields = ['latitude', 'longitude', 'u_mps', 'v_mps'], resolution_degrees = [0.04, 0.04];
  const frames = [0, 1, 2, 3, 4, 5].map(i => GUEST_START + i * 10800);
  const tiles = new Map<string, Buffer>(), records: object[] = [];
  for (const [i, west] of [-121.4, -121, -120.6].entries()) for (const [j, south] of [34.8, 35.2, 35.6].entries()) {
    const bounds = [west, south, west + 0.4, south + 0.4];
    const cells = Array.from({length: 100}, (_, n) => [south + 0.02 + Math.floor(n / 10) * 0.04, west + 0.02 + (n % 10) * 0.04, 0.05, 0.05]);
    const body = Buffer.from(JSON.stringify({schema_version: 1, region_id: region, layer_id: id, bounds, fields, resolution_degrees, frames: frames.map(t => ({time: t, cells}))}));
    const sha256 = createHash('sha256').update(body).digest('hex'), path = `habitat-tiles/${id}--${i}-${j}-${sha256.slice(0, 16)}.json`;
    tiles.set(path, body);
    records.push({path, sha256, bounds, bytes: body.length});
  }
  const dynamics = {schema_version: 1, region_id: region, sources: {[id]: {status: 'ok', data_retrieved_at: iso(saved)}}, layers: {[id]: {id, status: 'ok', kind: 'forecast', surface_only: true,
    max_age_hours: 36, issued_at: iso(issue), resolution_degrees, fields, frames: frames.map(t => ({time: t, valid_cells: 900})), tiles: records}}};
  const root = `/feeds/conditions/regions/${region}/`;
  await page.route(url => url.pathname.startsWith(root), route => {
    const key = new URL(route.request().url()).pathname.slice(root.length), tile = tiles.get(key);
    if (key === 'habitat-dynamics.json') return route.fulfill({json: dynamics});
    return tile ? route.fulfill({contentType: 'application/json', body: tile}) : route.fulfill({status: 404});
  });
}

/** The app file of the next release (`next` below). */
export const NEXT_APP = `app.${'0'.repeat(16)}.js`;
export interface GuestOrigin {origin: string; scope: string; requests: string[]; down: boolean; warning: string | null; locks: boolean; hold: ((address: string) => Promise<void> | undefined) | null; lose: ((address: string) => boolean) | null; worker: ((source: string) => string) | null; forecast: ((pack: any) => object) | null; launch: ((page: string) => string) | null; daily?: (url: URL) => Response; next: boolean; close(): Promise<void>}

/**
 * The site's own front door on a loopback port, for the home address and the guest service worker, which routes cannot
 * serve. Forecasts are synthetic: a light, steady week from `now`, the real time unless given. Set `down` to refuse everything; `hold` delays an address
 * and `lose` drops its connection. `worker` changes the service worker's source, to serve one from another release.
 * `launch` does the same for the launch page.
 * With `next` it is the next release: a page and a worker that name the same app `NEXT_APP`.
 * `forecast` changes the forecast of a region. A `warning` is in every zone, checked half a minute later. Without `locks` the worker runs as in a browser without Web Locks.
 */
export async function guestOrigin(now = Date.now()): Promise<GuestOrigin> {
  const edition = await guestEdition(), {scope} = edition, site = 'https://skippercast.com';
  const {frontDoor} = await import(pathToFileURL(join(dist, 'server/worker/front-door.mjs')).href);
  const older = {fetch: async () => new Response('<h1>The older site</h1>', {status: 202, headers: {'Content-Type': 'text/html'}})};
  const door = frontDoor(older, edition, 'candidate');
  const types: Record<string, string> = {'.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
    '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon'};
  const ASSETS = {fetch: async (request: Request) => {
    const path = new URL(request.url).pathname, type = extname(path);
    const body = await readFile(join(dist, 'client', path + (type ? '' : '.html'))).catch(() => null);
    return new Response(body && new Uint8Array(body), {status: body ? 200 : 404, headers: {'Content-Type': types[type] ?? 'text/html; charset=utf-8'}});
  }};
  const regions = new Map(edition.directory.areas.map(area => [scope + 'data/' + area.region + '.json', area]));
  const saved = Math.floor(now / 1000) - 60, first = Math.floor(saved / 3600) * 3600;
  const point = {windAt: saved, seaAt: saved, second: {windAt: saved, seaAt: saved, missing: []}, hours: Array.from({length: 192}, (_, i) => [first + i * 3600, 4, 6, 90, 2, 10, 2, 9, 15000])};
  const app = edition.staticFiles.findLast(file => /^app\.\w{16}\.js$/.test(file))!;
  const state: GuestOrigin = {origin: '', scope, requests: [], down: false, warning: null, locks: true, hold: null, lose: null, worker: null, launch: null, next: false, forecast: null,
    close: () => new Promise(done => { server.close(() => done()); server.closeAllConnections(); })};
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', site), address = url.pathname + url.search;
    state.requests.push(address);
    if (state.next) url.pathname = url.pathname.replace(NEXT_APP, app);
    await state.hold?.(address);
    if (state.down || state.lose?.(address)) { response.destroy(); return; }
    const area = regions.get(url.pathname);
    const headers = new Headers(Object.entries(request.headers).filter(([name]) => ['accept', 'sec-fetch-mode'].includes(name)) as [string, string][]);
    const built: Response = url.pathname === '/api/daily' && state.daily ? state.daily(url) : area ? Response.json({id: area.region, saved, points: Object.fromEntries([area, ...edition.directory.ports].filter(p => p.region === area.region).map(p => [p.point, point])),
      buoys: [], zones: area.zones.map(zone => state.warning ? {zone, checked: saved + 30, events: [{name: state.warning, from: saved, until: saved + 86400, expires: saved + 86400}]} : {zone, checked: saved, events: []}), shore: [], tides: {}}, {headers: {'Cache-Control': 'no-store'}})
      : await door.fetch(new Request(url, {method: request.method, headers}), {ASSETS});
    const answer = area && state.forecast ? Response.json(state.forecast(await built.json()), {headers: {'Cache-Control': 'no-store'}}) : built;
    // Loopback has no HTTPS, and WebKit would upgrade its own files to it.
    const policy = answer.headers.get('Content-Security-Policy')?.replace('; upgrade-insecure-requests', '');
    response.writeHead(answer.status, {...Object.fromEntries(answer.headers), ...policy && {'content-security-policy': policy}});
    if (!state.locks && url.pathname === scope + 'sw.js') response.write("Object.defineProperty(self.navigator, 'locks', {value: undefined});\n");
    const body = Buffer.from(await answer.arrayBuffer()), page = answer.headers.get('Content-Type')?.startsWith('text/html');
    const change = url.pathname === scope + 'sw.js' ? state.worker : url.pathname === scope ? state.launch : null;
    if (state.next && (page || url.pathname === scope + 'sw.js')) response.end(body.toString().replaceAll(app, NEXT_APP).replace(/(const name = prefix \+ ')\w{16}/, '$1' + '0'.repeat(16)));
    else response.end(change ? change(body.toString()) : body);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  state.origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return state;
}

/** True when the page scrolls sideways (a layout that does not fit the width). */
export const sideScroll = (page: Page): Promise<boolean> =>
  page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
