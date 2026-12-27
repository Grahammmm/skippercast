// AGE-3645: /places and /places/<id> (server/places.ts), 404 and unlisted unless PUBLIC_PAGES_ENABLED=true. /ports/* stays with the
// advisor's port pages, so these pages link a port to the planner instead.
import {Hono} from 'hono';
import type {MiddlewareHandler} from 'hono';
import {regions, deployment} from '../config.ts';
import {publicPagesSettings} from '../pages-settings.ts';
import {advisorPublicOn} from '../advisor/gate.ts';
import {launchablePort} from '../advisor/pages/port.ts';
import {nextIndexChange, nextPlaceChange, placeContent, placeHtml, publicPlacePage, placesIndex, type PlaceContent, type Weather} from '../places.ts';
import {portWeather} from '../advisor/pages/port-weather.ts';
import {feedReader} from '../advisor/data/feeds.ts';
import {portRegion} from '../advisor/links.ts';
import {addDays, localDate} from '../advisor/answers/time.ts';
import {nextPageHour} from '../advisor/pages/render.ts';
import {pagesDeps} from './advisor.ts';
import {serveAsset, shellResponse} from './assets.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import type {AppEnv} from '../env.ts';

const MAX_AGE = 300;
export const placePages = new Hono<AppEnv>();
// While the pages are off, the site's own 404 page answers. The advisor's switch does not open them.
const gate: MiddlewareHandler<AppEnv> = async (c, next) => publicPagesSettings(c.env).enabled ? next() : serveAsset(c, next);
for (const path of ['/places', '/places/:id']) placePages.on(['GET', 'HEAD'], path, gate, rateLimit('FEED_LIMITER', 'place-page'), async (c, next) => {
  const id = c.req.param('id'), place = id === undefined ? null : publicPlacePage(id), advisor = advisorPublicOn(c.env);
  if (id !== undefined && !place) return next(); // the site's own 404 page
  const links = {advisor, port: (id: string) => advisor || launchablePort(id)};
  const origin = deployment.public_origin, clock = pagesDeps.clock ?? Date.now, now = clock();
  const shell = await shellResponse(c, '/coast-readable.html'), template = shell.ok ? await shell.text() : null;
  let content: PlaceContent, maxAge = 3600;
  if (place) {
    const region = regions[place.region ?? portRegion(place.port)!]!;
    // Read each feed once, also when the evening asks for tomorrow.
    const read = feedReader(pagesDeps), reads = new Map<string, Promise<unknown>>();
    const feeds = (url: string) => { if (!reads.has(url)) reads.set(url, read(url)); return reads.get(url)!; };
    const today = localDate(now, region.timezone), on = (date: string): Promise<Weather | null> => portWeather(region, place.port, date, now, {feeds}, place.point_id).catch(() => null);
    let weather = await on(today);
    if (weather && !weather.remaining.length) weather = await on(addDays(today, 1)); // the outlook covers 6 am to 6 pm
    // No copy may outlive its alert check, forecast hour, coast warning or dated line, with or without weather. The reads above
    // take time, so the words and the limit both come from the clock after them.
    const at = clock(), until = Math.min(weather?.validUntil ?? Infinity, nextPageHour(now), nextPlaceChange(place, at));
    maxAge = Math.max(0, Math.min(MAX_AGE, Math.floor((until - at) / 1000)));
    content = placeContent(place, weather, origin, at, links);
  } else {
    const at = clock(); // after the shell read, which can take the page past a note's moment
    maxAge = Math.max(0, Math.min(maxAge, Math.floor((nextIndexChange(at) - at) / 1000)));
    content = placesIndex(at, links);
  }
  const body = template === null ? null : placeHtml(content, template, origin);
  if (body === null) return new Response('Readable page shell unavailable.', {status: 503, headers: {'Content-Type': 'text/plain;charset=utf-8', 'Cache-Control': 'no-store'}});
  return new Response(c.req.method === 'HEAD' ? null : body, {headers: {'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store'}});
});

// The home page and llms.txt name the index only while it answers, so neither ever links a 404.
const LISTED: Readonly<Record<string, readonly [before: string, line: string]>> = {
  '/': ['<li><a href="/coverage"', '<li><a href="/places" data-i18n="landing.link.places">Places to fish</a></li>\n            '],
  '/llms.txt': ['- [Methodology](', "- [Places to fish](https://skippercast.com/places): California's public piers and ports by region, with launch ramps, beaches and dated closure notices\n"],
};
for (const [path, [before, line]] of Object.entries(LISTED)) placePages.get(path, async (c, next) => {
  await next();
  if (!publicPagesSettings(c.env).enabled || c.res.status !== 200 || c.req.method !== 'GET') return;
  const page = c.res, body = await page.clone().text();
  if (!body.includes(before)) return; // the app answers `/` when the link names an area
  const headers = new Headers(page.headers);
  for (const name of ['Content-Length', 'ETag', 'Last-Modified']) headers.delete(name);
  c.res = new Response(body.replace(before, () => line + before), {headers});
});
