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
  // camera() 34.64999,-120.65442,16 is blank in all three Layers bands in both charts. Here every Layers band
  // draws 100 ft live and 30/35 m preview lines on uncovered chart.
  ['point-arguello-conception', '34.62079,-120.66261,16'],
  // camera() 39.88989,-124.05385,16 has no metre line in the phone or desktop viewport. Here every Layers band
  // draws 90 ft live and 25/30 m preview lines on uncovered chart.
  ['shelter-cove-north-mendocino', '39.97081,-124.06242,16'],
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

function checkUI(ui, profile, state, region, view, off = false) {
  const desktop = profile === 'desktop';
  assert.ok(ui.visible === true && ui.online === desktop && ui.region === region, 'wrong page state');
  const position = ui.camera?.split(',').map(Number);
  assert.ok(position?.length === 3 && view.split(',').every((s, i) => Math.abs(+s - position[i]) < .00002),
    'camera moved');
  if (desktop) {
    assert.equal(ui.dialog, false, 'dismiss the desktop introduction');
    if (off) assert.equal(ui.depth, 'false', 'Depth lines still on');
  } else {
    // First has the profile picker inside its collapsed sheet. Boat has already selected a profile.
    assert.equal(ui.dialog, profile === 'first' && state !== 'layers', 'unexpected profile picker');
    assert.ok(Number.isFinite(ui.top) && Number.isFinite(ui.bottom), 'missing chart bounds');
    if (state !== 'layers') assert.ok(ui.top < ui.bottom, 'no visible chart');
    assert.equal(ui.detent, state === 'layers' ? 'half' : 'peek');
    if (state === 'layers') assert.equal(ui.depth, off ? 'false' : 'true');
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

// Line-to-geometry sheets (R8 t_082d4067 Outer Islands, t_b9735861 San Diego: "provide inspectable line-to-geometry
// evidence"). Each sheet shows the chart opening of one screenshot twice: as captured, and with the shipped lines the
// reader draws at that zoom projected onto it. Metre lines are faint and unlabelled by design (#4238), so this lets a
// reviewer see where each shipped line runs and whether ink lies under it.
export const SHEET_COLORS = {metre: '#ff00ff', feet: '#00e5ff', live: '#ffd400'};
const SHEET_GAP = 6;

// What covers the chart (R8 t_e6ec83f1 / t_8d608cb7 / t_076caf00 sheets drew most lines over panels; AGE-3460 fe97ad57,
// AGE-3462 a546a8b7). After each screenshot the collector stacks a magenta layer right above the map canvas and takes
// a cover photograph: a pixel still magenta there shows the chart in the screenshot; any other pixel is covered by a
// control, notice, card, marker or panel (opaque or translucent), where a depth line cannot be checked. A pixel's
// brightness cannot tell this apart: deep contour ink is near white (--map-contour-deep) and shallow water is pale.
export const COVER_COLOR = '#ff00ff';
export const coverFile = file => file.replace(/\.png$/, '-cover.png');

// 1 = covered, from the cover photograph's RGBA pixels (a few levels of tolerance for colour conversion).
export function coverMask(rgba) {
  const cover = new Uint8Array(rgba.length / 4);
  for (let i = 0; i < cover.length; i++)
    cover[i] = rgba[4 * i] >= 250 && rgba[4 * i + 1] <= 5 && rgba[4 * i + 2] >= 250 ? 0 : 1;
  return cover;
}

// The opening the sheet shows, in screenshot px: phones between the top bar and the sheet, desktop the whole page.
export function sheetBox(ui, width, height, desktop) {
  if (desktop) return [0, 0, width, height];
  const top = Math.max(0, Math.ceil(ui.top)), bottom = Math.min(height, Math.floor(ui.bottom));
  return bottom - top >= 1 ? [0, top, width, bottom] : null;
}

export function sheetSize(box, desktop) {
  const scale = desktop ? 1 : 2;
  return [(box[2] - box[0]) * scale * 3 + SHEET_GAP * 2, (box[3] - box[1]) * scale, scale];
}

// Web Mercator at the page's camera: 512 px tiles at the MapLibre zoom (app zoom - ZOOM_OFFSET 1, web/map/engine.ts),
// centred in the chart host below its open-band padding (`data-pad` top,bottom; web/map/chart.ts).
export function projector(view, ui) {
  const [lat, lon, zoom] = view.split(',').map(Number);
  const [left, top, width, height] = ui.host;
  const [padTop, padBottom] = (ui.pad ?? '0,0').split(',').map(Number);
  assert.ok([left, top, width, height, padTop, padBottom].every(Number.isFinite), 'chart host unknown');
  const world = 512 * 2 ** (zoom - 1);
  const mercator = (x, y) => [(x + 180) / 360 * world,
    (1 - Math.log(Math.tan(Math.PI / 4 + y * Math.PI / 360)) / Math.PI) / 2 * world];
  const [cx, cy] = mercator(lon, lat);
  const ox = left + width / 2, oy = top + padTop + (height - padTop - padBottom) / 2;
  return (x, y) => { const [px, py] = mercator(x, y); return [ox + px - cx, oy + py - cy]; };
}

// The contour lines the reader keeps at this zoom: a v2 set (provenance.set) applies visibleAt at floor(zoom)
// (web/map/depth-contours.ts contoursAt); survey edges and unresolved areas are not depth lines.
export function chartLines(raw, zoom) {
  const doc = JSON.parse(raw), tier = Math.floor(zoom), lines = [];
  for (const {properties: p, geometry: g} of doc.features) {
    if (p?.kind !== 'contour' || !g) continue;
    if (doc.provenance?.set && !(tier >= p.minzoom && (p.maxzoom == null || tier < p.maxzoom))) continue;
    const label = p.depth_m !== undefined ? `${p.depth_m} m` : `${p.depth_ft} ft`;
    for (const line of g.type === 'MultiLineString' ? g.coordinates : [g.coordinates]) lines.push({label, line});
  }
  return lines;
}

// Clip each projected segment to the box (Liang-Barsky); return the segments and px of line per level.
export function sheetSegments(lines, project, box) {
  const [x0, y0, x1, y1] = box, segments = [], px = {};
  for (const {label, line} of lines) {
    for (let i = 1; i < line.length; i++) {
      const [ax, ay] = project(...line[i - 1]), [bx, by] = project(...line[i]);
      const dx = bx - ax, dy = by - ay;
      let t0 = 0, t1 = 1;
      for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]]) {
        if (p === 0) { if (q < 0) t1 = -1; continue; }
        const r = q / p;
        if (p < 0) t0 = Math.max(t0, r); else t1 = Math.min(t1, r);
      }
      if (t0 >= t1) continue;
      segments.push([ax + t0 * dx, ay + t0 * dy, ax + t1 * dx, ay + t1 * dy]);
      px[label] = (px[label] ?? 0) + (t1 - t0) * Math.hypot(dx, dy);
    }
  }
  for (const label of Object.keys(px)) px[label] = Math.round(px[label]);
  return {segments, px};
}

// Draw one sheet offline in its own page: the opening as captured | contrast-stretched | stretched with the lines.
// The stretch maps the 1st..99.5th luma percentile of the map pixels (luma < 128, so controls and the sheet do not
// count) to 0..255 on every channel; it only makes faint ink easier to see and draws nothing new. Lines are drawn only
// on the chart's uncovered pixels (coverMask()); also returns the box's cover mask.
async function drawSheet(browser, png, coverPng, box, desktop, groups) {
  const [width, height, scale] = sheetSize(box, desktop);
  const ctx = await browser.newContext({viewport: {width: 64, height: 64}, deviceScaleFactor: 1, offline: true,
    serviceWorkers: 'block', permissions: []});
  try {
    await ctx.route('**/*', route => route.abort());
    const page = await ctx.newPage();
    const {url, mask} = await page.evaluate(async ({srcs, coverSrc, linesSrc, box, scale, width, height, gap,
      groups}) => {
      const [x0, y0, x1, y1] = box, w = (x1 - x0) * scale, h = (y1 - y0) * scale;
      const crops = [];
      for (const src of srcs) {
        const img = new Image();
        img.src = src;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = x1 - x0;
        canvas.height = y1 - y0;
        canvas.getContext('2d').drawImage(img, x0, y0, x1 - x0, y1 - y0, 0, 0, x1 - x0, y1 - y0);
        crops.push(canvas);
      }
      const cover = new Function('return ' + coverSrc)()(crops[1].getContext('2d').getImageData(0, 0, x1 - x0, y1 - y0).data);
      const k = crops[0].getContext('2d');
      const raw = k.getImageData(0, 0, x1 - x0, y1 - y0), data = raw.data, luma = [];
      for (let i = 0; i < data.length; i += 4) {
        const v = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        if (v < 128) luma.push(v);
      }
      luma.sort((a, b) => a - b);
      const lo = luma.length ? luma[Math.floor(luma.length * 0.01)] : 0;
      const hi = luma.length ? luma[Math.min(luma.length - 1, Math.floor(luma.length * 0.995))] : 255;
      const gain = 255 / Math.max(1, hi - lo);
      for (let i = 0; i < data.length; i += 4) for (let j = 0; j < 3; j++) data[i + j] = (data[i + j] - lo) * gain;
      const stretched = document.createElement('canvas');
      stretched.width = x1 - x0;
      stretched.height = y1 - y0;
      stretched.getContext('2d').putImageData(raw, 0, 0);
      const c = document.createElement('canvas');
      c.width = width;
      c.height = height;
      const g = c.getContext('2d');
      g.imageSmoothingEnabled = false;
      g.fillStyle = '#fff';
      g.fillRect(0, 0, width, height);
      g.drawImage(crops[0], 0, 0, w, h);
      for (const x of [w + gap, 2 * (w + gap)]) g.drawImage(stretched, x, 0, w, h);
      g.drawImage(new Function('return ' + linesSrc)()(groups, box, scale, cover), 2 * (w + gap), 0);
      let bits = '';
      for (let i = 0; i < cover.length; i += 8192) bits += String.fromCharCode(...cover.subarray(i, i + 8192));
      return {url: c.toDataURL('image/png'), mask: btoa(bits)};
    }, {srcs: [png, coverPng].map(bytes => 'data:image/png;base64,' + bytes.toString('base64')),
      coverSrc: coverMask.toString(), linesSrc: coveredLines.toString(), box, scale, width, height, gap: SHEET_GAP,
      groups});
    return {bytes: Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'), cover: Buffer.from(mask, 'base64')};
  } finally { await ctx.close(); }
}

// In the drawing page: the groups' lines on a transparent canvas the size of the opening at `scale`, erased again on
// every covered pixel, so no line is drawn over a control, notice or panel.
function coveredLines(groups, box, scale, cover) {
  const [x0, y0, x1, y1] = box, w = x1 - x0;
  const canvas = document.createElement('canvas');
  canvas.width = w * scale;
  canvas.height = (y1 - y0) * scale;
  const g = canvas.getContext('2d');
  g.lineWidth = 1;
  for (const {color, segments} of groups) {
    g.strokeStyle = color;
    g.beginPath();
    for (const [ax, ay, bx, by] of segments) {
      g.moveTo((ax - x0) * scale, (ay - y0) * scale);
      g.lineTo((bx - x0) * scale, (by - y0) * scale);
    }
    g.stroke();
  }
  const lines = g.getImageData(0, 0, canvas.width, canvas.height);
  for (let y = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      if (cover[Math.floor(y / scale) * w + Math.floor(x / scale)]) lines.data[(y * canvas.width + x) * 4 + 3] = 0;
    }
  }
  g.putImageData(lines, 0, 0);
  return canvas;
}

// One sheet per screenshot with a visible opening. Live draws the served feet chart; the preview draws the metre chart
// or, by design, the retained feet chart (#4488), so both are projected on the preview, each in its own colour.
async function sheets(browser, folder, images, view, before, after, primary, reference) {
  const zoom = Number(view.split(',')[2]);
  const charts = {live: chartLines(before.get(primary), zoom), metre: chartLines(after.get(primary), zoom),
    feet: chartLines(after.get(reference), zoom)};
  const rows = [];
  for (const image of images) {
    const desktop = image.file.startsWith('desktop-'), png = readFileSync(join(folder, image.file));
    const box = sheetBox(image.ui, png.readUInt32BE(16), png.readUInt32BE(20), desktop);
    if (!box) continue;
    const project = projector(view, image.ui);
    // Metre last, so it stays visible where it runs along the near-equal retained feet line (85 m ~ 279 ft).
    const kinds = image.file.endsWith('-live.png') ? ['live'] : ['feet', 'metre'];
    const groups = [], px = {};
    for (const kind of kinds) {
      const drawn = sheetSegments(charts[kind], project, box);
      groups.push({color: SHEET_COLORS[kind], segments: drawn.segments});
      px[kind] = drawn.px;
    }
    const {bytes, cover} = await drawSheet(browser, png, readFileSync(join(folder, coverFile(image.file))), box, desktop,
      groups);
    // Per chart, the share of its projected line in the opening that runs under a cover (not drawn on the sheet).
    const under = Object.fromEntries(kinds.map((kind, i) => [kind, coverShare(cover, box, groups[i].segments)]));
    const file = image.file.replace(/\.png$/, '-geo.png');
    writeFileSync(join(folder, file), bytes, {flag: 'wx', mode: 0o600});
    rows.push({file, of: image.file, sha256: sha(bytes), box, px, under});
  }
  return rows;
}

// Depth on-minus-off sheets (R8 t_e6ec83f1 Santa Cruz, t_8d608cb7 Outer Islands, t_076caf00 Channel Islands North:
// faint preview strokes "cannot be distinguished reliably from the shading"). The collector also photographs each
// opening with the rail's Depth lines switch off. Relief, land and water are the same in both photographs, so the
// pixels that differ are the depth lines (and their labels) alone. Phones: the chart image pairs with the return
// image taken with Depth lines off (same camera, detent and opening), the Layers image with its own off image.
export const OFF_STATES = {phone: ['layers', 'return'], desktop: ['chart']};
const DEPTH_PAIRS = {phone: [['chart', 'return'], ['layers', 'layers']], desktop: [['chart', 'chart']]};
export const offFile = (profile, width, state, site) => `${profile}-${width}-${state}-off-${site}.png`;

export function depthSize(box, desktop) {
  const scale = desktop ? 1 : 2;
  return [(box[2] - box[0]) * scale * 2 + SHEET_GAP, (box[3] - box[1]) * scale, scale];
}

// The pairs whose two photographs share a visible opening at the same camera placement (chart host and padding).
export function depthPairs(images, off) {
  const rows = new Map([...images, ...off].map(row => [row.file, row])), pairs = [];
  for (const [profile, width, height] of profiles) {
    const desktop = profile === 'desktop';
    for (const site of ['live', 'preview']) {
      for (const [state, offState] of DEPTH_PAIRS[desktop ? 'desktop' : 'phone']) {
        const on = rows.get(`${profile}-${width}-${state}-${site}.png`);
        const without = rows.get(offFile(profile, width, offState, site));
        if (!on || !without) continue;
        const box = sheetBox(on.ui, width, height, desktop);
        if (!box || JSON.stringify(sheetBox(without.ui, width, height, desktop)) !== JSON.stringify(box) ||
            JSON.stringify(on.ui.host) !== JSON.stringify(without.ui.host) || on.ui.pad !== without.ui.pad) continue;
        pairs.push({file: `${profile}-${width}-${state}-${site}-depth.png`, on: on.file, off: without.file, box, desktop});
      }
    }
  }
  return pairs;
}

// Left: every pixel that changed when Depth lines went off, dark grey to black (darker for a larger change); every
// unchanged pixel is a faint grey ghost of the photograph (204..255), so controls and notices drawn over the chart
// stay recognisable. Right: the same with the shipped lines drawn half-transparent on top, on uncovered pixels only
// (coverMask()), so a line over ink reads dark and a line over unchanged chart pixels reads pale. Also returns the
// changed-pixel mask and the cover mask of the box.
async function drawDepth(browser, onPng, offPng, coverPng, box, desktop, groups) {
  const [width, height, scale] = depthSize(box, desktop);
  const ctx = await browser.newContext({viewport: {width: 64, height: 64}, deviceScaleFactor: 1, offline: true,
    serviceWorkers: 'block', permissions: []});
  try {
    await ctx.route('**/*', route => route.abort());
    const page = await ctx.newPage();
    const {url, mask, covered} = await page.evaluate(async ({srcs, coverSrc, linesSrc, box, scale, width, height, gap,
      groups}) => {
      const [x0, y0, x1, y1] = box, w = (x1 - x0) * scale, h = (y1 - y0) * scale;
      const crops = [];
      for (const src of srcs) {
        const img = new Image();
        img.src = src;
        await img.decode();
        const crop = document.createElement('canvas');
        crop.width = x1 - x0;
        crop.height = y1 - y0;
        const k = crop.getContext('2d');
        k.drawImage(img, x0, y0, x1 - x0, y1 - y0, 0, 0, x1 - x0, y1 - y0);
        crops.push(k.getImageData(0, 0, x1 - x0, y1 - y0));
      }
      const [on, off, onCover] = crops.map(c => c.data), out = crops[0], changed = new Uint8Array(on.length / 4);
      const cover = new Function('return ' + coverSrc)()(onCover);
      for (let i = 0; i < on.length; i += 4) {
        const d = Math.max(Math.abs(on[i] - off[i]), Math.abs(on[i + 1] - off[i + 1]), Math.abs(on[i + 2] - off[i + 2]));
        changed[i / 4] = d ? 1 : 0;
        const luma = 0.299 * on[i] + 0.587 * on[i + 1] + 0.114 * on[i + 2];
        const v = d ? 160 - Math.min(160, d * 8) : 255 - (255 - luma) * 0.2;
        out.data[i] = out.data[i + 1] = out.data[i + 2] = v;
        out.data[i + 3] = 255;
      }
      const diff = document.createElement('canvas');
      diff.width = x1 - x0;
      diff.height = y1 - y0;
      diff.getContext('2d').putImageData(out, 0, 0);
      const c = document.createElement('canvas');
      c.width = width;
      c.height = height;
      const g = c.getContext('2d');
      g.imageSmoothingEnabled = false;
      g.fillStyle = '#fff';
      g.fillRect(0, 0, width, height);
      for (const x of [0, w + gap]) g.drawImage(diff, x, 0, w, h);
      g.globalAlpha = 0.5;
      g.drawImage(new Function('return ' + linesSrc)()(groups, box, scale, cover), w + gap, 0);
      const bits = mask => {
        let text = '';
        for (let i = 0; i < mask.length; i += 8192) text += String.fromCharCode(...mask.subarray(i, i + 8192));
        return btoa(text);
      };
      return {url: c.toDataURL('image/png'), mask: bits(changed), covered: bits(cover)};
    }, {srcs: [onPng, offPng, coverPng].map(png => 'data:image/png;base64,' + png.toString('base64')),
      coverSrc: coverMask.toString(), linesSrc: coveredLines.toString(), box, scale, width, height, gap: SHEET_GAP,
      groups});
    return {bytes: Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'), mask: Buffer.from(mask, 'base64'),
      cover: Buffer.from(covered, 'base64')};
  } finally { await ctx.close(); }
}

// Every px step along the segments inside the box and the chart host `area` (both in screenshot px), as a pixel
// index into the box.
function* lineSamples(box, segments, area) {
  const [x0, y0, x1, y1] = box, w = x1 - x0, h = y1 - y0;
  for (const [ax, ay, bx, by] of segments) {
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay)));
    for (let s = 0; s <= steps; s++) {
      const px = ax + (bx - ax) * s / steps, py = ay + (by - ay) * s / steps;
      if (px < area[0] || px >= area[2] || py < area[1] || py >= area[3]) continue;
      yield [Math.min(w - 1, Math.floor(px - x0)), Math.min(h - 1, Math.floor(py - y0))];
    }
  }
}

// Share of a level's projected line on uncovered chart pixels (cover, when given, from coverMask()) with an uncovered
// changed pixel within `radius` px; null when none of it lies on uncovered chart pixels. A covered changed pixel never
// counts: the Layers Depth toggle itself changes between the on and off photographs.
export function lineHits(mask, box, segments, area = box, radius = 2, cover = null) {
  const w = box[2] - box[0], h = box[3] - box[1];
  let checked = 0, hit = 0;
  for (const [x, y] of lineSamples(box, segments, area)) {
    if (cover?.[y * w + x]) continue;
    checked++;
    search: for (let j = Math.max(0, y - radius); j <= Math.min(h - 1, y + radius); j++) {
      for (let i = Math.max(0, x - radius); i <= Math.min(w - 1, x + radius); i++) {
        if (mask[j * w + i] && !cover?.[j * w + i]) { hit++; break search; }
      }
    }
  }
  return checked ? Math.round(hit / checked * 100) / 100 : null;
}

// Share of the projected line inside the box and `area` that runs under a cover; null when none of it lies there.
export function coverShare(cover, box, segments, area = box) {
  const w = box[2] - box[0];
  let all = 0, under = 0;
  for (const [x, y] of lineSamples(box, segments, area)) {
    all++;
    under += cover[y * w + x] ? 1 : 0;
  }
  return all ? Math.round(under / all * 100) / 100 : null;
}

async function depthSheets(browser, folder, images, off, view, before, after, primary, reference) {
  const zoom = Number(view.split(',')[2]);
  const charts = {live: chartLines(before.get(primary), zoom), metre: chartLines(after.get(primary), zoom),
    feet: chartLines(after.get(reference), zoom)};
  const rows = [];
  for (const pair of depthPairs(images, off)) {
    const ui = images.find(row => row.file === pair.on).ui, project = projector(view, ui);
    const [left, top, hostWidth, hostHeight] = ui.host, area = [left, top, left + hostWidth, top + hostHeight];
    const kinds = pair.on.endsWith('-live.png') ? ['live'] : ['feet', 'metre'];
    const groups = [], levels = {}, px = {};
    for (const kind of kinds) {
      const drawn = sheetSegments(charts[kind], project, pair.box);
      groups.push({color: SHEET_COLORS[kind], segments: drawn.segments});
      px[kind] = drawn.px;
      levels[kind] = Object.keys(drawn.px).map(label =>
        [label, sheetSegments(charts[kind].filter(line => line.label === label), project, pair.box).segments]);
    }
    const {bytes, mask, cover} = await drawDepth(browser, readFileSync(join(folder, pair.on)),
      readFileSync(join(folder, pair.off)), readFileSync(join(folder, coverFile(pair.on))), pair.box, pair.desktop,
      groups);
    // Per level: the hit share on uncovered chart pixels, and the share of its line in the chart host under a cover.
    const hits = Object.fromEntries(Object.entries(levels).map(([kind, rows]) => [kind, Object.fromEntries(rows.map(
      ([label, segments]) => [label, {map: lineHits(mask, pair.box, segments, area, 2, cover),
        under: coverShare(cover, pair.box, segments, area)}]))]));
    writeFileSync(join(folder, pair.file), bytes, {flag: 'wx', mode: 0o600});
    rows.push({file: pair.file, on: pair.on, off: pair.off, sha256: sha(bytes), box: pair.box,
      ink: mask.reduce((sum, bit) => sum + bit, 0), px, hits});
  }
  return rows;
}

async function capture(browser, folder, site, origin, files, region, view, profile, width, height) {
  const desktop = profile === 'desktop';
  const ctx = await browser.newContext({viewport: {width, height}, locale: 'en-US', isMobile: !desktop,
    hasTouch: !desktop, deviceScaleFactor: 1, serviceWorkers: 'block', permissions: []});
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000);
  const rows = [], offRows = [], seen = new Set(), checks = [], readers = new Set();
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
    const shot = async (state, off = false) => {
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
        // Where the camera centre draws, for the line-to-geometry sheets (projector()).
        host: (rect => rect && [rect.left, rect.top, rect.width, rect.height])(
          document.querySelector('.app-chart')?.getBoundingClientRect()),
        pad: document.querySelector('.app-chart')?.dataset.pad ?? null,
      }));
      checkUI(ui, profile, state, region, view, off);
      const file = off ? offFile(profile, width, state, site) : `${profile}-${width}-${state}-${site}.png`;
      const bytes = await page.screenshot({animations: 'disabled'});
      writeFileSync(join(folder, file), bytes, {flag: 'wx', mode: 0o600});
      const row = {file, sha256: sha(bytes), ui, verified: [...seen].sort()};
      if (!off) {
        // The cover photograph (coverMask()): a magenta layer stacked right above the map canvas, under markers,
        // controls, notices and panels; the chart is not redrawn, so every other pixel is as in the screenshot.
        await page.evaluate(color => {
          const layer = document.createElement('div');
          layer.id = 'review-chart-cover';
          layer.style.cssText = `position:absolute;inset:0;background:${color};pointer-events:none`;
          document.querySelector('.app-chart canvas.maplibregl-canvas').after(layer);
        }, COVER_COLOR);
        const cover = await page.screenshot({animations: 'disabled'});
        await page.evaluate(() => document.getElementById('review-chart-cover').remove());
        writeFileSync(join(folder, coverFile(file)), cover, {flag: 'wx', mode: 0o600});
        row.cover = sha(cover);
      }
      (off ? offRows : rows).push(row);
    };
    await shot('chart');
    const layers = page.getByRole('button', {name: 'Layers', exact: true});
    if (!desktop) {
      await layers.click();
      await shot('layers');
      await layers.click();
      await shot('return');
    }
    // The same openings with the rail's Depth lines switch off (depthPairs()); on phones the switch is in Layers.
    const depth = page.locator('.ui-rail-toggle').filter({hasText: 'Depth lines'});
    if (desktop) {
      await depth.click();
      await shot('chart', true);
    } else {
      await layers.click();
      await depth.click();
      await shot('layers', true);
      await layers.click();
      await shot('return', true);
    }
    await Promise.all(checks);
    assert.equal(errors, 0, 'page error or changed response');
    assert.equal(readers.size, 1, 'identify the loaded chart reader');
    return {rows, off: offRows, reader: [...readers][0]};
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
  const {images, baseline, sheets, off, depth, ...inputs} = JSON.parse(manifest);
  // Parallel releases may advance production. All chart bytes and both actual readers must still match.
  assert.match(baseline, /^[a-f0-9]{40}$/);
  assert.deepEqual(inputs, expected, 'chart inputs or reader changed');
  assert.ok(Array.isArray(images));
  // Views collected before line-to-geometry sheets carry none; a manifest that has sheets has one per visible opening.
  assert.ok(sheets === undefined || Array.isArray(sheets), 'line-to-geometry sheets');
  // Views collected before the Depth on-minus-off sheets carry neither the off images nor those sheets.
  assert.ok(off === undefined && depth === undefined || Array.isArray(off) && Array.isArray(depth),
    'Depth off images and sheets');
  const names = ['views.json'], covers = images[0]?.cover !== undefined;
  assert.ok(depth === undefined || covers, 'Depth sheets without cover photographs');
  let image = 0, sheet = 0;
  for (const [profile, width, height] of profiles) {
    const desktop = profile === 'desktop', openings = [];
    for (const site of ['live', 'preview']) {
      const rows = [], paths = Object.keys(inputs[site]);
      for (const state of desktop ? ['chart'] : ['chart', 'layers', 'return']) {
        const file = `${profile}-${width}-${state}-${site}.png`;
        const row = images[image++];
        assert.equal(row?.file, file, 'missing or misplaced chart view');
        names.push(file);
        checkUI(row.ui, profile, state, inputs.region, inputs.view);
        assert.ok(Array.isArray(row.verified) && row.verified.every(path => paths.includes(path)) &&
          requiredFiles(paths, desktop).every(path => row.verified.includes(path)), 'unchecked chart response');
        const bytes = privateBytes(folder, file, 12 * 1024 * 1024);
        assert.equal(sha(bytes), row.sha256, 'screenshot changed');
        assert.equal(bytes.subarray(0, 16).toString('hex'), '89504e470d0a1a0a0000000d49484452');
        assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height]);
        // Views collected before the cover photographs carry none; otherwise every view has one (coverMask()).
        assert.equal(row.cover !== undefined, covers, 'cover photographs');
        if (covers) {
          names.push(coverFile(file));
          const cover = privateBytes(folder, coverFile(file), 12 * 1024 * 1024);
          assert.equal(sha(cover), row.cover, 'cover photograph changed');
          assert.equal(cover.subarray(0, 16).toString('hex'), '89504e470d0a1a0a0000000d49484452');
          assert.deepEqual([cover.readUInt32BE(16), cover.readUInt32BE(20)], [width, height]);
        }
        rows.push(row);
        const box = sheets && sheetBox(row.ui, width, height, desktop);
        if (box) {
          const item = sheets[sheet++];
          assert.ok(item?.file === file.replace(/\.png$/, '-geo.png') && item.of === file, 'missing or misplaced sheet');
          assert.deepEqual(item.box, box, 'sheet box');
          names.push(item.file);
          const drawn = privateBytes(folder, item.file, 24 * 1024 * 1024);
          assert.equal(sha(drawn), item.sha256, 'sheet changed');
          assert.equal(drawn.subarray(0, 16).toString('hex'), '89504e470d0a1a0a0000000d49484452');
          assert.deepEqual([drawn.readUInt32BE(16), drawn.readUInt32BE(20)], sheetSize(box, desktop).slice(0, 2));
        }
      }
      if (!desktop) openings.push(opening(rows));
    }
    if (!desktop) checkOpenings(width, openings);
  }
  assert.equal(images.length, image);
  assert.equal(sheets?.length ?? 0, sheet, 'unexpected sheet');
  if (off) {
    let row = 0;
    for (const [profile, width, height] of profiles) {
      const desktop = profile === 'desktop';
      for (const site of ['live', 'preview']) {
        const paths = Object.keys(inputs[site]);
        for (const state of OFF_STATES[desktop ? 'desktop' : 'phone']) {
          const file = offFile(profile, width, state, site), item = off[row++];
          assert.equal(item?.file, file, 'missing or misplaced Depth off view');
          names.push(file);
          checkUI(item.ui, profile, state, inputs.region, inputs.view, true);
          assert.ok(Array.isArray(item.verified) && item.verified.every(path => paths.includes(path)) &&
            requiredFiles(paths, desktop).every(path => item.verified.includes(path)), 'unchecked chart response');
          const bytes = privateBytes(folder, file, 12 * 1024 * 1024);
          assert.equal(sha(bytes), item.sha256, 'Depth off view changed');
          assert.equal(bytes.subarray(0, 16).toString('hex'), '89504e470d0a1a0a0000000d49484452');
          assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height]);
        }
      }
    }
    assert.equal(off.length, row, 'unexpected Depth off view');
    const pairs = depthPairs(images, off);
    assert.equal(depth.length, pairs.length, 'missing or unexpected Depth sheet');
    pairs.forEach((pair, i) => {
      const item = depth[i];
      assert.ok(item.file === pair.file && item.on === pair.on && item.off === pair.off, 'misplaced Depth sheet');
      assert.deepEqual(item.box, pair.box, 'Depth sheet box');
      assert.ok(Number.isInteger(item.ink) && item.ink >= 0, 'Depth sheet ink');
      names.push(item.file);
      const drawn = privateBytes(folder, item.file, 24 * 1024 * 1024);
      assert.equal(sha(drawn), item.sha256, 'Depth sheet changed');
      assert.equal(drawn.subarray(0, 16).toString('hex'), '89504e470d0a1a0a0000000d49484452');
      assert.deepEqual([drawn.readUInt32BE(16), drawn.readUInt32BE(20)], depthSize(pair.box, pair.desktop).slice(0, 2));
    });
  }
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
  const evidence = {...inputs, baseline, readers: {}, images: [], off: []};
  try {
    for (const [profile, width, height] of profiles) {
      const openings = [];
      for (const [site, origin, files] of [['live', live, before], ['preview', stage, after]]) {
        const {rows, off, reader} = await capture(browser, folder, site, origin, files, region, view, profile, width,
          height);
        evidence.readers[site] ??= reader;
        assert.equal(reader, evidence.readers[site], 'reader changed between devices');
        if (rows.length === 3) openings.push(opening(rows));
        evidence.images.push(...rows);
        evidence.off.push(...off);
      }
      if (openings.length) checkOpenings(width, openings);
      console.log(profile, width, height, view, openings[0] === false ? 'control covered, no line evidence' : '');
    }
    evidence.sheets = await sheets(browser, folder, evidence.images, view, before, after, primary, reference);
    evidence.depth = await depthSheets(browser, folder, evidence.images, evidence.off, view, before, after, primary,
      reference);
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
