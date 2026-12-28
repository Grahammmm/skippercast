// SC2037-15: mount the actual sheet with a synthetic signed-in API and rule registry.
import assert from 'node:assert/strict';
import util from 'node:util';
import {readFile, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import test, {after} from 'node:test';
import {build} from 'esbuild';
import {rendererPlugins} from './helpers/esbuild-url.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/regulations/fe61-v1.json', import.meta.url)));
const region = {...fixture.region, species: ['reef', 'salmon']};
const NOW = Date.parse('2026-10-12T18:00:00Z'), HOUR = 3600000;
const COPY = 'regions/morro-bay/regulations-startup.json';
const DAILY = '/api/daily?region=morro-bay&part=regulations';
const NOTICE = 'Rules could not be loaded. Check the official rules before each trip.';
const CHECK = /Check the official rules before this trip/;
const LEGAL = 'Not legal advice; check the official page.';
const trip = (id, date, targets, extra) => ({id, date, targets, region: region.id, point: region.forecast_points[0].id,
  species: 'lingcod', start_hour: 7, end_hour: 13, wind_limit: 15, gust_limit: 20, sea_limit: 4, enabled: 1, ...extra});
function registry(age = 0, status = 'reviewed') {
  const d = structuredClone(fixture.regulations);
  d.reviewed_at = new Date(NOW - 72 * HOUR).toISOString();
  d.rules_review_status = status;
  for (const [id, s] of Object.entries(d.sources)) {
    s.approved_content_sha256 = 'a'.repeat(64);
    d.checks[id] = {url: s.url, normalization: s.normalization, status: 'unchanged', source_status: 'ok',
      content_sha256: s.approved_content_sha256, data_retrieved_at: new Date(NOW - age * HOUR).toISOString()};
  }
  for (const id of ['lingcod', 'rockfish', 'salmon']) d.species[id].windows = [{start: '2026-10-10', end: '2026-10-13'}];
  return d;
}

const dir = await mkdtemp(join(tmpdir(), 'trip-rules-')), out = join(dir, 'sheet.mjs');
after(() => rm(dir, {recursive: true, force: true}));
await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
  export {TripAlerts} from './web/app/TripAlerts.tsx';
  export {regsData, resetRegs} from './web/regs.ts';
  export {render, h} from 'preact'; export {act} from 'preact/test-utils';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, jsx: 'automatic', jsxImportSource: 'preact', plugins: rendererPlugins});
const {TripAlerts, render, h, act, regsData, resetRegs} = await import(pathToFileURL(out).href);

// Small DOM for Preact mounting (including effects and link attributes), as in test_regs_retry.mjs.
class Node {
  constructor(type, name, data = '') { Object.assign(this, {nodeType: type, localName: name, data, childNodes: [], parentNode: null, style: {}, attrs: {}}); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
  get textContent() { return this.nodeType === 3 ? this.data : this.childNodes.map(c => c.textContent).join(''); }
  remove() { this.parentNode?.removeChild(this); }
  removeChild(c) { this.childNodes.splice(this.childNodes.indexOf(c), 1); c.parentNode = null; return c; }
  insertBefore(c, ref) { c.remove(); const i = ref ? this.childNodes.indexOf(ref) : -1; this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c); c.parentNode = this; return c; }
  appendChild(c) { return this.insertBefore(c, null); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners ??= {})[type] = fn; } removeEventListener() {}
  closest() { return this; } // the sheet stands in an open dialog
}
const all = (node, pred) => [...(pred(node) ? [node] : []), ...node.childNodes.flatMap(c => all(c, pred))];
const rows = root => all(root, n => n.localName === 'p' && n.attrs['data-status']);
const matches = (root, copy) => root.textContent.split(copy).length - 1;
async function until(ready) {
  for (let i = 0; i < 30 && !ready(); i++) await act(() => setImmediate());
  assert.ok(ready(), 'sheet reached expected state');
}
async function sheet(t, trips, copy) {
  t.mock.timers.enable({apis: ['Date'], now: NOW});
  regsData.value = null; resetRegs();
  const root = new Node(1, 'div'), urls = [], posts = [], answer = {post: () => Response.json({ok: true})};
  const original = globalThis.document;
  globalThis.document = {createElement: n => new Node(1, n), createElementNS: (_, n) => new Node(1, n), createTextNode: s => new Node(3, '#text', s)};
  t.after(async () => { await act(() => render(null, root)); if (original) globalThis.document = original; else delete globalThis.document; });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    urls.push(url);
    switch (url) {
      case '/api/session': return Response.json({signedIn: true});
      case 'regions/morro-bay/region.json': return Response.json(region);
      case '/api/trips':
        if (init?.method === 'POST') { posts.push(JSON.parse(init.body)); return answer.post(); }
        return Response.json({trips, events: []});
      case '/api/comfort': return Response.json({feedback: []});
      case COPY: return copy;
      default: return new Response(null, {status: 404});
    }
  });
  const draw = target => act(() => render(h(TripAlerts, {regionId: region.id, target}), root));
  await draw(null);
  return {root, urls, draw, posts, answer};
}

test('three upcoming trips share one registry read, and each date drives its own season reading', async t => {
  const {root, urls, draw} = await sheet(t, [trip('reef', '2026-10-13', ['reef', 'lingcod']),
    trip('closed', '2026-10-14'), trip('unknown', '2026-10-15', ['no-profile']), trip('past', '2026-10-11')], Response.json(registry()));
  await until(() => rows(root).length === 4);
  const [lingcod, rockfish, closed, unknown] = rows(root);
  assert.match(lingcod.textContent, /Lingcod · Open .*Verified Oct 12.*Checked today/);
  assert.match(rockfish.textContent, /Rockfish \/ rock cod · Open /);
  const links = all(lingcod, n => n.localName === 'a');
  assert.equal(links.length, 1);
  assert.equal(links[0].attrs.href, fixture.regulations.sources['rules-central'].url);
  assert.match(closed.textContent, /Lingcod · Closed Closed on Wed 14 Oct/);
  assert.doesNotMatch(closed.textContent, /\bOpen\b/);
  assert.match(unknown.textContent, CHECK);
  assert.equal(unknown.attrs['data-status'], 'unknown');
  assert.equal(matches(root, LEGAL), 1);
  assert.equal(rows(all(root, n => n.localName === 'article')[0]).length, 0, 'past trip stays unchanged');
  await draw('reef');
  assert.equal(urls.filter(url => url === COPY).length, 1);
  assert.equal(urls.filter(url => url === DAILY).length, 1);
});

test('an overnight trip shows the stricter of its two days', async t => {
  const night = {travel_mode: 'boat', start_hour: 20, end_hour: 5};
  const {root} = await sheet(t, [trip('last', '2026-10-13', ['lingcod'], night), trip('open', '2026-10-12', ['lingcod'], night), trip('first', '2026-10-13', ['lingcod'])], Response.json(registry()));
  await until(() => rows(root).length === 3);
  const seen = rows(root).map(row => row.textContent);
  assert.equal(seen.filter(text => /Lingcod · Closed Closed on Wed 14 Oct/.test(text)).length, 1, 'back on a day the season is closed');
  assert.equal(seen.filter(text => /Lingcod · Open /.test(text)).length, 2, 'both days open, and a day trip on the last open day');
});

for (const [name, age, status, other] of [['Stale', 50], ['Overdue', 30], ['Unreviewed', 0, 'draft'], ['Another region’s', 0, 'reviewed', 'different']]) {
  test(`${name} rules never label a trip open`, async t => {
    const {root} = await sheet(t, [trip('a', '2026-10-13', ['lingcod'], other ? {region: other} : {})], Response.json(registry(age, status)));
    await until(() => rows(root).length === 1);
    const [reading] = rows(root);
    assert.match(reading.textContent, CHECK);
    assert.equal(reading.attrs['data-status'], 'unknown');
    assert.doesNotMatch(reading.textContent, /· Open\b|Verified/);
    assert.equal(all(reading, n => n.localName === 'a').length, 1);
  });
}

test('pending rules are quiet; a failed load says so once for the sheet, not per trip', async t => {
  const pending = Promise.withResolvers();
  const {root, urls, draw} = await sheet(t, [trip('a', '2026-10-13', ['reef']), trip('b', '2026-10-14')], pending.promise);
  await until(() => urls.includes(COPY));
  assert.match(root.textContent, /Add to calendar/);
  assert.equal(matches(root, NOTICE), 0);
  assert.equal(rows(root).length, 0);
  pending.resolve(new Response(null, {status: 503}));
  await until(() => matches(root, NOTICE) > 0);
  assert.equal(matches(root, NOTICE), 1);
  assert.ok(root.textContent.indexOf(NOTICE) < root.textContent.indexOf('Add to calendar'));
  assert.equal(rows(root).length, 0);
  await draw('salmon');
  assert.equal(urls.filter(url => url === COPY).length, 1, 'a failed read is not retried on sheet rerender');
});

// SCB2222-12 (form-input-labels-and-autofill R4), K-07. Contract: while a form problem is the current status, its own field carries aria-invalid and
// aria-describedby pointing at the one rendered message, under that field; any bug that leaves it unmarked, marks another field or a request failure, or leaves the
// mark after a correction, fails here.
const GUST = 'The gust limit cannot be lower than the wind limit.';
const DATE_PROBLEM = 'Choose a date from today to 90 days ahead.';
const named = (root, name) => {
  const n = all(root, c => c.attrs.name === name)[0];
  assert.ok(n, `control ${name} is rendered`);
  if (!('value' in n)) {
    const first = () => n.localName === 'select' ? (all(n, o => o.localName === 'option')[0]?.attrs.value ?? '') : (n.attrs.defaultValue ?? '');
    let value = first();
    Object.defineProperties(n, {
      name: {value: name},
      value: {get: () => value, set: v => { value = String(v); }},
      validity: {get: () => { const v = Number(value); return {valid: value !== '' && (n.attrs.type !== 'number' || (v >= Number(n.attrs.min) && v <= Number(n.attrs.max) && Number.isInteger(v / Number(n.attrs.step ?? 1))))}; }},
    });
  }
  return n;
};
async function form(t, root) {
  const f = all(root, n => n.attrs.id === 'save-alert')[0];
  assert.ok(f, 'the signed-in form is rendered');
  f.elements = {namedItem: name => named(f, name)};
  const Real = globalThis.FormData;
  globalThis.FormData = class { constructor(source) { this.source = source; } get(name) { return named(this.source, name).value; } };
  t.after(() => { globalThis.FormData = Real; });
  const fire = (type, target) => act(() => f.listeners[type].call(f, {type, target, currentTarget: f, preventDefault() {}}));
  return {
    submit: () => fire('submit', f),
    edit: (name, value) => { const c = named(f, name); c.value = value; return fire('input', c); },
    hours: () => ['start_hour', 'end_hour'].map(name => named(f, name)),
    status: () => all(root, n => n.attrs.id === 'alert-status')[0],
    problem: () => all(root, n => n.attrs.id === 'trip-problem')[0],
  };
}
const FIELDS = ['point', 'date', 'start_hour', 'end_hour', 'wind_limit', 'gust_limit', 'sea_limit'];
function assertMarked(ui, root, field, message) {
  assert.equal(ui.status().textContent, field ? '' : message, 'a request is answered in the general status, a problem is not');
  if (field) assert.equal(ui.problem().textContent, message, 'the message, once, under its field');
  for (const name of FIELDS) {
    const {attrs} = named(root, name);
    assert.equal(attrs['aria-invalid'], name === field ? 'true' : undefined, name);
    if (name === field) assert.equal(attrs['aria-describedby'], 'trip-problem', `${name} is described by the message`);
  }
}
async function ready(t) {
  globalThis.requestAnimationFrame ??= () => 0;
  const page = await sheet(t, [], Response.json(registry()));
  await until(() => all(page.root, n => n.attrs.id === 'save-alert').length === 1);
  const ui = await form(t, page.root);
  assert.equal(all(page.root, n => n.attrs.name === 'wind_limit').length, 0, 'how they go comes first');
  await ui.edit('travel_mode', 'boat'); await ui.edit('launch_point', 'port-san-luis-launch'); await ui.edit('point', region.forecast_points[0].id);
  return {...page, ui};
}

test('trip_problem_marks_its_own_field: a gust limit under the wind limit is refused before any request, and hours that run overnight are not a problem', async t => {
  const {root, posts, ui} = await ready(t);
  await ui.edit('start_hour', '9'); await ui.edit('end_hour', '5');
  await ui.edit('wind_limit', '12'); await ui.edit('gust_limit', '8');
  await ui.submit();
  assertMarked(ui, root, 'gust_limit', GUST); assert.equal(posts.length, 0);
  // Not a correction: another field, and a gust that is still too low.
  await ui.edit('sea_limit', '4'); await ui.edit('gust_limit', '11'); assertMarked(ui, root, 'gust_limit', GUST);
  // Correction through the gust, then through the wind; nothing is sent.
  await ui.edit('gust_limit', '12'); assertMarked(ui, root, null, '');
  await ui.edit('gust_limit', '8'); await ui.submit(); await ui.edit('wind_limit', ''); assertMarked(ui, root, null, '');
  assert.equal(posts.length, 0);
});

test('trip_problem_and_request_failure_are_distinct: the first problem from the top wins, and a request failure marks no field', async t => {
  const {root, posts, answer, ui} = await ready(t);
  await ui.edit('wind_limit', '12'); await ui.edit('gust_limit', '8'); await ui.edit('date', '2026-01-01');
  await ui.submit(); assertMarked(ui, root, 'date', DATE_PROBLEM); assert.equal(posts.length, 0);
  await ui.edit('date', '2026-10-14'); await ui.edit('gust_limit', '');
  answer.post = () => Response.json({error: 'The server refused this alert.'}, {status: 500});
  await ui.submit(); await until(() => ui.status().textContent === 'The server refused this alert.');
  assert.equal(posts.length, 1); assertMarked(ui, root, null, 'The server refused this alert.');
  answer.post = () => Response.json({id: 'saved'}); await ui.submit(); await until(() => posts.length === 2);
  assert.deepEqual([posts[1].travel_mode, posts[1].wind_limit, posts[1].gust_limit, posts[1].sea_limit, posts[1].launch_point], ['boat', 12, null, null, 'port-san-luis-launch']);
});
