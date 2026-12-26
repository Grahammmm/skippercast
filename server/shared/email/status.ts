// What came back: bounces and complaints, from Postmark's call or from our own sweep.
import type { D1Database } from "@cloudflare/workers-types";
import { callPostmark, hashAddress, HOUR, mostOf, readAll, same, streamOf, streams, type Mailer, type Undelivered } from "./postmark.ts";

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

/** True, in SQL, of a row `s` of email_stop that stops anything. A lifted one stays, with the number of its newest stop. */
export const STOPS = "s.reason <> 'lifted'";
/**
 * What a new stop does to a row that is there. It ends a lift, and a complaint takes the place of any other reason. `news` rises
 * each time, so a lift that is under way sees it. When a bounce says it happened doesn't matter: it may come in late.
 */
export const STOP_AGAIN = `ON CONFLICT (address_hash, scope) DO UPDATE
  SET reason = IIF(email_stop.reason = 'lifted' OR excluded.reason = 'SpamComplaint', excluded.reason, email_stop.reason), at = excluded.at, news = email_stop.news + 1`;
/** Which stop an email's bounce makes, in SQL. */
const SCOPE = "IIF(email.bulk, 'bulk', 'all')";

/**
 * Lets email go to an address again after a hard bounce: everything but bulk, which has a stop of its own. Only for someone who
 * asked for it and has shown in another way who they are. If it bounces again, it is stopped again.
 *
 * Postmark decides. "kept": it doesn't lift a complaint for us. The person has to ask for our emails, and Postmark's support lifts
 * it once they are sent that request. After that, this answers "lifted". It is "kept" too if anything stopped the address while
 * we waited for Postmark. "unclear": it didn't answer, or the timer still has old bounces to read again, which would stop the
 * address once more. Nothing changed here, so ask again a few minutes later.
 * https://postmarkapp.com/developer/api/suppressions-api#delete-a-suppression
 * https://postmarkapp.com/support/article/1157-how-to-fix-spam-complaints
 */
export async function liftStop(mail: Mailer, address: string, now: number): Promise<"lifted" | "kept" | "unclear"> {
  const hash = await hashAddress(mail, address.trim());
  const before = await mail.db.prepare("SELECT news FROM email_stop WHERE address_hash = ? AND scope = 'all'").bind(hash).first<number>("news");
  if (await mail.db.prepare("SELECT 1 FROM email_sweep WHERE stream = ? AND swept < turn").bind(streamOf(mail, false)).first()) return "unclear";
  const answer = await callPostmark(mail, `/message-streams/${streamOf(mail, false)}/suppressions/delete`, JSON.stringify({ Suppressions: [{ EmailAddress: address.trim() }] }));
  const { Status } = Object(Array.isArray(answer?.body.Suppressions) ? answer.body.Suppressions[0] : null) as { Status?: unknown };
  if (answer?.status !== 200 || (Status !== "Deleted" && Status !== "Failed")) return "unclear";
  if (Status === "Failed") return "kept";
  // Only what had stopped it before the call is lifted.
  const { meta } = await mail.db.prepare(
    `INSERT INTO email_stop (address_hash, scope, reason, at) VALUES (?, 'all', 'lifted', ?)
     ON CONFLICT (address_hash, scope) DO UPDATE SET reason = 'lifted', at = excluded.at WHERE email_stop.news = ?`,
  ).bind(hash, now, before ?? 0).run();
  return meta.changes ? "lifted" : "kept";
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

/** True, in SQL, while the restore with this number is the newest one and hasn't ended. */
export const HOLDS = (number: string) => `EXISTS (SELECT 1 FROM email_restore WHERE number = ${number} AND ended_at IS NULL)`;

/**
 * Makes the next sweep read a stream's bounces from this moment on, if it has got further. One that is at work now doesn't count.
 * With `restore`, a restore's number, only while that one still holds the emails: after its end nobody would read them for it.
 */
export const sweepFrom = (db: D1Database, stream: string, from: number, restore: number | null = null) =>
  db.prepare(
    `INSERT INTO email_sweep (stream, read_to, turn) SELECT ?1, ?2, 1 WHERE ?3 IS NULL OR ${HOLDS("?3")}
     ON CONFLICT (stream) DO UPDATE SET read_to = MIN(read_to, excluded.read_to), turn = turn + 1`,
  ).bind(stream, from, restore);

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
      ? [
        db.prepare(
          `INSERT INTO email_stop (address_hash, scope, reason, at, news) SELECT address_hash, ${SCOPE}, ?3, ?4, 1 FROM email
           WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM email_stopped_by b WHERE b.bounce = ?2 AND b.address_hash = email.address_hash AND b.scope = ${SCOPE}) ${STOP_AGAIN}`,
        ).bind(row.id, ID, Type, now),
        db.prepare(`INSERT INTO email_stopped_by (bounce, address_hash, scope) SELECT ?2, address_hash, ${SCOPE} FROM email WHERE id = ?1 ON CONFLICT DO NOTHING`).bind(row.id, ID),
      ]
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
  const stops = await Promise.all(bounces.filter(stopsAddress).flatMap((bounce) =>
    typeof bounce.Email === "string" ? [hashAddress(mail, bounce.Email.trim()).then((hash) => ({ hash, reason: bounce.Type, id: bounce.ID }))] : []));
  if (!stops.length) return;
  const given = [bulk ? "bulk" : "all", JSON.stringify(stops)] as const;
  await mail.db.batch([
    mail.db.prepare(
      `INSERT INTO email_stop (address_hash, scope, reason, at, news) SELECT value ->> 'hash', ?1, value ->> 'reason', ?3, 1 FROM json_each(?2)
       WHERE NOT EXISTS (SELECT 1 FROM email_stopped_by b WHERE b.bounce = value ->> 'id' AND b.address_hash = value ->> 'hash' AND b.scope = ?1) ${STOP_AGAIN}`,
    ).bind(...given, now),
    mail.db.prepare("INSERT INTO email_stopped_by (bounce, address_hash, scope) SELECT value ->> 'id', value ->> 'hash', ?1 FROM json_each(?2) WHERE true ON CONFLICT DO NOTHING").bind(...given),
  ]);
}

/**
 * Takes every bounce whose call never came. It goes on from where it last got to, however long ago that was, and says so
 * once if it can't for an hour. True if it read every stream, and none had to go back meanwhile. https://postmarkapp.com/developer/api/bounce-api#bounces
 */
export async function sweepBounces(mail: Mailer, now: number): Promise<boolean> {
  const { db } = mail;
  let all = true;
  let left = mostOf(mail); // for all streams together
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
    const missed = new Set(fresh.results.slice(0, left).map(({ id }) => id));
    left -= missed.size;
    for (const bounce of bounces) if (missed.has(bounce.ID)) await takeBounce(mail, bounce, now);
    if (fresh.results.length > missed.size) {
      all = false; // the next run reads the list again and takes more
      continue;
    }
    const { meta } = await db.prepare("UPDATE email_sweep SET read_to = MAX(read_to, ?), alerted_at = NULL, swept = turn WHERE stream = ? AND turn = ?").bind(now, stream, turn).run();
    if (!meta.changes) all = false;
  }
  return all;
}

/**
 * `most` of the rows that this SQL finds, oldest first. If there are more, chance says which: the same few that can't be finished
 * yet would otherwise hold up all the others.
 */
export const someOf = (sql: string, most: string) => `SELECT * FROM (${sql} ORDER BY random() LIMIT ${most}) ORDER BY row`;

/** Hands the product the emails that didn't arrive. One it can't take now is handed over again in a later minute. */
export async function reportProblems(mail: Mailer, now: number): Promise<void> {
  const { results } = await mail.db.prepare(someOf("SELECT rowid AS row, id, kind, about, problem FROM email WHERE problem IS NOT NULL AND reported_at IS NULL", "?"))
    .bind(mostOf(mail)).all<Undelivered & { row: number }>();
  for (const { row: _, ...problem } of results) {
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
