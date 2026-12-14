import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {camera, checkPair, gateArgs, target, verifyViews} from '../scripts/relief/review-chart.mjs';

const region = 'morro-bay', head = 'a'.repeat(40), pointer = 'b'.repeat(64);
const origin = 'https://skippercast-morro-stage.g4651.workers.dev';

test('read-only R8 binds each phone opening, its chart responses and the exact 26 image files', t => {
  const folder = mkdtempSync('/tmp/review-chart-');
  t.after(() => rmSync(folder, {recursive: true}));
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const input = target([region, origin, head, pointer]);
  const full = '/regions/morro-bay/depth-contours.geojson';
  const ref = '/regions/morro-bay/depth-reference.geojson';
  const expected = {...input, pins: {generation: pointer}, readers: {live: hash('prior'), preview: hash('new')},
    live: {[full]: hash('feet')}, preview: {[full]: hash('metre'), [ref]: hash('feet')}};
  const images = [];
  for (const [profile, width, height] of [['first', 390, 844], ['boat', 390, 844], ['boat', 412, 915],
    ['boat', 360, 740], ['desktop', 1600, 1050]]) {
    const desktop = profile === 'desktop';
    for (const site of ['live', 'preview']) for (const state of desktop ? ['chart'] : ['chart', 'layers', 'return']) {
      const file = `${profile}-${width}-${state}-${site}.png`, raised = state === 'layers';
      // Only the header and byte digest are mechanical checks. Actual pixels require independent inspection.
      const bytes = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex');
      bytes.writeUInt32BE(width, 16);
      bytes.writeUInt32BE(height, 20);
      writeFileSync(join(folder, file), bytes, {mode: 0o600});
      const ui = {region, camera: input.view, visible: true, online: desktop, dialog: profile === 'first' && !raised,
        top: 150, bottom: raised ? (width === 360 ? 150 : 300) : 610, detent: raised ? 'half' : 'peek', depth: 'true'};
      const verified = site === 'preview' && !desktop ? [full, ref] : [full];
      images.push({file, sha256: hash(bytes), ui, verified});
    }
  }
  const save = doc => {
    const raw = JSON.stringify(doc);
    writeFileSync(join(folder, 'views.json'), raw, {mode: 0o600});
    return hash(raw);
  };
  const good = {...expected, baseline: 'c'.repeat(40), images};
  const verify = () => verifyViews(folder, expected);
  const digest = save(good);
  assert.equal(verify(), digest);
  for (const change of [
    d => { d.head = 'd'.repeat(40); }, d => { d.stage = 'other'; }, d => { d.pointer = hash('other'); },
    d => { d.pins.generation = hash('other'); }, d => { d.live[full] = hash('other'); },
    d => { d.preview[ref] = hash('other'); }, d => { d.readers.live = expected.readers.preview; },
    d => { d.images.pop(); }, d => { d.images.push(images[0]); }, d => { d.images[0].file = '../other.png'; },
    d => { d.images[0].ui.online = true; }, d => { d.images[1].ui.visible = false; },
    d => { d.images[4].ui.bottom = 150; }, d => { d.images[4].verified = [full]; },
    d => { d.images[5].ui.camera = '35,-121,18'; }, d => { d.images[6].ui.dialog = true; },
    d => { d.images[10].ui.depth = 'false'; }, d => { d.images[11].ui.bottom = 609; },
    d => { d.images[19].ui.bottom = 151; }, d => { d.images[25].ui.dialog = true; },
    d => { d.images[24].sha256 = hash('changed'); },
  ]) {
    const changed = structuredClone(good);
    change(changed);
    save(changed);
    assert.throws(verify, String(change));
  }
  save(good);
  assert.equal(verify(), digest);
  const path = join(folder, images[0].file);
  writeFileSync(path, 'changed');
  assert.throws(verify, /screenshot changed/);
  renameSync(path, join(folder, 'old'));
  symlinkSync(images[1].file, path);
  assert.throws(verify, {code: 'ELOOP'});
});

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

test('regions whose default camera shows no metre line get a fixed view with a line in both charts', () => {
  for (const [name, view] of [['santa-monica-palos-verdes', '33.88014,-118.61823,16']]) {
    const stage = `https://skippercast-central-${name}-stage.g4651.workers.dev`;
    assert.equal(target([name, stage, head, pointer]).view, view);
    assert.equal(target([name, stage, head, pointer, '35,-121,17']).view, '35,-121,17');
  }
  // Regions without an entry still fall back to camera() on the prior chart.
  const bigSur = 'https://skippercast-central-big-sur-coast-stage.g4651.workers.dev';
  assert.equal(target(['big-sur-coast', bigSur, head, pointer]).view, undefined);
});

test('regions whose default Layers band draws no live line get a view with a line in that band', () => {
  for (const [name, view] of [['channel-islands-north', '34.13433,-119.34843,15'],
    ['point-reyes-pigeon', '37.81585,-122.50542,16'], ['crescent-city', '41.74947,-124.29348,15'],
    ['humboldt-bay-cape-mendocino', '40.17163,-124.28568,15'], ['trinidad-klamath', '41.01063,-124.14063,15'],
    ['san-diego', '33.00643,-117.32345,16'], ['santa-barbara-channel', '34.29475,-119.61937,15'],
    ['san-pedro-orange-county', '33.59219,-118.04443,15'], ['bodega-point-reyes', '37.99403,-122.93941,17.63'],
    ['outer-islands-borderland', '33.34961,-119.01884,16'], ['point-arena-bodega', '38.78030,-123.64487,15'],
    ['santa-cruz-monterey-bay', '36.86636,-122.00068,15']]) {
    const stage = `https://skippercast-central-${name}-stage.g4651.workers.dev`;
    assert.equal(target([name, stage, head, pointer]).view, view);
    assert.equal(target([name, stage, head, pointer, '35,-121,17']).view, '35,-121,17');
  }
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

test('the capture gate asks mapgate about the target region only', () => {
  const work = '/work';
  assert.deepEqual(gateArgs(work, region),
    ['-B', work + '/scratch/sc-map-goal/mapgate.py', '--peek', '--region', 'morro-bay']);
  const pigeon = 'https://skippercast-central-point-reyes-pigeon-stage.g4651.workers.dev';
  assert.deepEqual(gateArgs(work, target(['point-reyes-pigeon', pigeon, head, pointer, '37.5,-122.5,16']).region)
    .slice(-2), ['--region', 'point-reyes-pigeon']);
  for (const bad of ['', 'Morro', '--background', 'morro-bay --hostcap', '../x']) assert.throws(() => gateArgs(work, bad));
});
