// AGE-3645: /places and /places/<id> (server/places.ts), 404 and unlisted unless PUBLIC_PAGES_ENABLED=true. /ports/* stays with the
// advisor's port pages, so these pages link a port to the planner instead.
import {Hono} from 'hono';
import type {MiddlewareHandler} from 'hono';
import {regions, deployment} from '../config.ts';
import {publicPagesSettings} from '../pages-settings.ts';
import {placeContent, placeHtml, placePage, placesIndex, type PlaceContent, type Weather} from '../places.ts';
import {portWeather} from '../advisor/pages/port-weather.ts';
import {feedReader} from '../advisor/data/feeds.ts';
import {portRegion} from '../advisor/links.ts';
import {addDays, localDate} from '../advisor/answers/time.ts';
import {pagesDeps} from './advisor.ts';
import {serveAsset, shellResponse} from './assets.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import type {AppEnv} from '../env.ts';

const MAX_AGE = 300;
export const placePages = new Hono<AppEnv>();
// While the pages are off, the site's own 404 page answers. The advisor's switch does not open them.
const gate: MiddlewareHandler<AppEnv> = async (c, next) => publicPagesSettings(c.env).enabled ? next() : serveAsset(c, next);
for (const path of ['/places', '/places/:id']) placePages.on(['GET', 'HEAD'], path, gate, rateLimit('FEED_LIMITER', 'place-page'), async (c, next) => {
  const id = c.req.param('id'), place = id === undefined ? null : placePage(id);
  if (id !== undefined && !place) return next(); // the site's own 404 page
  const origin = deployment.public_origin, now = (pagesDeps.clock ?? Date.now)();
  let content: PlaceContent, maxAge = 3600;
  if (place) {
    const region = regions[place.region ?? portRegion(place.port)!]!;
    // Read each feed once, also when the evening asks for tomorrow.
    const read = feedReader(pagesDeps), reads = new Map<string, Promise<unknown>>();
    const feeds = (url: string) => { if (!reads.has(url)) reads.set(url, read(url)); return reads.get(url)!; };
    const today = localDate(now, region.timezone), on = (date: string): Promise<Weather | null> => portWeather(region, place.port, date, now, {feeds}, place.point_id).catch(() => null);
    let weather = await on(today);
    if (weather && !weather.remaining.length) weather = await on(addDays(today, 1)); // the outlook covers 6 am to 6 pm
    // A stated alert check or forecast must not outlive its own clock.
    maxAge = Math.max(0, Math.min(MAX_AGE, Math.floor(((weather?.validUntil ?? Infinity) - now) / 1000)));
    content = placeContent(place, weather, origin, now);
  } else content = placesIndex();
  const shell = await shellResponse(c, '/coast-readable.html');
  const body = shell.ok ? placeHtml(content, await shell.text(), origin) : null;
  if (body === null) return new Response('Readable page shell unavailable.', {status: 503, headers: {'Content-Type': 'text/plain;charset=utf-8', 'Cache-Control': 'no-store'}});
  return new Response(c.req.method === 'HEAD' ? null : body, {headers: {'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': `public, max-age=${maxAge}`}});
});

// The home page and llms.txt name the index only while it answers, so neither ever links a 404.
const LISTED: Readonly<Record<string, readonly [before: string, line: string]>> = {
  '/': ['<li><a href="/coverage"', '<li><a href="/places" data-i18n="landing.link.places">Places to fish</a></li>\n            '],
  '/llms.txt': ['- [Methodology](', "- [Places to fish](https://skippercast.com/places): California's public piers and ports by region, with launch ramps, beaches and dated closure notices\n- [Fishing ports](https://skippercast.com/ports): wind, swell, tides and seasons by port\n- [Fish guides](https://skippercast.com/species): identification and links to the rules for each California fish\n"],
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
