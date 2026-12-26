// Every response, including shells, assets, feeds and errors, carries the
// security headers (server/security-headers.ts). A session renewed while
// answering carries its refreshed cookie, unless the route set a cookie itself.
import type {MiddlewareHandler} from 'hono';
import {embeddable, seal, secure, withOwnForm} from '../security-headers.ts';
import type {AppEnv} from '../env.ts';

export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  let response = c.res;
  const renewed = c.get('user')?.renewed;
  if (renewed && !response.headers.has('Set-Cookie')) {
    try { response.headers.append('Set-Cookie', renewed); }
    catch { response = new Response(response.body, response); response.headers.append('Set-Cookie', renewed); }
  }
  response = secure(response);
  if (c.get('sealed')) seal(response);
  if (c.get('ownForm')) response = withOwnForm(response);
  const embed = c.get('embed');
  if (embed) response = embeddable(response, embed);
  if (response === c.res) return;
  // Hono copies the earlier answer's headers onto a replacement, which would bring the framing ban back.
  if (embed) c.res = undefined;
  c.res = response;
};
