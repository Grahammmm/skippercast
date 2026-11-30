// The "when is the fleet usually out" month fact (Fable ADVISOR-EVAL §9b, F05 item 5): the reviewed words in
// catalog/advisor/fleet-months.json reach get_port_report for the port's local month, words only (no counts,
// shares or per-day numbers), with a note that it is not a forecast, a bite rating or a season answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const {fleetMonths, FLEET_MONTHS_NOTE} = await import('../server/advisor/answers/fleet-months.ts');
const catalog = JSON.parse(readFileSync(new URL('../catalog/advisor/fleet-months.json', import.meta.url), 'utf8'));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

test('the catalog keeps words only: every port has all 12 months in a known band and no digit anywhere in its values', () => {
  assert.equal(catalog.review_required, true);
  for (const [port, entry] of Object.entries(catalog.ports)) {
    assert.deepEqual(Object.keys(entry.months), MONTHS, port);
    for (const w of Object.values(entry.months)) assert.ok(catalog.bands.includes(w), `${port}: ${w}`);
    assert.doesNotMatch(JSON.stringify(entry), /\d/, `${port} carries no counts, shares or per-day numbers`);
  }
});

test('fleetMonths: the local month in words, the whole year as one line, the honesty note; Jan-Mar almost never at Morro Bay', () => {
  const dec = fleetMonths('morro-bay', '2026-12-05');
  assert.deepEqual(dec.this_month, {month: 'Dec', usually: 'more than half the days', note: null});
  assert.equal(dec.by_month.split('; ').length, 12);
  assert.match(dec.by_month, /^Jan almost never; Feb almost never; Mar almost never; Apr more than half the days; May most days; Jun almost every day;/);
  assert.equal(dec.note, FLEET_MONTHS_NOTE);
  assert.match(dec.note, /not a forecast, not a bite rating, no numbers/);
  assert.match(dec.note, /get_rules/);
  assert.equal(dec.review_required, true);
  assert.doesNotMatch(JSON.stringify(dec), /\d/);
  const apr = fleetMonths('morro-bay', '2027-04-10');
  assert.match(apr.this_month.note, /fewer April days in recent years/);
  assert.equal(fleetMonths('morro-bay', '2026-07-01').this_month.usually, 'almost every day');
});

test('fleetMonths: no reviewed table means null, never a guess', () => {
  assert.equal(fleetMonths('port-san-luis', '2026-12-05'), null);
  assert.equal(fleetMonths('nowhere', '2026-12-05'), null);
  assert.equal(fleetMonths('morro-bay', 'bad-date'), null);
});
