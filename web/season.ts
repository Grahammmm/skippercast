// A calendar of the registry's reviewed dates. It shows none while a cited page waits for a review.
import {t, type Language} from './i18n.ts';
import {CDFW_OCEAN, officialURL, ruleProfile, speciesPage, validRegulations, type RulesRegion} from './regs.ts';
import type {Profile} from './profile.ts';
import {ruleReviewsFor, type RuleReview} from './rule-reviews.ts';
type DayState = 'open' | 'limits' | 'closed' | 'scheduled' | 'not-reviewed' | 'area';
export type MonthState = DayState | 'part' | 'check';
interface SeasonReview {species: readonly string[]; label: string; reason: string; link: string; linkLabel: string}
interface SeasonMonth {month: number; state: MonthState; label: string; review?: SeasonReview; relatedReview?: SeasonReview}
// Geography is unknown until a location is chosen, so it outranks a closed reef member.
const ORDER: DayState[] = ['not-reviewed', 'area', 'closed', 'scheduled', 'limits', 'open'];
const HASH = /^[a-f0-9]{64}$/;
/**
 * This official page waits for a review: it is on hold (no approved text), or the last text the daily check read of it isn't the approved one. A page it could
 * not read today counts by the text it read before. One it has never read proves nothing: the strip's footer names the review, and the rules card beside it
 * says how old the check is. A hold counts too, or a change would read "Open" again as soon as somebody holds the page back.
 */
function waits(data: any, id: string): boolean {
  const check = data.checks[id], source = data.sources[id], approved = source.approved_content_sha256;
  return !HASH.test(approved ?? '') || check?.status === 'changed' || HASH.test(check?.content_sha256 ?? '') && check.url === source.url
    && check.normalization === source.normalization && check.content_sha256 !== approved;
}
export function seasonYear(data: any, species: string, region: RulesRegion, year: number, lang: Language = 'en', profile?: Profile): {
  months: SeasonMonth[];
  revision: string | null; link: {href: string; label: string}; /** An official page waits for a review: no month shows a season. */ waiting: boolean;
} | null {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) return null;
  const ids = species === 'reef' ? ['lingcod', 'rockfish'] : [species];
  const covers = (list?: readonly string[]) => ids.some(id => list?.includes(id));
  const reviews = ruleReviewsFor(region.jurisdiction_id, `${year}-01-01`, profile, `${year}-12-31`).filter(r => covers(r.species) || covers(r.related));
  const profiles = validRegulations(data, region) ? ids.map(id => ruleProfile(data, id, region)) : [];
  const reviewed = profiles.length > 0 && profiles.every(Boolean);
  if (!reviewed && !reviews.length) return null;
  const waiting = reviewed && profiles.some(p => p.source_ids.some((id: string) => waits(data, id)));
  const stateOn = (day: string): DayState => {
    if (!reviewed || waiting || data.rules_review_status !== 'reviewed' || day < data.valid_from || day > data.valid_through) return 'not-reviewed';
    const states = profiles.map((p): DayState => {
      const w = p.windows.find((w: any) => day >= w.start && day <= w.end);
      if (!w) return 'closed';
      if (w.requires_opening_review) return 'scheduled';
      if (w.geography) return 'area';
      // The same two structured depth values regs.ts depthLimit reads: limits even without prose.
      return w.restriction || w.access === 'shoreward-50fm' || w.access === 'seaward-50fm' || (w.start_at && day === w.start) ? 'limits' : 'open';
    });
    return ORDER.find(s => states.includes(s))!;
  };
  const months = Array.from({length: 12}, (_, m): SeasonMonth => {
    // These are civil date keys, not UTC instants. DST cannot shift a day into another month.
    const prefix = `${year}-${String(m + 1).padStart(2, '0')}`, dayCount = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
    const matches = reviews.filter(r => `${prefix}-01` <= r.through && `${prefix}-${dayCount}` >= r.from);
    const notice = (r: RuleReview): SeasonReview => ({species: r.species, link: r.source,
      ...(r.localized?.[lang] ?? {label: t('rules.status.unknown', lang), reason: t(r.reason, lang), linkLabel: t(r.linkLabel, lang)})});
    const direct = matches.find(r => covers(r.species)), related = matches.find(r => !covers(r.species) && covers(r.related));
    if (direct) {
      const review = notice(direct);
      return {month: m + 1, state: 'check' as const, label: review.label, review};
    }
    const days = Array.from({length: dayCount}, (_, d) => stateOn(`${prefix}-${String(d + 1).padStart(2, '0')}`));
    const unique = new Set(days);
    const state = unique.size === 1 ? days[0]! : unique.has('not-reviewed') && unique.size === 2 ? 'not-reviewed' : 'part';
    let label = t(`season.state.${state}`, lang);
    if (state === 'part') {
      const open = (s: MonthState) => s === 'open' || s === 'limits';
      // Every maximal run of open/limits days, in order; two are spelled out, the rest are counted.
      const runs: string[] = [];
      days.forEach((s, i) => {
        if (!open(s)) return;
        if (i > 0 && open(days[i - 1]!)) runs[runs.length - 1] = runs[runs.length - 1]!.replace(/–\d+$/, `–${i + 1}`);
        else runs.push(`${i + 1}–${i + 1}`);
      });
      if (runs.length) label = t('season.partOpen', lang, {runs: runs.slice(0, 2).join(', ') + (runs.length > 2 ? t('season.more', lang, {n: runs.length - 2}) : '')});
    }
    return {month: m + 1, state, label, ...(related ? {relatedReview: notice(related)} : {})};
  });
  if (!reviewed) return {months, revision: null, link: {href: officialURL(CDFW_OCEAN, region), label: t('season.official', lang)}, waiting};
  const primary = profiles[0].primary_source_id || profiles[0].source_ids[0];
  const page = speciesPage(data, species, region, lang);
  let link = page ?? {href: officialURL(data.sources[primary]?.url ?? CDFW_OCEAN, region), label: t('season.official', lang)};
  // Same rule as the rules card (regs.ts ruleSummary): with no species page, a non-reef target links the first cited,
  // sanitized fishing-map area page rather than another category's page (halibut's first source is groundfish).
  const isArea = (u: unknown): boolean => typeof u === 'string' && /^https:\/\/[^/]+\/Fishing\/Ocean\/Regulations\/Fishing-Map\//.test(u);
  if (!page && species !== 'reef' && !isArea(link.href)) {
    const area = profiles[0].source_ids.map((id: string) => officialURL(data.sources?.[id]?.url, region)).find(isArea);
    if (area) link = {href: area, label: link.label};
  }
  return {months, revision: data.reviewed_at, link, waiting};
}
