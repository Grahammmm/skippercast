// SC-GPSOFFLINE-1: the position check's words. Pure: props in, markup out, so the tests render it and no state, storage or request lives here.
// Phone first: large type, one answer line, the distance and the accuracy under it, and the official-rules link always last.
import {Button} from '../ui/Button.tsx';
import {localeOf, t, type Language} from '../i18n.ts';
import {FT_PER_M, M_PER_NMI} from '../units.ts';
import {DEFAULT_ZONE} from '../zone.ts';
import {PLANNING_MARGIN_M} from '../../dist/geo-screen.js';
import type {Clock, PackState, PositionResult} from '../position-check.ts';

/** The page that holds CDFW's MPA rules and maps (the same place the planner's boundary popups link to). */
export const OFFICIAL_RULES_URL = 'https://wildlife.ca.gov/Conservation/Marine/MPAs';
const NOAA_GEA_PAGE = 'https://www.fisheries.noaa.gov/west-coast/sustainable-fisheries/west-coast-groundfish-closed-areas';
/** What the angler is looking at: not asked yet, waiting for the fix, or a result. */
export type PositionState = {phase: 'idle'} | {phase: 'reading'} | {phase: 'done'; result: PositionResult};

/** "85 m (279 ft)" under a kilometre; "1.3 nmi (2.4 km)" above. Whole numbers for metres and feet. */
export function distanceText(metres: number, lang: Language = 'en'): string {
  if (metres < 1000) return `${Math.round(metres)} m (${Math.round(metres * FT_PER_M)} ft)`;
  const distance = `${(metres / M_PER_NMI).toFixed(1)} nmi (${(metres / 1000).toFixed(1)} km)`;
  return lang === 'es' ? distance.replaceAll('.', ',') : distance;
}

function day(iso: string | null, lang: Language): string {
  const date = new Date(iso ?? '');
  const dateOnly = iso !== null && /^\d{4}-\d{2}-\d{2}$/.test(iso);
  const calendarPart = iso?.match(/^\d{4}-\d{2}-\d{2}(?=T|$)/)?.[0];
  const calendarDate = new Date(calendarPart ?? '');
  if (!Number.isFinite(date.getTime()) || (calendarPart && (!Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== calendarPart))) return t('trip.pos.unknownDate', lang);
  // A date-only value has no instant to convert; format its UTC day as written.
  return new Intl.DateTimeFormat(localeOf(lang), {
    timeZone: dateOnly ? 'UTC' : DEFAULT_ZONE, year: 'numeric', month: 'short', day: 'numeric',
  }).format(date);
}

/** The datasets a boundary screen can be missing, named for the angler (a literal key each, so the string checks see them). */
function layerNames(ids: readonly string[], lang: Language): string {
  return ids.map(id => id === 'closures' ? t('trip.pos.layerClosures', lang)
    : id === 'federal-groundfish' ? t('trip.pos.layerFederalGroundfish', lang)
    : id === 'mpa-boundaries' ? t('trip.pos.layerStateBoundaries', lang) : id).join(', ');
}

/** How current the held boundaries are, said honestly: fresh, past the 36-hour window, dated in the future, or no readable date. */
function clockNote(clock: Clock, checkedAt: string | null, lang: Language) {
  const date = day(checkedAt, lang);
  return clock === 'old' ? <p class="pos-warn">{t('trip.pos.stale', lang, {date})}</p>
    : clock === 'future' ? <p class="pos-warn">{t('trip.pos.dateFuture', lang, {date})}</p>
    : clock === 'unknown' ? <p class="pos-warn">{t('trip.pos.dateUnknown', lang)}</p>
    : <p class="pos-line pos-small">{t('trip.pos.checkedOn', lang, {date})}</p>;
}

const mappedText = ({inside, name}: {inside: boolean; name: string}, lang: Language) =>
  t(inside ? 'trip.pos.mappedInside' : 'trip.pos.mappedNear', lang, {name});

export function PositionView({state, pack, onCheck, lang}: {state: PositionState; pack: PackState; onCheck: () => void; lang: Language}) {
  const busy = state.phase === 'reading', done = state.phase === 'done' ? state.result : null;
  const reading = done && 'reading' in done ? done.reading : null;
  const checked = reading?.kind === 'checked' ? reading : null;
  const refusal = done && !('reading' in done) ? done.located.reason : null;
  const headline = !checked ? null : checked.where === 'inside' ? (checked.name ? t('trip.pos.inside', lang, {name: checked.name}) : t('trip.pos.insideUnnamed', lang))
    : checked.where === 'near' ? (checked.name ? t('trip.pos.near', lang, {name: checked.name}) : t('trip.pos.nearUnnamed', lang))
    : checked.name && checked.distanceM !== null ? t('trip.pos.outside', lang, {name: checked.name}) : t('trip.pos.outsideAll', lang);
  const fix = done && 'reading' in done && done.located.ok ? done.located.fix : null;
  return (
    <section class="pos-check" aria-labelledby="pos-heading">
      <h3 id="pos-heading">{t('trip.pos.heading', lang)}</h3>
      <p class="pos-note">{t('trip.pos.note', lang)}</p>
      {pack === 'none' ? <p class="pos-warn" role="status">{t('trip.pos.noPack', lang)}</p> : null}
      <Button variant="primary" class="pos-button" disabled={busy} onClick={onCheck}>{busy ? t('trip.pos.reading', lang) : t(done ? 'trip.pos.again' : 'trip.pos.button', lang)}</Button>
      <div class="pos-result" role="status" aria-live="polite">
        {refusal ? <p class="pos-warn">{t(refusal === 'denied' ? 'trip.pos.denied' : refusal === 'unsupported' ? 'trip.pos.unsupported' : 'trip.pos.unavailable', lang)}</p> : null}
        {reading?.kind === 'no-boundaries' ? <p class="pos-warn">{t('trip.pos.noBoundaries', lang)}</p> : null}
        {reading?.kind === 'not-covered' ? <p class="pos-warn">{t('trip.pos.notCovered', lang)}</p> : null}
        {reading?.kind === 'incomplete' ? <>
          <p class="pos-verdict" data-where="unknown">{t('trip.pos.incompleteHeadline', lang)}</p>
          <p class="pos-warn">{t('trip.pos.incomplete', lang, {layers: layerNames(reading.missing, lang)})}</p>
          {clockNote(reading.clock, reading.checkedAt, lang)}
        </> : null}
        {reading?.kind === 'unverified' ? <>
          <p class="pos-verdict" data-where="unknown">{t('trip.pos.incompleteHeadline', lang)}</p>
          <p class="pos-warn">{t('trip.pos.unverified', lang)}</p>
          {reading.clock !== 'ok' && clockNote(reading.clock, reading.checkedAt, lang)}
        </> : null}
        {reading?.kind === 'conditional' ? <>
          <p class="pos-verdict" data-where="unknown">{mappedText(reading, lang)}</p>
          <p class="pos-warn">{t('trip.pos.applicabilityUnknown', lang)}</p>
          {reading.stale && reading.clock === 'ok' ? <p class="pos-warn">{t('trip.pos.unverified', lang)}</p> : clockNote(reading.clock, reading.checkedAt, lang)}
        </> : null}
        {checked && headline ? <>
          <p class="pos-verdict" data-where={checked.where}>{headline}</p>
          {checked.where === 'inside' ? <p class="pos-line">{t('trip.pos.onBoundary', lang)}</p>
            : checked.distanceM !== null ? <p class="pos-line">{t(checked.missing.length ? 'trip.pos.distanceScoped' : 'trip.pos.distance', lang, {distance: distanceText(checked.distanceM, lang)})}</p>
            : <p class="pos-line">{t('trip.pos.distanceFar', lang, {distance: distanceText(20000, lang)})}</p>}
          <p class="pos-line">{checked.fix.accuracyM === null ? t('trip.pos.accuracyUnknown', lang) : t('trip.pos.accuracy', lang, {distance: distanceText(checked.fix.accuracyM, lang)})}</p>
          {checked.lowAccuracy ? <p class="pos-warn">{t('trip.pos.lowAccuracy', lang)}</p> : null}
          {checked.missing.length ? <p class="pos-warn">{t('trip.pos.incompleteNear', lang, {layers: layerNames(checked.missing, lang)})}</p> : null}
          {checked.conditional ? <>
            <p class="pos-line">{mappedText(checked.conditional, lang)}</p>
            <p class="pos-warn">{t('trip.pos.applicabilityUnknown', lang)}</p>
          </> : null}
          {checked.stale && checked.clock === 'ok' && !checked.missing.length ? <p class="pos-warn">{t('trip.pos.unverified', lang)}</p> : clockNote(checked.clock, checked.checkedAt, lang)}
          <p class="pos-small">{t('trip.pos.margin', lang, {distance: distanceText(PLANNING_MARGIN_M, lang)})}</p>
        </> : null}
        {fix && !checked ? <p class="pos-line">{fix.accuracyM === null ? t('trip.pos.accuracyUnknown', lang) : t('trip.pos.accuracy', lang, {distance: distanceText(fix.accuracyM, lang)})}</p> : null}
      </div>
      <p class="pos-official">{t('trip.pos.official', lang)} <a href={OFFICIAL_RULES_URL} target="_blank" rel="noopener noreferrer">{t('trip.pos.officialLink', lang)}</a>{' · '}<a href={NOAA_GEA_PAGE} target="_blank" rel="noopener noreferrer">{t('trip.pos.noaaLink', lang)}</a></p>
    </section>
  );
}
