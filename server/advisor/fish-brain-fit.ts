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
  const name = table.species[key] ?? key, month = MONTHS[m - 1]!;
  const what = records === 'pier' ? `${district} piers and jetties${req.mode === 'shore' ? ' (standing in for beaches)' : ''}`
    : `${district} private and rental boats`;
  const base = {fish: req.target, row: name, district, records, month, source: table.report, reviewed_at: table.reviewed_at};
  const r = districtRank(table, district, records, key, m);
  if (r.band === null) {
    return {...base, band: null, rank: null, of: null,
      said: `RecFIN has ${r.ok ? `too few ${month} observations` : 'no row'} for ${name} from ${what}: no seasonal band`};
  }
  return {...base, band: r.band, rank: r.rank, of: r.of,
    said: `${month} ranks ${ORDINAL(r.rank!)} of ${r.of} months for ${name} caught from ${what} (RecFIN catch estimates, 2017-19 and 2021-24; total catch, not per angler): ${WORDS[r.band]}`};
}

/** One district row's reading for month `m` (1-12): `ok` false when the district has no 12-month row for the key; band null
 *  when the month has too few observations; rank 1 = the highest catch among the row's supported months. */
function districtRank(table: MonthTable, district: string, records: 'pier' | 'boat', key: string, m: number):
  {ok: boolean; band: FitBand | null; rank: number | null; of: number | null} {
  const row = table.districts.find(d => d.district === district)?.[records][key];
  const ok = Array.isArray(row) && row.length === 12, points = ok ? row[m - 1] : null;
  const band = bandOf(points);
  if (!ok || band === null) return {ok, band: null, rank: null, of: null};
  const supported = row.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  return {ok, band, rank: supported.filter(x => x > points!).length + 1, of: supported.length};
}

// Wave 2 rf (AGE-2378; DESIGN-BRAIN steps 2-3: "An unmapped region can still return a seasonal fit and say why it cannot
// name a trip"; "Start at the sourced region/target/mode seasonal band"): the same month band for every coarse region
// choice the FB03 catalog serves, so each of the 21 regions answers each target and way of fishing with today's month.
//
// CRFS districts (CDFW CRFS Survey Design, read 13 Dec 2026): South = Los Angeles, Orange and San Diego counties; Channel =
// Santa Barbara and Ventura; Central = Santa Cruz, Monterey and San Luis Obispo; Bay Area (the table's name for CDFW's San
// Francisco district) = Sonoma, Marin, San Francisco and San Mateo on the coast; Wine = Mendocino and the Shelter Cove
// section of Humboldt (south of 40°10' N); Redwood = Humboldt from 40°10' N and Del Norte. CRFS counts boat catch where the
// boat lands and pier catch where the pier is, so a boat or kayak choice reads the district of the region's own harbor
// (regions/<id>/region.json `harbor`) and a shore or pier choice the districts of the coast the region is named for.
// A coast in two districts gets a band only where both rank the month in the same band; otherwise it says so and has none.

/** Per door region: the coast's CRFS districts (its counties in the comment) and its harbor's district. */
export const REGION_DISTRICTS: Readonly<Record<string, {coast: readonly string[]; harbor: string; harbor_district: string}>> = Object.freeze({
  'crescent-city': {coast: ['Redwood'], harbor: 'Crescent City Harbor', harbor_district: 'Redwood'},                        // Del Norte
  'trinidad-klamath': {coast: ['Redwood'], harbor: 'Trinidad Harbor and Pier', harbor_district: 'Redwood'},                 // Humboldt, Del Norte
  'humboldt-bay-cape-mendocino': {coast: ['Redwood'], harbor: 'Woodley Island Marina, Humboldt Bay', harbor_district: 'Redwood'},   // Humboldt from 40°10'
  'shelter-cove-north-mendocino': {coast: ['Wine'], harbor: 'Shelter Cove open-ocean boat launch', harbor_district: 'Wine'},   // Shelter Cove section, Mendocino
  'fort-bragg-point-arena': {coast: ['Wine'], harbor: 'Noyo Harbor', harbor_district: 'Wine'},                               // Mendocino
  'point-arena-bodega': {coast: ['Wine', 'Bay Area'], harbor: 'Bodega Harbor · distant planning origin', harbor_district: 'Bay Area'},   // Mendocino, Sonoma
  'bodega-point-reyes': {coast: ['Bay Area'], harbor: 'Bodega Harbor', harbor_district: 'Bay Area'},                        // Sonoma, Marin
  'point-reyes-pigeon': {coast: ['Bay Area'], harbor: 'Pillar Point Harbor', harbor_district: 'Bay Area'},                  // Marin, San Francisco, San Mateo
  'santa-cruz-monterey-bay': {coast: ['Bay Area', 'Central'], harbor: 'Santa Cruz Harbor', harbor_district: 'Central'},     // San Mateo (Pigeon Point), Santa Cruz, Monterey
  'monterey-point-sur': {coast: ['Central'], harbor: 'Monterey Harbor', harbor_district: 'Central'},                        // Monterey
  'big-sur-coast': {coast: ['Central'], harbor: 'Monterey Harbor · distant planning origin', harbor_district: 'Central'},   // Monterey
  'south-big-sur-san-simeon': {coast: ['Central'], harbor: 'Morro Bay · distant planning origin', harbor_district: 'Central'},   // Monterey, San Luis Obispo
  'cambria-san-simeon': {coast: ['Central'], harbor: 'Morro Bay', harbor_district: 'Central'},                              // San Luis Obispo
  'morro-bay': {coast: ['Central'], harbor: 'Morro Bay', harbor_district: 'Central'},                                       // San Luis Obispo (its one Santa Barbara County place reads Channel in place answers: CHANNEL_PLACES)
  'point-arguello-conception': {coast: ['Channel'], harbor: 'Port San Luis · distant departure reference', harbor_district: 'Central'},   // Santa Barbara
  'santa-barbara-channel': {coast: ['Channel'], harbor: 'Santa Barbara Harbor (reference)', harbor_district: 'Channel'},     // Santa Barbara, Ventura
  'channel-islands-north': {coast: ['Channel'], harbor: 'Ventura / Channel Islands harbors (reference)', harbor_district: 'Channel'},   // Santa Barbara, Ventura (Anacapa)
  'santa-monica-palos-verdes': {coast: ['South'], harbor: 'Marina del Rey (reference)', harbor_district: 'South'},          // Los Angeles
  'san-pedro-orange-county': {coast: ['South'], harbor: 'Newport Beach (reference)', harbor_district: 'South'},             // Los Angeles, Orange
  'san-diego': {coast: ['South'], harbor: 'San Diego (reference harbor)', harbor_district: 'South'},                        // San Diego
  'outer-islands-borderland': {coast: ['South', 'Channel'], harbor: 'Long Beach / San Pedro (reference)', harbor_district: 'South'},   // Catalina, San Clemente (Los Angeles); San Nicolas (Ventura), Santa Barbara Island
});

/** The table's row key for each FB03 catalog target that has one (catalog ids, not spot target names). Surfperch reads
 *  barred surfperch and rockfish the rockfish genus row, as in FIT_ROWS; a target not listed never gets a band. */
export const CATALOG_FIT_ROWS: Readonly<Record<string, string>> = Object.freeze({
  'rockfish': 'rockfish', 'lingcod': 'lingcod', 'halibut': 'halibut', 'white-seabass': 'white-seabass', 'kelp-bass': 'kelp-bass',
  'surfperch': 'barred-surfperch', 'striped-bass': 'striped-bass', 'yellowtail': 'yellowtail', 'cabezon': 'cabezon',
  'kelp-greenling': 'kelp-greenling', 'jacksmelt': 'jacksmelt', 'bonito': 'bonito',
});
const RECORDS_OF: Readonly<Record<string, 'pier' | 'boat'>> = Object.freeze({shore: 'pier', pier: 'pier', private_boat: 'boat', kayak: 'boat'});

/** One region choice's month band. `districts` lists each district read, with its own band and place. */
export interface RegionFit {
  band: FitBand | null; month: string; row: string | null; records: 'pier' | 'boat' | null;
  districts: {district: string; band: FitBand | null; rank: number | null; of: number | null}[];
  said: string; source: string; reviewed_at: string;
}

/** The month band for one coarse region choice (catalog target and mode ids), or null for an unknown region or a date
 *  without a month. Charter and spearfishing have no records in the table; a target without a row has no band. */
export function regionFit(regionId: string, targetId: string, modeId: string, date: string, table: MonthTable): RegionFit | null {
  const m = Number(date.slice(5, 7)), where = Object.hasOwn(REGION_DISTRICTS, regionId) ? REGION_DISTRICTS[regionId] : undefined;
  if (!where || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !(m >= 1 && m <= 12)) return null;
  const month = MONTHS[m - 1]!, key = Object.hasOwn(CATALOG_FIT_ROWS, targetId) ? CATALOG_FIT_ROWS[targetId]! : null;
  const records = Object.hasOwn(RECORDS_OF, modeId) ? RECORDS_OF[modeId]! : null;
  const base = {month, row: key ? table.species[key] ?? key : null, records, source: table.report, reviewed_at: table.reviewed_at};
  if (!records) return {...base, band: null, districts: [], said: `The RecFIN month table has private and rental boat and pier records only, none for ${
    modeId === 'charter' ? 'charter boats' : modeId === 'spear' ? 'spearfishing' : 'this way of fishing'}: no seasonal band`};
  if (!key) return {...base, band: null, districts: [], said: `The RecFIN month table has no row for ${targetId.replace(/-/g, ' ')}: no seasonal band`};
  const names = records === 'boat' ? [where.harbor_district] : [...where.coast];
  const districts = names.map(d => ({district: d, ...districtRank(table, d, records, key, m)}));
  const name = base.row!, kind = records === 'boat' ? 'private and rental boats' : `piers and jetties${modeId === 'shore' ? ' (standing in for beaches)' : ''}`;
  const tail = ' (RecFIN catch estimates, 2017-19 and 2021-24; total catch for the district, not per angler or per place)';
  const out = districts.map(({district, band, rank, of}) => ({district, band, rank, of}));
  const one = (d: typeof districts[number]) => d.band ? `${d.district} ranks it ${ORDINAL(d.rank!)} of ${d.of}, ${d.band}` : `${d.district} has ${d.ok ? `too few ${month} observations` : 'no row'}`;
  const harbor = where.harbor.replace(/ · .*$| \(reference.*\)$/, '');
  const where_ = records === 'boat' ? `${names[0]} ${kind}, the district where boats from ${harbor} land` : `${names.join(' and ')} ${kind}`;
  if (districts.length === 1) {
    const d = districts[0]!;
    return {...base, band: d.band, districts: out, said: d.band
      ? `${month} ranks ${ORDINAL(d.rank!)} of ${d.of} months for ${name} caught from ${where_}${tail}: ${WORDS[d.band]}`
      : `RecFIN has ${d.ok ? `too few ${month} observations` : 'no row'} for ${name} from ${where_}: no seasonal band`};
  }
  const band = districts[0]!.band;
  if (band && districts.every(d => d.band === band)) {
    return {...base, band, districts: out, said: `${month} is ${WORDS[band]} for ${name} caught from ${where_}: ${districts.map(one).join('; ')}${tail}`};
  }
  return {...base, band: null, districts: out, said: districts.some(d => d.band)
    ? `This coast spans the ${names.join(' and ')} districts and RecFIN does not put ${month} in one band for ${name} from their ${kind} (${districts.map(one).join('; ')}): no seasonal band`
    : `RecFIN has no ${month} band for ${name} from ${where_} (${districts.map(one).join('; ')}): no seasonal band`};
}

/** True when the driver card's peak months point the other way from the band (inside the peak but a poor month, or
 *  outside it but a favorable one); null when either is missing. Said only: the band stays. */
export function cardDisagrees(fit: SeasonalFit | null | undefined, insidePeak: boolean | null | undefined): boolean | null {
  if (!fit?.band || typeof insidePeak !== 'boolean') return null;
  return (insidePeak && fit.band === 'poor') || (!insidePeak && fit.band === 'favorable');
}
