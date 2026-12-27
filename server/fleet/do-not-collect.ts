// The do-not-collect list (docs/plans/charter-fleet/design.md § 5 Retention): what recognises a boat
// its owner had erased, so nothing stores it again. Every job write goes through here first
// (jobs.ts, watch.ts, activity.ts, admin/vessels.ts); the Python collectors apply the same rule from
// a copy of the list before they store or send anything (src/skippercast/fleet/do_not_collect.py,
// kept equal by tests/fixtures/fleet/do-not-collect/cases.json).
//
//   GET  /api/fleet/jobs/do-not-collect   {schema_version, keys: {<key>: [kind, subject, confirmed, others?]}, open: [{erasure_id, store, due_at, regions?}]}
//   POST /api/fleet/jobs/do-not-collect   {keys}: adds keys and boats the caller holds and the list lacks (a new number seen
//                                         beside a listed document number; the whole copy after a database restore)
//
// `confirmed`: a person has said that this number or name is only this boat's (erase.ts). An entry without it, as in an old copy of the
// list, is not confirmed, and a job cannot confirm one. Whether a row is refused does not depend on it; what an erase may delete does (`whose`).
// It is said of that boat only. `others` are the erased boats that have the same number or name too, by subject, each 1 when it was confirmed in
// that boat's own erase, else 0. What only such a number or name ties to a boat goes when all of them are confirmed (`agreed`), in every erase and sweep.
//
// An entry of the kind 'shared' refuses nothing. It is a number or name that a boat not erased had too when this one was erased: on the list it would
// refuse that boat. It only keeps the open answer, for a later erase of the other boat, and gets its real kind when it comes on the list after all.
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

export const KINDS = ['vessel', 'doc', 'reg', 'hin', 'mmsi', 'cs', 'name', 'operator', 'shared'] as const;
export type Kind = typeof KINDS[number];
export type Entry = readonly [Kind, string, boolean?, Record<string, number>?];
export type Keys = Record<string, Entry>;
/** Every erased boat that has a listed number or name, and whether it was confirmed in that boat's erase. */
export const boatsOf = (e: Entry): Record<string, boolean> => ({[e[1]]: e[2] === true, ...Object.fromEntries(Object.entries(e[3] ?? {}).map(([s, yes]) => [s, yes === 1]))});
export const agreed = (e: Entry): boolean => Object.values(boatsOf(e)).every(Boolean);
/** Two copies of an entry as one: every boat of both, no confirmation lost, and on the list when either is. */
export function joined(e: Entry, other: Entry | undefined): Entry {
  const {[e[1]]: own, ...rest} = Object.entries(other ? boatsOf(other) : {}).reduce((all, [s, yes]) => ({...all, [s]: yes || all[s] === true}), boatsOf(e));
  const kind = e[0] === 'shared' && other ? other[0] : e[0];
  return Object.keys(rest).length ? [kind, e[1], own, Object.fromEntries(Object.entries(rest).map(([s, yes]) => [s, Number(yes)]))] : [kind, e[1], own];
}
export const alike = (a: Entry, b: Entry): boolean => { const [x, y] = [a, b].map(e => JSON.stringify([e[0], Object.entries(boatsOf(e)).sort()])); return x === y; };
const STRONG: readonly Kind[] = ['vessel', 'doc', 'reg', 'hin', 'mmsi', 'cs'];
const PERMANENT: readonly Kind[] = ['doc', 'hin'];
export const OWN: readonly Kind[] = ['vessel', ...PERMANENT], NONE: ReadonlySet<string> = new Set();   // OWN: what stays with a boat for good
const KEY = /^[0-9a-f]{64}$/, SUBJECT = /^[A-Za-z0-9_-]{16,64}$/;
export const MAX_KEYS = 5000;

const plain = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
/** A value in the form its hash is taken over. */
export const normal = (kind: Kind, value: string): string => kind === 'name' ? nameNorm(value.replace(/\s*\([^()]*\)\s*$/, ''))   // "Sea Example (SH)": a report site's suffix
  : kind === 'vessel' || kind === 'operator' ? value : kind === 'mmsi' ? value.replace(/^0+/, '') : plain(value);
/** A number or a name as `whose` looks for it among those another boat has too. */
export const sign = (kind: Kind, value: string): string => `${kind} ${normal(kind, value)}`;
export const listKey = (kind: Kind, value: string): Promise<string> => sha256(`do-not-collect|${kind}|${normal(kind, value)}`);

/** What a row says about which boat it is. `more`: every further number that it holds, also a second one of a kind (a candidate's facts, a boat's facts). */
export interface Identity {more?: readonly (readonly [Kind, string])[]; vessel?: string | null; doc?: string | null; reg?: string | null; hin?: string | null; mmsi?: string | null; cs?: string | null; names?: readonly (string | null | undefined)[]}
type Row = Record<string, unknown>;
const text = (v: unknown): string | null => typeof v === 'string' && v !== '' ? v : null;

export class DoNotCollect {
  readonly keys: ReadonlyMap<string, Entry>;
  readonly #kinds = new Map<string, Set<Kind>>();   // subject -> the kinds the list has for it
  constructor(keys: Iterable<readonly [string, Entry]>) {
    this.keys = new Map(keys);
    for (const e of this.keys.values()) for (const subject of Object.keys(boatsOf(e))) this.#kinds.set(subject, (this.#kinds.get(subject) ?? new Set()).add(e[0]));
  }
  get empty(): boolean { return this.keys.size === 0; }
  /** This list and another one as one. */
  with(more: Iterable<readonly [string, Entry]>): DoNotCollect { const keys = new Map(this.keys); for (const [key, e] of more) keys.set(key, joined(e, keys.get(key))); return new DoNotCollect(keys); }

  async #entry(kind: Kind, value: string | null | undefined): Promise<Entry | null> {
    const hit = value && normal(kind, value) ? this.keys.get(await listKey(kind, value)) : undefined;
    return hit?.[0] === kind ? hit : null;
  }
  async subjectOf(kind: Kind, value: string | null | undefined): Promise<string | null> { return (await this.#entry(kind, value))?.[1] ?? null; }
  /** Every erased boat that has it. */
  async subjectsOf(kind: Kind, value: string | null | undefined): Promise<string[]> { const hit = await this.#entry(kind, value); return hit ? Object.keys(boatsOf(hit)) : []; }

  /** Whether a listed number or name proves a thing to be an erased boat's: an id, document or hull number does, any other only when a person confirmed it for every erased boat that has it. */
  async proves(kind: Kind, value: string): Promise<boolean> {
    const hit = await this.#entry(kind, value);
    return !!hit && (OWN.includes(kind) || kind === 'operator' || agreed(hit));
  }

  /** The listed boat this may be; null when it may be collected. Nothing is deleted for this answer (`whose`). */
  async refuses(who: Identity): Promise<{subject: string} | null> {
    if (this.empty) return null;
    let found: string | null = null;
    for (const kind of [...OWN, ...STRONG]) {
      const subject = await this.subjectOf(kind, who[kind as keyof Omit<Identity, 'names' | 'more'>] as string | null | undefined);
      found ??= subject;
    }
    if (found) return {subject: found};
    for (const name of who.names ?? []) {
      const subjects = await this.subjectsOf('name', name);
      if (subjects.length && !PERMANENT.some(kind => who[kind as 'doc' | 'hin'] && subjects.every(s => this.#kinds.get(s)!.has(kind)))) return {subject: subjects[0]!};
    }
    return null;
  }

  /**
   * THE ONE PLACE that says what proves a thing to be a listed boat's own. Everything in the Worker that deletes or teaches the list asks here
   * (do_not_collect.py `whose` is the same for the files on our computer). "listed", so it may go, is only:
   *   1. the boat's vessel id, document or hull number, when no second one of that kind stands beside it: these stay with a boat for good;
   *   2. its radio number, call sign or state registration, or its name with no number at all, that a person confirmed to be only this boat's
   *      (`proves`), when nothing says another boat beside it: not the row (an id, document, hull number or registration that the list lacks,
   *      or another name), and not the registry (`shared`, the signs it also gives to another boat or another name).
   * "open": only the person's word is missing. It stays, and the number is on his list. Everything else that says the boat is a "doubt": it stays
   * too, and he looks at it. Texts and fields nobody knows are not searched for another boat: that is what his word is for. Null: it says
   * nothing of the boat, or it is a namesake with an id, document or hull number of its own.
   */
  async whose(who: Identity, shared: ReadonlySet<string> = NONE): Promise<'listed' | 'open' | 'doubt' | null> {
    if (this.empty) return null;
    const names = (who.names ?? []).filter((n): n is string => !!n && !!normal('name', n)), said = [...STRONG.map(k => [k, who[k as 'doc'] ?? ''] as const), ...who.more ?? []].filter(([k, v]) => normal(k, v));
    const hits: (typeof said)[number][] = [], strangers = new Set<Kind>(), given = said.map(([k]) => k);
    for (const [kind, value] of said) if (await this.subjectOf(kind, value)) hits.push([kind, value]); else strangers.add(kind);
    const sure = OWN.filter(k => hits.some(([kind]) => kind === k)); if (sure.length) return sure.some(k => strangers.has(k)) ? 'doubt' : 'listed';
    const named = (await Promise.all(names.map(n => this.subjectsOf('name', n)))).filter(s => s.length);
    if (!hits.length && (!named.length || OWN.some(k => given.includes(k) && named.flat().every(s => this.#kinds.get(s)!.has(k))))) return null;
    const another = named.length < names.length || [...strangers].some(k => (hits.length ? [...OWN, 'reg'] : STRONG).includes(k));
    const signs = hits.length ? hits : names.map(n => ['name', n] as const);
    if (another || signs.some(([k, v]) => shared.has(sign(k, v)))) return 'doubt';
    for (const [k, v] of signs) if (await this.proves(k, v)) return 'listed';
    return 'open';
  }

  /** Whether a JSON value says a listed boat for certain: in a text of any length (found), in a number or in a key. */
  async mentions(value: unknown): Promise<boolean> {
    if (this.empty || value === null || value === undefined || typeof value === 'boolean') return false;
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) if (await this.mentions(v) || (!Array.isArray(value) && await this.mentions(k))) return true;
      return false;
    }
    if (typeof value === 'number') return /^\d{9}$/.test(String(value)) && !!await this.subjectOf('mmsi', String(value));
    return (await this.found(String(value))).some(s => s.sure);
  }

  /** Whether a name in its comparison form is listed, and whose it is. */
  async #named(plain: string): Promise<Entry | null> {
    const hit = plain ? this.keys.get(await hashed(plain)) : undefined;
    return hit?.[0] === 'name' ? hit : null;
  }

  /**
   * Every place where whole words of a text are a listed name, number or page address: `word` as it is written there, whose it is, and
   * whether that is certain. The list has hashes only, so every run of words a name may have is tried. The same rule as `found` in
   * do_not_collect.py: not certain are words that can be part of a longer name ("New Sea Example"), and one word, which can be a
   * common one. "Sea Example II" and "Sea Example Sportfishing" are another boat and a firm.
   */
  async found(text: string): Promise<Spot[]> {
    const out: Spot[] = [], pages: [number, number][] = [];
    if (this.empty) return out;
    const whole = text.trim();
    if (whole.length <= 120 && !/\s/.test(whole) && await this.subjectOf('operator', whole)) return [{word: whole, subject: (await this.subjectOf('operator', whole))!, number: true, sure: true, proof: true}];
    for (const link of text.matchAll(/https?:\/\/(?:(?!https?:\/\/)[^\s<>"'|])+/g)) for (const part of [...link[0].replace(/[).,;]+$/, '').matchAll(/[^/?&=#]+/g)].slice(2)) {
      const word = part[0].replace(/\.\w{2,5}$/, ''), name = decode(word).replace(/[-_+]/g, ' '), subject = await this.subjectOf('name', name);
      if (subject) { out.push({word, subject, number: false, sure: true, proof: await this.proves('name', name)}); pages.push([link.index + part.index, link.index + part.index + part[0].length]); }
    }
    const words = [...text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)].map(m => ({w: m[0], from: m.index, to: m.index + m[0].length})).filter(m => !pages.some(([a, b]) => a <= m.from && m.from < b));
    const cased = /\p{Ll}/u.test(text) && /\p{Lu}/u.test(text);
    /** What stands before word i when it can hold one name together: blanks, or one hyphen; else ''. */
    const gap = (i: number): string => { const between = i > 0 && i < words.length ? text.slice(words[i - 1]!.to, words[i]!.from) : ''; return /^(?:[ \t]+|[-_])$/.test(between) ? between : ''; };
    for (let i = 0, step = 1; i < words.length; i += step) {
      step = 1;
      const names = words[i]!.w.toLowerCase() === 'the' ? [] : phrases(words.map(x => x.w), i);
      for (let n = names.length; n > 0; n--) {
        const phrase = words.slice(i, i + n).map(x => x.w).join(' ').replace(/['’]s$/, ''), bare = plain(phrase);
        if (n <= 3 && bare.length >= 6 && /\d/.test(bare)) {
          let subject: string | null = null, proof = false;
          for (const kind of ['doc', 'reg', 'hin', 'cs', ...(n === 1 ? ['mmsi', 'vessel'] as const : [])] as Kind[]) { subject ??= await this.subjectOf(kind, phrase); proof ||= await this.proves(kind, phrase); }
          if (subject) { out.push({word: text.slice(words[i]!.from, words[i + n - 1]!.to).replace(/['’]s$/, ''), subject, number: true, sure: true, proof}); step = n; break; }
        }
        const hit = await this.#named(names[n - 1]!);
        if (!hit) continue;
        const subject = hit[1], proof = agreed(hit);
        const ahead = gap(i), behind = gap(i + n), before = ahead ? words[i - 1]!.w : '', after = behind ? words[i + n]!.w : '';
        const near = beside({before, ahead, after, behind, last: !gap(i + n + 1), cased});
        if (near.other) {
          out.push({word: text.slice(words[i]!.from, words[i + n]!.to), subject, number: false, sure: false, proof, other: true}); step = n + 1; break;
        }
        const said = before.toLowerCase() === 'the' && gap(i - 1) ? words[i - 2]!.w : before;   // "aboard the Halibut"
        const alone = n === 1 && !BOAT.has(said.toLowerCase()) && whole !== phrase;
        if (alone && cased && /^\p{Ll}/u.test(phrase)) break;   // a common word
        const [a, b] = [near.before ? i - 1 : i, near.after ? i + n : i + n - 1], sure = !alone && a === i && b === i + n - 1;
        out.push({word: text.slice(words[a]!.from, words[b]!.to).replace(/['’]s$/, ''), subject, number: false, sure, proof});   // not certain: with the word beside it
        step = n; break;
      }
    }
    return out;
  }
}
/** A listed boat in a text. `sure`: the words are its name or number for certain. `proof`: and that proves something (`proves`). `other`: a longer name that is another boat's or a firm's for certain. */
export interface Spot {word: string; subject: string; number: boolean; sure: boolean; proof: boolean; other?: boolean}
// Words beside a name that are not part of it, words that say a boat follows, and words that make it a firm's name (do_not_collect.py has the same).
const BESIDE = new Set('a aboard also and are as at beside board by for from has i in is it nor of off on or our out party ran the then to today trip was were when while with yesterday'.split(' '));
const BOAT = new Set('aboard boat captain capt fv mv v vessel'.split(' ')), FIRM = new Set('adventures charter charters fishing inc landing llc sportfishers sportfishing'.split(' '));
/**
 * What the words beside a listed name make of it. `ahead` and `behind`: what stands between, when that can hold one name together (blanks, or one
 * hyphen), else ''. `other`: a longer name that is another boat's or a firm's for certain. `before`, `after`: that word may be part of the name,
 * so the place is a doubt. The one rule for the hashed list (found) and for the erase, which knows the name (erase.ts finder).
 */
export function beside({before, ahead, after, behind, last, cased}: {before: string; ahead: string; after: string; behind: string; last: boolean; cased: boolean}): {other: boolean; before: boolean; after: boolean} {
  const upper = (w: string): boolean => /^\p{Lu}/u.test(w);
  const joins = (w: string, between: string): boolean => between !== '' && !/^\p{N}/u.test(w) && ('-_'.includes(between) || (!BESIDE.has(w.toLowerCase()) && !BOAT.has(w.toLowerCase()) && (upper(w) || !cased)));
  const numeral = /^(?:[ivx]+|\d+|jr)$/i.test(after) && !(/^\d+$/.test(after) && after.length > 1);
  return {other: (numeral && (last || after.length > 1)) || (FIRM.has(after.toLowerCase()) && ('-_'.includes(behind) || upper(after) || !cased)), before: joins(before, ahead), after: numeral || joins(after, behind)};
}
const MAX_NAME = 120;   // characters of a boat's name in the registry
/** The comparison form of words i, i to i+1, and so on, as far as one name may reach. */
function phrases(words: readonly string[], i: number): string[] {
  const out: string[] = [], first = Number(words[i]!.toLowerCase() === 'the');
  let before = '', length = -1;
  for (const [n, word] of words.slice(i, i + MAX_NAME).entries()) {
    length += word.length + 1;
    if (length > MAX_NAME) break;
    const w = word.replace(/['’]s$/, '');
    out.push(before + (n > first ? nameNorm('x ' + w).slice(1) : nameNorm(w)));   // a numeral at the end: "Sea Example II" is SEAEXAMPLE2
    if (n >= first) before += nameNorm(word);
  }
  return out;
}
const hashes = new Map<string, string>();   // of names tried before: the same words come again and again
async function hashed(name: string): Promise<string> {
  let key = hashes.get(name);
  if (key === undefined) { if (hashes.size > 50_000) hashes.clear(); hashes.set(name, key = await sha256(`do-not-collect|name|${name}`)); }
  return key;
}
const decode = (part: string): string => { try { return decodeURIComponent(part); } catch { return part; } };

export async function loadList(db: D1Database): Promise<DoNotCollect> {
  const rows = (await db.prepare('SELECT key,kind,subject,confirmed,others FROM fleet_do_not_collect').bind().all<{key: string; kind: Kind; subject: string; confirmed: number; others: string | null}>()).results;
  return new DoNotCollect(rows.map(({key, kind, subject, confirmed, others}): [string, Entry] => [key, others ? [kind, subject, confirmed === 1, JSON.parse(others) as Record<string, number>] : [kind, subject, confirmed === 1]]));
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

const WAS = `CASE subject WHEN excluded.subject THEN confirmed ELSE coalesce(json_extract(others,'$."'||excluded.subject||'"'),-1) END`;
/** What happens to a key the list has already: it keeps its subject, another boat goes beside it (`others`), a confirmation is added, never taken away, and a 'shared' one can get its real kind. */
export const KEEPS = `ON CONFLICT(key) DO UPDATE SET kind=CASE kind WHEN 'shared' THEN excluded.kind ELSE kind END,confirmed=CASE subject WHEN excluded.subject THEN max(confirmed,excluded.confirmed) ELSE confirmed END,
  others=CASE subject WHEN excluded.subject THEN others ELSE json_set(coalesce(others,'{}'),'$."'||excluded.subject||'"',max(${WAS},excluded.confirmed)) END
  WHERE excluded.confirmed>${WAS} OR (kind='shared' AND excluded.kind<>'shared')`;
export const addKeys = (db: D1Database, keys: Keys): D1PreparedStatement[] => Object.entries(keys).flatMap(([key, entry]) => Object.entries(boatsOf(entry)).map(([subject, yes]) =>
  db.prepare(`INSERT INTO fleet_do_not_collect(key,kind,subject,confirmed) VALUES(?,?,?,?) ${KEEPS}`).bind(key, entry[0], subject, Number(yes))));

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
    // What is learned here is erased later, so only its document or hull number teaches the list its other numbers and names, and a row in doubt
    // teaches nothing. A confirmed registration or name alone gives the id, which later batches name only, and only of a boat the registry does not have.
    const who = {...identityOf(op), vessel: null};
    if (await list.whose(who) !== 'listed') continue;
    if (await list.subjectOf('doc', who.doc) || await list.subjectOf('hin', who.hin)) Object.assign(learn, await learned(list, op, hit.subject));
    else if (text(op.id) && !await db.prepare('SELECT 1 AS x FROM fleet_vessels WHERE id=?').bind(op.id as string).first()) learn[await listKey('vessel', op.id as string)] = ['vessel', hit.subject];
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

/** POST: keys to add, [kind, subject] or, for more boats, [kind, subject, false, {<subject>: 0}]. Nothing is ever taken off the list here, and nothing confirmed. */
export async function addForJobs(env: Env, request: Request): Promise<Result> {
  const db = env.DB!;
  const raw = await body(request, 1024 * 1024) as {keys?: unknown};
  const keys = raw.keys, bad = (error: string): Result => ({status: 400, body: {error}});
  if (Object.keys(raw).some(k => k !== 'keys') || !keys || typeof keys !== 'object' || Array.isArray(keys)) return bad('keys must be an object');
  const entries = Object.entries(keys as Record<string, unknown>);
  if (entries.length > MAX_KEYS) return bad(`at most ${MAX_KEYS} keys`);
  for (const [key, v] of entries) if (!KEY.test(key) || !Array.isArray(v) || ![2, 4].includes(v.length) || !(KINDS as readonly unknown[]).includes(v[0]) || typeof v[1] !== 'string' || !SUBJECT.test(v[1])
    || (v.length === 4 && (v[2] !== false || !v[3] || typeof v[3] !== 'object' || Array.isArray(v[3]) || Object.entries(v[3]).some(([s, yes]) => !SUBJECT.test(s) || yes !== 0)))) return bad('invalid key');
  const results = [];
  for (let i = 0; i < entries.length; i += 100) results.push(...await db.batch(addKeys(db, Object.fromEntries(entries.slice(i, i + 100)) as Keys)));
  return {status: 200, body: {ok: true, added: results.reduce((n, r) => n + Number(r.meta?.changes ?? 0), 0)}};
}
