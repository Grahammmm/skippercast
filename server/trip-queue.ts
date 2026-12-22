// Queue-based trip checks (Cloudflare Queues). Optional: the bindings exist only
// when the deploy sets ENABLE_QUEUES=true (scripts/wrangler_config.mjs). Without
// TRIP_QUEUE the cron does nothing here and trip checks keep running from the
// GitHub `notify` job through POST /api/jobs/check, as before.
//
//   cron (every 15 min) -> one message per owner with due trips, sent 100 at a
//   time -> consumer (batches of 25) checks each owner's trips -> a message that
//   keeps failing goes to the dead-letter queue.
//
// The clock starts the checks, never a new forecast: when the forecast stops,
// "could not check" and a new NWS warning must still go out. A run that fails or
// stops halfway needs no repair, because the next one queues every owner again.
//
// Every step is safe to repeat: alert events and push deliveries are claimed with
// stable ids (server/trips.ts), so a re-delivered message, the manual job and the
// queue can overlap without a second notification.
import {checkOwnerTrips, ownersWithDueTrips} from './trips.ts';
import type {FeedCache} from './trips.ts';
import {db} from './http.ts';
import type {Env} from './env.ts';

export const TRIP_QUEUE = 'skippercast-trip-checks';
export const TRIP_DLQ = 'skippercast-trip-checks-dlq';
export interface TripCheckMessage {owner: string; /** Start of the quarter hour that queued it. */ slot: string}

export const SEND_BATCH = 100;      // Queues accepts at most 100 messages per sendBatch
export const OWNER_PAGE = 500;      // owners read from D1 per query
export const SLOT_MS = 15 * 60000;
export const STATE_KEY = 'trip_checks.slot';

/** Send one message per owner with due trips, in bounded pages and batches. */
export async function enqueueDueOwners(env: Env, queue: Queue<TripCheckMessage>, slot: string, now = Date.now()): Promise<{owners: number; batches: number}> {
  let after = '', owners = 0, batches = 0;
  for (;;) {
    const page = await ownersWithDueTrips(env, after, OWNER_PAGE, now);
    for (let i = 0; i < page.length; i += SEND_BATCH) {
      await queue.sendBatch(page.slice(i, i + SEND_BATCH).map(owner => ({body: {owner, slot}, contentType: 'json' as const})));
      batches++;
    }
    owners += page.length;
    if (page.length < OWNER_PAGE) return {owners, batches};
    after = page.at(-1)!;
  }
}

export interface ScheduleResult {action: string; slot?: string; owners?: number; batches?: number}

/** Cron producer: claim this quarter hour in D1 (job_state), so a cron that fires twice queues once, and enqueue the owners. */
export async function scheduleTripChecks(env: Env, now = Date.now()): Promise<ScheduleResult> {
  if (!env.TRIP_QUEUE) return {action: 'no-queue'};
  if (!env.DB) return {action: 'no-db'};
  const slot = new Date(Math.floor(now / SLOT_MS) * SLOT_MS).toISOString();
  const claim = await db(env).prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE job_state.value<excluded.value')
    .bind(STATE_KEY, slot, new Date(now).toISOString()).run();
  if (!claim.meta.changes) return {action: 'unchanged', slot};
  try {
    return {action: 'enqueued', slot, ...await enqueueDueOwners(env, env.TRIP_QUEUE, slot, now)};
  } catch (error) {
    console.error('Trip check enqueue failed; the next cron run queues every owner again', {reason: String((error as Error).message).slice(0, 200)});
    return {action: 'enqueue-failed', slot};
  }
}

export interface ConsumeResult {owners: number; retried: number; invalid: number; checked: number; changes: number; delivered: number; held: number; in_app: number}

/**
 * Consumer: check every due trip of each owner in the batch. A message is
 * acknowledged when its owner was checked (a held delivery is recorded in its
 * receipt and never resent blindly), retried when the check threw, and dropped
 * when its body is malformed. After max_retries Cloudflare moves it to the DLQ.
 */
export async function consumeTripChecks(batch: MessageBatch<TripCheckMessage>, env: Env, now = Date.now()): Promise<ConsumeResult> {
  const feeds: FeedCache = new Map();
  const out: ConsumeResult = {owners: 0, retried: 0, invalid: 0, checked: 0, changes: 0, delivered: 0, held: 0, in_app: 0};
  for (const message of batch.messages) {
    const owner = message.body?.owner;
    if (typeof owner !== 'string' || !owner || owner.length > 200) { out.invalid++; message.ack(); continue; }
    try {
      const result = await checkOwnerTrips(env, owner, now, feeds);
      for (const key of ['checked', 'changes', 'delivered', 'held', 'in_app'] as const) out[key] += result[key];
      out.owners++;
      message.ack();
    } catch (error) {
      out.retried++;
      console.error('Trip check failed; message will be retried', {attempt: message.attempts, reason: String((error as Error).message).slice(0, 200)});
      message.retry({delaySeconds: Math.min(300, 30 * message.attempts)});
    }
  }
  console.log(JSON.stringify({event: 'trip_check_batch', queue: batch.queue, messages: batch.messages.length, ...out}));
  return out;
}

/**
 * Dead-letter consumer: a message lands here after max_retries failed checks.
 * It is logged (counts only, never the owner) and acknowledged: the owner's trips
 * are queued again within 15 minutes, so nothing waits on this message.
 */
export function consumeDeadLetters(batch: MessageBatch<TripCheckMessage>): {dead: number} {
  console.error(JSON.stringify({event: 'trip_check_dead_letter', queue: batch.queue, messages: batch.messages.length}));
  batch.ackAll();
  return {dead: batch.messages.length};
}
