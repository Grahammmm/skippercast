// What a product hands this module, the one place that calls Stripe, and the check on Stripe's own calls.
import type { D1Database } from "@cloudflare/workers-types";

export interface Billing {
  /** The product's own database, with the tables in migrations/. */
  db: D1Database;
  /** Written on everything we make in Stripe. Both products share one Stripe account, and each acts only on its own. */
  product: string;
  /** A test-mode key, unless `live` is set: https://docs.stripe.com/keys */
  key: string;
  /**
   * Real money. The key then has to be a live one, so neither kind is ever taken for the other. Set it only on a database that has
   * no rows from test mode: a live key finds none of what they are about.
   */
  live?: true;
  /** The signing secret of this product's own webhook endpoint. */
  webhookSecret: string;
  /** Where Stripe's page sends the person afterwards. ?order= is added. Arriving at `done` proves nothing: call `look`. */
  back: { done: string; cancelled: string };
  /**
   * Told of everything that happens, once Stripe has confirmed it. If it throws or is cut off, it is told again on a later
   * run, so it may hear one thing twice: use the key as the key of whatever it does.
   */
  happened(news: News): Promise<void>;
  /**
   * Whether this run may do one more thing. A product whose Worker may make only so many calls says so here: yes while ROOM_FOR_ONE
   * database calls and STRIPE_FOR_ONE calls to other services are left. What isn't done then is done by a later run. Without it a run
   * does everything.
   */
  room?(): boolean;
  /** How Stripe is called. A product that has to count those calls hands in a `fetch` that does. */
  fetch?: typeof fetch;
  /** Only tests change these two. */
  api?: string;
  clock?: () => number;
  /** Only `afterRestore` sets it: the number of the run that is reading Stripe. */
  run?: number;
}

export interface News {
  key: string;
  /**
   * saved, paid, pending (a bank payment on its way), failed, expired: a page or a charge.
   * unsent: a charge Stripe never got or turned down. Nothing was taken; `charge` may be called again with the same attempt.
   * unknown, refund-unknown: 20 hours without an answer. It may have worked, so it is never sent again. Only `notInStripe` frees it.
   * late: paid without a place. The full refund is already under way; send the message.
   * refunded, refund-failed: a refund we asked for. A failed one is owed again, even weeks after "refunded"; give it a new id.
   * refunded-by-hand: one made in Stripe's dashboard.
   * stuck: a page, charge or refund that should have ended long ago. It comes once a month until it moves. `problem` says what it is and where it stands: "charge_pending".
   * inquiry, disputed, dispute-won, dispute-lost: a bank asks about a payment, or takes it back.
   * unmatched: Stripe holds something under our product's name that fits no row of ours. Nothing was changed.
   */
  what:
    | "saved" | "paid" | "pending" | "failed" | "expired" | "unsent" | "unknown" | "late"
    | "refunded" | "refund-failed" | "refund-unknown" | "refunded-by-hand" | "stuck"
    | "inquiry" | "disputed" | "dispute-won" | "dispute-lost" | "unmatched";
  order_id: string | null;
  row_id: string | null;
  refund: string | null;
  /** What to open in Stripe's dashboard: the payment, page or refund, or for an unknown one the customer or payment it is under. */
  stripe_id: string | null;
  amount: number | null;
  currency: string | null;
  problem: string | null;
  /** unknown, refund-unknown: from when `notInStripe` can free it. stuck: when Stripe was first asked. */
  time: number | null;
}

export const MINUTE = 60_000;
const TIMEOUT = 10_000;
/** https://docs.stripe.com/api/versioning: read December 22, 2026. Set the webhook endpoint to the same one. */
const VERSION = "2026-11-18.endive";

export interface StripeObject {
  id: string;
  object: string;
  metadata?: Record<string, string>;
}
interface Refusal {
  error?: { type?: string; code?: string; payment_intent?: StripeObject };
}
export type Params = { [name: string]: string | number | boolean | string[] | Params | Params[] | undefined };

/** Stripe takes nested names as a[b][0]=c. */
function flatten(params: Params, inside = ""): [string, string][] {
  return Object.entries(params).flatMap(([name, value]): [string, string][] => {
    const path = inside ? `${inside}[${name}]` : name;
    if (value === undefined) return [];
    return typeof value === "object" ? flatten(value as Params, path) : [[path, String(value)]];
  });
}

export const encode = (params: Params) => new URLSearchParams(flatten(params)).toString();

/** True from a restore until `afterRestore` has read what Stripe holds. */
export const isStopped = async ({ db }: Billing) => (await db.prepare("SELECT 1 FROM billing_stop").first()) !== null;

/** Whether the product has called this charge off. */
export const isCalledOff = async ({ db }: Billing, row: string) => (await db.prepare("SELECT 1 FROM billing_off WHERE id = ?").bind(row).first()) !== null;

/**
 * Every statement that changes a page, charge, refund or dispute carries this. So a run that began before a stop changes nothing
 * after it, and during the stop only the newest run of `afterRestore` does.
 */
export const mayWrite = ({ run }: Billing) => (run ? `EXISTS (SELECT 1 FROM billing_stop WHERE run = ${run})` : "NOT EXISTS (SELECT 1 FROM billing_stop)");

/** The time at this moment. `now` is when a run began, and it may have been held up since. */
export const clock = (billing: Billing) => (billing.clock ?? Date.now)();

/**
 * Stripe keeps a key, and gives the first call's answer to every later one with that key and the same request, for at
 * least 24 hours. After that a repeat is a new charge: https://docs.stripe.com/api/idempotent_requests. So a write whose
 * outcome is unknown is repeated only like that, and for no longer than this.
 */
export const SAME_KEY_FOR = 20 * 60 * MINUTE;

/**
 * Stripe's answer, or null when it says nothing of what came of the call. With `write` it is one, and every write to Stripe is
 * made here: no later than SAME_KEY_FOR after its key's first use, and over within 70 seconds of finding no stop, and the charge's
 * `row` not called off.
 */
export async function callStripe<T = StripeObject>(
  billing: Billing, path: string, params: Params | string, write?: { key: string; firstUse: number; row?: string },
): Promise<{ status: number; body: T & Refusal } | null> {
  const mode = billing.live ? "live" : "test";
  if (!["rk", "sk"].some((kind) => billing.key.startsWith(`${kind}_${mode}_`))) throw new Error(`billing takes only a ${mode}-mode key here`);
  if (write) {
    const asked = clock(billing);
    if ((await isStopped(billing)) || (write.row && (await isCalledOff(billing, write.row)))) return null;
    // Nothing may come between these lines and the call.
    const at = clock(billing);
    if (at - asked > MINUTE || at - write.firstUse >= SAME_KEY_FOR) return null;
  }
  const form = typeof params === "string" ? params : encode(params);
  try {
    const response = await (billing.fetch ?? fetch)(`${billing.api ?? "https://api.stripe.com"}${path}${write || !form ? "" : `?${form}`}`, {
      method: write ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${billing.key}`,
        "stripe-version": VERSION,
        ...(write && { "idempotency-key": `${billing.product}:${write.key}`, "content-type": "application/x-www-form-urlencoded" }),
      },
      signal: AbortSignal.timeout(TIMEOUT),
      ...(write && { body: form }),
    });
    // A 5xx may have happened all the same. The others turn this call away and say nothing of an earlier one with its key:
    // https://docs.stripe.com/error-low-level
    if (response.status >= 500 || [401, 403, 408, 409, 424, 429].includes(response.status)) return null;
    const body = (await response.json()) as T & Refusal;
    return body.error?.type === "idempotency_error" ? null : { status: response.status, body };
  } catch {
    return null;
  }
}

/** Every object on one of Stripe's lists, or null if it stopped answering. */
export async function listStripe<T extends StripeObject>(billing: Billing, path: string, params: Params): Promise<T[] | null> {
  const all: T[] = [];
  for (;;) {
    const answer = await callStripe<{ data: T[]; has_more: boolean }>(billing, path, { ...params, limit: 100, starting_after: all.at(-1)?.id });
    if (answer?.status !== 200) return null;
    all.push(...answer.body.data);
    if (!answer.body.has_more || !answer.body.data.length) return all;
  }
}

/** As Stripe's own libraries do. A replayed call carries its old time: https://docs.stripe.com/webhooks (Preventing replay attacks) */
const SIGNED_WITHIN = 5 * MINUTE;
const bytes = new TextEncoder();

/**
 * Checks the Stripe-Signature header over the body exactly as it came: https://docs.stripe.com/webhooks?verify=verify-manually
 * While a secret is being changed there are two signatures. crypto.subtle.verify takes the same time however alike they are.
 */
export async function isFromStripe({ webhookSecret }: Billing, header: string, body: string, now: number): Promise<boolean> {
  const parts = header.split(",").map((part) => part.trim().split("="));
  const at = parts.find(([name]) => name === "t")?.[1] ?? "";
  if (!webhookSecret || !/^\d{1,12}$/.test(at) || Math.abs(now - Number(at) * 1000) > SIGNED_WITHIN) return false;
  const key = await crypto.subtle.importKey("raw", bytes.encode(webhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const [name, hex = ""] of parts) {
    if (name !== "v1" || !/^[0-9a-f]{64}$/.test(hex)) continue;
    const signature = Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
    if (await crypto.subtle.verify("HMAC", key, signature, bytes.encode(`${at}.${body}`))) return true;
  }
  return false;
}
