// What one Worker run may ask of the database, and what still fits it. A run may make 50 D1 queries on the free plan. The first piece of work of a run always goes, so every
// run gets further, and what doesn't fit goes on in the next one: a message of the queue (trip-queue.ts) or a page of the manual job (trips.ts).
import {emailOf} from './trip-plugs.ts';
import type {Env} from './env.ts';

export const RUN_QUERIES = 50;
/** The most each piece takes: a trip with news, each phone of someone who isn't a member, one "stopped watching", and who an owner is with his trips and rows. */
const TRIP = 10, PHONE = 4, NOTICE = 3, OWNER = 5;
/** What email adds: to each message, of which a check of one trip sends three at most, and to an owner what became of his last ones. */
const EMAIL = 6, MESSAGES = 3, SETTLED = 3;

export interface Budget {env: Env; owner: () => boolean; room: (phones: number) => boolean; notice: () => boolean; spare: (phones: number) => boolean; /** The queries it still has. */ left: () => number}
/** The same database, counting what D1 counts: each statement run alone, and each batch() as one. */
export function counted(env: Env, most = RUN_QUERIES): Budget {
  const DB = env.DB, mail = emailOf(env) ? 1 : 0; let used = 0, begun = false;
  const counting = DB && {prepare: (query: string) => { used++; return DB.prepare(query); }, batch: (list: D1PreparedStatement[]) => { used -= list.length - 1; return DB.batch(list); }} as D1Database;
  const fits = (queries: number) => !begun || used + queries <= most, begin = (queries: number) => { const goes = fits(queries); begun = true; return goes; };
  return {env: {...env, DB: counting}, owner: () => fits(OWNER + mail * SETTLED), room: phones => begin(TRIP + mail * EMAIL * MESSAGES + PHONE * phones), notice: () => begin(NOTICE + mail * EMAIL),
    spare: phones => used + 1 + PHONE * phones <= most, left: () => most - used};
}
