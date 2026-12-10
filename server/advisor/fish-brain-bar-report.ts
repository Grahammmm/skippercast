// Fish Brain wave 2 slice e4 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice e): the Coast Guard's last bar report
// for a launch that crosses a regulated bar (of the spot index's launches, only Morro Bay), frozen from the NWS Local Bar
// Observations feed (scripts/advisor/freeze-fish-brain-bar-report.mjs -> catalog/advisor/fish-brain-bar-report.json).
//
// A report is an observation at its time, not a forecast. It is used only when it was observed by the replay time. A report
// observed on the trip date stops every crossing at or after its time when it reads closed, or restricted for the trip's
// vessel: a kayak is under any length the Coast Guard names; a boat's length is not asked, so a restriction by length makes
// a boat answer cannot-recommend, and a restriction that names no length is a skip. It never clears the bar: a report with
// no restrictions, a report from another day and any other status leave the entrance gate to decide, and the answer says
// what the report read and when. Early, unproven.

/** One frozen report: the bar, its Pacific local time and UTC instant, and the Coast Guard's words. */
export interface BarReport {bar: string; observed_local: string; observed_at: string; status: string; restrictions: string | null; conditions: string | null}
export interface FrozenBarReport {version: string; fetched_at: string; source: {name: string; url: string; page: string}; reports: Record<string, BarReport>}
/** A report as one launch's input: the report and the source line the answer names. */
export interface BarReportInput {report: BarReport; source: string}

/** The report inputs by launch id. */
export function barReportInputs(file: FrozenBarReport): Record<string, BarReportInput> {
  return Object.fromEntries(Object.entries(file.reports).map(([launch, report]) => [launch, {report,
    source: `${file.source.name}, ${file.source.page} (${file.version}, fetched ${file.fetched_at})`}]));
}

export type ReportKind = 'closed' | 'restricted' | 'open' | 'other';
export function kindOf(status: string): ReportKind {
  const s = status.trim().toLowerCase();
  return /\bclosed\b/.test(s) ? 'closed' : s === 'restricted' ? 'restricted' : s === 'no restrictions' || s === 'unrestricted' ? 'open' : 'other';
}
/** The recreational length limit (ft) a restriction names, or null when it names none (for example "ALL"). */
export function recreationalFt(restrictions: string | null): number | null {
  const m = /recreational\s*:\s*(\d{1,3})\s*(?:ft|foot|feet)\b/i.exec(restrictions ?? '');
  return m ? Number(m[1]) : null;
}

const when = (r: BarReport) => `${r.observed_local.slice(11, 16)} on ${r.observed_local.slice(0, 10)}`;
const said = (r: BarReport) => `${r.status}${r.restrictions ? ` (${r.restrictions})` : ''}`;

/** The line the answer always carries for a launch with a report on file (what it read, when, and whether it was used). */
export function reportLine(inp: BarReportInput, date: string, at: number): string {
  const r = inp.report;
  if (!(Date.parse(r.observed_at) <= at)) return `the Coast Guard bar report on file for ${r.bar} read ${said(r)} at ${when(r)} Pacific, later than this replay, so it is not used: check the bar status before crossing`;
  const day = r.observed_local.slice(0, 10) === date ? 'on your trip date' : 'not from your trip date';
  const tail = kindOf(r.status) === 'open' ? 'no restrictions at one time never clears the bar for later: check again before crossing' : 'check the current bar status before crossing';
  return `the last Coast Guard bar report for ${r.bar} read ${said(r)} at ${when(r)} Pacific, ${day}; ${tail}`;
}

/** The report's gate for one trip crossing back at epoch second `back` (null: unknown, so the report applies): a hazard,
 *  a missing check (a boat under a length restriction it was not asked about), or null (the report stops nothing). */
export function reportGate(inp: BarReportInput | null, date: string, at: number, kayak: boolean, back: number | null): {status: 'hazard' | 'missing'; why: string[]} | null {
  if (!inp) return null;
  const r = inp.report, t = Date.parse(r.observed_at);
  if (!(t <= at) || r.observed_local.slice(0, 10) !== date || (back !== null && back * 1000 < t)) return null;
  const kind = kindOf(r.status);
  const head = `the Coast Guard reported the ${r.bar} bar ${said(r)} at ${when(r)} Pacific`;
  if (kind === 'closed') return {status: 'hazard', why: [`${head}: no crossing after it`]};
  if (kind !== 'restricted') return null;
  const ft = recreationalFt(r.restrictions);
  if (ft === null) return {status: 'hazard', why: [`${head}, with no vessel length named: no recreational crossing after it`]};
  if (kayak) return {status: 'hazard', why: [`${head}: recreational vessels under ${ft} ft, a kayak included, may not cross after it`]};
  return {status: 'missing', why: [`${head}: recreational vessels under ${ft} ft may not cross after it, and your boat's length is not asked`]};
}
