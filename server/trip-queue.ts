// Queue-based trip checks (Cloudflare Queues). Optional: the bindings exist only
// when the deploy sets ENABLE_QUEUES=true (scripts/wrangler_config.mjs). Without
// TRIP_QUEUE the cron does nothing here and trip checks keep running from the
// GitHub `notify` job through POST /api/jobs/check, as before.
//
//   cron (every 15 min) -> reads the Coast Guard's bar report, then one message
//   for every few owners with due trips -> consumer (one message a run) checks
//   each owner's trips, and sends on what does not fit one run -> an owner whose
//   check fails is sent again alone -> a message that keeps failing goes to the
//   dead-letter queue.
//
// The clock starts the checks, never a new forecast: when the forecast stops,
// "could not check" and a new NWS warning must still go out. A run that fails or
// stops halfway needs no repair, because the next one queues every owner again.
//
// Every step is safe to repeat: alert events and push deliveries are claimed with
// stable ids (server/trips.ts), so a re-delivered message, the manual job and the
// queue can overlap without a second notification.
import {refreshBarReport} from './bar-report-read.ts';
import {counted, RUN_QUERIES} from './trip-budget.ts';
import {emailOf} from './trip-plugs.ts';
import {checkOwnerTrips, ownersWithDueTrips} from './trips.ts';

import type {FeedCache, OwnerPage} from './trips.ts';
import {plansOn} from './cover.ts';
import {planTimer} from './plans.ts';
import type {Again} from './plans.ts';
import {db} from './http.ts';
import {weekendRun} from './weekend.ts';
import {emailOn, emailTimer} from './email.ts';
import type {WeekendMessage} from './weekend.ts';
import type {Env} from './env.ts';

export const TRIP_QUEUE = 'skippercast-trip-checks';
export const TRIP_DLQ = 'skippercast-trip-checks-dlq';
/** `tried`: how often this owner was already checked before the message was sent again. `owner` alone: a message from before several shared one. */
export interface TripCheckMessage {weekend?: WeekendMessage; email?: true; /** Paid plans run separately from checks. */ plans?: number; /** What the run before left to this one. */ again?: Again; owners?: string[]; owner?: string; /** Start of the quarter hour that queued it. */ slot: string; tried?: number; /** The first owner's last trip that a full run checked. */ after?: string}

/** A run takes one message (scripts/wrangler_config.mjs). Trips that may not fit (`counted` in trips.ts) go on in a new message, from the trip where this run stopped. */
export const OWNERS_PER_MESSAGE = 4;
export const TRIES = 4;             // checks of one owner in a quarter hour: the first, and max_retries more
export const SEND_BATCH = 100;      // Queues accepts at most 100 messages per sendBatch
export const OWNER_PAGE = 500;      // owners read from D1 per query
export const SLOT_MS = 15 * 60000;
export const STATE_KEY = 'trip_checks.slot';

/** Send the owners with due trips, OWNERS_PER_MESSAGE to a message, in bounded pages and batches. */
export async function enqueueDueOwners(env: Env, queue: Queue<TripCheckMessage>, slot: string, now = Date.now()): Promise<{owners: number; batches: number}> {
  let after = '', owners = 0, batches = 0;
  for (;;) {
    const page = await ownersWithDueTrips(env, after, OWNER_PAGE, now);
    const messages: MessageSendRequest<TripCheckMessage>[] = [];
    for (let i = 0; i < page.length; i += OWNERS_PER_MESSAGE) messages.push({body: {owners: page.slice(i, i + OWNERS_PER_MESSAGE), slot}, contentType: 'json'});
    for (let i = 0; i < messages.length; i += SEND_BATCH) { await queue.sendBatch(messages.slice(i, i + SEND_BATCH)); batches++; }
    owners += page.length;
    if (page.length < OWNER_PAGE) return {owners, batches};
    after = page.at(-1)!;
  }
}

/** Database calls of a run that does the plans' work before it leaves the rest to another one: the largest piece, a refund with its news, stays below the others. */
const PLAN_QUERIES = 24;
/** Runs of it in a quarter hour at most: an outage must not keep it going for ever. */
const PLAN_RUNS = 60;
/** Cron: ask for the plans' work, where there may be plans. Without a queue it is done here, where no trip is checked either. */
export async function schedulePlans(env: Env, now = Date.now()): Promise<void> {
  if (!env.DB || !plansOn(env, now)) return;
  if (env.TRIP_QUEUE) await env.TRIP_QUEUE.sendBatch([{body: {plans: PLAN_RUNS, slot: new Date(Math.floor(now / SLOT_MS) * SLOT_MS).toISOString()}, contentType: 'json'}]);
  else {
    // Share this invocation with maintenance and the daily truth check. Unfinished work waits for the next timer.
    const run = counted(env);
    await planTimer(run.env, now, () => run.left() >= RUN_QUERIES - PLAN_QUERIES);
  }
}

/** Give recovery its own database budget. Only the fallback shares the timer with other jobs. */
export async function scheduleEmail(env: Env, now: number): Promise<void> {
  if (!emailOn(env)) return;
  if (env.TRIP_QUEUE) {
    const slot = new Date(Math.floor(now / SLOT_MS) * SLOT_MS).toISOString();
    try { await env.TRIP_QUEUE.sendBatch([{body: {email: true, slot}, contentType: 'json'}]); return; }
    catch { console.error('The email run could not be queued'); }
  }
  await emailTimer(env, now, 2);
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
  // Read also when no trip is due: a restriction stays in force until a later report lifts it. It never throws; a failed read leaves what is stored.
  await refreshBarReport(env, now);
  try {
    return {action: 'enqueued', slot, ...await enqueueDueOwners(env, env.TRIP_QUEUE, slot, now)};
  } catch (error) {
    console.error('Trip check enqueue failed; the next cron run queues every owner again', {reason: String((error as Error).message).slice(0, 200)});
    return {action: 'enqueue-failed', slot};
  }
}

export interface ConsumeResult {owners: number; retried: number; invalid: number; checked: number; changes: number; delivered: number; held: number; in_app: number}



const reasonOf = (error: unknown, owner = '') => { const text = String((error as Error)?.message); return (owner ? text.replaceAll(owner, '(owner)') : text).slice(0, 200); };
const waitSeconds = (attempt: number) => Math.min(300, 30 * attempt);
/**
 * Consumer: check every due trip of each owner in the batch. A message is
 * acknowledged when its owners were checked (a held delivery is recorded in its
 * receipt and never resent blindly). An owner whose check threw is sent again
 * alone, so the others are not checked twice; a message with one owner is
 * retried. After TRIES checks Cloudflare moves it to the DLQ. A malformed owner
 * is dropped. When the run has no room for another trip, that owner's next trips and
 * the owners behind him go on in a new message, at once and with all their tries.
 */
export async function consumeTripChecks(batch: MessageBatch<TripCheckMessage>, env: Env, now = Date.now()): Promise<ConsumeResult> {
  const feeds: FeedCache = new Map(), run = counted(env);
  const out: ConsumeResult = {owners: 0, retried: 0, invalid: 0, checked: 0, changes: 0, delivered: 0, held: 0, in_app: 0};
  for (const message of batch.messages) {
    if (message.body?.email === true) {
      // The next quarter hour resumes from stored outcomes. Errors may contain addresses.
      await emailTimer(run.env, now).catch(() => { console.error('The email run failed'); });
      message.ack(); continue;
    }
    if (message.body?.weekend) {
      // The cron starts it again in a quarter hour, and nobody gets two. Nothing of the error is logged: it could name an address.
      await weekendRun(run.env, message.body.weekend, now, run.left).catch(() => { console.error('A run of the weekend letter failed'); });
      message.ack(); continue;
    }
    const {owners, owner: single, slot, tried = 0, after} = message.body ?? {}, attempt = message.attempts + tried, failed: {owners: string[]; after?: string}[] = [];
    let onward: MessageSendRequest<TripCheckMessage>[] = [];
    if (message.body?.plans) {
      // It never fails as a whole, and what is left waits for the next quarter hour if the queue takes nothing.
      try { const {plans} = message.body, again = await planTimer(run.env, now, () => run.left() >= RUN_QUERIES - PLAN_QUERIES, message.body.again); if (again && plans > 1) await env.TRIP_QUEUE!.sendBatch([{body: {plans: plans - 1, again, slot: slot!}, contentType: 'json'}]); } catch { console.error('Plans work failed'); }
      message.ack(); continue;
    }
    // All its checks are used: one more retry only hands it to the dead-letter queue.
    if (attempt > TRIES) { message.retry(); continue; }
    const list: unknown[] = Array.isArray(owners) && owners.length ? owners : [single];
    for (const [i, owner] of list.entries()) {
      if (typeof owner !== 'string' || !owner || owner.length > 200) { out.invalid++; continue; }
      const from = !i && typeof after === 'string' ? {after} : {}, page: OwnerPage = {...from, room: run.room, spare: run.spare, ...emailOf(env) ? {notice: run.notice} : {}};
      // With email on it can be too much already to look who he is.
      if (emailOf(env) && !run.owner()) { onward = [{body: {owners: list.slice(i) as string[], slot: slot!}, contentType: 'json'}]; break; }
      try {
        const result = await checkOwnerTrips(run.env, owner, now, feeds, page);
        for (const key of ['checked', 'changes', 'delivered', 'held', 'in_app'] as const) out[key] += result[key];
        out.owners++;
      } catch (error) {
        failed.push({owners: [owner], ...from});
        out.retried++;
        console.error('Trip check failed; the owner is checked again', {attempt, reason: reasonOf(error, owner)});
      }
      if (page.next !== undefined) { onward = [{body: {owners: list.slice(i) as string[], after: page.next, slot: slot!}, contentType: 'json'}]; break; }
    }
    const alone = failed.length > 0 && list.length === 1, again = alone ? [] : failed;
    if (again.length || onward.length) {
      try {
        await env.TRIP_QUEUE!.sendBatch([...onward, ...again.map(who => ({body: {...who, slot: slot!, tried: attempt}, contentType: 'json' as const, delaySeconds: waitSeconds(attempt)}))]);
      } catch (error) {
        console.error('Trip checks could not be queued again', {messages: onward.length + again.length, reason: reasonOf(error)});
        // Trips nobody has looked at yet don't wait for the next quarter hour: the message comes again, and what was told is not told twice.
        // Owners that only failed do wait: checking the others again would not help them.
        if (onward.length) { message.retry({delaySeconds: waitSeconds(attempt)}); continue; }
      }
    }
    if (alone) message.retry({delaySeconds: waitSeconds(attempt)}); else message.ack();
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
