import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const OLD = 'Seasonal nesting and species movements';
const NEW = 'Lingcod guard nests in winter, and rockfish move with the season';

test('reef timing line names lingcod nesting only, in source and every generated plan', () => {
  const methods = JSON.parse(readFileSync('catalog/search-methods.json', 'utf8'));
  assert.ok(methods.species.reef.timing.startsWith(NEW));
  assert.ok(!methods.species.reef.timing.includes(OLD));
  let seen = 0;
  for (const id of readdirSync('dist/regions')) {
    let text;
    try { text = readFileSync(`dist/regions/${id}/search-plans.json`, 'utf8'); } catch { continue; }
    assert.ok(!text.includes(OLD), `${id} still says rockfish nest`);
    if (text.includes(NEW)) seen += 1;
  }
  assert.ok(seen >= 7, 'central regions carry the corrected line');
});
