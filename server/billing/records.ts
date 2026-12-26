// Turns what Stripe holds into our rows. Everything here starts from an object just read from Stripe, never from an
// event's copy, and each row moves forward only, so a repeated, late or out-of-order event changes nothing.
import { callStripe, encode, listStripe, mayWrite, MINUTE, SAME_KEY_FOR, type Billing, type News, type Params, type StripeObject } from "./stripe.ts";
import { hasRoom, inTurn, type List } from "./turns.ts";

export type State = "asking" | "open" | "pending" | "saved" | "paid" | "failed" | "unsent" | "unknown" | "expired" | "late";
export interface Item {
  id: string;
  order_id: string;
  kind: "save" | "pay" | "charge";
  amount: number;
  currency: string;
  state: State;
  attempt: number;
  tries: number;
  tried_at: number;
  request: string | null;
  closes_at: number | null;
  hold_until: number | null;
  session_id: string | null;
  payment_id: string | null;
  customer_id: string | null;
  url: string | null;
  problem: string | null;
}
export interface Refund {
  id: string;
  item_id: string;
  amount: number;
  state: "waiting" | "asking" | "pending" | "done" | "unknown" | "owed";
  tried_at: number;
  problem: string | null;
}

/**
 * How long after its key's first use an "unknown" write can be freed. By then no run can still be sending it, and Stripe has
 * finished whatever it got: sending ends after 20 hours, by the clock at that moment.
 */
export const FREE_AFTER = SAME_KEY_FOR + 120 * MINUTE;
const DAY = 24 * 60 * MINUTE;

/** SQL: this charge hasn't been called off. */
export const notOff = (row: string) => `NOT EXISTS (SELECT 1 FROM billing_off WHERE id = ${row})`;

/** How long an unpaid page keeps its place. */
export const HOLD = 30 * MINUTE;
/** Stripe's clock and ours may differ, and a run may take a while from one line to the next. */
export const SLACK = 5 * MINUTE;
/**
 * How long after it was made a refund can fail. It may wait 45 days for our balance, and once posted a bank may send it
 * back for 30 days more: https://docs.stripe.com/refunds#failed-refunds. The rest is for posting it.
 */
const REFUND_CAN_FAIL = 90 * DAY;
export const UNSETTLED = "state IN ('asking', 'open', 'pending', 'unknown')";
/** A run that has been telling the product for this long was cut off. */
const TELLING_TAKES = 5 * MINUTE;

interface Intent extends StripeObject {
  status: string;
  amount?: number;
  currency?: string;
  payment_method: string | null;
  setup_future_usage?: string | null;
  last_payment_error?: { code?: string; decline_code?: string } | null;
  last_setup_error?: { code?: string; decline_code?: string } | null;
}
interface Session extends StripeObject {
  status: "open" | "complete" | "expired";
  amount_total: number | null;
  currency: string | null;
  url: string | null;
  payment_intent: Intent | null;
  setup_intent: Intent | null;
  customer?: string | null;
}
interface StripeRefund extends StripeObject {
  created: number;
  amount: number;
  status: string;
  payment_intent: string | null;
  failure_reason?: string;
}
interface Dispute extends StripeObject {
  amount: number;
  status: string;
  payment_intent: string | null;
}

const PATHS = {
  "checkout.session": "/v1/checkout/sessions/",
  payment_intent: "/v1/payment_intents/",
  setup_intent: "/v1/setup_intents/",
  refund: "/v1/refunds/",
  dispute: "/v1/disputes/",
};
export type Kind = keyof typeof PATHS;
export const isKind = (kind: unknown): kind is Kind => typeof kind === "string" && Object.hasOwn(PATHS, kind);

export type Outcome = "taken" | "not ours" | "unmatched";

export const findItem = ({ db }: Billing, id: string) => db.prepare("SELECT * FROM billing_item WHERE id = ?").bind(id).first<Item>();

/** Reads one object from Stripe and records what it says. Null if Stripe didn't answer. */
export async function take(billing: Billing, kind: Kind, id: string, now: number): Promise<Outcome | null> {
  const expand = kind === "checkout.session" ? { expand: ["payment_intent", "setup_intent"] } : {};
  const answer = await callStripe(billing, PATHS[kind] + encodeURIComponent(id), expand);
  if (answer?.status === 404) return unmatched(billing, id, now);
  return answer?.status === 200 ? takeObject(billing, answer.body, now) : null;
}

export async function takeObject(billing: Billing, object: StripeObject, now: number): Promise<Outcome | null> {
  if (object.object === "refund") return takeRefund(billing, object as StripeRefund, now);
  if (object.object === "dispute") return takeDispute(billing, object as Dispute, now);
  if (object.metadata?.product !== billing.product) return "not ours";
  const item = await findItem(billing, object.metadata.row ?? "");
  if (!item || item.order_id !== object.metadata.order) return unmatched(billing, object.id, now);
  if (object.object === "checkout.session") return takeSession(billing, item, object as Session, now);
  return takeIntent(billing, item, object as Intent, now);
}

const sameMoney = (item: Item, amount: unknown, currency: unknown) => item.kind === "save" || (amount === item.amount && currency === item.currency);

/** Stripe's words are short codes; anything else is dropped rather than stored. */
const word = (text: unknown) => (typeof text === "string" && /^[a-z0-9_]{1,60}$/.test(text) ? text : null);
const whyNot = ({ last_payment_error: payment, last_setup_error: setup }: Intent) =>
  payment?.decline_code ?? payment?.code ?? setup?.decline_code ?? setup?.code;

async function takeSession(billing: Billing, item: Item, session: Session, now: number): Promise<Outcome> {
  if (item.kind === "charge" || (item.session_id ?? session.id) !== session.id || !sameMoney(item, session.amount_total, session.currency)) {
    return unmatched(billing, session.id, now);
  }
  const facts = { session: session.id, url: session.url, customer: session.customer };
  if (session.status !== "complete") {
    await move(billing, item, session.status, facts, now);
    return "taken";
  }
  // A finished page isn't a finished payment: a bank payment takes days, and a bank account may still have to be proved.
  const intent = item.kind === "save" ? session.setup_intent : session.payment_intent;
  const state = (intent && stateOf(intent, item)) ?? "pending";
  // What paid may be used again only if Stripe says it was saved for that.
  const isSaved = item.kind === "save" || intent?.setup_future_usage === "off_session";
  await move(billing, item, state, {
    ...facts, problem: intent && whyNot(intent), method: isSaved ? intent?.payment_method : null, payment: item.kind === "pay" ? intent?.id : null,
  }, now);
  return "taken";
}

/** https://docs.stripe.com/payments/paymentintents/lifecycle. Null for a status that settles nothing yet. */
function stateOf({ status }: Intent, { kind }: Item): "saved" | "paid" | "pending" | "failed" | null {
  if (status === "succeeded") return kind === "save" ? "saved" : "paid";
  if (status === "processing") return "pending";
  if (status === "requires_payment_method" || status === "canceled") return "failed";
  // Nobody is there to answer a charge that asks for its owner. After a page, they may still have to prove their bank account.
  return status === "requires_action" && kind === "charge" ? "failed" : null;
}

async function takeIntent(billing: Billing, item: Item, intent: Intent, now: number): Promise<Outcome | null> {
  if (!sameMoney(item, intent.amount, intent.currency)) return unmatched(billing, intent.id, now);
  // A page's own record says more: a card declined there can be followed by a good one.
  if (item.kind !== "charge") return (await settle(billing, item, now)) ? "taken" : null;
  const state = stateOf(intent, item);
  if (intent.metadata?.try !== String(item.tries)) {
    // An earlier try. If that one took money too, a person has to look.
    return state === "paid" || state === "pending" ? unmatched(billing, intent.id, now) : "taken";
  }
  if (state) await move(billing, item, state, { payment: intent.id, problem: state === "failed" ? (whyNot(intent) ?? intent.status) : null }, now);
  return "taken";
}

/** What each state may replace. Nothing follows "paid" but a refund or a dispute, which have their own rows. */
const MAY_FOLLOW: Record<Exclude<State, "asking" | "late">, State[]> = {
  open: ["asking"],
  pending: ["asking", "open", "unsent", "unknown"],
  saved: ["asking", "open", "pending", "failed", "expired"],
  paid: ["asking", "open", "pending", "unsent", "unknown", "failed", "expired"],
  failed: ["asking", "open", "pending", "unsent", "unknown"],
  unsent: ["asking", "unknown"],
  unknown: ["asking"],
  expired: ["asking", "open"],
};

/**
 * Moves a row, writes the news of it and, for a payment whose place was given back, the refund, in one step. A place is
 * held while the row is asking, open or pending and taken once it is paid, so it moves with the row.
 */
export async function move(
  billing: Billing, item: Item, to: keyof typeof MAY_FOLLOW,
  facts: { session?: string | null; url?: string | null; customer?: string | null; payment?: string | null; method?: string | null; problem?: string | null }, now: number,
): Promise<void> {
  const { db } = billing;
  await db.batch([
    db.prepare(
      `UPDATE billing_item SET
         state = CASE WHEN ?1 = 'paid' AND kind = 'pay' AND state IN ('expired', 'failed') THEN 'late' ELSE ?1 END,
         session_id = COALESCE(session_id, ?2), url = COALESCE(?3, url), payment_id = COALESCE(?4, payment_id),
         method_id = COALESCE(?5, method_id), customer_id = COALESCE(customer_id, ?10), problem = ?6, request = NULL
       WHERE id = ?7 AND state IN (SELECT value FROM json_each(?8)) AND (kind <> 'charge' OR tries = ?9) AND ${mayWrite(billing)}`,
    ).bind(to, facts.session ?? null, facts.url ?? null, facts.payment ?? null, facts.method ?? null, word(facts.problem),
      item.id, JSON.stringify(MAY_FOLLOW[to]), item.tries, facts.customer ?? null),
    db.prepare(
      `INSERT INTO billing_news (key, what, order_id, row_id, stripe_id, amount, currency, problem, time, at)
       SELECT id || ':' || attempt || ':' || tries || ':' || state, state, order_id, id, COALESCE(payment_id, session_id, customer_id), amount, currency, problem,
         CASE WHEN state = 'unknown' THEN tried_at + ${FREE_AFTER} END, ?
       FROM billing_item WHERE id = ? AND state NOT IN ('asking', 'open') AND ${mayWrite(billing)} ON CONFLICT DO NOTHING`,
    ).bind(now, item.id),
    db.prepare(
      `INSERT INTO billing_refund (id, item_id, amount, state) SELECT 'late-' || id, id, amount, 'waiting'
       FROM billing_item WHERE id = ? AND state = 'late' AND ${mayWrite(billing)} ON CONFLICT DO NOTHING`,
    ).bind(item.id),
  ]);
}

async function unmatched(billing: Billing, stripeId: string, now: number): Promise<Outcome> {
  await billing.db.prepare(`INSERT INTO billing_news (key, what, stripe_id, at) SELECT ?, 'unmatched', ?, ? WHERE ${mayWrite(billing)} ON CONFLICT DO NOTHING`)
    .bind(`${stripeId}:unmatched`, stripeId, now).run();
  return "unmatched";
}

/** The paid row a refund or dispute is about. Those made in Stripe's dashboard, or by a bank, carry only the payment's id. */
async function itemPaidBy(billing: Billing, about: StripeRefund | Dispute, now: number): Promise<Item | Outcome | null> {
  if (!about.payment_intent) return "not ours";
  const find = () => billing.db.prepare("SELECT * FROM billing_item WHERE payment_id = ?").bind(about.payment_intent).first<Item>();
  const known = await find();
  if (known) return known;
  // Its payment may be news to us too, or belong to the other product.
  const outcome = await take(billing, "payment_intent", about.payment_intent, now);
  return outcome === "taken" ? ((await find()) ?? unmatched(billing, about.id, now)) : outcome;
}

const refundState = ({ status }: StripeRefund) => (status === "succeeded" ? "done" : status === "failed" || status === "canceled" ? "owed" : "pending");

async function takeRefund(billing: Billing, refund: StripeRefund, now: number): Promise<Outcome | null> {
  const item = await itemPaidBy(billing, refund, now);
  if (!item || typeof item === "string") return item;
  const state = refundState(refund);
  const id = refund.metadata?.refund ?? refund.id;
  const { db } = billing;
  await db.batch([
    db.prepare(
      `INSERT INTO billing_refund (id, item_id, amount, state, refund_id, problem, tried_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${mayWrite(billing)}
       ON CONFLICT (id) DO UPDATE SET state = ?4, refund_id = ?5, problem = ?6
       WHERE item_id = ?2 AND amount = ?3 AND COALESCE(refund_id, ?5) = ?5 AND (state IN ('waiting', 'asking', 'pending', 'unknown') OR ?4 = 'owed')`,
    ).bind(id, item.id, refund.amount, state, refund.id, word(refund.failure_reason), refund.created * 1000),
    refundNews(billing, id, now),
  ]);
  const ours = await db.prepare("SELECT 1 FROM billing_refund WHERE id = ? AND refund_id = ?").bind(id, refund.id).first();
  return ours ? "taken" : unmatched(billing, refund.id, now);
}

const refundNews = (billing: Billing, id: string, now: number) => billing.db.prepare(
  `INSERT INTO billing_news (key, what, order_id, row_id, refund, stripe_id, amount, currency, problem, time, at)
   SELECT r.id || ':' || r.state,
     CASE WHEN r.state = 'owed' THEN 'refund-failed' WHEN r.state = 'unknown' THEN 'refund-unknown' WHEN r.id = r.refund_id THEN 'refunded-by-hand' ELSE 'refunded' END,
     i.order_id, i.id, r.id, COALESCE(r.refund_id, i.payment_id), r.amount, i.currency, r.problem,
     CASE WHEN r.state = 'unknown' THEN r.tried_at + ${FREE_AFTER} END, ?
   FROM billing_refund r JOIN billing_item i ON i.id = r.item_id WHERE r.id = ? AND r.state IN ('done', 'unknown', 'owed') AND ${mayWrite(billing)} ON CONFLICT DO NOTHING`,
).bind(now, id);

async function takeDispute(billing: Billing, dispute: Dispute, now: number): Promise<Outcome | null> {
  const item = await itemPaidBy(billing, dispute, now);
  if (!item || typeof item === "string") return item;
  // The "warning" statuses are a bank's question; no money has moved: https://docs.stripe.com/api/disputes/object#dispute_object-status
  const opened = dispute.status.startsWith("warning") ? "inquiry" : "disputed";
  const closed = { won: "dispute-won", lost: "dispute-lost" }[dispute.status];
  const { db } = billing;
  await db.batch([
    db.prepare(`INSERT INTO billing_dispute (id, item_id, amount, status) SELECT ?1, ?2, ?3, ?4 WHERE ${mayWrite(billing)} ON CONFLICT (id) DO UPDATE SET status = ?4 WHERE status NOT IN ('won', 'lost')`)
      .bind(dispute.id, item.id, dispute.amount, dispute.status),
    ...[opened, closed].filter((what) => what !== undefined).map((what) =>
      db.prepare(`INSERT INTO billing_news (key, what, order_id, row_id, stripe_id, amount, currency, problem, at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${mayWrite(billing)} ON CONFLICT DO NOTHING`)
        .bind(`${dispute.id}:${what}`, what, item.order_id, item.id, dispute.id, dispute.amount, item.currency, word(dispute.status), now)),
  ]);
  return "taken";
}

/** Reads what came of a page or a charge. False: Stripe lists nothing, which proves nothing. Null: Stripe didn't answer. */
export async function find(billing: Billing, item: Item, now: number): Promise<boolean | null> {
  const charge = item.kind === "charge";
  let id = charge ? item.payment_id : item.session_id;
  if (!id) {
    // We never heard back. Stripe's search isn't used, because it can work from an older copy: https://docs.stripe.com/search
    const created = { gte: Math.floor((item.tried_at - SLACK) / 1000) };
    const listed = charge
      ? await listStripe(billing, "/v1/payment_intents", { customer: item.customer_id!, created })
      : await listStripe(billing, "/v1/checkout/sessions", { created });
    if (!listed) return null;
    id = listed.find(({ metadata }) =>
      metadata?.product === billing.product && metadata.row === item.id && (!charge || metadata.try === String(item.tries)))?.id ?? null;
    if (!id) return false;
  }
  return (await take(billing, charge ? "payment_intent" : "checkout.session", id, now)) === null ? null : true;
}

/** Finds out what came of a page or a charge. While nobody can tell, it asks Stripe the same again. False if Stripe isn't answering. */
export async function settle(billing: Billing, item: Item, now: number): Promise<boolean> {
  const found = await find(billing, item, now);
  if (found === false && item.state === "asking") {
    // Another run may have had an answer since this one read the row. Then this try is over.
    const still = await findItem(billing, item.id);
    if (still?.state === "asking" && still.tries === item.tries) await send(billing, still, now);
  }
  return found !== null;
}

/**
 * Stores a row's request and sends it. If one is stored already, that one is sent, so a key never carries two different requests.
 * One that names another customer than the row, or none where the row has one, is neither stored nor sent, nor is a charge that was
 * called off. So a called-off row without a request was never sent.
 */
export async function ask(billing: Billing, item: Item, params: Params, now: number): Promise<void> {
  const stored = await billing.db.prepare(`UPDATE billing_item SET request = COALESCE(request, ?) WHERE id = ? AND state = 'asking' AND tries = ? AND customer_id IS ? AND ${notOff("billing_item.id")} AND ${mayWrite(billing)} RETURNING *`)
    .bind(encode(params), item.id, item.tries, params.customer ?? null).first<Item>();
  if (stored) await send(billing, stored, now);
}

async function send(billing: Billing, item: Item, now: number): Promise<void> {
  const charge = item.kind === "charge";
  if (!item.request) {
    if (now - item.tried_at >= SLACK) await move(billing, item, charge ? "unsent" : "expired", { problem: "not_sent" }, now);
    return;
  }
  if (charge && now - item.tried_at >= SAME_KEY_FOR) return move(billing, item, "unknown", { problem: "no_answer" }, now);
  // Its request told Stripe to close the page by now, and nobody was ever given its address. So it isn't open, and wasn't used:
  // https://docs.stripe.com/payments/checkout/managing-limited-inventory
  if (!charge && now >= item.closes_at! + SLACK) return move(billing, item, "expired", { problem: "no_answer" }, now);

  const answer = await callStripe(billing, charge ? "/v1/payment_intents" : "/v1/checkout/sessions", item.request,
    { key: charge ? `charge:${item.id}:${item.tries}` : `page:${item.id}`, firstUse: item.tried_at, ...(charge && { row: item.id }) });
  if (!answer) return;
  // A decline is a 402 that carries the payment.
  const made = answer.status === 200 ? answer.body : answer.body.error?.payment_intent;
  if (made) await takeObject(billing, made, now);
  else await move(billing, item, charge && answer.status !== 402 ? "unsent" : "failed", { problem: answer.body.error?.code ?? "refused" }, now);
}

/** As `find`, for a refund we asked for. */
export async function findRefund(billing: Billing, refund: Refund, now: number): Promise<boolean | null> {
  const item = (await findItem(billing, refund.item_id))!;
  const listed = await listStripe<StripeRefund>(billing, "/v1/refunds", { payment_intent: item.payment_id! });
  const mine = listed?.find(({ id, metadata }) => (metadata?.refund ?? id) === refund.id);
  if (!mine) return listed && false;
  return (await takeRefund(billing, mine, now)) === null ? null : true;
}

/** As `settle`, for a refund we asked for. */
export async function settleRefund(billing: Billing, refund: Refund, now: number): Promise<boolean> {
  const found = await findRefund(billing, refund, now);
  const still = found === false && (await billing.db.prepare("SELECT * FROM billing_refund WHERE id = ? AND state = 'asking'").bind(refund.id).first<Refund>());
  if (still) await sendRefund(billing, still, now);
  return found !== null;
}

/** Every refund that can still fail, and every dispute, whoever made them. Those that stand here as they do at Stripe are left out. */
export function givenBack(billing: Billing, now: number): List[] {
  const list = (path: string, params: Params): List => async () => {
    const listed = await listStripe<StripeRefund | Dispute>(billing, path, params);
    if (!listed) return null;
    // The other product's are on the list too.
    const known = await billing.db.prepare(
      `SELECT payment_id AS id, NULL AS stands FROM billing_item WHERE payment_id IN (SELECT value FROM json_each(?1))
       UNION ALL SELECT refund_id, json_array(amount, state, problem) FROM billing_refund WHERE refund_id IN (SELECT value FROM json_each(?2))
       UNION ALL SELECT id, json_array(amount, status) FROM billing_dispute WHERE id IN (SELECT value FROM json_each(?2))`,
    ).bind(...[listed.map((each) => each.payment_intent), listed.map(({ id }) => id)].map((ids) => JSON.stringify(ids))).all<{ id: string; stands: string | null }>();
    const stands = new Map<string | null, string | null>(known.results.map((row) => [row.id, row.stands]));
    return listed
      .filter((each) => (stands.has(each.payment_intent) || each.metadata?.product === billing.product) && stands.get(each.id) !== JSON.stringify(standing(each)))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((each) => ({ key: each.id, take: async () => (await takeObject(billing, each, now)) !== null }));
  };
  return [list("/v1/refunds", { created: { gte: Math.floor((now - REFUND_CAN_FAIL) / 1000) } }), list("/v1/disputes", {})];
}

const standing = (each: StripeRefund | Dispute) =>
  each.object === "refund" ? [each.amount, refundState(each as StripeRefund), word((each as StripeRefund).failure_reason)] : [each.amount, each.status];

/**
 * Makes news of everything that should have ended long ago, from our own rows alone, so Stripe's silence hides nothing. A bank payment,
 * or proving a bank account, takes days; a refund can wait 45 days for our balance.
 */
export async function findStuck(billing: Billing, now: number): Promise<void> {
  await billing.db.prepare(
    `INSERT INTO billing_news (key, what, order_id, row_id, refund, stripe_id, amount, currency, problem, time, at)
     SELECT id || ':' || tries || ':stuck:' || strftime('%Y-%m', ?1 / 1000, 'unixepoch'), 'stuck', order_id, id, NULL, COALESCE(payment_id, session_id, customer_id), amount, currency, kind || '_' || state, tried_at, ?1
     FROM billing_item WHERE ${mayWrite(billing)} AND ((state IN ('asking', 'open') AND COALESCE(closes_at, tried_at + ${SAME_KEY_FOR}) <= ?1 - ${DAY})
       OR (state = 'pending' AND COALESCE(closes_at, tried_at) < ?1 - ${15 * DAY}))
     UNION ALL
     SELECT r.id || ':refund-stuck:' || strftime('%Y-%m', ?1 / 1000, 'unixepoch'), 'stuck', i.order_id, i.id, r.id, COALESCE(r.refund_id, i.payment_id), r.amount, i.currency, 'refund_' || r.state, r.tried_at, ?1
     FROM billing_refund r JOIN billing_item i ON i.id = r.item_id WHERE ${mayWrite(billing)} AND r.state IN ('asking', 'pending') AND r.tried_at < ?1 - ${50 * DAY}
     ON CONFLICT DO NOTHING`,
  ).bind(now).run();
}

/** Sends the refunds that are waiting, then tells the product what is new, as far as there is room. Every way in ends here. */
export async function finish(billing: Billing, now: number): Promise<void> {
  const { db } = billing;
  const waiting = await db.prepare("SELECT id FROM billing_refund WHERE state = 'waiting'").all<{ id: string }>();
  for (const { id } of waiting.results) {
    if (!hasRoom(billing)) return;
    // Whoever makes this change sends it, so two runs can't both.
    const mine = await db.prepare(`UPDATE billing_refund SET state = 'asking', tried_at = ? WHERE id = ? AND state = 'waiting' AND ${mayWrite(billing)} RETURNING *`).bind(now, id).first<Refund>();
    if (mine && !(await sendRefund(billing, mine, now))) break;
  }

  const { results } = await db.prepare(
    "SELECT rowid, key, what, order_id, row_id, refund, stripe_id, amount, currency, problem, time FROM billing_news WHERE told_at IS NULL ORDER BY rowid",
  ).all<News & { rowid: number }>();
  if (results.length) await inTurn(billing, "news", [async () => results.map(({ rowid, ...news }) => ({ key: rowid, take: () => tell(billing, news, now) }))]);
}

/** False if the product couldn't take it. */
async function tell(billing: Billing, news: News, now: number): Promise<boolean> {
  const { db } = billing;
  // Stripe often sends two events about one payment at the same moment.
  const mine = await db.prepare(`UPDATE billing_news SET telling_at = ?1 WHERE key = ?2 AND told_at IS NULL AND COALESCE(telling_at, 0) <= ?1 - ?3 AND ${mayWrite(billing)} RETURNING key`)
    .bind(now, news.key, TELLING_TAKES).first();
  if (!mine) return true;
  try {
    await billing.happened(news);
  } catch (error) {
    await db.prepare("UPDATE billing_news SET telling_at = NULL WHERE key = ?").bind(news.key).run();
    // Its message could hold someone's details, so only its kind is kept.
    console.error("billing news isn't delivered yet:", news.what, error instanceof Error ? error.name : "unknown");
    return false;
  }
  await db.prepare("UPDATE billing_news SET told_at = ? WHERE key = ?").bind(now, news.key).run();
  return true;
}

/** Its request is made from what never changes, so it is the same each time. */
async function sendRefund(billing: Billing, refund: Refund, now: number): Promise<boolean> {
  if (now - refund.tried_at >= SAME_KEY_FOR) {
    await endRefund(billing, refund, "unknown", "no_answer", now);
    return true;
  }
  const item = (await findItem(billing, refund.item_id))!;
  const answer = await callStripe(billing, "/v1/refunds", {
    payment_intent: item.payment_id!, amount: refund.amount, metadata: { product: billing.product, order: item.order_id, row: item.id, refund: refund.id },
  }, { key: `refund:${refund.id}`, firstUse: refund.tried_at });
  if (!answer) return false;
  if (answer.status === 200) return (await takeObject(billing, answer.body, now)) !== null;
  await endRefund(billing, refund, "owed", answer.body.error?.code ?? "refused", now);
  return true;
}

/** Ends a refund Stripe shows us nothing of, unless it has moved on since we read it. */
export async function endRefund(billing: Billing, { id, state }: Refund, to: "unknown" | "owed", problem: string, now: number): Promise<void> {
  await billing.db.batch([
    billing.db.prepare(`UPDATE billing_refund SET state = ?, problem = ? WHERE id = ? AND state = ? AND ${mayWrite(billing)}`).bind(to, word(problem), id, state),
    refundNews(billing, id, now),
  ]);
}
