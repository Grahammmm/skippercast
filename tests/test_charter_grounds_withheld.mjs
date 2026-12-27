// #3871: charter catch rows are internal-only. The grounds file and Morro's daily evidence (built from the same
// reports) are not shipped to the site, Reports never asks for them, and the map's Fleet row says local reports are
// coming instead of drawing or reading the file. The files stay in the repository.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, mkdir, readdir, rm, writeFile} from 'node:fs/promises';
import {existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {signal} from '@preact/signals';
import {copyStatic} from '../scripts/client-build.mjs';
import {HIDE_RESTRICTED_CATCH, WITHHELD_CATCH_ASSETS, chartersWithheld, publicCharters} from '../server/catch-boundary.ts';
import {createRegionReader} from '../web/app/region-info.ts';
import {NOTES, NOTE_COPY, createCharterGrounds, groundsState} from '../web/map/charter-grounds.ts';
import {markData, markScreen} from '../web/map/marks.ts';
import {assessScreen, CHECKING} from '../web/map/habitat.ts';
import {railNotes} from '../web/map/layers.ts';
import {syncFromURL} from '../web/state.ts';

const ROOT = new URL('..', import.meta.url);
const json = path => JSON.parse(readFileSync(new URL(path, ROOT), 'utf8'));
const MORRO = json('dist/regions/morro-bay/region.json');
const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };

test('the flag is on and names exactly the two files built from the restricted reports; Morro binds one of them', () => {
  assert.equal(HIDE_RESTRICTED_CATCH, true);
  assert.deepEqual([...WITHHELD_CATCH_ASSETS], ['data/charter-grounds.json', 'data/daily-evidence.json']);
  assert.equal(MORRO.assets.charters, 'data/charter-grounds.json');
  assert.equal(publicCharters(MORRO.assets.charters), undefined);
  assert.equal(publicCharters('data/other-grounds.json'), 'data/other-grounds.json', 'another grounds file is kept');
  for (const absent of [null, undefined, '', 7]) assert.equal(publicCharters(absent), undefined);
  assert.equal(chartersWithheld(MORRO.assets.charters), true);
  assert.equal(chartersWithheld(null), false);
});

test('the client build leaves the withheld files out and copies the rest of data/', async () => {
  const src = await mkdtemp(join(tmpdir(), 'sc-withheld-src-'));
  const out = await mkdtemp(join(tmpdir(), 'sc-withheld-out-'));
  try {
    await mkdir(join(src, 'data'));
    for (const name of ['charter-grounds.json', 'daily-evidence.json', 'ais-evidence.json', 'regulations.json', 'atlas.json']) await writeFile(join(src, 'data', name), '{}');
    await copyStatic(src, out);
    assert.deepEqual((await readdir(join(out, 'data'))).sort(), ['atlas.json', 'regulations.json']);
  } finally {
    await rm(src, {recursive: true, force: true});
    await rm(out, {recursive: true, force: true});
  }
});

// AGE-5688: the AIS audit names boats beside an area and sample dates, so it stays in the repository until each owner approves.
test('the real data ships without the three withheld files, and every data link on a public page still opens', async t => {
  const out = await mkdtemp(join(tmpdir(), 'sc-withheld-real-'));
  t.after(() => rm(out, {recursive: true, force: true}));
  await copyStatic(new URL('dist/', ROOT).pathname, out, {only: name => name === 'data'});
  for (const name of ['charter-grounds.json', 'daily-evidence.json', 'ais-evidence.json']) {
    assert.ok(existsSync(new URL(`dist/data/${name}`, ROOT)), `${name} is kept in the repository`);
    assert.equal(existsSync(join(out, 'data', name)), false, `${name} is not shipped`);
  }
  const links = [];
  for (const page of (await readdir(new URL('dist/', ROOT))).filter(name => name.endsWith('.html')))
    for (const [, path] of readFileSync(new URL(`dist/${page}`, ROOT), 'utf8').matchAll(/href="\/?(data\/[^"?#]+)/g)) links.push([page, path]);
  assert.deepEqual(links.filter(([, path]) => !existsSync(join(out, path))), [], 'links to files that are not shipped');
  assert.deepEqual(links.filter(([page]) => page === 'commercial-ais.html').map(([, path]) => path),
    ['data/commercial-ais-metadata.json', 'data/commercial-ais-effort.geojson'], 'the anonymous dataset and its provenance stay');
});

test('Reports gets no grounds file for Morro (it is never requested); a region with another file keeps it', async () => {
  const served = {'morro-bay': MORRO, 'other-bay': {...MORRO, id: 'other-bay', assets: {...MORRO.assets, charters: 'data/other-grounds.json'}}};
  const reader = createRegionReader(async url => {
    const id = decodeURIComponent(String(url).split('/')[1]);
    return new Response(JSON.stringify(served[id]), {headers: {'Content-Type': 'application/json'}});
  });
  const morro = await reader('morro-bay');
  assert.equal(morro.id, 'morro-bay');
  assert.equal('charters' in morro, false);
  assert.equal((await reader('other-bay')).charters, 'data/other-grounds.json');
});

test('the Fleet row on Morro reads no file, draws nothing and says local charter reports are coming', async t => {
  globalThis.location = {href: 'https://s.test/map?region=morro-bay&layers=fleet'};
  syncFromURL(location.href);
  const asked = [], overlays = [];
  const engine = signal({setOverlay(key, data) { overlays.push([key, data]); }, setData() {}});
  markScreen.value = assessScreen({areas: [], checkedAt: new Date().toISOString(), live: false, closures: undefined}, Date.now());
  markData.value = {region: {id: 'morro-bay', assets: MORRO.assets}, atlas: null, survey: null, geology: null};
  const grounds = createCharterGrounds({engine, fetchFn: async url => { asked.push(String(url)); throw new Error('no request expected'); },
    page: () => location.href, palette: () => ({amber: 'amber', bg: 'black'})});
  t.after(() => { grounds.destroy(); markData.value = null; markScreen.value = CHECKING; });
  await flush();
  assert.deepEqual(asked, []);
  assert.equal(groundsState.value.drawn, 0);
  assert.equal(groundsState.value.note, NOTES.withheld);
  assert.equal(NOTES.withheld, 'Local charter reports: coming soon');
  assert.deepEqual(groundsState.value.copy?.note, NOTE_COPY.withheld);
  assert.equal(railNotes.value.fleet, NOTES.withheld);
  assert.equal(overlays.some(([key, data]) => key === 'charter-grounds' && data), false);
  const strings = json('web/strings.es.generated.json');
  assert.equal(strings['mark.layer.grounds.status.withheld'], 'Informes chárter locales: próximamente');
});

test('no public page links a withheld file or says the charter layer is shown; Sources says local reports are coming', async () => {
  const pages = (await readdir(new URL('dist/', ROOT))).filter(name => name.endsWith('.html'));
  assert.ok(pages.includes('sources.html'));
  for (const name of pages) {
    const html = readFileSync(new URL(`dist/${name}`, ROOT), 'utf8');
    for (const asset of WITHHELD_CATCH_ASSETS) assert.equal(html.includes(`href="${asset}"`) || html.includes(`href="/${asset}"`), false, `${name} links ${asset}`);
  }
  const sources = readFileSync(new URL('dist/sources.html', ROOT), 'utf8');
  assert.match(sources, /<h2 id="charter-reports">Charter-reported grounds<\/h2>\s*<p>\s*Local charter reports: coming soon\./);
  for (const claim of ['Download the dated charter-report dataset', 'The purple charter-report layer', 'Two named vicinities appear on the map']) {
    assert.equal(sources.includes(claim), false, claim);
  }
  const llms = readFileSync(new URL('dist/llms.txt', ROOT), 'utf8');
  assert.doesNotMatch(llms, /charter-fleet catch reports/, 'no promise of reports the site withholds');
  assert.match(llms, /Charter catch reports are withheld from the public site for now\./);
});
