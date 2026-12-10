// Fish Brain card clarity (AGE-2433, specs/work-flow/work/SKIPPERCAST/fish-brain-card-clarity-1209.md): the private spot
// answer as G reads it on a phone. Two questions first, WHERE (a beach, pier or launch) and then HOW (only the ways that
// place allows: shore, pier, kayak or boat; one way is chosen for you), and nothing else is asked (G 12-09, the journey
// outline approved on AGE-2481: Where, then How, then the answer). Each place's answer then leads with one headline
// (Go, Skip or Can't tell, plus the window on a go), gives two or three plain reasons and one line of what was assumed,
// and keeps the rest in a collapsed Details block: window, forecast age, local surf check, exposure, habitat, unknowns
// and sources.
// The answers come from GET /api/admin/fish-brain/spot (server/advisor/fish-brain-spot-card.ts, FB04 and wave 2), and the
// evaluator is unchanged. The assumed line comes from the request the server actually evaluated, so it cannot drift from
// the call. The choices live in this component's memory only: they are not put in the URL, saved or sent beyond the place
// id. Admin only. Early, unproven.
import {useEffect, useState} from 'preact/hooks';
import {ADMIN_COPY} from '../advisor/copy.ts';
import {ApiError, when} from './api.ts';
import {habitatLines, otherUnknowns, type SpotHabitat} from './fish-brain-week.tsx';

interface SpotPart {kind: string; ft: number; period_s: number | null; from_deg: number; incidence: number; fan: string; exposure: string}
/** The request the server evaluated (server/advisor/fish-brain-spot.ts SpotRequest), as far as the assumed line reads it. */
export interface SpotAsked {
  mode: string; date?: string; available: {start: string; end: string}; fish_min: number; target: string; surf_limit_ft?: number;
  overhead_min?: number; speed_kt?: number; paddle_kt?: number; range_nmi?: number; fuel_gal?: number; reserve_gal?: number; max_gust_kt?: number;
  max_wind_kt?: number; max_wave_ft?: number;
}
export interface SpotAnswer {
  id: string; title: string; request?: SpotAsked;
  result: {decision: string; mode?: string; instruction: string; reasons: string[]; window: {start: string; end: string; return_by?: string} | null;
    where: {area: string; sector?: string} | null; data_age_h: number | null; unknowns: {id: string; why: string}[];
    exposure: {id: string; normal_deg: number; parts: SpotPart[]}[] | null; habitat?: SpotHabitat | null;
    data?: {local_surf: string | null; beach_alerts?: string | null; bar?: string | null; forecast_issued?: string; alerts_checked?: string | null; closures_checked?: string | null; rules_checked?: string | null}};
}
export type PlaceKind = 'shore' | 'launch' | 'pier';
export interface SpotPlace {id: string; name: string; kind: PlaceKind; substrate?: string}
export interface SpotCard {label: string; recipe: string; frozen_day: string; issued_at: string; as_of: string; served_at: string; answers: SpotAnswer[];
  places?: SpotPlace[]}

export const SPOT_COPY = {
  heading: 'Ask Fish Brain',
  intro: (day: string, issued: string, asOf: string) => `Answers for ${day} from the forecast issued ${issued}, replayed as of ${asOf} (its last alert and closure check).`,
  where: 'Where will you fish?',
  how: 'How will you fish?',
  pickPlace: '— choose a place —',
  startOver: 'Start over',
  session: 'Only where and how are asked. Your choices stay on this page: not saved, cleared when you reload.',
  trial: 'The trial trips',
  noPlaces: 'No public places are indexed yet, so Fish Brain can’t tell.',
  kinds: {shore: 'Beaches', pier: 'Piers', launch: 'Launches'} as Record<PlaceKind, string>,
  notIndexed: (kinds: string[]) => `No ${kinds.join(' or ').toLowerCase()} are indexed yet.`,
  assumed: 'Assumed',
  assumedWhy: 'Not asked yet. Fish Brain will ask about one of these only when it would change the call.',
  details: (n: number) => (n ? `Details · ${n} not checked` : 'Details'),
  exposure: 'Exposure at the start of your free time',
  window: 'Window',
  where_: 'Where',
  age: 'Forecast age at the replay time',
  surf: 'Local surf check',
  noSurf: 'none in force for this place at the replay time',
  beach: 'NWS beach hazard alerts',
  noBeach: 'not checked for this place at the replay time',
  bar: 'Bar estimate (not a Coast Guard bar status)',
  unknowns: 'Could not check',
  habitat: 'Measured here / Not measured here',
  recheck: 'Before you leave, get a fresh official check of alerts, closures and conditions (current NWS marine alerts and CDFW rules): this answer replays one frozen forecast day.',
  placesLoading: 'Loading the places…',
  placesFailed: 'The list of places did not load, so Fish Brain can’t ask where yet. Reload to try again.',
  headlines: {'go': 'Go', 'skip': 'Skip', 'do-not-target': 'Skip', 'cannot-recommend': 'Can’t tell', 'no-call': 'Can’t tell'} as Record<string, string>,
  modes: [
    {id: 'shore', label: 'Shore', kind: 'shore'},
    {id: 'pier', label: 'Pier', kind: 'pier'},
    {id: 'kayak', label: 'Kayak', kind: 'launch'},
    {id: 'boat', label: 'Boat', kind: 'launch'},
  ] as {id: string; label: string; kind: PlaceKind}[],
};
const S = SPOT_COPY;
const KINDS: PlaceKind[] = ['shore', 'pier', 'launch'];
/** The ways of fishing a place of this kind allows, in button order (a launch: kayak or boat; a beach: shore only). */
export const waysFor = (kind: PlaceKind | undefined): string[] => S.modes.filter(m => m.kind === kind).map(m => m.id);

export const toneOf = (decision: string): string => (decision === 'go' ? 'is-go' : decision === 'skip' || decision === 'do-not-target' ? 'is-rough' : 'is-caution');
const sentence = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
/** "2026-12-10" -> "Thu, Dec 10" (the trip date is a Pacific calendar date, read at noon UTC so no zone moves it). */
export const dayName = (date: string): string => {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString('en-US', {weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC'});
};
const hours = (min: number): string => (min % 60 === 0 ? `${min / 60} h` : `${(min / 60).toFixed(1).replace(/\.0$/, '')} h`);

/** One line of what the server assumed for this answer, from the request it evaluated; empty when it sent none. */
export function assumedLine(r: SpotAsked | undefined): string {
  if (!r) return '';
  const parts = [`free ${r.available.start}-${r.available.end}`, `at least ${hours(r.fish_min)} fishing`, r.target];
  if (r.surf_limit_ft !== undefined) parts.push(`surf up to ${r.surf_limit_ft} ft`);
  if (r.speed_kt !== undefined) parts.push(`a skiff at ${r.speed_kt} kt`);
  if (r.paddle_kt !== undefined) parts.push(`paddling at ${r.paddle_kt} kt`);
  if (r.range_nmi !== undefined) parts.push(`${r.range_nmi} nmi range`);
  if (r.fuel_gal !== undefined) parts.push(`${r.fuel_gal} gal fuel${r.reserve_gal !== undefined ? ` (keep ${r.reserve_gal})` : ''}`);
  if (r.max_gust_kt !== undefined) parts.push(`gusts up to ${r.max_gust_kt} kt`);
  if (r.max_wind_kt !== undefined) parts.push(`wind up to ${r.max_wind_kt} kt`);
  if (r.max_wave_ft !== undefined) parts.push(`waves up to ${r.max_wave_ft} ft`);
  return parts.join(' · ');
}

/** What the first screen of one answer shows: one headline, at most three plain reasons, and the window on a go. */
export function answerView(a: SpotAnswer): {headline: string; tone: string; window: string; reasons: string[]; assumed: string} {
  const r = a.result;
  const w = r.decision === 'go' && r.window ? `${r.window.start}-${r.window.end}${r.window.return_by ? `, back by ${r.window.return_by}` : ''}` : '';
  return {headline: S.headlines[r.decision] ?? S.headlines['no-call']!, tone: toneOf(r.decision), window: w,
    reasons: r.reasons.slice(0, 3).map(sentence), assumed: assumedLine(a.request)};
}

/** One place's answer: headline, reasons and assumed line first; everything else collapsed. */
export function AnswerCard({answer: a, day}: {answer: SpotAnswer; day: string}) {
  const v = answerView(a);
  const r = a.result;
  const mode = r.mode ?? a.request?.mode;
  const habitat = habitatLines(r.habitat);
  const unknowns = otherUnknowns(r.unknowns, r.habitat).filter(u => u.id !== 'departure_recheck');
  return (
    <article class="fb-answer" aria-labelledby={`fb-answer-${a.id}`}>
      <p class="fb-answer-place">{a.title} · {dayName(day)}</p>
      <h3 id={`fb-answer-${a.id}`} class={`fb-answer-headline ${v.tone}`}>{v.headline}{v.window ? <span class="fb-answer-window"> {v.window}</span> : null}</h3>
      {r.decision === 'go' && r.where ? <p class="fb-answer-where">{r.where.area}{r.where.sector ? `, ${r.where.sector}` : ''}</p> : null}
      <ul class="fb-answer-reasons">{v.reasons.map(t => <li key={t}>{t}</li>)}</ul>
      {v.assumed ? <p class="fb-answer-assumed"><strong>{S.assumed}:</strong> {v.assumed}. <span class="admin-muted">{S.assumedWhy}</span></p> : null}
      <p class="fb-answer-recheck">{S.recheck}</p>
      <details class="fb-answer-details">
        <summary>{S.details(unknowns.length)}</summary>
        {r.instruction ? <p>{r.instruction}</p> : null}
        <dl class="admin-fields">
          {r.window ? <><dt>{S.window}</dt><dd>{r.window.start}-{r.window.end}{r.window.return_by ? `, back by ${r.window.return_by}` : ''}</dd></> : null}
          {r.where ? <><dt>{S.where_}</dt><dd>{r.where.area}{r.where.sector ? `, ${r.where.sector}` : ''}</dd></> : null}
          <dt>{S.age}</dt><dd>{r.data_age_h === null ? '—' : `${r.data_age_h} h`}</dd>
          {mode !== 'boat' ? <><dt>{S.surf}</dt><dd>{r.data?.local_surf ?? S.noSurf}</dd></> : null}
          {mode === 'shore' || mode === 'pier' ? <><dt>{S.beach}</dt><dd>{r.data?.beach_alerts ?? S.noBeach}</dd></> : null}
          {r.data?.bar ? <><dt>{S.bar}</dt><dd>{r.data.bar}</dd></> : null}
        </dl>
        {unknowns.length ? <><h4>{S.unknowns}</h4><ul>{unknowns.map(u => <li key={u.id}>{sentence(u.why)}</li>)}</ul></> : null}
        {r.exposure?.length ? <><h4>{S.exposure}</h4><ul>{r.exposure.map(e => (
          <li key={e.id}>faces {e.normal_deg}°: {e.parts.map(p => `${p.kind} ${p.ft} ft from ${p.from_deg}° ${p.exposure} (${p.fan})`).join('; ')}</li>
        ))}</ul></> : null}
        {habitat.length ? <><h4>{S.habitat}</h4><ul>{habitat.map(t => <li key={t}>{t}</li>)}</ul></> : null}
      </details>
    </article>
  );
}

/** `place`: one indexed public place by id (wave 2, AGE-2378); empty for the trial trips. A launch asked with `how`
 *  'kayak' is sent with mode=kayak (the route's only other launch mode is the default boat). */
export async function getSpotTrial(place = '', how = ''): Promise<SpotCard> {
  const query = place ? `?place=${encodeURIComponent(place)}${how === 'kayak' ? '&mode=kayak' : ''}` : '';
  const response = await fetch(`/api/admin/fish-brain/spot${query}`, {credentials: 'same-origin', cache: 'no-store'});
  const data = await response.json().catch(() => null) as SpotCard | {error?: string} | null;
  if (!response.ok || !data || !('answers' in data)) throw new ApiError(response.status, (data && 'error' in data && data.error) || `HTTP ${response.status}`);
  return data;
}

export type Load = 'loading' | 'ready' | 'failed';
/** What the ask shows. `card` is the answer to the current place, never an older one; `places` is the index's state. */
export interface AskSnapshot {how: string; place: string; places: SpotPlace[]; placesState: Load; card: SpotCard | null; state: Load}
export interface AskSession {start(): void; stop(): void; setHow(how: string): void; setPlace(place: string): void; reset(): void}

/**
 * The ask's session, kept in memory only (the place id is the one thing sent, as before). Every new place drops the
 * shown answer at once ('loading') and only the reply to the newest request is taken (success or failure), so an answer
 * never shows under another place, and an older ask of the same place (A, B, A) never replaces the newer one. The
 * index of places comes with the first reply; until it arrives (or if it fails) the Where question
 * says loading (or failed), not "none indexed".
 * Where comes first (G 12-09): a place keeps the chosen way if it allows it, takes its only way (a beach: shore), or
 * waits for How (a launch: kayak or boat) with nothing asked and no answer shown. A way the place does not allow is
 * ignored, so a place is never asked about by the wrong way.
 */
export function askSession(get: (place: string, how: string) => Promise<SpotCard>, notify: (s: AskSnapshot) => void): AskSession {
  let snap: AskSnapshot = {how: '', place: '', places: [], placesState: 'loading', card: null, state: 'loading'};
  let live = false;
  let asked = 0;   // the newest request; a reply to any older one is dropped, even for the same place (A, B, A)
  const set = (patch: Partial<AskSnapshot>) => { snap = {...snap, ...patch}; if (live) notify(snap); };
  const ways = (place: string) => waysFor(snap.places.find(p => p.id === place)?.kind);
  const load = (place: string) => {
    const mine = ++asked;
    set({place, card: null, state: 'loading'});
    get(place, snap.how).then(c => {
      if (!live || mine !== asked) return;   // a reply to a request no longer the newest
      // The index arrives with the replies; an empty list is taken only while none has loaded (then "none indexed").
      const index = Array.isArray(c.places) && (c.places.length || snap.placesState !== 'ready');
      set({card: c, state: 'ready', ...(index ? {places: c.places!, placesState: 'ready' as Load} : {})});
    }).catch(() => {
      if (!live || mine !== asked) return;
      set({state: 'failed', ...(snap.placesState === 'loading' ? {placesState: 'failed' as Load} : {})});
    });
  };
  return {
    start() { live = true; notify(snap); load(''); },
    stop() { live = false; },
    setPlace(place) {
      if (place === snap.place) return;
      if (!place) { set({how: ''}); load(''); return; }
      const w = ways(place);
      if (!w.length) return;   // not an indexed place
      set({how: w.includes(snap.how) ? snap.how : w.length === 1 ? w[0]! : ''});
      if (snap.how) { load(place); return; }
      ++asked;   // waiting for How: drop any reply still in flight, show no answer
      set({place, card: null, state: 'loading'});
    },
    setHow(how) { if (how !== snap.how && snap.place && ways(snap.place).includes(how)) { set({how}); load(snap.place); } },
    reset() { set({how: ''}); if (snap.place || snap.state === 'failed') load(''); },
  };
}

export interface AskProps extends AskSnapshot {setHow: (how: string) => void; setPlace: (place: string) => void; reset: () => void}

/** The two questions, Where then How, and the answers (pure: askSession owns the state and the requests). */
export function AskView({how, place, places, placesState, card, state, setHow, setPlace, reset}: AskProps) {
  const chosen = places.find(p => p.id === place) ?? null;
  const ways = S.modes.filter(m => chosen && m.kind === chosen.kind);
  const missing = KINDS.filter(k => !places.some(p => p.kind === k)).map(k => S.kinds[k]);
  const waiting = chosen !== null && !how;   // a place is chosen and its way not yet: no answer to show
  const shown = state === 'ready' && card ? card : null;
  return (
    <section class="fb-ask" aria-labelledby="fb-spot">
      <h2 id="fb-spot">{S.heading}</h2>
      {placesState === 'loading' ? <p>{S.placesLoading}</p>
        : placesState === 'failed' ? <p class="admin-error" role="alert">{S.placesFailed}</p>
        : !places.length ? <p class="fb-ask-none">{S.noPlaces}</p>
        : (
          <label class="fb-ask-where"><span class="fb-ask-q">{S.where}</span>
            <select value={place} onChange={e => setPlace((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">{S.pickPlace}</option>
              {KINDS.map(k => {
                const these = places.filter(p => p.kind === k);
                return these.length ? <optgroup key={k} label={S.kinds[k]}>
                  {these.map(p => <option key={p.id} value={p.id}>{p.name}{p.substrate && p.substrate !== p.kind ? ` (${p.substrate})` : ''}</option>)}
                </optgroup> : null;
              })}
            </select>
            {missing.length ? <span class="admin-muted">{S.notIndexed(missing)}</span> : null}
          </label>
        )}
      {chosen ? <>
        <p class="fb-ask-q">{S.how}</p>
        <div class="fb-ask-modes" role="group" aria-label={S.how}>
          {ways.map(m => (
            <button key={m.id} type="button" class={`admin-button${m.id === how ? ' is-primary' : ''}`} aria-pressed={m.id === how ? 'true' : 'false'}
              onClick={() => setHow(m.id)}>{m.label}</button>
          ))}
        </div>
      </> : null}
      <p class="admin-hint">{S.session} {place || how ? <button type="button" class="admin-button is-small" onClick={reset}>{S.startOver}</button> : null}</p>
      {waiting ? null
        : state === 'failed' ? <p class="admin-error" role="alert">{ADMIN_COPY.loadFailed}</p>
        : !shown ? <p>{ADMIN_COPY.loading}</p>
        : (
          <>
            {!place ? <h3>{S.trial}</h3> : null}
            {shown.answers.map(a => <AnswerCard key={a.id} answer={a} day={shown.frozen_day} />)}
            <p class="admin-meta">{S.intro(shown.frozen_day, when(shown.issued_at), when(shown.as_of))} <em>{shown.label}</em> · {shown.recipe}</p>
          </>
        )}
    </section>
  );
}

export function SpotAsk() {
  const [snap, setSnap] = useState<AskSnapshot>({how: '', place: '', places: [], placesState: 'loading', card: null, state: 'loading'});
  const [session] = useState(() => askSession(getSpotTrial, setSnap));
  useEffect(() => { session.start(); return () => session.stop(); }, [session]);
  return <AskView {...snap} setHow={session.setHow} setPlace={session.setPlace} reset={session.reset} />;
}
