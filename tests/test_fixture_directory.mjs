import assert from 'node:assert/strict';
import {mkdir, readFile, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {testDirectory} from './helpers/test-directory.mjs';

test('the child test releases its own partial bundles and preserves its parent fixture', async t => {
  const parent = await testDirectory(test, 'fixture-');
  await writeFile(join(parent, 'keep'), 'parent');
  let first, second;
  await t.test('two builds with the same prefix', async () => {
    first = await testDirectory(test, 'fixture-');
    second = await testDirectory(test, 'fixture-');
    assert.notEqual(first, second);
    await mkdir(join(first, 'out'));
    await writeFile(join(first, 'out', 'chunk.js'), 'partial');
    await writeFile(join(second, 'entry.js'), 'partial');
  });
  for (const path of [first, second]) await assert.rejects(stat(path), {code: 'ENOENT'});
  assert.equal(await readFile(join(parent, 'keep'), 'utf8'), 'parent');
});
