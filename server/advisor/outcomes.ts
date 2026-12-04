// Fishing friend slice 8, "how'd it go?" (G decision 2026-11-28: designed in from the start; one tap,
// stored as our own private outcome log). A trip day the friend gave a call for (get_best_bets for one
// day, behind ADVISOR_HOWD_IT_GO) is recorded per person, port and day; after that day the web chat asks
// "How'd Saturday go?" once the person opens it, with four buttons, and the answer is stored on the row.
// Only the person's own rows are ever read or written (by contact id); FORGET ME deletes them
// (contacts.ts) and the web phone link moves them (consumer.ts). Nothing here is shown to anyone else.
import {addDays} from './answers/time.ts';

/** The one-tap answers, in button order. */
export const OUTCOMES = ['good', 'slow', 'skunked', 'didnt_go'] as const;
export type Outcome = typeof OUTCOMES[number];
/** Days after the trip the question is still asked; an older unanswered trip is left alone. */
export const ASK_DAYS = 7;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[\w-]{1,64}$/;

export interface TripDay {port: string; tripDate: string; angler: string}
export interface FollowUp {id: string; trip_date: string; day: string}

/** Record one advised trip day (idempotent per person, port and day). False when the input is not one. */
export async function recordTrip(db: D1Database, contactId: string, trip: TripDay, at: string): Promise<boolean> {
  if (!ID.test(contactId) || !ID.test(trip.port) || !DATE.test(trip.tripDate) || !ID.test(trip.angler)) return false;
  const done = await db.prepare(`INSERT INTO advisor_trip_outcomes(id,contact_id,port,trip_date,angler,created_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(contact_id,port,trip_date) DO NOTHING`).bind(crypto.randomUUID(), contactId, trip.port, trip.tripDate, trip.angler, at).run();
  return done.meta.changes > 0;
}

/** The weekday of a YYYY-MM-DD date in English ("Saturday"). */
export function weekdayOf(date: string): string {
  return new Intl.DateTimeFormat('en-US', {weekday: 'long', timeZone: 'UTC'}).format(new Date(`${date}T12:00:00Z`));
}

/**
 * The question to ask now, or null: the person's most recent unanswered trip day that is over (before
 * `today`, their local date) and at most ASK_DAYS old.
 */
export async function pendingFollowUp(db: D1Database, contactId: string, today: string): Promise<FollowUp | null> {
  if (!DATE.test(today)) return null;
  const row = await db.prepare(`SELECT id,trip_date FROM advisor_trip_outcomes WHERE contact_id=? AND result IS NULL
    AND trip_date<? AND trip_date>=? ORDER BY trip_date DESC LIMIT 1`).bind(contactId, today, addDays(today, -ASK_DAYS)).first<{id: string; trip_date: string}>();
  return row ? {id: row.id, trip_date: row.trip_date, day: weekdayOf(row.trip_date)} : null;
}

/** Store the person's answer on their own unanswered row. False when the id is not theirs, already answered or the answer unknown. */
export async function recordOutcome(db: D1Database, contactId: string, id: string, result: string, at: string): Promise<boolean> {
  if (!ID.test(id) || !(OUTCOMES as readonly string[]).includes(result)) return false;
  const done = await db.prepare('UPDATE advisor_trip_outcomes SET result=?,answered_at=? WHERE id=? AND contact_id=? AND result IS NULL')
    .bind(result, at, id, contactId).run();
  return done.meta.changes > 0;
}
