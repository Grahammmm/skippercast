// Signed calls of the computers that build the forecast feeds. Each has its own key, a Worker secret named after it: FEED_HOST_KEY_<NAME>.
// A call carries its host, the time, a number used once and an HMAC-SHA256 over all of it (src/skippercast/feed_host.py signs the same text):
//
//   method \n path \n time (epoch seconds) \n number \n SHA-256 of the body, hex
//
// Refused: an unknown host, a wrong signature, a time more than two minutes off, a number seen before. With no key set the routes answer 404.
import {db, hash} from './http.ts';
import type {Env} from './env.ts';

export const HOST = /^[a-z][a-z0-9]{0,30}$/;
export const CALL_SECONDS = 120;
const KEPT_MS = 600000, PREFIX = 'FEED_HOST_KEY_';

/** A key under 32 characters counts as none. */
export function hostKey(env: Env, host: string): string | null {
  const key = HOST.test(host) ? (env as Record<string, unknown>)[PREFIX + host.toUpperCase()] : null;
  return typeof key === 'string' && key.length >= 32 ? key : null;
}
/** Every host with a key. */
export const hostNames = (env: Env): string[] => Object.keys(env ?? {}).filter(name => name.startsWith(PREFIX)).map(name => name.slice(PREFIX.length).toLowerCase()).filter(host => hostKey(env, host)).sort();

const encode = (text: string) => new TextEncoder().encode(text);

/** The host that signed this call, or null. A good call is remembered, so the same one is refused from then on. */
export async function signedHost(env: Env, request: Request, body: string, now: number): Promise<string | null> {
  const read = (name: string) => request.headers.get('X-Feed-' + name) ?? '', host = read('Host'), time = read('Time'), number = read('Number'), signature = read('Signature');
  const key = hostKey(env, host);
  if (!key || !/^\d{1,12}$/.test(time) || !/^[0-9a-f]{32}$/.test(number) || !/^[0-9a-f]{64}$/.test(signature)) return null;
  if (Math.abs(now / 1000 - Number(time)) > CALL_SECONDS) return null;
  const {pathname, search} = new URL(request.url), text = [request.method, pathname + search, time, number, await hash(body)].join('\n');
  const secret = await crypto.subtle.importKey('raw', encode(key), {name: 'HMAC', hash: 'SHA-256'}, false, ['verify']);
  if (!await crypto.subtle.verify('HMAC', secret, Uint8Array.from(signature.match(/../g)!, pair => parseInt(pair, 16)), encode(text))) return null;
  const first = await db(env).prepare('INSERT INTO feed_host_calls(id,at) VALUES(?,?) ON CONFLICT(id) DO NOTHING').bind(host + ':' + number, now).run();
  if (!first.meta.changes) return null;
  await db(env).prepare('DELETE FROM feed_host_calls WHERE at<?').bind(now - KEPT_MS).run();
  return host;
}
