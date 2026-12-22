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

test('without the fish guide each target keeps its own bottom, and none is drawn as reef by mistake', async () => {
  const guide = await json(new URL('data/guide.json', client)), {targets} = await json(new URL('data/places.json', client));
  const day = edition.staticFiles.findLast(f => /^day\.[^/]+\.js$/.test(f));
  const {bottoms} = await import(pathToFileURL(join(root, day)));
  assert.ok(targets.length);
  for (const {id} of targets)
    assert.equal(bottoms[id] || 'rock', guide.species.find(s => s.id === id).habitat.group, id);
});
