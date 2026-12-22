// AGE-3645: a partner's own fishing report on the matching place page (docs/partners.md). The record is
// catalog/partners.json. Everything here fails closed: a record without a complete, current permission shows nothing.
import catalog from '../catalog/partners.json' with {type: 'json'};
import {daysBetween, realDate} from './advisor/answers/time.ts';
import {html} from './advisor/pages/render.ts';
import type {Html} from './advisor/pages/render.ts';

export const REPORT_MAX_DAYS = 14;
/** The longest excerpt any permission can allow. */
export const EXCERPT_MAX = 600;
const RECEIVED = ['rss', 'page', 'sent'] as const;

export interface Partner {
  id: string; name: string; site: string; places: string[];
  /** `by` is the person's role, never a name; `max_characters` is the excerpt length they agreed to. */
  permission: {granted_on: string; by: string; max_characters: number; ends_on?: string};
  /** How the report reaches us: their public feed or page (with its address), or text they send. */
  receive: {method: typeof RECEIVED[number]; url?: string};
  reports: {date: string; text: string; url?: string}[];
}
export interface PartnerReport {partner: string; site: string; url: string; date: string; excerpt: string}

const words = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const host = (value: unknown): string | null => {
  try { const url = new URL(String(value)); return url.protocol === 'https:' && !url.username && !url.password ? url.hostname.replace(/^www\./, '') : null; } catch { return null; }
};

/** What is wrong with a record; empty when it may be shown on `today` (the site's local date). */
export function partnerFaults(value: unknown, today: string): string[] {
  const p = value as Partial<Partner> | null, faults: string[] = [], permission = p?.permission, receive = p?.receive;
  if (!words(p?.id) || !/^[a-z0-9-]+$/.test(p.id)) faults.push('id');
  if (!words(p?.name)) faults.push('name');
  if (!host(p?.site)) faults.push('site');
  if (!Array.isArray(p?.places) || !p.places.length || !p.places.every(words)) faults.push('places');
  if (!permission || !realDate(permission.granted_on) || permission.granted_on > today) faults.push('permission date');
  if (!words(permission?.by) || /@|\d{3}/.test(permission.by)) faults.push('permission role');
  if (permission?.ends_on !== undefined && (!realDate(permission.ends_on) || permission.ends_on < today)) faults.push('permission ended');
  const max = permission?.max_characters;
  if (!Number.isInteger(max) || max! < 1 || max! > EXCERPT_MAX) faults.push('permission length');
  if (!receive || !RECEIVED.includes(receive.method) || (receive.method !== 'sent' && !host(receive.url))) faults.push('receive');
  if (!Array.isArray(p?.reports)) faults.push('reports');
  return faults;
}

/** `text` within `max` characters, cut at a word. */
export function excerptOf(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1), space = cut.lastIndexOf(' ');
  return `${(space > 0 ? cut.slice(0, space) : cut).replace(/[\s,;:(–-]+$/, '')}…`;
}

/** Each permitted partner's newest report for a place, if it is at most 14 days old; newest first. */
export function partnerReports(place: string, today: string, partners: readonly unknown[] = catalog.partners): PartnerReport[] {
  return partners.flatMap(value => {
    if (partnerFaults(value, today).length) return [];
    const p = value as Partner;
    if (!p.places.includes(place)) return [];
    const report = p.reports.filter(r => realDate(r?.date) && r.date <= today && daysBetween(r.date, today) <= REPORT_MAX_DAYS && words(r.text))
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!report) return [];
    // A report link stays on the partner's own site.
    const url = report.url && host(report.url) === host(p.site) ? report.url : p.site;
    return [{partner: p.name, site: p.site, url, date: report.date, excerpt: excerptOf(report.text, p.permission.max_characters)}];
  }).sort((a, b) => b.date.localeCompare(a.date) || a.partner.localeCompare(b.partner));
}

/** The cards on a server-rendered page. The words are the partner's, in the language they wrote them. */
export const partnerCards = (reports: readonly PartnerReport[]): Html[] => reports.map((r, i) => html`<section class="adv-card" lang="en" aria-labelledby="partner-${i}">
<h2 id="partner-${i}">Report from ${r.partner}</h2>
<p class="adv-note">Their report, dated <time datetime="${r.date}">${new Intl.DateTimeFormat('en-US', {dateStyle: 'long', timeZone: 'UTC'}).format(new Date(`${r.date}T12:00:00Z`))}</time></p>
<blockquote cite="${r.url}"><p>${r.excerpt}</p></blockquote>
<p><a class="adv-button" href="${r.url}">${r.url === r.site ? `Visit ${r.partner}` : `Read the full report at ${r.partner}`}</a></p>
<p class="adv-note">Shared with permission. These are ${r.partner}’s words, not a SkipperCast forecast. Check the current rules before you fish.</p>
</section>`);
