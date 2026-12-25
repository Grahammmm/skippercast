// Sending: a row first, then the send. Products copy this folder; it knows nothing about any of them.
import type { D1PreparedStatement } from "@cloudflare/workers-types";
import { callPostmark, hashAddress, HOUR, idOf, MINUTE, mostOf, SHOWN_AFTER, streamOf, type Mailer } from "./postmark.ts";
import { isCatchingUp } from "./restore.ts";
import { nowSent, reportProblems, someOf, STOP_AGAIN, STOPS, sweepBounces, sweepFrom } from "./status.ts";
import { escape, unsubscribeLink } from "./unsubscribe.ts";

/** After a try that Postmark was too busy to take: 1, 5 and 15 minutes, then it has failed. */
const RETRY_AFTER = [MINUTE, 5 * MINUTE, 15 * MINUTE];
/** How long an unknown email is still looked for, once an hour. */
const LOOKED_FOR = 24 * HOUR;

export type State = "waiting" | "sending" | "sent" | "stopped" | "failed" | "unknown";

export interface Email<Kind extends string = string> {
  /** One email for ever. It may not hold a code or anyone's details. */
  key: string;
  kind: Kind;
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** The product's own id for whom or what it concerns, given back if it doesn't arrive. */
  about?: string;
  /** Both, for a kind that goes out for another, and neither for the rest. */
  fromName?: string;
  replyTo?: string;
}

/** Names and subjects can hold a stranger's words, and a line break in a header would start another header. */
const oneLine = (text: string) => text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();

/** Postmark reads a comma as another recipient, so this takes exactly one plain address. */
function oneAddress(text: string): string {
  const address = text.trim();
  if (address.length > 254 || !/^[^\s\p{Cc}@<>()[\]\\,;:"]+@[^\s\p{Cc}@<>()[\]\\,;:"]+\.[^\s\p{Cc}@<>()[\]\\,;:"]+$/u.test(address)) {
    throw new Error("not one email address");
  }
  return address;
}

/** The call Postmark's email API takes: https://postmarkapp.com/developer/api/email-api */
async function compose(mail: Mailer, email: Email, id: string, addressHash: string): Promise<string> {
  const { kind, about, fromName, replyTo } = email;
  const { bulk = false, forAnother = false } = mail.kinds[kind]!;
  if (forAnother !== !!(fromName && replyTo) || (!forAnother && (fromName || replyTo))) {
    throw new Error("another name and reply address belong to the kinds that go out for another, and to no other");
  }
  const { stream = "", postalAddress = "", page = "" } = mail.bulk ?? {};
  if (bulk && !(stream && postalAddress.trim() && page)) {
    throw new Error("bulk email needs a broadcast stream, a postal address and an unsubscribe page");
  }
  const name = oneLine(fromName ?? mail.from.name).replaceAll('"', "'").replaceAll("\\", "").slice(0, 100);
  let { text, html } = email;
  let headers: { Name: string; Value: string }[] = [];
  if (bulk) {
    const link = await unsubscribeLink(mail, addressHash);
    text += `\n\nUnsubscribe: ${link}\n${postalAddress}\n`;
    html &&= `${html}<p><a href="${escape(link)}">Unsubscribe</a><br>${escape(postalAddress)}</p>`;
    // The mail program's own unsubscribe button: https://www.rfc-editor.org/rfc/rfc8058
    headers = [{ Name: "List-Unsubscribe", Value: `<${link}>` }, { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" }];
  }
  // All that restore.ts needs to write the row again. A value can have 80 characters, and an id has 64:
  // https://postmarkapp.com/support/article/1125-custom-metadata-faq
  const metadata = { email: id, kind, ...(about !== undefined && { about }) };
  if (Object.values(metadata).some((value) => value.length > 80)) throw new Error("a kind or an id is too long for Postmark");
  return JSON.stringify({
    From: `"${name}" <${oneAddress(mail.from.address)}>`,
    To: oneAddress(email.to),
    ReplyTo: oneAddress(replyTo ?? mail.replyTo),
    Subject: oneLine(email.subject),
    TextBody: text,
    HtmlBody: html,
    Headers: headers,
    MessageStream: streamOf(mail, bulk),
    Metadata: metadata,
    // Link tracking would send our signed links through another company's address.
    TrackOpens: false,
    TrackLinks: "None",
  });
}

/**
 * Sends one email, once. "sending" means we don't know yet whether it went, and "waiting" that it hasn't gone yet;
 * everyMinute finishes both. A kind that is never kept can't wait, so it fails instead.
 */
export async function send<Kind extends string>(mail: Mailer<Kind>, email: Email<NoInfer<Kind>>, now: number): Promise<State> {
  if (!Object.hasOwn(mail.kinds, email.kind)) throw new Error("not a kind of email this product sends");
  const id = await idOf(email.key);
  const addressHash = await hashAddress(mail, oneAddress(email.to));
  const message = await compose(mail, email, id, addressHash);
  await claimAndTry(mail, id, message, now, [
    mail.db.prepare("INSERT INTO email (id, kind, bulk, about, address_hash, due_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING")
      .bind(id, email.kind, Number(mail.kinds[email.kind].bulk ?? false), email.about ?? null, addressHash, now),
  ]);
  return (await mail.db.prepare("SELECT state FROM email WHERE id = ?").bind(id).first<State>("state"))!;
}

interface Try {
  id: string;
  kind: string;
  about: string | null;
  attempts: number;
}

/**
 * Checks the address and claims the email in one step, right before the call, so a stop counts until the last moment
 * and two runs can't both send. An email already handed to Postmark can't be called back. False if we can't tell
 * whether Postmark took it.
 */
async function claimAndTry(mail: Mailer, id: string, message: string, now: number, first: D1PreparedStatement[] = []): Promise<boolean> {
  const free = `(${mayGo(mail)} AND NOT EXISTS (SELECT 1 FROM email_restore WHERE ended_at IS NULL))`;
  const answers = await mail.db.batch<Try & { bulk: number }>([
    ...first,
    mail.db.prepare(
      `UPDATE email SET state = 'stopped', problem = (SELECT reason FROM email_stop s WHERE s.address_hash = email.address_hash AND s.scope = 'all' AND ${STOPS})
       WHERE id = ? AND state = 'waiting' AND EXISTS (
         SELECT 1 FROM email_stop s WHERE s.address_hash = email.address_hash AND (s.scope = 'all' OR email.bulk) AND ${STOPS})`,
    ).bind(id),
    // While the product holds it, or the database catches up after a restore, only a new email is claimed, as attempt 0: its
    // words have to be kept.
    mail.db.prepare(
      `UPDATE email SET state = 'sending', attempts = attempts + ${free}, tried_at = ?1, due_at = ?2
       WHERE id = ?3 AND state = 'waiting' AND due_at <= ?1 AND (kept = 0 OR ${free}) RETURNING id, kind, bulk, about, attempts`,
    ).bind(now, now + MINUTE, id),
  ]);
  const claimed = answers.at(-1)!.results[0];
  if (!claimed) return true;
  if (!claimed.attempts) {
    await waitFor(mail, claimed, message, now);
    return true;
  }

  const { status = 0, body = {} } = (await callPostmark(mail, "/email", message)) ?? {};
  const { ErrorCode: code, MessageID: messageId } = body;
  if (status === 200 && code === 0 && typeof messageId === "string") await mail.db.batch([nowSent(mail.db, claimed.id, messageId, now), ...(mail.asItGoes?.(claimed.id) ?? [])]);
  // Postmark was too busy to take it, so another try isn't a second send. No other answer is tried again:
  // https://postmarkapp.com/developer/api/overview#http-response-codes
  else if (status === 429) {
    const wait = RETRY_AFTER[claimed.attempts - 1];
    await (wait ? waitFor(mail, claimed, message, now + wait) : settle(mail, claimed, "failed", "gave-up"));
  } else if (status >= 400 && status < 500 && status !== 408) await refused(mail, claimed, code, now);
  // Anything else, a timeout or a fault on their side too, may have gone. findOutWhatWent asks.
  else {
    const also = mail.asItGoes?.(claimed.id) ?? [];
    if (also.length) await mail.db.batch(also);
    return false;
  }
  return true;
}

const mayGo = ({ mayGo: rule = "true" }: Mailer) => `(${rule})`;

/** Every change names the attempt it is about, so a slow answer about an earlier one changes nothing. */
const MINE = "WHERE id = ? AND attempts = ? AND state IN ('waiting', 'sending')";

async function settle(mail: Mailer, { id, attempts }: Try, state: "failed" | "unknown", problem: string): Promise<void> {
  await mail.db.prepare(`UPDATE email SET state = ?, problem = ? ${MINE}`).bind(state, problem, id, attempts).run();
}

/**
 * Only for an email that certainly didn't go. The row says that its words may be kept before they are, so none are left
 * that no row knows of. It is "waiting" only once they are; a run that stops before that leaves it "sending", to end as unknown.
 */
async function waitFor(mail: Mailer, row: Try, message: string, until: number): Promise<void> {
  if (!mail.kinds[row.kind]?.neverKept) {
    const { meta } = await mail.db.prepare(`UPDATE email SET kept = 1 ${MINE}`).bind(row.id, row.attempts).run();
    if (!meta.changes) return;
    if (await mail.store.keep(row.id, row.about, message).then(() => true, () => false)) {
      await mail.db.prepare(`UPDATE email SET state = 'waiting', due_at = ? ${MINE}`).bind(until, row.id, row.attempts).run();
      return;
    }
    // With nothing kept there is nothing to send later, so a person has to know now.
  }
  await settle(mail, row, "failed", "gave-up");
}

/** Postmark said no, and would again. Code 406 means it has stopped that address on that stream itself. */
async function refused(mail: Mailer, row: Try & { bulk: number }, code: unknown, now: number): Promise<void> {
  await settle(mail, row, "failed", "refused");
  if (code !== 406) return;
  await mail.db.prepare(
    `INSERT INTO email_stop (address_hash, scope, reason, at, news) SELECT address_hash, ?, 'refused', ?, 1 FROM email WHERE id = ? ${STOP_AGAIN}`,
  ).bind(row.bulk ? "bulk" : "all", now, row.id).run();
}

/**
 * Asks Postmark about every email whose try had no clear answer. It is never sent again: one that Postmark still doesn't
 * show after SHOWN_AFTER is unknown, and is looked for once an hour from then on.
 * https://postmarkapp.com/developer/api/messages-api#outbound-message-search
 */
async function findOutWhatWent(mail: Mailer, now: number): Promise<void> {
  const { results } = await mail.db.prepare(
    `SELECT id, kind, bulk, about, attempts, tried_at FROM email
     WHERE state IN ('sending', 'unknown') AND due_at <= ?1 AND (state = 'sending' OR tried_at > ?2) ORDER BY due_at LIMIT ?3`,
  ).bind(now, now - LOOKED_FOR, mostOf(mail)).all<Try & { bulk: number; tried_at: number }>();
  let answering = true;
  for (const row of results) {
    const stream = streamOf(mail, !!row.bulk);
    const search = new URLSearchParams({ count: "10", offset: "0", messagestream: stream, metadata_email: row.id });
    const answer: Awaited<ReturnType<typeof callPostmark>> = answering ? await callPostmark(mail, `/messages/outbound?${search}`) : null;
    answering = answer !== null;
    const listed = answer?.status === 200 && Array.isArray(answer.body.Messages) ? (answer.body.Messages as { MessageID: string; Metadata?: Record<string, string> }[]) : [];
    const found = listed.find((message) => message.Metadata?.email === row.id);
    if (found) {
      // The sweep may have read past its bounce already, so it goes back to when this was sent.
      await mail.db.batch([nowSent(mail.db, row.id, found.MessageID, now), sweepFrom(mail.db, stream, row.tried_at), ...(mail.asItGoes?.(row.id) ?? [])]);
      continue;
    }
    const late = now - row.tried_at >= SHOWN_AFTER;
    if (late) await settle(mail, row, "unknown", "unknown");
    await mail.db.prepare("UPDATE email SET due_at = ? WHERE id = ? AND attempts = ? AND state IN ('sending', 'unknown')")
      .bind(now + (late ? HOUR : MINUTE), row.id, row.attempts).run();
  }
}

async function sendWhatIsDue(mail: Mailer, now: number): Promise<void> {
  // One that is held is due from now on, so the hour its store may be silent begins only once it is free.
  await mail.db.prepare(`UPDATE email SET due_at = ?1 WHERE state = 'waiting' AND due_at <= ?1 AND NOT ${mayGo(mail)}`).bind(now).run();
  const { results } = await mail.db.prepare(someOf(`SELECT due_at AS row, id, kind, about, attempts, due_at FROM email WHERE state = 'waiting' AND due_at <= ?1 AND ${mayGo(mail)}`, "?2"))
    .bind(now, mostOf(mail)).all<Try & { due_at: number }>();
  for (const row of results) {
    let message: string | null = null;
    try {
      message = await mail.store.read(row.id, row.about);
    } catch {
      if (now - row.due_at < HOUR) continue;
    }
    // Its words are gone, or their store has been for an hour. It never went, and now it can't.
    if (message === null) await settle(mail, row, "failed", "gave-up");
    else if (!(await claimAndTry(mail, row.id, message, now))) return;
  }
}

/**
 * Removes the words of emails whose outcome is known, and once more an hour later: a store that was slow may have
 * written them after the first time. If it isn't answering, the next minute asks again.
 */
async function forgetWords(mail: Mailer, now: number): Promise<void> {
  const { results } = await mail.db.prepare(
    someOf("SELECT rowid AS row, id, about, removed_at FROM email WHERE kept = 1 AND state NOT IN ('waiting', 'sending') AND (removed_at IS NULL OR removed_at <= ?1)", "?2"),
  ).bind(now - HOUR, mostOf(mail)).all<Try & { removed_at: number | null }>();
  for (const { id, about, removed_at } of results) {
    try {
      await mail.store.remove(id, about);
    } catch (error) {
      console.error("an email's words aren't removed yet:", error instanceof Error ? error.name : "unknown");
      continue;
    }
    // Two timers that do this at the same moment count as one time.
    await mail.db.prepare("UPDATE email SET kept = (removed_at IS NULL), removed_at = ? WHERE id = ? AND removed_at IS ?").bind(now, id, removed_at).run();
  }
}

/**
 * A product's timer calls this every minute. Each step stops at the first call Postmark doesn't answer, so a slow
 * Postmark can't hold up the reports.
 */
export async function everyMinute(mail: Mailer, now: number): Promise<void> {
  if (await isCatchingUp(mail)) return;
  await findOutWhatWent(mail, now);
  // Before the next sends, so they know of every complaint. If it fails they still go: Postmark itself refuses an address
  // that complained, on that stream (406). https://postmarkapp.com/support/article/1157-how-to-fix-spam-complaints
  await sweepBounces(mail, now);
  await sendWhatIsDue(mail, now);
  await forgetWords(mail, now);
  await reportProblems(mail, now);
}
