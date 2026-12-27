// This bundle slice is independent of daily or cached rules data: an older packet cannot remove a known warning.
import reviews from './rule-reviews.generated.json' with {type: 'json'};
import type {StringId} from './i18n.ts';
import {PROFILE_TABLE, type Profile} from './profile.ts';

interface RuleReview {
  id: string; areas: readonly string[]; modes: readonly string[]; species: readonly string[];
  from: string; through: string; reason: StringId; source: string; linkLabel: StringId;
}
const publicReviews = reviews as readonly RuleReview[];
export const RULE_REVIEW_HOSTS = ['www.govinfo.gov', 'fgc.ca.gov'];

export function ruleReviewsFor(jurisdiction: string | undefined, day: string, profile?: Profile): RuleReview[] {
  if (!jurisdiction?.startsWith('california-') || !profile) return [];
  const area = jurisdiction.slice('california-'.length), method = PROFILE_TABLE[profile].method;
  return publicReviews.filter(r => r.areas.includes(area) && r.modes.includes(method) && day >= r.from && day <= r.through);
}
