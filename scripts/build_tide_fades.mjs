// List the days when one tide of the day really fades out, so the next turn is about 17 hours away, from NOAA's own predictions.
//   node scripts/build_tide_fades.mjs [first year] [last year]
// It needs the network, so run it by hand: once a year, or when a region gets a new tide station. It writes catalog/tide-fades.json and
// prints the same table for the guest app (scripts/guest/088-tide-fade.patch). tests/test_tide_gap_real.mjs compares the two.
import {readFileSync, readdirSync, writeFileSync} from 'node:fs';

const root = new URL('../', import.meta.url), HOUR = 3600, years = process.argv.slice(2).map(Number), [first = 2026, last = 2028] = years;
const START = Date.UTC(2026, 0, 1) / 1000;
const ids = new Set();
const walk = value => {
  if (Array.isArray(value)) value.forEach(walk);
  else if (value && typeof value === 'object') for (const [key, v] of Object.entries(value)) { if (key === 'tide' && /^\d{7}$/.test(v)) ids.add(v); walk(v); }
};
for (const id of readdirSync(new URL('regions', root))) try { walk(JSON.parse(readFileSync(new URL(`regions/${id}/region.json`, root)))); } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }

async function turns(station, year) {
  const url = `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=predictions&begin_date=${year}0101&end_date=${year}1231&datum=MLLW&station=${station}&time_zone=gmt&units=english&interval=hilo&format=json`;
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url), body = response.ok ? await response.json() : null;
    if (body?.predictions?.length > 1000) return body.predictions.map(p => [Date.parse(p.t.replace(' ', 'T') + 'Z') / 1000, p.type]);
    if (attempt === 4) throw Error(`NOAA gave no predictions for ${station} in ${year}`);
  }
}
const stations = {};
for (const station of [...ids].sort()) {
  const rows = [];
  rows.push(...(await Promise.all(Array.from({length: last - first + 1}, (_, i) => turns(station, first + i)))).flat());
  const gaps = rows.flatMap(([at, kind], i) => {
    const prior = rows[i - 1];
    if (!prior || at - prior[0] <= 12 * HOUR) return [];
    if (kind === prior[1] || at - prior[0] > 18 * HOUR) throw Error(`${station}: an unexpected gap at ${prior[0]}`);
    return [(prior[0] - START) / 60];
  });
  if (gaps.length) stations[station] = gaps.map(minute => minute.toString(36)).join(' ');
}
writeFileSync(new URL('catalog/tide-fades.json', root), JSON.stringify({
  about: 'The high or low tide before each gap of about 17 hours in NOAA predictions, as minutes after 2026-01-01T00:00Z in base 36.',
  source: 'NOAA CO-OPS high and low tide predictions, https://tidesandcurrents.noaa.gov/tide_predictions.html (public domain)',
  from: `${first}-01-01`, through: `${last}-12-31`, stations}, null, 2) + '\n');
console.log(JSON.stringify(stations));
