// Long lists, as far as one run gets. The next run goes on where this one stopped, so nothing waits for ever behind the rest.
import { mayWrite, type Billing } from "./stripe.ts";

export interface Job {
  /** Its place. A list is in this order, and a place never changes. */
  key: string | number;
  /** False if nobody answered. */
  take(): Promise<boolean>;
}
/** Null if Stripe isn't answering. */
export type List = () => Promise<Job[] | null>;

export const hasRoom = ({ room }: Billing) => room?.() ?? true;

const placeOf = ({ db }: Billing, name: string) => db.prepare("SELECT list, after FROM billing_turn WHERE name = ?").bind(name).first<{ list: number; after: string | number }>();
const keepPlace = (billing: Billing, name: string, list: number, after: string | number) =>
  billing.db.prepare(`INSERT INTO billing_turn (name, list, after) SELECT ?1, ?2, ?3 WHERE ${mayWrite(billing)} ON CONFLICT (name) DO UPDATE SET list = ?2, after = ?3`)
    .bind(name, list, after).run();

/** One silence is that job's own trouble. This many in a row mean that nobody is there, and each can take ten seconds. */
const NOBODY_THERE = 3;

/**
 * One round through all the lists, from where the last run of this name stopped. True if it got all the way round and everything
 * answered.
 */
export async function inTurn(billing: Billing, name: string, lists: List[]): Promise<boolean> {
  const last = await placeOf(billing, name);
  const first = last?.list ?? 0;
  let reached: [list: number, after: string | number] | null = null;
  let silent = 0;
  let allAnswered = true;
  const stop = async () => {
    if (reached) await keepPlace(billing, name, ...reached);
    return false;
  };
  const heard = (answered: boolean) => {
    silent = answered ? 0 : silent + 1;
    allAnswered &&= answered;
    return silent < NOBODY_THERE;
  };

  let before: Job[] = []; // The first list's part that the last run had done. It comes at the very end.
  for (let i = 0; i <= lists.length; i++) {
    if (!hasRoom(billing)) return stop();
    const at = (first + i) % lists.length;
    let jobs = i === lists.length ? before : await lists[at]!();
    if (!jobs) {
      if (!heard(false)) return stop();
      continue;
    }
    if (last && i === 0) {
      before = jobs.filter(({ key }) => key <= last.after);
      jobs = jobs.filter(({ key }) => key > last.after);
    }
    for (const { key, take } of jobs) {
      if (!hasRoom(billing)) return stop();
      const answered = await take();
      reached = [at, key];
      if (!heard(answered)) return stop();
    }
  }
  if (last) await billing.db.prepare("DELETE FROM billing_turn WHERE name = ?").bind(name).run();
  return allAnswered;
}

/**
 * Everything on the lists once, in order, over as many runs as it takes. True when all of it is done. False: call it again with the same
 * name. It goes on after the last one that was done, so one that nobody answers about is asked about again, and nothing passes it.
 */
export async function inParts(billing: Billing, name: string, lists: List[]): Promise<boolean> {
  let { list, after } = (await placeOf(billing, name)) ?? { list: 0, after: "" };
  const stop = async () => (await keepPlace(billing, name, list, after), false);
  for (; list < lists.length; list++, after = "") {
    const jobs = hasRoom(billing) && (await lists[list]!());
    if (!jobs) return stop();
    for (const { key, take } of jobs) {
      if (key <= after) continue;
      if (!hasRoom(billing) || !(await take())) return stop();
      after = key;
    }
  }
  return hasRoom(billing) || stop();
}

/** Everything on the lists from the start, for one order. False once something doesn't answer, or there is no more room. */
export async function inOrder(billing: Billing, lists: List[]): Promise<boolean> {
  for (const list of lists) {
    const jobs = await list();
    if (!jobs) return false;
    for (const { take } of jobs) if (!hasRoom(billing) || !(await take())) return false;
  }
  return true;
}
