// Which computer builds the forecast feeds, and the only way a release of theirs goes live.
//
// Two computers run the same program (src/skippercast/feed_host.py). Both report here every five minutes; one of them holds the lease, and only
// that one builds. It uploads a release to R2 by itself, under names nothing reads yet, and then asks for it to be made live: the Worker checks
// the request and moves the release pointer. When the holder fails, the quarter-hour timer gives the lease to the other one.
//
// Why a computer that lost the lease can never publish again, even when it lost it in the middle of a request:
//   1. commit() reads the pointer first, then checks the lease, then writes the pointer only if it is still the one it read.
//   2. A handover first changes the lease, then rewrites both pointers with the new lease number (fence), and only then is the lease `ready`.
//   So a request that passed the check before the handover finds another pointer when it writes, or it wrote before the fence, while the lease
//   was still its own. The new holder is told, and can publish, only after the fence. If R2 doesn't answer, nobody holds a ready lease.
import {db} from './http.ts';
import {hostNames} from './feed-host-auth.ts';
import {feedPlugs} from './feed-plugs.ts';
import type {Env} from './env.ts';
import type {ExternalJSON} from './types.ts';

export const PREFIXES = ['conditions', 'forecasts'] as const;
export type Prefix = typeof PREFIXES[number];
/** The file of a release that names the model run behind each of its forecasts (scripts/publish_r2.py writes it). */
export const RUNS_FILE = 'model-runs.json';
const NEEDED: Record<Prefix, string> = {conditions: 'latest.json', forecasts: 'index.json'};

const MINUTE = 60000, HOUR = 60 * MINUTE;
/** A build starts at these minutes of every hour, the same in every time zone and on the days the clocks change. */
export const SLOTS = [7, 37];
/** The slow map layers are published after the readings of the same build and take up to 45 minutes; nothing else is out in between. */
export const LAYERS_MS = HOUR;
export const SILENT_MS = 15 * MINUTE, LATE_MS = 8 * MINUTE, OLD_MS = 90 * MINUTE, PRESENT_MS = 10 * MINUTE;
/** How long one call to R2 may take. */
export const STORE_MS = 20000;

export interface Lease {holder: string; number: number; since: number; renewed_at: number; published_at: number | null; ready: number}
export interface HostRow {host: string; reported_at: number; state: string; told_at: number | null}

const say = (event: string, detail: Record<string, unknown>) => console.log(JSON.stringify({event, ...detail}));
const changed = async (statement: D1PreparedStatement): Promise<boolean> => (await statement.run()).meta.changes > 0;
export const readLease = (env: Env): Promise<Lease | null> => db(env).prepare('SELECT holder,number,since,renewed_at,published_at,ready FROM feed_lease WHERE id=1').first<Lease>();
/** The computers that have a key, with their last report. One whose key was taken away is no longer there. */
export async function readHosts(env: Env): Promise<HostRow[]> {
  const known = new Set(hostNames(env)), {results} = await db(env).prepare('SELECT host,reported_at,state,told_at FROM feed_hosts ORDER BY host').all<HostRow>();
  return results.filter(row => known.has(row.host));
}

// ---- the store ------------------------------------------------------------------------------------------------------------------------------

let storeMs = STORE_MS;
/** Tests only. */
export function setStoreLimit(ms = STORE_MS): void { storeMs = ms; }
/** One answer of R2, or an error once it is late. A write that is given up may still land; every write here depends on the pointer that was read. */
async function answered<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try { return await Promise.race([work, new Promise<never>((_, no) => { timer = setTimeout(() => no(Error('R2 did not answer in time')), storeMs); })]); }
  finally { clearTimeout(timer); work.catch(() => {}); }
}
const bucket = (env: Env): R2Bucket => { if (!env.FEEDS) throw Error('feed storage unavailable'); return env.FEEDS; };
const pointerKey = (prefix: Prefix) => `${prefix}/.r2-current.json`;
const HASH = /^[a-f0-9]{64}$/;

interface Pointer {etag: string; body: {schema_version: 1; generation: string; lease?: number}}
/** The release that is live now; null before the first one. */
async function readPointer(env: Env, prefix: Prefix): Promise<Pointer | null> {
  const object = await answered(bucket(env).get(pointerKey(prefix)));
  if (!object) return null;
  const body = await answered(object.json<ExternalJSON>());
  if (body?.schema_version !== 1 || !HASH.test(body.generation)) throw Error('Invalid feed release pointer');
  return {etag: object.etag, body};
}
/** Write the pointer if it is still the one that was read, and read it back. False: another one is there. */
async function writePointer(env: Env, prefix: Prefix, was: Pointer | null, generation: string, lease: number): Promise<boolean> {
  const text = JSON.stringify({schema_version: 1, generation, lease}), store = bucket(env);
  const put = await answered(store.put(pointerKey(prefix), text, {httpMetadata: {contentType: 'application/json', cacheControl: 'no-store'},
    onlyIf: was ? {etagMatches: was.etag} : new Headers({'If-None-Match': '*'})}));
  if (!put) return false;
  const back = await answered(store.get(pointerKey(prefix)));
  if (!back || await answered(back.text()) !== text) throw Error('The release pointer was not read back');
  return true;
}
/** The file list of a release, when it is there, unchanged and complete. */
async function readRelease(env: Env, prefix: Prefix, generation: string): Promise<Record<string, string> | null> {
  const object = await answered(bucket(env).get(`${prefix}/.r2-releases/${generation}.json`));
  if (!object) return null;
  const bytes = await answered(object.arrayBuffer()), sum = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
  if (sum !== generation) return null;
  const list: ExternalJSON = JSON.parse(new TextDecoder().decode(bytes)), files = list?.schema_version === 1 ? list.files : null;
  return files && typeof files === 'object' && !Array.isArray(files) && Object.values(files).every(sha => typeof sha === 'string' && HASH.test(sha)) ? files : null;
}
type Runs = Record<string, number>;
/** Which model run is behind each forecast of a release, epoch seconds; null when the release doesn't say. */
async function readRuns(env: Env, prefix: Prefix, files: Record<string, string>): Promise<Runs | null> {
  const sha = Object.hasOwn(files, RUNS_FILE) ? files[RUNS_FILE] : null, object = sha ? await answered(bucket(env).get(`${prefix}/.r2-objects/${sha}`)) : null;
  const runs = object ? (await answered(object.json<ExternalJSON>()))?.runs : null;
  return runs && typeof runs === 'object' && !Array.isArray(runs) && Object.values(runs).every(Number.isFinite) ? runs : null;
}
/** The first forecast whose run in `next` is older than the live one, or that is gone. A live run from the future is a mistake and holds nothing back. */
export function olderRun(live: Runs, next: Runs, now: number): string | null {
  const name = (run: number | undefined) => run === undefined ? 'none' : new Date(run * 1000).toISOString();
  for (const [model, run] of Object.entries(live)) {
    if (run * 1000 > now + HOUR) continue;
    const mine = Object.hasOwn(next, model) ? next[model] : undefined;
    if (mine === undefined || mine < run) return `${model}: ${name(mine)}, live ${name(run)}`;
  }
  return null;
}

// ---- the lease ------------------------------------------------------------------------------------------------------------------------------

/** Write the lease number into both pointers, then mark the lease ready. False: not done, and the next report or timer tries again. */
async function fence(env: Env, number: number): Promise<boolean> {
  try {
    for (const prefix of PREFIXES) for (let tries = 0; ; tries++) {
      const was = await readPointer(env, prefix), at = was?.body.lease ?? 0;
      if (!was || at === number) break;
      // Higher than ours: a newer handover is ahead of us, or the database was put back to an earlier day. Only then this statement finds our number.
      if (at > number) { await db(env).prepare('UPDATE feed_lease SET number=? WHERE id=1 AND number=? AND ready=0').bind(at + 1, number).run(); return false; }
      if (await writePointer(env, prefix, was, was.body.generation, number)) break;
      if (tries === 3) return false;
    }
  } catch (error) { console.error('Feed lease not ready yet', {reason: String((error as Error).message).slice(0, 200)}); return false; }
  return changed(db(env).prepare('UPDATE feed_lease SET ready=1 WHERE id=1 AND number=?').bind(number));
}

export interface ReportAnswer {holder: boolean; lease: number | null}
/** A report of one computer: noted, its lease renewed if it holds it, taken if nobody ever did. The answer says whether it may build. */
export async function report(env: Env, host: string, state: string, now: number): Promise<ReportAnswer> {
  const DB = db(env);
  await DB.prepare('INSERT INTO feed_hosts(host,reported_at,state) VALUES(?,?,?) ON CONFLICT(host) DO UPDATE SET reported_at=excluded.reported_at,state=excluded.state,told_at=NULL').bind(host, now, state).run();
  if (!await changed(DB.prepare('UPDATE feed_lease SET renewed_at=? WHERE id=1 AND holder=?').bind(now, host)))
    await DB.prepare('INSERT INTO feed_lease(id,holder,number,since,renewed_at) VALUES(1,?,1,?,?) ON CONFLICT(id) DO NOTHING').bind(host, now, now).run();
  let lease = await readLease(env);
  if (lease?.holder === host && !lease.ready) { await fence(env, lease.number); lease = await readLease(env); }
  return lease?.holder === host && lease.ready ? {holder: true, lease: lease.number} : {holder: false, lease: null};
}

export type Refusal = 'lease' | 'moved' | 'list' | 'older';
export interface Release {prefix: Prefix; /** The release to make live. */ generation: string; /** The one it was built on; '' for none. */ base: string; lease: number}
/** Make an uploaded release live. Throws when the store or the database doesn't answer: the caller then doesn't know, and looks at what is live. */
export async function commit(env: Env, host: string, {prefix, generation, base, lease}: Release, now: number): Promise<{ok: true} | {ok: false; why: Refusal; detail?: string}> {
  const refuse = (why: Refusal, detail?: string) => { console.warn(JSON.stringify({event: 'feed_release_refused', host, prefix, generation, lease, why, detail})); return {ok: false as const, why, ...(detail ? {detail} : {})}; };
  // Before the lease is checked, never after: see the top of this file.
  const was = await readPointer(env, prefix);
  if (!await changed(db(env).prepare('UPDATE feed_lease SET renewed_at=? WHERE id=1 AND holder=? AND number=? AND ready=1').bind(now, host, lease))) return refuse('lease');
  if (was?.body.generation !== generation) {
    // Something else went live since this build began: an earlier request of the same computer that was slow, or a rollback by hand.
    if ((was?.body.generation ?? '') !== base) return refuse('moved');
    const files = await readRelease(env, prefix, generation), runs = files && Object.hasOwn(files, NEEDED[prefix]) ? await readRuns(env, prefix, files) : null;
    if (!runs) return refuse('list');
    const live = was && await readRelease(env, prefix, was.body.generation), before = live && await readRuns(env, prefix, live);
    const older = before && olderRun(before, runs, now);
    if (older) return refuse('older', older);
    if (!await writePointer(env, prefix, was, generation, lease)) return refuse('moved');
  }
  if (prefix === 'conditions') await db(env).prepare('UPDATE feed_lease SET published_at=? WHERE id=1 AND number=?').bind(now, lease).run();
  say('feed_release', {host, prefix, generation, lease});
  return {ok: true};
}

/** How many builds should have been published by `now` and were not, counted from `last`. */
export function missedBuilds(last: number, now: number): number {
  let missed = 0;
  for (let hour = Math.floor(last / HOUR) * HOUR; hour <= now; hour += HOUR) for (const minute of SLOTS) { const slot = hour + minute * MINUTE; if (slot > last && slot + LATE_MS <= now) missed++; }
  return missed;
}

export type Reason = 'silent' | 'missed builds' | 'old feed';
/** Whether the lease goes to another computer now, and to which. A new holder is judged from the moment it got the lease, so nothing swings back. */
export function decide(lease: Lease, hosts: readonly HostRow[], feedAt: number, now: number): {to: string; why: Reason} | null {
  const last = Math.max(lease.since, lease.published_at ?? 0), missed = missedBuilds(last, now);
  const why: Reason | null = missed >= 1 && now - lease.renewed_at >= SILENT_MS ? 'silent' : missed >= 2 && now - last >= LAYERS_MS ? 'missed builds'
    : now - Math.max(lease.since, Number.isFinite(feedAt) ? feedAt : 0) > OLD_MS ? 'old feed' : null;
  const other = hosts.filter(row => row.host !== lease.holder && now - row.reported_at <= PRESENT_MS).sort((a, b) => b.reported_at - a.reported_at)[0];
  return why && other ? {to: other.host, why} : null;
}

const ANY_TIME = Number.MAX_SAFE_INTEGER;  // D1 turns Infinity into null
/** Give the lease to `to`, unless something happened since it was read: another handover, a publication, a report after `quietSince`, or `to` fell silent. */
async function handOver(env: Env, lease: Lease, to: string, now: number, quietSince: number): Promise<boolean> {
  const moved = await changed(db(env).prepare(`UPDATE feed_lease SET holder=?,number=number+1,since=?,renewed_at=?,ready=0
    WHERE id=1 AND number=? AND renewed_at<=? AND published_at IS ? AND EXISTS (SELECT 1 FROM feed_hosts WHERE host=? AND reported_at>=?)`)
    .bind(to, now, now, lease.number, quietSince, lease.published_at, to, now - PRESENT_MS));
  if (moved) await fence(env, lease.number + 1);
  return moved;
}

/** An admin gives the lease to a computer that is there. `number`: the lease he saw. */
export async function moveLease(env: Env, to: string, number: number, now: number): Promise<'moved' | 'changed' | 'holder' | 'silent'> {
  const lease = await readLease(env), row = (await readHosts(env)).find(host => host.host === to);
  if (!row || now - row.reported_at > PRESENT_MS) return 'silent';
  if (!lease || lease.number !== number) return 'changed';
  if (lease.holder === to) return 'holder';
  if (!await handOver(env, lease, to, now, ANY_TIME)) return 'changed';
  say('feed_lease', {to, from: lease.holder, lease: number + 1, why: 'admin'});
  return 'moved';
}

/** Tell of every computer that has been silent for a quarter hour, once for each silence. */
async function tellSilence(env: Env, hosts: readonly HostRow[], now: number): Promise<void> {
  const tell = feedPlugs.tellGraham;
  if (tell) for (const {host, reported_at, told_at} of hosts) {
    if (told_at !== null || now - reported_at < SILENT_MS) continue;
    if (!await changed(db(env).prepare('UPDATE feed_hosts SET told_at=? WHERE host=? AND reported_at=? AND told_at IS NULL').bind(now, host, reported_at))) continue;
    try { await tell(env, {at: reported_at, words: `The forecast computer "${host}" has not reported for ${Math.round((now - reported_at) / MINUTE)} minutes.`}); }
    catch (error) {
      console.error('The silence of a forecast computer was not told', {reason: String((error as Error).message).slice(0, 200)});
      await db(env).prepare('UPDATE feed_hosts SET told_at=NULL WHERE host=? AND told_at=?').bind(host, now).run();
    }
  }
}

/** Every quarter hour: finish a handover that R2 held up, tell of a silent computer, and move the lease when its holder fails. `feedAt`: when the live feed was built. */
export async function feedHostTimer(env: Env, feedAt: number, now: number): Promise<string> {
  if (!hostNames(env).length || !env.DB) return 'off';
  const hosts = await readHosts(env), lease = await readLease(env);
  await tellSilence(env, hosts, now);
  if (!lease) return 'no holder';
  const next = decide(lease, hosts, feedAt, now);
  if (!next) return lease.ready || await fence(env, lease.number) ? 'none' : 'not ready';
  if (!await handOver(env, lease, next.to, now, next.why === 'silent' ? now - SILENT_MS : ANY_TIME)) return 'none';
  console.warn(JSON.stringify({event: 'feed_lease', to: next.to, from: lease.holder, lease: lease.number + 1, why: next.why}));
  return 'handover: ' + next.why;
}
