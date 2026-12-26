// What a product calls. Both products copy this folder; it knows nothing about either.
//
// A page:   savePage stores a card or bank account and charges nothing. payPage takes one payment and holds a place, and can store what paid.
// A charge: charge takes one payment from the saved method. refund gives a payment back, whole or in part.
//           callOff ends a charge for good, even one that hasn't been made yet.
// Later:    look, for one order or row; receiptPage, for one payment's page at Stripe; takeEvent, for Stripe's calls; everyMinute and everyHour, for a timer.
// Rarely:   notInStripe, once a person has looked; afterRestore, before anything runs on a restored database.
// Every result also reaches Billing.happened, so a product can act there and nowhere else.
//
// "asking" from any of them means nobody can tell yet, or nothing may be sent just now. Call again later with the same ids.
import {
  ask, endRefund, find, findItem, findRefund, findStuck, finish, FREE_AFTER, givenBack, HOLD, isKind, move, notOff, settle, settleRefund, take, UNSETTLED, type Item, type Refund, type State,
} from "./records.ts";
import { callStripe, clock, isCalledOff, isFromStripe, isStopped, mayWrite, MINUTE, SAME_KEY_FOR, type Billing, type Params, type StripeObject } from "./stripe.ts";
import { hasRoom, inOrder, inTurn, type List } from "./turns.ts";

export { afterRestore } from "./restore.ts";
export type { Billing, News } from "./stripe.ts";

/**
 * What `Billing.room` has to keep: the database calls of the longest single thing a run does, and of what still ends the run after
 * it. Each statement of a batch counts. The calls that `happened` makes come on top.
 */
export const ROOM_FOR_ONE = 16;
/**
 * The same for calls to Stripe. The longest single thing takes 4, and one more for each further 100 entries of a list it has to read.
 * Any call that `happened` makes to another service comes on top.
 */
export const STRIPE_FOR_ONE = 10;

/** Stripe closes the page itself then, if we never manage to. It takes no less than 30 minutes from when it gets the call. */
const STRIPE_CLOSES_AFTER = HOLD + 35 * MINUTE;

export type Method = "card" | "us_bank_account";
interface Page {
  /** The product's own id for what is bought. One order is paid once. */
  order: string;
  currency: string;
  methods: Method[];
}
export interface Opened {
  /** "full": every place is held or taken. Only "open" has a url. */
  state: State | "full";
  row?: string;
  url?: string;
}

/** They go to Stripe and into the log, so nothing that could be a name or an email passes. */
function checkIds(...ids: string[]): void {
  for (const id of ids) if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error("billing takes plain ids only");
}
function checkCents(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("an amount is a whole number of cents");
}

/** Stripe takes an empty line for none, and would save all the same. */
function checkPermission(line: string): void {
  if (!line.trim()) throw new Error("nothing is saved without a permission the person can read");
}

const LIVE_PAGE = "kind <> 'charge' AND (state IN ('asking', 'open', 'pending') OR (kind = 'pay' AND state = 'paid'))";
const HOLDS_A_PLACE = "kind = 'pay' AND (state IN ('asking', 'open', 'pending') OR (state = 'paid' AND given_back = 0))";

/** Opens Stripe's page that saves a card or bank account. `permission` is the line the person agrees to beside the button. */
export function savePage(billing: Billing, page: Page & { permission: string }, now: number): Promise<Opened> {
  checkPermission(page.permission);
  return openPage(billing, page, { kind: "save", amount: 0, places: null, saves: true }, now, async (item) => {
    const customer = item.customer_id ?? (await makeCustomer(billing, item));
    return customer ? {
      mode: "setup", customer, currency: item.currency,
      custom_text: { submit: { message: page.permission } }, setup_intent_data: { metadata: marks(billing, item) },
    } : null;
  });
}

/**
 * Opens Stripe's page that takes one payment, and holds one of `places` for 30 minutes. `name` is what the page says is bought.
 * With `permission`, as in savePage, it also saves the card or bank account that pays, and once it is paid `charge` finds it.
 */
export function payPage(billing: Billing, page: Page & { amount: number; name: string; places: number; permission?: string }, now: number): Promise<Opened> {
  checkCents(page.amount);
  const { permission } = page;
  const saves = permission !== undefined;
  if (saves) checkPermission(permission);
  return openPage(billing, page, { kind: "pay", amount: page.amount, places: page.places, saves }, now, async (item) => {
    const customer = saves ? (item.customer_id ?? (await makeCustomer(billing, item))) : null;
    if (saves && !customer) return null;
    return {
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: item.currency, unit_amount: item.amount, product_data: { name: page.name } } }],
      // The price in the person's own currency would no longer match our row.
      adaptive_pricing: { enabled: false },
      payment_intent_data: { metadata: marks(billing, item), ...(saves && { setup_future_usage: "off_session" }) },
      // https://docs.stripe.com/payments/save-during-payment
      ...(customer && { customer, custom_text: { submit: { message: permission! } } }),
    };
  });
}

const marks = (billing: Billing, item: Item) => ({ product: billing.product, order: item.order_id, row: item.id });

/** A saved method has to belong to a customer. Ours carries the order and no name: https://docs.stripe.com/payments/checkout/save-and-reuse */
async function makeCustomer(billing: Billing, item: Item): Promise<string | null> {
  const answer = await callStripe(billing, "/v1/customers", { metadata: { product: billing.product, order: item.order_id } }, { key: `customer:${item.id}`, firstUse: item.tried_at });
  if (answer?.status !== 200) return null;
  // Only while no page was asked for without it. `ask` keeps the other side of this: a request goes out only with the customer its row has.
  await billing.db.prepare(`UPDATE billing_item SET customer_id = ? WHERE id = ? AND request IS NULL AND state = 'asking' AND ${mayWrite(billing)}`).bind(answer.body.id, item.id).run();
  return answer.body.id;
}

async function openPage(
  billing: Billing, { order, currency, methods }: Page, { kind, amount, places, saves }: { kind: "save" | "pay"; amount: number; places: number | null; saves: boolean }, now: number,
  describe: (item: Item) => Promise<Params | null>,
): Promise<Opened> {
  checkIds(order);
  if (await isStopped(billing)) return { state: "asking" };
  const { db } = billing;
  const live = () => db.prepare(`SELECT * FROM billing_item WHERE order_id = ? AND ${LIVE_PAGE}`).bind(order).first<Item>();

  const checkSame = (page: Item | null) => {
    if (!page) return;
    // A page that saves has a customer, and no other has. Until it has one or Stripe is asked, it may still become either.
    const isAsked = page.state !== "asking" || page.request !== null;
    const differs = page.customer_id !== null ? !saves : isAsked && saves;
    if (page.kind !== kind || page.amount !== amount || page.currency !== currency || differs) throw new Error("this order has a different page");
  };

  // The page this order already has may have closed, been paid, or outlived its hold.
  const before = await live();
  checkSame(before);
  if (before && before.hold_until !== null && before.hold_until <= now) await expire(billing, before, now);
  else if (before) await settle(billing, before, now);

  // The count and the hold are one statement, so two people can't both take the last place.
  await db.prepare(
    `INSERT INTO billing_item (id, order_id, kind, amount, currency, state, tried_at, hold_until, closes_at, customer_id)
     SELECT ?1, ?2, ?3, ?4, ?5, 'asking', ?6, ?7, ?9, (SELECT customer_id FROM billing_item WHERE ?10 AND order_id = ?2 AND kind = 'save' AND customer_id IS NOT NULL LIMIT 1)
     WHERE ${mayWrite(billing)} AND (?8 IS NULL OR (SELECT COUNT(*) FROM billing_item WHERE ${HOLDS_A_PLACE}) < ?8) ON CONFLICT DO NOTHING`,
  ).bind(crypto.randomUUID(), order, kind, amount, currency, now, kind === "pay" ? now + HOLD : null, places, now + (kind === "pay" ? STRIPE_CLOSES_AFTER : SAME_KEY_FOR), Number(saves)).run();

  // Another call may have stored its page since we looked.
  let item = await live();
  checkSame(item);
  if (!item) return { state: (await isStopped(billing)) ? "asking" : "full" };
  if (item.state === "asking" && !item.request) {
    const params = await describe(item);
    const { done, cancelled } = billing.back;
    if (params) await ask(billing, item, {
      ...params, payment_method_types: methods, metadata: marks(billing, item), expires_at: Math.floor(item.closes_at! / 1000),
      success_url: withOrder(done, order), cancel_url: withOrder(cancelled, order),
    }, now);
    item = (await findItem(billing, item.id))!;
    checkSame(item); // Another call may have decided meanwhile what kind of page it is.
  }
  await finish(billing, now);
  return { state: item.state, row: item.id, ...(item.state === "open" && item.url && { url: item.url }) };
}

function withOrder(address: string, order: string): string {
  const url = new URL(address);
  url.searchParams.set("order", order);
  return url.href;
}

/** Closes an order's page now. Its place is given back once Stripe confirms; if it was paid meanwhile, it counts as paid. */
export async function expirePage(billing: Billing, order: string, now: number): Promise<void> {
  if (await isStopped(billing)) return;
  const item = await billing.db.prepare("SELECT * FROM billing_item WHERE order_id = ? AND kind <> 'charge' AND state IN ('asking', 'open')").bind(order).first<Item>();
  if (item) await expire(billing, item, now);
  await finish(billing, now);
}

/** The page counts as closed only once Stripe, asked afterwards, says so. False if Stripe isn't answering. */
async function expire(billing: Billing, item: Item, now: number): Promise<boolean> {
  if (!item.session_id) {
    // We never heard whether it opened. That comes first, because only a page we can name can be closed.
    if (!(await settle(billing, item, now))) return false;
    item = (await findItem(billing, item.id))!;
    if (item.state !== "open") return true;
  }
  // Closing a page twice does nothing more, so each call has a key of its own.
  await callStripe(billing, `/v1/checkout/sessions/${item.session_id}/expire`, {}, { key: `expire:${crypto.randomUUID()}`, firstUse: clock(billing) });
  return settle(billing, item, now);
}

/** Places held (page open or payment on its way) and taken (paid). */
export async function placesUsed({ db }: Billing): Promise<{ held: number; taken: number }> {
  const row = await db.prepare(`SELECT COALESCE(SUM(state <> 'paid'), 0) AS held, COALESCE(SUM(state = 'paid'), 0) AS taken FROM billing_item WHERE ${HOLDS_A_PLACE}`)
    .first<{ held: number; taken: number }>();
  return row!;
}

/** Puts a paid place back on sale, once the product's own rules end it. False: it wasn't paid, or nothing may change just now. */
export async function giveBackPlace(billing: Billing, row: string): Promise<boolean> {
  const { meta } = await billing.db.prepare(`UPDATE billing_item SET given_back = 1 WHERE id = ? AND kind = 'pay' AND state = 'paid' AND ${mayWrite(billing)}`).bind(row).run();
  return meta.changes > 0;
}

const RESTORING = { state: "asking", problem: "restoring" } as const;
const CALLED_OFF = { state: "unsent", problem: "called_off" } as const;

export interface Charge {
  /** The product's own row. It is paid once, and keeps its amount: a changed charge is a new row. */
  row: string;
  /** The order whose saved method pays: from its savePage, or its payPage with `permission`. */
  order: string;
  /** 1 the first time, then one more for each new try after a decline. The same number never charges twice. */
  attempt: number;
  amount: number;
  currency: string;
  /** Stripe can show it on a receipt. */
  description: string;
}

/**
 * Charges the order's newest saved method for one row, with nobody present. "unknown": see News. Null: the order has no
 * saved method. "unsent" with "called_off": see callOff.
 * https://docs.stripe.com/payments/save-and-reuse
 */
export async function charge(billing: Billing, { row, order, attempt, amount, currency, description }: Charge, now: number): Promise<{ state: State; problem: string | null } | null> {
  checkIds(row, order);
  checkCents(amount);
  if (await isStopped(billing)) return RESTORING;
  const { db } = billing;
  const newest = "SELECT customer_id, method_id FROM billing_item WHERE order_id = ?2 AND method_id IS NOT NULL AND ((kind = 'save' AND state = 'saved') OR (kind = 'pay' AND state = 'paid')) ORDER BY rowid DESC LIMIT 1";
  let mine = await db.prepare(
    `INSERT INTO billing_item (id, order_id, kind, amount, currency, state, attempt, tried_at, customer_id, method_id)
     SELECT ?1, ?2, 'charge', ?5, ?6, 'asking', ?3, ?4, customer_id, method_id FROM (${newest}) WHERE ${notOff("?1")} AND ${mayWrite(billing)} ON CONFLICT DO NOTHING RETURNING *`,
  ).bind(row, order, attempt, now, amount, currency).first<Item & { method_id: string }>();
  if (!mine) {
    const before = await findItem(billing, row);
    if (!before) return (await isStopped(billing)) ? RESTORING : (await isCalledOff(billing, row)) ? CALLED_OFF : null;
    if (before.kind !== "charge" || before.order_id !== order || before.amount !== amount || before.currency !== currency) throw new Error("this row was a different charge");
    // Only a row whose last try is known to have taken nothing gets a new try, and with it a new key.
    if (before.state === "asking" || before.state === "unknown") await settle(billing, before, now);
    mine = await db.prepare(
      `UPDATE billing_item SET state = 'asking', attempt = ?3, tries = tries + 1, tried_at = ?4, request = NULL, payment_id = NULL, problem = NULL,
         (customer_id, method_id) = (${newest})
       WHERE id = ?1 AND ((state = 'unsent' AND attempt <= ?3) OR (state = 'failed' AND attempt < ?3)) AND ${notOff("?1")} AND ${mayWrite(billing)} RETURNING *`,
    ).bind(row, order, attempt, now).first<Item & { method_id: string }>();
    // How the last try ended must not pass for how this one did.
    if (!mine && (await isStopped(billing))) return RESTORING;
  }
  if (mine) await ask(billing, mine, {
    amount, currency, customer: mine.customer_id!, payment_method: mine.method_id, off_session: true, confirm: true, description,
    automatic_payment_methods: { enabled: true, allow_redirects: "never" },
    // With these two, `afterRestore` can put the row back.
    metadata: { ...marks(billing, mine), try: String(mine.tries), attempt: String(attempt) },
  }, now);
  await finish(billing, now);
  const { state, problem } = (await findItem(billing, row))!;
  if (!mine && (state === "unsent" || state === "failed") && (await isCalledOff(billing, row))) return CALLED_OFF;
  return { state, problem };
}

/**
 * Ends a charge for good: from now on nothing more is sent for this row, whatever attempt it is. It may be called before the row
 * exists, again, and during a restore's stop; a restore that goes back further than the call loses it, so call it again then.
 * Returns what is known of the row. Null: nothing was ever sent, and nothing will be. "failed", "unsent": nothing was taken, and nothing
 * will be. "asking", "unknown", "pending": an earlier call may have reached Stripe, or one that is on its way just now, for up to 70
 * seconds. The row stays unsettled and is only read, so "paid" can still follow, and then it is the product's to refund. During a stop it
 * is always "asking", because the row may be lost or behind: ask again once the restore has ended.
 */
export async function callOff(billing: Billing, row: string, now: number): Promise<State | null> {
  checkIds(row);
  await billing.db.prepare("INSERT INTO billing_off (id, at) VALUES (?, ?) ON CONFLICT DO NOTHING").bind(row, now).run();
  // One statement, so the row can't be from before a restore's end and the stop from after it.
  const known = await billing.db.prepare("SELECT (SELECT state FROM billing_item WHERE id = ?) AS state, EXISTS (SELECT 1 FROM billing_stop) AS stopped").bind(row).first<{ state: State | null; stopped: number }>();
  return known!.stopped ? "asking" : known!.state;
}

/**
 * Refunds a paid or late row: `amount` cents, or all that is left. The same `refund` id never pays back twice. "owed": it didn't
 * reach them, so it takes a new refund with a new id. Null: nothing was paid, or less than that is left.
 */
export async function refund(billing: Billing, { refund: id, row, amount }: { refund: string; row: string; amount?: number }, now: number): Promise<Refund["state"] | null> {
  checkIds(id, row);
  if (amount !== undefined) checkCents(amount);
  if (await isStopped(billing)) return "asking";
  const { db } = billing;
  await db.prepare(
    `INSERT INTO billing_refund (id, item_id, amount, state)
     SELECT ?1, id, COALESCE(?3, unpaid_back), 'waiting' FROM (
       SELECT i.id, i.amount - COALESCE((SELECT SUM(r.amount) FROM billing_refund r WHERE r.item_id = i.id AND r.state <> 'owed'), 0) AS unpaid_back
       FROM billing_item i WHERE i.id = ?2 AND i.state IN ('paid', 'late'))
     WHERE unpaid_back > 0 AND COALESCE(?3, 0) <= unpaid_back AND ${mayWrite(billing)} ON CONFLICT (id) DO NOTHING`,
  ).bind(id, row, amount ?? null).run();
  const made = await findMade(billing, id);
  if (!made) return (await isStopped(billing)) ? "asking" : null;
  if (made.item_id !== row || (amount !== undefined && made.amount !== amount)) throw new Error("this refund id was used for another refund");
  if (made.state === "asking" || made.state === "unknown") await settleRefund(billing, made, now);
  await finish(billing, now);
  return (await findMade(billing, id))!.state;
}

/**
 * A person has looked in Stripe for an "unknown" charge or refund, and it isn't there. It takes their word, our own look and the wait
 * to free it: then the charge may be called again with the same attempt, and the refund is owed.
 * "not yet": ask again at `from`, or once a restore has ended. "kept": Stripe has it after all, or isn't answering, or it wasn't unknown.
 */
export async function notInStripe(billing: Billing, which: { row: string } | { refund: string }, now: number): Promise<{ result: "freed" | "kept" | "not yet"; from?: number }> {
  if (await isStopped(billing)) return { result: "not yet" };
  const item = "row" in which ? await findItem(billing, which.row) : null;
  const made = "refund" in which ? await findMade(billing, which.refund) : null;
  const unknown = item ?? made;
  if (unknown?.state !== "unknown") return { result: "kept" };
  if (now < unknown.tried_at + FREE_AFTER) return { result: "not yet", from: unknown.tried_at + FREE_AFTER };
  const freed = (item ? await find(billing, item, now) : await findRefund(billing, made!, now)) === false;
  if (freed && item) await move(billing, item, "unsent", { problem: "not_in_stripe" }, now);
  if (freed && made) await endRefund(billing, made, "owed", "not_in_stripe", now);
  await finish(billing, now);
  return { result: (await isStopped(billing)) ? "not yet" : freed ? "freed" : "kept" };
}

const findMade = ({ db }: Billing, refund: string) => db.prepare("SELECT * FROM billing_refund WHERE id = ?").bind(refund).first<Refund>();

/** Stripe's own page for one payment that was made. Its address is asked for each time, as an old one closes. Null: there is none, or Stripe isn't answering. */
export async function receiptPage(billing: Billing, row: string): Promise<string | null> {
  const item = await findItem(billing, row);
  if (!item?.payment_id) return null;
  const answer = await callStripe<StripeObject & { latest_charge?: { receipt_url?: string | null } | null }>(billing, `/v1/payment_intents/${item.payment_id}`, { expand: ["latest_charge"] });
  return (answer?.status === 200 && answer.body.latest_charge?.receipt_url) || null;
}

export interface Found extends Pick<Item, "id" | "kind" | "state" | "amount" | "currency" | "attempt" | "problem"> {
  /** Cents given back, or on their way back. */
  refunded: number;
}

/** Reads from Stripe what became of an order, or of one row, and returns every row of it. The return page calls this. */
export async function look(billing: Billing, orderOrRow: string, now: number): Promise<Found[]> {
  const { db } = billing;
  if (!(await isStopped(billing))) {
    await inOrder(billing, unsettled(billing, orderOrRow, now));
    await finish(billing, now);
  }
  const { results } = await db.prepare(
    `SELECT id, kind, state, amount, currency, attempt, problem,
       COALESCE((SELECT SUM(amount) FROM billing_refund r WHERE r.item_id = i.id AND r.state <> 'owed'), 0) AS refunded
     FROM billing_item i WHERE order_id = ?1 OR id = ?1 ORDER BY rowid`,
  ).bind(orderOrRow).all<Found>();
  return results;
}

/**
 * POST /stripe/webhook. An event only says which object to read: what it claims about it is never used. Answering 503
 * makes Stripe send it again, for up to three days.
 */
export async function takeEvent(billing: Billing, request: Request, now: number): Promise<Response> {
  if (request.method !== "POST") return new Response("Not found", { status: 404 });
  const body = await request.text();
  if (!(await isFromStripe(billing, request.headers.get("stripe-signature") ?? "", body, now))) return new Response("Not accepted", { status: 400 });
  const about = (JSON.parse(body) as { data?: { object?: Partial<StripeObject> } }).data?.object;
  if (!isKind(about?.object) || typeof about.id !== "string") return Response.json({ result: "ignored" });
  const { product } = about.metadata ?? {};
  if (product !== undefined && product !== billing.product) return Response.json({ result: "not ours" });
  // Its row may not be back yet.
  if (await isStopped(billing)) return new Response("Try again", { status: 503 });
  const result = await take(billing, about.object, about.id, now);
  await finish(billing, now);
  return result && !(await isStopped(billing)) ? Response.json({ result }) : new Response("Try again", { status: 503 });
}

/** For a product that sells places: asks Stripe to close each page whose 30 minutes are up. */
export async function everyMinute(billing: Billing, now: number): Promise<void> {
  if (await isStopped(billing)) return;
  await inTurn(billing, "pages", [async () => {
    const { results } = await billing.db.prepare("SELECT rowid, * FROM billing_item WHERE kind = 'pay' AND state IN ('asking', 'open') AND hold_until <= ? ORDER BY rowid").bind(now).all<Numbered<Item>>();
    return results.map((item) => ({ key: item.rowid, take: () => expire(billing, item, now) }));
  }]);
  if (hasRoom(billing)) await finish(billing, now);
}

/**
 * Reads everything unsettled from Stripe, every refund that can still fail, and every dispute, so a lost event is repaired
 * within the hour. A write nobody can tell the outcome of is asked for again, and one that stays so holds up no other. Whatever
 * has been stuck for long is news.
 * One that Stripe says nothing about holds up no other either. After three of them in a row, or with no more room, it stops, and the
 * next hour goes on from there.
 */
export async function everyHour(billing: Billing, now: number): Promise<void> {
  if (await isStopped(billing)) return;
  // What an earlier run left goes first, so a long look can't keep a refund or its news waiting for ever.
  await finish(billing, now);
  await inTurn(billing, "hour", [...unsettled(billing, null, now), ...givenBack(billing, now)]);
  await findStuck(billing, now);
  if (hasRoom(billing)) await everyMinute(billing, now);
}

/** A page we gave up without ever hearing whether it opened. In the day after it had to close, a payment there would still show. */
const NEVER_CONFIRMED = `state = 'expired' AND problem = 'no_answer' AND session_id IS NULL AND closes_at > ?2 - ${24 * 60 * MINUTE}`;

type Numbered<T> = T & { rowid: number };

/** Everything unsettled of one order or row, or of all of them. */
function unsettled(billing: Billing, orderOrRow: string | null, now: number): List[] {
  const { db } = billing;
  return [
    async () => {
      const { results } = await db.prepare(`SELECT rowid, * FROM billing_item WHERE (${UNSETTLED} OR (${NEVER_CONFIRMED})) AND (?1 IS NULL OR order_id = ?1 OR id = ?1) ORDER BY rowid`)
        .bind(orderOrRow, now).all<Numbered<Item>>();
      return results.map((item) => ({ key: item.rowid, take: () => settle(billing, item, now) }));
    },
    async () => {
      const { results } = await db.prepare(
        "SELECT r.rowid, r.* FROM billing_refund r JOIN billing_item i ON i.id = r.item_id WHERE r.state IN ('asking', 'pending', 'unknown') AND (?1 IS NULL OR i.order_id = ?1 OR i.id = ?1) ORDER BY r.rowid",
      ).bind(orderOrRow).all<Numbered<Refund>>();
      return results.map((each) => ({ key: each.rowid, take: () => settleRefund(billing, each, now) }));
    },
  ];
}
