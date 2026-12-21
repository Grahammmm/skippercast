import {Hono} from 'hono';
import {regions} from '../config.ts';
import {answerSpecies, answerPage, answerHtml} from '../species-answers.ts';
import {advisorPublicOn} from '../advisor/gate.ts';
import {publicPagesSettings} from '../pages-settings.ts';
import {secure} from '../security-headers.ts';
import {shellResponse} from './assets.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import type {AppEnv} from '../env.ts';

// AGE-3645: the eight species answer pages (server/species-answers.ts). Registered before the advisor's router. While the
// advisor's own species pages are on (advisor public side or PUBLIC_PAGES_ENABLED), every /species/* request passes through
// to them unchanged; while they are off, these eight slugs answer here and every other slug keeps the advisor's 404.
export const speciesAnswers = new Hono<AppEnv>();
speciesAnswers.on(['GET', 'HEAD'], '/species/:slug', async (c, next) => {
  const fish = answerSpecies(c.req.param('slug'));
  if (!fish || advisorPublicOn(c.env) || publicPagesSettings(c.env).enabled) return next();
  let page: Response | null = null;
  const limited = await rateLimit('FEED_LIMITER', 'species-answer')(c, async () => {
    const shell = await shellResponse(c, '/coast-readable.html');
    const content = answerPage(fish.slug, regions), body = shell.ok && content ? answerHtml(content, await shell.text()) : null;
    page = body === null
      ? new Response('Readable page shell unavailable.', {status: 503, headers: {'Content-Type': 'text/plain;charset=utf-8', 'Cache-Control': 'no-store'}})
      : new Response(c.req.method === 'HEAD' ? null : body, {status: 200, headers: {'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'public, max-age=3600'}});
  });
  return secure((limited instanceof Response ? limited : page)!);
});
