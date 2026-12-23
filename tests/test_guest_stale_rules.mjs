// AGE-5688, AGE-7408: the guest rules card warns when the daily check of the official rules is stale or has stopped.
// Bug caught: the card linked to CDFW as usual while a source it depends on had changed, or had not been read, for days.
// Every receipt here is synthetic. A read that fails must never look like a current answer.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original;
let dist, areaRegions, rulesDue, warn, rules, spanish, places;
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'stale-rules-'));
  const root = join(dist, 'client', scope), entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  const {staticFiles} = (await import(pathToFileURL(entry))).default;
  const load = id => import(pathToFileURL(join(root, staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js')))));
  ({areaRegions, rulesDue, warnRules: warn} = await load('reasons'));
  ({rules} = await load('views'));
  spanish = (await load('spanish')).copy;
  places = JSON.parse(await readFile(new URL('client' + scope + 'data/places.json', kit), 'utf8'));
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const HOUR = 3600000, now = Date.parse('2026-12-24T19:00:00Z'), WORDS = 'Rules may have changed. Check CDFW.';
const stamp = at => new Date(at).toISOString();
const regionOf = url => url.match(/^\/feeds\/data\/regions\/([a-z-]+)\/regulations-health\.json$/)[1];
/** Answer every region with `receipt`, except those in `odd`. */
const answer = (receipt, odd = {}, ok = true) => async url => ({ok, json: async () => odd[regionOf(url)] ?? receipt});
const receipt = (state, at = now - HOUR, more = {}) => ({checked_at: stamp(at), rules_watch: {state, ...more}});
const offline = async () => { throw new TypeError('offline'); };
/** The same answers, with Morro Bay unreadable. */
const failing = read => async url => { if (regionOf(url) === 'morro-bay') throw new TypeError('offline'); return read(url); };
/** The card the guest view draws at this latitude, and what is put into it. */
function page(latitude) {
  const card = latitude === undefined ? '<p>Places</p>' : String(rules({place: {id: 'x', name: 'Port', center: [-121, latitude]}, target: 'lobster', mode: 'Boat', day: '2026-12-24',
    r: {start: now / 1000, card: {id: 'lobster', name: 'Spiny lobster'}, rules: []}}, true));
  const added = [], href = card.match(/href="([^"]*Fishing-Map[^"]*)"/)?.[1];
  const section = {querySelector: () => added[0] ?? null, firstElementChild: {insertAdjacentHTML: (where, markup) => added.push(markup)}};
  return {added, querySelector: () => href ? {getAttribute: () => href, closest: () => section} : null};
}
const CENTRAL = 35.37, SOUTHERN = 33;

test('a stale or old receipt is due a warning, and an unreadable one has no answer', async () => {
  assert.equal(await rulesDue('Central', now, answer(receipt('stale'))), true);
  for (const state of ['unchanged', 'changed-needs-review', 'unreachable']) assert.equal(await rulesDue('Central', now, answer(receipt(state))), false, state);
  assert.equal(await rulesDue('Central', now, answer(receipt('unchanged', now - 72 * HOUR))), false);
  assert.equal(await rulesDue('Central', now, answer(receipt('unchanged', now - 72 * HOUR - 1000))), true);
  assert.equal(await rulesDue('Central', now, answer({rules_watch: {state: 'unchanged'}})), true, 'no time of check');
  assert.equal(await rulesDue('Central', now, answer(receipt('stale'), {}, false)), undefined);
  assert.equal(await rulesDue('Central', now, offline), undefined);
  assert.equal(await rulesDue('Central', now, async () => ({ok: true, json: async () => { throw new SyntaxError('cut off'); }})), undefined);
});

test('the guest card gets one warning with the official area link, and keeps it when a later read fails', async () => {
  const card = page(CENTRAL);
  await warn(card, now, answer(receipt('stale')));
  await warn(card, now, answer(receipt('stale')));
  assert.equal(card.added.length, 1);
  assert.match(card.added[0], /^<p class="notice" role="status" data-rules-watch><span><a [^>]*href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Fishing-Map\/Central"[^>]*>Rules may have changed\. Check CDFW\./);
  const redrawn = page(CENTRAL);
  await warn(redrawn, now + 2 * HOUR, offline);
  assert.equal(redrawn.added.length, 1);
});

test('a current receipt, or a page without the card, adds nothing', async () => {
  const card = page(SOUTHERN), none = page();
  await warn(card, now, answer(receipt('unchanged')));
  let reads = 0;
  await warn(none, now, async () => { reads++; throw new TypeError('offline'); });
  assert.deepEqual([card.added.length, none.added.length, reads], [0, 0, 0]);
});

test('a first read that fails adds no warning and no word of approval', async () => {
  const card = page(39.4);
  await warn(card, now, offline);
  assert.deepEqual(card.added, []);
});

test('every region is listed under every area its water reaches', () => {
  const listed = Object.values(areaRegions).flat();
  assert.deepEqual(places.areas.map(area => area.region).filter(id => !listed.includes(id)), []);
  // The boundaries the rules card uses to choose its area.
  const edges = {Northern: [40 + 10 / 60, 42], Mendocino: [38 + 57.5 / 60, 40 + 10 / 60], 'San-Francisco': [37 + 11 / 60, 38 + 57.5 / 60], Central: [34 + 27 / 60, 37 + 11 / 60], Southern: [32, 34 + 27 / 60]};
  const bounded = [...places.ports, ...places.areas].filter(row => Array.isArray(row.bounds));
  assert.ok(bounded.length >= 21);
  for (const row of bounded) for (const [area, [south, north]] of Object.entries(edges))
    if (row.bounds[1] < north && row.bounds[3] > south) assert.ok(areaRegions[area].includes(row.region ?? row.id), (row.region ?? row.id) + ' reaches ' + area);
});

test('one stale region makes each of its areas due, and an unreadable one is not taken for current', async () => {
  const due = (area, odd) => rulesDue(area, now, answer(receipt('unchanged'), odd));
  const south = {'point-arguello-conception': receipt('stale')}, shared = {'point-arena-bodega': receipt('stale')};
  assert.deepEqual([await due('Central', south), await due('Southern', south)], [true, false]);
  assert.deepEqual(await Promise.all(Object.keys(areaRegions).map(area => due(area, shared))), Object.keys(areaRegions).map(area => ['Mendocino', 'San-Francisco'].includes(area)));
  assert.equal(await rulesDue('Central', now, failing(answer(receipt('unchanged')))), undefined);
  assert.equal(await rulesDue('Central', now, failing(answer(receipt('stale')))), true);
});

// A root that is drawn again while the first card's receipts are still on their way.
for (const lateFirst of [true, false]) test('a late answer marks only the card it was read for, ' + (lateFirst ? 'old' : 'new') + ' answer last', async () => {
  const later = now + (lateFirst ? 2 : 3) * 24 * HOUR, central = page(CENTRAL), southern = page(SOUTHERN), held = {};
  let shown = central;
  const root = {querySelector: selector => shown.querySelector(selector)};
  const read = async url => {
    const area = areaRegions.Central.includes(regionOf(url)) ? 'Central' : 'Southern';
    await (held[area] ??= Promise.withResolvers()).promise;
    return answer(receipt(area === 'Central' ? 'stale' : 'unchanged', later))(url);
  };
  const first = warn(root, later, read);
  shown = southern;
  const second = warn(root, later, read);
  for (const area of lateFirst ? ['Southern', 'Central'] : ['Central', 'Southern']) { held[area].resolve(); await (area === 'Central' ? first : second); }
  assert.equal(central.added.length + southern.added.length, 0);
});

test('a read that never answers holds back neither a known warning nor a stale notice', async () => {
  const silent = read => async url => regionOf(url) === 'morro-bay' ? new Promise(() => {}) : read(url);
  assert.equal(await rulesDue('Central', now, silent(answer(receipt('unchanged'), {'point-arguello-conception': receipt('stale')}))), true);
  const notice = receipt('stale', now - HOUR, {species: [], areas: ['Access']});
  assert.deepEqual(await rulesDue('Central', now, silent(answer(receipt('unchanged'), {'point-arguello-conception': notice})), 20), ['Access']);
});

test('a stale notice is named, and a stale species or ended period warns generally', async () => {
  const stale = (species, areas, at) => receipt('stale', at, {species, areas}), due = odd => rulesDue('Central', now, answer(receipt('unchanged'), odd));
  const notice = stale([], ['Vandenberg and Point Conception access']);
  assert.deepEqual(await due({'point-arguello-conception': notice, 'morro-bay': notice}), ['Vandenberg and Point Conception access']);
  assert.equal(await due({'point-arguello-conception': notice, 'morro-bay': stale(['Lingcod'], [])}), true);
  assert.equal(await due({'morro-bay': receipt('stale', now - HOUR, {expired: true, species: ['Lingcod', 'Rockfish'], areas: ['Access']})}), true);
  assert.equal(await due({'morro-bay': stale([], ['Access'], now - 96 * HOUR)}), true);
});

test('the card says which notice is stale, and a name is only ever text', async () => {
  const later = now + 4 * 24 * HOUR, card = page(CENTRAL);
  const notice = receipt('stale', later, {species: [], areas: ['Vandenberg and Point Conception access', '<img src=x onerror="alert(1)">']});
  await warn(card, later, answer(receipt('unchanged', later), {'point-arguello-conception': notice}));
  assert.match(card.added[0], /data-rules-watch><span>Vandenberg and Point Conception access, &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;: <a [^>]*>Rules may have changed\. Check CDFW\./);
  assert.doesNotMatch(card.added[0], /<img/);
});

test('a failed read does not narrow or clear what the card last said', async () => {
  const later = now + 10 * 24 * HOUR, current = receipt('unchanged', later), notice = receipt('stale', later, {species: [], areas: ['Access']});
  const cards = [page(CENTRAL), page(CENTRAL), page(CENTRAL)];
  await warn(cards[0], later, answer(current, {'morro-bay': receipt('stale', later, {species: ['Lingcod'], areas: []})}));
  await warn(cards[1], later + 2 * HOUR, failing(answer(current, {'point-arguello-conception': notice})));
  assert.match(cards[1].added[0], /data-rules-watch><span><a /);
  // Once every region answers, the narrower notice is what is left.
  await warn(cards[2], later + 4 * HOUR, answer(current, {'point-arguello-conception': notice}));
  assert.match(cards[2].added[0], /data-rules-watch><span>Access: <a /);
  assert.deepEqual(await rulesDue('Central', later, failing(answer(current)), 20, ['Access']), ['Access']);
  assert.equal(await rulesDue('Central', later, failing(answer(current)), 20, true), true);
  assert.equal(await rulesDue('Central', later, answer(current), 20, true), false);
});

// A receipt can be fresh and readable, yet carry no verdict that the daily check writes.
const NO_VERDICT = [undefined, null, 'stale', {}, {state: null}, {state: ''}, {state: 'Stale'}, {state: 'ok'}, {state: ['unchanged']}];
const without = (watch, at = now - HOUR) => ({checked_at: stamp(at), rules_watch: watch});

test('a fresh receipt without a known state has no answer, and keeps the one before', async () => {
  for (const watch of NO_VERDICT) {
    const read = answer(receipt('unchanged'), {'morro-bay': without(watch)}), due = last => rulesDue('Central', now, read, 20, last), name = JSON.stringify(watch);
    assert.equal(await due(), undefined, name);
    assert.equal(await due(true), true, name);
    assert.deepEqual(await due(['Access']), ['Access'], name);
    assert.equal(await rulesDue('Central', now, answer(receipt('unchanged'), {'morro-bay': without(watch, now - 73 * HOUR)})), true, 'old: ' + name);
  }
});

test('the card keeps its warning through a receipt without a known state, until a valid one clears it', async () => {
  let at = now + 20 * 24 * HOUR;
  const shown = async watch => {
    at += 2 * HOUR;
    const card = page(CENTRAL);
    await warn(card, at, answer(receipt('unchanged', at), {'morro-bay': without(watch, at)}));
    return card.added.length;
  };
  for (const watch of NO_VERDICT) for (const state of ['unchanged', 'changed-needs-review', 'unreachable']) {
    const seen = [];
    for (const step of [{state}, watch, {state: 'stale'}, watch, watch, {state}, watch]) seen.push(await shown(step));
    assert.deepEqual(seen, [0, 0, 1, 1, 1, 0, 0], JSON.stringify(watch) + ' ' + state);
  }
});

test('stale details that cannot be read warn generally', async () => {
  for (const more of [{species: [], areas: 'Access'}, {species: '', areas: ['Access']}, {species: [], areas: {length: 1}}, {species: [], areas: [null]}, {species: [], areas: ['Access', ' ']}, {species: [], areas: []}, {areas: ['Access']}, {species: null, areas: null}])
    for (const last of [undefined, true, ['Access']])
      assert.equal(await rulesDue('Central', now, answer(receipt('unchanged'), {'morro-bay': receipt('stale', now - HOUR, more)}), 20, last), true, JSON.stringify(more));
});

test('the warning has its Spanish words', () => assert.equal(spanish[WORDS], 'Las reglas pueden haber cambiado. Consulta a CDFW.'));
