// AGE-3645: GET /widget/<port-id>, the document other sites frame (server/widget.ts, docs/widget.md). It reads no cookie
// and asks for no identity, so the answer is the same for every visitor and can be shared at the edge.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {cached, cacheKey, clientIP, overLimit} from '../edge-cache.ts';
import {build} from '../config.ts';
import {advisorPublicOn} from '../advisor/gate.ts';
import {publicPagesSettings} from '../pages-settings.ts';
import type {PageDeps} from '../advisor/pages/data.ts';
import {widgetCsp} from '../security-headers.ts';
import {WIDGET_CSS, WIDGET_MAX_AGE, WIDGET_SIZES, WIDGET_THEMES, widgetData, widgetExists, widgetLook, widgetNotice, widgetPage, widgetTarget} from '../widget.ts';
import type {WidgetLook} from '../widget.ts';
import {waitUntil} from './util.ts';
import type {AppEnv} from '../env.ts';

/** Test seam: the feed reader and the clock (as pagesDeps in routes/advisor.ts). */
export const widgetDeps: PageDeps = {};
export const widget = new Hono<AppEnv>();

/** The widget's policy, naming its one inline sheet by hash. */
let policy: Promise<string> | undefined;
const stylePolicy = async (): Promise<string> =>
  widgetCsp(btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(WIDGET_CSS))))));

const LOOKS: WidgetLook[] = WIDGET_SIZES.flatMap(size => WIDGET_THEMES.map(theme => ({size, theme})));
const answer = (body: string, status: number, maxAge: number): Response => new Response(body, {status, headers: {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store'}});

widget.get('/widget/:port', async (c: Context<AppEnv>) => {
  // Only this handler's own documents may be framed (middleware/security-headers.ts).
  c.set('embed', await (policy ??= stylePolicy()));
  const port = c.req.param('port') ?? '', url = new URL(c.req.url), look = widgetLook(url.searchParams);
  if (!widgetExists(port)) return answer(widgetNotice(look, 'Place not found', 'This widget names a place SkipperCast does not cover.'), 404, 0);
  const publicPages = advisorPublicOn(c.env) || publicPagesSettings(c.env).enabled;
  const clock = widgetDeps.clock ?? Date.now;
  const key = ({size, theme}: WidgetLook) => cacheKey(new URL(`/widget/${port}?size=${size}&theme=${theme}`, url), {build: `${build()}${publicPages ? ':pages' : ''}`});
  const seconds = (until: number) => Math.min(WIDGET_MAX_AGE, Math.floor((until - clock()) / 1000));
  try {
    const response = await cached(key(look), waitUntil(c), async () => {
      const data = await widgetData(port, widgetDeps), href = widgetTarget(port, publicPages);
      const render = (l: WidgetLook) => {
        const out = answer(widgetPage(data, l, href), 200, seconds(data.expiresAt));
        out.headers.set('Expires', new Date(data.expiresAt).toUTCString());
        return out;
      };
      // One read of the feeds answers every size and theme.
      const others = seconds(data.expiresAt) > 0 ? LOOKS.filter(l => l.size !== look.size || l.theme !== look.theme) : [];
      return {response: render(look), extra: others.map(l => [key(l), render(l)] as [Request, Response])};
    }, async () => await overLimit(c.env?.PUBLIC_LIMITER, 'widget:' + clientIP(c.req.raw))
      ? answer(widgetNotice(look, 'Conditions are busy', 'Too many requests from this network. This will try again in a few minutes.'), 429, 0) : null);
    // An edge copy keeps its own cutoff: a browser never holds a reading past it.
    const until = Date.parse(response.headers.get('Expires') ?? '');
    if (response.status === 200 && Number.isFinite(until)) {
      const left = seconds(until);
      response.headers.set('Cache-Control', left > 0 ? `public, max-age=${left}` : 'no-store');
    }
    return response;
  } catch {
    console.error('Widget render failed');
    return answer(widgetNotice(look, 'Conditions unavailable', 'Current conditions could not be read. This will try again in a few minutes.'), 503, 0);
  }
});
