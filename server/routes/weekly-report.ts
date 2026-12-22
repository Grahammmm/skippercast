// AGE-3645: /report/weekly, one page and two charts for each saved week, and the feed (server/weekly-report.ts).
import {Hono} from 'hono';
import {deployment} from '../config.ts';
import {WEEKLY, WEEKLY_FEED, chart, weekOf, weekPage, weeklyHtml, weeklyIndex, weeklyRss} from '../weekly-report.ts';
import {shellResponse} from './assets.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import type {AppEnv} from '../env.ts';

export const weeklyReport = new Hono<AppEnv>();
const send = (body: string, type: string, head: boolean) => new Response(head ? null : body, {headers: {'Content-Type': `${type};charset=utf-8`, 'Cache-Control': 'public, max-age=3600'}});
for (const path of [WEEKLY, WEEKLY_FEED, `${WEEKLY}/:week`, `${WEEKLY}/:week/:chart`]) weeklyReport.on(['GET', 'HEAD'], path, rateLimit('FEED_LIMITER', 'weekly-report'), async (c, next) => {
  const origin = deployment.public_origin, head = c.req.method === 'HEAD', {week, chart: name} = c.req.param() as {week?: string; chart?: string};
  if (path === WEEKLY_FEED) return send(weeklyRss(origin), 'application/rss+xml', head);
  const report = week === undefined ? null : weekOf(week);
  if (week !== undefined && !report) return next(); // the site's own 404 page
  if (name !== undefined) return name === 'waves.svg' || name === 'water.svg' ? send(chart(report!, name === 'waves.svg' ? 'waves' : 'water'), 'image/svg+xml', head) : next();
  const shell = await shellResponse(c, '/coast-readable.html');
  const body = shell.ok ? weeklyHtml(report ? weekPage(report, origin) : weeklyIndex(), await shell.text(), origin) : null;
  return body === null ? new Response('Readable page shell unavailable.', {status: 503, headers: {'Content-Type': 'text/plain;charset=utf-8', 'Cache-Control': 'no-store'}}) : send(body, 'text/html', head);
});
