// AGE-3645: GET /widget/<port-id>, the document other sites frame (server/widget.ts, docs/widget.md). It reads no cookie
// and asks for no identity, so the answer is the same for every visitor and can be shared at the edge.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {cached, cacheKey, clientIP, overLimit} from '../edge-cache.ts';
import {build} from '../config.ts';
import {advisorPublicOn} from '../advisor/gate.ts';
import {launchablePort} from '../advisor/pages/port.ts';
import {publicPagesSettings} from '../pages-settings.ts';
import type {PageDeps} from '../advisor/pages/data.ts';
import {widgetCsp} from '../security-headers.ts';
import {WIDGET_CSS, WIDGET_MAX_AGE, WIDGET_SIZES, WIDGET_THEMES, widgetData, widgetExists, widgetLook, timed, widgetNotice, widgetPage, widgetTarget} from '../widget.ts';
import type {WidgetLook} from '../widget.ts';
import {waitUntil} from './util.ts';
import type {AppEnv} from '../env.ts';

/** Test seam: the feed reader and the clock (as pagesDeps in routes/advisor.ts). */
export const widgetDeps: PageDeps = {};
export const widget = new Hono<AppEnv>();

/** The widget's policy, naming its one inline sheet by hash. */
const stylePolicy = async (css: string): Promise<string> =>
  widgetCsp(btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(css))))));
let notice: Promise<string> | undefined;   // the sheet of a page without conditions never changes
/** On an edge copy only: the epoch ms at which something it shows stops being true. */
const DEADLINE = 'X-Widget-Deadline';

const LOOKS: WidgetLook[] = WIDGET_SIZES.flatMap(size => WIDGET_THEMES.map(theme => ({size, theme})));
const answer = (body: string, status: number, maxAge: number): Response => new Response(body, {status, headers: {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store'}});

widget.get('/widget/:port', async (c: Context<AppEnv>) => {
  // Only this handler's own documents may be framed (middleware/security-headers.ts).
  c.set('embed', await (notice ??= stylePolicy(WIDGET_CSS)));
  const port = c.req.param('port') ?? '', url = new URL(c.req.url), look = widgetLook(url.searchParams);
  if (!widgetExists(port)) return answer(widgetNotice(look, 'Place not found', 'This widget names a place SkipperCast does not cover.'), 404, 0);
  const publicPages = advisorPublicOn(c.env) || (publicPagesSettings(c.env).enabled && launchablePort(port));
  const clock = widgetDeps.clock ?? Date.now;
  const key = ({size, theme}: WidgetLook) => cacheKey(new URL(`/widget/${port}?size=${size}&theme=${theme}`, url), {build: `${build()}${publicPages ? ':pages' : ''}`});
  const seconds = (until: number) => Math.min(WIDGET_MAX_AGE, Math.floor((until - clock()) / 1000));
  try {
    const response = await cached(key(look), waitUntil(c), async () => {
      const data = await widgetData(port, widgetDeps), href = widgetTarget(port, publicPages);
      const render = (l: WidgetLook) => {
        const out = answer(widgetPage(data, l, href), 200, seconds(data.expiresAt));
        out.headers.set(DEADLINE, String(data.deadline));
        return out;
      };
      // One read of the feeds answers every size and theme.
      const others = seconds(data.expiresAt) > 0 ? LOOKS.filter(l => l.size !== look.size || l.theme !== look.theme) : [];
      return {response: render(look), extra: others.map(l => [key(l), render(l)] as [Request, Response])};
    }, async () => await overLimit(c.env?.PUBLIC_LIMITER, 'widget:' + clientIP(c.req.raw))
      ? answer(widgetNotice(look, 'Conditions are busy', 'Too many requests from this network. This will try again in a few minutes.'), 429, 0) : null);
    if (response.status !== 200) return response;
    // Every visitor's copy counts down to the data's own deadline, however long the edge has held it. A browser may not
    // keep it: a stored copy would start its countdown again when it is reopened.
    const {body, css} = timed(await response.text(), Number(response.headers.get(DEADLINE)) - clock());
    c.set('embed', await stylePolicy(css));
    const out = answer(body, 200, 0);
    out.headers.set('X-SC-Cache', response.headers.get('X-SC-Cache') ?? 'miss');
    return out;
  } catch {
    console.error('Widget render failed');
    return answer(widgetNotice(look, 'Conditions unavailable', 'Current conditions could not be read. This will try again in a few minutes.'), 503, 0);
  }
});
