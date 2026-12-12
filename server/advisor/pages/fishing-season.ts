// Regional planning points only. A port never gets a fabricated local
// sample and a missing month never becomes zero catch.
import calendar from '../../../catalog/advisor/fishing-months.json' with {type: 'json'};

type Months = Partial<Record<string, (number | null)[]>>;
interface District {district: string; area: string; ports: string[]; boat: Months; pier: Months}
const districts: District[] = calendar.districts;
export const MONTH_SOURCE = calendar.report;
export const MONTH_REVIEWED = calendar.reviewed_at;

/** Strongest supported months for this species and district only. */
export function peakMonths(port: string, key: string) {
  const d = districts.find(row => row.ports.includes(port));
  const data = d?.boat[key];
  if (!d || !data) return null;
  const top = data.flatMap((n, i) => n === null ? [] : [{i, n}]).sort((a, b) => b.n - a.n);
  if (top.length < 2) return null;
  return {district: d.district, months: top.slice(0, 2).map(v => v.i).sort((a, b) => a - b)};
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

/** Use the species within its survey district, then the same side of
 * California. If that month is thin, say that the estimate is for mixed
 * fish. A statewide species guide has no port, mode or hourly forecast. */
export function fishingSeason(date: string, key?: string, port?: string, shore = false) {
  const index = Number(date.slice(5, 7)) - 1;
  const local = districts.find(d => port && d.ports.includes(port));
  const area = local ? districts.filter(d => d.area === local.area) : districts;
  const mode = shore ? 'pier' : 'boat';
  const month = (d: District, species?: string) => {
    if (species) return d[mode][species]?.[index] ?? null;
    return median(Object.values(d[mode]).flatMap(row => row?.[index] ?? []));
  };
  for (const target of key ? [key, undefined] : [undefined]) {
    if (local) {
      const here = month(local, target);
      if (here !== null) return {points: here, target, district: local.district, area: local.area};
    }
    const regional = median(area.flatMap(d => month(d, target) ?? []));
    if (regional !== null) return {points: regional, target, district: null, area: local?.area ?? 'state'};
  }
  // Every calendar month has observations in both survey areas and modes.
  throw new RangeError('Missing regional month in fishing calendar');
}
