// AGE-5688 (J328): a Shore or dive trip reopened without a signal keeps the nearshore waves it last downloaded, and its fishing
// score, while that forecast is still valid. Each new copy of the module stands for a page that was closed and opened again.
import test, {after, before, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original, KEY = 'rebuild-a-waves-v1';
let dist, root, edition, places, guide, day, names, copies = 0;
const file = id => pathToFileURL(join(root, edition.staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js')))).href;
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-waves-'));
  root = join(dist, 'client', scope);
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), join(dist, 'server/edition.mjs'));
  await cp(new URL('client' + scope, kit), root, {recursive: true,
    filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
  [day, names] = await Promise.all(['day', 'coast-names'].map(id => import(file(id))));
  [places, guide] = await Promise.all(['places', 'guide'].map(async id => JSON.parse(await readFile(new URL('client' + scope + 'data/' + id + '.json', kit), 'utf8'))));
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const HOUR = 3600, NOW = Date.parse('2026-12-18T14:00:00Z') / 1000, iso = t => new Date(t * 1000).toISOString();
const POINTS = [['SL345', 'Morro Rock', 35.36503, -120.87659], ['SL165', 'Port San Luis', 35.16219, -120.74368], ['SL097', 'Pismo Beach Pier', 35.13593, -120.6609], ['SL400', 'Cayucos Pier', 35.43385, -120.91185]];
/** The public feed: four points this app reads and one it does not, with fields it has no use for. */
const feed = (feet = 2.9, {at = NOW - HOUR, issued = at - HOUR, fetched = at} = {}) => ({schema_version: 1, region_id: 'morro-bay', source_id: 'cdip-mop', generated_at: iso(at), note: 'unused',
  sources: [...POINTS, ['SL999']].map(([id]) => ({id: 'cdip-' + id, issuedAt: iso(issued), kind: 'forecast', outcome: 'ok', url: 'https://example.test/'})),
  nearshore: [...POINTS, ['SL999', 'Elsewhere', 35, -120]].map(([id, name, lat, lon]) => ({id, name, lat, lon, sourceId: 'cdip-' + id, issuedAt: iso(issued), fetchedAt: iso(fetched), areaId: 'central',
    hours: Array.from({length: 20}, (_, i) => ({at: iso(NOW - NOW % (3 * HOUR) + (i - 2) * 3 * HOUR), waveFt: feet, periodS: 10, directionDeg: 225, qualityFlag: 1, secondaryFlag: 0, extra: i}))}))});

let store, clock;
beforeEach(t => {
  store = new Map(); clock = NOW;
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  storage({});
  t.mock.method(Date, 'now', () => clock * 1000);
  t.after(() => prior ? Object.defineProperty(globalThis, 'localStorage', prior) : delete globalThis.localStorage);
});
const storage = change => Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: {getItem: k => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: k => { store.delete(k); }, ...change}});

/** A newly opened page. `answer` is the feed, a status, or 'lost' for no reply. */
async function open(mode = 'Shore', spot) {
  const styleGuide = await import(file('conditions') + '?page=' + ++copies), area = places.areas.find(a => a.region === 'morro-bay');
  const place = spot ? names.reference(places, names.lookup(spot)).place : places.ports.find(p => p.id === 'port-san-luis');
  const rows = Array.from({length: 13}, (_, i) => [NOW + i * HOUR, 4, 6, 90, 8, 10, 2, 9, 20000]), second = {seaAt: NOW, windAt: NOW, missing: [], coast: []};
  const point = {seaAt: NOW, windAt: NOW, second, hours: rows, coast: rows.map(([t]) => [t, 4, 6, 0])};
  const pack = {id: 'morro-bay', saved: NOW, points: {[place.point]: point}, buoys: [], tides: {}, zones: area.zones.map(zone => ({zone, checked: NOW, events: []})), shore: [{zone: 'CAZ340', checked: NOW, events: []}]};
  const page = {asked: 0,
    read: (offline, now = clock) => {
      const r = day.outlook({places, guide, place, area, mode, target: mode === 'Shore' ? 'surfperch' : 'halibut', view: 'trip', day: '2026-12-18', slot: 7, now, offline, pack, styleGuide});
      return {feet: r.style.feet, fishing: r.fishing.score, comfort: r.comfortScore, reason: r.style.reason};
    },
    ask: async (answer, reply) => {
      const was = globalThis.fetch;
      globalThis.fetch = async () => {
        page.asked++;
        await reply;
        if (answer === 'lost') throw new TypeError('Failed to fetch');
        return typeof answer === 'number' ? new Response('', {status: answer}) : Response.json(answer);
      };
      try { await styleGuide.load(place, mode, clock, () => {}); } finally { globalThis.fetch = was; }
      return page;
    }};
  return page;
}

for (const [mode, spot] of [['Shore'], ['Spearfishing'], ['Shore', 'p62']]) test(`${mode} ${spot ?? 'at the port'}: closing the page does not change its waves or fishing score`, async () => {
  const none = (await open(mode, spot)).read(true), page = await (await open(mode, spot)).ask(feed());
  const online = page.read(false), lost = page.read(true), again = await open(mode, spot), reopened = again.read(true);
  assert.equal(online.feet, 2.9);
  assert.notEqual(online.comfort, null);
  assert.deepEqual(reopened, lost);
  // The limit of 4 for a page that cannot check the alerts stays.
  assert.deepEqual([reopened.feet, reopened.fishing, reopened.comfort], [2.9, Math.min(online.fishing, 4), null]);
  assert.equal(again.asked, 0);
  // Without a copy the waves stay unknown. The 8 ft seas offshore never take their place.
  assert.equal(none.feet, null);
  assert.ok(none.fishing < reopened.fishing);
});

test('the copy holds the public readings of all four points and nothing about the visit', async () => {
  await (await open('Shore', 'p62')).ask(feed());
  const first = store.get(KEY);
  assert.deepEqual([...store.keys()], [KEY]);
  assert.doesNotMatch(first, /SL999|Elsewhere|unused|example\.test|areaId|extra|p62|Shore|surfperch/);
  assert.deepEqual(JSON.parse(first).nearshore.map(p => p.id), POINTS.map(([id]) => id));
  store.clear();
  await (await open('Spearfishing')).ask(feed());
  assert.equal(store.get(KEY), first, 'the same for every place and style');
  // A copy past the size limit is not kept, and the one before it does not come back.
  const large = feed(3, {at: NOW - 60});
  large.nearshore[0].name = 'x'.repeat(64000);
  await (await open()).ask(large);
  assert.equal(store.size, 0);
});

test('each time limit holds to the second after a restart, as in an open page', async () => {
  const limits = {generated: [{at: NOW - 12 * HOUR, issued: NOW - 13 * HOUR, fetched: NOW - 12 * HOUR}, 1], issued: [{at: NOW - HOUR, issued: NOW - 18 * HOUR}, 1], fetched: [{at: NOW - HOUR, issued: NOW - 13 * HOUR, fetched: NOW - 12 * HOUR}, 1]};
  const none = (await open()).read(true);
  for (const [name, [times, over]] of Object.entries(limits)) {
    store.set(KEY, JSON.stringify(feed(1, times)));
    assert.equal((await open()).read(true).feet, 1, name);
    clock = NOW + over;
    assert.deepEqual((await open()).read(true), none, name + ', one second later');
    clock = NOW;
  }
});

test('a copy that is unusable, or storage that fails, leaves the waves unknown', async () => {
  const none = (await open()).read(true), change = edit => { const f = feed(1); edit(f, f.nearshore[1], f.sources[1]); return JSON.stringify(f); };
  const cases = {
    'cut off': '{"schema_version":1,"near', 'a number': '7', 'null': 'null', 'a list': '[]', 'no points': change(f => { f.nearshore = null; }), 'no sources': change(f => { delete f.sources; }), 'an empty point': change(f => { f.nearshore = [null]; }),
    'another region': change(f => { f.region_id = 'san-diego'; }), 'another source': change(f => { f.source_id = 'other'; }), 'another format': change(f => { f.schema_version = 2; }),
    'only another station': change(f => { f.nearshore.splice(1, 1); }), 'a station that moved': change((f, p) => { p.lat += 1; }), 'another name': change((f, p) => { p.name = 'Morro Rock'; }), 'twice the station': change((f, p) => { f.nearshore.push(p); }),
    'a failed source': change((f, p, s) => { s.outcome = 'failed'; }), 'a failed check': change((f, p) => { for (const h of p.hours) h.qualityFlag = 3; }), 'no hours': change((f, p) => { p.hours = null; }),
    'from the future': JSON.stringify(feed(1, {at: NOW + 60, issued: NOW - HOUR})), 'a run still to come': JSON.stringify(feed(1, {issued: NOW + 60})),
  };
  for (const [name, text] of Object.entries(cases)) {
    store.set(KEY, text);
    assert.deepEqual((await open()).read(true), none, name);
    // The next good answer replaces it.
    await (await open()).ask(feed());
    assert.equal((await open()).read(true).feet, 2.9, name + ', replaced');
  }
  const deny = () => { throw new DOMException('denied', 'SecurityError'); };
  for (const change of [{getItem: deny, setItem: deny, removeItem: deny}, {setItem: deny}]) {
    storage(change);
    const page = await (await open()).ask(feed(4));
    assert.equal(page.read(false).feet, 4, 'the open page still has the reading');
    assert.deepEqual((await open()).read(true), none);
  }
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, get: deny});
  assert.equal((await (await open()).ask(feed(4))).read(false).feet, 4);
  assert.deepEqual((await open()).read(true), none);
});

test('a copy that cannot be read is left alone, and one that is damaged is replaced', async () => {
  await (await open()).ask(feed(6, {at: NOW - 60}));
  const newer = store.get(KEY), changes = [];
  const log = {setItem: (k, v) => { changes.push('set'); store.set(k, v); }, removeItem: k => { changes.push('remove'); store.delete(k); }};
  storage({...log, getItem: () => { throw new DOMException('denied', 'SecurityError'); }});
  // The unread copy may be the newer one, so neither an older nor a newer reply touches it.
  for (const [feet, at] of [[1.5, NOW - 600], [7, NOW - 30]]) {
    const page = await (await open()).ask(feed(feet, {at}));
    assert.equal(page.read(false).feet, feet, 'the open page still has the reading');
    assert.equal(page.read(true).feet, feet);
    assert.deepEqual(changes, []);
  }
  storage(log);
  assert.equal(store.get(KEY), newer);
  assert.equal((await open()).read(true).feet, 6, 'the newer copy opens once storage can be read');
  store.set(KEY, newer.slice(0, 200));
  await (await open()).ask(feed(1.5, {at: NOW - 600}));
  assert.deepEqual(changes, ['remove', 'set']);
  assert.equal((await open()).read(true).feet, 1.5);
});

test('with a connection the copy is never shown, and the feed is asked as usual', async () => {
  const bare = (await open()).read(false);
  await (await open()).ask(feed());
  const page = await open();
  assert.deepEqual(page.read(false), bare);
  assert.equal(page.read(true).feet, 2.9);
  assert.deepEqual(page.read(false), bare, 'back online, until the feed answers');
  await page.ask(feed(5, {at: NOW - 60}));
  assert.deepEqual([page.asked, page.read(false).feet, page.read(true).feet], [1, 5, 5]);
  assert.equal((await open()).read(true).feet, 5);
  // A failed request online. Without any reply the page may be on a dead signal, so its offline view can use the copy.
  for (const [answer, offline] of [['lost', 5], [503, null], [{schema_version: 1}, null]]) {
    const failed = await (await open()).ask(answer);
    assert.deepEqual(failed.read(false), bare, String(answer));
    assert.equal(failed.read(true).feet, offline, String(answer));
    assert.deepEqual(failed.read(false), bare, String(answer));
  }
});

test('a late older reply does not replace a newer copy, and a newer answer without the station does', async () => {
  let release;
  const slow = (await open()).ask(feed(1, {at: NOW - 3 * HOUR}), new Promise(done => { release = done; }));
  await (await open()).ask(feed(4, {at: NOW - HOUR}));
  release();
  await slow;
  assert.equal((await open()).read(true).feet, 4);
  const gone = feed(4, {at: NOW - 60});
  gone.sources[1].outcome = 'failed';
  await (await open()).ask(gone);
  assert.equal((await open()).read(true).feet, null);
  assert.equal((await open('Shore', 'p62')).read(true).feet, 4, 'the other points still have theirs');
});
