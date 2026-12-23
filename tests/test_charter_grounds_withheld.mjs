// K-17: no public file or page ties a named boat to its trips. The charter grounds, the vessel audit, the commercial AIS page and
// its data have left the repository; Morro's daily evidence keeps its conditions and has no trip rows. The names stay on the
// withheld lists, so a file put back under one of them still isn't shipped. scripts/check_boat_records.py looks for new ones.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, mkdir, readdir, rm, writeFile} from 'node:fs/promises';
import {existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {copyStatic} from '../scripts/client-build.mjs';
import {HIDE_RESTRICTED_CATCH, WITHHELD_CATCH_ASSETS} from '../server/catch-boundary.ts';

const ROOT = new URL('..', import.meta.url);
const read = path => readFileSync(new URL(path, ROOT), 'utf8');
const GONE = ['data/charter-grounds.json', 'data/ais-evidence.json', 'data/commercial-ais-effort.geojson', 'data/commercial-ais-metadata.json', 'commercial-ais.html', 'charter-grounds.js'];

test('the files are gone, no region names them, and the daily evidence has no trip rows', async () => {
  assert.equal(HIDE_RESTRICTED_CATCH, true);
  assert.deepEqual([...WITHHELD_CATCH_ASSETS], ['data/charter-grounds.json', 'data/daily-evidence.json']);
  for (const name of GONE) assert.equal(existsSync(new URL(`dist/${name}`, ROOT)), false, name);
  for (const id of await readdir(new URL('dist/regions/', ROOT))) {
    if (!existsSync(new URL(`dist/regions/${id}/region.json`, ROOT))) continue;
    const {assets} = JSON.parse(read(`dist/regions/${id}/region.json`));
    for (const key of ['charters', 'ais_evidence', 'commercial_ais']) assert.equal(assets[key] ?? null, null, `${id} ${key}`);
  }
  assert.deepEqual(JSON.parse(read('dist/data/daily-evidence.json')).reports, []);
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

test('no public page, sitemap or guide for crawlers links a removed file', async () => {
  for (const name of (await readdir(new URL('dist/', ROOT))).filter(n => /\.(?:html|xml|txt)$/.test(n))) {
    const text = read(`dist/${name}`);
    for (const path of GONE) assert.equal(text.includes(path), false, `${name} names ${path}`);
  }
});
