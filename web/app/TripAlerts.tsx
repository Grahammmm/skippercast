// Saved-trip alerts and private comfort feedback in the account menu's dialog
// (US-R5, #602): a Preact component over web/alerts.ts, replacing v1's
// dist/trip-alerts.js. Same /api/ calls and saved records; the form is
// web/app/TripForm.tsx (K-07); the delete confirmation is in
// the page, never window.confirm. Styles: web/app/account.css (.app-alerts).
// SC0922-12: the sheet's own words come from the string catalogue and follow the page language when they are
// drawn. What the server wrote (assessment messages, hazard notes, its error bodies) is shown as received, in
// English; in Spanish the sheet says so once and marks those texts lang="en".
import {useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'preact/hooks';
import {signal} from '@preact/signals';
import type {ComponentChildren, TargetedSubmitEvent} from 'preact';
import {Button} from '../ui/Button.tsx';
import {savedBoat} from '../../dist/boat-handling.js';
import {sharedFetch} from '../shared-fetch.ts';
import {DEFAULT_ZONE} from '../zone.ts';
import {tripCalendar} from '../trip-calendar.ts';
// Regenerate from the public region configs with node scripts/build_trip_calendar_regions.mjs.
import calendarRegions from '../trip-calendar-regions.generated.json';
import {readableDate} from '../dates.ts';
import {weekendDigest, toText} from '../digest.ts';
import {language, t, type Language, type StringId} from '../i18n.ts';
import {EMAIL_COPY, type EmailCopy} from '../account-email-copy.ts';
import {dropWatch, keptWatch, watchFields} from '../watch-draft.ts';
import {carriedWords, COVER_COPY, toldOf, type NextTrip} from '../cover-copy.ts';
import {TRIP_TERMS} from '../trip-page-terms.ts';
import {loadRegs, regsData, type RulesRegion} from '../regs.ts';
import {planRuleLine, ruleSpecies, type PlanRuleLine} from './PlanRules.tsx';
import {RuleReason} from './RuleReason.tsx';
import {DELETED, DELETED_KEY, dropDeleted, kept} from '../account.ts';
import type {BriefAlertSeed} from '../brief-alerts.ts';
import {briefAlertPrefill, plannedPrefill, withPlan} from './brief-alert-prefill.ts';
import {TripForm, type FoundProblem} from './TripForm.tsx';
import {sayWay} from '../visit.ts';
import {draftProblem, editDraft, lastDay, LIMIT_KEYS, newDraft, numbersOnly, tripRequest, typedLimit, type DraftField, type TripDraft} from '../trip-form.ts';
import {
  alertDate, alertNames, alertSpecies, AlertCopyError, reuseLimitsNote, reuseStatus, reuseTrip, api, comfortBody, dateRange, enablePush, localSubscription, sendTestNotification, deviceStatus, latestCheck, deviceButtons, deviceLine, type DeviceStatus, eventLine, feedbackPhase, latestTripEvent, assessmentTimeOrNull, savedTripLimits, readRecapCatchLog, stopNotificationsId, tripHours, tripLine, tripPlanSummary, tripRecaps,
  feedbackSummary, feedbackDate, type AlertEvent, type AlertNames, type CatchLogEntry, type Feedback, type RecapCatchLog, type RegionAlerts, type ReuseOmission, type SavedTrip, type TripPlanSummary,
} from '../alerts.ts';

type SessionAnswer = {signedIn?: boolean; user?: {id?: string} | null; signIn?: unknown; publicKey?: string | null};
type TripRegion = RegionAlerts & RulesRegion & {status?: string};
type TripRules = {region: RulesRegion; data: unknown} | 'failed' | null;
type TermsLine = keyof EmailCopy['terms'];
/** A status line kept as what it is, so a language change redraws it: a catalogue id of this sheet's own words, or text from outside (the server, the browser) shown as received. */
export type Say = {id: StringId; vars?: (lang: Language) => Record<string, string>} | {terms: TermsLine} | {cover: 'changed'} | {literal: string} | null;
type Loaded =
  | {state: 'loading'} | {state: 'error'; say: Say} | {state: 'offline'} | {state: 'disabled'}
  | {state: 'signed-out'; href: string}
  | {state: 'signed-in'; session: SessionAnswer; region: TripRegion};

// Deletion outlives the sheet; keep its guard until failure or the successful reload.
const deletingAccount = signal(false);
/** A Save or a trip's deletion is on its way. Of these and the account's deletion one runs at a time, so no answer takes another's place. */
const sendingTrip = signal(false);
let reloading: ReturnType<typeof setTimeout> | undefined;
/** After the account's deletion. Leaves time to read the answer. */
const reloadSoon = () => { clearTimeout(reloading); reloading = setTimeout(() => location.reload(), 1200); };
/** This page goes, by that reload or before it: an answer nobody has read moves to the next page (web/account.ts). It is never in both, also when the browser keeps this one. */
const tellNextPage = () => { if (kept.peek()?.say === DELETED) try { sessionStorage.setItem(DELETED_KEY, '1'); kept.value = null; } catch { /* storage blocked or full */ } };
/** The length he typed for his boat, which is a fact. Any other is a guess, or of unknown origin, and stays out; so do his limits there (rule 5.3). */
const ownLength = (): string => {
  const saved = savedBoat() as {boat?: {loa_ft?: number | null}; length_from?: unknown} | null;
  return saved?.boat?.loa_ft && saved.length_from === 'typed' ? String(saved.boat.loa_ft) : '';
};
const sayError = (error: unknown): Say => (error as {data?: {carries?: unknown}}).data?.carries ? {cover: 'changed'} : (error as {status?: number}).status === 428 ? {terms: 'first'} : error instanceof AlertCopyError ? {id: error.id} : {literal: (error as Error).message};
/** What a server wrote stays English: in Spanish it is marked as such, and only there. */
const englishOnly = (lang: Language) => lang === 'es' ? 'en' : undefined;

/** A status line in the page language; outside text is marked lang="en" in Spanish. */
function Said({say, lang}: {say: Say; lang: Language}) {
  if (!say) return <>{''}</>;
  if ('id' in say) return <>{t(say.id, lang, say.vars?.(lang))}</>;
  if ('cover' in say) return <>{COVER_COPY[lang][say.cover]}</>;
  if ('terms' in say) return <>{EMAIL_COPY[lang].terms[say.terms]}</>;
  return lang === 'es' ? <span lang="en">{say.literal}</span> : <>{say.literal}</>;
}

/** The region's points and species, and the session; each a fresh read when the dialog opens. */
async function load(regionId: string): Promise<Loaded> {
  let session: SessionAnswer;
  try { session = await api<SessionAnswer>('session'); } catch { return {state: 'offline'}; }
  if (!session.signedIn) {
    const {signInHref} = await import('../../dist/account.js');
    const href = signInHref(session.signIn);
    return href ? {state: 'signed-out', href} : {state: 'disabled'};
  }
  dropDeleted();
  const response = await sharedFetch(`regions/${encodeURIComponent(regionId)}/region.json`);
  if (!response.ok) return {state: 'error', say: {id: 'alerts.err.region'}};
  return {state: 'signed-in', session, region: await response.json() as TripRegion};
}

function SignedOut({href}: {href: string}) {
  const lang = language.value, line = useRef<HTMLParagraphElement>(null), [deleted, setDeleted] = useState(false);
  useEffect(() => {
    if (kept.value?.say !== DELETED || !line.current?.closest('dialog[open]')) return;
    kept.value = null;
    setDeleted(true);
    if (deletingAccount.peek()) reloadSoon();
  }, [kept.value]);
  return (
    <>
      <details class="insight-card" open>
        <summary>{t('alerts.out.title', lang)}</summary>
        <p>{t('alerts.out.intro', lang)}</p>
        <p><a href={href}>{t('alerts.out.link', lang)}</a>{t('alerts.out.passkey', lang)}</p>
        <p class="small">{t('alerts.out.public', lang)}</p>
      </details>
      <p class="small"><a href={href}>{t('alerts.out.link', lang)}</a>{t('alerts.out.feedback', lang)}</p>
      <p id="alert-status" role="status" ref={line}>{deleted ? t('alerts.status.deleted', lang) : ''}</p>
    </>
  );
}

/** K-09: the terms, asked once of every account before it saves a trip or sees a result (server/terms.ts). */
export function TermsFirst({accepted}: {accepted: () => void}) {
  const lang = language.value, copy = EMAIL_COPY[lang].terms, words = TRIP_TERMS[lang], id = useId();
  const box = useRef<HTMLInputElement>(null), pending = useRef(false), [say, setSay] = useState<TermsLine | null>(null);
  const accept = async (event: TargetedSubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending.current) return;
    if (!box.current?.checked) { setSay('tick'); box.current?.focus(); return; }
    pending.current = true;
    try { await api('terms', {method: 'POST', body: JSON.stringify({version: TRIP_TERMS.version, lang})}); accepted(); }
    catch (error) { setSay((error as {status?: number}).status === 409 ? 'changed' : 'failed'); }
    finally { pending.current = false; }
  };
  return (
    <section class="app-terms" aria-labelledby={id}>
      <h3 id={id}>{copy.head}</h3>
      <p>{copy.why}</p>
      <form id="accept-terms" noValidate onSubmit={e => void accept(e)}>
        <p class="small">{words.notice}</p>
        <label class="app-terms-check"><input ref={box} type="checkbox" required aria-invalid={say === 'tick'} aria-describedby={`${id}-say`} /><span>{words.box}</span></label>
        <p id={`${id}-say`} role="status">{say ? copy[say] : ''}</p>
        <Button type="submit" variant="primary">{copy.button}</Button>
      </form>
    </section>
  );
}

/** K-12: what ends with the account of somebody with a paid plan, and what money comes back, in the server's words. `yes` goes back with his yes. */
type Closing = {en: string; es: string; yes: string};
/** "Yes, delete everything" in the page under the button; Cancel or Escape keeps everything. */
interface Asked {onConfirm: () => void; onCancel: () => void; disabled?: boolean}
function Confirm({id, yes, onConfirm, onCancel, disabled, children}: Asked & {id: string; yes: string; children: ComponentChildren}) {
  const box = useRef<HTMLDivElement>(null), lang = language.value;
  // Escape must reach Cancel, not close the sheet, even on the first frame after a 409.
  useLayoutEffect(() => { box.current?.querySelector<HTMLButtonElement>('button')?.focus(); }, []);
  return (
    <div ref={box} class="account-confirm" role="alertdialog" aria-labelledby={id}
      onKeyDown={(e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); } }}>
      {children}
      <div class="home-port-actions">
        <Button size="sm" onClick={onCancel}>{t('alerts.cancel', lang)}</Button>
        <Button size="sm" class="account-destructive" disabled={disabled} onClick={onConfirm}>{yes}</Button>
      </div>
    </div>
  );
}
function ConfirmDelete({closing, stays, ...asked}: Asked & {closing: Closing | null; /** Records stay behind: not while there are no terms (server/terms.ts). */ stays: boolean}) {
  const id = useId(), lang = language.value;
  return <Confirm {...asked} id={id} yes={t('alerts.confirmYes', lang)}>
      <p id={id}>{closing ? <strong>{closing[lang]} </strong> : null}{t('alerts.confirm', lang)}</p>
      {stays ? <p class="small">{EMAIL_COPY[lang].panel.kept}</p> : null}
  </Confirm>;
}
/** Asked only where something stays: any other trip is deleted at once and leaves nothing. */
function ConfirmTrip({yes, ...asked}: Asked & {yes?: string}) {
  const id = useId(), lang = language.value, copy = EMAIL_COPY[lang].record;
  return <Confirm {...asked} id={id} yes={yes ?? t('alerts.delete', lang)}><p id={id}>{copy.ask}</p><p class="small">{copy.stays}</p></Confirm>;
}

/** What the person logged, in their own words: fish with the count, a blank, or not sure. */
const catchLine = (c: CatchLogEntry, lang: Language) => c.outcome === 'fish' ? t('alerts.catchFish', lang, {count: c.count}) : t(c.outcome === 'blank' ? 'alerts.catchBlank' : 'alerts.catchUnknown', lang);

/** The catch-log read's state beside the recap: still reading, or finished with every page (complete) or not. Left out, the recap is drawn as a complete read. */
export type CatchRead = Pick<RecapCatchLog, 'complete'> & {loading: boolean};

/** The saved snapshot, not a fresh route or protected-area check. */
function SavedPlan({plan, lang}: {plan: TripPlanSummary; lang: Language}) {
  const basisLabel = (basis: 'water' | 'straight' | 'unknown') => t(basis === 'water' ? 'planner.dist.water' : basis === 'straight' ? 'planner.dist.straight' : 'alerts.notRecorded', lang);
  const checkLabel = (check: 'unchecked' | 'inside' | 'near' | 'no-overlap') => check === 'inside'
    ? t('run.route.inside', lang, {name: t('where.screen.area', lang)})
    : t(check === 'unchecked' ? 'run.route.unchecked' : check === 'near' ? 'savedSpots.card.near' : 'savedSpots.card.clear', lang);
  return <div class="small">
    <strong>{t('alerts.plan.title', lang)}</strong> {t('alerts.plan.stale', lang)}
    {plan.kind === 'unavailable' ? <p>{t('alerts.plan.unavailable', lang)}</p> : <>
      <p>{t('alerts.plan.targets', lang, {names: plan.targets.join(' · ')})}</p>
      <p>{t('alerts.plan.stops', lang)}</p>
      {plan.stops.length ? <ol>{plan.stops.map((s, i) => <li key={i}>{s}</li>)}</ol> : <p>{t('alerts.plan.noStops', lang)}</p>}
      {plan.totals ? <>
        <p>{t('alerts.plan.totals', lang, plan.totals)} · {t('shared.popover.basis', lang)}: {[...new Set(plan.legs.map(l => l.basis))].map(basisLabel).join(' / ')}</p>
        {plan.legs.some(l => l.basis !== 'unknown') ? <ol aria-label={t('planner.alert.legsAria', lang)}>{plan.legs.map((leg, i) =>
          <li key={i}>{leg.basis === 'unknown' ? basisLabel(leg.basis) : `${leg.from} → ${leg.to} · ${leg.nm} nm ${basisLabel(leg.basis)} · ${checkLabel(leg.check)}`}</li>)}</ol> : null}
        <p>{t('brief.skill.nav', lang)}</p>
      </> : <p>{t('alerts.plan.noLegs', lang)}</p>}
    </>}
  </div>;
}

const tripTargets = (trip: SavedTrip): string[] =>
  Array.isArray(trip.targets) && trip.targets.length && trip.targets.every(id => typeof id === 'string') ? trip.targets as string[] : [trip.species];

function SavedTripRules({trip, rules, lang, now}: {trip: SavedTrip; rules: Exclude<TripRules, 'failed' | null>; lang: Language; now: number}) {
  // GET /api/trips is account-wide. Never apply this sheet's registry to a trip in another region.
  const other = trip.region && trip.region !== rules.region.id ? {id: trip.region} : null;
  const region: RulesRegion = other ?? rules.region;
  // An overnight trip fishes on two days: the stricter one is shown, a closed day before one that is not confirmed.
  const rank = (line: PlanRuleLine) => line.kind === 'closed' ? 0 : line.kind === 'check' ? 1 : line.status === 'open' ? 3 : 2;
  return <>{[...new Set(tripTargets(trip).flatMap(ruleSpecies))].map(id => {
    // Saved trips don't record a method. The current profile is not evidence about this trip.
    const [{day, line}] = [...new Set([trip.date, lastDay(trip)])].map(day => ({day, line: planRuleLine(other ? null : rules.data, id, day, region, now, lang, null)})).sort((a, b) => rank(a.line) - rank(b.line)) as [{day: string; line: PlanRuleLine}];
    const date = readableDate(day, lang, region.timezone ?? DEFAULT_ZONE);
    const status = line.kind === 'check' ? 'unknown' : line.status;
    return <p key={id} class="small" data-status={status}>
      <strong>{line.name}</strong> · <span class="app-mark-regs-badge" data-status={status}>{line.label}</span>{' '}
      {line.kind === 'closed' ? `${t('planRules.closedOn', lang, {date})} ` : null}
      {line.kind === 'check' ? `${t('planRules.check', lang)} ` : null}
      <RuleReason reason={{text: line.reason, english: line.english, note: line.note}} lang={lang} />{' · '}
      {line.kind !== 'check' ? `${line.verified} · ` : null}{line.fresh}{' · '}
      <a href={line.link} target="_blank" rel="noopener" hrefLang={englishOnly(lang)} aria-label={t('rules.link.for', lang, {label: line.linkLabel, name: line.name})}>{line.linkLabel}</a>
    </p>;
  })}</>;
}

export function SavedTrips({recaps, names, remove, useAgain, read = {loading: false, complete: true}, events = [], timeZone = DEFAULT_ZONE, regionId, rules = null, busy = false}: {recaps: ReturnType<typeof tripRecaps>; names: AlertNames; remove: (id: string, confirmed?: true, ask?: () => void) => () => void; useAgain: (trip: SavedTrip) => void; read?: CatchRead; events?: AlertEvent[]; timeZone?: string; regionId?: string; rules?: TripRules; busy?: boolean}) {
  const lang = language.value, only = englishOnly(lang);
  const now = Date.now();
  const [calendarFailed, setCalendarFailed] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  const mark = (trip: SavedTrip) => { const text = trip.cover && COVER_COPY[lang].mark[trip.cover]; return text ? <><br /><span class="small" data-cover={trip.cover}>{text}</span></> : null; };
  const standing = (trip: SavedTrip) => {
    const e = latestTripEvent(events, trip.id), at = e ? assessmentTimeOrNull(e, timeZone, lang) : null;
    const when = e && (at === null ? t('alerts.timeUnavailable', lang) : <time dateTime={e.created_at}>{at}</time>);
    return <><br /><span class="small">{savedTripLimits(trip, lang)} · {e ? <>{eventLine(e, lang)} · {when}</> : t('alerts.noRecent', lang)}</span></>;
  };
  // A trip more than 72 hours ahead is not checked yet: it shows what the forecast says now.
  const early = (trip: SavedTrip) => {
    if (trip.forecast === undefined) return null;
    const f = trip.forecast, n = (v: number | null) => v === null ? '–' : String(Math.round(v * 10) / 10);
    return <><br /><span class="small">{f ? `${f.wind === null && f.gust === null && f.sea === null ? t('alerts.early.none', lang) : t('alerts.early.now', lang, {wind: n(f.wind), gust: n(f.gust), sea: n(f.sea)})} ` : null}{t('alerts.early.start', lang)}</span></>;
  };
  const deletion = (trip: SavedTrip) => <Button size="sm" variant="quiet" data-delete-trip={trip.id} disabled={busy || asking === trip.id} onClick={trip.record_stays ? () => setAsking(trip.id) : remove(trip.id, undefined, () => setAsking(trip.id))} aria-label={t('alerts.deleteAria', lang, {date: readableDate(trip.date, lang, timeZone), point: names.point.get(trip.point) ?? trip.point})}>{t('alerts.delete', lang)}</Button>;
  // Cancel returns focus to the button that asked.
  const ask = (trip: SavedTrip) => asking === trip.id ? <ConfirmTrip disabled={busy} onConfirm={() => { setAsking(null); remove(trip.id, true)(); }}
    onCancel={() => { setAsking(null); requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-delete-trip="${CSS.escape(trip.id)}"]`)?.focus()); }} /> : null;
  const again = (trip: SavedTrip) => <Button type="button" size="sm" variant="quiet" onClick={() => useAgain(trip)} aria-label={t('alerts.againAria', lang, {date: readableDate(trip.date, lang, timeZone), point: names.point.get(trip.point) ?? trip.point})}>{t('alerts.again', lang)}</Button>;
  const planOf = (trip: SavedTrip) => { const s = tripPlanSummary(trip, names, lang); return s ? <SavedPlan plan={s} lang={lang} /> : null; };
  const calendar = (trip: SavedTrip) => {
    setCalendarFailed(false);
    try {
      const current = trip.region !== undefined && trip.region === regionId;
      const region = calendarRegions.find(r => r.id === trip.region);
      const noNames = new Map<string, string>();
      const tripNames = current ? names : region ? alertNames(region) : {point: noNames, species: noNames};
      const zone = current ? timeZone : region?.timezone ?? DEFAULT_ZONE;
      const file = tripCalendar(trip, {areaName: tripNames.point.get(trip.point),
        speciesNames: tripTargets(trip).map(id => tripNames.species.get(id) ?? id), limits: savedTripLimits(trip, lang),
        appUrl: location.origin, now: new Date(), timeZone: zone, lang});
      const url = URL.createObjectURL(new Blob([file], {type: 'text/calendar;charset=utf-8'}));
      try {
        const a = document.createElement('a');
        a.href = url; a.download = `skippercast-trip-${trip.date}.ics`; a.click();
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    } catch { setCalendarFailed(true); }
  };
  return <div id="saved-trips">
    {calendarFailed ? <p role="status">{t('alerts.calendar.failed', lang)}</p> : null}
    {!recaps.upcoming.length && !recaps.past.length ? <p>{t('alerts.none', lang)}</p> : null}
    {recaps.upcoming.length ? <>
      <h3>{t('alerts.upcoming', lang)}</h3>
      {rules === 'failed' ? <p class="small" role="status">{t('alerts.rules.failed', lang)}</p> : null}
      {recaps.upcoming.map(trip => {
        const row = <p key={trip.id}><strong>{tripLine(trip, names, lang, timeZone)}</strong> {deletion(trip)} {again(trip)} <Button type="button" size="sm" variant="quiet" onClick={() => calendar(trip)}>{t('alerts.calendar.add', lang)}</Button>{mark(trip)}{standing(trip)}{early(trip)}</p>;
        const plan = planOf(trip), question = ask(trip);
        const reading = rules && rules !== 'failed' ? <SavedTripRules trip={trip} rules={rules} lang={lang} now={now} /> : null;
        return plan || reading || question ? <div key={trip.id}>{row}{question}{reading}{plan}</div> : row;
      })}
      {rules && rules !== 'failed' ? <p class="small">{t('planRules.notLegalAdvice', lang)}</p> : null}
    </> : null}
    {recaps.past.length ? <><h3>{t('alerts.past', lang)}</h3>
      <p class="small">{t('alerts.pastNote', lang)}</p>
      {read.loading ? <p class="small">{t('alerts.catchReading', lang)}</p> : !read.complete ? <p class="small">{t('alerts.catchPartial', lang)}</p> : null}
      {recaps.past.map(({trip, final, reports, catches}) => <article key={trip.id}>
        <details><summary>{tripLine(trip, names, lang, timeZone)}</summary>
          {planOf(trip)}
          {final ? <><strong>{eventLine(final, lang)}</strong><p lang={only} style={{whiteSpace: 'pre-line'}}>{final.message}</p></> : <p>{t('alerts.noFinal', lang)}</p>}
          {reports.length ? <><h4>{t('alerts.comfortReports', lang)}</h4>{reports.map((f, i) => <p key={i}>{f.rating}/10 · {feedbackPhase(f, lang)}</p>)}</> : null}
          {catches.length ? <><h4>{t('alerts.catchLog', lang)}</h4><ul>{catches.map(c => <li key={c.id}>{catchLine(c, lang)}</li>)}</ul></> : null}
        </details>{deletion(trip)} {again(trip)}{ask(trip)}
      </article>)}
    </> : null}
  </div>;
}

/** Never infer permission to test from browser state alone. The route rechecks the row at send time. */
function TestNotification({device, stopping, say, refresh}: {device: DeviceStatus | null; stopping: boolean; say: (s: Say) => void; refresh: () => void}) {
  const sending = useRef(false), [busy, setBusy] = useState(false), lang = language.value;
  const send = async () => {
    if (device !== 'confirmed' || stopping || sending.current) return;
    sending.current = true; setBusy(true);
    try {
      const subscription = await localSubscription(navigator);
      if (!subscription) throw new AlertCopyError('alerts.device.notSending');
      await sendTestNotification(subscription.endpoint);
      say({id: 'alerts.test.sent'});
    } catch (error) { say(sayError(error)); }
    finally { sending.current = false; setBusy(false); refresh(); }
  };
  return device === 'confirmed' ? <Button size="sm" disabled={busy || stopping} onClick={() => void send()}>{t('alerts.test.send', lang)}</Button> : null;
}

function SignedIn({session, region, target, seed}: {session: SessionAnswer; region: TripRegion; target: string | null; seed?: BriefAlertSeed}) {
  const lang = language.value, only = englishOnly(lang);
  const choice = alertSpecies(region, seed?.target ?? target, lang), names = useMemo(() => alertNames(region), [region]), range = dateRange(region.timezone);
  // Every field as typed. Only the day, the usual hours, the species and his boat's length start filled in; a brief also carries how they go, its area and its window.
  const [draft, setDraft] = useState<TripDraft>(() => ({...newDraft(alertDate(region.timezone), choice.value), boat_length_ft: ownLength()}));
  const [problem, setProblem] = useState<FoundProblem | null>(null);
  const [status, setStatus] = useState<Say>(null);
  const [stopping, setStopping] = useState(false);
  const [device, setDevice] = useState<DeviceStatus | null>(null);
  const checkDevice = useMemo(() => latestCheck<DeviceStatus>(() => deviceStatus(), setDevice, () => 'unchecked'), []);
  useEffect(checkDevice, []);
  const [trips, setTrips] = useState<{trips: SavedTrip[]; events: AlertEvent[]} | null>(null);
  // The account hasn't ticked the terms of today: no trip is saved, and the server holds results back.
  const [termsNeeded, setTermsNeeded] = useState(false), [recordsStay, setRecordsStay] = useState(false);
  // Only where the free limits count: what the next trip carries, and the trip whose offer shows. The server decides both.
  const [next, setNext] = useState<NextTrip | null>(null), [offer, setOffer] = useState<string | null>(null), savedOffer = useRef(''), typingIn = useRef(''), [Card, setCard] = useState<{c: typeof import('./OfferCard.tsx').OfferCard} | null>(null);
  useEffect(() => { if (offer && !Card) void import('./OfferCard.tsx').then(m => setCard({c: m.OfferCard}), () => {}); }, [offer]);
  // Where the region isn't active yet a trip keeps the free alerts, and there is nothing to say (server/cover.ts).
  const boatDraft = draft.travel_mode === 'boat';
  const judged = region.status === 'active' && boatDraft && !numbersOnly({travel_mode: 'boat', wind_limit: typedLimit(draft, 'wind_limit'), gust_limit: typedLimit(draft, 'gust_limit'), sea_limit: typedLimit(draft, 'sea_limit')});
  const cover = judged ? next : null, warned = cover?.cover === 'free', inTheWay = warned ? cover.in_the_way : [];
  // An edit or a fresh list invalidates the question: no confirmation carries over to another trip.
  const [replacing, setReplacing] = useState<{draft: TripDraft; next: NextTrip | null} | null>(null);
  const askingToReplace = replacing?.draft === draft && replacing.next === next && inTheWay.length > 0;
  // An hour that is not typed yet makes no night of it.
  const window = {date: draft.date, travel_mode: 'boat' as const, start_hour: Number(draft.start_hour || 0), end_hour: Number(draft.end_hour || 24)}, dayOf = (date: string) => readableDate(date, lang, region.timezone);
  const carried = cover && carriedWords(cover, window, lang, dayOf), told = toldOf(cover, window);
  const nameOf = (id: string) => { const trip = trips?.trips.find(one => one.id === id); return trip ? `${readableDate(trip.date, lang, region.timezone)}, ${tripHours(trip, lang)}` : ''; };
  const [rulesNeeded, setRulesNeeded] = useState(false), [rules, setRules] = useState<TripRules>(null);
  useEffect(() => {
    if (!rulesNeeded) return;
    let active = true;
    void loadRegs(region).then(() => {
      const loaded = regsData.peek();
      if (active) setRules(loaded?.region === region.id ? {region, data: loaded.data} : 'failed');
    }, () => { if (active) setRules('failed'); });
    return () => { active = false; };
  }, [region.id, rulesNeeded]);
  const digest = trips ? weekendDigest(trips.trips, names, range.min, lang) : null;
  const [feedback, setFeedback] = useState<Feedback[] | null>(null);
  const [catchRead, setCatchRead] = useState<RecapCatchLog & {loading: boolean}>({entries: [], complete: false, loading: true});
  const [comfortStatus, setComfortStatus] = useState<Say>(null);
  const comfortPending = useRef(false), [comfortBusy, setComfortBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const feedbackRead = useRef(0), live = useRef(true);
  const history = useRef<HTMLDivElement>(null), historySummary = useRef<HTMLParagraphElement>(null);
  const focusAfterRemoval = useRef<string[] | null>(null);
  useEffect(() => {
    if (comfortBusy || !focusAfterRemoval.current) return;
    const buttons = [...(history.current?.querySelectorAll<HTMLButtonElement>('[data-comfort-id]') ?? [])];
    const next = focusAfterRemoval.current.map(id => buttons.find(b => b.dataset.comfortId === id)).find(Boolean);
    (next ?? historySummary.current)?.focus();
    focusAfterRemoval.current = null;
  }, [feedback, comfortBusy]);
  const [confirming, setConfirming] = useState(false), [closing, setClosing] = useState<Closing | null>(null);
  const privacy = useRef<HTMLDetailsElement>(null);
  const privacyWork = useRef<AbortController | 'deleting' | null>(null);
  const [privacyBusy, setPrivacyBusy] = useState<'exporting' | 'deleting' | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [prefillNotes, setPrefillNotes] = useState<StringId[]>([]);
  /** The planner's trip while the form holds it: until it is saved, or he starts from another one. */
  const [planned, setPlanned] = useState(seed?.planned ?? null);
  // The lazy body is keyed by the opening request, not by language or a background read.
  useEffect(() => {
    // K-11: the trip he began on the home page, until it is saved.
    const begun = seed ? null : keptWatch();
    if (begun?.region === region.id) { fill(watchFields(begun), {date: begun.date}); focusField('date'); }
    if (!seed) return;
    const prefill = seed.planned ? plannedPrefill(seed.planned, seed.profile, region) : briefAlertPrefill(seed, region);
    fill(prefill.fields, {date: prefill.date});
    setPrefillNotes(prefill.notes);
    focusField('date');
  }, []);
  const busy = sendingTrip.value || deletingAccount.value;
  const [reuse, setReuse] = useState<{omitted: ReuseOmission[]; date: string; copied: boolean} | null>(null);
  // Also unavailable while a Save POST is pending, so the button cannot be pressed twice (existing test pins disabled={unavailable}).
  const unavailable = !region.forecast_points.length || !region.species.length || busy;
  /** After the next draw: the field, or the first answer while how they go is still open. It comes to the middle of the sheet with what stands under it. */
  const focusField = (name: DraftField) => { requestAnimationFrame(() => {
    const at = formRef.current?.querySelector<HTMLElement>(`[name="${name}"]`) ?? formRef.current?.querySelector<HTMLElement>('[name="travel_mode"]');
    at?.focus({preventScroll: true}); at?.closest('div, fieldset')?.scrollIntoView({block: 'center'});
  }); };
  /** After Save's answer, which lies over the foot of the sheet: Save has the focus again if waiting took it, and what has the focus is not under the answer. */
  const showFocus = () => { requestAnimationFrame(() => {
    const now = document.activeElement, at = now && now !== document.body ? now : formRef.current?.querySelector<HTMLElement>('[type="submit"]');
    if (at !== now) (at as HTMLElement | undefined)?.focus({preventScroll: true});
    at?.scrollIntoView({block: 'nearest'});
  }); };
  const fill = (fields: Partial<Record<DraftField, string | number>>, more: Partial<TripDraft>) =>
    setDraft({...newDraft('', draft.species), boat_length_ft: ownLength(), ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, String(value)])), ...more});
  /** Use again: starts the form from a saved trip's still-available parts, clears the date and focuses it. Sends and saves nothing. */
  const useAgain = (trip: SavedTrip) => {
    const r = reuseTrip(trip, region);
    fill(r.fields, r.species === null ? {} : {species: r.species});
    setPrefillNotes([]); setProblem(null); setStatus(null); setPlanned(null);
    setReuse({omitted: r.omitted, date: trip.date, copied: LIMIT_KEYS.some(key => r.fields[key] !== undefined)});
    focusField('date');
  };
  /** Cancel returns focus to the button that asked. */
  const keep = () => { setConfirming(false); setClosing(null); requestAnimationFrame(() => privacy.current?.querySelector<HTMLButtonElement>('[data-delete-account]')?.focus()); };
  /** What a request asked from this render says when it ends. Once a later Save has started, the line is that Save's and this says nothing. */
  const saves = useRef(0), asked = saves.current;
  const tell = (say: Say) => { if (asked === saves.current) setStatus(say); };
  const fail = (error: unknown) => tell(sayError(error));
  /** The answer of a Save or a deletion: what was asked before it came says nothing after it. Without a sheet to say it, it is kept. */
  const settle = (say: Say) => { if (sheetOpen()) { ++saves.current; setStatus(say); } else kept.value = {user: session.user?.id, say}; };
  const reads = useRef(0), shown = useRef(0);
  const refresh = (failed: (error: unknown) => void = fail) => { const read = ++reads.current; return api<{trips: SavedTrip[]; events: AlertEvent[]; terms_needed?: string; records_stay?: boolean; next_trip?: NextTrip; offer?: string}>('trips' + (savedOffer.current ? '?saved=' + encodeURIComponent(savedOffer.current) : '')).then(answer => {
    if (!live.current || read < shown.current) return; // an older list never replaces a newer one
    shown.current = read;
    setTrips(answer);
    setTermsNeeded(Boolean(answer.terms_needed));
    setRecordsStay(answer.records_stay === true);
    setNext(answer.next_trip ?? null);
    setOffer(answer.offer ?? null);
    // Latch on the first upcoming trip; refreshing or changing the list does not start a second rules read.
    const today = dateRange(region.timezone).min;
    if (answer.trips.some(trip => lastDay(trip) >= today)) setRulesNeeded(true);
  }, failed); };
  const refreshFeedback = async () => {
    const mine = ++feedbackRead.current;
    try {
      const d = await api<{feedback: Feedback[]}>('comfort');
      if (live.current && mine === feedbackRead.current) setFeedback(d.feedback);
      return true;
    } catch { return false; }
  };
  useEffect(() => {
    live.current = true;
    void refresh(); void refreshFeedback();
    return () => {
      live.current = false; ++feedbackRead.current;
      if (privacyWork.current !== 'deleting') privacyWork.current?.abort();
    };
  }, []);
  // GET /api/catch-log: this person's own log, read page by page (readRecapCatchLog) once per mount for the past-trip recap.
  // Closing the dialog aborts the chain; a stopped read keeps what it read and says so instead of implying nothing was logged.
  useEffect(() => {
    const ctl = new AbortController();
    void readRecapCatchLog(fetch, ctl.signal).then(r => { if (!ctl.signal.aborted) setCatchRead({...r, loading: false}); });
    return () => ctl.abort();
  }, []);

  const change = (field: DraftField, value: string) => {
    const next = editDraft(draft, field, value, region);
    setDraft(next);
    // The message goes once its problem is gone, whichever field put it right; its room stays until the next Save. A request's outcome stays, but "Trip saved" is not of the trip he begins now.
    // The box he was typing in when it came begins none: he may not have read it yet.
    if (field !== typingIn.current && status && 'id' in status && status.id === 'alerts.status.saved') setStatus(null);
    if (problem && !problem.fixed) { const left = draftProblem(next, region, range); if (left?.field !== problem.field || left.id !== problem.id) setProblem({...problem, fixed: true}); }
    const note = field === 'date' ? 'alerts.problem.date' : field === 'point' ? 'alerts.prefill.area' : (field === 'start_hour' || field === 'end_hour') && next.start_hour && next.end_hour ? 'alerts.prefill.hours' : null;
    if (value && note && prefillNotes.includes(note)) setPrefillNotes(prefillNotes.filter(id => id !== note));
  };
  const save = async (confirmed = false) => {
    if (termsNeeded) { setStatus({terms: 'first'}); document.querySelector<HTMLInputElement>('#accept-terms input')?.focus(); return; }
    const wrong = draftProblem(draft, region, dateRange(region.timezone));
    setProblem(wrong);
    if (wrong) { setStatus(null); focusField(wrong.field); return; }
    // Synchronous guard: a second submit before the first POST settles (a double tap) would create a second pending alert.
    if (sendingTrip.peek() || deletingAccount.peek()) return;
    if (!confirmed && trips?.trips.some(one => one.record_stays && inTheWay.includes(one.id))) {
      setReplacing({draft, next}); return;
    }
    setReplacing(null);
    sendingTrip.value = true; ++saves.current;
    setStatus(null); // the same answer twice is said twice
    const trip = withPlan(tripRequest(draft, region), planned) as SavedTrip;
    try {
      const saved: {offer?: string} = await api('trips', {method: 'POST', body: JSON.stringify({...trip, ...told, ...(inTheWay.length ? {replace: inTheWay, confirmed: confirmed || undefined} : {})})});
      dropWatch(); setPlanned(null); sayWay(draft.travel_mode);
      // The lists from here on name it: its card stays as long as the server still offers it.
      savedOffer.current = saved.offer ?? '';
      if (live.current) setOffer(saved.offer ?? null);
      typingIn.current = (document.activeElement as HTMLInputElement | null)?.name || '';
      settle({id: 'alerts.status.saved', vars: lang => ({trip: `${readableDate(trip.date, lang, region.timezone)}, ${tripHours(trip, lang)}`})});
      void refresh(() => {}); // it is saved, whether or not the list can be read again
    } catch (error) {
      const {status, data} = error as {status?: number; data?: {last_day?: string; record_stays?: boolean}}, day = data?.last_day;
      if (status === 409 && data?.record_stays && inTheWay.length && !confirmed && sheetOpen()) {
        setReplacing({draft, next}); return;
      }
      settle(sayError(error));
      // The button stays shut until what has changed stands above it: the right day at once, the rest with the list.
      if (live.current && day) setNext(old => old && {...old, last_day: day});
      if (live.current && (status === 409 || status === 428)) await refresh(() => {});
    } finally { sendingTrip.value = false; showFocus(); }
  };
  const termsAccepted = () => {
    setStatus({terms: 'done'});
    // The form that had focus leaves the page.
    void refresh().then(() => requestAnimationFrame(() => formRef.current?.querySelector('input')?.focus()));
  };
  const act = (run: () => Promise<unknown>) => () => { run().catch(fail); };
  const remove = (id: string, confirmed?: true, ask?: () => void) => async () => {
    if (sendingTrip.peek() || deletingAccount.peek()) return;
    const from = document.activeElement as HTMLElement | null;
    sendingTrip.value = true;
    try { await api('trips', {method: 'DELETE', body: JSON.stringify({id, confirmed})}); if (sheetOpen()) void refresh(); else settle(null); }
    catch (error) {
      const response = error as {status?: number; data?: {record_stays?: boolean}};
      if (ask && sheetOpen() && response.status === 409 && response.data?.record_stays) ask();
      else settle(sayError(error));
    }
    finally { sendingTrip.value = false; requestAnimationFrame(() => { if (document.activeElement === document.body) from?.focus({preventScroll: true}); }); }
  };
  const ack = ({id, created_at}: AlertEvent) => act(async () => { await api('events/ack', {method: 'POST', body: JSON.stringify({id, created_at})}); void refresh(); });
  // A native dialog closes before its queued close event unmounts the sheet.
  const sheetOpen = () => live.current && !!privacy.current?.closest('dialog[open]');
  useEffect(() => {
    if (!sheetOpen()) return;
    const last = kept.value;
    if (!last) return;
    kept.value = null;
    if (last.user !== session.user?.id) return;
    if (last.say) settle(last.say);
    if (last.say === DELETED) reloadSoon();
    void refresh(last.say ? () => {} : fail); // the list may have been read before the trip was saved or deleted
  }, [kept.value]);
  const exportRecords = async () => {
    if (!sheetOpen() || privacyWork.current || deletingAccount.peek()) return;
    const ctl = new AbortController();
    privacyWork.current = ctl;
    setPrivacyBusy('exporting');
    setStatus(null);
    const current = () => privacyWork.current === ctl && sheetOpen() && !ctl.signal.aborted;
    try {
      const d = await api('privacy', {signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(20000)])});
      if (!current()) return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], {type: 'application/json'}));
      try {
        const a = document.createElement('a');
        a.href = url; a.download = 'SkipperCast-private-records.json'; a.click();
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    } catch (error) { if (current()) fail(error); }
    finally {
      if (privacyWork.current === ctl) {
        privacyWork.current = null;
        if (sheetOpen()) setPrivacyBusy(null);
      }
    }
  };
  const deleteAll = async () => {
    const pending = privacyWork.current;
    if (pending === 'deleting' || deletingAccount.peek() || sendingTrip.peek()) return;
    deletingAccount.value = true;
    privacyWork.current = 'deleting';
    pending?.abort();
    setPrivacyBusy('deleting');
    setConfirming(false); setClosing(null);
    try {
      await api('privacy', {method: 'DELETE', body: JSON.stringify({confirmed: true, closing: closing?.yes})});
      settle(DELETED);
      addEventListener('pagehide', tellNextPage, {once: true});
      reloadSoon();
    } catch (error) {
      privacyWork.current = null;
      deletingAccount.value = false;
      setPrivacyBusy(null);
      // He has a paid plan: nothing is deleted yet, and the question comes again with what that means.
      const plan = (error as {data?: {closing?: Closing}}).data?.closing;
      if (plan && sheetOpen()) { setClosing(plan); setConfirming(true); return; }
      settle(sayError(error));
    }
  };
  const sendComfort = async (event: TargetedSubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (comfortPending.current) return;
    comfortPending.current = true; setComfortBusy(true); ++feedbackRead.current;
    const f = new FormData(event.currentTarget);
    try {
      await api('comfort', {method: 'POST', body: JSON.stringify(comfortBody(region.id, Number(f.get('rating')), String(f.get('phase'))))});
      if (!live.current) return;
      setComfortStatus({id: 'alerts.status.comfort'});
      await refreshFeedback();
    } catch (error) { if (live.current) setComfortStatus(sayError(error)); }
    finally { comfortPending.current = false; if (live.current) setComfortBusy(false); }
  };
  const removeComfort = async (id: string) => {
    if (!id || comfortPending.current) return;
    comfortPending.current = true; setComfortBusy(true); setRemoving(id); ++feedbackRead.current;
    const visible = (feedback ?? []).slice(0, 5).filter(f => f.id);
    const index = visible.findIndex(f => f.id === id);
    const focusIds = [...visible.slice(index + 1), ...visible.slice(0, index).reverse()].map(f => f.id!);
    try {
      await api(`comfort/${encodeURIComponent(id)}`, {method: 'DELETE'});
      if (!live.current) return;
      setFeedback(rows => rows?.filter(f => f.id !== id) ?? []);
      focusAfterRemoval.current = focusIds;
      setComfortStatus({id: 'alerts.comfort.removed'});
      if (!await refreshFeedback() && live.current) setComfortStatus({id: 'alerts.comfort.refreshFailed'});
    } catch (error) {
      if (!live.current) return;
      focusAfterRemoval.current = [id];
      if ((error as {status?: number}).status === 404) {
        setComfortStatus({id: 'alerts.comfort.unavailable'});
        await refreshFeedback();
      } else setComfortStatus(sayError(error));
    } finally {
      comfortPending.current = false;
      if (live.current) { setComfortBusy(false); setRemoving(null); }
    }
  };

  return (
    <>
      {lang === 'es' ? <p class="small" id="alerts-english">{t('alerts.english', lang)}</p> : null}
      <details class="insight-card" open>
        <summary>{t('alerts.myAlerts', lang)}</summary>
        {termsNeeded ? <TermsFirst accepted={termsAccepted} /> : null}
        <TripForm region={region} lang={lang} draft={draft} change={change} onSubmit={e => { e.preventDefault(); if (!askingToReplace) void save(); }} range={range} species={choice.options} problem={problem} disabled={unavailable} form={formRef}
          before={carried ? <p id="trip-carries" class="trip-wide" role="status"><strong>{carried}</strong>{inTheWay.length ? ' ' + COVER_COPY[lang].way(inTheWay.map(nameOf).filter(Boolean), draft.date && dayOf(draft.date)) : ''}</p> : null}
          saveLabel={inTheWay.length ? COVER_COPY[lang].replace : warned ? COVER_COPY[lang].save : undefined} />
        {askingToReplace ? <ConfirmTrip yes={COVER_COPY[lang].replace} disabled={unavailable} onConfirm={() => void save(true)}
          onCancel={() => { setReplacing(null); formRef.current?.querySelector<HTMLButtonElement>('[type="submit"]')?.focus(); }} /> : null}
        {planned ? <p class="small" id="trip-planned">{COVER_COPY[lang].planned}</p> : null}
        {offer && Card && (boatDraft || !draft.travel_mode) ? <Card.c trip={offer} /> : null}
        {seed ? <p class="small" role="status">{prefillNotes.map(id => t(id, lang)).join(' ')}</p> : null}
        <p id="reuse-status" role="status" class="small">{reuse ? reuseStatus(reuse.omitted, lang) : ''}</p>
        {boatDraft && reuse?.copied ? <p class="small" id="trip-limits-note">{reuseLimitsNote(readableDate(reuse.date, lang, region.timezone), lang)}</p> : null}
        {warned ? null : <p class="small">{t('alerts.purpose', lang)}</p>}
        <div class="inavx-actions">
          <TestNotification device={device} stopping={stopping} say={tell} refresh={() => { setDevice(null); checkDevice(); }} />
          {deviceButtons(device).enable ? <Button size="sm" onClick={() => { enablePush(session.publicKey).then(() => tell({id: 'alerts.status.enabled'}), fail).finally(checkDevice); }}>{t('alerts.enable', lang)}</Button> : null}
          {(['device', 'all'] as const).filter(scope => scope === 'all' || deviceButtons(device).stopDevice).map(scope => <Button key={scope} size="sm" disabled={stopping} onClick={() => { setStopping(true); stopNotificationsId(scope).then(id => tell({id}), fail).finally(() => { setStopping(false); checkDevice(); }); }}>{t(scope === 'device' ? 'alerts.stopDevice' : 'alerts.stopAll', lang)}</Button>)}
        </div>
        <p id="device-status" role="status" class="small">{device ? deviceLine(device, lang) : ''}</p>
        <p id="alert-status" role="status"><Said say={status} lang={lang} /></p>
        {digest ? <section aria-labelledby="weekend-heading">
          <h3 id="weekend-heading">{t('alerts.weekend', lang)}</h3>
          <p style={{whiteSpace: 'pre-line'}}>{toText(digest, lang)}</p>
          <p class="small">{t('alerts.weekendNote', lang)}</p>
        </section> : null}
        {trips ? <SavedTrips recaps={tripRecaps(trips.trips, trips.events, feedback ?? [], range.min, catchRead.entries, region.timezone)} names={names} remove={remove} useAgain={useAgain} read={catchRead} events={trips.events} timeZone={region.timezone} regionId={region.id} rules={rules} busy={busy} /> : <div id="saved-trips" />}
        {trips?.events.length ? (
          <details id="alert-history">
            <summary>{t('alerts.recent', lang, {n: trips.events.length})}</summary>
            {trips.events.map(e => (
              <article key={e.id}>
                <strong>{eventLine(e, lang)}</strong>
                <p lang={only} style={{whiteSpace: 'pre-line'}}>{e.message}</p>
                {!['read', 'delivered'].includes(e.status) ? <Button size="sm" variant="quiet" onClick={ack(e)}>{t('alerts.markRead', lang)}</Button> : null}
              </article>
            ))}
          </details>
        ) : null}
        <details ref={privacy}>
          <summary>{t('alerts.privacy.summary', lang)}</summary>
          <p>{t('alerts.privacy.body', lang)}</p>
          <Button size="sm" disabled={privacyBusy !== null || deletingAccount.value} onClick={exportRecords}>{t('alerts.export', lang)}</Button>{' '}
          <Button data-delete-account size="sm" disabled={confirming || busy} onClick={() => setConfirming(true)}>{t('alerts.deleteAccount', lang)}</Button>{' '}
          <a href="#account">{t('alerts.accountLink', lang)}</a>
          {confirming ? <ConfirmDelete closing={closing} stays={recordsStay} onConfirm={deleteAll} onCancel={keep} disabled={busy} /> : null}
        </details>
      </details>
      <details id="comfort-feedback">
        <summary>{t('alerts.comfort.title', lang)}</summary>
        <form id="comfort-form" class="insight-form" onSubmit={e => void sendComfort(e)}>
          <label>{t('alerts.comfort.phase', lang)}<select name="phase"><option value="outbound">{t('alerts.comfort.outbound', lang)}</option><option value="fishing">{t('alerts.comfort.fishing', lang)}</option><option value="return">{t('alerts.comfort.return', lang)}</option></select></label>
          <label>{t('alerts.comfort.rating', lang)}<input name="rating" type="number" min="1" max="10" defaultValue="7" required /></label>
          <Button type="submit" disabled={comfortBusy}>{t('alerts.comfort.save', lang)}</Button>
        </form>
        <p id="comfort-status" role="status"><Said say={comfortStatus} lang={lang} /></p>
        {feedback ? (
          <div id="comfort-history" ref={history}>
            <p class="small" ref={historySummary} tabIndex={-1}>{feedbackSummary(feedback.length, lang)}</p>
            {feedback.length > 5 ? <p class="small">{t('alerts.comfort.latestFive', lang)}</p> : null}
            <p class="small">{t('alerts.comfort.history', lang)}</p>
            {feedback.slice(0, 5).map((f, i) => {
              const date = feedbackDate(f.observed_at, region.timezone, lang === 'es' ? 'es' : 'en-US');
              return <p key={f.id || i}>{date} · {f.rating}/10 · {feedbackPhase(f, lang)}{' '}
                {f.id ? <Button size="sm" variant="quiet" data-comfort-id={f.id} disabled={comfortBusy}
                  aria-label={t('alerts.comfort.removeAria', lang, {date, rating: f.rating})}
                  onClick={() => void removeComfort(f.id!)}>{t(removing === f.id ? 'alerts.comfort.removing' : 'alerts.comfort.remove', lang)}</Button> : null}
              </p>;
            })}
          </div>
        ) : null}
      </details>
    </>
  );
}

/** The alerts dialog's body for `regionId`; the alert species starts on the app's target when the region lists it. */
export function TripAlerts({regionId, target, seed}: {regionId: string; target: string | null; seed?: BriefAlertSeed}) {
  const [loaded, setLoaded] = useState<Loaded>({state: 'loading'});
  const lang = language.value;
  useEffect(() => {
    let live = true;
    setLoaded({state: 'loading'});
    load(regionId).then(l => { if (live) setLoaded(l); }, (e: Error) => { if (live) setLoaded({state: 'error', say: sayError(e)}); });
    return () => { live = false; };
  }, [regionId]);
  return (
    <div class="app-alerts" id="trip-alerts">
      {loaded.state === 'loading' ? <p role="status">{t('alerts.loading', lang)}</p>
        : loaded.state === 'error' ? <p role="status"><Said say={loaded.say} lang={lang} /></p>
        : loaded.state === 'offline' ? <p>{t('alerts.offline', lang)}</p>
        : loaded.state === 'disabled' ? <p>{t('alerts.disabled', lang)}</p>
        : loaded.state === 'signed-out' ? <SignedOut href={loaded.href} />
        : <SignedIn key={loaded.region.id} session={loaded.session} region={loaded.region} target={target} seed={seed?.region === loaded.region.id ? seed : undefined} />}
    </div>
  );
}
