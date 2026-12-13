// RF2345-16: a Save for offline that begins while its region's Chart publication metadata is pending requests nothing until it settles,
// then saves only the listed optional files. The real v2Pack runs inside the real dist savePack; Cache Storage and fetch are in-memory stubs
// (no network, no timers), and any request the test did not plan throws.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createTripRuntime, v2Pack} from '../web/trip-runtime.ts';
import {region} from '../web/state.ts';
import {publishedChartFiles} from '../web/chart-files.ts';
import {getRegion} from '../dist/region.js';
import {savePack} from '../dist/offline-pack.js';
import {paired, pointer, v2Fixture} from './helpers/paired-contours.mjs';
import {PACK_META} from '../dist/offline-core.js';

const ORIGIN = 'https://s.test', PAGE = ORIGIN + '/map', ID = getRegion().id, OLD_PACK = `sc-pack-${ID}-1`;
const SIDE = ['shoreline.geojson', 'shoreline-overview.geojson', 'land-water.json', 'land-water-lines.json', 'depth-contours.geojson', 'depth-contours-overview.geojson'];
const sideUrl = name => `${ORIGIN}/regions/${encodeURIComponent(ID)}/${name}`;
const POINTER = `${ORIGIN}/catalog/relief/${encodeURIComponent(ID)}.json`;
const REFERENCES = ['depth-reference.geojson', 'depth-reference-overview.geojson'];
const sideOf = url => [...SIDE, ...REFERENCES].find(n => url === sideUrl(n));
const publish = (region, files, pending, reference) => { publishedChartFiles.value = region === null ? null : {region, files, reference, ...pending ? {pending: true} : {}}; };
const PRE = {build: 'b1', v2: {assets: ['/assets/app.js'], static: []}};

class FakeCache {
  constructor() { this.map = new Map(); this.headers = new Map(); }
  async put(k, r) {
    const key = String(k?.url ?? k);
    if (this.failCommit && key === PACK_META) throw new Error('quota at commit');
    this.map.set(key, Buffer.from(await r.arrayBuffer()));
    this.headers.set(key, new Headers(r.headers));
  }
  async match(k) {
    const key = String(k?.url ?? k), e = this.map.get(key);
    return e && new Response(e, {headers: this.headers.get(key)});
  }
  async keys() { return [...this.map.keys()].map(url => ({url})); }
}
class FakeCaches {
  constructor() { this.map = new Map(); }
  async open(name) {
    if (!this.map.has(name)) this.map.set(name, Object.assign(new FakeCache(), {failCommit: this.failCommit}));
    return this.map.get(name);
  }
  async keys() { return [...this.map.keys()]; }
  async has(name) { return this.map.has(name); }
  async delete(name) { return this.map.delete(name); }
}

/** Start one real savePack + v2Pack. Returns the pending outcome, every request seen, and `release` for a held /precache.json answer. */
async function start({initial, hold = false, answers = {}, config = {id: ID}, prior, recent = [], oldV2, cold = false, runtime = false, failCommit} = {}) {
  const saved = {caches: globalThis.caches, location: globalThis.location, document: globalThis.document, fetch: globalThis.fetch};
  const had = Object.fromEntries(Object.keys(saved).map(k => [k, k in globalThis]));
  const caches = new FakeCaches(), controller = new AbortController(), seen = [];
  let inMore = false;   // savePack's own region-data reads before `more` are not the pack's files
  let release, begin; const started = new Promise(r => { begin = r; });   // `started`: v2Pack has been called and is now waiting
  const gate = new Promise(r => { release = r; });
  for (const url of recent) await (await caches.open('sc-data')).put(url, new Response('stale chart', {
    headers: {'X-SC-Saved-At': '2026-10-20T00:00:00Z'},
  }));
  if (!cold) await (await caches.open(OLD_PACK)).put(PACK_META, new Response('{"old":true}'));
  if (oldV2) await (await caches.open(OLD_PACK)).put(PACK_META, Response.json({
    schema_version: 1, region_id: ID, saved_at: '2026-10-19T00:00:00Z', v2: oldV2,
  }));
  if (prior) await (await caches.open(OLD_PACK)).put(PACK_META, Response.json({
    schema_version: 1, region_id: ID, saved_at: '2026-10-19T00:00:00Z', v2: {chart_generation: prior.generation, chart_pair: prior},
  }));
  publish(...initial);
  caches.failCommit = failCommit;
  Object.assign(globalThis, {caches, location: new URL(PAGE), document: {getElementById: () => null}});
  globalThis.fetch = async input => {
    const url = new URL(String(input?.url ?? input), ORIGIN + '/').href, path = new URL(url).pathname;
    if (inMore) seen.push(url);
    if (url === ORIGIN + '/regions/index.json') return Response.json({regions: [{id: ID, config: `regions/${ID}/region.json`}]});
    if (url === `${ORIGIN}/regions/${ID}/region.json`) return Response.json(config);
    if (path === '/precache.json') { if (runtime) begin(); if (hold) await gate; return Response.json(PRE); }
    if (url === POINTER) return answers.pointer === 404 ? new Response('no', {status: 404}) : Response.json(answers.pointer ?? {id: ID});
    if (sideOf(url)) { const a = answers[sideOf(url)]; if (a === 404) return new Response('no', {status: 404}); if (a === 'throw') throw new TypeError('transport'); if (a) return Response.json(a); return new Response('body of ' + sideOf(url)); }
    if (['/map', '/assets/app.js'].includes(path)) return new Response('shell ' + path);
    throw new TypeError('unplanned request ' + url);
  };
  const save = runtime
    ? createTripRuntime({v1Region: async () => ({getRegion}), registerOffline() {}, sessionStart: 0}).savePack(ID, controller.signal, () => {})
    : savePack({signal: controller.signal, sessionStart: 0,
      more: extras => { inMore = true; begin(); return v2Pack(extras, ID, getRegion().bounds, {id: ID, center: [35.37, -120.86]}); }});
  const outcome = save.then(meta => ({meta}), error => ({error}));
  const finish = async () => { const r = await outcome; for (const k of Object.keys(saved)) if (had[k]) globalThis[k] = saved[k]; else Reflect.deleteProperty(globalThis, k); return r; };
  const stored = () => { const [name] = [...caches.map.keys()].filter(n => n.startsWith('sc-pack-') && n !== OLD_PACK); return name ? [...caches.map.get(name).map.keys()] : []; };
  return {started, controller, seen, release, finish, caches, stored, sides: () => seen.map(sideOf).filter(Boolean)};
}
const tick = () => new Promise(r => setImmediate(r));
const oldKept = r => [...r.caches.map.keys()].join() === OLD_PACK && r.caches.map.get(OLD_PACK).map.has(PACK_META);
test.afterEach(() => publish(null));

test('both the ready and pending chart lists survive a region change during the shell read', async () => {
  const files = [...SIDE.slice(-2), ...REFERENCES];
  for (const pending of [false, true]) {
    for (const missing of [undefined, REFERENCES[0], 'pointer']) {
      const offered = [...files];
      const run = await start({initial: [ID, pending ? null : offered, pending], hold: true,
        answers: missing ? {[missing]: 404} : {}});
      await run.started;
      if (pending) publish(ID, offered);
      await tick();
      const shellAsked = run.seen.includes(ORIGIN + '/precache.json');
      offered.splice(0);
      publish('other', SIDE);
      run.release();
      const r = await run.finish();
      assert.equal(r.error, undefined);
      assert.ok(shellAsked);
      assert.deepEqual(run.sides(), files, 'only the original four files');
      assert.deepEqual(run.seen.filter(u => u.includes('/catalog/relief/')), [POINTER]);
      assert.equal(run.stored().includes(POINTER), missing !== 'pointer');
      assert.equal(r.meta.v2.missing.includes(POINTER), missing === 'pointer');
      assert.deepEqual(r.meta.v2.missing.filter(sideOf), missing === REFERENCES[0] ? [sideUrl(missing)] : []);
      for (const name of files) assert.equal(run.stored().includes(sideUrl(name)), name !== missing, name);
    }
  }
});

function publication() {
  const {m, ft, ptr, pins} = paired();
  const [full, light] = SIDE.slice(-2);
  return {pins, answers: {pointer: ptr, [full]: m, [light]: {...m, features: []},
    [REFERENCES[0]]: ft, [REFERENCES[1]]: {...ft, features: []}}};
}

// A genuine retirement carries the earlier chart's generation and style.
function retirement(generation) {
  const ptr = pointer('v1-no-contours');
  ptr.previous = {...pointer('v1_1-prev-v1').previous, generation};
  return ptr;
}

for (const scenario of ['old list', 'failed read', 'unknown', 'failed commit', 'changed visit', 'newer list']) {
  test(`only a committed chart can refresh the open visit: ${scenario}`, async t => {
    t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
    const before = region.peek();
    region.value = ID;
    t.after(() => { region.value = before; });
    const {pins, answers} = publication(), old = SIDE.slice(-2), pair = [...old, ...REFERENCES];
    const initial = scenario === 'failed read' ? [ID, pair, false, pins] : [ID, scenario === 'unknown' ? null : old];
    const config = {id: ID, chart_files: pair, contour_reference: pins};
    const run = await start({initial, config, answers, hold: true, runtime: true, failCommit: scenario === 'failed commit'});
    await run.started;
    if (scenario === 'changed visit') { publish('other', []); publish(ID, old); }
    if (scenario === 'newer list') publish(ID, null, true);
    const announced = publishedChartFiles.peek();
    run.release();
    const {meta, error} = await run.finish();
    if (scenario === 'failed commit') {
      assert.match(error.message, /quota at commit/);
      assert.ok(oldKept(run));
    } else {
      assert.equal(error, undefined);
      assert.equal(meta.v2.chart_generation, pins.generation);
    }
    const current = publishedChartFiles.peek();
    if (['failed commit', 'changed visit', 'newer list'].includes(scenario)) return assert.equal(current, announced);
    const {saved, ...list} = current;
    assert.deepEqual(list, {region: ID, files: pair, reference: pins});
    assert.notEqual(current.reference, announced.reference, 'retry a rejected read even when the pins match');
    assert.deepEqual(saved.pins, pins);
    for (const leaf of pair) assert.deepEqual(await (await saved.read(leaf)).json(), answers[leaf]);
    for (const leaf of ['region.json', 'other', '../depth-contours.geojson']) assert.equal(await saved.read(leaf), undefined);
  });
}

test('the saved region.json controls the offer across both release and rollback in the same tab', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
  const old = SIDE.slice(-2), pair = [...old, ...REFERENCES];
  const {pins, answers} = publication();
  for (const [initial, files] of [[old, pair], [pair, []]]) {
    const config = {id: ID, chart_files: files, ...files === pair ? {contour_reference: pins} : {}};
    const run = await start({initial: [ID, initial, false, initial === pair ? pins : undefined], config,
      answers: files === pair ? answers : {pointer: retirement(pins.generation)}});
    const r = await run.finish();
    assert.equal(r.error, undefined);
    assert.equal(r.meta.v2.chart_generation, files === pair ? pins.generation : undefined);
    assert.deepEqual(r.meta.v2.chart_pair, files === pair ? pins : undefined);
    assert.deepEqual(run.sides(), files);
    assert.equal(run.stored().includes(POINTER), files === pair);
    for (const name of pair) assert.equal(run.stored().includes(sideUrl(name)), files.includes(name));
  }
  for (const config of [{id: 'other', chart_files: old}, {id: ID, chart_files: pair}]) {
    const run = await start({initial: [ID, old], config});
    const r = await run.finish();
    assert.ok(r.error && oldKept(run));
    assert.deepEqual(run.sides(), []);
  }
});

for (const open of ['paired', 'old', 'pending']) {
  test(`rollback to two files requires the exact preceding chart and cold pointer: ${open} tab`, async t => {
    t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
    const old = SIDE.slice(-2), pair = [...old, ...REFERENCES];
    for (const fault of ['region only', 'pointer', 'missing', 'held', ...old, 'one file', 'unlisted', null]) {
      const {pins, answers} = publication();
      const files = fault === 'one file' ? [old[0]] : fault === 'unlisted' ? undefined : old;
      const config = {id: ID, chart_files: files};
      if (fault !== 'region only') {
        for (const [i, k] of old.entries()) if (fault !== k) answers[k] = answers[REFERENCES[i]];
        if (fault !== 'pointer') answers.pointer = pointer('v1');
        if (fault === 'missing') answers.pointer = 404;
        if (fault === 'held') answers.pointer.publication_held = true;
      }
      const initial = open === 'old' ? [ID, old] : open === 'pending' ? [ID, null, true] : [ID, pair, false, pins];
      const run = await start({initial, config, answers, prior: open === 'old' ? pins : undefined});
      if (open === 'pending') { await run.started; publish(ID, pair, false, pins); }
      const r = await run.finish();
      if (fault) {
        assert.ok(r.error && oldKept(run), fault);
        assert.deepEqual(run.stored(), []);
      } else {
        assert.equal(r.error, undefined);
        assert.equal(r.meta.v2.chart_generation, pins.previous_generation);
        assert.deepEqual(r.meta.v2.chart_pair, pins);
        assert.deepEqual(run.sides(), old);
        assert.ok(run.stored().includes(POINTER));
      }
    }
  });
}

test('a first unpaired kit save includes its own eligibility pointer, with no help from recent data', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
  const {m, ft, ptr} = paired(), files = SIDE.slice(-2);
  const config = {id: ID, chart_files: files};
  for (const [doc, anchor] of [[ft, pointer('v1')], [ft, ptr], [m, pointer('v1')], [v2Fixture(), null]]) {
    const answers = {pointer: anchor, [files[0]]: doc, [files[1]]: {...doc, features: []}};
    const run = await start({cold: true, initial: [ID, files], config, answers});
    const r = await run.finish();
    assert.equal(r.error, undefined);
    assert.deepEqual(run.sides(), files);
    assert.equal(run.stored().includes(POINTER), !!anchor);
    assert.equal(run.seen.filter(url => url === POINTER).length, Number(!!anchor));
    assert.equal(r.meta.v2.chart_generation, anchor?.generation);
    assert.equal(r.meta.v2.chart_set, anchor ? doc.provenance.set : undefined);
    assert.equal(r.meta.v2.chart_pair, undefined);
  }
});

test('absent or unreadable listed charts are not a legacy set on first save or first upgrade', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
  const files = SIDE.slice(-2);
  for (const cold of [true, false]) for (const lost of [404, 'throw', {}, {provenance: {set: 'unknown'}}]) {
    const answers = Object.fromEntries(files.map(name => [name, lost]));
    const run = await start({initial: [ID, files], config: {id: ID, chart_files: files}, answers, cold});
    const result = await run.finish();
    assert.match(String(result.error), /depth charts/);
    assert.deepEqual(run.stored(), []);
    assert.ok(cold || oldKept(run));
  }
});

test('an old two-file region list cannot commit replacement metres alone on an empty device', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
  const {answers} = publication(), old = SIDE.slice(-2);
  for (const chart_files of [old, undefined]) {
    const run = await start({cold: true, initial: [ID, old], config: {id: ID, chart_files}, answers});
    const r = await run.finish();
    assert.ok(r.error);
    assert.deepEqual(await run.caches.keys(), []);
    assert.deepEqual(run.sides(), old);
  }
});

test('one listed kit form cannot replace both forms or become a first save', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
  const {ft} = paired(), ptr = pointer('v1');
  for (const name of SIDE.slice(-2)) for (const cold of [true, false]) {
    const oldV2 = cold ? undefined : {chart_generation: ptr.generation, chart_set: 'ft-v3'};
    const run = await start({cold, oldV2, initial: [ID, [name]], config: {id: ID, chart_files: [name]},
      answers: {pointer: ptr, [name]: ft}});
    const r = await run.finish();
    assert.ok(r.error && (cold || oldKept(run)));
    assert.deepEqual(run.stored(), []);
    assert.deepEqual(run.sides(), [name]);
  }
});

test('inconsistent or ineligible kit charts never replace the saved trip before its first paired upgrade', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
  const files = SIDE.slice(-2), config = {id: ID, chart_files: files};
  for (const fault of ['units changed', 'missing', 'held', 'wrong region', 'wrong style', 'wrong sources', 'mixed', ...files, 'expired']) {
    const {m, ft, ptr} = paired(), old = pointer('v1');
    const answers = {pointer: pointer('v1'), [files[0]]: ft, [files[1]]: {...ft, features: []}};
    if (fault === 'units changed') Object.assign(answers, {pointer: ptr, [files[0]]: m, [files[1]]: {...m, features: []}});
    else if (fault === 'missing') answers.pointer = 404;
    else if (fault === 'held') answers.pointer.publication_held = true;
    else if (fault === 'wrong region') answers.pointer.region = 'elsewhere';
    else if (fault === 'wrong style') answers.pointer.style.contours = 'c'.repeat(64);
    else if (fault === 'wrong sources') answers.pointer.sources[0].id = 'unrelated';
    else if (fault === 'mixed') answers[files[1]] = {...m, features: []};
    else if (fault === 'expired') t.mock.timers.setTime(Date.parse('2029-01-01'));
    else answers[fault] = 404;
    const run = await start({initial: [ID, files], config, answers,
      oldV2: {chart_generation: old.generation, chart_set: 'ft-v3'}});
    const r = await run.finish();
    assert.ok(r.error && oldKept(run), fault);
    assert.deepEqual(run.stored(), []);
  }
});

test('an ineligible paired refresh preserves the last committed offline pack', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
  const files = [...SIDE.slice(-2), ...REFERENCES];
  for (const fault of ['generation', 'held', 'missing', ...files, 'expired']) {
    const {pins, answers} = publication();
    const config = {id: ID, chart_files: files, contour_reference: pins};
    if (fault === 'generation') answers.pointer.generation = pins.previous_generation;
    else if (fault === 'held') answers.pointer.previous.publication_held = true;
    else if (fault === 'missing') answers.pointer = 404;
    else if (fault === 'expired') t.mock.timers.setTime(Date.parse('2029-01-01'));
    else answers[fault] = {...answers[fault], stale: true};
    const run = await start({initial: [ID, files], config, answers});
    const r = await run.finish();
    assert.ok(r.error && oldKept(run), fault);
    assert.deepEqual(run.stored(), [], fault);
  }
});

test('a rollback and an explicit empty list do not inherit unlisted files from the session', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
  const old = SIDE.slice(-2), pair = [...old, ...REFERENCES];
  const {pins, answers} = publication();
  answers.pointer = pointer('v1');
  old.forEach((name, i) => { answers[name] = answers[REFERENCES[i]]; });
  const recent = [...pair.map(sideUrl), POINTER, sideUrl(REFERENCES[0]) + '?v=stale'];
  for (const files of [[], old]) {
    const config = {id: ID, chart_files: files};
    const run = await start({initial: [ID, pair, false, pins], config, recent,
      answers: files.length ? answers : {pointer: retirement(pins.generation)}});
    const r = await run.finish();
    assert.equal(r.error, undefined);
    const wanted = files.length ? [...old.map(sideUrl), POINTER] : [];
    assert.deepEqual(recent.filter(url => run.stored().includes(url)), wanted);
  }
});

test('a first save cannot turn a listed chart into an empty pack on a stale 200', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
  const {pins} = paired(), old = SIDE.slice(-2);
  const pair = [...old, ...REFERENCES];
  for (const opened of [old, pair, []]) for (const files of [[], ['shoreline.geojson']]) {
    for (const withdrawn of [false, true]) {
      const config = {id: ID, chart_files: files};
      const ptr = withdrawn ? retirement(opened === pair ? pins.generation : pins.previous_generation) : pointer('v1');
      const run = await start({initial: [ID, opened, false, opened === pair ? pins : undefined], config, cold: true, answers: {pointer: ptr}});
      const result = await run.finish();
      if (opened.length && !withdrawn) {
        assert.ok(result.error, 'do not report success with zero depth files');
        assert.equal(run.caches.map.has(OLD_PACK), false);
        assert.deepEqual(run.stored(), []);
      } else assert.equal(result.error, undefined);
      assert.equal(run.seen.includes(POINTER), !!opened.length);
      assert.equal(run.stored().includes(POINTER), false);
      assert.deepEqual(run.sides(), files, 'never fetch unlisted charts');
    }
  }
});

test('a historical empty or shoreline-only list cannot silently remove a checked offline chart', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-20')});
  const {pins} = paired(), old = {chart_generation: pins.generation};
  for (const meta of [{...old, chart_pair: pins}, {...old, chart_set: 'ft-v3'}]) {
    for (const files of [[], ['shoreline.geojson']]) {
      const config = {id: ID, chart_files: files};
      for (const fault of ['stale list', 'missing', 'unrelated', 'held', 'wrong region', 'private', null]) {
        const ptr = fault === 'stale list' ? pointer('v1_1-prev-v1')
          : retirement(fault === 'unrelated' ? pins.previous_generation : old.chart_generation);
        if (fault === 'held') ptr.publication_held = true;
        if (fault === 'wrong region') ptr.region = 'elsewhere';
        if (fault === 'private') ptr.private = true;
        const run = await start({initial: [ID, files], config, oldV2: meta, answers: {pointer: fault === 'missing' ? 404 : ptr}});
        const result = await run.finish();
        if (fault) {
          assert.ok(result.error && oldKept(run), fault);
          assert.deepEqual(run.stored(), []);
        } else {
          assert.equal(result.error, undefined);
          assert.equal(result.meta.v2.chart_generation, undefined);
          assert.deepEqual(run.sides(), files);
          assert.equal(run.stored().includes(POINTER), false);
        }
      }
    }
  }
});

test('pending_omitted_never_stores_side_files: nothing is requested while pending; an empty settled list requests none of the six', async () => {
  const run = await start({initial: [ID, null, true]});
  await run.started; await tick();
  assert.deepEqual(run.seen, [], 'no request, no store while the list is pending');
  publish(ID, []);
  const r = await run.finish();
  assert.equal(r.error, undefined, String(r.error));
  assert.deepEqual(run.sides(), [], 'no side file requested');
  assert.deepEqual(r.meta.v2.missing.filter(sideOf), [], 'no false missing entries');
  assert.ok(run.stored().includes(PAGE) && run.stored().includes(ORIGIN + '/assets/app.js'), 'the mandatory shell saved');
});

test('pending_listed_uses_settled_snapshot: exactly the captured subset is saved, in order, even if the global list changes mid-save', async () => {
  const run = await start({initial: [ID, null, true], hold: true});
  await run.started;
  publish(ID, ['land-water.json', 'shoreline.geojson', 'LAND-WATER-LINES.JSON', 'poster.svg', 'shoreline.geojson']);
  await tick();
  publish(ID, SIDE);   // another list arrives while the precache answer is held
  run.release();
  const r = await run.finish();
  assert.equal(r.error, undefined, String(r.error));
  assert.deepEqual(run.sides(), ['shoreline.geojson', 'land-water.json'], 'only the snapshot, in pack order, wrong-case/unknown/repeated names ignored');
  assert.deepEqual(r.meta.v2.missing.filter(sideOf), []);
});

test('pending_unknown_keeps_fail_open: a settled files:null admits all six; a listed 404 or throw is an optional miss; other callers are unchanged', async () => {
  let run = await start({initial: [ID, null, true], answers: {'land-water.json': 404, 'shoreline.geojson': 'throw'}});
  await run.started; publish(ID, null);
  let r = await run.finish();
  assert.equal(r.error, undefined, String(r.error));
  assert.deepEqual(run.sides(), SIDE, 'all six requested');
  assert.deepEqual(r.meta.v2.missing.filter(sideOf).sort(), ['land-water.json', 'shoreline.geojson'].map(sideUrl).sort());
  run = await start({initial: [null]});                       // unknown at the start
  r = await run.finish(); assert.equal(r.error, undefined); assert.deepEqual(run.sides(), SIDE);
  run = await start({initial: ['another-region', [], true]}); // another region pending: not this save's gate
  r = await run.finish(); assert.equal(r.error, undefined); assert.deepEqual(run.sides(), SIDE);
  run = await start({initial: [ID, ['land-water.json']]});     // already settled: the shared signal, as before
  r = await run.finish(); assert.equal(r.error, undefined); assert.deepEqual(run.sides(), ['land-water.json']);
});

test('abort_and_supersession_are_terminal: abort, custom reason, another region, null and A->B->A reject promptly and later settling fetches nothing', async () => {
  for (const [label, act, reason] of [
    ['abort while waiting', run => run.controller.abort()],
    ['custom reason', run => run.controller.abort(new Error('custom stop')), 'custom stop'],
    ['another region replaces it', () => publish('another-region', [], true)],
    ['null replaces it', () => publish(null)],
    ['A to B to A', () => { publish('another-region', [], true); publish(ID, [], true); }],
  ]) {
    const run = await start({initial: [ID, null, true]});
    await run.started; act(run);
    const r = await run.finish();
    assert.ok(r.error, `${label}: the save is refused`);
    if (reason) assert.equal(r.error.message, reason);
    publish(ID, []); publish(ID, SIDE); await tick();
    assert.deepEqual(run.seen, [], `${label}: nothing was ever requested, later settling does not revive it`);
    assert.ok(oldKept(run), `${label}: the older pack is untouched`);
  }
  const early = await start({initial: [ID, null, true]});
  await early.started; early.controller.abort();
  const r = await early.finish();
  assert.ok(r.error && early.seen.length === 0 && oldKept(early), 'an already-aborted signal');
});

test('save_rollback_after_wait_cancel: cancelling the pending gate leaves no candidate and the older pack bytes', async () => {
  const run = await start({initial: [ID, null, true]});
  await run.started; run.controller.abort();
  const r = await run.finish();
  assert.ok(r.error);
  assert.deepEqual(run.stored(), [], 'no candidate pack');
  assert.equal(run.caches.map.get(OLD_PACK).map.get(PACK_META).toString(), '{"old":true}');
});
