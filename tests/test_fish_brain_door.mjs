// Fish Brain FB02's data door (server/advisor/fish-brain-door.ts; specs 014 FB02, AGE-2058): one versioned answer per
// fishing region {version, as_of, region_id, inputs, missing}. Contracts: (1) the door serves exactly the 21 fishing regions
// of regions/*/region.json (not the southern-california umbrella), and its catalog is the builder's current output;
// (2) a draft with no feed of its own (San Diego as it was until the 2026-12-09 promotion, AGE-1668) reads the named broader southern-california feed at its own La Jolla
// forecast point and its own NWS zones, and says its regional feed, grounds, map and landings are missing; (3) a region
// never takes another region's inputs: Morro Bay's feeds served for every URL leave San Diego's feed inputs missing;
// (4) a stale forecast, an old alert check or an expired rules summary is reported missing, never as current; with no rules
// table the rules input is missing, never stood in for by the feed's rules summary (display only).
// Synthetic feeds, values invented; the regions and catalogs are the repository's own. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {asDraft as draftPath} from './_fish_brain_draft.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS ??= {'morro-bay': read('../regions/morro-bay/region.json')};
const door = await import('../server/advisor/fish-brain-door.ts');
const {fishBrainRegions, OUT} = await import('../scripts/advisor/build-fish-brain-regions.mjs');

const CATALOG = read('../catalog/advisor/fish-brain-regions.json');
const NOW = Date.parse('2026-12-08T17:00:00Z');   // 09:00 PST
const iso = hoursAgo => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const SOCAL = read('../regions/southern-california/region.json');
const MORRO = read('../regions/morro-bay/region.json');
const {COORDINATE} = await import('../server/advisor/answers/advice.ts');

/** The southern-california feeds as published: forecast points by id, alert checks for the zones, a dated rules summary.
 *  Every point has every hour of 2026-12-08 (PST) with calm GFS wind and GFS-Wave seas, as the scorer rates them. */
const DAY = Array.from({length: 24}, (_, h) => Date.parse('2026-12-08T08:00:00Z') / 1000 + h * 3600);
const series = values => ({hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.keys(values).map(k => [k, /direction/.test(k) ? '°' : /period/.test(k) ? 's' : /height/.test(k) ? 'ft' : 'kn']))},
  hourly: {time: DAY, ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, DAY.map(() => v)]))}});
function socal({ageH = 4, alertH = 1, through = '2026-12-31', points = SOCAL.forecast_points.map(p => p.id), jurisdiction = 'california-southern'} = {}) {
  const run = {last_run_initialisation_time: NOW / 1000 - ageH * 3600};
  const wind = {meta: run, data: points.map(() => series({wind_speed_10m: 6, wind_gusts_10m: 9, wind_direction_10m: 300}))};
  const wave = {meta: run, data: points.map(() => series({wave_height: 2, wave_period: 10, wind_wave_height: 0.3, wind_wave_period: 4, swell_wave_height: 2, swell_wave_period: 10}))};
  const alerts = (zone, list = []) => [`alerts-${zone}`, {status: 'ok', checked_at: iso(alertH), data: {alerts: list}}];
  return {
    intel: {region_id: 'southern-california', forecast: {requested_points: points.map(p => [p, 0, 0]), models: {gfs_global: wind, ncep_gfswave016: wave}}},
    daily: {schema_version: 1, region_id: 'southern-california', generated_at: iso(1), reports: [], health: {}, catch_probability: null, bite_score: null,
      sources: Object.fromEntries([alerts('PZZ740'), alerts('PZZ745', [{event: 'Small Craft Advisory', ends: iso(-3)}, {event: 'Gale Warning', ends: iso(2)}]),
        ['sst', {status: 'ok', name: 'NOAA Geo-Polar Blended night SST, 5 km', max_age_hours: 72, data: {sample_at: iso(29)}}]]),
      regulations: {revision: 'test-rev', reviewed_at: '2026-09-24T21:30:56Z', valid_through: through, jurisdiction_id: jurisdiction, review_required: []}},
  };
}
const serve = f => async url => url === SOCAL.intelligence_feed ? f.intel : url === SOCAL.daily_feed ? f.daily : Promise.reject(Error('no feed'));
const at = (id, feeds) => door.fishBrainDoor(id, {feeds, now: () => NOW});
const ids = list => list.map(x => x.id);
const asDraft = fn => draftPath(door, fn);

test('Fish Brain FB02: the door serves the 21 fishing regions from the current catalog; drafts read only the named umbrella', async () => {
  assert.deepEqual(fishBrainRegions(), CATALOG, `rerun: node scripts/advisor/build-fish-brain-regions.mjs (${OUT})`);
  const list = door.doorRegions();
  assert.equal(list.length, 21);
  assert.equal(new Set(ids(list)).size, 21);
  assert.ok(!ids(list).includes('southern-california') && !ids(list).includes('CA') && !ids(list).includes('OR'));
  assert.deepEqual(CATALOG.umbrellas, ['southern-california']);
  for (const r of CATALOG.regions) {
    // Own feed, or (a draft) the umbrella's: never another fishing region's.
    assert.ok(r.feed?.region_id === r.id || (r.status === 'draft' && r.feed?.region_id === 'southern-california' && r.broader?.id === 'southern-california'), r.id);
  }
  const sd = list.find(r => r.id === 'san-diego');
  // A region with a reviewed relief pointer (its preview data PR) is no longer "no served map".
  const sdPrecision = CATALOG.regions.find(r => r.id === 'san-diego').relief_pointer ? 'regional, no reviewed grounds' : door.COARSE;
  assert.deepEqual([sd.status, sd.precision, sd.feed_region], ['preview', sdPrecision, 'san-diego']);
  await asDraft(() => {
    const draft = door.doorRegions().find(r => r.id === 'san-diego');
    assert.deepEqual([draft.status, draft.precision, draft.feed_region], ['draft', door.COARSE, 'southern-california']);
  });
  assert.equal(list.find(r => r.id === 'morro-bay').precision, 'pilot grounds');
  assert.equal(list.filter(r => r.precision === 'pilot grounds').length, 1, 'only Morro Bay has reviewed grounds');
});

test('Fish Brain FB02: San Diego reads the broader southern-california feed at La Jolla, with as-of times and its missing inputs', () => asDraft(async () => {
  const sd = await at('san-diego', serve(socal()));
  assert.deepEqual([sd.version, sd.label, sd.region_id, sd.date, sd.as_of, sd.precision, sd.feed_region],
    [door.FISH_BRAIN_DOOR_VERSION, 'early, unproven', 'san-diego', '2026-12-08', new Date(NOW).toISOString(), door.COARSE, 'southern-california']);
  const by = Object.fromEntries(sd.inputs.map(i => [i.id, i]));
  assert.deepEqual(ids(sd.inputs), ['forecast', 'marine_alerts', 'rules_summary', 'sst']);
  assert.match(by.forecast.source, /Southern California forecast feed, La Jolla \/ Point Loma/);
  assert.deepEqual([by.forecast.as_of, by.forecast.age_hours, by.forecast.state], [iso(4), 4, 'current']);
  assert.deepEqual(by.forecast.detail.points.map(p => [p.id, p.used_for, p.blocks_rated, p.hours_rated, p.hours]),
    [['la-jolla', ['San Diego forecast point'], '3 of 3', 9, 9]], '09:00: the midday, afternoon and evening blocks are left today');
  assert.match(by.marine_alerts.source, /PZZ740, PZZ745/);
  assert.equal(by.marine_alerts.as_of, iso(1));
  assert.deepEqual(by.marine_alerts.detail.active.map(a => a.event), ['Small Craft Advisory'], 'an alert that has ended is not active');
  assert.deepEqual([by.rules_summary.as_of, by.rules_summary.detail.valid_through], ['2026-09-24T21:30:56Z', '2026-12-31']);
  assert.match(by.rules_summary.source, /california-southern/);
  assert.match(by.rules_summary.name, /display only; the card's legal check is the rules table/);
  assert.equal(by.sst.as_of, iso(29));
  assert.deepEqual(ids(sd.missing), ['regional_feed', 'rules', 'landings', 'grounds', 'relief_map']);
  assert.match(sd.missing.find(m => m.id === 'rules').why, /rules table could not be read/, 'no rules table given: missing, never the feed summary');
  assert.match(sd.missing[0].why, /no published San Diego feed: inputs come from the broader Southern California feed/);
  const text = JSON.stringify(sd);
  assert.doesNotMatch(text, /morro|avila|estero/i, 'no pilot-port input');
  assert.doesNotMatch(text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T'), COORDINATE, 'no coordinate');
}));

test('Fish Brain FB02: no region borrows another region\'s inputs; stale or expired inputs are missing, never current', () => asDraft(async () => {
  // Morro Bay's feeds for every URL: San Diego gets none of them.
  const morro = {intel: {region_id: 'morro-bay', forecast: {requested_points: MORRO.forecast_points.map(p => [p.id, 0, 0]), models: {}}},
    daily: {...socal().daily, region_id: 'morro-bay', regulations: {...socal().daily.regulations, jurisdiction_id: 'california-central'}}};
  const borrowed = await at('san-diego', async url => /intelligence\.json$/.test(url) ? morro.intel : morro.daily);
  assert.deepEqual(borrowed.inputs, []);
  assert.deepEqual(ids(borrowed.missing), ['regional_feed', 'forecast', 'marine_alerts', 'rules', 'rules_summary', 'sst', 'landings', 'grounds', 'relief_map']);
  assert.doesNotMatch(JSON.stringify(borrowed), /morro|avila|estero|california-central/i);

  const missing = async (opts, id) => (await at('san-diego', serve(socal(opts)))).missing.find(m => m.id === id)?.why;
  assert.match(await missing({ageH: 40}, 'forecast'), /too old/);
  assert.match(await missing({points: ['oceanside']}, 'forecast'), /has no point for La Jolla/);
  const empty = socal();
  empty.intel.forecast.models.gfs_global = {...empty.intel.forecast.models.gfs_global, data: empty.intel.forecast.models.gfs_global.data.map(() => ({hourly: {time: []}}))};
  assert.match((await at('san-diego', serve(empty))).missing.find(m => m.id === 'forecast')?.why, /rates no whole fishing block left today at La Jolla \/ Point Loma: 0 of 9 hours rated/);
  // Terra RETURN 1 at 5357459a: today's timestamps without wind or sea values are not a forecast the scorer can rate.
  const blank = socal();
  for (const model of Object.values(blank.intel.forecast.models)) model.data = model.data.map(s => ({...s, hourly: {time: s.hourly.time}}));
  const unrated = await at('san-diego', serve(blank));
  assert.equal(unrated.inputs.find(i => i.id === 'forecast'), undefined, 'timestamps alone are never a current forecast');
  assert.match(unrated.missing.find(m => m.id === 'forecast')?.why, /rates no whole fishing block left today at La Jolla \/ Point Loma: 0 of 9 hours rated/);
  // One hour without values in every block left: no whole block, so missing (the scorer abstains on such a block).
  const holes = socal();
  for (const s of holes.intel.forecast.models.gfs_global.data) for (const h of [9, 12, 15]) for (const k of ['wind_speed_10m', 'wind_gusts_10m']) s.hourly[k][h] = null;
  for (const s of holes.intel.forecast.models.ncep_gfswave016.data) for (const h of [9, 12, 15]) for (const k of Object.keys(s.hourly)) if (k !== 'time') s.hourly[k][h] = null;
  assert.match((await at('san-diego', serve(holes))).missing.find(m => m.id === 'forecast')?.why, /6 of 9 hours rated/);
  // After 18:00 nothing is left to rate today.
  const late = await door.fishBrainDoor('san-diego', {feeds: serve(socal()), now: () => Date.parse('2026-12-09T02:30:00Z')});
  assert.match(late.missing.find(m => m.id === 'forecast')?.why, /fishing blocks \(06:00-18:00\) have ended/);
  assert.match(await missing({alertH: 30}, 'marine_alerts'), /PZZ740, PZZ745 is missing or older than 26 h/);
  assert.match(await missing({through: '2026-12-07'}, 'rules_summary'), /expired 2026-12-07/);
  assert.match(await missing({jurisdiction: 'california-central'}, 'rules_summary'), /not california-southern/);

  // Every region answers with the feeds unreachable: dated, labelled, every feed input missing; an unknown region is null.
  for (const {id} of door.doorRegions()) {
    const r = await at(id, async () => { throw Error('offline'); });
    assert.deepEqual([r.region_id, r.label, r.date], [id, 'early, unproven', '2026-12-08'], id);
    for (const need of ['forecast', 'marine_alerts', 'rules', 'rules_summary']) assert.ok(r.missing.some(m => m.id === need), `${id} ${need}`);
  }
  assert.equal(await at('southern-california', serve(socal())), null, 'the umbrella is not a fishing region');
  assert.equal(await at('nowhere', serve(socal())), null);
}));

test('Fish Brain FB02: one card reads the rules once; a second ask gets the same answer, and a different ask gets none', async () => {
  // Terra RETURN 2 at 5357459a: the door and get_best_bets must decide from one rules read, never two.
  const calls = [];
  const answers = [{legal: [], shut: new Set(['first'])}, null];
  const shared = door.sharedReefLegal(async (...args) => { calls.push(args.slice(1, 3)); return answers[calls.length - 1]; });
  const [a, b] = await Promise.all([shared({}, 'morro-bay', ['2026-12-08'], NOW), shared({}, 'morro-bay', ['2026-12-08'], NOW)]);
  assert.equal(a, b, 'the same answer object, from one read');
  assert.deepEqual([...a.shut], ['first']);
  assert.deepEqual(calls, [['morro-bay', ['2026-12-08']]], 'the table is read once');
  assert.equal(await shared({}, 'morro-bay', ['2026-12-09'], NOW), null, 'other days: no rules (no go), never a second read');
  assert.equal(await shared({}, 'san-diego', ['2026-12-08'], NOW), null, 'another region: no rules');
  assert.equal(calls.length, 1);
});
