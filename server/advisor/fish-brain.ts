// Fish Brain FB01 (specs 014 FB01, AGE-1996): today's boat/reef call for Morro Bay or Avila as one private card.
// It runs the existing get_best_bets tool for today and the reference small boat, so the card and the fishing friend
// share one scoring path (no second scorer, no model call), then turns that result into one plain decision:
//  - go: today's sea is open from this harbor, and at least one reef fish is open today in the rules table; the card
//    names today's first best bet (a public ground from the reviewed catalog, its hours and its reasons);
//  - no-go: the sea call says no (marine advisory or rough seas), with its reason;
//  - do-not-target: the rules table has rockfish and lingcod both closed today;
//  - cannot-recommend: the forecast is not usable, the alert check is old or missing, the rules table cannot be read, or
//    no reef fish is confirmed open today (no row, a row due for review): withheld, with the reason;
//  - no-call: the sea cannot be rated today, or today's fishing hours have passed.
// A veto withholds the place: only a go carries `where`. Every result is labelled early, unproven: it is a call on
// weather, rules and mapped seafloor, not a catch prediction, and never legal or navigational clearance.
// Served only to the signed-in admin (server/routes/admin.ts GET /api/admin/fish-brain/today), private, no-store.
import {getBestBets} from './tools/get_best_bets.ts';
import {bestBetGrounds as catalog} from './data/catalog.ts';
import {PORT_IDS, portName, portRegion} from './links.ts';
import {advisorSettings} from './settings.ts';
import {feedReader} from './data/feeds.ts';
import {fishBrainDoor, sharedReefLegal, type DoorPayload} from './fish-brain-door.ts';
import type {ToolContext} from './tools/tool.ts';
import type {Env} from '../env.ts';
import type {ExternalJSON} from '../types.ts';

export const FISH_BRAIN_LABEL = 'early, unproven' as const;
/** The recipe behind every card from this build: the get_best_bets scorer, today only, reference small boat. */
export const FISH_BRAIN_RECIPE = 'fb01-best-bets-today-v1';
export const FISH_BRAIN_TARGET = 'reef fish (rockfish, lingcod)';
export type FishBrainDecision = 'go' | 'no-go' | 'do-not-target' | 'cannot-recommend' | 'no-call';

const GROUNDS = (catalog as {regions: Record<string, unknown[]>}).regions;
/** The harbors the card covers: every home port whose region has reviewed best-bet grounds (Morro Bay and Avila today). */
export const FISH_BRAIN_PORTS: readonly {id: string; name: string}[] = Object.freeze([...PORT_IDS]
  .filter(id => Object.hasOwn(GROUNDS, portRegion(id) ?? ''))
  .map(id => ({id, name: portName(id) ?? id})));

/** Test seams: the feed reader and the clock (production: the published feeds and Date.now). */
export const fishBrainDeps: {feeds?: (url: string) => Promise<unknown>; now: () => number} = {now: () => Date.now()};

type Legal = {species: string; checked: string | null; closed?: string[]; double_check?: string[]};
type DayCall = {date: string; call: string; why: string[]};
type Bet = {area: string; date: string; hours: string; comfort: string; confidence_words: string; factors?: {factor: string; reading: string; effect: string; source: string}[]};
type ToolResult = {
  error?: string; note?: string; unavailable?: boolean; reason?: string; dates?: string[]; go_no_go?: DayCall[]; best_bets?: Bet[];
  legal?: Legal[]; legal_unavailable?: boolean; advisories_checked?: boolean; forecast_issued?: string | null;
  forecast_age_hours?: number | null; limitations?: string[]; bar_check?: string;
};

export interface FishBrainCard {
  label: typeof FISH_BRAIN_LABEL; recipe: string; issued_at: string; date: string | null;
  port: string; port_name: string; target: string; mode: 'private boat';
  decision: FishBrainDecision; reasons: string[];
  sea: {call: string; why: string[]} | null;
  rules: {species: string; today: 'open' | 'closed' | 'double-check'; checked: string | null}[] | null;
  where: {area: string; hours: string; comfort: string; confidence: string; factors: NonNullable<Bet['factors']>} | null;
  bar_check: string | null; forecast_issued: string | null; forecast_age_hours: number | null; advisories_checked: boolean;
  limitations: string[]; ports: readonly {id: string; name: string}[];
  /** FB02: the data door's dated inputs and missing inputs for the harbor's region (fish-brain-door.ts). */
  inputs: DoorPayload | null;
}

export const RULES_UNREAD = 'the rules table could not be read, so no reef fish is confirmed open today';
export const RULES_UNCONFIRMED = 'no reef fish is confirmed open today in the rules table: check the current CDFW rules';
export const BOTH_CLOSED = 'rockfish and lingcod are both closed today in the rules table';
export const ALERTS_UNCHECKED = 'NWS marine alerts could not be checked or the check is old';
export const NO_OPEN_BLOCK = 'the sea is open but no reef ground has an open block today';
export const SEA_OPEN = 'the sea is open from this harbor today; the place is shown only on a go';
/** Every reviewed ground name: a veto card carries none of them (only a go names a place). */
export const GROUND_NAMES: readonly string[] = Object.freeze(Object.values(GROUNDS).flat().map(g => (g as {name: string}).name));
const placeFree = (xs: readonly string[]): string[] => xs.filter(x => !GROUND_NAMES.some(name => x.includes(name)));

/** Today's status for one species from get_best_bets' legal list (one trip day). */
const todayOf = (l: Legal, date: string): 'open' | 'closed' | 'double-check' =>
  l.closed?.includes(date) ? 'closed' : l.double_check?.includes(date) || !l.checked ? 'double-check' : 'open';

/** The card for one harbor today. An unknown harbor is null (the route answers 400). */
export async function fishBrainToday(env: Env, port: string, deps = fishBrainDeps): Promise<FishBrainCard | null> {
  if (!FISH_BRAIN_PORTS.some(p => p.id === port)) return null;
  const now = deps.now();
  // FB02: the card and get_best_bets read the feeds through the data door, each feed once per card (one memo for both),
  // so the card's `inputs` (the door's answer for the harbor's region) are the very inputs behind its decision.
  const read = feedReader(deps.feeds ? {feeds: deps.feeds} : null), seen = new Map<string, Promise<ExternalJSON>>();
  const feeds = (url: string): Promise<ExternalJSON> => { let p = seen.get(url); if (!p) seen.set(url, p = read(url)); return p; };
  // get_best_bets reads env.DB (rules), deps.feeds (the published feeds unless a test injects them), now and language;
  // contact and message are only for the chat's trip record, which is off here (howdItGo false). The door and the tool
  // share one rules read (sharedReefLegal; Terra RETURN 2 at 5357459a), so a go can never come with the door's rules
  // missing or due, nor a veto with them open.
  const oneRead = sharedReefLegal();
  const ctx = {env, db: env.DB ?? null, deps: {feeds, reefRules: oneRead}, language: 'en', now,
    settings: {...advisorSettings({}), howdItGo: false}, contact: null, message: null} as unknown as ToolContext;
  const [inputs, run] = await Promise.all([fishBrainDoor(portRegion(port) ?? '', {feeds, now: () => now, db: env.DB ?? null, rules: oneRead}, port),
    getBestBets.run({port, date: 'today', angler: 'small_boat'}, ctx)]);
  const r = run.result as ToolResult;
  const date = r.dates?.[0] ?? null;
  const base = {label: FISH_BRAIN_LABEL, recipe: FISH_BRAIN_RECIPE, issued_at: new Date(now).toISOString(), date, port,
    port_name: portName(port) ?? port, target: FISH_BRAIN_TARGET, mode: 'private boat' as const, ports: FISH_BRAIN_PORTS, inputs,
    bar_check: r.bar_check ?? null, forecast_issued: r.forecast_issued ?? null, forecast_age_hours: r.forecast_age_hours ?? null,
    advisories_checked: r.advisories_checked === true, limitations: r.limitations ?? []};
  const veto = (decision: FishBrainDecision, reasons: string[], extra: Partial<FishBrainCard> = {}): FishBrainCard => {
    const kept = placeFree(reasons);
    return {...base, decision, reasons: kept.length ? kept : ['no call could be made today'], sea: null, rules: null, where: null, ...extra};
  };
  if (r.error || r.unavailable || !date) return veto('cannot-recommend', [r.error ?? r.reason ?? 'no call could be made today'].concat(r.note ? [r.note] : []));
  const day = r.go_no_go?.find(d => d.date === date) ?? null;
  const rules = r.legal ? r.legal.map(l => ({species: l.species, today: todayOf(l, date), checked: l.checked})) : null;
  // A veto withholds the place: a go sea call's why names the open grounds and their hours, so a veto card says only
  // that the sea is open (Terra RETURN 1 at 816a7cb2); any other reason naming a ground is dropped too.
  const known = {rules, sea: day ? {call: day.call, why: day.call === 'go' ? [SEA_OPEN] : placeFree(day.why)} : null};
  if (!base.advisories_checked) return veto('cannot-recommend', [ALERTS_UNCHECKED], known);
  if (!day) return veto('no-call', ['no forecast blocks are left to rate today'], known);
  if (day.call === 'day-over') return veto('no-call', day.why, known);
  if (day.call === 'no-go') return veto('no-go', day.why, known);
  if (rules && rules.length && rules.every(x => x.today === 'closed')) return veto('do-not-target', [BOTH_CLOSED], known);
  if (!rules) return veto('cannot-recommend', [RULES_UNREAD], known);
  if (!rules.some(x => x.today === 'open')) return veto('cannot-recommend', [RULES_UNCONFIRMED], known);
  if (day.call !== 'go') return veto('no-call', day.why, known);
  const bet = r.best_bets?.find(b => b.date === date);
  if (!bet) return veto('no-call', [NO_OPEN_BLOCK], known);
  const open = rules.filter(x => x.today === 'open').map(x => x.species);
  return {...base, decision: 'go', reasons: [`${open.join(' and ')} open today in the rules table`, ...day.why], rules,
    sea: {call: day.call, why: day.why},
    where: {area: bet.area, hours: bet.hours, comfort: bet.comfort, confidence: bet.confidence_words, factors: bet.factors ?? []}};
}
