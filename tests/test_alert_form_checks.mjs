// SC1537-07, K-07: the trip alerts form offers only today to 90 days ahead in the region's
// zone and says in plain words, before anything is sent, what is still missing or wrong
// (web/alerts.ts dateRange; web/trip-form.ts draftProblem; web/app/TripAlerts.tsx). server/trips.ts still checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const {dateRange} = await import('../web/alerts.ts');
const {draftProblem, newDraft} = await import('../web/trip-form.ts');
const {t} = await import('../web/i18n.ts');

const DATE = 'Choose a date from today to 90 days ahead.';
const HOURS = 'Choose whole local hours for this window.';
const GUST = 'The gust limit cannot be lower than the wind limit.';
const RANGE = {min: '2026-10-31', max: '2027-01-29'};
const form = (over = {}) => ({...newDraft('2026-11-02', 'reef'), travel_mode: 'boat', point: 'central', wind_limit: '12', gust_limit: '16', sea_limit: '3', ...Object.fromEntries(Object.entries(over).map(([k, v]) => [k, String(v)]))});
const COAST = {id: 'coast', species: ['reef'], forecast_points: [{id: 'central', name: 'Central'}]};
const formProblem = (draft, range) => { const p = draftProblem(draft, COAST, range); return p && t(p.id); };

test('the range starts on today in the port\'s zone, not UTC\'s, and ends 90 calendar days later', () => {
  const now = Date.parse('2026-11-01T06:30:00Z');
  assert.deepEqual(dateRange('America/Los_Angeles', now), {min: '2026-10-31', max: '2027-01-29'}, 'still the evening before in Los Angeles');
  assert.deepEqual(dateRange('Pacific/Honolulu', now), {min: '2026-10-31', max: '2027-01-29'});
  assert.deepEqual(dateRange('America/New_York', now), {min: '2026-11-01', max: '2027-01-30'});
  assert.deepEqual(dateRange('UTC', Date.parse('2026-11-01T23:59:00Z')), {min: '2026-11-01', max: '2027-01-30'});
  assert.deepEqual(dateRange('Pacific/Honolulu', Date.parse('2026-11-01T09:59:00Z')), {min: '2026-10-31', max: '2027-01-29'}, '23:59 HST');
});

test('a range over a clock change ends on the calendar day 90 ahead, as the server\'s plusDays does', () => {
  // 00:30 PDT on 10-26; the clocks go back on 11-01, so now + 90×24 h would still read 01-23 locally.
  const now = Date.parse('2026-10-26T07:30:00Z');
  assert.deepEqual(dateRange('America/Los_Angeles', now), {min: '2026-10-26', max: '2027-01-24'});
  assert.equal(new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(new Date(now + 90 * 86400000)), '2027-01-23', 'the off-by-one the design avoids');
  assert.deepEqual(dateRange('America/Los_Angeles', Date.parse('2026-03-08T08:30:00Z')), {min: '2026-03-08', max: '2026-06-06'}, 'spring forward');
  assert.deepEqual(dateRange('UTC', Date.parse('2026-12-28T00:00:00Z')), {min: '2026-12-28', max: '2027-03-28'}, 'across the year');
});

test('the first and last offered days pass; one day either side is refused with the date message', () => {
  assert.equal(formProblem(form({date: RANGE.min}), RANGE), null);
  assert.equal(formProblem(form({date: RANGE.max}), RANGE), null);
  assert.equal(formProblem(form({date: '2026-10-30'}), RANGE), DATE, 'yesterday');
  assert.equal(formProblem(form({date: '2027-01-30'}), RANGE), DATE, '91 days ahead');
  assert.equal(formProblem(form({date: '2025-11-02'}), RANGE), DATE, 'last year');
});

test('a garbage, impossible, empty or loosely written date is refused with the date message', () => {
  for (const date of ['2026-13-40', '', '2026-11-2', '2026-11-02T00:00', ' 2026-11-02', '11/02/2026', 'null', 'undefined'])
    assert.equal(formProblem(form({date}), RANGE), DATE, JSON.stringify(date));
  const yearEnd = {min: '2026-12-28', max: '2027-03-28'};
  assert.equal(formProblem(form({date: '2026-12-31'}), yearEnd), null);
  assert.equal(formProblem(form({date: '2026-13-01'}), yearEnd), DATE, 'sorts inside the range as text but is no day');
  assert.equal(formProblem(form({date: '2026-12-32'}), yearEnd), DATE);
  const feb = {min: '2026-02-25', max: '2026-03-04'};
  assert.equal(formProblem(form({date: '2026-02-30'}), feb), DATE, 'no 30 February');
  assert.equal(formProblem(form({date: '2026-02-28'}), feb), null);
});

test('a return at or before the launch hour is the next day, not a mistake', () => {
  for (const [start_hour, end_hour] of [[7, 7], [13, 7], [7, 8], [0, 23], [23, 0]]) assert.equal(formProblem(form({start_hour, end_hour}), RANGE), null, `${start_hour} to ${end_hour}`);
});

test('a gust limit below the wind limit is refused; equal passes', () => {
  assert.equal(formProblem(form({wind_limit: 12, gust_limit: 11}), RANGE), GUST);
  assert.equal(formProblem(form({wind_limit: 12, gust_limit: 11.5}), RANGE), GUST);
  assert.equal(formProblem(form({wind_limit: 12, gust_limit: 12}), RANGE), null);
});

test('an empty or unreadable hour never passes, and a blank limit is complete', () => {
  for (const bad of ['', 'NaN', '7.5', '24', '-1']) for (const field of ['start_hour', 'end_hour']) assert.equal(formProblem(form({[field]: bad}), RANGE), HOURS, `${field} ${bad}`);
  for (const field of ['wind_limit', 'gust_limit', 'sea_limit']) assert.equal(formProblem(form({[field]: ''}), RANGE), null, field);
  for (const [field, word] of [['wind_limit', 'wind'], ['gust_limit', 'gust'], ['sea_limit', 'sea']]) assert.match(formProblem(form({[field]: 'NaN'}), RANGE), new RegExp(word), field);
});

test('several problems at once report only the first, from the top of the form down', () => {
  const all = {travel_mode: '', date: '2027-02-09', start_hour: '', wind_limit: 12, gust_limit: 10};
  assert.equal(formProblem(form(all), RANGE), 'Say how you are going first.');
  assert.equal(formProblem(form({...all, travel_mode: 'boat'}), RANGE), DATE);
  assert.equal(formProblem(form({...all, travel_mode: 'boat', date: '2026-11-02'}), RANGE), HOURS);
  assert.equal(formProblem(form({...all, travel_mode: 'boat', date: '2026-11-02', start_hour: 5}), RANGE), GUST);
});

test('the form\'s default date (tomorrow) is always inside the offered range', async () => {
  const {alertDate} = await import('../web/alerts.ts');
  for (const iso of ['2026-11-01T06:30:00Z', '2026-10-26T07:30:00Z', '2026-12-31T23:30:00Z', '2026-03-08T09:59:00Z']) {
    const now = Date.parse(iso), range = dateRange('America/Los_Angeles', now);
    assert.equal(formProblem(form({date: alertDate('America/Los_Angeles', now)}), range), null, iso);
  }
});

test('the dialog offers the range on the date input and checks before any request is sent', () => {
  const src = readFileSync(new URL('../web/app/TripAlerts.tsx', import.meta.url), 'utf8'), fields = readFileSync(new URL('../web/app/TripForm.tsx', import.meta.url), 'utf8');
  assert.match(src, /range = dateRange\(region\.timezone\)/, 'computed at render from the region zone');
  assert.match(fields, /<input \{\.\.\.field\('date'\)\} type="date" min=\{range\.min\} max=\{range\.max\} \/>/);
  const save = src.slice(src.indexOf('const save = async'), src.indexOf('const act = '));
  const check = save.indexOf('const wrong = draftProblem(draft, region, dateRange(region.timezone));'), stop = save.indexOf('if (wrong) { setStatus(null); focusField(wrong.field); return; }');
  assert.ok(check > 0 && stop > check, 'save checks the form first and stops with the message, on its field');
  assert.ok(save.indexOf("api('trips'") > stop, 'the request comes only after the check');
  assert.equal(save.match(/api\(/g)?.length, 1, 'no other request in save');
});

// SC1822-03: Use again starts the form from a saved trip and sends nothing. K-07: limits copy only from a trip where the skipper typed them.
const {reuseTrip, reuseStatus, reuseLimitsNote} = await import('../web/alerts.ts');
const deepFreeze = o => { for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v); return Object.freeze(o); };
const REGION = deepFreeze({id: 'central', timezone: 'America/Los_Angeles', species: ['rockfish', 'lingcod'], forecast_points: [{id: 'sur', name: 'Point Sur'}, {id: 'mry', name: 'Monterey'}]});
const SAVED = {id: 't1', region: 'central', date: '2026-10-24', point: 'mry', species: 'lingcod', start_hour: 6, end_hour: 11, wind_limit: 9, gust_limit: 14, sea_limit: 2.5, travel_mode: 'boat'};

test('reuse_upcoming_and_past_copy_exact_window: area, species, hours and limits as stored; the source is untouched and its date is never copied', () => {
  const source = deepFreeze({...SAVED});
  assert.deepEqual(reuseTrip(source, REGION), {fields: {travel_mode: 'boat', point: 'mry', start_hour: 6, end_hour: 11, wind_limit: 9, gust_limit: 14, sea_limit: 2.5}, species: 'lingcod', omitted: []});
  assert.equal(formProblem(form({date: ''}), RANGE), DATE, 'an empty date is refused before any request');
});

test('reuse_retired_area_and_species_are_named: only what still exists is copied', () => {
  const retiredArea = reuseTrip({...SAVED, point: 'gone'}, REGION);
  assert.ok(!('point' in retiredArea.fields)); assert.deepEqual(retiredArea.omitted, ['area']); assert.equal(retiredArea.species, 'lingcod');
  const retiredSpecies = reuseTrip({...SAVED, species: 'halibut'}, REGION);
  assert.deepEqual([retiredSpecies.species, retiredSpecies.fields.point, retiredSpecies.omitted], [null, 'mry', ['species']]);
  assert.deepEqual(reuseTrip({...SAVED, point: 'gone', species: 'halibut'}, REGION).omitted, ['area', 'species']);
  assert.deepEqual(reuseTrip({...SAVED, region: 'north'}, REGION).omitted, ['area'], 'the same point id from another region is not the same area');
  assert.deepEqual(reuseTrip({...SAVED, region: undefined}, REGION).omitted, ['area']);
  assert.equal(reuseTrip(SAVED, {...REGION, species: ['rockfish'], target_options: [{id: 'lingcod', name: 'Lingcod'}]}).species, null, 'listed only as a target option is not listed');
  assert.deepEqual(reuseTrip(SAVED, {...REGION, species: [], forecast_points: []}).omitted, ['area', 'species']);
  assert.equal(reuseStatus(['area', 'species']), 'Window copied. Choose a date, then save. Area was not copied because it is no longer offered in this region. Alert species was not copied because it is no longer listed in this region.');
  assert.equal(reuseStatus([]), 'Window copied. Choose a date, then save.');
});

test('reuse_numeric_fields_are_not_scaled_or_invented: bad numbers are left out and reported', () => {
  const r = reuseTrip(deepFreeze({...SAVED, sea_limit: 0.5, wind_limit: 1, gust_limit: 40}), REGION);
  assert.deepEqual([r.fields.sea_limit, r.fields.wind_limit, r.fields.gust_limit], [0.5, 1, 40]);
  for (const bad of [{start_hour: undefined}, {start_hour: 7.5}, {end_hour: 24}, {start_hour: NaN}]) {
    const got = reuseTrip({...SAVED, ...bad}, REGION);
    assert.deepEqual(got.omitted, ['hours'], JSON.stringify(bad)); assert.ok(!('start_hour' in got.fields) && !('end_hour' in got.fields));
  }
  for (const [bad, left] of [[{gust_limit: 41}, [9, undefined]], [{gust_limit: 8}, [undefined, undefined]], [{gust_limit: Infinity}, [9, undefined]]]) {
    const got = reuseTrip({...SAVED, ...bad}, REGION);
    assert.deepEqual([got.omitted, got.fields.wind_limit, got.fields.gust_limit, got.fields.sea_limit], [['limits'], ...left, 2.5], JSON.stringify(bad));
  }
  assert.deepEqual(reuseTrip({...SAVED, start_hour: 20, end_hour: 5}, REGION).omitted, [], 'an overnight trip copies');
  assert.deepEqual(reuseTrip({...SAVED, start_hour: 20, end_hour: 5, travel_mode: null}, REGION).omitted, ['hours', 'limits'], 'the old form never saved one');
});

test('reuse_sends_nothing_until_explicit_save: Use again has no network or storage path, and says where the limits come from', () => {
  assert.equal(reuseLimitsNote('2026-10-24'), 'Limits copied from your saved trip on 2026-10-24; you can change them before saving.');
  const src = readFileSync(new URL('../web/app/TripAlerts.tsx', import.meta.url), 'utf8'), handler = src.slice(src.indexOf('const useAgain = (trip'), src.indexOf('/** Cancel returns focus'));
  assert.ok(handler.length > 100 && !/api\(|refresh|ack\(|fetch|localStorage|sessionStorage|enablePush|location|submit|requestSubmit/.test(handler), 'Use again only fills the form');
  assert.match(handler, /focusField\('date'\)/, 'and asks for a new date');
  assert.match(readFileSync(new URL('../web/app/TripForm.tsx', import.meta.url), 'utf8'), /<Button type="submit" variant="primary" disabled=\{disabled\}>\{saveLabel \?\? t\('alerts\.save', lang\)\}<\/Button>/);
  assert.equal(JSON.parse(readFileSync(new URL('../catalog/app/strings.json', import.meta.url), 'utf8')).strings['alerts.save'].en, 'Save this fishing window');
});
