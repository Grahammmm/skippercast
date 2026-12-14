import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {camera, chartLines, checkPair, coverFile, coverMask, coverShare, depthPairs, depthSize, gateArgs, lineHits,
  OFF_STATES, offFile, projector, sheetBox, sheetSegments, sheetSize, target, verifyViews} from '../scripts/relief/review-chart.mjs';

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
    ['santa-cruz-monterey-bay', '36.86636,-122.00068,15'], ['point-arguello-conception', '34.62079,-120.66261,16'],
    ['shelter-cove-north-mendocino', '39.97081,-124.06242,16']]) {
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

// R8 t_082d4067 (Outer Islands) and t_b9735861 (San Diego) asked for line-to-geometry evidence (AGE-3463 3c222859).
test('views with line-to-geometry sheets bind one sheet per visible opening', t => {
  const folder = mkdtempSync('/tmp/review-chart-');
  t.after(() => rmSync(folder, {recursive: true}));
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const input = target([region, origin, head, pointer]);
  const full = '/regions/morro-bay/depth-contours.geojson';
  const ref = '/regions/morro-bay/depth-reference.geojson';
  const expected = {...input, pins: {generation: pointer}, readers: {live: hash('prior'), preview: hash('new')},
    live: {[full]: hash('feet')}, preview: {[full]: hash('metre'), [ref]: hash('feet')}};
  const png = (width, height, tag) => {
    const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex'),
      Buffer.from(tag)]);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  };
  const images = [], sheets = [];
  for (const [profile, width, height] of [['first', 390, 844], ['boat', 390, 844], ['boat', 412, 915],
    ['boat', 360, 740], ['desktop', 1600, 1050]]) {
    const desktop = profile === 'desktop';
    for (const site of ['live', 'preview']) for (const state of desktop ? ['chart'] : ['chart', 'layers', 'return']) {
      const file = `${profile}-${width}-${state}-${site}.png`, raised = state === 'layers';
      const bytes = png(width, height, file);
      writeFileSync(join(folder, file), bytes, {mode: 0o600});
      const ui = {region, camera: input.view, visible: true, online: desktop, dialog: profile === 'first' && !raised,
        top: 150, bottom: raised ? (width === 360 ? 150 : 300) : 610, detent: raised ? 'half' : 'peek', depth: 'true',
        host: [0, 0, width, height], pad: desktop ? '0,0' : '150,234'};
      images.push({file, sha256: hash(bytes), ui, verified: site === 'preview' && !desktop ? [full, ref] : [full]});
      const box = sheetBox(ui, width, height, desktop);
      if (!box) continue;
      const [w, h] = sheetSize(box, desktop), sheet = png(w, h, 'sheet ' + file);
      const name = file.replace('.png', '-geo.png');
      writeFileSync(join(folder, name), sheet, {mode: 0o600});
      sheets.push({file: name, of: file, sha256: hash(sheet), box, px: {}});
    }
  }
  // The 360 px Layers band is fully covered on both sides, so it has no sheet.
  assert.equal(sheets.length, 24);
  assert.ok(!sheets.some(row => row.of.startsWith('boat-360-layers-')));
  assert.deepEqual(sheets.find(row => row.of === 'boat-390-layers-preview.png').box, [0, 150, 390, 300]);
  const save = doc => {
    const raw = JSON.stringify(doc);
    writeFileSync(join(folder, 'views.json'), raw, {mode: 0o600});
    return hash(raw);
  };
  const good = {...expected, baseline: 'c'.repeat(40), images, sheets};
  const verify = () => verifyViews(folder, expected);
  const digest = save(good);
  assert.equal(verify(), digest);
  for (const change of [
    d => { d.sheets.pop(); }, d => { d.sheets.push(d.sheets[0]); }, d => { d.sheets[0].sha256 = hash('other'); },
    d => { d.sheets[1].box = [0, 151, 390, 610]; }, d => { d.sheets[2].of = d.sheets[3].of; },
    d => { d.sheets[4].file = '../x-geo.png'; }, d => { d.sheets = {}; }, d => { delete d.sheets; },
    d => { d.sheets.splice(1, 1); },
  ]) {
    const changed = structuredClone(good);
    change(changed);
    save(changed);
    assert.throws(verify, String(change));
  }
  save(good);
  assert.equal(verify(), digest);
  writeFileSync(join(folder, sheets[5].file), 'changed');
  assert.throws(verify, /sheet changed/);
});

test('sheets project shipped lines at the page camera and keep only lines in their zoom range', () => {
  // Phone: 390 x 844 host, open band padding 120 top / 300 bottom, so the camera centre draws at (195, 332).
  const ui = {host: [0, 0, 390, 844], pad: '120,300'};
  const project = projector('35,-121,16', ui);
  const [x, y] = project(-121, 35);
  assert.ok(Math.abs(x - 195) < 1e-6 && Math.abs(y - 332) < 1e-6);
  // App zoom 16 is MapLibre zoom 15 with 512 px tiles: one world is 512 * 2^15 px wide.
  const east = project(-121 + 360 / (512 * 2 ** 15) * 10, 35);
  assert.ok(Math.abs(east[0] - 205) < 1e-6 && Math.abs(east[1] - 332) < 1e-6);
  const north = project(-121, 35.001);
  assert.ok(north[1] < 332 && Math.abs(north[0] - 195) < 1e-6);
  // Desktop and an unpadded host centre in the host.
  assert.deepEqual(projector('35,-121,16', {host: [0, 0, 1600, 1050], pad: '0,0'})(-121, 35), [800, 525]);
  assert.throws(() => projector('35,-121,16', {host: undefined, pad: '0,0'}));

  const line = (props, coordinates) => ({type: 'Feature', properties: {kind: 'contour', ...props},
    geometry: {type: 'LineString', coordinates}});
  const features = [line({depth_m: 85, minzoom: 16}, [[0, 0], [1, 1]]), line({depth_m: 90, minzoom: 17}, [[0, 0], [1, 2]]),
    line({depth_ft: 280, minzoom: 12, maxzoom: 16}, [[0, 0], [2, 2]]),
    {type: 'Feature', properties: {kind: 'survey-edge', minzoom: 8}, geometry: {type: 'LineString', coordinates: [[0, 0], [3, 3]]}},
    {type: 'Feature', properties: {kind: 'contour', depth_m: 5, minzoom: 8},
      geometry: {type: 'MultiLineString', coordinates: [[[0, 0], [4, 4]], [[5, 5], [6, 6]]]}}];
  const set = raw => JSON.stringify({type: 'FeatureCollection', provenance: {set: 'm-v1'}, features: raw});
  // floor(16.44) = 16: 85 m (minzoom 16) and 5 m draw; 90 m (minzoom 17) and 280 ft (maxzoom 16) do not.
  assert.deepEqual(chartLines(set(features), 16.44).map(row => row.label), ['85 m', '5 m', '5 m']);
  assert.deepEqual(chartLines(set(features), 17).map(row => row.label), ['85 m', '90 m', '5 m', '5 m']);
  // A file without a v2 set draws every contour line.
  assert.deepEqual(chartLines(JSON.stringify({features}), 16).map(row => row.label),
    ['85 m', '90 m', '280 ft', '5 m', '5 m']);

  // Clip to the opening box and count px per level.
  const identity = (px, py) => [px, py];
  const {segments, px} = sheetSegments([{label: '85 m', line: [[-10, 50], [110, 50]]},
    {label: '90 m', line: [[50, -10], [50, 5]]}, {label: '1 m', line: [[200, 200], [300, 300]]}], identity, [0, 10, 100, 90]);
  assert.deepEqual(segments, [[0, 50, 100, 50]]);
  assert.deepEqual(px, {'85 m': 100});
});

// R8 t_e6ec83f1 (Santa Cruz), t_8d608cb7 (Outer Islands) and t_076caf00 (Channel Islands North) could not tell faint
// preview strokes from the relief shading (AGE-3460 80a713cf): Depth on-minus-off sheets isolate the line ink.
test('views with Depth off images bind each off image and one Depth sheet per shared opening', t => {
  const folder = mkdtempSync('/tmp/review-chart-');
  t.after(() => rmSync(folder, {recursive: true}));
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const input = target([region, origin, head, pointer]);
  const full = '/regions/morro-bay/depth-contours.geojson';
  const ref = '/regions/morro-bay/depth-reference.geojson';
  const expected = {...input, pins: {generation: pointer}, readers: {live: hash('prior'), preview: hash('new')},
    live: {[full]: hash('feet')}, preview: {[full]: hash('metre'), [ref]: hash('feet')}};
  const png = (width, height, tag) => {
    const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex'),
      Buffer.from(tag)]);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  };
  const images = [], off = [];
  const row = (file, width, height, ui, site, desktop, withCover = false) => {
    const bytes = png(width, height, file), item = {file, sha256: hash(bytes), ui,
      verified: site === 'preview' && !desktop ? [full, ref] : [full]};
    writeFileSync(join(folder, file), bytes, {mode: 0o600});
    if (withCover) {
      const cover = png(width, height, 'cover ' + file);
      writeFileSync(join(folder, coverFile(file)), cover, {mode: 0o600});
      item.cover = hash(cover);
    }
    return item;
  };
  for (const [profile, width, height] of [['first', 390, 844], ['boat', 390, 844], ['boat', 412, 915],
    ['boat', 360, 740], ['desktop', 1600, 1050]]) {
    const desktop = profile === 'desktop';
    for (const site of ['live', 'preview']) {
      const ui = (raised, depth) => ({region, camera: input.view, visible: true, online: desktop,
        dialog: profile === 'first' && !raised, top: 150, bottom: raised ? (width === 360 ? 150 : 300) : 610,
        detent: raised ? 'half' : 'peek', depth, host: [0, 0, width, height], pad: desktop ? '0,0' : '150,234'});
      for (const state of desktop ? ['chart'] : ['chart', 'layers', 'return'])
        images.push(row(`${profile}-${width}-${state}-${site}.png`, width, height, ui(state === 'layers', 'true'), site,
          desktop, true));
      for (const state of OFF_STATES[desktop ? 'desktop' : 'phone'])
        off.push(row(offFile(profile, width, state, site), width, height,
          ui(state === 'layers', desktop || state === 'layers' ? 'false' : undefined), site, desktop));
    }
  }
  const pairs = depthPairs(images, off);
  // Phones pair chart with return-off and Layers with Layers-off; the covered 360 px Layers band has no pair.
  assert.equal(pairs.length, 16);
  assert.deepEqual(pairs.filter(p => p.file.startsWith('boat-390-')).map(p => [p.on, p.off]), [
    ['boat-390-chart-live.png', 'boat-390-return-off-live.png'], ['boat-390-layers-live.png', 'boat-390-layers-off-live.png'],
    ['boat-390-chart-preview.png', 'boat-390-return-off-preview.png'],
    ['boat-390-layers-preview.png', 'boat-390-layers-off-preview.png']]);
  assert.ok(!pairs.some(p => p.on.startsWith('boat-360-layers-')));
  const depth = pairs.map(({file, on, off: without, box, desktop}) => {
    const [w, h] = depthSize(box, desktop), sheet = png(w, h, 'depth ' + file);
    writeFileSync(join(folder, file), sheet, {mode: 0o600});
    return {file, on, off: without, sha256: hash(sheet), box, ink: 3, px: {}, hits: {}};
  });
  const save = doc => {
    const raw = JSON.stringify(doc);
    writeFileSync(join(folder, 'views.json'), raw, {mode: 0o600});
    return hash(raw);
  };
  const good = {...expected, baseline: 'c'.repeat(40), images, off, depth};
  const verify = () => verifyViews(folder, expected);
  const digest = save(good);
  assert.equal(verify(), digest);
  for (const change of [
    d => { d.off.pop(); }, d => { d.off.push(d.off[0]); }, d => { d.off[0].sha256 = hash('other'); },
    d => { d.off[0].ui.depth = 'true'; }, d => { d.off[16].ui.depth = 'true'; }, d => { d.off[1].ui.camera = '35,-121,18'; },
    d => { [d.off[0], d.off[1]] = [d.off[1], d.off[0]]; }, d => { d.off[3].verified = []; },
    d => { delete d.depth; }, d => { delete d.off; }, d => { d.depth.pop(); }, d => { d.depth.push(d.depth[0]); },
    d => { d.depth[0].sha256 = hash('other'); }, d => { d.depth[1].box = [0, 151, 390, 300]; },
    d => { d.depth[2].off = d.depth[3].off; }, d => { d.depth[4].ink = -1; },
    // A different opening in the off image means the pixels do not line up: that pair has no sheet.
    d => { d.off[1].ui.pad = '150,233'; },
    // Every view has its cover photograph, bound by hash; Depth sheets need them.
    d => { d.images[3].cover = hash('other'); }, d => { delete d.images[3].cover; },
    d => { for (const item of d.images) delete item.cover; },
  ]) {
    const changed = structuredClone(good);
    change(changed);
    save(changed);
    assert.throws(verify, String(change));
  }
  save(good);
  assert.equal(verify(), digest);
  writeFileSync(join(folder, depth[5].file), 'changed');
  assert.throws(verify, /Depth sheet changed/);
  writeFileSync(join(folder, depth[5].file), png(...depthSize(depth[5].box, false).slice(0, 2), 'depth ' + depth[5].file));
  assert.equal(verify(), digest);
  writeFileSync(join(folder, off[2].file), 'changed');
  assert.throws(verify, /Depth off view changed/);
  writeFileSync(join(folder, off[2].file), png(390, 844, off[2].file));
  assert.equal(verify(), digest);
  writeFileSync(join(folder, coverFile(images[4].file)), 'changed');
  assert.throws(verify, /cover photograph changed/);
});

// R8 RETURNed sheets whose lines ran over panels with no ink under them (AGE-3460 fe97ad57: 84% of the Santa Cruz
// desktop metre line lay on the banner, sidebar, legend and Layers panel). A pixel still magenta in the cover photograph
// shows the chart; any other is covered. Brightness cannot decide it: deep contour ink is near white.
test('the cover photograph marks covered pixels, and hit shares count uncovered chart pixels only', () => {
  const rgba = Uint8Array.from([255, 0, 255, 255, 252, 3, 251, 255, 230, 239, 244, 255, 255, 0, 200, 255]);
  assert.deepEqual([...coverMask(rgba)], [0, 0, 1, 1]);
  // A 20 x 10 box at (100, 50); one changed column at box x = 5; a panel covers box x >= 10.
  const box = [100, 50, 120, 60], mask = new Uint8Array(200), cover = new Uint8Array(200);
  for (let y = 0; y < 10; y++) {
    mask[y * 20 + 5] = 1;
    for (let x = 10; x < 20; x++) cover[y * 20 + x] = 1;
  }
  // Across the box: x 0..9 are chart (hits at x 3..7), x 10..19 under the panel.
  assert.equal(lineHits(mask, box, [[100, 55, 120, 55]], box, 2, cover), 0.5);
  assert.equal(coverShare(cover, box, [[100, 55, 120, 55]]), 0.5);
  // A line wholly under the panel is not checkable: no hit share, all of it covered.
  assert.equal(lineHits(mask, box, [[115.5, 50, 115.5, 59]], box, 2, cover), null);
  assert.equal(coverShare(cover, box, [[115.5, 50, 115.5, 59]]), 1);
  // Missing ink on uncovered chart pixels still counts as a miss.
  assert.equal(lineHits(mask, box, [[109.5, 50, 109.5, 59]], box, 2, cover), 0);
  assert.equal(coverShare(cover, box, [[109.5, 50, 109.5, 59]]), 0);
  assert.equal(coverShare(cover, box, [[109.5, 50, 109.5, 59]], [0, 0, 100, 50]), null);
});

// R8 RETURN at 25fd73c8: the Layers Depth toggle itself changes between the on and off photographs, so a covered
// changed pixel next to an undrawn uncovered line must not score that line as drawn.
test('a covered changed pixel does not count as a hit for an uncovered line next to it', () => {
  // A 20 x 10 box at (100, 50); a panel covers box x >= 5 and the only changed pixels are its column x = 5.
  const box = [100, 50, 120, 60], mask = new Uint8Array(200), cover = new Uint8Array(200);
  for (let y = 0; y < 10; y++) {
    mask[y * 20 + 5] = 1;
    for (let x = 5; x < 20; x++) cover[y * 20 + x] = 1;
  }
  // The undrawn line at x = 4 is on uncovered chart pixels 1 px from the covered change: a miss, not a hit.
  assert.equal(lineHits(mask, box, [[104.5, 50, 104.5, 59]], box, 2, cover), 0);
  // The same change, uncovered, still counts.
  assert.equal(lineHits(mask, box, [[104.5, 50, 104.5, 59]], box, 2, new Uint8Array(200)), 1);
});

test('Depth sheet hit shares count line px with a changed pixel within 2 px, inside the chart host only', () => {
  // A 20 x 10 box at (100, 50); one changed column at box x = 5.
  const box = [100, 50, 120, 60], mask = new Uint8Array(200);
  for (let y = 0; y < 10; y++) mask[y * 20 + 5] = 1;
  // A vertical line 1 px from the ink hits everywhere; one 4 px away nowhere.
  assert.equal(lineHits(mask, box, [[106.5, 50, 106.5, 59]]), 1);
  assert.equal(lineHits(mask, box, [[109.5, 50, 109.5, 59]]), 0);
  // A horizontal line across the box hits only near the ink: x 3..7 of 0..19 (x = 120 is outside: 20 samples, 5 hits).
  assert.equal(lineHits(mask, box, [[100, 55, 120, 55]]), 0.25);
  // Only the part inside the chart host counts; none inside gives null.
  assert.equal(lineHits(mask, box, [[100, 55, 120, 55]], [100, 50, 108, 60]), Math.round(5 / 8 * 100) / 100);
  assert.equal(lineHits(mask, box, [[109.5, 50, 109.5, 59]], [0, 0, 100, 50]), null);
});
