// Fish Brain wave 2 wt (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice wt): how warm the sea surface was near a
// beach, pier or launch, from the satellite analysis the frozen day carries (catalog/advisor/fish-brain-day.json `sst`,
// NOAA Geo-Polar Blended night SST 5 km from the daily feed, the FB01 door's SST input), beside what the fish's driver card
// says of water temperature. Advice only: it never vetoes, never makes a go and never moves a window. A reading counts only
// when the analysis and its retrieval are not after the replay's as-of and the analysis is within the product's own
// age limit at that time (the door's rule); otherwise, or with no water cell near the place, the answer says why. The
// 5 km grid reads the open coast: it does not resolve a bay or harbour (the Morro Bay piers read the ocean outside the
// sandspit), the surf, or the water at depth, so the line says "open-coast sea surface".
import {localDate as pacificDate} from './answers/time.ts';

/** The frozen day's satellite water temperature (scripts/advisor/freeze-fish-brain-day.mjs sstOf). Cells: [lon, lat, deg C]. */
export interface FrozenSst {id: string; name: string; url: string; sample_at: string; checked_at: string | null; retrieved_at: string | null;
  max_age_hours: number | null; near_km: number; units: 'degree_C'; cells: [number, number, number][]}

/** What the fish's driver card says of water temperature, with its range in F when the card gives one as a driver. */
export interface WaterCard {said: string; confidence: string; sources: string[]; range_f: [number, number] | null; inside: boolean | null}
export interface SpotWater {
  fish: string;
  /** One plain line for the first screen. */
  said: string;
  /** The reading near the place, lowest and highest over its points (a launch: its fishing areas); null when unusable. */
  c: [number, number] | null; f: [number, number] | null; near_km: number | null;
  product: string; source: string; analysis: string;
  card: WaterCard | null;
}

/** The card driver as the audience module types it (only the fields read here). */
interface WaterDriver {value: string | null; missing?: string; fit?: {f?: [number, number]; use?: boolean}; sources?: string[]; confidence?: string}

const HOUR = 3_600_000;
const km = (a: readonly number[], b: readonly number[]) =>
  Math.hypot((a[0]! - b[0]!) * 111.32 * Math.cos((a[1]! + b[1]!) / 2 * Math.PI / 180), (a[1]! - b[1]!) * 110.54);
const toF = (c: number) => c * 9 / 5 + 32;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayName = (date: string) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** The card's water temperature words, and whether the reading sits inside its range (only a range the card uses). */
function cardOf(d: WaterDriver | undefined, f: [number, number] | null): WaterCard | null {
  if (!d) return null;
  const said = d.value ?? d.missing;
  if (!said) return null;
  const range = d.value && d.fit?.use !== false && Array.isArray(d.fit?.f) && d.fit.f.length === 2 ? [d.fit.f[0], d.fit.f[1]] as [number, number] : null;
  const inside = range && f ? (f[0] >= range[0] && f[1] <= range[1] ? true : f[1] < range[0] || f[0] > range[1] ? false : null) : null;
  return {said, confidence: d.value ? String(d.confidence ?? 'low') : 'none', sources: [...(d.sources ?? [])], range_f: range, inside};
}

/**
 * The water line for one answer: `sst` the frozen day's (absent in a day frozen before wave 2 wt: no line), `asOf` the
 * replay's as-of, `date` the trip date, `points` the place's points ([lon, lat]: a shore stretch's end, a pier's centre,
 * a launch's fishing areas; never in the answer), `driver` the fish card's water_temp. Each point reads its nearest water
 * cell within the day's near_km.
 */
export function waterOf(sst: FrozenSst | undefined, asOf: string, date: string, points: readonly (readonly [number, number])[], fish: string,
  driver: WaterDriver | undefined): SpotWater | null {
  if (!sst || !points.length) return null;
  const at = Date.parse(sst.sample_at), got = Date.parse(sst.retrieved_at ?? sst.checked_at ?? ''), now = Date.parse(asOf);
  const base = {fish, product: sst.name, source: sst.url, analysis: sst.sample_at};
  const none = (why: string): SpotWater => ({...base, said: why, c: null, f: null, near_km: null, card: cardOf(driver, null)});
  if (!Number.isFinite(at) || !Number.isFinite(got) || !Number.isFinite(now) || at > now || got > now)
    return none('no satellite water temperature was read by this replay\'s time');
  const limit = sst.max_age_hours ?? 72;
  if (now - at > limit * HOUR) return none(`the satellite water temperature (${dayName(pacificDate(at))}) was older than its ${limit} h limit when read`);
  const near = points.map(p => {
    let best: [number, number, number] | null = null, bestKm = Infinity;
    for (const c of sst.cells) { const d = km(p, c); if (d <= sst.near_km && d < bestKm) { best = c; bestKm = d; } }
    return best ? {c: best[2], km: bestKm} : null;
  });
  if (near.some(n => n === null)) return none(`no satellite water temperature within ${sst.near_km} km of ${points.length > 1 ? 'every fishing area here' : 'this place'}`);
  const cs = near.map(n => n!.c), lo = Math.min(...cs), hi = Math.max(...cs), far = Math.max(...near.map(n => n!.km));
  const c: [number, number] = [Math.round(lo * 10) / 10, Math.round(hi * 10) / 10], f: [number, number] = [Math.round(toF(lo)), Math.round(toF(hi))];
  const card = cardOf(driver, f);
  const deg = (x: [number, number], u: string) => (x[0] === x[1] ? `${x[0]} ${u}` : `${x[0]}-${x[1]} ${u}`);
  const ago = daysBetween(pacificDate(at), date);
  const when = `satellite analysis for ${dayName(pacificDate(at))}${ago > 0 ? `, ${ago} day${ago === 1 ? '' : 's'} before your day` : ''}`;
  const where = points.length > 1 ? 'over this launch\'s fishing areas' : `within ${Math.max(1, Math.round(far))} km of this place`;
  const fit = card?.range_f ? `; ${card.inside === true ? 'inside' : card.inside === false ? 'outside' : 'partly inside'} the ${fish} card's ${card.range_f[0]}-${card.range_f[1]} F range` : '';
  return {...base, said: `about ${deg(f, 'F')} (${deg(c, 'C')}) at the open-coast sea surface ${where} (${when})${fit}`, c, f, near_km: Math.round(far * 10) / 10, card};
}
