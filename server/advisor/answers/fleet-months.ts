// The "when is the fleet usually out" month fact (Fable ADVISOR-EVAL §9b, F05 item 5): the reviewed words in
// catalog/advisor/fleet-months.json for one port and its local month. Words only: no counts, no shares, no
// per-day numbers. It is never a bite rating, a season answer (get_rules) or a go (get_best_bets).
import catalog from '../../../catalog/advisor/fleet-months.json' with {type: 'json'};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const BANDS = new Set<string>(catalog.bands);
interface PortMonths {months: Record<string, string>; notes?: Record<string, string>}

export const FLEET_MONTHS_NOTE = 'How often party boats from this port usually went out in each month in past years (a sample of past landing reports; recent months missing). Say it in these words only: not a forecast, not a bite rating, no numbers. Season open or closed comes from get_rules; a go for a day from get_best_bets.';

/** The month fact for a port on a local date (YYYY-MM-DD), or null when the port has no reviewed table or an entry is not a known band. */
export function fleetMonths(port: string, localDay: string): {this_month: {month: string; usually: string; note: string | null}; by_month: string; note: string; review_required: boolean} | null {
  const entry = (catalog.ports as Record<string, PortMonths | undefined>)[port];
  const month = MONTHS[Number(localDay.slice(5, 7)) - 1];
  const words = entry ? MONTHS.map(m => entry.months[m] ?? '') : [];
  if (!entry || !month || !words.every(w => BANDS.has(w))) return null;
  return {
    this_month: {month, usually: words[MONTHS.indexOf(month)] ?? '', note: entry.notes?.[month] ?? null},
    by_month: MONTHS.map((m, i) => `${m} ${words[i]}`).join('; '),
    note: FLEET_MONTHS_NOTE,
    review_required: catalog.review_required === true,
  };
}
