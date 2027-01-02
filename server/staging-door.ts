// The door for the job that plays our own computer in the erase proof (docs/staging.md, "The erase proof"). The app takes these calls from a GitHub
// identity of `main` alone, and that stays so: this job never has one. So the staging wrapper answers three paths of its own, with the app's own
// handlers, for whoever holds staging's TEST_CALLER_KEY. Only scripts/staging/entry.mjs brings the handlers, so the live Worker has no such path.
//
//   GET  /staging/jobs/do-not-collect   the list and the open erases (fleet/do-not-collect.ts listForJobs)
//   POST /staging/jobs/erasures         the computer's receipts (fleet/erase.ts boxReceipts)
//   POST /staging/jobs/registry         an attempt to bring a boat back in (fleet/jobs.ts registry)
//
// Anything else, a wrong key or none answers 404.
import type {Env} from './env.ts';

export const DOOR = '/staging/jobs/';
interface Result {status: number; body: Record<string, unknown>}
export interface Handlers {
  listForJobs(db: D1Database): Promise<Result>;
  boxReceipts(env: Env, request: Request, now: string): Promise<Result>;
  registry(db: D1Database, request: Request): Promise<Result>;
}

/** Constant time: both are hashed first, so neither the length nor the place of a wrong letter shows. An empty key opens nothing. */
async function same(given: string, key: string): Promise<boolean> {
  const [a, b] = await Promise.all([given, key].map(async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))));
  let differs = 0;
  for (const [i, x] of a!.entries()) differs |= x ^ b![i]!;
  return differs === 0 && key.length > 0;
}

/** `env`: what the app may see. `key`: staging's TEST_CALLER_KEY. */
export async function door(request: Request, env: Env, key: string | undefined, app: Handlers | undefined): Promise<Response> {
  const answer = (body: unknown, status: number): Response => Response.json(body, {status, headers: {'Cache-Control': 'no-store'}}), closed = (): Response => answer({error: 'Not found'}, 404);
  const given = /^Bearer (\S+)$/.exec(request.headers.get('Authorization') ?? '')?.[1] ?? '';
  if (!await same(given, key ?? '') || !app || !env.DB) return closed();
  const asked = `${request.method} ${new URL(request.url).pathname.slice(DOOR.length)}`;
  try {
    const out = asked === 'GET do-not-collect' ? await app.listForJobs(env.DB) : asked === 'POST erasures' ? await app.boxReceipts(env, request, new Date().toISOString())
      : asked === 'POST registry' ? await app.registry(env.DB, request) : null;
    return out ? answer(out.body, out.status) : closed();
  } catch (error) { console.error('Staging door failed', {reason: String((error as Error)?.message).slice(0, 200)}); return answer({error: 'It did not work'}, 500); }
}
