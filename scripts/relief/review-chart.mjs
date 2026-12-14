// The attended operator collects public views from installed main for a read-only reviewer.
// Fetch only public map assets. Disconnect each phone before opening Layers.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, constants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync,
  readdirSync, writeFileSync} from 'node:fs';
import {getPriority, homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from '@playwright/test';

const live = 'https://skippercast.com';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const profiles = [['first', 390, 844], ['boat', 390, 844], ['boat', 412, 915],
  ['boat', 360, 740], ['desktop', 1600, 1050]];
const readerPath = /^\/assets\/depth-contours\.[a-f0-9]{10}\.js$/;

// Public chart regression views. These include a return to the previous chart under Layers.
const regression = new Map([
  ['morro-bay', '35.61823,-121.23001,18'],
  // The earlier Layers-return view 38.78299,-123.65524,16.79 drew 0 px of metre line in every Layers band.
  // Here live 280 ft and preview 85 m lie on the same isobath in all three bands.
  ['point-arena-bodega', '38.78030,-123.64487,15'],
  ['monterey-point-sur', '36.43123,-121.91940,16.44'],
  // The default camera() view has no metre line in the phone map area for this region.
  // This view shows a line in both charts: 280 ft / 85 m.
  ['santa-monica-palos-verdes', '33.88014,-118.61823,16'],
  // With Layers raised, a 390 px phone shows only the band 298..365 px, and Chart/2D/3D covers its right part.
  // At these views both charts draw lines in the left part of that band and in the peek chart:
  // 230-280 ft / 70-85 m, 155-175 ft / 40-60 m, 140-150 ft / 40-50 m, 140-180 ft / 45-55 m,
  // 50 ft / 15 m, 280 ft / 85 m, 295 ft / 90 m, 130 ft / 40 m and 80 ft / 25 m.
  ['channel-islands-north', '34.13433,-119.34843,15'],
  ['point-reyes-pigeon', '37.81585,-122.50542,16'],
  ['crescent-city', '41.74947,-124.29348,15'],
  ['humboldt-bay-cape-mendocino', '40.17163,-124.28568,15'],
  ['trinidad-klamath', '41.01063,-124.14063,15'],
  ['san-diego', '33.00643,-117.32345,16'],
  ['santa-barbara-channel', '34.29475,-119.61937,15'],
  ['san-pedro-orange-county', '33.59219,-118.04443,15'],
  ['bodega-point-reyes', '37.99403,-122.93941,17.63'],
  // camera() 33.35141,-119.01884,16 is blank in all three Layers bands in both charts. Here both
  // 390 px bands show 280-300 ft live lines with a 290 ft label; the 412 px band is blank in both.
  ['outer-islands-borderland', '33.34961,-119.01884,16'],
  // camera() 36.89997,-122.16189,16 shows no line in Chart or in the 412 px Layers band on either side. At the head
  // of Monterey Canyon both charts draw lines in Chart and in the 390 and 412 px Layers bands: 210-230 ft / 65-70 m.
  ['santa-cruz-monterey-bay', '36.86636,-122.00068,15'],
]);

export function target([region, stage, head, pointer, view, ...extra]) {
  assert.match(region, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.match(pointer, /^[a-f0-9]{64}$/);
  const workers = region === 'morro-bay' ? ['skippercast-morro-stage'] :
    [`skippercast-central-${region}-stage`, 'skippercast-central-stage'];
  assert.ok(workers.some(w => stage === `https://${w}.g4651.workers.dev`), 'unexpected preview');
  assert.equal(extra.length, 0);
  if (view !== undefined) {
    assert.match(view, /^\d{2}(?:\.\d+)?,-\d{3}(?:\.\d+)?,1[4-8](?:\.\d+)?$/);
    const [lat, lon, zoom] = view.split(',').map(Number);
    assert.ok(lat < 85 && lon >= -180 && zoom <= 18, 'invalid chart camera');
  }
  return {region, stage, head, pointer, view: view ?? regression.get(region)};
}

// Use a real line in the prior chart when no specific regression view was supplied.
export function camera(prior, center) {
  const [lat, lon] = center;
  let best, distance = Infinity;
  for (const {properties: p, geometry: g} of prior.features) {
    if (p.kind !== 'contour' || p.minzoom > 16 || p.maxzoom != null && p.maxzoom <= 16) continue;
    for (const line of g.type === 'MultiLineString' ? g.coordinates : [g.coordinates]) {
      for (const [x, y] of line) {
        const d = (x - lon) ** 2 + (y - lat) ** 2;
        if (d < distance) { distance = d; best = `${y.toFixed(5)},${x.toFixed(5)},16`; }
      }
    }
  }
  assert.ok(best, 'choose a checked view on the prior depth chart');
  return best;
}

async function read(url) {
  const r = await fetch(url, {redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(25000)});
  assert.equal(r.status, 200);
  return Buffer.from(await r.arrayBuffer());
}

export function checkPair(region, pointer, before, after) {
  const catalog = '/catalog/relief/' + region + '.json', prefix = '/regions/' + region + '/';
  const current = JSON.parse(after.get(catalog)), prior = JSON.parse(before.get(catalog));
  const offer = JSON.parse(after.get(prefix + 'region.json')), pins = offer.contour_reference;
  assert.equal(sha(after.get(catalog)), pointer, 'preview pointer changed');
  assert.ok([offer, JSON.parse(before.get(prefix + 'region.json'))].every(doc => doc.id === region));
  assert.ok(current.region === region && prior.region === region && pins, 'expected paired region');
  assert.match(prior.generation, /^[a-f0-9]{64}$/);
  assert.match(current.generation, /^[a-f0-9]{64}$/);
  assert.notEqual(current.generation, prior.generation);
  assert.equal(pins.generation, current.generation);
  assert.equal(pins.previous_generation, prior.generation);
  assert.equal(current.previous?.generation, prior.generation);
  for (const [ext, key] of [['', ''], ['-overview', '_overview']]) {
    const primary = prefix + 'depth-contours' + ext + '.geojson';
    const previous = prefix + 'depth-reference' + ext + '.geojson';
    assert.equal(pins['metre' + key], sha(after.get(primary)));
    assert.equal(pins['feet' + key], sha(after.get(previous)));
    assert.equal(pins['feet' + key], sha(before.get(primary)), 'prior chart changed');
  }
  return offer;
}

function requiredFiles(files, desktop) {
  return [...files].filter(path => !path.endsWith('-overview.geojson') &&
    (!desktop || !path.endsWith('/depth-reference.geojson')));
}

function checkUI(ui, profile, state, region, view) {
  const desktop = profile === 'desktop';
  assert.ok(ui.visible === true && ui.online === desktop && ui.region === region, 'wrong page state');
  const position = ui.camera?.split(',').map(Number);
  assert.ok(position?.length === 3 && view.split(',').every((s, i) => Math.abs(+s - position[i]) < .00002),
    'camera moved');
  if (desktop) assert.equal(ui.dialog, false, 'dismiss the desktop introduction');
  else {
    // First has the profile picker inside its collapsed sheet. Boat has already selected a profile.
    assert.equal(ui.dialog, profile === 'first' && state !== 'layers', 'unexpected profile picker');
    assert.ok(Number.isFinite(ui.top) && Number.isFinite(ui.bottom), 'missing chart bounds');
    if (state !== 'layers') assert.ok(ui.top < ui.bottom, 'no visible chart');
    assert.equal(ui.detent, state === 'layers' ? 'half' : 'peek');
    if (state === 'layers') assert.equal(ui.depth, 'true');
  }
}

function opening(rows) {
  assert.ok(rows[1].ui.bottom < rows[0].ui.bottom && Math.abs(rows[0].ui.bottom - rows[2].ui.bottom) < 1);
  return rows[1].ui.bottom > rows[1].ui.top;
}

function checkOpenings(width, openings) {
  // The smallest supplemental phone can already be fully covered on production.
  if (width !== 360) assert.ok(openings[0], 'choose a visible control');
  assert.ok(!openings[0] || openings[1], 'Layers newly covers the entire chart');
}

async function capture(browser, folder, site, origin, files, region, view, profile, width, height) {
  const desktop = profile === 'desktop';
  const ctx = await browser.newContext({viewport: {width, height}, locale: 'en-US', isMobile: !desktop,
    hasTouch: !desktop, deviceScaleFactor: 1, serviceWorkers: 'block', permissions: []});
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000);
  const rows = [], seen = new Set(), checks = [], readers = new Set();
  let errors = 0, disconnected = false;
  try {
    page.on('pageerror', () => errors++);
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin !== origin) return;
      if (readerPath.test(url.pathname)) {
        checks.push(response.body().then(bytes => {
          if (response.status() !== 200) errors++;
          else readers.add(sha(bytes));
        }).catch(() => errors++));
        return;
      }
      if (!files.has(url.pathname)) return;
      checks.push(response.body().then(bytes => {
        if (response.status() !== 200 || sha(bytes) !== sha(files.get(url.pathname))) errors++;
        else seen.add(url.pathname);
      }).catch(() => errors++));
    });
    await ctx.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      if (disconnected || req.method() !== 'GET' || url.origin !== origin ||
          /^\/(?:api|auth|account|admin|login|oauth|export|tracks|catch|metrics|analytics|cdn-cgi)(?:\/|$)/.test(url.pathname))
        return route.abort();
      return route.continue();
    });
    const suffix = profile === 'first' ? '' : '&profile=boat';
    const response = await page.goto(`${origin}/map?region=${region}&view=${view}${suffix}`,
      {waitUntil: 'domcontentloaded', timeout: 40000});
    assert.equal(response.status(), 200);
    await page.bringToFront();
    await page.locator('.app-chart canvas.maplibregl-canvas').waitFor();
    await page.locator('[data-bottom-relief-note]').waitFor();
    if (desktop && await page.locator('[data-first-run]').isVisible())
      await page.locator('#first-run-title').press('Escape');
    await page.evaluate(() => document.fonts.ready.then(() => true));
    // watchReference preloads both forms on phones. Desktop requests the second only on a miss.
    // Check its bytes whenever it does. compare() always checks them against the public prior.
    const required = requiredFiles(files.keys(), desktop);
    for (let i = 0; i < 100 && !required.every(path => seen.has(path)); i++) await page.waitForTimeout(100);
    assert.ok(required.every(path => seen.has(path)), 'chart did not request the checked files');
    await page.waitForTimeout(1100);
    if (!desktop) {
      disconnected = true;
      await ctx.setOffline(true);
    }
    const shot = async state => {
      await page.waitForTimeout(850);
      const ui = await page.evaluate(() => ({
        visible: document.visibilityState === 'visible', online: navigator.onLine,
        region: new URL(location.href).searchParams.get('region'),
        camera: new URL(location.href).searchParams.get('view'),
        detent: document.querySelector('.app-sheet')?.dataset.detent,
        top: document.querySelector('.app-top')?.getBoundingClientRect().bottom,
        bottom: document.querySelector('.app-sheet')?.getBoundingClientRect().top,
        dialog: !!document.querySelector('[data-first-run]'),
        depth: [...document.querySelectorAll('.ui-rail-toggle')].find(el => el.textContent.includes('Depth lines'))
          ?.getAttribute('aria-pressed'),
      }));
      checkUI(ui, profile, state, region, view);
      const file = `${profile}-${width}-${state}-${site}.png`;
      const bytes = await page.screenshot({animations: 'disabled'});
      writeFileSync(join(folder, file), bytes, {flag: 'wx', mode: 0o600});
      rows.push({file, sha256: sha(bytes), ui, verified: [...seen].sort()});
    };
    await shot('chart');
    if (!desktop) {
      const layers = page.getByRole('button', {name: 'Layers', exact: true});
      await layers.click();
      await shot('layers');
      await layers.click();
      await shot('return');
    }
    await Promise.all(checks);
    assert.equal(errors, 0, 'page error or changed response');
    assert.equal(readers.size, 1, 'identify the loaded chart reader');
    return {rows, reader: [...readers][0]};
  } finally { await ctx.close(); }
}

// Only read regular, private files with names derived here, never paths from a manifest.
function privateBytes(folder, file, limit) {
  const fd = openSync(join(folder, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() &&
      !(stat.mode & 0o077) && stat.size <= limit, 'expected a private collector file');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function verifyViews(folder, expected) {
  assert.match(folder, /^\/tmp\/review-chart-[a-zA-Z0-9]{6}$/);
  const info = lstatSync(folder);
  assert.ok(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077), 'private chart directory');
  const manifest = privateBytes(folder, 'views.json', 128 * 1024);
  const {images, baseline, ...inputs} = JSON.parse(manifest);
  // Parallel releases may advance production. All chart bytes and both actual readers must still match.
  assert.match(baseline, /^[a-f0-9]{40}$/);
  assert.deepEqual(inputs, expected, 'chart inputs or reader changed');
  assert.ok(Array.isArray(images));
  const names = ['views.json'];
  for (const [profile, width, height] of profiles) {
    const desktop = profile === 'desktop', openings = [];
    for (const site of ['live', 'preview']) {
      const rows = [], paths = Object.keys(inputs[site]);
      for (const state of desktop ? ['chart'] : ['chart', 'layers', 'return']) {
        const file = `${profile}-${width}-${state}-${site}.png`;
        const row = images[names.length - 1];
        assert.equal(row?.file, file, 'missing or misplaced chart view');
        names.push(file);
        checkUI(row.ui, profile, state, inputs.region, inputs.view);
        assert.ok(Array.isArray(row.verified) && row.verified.every(path => paths.includes(path)) &&
          requiredFiles(paths, desktop).every(path => row.verified.includes(path)), 'unchecked chart response');
        const bytes = privateBytes(folder, file, 12 * 1024 * 1024);
        assert.equal(sha(bytes), row.sha256, 'screenshot changed');
        assert.equal(bytes.subarray(0, 16).toString('hex'), '89504e470d0a1a0a0000000d49484452');
        assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height]);
        rows.push(row);
      }
      if (!desktop) openings.push(opening(rows));
    }
    if (!desktop) checkOpenings(width, openings);
  }
  assert.equal(images.length, names.length - 1);
  assert.deepEqual(readdirSync(folder).sort(), names.sort());
  return sha(manifest);
}

async function reader(origin) {
  const files = JSON.parse(await read(origin + '/precache.json')).v2.assets;
  const paths = files.filter(path => typeof path === 'string' && readerPath.test(path));
  assert.equal(paths.length, 1, 'identify current chart reader');
  return sha(await read(origin + paths[0]));
}

async function compare({region, stage, head, pointer, view}, verify) {
  const commit = async origin => JSON.parse(await read(origin + '/deploy.json')).commit;
  const baseline = await commit(live);
  assert.match(baseline, /^[a-f0-9]{40}$/);
  assert.equal(await commit(stage), head, 'preview moved');
  const prefix = '/regions/' + region + '/', catalog = '/catalog/relief/' + region + '.json';
  const index = prefix + 'region.json', primary = prefix + 'depth-contours.geojson';
  const reference = prefix + 'depth-reference.geojson';
  const get = (origin, paths) => Promise.all(paths.map(async path => [path, await read(origin + path)])).then(p => new Map(p));
  const common = [catalog, index, primary, prefix + 'depth-contours-overview.geojson'];
  const before = await get(live, common);
  const after = await get(stage, [...common, reference, prefix + 'depth-reference-overview.geojson']);
  const offer = checkPair(region, pointer, before, after);
  const pins = offer.contour_reference;
  view ??= camera(JSON.parse(before.get(primary)), offer.map.center);
  const hashes = files => Object.fromEntries([...files].map(([path, raw]) => [path, sha(raw)]));
  const inputs = {region, stage, head, pointer, pins, view, live: hashes(before), preview: hashes(after)};
  const stable = async () => {
    assert.equal(await commit(stage), head, 'preview moved');
    assert.equal(await commit(live), baseline, 'production moved');
  };
  if (verify !== undefined) {
    const readers = {live: await reader(live), preview: await reader(stage)};
    const digest = verifyViews(verify, {...inputs, readers});
    await stable();
    console.log(digest);
    return;
  }
  const folder = mkdtempSync('/tmp/review-chart-');
  const browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--disable-background-networking']});
  const evidence = {...inputs, baseline, readers: {}, images: []};
  try {
    for (const [profile, width, height] of profiles) {
      const openings = [];
      for (const [site, origin, files] of [['live', live, before], ['preview', stage, after]]) {
        const {rows, reader} = await capture(browser, folder, site, origin, files, region, view, profile, width, height);
        evidence.readers[site] ??= reader;
        assert.equal(reader, evidence.readers[site], 'reader changed between devices');
        if (rows.length === 3) openings.push(opening(rows));
        evidence.images.push(...rows);
      }
      if (openings.length) checkOpenings(width, openings);
      console.log(profile, width, height, view, openings[0] === false ? 'control covered, no line evidence' : '');
    }
  } finally { await browser.close(); }
  await stable();
  if (evidence.readers.live !== evidence.readers.preview) {
    console.log('The two sites use different depth readers. Record both hashes. These views do not test the same code.');
  }
  writeFileSync(join(folder, 'views.json'), JSON.stringify(evidence, null, 2), {flag: 'wx', mode: 0o600});
  console.log('Inspect the live and preview screenshots in', folder);
}

// Release capture waits on the region's own mapgate admission, so a releasable region does not
// queue behind another region's waiter (plain --peek WAITs for any releasable waiter).
export function gateArgs(work, region) {
  assert.match(region, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  return ['-B', join(work, 'scratch/sc-map-goal/mapgate.py'), '--peek', '--region', region];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const verify = process.argv[2] === '--verify';
  const args = target(process.argv.slice(verify ? 4 : 2));
  if (verify) {
    // Read-only verification never launches a browser or creates files.
    assert.equal(process.argv.length, 8);
    await compare(args, process.argv[3]);
  } else if (process.env.MAPRUN !== '1') {
    const work = join(homedir(), 'agent-work');
    assert.ok(!existsSync(join(work, 'modes/LOCAL-QUEUE-STOP')), 'local queue stopped');
    const gate = spawnSync('python3', gateArgs(work, args.region),
      {encoding: 'utf8', timeout: 15000});
    if (gate.status !== 0 || !gate.stdout.startsWith('START ')) {
      console.error('Wait for mapgate START. No screenshots taken.');
      process.exit(1);
    }
    console.log(gate.stdout.trim());
    const child = spawnSync('nice', ['-n', '19', 'ionice', '-c3', process.execPath, ...process.argv.slice(1)],
      {env: {...process.env, MAPRUN: '1'}, stdio: 'inherit'});
    process.exitCode = child.status ?? 1;
  } else {
    assert.equal(getPriority(), 19, 'use the normal private trial priority');
    await compare(args);
  }
}
