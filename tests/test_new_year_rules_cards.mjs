// AGE-915: every rules card on fixed days from December 30 to January 8, through the app's own reader. Approval is only
// simulated here (made-up hashes in memory). Bugs caught: a card that goes blank on January 1 because its reviewed period
// ends; an "open" or an ended size option that outlives December 31; a trap ban that ends a day early.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {regulationState, ruleSummary} from '../web/regs.ts';

const read = p => JSON.parse(readFileSync(new URL('../' + p, import.meta.url), 'utf8'));
const regions = readdirSync(new URL('../regions/', import.meta.url)).filter(id => existsSync(new URL(`../regions/${id}/region.json`, import.meta.url))).map(id => read(`regions/${id}/region.json`));
const DAYS = ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-08'], hash = 'a'.repeat(64);
const card = (region, species, day) => {
  const now = Date.parse(`${day}T20:00:00Z`), at = new Date(now - 7200000).toISOString(), data = read('dist/' + region.assets.regulations);
  for (const source of Object.values(data.sources)) source.approved_content_sha256 = hash;
  Object.assign(data, {rules_review_status: 'reviewed', reviewed_at: '2026-12-22T12:00:00Z', checks: Object.fromEntries(Object.entries(data.sources).map(([id, s]) =>
    [id, {status: 'unchanged', source_status: 'ok', url: s.url, normalization: s.normalization, content_sha256: hash, data_retrieved_at: at}]))});
  const state = regulationState(data, species, region, now);
  return {...state, limits: ruleSummary(data, species, state, region)};
};
const each = (species, run) => { const some = regions.filter(r => r.species.includes(species)); assert.ok(some.length); for (const r of some) run(r); };

test('once approved, no card goes blank across the new year', () => {
  for (const region of regions) for (const species of region.species) for (const day of DAYS) {
    const state = card(region, species, day);
    assert.ok(state.labelId !== 'rules.label.unknown' && state.status !== 'scheduled', `${region.id} ${species} ${day}: ${state.reason}`);
  }
});

test('seasons that close on January 1 close on every card, and closed fisheries stay closed', () => {
  each('reef', r => { for (const day of DAYS) assert.equal(card(r, 'reef', day).status, day >= '2027' ? 'closed' : r.jurisdiction_id === 'california-southern' ? 'restricted' : 'open', `${r.id} ${day}`); });
  each('sheephead', r => { for (const day of DAYS) assert.equal(card(r, 'sheephead', day).status, day >= '2027' ? 'closed' : 'open', `${r.id} ${day}`); });
  for (const species of ['salmon', 'pacific-halibut']) each(species, r => { for (const day of DAYS) assert.equal(card(r, species, day).status, 'closed', `${r.id} ${species} ${day}`); });
});

test('crab traps stay banned through January 1, and the north names its closed stretch', () => {
  each('dungeness', r => {
    for (const day of DAYS) {
      const {reason, reasonVars, labelId, profile} = card(r, 'dungeness', day);
      if (r.jurisdiction_id === 'california-northern') { assert.equal(labelId, 'rules.label.chooseLocation'); assert.match(reasonVars.note, /41°17\.6/); }
      const words = profile.windows.find(w => day >= w.start && day <= w.end).restriction;
      if (day < '2027-01-02') assert.match(words, /traps may not be set or fished until 8:01 a\.m\. on Jan 2, 2027/, `${r.id} ${day}`);
      else assert.match(words, /lifts at 8:01 a\.m\. on Jan 2, 2027/, `${r.id} ${day} ${reason}`);
    }
  });
});

test('no card prints a size option that ends on December 31 or a limit from the wrong side of Point Sur', () => {
  for (const [species, size] of [['kelp-bass', /^14 in minimum total length\.$/], ['sand-bass', /^14 in minimum total length\.$/], ['spotted-bass', /^14 in minimum total length\.$/], ['barracuda', /^28 in minimum total length\.$/], ['bonito', /^24 in fork length/]])
    each(species, r => { for (const day of DAYS) { const [text] = card(r, species, day).limits.size; assert.match(text, size, r.id); assert.doesNotMatch(text, /\blb\b/); } });
  for (const id of ['monterey-point-sur', 'santa-cruz-monterey-bay']) assert.match(card(regions.find(r => r.id === id), 'halibut', '2027-01-01').limits.bag[0], /5 per person daily south of Point Sur; 5 in possession there\. Except north of Point Sur \(Monterey County\): 2 per person daily and 2 in possession\./, id);
  assert.match(card(regions.find(r => r.id === 'san-diego'), 'sand-bass', '2027-01-01').limits.bag[0], /5 total kelp, barred sand and spotted sand bass combined, with no more than 4 barred sand bass\. Included in the general 20-finfish aggregate\./);
  each('salmon', r => assert.doesNotMatch(card(r, 'salmon', '2026-12-30').limits.bag.join(' '), /\b2 salmon\b/, r.id));
});
