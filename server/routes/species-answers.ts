import {Hono} from 'hono';
import {regions} from '../config.ts';
import {ANSWER_PATHS, answerSpecies, answerPage, answerHtml} from '../species-answers.ts';
import {advisorPublicOn} from '../advisor/gate.ts';
import {launchablePort} from '../advisor/pages/port.ts';
import {publicPagesSettings} from '../pages-settings.ts';
import homePorts from '../../catalog/home-ports.json' with {type: 'json'};
import {secure} from '../security-headers.ts';
import {shellResponse} from './assets.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import type {AppEnv} from '../env.ts';

// AGE-3645: the eight species answer pages (server/species-answers.ts). Registered before the advisor's router. While the
// advisor is public, its own species pages take every /species/* request; while it is not, these eight slugs answer here and
// every other slug keeps the advisor's 404. PUBLIC_PAGES_ENABLED controls the port links, not these species URLs.
export const speciesAnswers = new Hono<AppEnv>();

// The build fingerprints this asset so the stable URL reaches the Worker. When
// the advisor takes over, its sitemap owns its own URLs; don't list stale aliases.
speciesAnswers.on(['GET', 'HEAD'], '/sitemap.xml', async (c, next) => {
  if (!SHELLS['/sitemap.xml'] && !advisorPublicOn(c.env)) return next();
  const asset = SHELLS['/sitemap.xml'] ? await shellResponse(c, '/sitemap.xml') : await c.env.ASSETS?.fetch(c.req.raw);
  if (!asset?.ok) return new Response('Sitemap unavailable.', {status: 503, headers: {'Cache-Control': 'no-store'}});
  const xml = c.req.method === 'HEAD' ? null : await asset.text();
  const body = xml && advisorPublicOn(c.env) ? ANSWER_PATHS.reduce((text, path) =>
    text.replace(`<url><loc>https://skippercast.com${path}</loc></url>`, ''), xml) : xml;
  return secure(new Response(body, {headers: {'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-cache'}}));
});
speciesAnswers.on(['GET', 'HEAD'], '/species/:slug', async (c, next) => {
  const fish = answerSpecies(c.req.param('slug'));
  if (!fish || advisorPublicOn(c.env)) return next();
  let page: Response | null = null;
  const limited = await rateLimit('FEED_LIMITER', 'species-answer')(c, async () => {
    const shell = await shellResponse(c, '/coast-readable.html');
    const ports = publicPagesSettings(c.env).enabled ? homePorts.ports.filter(port => launchablePort(port.id)) : [];
    const content = answerPage(fish.slug, regions, undefined, ports), body = shell.ok && content ? answerHtml(content, await shell.text()) : null;
    page = body === null
      ? new Response('Readable page shell unavailable.', {status: 503, headers: {'Content-Type': 'text/plain;charset=utf-8', 'Cache-Control': 'no-store'}})
      : new Response(c.req.method === 'HEAD' ? null : body, {status: 200, headers: {'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'public, max-age=3600'}});
  });
  return secure((limited instanceof Response ? limited : page)!);
});
