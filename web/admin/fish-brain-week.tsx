// Fish Brain FB05 "Next seven days" (specs 014 FB05, DESIGN-BRAIN.md "Choose one"; AGE-2238): the best window across today
// and the next six Pacific dates for one trial trip, or why not, from POST /api/admin/fish-brain/week (server/advisor/
// fish-brain-week.ts: FB04's evaluator once per covered free date, on one frozen forecast issue). The drawer shows one
// window or a reason per date; "no forecast yet" differs from "no compatible window". "Too far" asks to confirm before it
// limits the trip; the area, trip, free time, days and corrections live in this component's memory for the visit only:
// sent in the request body (never a URL), never saved; reload or Reset clears them. Early, unproven.
import {useEffect, useState} from 'preact/hooks';

interface SpotData {forecast_issued: string; wind_run: string; waves_run: string; alerts_checked: string | null; closures_checked: string | null; rules_checked: string | null; day: string; local_surf?: string | null; rules_watch?: string; groundfish_watch?: string; mpa_watch?: string; book_watch?: string}
interface SpotResult {decision: string; instruction: string; reasons: string[]; window: {start: string; end: string; return_by?: string} | null;
  where: {area: string; sector?: string; launch?: string} | null; data_age_h: number | null; label: string; unknowns: {id: string; why: string}[]; data: SpotData;
  habitat?: SpotHabitat | null}
/** FB06: the answered place's habitat lines (server/advisor/fish-brain-spot.ts PlaceHabitat); each text names its source and age. */
export interface SpotHabitat {place: string; version: string; records: {layer: string; source_id: string; data_age: string | null; footprint: string; text: string}[]}
/** "Measured here" lines first, then "Not measured here"; each text already carries its source and data age. */
export const habitatLines = (h: SpotHabitat | null | undefined): string[] =>
  !h ? [] : [...h.records.filter(r => r.footprint === 'covered'), ...h.records.filter(r => r.footprint !== 'covered')].map(r => r.text);
/** Unknowns not already shown as a "Not measured here" line. */
export const otherUnknowns = <U extends {why: string}>(unknowns: U[], h: SpotHabitat | null | undefined): U[] => {
  const shown = new Set(habitatLines(h));
  return unknowns.filter(u => !shown.has(u.why));
};
export interface WeekDay {date: string; state: string; decision: string | null; why: string; result: SpotResult | null}
export interface TooFar {below_nmi?: number | null; places?: string[]}
export interface WeekCard {
  label: string; recipe: string; spot_recipe: string; region_id: string; region_name: string; precision: string; today: string; issued_at: string; as_of: string;
  covered: string[]; only_today: boolean; headline: string; reasons: string[]; best: {date: string; result: SpotResult} | null; days: WeekDay[];
  too_far: {question: string; apply: TooFar} | null; corrections: string[]; data: SpotData | null; preset: string;
  trip: {available: {start: string; end: string}};
  presets: {id: string; title: string; mode: string; start: string; end: string}[]; regions: {id: string; name: string; precision: string}[];
}
export interface WeekAsk {region: string; preset: string; days: string[] | null; start: string | null; end: string | null; too_far: TooFar}

export const WEEK_COPY = {
  heading: 'Next seven days',
  intro: (from: string, issued: string, asOf: string) => `Today (${from}) and the next six dates from the forecast issued ${issued}, replayed as of ${asOf}. One window or why not; the same spot check as the trial below, once per date.`,
  area: 'Area', trip: 'Trip', from: 'Free from', to: 'Back by', days: 'Free days',
  session: 'Kept on this page only: sent with each request, never saved, cleared when you reload or reset.',
  tooFar: 'Too far', confirm: 'Yes, limit it', cancel: 'Cancel', reset: 'Reset',
  drawer: 'Each date', onlyToday: 'Only today is covered by the forecast.',
  habitat: 'Measured here / Not measured here',
  sources: (d: SpotData) => `Forecast issued ${d.forecast_issued} (wind run ${d.wind_run}, waves run ${d.waves_run}); alerts checked ${d.alerts_checked ?? 'not'}; closures checked ${d.closures_checked ?? 'not'}; rules table checked ${d.rules_checked ?? 'not'}.${d.local_surf ? ` Local surf check: ${d.local_surf}.` : ''}${d.rules_watch ? ` In-season changes: ${d.rules_watch}.` : ''}${d.groundfish_watch ? ` Groundfish rules: ${d.groundfish_watch}.` : ''}${d.mpa_watch ? ` Protected-area pages: ${d.mpa_watch}.` : ''}${d.book_watch ? ` Booklet and general rules: ${d.book_watch}.` : ''}`,
  age: (h: number) => `forecast ${h} h old at the replay time`,
  states: {'not-free': 'Not free', 'no-forecast': 'No forecast yet', 'no-trip': 'No trip', 'no-place': 'No call'} as Record<string, string>,
  decisions: {'go': 'Worth considering', 'skip': 'Skip', 'do-not-target': 'Do not target', 'cannot-recommend': 'Cannot recommend', 'no-call': 'No call'} as Record<string, string>,
  footer: 'A replay on one frozen forecast issue, the rules table and the public place index. Catch odds are outside it, and so is legal or navigational clearance: check current NWS marine alerts and CDFW rules before you go.',
  loading: 'Loading the week…', failed: 'The week did not load.',
};
const C = WEEK_COPY;
const tone = (d: string | null) => (d === 'go' ? 'is-go' : d === 'skip' || d === 'do-not-target' ? 'is-rough' : 'is-caution');
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {weekday: 'short', timeZone: 'UTC'});

/** The week's API read: a same-origin POST (the trip stays out of the URL), never cached. */
export async function postWeek(ask: WeekAsk): Promise<WeekCard> {
  const response = await fetch('/api/admin/fish-brain/week', {method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify(ask)});
  const data = await response.json().catch(() => null) as WeekCard | null;
  if (!response.ok || !data || !('days' in data)) throw new Error(`HTTP ${response.status}`);
  return data;
}

export const FIRST_ASK: WeekAsk = {region: 'morro-bay', preset: 'psl-skiff', days: null, start: null, end: null, too_far: {}};
/** A confirmed "too far" merged into the session's corrections: the lower round-trip ceiling, every beach left out. */
export function mergeTooFar(had: TooFar, add: TooFar): TooFar {
  const below = [had.below_nmi, add.below_nmi].filter((x): x is number => typeof x === 'number');
  return {...(below.length ? {below_nmi: Math.min(...below)} : {}), places: [...new Set([...(had.places ?? []), ...(add.places ?? [])])]};
}

/** What the drawer shows. `card` is the last answer received (its area, trip and date lists keep the controls usable);
 * it answers the current ask only when `state` is 'ready'. */
export interface WeekSnapshot {ask: WeekAsk; card: WeekCard | null; state: 'loading' | 'ready' | 'failed'; asking: boolean}
export interface WeekSession {start(): void; stop(): void; change(patch: Partial<WeekAsk>): void; setAsking(on: boolean): void; confirm(): void; reset(): void}
/**
 * The drawer's session, kept in memory only. Every change of the ask marks the shown answer stale ('loading': the view hides
 * the old result and its "too far" question) and drops an open question; only the response for the latest ask is taken,
 * and "too far" is confirmed only against an answer to the current ask.
 */
export function weekSession(post: (ask: WeekAsk) => Promise<WeekCard>, notify: (s: WeekSnapshot) => void): WeekSession {
  let snap: WeekSnapshot = {ask: FIRST_ASK, card: null, state: 'loading', asking: false};
  let seq = 0, live = false;
  const emit = (patch: Partial<WeekSnapshot>) => { snap = {...snap, ...patch}; if (live) notify(snap); };
  const load = (ask: WeekAsk) => {
    const mine = ++seq;
    emit({ask, state: 'loading', asking: false});
    post(ask).then(card => { if (mine === seq) emit({card, state: 'ready'}); }, () => { if (mine === seq) emit({state: 'failed'}); });
  };
  return {
    start() { live = true; load(snap.ask); },
    stop() { live = false; seq++; },
    change(patch) { load({...snap.ask, ...patch}); },
    setAsking(on) { emit({asking: on && snap.state === 'ready' && !!snap.card?.too_far}); },
    confirm() { const offer = snap.state === 'ready' ? snap.card?.too_far : null; if (offer) load({...snap.ask, too_far: mergeTooFar(snap.ask.too_far, offer.apply)}); },
    reset() { load(FIRST_ASK); },
  };
}

export function WeekDrawer() {
  const [snap, setSnap] = useState<WeekSnapshot>({ask: FIRST_ASK, card: null, state: 'loading', asking: false});
  const [session] = useState(() => weekSession(postWeek, setSnap));
  useEffect(() => { session.start(); return () => session.stop(); }, [session]);
  return <WeekView card={snap.card} state={snap.state} ask={snap.ask} asking={snap.asking} change={session.change} setAsking={session.setAsking}
    confirm={session.confirm} reset={session.reset} />;
}

/** The drawer itself (pure: the session above owns the request). While a changed ask loads, only the controls stay. */
export function WeekView({card, state, ask, asking, change, setAsking, confirm, reset}: {card: WeekCard | null; state: string; ask: WeekAsk; asking: boolean;
    change: (patch: Partial<WeekAsk>) => void; setAsking: (on: boolean) => void; confirm: () => void; reset: () => void}) {
  const value = (e: Event) => (e.currentTarget as HTMLInputElement | HTMLSelectElement).value;
  const all = card?.days.map(d => d.date) ?? [];
  const toggle = (date: string) => { const on = ask.days ?? all; change({days: on.includes(date) ? on.filter(d => d !== date) : [...on, date].sort()}); };
  const preset = card?.presets.find(p => p.id === ask.preset);
  return (
    <section aria-labelledby="fb-week">
      <h3 id="fb-week">{C.heading}</h3>
      <p class="admin-hint">{C.session}</p>
      {card ? (
        <div class="admin-filters">
          <label><span>{C.area}</span>
            <select value={ask.region} onChange={e => change({region: value(e)})}>
              {card.regions.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </label>
          <label><span>{C.trip}</span>
            <select value={ask.preset} onChange={e => change({preset: value(e), start: null, end: null, too_far: {}})}>
              {card.presets.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
            </select>
          </label>
          <label><span>{C.from}</span><input type="time" value={ask.start ?? preset?.start ?? ''} onChange={e => change({start: value(e) || null})} /></label>
          <label><span>{C.to}</span><input type="time" value={ask.end ?? preset?.end ?? ''} onChange={e => change({end: value(e) || null})} /></label>
          <fieldset><legend>{C.days}</legend>
            {card.days.map(d => <label key={d.date}><input type="checkbox" checked={(ask.days ?? all).includes(d.date)} onChange={() => toggle(d.date)} /> {weekday(d.date)} {d.date.slice(5)}</label>)}
          </fieldset>
          <button type="button" class="admin-button" onClick={reset}>{C.reset}</button>
        </div>
      ) : null}
      {state === 'failed' ? <p class="admin-error" role="alert">{C.failed}</p> : state !== 'ready' || !card ? <p role="status">{C.loading}</p> : (
        <article class="admin-health" aria-labelledby="fb-week-head">
          <h4 id="fb-week-head" class={tone(card.best ? 'go' : card.days.find(d => d.state === 'call')?.decision ?? null)}>{card.headline}</h4>
          <p>{card.region_name} · {card.precision} · <em>{card.label}</em> · {card.recipe} / {card.spot_recipe}</p>
          {card.reasons.length ? <ul>{card.reasons.map(r => <li key={r}>{r}</li>)}</ul> : null}
          {habitatLines(card.best?.result.habitat).length ? <><p>{C.habitat}</p><ul>{habitatLines(card.best?.result.habitat).map(t => <li key={t}>{t}</li>)}</ul></> : null}
          {card.only_today ? <p>{C.onlyToday}</p> : null}
          {card.corrections.length ? <p><strong>{card.corrections.join(' ')}</strong></p> : null}
          {card.too_far ? (asking
            ? <p role="group">{card.too_far.question}{' '}
              <button type="button" class="admin-button" onClick={confirm}>{C.confirm}</button>{' '}
              <button type="button" class="admin-button" onClick={() => setAsking(false)}>{C.cancel}</button></p>
            : <p><button type="button" class="admin-button" onClick={() => setAsking(true)}>{C.tooFar}</button></p>) : null}
          <details open>
            <summary>{C.drawer}</summary>
            <ul>{card.days.map(d => (
              <li key={d.date} class={d.state === 'call' ? tone(d.decision) : undefined}>
                <strong>{weekday(d.date)} {d.date}</strong>: {d.state === 'call' ? C.decisions[d.decision ?? ''] ?? d.decision : C.states[d.state] ?? d.state}
                {d.result?.window ? ` · ${d.result.window.start}-${d.result.window.end}${d.result.window.return_by ? `, back by ${d.result.window.return_by}` : ''}` : ''} · {d.why}
                {habitatLines(d.result?.habitat).length ? <ul aria-label={C.habitat}>{habitatLines(d.result?.habitat).map(t => <li key={t}>{t}</li>)}</ul> : null}
              </li>
            ))}</ul>
          </details>
          <p class="admin-meta">{C.intro(card.today, card.issued_at, card.as_of)}</p>
          {card.data ? <p class="admin-meta">{C.sources(card.data)}{card.best?.result.data_age_h != null ? ` ${C.age(card.best.result.data_age_h)}.` : ''}</p> : null}
          <p class="admin-hint">{C.footer}</p>
        </article>
      )}
    </section>
  );
}
