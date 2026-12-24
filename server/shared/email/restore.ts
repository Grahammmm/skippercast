// After a restore: marks what Postmark has sent since the restore point, so none of it is sent again, and reads who has
// complained since.
import { hashAddress, HOUR, readAll, streams, type Mailer } from "./postmark.ts";
import { HOLDS, sweepBounces, sweepFrom } from "./status.ts";

/**
 * How long a restored database sends nothing, so that Postmark's search can show what went just before. Postmark doesn't
 * promise a time, so an hour is our choice, to be measured in the staging test (G-07).
 */
const RESTORE_WAIT = HOUR;

export const isCatchingUp = async (mail: Mailer) => !!(await mail.db.prepare("SELECT 1 FROM email_restore WHERE ended_at IS NULL").first());

interface Message {
  MessageID: string;
  ReceivedAt: string;
  To: [{ Email: string }];
  Metadata: { email: string; kind: string; about?: string };
}

function isOurs(value: unknown): value is Message {
  const { MessageID, ReceivedAt, To, Metadata } = Object(value) as Partial<Message>;
  return typeof MessageID === "string" && !Number.isNaN(Date.parse(ReceivedAt ?? "")) && typeof To?.[0]?.Email === "string"
    && /^[0-9a-f]{64}$/.test(Metadata?.email ?? "") && typeof Metadata?.kind === "string";
}

/** `number` is higher for each time a database is put back, such as the moment that was ordered. `point` is the time it was put back to. */
export interface Restore {
  number: number;
  point: number;
}

/**
 * From the first call after a restore nothing is sent, and a new email waits, until one returns true. The order is the same as
 * texting's, and an error leaves it so and that step is taken again:
 * 1. This with `reapplied` false, before anything else uses the database. It never ends the hold.
 * 2. `reapply(bucket, where, restorePoint, { email: unsubscribeAgain(mail), ... })`: the unsubscribes only the removal log has.
 * 3. This with `reapplied` true, once a minute until it returns true. From RESTORE_WAIT after step 1 it ends the hold, because
 *    an email sent just before the restore may not show in Postmark's search yet. A restore that starts over begins at step 1.
 */
export async function catchUp(mail: Mailer, { number, point }: Restore, now: number, reapplied: boolean): Promise<boolean> {
  const { db } = mail;
  // A copy may hold an older restore's row. A call left over from an older one changes nothing and gets no row back.
  const ours = await db.prepare(
    `INSERT INTO email_restore (only_row, number, began_at) VALUES (1, ?1, ?2) ON CONFLICT (only_row) DO UPDATE
     SET number = ?1, began_at = CASE WHEN number = ?1 THEN began_at ELSE ?2 END, ended_at = CASE WHEN number = ?1 THEN ended_at END
     WHERE number <= ?1 RETURNING began_at, ended_at`,
  ).bind(number, now).first<{ began_at: number; ended_at: number | null }>();
  if (!ours) return false;
  if (ours.ended_at !== null) return true;
  for (const { bulk, stream } of streams(mail)) {
    const listed = await readAll(mail, "messages/outbound", stream, point - HOUR);
    if (!listed) return false;
    const sent = await Promise.all(listed.filter(isOurs).map(async ({ MessageID, ReceivedAt, To, Metadata }) =>
      ({ ...Metadata, bulk: Number(bulk), hash: await hashAddress(mail, To[0].Email), at: Date.parse(ReceivedAt), message: MessageID })));
    // D1 takes at most two million bytes in one value: https://developers.cloudflare.com/d1/platform/limits/
    for (let first = 0; first === 0 || first < sent.length; first += 1000) {
      const found = db.prepare(
        `INSERT INTO email (id, kind, bulk, about, address_hash, state, due_at, sent_at, message_id)
         SELECT value ->> 'email', value ->> 'kind', value ->> 'bulk', value ->> 'about', value ->> 'hash', 'sent', value ->> 'at', value ->> 'at', value ->> 'message'
         FROM json_each(?1) WHERE ${HOLDS("?2")} AND value ->> 'message' NOT IN (SELECT message_id FROM email WHERE message_id IS NOT NULL)
         ON CONFLICT (id) DO UPDATE SET state = 'sent', sent_at = excluded.sent_at, message_id = excluded.message_id, problem = NULL WHERE message_id IS NULL`,
      ).bind(JSON.stringify(sent.slice(first, first + 1000)), number);
      // Bounces and complaints since then have to be read again too. In one step, so nobody sees these emails without knowing that.
      // Once another run has ended this restore, this changes nothing: the end would say that all is read while a new sweep is
      // owed. An email that only this run was shown took Postmark longer than RESTORE_WAIT, which that end doesn't wait for either.
      await db.batch([found, sweepFrom(db, stream, point, number)]);
    }
  }
  if (!(await sweepBounces(mail, now)) || !reapplied || now - ours.began_at < RESTORE_WAIT) return false;
  // A newer restore may have begun while this one read, and its hold isn't ours to end. Nor is this one while another run has
  // gone back for bounces and hasn't read them yet.
  const { meta } = await db.prepare(
    `UPDATE email_restore SET ended_at = ?2 WHERE number = ?1 AND ended_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM email_sweep WHERE swept < turn AND stream IN (SELECT value FROM json_each(?3)))`,
  ).bind(number, now, JSON.stringify(streams(mail).map(({ stream }) => stream))).run();
  return meta.changes === 1;
}
