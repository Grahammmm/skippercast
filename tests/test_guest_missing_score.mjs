// duet-hermes #591 (AGE-5157): the guest app's fishing score went up, 1.6 to 3.1, when wind and waves were missing. A missing
// reading now counts as the worst it could be, so no gap in the forecast can score above the same hour with the reading in it.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original;
let dist, root, edition;
const load = id => import(pathToFileURL(join(root, edition.staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js')))));
const data = async id => JSON.parse(await readFile(new URL('client' + scope + 'data/' + id + '.json', kit), 'utf8'));
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-missing-'));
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

const NOW = Date.parse('2026-12-18T14:00:00Z') / 1000;
// time, wind, gust, direction, seas, sea period, swell, swell period, visibility
const DAYS = {calm: [4, 6, 90, 2, 10, 2, 9, 20000], bumpy: [12, 18, 300, 5, 9, 4, 11, 12000], rough: [22, 30, 310, 9, 9, 8, 13, 9000], 'long swell': [3, 5, 90, 3, 17, 3, 17, 20000], fog: [3, 5, 90, 2, 8, 2, 9, 600]};
// Both models were read for every hour. Without this a shore or dive day counts as limited, stops at 4, and a rise above it would not show.
const SECOND = {windAt: NOW, seaAt: NOW, missing: [], coast: []};
const COLUMNS = {wind: 1, gust: 2, seas: 4, 'sea period': 5, swell: 6, 'swell period': 7, visibility: 8};

test('no missing reading, alone or with others, scores an hour above the full reading', async () => {
  const {fishingHour} = await load('outlook'), names = Object.keys(COLUMNS);
  for (const mode of ['Boat', 'Charter']) for (const base of [0, 3.5, 7]) for (const [day, values] of Object.entries(DAYS)) {
    const input = {mode, now: NOW, base, loaded: true, profile: [.24, .21, .3], turns: [], sun: null}, state = row => ({recent: true, checked: true, warnings: [], rows: row ? [row] : []});
    const full = fishingHour(input, state([NOW, ...values]), NOW);
    for (let set = 1; set < 2 ** names.length; set++) {
      const row = [NOW, ...values], gone = names.filter((_, i) => set & 2 ** i);
      for (const name of gone) row[COLUMNS[name]] = null;
      const h = fishingHour(input, state(row), NOW);
      assert.ok(h.score <= full.score, `${mode}, ${day}, base ${base}, no ${gone.join(', ')}: ${h.score} > ${full.score}`);
      assert.ok(h.partial && h.score >= 1);
    }
    assert.ok(fishingHour(input, state(null), NOW).score <= full.score, `${mode}, ${day}: no row at all`);
    assert.ok(fishingHour(input, {...state(null), recent: false}, NOW).score <= full.score, `${mode}, ${day}: no current forecast`);
  }
});

/** The Trip outlook at Morro Bay for one made-up day; `change` breaks the download. */
async function trip(mode, target, values, change = () => {}) {
  const places = await data('places'), guide = await data('guide'), {outlook} = await load('day'), {styleGuide = await load('conditions')} = {};
  const place = places.ports.find(p => p.id === 'morro-bay'), hours = Array.from({length: 12}, (_, i) => [NOW + i * 3600, ...values]);
  const point = {seaAt: NOW, windAt: NOW, second: SECOND, hours, coast: hours.map(([t, wind, gust]) => [t, wind, gust, 0])};
  const pack = {id: place.region, saved: NOW, points: {[place.point]: point}, buoys: [], tides: {},
    zones: places.areas.find(a => a.region === place.region).zones.map(zone => ({zone, checked: NOW, events: []})), shore: []};
  change(pack, point);
  return outlook({places, guide, place, area: places.areas.find(a => a.region === place.region), mode, target, view: 'trip', day: '2026-12-18', slot: 7,
    now: NOW, offline: false, pack, styleGuide});
}

test('a trip with no wind, no seas or no forecast at all never scores above the rough one', async () => {
  const gaps = {
    'no wind': (_, p) => { for (const h of p.hours) h[1] = h[2] = null; for (const h of p.coast) h[1] = h[2] = null; }, 'no seas': (_, p) => { for (const h of p.hours) h[4] = h[5] = h[6] = h[7] = null; },
    'no hours': (_, p) => { p.hours = []; p.coast = []; }, 'no forecast point': pack => { pack.points = {}; }, 'old forecast': (_, p) => { p.windAt = p.seaAt = NOW - 40 * 3600; },
  };
  for (const [mode, target] of [['Boat', 'lingcod'], ['Boat', 'halibut'], ['Charter', 'lingcod'], ['Shore', 'surfperch']]) {
    const rough = (await trip(mode, target, DAYS.rough)).fishing.score, calm = (await trip(mode, target, DAYS.calm)).fishing.score;
    assert.ok(calm >= rough, mode);
    for (const [name, change] of Object.entries(gaps)) {
      if (mode === 'Shore' && name === 'no seas') continue; // the shore score never reads the offshore seas
      const {fishing} = await trip(mode, target, DAYS.rough, change);
      assert.ok(fishing.score <= rough, `${mode} ${target}, ${name}: ${fishing.score} > ${rough}`);
      assert.ok(fishing.partial, `${mode} ${name} is marked Limited data`);
    }
  }
});

/** The nearshore wave feed for one point, as the pipeline writes it: `feet` and `period` every three hours. */
const nearshore = ([id, name, lat, lon], feet, period, {issued = NOW - 3 * 3600, bad = {}} = {}) => {
  const iso = t => new Date(t * 1000).toISOString(), hours = Array.from({length: 9}, (_, i) => ({at: iso(NOW - 2 * 3600 + i * 3 * 3600), waveFt: feet, periodS: period, qualityFlag: 1, secondaryFlag: 0, ...bad}));
  return {region_id: 'morro-bay', source_id: 'cdip-mop', schema_version: 1, generated_at: iso(NOW - 3600), sources: [{id: 'cdip-' + id, issuedAt: iso(issued), kind: 'forecast', outcome: 'ok'}],
    nearshore: [{id, sourceId: 'cdip-' + id, name, lat, lon, issuedAt: iso(issued), fetchedAt: iso(NOW - 3600), hours}]};
};
const MORRO = ['SL345', 'Morro Rock', 35.36503, -120.87659], PISMO = ['SL097', 'Pismo Beach Pier', 35.13593, -120.6609];
let copies = 0;
/** One outlook on the shore or under water, with its own copy of the module that holds the wave feed. `feed` null is a failed read. */
async function coastal(mode, spot, feed, values, change = () => {}) {
  const places = await data('places'), guide = await data('guide'), {outlook} = await load('day'), {lookup, reference} = await load('coast-names');
  const name = edition.staticFiles.findLast(f => f.startsWith('conditions.') && f.endsWith('.js')), fetched = globalThis.fetch;
  const styleGuide = await import(pathToFileURL(join(root, name)).href + '?copy=' + ++copies);
  const area = places.areas.find(a => a.region === 'morro-bay'), place = spot ? reference(places, lookup(spot)).place : places.ports.find(p => p.id === 'morro-bay');
  const hours = Array.from({length: 13}, (_, i) => [NOW + i * 3600, ...values]), point = {seaAt: NOW, windAt: NOW, second: SECOND, hours, coast: hours.map(([t, wind, gust]) => [t, wind, gust, 0])};
  const pack = {id: 'morro-bay', saved: NOW, points: {[place.point]: point}, buoys: [], tides: {}, zones: area.zones.map(zone => ({zone, checked: NOW, events: []})), shore: []};
  change(point);
  globalThis.fetch = async () => feed ? new Response(JSON.stringify(feed), {headers: {'content-type': 'application/json'}}) : new Response('', {status: 503});
  try { await styleGuide.load(place, mode, NOW, () => {}); } finally { globalThis.fetch = fetched; }
  return outlook({places, guide, place, area, mode, target: mode === 'Shore' ? 'surfperch' : 'halibut', view: 'trip', day: '2026-12-18', slot: 7, now: NOW, offline: false, pack, styleGuide});
}

test('shore and dive scores at a wave point never rise when its waves, or the wind or rain, go missing', async () => {
  for (const [mode, spot, point] of [['Shore', null, MORRO], ['Shore', 'p62', PISMO], ['Spearfishing', null, MORRO]]) for (const [day, feet, period] of [['rough', 9, 15], ['bumpy', 4, 9], ['calm', 1, 8]]) {
    const where = `${mode} ${spot ?? 'morro-bay'}, ${day}`, full = await coastal(mode, spot, nearshore(point, feet, period), DAYS[day]);
    assert.equal(full.style.feet, feet, `${where}: the wave point is read`);
    assert.equal(full.fishing.partial, false, `${where}: nothing is missing`);
    const gaps = {
      'no wave height': [nearshore(point, null, period)], 'no wave period': [nearshore(point, feet, null)], 'a failed quality check': [nearshore(point, feet, period, {bad: {secondaryFlag: 1}})],
      'a failed read': [null], 'an old run': [nearshore(point, feet, period, {issued: NOW - 20 * 3600})], 'another point': [nearshore(['SL999', ...point.slice(1)], feet, period)],
      'no wind': [nearshore(point, feet, period), p => { for (const h of p.coast) h[1] = h[2] = null; }], 'no rain': [nearshore(point, feet, period), p => { for (const h of p.coast) h[3] = null; }],
      'no wind and no waves': [null, p => { p.coast = []; p.hours = []; }],
    };
    for (const [name, [feed, change]] of Object.entries(gaps)) {
      const {fishing} = await coastal(mode, spot, feed, DAYS[day], change);
      assert.ok(fishing.score <= full.fishing.score, `${where}, ${name}: ${fishing.score} > ${full.fishing.score}`);
      assert.ok(fishing.partial && fishing.cap <= 4 && fishing.score >= 1, `${where}, ${name}: Limited data, at most 4`);
    }
  }
});

test('a dive entry that never reads the wave point is not marked down for it', async () => {
  const [read, failed] = [await coastal('Spearfishing', 'p62', nearshore(PISMO, 1, 8), DAYS.calm), await coastal('Spearfishing', 'p62', null, DAYS.calm)];
  assert.equal(read.style.feet, null);
  assert.deepEqual([read.style.gap, read.fishing.score], [0, failed.fishing.score]);
  assert.ok(read.fishing.partial);
});

test('a page with no download yet keeps its season guide score', async () => {
  const {fishingHour} = await load('outlook');
  const h = fishingHour({mode: 'Boat', now: NOW, base: 6, loaded: false, profile: [.24, .21, .3], turns: [], sun: null}, {recent: false, checked: false, warnings: [], rows: []}, NOW);
  assert.equal(h.score, 4);
});
