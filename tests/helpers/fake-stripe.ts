// A small Stripe on this computer. It answers as https://docs.stripe.com/api says the real one does, and can be told to go wrong.
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export type Thing = { id: string; object: string; created: number; metadata: Record<string, string>; [name: string]: any };
/**
 * What the next write meets. The first four look the same from outside; the first never answers, the others drop the line.
 * A slow one is still being worked on, and is done at `catchUp`. A broken one gets a 500, which may have worked all the same.
 */
export type Trouble = "taken, silence" | "taken, no answer" | "lost, no answer" | "slow, no answer" | "broken" | "broken, taken" | "busy" | "declined";
interface Reply {
  status: number;
  body: unknown;
}

/** a[b][0]=c, as Stripe reads it. */
function unflatten(form: string): Record<string, any> {
  const all: Record<string, any> = {};
  for (const [name, value] of new URLSearchParams(form)) {
    const path = name.split(/\[|\]\[|\]/).filter(Boolean);
    const last = path.pop()!;
    path.reduce((at, step) => (at[step] ??= {}), all)[last] = value;
  }
  return all;
}

export async function fakeStripe(start: number) {
  // Made up at run time, so nothing shaped like a key is ever in the repository.
  let key = ["sk", "test", randomBytes(12).toString("hex")].join("_");
  const secret = randomBytes(24).toString("base64url");
  const things = new Map<string, Thing>();
  const kept = new Map<string, Reply & { form: string; at: number }>();
  const slow = new Map<string, () => void>();
  const troubles: Trouble[] = [];
  const writes: string[] = [];
  let now = start;
  let down = false;
  let perPage = 2; // So reading only the first page shows.
  const silent = new Set<string>();
  let meanwhile: (() => unknown) | undefined;

  const seconds = () => Math.floor(now / 1000);
  function make(prefix: string, object: string, rest: Record<string, unknown>): Thing {
    const thing = { id: `${prefix}_${randomBytes(12).toString("hex")}`, object, created: seconds(), metadata: {}, ...rest } as Thing;
    things.set(thing.id, thing);
    return thing;
  }
  const refuse = (code: string, status = 400, more = {}): Reply => ({ status, body: { error: { code, type: "invalid_request_error", ...more } } });
  const all = (object: string) => [...things.values()].filter((thing) => thing.object === object).reverse();
  const givenBack = (payment: string) => all("refund").filter((each) => each.payment_intent === payment && each.status !== "failed").reduce((sum, each) => sum + each.amount, 0);
  const makeRefund = (payment: Thing, amount: number, metadata = {}, status = "succeeded") => make("re", "refund", { payment_intent: payment.id, amount, currency: payment.currency, status, metadata });

  function write(path: string, given: Record<string, any>, trouble?: Trouble): Reply {
    const ok = (body: Thing) => ({ status: 200, body });
    const { metadata = {} } = given;
    if (path === "/v1/customers") return ok(make("cus", "customer", { metadata }));
    if (path === "/v1/checkout/sessions") {
      const { mode, line_items: lines, expires_at: until = seconds() + 86400 } = given;
      if (until < seconds() + 1800 || until > seconds() + 86400) return refuse("expires_at_invalid");
      if (mode === "setup" && !given.currency) return refuse("parameter_missing");
      const price = lines?.[0].price_data;
      const session = make("cs_test", "checkout.session", {
        ...given, metadata, expires_at: Number(until), status: "open", payment_status: "unpaid", payment_intent: null, setup_intent: null,
        amount_total: price ? Number(price.unit_amount) * Number(lines[0].quantity) : null, currency: price?.currency ?? given.currency,
      });
      session.url = `https://checkout.stripe.test/${session.id}`;
      return ok(session);
    }
    const [, page] = /^\/v1\/checkout\/sessions\/(\w+)\/expire$/.exec(path) ?? [];
    if (page) {
      const session = things.get(page)!;
      if (session.status !== "open") return refuse("resource_already_closed");
      return ok(Object.assign(session, { status: "expired", url: null }));
    }
    if (path === "/v1/payment_intents") {
      const method = things.get(given.payment_method);
      if (method?.customer !== given.customer) return refuse("resource_missing");
      const status = trouble === "declined" ? "requires_payment_method" : method!.type === "card" ? "succeeded" : "processing";
      const payment = make("pi", "payment_intent", {
        ...given, amount: Number(given.amount), metadata, status, last_payment_error: trouble === "declined" ? { code: "card_declined", decline_code: "insufficient_funds" } : null,
      });
      payment.latest_charge = make("ch", "charge", { receipt_url: `https://pay.stripe.test/receipts/${payment.id}` }).id;
      return trouble === "declined" ? refuse("card_declined", 402, { payment_intent: payment }) : ok(payment);
    }
    if (path === "/v1/refunds") {
      const payment = things.get(given.payment_intent)!;
      if (givenBack(payment.id) + Number(given.amount) > payment.amount) return refuse("charge_already_refunded");
      return ok(makeRefund(payment, Number(given.amount), metadata));
    }
    return refuse("unknown_path", 404);
  }

  function read(path: string, query: Record<string, any>): Reply {
    const [, , folder, id] = path.replace("/checkout/", "/").split("/");
    if (id) {
      const thing = things.get(id);
      if (!thing) return refuse("resource_missing", 404);
      const opened = Object.values(query.expand ?? {}).map((name) => [name, things.get(thing[name as string]) ?? null]);
      return { status: 200, body: { ...thing, ...Object.fromEntries(opened) } };
    }
    const object = { sessions: "checkout.session", payment_intents: "payment_intent", refunds: "refund", disputes: "dispute" }[folder!]!;
    const found = all(object).filter((thing) =>
      thing.created >= Number(query.created?.gte ?? 0) && ["customer", "payment_intent"].every((name) => !query[name] || thing[name] === query[name]));
    const from = query.starting_after ? found.findIndex((thing) => thing.id === query.starting_after) + 1 : 0;
    const opened = Object.values(query.expand ?? {}).map((name) => (name as string).replace(/^data\./, ""));
    const data = found.slice(from, from + perPage).map((thing) => ({ ...thing, ...Object.fromEntries(opened.map((name) => [name, things.get(thing[name]) ?? null])) }));
    return { status: 200, body: { object: "list", data, has_more: found.length > from + perPage } };
  }

  const server = createServer(async (request, response) => {
    let form = "";
    for await (const chunk of request) form += chunk;
    const first = meanwhile;
    meanwhile = undefined;
    await first?.();
    const answer = ({ status, body }: Reply) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (down) return response.destroy();
    if (request.headers.authorization !== `Bearer ${key}` || !request.headers["stripe-version"]) return answer(refuse("api_key_invalid", 401));
    const { pathname, search } = new URL(request.url!, "http://stripe.test");
    if ([...silent].some((id) => pathname.includes(id) || search.includes(id))) return answer(refuse("api_error", 500));
    if (request.method === "GET") return answer(read(pathname, unflatten(search.slice(1))));
    const once = String(request.headers["idempotency-key"]);
    writes.push(`${pathname} ${once}`);
    if (slow.has(once)) return answer(refuse("idempotency_key_in_use", 409));
    const before = kept.get(once);
    if (before && now - before.at < 24 * 3_600_000) return answer(before.form === form ? before : { status: 400, body: { error: { type: "idempotency_error" } } });
    const trouble = troubles.shift();
    if (trouble === "busy") return answer(refuse("rate_limit", 429));
    if (trouble === "lost, no answer") return response.destroy();
    if (trouble === "slow, no answer") {
      slow.set(once, () => kept.set(once, { ...write(pathname, unflatten(form)), form, at: now }));
      return response.destroy();
    }
    const done = trouble === "broken" ? null : write(pathname, unflatten(form), trouble);
    const reply = trouble?.startsWith("broken") ? refuse("api_error", 500) : done!;
    // It doesn't keep what it turned away: https://docs.stripe.com/api/idempotent_requests
    if (reply.status !== 400) kept.set(once, { ...reply, form, at: now });
    if (trouble === "taken, no answer") response.destroy();
    else if (trouble !== "taken, silence") answer(reply);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));

  const event = (type: string, object: Thing) => ({ id: `evt_${randomBytes(8).toString("hex")}`, type, data: { object: structuredClone(object) } });
  return {
    api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    key, secret, all, make, event, writes,
    get: (id: string) => things.get(id)!,
    /** The time. A page that reaches its own end closes by itself. */
    at(time: number) {
      now = time;
      for (const page of all("checkout.session")) if (page.status === "open" && page.expires_at <= seconds()) Object.assign(page, { status: "expired", url: null });
    },
    down: (is: boolean) => void (down = is),
    /** Its lists come in pages of 100, as we ask for them. */
    wholePages: () => void (perPage = 100),
    /** From now on it has trouble with these alone, whatever is asked about them. */
    silentOn: (...ids: string[]) => (silent.clear(), ids.forEach((id) => silent.add(id))),
    takesKey: (other: string) => void (key = other),
    /** The next call waits until this has happened. So its run is held up, and goes on afterwards with what it knew before. */
    meanwhile: (what: () => unknown) => void (meanwhile = what),
    /** The next writes meet these, in order. */
    next: (...trouble: Trouble[]) => void troubles.push(...trouble),
    /** The slow writes are done at last. */
    catchUp: () => void [...slow].forEach(([once, finish]) => (slow.delete(once), finish())),
    /** The person finishes a page, even one that has closed. Checkout keeps their details; we must not. */
    finishPage(url: string, how: "card" | "bank" | "bank to prove" = "card") {
      const page = things.get(url.split("/").at(-1)!)!;
      const type = how === "card" ? "card" : "us_bank_account";
      page.customer_details = { name: "Pat Buyer", email: "pat@example.com" };
      if (page.mode === "setup") {
        const method = make("pm", "payment_method", { type, customer: page.customer, card: { last4: "4242" } });
        page.setup_intent = make("seti", "setup_intent", { status: how === "bank to prove" ? "requires_action" : "succeeded", payment_method: method.id, metadata: page.setup_intent_data.metadata }).id;
      } else {
        const status = { card: "succeeded", bank: "processing", "bank to prove": "requires_action" }[how];
        const { metadata, setup_future_usage = null } = page.payment_intent_data;
        // What pays is always named. It belongs to the customer, and can pay again, only if it was to be saved.
        const customer = page.customer ?? null;
        const method = make("pm", "payment_method", { type, customer: setup_future_usage && customer });
        page.payment_intent = make("pi", "payment_intent", { status, amount: page.amount_total, currency: page.currency, metadata, setup_future_usage, customer, payment_method: method.id }).id;
      }
      Object.assign(page, { status: "complete", payment_status: how === "card" ? "paid" : "unpaid" });
      return event("checkout.session.completed", page);
    },
    /** The bank answers, days later. */
    bankSays(payment: Thing, paid: boolean) {
      Object.assign(payment, paid ? { status: "succeeded" } : { status: "requires_payment_method", last_payment_error: { code: "payment_intent_payment_attempt_failed", decline_code: "insufficient_funds" } });
      return event(paid ? "payment_intent.succeeded" : "payment_intent.payment_failed", payment);
    },
    refundByHand: (payment: Thing, amount: number) => event("refund.created", makeRefund(payment, amount)),
    dispute: (payment: Thing, status: string) => event("charge.dispute.created", make("du", "dispute", { payment_intent: payment.id, amount: payment.amount, currency: payment.currency, status })),
    /** Stripe's call to our webhook, signed unless told otherwise. */
    call(event: unknown, { at = now, by = secret, signed }: { at?: number; by?: string; signed?: unknown } = {}): Request {
      const body = JSON.stringify(event);
      const time = Math.floor(at / 1000);
      const mark = createHmac("sha256", by).update(`${time}.${signed ? JSON.stringify(signed) : body}`).digest("hex");
      return new Request("http://agency.test/stripe/webhook", { method: "POST", headers: { "stripe-signature": `t=${time},v1=${mark},v0=${"0".repeat(64)}` }, body });
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
