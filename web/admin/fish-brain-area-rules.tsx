// Fish Brain wave 2 ar (AGE-2378): whether the chosen fish is open, closed or to double-check today and tomorrow in the
// chosen area's rules table (GET /api/admin/fish-brain/rules?region=<id>, server/advisor/fish-brain-area-rules.ts). Shown
// under "For this trip" for every one of the 21 areas once a fish is chosen, except where the choice is the FB01 card's
// separate general call, which already carries that card's own rules reading. Area-wide: it says what it is not (a
// place's own rules, a protected area, limits or a trip call). A reading is for the area's local today and tomorrow: at the
// area's midnight the open page drops it and reads the table again, without waiting for anything else to redraw.
// Early, unproven.
// Wave 2 aw: for the chosen way of fishing it shows that way's own reading (the block's `modes` and the target's `ways`), so
// a shore angler in the central boat closure is not told to double-check; no way chosen reads every way's rows together
// and says so.
// Wave 2 sp: spearfishing reads the table's diving and spearfishing rows (a block from before sp maps it to none, which
// still reads every way's rows together).
import {useEffect, useState} from 'preact/hooks';

type AreaDay = 'open' | 'closed' | 'double-check';
type Way = 'shore' | 'pier' | 'boat' | 'dive_spear';
interface Reading {rows: number; checked: string | null; days: AreaDay[]}
/** The rules block (server/advisor/fish-brain-area-rules.ts AreaRules), as far as this page reads it. */
export interface AreaRules {
  region_name: string; dates: string[]; timezone?: string; scope: string; missing: string | null; modes?: Record<string, Way | null>;
  targets: (Reading & {target: string; ways?: Record<Way, Reading>})[] | null;
}

export const AREA_RULES_COPY = {
  heading: 'Rules table, whole area',
  day: {open: 'open', closed: 'closed', 'double-check': 'double-check'} as Record<string, string>,
  days: ['Today', 'Tomorrow'],
  rows: (n: number, checked: string | null) => `${n} ${n === 1 ? 'row' : 'rows'}${checked ? `, oldest checked ${checked}` : ''}`,
  way: {shore: 'from shore', pier: 'from a pier', boat: 'from a boat', dive_spear: 'by diving or spearfishing'} as Record<Way, string>,
  forWay: (label: string, way: Way) => `For ${label}: the rows for fishing ${AREA_RULES_COPY.way[way]} (a row only for other ways is left out).`,
  allWays: (label: string | null) => label
    ? `For ${label}: every way's rows together (the table has no separate reading for it).`
    : 'Every way of fishing together (choose a way of fishing to read its own rows).',
  noRow: (name: string, area: string) => `The rules table has no ${name} row for ${area}: check the current CDFW rules.`,
  noWayRow: (name: string, area: string, way: Way) => `The rules table has no ${name} row for fishing ${AREA_RULES_COPY.way[way]} in ${area}: check the current CDFW rules.`,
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

/**
 * The reading for one fish in one area for the chosen catalog way of fishing ('' when none): a way the block maps to a
 * table way gives that way's reading (`way` set); otherwise every way's rows together (`way` null). No target row: nulls.
 * Wave 2 ad: shared by this line and the area's day line (fish-brain-area-day.tsx), so both read the same rows.
 */
export function ruleReading(rules: AreaRules, target: string, mode = ''): {t: NonNullable<AreaRules['targets']>[number] | null; way: Way | null; reading: Reading | null} {
  const t = rules.targets?.find(x => x.target === target) ?? null;
  const mapped = (mode && rules.modes?.[mode]) || null;
  const way = mapped && t?.ways?.[mapped] ? mapped : null;
  return {t, way, reading: t && way ? t.ways![way] : t};
}

/**
 * The reading for one fish in one area, from a loaded rules block. `mode` is the chosen catalog way of fishing ('' when
 * none): a way the block maps to a table way shows that way's reading; otherwise every way's rows together, said.
 */
export function AreaRulesLine({rules, target, targetName, mode = '', modeLabel}: {rules: AreaRules; target: string; targetName: string; mode?: string; modeLabel?: string}) {
  const {t, way, reading: r} = ruleReading(rules, target, mode);
  return (
    <div class="fb-area-rules">
      <h4>{A.heading}</h4>
      {!rules.targets ? <p><strong>{A.none}</strong>: {rules.missing}</p> : (
        <>
          <p class="admin-hint">{way ? A.forWay(modeLabel ?? mode, way) : A.allWays(mode ? modeLabel ?? mode : null)}</p>
          {!t || !t.rows ? <p>{A.noRow(targetName, rules.region_name)}</p>
            : way && !r!.rows ? <p>{A.noWayRow(targetName, rules.region_name, way)}</p> : (
              <>
                <p><strong>{targetName}</strong>, {rules.region_name} ({A.rows(r!.rows, r!.checked)}):</p>
                <ul>{rules.dates.map((d, i) => <li key={d}>{dayName(d, i)}: <strong>{A.day[r!.days[i] ?? 'double-check']}</strong></li>)}</ul>
                {r!.days.includes('double-check') ? <p>{A.doubleCheck}</p> : null}
              </>
            )}
        </>
      )}
      <p class="admin-meta">{rules.scope} {A.label}</p>
    </div>
  );
}

/** One read of an area's rules block: the area it is for, and its state ('stale': a block for a day already over). */
export interface RulesRead {region: string; rules: AreaRules | null; state: 'loading' | 'ready' | 'failed' | 'stale'}

/**
 * Reads the area's rules block once per area while `on` (a fish is chosen and it is not the FB01 card's general call).
 * Wave 2 ad: the trip controls hold this one read for both the rules line and the area's day line. A read for another
 * area than `region` (the frame before a new read starts) is loading, never the old area's rows.
 * A timer set for the area's midnight (dayEndsAt) drops the reading at that instant and reads the table again; so does a
 * tab coming back to the front (a background tab's timers can run late), and a DAY_CHECK_MS check backs both up. A block
 * that is not for the area's today is 'stale' with no rows, so neither line shows the old Today and Tomorrow; one that
 * arrives already for another day is read again at the next check, not at once.
 */
export function useAreaRules(region: string, on: boolean): RulesRead {
  const [read, setRead] = useState<RulesRead>({region, rules: null, state: 'loading'});
  const [reads, setReads] = useState(0);
  const rules = on && read.region === region ? read.rules : null;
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
    if (!on) return;
    let live = true;
    // The last block for this area stays behind a re-read (shown as loading or failed, never as rows), so its midnight
    // timer and minute check keep running: a read that hangs or fails is tried again at the next check.
    const kept = (r: RulesRead) => (r.region === region ? r.rules : null);
    setRead(r => ({region, rules: kept(r), state: 'loading'}));
    fetch(`/api/admin/fish-brain/rules?region=${encodeURIComponent(region)}`, {credentials: 'same-origin', cache: 'no-store'})
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<AreaRules>; })
      .then(d => { if (live) setRead({region, rules: d, state: 'ready'}); }).catch(() => { if (live) setRead(r => ({region, rules: kept(r), state: 'failed'})); });
    return () => { live = false; };
  }, [region, on, reads]);
  if (read.region !== region || read.state !== 'ready') return {region, rules: null, state: read.region === region ? read.state : 'loading'};
  if (!read.rules) return {region, rules: null, state: 'failed'};
  if (!isCurrent(read.rules, Date.now())) return {region, rules: null, state: 'stale'};
  return read;
}

/** The chosen fish's line for the chosen way of fishing, from the area's rules read (useAreaRules). */
export function AreaRulesToday({read, target, targetName, mode = '', modeLabel}: {read: RulesRead; target: string; targetName: string; mode?: string; modeLabel?: string}) {
  if (read.state === 'loading') return <p class="admin-hint">{A.loading}</p>;
  if (read.state === 'stale') return <p class="admin-hint">{A.stale}</p>;
  if (read.state === 'failed' || !read.rules) return <p class="admin-error" role="alert">{A.failed}</p>;
  return <AreaRulesLine rules={read.rules} target={target} targetName={targetName} mode={mode} modeLabel={modeLabel} />;
}
