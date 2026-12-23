// duet-hermes #591 (AGE-5157): an 80 kt surface current and an impossible sea temperature front were drawn on the map as if real.
// Both layers now refuse values past the publisher's own limits, draw nothing and say why.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {currentsStatus, regionalCurrentsStatus} from '../web/map/currents.ts';
import {frontsStatus, readFronts} from '../web/map/fronts.ts';

const H = 3_600_000, now = new Date('2026-12-22T15:00:00Z'), iso = h => new Date(now.getTime() + h * H).toISOString(), TZ = 'America/Los_Angeles', KT = 1.94384;
/** A 3 x 3 grid moving at `speed` knots toward `toward` degrees. */
const cells = (speed, toward = 90) => [35.36, 35.4, 35.44].flatMap(lat => [-120.98, -120.94, -120.9].map(lon => ({lat, lon,
  uMs: speed / KT * Math.sin(toward * Math.PI / 180), vMs: speed / KT * Math.cos(toward * Math.PI / 180), speedKnots: speed, towardDeg: toward})));
const field = (id, grid) => ({surfaceOnly: true, id, kind: id === 'wcofs' ? 'forecast' : 'observation', label: id, url: 'https://tidesandcurrents.noaa.gov/', fetchedAt: iso(-1), issuedAt: id === 'wcofs' ? iso(-6) : null,
  nativeResolutionKm: 4, sampleStride: 1, frames: [{validAt: iso(id === 'wcofs' ? 0 : -1), cells: grid}]});
const packet = (id, grid) => currentsStatus(id, 'ready', {currents: [field(id, grid)]}, now, now, TZ);

test('currents: a real current draws; one past the publisher\'s limit draws nothing and says so', () => {
  for (const id of ['wcofs', 'hfr-6']) {
    for (const speed of [0, 1.9, 4, 9.7]) assert.ok(packet(id, cells(speed)).drawn, `${id}, ${speed} kt`);
    assert.ok(packet(id, cells(13.7, 45)).drawn, `${id}: 5 m/s each way`);
    for (const speed of [10, 80, 640]) {
      const s = packet(id, cells(speed));
      assert.equal(s.drawn, null, `${id}, ${speed} kt`);
      assert.match(s.reason, /^Currents unavailable: no fresh /);
    }
  }
  // One bad cell is enough, whichever of its numbers is wrong; so is a bad cell in the region's own feed.
  for (const wrong of [{uMs: 41}, {vMs: -41}, {speedKnots: 80}]) {
    const grid = cells(1.9); Object.assign(grid[4], wrong);
    assert.equal(packet('wcofs', grid).drawn, null, JSON.stringify(wrong));
    assert.equal(regionalCurrentsStatus('wcofs', {state: 'ready', field: field('wcofs', grid)}, now, now, TZ).drawn, null, JSON.stringify(wrong));
  }
  assert.ok(regionalCurrentsStatus('wcofs', {state: 'ready', field: field('wcofs', cells(1.9))}, now, now, TZ).drawn);
});

test('temperature fronts: a strong front draws; an impossible one draws nothing and says so', () => {
  const show = extra => {
    const front = {id: 'f1', observed_at: iso(-6), strength_c_per_km: .2, uncertainty_c: .3, band_half_width_km: 1.5, geometry: {type: 'LineString', coordinates: [[-121, 35], [-120.9, 35.1]]}, ...extra};
    const doc = readFronts({schema_version: 1, region_id: 'morro-bay', layer_id: 'sst-fronts', product: 'NOAA Geo-Polar Blended night SST', credit: 'NOAA', max_age_hours: 48, observed_at: front.observed_at, fronts: [front]}, 'morro-bay');
    return frontsStatus(true, doc ? {state: 'ready', doc} : {state: 'error'}, now);
  };
  for (const extra of [{}, {strength_c_per_km: .02}, {strength_c_per_km: 6.5}, {uncertainty_c: 5}]) assert.ok(show(extra).drawn, JSON.stringify(extra));
  for (const extra of [{strength_c_per_km: 90}, {strength_c_per_km: 11}, {uncertainty_c: 60}]) {
    const s = show(extra);
    assert.equal(s.drawn, null, JSON.stringify(extra));
    assert.match(s.reason, /could not be read or failed its checks/);
  }
});

test('the limits are the publisher\'s own', () => {
  const python = p => readFileSync(new URL(`../src/skippercast/pipeline/${p}`, import.meta.url), 'utf8');
  assert.match(python('ocean.py'), /max\(abs\(u\),abs\(v\)\)>5/);
  assert.match(python('habitat_dynamics.py'), /abs\(u\) <= 5 /);
  assert.match(python('sst_fronts.py'), /TEMP_RANGE_C = \(-2\.0, 40\.0\)\nMAX_ERROR_C = 5\.0/);
});
