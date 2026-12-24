// What came back: bounces and complaints, from Postmark's call or from our own sweep.
import type { D1Database } from "@cloudflare/workers-types";
import { hashAddress, HOUR, readAll, same, streams, type Mailer, type Undelivered } from "./postmark.ts";

/** Where Postmark's calls come from: https://postmarkapp.com/support/article/800-ips-for-firewalls#webhooks (read December 22, 2026) */
const POSTMARK_ADDRESSES = ["3.134.147.250", "50.31.156.6", "50.31.156.77", "18.217.206.57"];
/** The rest of https://postmarkapp.com/developer/api/bounce-api#bounce-types means it didn't arrive. */
const ARRIVED_OR_STILL_TRYING = ["Transient", "AutoResponder", "Subscribe", "Unsubscribe", "AddressChange", "OpenRelayTest"];
/** Postmark may list a bounce late, and one can't be matched until we know Postmark's id for the email. */
const OVERLAP = HOUR;

interface Bounce {
  ID: number;
  Type: string;
  MessageID: string;
  /** Postmark has stopped sending to the address. */
  Inactive?: boolean;
  Email?: unknown;
  /** What we sent with the email. Only Postmark's call has it: https://postmarkapp.com/developer/webhooks/bounce-webhook */
  Metadata?: Record<string, unknown> | null;
}

function isBounce(value: unknown): value is Bounce {
  const { ID, Type, MessageID } = (value ?? {}) as Record<string, unknown>;
  return Number.isSafeInteger(ID) && typeof Type === "string" && /^[A-Za-z]{1,40}$/.test(Type) && typeof MessageID === "string";
}

const stopsAddress = ({ Type, Inactive }: Bounce) => Inactive === true || Type === "HardBounce" || Type === "SpamComplaint";

/**
 * POST /email/status. Postmark doesn't sign its calls, so they need the password in the address settings
 * (https://postmark:PASSWORD@...) and must come from Postmark's own addresses. `password` is ours to choose.
 *
 * A message id we didn't send changes nothing but is answered 200: Postmark tests a new address with a made-up
 * message, and sends no bounce there until that test gets a 200.
 * https://postmarkapp.com/developer/api/webhooks-api#create-a-webhook
 */
export async function takeStatus(mail: Mailer, password: string, request: Request, now: number): Promise<Response> {
  if (request.method !== "POST") return new Response("Not found", { status: 404 });
  // Cloudflare writes this header itself, over anything the caller sent.
  if (!POSTMARK_ADDRESSES.includes(request.headers.get("cf-connecting-ip") ?? "")) return new Response("Not accepted", { status: 403 });
  const given = request.headers.get("authorization") ?? "";
  if (!password || !(await same(given, `Basic ${btoa(`postmark:${password}`)}`))) return new Response("Not accepted", { status: 401 });

  const event: unknown = await request.json().catch(() => null);
  const { RecordType: record } = (event ?? {}) as Record<string, unknown>;
  if (record !== "Bounce" && record !== "SpamComplaint") return Response.json({ result: "ignored" });
  if (!isBounce(event)) return new Response("Bad call", { status: 400 });
  if (!(await takeBounce(mail, event, now))) return Response.json({ result: "not ours" });
  await reportProblems(mail, now);
  return Response.json({ result: "taken" });
}

/** Postmark has it, so it went, whichever try that was. A doubt about it that the product hasn't taken yet is dropped; one it has stays as it was. */
export const nowSent = (db: D1Database, id: string, messageId: string, now: number) =>
  db.prepare("UPDATE email SET state = 'sent', sent_at = ?, message_id = ?, problem = IIF(reported_at IS NULL, NULL, problem) WHERE id = ? AND message_id IS NULL")
    .bind(now, messageId, id);

/** Makes the next sweep read a stream's bounces from this moment on, if it has got further. One that is at work now doesn't count. */
export const sweepFrom = (db: D1Database, stream: string, from: number) =>
  db.prepare("INSERT INTO email_sweep (stream, read_to, turn) VALUES (?, ?, 1) ON CONFLICT (stream) DO UPDATE SET read_to = MIN(read_to, excluded.read_to), turn = turn + 1").bind(stream, from);

/**
 * Records one bounce or complaint. A repeat changes nothing. False if we didn't send the message. It stops what Postmark
 * stops, the stream it came on: https://postmarkapp.com/developer/api/suppressions-api
 */
async function takeBounce({ db }: Mailer, bounce: Bounce, now: number): Promise<boolean> {
  const { ID, Type, MessageID, Metadata } = bounce;
  // An email whose try had no clear answer is known by our own id, and its bounce proves that it went.
  const ours = typeof Metadata?.email === "string" ? Metadata.email : null;
  const row = await db.prepare("SELECT id FROM email WHERE message_id = ? OR (id = ? AND state IN ('sending', 'unknown'))").bind(MessageID, ours).first<{ id: string }>();
  if (!row) return false;
  const stops = stopsAddress(bounce);
  await db.batch([
    nowSent(db, row.id, MessageID, now),
    db.prepare("INSERT INTO email_bounce (id, email_id, type, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").bind(ID, row.id, Type, now),
    ...(stops
      ? [db.prepare("INSERT INTO email_stop (address_hash, scope, reason, at) SELECT address_hash, IIF(bulk, 'bulk', 'all'), ?, ? FROM email WHERE id = ? ON CONFLICT DO NOTHING")
          .bind(Type, now, row.id)]
      : []),
    ...(stops || !ARRIVED_OR_STILL_TRYING.includes(Type)
      // After "unknown" this is news, so it is reported again.
      ? [db.prepare("UPDATE email SET problem = ?, reported_at = NULL WHERE id = ? AND (problem IS NULL OR problem = 'unknown')").bind(Type, row.id)]
      : []),
  ]);
  return true;
}

/**
 * Stops each address by what Postmark's own list says about it. So a stop never waits until we know which email it was, and a
 * restore or a lost answer may keep that from us for a while.
 */
async function stopListed(mail: Mailer, bulk: boolean, bounces: Bounce[], now: number): Promise<void> {
  const stops = await Promise.all(bounces.filter(stopsAddress).flatMap(({ Type, Email }) =>
    typeof Email === "string" ? [hashAddress(mail, Email.trim()).then((hash) => ({ hash, reason: Type }))] : []));
  if (!stops.length) return;
  await mail.db.prepare(
    `INSERT INTO email_stop (address_hash, scope, reason, at) SELECT value ->> 'hash', ?, value ->> 'reason', ? FROM json_each(?) WHERE true
     ON CONFLICT DO NOTHING`,
  ).bind(bulk ? "bulk" : "all", now, JSON.stringify(stops)).run();
}

/**
 * Takes every bounce whose call never came. It goes on from where it last got to, however long ago that was, and says so
 * once if it can't for an hour. True if it read every stream, and none had to go back meanwhile. https://postmarkapp.com/developer/api/bounce-api#bounces
 */
export async function sweepBounces(mail: Mailer, now: number): Promise<boolean> {
  const { db } = mail;
  let all = true;
  for (const { bulk, stream } of streams(mail)) {
    const { read_to, alerted_at, turn } = (await db.prepare(
      "INSERT INTO email_sweep (stream, read_to) VALUES (?, ?) ON CONFLICT (stream) DO UPDATE SET stream = excluded.stream RETURNING read_to, alerted_at, turn",
    ).bind(stream, now).first<{ read_to: number; alerted_at: number | null; turn: number }>())!;
    const listed = await readAll(mail, "bounces", stream, read_to - OVERLAP);
    if (!listed) {
      all = false;
      if (alerted_at !== null || now - read_to < HOUR) continue;
      try {
        await mail.bouncesUnread(stream, read_to);
      } catch (error) {
        // The next minute tells it. Meanwhile email still goes out.
        console.error("unread bounces aren't reported yet:", error instanceof Error ? error.name : "unknown");
        continue;
      }
      await db.prepare("UPDATE email_sweep SET alerted_at = ? WHERE stream = ?").bind(now, stream).run();
      continue;
    }
    const bounces = listed.filter(isBounce);
    await stopListed(mail, bulk, bounces, now);
    const fresh = await db.prepare(
      `SELECT value ->> 'ID' AS id FROM json_each(?) WHERE value ->> 'ID' NOT IN (SELECT id FROM email_bounce)
       AND value ->> 'MessageID' IN (SELECT message_id FROM email WHERE message_id IS NOT NULL)`,
    ).bind(JSON.stringify(bounces.map(({ ID, MessageID }) => ({ ID, MessageID })))).all<{ id: number }>();
    const missed = new Set(fresh.results.map(({ id }) => id));
    for (const bounce of bounces) if (missed.has(bounce.ID)) await takeBounce(mail, bounce, now);
    const { meta } = await db.prepare("UPDATE email_sweep SET read_to = MAX(read_to, ?), alerted_at = NULL, swept = turn WHERE stream = ? AND turn = ?").bind(now, stream, turn).run();
    if (!meta.changes) all = false;
  }
  return all;
}

/** Hands the product every email that didn't arrive. One it can't take now is handed over again in a minute. */
export async function reportProblems(mail: Mailer, now: number): Promise<void> {
  const { results } = await mail.db.prepare("SELECT id, kind, about, problem FROM email WHERE problem IS NOT NULL AND reported_at IS NULL ORDER BY rowid").all<Undelivered>();
  for (const problem of results) {
    try {
      await mail.undelivered(problem);
    } catch (error) {
      // Its message could hold someone's details, so only its kind is kept.
      console.error("an undelivered email isn't reported yet:", error instanceof Error ? error.name : "unknown");
      continue;
    }
    // Not if it has turned into another problem meanwhile. That one is reported next.
    await mail.db.prepare("UPDATE email SET reported_at = ? WHERE id = ? AND problem = ?").bind(now, problem.id, problem.problem).run();
  }
}
