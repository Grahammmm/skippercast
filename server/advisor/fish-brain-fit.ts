// Fish Brain wave 2 sf (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice sf; DESIGN-BRAIN step 3 "Rate only
// supported fit"): the starting seasonal band for one answer, from the reviewed RecFIN month ranks the public species
// guides already read (catalog/advisor/fishing-months.json: CTE001 catch by CRFS district and month, 2017-19 and 2021-24).
// Each district, mode and species row ranks its supported months 2 (lowest catch) to 7 (highest), evenly spaced, ties
// averaged; 1 is a reported zero median; null is too few observations. The band is the rank's third: the upper third is a
// favorable month, the lower third (and a zero median) a poor one, the rest mixed.
//
// What it reads: the place's CRFS district by county (CDFW CRFS survey design: Central = Santa Cruz, Monterey and San Luis
// Obispo counties; Channel = Santa Barbara and Ventura); the table's pier and jetty records (Man-Made/Jetty) for a beach or
// pier trip, its private and rental boat records for a boat or kayak trip; the row for the answer's fish only. A fish
// without its own row, a district without that row, or a month without enough observations has no band: the answer keeps
// "insufficient evidence", never "poor". No broader proxy (another district, mode or a mix of fish) is borrowed.
//
// What it is not: total catch, not catch per angler (effort and closures shape it); a month, not a day or a place. It
// never vetoes, never makes a go and never moves a window. The driver card's peak months are seasonal evidence of the
// same kind, so they do not add a vote: where they disagree, the answer says so and keeps this band. Early, unproven.

/** catalog/advisor/fishing-months.json, as far as the band reads it. */
export interface MonthTable {
  reviewed_at: string; report: string; citation: string;
  species: Record<string, string>;
  districts: {district: string; area: string; ports: string[]; boat: Record<string, (number | null)[]>; pier: Record<string, (number | null)[]>}[];
}
export type FitBand = 'favorable' | 'mixed' | 'poor';
/** One answer's seasonal band and what it was read from. `band` null: no row or too few observations for that month. */
export interface SeasonalFit {
  band: FitBand | null; fish: string; row: string; district: string; records: 'pier' | 'boat'; month: string;
  /** The month's place among the row's supported months (1 = highest catch; tied months share a place), of `of`. */
  rank: number | null; of: number | null; said: string; source: string; reviewed_at: string;
}

/** The table's row key for each Fish Brain target that has one (a target not listed never gets a band). Surfperch reads
 *  barred surfperch, the row the table carries; nearshore rockfish reads the rockfish genus row. */
export const FIT_ROWS: Readonly<Record<string, string>> = Object.freeze({
  'surfperch': 'barred-surfperch', 'jacksmelt': 'jacksmelt', 'striped bass': 'striped-bass', 'California halibut': 'halibut',
  'nearshore rockfish': 'rockfish', 'cabezon': 'cabezon', 'kelp greenling': 'kelp-greenling', 'Pacific bonito': 'bonito',
  'white seabass': 'white-seabass',
});
/** Indexed places in Santa Barbara County (CRFS Channel district); every other indexed place and launch lies in San Luis
 *  Obispo County (Central). Rancho Guadalupe Dunes is a Santa Barbara County park (fish-brain-access.json SBC-RGD). */
export const CHANNEL_PLACES: readonly string[] = Object.freeze(['rancho-guadalupe-dunes-county-park']);

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ORDINAL = (n: number) => `${n}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'}`;
const WORDS: Record<FitBand, string> = {favorable: 'a favorable month', mixed: 'a mixed month', poor: 'a poor month'};

/** The band of one month's points: 1 (a reported zero median) is poor; on the 2-7 scale the lower third is poor, the
 *  upper third favorable. Anything else (null, out of range, not a number) has no band. */
export function bandOf(points: number | null | undefined): FitBand | null {
  if (typeof points !== 'number' || !Number.isFinite(points)) return null;
  if (points === 1) return 'poor';
  if (points < 2 || points > 7) return null;
  return points > 2 + 10 / 3 ? 'favorable' : points < 2 + 5 / 3 ? 'poor' : 'mixed';
}

/** The request fields the band reads (server/advisor/fish-brain-spot.ts SpotRequest). */
type Asked = {mode: string; date: string; target: string; place?: string; launch?: string};

/** The seasonal band for one answer, or null when its fish has no row key at all (FIT_ROWS) or the date has no month. */
export function seasonalFit(req: Asked, table: MonthTable): SeasonalFit | null {
  const key = FIT_ROWS[req.target], m = Number(req.date.slice(5, 7));
  if (!key || !(m >= 1 && m <= 12) || !/^\d{4}-\d{2}-\d{2}$/.test(req.date)) return null;
  const where = req.mode === 'shore' || req.mode === 'pier' ? req.place : req.launch;
  const district = where !== undefined && CHANNEL_PLACES.includes(where) ? 'Channel' : 'Central';
  const records = req.mode === 'shore' || req.mode === 'pier' ? 'pier' as const : 'boat' as const;
  const row = table.districts.find(d => d.district === district)?.[records][key];
  const name = table.species[key] ?? key, month = MONTHS[m - 1]!;
  const what = records === 'pier' ? `${district} piers and jetties${req.mode === 'shore' ? ' (standing in for beaches)' : ''}`
    : `${district} private and rental boats`;
  const base = {fish: req.target, row: name, district, records, month, source: table.report, reviewed_at: table.reviewed_at};
  const ok = Array.isArray(row) && row.length === 12, points = ok ? row[m - 1] : null;
  const band = bandOf(points);
  if (!ok || band === null) {
    return {...base, band: null, rank: null, of: null,
      said: `RecFIN has ${ok ? `too few ${month} observations` : 'no row'} for ${name} from ${what}: no seasonal band`};
  }
  const supported = row.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const rank = supported.filter(x => x > points!).length + 1;
  return {...base, band, rank, of: supported.length,
    said: `${month} ranks ${ORDINAL(rank)} of ${supported.length} months for ${name} caught from ${what} (RecFIN catch estimates, 2017-19 and 2021-24; total catch, not per angler): ${WORDS[band]}`};
}

/** True when the driver card's peak months point the other way from the band (inside the peak but a poor month, or
 *  outside it but a favorable one); null when either is missing. Said only: the band stays. */
export function cardDisagrees(fit: SeasonalFit | null | undefined, insidePeak: boolean | null | undefined): boolean | null {
  if (!fit?.band || typeof insidePeak !== 'boolean') return null;
  return (insidePeak && fit.band === 'poor') || (!insidePeak && fit.band === 'favorable');
}
