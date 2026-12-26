// What a product hands this module, and the one place that calls Postmark.
import type { D1Database, D1PreparedStatement, R2Bucket } from "@cloudflare/workers-types";

export interface Mailer<Kind extends string = string> {
  /** The product's own database, with the tables in migrations/. */
  db: D1Database;
  /** The API token of the product's own Postmark server. */
  token: string;
  /** Every kind of email the product sends, by a name of its own. */
  kinds: Record<Kind, KindRules>;
  /** The address is on the product's own sending domain. */
  from: { name: string; address: string };
  /** A mailbox a person reads each business day. */
  replyTo: string;
  /** Hashes addresses. A new key forgets every bounce, complaint and unsubscribe. */
  hashKey: string;
  /** Signs unsubscribe links. */
  linkKey: string;
  /** Without it, no bulk email can be sent. */
  bulk?: {
    /**
     * The broadcast stream's id. Postmark support must first switch it to "Manage unsubscribes on your own";
     * until then Postmark adds its own link and headers, and its own list decides.
     * https://postmarkapp.com/support/article/managing-your-own-unsubscribe-process
     */
    stream: string;
    postalAddress: string;
    /** The public https address of the unsubscribe page; the link adds /token. */
    page: string;
    /** Where an unsubscribe is noted too, so a restore can't lose it. `where` names this database there (shared/removals). */
    removals: { bucket: R2Bucket; where: string };
    /** An unsubscribe counts, but couldn't be noted there. It must reach a person. */
    notNoted(addressHash: string): Promise<unknown>;
    /** What that page says, as plain text. `badLink` is for a link that was cut short. */
    words: { heading: string; question: string; button: string; done: string; badLink: string };
  };
  store: Store;
  /**
   * SQL that is true of a row of `email` while nothing at the product holds it. It is asked in the step that claims the email,
   * and one that is held waits. A kind that is never kept can't wait, so it fails.
   */
  mayGo?: string;
  /**
   * Statements to run as soon as Postmark has taken an email, or may have: never while it waits or was refused. They may run
   * again for the same email. Its row is written by then, and `tried_at` says when it left.
   */
  asItGoes?(id: string): D1PreparedStatement[];
  /**
   * Takes over an email that didn't arrive. If it throws, it is asked again a minute later, so it may see one problem
   * twice: use the id and the problem together as the key of whatever it does. An "unknown" email that turns out to have
   * bounced comes once more, with that problem.
   */
  undelivered(problem: Undelivered): Promise<void>;
  /**
   * Told once when a stream's bounces couldn't be read for an hour. `since` is how far they were read. If it throws, it is
   * told again a minute later, so use the stream and `since` together as the key of whatever it does.
   */
  bouncesUnread(stream: string, since: number): Promise<void>;
  /**
   * How many emails each step of `everyMinute` takes in one run, and how many bounces; 50 if it isn't given. The rest wait for the
   * next minute. An email costs a step three database calls at most, and what the product's own functions make.
   */
  most?: number;
  /** Only tests change it. */
  api?: string;
}

export interface KindRules {
  /** Carries an unsubscribe link and a postal address, and an unsubscribe stops it. */
  bulk?: true;
  /** Goes out under another name and is answered to another address. Each email gives both. */
  forAnother?: true;
  /** Its words are never kept, so it isn't tried again. */
  neverKept?: true;
}

/** Where the product keeps an email's address and words while it waits for another try. `about` may decide the place. */
export interface Store {
  /** Keeping the same id again changes nothing. */
  keep(id: string, about: string | null, message: string): Promise<void>;
  read(id: string, about: string | null): Promise<string | null>;
  remove(id: string, about: string | null): Promise<void>;
}

export interface Undelivered {
  id: string;
  kind: string;
  about: string | null;
  /** Postmark's bounce type, or "refused", "gave-up" or "unknown". Only an unknown one may still have arrived. */
  problem: string;
}

export const mostOf = ({ most = 50 }: Mailer) => most;

/** "outbound" is Postmark's default stream for everything that isn't bulk. */
export const streamOf = (mail: Mailer, bulk: boolean) => (bulk ? (mail.bulk?.stream ?? "") : "outbound");
export const streams = (mail: Mailer) => (mail.bulk ? [false, true] : [false]).map((bulk) => ({ bulk, stream: streamOf(mail, bulk) }));

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
/**
 * Postmark doesn't say how soon a new message shows in its search. After this long a person hears about an email that
 * isn't there.
 */
export const SHOWN_AFTER = 15 * MINUTE;
const TIMEOUT = 10_000;

/** Postmark's answer, or null when nobody can tell whether it got the call. */
export async function callPostmark(
  { api = "https://api.postmarkapp.com", token }: Mailer, path: string, body?: string,
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  try {
    const response = await fetch(api + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { accept: "application/json", "content-type": "application/json", "x-postmark-server-token": token },
      signal: AbortSignal.timeout(TIMEOUT),
      ...(body !== undefined && { body }),
    });
    return { status: response.status, body: Object(await response.json()) as Record<string, unknown> };
  } catch {
    return null;
  }
}

const PAGE = 500;
const MOST = 10_000;

/**
 * All that one of Postmark's lists holds from a moment on, or null if it can't be read to its end: Postmark didn't
 * answer, or holds more than the 10,000 it gives out for one search.
 * https://postmarkapp.com/developer/api/messages-api#outbound-message-search
 */
export async function readAll(mail: Mailer, list: "bounces" | "messages/outbound", stream: string, from: number): Promise<unknown[] | null> {
  const all: unknown[] = [];
  for (let offset = 0; offset < MOST; offset += PAGE) {
    const search = new URLSearchParams({ count: String(PAGE), offset: String(offset), messagestream: stream, fromdate: easternTime(from) });
    const answer = await callPostmark(mail, `/${list}?${search}`);
    const page: unknown = answer?.status === 200 && answer.body[list === "bounces" ? "Bounces" : "Messages"];
    if (!Array.isArray(page)) return null;
    all.push(...(page as unknown[]));
    if (page.length < PAGE) return all;
  }
  return null;
}

const easternClock = (at: number) => new Date(at).toLocaleString("sv-SE", { timeZone: "America/New_York" }).replace(" ", "T");

/**
 * Postmark reads its dates as Eastern time: https://postmarkapp.com/developer/api/bounce-api#bounces. In autumn one
 * hour's clock times come twice, and Postmark could read the first as the second, so that hour starts an hour early.
 */
export const easternTime = (at: number) => easternClock(easternClock(at) === easternClock(at + HOUR) ? at - HOUR : at);

const bytes = new TextEncoder();
const hex = (made: ArrayBuffer) => Array.from(new Uint8Array(made), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** The same key has the same id for ever, so a restored database knows an email that Postmark already sent. */
export const idOf = async (key: string) => hex(await crypto.subtle.digest("SHA-256", bytes.encode(key)));

function hmacKey(secret: string) {
  if (!secret) throw new Error("an email key is missing");
  return crypto.subtle.importKey("raw", bytes.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

/** Its first word says what the mark is for, so one made for another purpose never matches. */
export async function mark(secret: string, use: "address" | "unsubscribe" | "compare", text: string): Promise<string> {
  return hex(await crypto.subtle.sign("HMAC", await hmacKey(secret), bytes.encode(`email-${use}:${text}`)));
}

export const hashAddress = (mail: Mailer, address: string) => mark(mail.hashKey, "address", address.toLowerCase());

/** Compares two texts without the time it takes saying how alike they are. */
export async function same(given: string, wanted: string): Promise<boolean> {
  const once = crypto.randomUUID();
  return (await mark(once, "compare", given)) === (await mark(once, "compare", wanted));
}
