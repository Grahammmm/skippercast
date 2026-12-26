// K-16: /record, the public record of every evening call (server/public-record-page.ts). It answers 404 until the job in
// .github/workflows/public-record.yml has published a first call, so the repository variable that starts the job opens the page.
import {Hono} from 'hono';
import {deployment} from '../config.ts';
import {RAW, readFeed} from '../feeds.ts';
import {RECORD, recordHtml} from '../public-record-page.ts';
import {shellResponse} from './assets.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import type {Summary} from '../public-record.ts';
import type {AppEnv} from '../env.ts';

export const publicRecord = new Hono<AppEnv>();
publicRecord.on(['GET', 'HEAD'], RECORD, rateLimit('FEED_LIMITER', 'public-record'), async (c, next) => {
  const summary = await readFeed(RAW + 'data/public-record/summary.json').catch(() => null) as Summary | null;
  if (summary?.schema_version !== 1) return next(); // the site's own 404 page
  const shell = await shellResponse(c, '/coast-readable.html'), body = shell.ok ? recordHtml(summary, await shell.text(), deployment.public_origin) : null;
  if (body === null) return new Response('Readable page shell unavailable.', {status: 503, headers: {'Content-Type': 'text/plain;charset=utf-8', 'Cache-Control': 'no-store'}});
  return new Response(c.req.method === 'HEAD' ? null : body, {headers: {'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'public, max-age=300'}});
});
