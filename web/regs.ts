// The mark card's regulations line (FE-54, design § 6 and § 9): v1's
// "rules at a glance" row (dist/regulations.js `ruleSummary` over
// `regulationState`) for the selected target in the current region. The rule
// text is the reviewed registry's own, cut to its first clause exactly as v1
// cuts it and never rewritten; every line links the official CDFW page.
//
// dist/regulations.js reads v1's active region (dist/region.js) when it loads,
// which v2 never sets, so its pure functions are restated here with the region
// passed in (timezone, required species, authority hosts). tests/test_regs_wrapper.mjs
// pins each to v1's output over the committed registry, including #396's guard:
// a target resolves only through the registry's own keys, never an inherited
// one (`constructor`, `__proto__`). No fishing location is passed: a season that
// applies within a geographic band reads "Choose fishing location", as v1's
// header does before a location is chosen.
//
// Erasable syntax only: the tests import it by type stripping.
import {signal} from '@preact/signals';
import {dailyPartPath} from '../dist/offline-core.js';
import {validDailyPart} from './map/habitat.ts';
import {regsStartupURL} from './startup-forms.ts';
import {zonedHour} from '../packages/coast/src/date-format.ts';
import {DEFAULT_ZONE} from './zone.ts';
import {shortDate, t, type Language, type StringId} from './i18n.ts';
import type {Profile} from './profile.ts';
import {RULE_REVIEW_HOSTS, ruleReviewsFor} from './rule-reviews.ts';

/** The registry is v1's JSON, read field by field as v1 reads it. */
type Data = any;
/** The region.json fields the rules read. */
export interface RulesRegion {
  readonly id: string; readonly timezone?: string; readonly species?: readonly string[]; readonly jurisdiction_id?: string;
  readonly regulatory_authority_hosts?: readonly string[]; readonly assets?: Readonly<Record<string, string | null>>;
}
export interface RuleState {
  status: string; label: string; today: string; reason: string; issues: string[]; profile?: Data; timingNote?: string | null; members?: RuleState[];
  /** Catalogue ids (rules.reason.*, rules.label.*) for the app-worded `reason` and `label`; `reason` and `label` stay the English text. Absent: `reason` is the registry's own (English) wording. */
  reasonId?: StringId; reasonVars?: Record<string, string | number>; labelId?: StringId;
  /** A source check is older than the registry's own `check_interval_hours` (still inside the `maxAgeHours` ceiling). */
  overdue?: boolean;
  publicReview?: {source: string; linkLabel: StringId};
}
export interface RuleSummary {
  status: string; label: string; bag: string[]; size: string[]; depth: string | null; verified: string | null; checked: string | null; link: string; linkLabel: string;
}

/** CDFW's ocean fishing page: v1's link when no reviewed source names one. */
export const CDFW_OCEAN = 'https://wildlife.ca.gov/Fishing/Ocean';
const HOUR = 3600000;
const HOSTS = ['wildlife.ca.gov', 'nrm.dfg.ca.gov', 'www.fisheries.noaa.gov', 'www.ecfr.gov'];
const zoneOf = (r: RulesRegion): string => r.timezone ?? DEFAULT_ZONE;
const dayIn = (tz: string, at: number): string => zonedHour(at, tz).day;
/** #396: only the table's own key, never an inherited one. */
const own = (table: Data, id: string): Data => table && typeof table === 'object' && Object.hasOwn(table, id) ? table[id] : null;
const str = (v: unknown): v is string => typeof v === 'string';
const dateOnly = (s: unknown): boolean => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && Number.isFinite(Date.parse(String(s))) && new Date(String(s)).toISOString().slice(0, 10) === s;
const validOpening = (w: Data, tz: string): boolean => w.start_at === undefined || (str(w.start_at) && /T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(w.start_at)
  && Number.isFinite(Date.parse(w.start_at)) && dayIn(tz, Date.parse(w.start_at)) === w.start);
const validGeography = (g: Data, sources: Data): boolean => g === undefined || (g?.kind === 'latitude-band' && Number.isFinite(g.south) && Number.isFinite(g.north)
  && g.south >= -90 && g.north <= 90 && g.south < g.north && str(g.source_id) && !!sources?.[g.source_id]?.url && str(g.note) && g.note.length > 0);
const validWindows = (p: Data, data: Data, tz: string): boolean => Array.isArray(p.windows) && p.windows.every((w: Data) => w && dateOnly(w.start) && dateOnly(w.end)
  && w.start <= w.end && validOpening(w, tz) && validGeography(w.geography, data.sources) && (!w.geography || p.source_ids.includes(w.geography.source_id)));
const age = (s: unknown, now: number): number => (now - Date.parse(String(s))) / HOUR;
/** The registry's own `max_age_hours`, never looser than the 36 h the daily gate (regulations.py) enforces. */
export const maxAgeHours = (data: Data): number => Number.isFinite(data?.max_age_hours) && data.max_age_hours > 0 ? Math.min(36, data.max_age_hours) : 36;
/** Reviewed source that is a species' own official page, when its registry lists one (a page about the species, not the area; the tunas' is the federal HMS rule, not CDFW's). */
const SPECIES_PAGE: Readonly<Record<string, string>> = {salmon: 'rules-salmon', dungeness: 'rules-crab', 'pacific-halibut': 'rules-pacific-halibut', lobster: 'rules-lobster', albacore: 'rules-tuna-federal', bluefin: 'rules-tuna-federal', lingcod: 'rules-groundfish', rockfish: 'rules-groundfish'};

/** dist/regulations.js `ruleProfile`: a target's own complete registry record, else null. */
export function ruleProfile(data: Data, id: string, region: RulesRegion): Data {
  const p = own(data?.species, id);
  return p && typeof p === 'object' && [p.name, p.season, p.bag, p.size].every(str) && Array.isArray(p.details) && p.details.every(str)
    && Array.isArray(p.source_ids) && p.source_ids.length && p.source_ids.every((s: unknown) => str(s) && own(data.sources, s)?.url) && validWindows(p, data, zoneOf(region)) ? p : null;
}
/** dist/regulations.js `officialURL`: an https page on one of the region's authority hosts, else CDFW's ocean page. */
export function officialURL(value: unknown, region: RulesRegion): string {
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' && !u.username && !u.password && (region.regulatory_authority_hosts ?? HOSTS).includes(u.hostname) ? u.href : CDFW_OCEAN;
  } catch { return CDFW_OCEAN; }
}
/** dist/regulations.js `sourceIssues`: sources whose daily check is missing, changed, unapproved or older than the registry's max age (36 h at most). */
export function sourceIssues(data: Data, ids: unknown, now: number): string[] {
  if (!Array.isArray(ids)) return ['rule-profile'];
  return ids.filter((id: string) => {
    const s = data.checks?.[id], d = data.sources?.[id], approved = d?.approved_content_sha256, a = age(s?.data_retrieved_at, now);
    return !s || s.status !== 'unchanged' || s.source_status !== 'ok' || s.url !== d?.url || s.normalization !== d?.normalization
      || !/^[a-f0-9]{64}$/.test(approved || '') || s.content_sha256 !== approved || !Number.isFinite(a) || a < -1 || a > maxAgeHours(data);
  });
}
const required = (r: RulesRegion): string[] => [...new Set((r.species ?? []).flatMap(id => id === 'reef' ? ['lingcod', 'rockfish'] : [id]))];
/** dist/regulations.js `validRegulations` for `region`'s species. */
export function validRegulations(data: Data, region: RulesRegion): boolean {
  return data?.schema_version === 1 && Number.isFinite(Date.parse(data.reviewed_at)) && dateOnly(data.valid_from) && dateOnly(data.valid_through)
    && data.valid_from <= data.valid_through && !!data.sources && !!data.checks && Array.isArray(data.common_notes)
    && (!data.area_notices || Array.isArray(data.area_notices) && data.area_notices.every((n: Data) => !!n && typeof n === 'object' && !Array.isArray(n)
      && str(n.id) && str(n.name) && str(n.note) && Array.isArray(n.source_ids) && n.source_ids.length && n.source_ids.every((id: string) => data.sources[id]?.url)))
    && required(region).every(id => !!ruleProfile(data, id, region));
}

const LABELS: Readonly<Record<string, string>> = {restricted: 'Depth / species restrictions', open: 'Season open', closed: 'Season closed', scheduled: 'Opener unconfirmed', unknown: 'Check rules'};
const clock = (s: unknown, tz: string, lang: Language = 'en'): string => Number.isFinite(Date.parse(String(s))) ? new Date(String(s)).toLocaleString(lang === 'es' ? 'es-US' : 'en-US', {
  timeZone: tz, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit'}) + ' PT' : t('rules.reason.unavailableTime', lang);
/** The rule state's reason in `lang`: the catalogue sentence when the app wrote it, else the registry's own English wording (`english`: mark it lang="en"). */
export function ruleReason(s: Pick<RuleState, 'reason' | 'reasonId' | 'reasonVars'>, lang: Language = 'en'): {text: string; english: boolean; note?: string} {
  if (!s.reasonId) return {text: s.reason, english: lang === 'es'};
  const v = s.reasonVars ?? {}, vars = typeof v.at === 'string' ? {...v, time: clock(v.at, String(v.tz), lang)} : v;
  // A geography note is region data (English): on a Spanish page it stays its own `note`, for the caller to mark lang="en", not folded into the Spanish sentence.
  if (lang === 'es' && typeof v.note === 'string' && v.note) return {text: t(s.reasonId, lang, {...vars, note: ''}).trim(), english: false, note: v.note};
  return {text: t(s.reasonId, lang, vars), english: false};
}
/** The rule state's own label in `lang` (the card's badge comes from `ruleSummary`). */
export const ruleLabel = (s: Pick<RuleState, 'label' | 'labelId'>, lang: Language = 'en'): string => s.labelId ? t(s.labelId, lang) : s.label;

/**
 * The rule state for the chosen profile, trip day and hour, with no fishing location.
 */
export function regulationState(data: Data, species: string, region: RulesRegion, now: number = Date.now(), tripDate: string | null = null, tripInstant: number | null = null, profile?: Profile | null): RuleState {
  const tz = zoneOf(region);
  if (species === 'reef') {
    const members = ['lingcod', 'rockfish'].map(id => regulationState(data, id, region, now, tripDate, tripInstant, profile));
    const status = ['excluded', 'unknown', 'closed', 'scheduled', 'restricted', 'open'].find(s => members.some(m => m.status === s))!;
    const first = members.find(m => m.status === status && m.publicReview) ?? members.find(m => m.status === status)!;
    return {...first, members, overdue: members.some(m => m.overdue), issues: [...new Set(members.flatMap(m => m.issues))],
      ...(status === 'closed' && members.some(m => m.status !== 'closed') ? {label: 'Check both seasons', labelId: 'rules.label.checkBoth' as StringId} : {})};
  }
  const today = dateOnly(tripDate) ? tripDate! : dayIn(tz, now);
  const review = ruleReviewsFor(region.jurisdiction_id, today, profile).find(r => r.species.includes(species));
  if (review) return {status: 'unknown', label: 'Check rules', today, reason: t(review.reason, 'en'), issues: [],
    labelId: 'rules.label.unknown', reasonId: review.reason, publicReview: review};
  const p = validRegulations(data, region) ? ruleProfile(data, species, region) : null;
  if (!p) return {status: 'unknown', label: 'Check rules', today, reason: 'Regulations unavailable. Open the official CDFW rules before fishing.', issues: [], labelId: 'rules.label.unknown', reasonId: 'rules.reason.unavailable'};
  // The Southern groundfish records in this slice are explicitly for rod fishing.
  // A record for the wrong method is not evidence that the dive is open or closed.
  if (profile === 'spear' && region.jurisdiction_id === 'california-southern' && (species === 'lingcod' || species === 'rockfish')
    && own(p.methods, 'rod') && Object.keys(p.methods).length === 1) {
    const reasonId = 'rules.reason.spearMethod';
    const source = p.source_ids.includes('rules-southern') ? own(data.sources, 'rules-southern')?.url : CDFW_OCEAN;
    return {status: 'unknown', label: 'Check rules', today, reason: t(reasonId, 'en'), issues: [],
      labelId: 'rules.label.unknown', reasonId, publicReview: {source: officialURL(source, region), linkLabel: 'rules.link.cdfw'}};
  }
  const issues = sourceIssues(data, p.source_ids, now);
  const reviewed = today >= data.valid_from && today <= data.valid_through && age(data.reviewed_at, now) >= -1;
  const window = p.windows.find((w: Data) => today >= w.start && today <= w.end);
  let status = !window ? 'closed' : window.requires_opening_review ? 'scheduled' : window.restriction ? 'restricted' : 'open';
  let reason = status === 'closed' ? 'Outside the reviewed local season.' : status === 'scheduled'
    ? 'Scheduled opening only. A new review of season, health and trap restrictions is required before showing open.' : 'Local closures, MPAs and gear restrictions still apply.';
  let reasonId: StringId | undefined = status === 'closed' ? 'rules.reason.outsideSeason' : status === 'scheduled' ? 'rules.reason.scheduled' : 'rules.reason.closures';
  let reasonVars: Record<string, string | number> | undefined;
  if (window?.restriction) { reason = window.restriction; reasonId = undefined; }
  const opening = window?.start_at ? Date.parse(window.start_at) : null;
  const timed = Number.isFinite(tripInstant) && dayIn(tz, tripInstant!) === today ? tripInstant : !tripDate ? now : null;
  let timingNote: string | null = null, timedRestriction = false;
  if (opening !== null && today === window.start) {
    timingNote = `Season starts ${clock(window.start_at, tz)}. The opening date is not an all-day opening.`;
    const at = {at: window.start_at, tz};
    if (timed !== null && timed < opening) { status = 'closed'; reason = `Before the legal opening time. ${timingNote}`; reasonId = 'rules.reason.beforeOpening'; reasonVars = at; }
    else if (timed === null && status === 'open') { status = 'restricted'; timedRestriction = true; reason = timingNote; reasonId = 'rules.reason.seasonStarts'; reasonVars = at; }
  }
  if (data.rules_review_status !== 'reviewed') { status = 'unknown'; reason = 'Saved regulatory content needs review. Consult the official rules before fishing.'; reasonId = 'rules.reason.needsReview'; reasonVars = undefined; }
  else if (!reviewed) { status = 'unknown'; reason = 'This date is outside the reviewed rule period. Current-year rules need review.'; reasonId = 'rules.reason.outsidePeriod'; reasonVars = undefined; }
  else if (issues.length) {
    status = 'unknown'; reasonVars = undefined;
    if (issues.some(id => data.checks[id]?.status === 'changed')) { reason = 'An official source changed after review. The saved limits below may have changed; check CDFW.'; reasonId = 'rules.reason.sourceChanged'; }
    else { reason = `The daily source check is incomplete or over ${maxAgeHours(data)} hours old. Check CDFW; saved rules are shown below.`; reasonId = 'rules.reason.checkOld'; reasonVars = {hours: maxAgeHours(data)}; }
  }
  const interval = checkIntervalHours(data), overdue = interval !== null && p.source_ids.some((id: string) => age(data.checks?.[id]?.data_retrieved_at, now) > interval);
  const labelId = (timedRestriction && status === 'restricted' ? 'rules.label.openingTime' : `rules.label.${status}`) as StringId;
  const state: RuleState = {status, label: timedRestriction && status === 'restricted' ? 'Opening time applies' : LABELS[status]!, labelId, today, reason, reasonId, reasonVars, issues, profile: p, timingNote, overdue};
  // v1's geographicSeasonState with no location chosen.
  const area = window?.geography;
  return area && ['open', 'restricted'].includes(status) ? {...state, status: 'unknown', label: 'Choose fishing location', labelId: 'rules.label.chooseLocation', reason: `This season applies only within a geographic area. ${area.note}`,
    reasonId: 'rules.reason.geography', reasonVars: {note: area.note}} : state;
}

/** The opening on this local date, guarded like the regulations reader. */
export function openingAt(data: Data, species: string, region: RulesRegion, date: string): number | null {
  if (!validRegulations(data, region)) return null;
  if (species === 'reef') {
    const times = ['lingcod', 'rockfish'].map(id => openingAt(data, id, region, date)).filter((t): t is number => t !== null);
    return times.length ? Math.max(...times) : null;
  }
  const p = ruleProfile(data, species, region);
  const times = p?.windows.filter((w: Data) => w.start === date && w.start_at).map((w: Data) => Date.parse(w.start_at)) ?? [];
  return times.length ? Math.max(...times) : null;
}

/** The card's status labels, as catalogue ids (catalog/app/strings.json rules.status.*). */
const SUMMARY_STATUS: Readonly<Record<string, StringId>> = {open: 'rules.status.open', restricted: 'rules.status.restricted', closed: 'rules.status.closed', scheduled: 'rules.status.scheduled',
  excluded: 'rules.status.excluded', unknown: 'rules.status.unknown'};
/** dist/regulations.js `firstClause`: the rule's own first clause, cut, never rewritten. */
export function firstClause(text: unknown, max = 48): string | null {
  const t = String(text ?? '').trim();
  if (!t) return null;
  let clause = t.split(/;|\.(?:\s|$)|\s\((?=or\b)/)[0]!.trim().replace(/\bminimum\b/, 'min');
  if (clause.length > max) clause = clause.slice(0, max).replace(/\s+\S*$/, '') + '…';
  return /\bexcept\b|\bno more than\b|\bwith an allowance\b|\balternat/i.test(t.slice(clause.length)) ? `${clause} (exceptions below)` : clause;
}
/** dist/regulations.js `depthLimit`. */
export function depthLimit(profile: Data, today: string, lang: Language = 'en'): string | null {
  const w = profile?.windows?.find((x: Data) => today >= x.start && today <= x.end);
  if (!w) return null;
  if (w.access === 'shoreward-50fm') return t('rules.depth.inside', lang);
  if (w.access === 'seaward-50fm') return t('rules.depth.outside', lang);
  if (w.access || w.restriction) return null;
  return /\ball depths\b/i.test(profile.season || '') ? t('rules.depth.all', lang) : null;
}
/** The registry's own scheduled-check interval (`check_interval_hours`), or null when it names none. A check older than this is overdue, though still inside the hard `maxAgeHours` ceiling. */
export const checkIntervalHours = (data: Data): number | null => Number.isFinite(data?.check_interval_hours) && data.check_interval_hours > 0 ? data.check_interval_hours : null;
/** A CDFW per-place fishing-map page (the area regulations page). */
const isAreaPage = (u: unknown): boolean => typeof u === 'string' && /^https:\/\/[^/]+\/Fishing\/Ocean\/Regulations\/Fishing-Map\//.test(u);
const shortDay = (s: unknown, tz: string, lang: Language = 'en'): string | null => Number.isFinite(Date.parse(String(s))) ? shortDate(String(s), lang, tz, {month: 'short', day: 'numeric'}) : null;
/** The oldest daily check among the profiles' sources, or null when any source has no parseable check time (or, given `now`, one in the future). */
function oldestCheck(data: Data, profiles: Data[], now?: number): string | null {
  const ids = [...new Set(profiles.flatMap(p => p.source_ids as string[]))];
  const times = ids.map(id => data.checks?.[id]?.data_retrieved_at).filter(s => Number.isFinite(Date.parse(s)));
  return times.length === ids.length && !(now !== undefined && times.some(t => Date.parse(t) > now)) ? times.sort((a, b) => Date.parse(a) - Date.parse(b))[0] : null;
}
export interface Freshness { text: string; state: 'checked-today' | 'checked-earlier' | 'unknown' | 'stale' }
/**
 * When the daily source check last confirmed this target's rules, in words. No check time, or one in the future
 * (clock error), is unknown; one past the registry's max age is overdue. A rule that reads unknown keeps its own
 * "Check rules" and never gets a line saying a check confirmed it.
 */
export function freshnessLabel(data: Data, species: string, state: RuleState, region: RulesRegion, now: number = Date.now(), lang: Language = 'en'): Freshness {
  const tz = zoneOf(region), ids = species === 'reef' ? ['lingcod', 'rockfish'] : [species];
  const profiles = validRegulations(data, region) ? ids.map(id => ruleProfile(data, id, region)).filter(Boolean) : [];
  const at = profiles.length === ids.length ? oldestCheck(data, profiles, now) : null, hours = at ? age(at, now) : NaN;
  if (!Number.isFinite(hours) || hours < 0) return {text: t('rules.fresh.unknown', lang), state: 'unknown'};
  if (hours > maxAgeHours(data)) return {text: t('rules.fresh.overdue', lang), state: 'stale'};
  if (state.status === 'unknown') return {text: t('rules.fresh.unknown', lang), state: 'unknown'};
  return dayIn(tz, Date.parse(at!)) === dayIn(tz, now) ? {text: t('rules.fresh.today', lang), state: 'checked-today'} : {text: t('rules.fresh.on', lang, {date: shortDay(at, tz, lang)!}), state: 'checked-earlier'};
}
/** dist/regulations.js `ruleSummary`: status, bag, size, depth, the verified date and one official link. */
export function ruleSummary(data: Data, species: string, state: RuleState, region: RulesRegion, lang: Language = 'en'): RuleSummary {
  const tz = zoneOf(region), ids = species === 'reef' ? ['lingcod', 'rockfish'] : [species];
  const profiles = validRegulations(data, region) ? ids.map(id => ruleProfile(data, id, region)).filter(Boolean) : [];
  const status = SUMMARY_STATUS[state.status] ? state.status : 'unknown';
  const summary: RuleSummary = {status, label: t(SUMMARY_STATUS[status]!, lang), bag: [], size: [], depth: null, verified: null, checked: null, link: CDFW_OCEAN, linkLabel: t('rules.link.cdfw', lang)};
  if (state.publicReview) {
    const sourceRegion = state.reasonId === 'rules.reason.spearMethod' ? region : {...region, regulatory_authority_hosts: RULE_REVIEW_HOSTS};
    const link = officialURL(state.publicReview.source, sourceRegion);
    return {...summary, link, linkLabel: link === CDFW_OCEAN ? summary.linkLabel : t(state.publicReview.linkLabel, lang)};
  }
  if (profiles.length !== ids.length) return summary;
  const named = profiles.length > 1;
  for (const p of profiles) {
    const bag = firstClause(p.bag), size = firstClause(p.size);
    if (bag) summary.bag.push(named ? `${p.name}: ${bag}` : bag);
    if (size) summary.size.push(named ? `${p.name}: ${size}` : size);
  }
  if (['open', 'restricted'].includes(status)) {
    const depths = [...new Set(profiles.map(p => depthLimit(p, state.today, lang)))];
    summary.depth = depths.length === 1 ? depths[0]! : null;
  }
  const oldest = oldestCheck(data, profiles);
  const short = (s: unknown): string | null => shortDay(s, tz, lang);
  // SP-RULES-STATUS: "Verified" is a source-check statement for a known state only. An unknown state (outside the
  // reviewed rule period, a review time beyond the tolerance, a season that needs a fishing location) can have no
  // source issues, so the state itself gates the badge; its last parseable check still reads as `checked`.
  // A check older than the registry's own interval is overdue: it reads as needing a recheck, never as Verified, even while
  // inside the hard max-age ceiling that still gates the rule itself (sourceIssues).
  if (oldest && !state.overdue && status !== 'unknown' && !state.issues?.length && data.rules_review_status === 'reviewed') summary.verified = short(oldest);
  else summary.checked = short(oldest);
  const primary = species === 'reef' ? 'rules-groundfish' : profiles[0].primary_source_id || profiles[0].source_ids[0];
  if (data.sources?.[primary]?.url) { summary.link = officialURL(data.sources[primary].url, region); summary.linkLabel = t(species === 'reef' ? 'rules.link.groundfish' : 'rules.link.official', lang); }
  // No species page: the card's one official link is the place's own area page when the profile cites one, never another
  // page (a committed San Francisco halibut profile's first source is the coast-wide groundfish summary).
  if (species !== 'reef' && !speciesPage(data, species, region) && !isAreaPage(summary.link)) {
    const area = profiles[0].source_ids.map((id: string) => data.sources?.[id]?.url).map((u: unknown) => officialURL(u, region)).find(isAreaPage);
    if (area) summary.link = area;
  }
  return summary;
}
/**
 * The species' own CDFW page when the reviewed registry lists one (salmon, crab, lingcod and rockfish, Pacific halibut,
 * lobster), else null: `ruleSummary().link` stays the place's page, so the card can offer both. Link only; no rule text.
 */
export function speciesPage(data: Data, species: string, region: RulesRegion, lang: Language = 'en'): {href: string; label: string} | null {
  const id = species === 'reef' ? null : SPECIES_PAGE[species], p = validRegulations(data, region) ? ruleProfile(data, species, region) : null;
  const url = id && p?.source_ids.includes(id) ? data.sources?.[id]?.url : null;
  return url && officialURL(url, region) === url ? {href: url, label: t('rules.link.species', lang, {name: p.name})} : null;
}
/** True when the card's only official link is the place's area regulations page (no species page in the reviewed registry). */
export const areaPageOnly = (s: RuleSummary, page: unknown): boolean => !page && (['en', 'es'] as const).some(l => s.linkLabel === t('rules.link.official', l)) && isAreaPage(s.link);
/** dist/regulations.js `ruleSummaryHTML`'s verified wording. */
export const verifiedText = (s: RuleSummary, lang: Language = 'en'): string => s.verified ? t('rules.verified', lang, {date: s.verified}) : s.checked ? t('rules.notconfirmed', lang) : t('rules.notverified', lang);

/** The region's reviewed registry, keyed by region so another region's never shows. */
export const regsData = signal<{region: string; data: Data} | null>(null);
let reading: {region: string; promise: Promise<void> | null; retry: boolean} | null = null;
let shownDaily: Data = null;
/** Forgets every read (tests only). */
export const resetRegs = (): void => { reading = null; };
/**
 * Read the startup copy of the committed registry (or the whole registry if needed) alongside the daily feed.
 * Publish each as soon as it is validated, never replacing a more recent review or a daily result of equal age
 * with a registry result. Each must name the region's jurisdiction and pass the checks above. A failure
 * keeps what loaded; with nothing, the line reads "Check rules" with CDFW's page. A read that showed
 * nothing for the region, or met a transport, 429 or 5xx failure, is asked again by the next card.
 */
export async function loadRegs(region: RulesRegion, fetchFn: typeof fetch = fetch): Promise<void> {
  if (reading?.region === region.id && (reading.promise || !reading.retry)) return reading.promise ?? undefined;
  const ours = reading = {region: region.id, promise: null as Promise<void> | null, retry: false as boolean};
  const prior = regsData.peek();
  const floor = prior?.region === region.id ? Date.parse(prior.data.reviewed_at) : -Infinity;
  let transient = false;
  const accept = (candidate: Data, daily = false): boolean => {
    // Only the request that is still current may publish: a first A answering after A -> B -> A is obsolete even at an equal or newer review time.
    if (reading !== ours || candidate?.jurisdiction_id !== region.jurisdiction_id || !validRegulations(candidate, region)) return false;
    const reviewed = Date.parse(candidate.reviewed_at);
    if (reviewed < floor) return false;
    const current = regsData.peek(), mine = current?.region === region.id ? current.data : null;
    const shown = mine ? Date.parse(mine.reviewed_at) : -Infinity;
    // A usable registry still counts as loaded when the daily result wins. Do not trigger a fallback just because it lost.
    if (reviewed < shown || (reviewed === shown && !daily && mine === shownDaily)) return true;
    shownDaily = daily ? candidate : null;
    regsData.value = {region: region.id, data: candidate};
    return true;
  };
  const settled = async (url: string): Promise<{d: Data | null; transient: boolean}> => {
    let failed = false;
    try {
      const r = await fetchFn(url, {cache: 'no-cache', signal: AbortSignal.timeout(10_000)}).catch((e: unknown) => { failed = true; throw e; });
      if (!r.ok) { failed = r.status === 429 || (r.status >= 500 && r.status <= 599); throw new Error(String(r.status)); }
      // A body that dies in transit is transient; invalid JSON is the file's answer.
      const d = await r.json().catch((e: unknown) => { if (!(e instanceof SyntaxError)) failed = true; throw e; });
      return {d, transient: failed};
    } catch { return {d: null, transient: failed}; }
  };
  const asset = region.assets?.regulations;
  // Start the startup-copy/fallback chain and daily part together, with failure handlers attached immediately.
  // Keep request failures independent: a successful fallback must not erase a daily transport failure.
  const first = (async () => {
    if (!asset) return;
    const copy = await settled(regsStartupURL(region.id));
    if (copy.d && accept(copy.d)) return;
    const registry = await settled(asset);
    const loaded = registry.d !== null && accept(registry.d);
    transient ||= registry.transient || (!loaded && copy.transient);
  })();
  const second = settled(dailyPartPath(region.id, 'regulations')).then(b => {
    transient ||= b.transient;
    if (b.d && validDailyPart(b.d, 'regulations', region.id)) accept(b.d.regulations, true);
  });
  return ours.promise = Promise.all([first, second]).then(() => undefined)
    .finally(() => { ours.retry = transient || regsData.peek()?.region !== region.id; ours.promise = null; });
}
