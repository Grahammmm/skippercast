// Fish Brain wave 2 slice e1 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md): the local surf check for shore places,
// from the frozen NWS Surf Zone Forecast issues (catalog/advisor/fish-brain-surf.json,
// scripts/advisor/freeze-fish-brain-surf.mjs). Pure: for a replay time it picks, per zoned place, the latest issue made by
// then and not past its UGC expiry, and gives FB04's LocalSurf (fish-brain-spot.ts): an hourly upper bound in feet over
// the hours the issue's periods cover. Each hour's bound is the highest Surf Height line whose facing (+-45 degrees) meets
// one of the place's measured stretch facings (the stretches the evaluator itself uses); when no line meets them, or a line
// names no facing, it is the highest line of the period. Fails closed: no issue, no zone, no measured facing or an hour no
// period covers leaves that hour out, and the evaluator then says the check does not cover the free time. A zone forecast,
// not a measurement at the beach; not a safety clearance. Early, unproven.
import type {LocalSurf, ShoreStretch, SpotIndex} from './fish-brain-spot.ts';
import {NO_THUNDER} from './fish-brain-spot.ts';

export interface SurfLine {facing: string | null; facing_deg: number | null; text: string; max_ft: number}
export interface SurfPeriod {name: string; start: string; end: string; hours: string[]; lines: SurfLine[]}
export interface SurfIssue {id: string; office: string; issued_at: string; expires: string | null; zones: string[]; product_sha256: string; text: string; periods: SurfPeriod[]; dropped: string[];
  /** Wave 2 th: periods whose name reads but whose surf height does not (absent when none). */
  unread?: {name: string; hours: string[]}[]}
export interface FrozenSurf {version: string; places: Record<string, string>; unzoned?: Record<string, string>; issues: SurfIssue[]}

const SECTOR = 45;
const cw = (a: number, b: number) => ((b - a) % 360 + 360) % 360;
/** Does the clockwise arc [a, a + wa] meet [b, b + wb]? */
const meets = (a: number, wa: number, b: number, wb: number) => cw(a, b) <= wa || cw(b, a) <= wb;
/** The stretches the evaluator reads for a place: one measured facing, no aspect unknown. */
const measured = (index: SpotIndex, place: string): ShoreStretch[] => index.shore.filter(s => s.habitat_id === place && s.normal_deg !== null
  && !!s.normal_spread_deg && !s.unknowns.some(u => u.id === 'aspect'));

/** The issue in force for a zone at a replay time: issued by then, not expired by then, the latest such. */
export function issueAt(surf: FrozenSurf, zone: string, at: number): SurfIssue | null {
  const ok = surf.issues.filter(i => i.zones.includes(zone) && Date.parse(i.issued_at) <= at && (!i.expires || Date.parse(i.expires) >= at));
  return ok.sort((a, b) => Date.parse(b.issued_at) - Date.parse(a.issued_at))[0] ?? null;
}

/** The lines of one period that apply to a place's measured facings (all of them when facing cannot narrow it). */
export function linesFor(period: SurfPeriod, stretches: readonly ShoreStretch[]): {lines: SurfLine[]; by_facing: boolean} {
  if (!stretches.length || period.lines.some(l => l.facing_deg === null)) return {lines: period.lines, by_facing: false};
  const hit = period.lines.filter(l => stretches.some(s => meets(s.normal_spread_deg![0], cw(s.normal_spread_deg![0], s.normal_spread_deg![1]),
    (l.facing_deg! - SECTOR + 360) % 360, 2 * SECTOR)));
  return hit.length ? {lines: hit, by_facing: true} : {lines: period.lines, by_facing: false};
}

/** The hazard headlines of one segment as NWS wrote them ("...HIGH SURF ADVISORY THROUGH 3 PM THURSDAY..." -> the words).
 *  A headline may wrap ("...HIGH SURF WARNING THROUGH 3 PM\nTHURSDAY..."): its lines are joined up to the closing "...".
 *  Fails closed: a headline with no closing "..." before a blank line keeps the words it has, so a gate still reads them. */
export function headlinesOf(text: string): string[] {
  const lines = text.split('\n').map(l => l.trim()), out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\.\.\.[A-Z]/.test(lines[i]!)) continue;
    const parts: string[] = [];
    let j = i;
    for (; j < lines.length && lines[j]; j++) {
      parts.push(lines[j]!);
      if (/[^.]\.\.\.$/.test(lines[j]!)) break;
    }
    out.push(parts.join(' ').replace(/^\.\.\./, '').replace(/\.\.\.$/, '').trim());
    i = j;
  }
  return out;
}

/** Wave 2 th (AGE-2378): each period's "Thunderstorm Potential" line as NWS wrote it, by period name, read from the
 *  issue's verbatim text (a wrapped line is joined; the trailing period dropped). A period with no such line is absent. */
export function thunderOf(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of text.split(/\n(?=\.[A-Z][A-Z ]*\.\.\.\s*\n)/).slice(1)) {
    const name = /^\.([A-Z][A-Z ]*?)\.\.\./.exec(block)?.[1]?.trim(), rows = block.split('\n');
    const at = rows.findIndex(r => /^Thunderstorm Potential\.{2,}/.test(r));
    if (!name || at < 0) continue;
    let v = rows[at]!.replace(/^Thunderstorm Potential\.+/, '');
    for (let i = at + 1; i < rows.length && /^\s{4,}\S/.test(rows[i]!) && !/\.{3,}/.test(rows[i]!); i++) v += ` ${rows[i]!.trim()}`;
    v = v.trim().replace(/\.$/, '');
    if (v) out.set(name, v);
  }
  return out;
}

/** FB04's local surf checks as of a replay time, keyed by place id; a place with no issue in force is absent. A shore
 *  place needs a measured facing; a pier, jetty or breakwater (wave 2 b) takes the highest line, its facing unmeasured.
 *  Wave 2 th: `thunder` holds each covered hour's thunderstorm line (a threat outranks "None expected" when periods meet;
 *  an hour a period covers without a line is left out, so it reads missing, unless another period names a threat; a period
 *  the freeze kept only as `unread` counts the same way, and a period whose name could not be read leaves no hour clear). */
export function localSurfAt(surf: FrozenSurf, index: SpotIndex, asOf: string): Record<string, LocalSurf> {
  const at = Date.parse(asOf), out: Record<string, LocalSurf> = {};
  if (!Number.isFinite(at)) return out;
  const piers = new Set((index.pier ?? []).map(p => p.id));
  for (const [place, zone] of Object.entries(surf.places)) {
    const issue = issueAt(surf, zone, at), stretches = measured(index, place);
    if (!issue || (!stretches.length && !piers.has(place))) continue;
    const facings = new Set<string>(), hours = new Map<string, number>(), thunder: Record<string, string> = {}, gaps = new Set<string>(), storms = thunderOf(issue.text);
    /** One period's thunderstorm line over its hours: no line is a gap; a threat outranks "None expected". */
    const mark = (name: string, ts: readonly string[]) => {
      const storm = storms.get(name);
      for (const t of ts) {
        if (!storm) gaps.add(t);
        else if (!thunder[t] || NO_THUNDER.test(thunder[t]!)) thunder[t] = storm;
      }
    };
    let widest = false;
    for (const p of issue.periods) {
      const {lines, by_facing} = linesFor(p, stretches);
      const top = Math.max(...lines.map(l => l.max_ft));
      if (!lines.length || !Number.isFinite(top)) continue;
      if (by_facing) for (const l of lines) facings.add(l.facing!.toLowerCase()); else widest = true;
      for (const t of p.hours) hours.set(t, Math.max(hours.get(t) ?? 0, top));
      mark(p.name, p.hours);
    }
    if (!hours.size) continue;
    // A period whose surf height the freeze could not read still covers its hours with its thunderstorm line (or a gap).
    for (const p of issue.unread ?? []) mark(p.name, p.hours);
    // An hour a period covers without a line stays missing, unless another period names a threat for it. A period whose
    // name could not be read covers unknown hours: then no hour reads "None expected" (fails closed).
    const blind = (issue.dropped ?? []).some(d => d.endsWith(': period name not read'));
    for (const t of Object.keys(thunder)) if (NO_THUNDER.test(thunder[t]!) && (blind || gaps.has(t))) delete thunder[t];
    const what = [facings.size ? `the ${[...facings].join(' and ')}-facing beach line${facings.size > 1 ? 's' : ''} (by measured facing)` : null,
      widest ? (stretches.length ? 'the highest line where facing does not narrow it' : 'the highest line (facing not measured here)') : null].filter(Boolean).join('; ');
    // Wave 2 wk: the last hour any period of this issue covers, read or not. A window wholly after it is not forecast yet
    // (fish-brain-spot.ts beyondCheck). Left out when a period's name could not be read: its hours are unknown.
    const spanned = [...issue.periods, ...(issue.unread ?? [])].flatMap(p => p.hours).filter(t => Number.isFinite(Date.parse(t)));
    const through = blind || !spanned.length ? null : spanned.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
    out[place] = {source: `NWS Surf Zone Forecast ${issue.office} ${zone}, ${what}`,
      issued_at: issue.issued_at, hours: [...hours].map(([t, max_ft]) => ({t, max_ft})), headlines: headlinesOf(issue.text), thunder, ...(through ? {through} : {})};
  }
  return out;
}
