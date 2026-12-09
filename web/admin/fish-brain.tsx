// Fish Brain FB01's private card (#fish-brain, #fish-brain?port=<id>; specs 014 FB01, AGE-1996): today's boat/reef
// call for Morro Bay or Avila from GET /api/admin/fish-brain/today (server/advisor/fish-brain.ts). The decision comes
// first in words with its reasons; the place (a public ground, its hours and factors) shows only on a go. Every card
// says early, unproven. Admin only: the page and the API answer 404 to anyone else.
// AGE-2433 (G 12-09 "poorly formatted and a bit confusing"): the page opens with the where + how ask and one clear answer
// per place (web/admin/fish-brain-ask.tsx); this harbor card, the full trip form and the week sit in one collapsed block.
import {useEffect, useState} from 'preact/hooks';
import {ADMIN_COPY} from '../advisor/copy.ts';
import {ApiError, when} from './api.ts';
import {TripControls} from './fish-brain-trip.tsx';   // FB03: session-only trip controls
import {WeekDrawer} from './fish-brain-week.tsx';     // FB05: best window across seven dates
import {SpotAsk} from './fish-brain-ask.tsx';   // AGE-2433: where + how first, one headline per place
import {FISH_BRAIN_VIEW} from './route.ts';

export {SPOT_COPY, getSpotTrial, type SpotAnswer, type SpotCard} from './fish-brain-ask.tsx';

export const FISH_BRAIN_LABEL = 'Fish Brain';
export const FISH_BRAIN_COPY = {
  title: 'Fish Brain',
  more: 'More: today’s harbor call, the full trip form and the next seven days',
  heading: 'Fish Brain · today',
  badge: 'Early, unproven',
  harbor: 'Harbor',
  target: 'Target',
  mode: 'How',
  decisionHeading: 'Today’s call',
  why: 'Why',
  sea: 'Sea from this harbor',
  rules: 'Rules table today',
  where: 'Where to consider',
  hours: 'Hours',
  confidence: 'How sure',
  factors: 'What went into it',
  bar: 'Harbor bar',
  forecast: 'Forecast issued',
  issued: 'Card made',
  limits: 'Limits',
  inputs: 'Inputs behind this card',
  missing: 'Missing today',
  undated: 'no date',
  feeds: 'Feed layers (stale or absent = unknown)',
  hoursOld: (h: number) => `${h} h old`,
  footer: 'A call on weather, the rules table and mapped seafloor. Catch odds are outside it, and so is legal or navigational clearance: check current NWS marine alerts and CDFW rules before you go.',
  checked: (date: string | null) => (date ? `checked ${date}` : 'no row'),
  decisions: {
    'go': 'Worth considering today',
    'no-go': 'No-go today',
    'do-not-target': 'Do not target today',
    'cannot-recommend': 'Cannot recommend today',
    'no-call': 'No call today',
  } as Record<string, string>,
};

interface Factor {factor: string; reading: string; effect: string; source: string}
export interface FishBrainCard {
  label: string; recipe: string; issued_at: string; date: string | null; port: string; port_name: string; target: string; mode: string;
  decision: string; reasons: string[]; sea: {call: string; why: string[]} | null;
  rules: {species: string; today: string; checked: string | null}[] | null;
  where: {area: string; hours: string; comfort: string; confidence: string; factors: Factor[]} | null;
  bar_check: string | null; forecast_issued: string | null; forecast_age_hours: number | null; advisories_checked: boolean;
  limitations: string[]; ports: {id: string; name: string}[]; inputs: DoorPayload | null;
}
/** FB02: GET /api/admin/fish-brain/door?region=<id> and the card's `inputs` (server/advisor/fish-brain-door.ts). */
export interface DoorPayload {
  version: string; as_of: string; date: string; region_id: string; region_name: string; precision: string;
  inputs: {id: string; name: string; source: string; as_of: string | null; state: string}[]; missing: {id: string; why: string}[];
  intake?: {version: string; layers: {id: string; feed: string; name: string; valid_at: string | null; age_hours: number | null; state: string; why?: string}[]};
}

const C = FISH_BRAIN_COPY;
const tone = (decision: string): string => (decision === 'go' ? 'is-go' : decision === 'no-go' || decision === 'skip' || decision === 'do-not-target' ? 'is-rough' : 'is-caution');

/** The card's API read: same-origin with the session cookie; a non-2xx answer throws ApiError. */
export async function getFishBrain(port: string): Promise<FishBrainCard> {
  const query = port ? `?port=${encodeURIComponent(port)}` : '';
  const response = await fetch(`/api/admin/fish-brain/today${query}`, {credentials: 'same-origin', cache: 'no-store'});
  const data = await response.json().catch(() => null) as FishBrainCard | {error?: string} | null;
  if (!response.ok || !data || !('decision' in data)) throw new ApiError(response.status, (data && 'error' in data && data.error) || `HTTP ${response.status}`);
  return data;
}

export function FishBrainView({port}: {port: string}) {
  const [card, setCard] = useState<FishBrainCard | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    setState('loading');
    getFishBrain(port).then(c => { if (live) { setCard(c); setState('ready'); } }).catch(() => { if (live) setState('failed'); });
    return () => { live = false; };
  }, [port, tick]);

  return (
    <section class="admin-view" aria-labelledby="fish-brain-heading">
      <h1 id="fish-brain-heading" tabIndex={-1}>{C.title}</h1>
      <p class="admin-banner" role="note"><strong>{C.badge}</strong></p>
      <SpotAsk />
      <details class="fb-more">
        <summary>{C.more}</summary>
        <h2>{C.heading}</h2>
        {card ? (
          <div class="admin-filters">
            <label>
              <span>{C.harbor}</span>
              <select value={card.port} onChange={e => { location.hash = `#${FISH_BRAIN_VIEW}?port=${encodeURIComponent((e.currentTarget as HTMLSelectElement).value)}`; }}>
                {card.ports.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          </div>
        ) : null}
        <p class="admin-meta">
          {card ? ADMIN_COPY.checkedAt(when(card.issued_at)) : ''}{' '}
          <button type="button" class="admin-button" onClick={() => setTick(t => t + 1)}>{ADMIN_COPY.refresh}</button>
        </p>
        {state === 'loading' ? <p>{ADMIN_COPY.loading}</p>
          : state === 'failed' || !card ? <p class="admin-error" role="alert">{ADMIN_COPY.loadFailed}</p>
          : <Card card={card} />}
        {card ? <TripControls region={card.inputs?.region_id ?? 'morro-bay'} pilot={card} /> : null}
        <WeekDrawer />
      </details>
    </section>
  );
}

function Card({card}: {card: FishBrainCard}) {
  return (
    <article class="admin-health" aria-labelledby="fb-decision">
      <h2 id="fb-decision" class={tone(card.decision)}>{C.decisions[card.decision] ?? card.decision}</h2>
      <p>{card.port_name} · {card.date ?? '—'} · {card.target} · {card.mode} · <em>{card.label}</em></p>
      <h3>{C.why}</h3>
      <ul>{card.reasons.map(r => <li key={r}>{r}</li>)}</ul>
      {card.where ? (
        <section aria-labelledby="fb-where">
          <h3 id="fb-where">{C.where}</h3>
          <dl class="admin-fields">
            <dt>{C.where}</dt><dd>{card.where.area}</dd>
            <dt>{C.hours}</dt><dd>{card.where.hours} ({card.where.comfort})</dd>
            <dt>{C.confidence}</dt><dd>{card.where.confidence}</dd>
          </dl>
          <h4>{C.factors}</h4>
          <ul>{card.where.factors.map(f => <li key={f.factor}><strong>{f.factor}</strong> ({f.effect}): {f.reading} · {f.source}</li>)}</ul>
        </section>
      ) : null}
      <dl class="admin-fields">
        <dt>{C.sea}</dt><dd>{card.sea ? `${card.sea.call}: ${card.sea.why.join('; ')}` : '—'}</dd>
        <dt>{C.rules}</dt><dd>{card.rules ? card.rules.map(r => `${r.species} ${r.today} (${C.checked(r.checked)})`).join('; ') : '—'}</dd>
        {card.bar_check ? <><dt>{C.bar}</dt><dd>{card.bar_check}</dd></> : null}
        <dt>{C.forecast}</dt><dd>{card.forecast_issued ? `${when(card.forecast_issued)}${card.forecast_age_hours !== null ? ` (${card.forecast_age_hours} h old)` : ''}` : '—'}</dd>
        <dt>{C.issued}</dt><dd>{when(card.issued_at)} · {card.recipe}</dd>
      </dl>
      {card.limitations.length ? <><h3>{C.limits}</h3><ul>{card.limitations.map(l => <li key={l}>{l}</li>)}</ul></> : null}
      {card.inputs ? <Inputs door={card.inputs} /> : null}
      <p class="admin-hint">{C.footer}</p>
    </article>
  );
}

/** FB02: the data door's dated inputs behind the card, and what is missing and why. */
function Inputs({door}: {door: DoorPayload}) {
  return (
    <section aria-labelledby="fb-inputs">
      <h3 id="fb-inputs">{C.inputs}</h3>
      <p>{door.region_name} · {door.precision} · {door.version}</p>
      <ul>{door.inputs.map(i => <li key={i.id}><strong>{i.name}</strong>: {i.source} · {i.as_of ? `${when(i.as_of)}` : C.undated} ({i.state})</li>)}</ul>
      {door.missing.length ? <><h4>{C.missing}</h4><ul>{door.missing.map((m, i) => <li key={`${m.id}-${i}`}>{m.why}</li>)}</ul></> : null}
      {door.intake?.layers.length ? <><h4>{C.feeds}</h4><ul>{door.intake.layers.map(l => <li key={l.id}><strong>{l.name}</strong> ({l.feed}): {l.state}
        {l.valid_at ? ` · ${when(l.valid_at)}` : ''}{l.age_hours !== null ? ` · ${C.hoursOld(l.age_hours)}` : ''}{l.why ? ` · ${l.why}` : ''}</li>)}</ul></> : null}
    </section>
  );
}
