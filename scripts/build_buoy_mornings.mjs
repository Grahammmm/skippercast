// Last year's mornings at the buoys, for the saved-trip form: the highest wind, gust and sea of every morning, 6 am to 1 pm Pacific.
// Run once a year, when NDBC has published the yearly files (early the next year). The page reads the table, never NDBC.
//   mkdir -p var/ndbc && cd var/ndbc
//   curl -O https://www.ndbc.noaa.gov/data/historical/stdmet/46011h2025.txt.gz -O https://www.ndbc.noaa.gov/data/historical/stdmet/46215h2025.txt.gz
//   node scripts/build_buoy_mornings.mjs 2025 var/ndbc
// tests/test_trip_form.mjs holds two months counted by hand from tests/fixtures/buoy-mornings. A new year needs that year's rows and a new count there.
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';

const ZONE = 'America/Los_Angeles', FIRST_HOUR = 6, LAST_HOUR = 13;
/** More minutes than this without a reading, and the morning is not counted: the same rule as the public record of our calls. */
const MISSING_ALLOWED = 60;
/** Metres a second to knots, and from the buoy's anemometer, about 4 m up, to the 10 m of the forecasts a limit is compared with. */
const KNOTS = 3600 / 1852 * 1.093, FEET = 1 / .3048;
const NUMBERS = {
  wind: {station: '46011', column: 'WSPD', unit: 'm/s', every: 10, factor: KNOTS},
  gust: {station: '46011', column: 'GST', unit: 'm/s', every: 10, factor: KNOTS},
  sea: {station: '46215', column: 'WVHT', unit: 'm', every: 30, factor: FEET},
};
const sourceOf = (station, year) => `https://www.ndbc.noaa.gov/data/historical/stdmet/${station}h${year}.txt.gz`;

const clock = new Intl.DateTimeFormat('en-CA', {timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const pacific = t => { const p = Object.fromEntries(clock.formatToParts(t).map(x => [x.type, x.value])); return {date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute)}; };

/** One yearly file: every reading of `column` as {t, value}, in the file's own unit. 99 and 999 are NDBC's "no reading". */
function readings(text, {column, unit}) {
  const rows = text.trim().split('\n').map(line => line.trim().split(/\s+/)), [head, units] = rows, at = head.indexOf(column);
  if (head.slice(0, 5).join(' ') !== '#YY MM DD hh mm' || at < 0 || units[at] !== unit) throw Error(`Unfamiliar NDBC file: ${head.join(' ')}`);
  return rows.slice(2).flatMap(cells => {
    const value = Number(cells[at]);
    return cells.length === head.length && Number.isFinite(value) && value >= 0 && value < 99 ? [{t: Date.UTC(cells[0], cells[1] - 1, cells[2], cells[3], cells[4]), value}] : [];
  });
}

/** By month and day: the highest reading of the morning, rounded up to a tenth so a limit is never met by rounding. Null: more than an hour of readings missing. */
export function morningHighs(text, year, number) {
  const mornings = new Map();
  for (const {t, value} of readings(text, number)) {
    const {date, minute} = pacific(t);
    if (minute >= FIRST_HOUR * 60 && minute <= LAST_HOUR * 60) mornings.set(date, [...mornings.get(date) ?? [], {minute, value}]);
  }
  return Array.from({length: 12}, (_, m) => Array.from({length: new Date(Date.UTC(year, m + 1, 0)).getUTCDate()}, (_, d) => {
    const rows = (mornings.get(`${year}-${String(m + 1).padStart(2, '0')}-${String(d + 1).padStart(2, '0')}`) ?? []).sort((a, b) => a.minute - b.minute);
    const points = [FIRST_HOUR * 60, ...rows.map(r => r.minute), LAST_HOUR * 60];
    const missing = points.slice(1).reduce((sum, at, i) => sum + Math.max(0, at - points[i] - number.every), 0);
    return missing > MISSING_ALLOWED ? null : Math.ceil(Math.max(...rows.map(r => r.value)) * number.factor * 10 - 1e-9) / 10;
  }));
}

export function buildTable(year, files) {
  const stations = [...new Set(Object.values(NUMBERS).map(n => n.station))];
  return {schema_version: 1, region: 'morro-bay', year, zone: ZONE, hours: [FIRST_HOUR, LAST_HOUR], wind_height_m: 10,
    sources: Object.fromEntries(stations.map(id => [id, {url: sourceOf(id, year), sha256: createHash('sha256').update(files[id]).digest('hex')}])),
    ...Object.fromEntries(Object.entries(NUMBERS).map(([key, n]) => [key, {station: n.station, months: morningHighs(files[n.station], year, n)}]))};
}
/** One month to a line. The digests are of the unpacked files. */
export const layout = table => JSON.stringify(table, null, 1).replace(/\[\s+([\d.,\snul]+?)\s+\]/g, (_, list) => `[${list.replace(/\s+/g, '')}]`) + '\n';

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const year = Number(process.argv[2]), dir = process.argv[3];
  if (!Number.isInteger(year) || !dir) throw Error('node scripts/build_buoy_mornings.mjs <year> <folder with the .txt.gz files>');
  const files = Object.fromEntries([...new Set(Object.values(NUMBERS).map(n => n.station))].map(id => [id, gunzipSync(readFileSync(`${dir}/${id}h${year}.txt.gz`)).toString('utf8')]));
  writeFileSync(new URL('../web/buoy-mornings.json', import.meta.url), layout(buildTable(year, files)));
}
