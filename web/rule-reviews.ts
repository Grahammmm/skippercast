// This bundle slice is independent of daily or cached rules data: an older packet cannot remove a known warning.
import reviews from './rule-reviews.generated.json' with {type: 'json'};
import type english from './strings.en.generated.json';
import {PROFILE_TABLE, type Profile} from './profile.ts';

export interface RuleReview {
  id: string; areas: readonly string[]; modes: readonly string[]; species: readonly string[];
  from: string; through: string; reason: keyof typeof english; source: string; linkLabel: keyof typeof english;
  related?: readonly string[];
  localized?: Readonly<Record<'en' | 'es', {label: string; reason: string; linkLabel: string}>>;
}
const publicReviews = reviews as readonly RuleReview[];
export const RULE_REVIEW_HOSTS = ['www.govinfo.gov', 'fgc.ca.gov'];

/** null: a saved trip's method is unknown; surface any potentially applicable published review. */
export function ruleReviewsFor(jurisdiction: string | undefined, day: string, profile?: Profile | null, through = day): RuleReview[] {
  if (!jurisdiction?.startsWith('california-') || profile === undefined) return [];
  const area = jurisdiction.slice('california-'.length), method = profile === null ? null : PROFILE_TABLE[profile].method;
  return publicReviews.filter(r => r.areas.includes(area) && (method === null || r.modes.includes(method)) && day <= r.through && through >= r.from);
}
