// Fish Brain FB03 "For this trip" (specs 014 FB03 r2, DESIGN-BRAIN.md; AGE-2152): session-only trip controls under the
// private card. Pick an area, a target and a way of fishing; the page shows only that mode's fields (server/advisor/
// fish-brain-trip.ts), says which essential ones are still needed and which values rule a trip out, and reads back the
// FB03 catalog for the choice from the data door (GET /api/admin/fish-brain/door?region=<id>): its support level, the
// target's dated drivers with sources, and what is missing (a diver's visibility report for spearfishing). The values live
// in this component's memory only: not in the URL, not saved, never sent; reload or Reset clears them. They do not change
// today's call yet: the spot evaluator (FB04) reads them. Early, unproven.
import {AreaRulesToday, useAreaRules} from './fish-brain-area-rules.tsx';   // wave 2 ar: the chosen fish in the area's rules table, every area
import {areaDay, AreaDayLines} from './fish-brain-area-day.tsx';   // wave 2 ad: one line per day from the rules, the sea and the month
import {useEffect, useState} from 'preact/hooks';
import {readTrip, tripFieldsFor, type PlaceList, type TripField} from '../../server/advisor/fish-brain-trip.ts';
import {SeaToday, type RegionSea} from './fish-brain-sea.tsx';   // wave 2 rs: the sea where a boat leaves from, every area

/** The door's FB03 catalog block (server/advisor/fish-brain-catalog.ts CatalogBlock), as far as this page reads it. */
interface CatalogPlace {id: string; name: string; kind: string}
interface Missing {id: string; why: string}
interface CatalogBlock {
  version: string;
  targets: {id: string; name: string; drivers: {id: string; value: string; sources: string[]; as_of: string}[]; missing: Missing[]}[];
  modes: {id: string; label: string; safety_gate: string; checks: {id: string; label: string; data: string | null}[]; missing: Missing[]}[];
  choices: {target: string; mode: string; support: string; why: string; fit?: {band: string | null; said: string}}[];
  places: Record<PlaceList, CatalogPlace[]> & {missing: Missing[]};
}

export const TRIP_COPY = {
  heading: 'For this trip',
  area: 'Area', target: 'Target', mode: 'How',
  session: 'Kept on this page only: never saved or sent, and cleared when you reload. The spot evaluator will use them; today’s call above ignores them for now.',
  reset: 'Reset this trip',
  support: {
    'pilot-call': 'Separate general call',
    'seasonal-card': 'Driver card only: no trip call yet',
    'insufficient-evidence': 'No call: not enough reviewed evidence',
  } as Record<string, string>,
  // The FB01 card above is one combined reef-fish call for one harbor and ignores the trip (Terra RETURN at 22aa9d1a).
  pilot: (port: string) => `The card above is one combined rockfish and lingcod call for boats from ${port}. It ignores what you enter here, so it is not a call for this target, harbor or trip.`,
  rule: {
    open: (name: string) => `${name} is open today in the rules table.`,
    closed: (name: string) => `${name} is closed today in the rules table.`,
    'double-check': (name: string) => `${name} is not confirmed open today in the rules table: check the current CDFW rules.`,
  } as Record<string, (name: string) => string>,
  noRule: (name: string) => `The rules table gave no reading for ${name} today.`,
  // Wave 2 rf (AGE-2378): the region's RecFIN month band for today's month, from the door's catalog.
  month: 'Usual month (RecFIN)', monthOnly: 'A month for the whole district, not a call for this trip.',
  needed: 'Still needed', problems: 'Rules this trip out', ready: 'Every essential field is set.',
  drivers: 'What drives it', checks: 'What this way of fishing checks first', missing: 'Missing', gate: 'Safety gate',
  noPlaces: 'none reviewed here', any: '— choose —', loading: 'Loading the catalog…', failed: 'The catalog did not load.',
  checked: (date: string) => `checked ${date}`,
};
const C = TRIP_COPY;

interface DoorRegion {id: string; name: string}
type DoorRow = {region_id: string; region_name: string; catalog: CatalogBlock; sea?: RegionSea};
type Choice = CatalogBlock['choices'][number];
/** The FB01 card above, as far as this page reads it (web/admin/fish-brain.tsx FishBrainCard). */
export interface PilotCard {port_name: string; rules: {species: string; today: string}[] | null}

/** The support line for one choice. A pilot-call choice is the separate general harbor call, with the chosen target's
 * own rules-table reading from that card, never a call for the chosen species, harbor or trip. */
export function SupportNote({choice, targetName, pilot}: {choice: Choice; targetName: string; pilot: PilotCard}) {
  const month = choice.fit ? <p><strong>{C.month}</strong>: {choice.fit.said}. {C.monthOnly}</p> : null;
  if (choice.support !== 'pilot-call') return <><p><strong>{C.support[choice.support] ?? choice.support}</strong>: {choice.why}</p>{month}</>;
  const today = pilot.rules?.find(r => r.species === choice.target)?.today;
  const rule = today ? C.rule[today] : undefined;
  return (
    <>
      <p><strong>{C.support['pilot-call']}</strong>: {C.pilot(pilot.port_name)} {rule ? rule(targetName) : C.noRule(targetName)}</p>
      {month}
    </>
  );
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {credentials: 'same-origin', cache: 'no-store'});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as T;
}
const host = (url: string): string => { try { return new URL(url).hostname; } catch { return url; } };

export function TripControls({region: first, pilot}: {region: string; pilot: PilotCard}) {
  const [regions, setRegions] = useState<DoorRegion[]>([]);
  const [region, setRegion] = useState(first);
  const [row, setRow] = useState<DoorRow | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [target, setTarget] = useState('');
  const [mode, setMode] = useState('');
  const [raw, setRaw] = useState<Record<string, string>>({});

  useEffect(() => {
    getJson<{regions: DoorRegion[]}>('/api/admin/fish-brain/door').then(d => setRegions(d.regions)).catch(() => setRegions([]));
  }, []);
  useEffect(() => {
    let live = true;
    setState('loading');
    getJson<DoorRow>(`/api/admin/fish-brain/door?region=${encodeURIComponent(region)}`)
      .then(d => { if (live) { setRow(d); setState('ready'); } }).catch(() => { if (live) setState('failed'); });
    return () => { live = false; };
  }, [region]);

  const reset = () => { setTarget(''); setMode(''); setRaw({}); };
  const catalog = row?.catalog ?? null;
  const places = catalog?.places;
  const ids: Partial<Record<PlaceList, string[]>> = places
    ? {entrances: places.entrances.map(p => p.id), launches: places.launches.map(p => p.id), ports: places.ports.map(p => p.id),
      destinations: places.destinations.map(p => p.id)} : {};
  const trip = mode ? readTrip(mode, raw, ids) : null;
  const choice = catalog?.choices.find(c => c.target === target && c.mode === mode) ?? null;
  const t = catalog?.targets.find(x => x.id === target) ?? null;
  const m = catalog?.modes.find(x => x.id === mode) ?? null;
  const set = (id: string, v: string) => setRaw(r => ({...r, [id]: v}));
  // One rules read per area for the rules line and the day line; not for the FB01 card's general call (its own rules line).
  const general = choice?.support === 'pilot-call';
  const rulesRead = useAreaRules(region, Boolean(t) && !general);
  const days = t && m && choice && !general
    ? areaDay({areaName: row?.region_name ?? region, target: t.id, targetName: t.name, mode, read: rulesRead, sea: row?.sea ?? null, support: choice})
    : null;

  return (
    <section aria-labelledby="fb-trip">
      <h3 id="fb-trip">{C.heading}</h3>
      <p class="admin-hint">{C.session}</p>
      <div class="admin-filters">
        <label><span>{C.area}</span>
          <select value={region} onChange={e => { setRegion((e.currentTarget as HTMLSelectElement).value); setRaw({}); }}>
            {(regions.length ? regions : [{id: region, name: row?.region_name ?? region}]).map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </label>
        <label><span>{C.target}</span>
          <select value={target} onChange={e => setTarget((e.currentTarget as HTMLSelectElement).value)}>
            <option value="">{C.any}</option>
            {(catalog?.targets ?? []).map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </label>
        <label><span>{C.mode}</span>
          <select value={mode} onChange={e => { setMode((e.currentTarget as HTMLSelectElement).value); setRaw({}); }}>
            <option value="">{C.any}</option>
            {(catalog?.modes ?? []).map(x => <option key={x.id} value={x.id}>{x.label}</option>)}
          </select>
        </label>
        <button type="button" class="admin-button" onClick={reset}>{C.reset}</button>
      </div>
      {state === 'loading' ? <p>{C.loading}</p> : state === 'failed' || !catalog ? <p class="admin-error" role="alert">{C.failed}</p> : (
        <>
          {mode ? <div class="admin-filters">{tripFieldsFor(mode).map(f => <Field key={f.id} field={f} value={raw[f.id] ?? ''} set={set}
            places={f.places && places ? places[f.places] : []} />)}</div> : null}
          {trip ? (
            <>
              {trip.problems.length ? <><h4>{C.problems}</h4><ul>{trip.problems.map(p => <li key={p.id}>{p.why}</li>)}</ul></> : null}
              {trip.needed.length ? <p><strong>{C.needed}:</strong> {trip.needed.map(n => n.label).join(', ')}</p>
                : trip.ready ? <p>{C.ready}</p> : null}
            </>
          ) : null}
          {days ? <AreaDayLines rows={days} fit={choice?.fit} /> : null}
          {row?.sea ? <SeaToday sea={row.sea} mode={mode} modeLabel={m?.label} /> : null}
          {choice ? <SupportNote choice={choice} targetName={t?.name ?? choice.target} pilot={pilot} /> : null}
          {t && !general ? <AreaRulesToday read={rulesRead} target={t.id} targetName={t.name} mode={mode} modeLabel={m?.label} /> : null}
          {t ? (
            <>
              <h4>{C.drivers}: {t.name}</h4>
              <ul>{t.drivers.map(d => <li key={d.id}><strong>{d.id}</strong>: {d.value} · {d.sources.map(host).join(', ')} · {C.checked(d.as_of)}</li>)}</ul>
              {t.missing.length ? <p><strong>{C.missing}:</strong> {t.missing.map(x => x.why).join('; ')}</p> : null}
            </>
          ) : null}
          {m ? (
            <>
              <h4>{C.checks}: {m.label}</h4>
              <p>{C.gate}: {m.safety_gate}</p>
              <ul>{m.checks.map(c => <li key={c.id}>{c.label}{c.data === null ? ` (${C.missing.toLowerCase()})` : ''}</li>)}</ul>
              {m.missing.length ? <p><strong>{C.missing}:</strong> {m.missing.map(x => x.why).join('; ')}</p> : null}
            </>
          ) : null}
          {places?.missing.length ? <p class="admin-hint">{places.missing.map(x => x.why).join('; ')}</p> : null}
          <p class="admin-meta">{row?.region_name} · {catalog.version}</p>
        </>
      )}
    </section>
  );
}

function Field({field: f, value, set, places}: {field: TripField; value: string; set: (id: string, v: string) => void; places: CatalogPlace[]}) {
  const change = (e: Event) => set(f.id, (e.currentTarget as HTMLInputElement | HTMLSelectElement).value);
  const label = f.unit ? `${f.label} (${f.unit})` : f.label;
  const control = f.kind === 'number' ? <input type="number" inputMode="decimal" min={f.min} max={f.max} step={f.step} value={value} onInput={change} />
    : f.kind === 'time' ? <input type="time" value={value} onInput={change} />
    : (
      <select value={value} onChange={change}>
        <option value="">{f.kind === 'place' && !places.length ? C.noPlaces : C.any}</option>
        {(f.kind === 'place' ? places.map(p => ({id: p.id, label: p.name})) : f.options ?? []).map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
    );
  return <label title={f.changes}><span>{label}</span>{control}</label>;
}
