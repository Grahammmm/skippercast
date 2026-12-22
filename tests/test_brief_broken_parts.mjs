// AGE-5157 (Duet task Grahammmm/duet-hermes#564): one unreadable part of a feed is a gap in the brief. It never takes the
// brief down with it, never hides a gale and never reads as weather.
import test from 'node:test';
import assert from 'node:assert/strict';
import daily from './fixtures/brief/monterey-daily.json' with {type: 'json'};
import forecast from './fixtures/brief/monterey-forecast.json' with {type: 'json'};

const {buildRegionalBrief} = await import('../web/brief/model.ts');
const {sample} = await import('../web/map/forecast-grid.ts');
const now = new Date(Date.parse(forecast.fetchedAt) + 10 * 60_000), iso = h => new Date(now.getTime() + h * 3_600_000).toISOString();
const place = {id: 'monterey', name: 'Monterey', lat: 36.62, lon: -121.9, timezone: 'America/Los_Angeles', port: 'Monterey'};
const GALE = {id: 'gale', event: 'Gale Warning', headline: 'Gale Warning', onset: iso(-1), ends: iso(12), expires: iso(12)};
const [ALERTS] = Object.entries(daily.sources).find(([, s]) => s.kind === 'advisory');
const [BUOY] = Object.entries(daily.sources).find(([, s]) => s.kind === 'observation' && s.data?.station);
function brief(change = () => {}) {
  const feed = structuredClone(daily);
  for (const s of Object.values(feed.sources)) if (s.kind === 'advisory') { s.status = 'ok'; s.checked_at = iso(-.2); s.data = {alerts: []}; }
  feed.sources[ALERTS].data.alerts = [GALE];
  change(feed);
  return buildRegionalBrief({daily: feed, forecast, place, profile: 'boat', date: iso(0).slice(0, 10), now});
}
const tile = (b, id) => b.tiles.find(t => t.id === id);

test('an unreadable tide, buoy, landing or color list leaves the gale and the other tiles in place', () => {
  const whole = brief();
  assert.deepEqual(whole.alerts.map(a => a.event), ['Gale Warning']);
  assert.ok(tile(whole, 'wind').value !== null);
  for (const [name, change] of [
    ['tides', f => { f.sources.tides.data.predictions = 'MM'; }], ['tide rows', f => { f.sources.tides.data.predictions = [null, 7, 'x']; }],
    ['buoy', f => { f.sources[BUOY].data.observations = 'MM MM'; }], ['buoy rows', f => { f.sources[BUOY].data.observations = [null]; }],
    ['landing reports', f => { f.reports = 'x'; }], ['landing rows', f => { f.reports = [null]; }],
    ['ocean color', f => { f.sources.chlorophyll = {id: 'chlorophyll', name: 'x', kind: 'observation', url: '', status: 'ok', checked_at: iso(-1), data: {sample_at: iso(-9), samples: 'x'}}; }],
  ]) {
    const b = brief(change);
    assert.deepEqual(b.alerts.map(a => a.event), ['Gale Warning'], name);
    assert.equal(tile(b, 'wind').value, tile(whole, 'wind').value, name);
  }
});

test('an alert nobody can read leaves the check open, and a readable gale beside it still shows', () => {
  const unchecked = b => b.missing.includes('Current marine alert check unavailable');
  assert.equal(unchecked(brief(f => { f.sources[ALERTS].data.alerts = []; })), false);
  for (const alerts of [[{event: 42}], [null], 'x']) {
    const b = brief(f => { f.sources[ALERTS].data.alerts = alerts; });
    assert.deepEqual(b.alerts, [], JSON.stringify(alerts));
    assert.ok(unchecked(b), JSON.stringify(alerts));
  }
  const both = brief(f => { f.sources[ALERTS].data.alerts = [{event: 42}, GALE]; });
  assert.deepEqual(both.alerts.map(a => a.event), ['Gale Warning']);
});

test('impossible readings are gaps: buoy water, tide heights and forecast values', () => {
  const water = c => tile(brief(f => { f.sources[BUOY].data = {...f.sources[BUOY].data, units: {WTMP: 'degC'}, observations: [{time: iso(-.5), WTMP: c}]}; }), 'water').value;
  assert.equal(water(14), 57.2); assert.equal(water(99), null); assert.equal(water(-40), null);
  assert.equal(tile(brief(f => { for (const p of f.sources.tides.data.predictions) p.height_ft *= 40; }), 'tide').value, null);
  const series = (variable, unit, value) => sample({utc_offset_seconds: 0, hourly_units: {time: 'unixtime', [variable]: unit}, hourly: {time: [3600], [variable]: [value]}}, variable, 3600, unit);
  for (const [variable, unit, good, bad] of [['wind_speed_10m', 'kn', 60, 640], ['wind_gusts_10m', 'kn', 80, 700], ['wave_height', 'ft', 40, 220], ['wave_period', 's', 22, 90]])
    assert.deepEqual([series(variable, unit, good), series(variable, unit, 0), series(variable, unit, bad)], [good, 0, null], variable);
});
