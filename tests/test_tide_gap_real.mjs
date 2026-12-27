// duet-hermes #602 (AGE-5157): the "tide times may be missing" note also showed on days with a real 17-hour wait between tides, up to
// 18 days a year in the south. It must stay for every lost tide. The fixture holds NOAA's own lists, nine days each, as our feed keeps them.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {cp, mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import {planningWeather} from './_port_weather.mjs';
import * as page from '../server/advisor/pages/tide-gap.ts';

const fades = JSON.parse(readFileSync(new URL('../catalog/tide-fades.json', import.meta.url)));
const {weeks} = JSON.parse(readFileSync(new URL('./fixtures/noaa-tide-gaps.json', import.meta.url)));
const H = 3600, kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original;
const long = turns => turns.flatMap((t, i) => i && t[0] - turns[i - 1][0] > 12 * H ? [i] : []);
let dist, guest;
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-tide-gap-'));
  const root = join(dist, 'client', scope);
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), join(dist, 'server/edition.mjs'));
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist); await addGuestEditions(dist);
  const edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
  guest = await import(pathToFileURL(join(root, edition.staticFiles.findLast(f => f.startsWith('day.') && f.endsWith('.js')))));
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

test('a wait that NOAA itself predicts shows no note, on any day of the list', () => {
  let gaps = 0;
  for (const {station, from, turns} of weeks) for (const i of long(turns)) {
    gaps++;
    for (const [name, {tideHole}] of Object.entries({page, guest})) assert.equal(tideHole(turns, turns[i - 1][0] + H, turns[i][0] - H, station), false, `${name}, ${station}, list from ${from}, gap ${i}`);
  }
  assert.equal(gaps, 24);
});

test('every lost tide shows the note, however small: each single turn and each pair, at all stations', () => {
  let small = 0;
  for (const {station, turns} of weeks) for (let i = 1; i < turns.length - 2; i++) {
    const [a, b, c, d] = turns.slice(i - 1, i + 3);
    if (Math.abs(b[2] - c[2]) < 0.3) small++;
    for (const [name, {tideHole}] of Object.entries({page, guest})) {
      assert.equal(tideHole(turns.toSpliced(i, 1), a[0] + H, c[0] - H, station), true, `${name}, ${station}: one turn lost at ${b[0]}`);
      assert.equal(tideHole(turns.toSpliced(i, 2), a[0] + H, d[0] - H, station), true, `${name}, ${station}: a pair lost at ${b[0]}`);
    }
  }
  assert.ok(small >= 10, `${small} pairs with less than 0.3 ft between them`);
});

test('a pair of 0.2 ft lost beside a real gap: the case an estimate from the days around it got wrong', () => {
  // The day before a tide fades out it is still listed, almost flat. Losing it leaves a gap that looks just like the real one.
  let found = 0;
  for (const {station, turns} of weeks) for (const i of long(turns)) for (const k of [i - 5, i - 4, i - 3, i + 1, i + 2, i + 3]) {
    if (!turns[k - 1] || !turns[k + 2] || turns[k + 1][0] - turns[k][0] > 12 * H || Math.abs(turns[k][2] - turns[k + 1][2]) > 0.2) continue;
    found++;
    for (const {tideHole} of [page, guest]) assert.equal(tideHole(turns.toSpliced(k, 2), turns[k - 1][0] + H, turns[k + 2][0] - H, station), true, `${station} ${turns[k][0]}`);
  }
  assert.ok(found > 0, 'the fixture holds such a pair');
});

test('the note stays when the gap is at another station, has no station or is after the last year listed', () => {
  const {station, turns} = weeks[0], i = long(turns)[0], from = turns[i - 1][0] + H, to = turns[i][0] - H, later = 5 * 365 * 86400;
  for (const {tideHole} of [page, guest]) {
    assert.equal(tideHole(turns, from, to, station), false);
    for (const other of ['9414131', '0000000', 'toString', undefined, null]) assert.equal(tideHole(turns, from, to, other), true, String(other));
    assert.equal(tideHole(turns.map(([at, ...rest]) => [at + later, ...rest]), from + later, to + later, station), true);
    assert.equal(tideHole([], from, to, station), false);
  }
});

test('the guest app holds the same list as the port pages, for every tide station a region uses', () => {
  const START = Date.UTC(2026, 0, 1) / 1000;
  for (const [station, listed] of Object.entries(fades.stations)) for (const t of listed.split(' ')) {
    const at = START + parseInt(t, 36) * 60, pair = [[at, 'H', 4], [at + 17 * H, 'L', 3]];
    assert.deepEqual([page.tideFades(pair, 1, station), guest.tideFades(pair, 1, station)], [true, true], `${station} ${t}`);
    assert.deepEqual([page, guest].map(m => m.tideFades([[at + 3 * H, 'H', 4], [at + 20 * H, 'L', 3]], 1, station)), [false, false]);
  }
  assert.equal(fades.through, '2028-12-31');
});

test('a Morro Bay port page on a real gap day: no note with the whole list, a note with any pair before the next low lost', async () => {
  globalThis.REGIONS = {'morro-bay': JSON.parse(readFileSync(new URL('../regions/morro-bay/region.json', import.meta.url)))}; globalThis.DEPLOYMENT = {allowed_origins: []};
  const {portWeather} = await import('../server/advisor/pages/port-weather.ts');
  const {station, turns} = weeks.find(w => w.station === '9412110' && long(w.turns)[0] > 4), i = long(turns)[0];
  const read = async (list, now) => {
    const {sources, deps} = planningWeather(now);
    sources.tides.data.predictions = list.map(([at, type, height_ft]) => ({time: new Date(at * 1000).toISOString(), type, height_ft}));
    assert.equal(sources.tides.data.station, station);
    return (await portWeather(REGIONS['morro-bay'], 'morro-bay', new Date(now).toLocaleDateString('en-CA', {timeZone: 'America/Los_Angeles'}), now, deps)).tideHole;
  };
  const during = Math.ceil((turns[i - 1][0] + H) / H) * H * 1000, before = Math.ceil((turns[i - 4][0] + H) / H) * H * 1000;
  assert.equal(await read(turns, during), false);
  assert.equal(await read(turns.toSpliced(i, 2), during), true);
  assert.equal(await read(turns.toSpliced(i - 3, 2), before), true);
});
