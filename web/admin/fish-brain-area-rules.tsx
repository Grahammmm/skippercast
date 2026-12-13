// Fish Brain wave 2 ar (AGE-2378): whether the chosen fish is open, closed or to double-check today and tomorrow in the
// chosen area's rules table (GET /api/admin/fish-brain/rules?region=<id>, server/advisor/fish-brain-area-rules.ts). Shown
// under "For this trip" for every one of the 21 areas once a fish is chosen, except where the choice is the FB01 card's
// separate general call, which already carries that card's own rules reading. Area-wide and mode-blind: it says what it is
// not (a place's own rules, a protected area, limits or a trip call). Early, unproven.
import {useEffect, useState} from 'preact/hooks';

type AreaDay = 'open' | 'closed' | 'double-check';
/** The rules block (server/advisor/fish-brain-area-rules.ts AreaRules), as far as this page reads it. */
export interface AreaRules {
  region_name: string; dates: string[]; scope: string; missing: string | null;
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
  label: 'Early, unproven.',
};
const A = AREA_RULES_COPY;

const dayName = (date: string, i: number): string =>
  `${A.days[i] ?? date}, ${new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC'})}`;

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

/** Reads the area's rules block once per area and shows the chosen fish's line. */
export function AreaRulesToday({region, target, targetName}: {region: string; target: string; targetName: string}) {
  const [rules, setRules] = useState<AreaRules | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    let live = true;
    setState('loading');
    fetch(`/api/admin/fish-brain/rules?region=${encodeURIComponent(region)}`, {credentials: 'same-origin', cache: 'no-store'})
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<AreaRules>; })
      .then(d => { if (live) { setRules(d); setState('ready'); } }).catch(() => { if (live) setState('failed'); });
    return () => { live = false; };
  }, [region]);
  if (state === 'loading') return <p class="admin-hint">{A.loading}</p>;
  if (state === 'failed' || !rules) return <p class="admin-error" role="alert">{A.failed}</p>;
  return <AreaRulesLine rules={rules} target={target} targetName={targetName} />;
}
