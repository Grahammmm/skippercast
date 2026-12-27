// duet-hermes #591 (AGE-5157): half a tide list showed with no note in the guest app and on port pages. NOAA high and low
// predictions for the 14 stations we read, 2026 and 2027: neighbours are under 10 hours apart, or about 17 where one tide of the day
// fades out. One lost pair always leaves 16.2 hours or more. So a gap over 12 hours is noted.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {planningWeather} from './_port_weather.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url))), H = 3600000, iso = ms => new Date(ms).toISOString();
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = {allowed_origins: []}; globalThis.SHELLS = {'/': '/index.0123456789.html'}; globalThis.BUILD_ID = 'build-test';
const {portWeather} = await import('../server/advisor/pages/port-weather.ts'), {portPage} = await import('../server/advisor/pages/port.ts');
/** Alternating turns every 6.2 hours from `start` (epoch ms); the hours of the fixture's morning. */
const series = start => Array.from({length: 34}, (_, i) => ({at: start + i * 6.2 * H, type: i % 2 ? 'L' : 'H', ft: i % 2 ? .7 : 4.9}));
// turn 2 is the next high and turn 3 the next low after `start` + 10 hours
const FAULTS = {whole: [t => t, false], 'the next pair lost': [t => t.filter((_, i) => i !== 2 && i !== 3), true], 'one low lost': [t => t.filter((_, i) => i !== 3), true],
  'a pair lost next week': [t => t.filter((_, i) => i !== 28 && i !== 29), false], 'a list that ends today': [t => t.slice(0, 2), true], 'a list that starts late': [t => t.slice(4), true]};

const NOW = Date.parse('2026-09-28T19:00:00Z'), ORIGIN = 'https://skippercast.com';
test('port page: a lost turn before the next low tide is noted beside it', {skip: sqliteUnavailable || false}, async t => {
  const {sql, db} = advisorDatabase(); t.after(() => sql.close());
  for (const [name, [change, noted]] of Object.entries(FAULTS)) {
    const {sources, deps} = planningWeather(NOW);
    sources.tides.data.predictions = change(series(NOW - 10 * H)).map(({at, type, ft}) => ({time: iso(at), type, height_ft: ft}));
    assert.equal((await portWeather(REGIONS['morro-bay'], 'morro-bay', '2026-09-28', NOW, deps)).tideHole, noted, name);
    for (const [lang, line] of [['en', 'Some tide times may be missing. Check the station.'], ['es', 'Pueden faltar horas de marea. Consulta la estación.']]) {
      const {body} = await portPage({DB: db}, 'morro-bay', lang, {publicBase: ORIGIN, number: null}, deps);
      assert.equal(String(body).split(line).length - 1, noted ? 2 : 0, `${name}, ${lang}: beside the time and in the sources`);
    }
  }
  const {sources, deps} = planningWeather(NOW);
  sources.tides.data.predictions = [];
  assert.equal((await portWeather(REGIONS['morro-bay'], 'morro-bay', '2026-09-28', NOW, deps)).tideHole, false, 'no list at all already says so');
});

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original;
let dist, root, edition;
const load = id => import(pathToFileURL(join(root, edition.staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js')))));
const data = async id => JSON.parse(await readFile(new URL('client' + scope + 'data/' + id + '.json', kit), 'utf8'));
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-tide-'));
  root = join(dist, 'client', scope);
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), join(dist, 'server/edition.mjs'));
  await cp(new URL('client' + scope, kit), root, {recursive: true,
    filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

test('guest app: a day with a lost turn says some tide times are missing and links the station', async () => {
  const {outlook, tideHole} = await load('day'), {trip} = await load('views'), places = await data('places'), guide = await data('guide');
  const now = Date.parse('2026-12-18T14:00:00Z'), place = places.ports.find(p => p.id === 'morro-bay'), area = places.areas.find(a => a.region === place.region);
  const NOTE = 'Missing tide times for some hours.';
  const page = turns => {
    const at = now / 1000, hours = Array.from({length: 12}, (_, i) => [at + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000]);
    const pack = {id: place.region, saved: at, points: {[place.point]: {seaAt: at, windAt: at, hours}}, buoys: [], zones: [],
      tides: {name: 'NOAA Port San Luis reference tide predictions', station: '9412110', checked: at, turns: turns.map(({at: t, type, ft}) => [t / 1000, type, ft])}};
    const base = {places, guide, place, area, mode: 'Boat', target: 'lingcod', view: 'trip', day: '2026-12-18', slot: 7, now: at, heat: true, mapGroup: '', messages: [], pins: [], regionReady: null, offline: false, pack};
    const r = outlook(base); return {r, text: String(trip({...base, r}))};
  };
  for (const [name, [change, noted]] of Object.entries(FAULTS)) {
    const {r, text} = page(change(series(now - 10 * H)));
    assert.equal(r.tideMissing, noted, name);
    if (r.turns.length) { assert.equal(text.includes(NOTE), noted, name); if (noted) assert.ok(text.includes('noaatidepredictions.html?id=9412110'), name); }
    else assert.ok(!text.includes(NOTE), `${name}: the page already says there is no prediction`);
  }
  // The longest ordinary gap is 9.5 hours. The longest where a tide fades out is 17.3 (San Diego, September 7, 2027); it is noted too.
  const pair = h => [[0, 'H', 4], [h * 3600, 'L', 1]];
  assert.deepEqual([tideHole(pair(9.5), 0, 9 * 3600), tideHole(pair(17.3), 0, 17 * 3600)], [false, true]);
  assert.equal(tideHole([], 0, 86400), false);
});

test('guest app: the coast page notes a lost turn beside its tide list, with the station link', async () => {
  // Expose the forecast card only in the temporary test copy of the guest.
  const name = edition.staticFiles.findLast(f => f.startsWith('coast.') && f.endsWith('.js')), copy = join(root, 'coast-card.mjs');
  await writeFile(copy, await readFile(join(root, name), 'utf8') + '\nexport {readings};\n');
  const {readings, readTrip, forecast} = await import(pathToFileURL(copy)), {tripCatalog} = await load('places'), places = await data('places');
  places.targets = tripCatalog((await data('guide')).species, true);
  const now = Date.parse('2026-12-18T14:00:00Z'), at = now / 1000, NOTE = 'Missing tide times for some hours.', LINK = 'href="https://tidesandcurrents.noaa.gov/noaatidepredictions.html?id=9412110"';
  for (const mode of ['Shore', 'Boat', 'Kayak']) for (const [fault, [change, noted]] of Object.entries(FAULTS)) {
    const trip = readTrip(`#coast:p62:${mode}:2026-12-18:7`, at), found = forecast(places, trip, null, at, false);
    assert.equal(found.area.region, 'morro-bay');
    const pack = {id: 'morro-bay', saved: at, buoys: [], zones: [], shore: [], points: {[found.place.point]: {seaAt: at, windAt: at, hours: Array.from({length: 12}, (_, i) => [at + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])}},
      tides: {name: 'NOAA Port San Luis reference tide predictions', station: '9412110', checked: at, turns: change(series(now - 10 * H)).map(t => [t.at / 1000, t.type, t.ft])}};
    const result = forecast(places, trip, pack, at, false), html = String(readings(trip, result, false, false, {}));
    assert.match(html, /NOAA Port San Luis reference tide predictions|No current reference tide for this date/);
    const listed = result.state.turns.length > 0;
    assert.equal(html.includes(NOTE), noted && listed, `${mode}, ${fault}`);
    assert.equal(html.includes(LINK), noted && listed, `${mode}, ${fault}: the station link`);
  }
});
