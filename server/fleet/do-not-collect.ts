// The do-not-collect list (docs/plans/charter-fleet/design.md § 5 Retention): what recognises a boat
// its owner had erased, so nothing stores it again. Every job write goes through here first
// (jobs.ts, watch.ts, activity.ts, admin/vessels.ts); the Python collectors apply the same rule from
// a copy of the list before they store or send anything (src/skippercast/fleet/do_not_collect.py,
// kept equal by tests/fixtures/fleet/do-not-collect/cases.json).
//
//   GET  /api/fleet/jobs/do-not-collect   {schema_version, keys: {<key>: [kind, subject]}, open: [{erasure_id, store, due_at, regions?}]}
//   POST /api/fleet/jobs/do-not-collect   {keys}: adds keys the caller holds and the list lacks (a new number seen
//                                         beside a listed document number; the whole copy after a database restore)
//
// The list holds hashes only. A nine-digit number can be found from its hash by trying them all, so
// the list is private like the registry: job identities and admins only, never a public file.
//
// The rule. A listed vessel id, document number, state registration, hull id, MMSI or call sign refuses
// the row. A listed name alone refuses it too, unless the row carries a document number or hull id and
// the listed boat has one on the list as well: then it is another boat with the same name. A watch row that
// is already matched to another registry vessel is that vessel's, whatever name it sends.
import {body} from '../http.ts';
import {sha256} from '../advisor/ids.ts';
import {nameNorm} from './pairing.ts';
import type {Env} from '../env.ts';

export const KINDS = ['vessel', 'doc', 'reg', 'hin', 'mmsi', 'cs', 'name', 'operator'] as const;
export type Kind = typeof KINDS[number];
export type Keys = Record<string, [Kind, string]>;
const STRONG: readonly Kind[] = ['vessel', 'doc', 'reg', 'hin', 'mmsi', 'cs'];
const DOCUMENTED: readonly Kind[] = ['doc', 'reg', 'hin'];
const PERMANENT: readonly Kind[] = ['doc', 'hin'];
const KEY = /^[0-9a-f]{64}$/, SUBJECT = /^[A-Za-z0-9_-]{16,64}$/;
export const MAX_KEYS = 5000;

const plain = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
/** A value in the form its hash is taken over. */
export const normal = (kind: Kind, value: string): string => kind === 'name' ? nameNorm(value.replace(/\s*\([^()]*\)\s*$/, ''))   // "Sea Example (SH)": a report site's suffix
  : kind === 'vessel' || kind === 'operator' ? value : kind === 'mmsi' ? value.replace(/^0+/, '') : plain(value);
export const listKey = (kind: Kind, value: string): Promise<string> => sha256(`do-not-collect|${kind}|${normal(kind, value)}`);

/** What a row says about which boat it is. */
export interface Identity {vessel?: string | null; doc?: string | null; reg?: string | null; hin?: string | null; mmsi?: string | null; cs?: string | null; names?: readonly (string | null | undefined)[]}
type Row = Record<string, unknown>;
const text = (v: unknown): string | null => typeof v === 'string' && v !== '' ? v : null;

export class DoNotCollect {
  readonly keys: ReadonlyMap<string, readonly [Kind, string]>;
  readonly #kinds = new Map<string, Set<Kind>>();   // subject -> the kinds the list has for it
  constructor(keys: Iterable<readonly [string, readonly [Kind, string]]>) {
    this.keys = new Map(keys);
    for (const [kind, subject] of this.keys.values()) this.#kinds.set(subject, (this.#kinds.get(subject) ?? new Set()).add(kind));
  }
  get empty(): boolean { return this.keys.size === 0; }

  async subjectOf(kind: Kind, value: string | null | undefined): Promise<string | null> {
    if (!value || !normal(kind, value)) return null;
    const hit = this.keys.get(await listKey(kind, value));
    return hit && hit[0] === kind ? hit[1] : null;
  }

  /** The listed boat this is, and whether a documented number says so; null when it may be collected. */
  async refuses(who: Identity): Promise<{subject: string; documented: boolean} | null> {
    if (this.empty) return null;
    let found: string | null = null;
    for (const kind of [...DOCUMENTED, ...STRONG]) {
      const subject = await this.subjectOf(kind, who[kind as keyof Omit<Identity, 'names'>] as string | null | undefined);
      if (subject && DOCUMENTED.includes(kind)) return {subject, documented: true};
      found ??= subject;
    }
    if (found) return {subject: found, documented: false};
    for (const name of who.names ?? []) {
      const subject = await this.subjectOf('name', name);
      if (subject && !PERMANENT.some(kind => who[kind as 'doc' | 'hin'] && this.#kinds.get(subject)!.has(kind))) return {subject, documented: false};
    }
    return null;
  }

  /** True when a JSON value holds a listed id, name or number in any text or number, or a listed boat's page address. */
  async mentions(value: unknown): Promise<boolean> {
    if (this.empty || value === null || value === undefined || typeof value === 'boolean') return false;
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) if (await this.mentions(v) || (!Array.isArray(value) && await this.mentions(k))) return true;
      return false;
    }
    const s = String(value);
    if (typeof value === 'number') return /^\d{9}$/.test(s) && !!await this.subjectOf('mmsi', s);
    if (s.length > 2048 || !s) return false;
    if (/^https?:\/\//.test(s)) {
      const path = s.replace(/^https?:\/\/[^/]*/, '').split(/[/?&=#]/);
      for (const part of path) if (part && await this.subjectOf('name', decode(part).replace(/\.\w{2,5}$/, '').replace(/[-_+]/g, ' '))) return true;
      return false;
    }
    if (s.length > 120) return false;
    const kinds: Kind[] = /^[0-9a-f]{32}$/.test(s) ? ['vessel'] : /^[A-Za-z0-9 .-]{3,24}$/.test(s) && /\d/.test(s) ? ['doc', 'reg', 'hin', 'mmsi', 'cs', 'name'] : ['name'];
    for (const kind of kinds) if (await this.subjectOf(kind, kind === 'name' ? s.replace(/^[a-z0-9]+(-[a-z0-9]+)+$/, slug => slug.replace(/-/g, ' ')) : s)) return true;
    return false;
  }

  /** A JSON value with `gone` in the place of every text, number or key that mentions a listed boat. */
  async without(value: unknown, gone: string): Promise<unknown> {
    if (Array.isArray(value)) return Promise.all(value.map(v => this.without(v, gone)));
    if (value && typeof value === 'object') return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([k, v]) => [await this.mentions(k) ? gone : k, await this.without(v, gone)])));
    return await this.mentions(value) ? gone : value;
  }
}
const decode = (part: string): string => { try { return decodeURIComponent(part); } catch { return part; } };

export async function loadList(db: D1Database): Promise<DoNotCollect> {
  const rows = (await db.prepare('SELECT key,kind,subject FROM fleet_do_not_collect').bind().all<{key: string; kind: Kind; subject: string}>()).results;
  return new DoNotCollect(rows.map(r => [r.key, [r.kind, r.subject]] as const));
}

const identityOf = (op: Row): Identity => ({vessel: text(op.id), doc: text(op.uscg_doc), reg: text(op.state_reg), hin: text(op.hull_id), mmsi: text(op.mmsi), cs: text(op.call_sign),
  names: [text(op.name), text(op.name_norm)]});

/** Keys that say a new thing about a listed boat: a row that carries its documented number also shows its new id, name, MMSI or call sign. */
async function learned(list: DoNotCollect, op: Row, subject: string): Promise<Keys> {
  const out: Keys = {}, who = identityOf(op);
  for (const [kind, value] of [['vessel', who.vessel], ['doc', who.doc], ['reg', who.reg], ['hin', who.hin], ['mmsi', who.mmsi], ['cs', who.cs], ['name', who.names![0]]] as const) {
    if (!value || !normal(kind, value)) continue;
    const key = await listKey(kind, value);
    if (!list.keys.has(key)) out[key] = [kind, subject];
  }
  return out;
}

export const addKeys = (db: D1Database, keys: Keys): D1PreparedStatement[] => Object.entries(keys).map(([key, [kind, subject]]) =>
  db.prepare('INSERT INTO fleet_do_not_collect(key,kind,subject) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING').bind(key, kind, subject));

export interface Screened {ops: unknown[]; index: number[]; refused: number}
/**
 * The registry operations that may be stored, each with its index in the request. A refused vessel takes its facts,
 * aliases, offerings, departures and changes with it; an operation about another boat that names a listed one goes too.
 * An operator that was erased with its only boat comes back only as a missing link, never as a row.
 */
export async function screenOps(db: D1Database, ops: readonly unknown[], list?: DoNotCollect): Promise<Screened> {
  list ??= await loadList(db);
  if (list.empty) return {ops: [...ops], index: ops.map((_, i) => i), refused: 0};
  const gone = new Set<string>(), learn: Keys = {}, out: Screened = {ops: [], index: [], refused: 0};
  const row = (raw: unknown): Row => raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Row : {};
  for (const raw of ops) {
    const op = row(raw);
    if (op.op !== 'vessel.upsert') continue;
    const hit = await list.refuses(identityOf(op));
    if (!hit) continue;
    if (text(op.id)) gone.add(op.id as string);
    if (hit.documented) Object.assign(learn, await learned(list, op, hit.subject));
    else if (text(op.id)) learn[await listKey('vessel', op.id as string)] = ['vessel', hit.subject];   // later batches name only the id
  }
  for (const [i, raw] of ops.entries()) {
    const op = row(raw), vessel = text(op.op === 'vessel.upsert' ? op.id : op.op === 'review.open' ? op.subject_id : op.vessel_id);
    let refuse = !!vessel && (gone.has(vessel) || !!await list.subjectOf('vessel', vessel));
    if (!refuse && op.op === 'operator.upsert') refuse = !!await list.subjectOf('operator', text(op.id));
    if (!refuse && ['fact.upsert', 'alias.upsert', 'review.open', 'change.record'].includes(op.op as string))
      refuse = await list.mentions([op.value_json, op.source_url, op.alias, op.alias_norm, op.candidate_json, op.proposal_json, op.before_json, op.after_json]);
    if (refuse) { out.refused++; continue; }
    out.index.push(i);
    out.ops.push(op.op === 'vessel.upsert' && await list.subjectOf('operator', text(op.operator_id)) ? {...op, operator_id: null}
      : op.op === 'run.record' && await list.mentions([op.counts_json, op.error]) ? {...op, counts_json: null, error: null} : raw);
  }
  const statements = addKeys(db, learn);
  if (statements.length) await db.batch(statements);
  return out;
}

type Result = {status: number; body: Record<string, unknown>};
/** GET: the whole list and the erasures still waiting for a store the box or a person has to clear. */
export async function listForJobs(db: D1Database): Promise<Result> {
  const [list, open] = await Promise.all([loadList(db), db.prepare(`SELECT erasure_id,store,due_at,CASE WHEN store LIKE 'box-%' THEN json_extract(detail_json,'$.regions') END AS regions FROM fleet_erasure_jobs WHERE done_at IS NULL ORDER BY due_at,erasure_id,store`)
    .all<{erasure_id: string; store: string; due_at: string; regions: string | null}>()]);
  return {status: 200, body: {schema_version: 1, keys: Object.fromEntries(list.keys), open: open.results.map(({regions, ...job}) => ({...job, ...(regions ? {regions: JSON.parse(regions) as string[]} : {})}))}};
}

/** POST: keys to add. Nothing is ever taken off the list here. */
export async function addForJobs(env: Env, request: Request): Promise<Result> {
  const db = env.DB!;
  const raw = await body(request, 1024 * 1024) as {keys?: unknown};
  const keys = raw.keys, bad = (error: string): Result => ({status: 400, body: {error}});
  if (Object.keys(raw).some(k => k !== 'keys') || !keys || typeof keys !== 'object' || Array.isArray(keys)) return bad('keys must be an object');
  const entries = Object.entries(keys as Record<string, unknown>);
  if (entries.length > MAX_KEYS) return bad(`at most ${MAX_KEYS} keys`);
  for (const [key, v] of entries) if (!KEY.test(key) || !Array.isArray(v) || v.length !== 2 || !(KINDS as readonly unknown[]).includes(v[0]) || typeof v[1] !== 'string' || !SUBJECT.test(v[1])) return bad('invalid key');
  const results = [];
  for (let i = 0; i < entries.length; i += 100) results.push(...await db.batch(addKeys(db, Object.fromEntries(entries.slice(i, i + 100)) as Keys)));
  return {status: 200, body: {ok: true, added: results.reduce((n, r) => n + Number(r.meta?.changes ?? 0), 0)}};
}
