import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {loadPositionBoundaries} from '../web/map/position-boundaries.ts';
import {checkPosition, readingFor} from '../web/position-check.ts';
import {FEDERAL_GROUNDFISH_ASSET, FEDERAL_GROUNDFISH_FEED, packRequests} from '../dist/offline-core.js';

const read = path => JSON.parse(readFileSync(new URL(`../dist/${path}`, import.meta.url), 'utf8'));
const federal = read(FEDERAL_GROUNDFISH_ASSET);
const now = () => Date.parse(federal.retrieved_at) + 3600_000;
const recent = new Date(now() - 600_000).toISOString();
const fix = ([longitude, latitude], accuracyM = 8) => ({longitude, latitude, accuracyM});
const C = ['bodega-point-reyes', [-123.43, 38.03], [-123.51, 38.03], 'Cordell Bank'];
const cases = [C, ['monterey-point-sur', [-122.30, 36.37], [-122.25, 36.37], 'Sur Ridge'],
  ['outer-islands-borderland', [-119.39, 32.88], [-119.63, 32.88], 'Cherry Bank']];

function fixture(id, {feed = null, saved = federal, badState = false} = {}) {
  const region = read(`regions/${id}/region.json`), requests = [];
  const snapshot = {...read(region.assets.protected_areas), checked_at: recent};
  const fetchFn = async path => {
    requests.push(path);
    if (path === `/regions/${id}/region.json`) return Response.json(region);
    if (path === `/${region.assets.protected_areas}` && !badState) return Response.json(snapshot);
    if (path === `/${FEDERAL_GROUNDFISH_ASSET}` && saved) return Response.json(saved);
    if (path === FEDERAL_GROUNDFISH_FEED && feed) return Response.json(feed);
    throw Error('not available offline');
  };
  return {load: () => loadPositionBoundaries(id, fetchFn, now), requests, region};
}

for (const [region, inside, outside, name] of cases) test(`offline ${region}: named federal hit and outside control`, async () => {
  const {load, requests} = fixture(region);
  const result = await checkPosition(load, {getCurrentPosition: ok => ok({coords: {...fix(inside), accuracy: 8}})});
  assert.equal(result.reading.where, 'inside');
  assert.equal(result.reading.name, `${name} Groundfish Exclusion Area`);
  const control = readingFor(fix(outside), await load());
  assert.equal(control.where, 'outside', JSON.stringify(control));
  assert.ok(requests.includes(`/${FEDERAL_GROUNDFISH_ASSET}`));
  assert.ok(requests.every(path => inside.every(coordinate => !path.includes(String(coordinate)))));
});

test('northern Point St. George has a named mapped hit, not a fishing-rule conclusion', async () => {
  const {load} = fixture('crescent-city');
  const screen = await load();
  const hit = readingFor(fix([-124.37, 41.825]), screen);
  assert.equal(hit.kind, 'conditional');
  assert.equal(hit.inside, true);
  assert.match(hit.name, /Point St. George/);
  const outside = readingFor(fix([-124.365, 41.86]), screen);
  assert.equal(outside.where, 'outside', JSON.stringify(outside));
});

test('a fresh live feed beats old saved geometry; retained, partial and missing feeds cannot imply outside', async () => {
  const [region, inside, outside] = C;
  const old = {...federal, retrieved_at: '2026-01-01T00:00:00Z'};
  const online = fixture(region, {feed: {...federal, retrieved_at: recent}, saved: old});
  assert.equal(readingFor(fix(inside), await online.load()).where, 'inside');
  assert.equal(readingFor(fix(outside), await online.load()).where, 'outside');
  assert.ok(packRequests({origin: 'https://skippercast.com', region: online.region}).includes(`https://skippercast.com${FEDERAL_GROUNDFISH_FEED}`));
  for (const [feed, saved, expected] of [[{...federal, status: 'retained'}, old, 'unverified'],
    [{...federal, features: federal.features.slice(1)}, null, 'incomplete'], [null, null, 'incomplete'], [null, old, 'unverified']]) {
    const {load} = fixture(region, {feed, saved});
    assert.equal(readingFor(fix(outside), await load()).kind, expected);
  }
  assert.equal(readingFor(fix([0, 0]), await online.load()).kind, 'not-covered');
});

test('a NOAA hit survives missing state data but outside remains unknown', async () => {
  const [region, inside, outside] = C, screen = await fixture(region, {badState: true}).load();
  const hit = readingFor(fix(inside), screen);
  assert.equal(hit.where, 'inside');
  assert.deepEqual(hit.missing, ['mpa-boundaries']);
  assert.equal(readingFor(fix(outside), screen).kind, 'incomplete');
});

test('a nearby NOAA boundary cannot replace a state result or a missing-coverage warning', () => {
  const square = (west, name, conditional) => ({conditional, properties: {NAME: name}, geometry: {
    type: 'Polygon', coordinates: [[[west, 0], [west + 0.001, 0], [west + 0.001, 0.001], [west, 0.001], [west, 0]]],
  }});
  const here = fix([0, 0.0005]);
  const state = square(0.0002, 'Test State Reserve', false);
  const yr = square(0.00027, 'Test YRCA', true);
  const screen = (features, missing = [], coverFootprint = true) => ({
    heldBoundaries: () => ({features, current: !missing.length, missing, checked_at: recent}),
    coversGeometry: geometry => geometry.type === 'Point' || coverFootprint,
  });
  const near = readingFor(here, screen([state, yr], ['federal-extra']));
  assert.equal(near.kind, 'checked');
  assert.equal(near.where, 'near');
  assert.equal(near.name, 'Test State Reserve');
  assert.deepEqual(near.conditional, {name: 'Test YRCA', inside: false});
  assert.deepEqual(near.missing, ['federal-extra']);
  assert.equal(readingFor(here, screen([yr], ['mpa-boundaries'])).kind, 'incomplete');
  assert.equal(readingFor(here, screen([yr], [], false)).kind, 'not-covered');
  assert.equal(readingFor(here, screen([yr])).kind, 'conditional');
});
