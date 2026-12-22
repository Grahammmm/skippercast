// AGE-7408: every rule area's Dungeness reply has its limit and size. The dataset had no crab row for San Francisco
// or Mendocino, so both answered with neither (duet-hermes #601).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const rows = JSON.parse(readFileSync(new URL('../catalog/advisor/ca-rules-2026.json', import.meta.url)));
const AREAS = ['northern', 'mendocino', 'san-francisco', 'central', 'southern'].map(area => `california-${area}`);

test('each rule area has one Dungeness row with the daily limit and the size', () => {
  for (const area of AREAS) {
    const found = rows.filter(r => r.jurisdiction === area && r.species_key === 'dungeness' && r.bag_limit !== null);
    assert.equal(found.length, 1, area);
    assert.deepEqual([found[0].bag_limit, found[0].size_min_in], [10, 5.75], area);
    assert.equal(found[0].season_close, ['california-northern', 'california-mendocino'].includes(area) ? '2027-07-30' : '2027-06-30', area);
  }
});
