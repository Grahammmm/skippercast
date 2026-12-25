// Long lists, as far as one run gets. The next run goes on where this one stopped, so nothing waits for ever behind the rest.
import type { Billing } from "./stripe.ts";

export interface Job {
  /** Its place. A list is in this order, and a place never changes. */
  key: string | number;
  /** False if nobody answered. */
  take(): Promise<boolean>;
}
/** Null if Stripe isn't answering. */
export type List = () => Promise<Job[] | null>;

/** A restore starts again each time it is called, so stopping it early would only mean that it never ends. */
export const hasRoom = ({ room, run }: Billing) => run !== undefined || (room?.() ?? true);

/** One silence is that job's own trouble. This many in a row mean that nobody is there, and each can take ten seconds. */
const NOBODY_THERE = 3;

/**
 * One round through all the lists, from where the last run of this name stopped. True if it got all the way round and everything
 * answered.
 */
export async function inTurn(billing: Billing, name: string, lists: List[]): Promise<boolean> {
  const last = await billing.db.prepare("SELECT list, after FROM billing_turn WHERE name = ?").bind(name).first<{ list: number; after: string | number }>();
  const first = last?.list ?? 0;
  let reached: [list: number, after: string | number] | null = null;
  let silent = 0;
  let allAnswered = true;
  const stop = async () => {
    if (reached) {
      await billing.db.prepare("INSERT INTO billing_turn (name, list, after) VALUES (?1, ?2, ?3) ON CONFLICT (name) DO UPDATE SET list = ?2, after = ?3").bind(name, ...reached).run();
    }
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

/** Everything on the lists from the start, for one order or after a restore. False once something doesn't answer, or an order's run has no more room. */
export async function inOrder(billing: Billing, lists: List[]): Promise<boolean> {
  for (const list of lists) {
    const jobs = await list();
    if (!jobs) return false;
    for (const { take } of jobs) if (!hasRoom(billing) || !(await take())) return false;
  }
  return true;
}
