// Fish Brain wave 2 ar (AGE-2378): whether the chosen fish is open, closed or to double-check today and tomorrow in the
// chosen area's rules table (GET /api/admin/fish-brain/rules?region=<id>, server/advisor/fish-brain-area-rules.ts). Shown
// under "For this trip" for every one of the 21 areas once a fish is chosen, except where the choice is the FB01 card's
// separate general call, which already carries that card's own rules reading. Area-wide and mode-blind: it says what it is
// not (a place's own rules, a protected area, limits or a trip call). A reading is for the area's local today and tomorrow:
// at the area's midnight the open page drops it and reads the table again, without waiting for anything else to redraw.
// Early, unproven.
import {useEffect, useState} from 'preact/hooks';

type AreaDay = 'open' | 'closed' | 'double-check';
/** The rules block (server/advisor/fish-brain-area-rules.ts AreaRules), as far as this page reads it. */
export interface AreaRules {
  region_name: string; dates: string[]; timezone?: string; scope: string; missing: string | null;
  targets: {target: string; rows: number; checked: string | null; days: AreaDay[]}[] | null;
}

export const AREA_RULES_COPY = {
  heading: 'Rules table, whole area',
  day: {open: 'open', closed: 'closed', 'double-check': 'double-check'} as Record<string, string>,
  days: ['Today', 'Tomorrow'],
  rows: (n: number, checked: string | null) => `${n} ${n === 1 ? 'row' : 'rows'}${checked ? `, oldest checked ${checked}` : ''}`,
  noRow: (name: string, area: string) => `The rules table has no ${name} row for ${area}: check the current CDFW rules.`,
  doubleCheck: 'Double-check: a row is in review or past its review day, or the rows disagree (for example a boat closure beside a shore exemption). Check the current CDFW rules.',
  none: 'No rules reading',
  loading: 'Reading the rules table…', failed: 'The rules table reading did not load.',
  stale: 'The rules reading was for another day: reading the rules table again…',
  label: 'Early, unproven.',
};
const A = AREA_RULES_COPY;

const dayName = (date: string, i: number): string =>
  `${A.days[i] ?? date}, ${new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC'})}`;

/** The area's local date (YYYY-MM-DD) at `now` in its time zone, or null when the zone cannot be read. */
export function areaToday(timezone: string | undefined, now: number): string | null {
  if (!timezone) return null;
  try {
    return new Intl.DateTimeFormat('en-CA', {timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'}).format(now);
  } catch { return null; }
}

/** Whether a loaded block is still for the area's today: its first date is the area's local date now. */
export const isCurrent = (rules: AreaRules, now: number): boolean => rules.dates[0] === areaToday(rules.timezone, now);

/**
 * The first instant (epoch ms) at which the area's local date is no longer the one at `now`, or null when the zone cannot
 * be read. Searched on the zone's own calendar, so a 23- or 25-hour day (a clock change) still ends at its real midnight.
 */
export function dayEndsAt(timezone: string | undefined, now: number): number | null {
  const today = areaToday(timezone, now);
  let lo = now, hi = now + 30 * 3_600_000;
  if (!today || areaToday(timezone, hi) === today) return null;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (areaToday(timezone, mid) === today) lo = mid; else hi = mid;
  }
  return hi;
}

/** A backstop: how often an open page also checks whether the area's today is over (a sleeping machine, a lagging server). */
export const DAY_CHECK_MS = 60_000;

/** The reading for one fish in one area, from a loaded rules block. */
export function AreaRulesLine({rules, target, targetName}: {rules: AreaRules; target: string; targetName: string}) {
  const t = rules.targets?.find(x => x.target === target) ?? null;
  return (
    <div class="fb-area-rules">
      <h4>{A.heading}</h4>
      {!rules.targets ? <p><strong>{A.none}</strong>: {rules.missing}</p>
        : !t || !t.rows ? <p>{A.noRow(targetName, rules.region_name)}</p> : (
          <>
            <p><strong>{targetName}</strong>, {rules.region_name} ({A.rows(t.rows, t.checked)}):</p>
            <ul>{rules.dates.map((d, i) => <li key={d}>{dayName(d, i)}: <strong>{A.day[t.days[i] ?? 'double-check']}</strong></li>)}</ul>
            {t.days.includes('double-check') ? <p>{A.doubleCheck}</p> : null}
          </>
        )}
      <p class="admin-meta">{rules.scope} {A.label}</p>
    </div>
  );
}

/**
 * Reads the area's rules block once per area and shows the chosen fish's line. A timer set for the area's midnight
 * (dayEndsAt) drops the reading at that instant and reads the table again; so does a tab coming back to the front (a
 * background tab's timers can run late), and a DAY_CHECK_MS check backs both up. Until a block for the new today arrives
 * the line says so, never the old Today and Tomorrow; a block that arrives already for another day is read again at the
 * next check, not at once.
 */
export function AreaRulesToday({region, target, targetName}: {region: string; target: string; targetName: string}) {
  const [rules, setRules] = useState<AreaRules | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [reads, setReads] = useState(0);
  useEffect(() => {
    if (!rules) return undefined;
    let midnight: ReturnType<typeof setTimeout> | undefined;
    const over = () => { if (isCurrent(rules, Date.now())) return false; setReads(n => n + 1); return true; };
    const arm = () => {
      clearTimeout(midnight);
      const at = dayEndsAt(rules.timezone, Date.now());
      if (at !== null) midnight = setTimeout(() => { if (!over()) arm(); }, Math.max(0, at - Date.now()));
    };
    const resume = () => { if (globalThis.document?.visibilityState !== 'hidden' && !over()) arm(); };
    if (isCurrent(rules, Date.now())) arm();
    const poll = setInterval(over, DAY_CHECK_MS);
    globalThis.document?.addEventListener('visibilitychange', resume);
    for (const type of ['focus', 'pageshow']) globalThis.addEventListener?.(type, resume);
    return () => {
      clearTimeout(midnight);
      clearInterval(poll);
      globalThis.document?.removeEventListener('visibilitychange', resume);
      for (const type of ['focus', 'pageshow']) globalThis.removeEventListener?.(type, resume);
    };
  }, [rules]);
  useEffect(() => {
    let live = true;
    setState('loading');
    fetch(`/api/admin/fish-brain/rules?region=${encodeURIComponent(region)}`, {credentials: 'same-origin', cache: 'no-store'})
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<AreaRules>; })
      .then(d => { if (live) { setRules(d); setState('ready'); } }).catch(() => { if (live) setState('failed'); });
    return () => { live = false; };
  }, [region, reads]);
  if (state === 'loading') return <p class="admin-hint">{A.loading}</p>;
  if (state === 'failed' || !rules) return <p class="admin-error" role="alert">{A.failed}</p>;
  if (!isCurrent(rules, Date.now())) return <p class="admin-hint">{A.stale}</p>;
  return <AreaRulesLine rules={rules} target={target} targetName={targetName} />;
}
