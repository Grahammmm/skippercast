// The removal log: what people took back, kept outside the databases, so putting one back to last night can't lose it.
import type { R2Bucket, R2Objects } from "@cloudflare/workers-types";

/** Private. Nothing public is ever put in it. */
export const REMOVAL_BUCKET = "bp-removals";
/** The oldest copy we could restore is 365 days old. `wrangler r2 bucket lifecycle set bp-removals --file` takes this. */
export const REMOVAL_LIFECYCLE = {
  rules: [{
    id: "all-400-days", enabled: true, conditions: { prefix: "" },
    deleteObjectsTransition: { condition: { type: "Age", maxAge: 400 * 24 * 60 * 60 } },
  }],
};

const KINDS = ["texts", "email", "person", "contact", "erase"] as const;
export type Kind = (typeof KINDS)[number];
export interface Removal {
  /** Whose records: a client's id, "core" or "skippercast". */
  where: string;
  kind: Kind;
  /** A keyed hash, or an id of ours. Never a phone number, an address or a name. */
  who: string;
  /** "in" when they came back. An erasure has no "in". */
  change: "out" | "in";
  /** When it happened, in milliseconds. */
  at: number;
}

/** Clocks differ, and a caller's own change comes a little after its note. */
const SLACK = 5 * 60_000;
const TRIES = 3;
/**
 * The bucket takes one write a second for one name, so a second try has to come later than that.
 * https://developers.cloudflare.com/r2/platform/limits/
 */
const TRY_LASTS = 1500;

const isWhere = (where: string) => /^[a-z][a-z0-9-]{1,40}$/.test(where);
/** Without a letter, `who` could be a phone number. */
const isGood = ({ where, kind, who, change, at }: Removal, noted: number) =>
  isWhere(where) && KINDS.includes(kind) && /^(?=.*[a-z])[\w:-]{1,200}$/i.test(who) &&
  (change === "out" || (change === "in" && kind !== "erase")) && Number.isInteger(at) && at <= noted + SLACK;

/**
 * The name says it all, so listing is enough. It is sorted by when the event was noted, not by when it happened: one noted an
 * hour late is missing from a copy made within that hour, and a restore of that copy lists only from the copy's time on.
 */
const nameOf = ({ where, kind, who, change, at }: Removal, noted: number) =>
  [where, new Date(noted).toISOString(), kind, who, change, at].join("/");

function read(name: string): Removal {
  const [where, noted, kind, who, change, at] = name.split("/");
  const removal = { where, kind, who, change, at: Number(at) } as Removal;
  const time = Date.parse(noted ?? "");
  if (!isGood(removal, time) || nameOf(removal, time) !== name) throw new Error("the removal log holds something that isn't a removal");
  return removal;
}

/**
 * Call it before your own change, and make that change whatever it says. Raise a card if it says anything but "noted".
 *
 * It never throws. "no answer" comes after 4.5 seconds without the bucket; "refused" is a mistake in the call. If your change
 * is made again more than a few minutes later, note it again too: the same event noted twice is still one.
 */
export async function noteRemoval(bucket: R2Bucket, removal: Removal): Promise<"noted" | "refused" | "no answer"> {
  const now = Date.now();
  if (!isGood(removal, now)) return "refused";
  const put = async () => !!(await bucket.put(nameOf(removal, now), ""));
  for (let tried = 0; tried < TRIES; tried++) {
    const over = new Promise<false>((end) => setTimeout(end, TRY_LASTS, false));
    // One that fails at once waits out its time too.
    if (await Promise.race([put().catch(() => over), over])) return "noted";
  }
  return "no answer";
}

/** Makes one change again. It may be called twice. An "in" noted late can be older than an "out" the copy holds, so compare `at`. */
export type Apply = (who: string, change: Removal["change"], at: number) => Promise<void>;

/**
 * Step 4 of every restore, for one `where`: makes the last change to each person noted since the restore point again, the
 * oldest first. It throws before the first of them if it can't read the list to its end, or finds something it can't read or
 * that `apply` has no function for. After any error nothing may be sent; call it again from the start.
 */
export async function reapply(bucket: R2Bucket, where: string, since: number, apply: Partial<Record<Kind, Apply>>, pageSize = 1000): Promise<void> {
  if (!isWhere(where)) throw new Error("that isn't a client's id, core or skippercast");
  const startAfter = `${where}/${new Date(since - SLACK).toISOString()}`;
  const last = new Map<string, Removal>();
  let page: R2Objects | undefined;
  do {
    page = await bucket.list({ prefix: `${where}/`, limit: pageSize, ...(page?.truncated ? { cursor: page.cursor } : { startAfter }) });
    for (const { key } of page.objects) {
      const removal = read(key);
      if (!apply[removal.kind]) throw new Error(`nothing here can reapply "${removal.kind}"`);
      const person = `${removal.kind}/${removal.who}`;
      const { at = -Infinity } = last.get(person) ?? {};
      if (removal.at > at || (removal.at === at && removal.change === "out")) last.set(person, removal);
    }
  } while (page.truncated);
  for (const { kind, who, change, at } of [...last.values()].sort((a, b) => a.at - b.at)) await apply[kind]!(who, change, at);
}
