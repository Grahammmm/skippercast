// Preview-only content; no delivery or scheduling. Erasable syntax for node tests.
import {statusLabel, type AlertNames, type SavedTrip} from './alerts.ts';
import {t, type Language, type StringId} from './i18n.ts';
import {isOvernight} from './trip-form.ts';
import {EMAIL_COPY} from './account-email-copy.ts';
import {COVER_COPY} from './cover-copy.ts';

type DigestTrip = SavedTrip & {enabled?: number; last_assessment?: string | null};
export type WeekendDigest = {days: {date: string; lines: string[]}[]; empty: boolean};
/** The English empty line, kept for callers that read it; toText(digest, lang) says it in `lang`. */
export const EMPTY_WEEKEND = t('digest.empty', 'en');

/** Calendar dates, independent of the machine's zone (the caller supplies its region's today). */
export function nextWeekend(today: string): {sat: string | null; sun: string} {
  const day = new Date(today + 'T12:00:00Z');
  const weekday = day.getUTCDay();
  const plus = (n: number) => new Date(day.getTime() + n * 86400000).toISOString().slice(0, 10);
  return weekday === 0 ? {sat: null, sun: today} : {sat: plus(6 - weekday), sun: plus(7 - weekday)};
}

/** What an assessment's own status means, in numerical-preference words (not a go/no-go or a clearance). */
const ASSESSMENT_WORD = {
  'within limits': 'digest.within',
  'above limits': 'digest.above',
  'unverified': 'digest.unverified',
  'numbers only': 'digest.numbers',
} as const;
const LIMIT_NAME: Readonly<Record<string, StringId>> = {wind: 'digest.name.wind', gust: 'digest.name.gust', sea: 'digest.name.sea', chop: 'digest.name.chop'};
/** The limits left blank, named beside the answer: "within" never speaks for them. */
function blankLimits(keys: unknown, lang: Language): string {
  const names = Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string' && Object.hasOwn(LIMIT_NAME, k)).map(k => t(LIMIT_NAME[k]!, lang)) : [];
  return names.length ? t('digest.blank', lang, {names: names.join(', ')}) : '';
}

/** What a trip without limits gets: the highest number of each kind. One nobody has is said to be missing. */
function highest(values: unknown, lang: Language): string {
  const {wind, gust, sea} = (values && typeof values === 'object' ? values : {}) as Record<string, unknown>;
  const number = (value: unknown, unit: string) => typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)} ${unit}` : t('digest.value.none', lang);
  return t('digest.values', lang, {wind: number(wind, 'kt'), gust: number(gust, 'kt'), sea: number(sea, 'ft')});
}

/** Valid stored notes survive one bad entry; `complete` is false when any entry (or the list itself) was unusable. A well-formed empty list is complete. */
function storedNotes(hazards: unknown): {notes: string[]; complete: boolean} {
  if (hazards === undefined || hazards === null) return {notes: [], complete: true};
  if (!Array.isArray(hazards)) return {notes: [], complete: false};
  const notes = hazards.filter((note): note is string => typeof note === 'string' && note.trim().length > 0);
  return {notes, complete: notes.length === hazards.length};
}

/** The season's words, as server/alert-policy.ts alertMessage says them; anything else that comes with rule notes is not confirmed. */
const SEASON_WORD = {closed: 'digest.closed', restricted: 'digest.restricted'} as const;

/** The chosen status word, then what qualifies it (the season's notes, the hours not checked, what was not looked at), then each stored note exactly as stored and in order, behind the prefix server/alert-policy.ts alertMessage writes (only that prefix is translated). Incomplete note data downgrades the status to "check incomplete", never a clean-looking label. */
function statusWord(trip: DigestTrip, lang: Language): string {
  if (trip.cover === 'unwatched') return COVER_COPY[lang].mark.unwatched!;
  try {
    const assessment: unknown = JSON.parse(trip.last_assessment ?? 'null');
    if (assessment && typeof assessment === 'object' && !Array.isArray(assessment)) {
      const {status, hazards, legal, rules, unchecked, notes: open, not_judged, warnings, alerts_unread, entrance, values} = assessment as Record<string, unknown>;
      if (typeof status === 'string' && status) {
        const {notes, complete} = storedNotes(hazards), season = storedNotes(rules), gaps = storedNotes(open), hours = storedNotes(unchecked == null ? unchecked : [unchecked]);
        const word = ![season, gaps, hours].every(list => list.complete) || !complete ? t(ASSESSMENT_WORD.unverified, lang)
          // server/terms.ts: the result is held back until the terms are ticked.
          : status === 'terms' ? EMAIL_COPY[lang].terms.result
          : status === 'warnings only' ? COVER_COPY[lang].word
          : Object.hasOwn(ASSESSMENT_WORD, status) ? t(ASSESSMENT_WORD[status as keyof typeof ASSESSMENT_WORD], lang) : statusLabel(status, lang);
        const list = (notes: string[], between: string) => notes.map(note => note.replace(/\.$/, '')).join(between);
        // Warnings come before everything else. A list that can't be read is not "no warning".
        const nws = storedNotes(warnings), unread = !nws.complete || alerts_unread === true;
        const gate = (entrance && typeof entrance === 'object' ? entrance : {}) as {blocks?: unknown; text?: unknown; estimate?: {hazardous?: unknown} | null};
        const warned = (nws.notes.length ? `NWS: ${nws.notes.join(', ')}. ` : '') + (unread ? t('digest.nws.unread', lang) + ' ' : '')
          // Then the entrance: what the Coast Guard says holds the boat, in that line's own words, and our estimate, which is read at the ramp and not at the trip's water.
          + (gate.blocks === true && typeof gate.text === 'string' ? gate.text + ' ' : '')
          + (typeof gate.estimate?.hazardous === 'number' ? t('digest.entrance.estimate', lang) + ' ' : '');
        const said = [
          ...status === 'numbers only' ? [highest(values, lang)] : [],
          ...season.notes.length ? [t(Object.hasOwn(SEASON_WORD, String(legal)) ? SEASON_WORD[legal as keyof typeof SEASON_WORD] : 'digest.unconfirmed', lang) + ' ' + list(season.notes, '; ')] : [],
          ...hours.notes.map(text => t('digest.unchecked', lang) + ' ' + text),
          ...gaps.notes.length ? [list(gaps.notes, '. ')] : [],
        ];
        return warned + word + blankLimits(not_judged, lang) + (said.length ? '. ' + said.join('. ') + '.' : '') + notes.map(note => ` ${t('digest.hazard', lang)} ${note}`).join('');
      }
    }
  } catch { /* A missing or malformed assessment is not a verdict. */ }
  return t('digest.notAssessed', lang);
}

/** Keep every enabled weekend trip; sort a copy, never mutate the saved records. The order never depends on the language. */
export function weekendDigest(trips: readonly DigestTrip[], names: AlertNames, today: string, lang: Language = 'en'): WeekendDigest {
  const {sat, sun} = nextWeekend(today);
  const sortName = (trip: DigestTrip) => names.point.get(trip.point) ?? t('digest.spot', 'en');
  const point = (trip: DigestTrip) => names.point.get(trip.point) ?? t('digest.spot', lang);
  const days = (sat ? [sat, sun] : [sun]).map(date => ({date, lines: trips
    .filter(trip => trip.enabled !== 0 && trip.date === date)
    .sort((a, b) => a.start_hour - b.start_hour || sortName(a).localeCompare(sortName(b)))
    .map(trip => `${point(trip)} · ${names.species.get(trip.species) ?? trip.species} · ${trip.start_hour}:00–${trip.end_hour}:00${isOvernight(trip) ? ` ${t('alerts.line.nextDay', lang)}` : ''} — ${statusWord(trip, lang)}`)}));
  return {days, empty: days.every(d => d.lines.length === 0)};
}

/** The same plain text is available to a future, separately authorized sender. */
export function toText(digest: WeekendDigest, lang: Language = 'en'): string {
  return digest.empty ? t('digest.empty', lang) : digest.days.filter(d => d.lines.length)
    .map(d => [d.date, ...d.lines].join('\n')).join('\n\n');
}
