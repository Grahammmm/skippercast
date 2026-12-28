// Fish ID for anglers (docs/plans/text-advisor/06-angler-answers.md § Fish ID,
// ID-1, ID-2, ID-3; 07 § thresholds): vision's identifyFish, then one of three
// reply shapes composed here from catalog/advisor/strings.json, with no model
// call:
//
//   high   (>= 0.85)  "That's a {label}. {cue}."                   then the rules (Spanish cues: lookalikes.json cues_es, TA-A6)
//   medium (>= 0.6)   "Looks like a {label}, could be a {second}:   then the rules, and
//                      check for {cue} ({label}) or {cue} ({second})."  "If it's a {second}: ..." when they differ
//   ask    (else, or needs_better_photo)
//                     "Not sure from this one. {reason}: can you send a side-on shot with the fins spread?"
//
// Any candidate of a must-release species (catalog/advisor/protected.json:
// yelloweye, cowcod, bronzespotted) at confidence >= 0.3 adds the release line,
// whatever the band (decideProtected; 06 now says ">= 0.3", not "any
// confidence"). Rules come only from the rules table (answers/rules.ts); a stale
// row is never quoted with numbers, only "due for review: double-check" and the
// rules link. The photo stays private; the AC-1 share offer is added by the
// caller (fishid is shared by the engine's media path and identify_fish).
import {decideFishBand, decideProtected, THRESHOLDS} from '../vision/index.ts';
import type {FishId, FishBand} from '../vision/index.ts';
import {PROTECTED, speciesCues, speciesName, canonicalSpecies} from '../vision/species.ts';
import type {ProtectedSpecies} from '../vision/species.ts';
import {boatSeasonGap, gearBan, gearBansAt, closedOn, closedWindow, expired, lapsedWith, lookupGateRules, sharedClosure} from './rules.ts';
import type {Rule} from './rules.ts';
import {photoNotes} from './dated-rules.ts';
import {inSeason, isDate, isSubRule} from '../score/legal.ts';
import {localDate, pacificMinute} from './time.ts';
import {t} from '../strings.ts';
import type {StringKey} from '../strings.ts';
import {speciesSynonyms as synonyms} from '../data/catalog.ts';
import {contactRegion} from './resolve.ts';
import {imageOf} from '../intake/reports.ts';
import {MediaTooLarge} from '../vision/index.ts';
import type {VisionChain} from '../vision/index.ts';
import {advisorLog} from '../log.ts';
import type {Env} from '../../env.ts';
import type {AdvisorContactRow, AdvisorSettings, Language} from '../types.ts';

/** The stored photo a fish ID reads (an advisor_media row's columns). */
export interface MediaInput {id: string; mime: string; width: number | null; height: number | null; r2_key: string; orientation?: number | null}

export type {FishBand} from '../vision/index.ts';

/** The rule facts a reply quotes (null fields are left out of the text). */
export interface RuleSummary {
  species_key: string; label: string; applies_as: 'species' | 'group'; stale: boolean;
  size_min_in: number | null; size_max_in: number | null; bag_limit: number | null; season_open: string | null; season_close: string | null;
  depth_limit_ft: number | null; source_name: string; source_url: string; checked: string;
  /**
   * A closed window the row names only in words (rules.ts closedWindow), whether it is boat-only, and the fish it covers
   * (the row's label, e.g. "Nearshore rockfish, cabezon, greenlings"), so a reply never widens a limited closure.
   */
  closed_from?: string | null; closed_to?: string | null; closed_boat?: boolean; closed_scope?: string;
  /** Where the closure is written and when that was checked, when it is another row's (rules.ts sharedClosure). */
  closed_source?: RuleSource;
  /** Gear bans in force beside the season ("Crab trap prohibition until 8:01 a.m. Jan 2, 2027"), each with its own source. */
  gear?: readonly (RuleSource & {label: string})[];
}
export interface RuleSource {name: string; url: string; checked: string}
/** Which page or document a source is, short enough for a text: "DocumentID 245296", or the address with no scheme. Two CDFW documents can share a name and a check date. */
const documentRef = (url: string): string => { const id = /[?&](DocumentID=\d+)/i.exec(url)?.[1]; return id ? id.replace('=', ' ') : url.replace(/^https?:\/\/(?:www\.)?/, '').replace(/\/$/, ''); };
const sourceOf = (r: Rule): RuleSource => ({name: r.source_name, url: r.source_url, checked: r.reviewed_at.slice(0, 10)});
export interface FishIdAnswer {
  band: FishBand;
  top: {species_key: string | null; label: string; confidence: number} | null;
  second: {species_key: string | null; label: string; confidence: number} | null;
  needs_better_photo: boolean; reason: string | null;
  protected: string[];                          // must-release keys among candidates >= 0.3
  rules: RuleSummary | null;                    // the top candidate's (high and medium only)
  second_rules: RuleSummary | null;             // the second's, only when it differs from the top's
  /** The reply text (links still as placeholders). */
  text: string;
  /** True when the AC-1 share offer may follow: the top candidate is >= 0.6 (the caller checks the role). */
  offer_eligible: boolean;
}

const ES = synonyms.species as Record<string, {en: string[]; es: string[]}>;

/**
 * The name a reply uses for a candidate, lower-case except proper nouns: the
 * catalog name for its key (else the provider's label); in Spanish the first
 * Spanish synonym when the catalog has one ("colorado", "ojo amarillo").
 */
export function speciesLabel(c: {species_key: string | null; label: string}, language: Language): string {
  const key = c.species_key ? canonicalSpecies(c.species_key) : null;
  if (language === 'es' && key && ES[key]?.es?.length) return ES[key]!.es[0]!;
  const name = (key && speciesName(key)) || c.label;
  return /^(?:California|Pacific|King|Chinook|Dungeness)\b/.test(name) ? name : name.charAt(0).toLowerCase() + name.slice(1);
}
/** "a vermilion rockfish", "an albacore tuna", "un colorado" (strings article_a / article_an). */
export const withArticle = (label: string, language: Language): string => t(language, /^[aeiou]/i.test(label) ? 'article_an' : 'article_a', {label});
const sentence = (s: string): string => { const x = s.trim().replace(/[.\s]+$/, ''); return x ? x.charAt(0).toUpperCase() + x.slice(1) + '.' : ''; };

const STOP = new Set(['with', 'body', 'often', 'along', 'across', 'the', 'and', 'from', 'that', 'than', 'side', 'fins', 'young', 'fish', 'adults']);
const words = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^a-z]+/).filter(w => w.length >= 3 && !STOP.has(w)));

/**
 * The pair of look-alike cues that tells two species apart: the cues of each
 * (catalog/advisor/lookalikes.json, else the provider's) that share a feature
 * word ("lower jaw" against "lower jaw"), else the first cue of each. The
 * match is made on the English cues; in Spanish (TA-A6) the pair is the
 * catalog's `cues_es` at the same places, or null when either species has
 * none (the provider's cues are English only).
 */
export function contrastingCues(a: {species_key: string | null; cues?: string[]}, b: {species_key: string | null; cues?: string[]}, language: Language = 'en'): [string, string] | null {
  const ca = speciesCues(a.species_key).length ? speciesCues(a.species_key) : (a.cues ?? []);
  const cb = speciesCues(b.species_key).length ? speciesCues(b.species_key) : (b.cues ?? []);
  if (!ca.length || !cb.length) return null;
  let best: [number, number] = [0, 0], score = 0;
  ca.forEach((x, i) => cb.forEach((y, j) => {
    const wy = words(y), shared = [...words(x)].filter(w => wy.has(w)).length;
    if (shared > score) { best = [i, j]; score = shared; }
  }));
  if (language !== 'es') return [ca[best[0]]!, cb[best[1]]!];
  const ea = speciesCues(a.species_key, 'es'), eb = speciesCues(b.species_key, 'es');
  return ea[best[0]] && eb[best[1]] ? [ea[best[0]]!, eb[best[1]]!] : null;
}

const REASONS: Record<string, StringKey> = {blurry: 'fishid_reason_blurry', partial: 'fishid_reason_partial', multiple_fish: 'fishid_reason_multiple', no_fish: 'fishid_reason_no_fish', too_far: 'fishid_reason_too_far'};

// ---- rules (ID-2) -------------------------------------------------------------------------

const MONTHS: Record<Language, string[]> = {
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  es: ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'],
};
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
/** "Apr 1" / "1 abr" from YYYY-MM-DD or MM-DD; the input itself when it is neither or names a day that does not exist. */
export function monthDay(date: string | null, language: Language): string | null {
  if (!date) return null;
  const m = /^(?:(\d{4})-)?(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const mi = Number(m[2]) - 1, month = MONTHS[language][mi], day = Number(m[3]);
  const real = !m[1] || new Date(Date.UTC(Number(m[1]), mi, day)).getUTCDate() === day;
  if (!month || !day || day > DAYS[mi]! || !real) return date;
  return language === 'es' ? `${day} ${month}` : `${month} ${day}`;
}

/**
 * The row a reply quotes for a species: its own row first, else its group's (rockfish for a vermilion). On these dates
 * (YYYY-MM-DD), a row of that same level whose named closed window covers one of them comes first (AGE-915: a closure is
 * never hidden behind a row that reads open).
 * A sub-rule row (isSubRule: the Southern white seabass spring 1-fish limit, 03-15 to 06-15) is a different limit inside
 * its window, not a season. It comes first, in either table order, only when one of the dates is inside that window; on
 * other dates the row it limits is quoted, and the sub-rule only when the level has no other row.
 */
export function pickRule(rules: readonly Rule[], dates: readonly string[] = []): Rule | null {
  const level = rules.find(r => r.applies_as === 'species') ? 'species' : rules.find(r => r.applies_as === 'group') ? 'group' : null;
  if (!level) return null;
  const rows = rules.filter(r => r.applies_as === level);
  // A closure row whose evidence ended before a date (expired: "2026 only." in 2027) is no closure on that day (#4676).
  const closedNow = (r: Rule) => dates.some(d => closedOn(r, d)) && !dates.some(d => expired(r, d));
  return rows.find(closedNow) ?? limitRow(rows, dates);
}

/**
 * Of rows of one level, the one whose bag and season hold on these dates, before any named closed window (pickRule): a
 * sub-rule row (isSubRule) inside its window, in either table order; else the first other row. When that row's dated
 * bounds ended before a date (expired: the published feed's rows dated to 2026, or to Mar 31 2027, on a later day; #4544),
 * the first other row that itself states a season for every date (statesSeason) is read instead; with none, still the
 * first (the callers then read it as stale). Else the first row. A first row that states no bag is a gear rule or one kind of
 * the fish ("Crab trap prohibition until 8:01 a.m. Jan 2", "Redtail surfperch"), so the row under the fish's own name with a
 * bag is read before it (#590: the January crab reply read "opens Nov 7; closing date not listed").
 */
export function limitRow(rows: readonly Rule[], dates: readonly string[] = []): Rule | null {
  const within = (r: Rule) => isSubRule(r) && dates.some(d => inSeason(r.season_open, r.season_close, d) === true);
  const others = rows.filter(r => !isSubRule(r));
  const named = (r: Rule) => r.bag_limit !== null && Boolean(r.species_key) && (r.species_label ?? '').toLowerCase().startsWith(r.species_key.replaceAll('-', ' '));
  const own = others[0]?.bag_limit === null ? others.filter(named) : [], pool = own.length ? own : others, first = pool[0];
  const later = first && dates.some(d => expired(first, d)) ? pool.find(r => dates.every(d => statesSeason(r, d))) : undefined;
  return rows.find(within) ?? later ?? first ?? rows[0] ?? null;
}

// expired, outOfEvidenceYear, evidenceYear and evidenceLapsed live in rules.ts (get_rules reads them too, #4676 RETURN 2).
export {evidenceLapsed, evidenceYear, expired, outOfEvidenceYear} from './rules.ts';
/** A row that states the season for this day by itself: recurring bounds, dated bounds that have not expired, or no bounds
 * with a stated bag. A row with neither bounds nor bag (a gear or notes row, the salmon area rows) does not. */
const statesSeason = (r: Rule, d: string): boolean => !expired(r, d) && inSeason(r.season_open, r.season_close, d) !== null &&
  (r.season_open !== null || r.bag_limit !== null);
const summary = (r: Rule, shared: Rule | null = null, boatShut: ReturnType<typeof boatSeasonGap> = null): RuleSummary => {
  const closed = closedWindow(r) ?? (shared && closedWindow(shared)) ?? boatShut;
  return {species_key: r.species_key, label: r.species_label, applies_as: r.applies_as, stale: r.stale,
    size_min_in: r.size_min_in, size_max_in: r.size_max_in, bag_limit: r.bag_limit, season_open: boatShut ? null : r.season_open, season_close: boatShut ? null : r.season_close,
    depth_limit_ft: r.depth_limit_ft, source_name: r.source_name, source_url: r.source_url, checked: r.reviewed_at.slice(0, 10),
    ...(closed ? {closed_from: closed.from, closed_to: closed.to, closed_boat: closed.boat, closed_scope: (shared ?? r).species_label, ...(shared && !closedWindow(r) ? {closed_source: sourceOf(shared)} : {})} : {})};
};

/** A named closure in words, with the fish it covers and its mode: "Nearshore rockfish, cabezon, greenlings: closed from a boat Oct 1 to Dec 31". */
export function closureWords(c: {from: string; to: string; boat: boolean}, scope: string, language: Language): string {
  return t(language, c.boat ? 'rule_closed_boat' : 'rule_closed', {scope, from: monthDay(c.from, language)!, to: monthDay(c.to, language)!});
}

/** The parts of a rule in words: size, bag, season, depth. Empty when the row states none. */
export function ruleParts(r: RuleSummary, language: Language): string[] {
  // Past its review only "no take" is said: a size or a date from it would be quoted unchecked.
  if (r.stale && r.bag_limit === 0) return [t(language, 'rule_no_take')];
  const parts: string[] = [];
  const n = (v: number) => String(Number.isInteger(v) ? v : Math.round(v * 100) / 100);
  if (r.size_min_in !== null) parts.push(t(language, 'rule_size_min', {n: n(r.size_min_in)}));
  if (r.size_max_in !== null) parts.push(t(language, 'rule_size_max', {n: n(r.size_max_in)}));
  if (r.bag_limit === 0) parts.push(t(language, 'rule_no_take'));
  else if (r.bag_limit !== null) parts.push(t(language, 'rule_bag', {n: r.bag_limit}));
  /** A part another row states carries that row's source, unless it is the one the reply already names. */
  const cited = (part: string, s: RuleSource | undefined) => !s || s.name === r.source_name && s.checked === r.checked && s.url === r.source_url ? part
    : t(language, 'rule_cited', {part, source: `${s.name}, ${documentRef(s.url)}`, date: monthDay(s.checked, language)!});
  // A row that names a closed window states no open season: it never reads "open all year" (AGE-915).
  const closed = r.closed_from && r.closed_to ? closureWords({from: r.closed_from, to: r.closed_to, boat: r.closed_boat === true}, r.closed_scope ?? r.label, language) : null;
  // A no-take fish has no season to name: a dated yelloweye row read "no take, open Apr 1 to Dec 31".
  if (r.season_open && r.season_close) { if (r.bag_limit !== 0) parts.push(t(language, 'rule_season', {open: monthDay(r.season_open, language)!, close: monthDay(r.season_close, language)!})); }
  else if (!closed && !r.season_open && !r.season_close && r.bag_limit !== 0) parts.push(t(language, 'rule_year_round'));
  else if (r.season_open) parts.push(t(language, 'rule_season_opens', {open: monthDay(r.season_open, language)!}));
  else if (r.season_close) parts.push(t(language, 'rule_season_closes', {close: monthDay(r.season_close, language)!}));
  if (closed) parts.push(cited(closed, r.closed_source));
  for (const ban of r.gear ?? []) parts.push(cited(ban.label, ban));
  if (r.depth_limit_ft !== null) parts.push(t(language, 'rule_depth', {n: r.depth_limit_ft}));
  return parts;
}
const sameRule = (a: RuleSummary, b: RuleSummary): boolean => a.stale === b.stale &&
  (['size_min_in', 'size_max_in', 'bag_limit', 'season_open', 'season_close', 'depth_limit_ft', 'closed_from', 'closed_to', 'closed_boat', 'closed_scope'] as const).every(k => a[k] === b[k]) &&
  (a.gear ?? []).map(g => g.label).join() === (b.gear ?? []).map(g => g.label).join();

/**
 * The rules sentences (06 § fish ID step 3): "Rules ({source}, checked {date}):
 * {size}, {bag}, {season}." then, for a medium ID whose look-alike has a
 * different rule, "If it's a {second}: ...", then "Double-check before you keep
 * it: {{link:rules:<key>}}". A stale row is never quoted with numbers, but "no take" is
 * always said, for the look-alike too: a giant sea bass read only "due for review" from January 1 (AGE-915, duet-hermes #596). No row:
 * the CDFW line with the rules link.
 */
export function rulesText(top: RuleSummary | null, topKey: string, second: {rule: RuleSummary; label: string} | null, language: Language): string {
  const link = `{{link:rules:${topKey}}}`;
  const out: string[] = [];
  if (!top) out.push(t(language, 'fishid_rules_none', {link}));
  else {
    const head = {source: top.source_name, date: monthDay(top.checked, language)!};
    if (top.stale && top.bag_limit !== 0) out.push(t(language, 'fishid_rules_stale', {...head, link}));
    else {
      const parts = ruleParts(top, language);
      out.push(parts.length ? t(language, 'fishid_rules', {...head, parts: parts.join(', ')}) : t(language, 'fishid_rules_see', head));
    }
  }
  if (second) {
    const parts = ruleParts(second.rule, language);
    out.splice(top?.stale && top.bag_limit !== 0 ? 0 : 1, 0, second.rule.stale && second.rule.bag_limit !== 0 || !parts.length
      ? t(language, 'fishid_rules_second_stale', {a_second: withArticle(second.label, language)})
      : t(language, 'fishid_rules_second', {a_second: withArticle(second.label, language), parts: parts.join(', ')}));
  }
  if (top && (!top.stale || top.bag_limit === 0)) out.push(t(language, 'fishid_rules_link', {link}));
  return out.join(' ');
}

// ---- the answer ---------------------------------------------------------------------------

/** The must-release names for the warning, in candidate order: "yelloweye rockfish" or "yelloweye rockfish or cowcod". */
function protectedLine(hits: readonly ProtectedSpecies[], language: Language): string | null {
  const release = hits.filter(p => p.must_release);
  if (!release.length) return null;
  const names = release.map(p => speciesLabel({species_key: p.key, label: p.key}, language));
  const joined = names.length === 1 ? names[0]! : t(language, 'words_or', {a: names.slice(0, -1).join(', '), b: names.at(-1)!});
  return t(language, 'fishid_protected', {names: joined});
}

export interface AnswerDeps {db: D1Database; region: string; now: number; language: Language}

/**
 * The rules for a candidate's key: the quoted row, or null (no key, no row). The rows include a host row whose label names
 * the fish (lookupGateRules, AGE-915): the central boat closure lives only on the rockfish rows, labelled "Rockfish,
 * lingcod, cabezon, greenlings", so a lingcod photo in January quotes it. Own rows still come first. A dated row that ended
 * before today (expired) is stale (#4544), and so is any row read on a day when a row of its level lapsed (evidenceLapsed,
 * #4676): from Apr 2027 a boat groundfish photo says double-check, never a 2026 season. A closure on another row that binds
 * the fish (sharedClosure: the rockfish boat closure, for a copper with a limit row of its own) is named beside the row.
 */
async function rulesFor(deps: AnswerDeps, key: string | null): Promise<RuleSummary | null> {
  if (!key) return null;
  const today = localDate(deps.now);
  const rules = await lookupGateRules(deps.db, {region: deps.region, speciesKey: key, now: deps.now});
  const row = pickRule(rules, [today]);
  if (!row) return null;
  const shared = sharedClosure(rules, row, [today]);
  const gear = [...gearBansAt(rules, pacificMinute(deps.now)).map(r => ({label: r.species_label, ...sourceOf(r)})),
    ...photoNotes(deps.region, today, key, deps.language)];
  // A size limit on one kind of the fish (redtail surfperch, 10.5 in.) stays beside the family's bag: the photo may be that kind.
  const kind = row.size_min_in === null ? rules.find(r => r.applies_as === 'species' && row.applies_as === 'species' && r.bag_limit === null && r.size_min_in !== null) : undefined;
  return {...summary(row, shared, boatSeasonGap(rules, row)), size_min_in: row.size_min_in ?? kind?.size_min_in ?? null, ...(gear.length ? {gear} : {}),
    stale: row.stale || gearBan(row) !== null || Boolean(shared?.stale) || (expired(row, today) && !(shared && closedOn(shared, today))) || lapsedWith(rules, row, shared, today)};
}

/** Compose the reply for a FishId (no I/O but the rules table). */
export async function answerFor(id: FishId, deps: AnswerDeps): Promise<FishIdAnswer> {
  const {language} = deps;
  const band = decideFishBand(id);
  const [c0, c1] = id.candidates;
  const top = c0 ? {species_key: c0.species_key, label: c0.label, confidence: c0.confidence} : null;
  const second = c1 ? {species_key: c1.species_key, label: c1.label, confidence: c1.confidence} : null;
  const hits = decideProtected(id, PROTECTED);
  const warn = protectedLine(hits, language);
  const parts: string[] = [];
  let rules: RuleSummary | null = null, secondRules: RuleSummary | null = null;
  if (band === 'ask' || !c0) {
    const reason = id.reason && REASONS[id.reason] ? t(language, REASONS[id.reason]!) : t(language, 'fishid_reason_unsure');
    parts.push(t(language, 'fishid_ask', {reason}));
    if (warn) parts.push(warn);
  } else {
    const label = speciesLabel(c0, language);
    if (band === 'high') {
      // TA-A6: a Spanish reply uses the catalog's cues_es; the provider's cues are English, so without a catalog cue it leaves the cue out.
      const cue = language === 'es' ? speciesCues(c0.species_key, 'es')[0] ?? null : speciesCues(c0.species_key)[0] ?? c0.cues[0] ?? null;
      parts.push(t(language, 'fishid_high', {a_label: withArticle(label, language)}) + (cue ? ` ${sentence(cue)}` : ''));
    } else if (c1) {
      const label2 = speciesLabel(c1, language);
      const cues = contrastingCues(c0, c1, language);
      parts.push(cues ? t(language, 'fishid_medium', {a_label: withArticle(label, language), a_second: withArticle(label2, language), cue: cues[0], label, cue2: cues[1], second: label2})
        : t(language, 'fishid_medium_plain', {a_label: withArticle(label, language), a_second: withArticle(label2, language)}));
    } else {
      parts.push(t(language, 'fishid_medium_alone', {a_label: withArticle(label, language)}));
    }
    if (warn) parts.push(warn);
    rules = await rulesFor(deps, c0.species_key);
    if (band === 'medium' && c1?.species_key && c1.species_key !== c0.species_key) {
      const r2 = await rulesFor(deps, c1.species_key);
      if (r2 && (!rules || !sameRule(rules, r2))) secondRules = r2;
    }
    const topKey = c0.species_key ? canonicalSpecies(c0.species_key) : 'rockfish';
    parts.push(c0.species_key ? rulesText(rules, topKey, secondRules && c1 ? {rule: secondRules, label: speciesLabel(c1, language)} : null, language)
      : t(language, 'fishid_rules_none', {link: '{{link:rules}}'}));
  }
  return {band, top, second, needs_better_photo: id.needs_better_photo, reason: id.reason,
    protected: hits.filter(p => p.must_release).map(p => p.key), rules, second_rules: secondRules,
    text: parts.filter(Boolean).join(' '), offer_eligible: band !== 'ask' && (c0?.confidence ?? 0) >= THRESHOLDS.fishMedium};
}

/** AC-1 (06 § fish ID step 5): the share offer only after an ID at >= 0.6, and never for a skipper or crew (their photos go through intake). */
export const offerShare = (answer: Pick<FishIdAnswer, 'offer_eligible'>, role: string): boolean => answer.offer_eligible && role !== 'skipper' && role !== 'crew';

// ---- the vision call ----------------------------------------------------------------------

export interface IdentifyDeps {vision: VisionChain; language: Language; now: number; settings: Pick<AdvisorSettings, 'regionDefault'>}
export type IdentifyResult = {ok: true; id: FishId; answer: FishIdAnswer} | {ok: false; error: 'too_large' | 'unavailable'};

/**
 * 06 § fish ID: vision's identifyFish on one stored photo (the region is the
 * contact's: its home port's, else ADVISOR_REGION_DEFAULT), then the reply.
 * The result is cached on the media row by the chain, so a retried message
 * never re-runs vision. Vision errors come back as {ok: false}.
 */
export async function identify(env: Env, media: MediaInput, contact: Pick<AdvisorContactRow, 'home_port'>, deps: IdentifyDeps): Promise<IdentifyResult> {
  const region = contactRegion(contact, deps.settings);
  let id: FishId;
  try {
    id = await deps.vision.identifyFish(imageOf(env, media), region);
  } catch (error) {
    if (error instanceof MediaTooLarge) return {ok: false, error: 'too_large'};
    advisorLog('warn', 'advisor_fishid_failed', {name: (error as Error)?.name ?? 'Error'});
    return {ok: false, error: 'unavailable'};
  }
  const answer = await answerFor(id, {db: env.DB!, region, now: deps.now, language: deps.language});
  advisorLog('info', 'advisor_fishid', {band: answer.band, protected: answer.protected.length > 0, rules: answer.rules ? (answer.rules.stale ? 'stale' : 'ok') : 'none'});
  return {ok: true, id, answer};
}
