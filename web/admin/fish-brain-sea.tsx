// Fish Brain wave 2 rs (AGE-2378): the sea where a boat leaves from in the chosen area, today and tomorrow, from the data
// door (GET /api/admin/fish-brain/door?region=<id> `sea`, server/advisor/fish-brain-sea.ts). Shown under "For this trip" for
// every one of the 21 areas, for the chosen way of fishing (own boat when none is chosen). It names the harbor or the area's
// forecast point only, never a fishing place, and says what it is not: the grounds, the bar or a trip call. Early, unproven.
/** The door's `sea` block (server/advisor/fish-brain-sea.ts RegionSea), as far as this page reads it. */
type Angler = 'small_boat' | 'charter' | 'kayak' | 'shore';
interface SeaCall {date: string; call: string; why: string[]; sea?: string}
export interface RegionSea {
  dates: string[]; scope: string; forecast_issued: string | null; forecast_age_hours: number | null; advisories_checked: boolean;
  departures: {from: string; kind: string; point: {id: string; name: string}; note: string | null; calls: Record<Angler, SeaCall[]>; missing: string | null}[];
  modes: Record<string, Angler | null>; not_cleared: {spear: string}; missing: string | null;
}

export const SEA_COPY = {
  heading: 'Sea where a boat leaves from',
  calls: {
    go: 'Sea open', 'no-go': 'Stay in', 'no-call': 'Cannot say', 'captain-decides': 'Captain decides',
    'cannot-clear': 'Not cleared', 'day-over': 'Day over',
  } as Record<string, string>,
  days: ['Today', 'Tomorrow'],
  boatSea: (call: string) => `boat sea: ${call.toLowerCase()}`,
  forMode: (label: string) => `For ${label}.`,
  ownBoat: 'For your own boat (choose a way of fishing to change it).',
  run: (issued: string | null, age: number | null) => `Forecast feed built ${issued ? issued.slice(0, 16).replace('T', ' ') + ' UTC' : 'at an unknown time'}${age === null ? '' : `; model run ${age} h old`}.`,
  unchecked: 'The NWS alert check is missing or old, so nothing here is a go.',
  none: 'No sea call',
  old: 'The sea reading is out of date (a fishing block ended, or it is over 15 minutes old), so it is not shown: reading the sea again…',
  label: 'Early, unproven.',
};
const S = SEA_COPY;

const dayName = (date: string, i: number): string =>
  `${S.days[i] ?? date}, ${new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC'})}`;

/** The sea block for one area and the chosen way of fishing (`mode`: a catalog mode id, or '' for own boat). `old`: the
 *  trip's door read is out of date (fish-brain-trip.tsx useDoor), so no call and no Today or Tomorrow is shown. */
export function SeaToday({sea, old = false, mode, modeLabel}: {sea: RegionSea; old?: boolean; mode: string; modeLabel?: string}) {
  if (old) return <div class="fb-sea"><h4>{S.heading}</h4><p class="admin-hint">{S.old}</p><p class="admin-meta">{sea.scope} {S.label}</p></div>;
  const angler = mode ? sea.modes[mode] : 'small_boat';
  // Spearfishing has no checked limits: every day reads "Not cleared", with the boat sea only as an aside.
  const shown = (c: SeaCall) => angler === null ? {word: S.calls['cannot-clear']!, why: [] as string[], aside: c.call} : {word: S.calls[c.call] ?? c.call, why: c.why, aside: c.sea && c.call !== c.sea ? c.sea : null};
  return (
    <div class="fb-sea">
      <h4>{S.heading}</h4>
      <p class="admin-hint">{mode && modeLabel ? S.forMode(modeLabel) : S.ownBoat}</p>
      {mode && angler === null ? <p><strong>{S.calls['cannot-clear']}</strong>: {sea.not_cleared.spear}</p> : null}
      {sea.missing ? <p><strong>{S.none}</strong>: {sea.missing}</p> : sea.departures.map(d => (
        <div key={d.point.id}>
          <p><strong>{d.from}</strong>{d.kind === 'harbor' ? ` (${d.point.name})` : ''}{d.note ? ` (${d.note})` : ''}</p>
          {d.missing ? <p>{S.none}: {d.missing}</p> : (
            <ul>{(d.calls[angler ?? 'small_boat'] ?? []).map(c => {
              const x = shown(c);
              return <li key={c.date}>{dayName(c.date, sea.dates.indexOf(c.date))}: <strong>{x.word}</strong>
                {x.why.length ? ` — ${x.why.join('; ')}` : ''}{x.aside ? ` (${S.boatSea(S.calls[x.aside] ?? x.aside)})` : ''}</li>;
            })}</ul>
          )}
        </div>
      ))}
      {!sea.missing && !sea.advisories_checked ? <p class="admin-error">{S.unchecked}</p> : null}
      <p class="admin-meta">{S.run(sea.forecast_issued, sea.forecast_age_hours)} {sea.scope} {S.label}</p>
    </div>
  );
}
