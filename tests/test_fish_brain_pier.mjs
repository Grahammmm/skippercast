// Fish Brain wave 2 slice (b) pier (AGE-2378): CDFW's public piers, jetties and breakwaters (D0359,
// scripts/advisor/import-fish-brain-piers.mjs -> catalog/advisor/fish-brain-piers.json -> the spot index's `pier` list) and
// the pier mode of the spot evaluator (server/advisor/fish-brain-spot.ts evaluatePier). Contracts: (1) records keep CDFW's
// facts only (closed listing, kind, licence codes) and the index copies them; (2) a pier answer is gated by closures,
// rules, the closed listing, marine alerts (wave 2 sca: a Small Craft Advisory is named on a pier, not a skip), the surf zone forecast in force (a High Surf Warning skips any structure;
// on a jetty or breakwater any high-surf headline or a surf line over the limit skips) and the gust limit, and fails closed
// without a surf forecast; (3) a go names the structure, the window and the licence rule, and never a boat range or a
// beach exposure. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const PIERS = read('../catalog/advisor/fish-brain-piers.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const SURF = read('./fixtures/fish-brain-replay-1210/fish-brain-surf.json');
const {pierRecord, LICENCE_NOTES, VERSION} = await import('../scripts/advisor/import-fish-brain-piers.mjs');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const SURF_MOD = await import('../server/advisor/fish-brain-surf.ts');
const {localSurfAt} = SURF_MOD;
const OPEN = [{species: 'surfperch', checked: '2026-11-30'}];
const POINTS = [{id: 'north', name: 'Point Estero', latitude: 35.45, longitude: -121.02}, {id: 'avila', name: 'Off Avila', latitude: 35.1, longitude: -120.82}];
const feature = (pier, notes = ' ', c = [-120.906, 35.449]) => ({properties: {OBJECTID: 1, pier, county: 'San Luis Obispo', notes}, geometry: {type: 'Point', coordinates: c}});

test('pier records keep CDFW facts only, and the index copies them', () => {
  assert.equal(PIERS.version, VERSION);
  assert.equal(PIERS.source.licence, 'CC BY 4.0');
  assert.match(PIERS.source.sha256, /^[0-9a-f]{64}$/);
  const closed = pierRecord(feature('Avila Pier (Closed)', 'Closed'), POINTS);
  assert.deepEqual([closed.id, closed.name, closed.kind, closed.listed_closed], ['avila-pier', 'Avila Pier', 'pier', true]);
  assert.equal(pierRecord(feature('Morro Bay North Jetty'), POINTS).kind, 'jetty');
  assert.equal(pierRecord(feature('Port San Luis Breakwater'), POINTS).kind, 'breakwater');
  assert.deepEqual(pierRecord(feature('Some Pier', 'L2'), POINTS).licence_notes, [LICENCE_NOTES.L2]);
  assert.equal(pierRecord(feature('Some Pier'), POINTS).listed_closed, false);
  assert.ok(pierRecord(feature('Far Pier', ' ', [-121.4, 35.9]), POINTS).unknowns.some(u => u.id === 'forecast_point'), 'a far forecast point is named');
  assert.equal(pierRecord({properties: {pier: ''}, geometry: null}, POINTS), null);
  assert.deepEqual(INDEX.pier.map(p => [p.id, p.kind, p.listed_closed]), PIERS.piers.map(p => [p.id, p.kind, p.listed_closed]));
  assert.ok(INDEX.pier.every(p => p.unknowns.some(u => u.id === 'owner_status')), 'the owner\'s status is always an unknown');
  assert.deepEqual(INDEX.pier.filter(p => p.listed_closed).map(p => p.id), ['avila-pier']);
  assert.ok(INDEX.pier.every(p => p.id in DAY.closures.places), 'every pier is closure-screened in the frozen day');
});

const day = {...DAY, as_of: '2026-12-09T01:00:00Z'};             // the 22:35Z surf issue (covering the frozen day) is in force
const SURF_AT = localSurfAt(SURF, INDEX, day.as_of);
const calm = (place, over = {}) => ({[place]: {...SURF_AT[place], hours: SURF_AT[place].hours.map(h => ({...h, max_ft: 2})), headlines: [], ...over}});
const pier = (place, over = {}) => ({mode: 'pier', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch',
  species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3, ...over});
const run = (place, req = {}, inp = {}) => evaluateSpot(pier(place, req), {index: INDEX, day, rules: OPEN, local_surf: calm(place), ...inp});

test('a pier answer: go names the pier, window and licence rule; never a boat range or a beach exposure', () => {
  const go = run('cayucos-pier');
  assert.equal(go.decision, 'go', go.reasons.join(' | '));
  assert.equal(go.mode, 'pier');
  assert.match(go.instruction, /^Fish from Cayucos Pier on 2026-12-10, \d\d:\d\d-\d\d:\d\d Pacific\.$/);
  assert.ok(go.reasons.some(r => /no fishing licence is needed on a public pier \(14 CCR 1\.88\)/.test(r)));
  assert.ok(go.reasons.some(r => /under your 40 kt limit/.test(r)));
  assert.equal(go.trip, null);
  assert.equal(go.exposure, null);
  assert.ok(go.unknowns.some(u => u.id === 'owner_status'));
  assert.match(go.data.local_surf, /^NWS Surf Zone Forecast KLOX CAZ340, the highest line \(facing not measured here\) issued 2026-12-08T22:35:00Z$/);
});

test('pier gates fail closed and skip on hazards', () => {
  const r = (place, req, inp) => run(place, req, inp);
  assert.equal(r('cayucos-pier', {max_gust_kt: 1}).decision, 'skip', 'gusts over the limit');
  assert.match(r('cayucos-pier', {max_gust_kt: 1}).reasons[0], /over your 1 kt limit/);
  const warn = r('cayucos-pier', {}, {local_surf: calm('cayucos-pier', {headlines: ['HIGH SURF WARNING THROUGH 3 PM THURSDAY']})});
  assert.equal(warn.decision, 'skip');
  assert.match(warn.reasons[0], /HIGH SURF WARNING.*may damage piers and jetties/);
  const adv = r('cayucos-pier', {}, {local_surf: calm('cayucos-pier', {headlines: ['HIGH SURF ADVISORY THROUGH 3 PM THURSDAY']})});
  assert.equal(adv.decision, 'go', 'an advisory alone does not close a pier');
  assert.ok(adv.reasons.some(x => /HIGH SURF ADVISORY/.test(x)), 'but it is named');
  // Jetties and breakwaters: any high-surf headline, or a zone surf line over the limit, skips.
  const jetty = r('port-san-luis-breakwater', {}, {local_surf: calm('port-san-luis-breakwater', {headlines: ['HIGH SURF ADVISORY THROUGH 3 PM THURSDAY']})});
  assert.equal(jetty.decision, 'skip');
  assert.match(jetty.reasons[0], /wash over jetties and breakwaters/);
  assert.equal(r('port-san-luis-breakwater').decision, 'go');
  assert.equal(r('port-san-luis-breakwater', {surf_limit_ft: 1}).decision, 'skip');
  assert.match(r('port-san-luis-breakwater', {surf_limit_ft: 1}).reasons[0], /reaches 2 ft, above your 1 ft limit on a breakwater/);
  // Listed closed, in or touching a protected area, unscreened, no surf forecast, rules.
  assert.equal(r('avila-pier', {}, {local_surf: calm('avila-pier')}).decision, 'skip');
  const touch = r('morro-bay-north-t-pier', {}, {local_surf: calm('morro-bay-north-t-pier')});
  assert.equal(touch.decision, 'cannot-recommend');
  assert.match(touch.reasons[0], /touches Morro Bay SMRMA/);
  const inside = {...day, closures: {...day.closures, places: {...day.closures.places, 'cayucos-pier': [{name: 'X SMR', how: 'inside'}]}}};
  assert.equal(r('cayucos-pier', {}, {day: inside}).decision, 'do-not-target');
  const unscreened = {...day, closures: {...day.closures, places: Object.fromEntries(Object.entries(day.closures.places).filter(([k]) => k !== 'cayucos-pier'))}};
  assert.equal(r('cayucos-pier', {}, {day: unscreened}).decision, 'cannot-recommend');
  const none = r('cayucos-pier', {}, {local_surf: {}});
  assert.equal(none.decision, 'cannot-recommend');
  assert.match(none.reasons.join(' '), /no NWS surf zone forecast in force covers this structure/);
  const late = r('cayucos-pier', {}, {local_surf: calm('cayucos-pier', {issued_at: '2026-12-09T09:42:00Z'})});
  assert.equal(late.decision, 'cannot-recommend', 'a surf forecast from after the replay time is not used');
  assert.equal(r('cayucos-pier', {}, {rules: [{species: 'surfperch', checked: '2026-11-30', closed: [DAY.date]}]}).decision, 'do-not-target');
  assert.equal(r('cayucos-pier', {}, {rules: null}).decision, 'cannot-recommend');
  assert.equal(r('cayucos-pier', {place: 'no-such-pier'}).decision, 'cannot-recommend');
  assert.equal(r('cayucos-pier', {date: '2026-12-11'}).decision, 'no-call');
});

test('wrapped NWS headlines are read end to end: the issue text through localSurfAt into the pier gates (RETURN 1)', () => {
  const {headlinesOf} = SURF_MOD;
  assert.deepEqual(headlinesOf('X\n...HIGH SURF WARNING THROUGH 3 PM\nTHURSDAY...\n\n.TODAY...\nSurf Height...2 ft'), ['HIGH SURF WARNING THROUGH 3 PM THURSDAY']);
  assert.deepEqual(headlinesOf('...HIGH SURF ADVISORY THROUGH 3 PM THURSDAY...\n...BEACH HAZARDS STATEMENT\nTHROUGH FRIDAY...'),
    ['HIGH SURF ADVISORY THROUGH 3 PM THURSDAY', 'BEACH HAZARDS STATEMENT THROUGH FRIDAY']);
  assert.deepEqual(headlinesOf('...HIGH SURF WARNING IN EFFECT\nTHROUGH\n\n.TODAY...'), ['HIGH SURF WARNING IN EFFECT THROUGH'], 'unclosed: the words are kept');
  // The frozen issue in force at the replay time, with its one-line advisory rewritten as a wrapped headline.
  const issue = SURF.issues.find(i => i.issued_at === '2026-12-08T22:35:00Z');
  const LINE = '...HIGH SURF ADVISORY THROUGH 3 PM THURSDAY...';
  assert.ok(issue.text.includes(LINE));
  const wrapped = words => ({...SURF, issues: SURF.issues.map(i => i === issue ? {...i, text: i.text.replace(LINE, words)} : i)});
  const answer = (place, words, req = {}) => evaluateSpot(pier(place, req), {index: INDEX, day, rules: OPEN, local_surf: localSurfAt(wrapped(words), INDEX, day.as_of)});
  const warn = answer('cayucos-pier', '...HIGH SURF WARNING THROUGH 3 PM\nTHURSDAY...');
  assert.equal(warn.decision, 'skip');
  assert.match(warn.reasons[0], /"HIGH SURF WARNING THROUGH 3 PM THURSDAY": NWS says powerful waves may damage piers and jetties/);
  const wash = answer('port-san-luis-breakwater', '...HIGH SURF\nADVISORY THROUGH 3 PM THURSDAY...', {surf_limit_ft: 40});
  assert.equal(wash.decision, 'skip');
  assert.match(wash.reasons[0], /"HIGH SURF ADVISORY THROUGH 3 PM THURSDAY": waves can wash over jetties and breakwaters/);
  const named = answer('cayucos-pier', '...HIGH SURF ADVISORY THROUGH\n3 PM THURSDAY...');
  assert.equal(named.decision, 'go', 'an advisory alone does not close a pier');
  assert.ok(named.reasons.some(x => /carries "HIGH SURF ADVISORY THROUGH 3 PM THURSDAY"/.test(x)), 'but it is named');
});

// Wave 2 sca: a marine alert NWS issues for small boats only (Small Craft Advisory, exact name) is named on a pier go, not a
// skip; it still skips a jetty or breakwater, and every other marine alert (or an unknown name) still skips a pier.
// Believable bug: the pier's own gust and high-surf gates never run on a Small Craft Advisory day, or a Gale Warning slips through.
test('a Small Craft Advisory is named on a pier, not a skip; a jetty, breakwater or any other marine alert still skips', () => {
  const withAlert = (event, onset = '2026-12-09T19:20:00-08:00', ends = '2026-12-10T21:00:00-08:00') =>
    ({...day, alerts: {...day.alerts, PZZ645: {...day.alerts.PZZ645, alerts: [{event, onset, ends}]}}});
  const sca = run('cayucos-pier', {}, {day: withAlert('Small Craft Advisory')});
  assert.equal(sca.decision, 'go', sca.reasons.join(' | '));
  assert.match(sca.reasons[0], /under your 40 kt limit; the NWS Small Craft Advisory over the coastal waters \(PZZ645\) until Thu, Dec 10, 9:00 PM Pacific is a warning for small boats, not for a pier$/);
  for (const place of ['port-san-luis-breakwater', 'morro-bay-north-jetty']) {
    const jetty = run(place, {}, {day: withAlert('Small Craft Advisory'), local_surf: calm(place)});
    assert.equal(jetty.decision, 'skip', place);
    assert.match(jetty.reasons[0], /an NWS Small Craft Advisory covers this coast during your free time/);
  }
  for (const event of ['Gale Warning', 'Hazardous Seas Warning', 'Special Marine Warning', 'Small Craft Advisory for Hazardous Seas']) {
    const x = run('cayucos-pier', {}, {day: withAlert(event)});
    assert.equal(x.decision, 'skip', event);
    assert.equal(x.reasons[0], `an NWS ${event} covers this coast during your free time`);
  }
  const both = {...day, alerts: {...day.alerts, PZZ645: {...day.alerts.PZZ645, alerts: [
    {event: 'Small Craft Advisory', onset: null, ends: null}, {event: 'Gale Warning', onset: null, ends: null}]}}};
  assert.equal(run('cayucos-pier', {}, {day: both}).decision, 'skip', 'a gale beside the advisory still skips');
  const reversed = {...both, alerts: {...both.alerts, PZZ645: {...both.alerts.PZZ645, alerts: [...both.alerts.PZZ645.alerts].reverse()}}};
  assert.match(run('cayucos-pier', {}, {day: reversed}).reasons[0], /an NWS Gale Warning covers this coast/, 'in either order');
  // The advisory never stands in for a missing check or a pier hazard: those still decide.
  const noSurf = run('cayucos-pier', {}, {day: withAlert('Small Craft Advisory'), local_surf: {}});
  assert.equal(noSurf.decision, 'cannot-recommend');
  const warned = run('cayucos-pier', {}, {day: withAlert('Small Craft Advisory'), local_surf: calm('cayucos-pier', {headlines: ['HIGH SURF WARNING THROUGH 3 PM THURSDAY']})});
  assert.equal(warned.decision, 'skip');
  assert.match(warned.reasons[0], /HIGH SURF WARNING.*may damage piers and jetties/);
  assert.match(run('cayucos-pier', {}, {day: withAlert('Small Craft Advisory', null, null)}).reasons[0], /\(PZZ645\) is a warning for small boats/);
  const after = run('cayucos-pier', {}, {day: withAlert('Small Craft Advisory', '2026-12-10T18:00:00-08:00')});
  assert.equal(after.decision, 'go');
  assert.ok(!after.reasons.some(r => /Small Craft/.test(r)), 'an advisory outside the free time is not named');
  assert.equal(run('cayucos-pier', {max_gust_kt: 1}, {day: withAlert('Small Craft Advisory')}).decision, 'skip', 'the gust limit still decides');
});

test('the frozen day as of its own clock: no pier reaches go without a surf forecast covering the day', () => {
  const surf = localSurfAt(SURF, INDEX, DAY.as_of);
  for (const p of INDEX.pier) {
    const x = evaluateSpot(pier(p.id, {max_gust_kt: 20}), {index: INDEX, day: DAY, rules: OPEN, local_surf: surf});
    assert.notEqual(x.decision, 'go', p.id);
  }
});
