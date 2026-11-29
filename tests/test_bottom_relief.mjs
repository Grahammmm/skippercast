import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {signal} from '@preact/signals';
import {attachBottomRelief} from '../web/map/bottom-relief.ts';

// Reuse the existing one-tile PMTiles directory. Retag it as PNG for the
// transport test; PMTiles returns opaque bytes, not decoded images.
const bytes = readFileSync(new URL('./fixtures/basemap/tiny.pmtiles', import.meta.url));
bytes[99] = 2;
const payloadOffset = Number(bytes.readBigUInt64LE(56));
const sha = body => createHash('sha256').update(body).digest('hex');
const hash = sha(bytes);
const chunkPath = '10/2_6.json';
const chunk = JSON.stringify([[168, 404, sha(bytes.subarray(payloadOffset))]]);
const digestRoot = JSON.stringify({chunks: {[chunkPath]: sha(chunk)}});
const digestRootHash = sha(digestRoot);
const id = 'synthetic-survey';
const pointer = region => ({region, status: 'reviewed', private: false, sha256: hash, bytes: bytes.length,
  minzoom: 10, maxzoom: 10, bounds: [-121, 35, -120, 36], release_sha256: 'b'.repeat(64),
  envelope_sha256: 'c'.repeat(64), digest_root_sha256: digestRootHash,
  sources: [{id, rights_class: 'public', rights: {public_display: 'allowed'}, attribution: 'Synthetic survey',
    label: 'estimated', vertical_datum: 'synthetic', survey_dates: ['2025-01-01']}],
  detail_summary: {mask: 'transparent-nodata', depth_bands: [{source_id: id, resolution_m: 10, min_depth_m: 0, max_depth_m: 90}]},
  native_support_by_zoom: {10: {tiles: 1, limit_m: 91.44, sources: []}}});
const tick = () => new Promise(resolve => setImmediate(resolve));
// The survey digest runs on the WebCrypto thread pool, so a fixed number of ticks races a loaded runner. Wait for the
// expected state instead, with a bound so a real regression still fails.
async function until(ready, what) {
  for (const end = Date.now() + 2000; !ready();) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

function chart(t, surveyView, surveys = new Map()) {
  const root = {dataset: {}};
  const old = Object.fromEntries(['document', 'getComputedStyle', 'MutationObserver'].map(k => [k, globalThis[k]]));
  let themeChanged;
  const canvas = {scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
    getImageData(_x, _y, width, height) { return {width, height}; }};
  Object.assign(globalThis, {
    document: {documentElement: root,
      createElement: tag => tag === 'canvas' ? {getContext: () => canvas} : {append() {}, setAttribute() {}}},
    getComputedStyle: () => ({getPropertyValue: key => key.endsWith('opacity') ? '1' : `${root.dataset.theme ?? 'dark'}:${key}`}),
    MutationObserver: class { constructor(cb) { themeChanged = cb; } observe() {} disconnect() { themeChanged = null; } },
  });
  const errors = [], fetches = [], handles = [], readies = [], looks = [], data = [], habitats = [];
  // Style gap 2: while set, archive range reads wait on this promise (a stalled first tile read).
  let rangeHeld = null;
  // What MapLibre would hold, as engine.ts draws it: a source is added once and keeps its first data until its owner
  // drops it; only setData replaces it.
  const mounted = new Map(), owned = new Map();
  const seafloor = signal(false), field = signal(false);
  let overlay, before, cue, cueBefore, protocol, breakRange = false;
  const engine = {
    view: {on: () => () => {}},
    setOverlay(owner, next, anchor) {
      const ids = Object.keys(next?.sources ?? {});
      for (const id of owned.get(owner) ?? []) if (!ids.includes(id)) mounted.delete(id);
      for (const [id, s] of Object.entries(next?.sources ?? {})) if (!mounted.has(id)) mounted.set(id, s.data);
      owned.set(owner, ids);
      if (owner === 'bottom-relief-gap-cue') { cue = next; cueBefore = anchor; return; }
      assert.equal(owner, 'bottom-relief'); overlay = next; before = anchor;
    },
    setData(id, next) { data.push([id, next]); if (mounted.has(id)) mounted.set(id, next); },
    setVisible() {}, renderedValues: () => new Set(),
    setRasterOpacity(id, opacity) { assert.equal(id, overlay.layers[0].id); overlay.layers[0].paint['raster-opacity'] = opacity; },
  };
  const library = {addProtocol(_, action) { protocol = action; }};
  const start = (region, reply = pointer(region)) => {
    const handle = attachBottomRelief({engine, region, library, surveyView, page: 'https://chart.test/map',
      seafloorOn: () => seafloor.value, fieldOn: () => field.value, unavailable: e => errors.push(e.message),
      ready: look => { readies.push(region); looks.push(look); }, habitat: state => habitats.push(state),
      async fetchFn(raw, init) {
        const url = new URL(raw);
        fetches.push([url.pathname, init]);
        const digestPath = `/feeds/tiles/relief/${region}/${hash}.digests/${digestRootHash}/`;
        if (url.pathname === digestPath + 'root.json') return new Response(digestRoot);
        if (url.pathname === digestPath + chunkPath) return new Response(chunk);
        if (url.pathname === `/catalog/relief/${region}.json`) { const body = await reply; return body instanceof Response ? body : Response.json(body); }
        if (url.pathname.includes('/survey/')) return surveys.get(url.pathname)?.() ?? new Response('not a bound response');
        if (rangeHeld) await rangeHeld;
        if (breakRange) return new Response(bytes); // full response must never be mistaken for a range
        const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range).map(Number);
        return new Response(bytes.subarray(start, end + 1), {status: 206,
          headers: {'Content-Range': `bytes ${start}-${end}/${bytes.length}`}});
      }});
    handles.push(handle);
    return handle;
  };
  t.after(() => { handles.reverse().forEach(h => h.destroy()); Object.assign(globalThis, old); });
  const tile = (url, x = 168) => Promise.resolve().then(() => protocol({url: url.replace('{z}/{x}/{y}', `10/${x}/404`)}, new AbortController()));
  return {start, tile, errors, fetches, readies, looks, habitats, seafloor, field, data, mounted, breakRange: () => { breakRange = true; },
    holdRange() { let release; rangeHeld = new Promise(resolve => { release = resolve; }); return () => { rangeHeld = null; release(); }; },
    theme(value) { root.dataset.theme = value; themeChanged?.(); },
    get overlay() { return overlay; }, get before() { return before; }, get cue() { return cue; }, get cueBefore() { return cueBefore; },
    get template() { return Object.values(overlay.sources)[0].tiles[0]; }};
}

test('region switches retire the old reader; a late or held pointer cannot add a source', async t => {
  const c = chart(t);
  const north = c.start('north');
  await tick();
  const northTiles = c.template;
  assert.deepEqual(c.fetches.map(([url]) => url), ['/catalog/relief/north.json']);
  assert.deepEqual(Buffer.from((await c.tile(northTiles)).data), bytes.subarray(payloadOffset));
  await assert.rejects(c.tile(northTiles, 169), {status: 404}, 'an absent tile permits overzoom without retiring the region');
  assert.ok(c.overlay);
  north.destroy();
  assert.equal(c.overlay, null);
  const count = c.fetches.length;
  await assert.rejects(c.tile(northTiles), {status: 404});
  assert.equal(c.fetches.length, count);
  let release;
  const stale = c.start('north', new Promise(resolve => { release = resolve; }));
  stale.destroy();
  c.start('south');
  await tick();
  const southTiles = c.template;
  release(pointer('north'));
  await tick();
  assert.equal(c.template, southTiles);
  assert.notEqual(northTiles, southTiles);
  await c.tile(southTiles);
  assert.ok(c.fetches.at(-1)[0].startsWith('/feeds/tiles/relief/south/'));
  assert.deepEqual(c.errors, []);
});

// Style gap 2 (#3895 RETURN 1 + 2): the Layers note's habitat state follows the renderer's own success: the overlay's
// `tileLoaded` (engine.ts calls it when MapLibre has loaded one of its tiles; tests/test_map_layers.mjs drives the real
// engine), and only once a tile passed the integrity check here. Believable bugs: the state reported when the protocol
// returns bytes (before MapLibre decodes them) or while the first read is stalled; a hole counted as a drawn tile; the
// state left behind on teardown. A renderer retirement is the rail's own check (tests/test_layer_rail.mjs).
const styled = region => ({...pointer(region), style: {baked: 'd'.repeat(64), contours: null, habitat: null, built_with: 'nearshore-v1.0.0'}});
const rangeReads = c => c.fetches.filter(([, init]) => init?.headers?.Range).length;
test('style gap 2: the habitat state waits for a renderer-loaded verified tile and is cleared on teardown', async t => {
  const c = chart(t);
  const hole = c.start('hole', styled('hole'));
  await tick();
  const holeOverlay = c.overlay;
  await assert.rejects(c.tile(c.template, 169), {status: 404});
  holeOverlay.tileLoaded();
  assert.deepEqual(c.habitats, [], 'an authenticated hole is not a verified tile, even if the renderer reports a load');
  hole.destroy();
  assert.deepEqual(c.habitats, [], 'nothing reported, so nothing to clear');
  const release = c.holdRange();
  const north = c.start('north', styled('north'));
  await tick();
  assert.deepEqual(c.readies, ['hole', 'north'], 'the overlay is set');
  const first = c.tile(c.template);
  await until(() => rangeReads(c) > 0, 'the first archive read');
  await tick();
  assert.deepEqual(c.habitats, [], 'a stalled first tile read reports nothing');
  release();
  await first;
  assert.deepEqual(c.habitats, [], 'verified bytes handed to MapLibre are not yet a drawn tile');
  c.overlay.tileLoaded();
  assert.deepEqual(c.habitats, [false], 'the renderer load reports the pointer state (habitat null -> false)');
  await c.tile(c.template);
  c.overlay.tileLoaded();
  assert.deepEqual(c.habitats, [false], 'reported once');
  north.destroy();
  assert.deepEqual(c.habitats, [false, null], 'teardown clears it');
  assert.deepEqual(c.errors, []);
});

test('style gap 2: a failed tile clears the habitat state; a failed first read never reports one', async t => {
  const c = chart(t);
  c.start('north', styled('north'));
  await tick();
  const north = c.template;
  await c.tile(north);
  c.overlay.tileLoaded();
  assert.deepEqual(c.habitats, [false]);
  c.breakRange();
  await assert.rejects(c.tile(north), /did not return the requested range/);
  assert.deepEqual(c.habitats, [false, null], 'failure clears it before unavailable');
  c.start('south', styled('south'));
  await tick();
  const south = c.overlay;
  await assert.rejects(c.tile(c.template), /did not return the requested range/);
  south.tileLoaded();
  assert.deepEqual(c.habitats, [false, null], 'a first read that fails reports nothing');
  assert.equal(c.errors.length, 2);
});

test('held inputs do not fetch archive bytes; a failed range unloads the raster and land stack', async t => {
  const c = chart(t);
  c.start('held', {...pointer('held'), status: 'held'});
  await tick();
  assert.equal(c.overlay, undefined);
  assert.equal(c.fetches.length, 1);
  c.start('north');
  await tick();
  const active = c.template;
  await c.tile(active);
  c.breakRange();
  await assert.rejects(c.tile(active), /did not return the requested range/);
  assert.equal(c.overlay, null);
  assert.deepEqual(c.errors, ['Relief unavailable: unreviewed', 'Relief server did not return the requested range']);
  await assert.rejects(c.tile(active), {status: 404});
});

test('land, parks and coast cover the raster; theme and field paints preserve the source', async t => {
  const c = chart(t);
  c.seafloor.value = true;
  c.theme('light'); // late attachment must already use the changed theme
  c.start('north');
  await tick();
  const [raster, earth, parks, coast] = c.overlay.layers;
  assert.equal(c.before, 'boundaries'); // above the water fill, under labels and contours
  assert.equal(raster.type, 'raster');
  assert.equal(raster.paint['raster-resampling'], 'linear');
  assert.equal(raster.paint['raster-brightness-min'], 0.30);
  assert.equal(raster.paint['raster-brightness-max'], 1);
  assert.equal(earth.paint['fill-color'], 'light:--map-land');
  assert.equal(parks.paint['fill-color'], 'light:--map-park');
  assert.equal(coast.paint['line-color'], 'light:--map-coast');
  await c.tile(c.template);
  const source = raster.source, count = c.fetches.length;
  c.theme('dark');
  c.field.value = true;
  assert.equal(c.overlay.layers[0].source, source);
  assert.equal(c.overlay.layers[0].paint['raster-brightness-max'], 0.75);
  assert.equal(c.overlay.layers[0].paint['raster-brightness-min'], 0);
  assert.equal(c.overlay.layers[0].paint['raster-saturation'], -0.8);
  // MSK-2 (kit overlays.base_desaturation_when_field_on; this replaces the old literal raster-opacity 0.6): a field never
  // fades the relief, it desaturates it, and Seafloor type's stronger dimming wins while both are on. Believable bugs:
  // the old fade kept, the field rule overriding Seafloor type, or the desaturation staying after the field goes.
  assert.equal(c.overlay.layers[0].paint['raster-opacity'], 1);
  c.seafloor.value = false;
  assert.equal(c.overlay.layers[0].paint['raster-saturation'], -0.4);
  assert.equal(c.overlay.layers[0].paint['raster-opacity'], 1);
  assert.equal(c.overlay.layers[0].paint['raster-brightness-max'], 1);
  c.field.value = false;
  assert.equal(c.overlay.layers[0].paint['raster-saturation'], 0);
  assert.equal(c.fetches.length, count);
});

// Contract: DATA-LIVE-9 / E2E-16. The overlay is public: attach takes no admin input, and a region draws relief only when
// its pointer resolves ready. Believable bugs: drawing or probing the archive without a pointer; a refusal drawn anyway;
// source or attribution text leaking onto the map through the raster source.
test('a region without a ready pointer draws nothing and requests no archive or tile', async t => {
  const c = chart(t);
  c.start('no-pointer', new Response('', {status: 404}));
  c.start('unreviewed', {...pointer('unreviewed'), status: 'held'});
  c.start('private', {...pointer('private'), private: true});
  c.start('mbari', {...pointer('mbari'), sources: [{...pointer('x').sources[0], id: 'mbari-survey'}]});
  await tick();
  assert.equal(c.overlay, undefined);
  assert.deepEqual(c.readies, []);
  assert.deepEqual(c.fetches.map(([url]) => url).sort(), ['/catalog/relief/mbari.json', '/catalog/relief/no-pointer.json',
    '/catalog/relief/private.json', '/catalog/relief/unreviewed.json']);
});

test('a CSUMB-lineage pointer under the G 2026-11-18 basis draws once, with no source or attribution text on the map', async t => {
  const c = chart(t);
  const p = pointer('csumb-region');
  p.sources = [{...p.sources[0], id: 'csumb-ventresca-cc2', provider: 'CSUMB SFML', attribution: 'CSUMB Seafloor Mapping Lab',
    publication_allowed: false, review_status: 'restricted', rights: {public_display: 'allowed', license: 'unresolved'}}];
  p.detail_summary.depth_bands[0].source_id = 'csumb-ventresca-cc2';
  c.start('csumb-region', p);
  await tick();
  assert.deepEqual(c.readies, ['csumb-region']);
  assert.ok(c.overlay);
  c.theme('light'); c.field.value = true; // a repaint is not a second announcement
  assert.deepEqual(c.readies, ['csumb-region']);
  const drawn = JSON.stringify(c.overlay);
  assert.equal(Object.values(c.overlay.sources)[0].attribution, undefined);
  assert.doesNotMatch(drawn, /csumb|sfml|mbari|attribution|synthetic survey|license|licence/i);
  assert.deepEqual(c.errors, []);
});

// MSK-2 contract (STYLE-PIPELINE-DESIGN rev 2 § 6): `ready` hands the legend the look the drawn tiles were baked with. A
// malformed `style` member still draws the reviewed tiles but reports an unknown look (null), never the default look.
// Believable bugs: the legend reading the default style instead of the pointer, or a bad member refusing the relief.
test('ready reports the pointer look: legacy without style, the baked digest with one, null when malformed', async t => {
  const c = chart(t), style = {baked: 'd'.repeat(64), contours: 'e'.repeat(64), habitat: null, built_with: 'nearshore-v1.0.0'};
  c.start('legacy');
  await tick();
  c.start('styled', {...pointer('styled'), style});
  await tick();
  c.start('malformed', {...pointer('malformed'), style: {...style, baked: 'not-a-digest'}});
  await tick();
  assert.deepEqual(c.readies, ['legacy', 'styled', 'malformed']);
  assert.deepEqual(c.looks, ['deep-fixed-v1', 'd'.repeat(64), null]);
  assert.deepEqual(c.errors, []);
});

// Never fetch optional detail until requested. Bad delivery must remove only the
// survey control, not the underlying relief or the region's ability to read tiles.
test('reviewed survey opt-in is lazy and a bad delivery preserves relief', async t => {
  let view;
  const c = chart(t, next => { view = next; });
  const p = pointer('north');
  p.survey_detail = {wire: {bytes: 15, sha256: 'a'.repeat(64)}, decoded: {bytes: 27, sha256: 'd'.repeat(64)}};
  c.start('north', p);
  await tick();
  assert.deepEqual(c.fetches.map(([url]) => url), ['/catalog/relief/north.json']);
  assert.ok(view, 'missing opt-in');
  const template = c.template;
  view.toggle(); view.toggle();
  await tick();
  assert.equal(view, null);
  assert.deepEqual(c.fetches.map(([url]) => url), ['/catalog/relief/north.json',
    `/feeds/tiles/relief/north/${p.envelope_sha256}/survey/${p.survey_detail.wire.sha256}.geojson.br`]);
  assert.equal(c.template, template);
  assert.deepEqual(Buffer.from((await c.tile(template)).data), bytes.subarray(payloadOffset));
  assert.deepEqual(c.errors, []);
});

// M32 contract: with Layers closed the Chart shows where there is no reviewed survey. A pointer may bind, next to the
// survey detail, a small companion holding only the detail's tier-none areas; it loads at start (never the multi-MB
// detail) and draws only the existing hatch plus (M37) the legend's "no survey" words at those areas. Believable bugs:
// eagerly fetching the full detail; drawing the companion's outline or a measured tint; labelling any other tier;
// trusting a companion that carries any other tier, fails its digest, or is bound without the reviewed detail it was
// derived from; losing the hatch when the opt-in detail is refused.
test('a bound no-survey companion draws only the hatch and its label at start and never fetches the detail early', async t => {
  const square = [[[-121, 35], [-120, 35], [-120, 36], [-121, 35]]];
  const doc = (features, region = 'north') => Buffer.from(JSON.stringify({type: 'FeatureCollection', region, navigation: 'NOT FOR NAVIGATION',
    features: features.map(properties => ({type: 'Feature', properties, geometry: {type: 'Polygon', coordinates: square}}))}));
  const none = {tier: 'none', sources: []};
  const estimated = {tier: 'estimated', sources: [id], source: 'Synthetic survey', grid_m: 10};
  const surveys = new Map(), detail = {wire: {bytes: 15, sha256: 'a'.repeat(64)}, decoded: {bytes: 27, sha256: 'd'.repeat(64)}};
  const bound = (region, body, pins = {wire: {bytes: 40, sha256: sha(`wire:${body}`)}, decoded: {bytes: body.length, sha256: sha(body)}}) => {
    surveys.set(`/feeds/tiles/relief/${region}/${'c'.repeat(64)}/survey/${pins.wire.sha256}.geojson.br`,
      () => new Response(body, {headers: {'Content-Encoding': 'br', 'Content-Length': String(pins.wire.bytes)}}));
    return {...pointer(region), survey_detail: detail, survey_gap: pins};
  };
  let view;
  const c = chart(t, next => { view = next; }, surveys);
  const layerIds = () => c.overlay.layers.map(l => l.id.replace(/^bottom-relief-\d+/, ''));
  const cueIds = () => c.cue?.layers.map(l => l.id.replace(/^bottom-relief-\d+/, '')) ?? [];
  const gapBody = doc([none]), p = bound('north', gapBody);
  const north = c.start('north', p);
  await until(() => c.cue?.layers.some(l => l.id.endsWith('-survey-hatch')), 'the companion hatch');
  assert.deepEqual(c.fetches.map(([url]) => url), ['/catalog/relief/north.json',
    `/feeds/tiles/relief/north/${'c'.repeat(64)}/survey/${p.survey_gap.wire.sha256}.geojson.br`]);
  // M35: the hatch is its own overlay above the Aerial/ENC bases (under MPAs); the relief stack keeps no survey layer.
  assert.deepEqual(layerIds(), ['', '-earth', '-parks', '-coast']);
  assert.deepEqual(cueIds(), ['-survey-hatch', '-survey-gap-label']);
  assert.equal(c.cueBefore, 'mpa-fill');
  assert.equal(c.before, 'boundaries');
  assert.ok(!Object.keys(c.overlay.sources).some(key => key.includes('-survey')), 'the relief overlay holds no survey source');
  const [cueKey, data] = Object.entries(c.cue.sources)[0];
  assert.equal(c.cue.layers[0].source, cueKey);
  // M37: the label names only the tier-none areas, in the legend's own words, and is a point label (no line, no fill).
  const label = c.cue.layers[1];
  assert.equal(label.source, cueKey);
  assert.equal(label.type, 'symbol');
  assert.deepEqual(label.filter, ['==', ['get', 'tier'], 'none']);
  assert.equal(label.layout['text-field'], 'no survey');
  assert.equal(label.layout['symbol-placement'], 'point');
  assert.ok(!label.layout['text-allow-overlap'] && !label.layout['text-ignore-placement'], 'the label yields to other labels');
  assert.equal(typeof c.cue.themePaint, 'function');
  assert.deepEqual(data.data.features.map(f => f.properties.tier), ['none']);
  assert.equal(typeof c.cue.themePatterns, 'function');
  assert.equal(c.cue.themePatterns({mapNosurvey: '#000'})[0].id, c.cue.layers[0].paint['fill-pattern']);
  assert.equal(c.cue.inspect, undefined, 'the companion alone never answers a tap');
  assert.equal(c.overlay.inspect, undefined);
  // Opting in still fetches the detail lazily; a refused detail removes the control but keeps the default cue.
  view.toggle();
  await until(() => view === null, 'the refused detail to remove the control');
  assert.equal(c.fetches.at(-1)[0], `/feeds/tiles/relief/north/${'c'.repeat(64)}/survey/${detail.wire.sha256}.geojson.br`);
  assert.equal(view, null);
  assert.deepEqual(layerIds(), ['', '-earth', '-parks', '-coast']);
  assert.deepEqual(cueIds(), ['-survey-hatch', '-survey-gap-label']);
  north.destroy();
  assert.equal(c.cue, null, 'destroy removes the hatch overlay too');

  // Refusals: any other tier, a digest mismatch, a companion without its detail binding, an oversized pin.
  const refusals = {
    mixed: bound('mixed', doc([none, estimated], 'mixed')),
    digest: bound('digest', doc([none], 'digest'), {wire: {bytes: 40, sha256: 'e'.repeat(64)}, decoded: {bytes: doc([none], 'digest').length, sha256: 'f'.repeat(64)}}),
    orphan: (({survey_detail: _, ...rest}) => rest)(bound('orphan', gapBody)),
    oversized: bound('oversized', gapBody, {wire: {bytes: 256 * 1024 + 1, sha256: sha('big')}, decoded: {bytes: gapBody.length, sha256: sha(gapBody)}}),
  };
  for (const [region, body] of Object.entries(refusals)) {
    const handle = c.start(region, body);
    await tick(); await tick(); await tick();
    assert.equal(c.cue, null, `${region}: no hatch`);
    assert.ok(!layerIds().some(l => l.includes('-survey')), `${region}: no survey layer`);
    assert.ok(!Object.keys(c.overlay.sources).some(key => key.endsWith('-survey')), `${region}: no survey source`);
    handle.destroy();
  }
  assert.ok(!c.fetches.some(([url]) => url.startsWith('/feeds/tiles/relief/orphan/') || url.startsWith('/feeds/tiles/relief/oversized/')),
    'an unbound or oversized companion is never requested');
  assert.deepEqual(c.errors, []);
});

// M35 contract: after the companion drew the hatch, opting in must show the FULL reviewed detail. Believable bug (on main
// before M35): the companion and the detail shared one source ID, and a source is added only once, so the opt-in
// outline, tint and labels kept drawing the companion's tier-none areas and no estimated/measured tier ever appeared.
test('opting in after the companion shows the whole detail and moves the hatch onto it', async t => {
  const square = [[[-121, 35], [-120, 35], [-120, 36], [-121, 35]]];
  const doc = features => Buffer.from(JSON.stringify({type: 'FeatureCollection', region: 'north', navigation: 'NOT FOR NAVIGATION',
    features: features.map(properties => ({type: 'Feature', properties, geometry: {type: 'Polygon', coordinates: square}}))}));
  const none = {tier: 'none', sources: []};
  const estimated = {tier: 'estimated', sources: [id], source: 'Synthetic survey', grid_m: 10};
  const pins = body => ({wire: {bytes: 40, sha256: sha(`wire:${body}`)}, decoded: {bytes: body.length, sha256: sha(body)}});
  const gapBody = doc([none]), detailBody = doc([estimated, none]), gap = pins(gapBody), detail = pins(detailBody);
  const surveys = new Map([[gap, gapBody], [detail, detailBody]].map(([pin, body]) => [
    `/feeds/tiles/relief/north/${'c'.repeat(64)}/survey/${pin.wire.sha256}.geojson.br`,
    () => new Response(body, {headers: {'Content-Encoding': 'br', 'Content-Length': String(pin.wire.bytes)}})]));
  let view;
  const c = chart(t, next => { view = next; }, surveys);
  c.start('north', {...pointer('north'), survey_detail: detail, survey_gap: gap});
  await until(() => c.cue, 'the companion hatch');
  const companion = Object.values(c.cue.sources)[0].data;
  assert.deepEqual(c.data, []);
  assert.equal(view.carried, null, 'the classes are unknown until the detail itself is loaded');
  view.toggle();
  await until(() => c.overlay.inspect, 'the opted-in detail');
  const tiers = key => c.mounted.get(key)?.features.map(f => f.properties.tier);
  const [surveyKey] = Object.keys(c.overlay.sources).filter(key => key.endsWith('-survey'));
  assert.deepEqual(tiers(surveyKey), ['estimated', 'none'], 'the mounted detail source holds the detail, not the companion');
  const ids = c.overlay.layers.map(l => l.id.replace(/^bottom-relief-\d+/, ''));
  assert.deepEqual(ids, ['', '-survey-tint', '-survey-outline', '-survey-label', '-survey-hit', '-earth', '-parks', '-coast']);
  assert.ok(c.overlay.layers.filter(l => /-survey-/.test(l.id)).every(l => l.source === surveyKey));
  // The hatch overlay stays mounted and is handed the detail through setData (its source already exists).
  const [cueKey] = Object.keys(c.cue.sources);
  assert.notEqual(cueKey, surveyKey);
  assert.equal(c.data.length, 1);
  assert.equal(c.data[0][0], cueKey);
  assert.notEqual(c.data[0][1], companion);
  assert.deepEqual(tiers(cueKey), ['estimated', 'none']);
  assert.deepEqual(c.cue.layers[0].filter, ['==', ['get', 'tier'], 'none']);
  assert.deepEqual(c.cue.layers[1].filter, ['==', ['get', 'tier'], 'none'], 'M37: the label never names an estimated area');
  assert.equal(c.cueBefore, 'mpa-fill');
  assert.equal(view.shown, true);
  // STYLE GAP 1: the key's class list is the loaded file's own classes; before the file loads it is unknown (null).
  assert.deepEqual([...view.carried].sort(), ['estimated', 'none']);
  // M37: the label follows the page language without a second cue source.
  const {language, prepareCatalogue} = await import('../web/i18n.ts');
  await prepareCatalogue('es');
  const was = language.peek();
  t.after(() => { language.value = was; });
  language.value = 'es';
  assert.equal(c.cue.layers[1].layout['text-field'], 'sin levantamiento');
  assert.deepEqual(Object.keys(c.cue.sources), [cueKey]);
  assert.deepEqual(c.errors, []);
});
