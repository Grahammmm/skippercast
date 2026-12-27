// AGE-5688: the small files and tables that stand in for the guest app's fish guide and bottom survey when one is lost.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), client = new URL('client' + original.scope, kit);
const json = async path => JSON.parse(await readFile(path, 'utf8'));
let dist, root, edition;

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-partial-'));
  root = join(dist, 'client', original.scope);
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), join(dist, 'server/edition.mjs'));
  await cp(client, root, {recursive: true,
    filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

test('every region with a bottom survey has a served copy of exactly its closed areas', async () => {
  const surveys = (await readdir(new URL('maps/', client))).filter(f => f.endsWith('.habitat.json'));
  assert.ok(surveys.length > 5);
  for (const file of surveys) {
    const name = 'maps/' + file.replace('.habitat.', '.closed.');
    const survey = await json(new URL('maps/' + file, client)), closed = await json(join(root, name));
    assert.ok(edition.staticFiles.includes(name), name);
    assert.ok(survey.exclusions.rings.length, file);
    assert.deepEqual(closed.exclusions, survey.exclusions, file);
    assert.equal(closed.step, survey.step);
    // It must never pass for a survey that found nothing.
    assert.equal(closed.missing, true);
    assert.deepEqual([closed.sources, closed.rock, closed.soft], [[], [], []]);
  }
});

test('in all 21 regions the chart takes its closed areas from the survey, then the small copy, and never opens without them', async () => {
  const {surveyCache} = await import(pathToFileURL(join(root, edition.staticFiles.findLast(f => /^depth\.[^/]+\.js$/.test(f)))));
  const {areas} = await json(new URL('data/places.json', client)), lost = undefined;
  assert.equal(areas.length, 21);
  const rings = change => file => ({...file, exclusions: {...file.exclusions, rings: change(file.exclusions.rings)}});
  const ring = change => rings(([first, ...rest]) => [...rest, change(first)]);
  // The same points the other way round, and out and back along one path, which holds no water.
  const turn = r => r.map((_, i) => r[r.length - 2 - i + i % 2 * 2]), fold = r => [...r, ...turn(r)];
  const bad = {
    'no closed areas': ({exclusions, ...file}) => file, 'no list': rings(() => undefined), 'an empty list': rings(() => []),
    'not a list': rings(() => 'rings'), 'one pair': rings(() => [[0, 1]]), 'an empty ring': ring(() => []), 'a ring that is no list': ring(() => null),
    'half a pair': ring(r => r.slice(0, -1)), 'a ring cut short': ring(r => r.slice(0, -2)), 'a missing number': ring(r => r.with(2, null)),
    'a number as text': ring(r => r.with(2, String(r[2]))), 'nested pairs': ring(r => r.map((n, i) => [n, r[i + 1]])),
    'degrees, not chart points': ring(() => [-121, 35, -121, 36, -120, 36, -121, 35]), 'off the chart': ring(r => r.map(n => n + 9000)),
    'a single point': ring(() => Array(8).fill(0)), 'another region': file => ({...file, id: 'elsewhere'}),
    'out and back': ring(() => [0, 0, 10, 0, 10, 0, 0, 0]), 'a line': ring(() => [5, 5, 10, 10, 15, 15, 5, 5]),
    // Rounding leaves this one a little more than nothing.
    'a sloping line': ring(() => [100.1, 50.3, 200.4, 81, 300.7, 111.7, 100.1, 50.3]),
    'a ring folded flat': ring(fold), 'every ring folded flat': rings(all => all.map(fold)),
  };
  for (const {region} of areas) {
    const chart = await json(new URL('maps/' + region + '.json', client)), survey = await json(new URL('maps/' + region + '.habitat.json', client));
    const closed = await json(join(root, 'maps/' + region + '.closed.json'));
    // One page: each call opens the chart again with these answers.
    const page = () => {
      const open = surveyCache();
      return (...answers) => open(region, async path => {
        const answer = {'.json': chart, '.habitat.json': answers[0], '.closed.json': answers[1]}[path.split('/maps/' + region)[1]];
        if (!answer) throw Error('Lost');
        return answer;
      }, async () => ({})).backdrop.then(([, , habitat]) => habitat);
    };
    assert.equal(await page()(survey, lost), survey, region);
    assert.equal(await page()(lost, closed), closed, region);
    // Real rings run both ways round.
    const turned = rings(all => all.map(turn))(closed);
    assert.equal(await page()(lost, turned), turned, region);
    await assert.rejects(page()(lost, lost), region);
    for (const [how, spoil] of Object.entries(bad)) {
      const visit = page(), name = region + ': ' + how;
      await assert.rejects(visit(lost, spoil(closed)), name);
      await assert.rejects(visit(spoil(survey), spoil(closed)), name);
      // Another try asks again for whichever file was bad.
      assert.equal(await visit(spoil(survey), closed), closed, name);
      assert.equal(await visit(survey, closed), survey, name);
    }
  }
});

test('a lost survey never reads as a survey that found nothing', async () => {
  const spots = edition.staticFiles.findLast(f => /^spots\.[^/]+\.js$/.test(f));
  const {makeSpots} = await import(pathToFileURL(join(root, spots)));
  const closed = await json(join(root, 'maps/morro-bay.closed.json')), ctx = {place: {id: 'morro-bay'}, mode: 'Boat', guide: {access: {}}};
  const note = (key, survey, mode = 'Boat') => makeSpots({...ctx, mode}, {key, scored: []}, survey, [0, 0, 1, 1], [0, 0], () => [0, 0]);
  for (const key of ['rock', 'soft']) for (const mode of ['Boat', 'Charter', 'Shore', 'Spearfishing'])
    assert.deepEqual(note(key, closed, mode), {lost: true, note: 'Bottom survey didn’t load.'}, key + ' ' + mode);
  // The same empty lists, from a survey that did arrive.
  assert.deepEqual(note('rock', {...closed, missing: undefined}), {note: 'No survey for this bottom here.'});
});

test('without the fish guide each target keeps its own bottom, and none is drawn as reef by mistake', async () => {
  const guide = await json(new URL('data/guide.json', client)), {targets} = await json(new URL('data/places.json', client));
  const day = edition.staticFiles.findLast(f => /^day\.[^/]+\.js$/.test(f));
  const {bottoms} = await import(pathToFileURL(join(root, day)));
  assert.ok(targets.length);
  for (const {id} of targets)
    assert.equal(bottoms[id] || 'rock', guide.species.find(s => s.id === id).habitat.group, id);
});
