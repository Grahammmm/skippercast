// Step 3 of every restore. The database went back to an earlier time and Stripe didn't, so rows are missing or behind.
// The wider stop of every restore (ARCHITECTURE 8) is S-09's and the owner's restart card S-08's: lifting this stop lifts neither.
import { find, finish, givenBack, HOLD, SLACK, take, UNSETTLED, type Item, type Kind } from "./records.ts";
import { clock, listStripe, mayWrite, MINUTE, type Billing, type StripeObject } from "./stripe.ts";
import { inOrder } from "./turns.ts";

/** What we wrote on a page or a payment when we made it, and the parts of it that never change. */
interface Made extends StripeObject {
  created: number;
  currency: string | null;
  customer?: string | null;
  mode?: string;
  amount_total?: number | null;
  expires_at?: number;
  amount?: number;
  payment_method?: string | null;
}

/** A write to Stripe ends within 70 seconds of finding no stop (`callStripe`). */
const WRITES_END = 2 * MINUTE;
/** Cloudflare ends a timer's run after this long: https://developers.cloudflare.com/workers/platform/limits/ */
const RUN_ENDS = 15 * MINUTE;

/**
 * The first call stops every write to Stripe, and every change of a row, and does no more: what is under way ends first. A later one
 * reads all Stripe holds for our product since `restoredTo` and puts back each page, charge and refund the restore lost; only when that
 * is done may anything be charged, refunded or opened again. Returns the ids that fit no row; they are in the news as "unmatched" too.
 * Null: not done, so everything stays stopped. Call it again, each minute, with the same `restoredTo`. The first call has to come before
 * anything else runs on the restored database.
 * `still` is SQL that is true while this restore still needs it. A call left over from an older one, or from before the rewind,
 * would otherwise stop everything again, with nobody to end it.
 */
export async function afterRestore(billing: Billing, restoredTo: number, now: number, still = "true"): Promise<string[] | null> {
  const { db } = billing;
  // A stop from before `restoredTo` came back with the database. This restore stops anew, and no run of the last one goes on.
  await db.prepare(
    `INSERT INTO billing_stop (id, restored_to, stopped_at) SELECT 1, ?1, ?2 WHERE ${still} ON CONFLICT (id) DO UPDATE SET restored_to = MIN(restored_to, ?1),
       stopped_at = IIF(stopped_at <= ?1, ?2, stopped_at), run = IIF(stopped_at <= ?1, 0, run)`,
  ).bind(restoredTo, clock(billing)).run();
  // Its number is the time, so a run from before a second restore can't have the same one.
  const run = clock(billing);
  const since = await db.prepare(`UPDATE billing_stop SET run = ?1 WHERE stopped_at <= ?1 - ?2 AND run <= ?1 - ?3 AND ${still} RETURNING restored_to`)
    .bind(run, WRITES_END, RUN_ENDS).first<number>("restored_to");
  if (since === null) return null;
  try {
    if (!(await readStripe({ ...billing, run }, since, now))) return null;
    const done = await db.prepare("DELETE FROM billing_stop WHERE run = ? AND restored_to = ?").bind(run, since).run();
    if (!done.meta.changes) return null; // Another run took over, or another restore went back further.
  } finally {
    await db.prepare("UPDATE billing_stop SET run = 0 WHERE run = ?").bind(run).run();
  }
  await finish(billing, now);
  const strays = await db.prepare("SELECT stripe_id FROM billing_news WHERE what = 'unmatched' AND at > ? ORDER BY at, rowid").bind(since).all<{ stripe_id: string }>();
  return strays.results.map(({ stripe_id }) => stripe_id);
}

/** False if Stripe stopped answering. */
async function readStripe(billing: Billing, since: number, now: number): Promise<boolean> {
  const { db, product } = billing;
  const lists: Made[][] = [];
  for (const path of ["/v1/refunds", "/v1/checkout/sessions", "/v1/payment_intents"]) {
    const listed = await listStripe<Made>(billing, path, { created: { gte: Math.floor((since - SLACK) / 1000) } });
    if (!listed) return false;
    lists.push(listed.filter(({ metadata }) => metadata?.product === product).reverse()); // The oldest first.
  }
  const [refunds, pages, payments] = lists as [Made[], Made[], Made[]];

  // A payment that came too late was refunded because its place had gone. It must not come back as paid.
  const late = refunds.map(({ metadata }) => metadata!.refund ?? "").filter((id) => id.startsWith("late-")).map((id) => id.slice("late-".length));
  await db.prepare(`UPDATE billing_item SET state = 'expired' WHERE kind = 'pay' AND state IN ('asking', 'open', 'pending') AND id IN (SELECT value FROM json_each(?)) AND ${mayWrite(billing)}`)
    .bind(JSON.stringify(late)).run();

  // The rows still here go first: a page that has closed since makes room for the one after it.
  const { results } = await db.prepare(`SELECT * FROM billing_item WHERE ${UNSETTLED}`).all<Item>();
  for (const item of results) if ((await find(billing, item, now)) === null) return false;
  for (const made of [...pages, ...payments]) {
    await putBack(billing, made, late.includes(made.metadata!.row ?? ""));
    if ((await take(billing, made.object as Kind, made.id, now)) === null) return false;
  }
  return inOrder(billing, givenBack(billing, now));
}

/** Writes back the row this was made from, or brings it up to this try. Reading the object again then says how it ended. */
async function putBack(billing: Billing, made: Made, late: boolean): Promise<void> {
  const { row, order, try: tries, attempt } = made.metadata!;
  const isPage = made.object === "checkout.session";
  // A page's own payment has no try, and comes back with its page.
  if (!row || !order || (!isPage && !tries)) return;
  const kind = !isPage ? "charge" : made.mode === "setup" ? "save" : "pay";
  const amount = kind === "save" ? 0 : (made.amount_total ?? made.amount);
  if (amount === undefined || (kind !== "save" && amount <= 0)) return;
  const at = made.created * 1000;
  await billing.db.prepare(
    `INSERT INTO billing_item (id, order_id, kind, amount, currency, state, attempt, tries, tried_at, closes_at, hold_until, session_id, payment_id, customer_id, method_id)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${mayWrite(billing)}
     ON CONFLICT (id) DO UPDATE SET state = 'asking', attempt = excluded.attempt, tries = excluded.tries, tried_at = excluded.tried_at, request = NULL, problem = NULL,
       payment_id = excluded.payment_id, customer_id = excluded.customer_id, method_id = excluded.method_id
     WHERE kind = 'charge' AND state IN ('asking', 'unsent', 'unknown', 'failed') AND tries < excluded.tries
       AND order_id = excluded.order_id AND amount = excluded.amount AND currency = excluded.currency
     ON CONFLICT DO NOTHING`,
  ).bind(
    row, order, kind, amount, made.currency ?? "", late ? "expired" : "asking", Number(attempt ?? 1), Number(tries ?? 1), at,
    isPage ? made.expires_at! * 1000 : null, kind === "pay" ? at + HOLD : null, isPage ? made.id : null, isPage ? null : made.id,
    made.customer ?? null, made.payment_method ?? null,
  ).run();
}
