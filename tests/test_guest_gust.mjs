// duet-hermes #602 (AGE-5688, defect L05 of #562): the guest app showed a gust lower than the wind, such as 26.8 kt of wind with a gust
// of 25.3 kt at Long Beach on December 22, 2026. The model gives both for different moments. Such a gust is left out.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original;
let dist, root, edition;
const file = id => edition.staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js'));
const load = name => import(pathToFileURL(join(root, name)));
const text = markup => String(markup).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-gust-'));
  root = join(dist, 'client', scope);
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), join(dist, 'server/edition.mjs'));
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist); await addGuestEditions(dist);
  edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

test('a gust below the wind is left out of the trip and Shore tiles', async () => {
  const {metrics} = await load(file('views')), {summary} = await load(file('conditions'));
  const trip = (wind, gust) => text(metrics({metrics: {wind, gust, wave: 2, period: 9}}));
  const shore = (wind, gust) => text(summary({r: {style: {wind, gust, rain: 0, feet: 2, grid: {name: 'Long Beach'}}}, place: {id: 'long-beach', station: 'Long Beach'}, mode: 'Shore'}));
  for (const [name, tiles] of Object.entries({trip, shore})) {
    assert.match(tiles(26.8, 25.3), /Wind 26\.8 kt Gusts? — kt/, name);
    assert.match(tiles(5.3, 5.3), /Gusts? 5\.3 kt/, name);
    assert.match(tiles(4, 6), /Wind 4 kt Gusts? 6 kt/, name);
    assert.match(tiles(4, null), /Wind 4 kt Gusts? — kt/, name);
  }
});

test('a gust below the wind is left out of the coast page, for a beach and for a boat', async () => {
  // Expose the forecast card only in the temporary test copy of the guest.
  await writeFile(join(root, 'coast-gust.mjs'), await readFile(join(root, file('coast')), 'utf8') + '\nexport {readings};\n');
  const {readings, readTrip, forecast} = await load('coast-gust.mjs'), {tripCatalog} = await load(file('places'));
  const data = async id => JSON.parse(await readFile(new URL('client' + scope + 'data/' + id + '.json', kit), 'utf8'));
  const places = await data('places'); places.targets = tripCatalog((await data('guide')).species, true);
  const at = Date.parse('2026-12-18T14:00:00Z') / 1000;
  const card = (mode, wind, gust) => {
    const trip = readTrip(`#coast:p62:${mode}:2026-12-18:7`, at), {area, place} = forecast(places, trip, null, at, false);
    const pack = {id: area.region, saved: at, buoys: [], tides: {}, zones: area.zones.map(zone => ({zone, checked: at, events: []})), shore: [],
      points: {[place.point]: {seaAt: at, windAt: at, hours: Array.from({length: 12}, (_, i) => [at + i * 3600, wind, gust, 90, 2, 10, 2, 9, 9000])}}};
    return text(readings(trip, forecast(places, trip, pack, at, false), false, false, {}));
  };
  assert.match(card('Boat', 9.4, 8.1), /Wind 9\.4 kt Gusts — kt/);
  assert.match(card('Boat', 4, 6), /Wind 4 kt Gusts 6 kt/);
  assert.match(card('Shore', 9.4, 8.1), /Wind up to 9\.4 kt at/);
  assert.match(card('Shore', 4, 6), /Wind up to 4 kt · gusts 6 kt at/);
});
