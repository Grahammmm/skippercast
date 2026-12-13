import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {camera, checkPair, target} from '../scripts/relief/review-chart.mjs';

const region = 'morro-bay', head = 'a'.repeat(40), pointer = 'b'.repeat(64);
const origin = 'https://skippercast-morro-stage.g4651.workers.dev';

test('review uses the exact public stage, pinned candidate and incident camera', () => {
  const args = [region, origin, head, pointer];
  assert.equal(target(args).view, '35.61823,-121.23001,18');
  const other = 'https://skippercast-central-bodega-point-reyes-stage.g4651.workers.dev';
  for (const invalid of [other, origin + '/', origin + '.example.com', 'https://skippercast.com'])
    assert.throws(() => target([region, invalid, head, pointer]));
  assert.throws(() => target(['bodega-point-reyes', origin, head, pointer]));
  assert.throws(() => target([region, origin, head.slice(0, 12), pointer]));
  assert.throws(() => target([region, origin, head, '']));
  for (const view of ['35,-121,99', '35,-121,16&layers=none', '90,-121,17', '35,-999,15'])
    assert.throws(() => target([...args, view]));
  assert.equal(target(['bodega-point-reyes', other, head, pointer, '38,-123,17']).view, '38,-123,17');
  assert.equal(target(args).stage, origin);
});

test('a default comparison starts at a real depth line eligible for the requested zoom', () => {
  const features = [{properties: {kind: 'contour', minzoom: 8, maxzoom: 11},
    geometry: {type: 'LineString', coordinates: [[-121, 35], [-121.1, 35.2]]}}];
  assert.throws(() => camera({features}, [35, -121]), /choose a checked view/);
  features.push({properties: {kind: 'contour', minzoom: 13, maxzoom: null},
    geometry: {type: 'MultiLineString', coordinates: [[[-121.5, 35.6], [-121.4, 35.5]]]}});
  assert.equal(camera({features}, [35, -121]), '35.50000,-121.40000,16');
});

test('the preview and live maps must share both prior charts, generation and region', () => {
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const catalog = '/catalog/relief/' + region + '.json', root = '/regions/' + region + '/';
  const generation = 'c'.repeat(64), previous_generation = 'd'.repeat(64);
  const pins = {generation, previous_generation};
  const bytes = JSON.stringify({region, generation, previous: {generation: previous_generation}});
  const before = new Map([[catalog, JSON.stringify({region, generation: previous_generation})],
    [root + 'region.json', JSON.stringify({id: region})]]);
  const after = new Map([[catalog, bytes]]);
  for (const [ext, key] of [['', ''], ['-overview', '_overview']]) {
    const primary = root + 'depth-contours' + ext + '.geojson';
    before.set(primary, 'feet' + ext);
    after.set(root + 'depth-reference' + ext + '.geojson', before.get(primary));
    after.set(primary, 'metres' + ext);
    pins['feet' + key] = hash(before.get(primary));
    pins['metre' + key] = hash(after.get(primary));
  }
  after.set(root + 'region.json', JSON.stringify({id: region, contour_reference: pins}));
  const check = () => checkPair(region, hash(bytes), before, after);
  assert.deepEqual(check().contour_reference, pins);
  for (const files of [before, after]) for (const [key, value] of files) {
    files.set(key, JSON.stringify({id: 'other', region: 'other', generation}));
    assert.throws(check);
    files.set(key, value);
  }
  assert.deepEqual(check().contour_reference, pins);
});
