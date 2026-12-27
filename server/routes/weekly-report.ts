// AGE-3645: /report/weekly, one page and two charts for each saved week, and the feed (server/weekly-report.ts). All of them answer
// 404 and are linked nowhere unless PUBLIC_PAGES_ENABLED=true.
import {Hono} from 'hono';
import type {MiddlewareHandler} from 'hono';
import {deployment} from '../config.ts';
import {publicPagesSettings} from '../pages-settings.ts';
import {WEEKLY, WEEKLY_FEED, chart, weekOf, weekPage, weeklyHtml, weeklyIndex, weeklyRss} from '../weekly-report.ts';
import {serveAsset, shellResponse} from './assets.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import type {AppEnv} from '../env.ts';

export const weeklyReport = new Hono<AppEnv>();
// While the pages are off, the site's own 404 page answers. The advisor's switch does not open them.
const gate: MiddlewareHandler<AppEnv> = async (c, next) => publicPagesSettings(c.env).enabled ? next() : serveAsset(c, next);
const send = (body: string, type: string, head: boolean) => new Response(head ? null : body, {headers: {'Content-Type': `${type};charset=utf-8`, 'Cache-Control': 'public, max-age=3600'}});
for (const path of [WEEKLY, WEEKLY_FEED, `${WEEKLY}/:week`, `${WEEKLY}/:week/:chart`]) weeklyReport.on(['GET', 'HEAD'], path, gate, rateLimit('FEED_LIMITER', 'weekly-report'), async (c, next) => {
  const origin = deployment.public_origin, head = c.req.method === 'HEAD', {week, chart: name} = c.req.param() as {week?: string; chart?: string};
  if (path === WEEKLY_FEED) return send(weeklyRss(origin), 'application/rss+xml', head);
  const report = week === undefined ? null : weekOf(week);
  if (week !== undefined && !report) return next(); // the site's own 404 page
  if (name !== undefined) return name === 'waves.svg' || name === 'water.svg' ? send(chart(report!, name === 'waves.svg' ? 'waves' : 'water'), 'image/svg+xml', head) : next();
  const shell = await shellResponse(c, '/coast-readable.html');
  const body = shell.ok ? weeklyHtml(report ? weekPage(report, origin) : weeklyIndex(), await shell.text(), origin) : null;
  return body === null ? new Response('Readable page shell unavailable.', {status: 503, headers: {'Content-Type': 'text/plain;charset=utf-8', 'Cache-Control': 'no-store'}}) : send(body, 'text/html', head);
});

// The readable report and llms.txt name the weekly report only while it answers, so neither ever links a 404.
const LISTED: Readonly<Record<string, readonly [before: string, line: string]>> = {
  '/report': ['<a href="/methodology">Methods</a>', `<a href="${WEEKLY}">Weekly report</a>`],
  '/llms.txt': ['- [Methodology](', `- [Weekly ocean report](${deployment.public_origin}${WEEKLY}): a dated weekly summary of waves, wind and water temperature along the California coast from NOAA buoys, with every past week\n`],
};
for (const [path, [before, line]] of Object.entries(LISTED)) weeklyReport.get(path, async (c, next) => {
  await next();
  if (!publicPagesSettings(c.env).enabled || c.res.status !== 200 || c.req.method !== 'GET') return;
  const page = c.res, body = await page.clone().text();
  if (!body.includes(before)) return;
  const headers = new Headers(page.headers);
  for (const name of ['Content-Length', 'ETag', 'Last-Modified']) headers.delete(name);
  c.res = new Response(body.replace(before, () => line + before), {headers});
});
