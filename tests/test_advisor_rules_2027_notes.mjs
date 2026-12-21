// AGE-915 (Duet task Grahammmm/duet-hermes#253): final 2027 changes that the 2026 rules table states only in words, read from
// the Duet QA (duet-hermes results/250, sources read 2026-12-20). None changes a limit, bound or season the readers compute
// with: white seabass loses the alternate length from Jan 1, 2027; the ocean crab trap ban ends 8:01 a.m. Jan 2, 2027; and
// yelloweye and cowcod stay limit zero (federal waters allow 1 in December 2027 only, state waters not yet). Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const table = JSON.parse(readFileSync(new URL('../catalog/advisor/ca-rules-2026.json', import.meta.url)));
const rows = id => table.filter(r => r.id === id);

test('white seabass: 28 in TL only from Jan 1, 2027; the alternate length only through 2026; size and bag unchanged', () => {
  const wsb = rows('ca-wsb-white-seabass-statewide-all-2026');
  assert.equal(wsb.length, 5);
  for (const r of wsb) {
    assert.deepEqual([r.size_min_in, r.bag_limit, r.season_open, r.season_close], [28, 3, '01-01', '12-31'], r.jurisdiction);
    assert.match(r.bag_notes, /20\.5 in alternate length through Dec 31, 2026 only\. From Jan 1, 2027: 28 in TL only/, r.jurisdiction);
    assert.doesNotMatch(r.bag_notes, /35 in(?! proposal is not adopted)/, 'the 35 in proposal is never a limit');
  }
});

test('crab traps: the ocean trap ban ends 8:01 a.m. Jan 2, 2027; the domoic acid closure is named separately; bounds unchanged', () => {
  const crab = rows('ca-crab-trap-prohibition-zones-1-5-all-2026');
  assert.equal(crab.length, 4);
  for (const r of crab) {
    assert.deepEqual([r.season_open, r.season_close, r.bag_limit], ['2026-11-07', null, null], r.jurisdiction);
    assert.match(r.area_notes, /trap ban ends at 8:01 a\.m\. Jan 2, 2027/, r.jurisdiction);
    assert.match(r.area_notes, /domoic acid closure from Reading Rock to Cape Mendocino stays/, r.jurisdiction);
  }
});

test('yelloweye and cowcod: still limit zero with no bounds (never open); December 2027 named as federal waters only', () => {
  const zero = [...rows('ca-gf-yelloweye-statewide-all-2026'), ...rows('ca-gf-cowcod-statewide-all-2026'), ...rows('ca-gf-cowcod-central-southern-all-2026')];
  assert.ok(zero.length >= 10, `${zero.length} rows`);
  for (const r of zero) {
    assert.deepEqual([r.bag_limit, r.season_open, r.season_close], [0, null, null], `${r.id} ${r.jurisdiction}`);
    assert.match(r.area_notes, /limit zero Jan 1 - Nov 30, 2027 in all waters\. In December 2027 federal waters \(3-200 nm\) allow 1 fish/, r.id);
    assert.match(r.area_notes, /state waters stay limit zero until .*14 CCR 1\.95 is approved, so check rules in December 2027\.$/, r.id);
  }
});
