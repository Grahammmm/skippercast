// AGE-3645: /places and /places/<id> (server/places.ts), open to everyone and to crawlers. /ports/* stays with the
// advisor's port pages, so these pages link a port to the planner instead.
import {Hono} from 'hono';
import {regions, deployment} from '../config.ts';
import {placeContent, placeHtml, placePage, placesIndex, type PlaceContent, type Weather} from '../places.ts';
import {portWeather} from '../advisor/pages/port-weather.ts';
import {feedReader} from '../advisor/data/feeds.ts';
import {portRegion} from '../advisor/links.ts';
import {addDays, localDate} from '../advisor/answers/time.ts';
import {pagesDeps} from './advisor.ts';
import {shellResponse} from './assets.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import type {AppEnv} from '../env.ts';

const MAX_AGE = 300;
export const placePages = new Hono<AppEnv>();
for (const path of ['/places', '/places/:id']) placePages.on(['GET', 'HEAD'], path, rateLimit('FEED_LIMITER', 'place-page'), async (c, next) => {
  const id = c.req.param('id'), place = id === undefined ? null : placePage(id);
  if (id !== undefined && !place) return next(); // the site's own 404 page
  const origin = deployment.public_origin, now = (pagesDeps.clock ?? Date.now)();
  let content: PlaceContent, maxAge = 3600;
  if (place) {
    const region = regions[portRegion(place.port)!]!;
    // Read each feed once, also when the evening asks for tomorrow.
    const read = feedReader(pagesDeps), reads = new Map<string, Promise<unknown>>();
    const feeds = (url: string) => { if (!reads.has(url)) reads.set(url, read(url)); return reads.get(url)!; };
    const today = localDate(now, region.timezone), on = (date: string): Promise<Weather | null> => portWeather(region, place.port, date, now, {feeds}, place.point_id).catch(() => null);
    let weather = await on(today);
    if (weather && !weather.remaining.length) weather = await on(addDays(today, 1)); // the outlook covers 6 am to 6 pm
    // A stated alert check or forecast must not outlive its own clock.
    maxAge = Math.max(0, Math.min(MAX_AGE, Math.floor(((weather?.validUntil ?? Infinity) - now) / 1000)));
    content = placeContent(place, weather, origin);
  } else content = placesIndex();
  const shell = await shellResponse(c, '/coast-readable.html');
  const body = shell.ok ? placeHtml(content, await shell.text(), origin) : null;
  if (body === null) return new Response('Readable page shell unavailable.', {status: 503, headers: {'Content-Type': 'text/plain;charset=utf-8', 'Cache-Control': 'no-store'}});
  return new Response(c.req.method === 'HEAD' ? null : body, {headers: {'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': `public, max-age=${maxAge}`}});
});
