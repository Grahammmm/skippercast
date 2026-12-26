// Duet #563: from January 1 a boat trip for reef fish must say the season is closed. Bug caught: the default boat trip
// showed a fishing score and "An older notice may have expired" on the first day rockfish and lingcod closed to boats.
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
let dist, links, views, spanish;
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'winter-closure-'));
  const root = join(dist, 'client', scope), entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  const {staticFiles} = (await import(pathToFileURL(entry))).default;
  const path = id => join(root, staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js')));
  links = await import(pathToFileURL(path('source-links')));
  views = await readFile(path('views'), 'utf8');
  spanish = await readFile(path('spanish'), 'utf8');
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

test('the winter boat closure follows the trip day, the fish and the way of fishing', () => {
  const closed = (day, target = 'reef-fish', mode = 'Boat') => Boolean(links.winterClosure(target, day, mode));
  assert.deepEqual(['2026-12-31', '2027-01-01', '2027-02-28', '2027-03-31', '2027-04-01', '2028-01-01', '2028-02-29'].map(d => closed(d)), [false, true, true, true, false, true, true]);
  for (const fish of ['rockfish', 'lingcod', 'cabezon', 'kelp-greenling']) assert.ok(closed('2027-01-01', fish), fish);
  for (const fish of ['halibut', 'surfperch', 'dungeness', 'white-seabass']) assert.ok(!closed('2027-01-01', fish), fish);
  for (const mode of ['Charter', 'Kayak']) assert.ok(closed('2027-01-01', 'rockfish', mode), mode);
  for (const mode of ['Shore', 'Pier', 'Spearfishing']) assert.ok(!closed('2027-01-01', 'rockfish', mode), mode);
});

test('the trip card and the rules section both carry the closure and its source', () => {
  const line = 'Closed to boats through March 31: rockfish and lingcod. Check CDFW for cabezon and greenlings.';
  assert.equal(views.split(line).length, 2);
  // From 2027 cabezon and kelp greenling are open all year in federal waters (50 CFR 660.360(c)(3)(iii) and (iv)).
  assert.ok(!views.includes('rockfish, lingcod, cabezon'));
  for (const text of [line, 'CDFW groundfish seasons']) assert.ok(views.includes(text) && spanish.includes(text), text);
  assert.ok(views.includes('/Regulations/Groundfish-Summary'));
});
