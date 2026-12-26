// K-15: a changed official page takes "reviewed season" away from exactly the species that rest on it, on every trip and
// every day of it, and a right approval gives it back. The rules come from tests/fixtures/regulations/season-approval-cycle.json,
// which tests/unit/test_season_approval.py makes with the real approval step. Made-up pages, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {alertDecision, alertMessage, assessTrip} from '../server/alert-policy.ts';

const cycle = JSON.parse(readFileSync(new URL('./fixtures/regulations/season-approval-cycle.json', import.meta.url)));
const NOW = Date.parse('2027-03-20T18:30:00Z');
const REGIONS = ['north-bay', 'south-bay'].map((id, i) => ({id, timezone: 'America/Los_Angeles', marine_zones: {coastal: 'TEST'},
  forecast_points: [{id: 'p', name: 'Point', latitude: 35 + i, longitude: -121}], harbor: {information_url: 'https://example.test/'}}));
const trip = (species, date = '2027-03-21') => ({point: 'p', date, species, start_hour: 7, end_hour: 11, wind_limit: 15, gust_limit: 20, sea_limit: 6});
/** Only the season is under test, so the forecast is empty. */
const assess = (rules, t, region = REGIONS[0]) => assessTrip(t, region, {region_id: region.id, completed_at: new Date(NOW).toISOString(), sources: {},
  forecast: {models: {}, requested_points: region.forecast_points.map(p => [p.id, p.latitude, p.longitude])}}, rules, [], NOW);
const legal = (rules, ...rest) => assess(rules, ...rest).legal;
const both = (rules, ...rest) => [legal(rules, trip('lingcod', ...rest)), legal(rules, trip('halibut', ...rest))];

test('exactly the species of the changed page are not confirmed, until a right approval', () => {
  assert.deepEqual(both(cycle.before), ['reviewed season', 'reviewed season']);
  assert.deepEqual(both(cycle.changed), ['unverified', 'reviewed season']);
  assert.deepEqual(both(cycle.approved), ['reviewed season', 'reviewed season']);
  assert.deepEqual(both(cycle.footer_only), ['reviewed season', 'reviewed season'], 'a new footer changes nothing');
});

test('a trip for two fish is not confirmed when the page of one of them changed', () => {
  const rockfish = rules => ({...rules, species: {...rules.species, rockfish: rules.species.halibut}});
  assert.equal(legal(rockfish(cycle.before), trip('reef')), 'reviewed season');
  assert.equal(legal(rockfish(cycle.changed), trip('reef')), 'unverified');
});

test('both days of an overnight trip, in both regions that go by the rule', () => {
  // On main a trip is one day. K-07 gives it a second one; its own check reads the same pages for both.
  for (const region of REGIONS) for (const day of ['2027-03-21', '2027-03-22']) {
    assert.equal(legal(cycle.changed, trip('lingcod', day), region), 'unverified', region.id + ' ' + day);
    assert.equal(legal(cycle.approved, trip('lingcod', day), region), 'reviewed season', region.id + ' ' + day);
  }
});

test('the message says so first, in the words that the card shows Graham, and both changes are news', () => {
  const [before, changed, approved] = ['before', 'changed', 'approved'].map(name => assess(cycle[name], trip('lingcod')));
  assert.equal(alertMessage(trip('lingcod'), REGIONS[0], changed, 'update').split('\n')[1], cycle.message);
  assert.doesNotMatch(alertMessage(trip('lingcod'), REGIONS[0], approved, 'update'), /NOT CONFIRMED/);
  assert.equal(alertDecision(before, changed), 'update');
  assert.equal(alertDecision(changed, approved), 'update');
});
