// What a trip at every forecast point reads of a published tree, from the small files, as the Worker's trip check does.
//   node trip-answers.mjs <tree> <ISO time> <date> <start hour> <end hour>
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const [tree, at, date, start, end] = process.argv.slice(2), read = path => JSON.parse(readFileSync(path, 'utf8'));
const regions = fileURLToPath(new URL('../../regions/', import.meta.url));
globalThis.REGIONS = Object.fromEntries(readdirSync(regions).map(id => join(regions, id, 'region.json')).filter(existsSync).map(read).filter(r => r.status !== 'draft').map(r => [r.id, r]));
globalThis.DEPLOYMENT = read(fileURLToPath(new URL('../../deployments/production.json', import.meta.url)));
const {assessTrip} = await import('../../server/alert-policy.ts');
const {forecastFrom, smallName} = await import('../../server/trip-feed.ts');
const answers = {};
for (const region of Object.values(globalThis.REGIONS)) {
  const small = point => read(join(tree, 'regions', region.id, smallName('intelligence.json', point)));
  for (const {id} of region.forecast_points) {
    const trip = {id: 't', region: region.id, point: id, species: region.species[0], date, start_hour: +start, end_hour: +end, wind_limit: 15, gust_limit: 20, sea_limit: 6};
    const {wind, gust, sea} = assessTrip(trip, region, forecastFrom(small(''), new Map([[id, small(id)]])), null, null, Date.parse(at)).values;
    answers[`${region.id}/${id}`] = [wind, gust, sea].map(v => v === null ? null : Math.round(v));
  }
}
console.log(JSON.stringify(answers));
