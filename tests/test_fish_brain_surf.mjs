// Fish Brain wave 2 slice e1 (AGE-2378): the local surf check from frozen NWS Surf Zone Forecast issues
// (scripts/advisor/freeze-fish-brain-surf.mjs -> catalog/advisor/fish-brain-surf.json; server/advisor/fish-brain-surf.ts).
// Contracts: (1) every committed issue's periods are what the parser reads from its verbatim segment text, and every place
// in the spot index is zoned or named as left out; (2) UGC lines, period names and surf lines parse as NWS writes them, and
// anything unread is dropped and named, never guessed; (3) a replay uses only the latest issue made by its as-of and not
// expired; (4) a place's bound is the line its measured facing meets, else the highest line; (5) the frozen week's shore
// answers reach skip on the surf check where an issue covers the date, and a covering 2 ft check reaches go. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const SURF = read('./fixtures/fish-brain-replay-1210/fish-brain-surf.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const WEEK = read('./fixtures/fish-brain-replay-1210/fish-brain-week.json');
const {parseSegment, ugc, periodSpan, surfLine, VERSION, ZONES} = await import('../scripts/advisor/freeze-fish-brain-surf.mjs');
const {localSurfAt, issueAt, linesFor} = await import('../server/advisor/fish-brain-surf.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const wk = await import('../server/advisor/fish-brain-week.ts');
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay
const OPEN = ['rockfish', 'lingcod', 'surfperch'].map(species => ({species, checked: '2026-11-30'}));
const stretch = (lo, hi) => ({normal_deg: lo, normal_spread_deg: [lo, hi], unknowns: []});

test('the committed surf file re-parses from its verbatim segments and zones every indexed place', () => {
  assert.equal(SURF.version, VERSION);
  assert.equal(SURF.label, 'early, unproven');
  assert.equal(SURF.spots, INDEX.version, 'zoned against the current spot index');
  assert.ok(SURF.issues.length >= 2);
  for (const i of SURF.issues) {
    assert.match(i.text, /^CAZ340-346-\d{6}-\nSan Luis Obispo County Beaches-/, i.id);
    assert.match(i.product_sha256, /^[0-9a-f]{64}$/);
    const {periods, dropped, unread} = parseSegment(i.text, i.issued_at);
    assert.deepEqual(periods, i.periods, `${i.id} periods are the parser's output`);
    assert.deepEqual(dropped, i.dropped);
    assert.deepEqual(unread, i.unread ?? []);
    assert.ok(i.zones.every(z => ZONES.includes(z)));
  }
  const places = new Set([...INDEX.shore.map(s => s.habitat_id), ...(INDEX.pier ?? []).map(p => p.id)]);
  for (const p of places) assert.ok(p in SURF.places || p in SURF.unzoned, `${p} is zoned or named`);
  for (const p of Object.keys(SURF.places)) assert.ok(places.has(p), `${p} is an indexed place`);
  assert.equal(SURF.places['cayucos-beach'], 'CAZ340');
  assert.equal(SURF.places['rancho-guadalupe-dunes-county-park'], 'CAZ346', 'Guadalupe is in the Santa Barbara beach zone');
});

test('UGC lines, period names and surf lines parse as NWS writes them; the unread is dropped and named', () => {
  assert.deepEqual(ugc('CAZ340-346-100000-'), {zones: ['CAZ340', 'CAZ346'], expiry: '100000'});
  assert.deepEqual(ugc('CAZ340>342-091215-').zones, ['CAZ340', 'CAZ341', 'CAZ342']);
  assert.equal(ugc('nonsense-'), null);
  const issued = '2026-12-08T22:35:00Z'; // 2:35 PM PST Tuesday
  assert.deepEqual(periodSpan('THIS AFTERNOON THROUGH WEDNESDAY', issued), {start: '2026-12-08T15', end: '2026-12-09T18'});
  assert.deepEqual(periodSpan('THURSDAY', issued), {start: '2026-12-10T06', end: '2026-12-10T18'});
  assert.deepEqual(periodSpan('THURSDAY NIGHT', issued), {start: '2026-12-10T18', end: '2026-12-11T06'});
  assert.deepEqual(periodSpan('TODAY', '2026-12-08T10:19:00Z'), {start: '2026-12-08T06', end: '2026-12-08T18'});
  assert.equal(periodSpan('LATE WEEK', issued), null);
  assert.deepEqual(surfLine('Northwest Facing Beaches - 9 to 13 feet.'), {facing: 'Northwest', facing_deg: 315, text: 'Northwest Facing Beaches - 9 to 13 feet', max_ft: 13});
  assert.equal(surfLine('3 to 6 feet with sets to 8 feet.').max_ft, 8, 'the highest number on the line');
  assert.equal(surfLine('3 to 6 feet.').facing, null);
  assert.equal(surfLine('Moderate.'), null);
  const seg = 'CAZ340-346-100000-\nX-\n\n.TODAY...\nSurf Height...................Flat.\nRemarks.......................West swell.\n\n.SOMEDAY...\nSurf Height...................2 to 3 feet.\n\n.THURSDAY...\nSurf Height...................2 to 3 feet.\n';
  const {periods, dropped, unread} = parseSegment(seg, '2026-12-09T09:42:00Z');
  assert.deepEqual(periods.map(p => p.name), ['THURSDAY']);
  assert.deepEqual(dropped, ['TODAY: surf height not read', 'SOMEDAY: period name not read']);
  assert.deepEqual(unread.map(p => [p.name, p.hours.length]), [['TODAY', 12]], 'a named period without a read height keeps its hours');
  assert.equal(periods[0].hours.length, 12);
  assert.equal(periods[0].hours[0], '2026-12-10T06:00:00-08:00', 'hour keys match the frozen day');
});

// Wave 2 g (AGE-2378): NWS wraps a facing's surf line mid-sentence. The LOX SRF issued 2026-12-09 20:32Z (12:32 PM PST)
// wrote this period, and the parser used to read "feet Thursday." as a line of its own, find no number and drop the period.
test('a wrapped surf line continues its facing: the highest number of the whole sentence, the period kept', () => {
  const seg = ['CAZ340-346-101045-', 'San Luis Obispo County Beaches-', 'Santa Barbara Central Coast Beaches-', '1232 PM PST Wed Dec 9 2026', '',
    '...HIGH SURF ADVISORY THROUGH 9 PM SATURDAY...', '', '.THIS AFTERNOON THROUGH THURSDAY...',
    'Surf Height...................Northwest Facing Beaches - 12 to 16 feet with local sets',
    '                              to 18 feet today, decreasing to 10 to 15 feet Thursday.',
    '                              Southwest Facing Beaches - 5 to 8 feet, decreasing to 4 to 7',
    '                              feet Thursday.',
    'Thunderstorm Potential........None expected.', 'Remarks.......................West swell.', '',
    '.FRIDAY...', 'Surf Height...................Northwest Facing Beaches - 12 to 16 feet.', '                              Southwest Facing Beaches - 5 to 8 feet.',
    'Remarks.......................West swell.', ''].join('\n');
  const {periods, dropped} = parseSegment(seg, '2026-12-09T20:32:00Z');
  assert.deepEqual(dropped, []);
  assert.deepEqual(periods.map(p => [p.name, p.lines.map(l => [l.facing, l.max_ft])]),
    [['THIS AFTERNOON THROUGH THURSDAY', [['Northwest', 18], ['Southwest', 8]]], ['FRIDAY', [['Northwest', 16], ['Southwest', 8]]]]);
  assert.equal(periods[0].lines[0].text, 'Northwest Facing Beaches - 12 to 16 feet with local sets to 18 feet today, decreasing to 10 to 15 feet Thursday');
  // A bare continuation under an unfaced line joins it too: one line, its highest number.
  const bare = parseSegment('CAZ340-346-100000-\nX-\n\n.THURSDAY...\nSurf Height...................3 to 5 feet with sets\n                              to 7 feet.\n', '2026-12-09T09:42:00Z');
  assert.deepEqual(bare.periods[0].lines.map(l => [l.facing, l.max_ft]), [[null, 7]]);
});

test('a replay uses only the latest issue made by its as-of and not expired', () => {
  assert.equal(issueAt(SURF, 'CAZ340', Date.parse(DAY.as_of)).issued_at, '2026-12-08T10:19:00Z');
  assert.equal(issueAt(SURF, 'CAZ340', Date.parse(WEEK.as_of)).issued_at, '2026-12-08T22:35:00Z');
  assert.equal(issueAt(SURF, 'CAZ340', Date.parse('2026-12-01T00:00:00Z')), null, 'nothing issued yet');
  assert.equal(issueAt(SURF, 'CAZ340', Date.parse('2026-12-20T00:00:00Z')), null, 'every issue expired');
  const one = {...SURF, issues: SURF.issues.filter(i => i.issued_at === '2026-12-08T10:19:00Z')};
  assert.equal(issueAt(one, 'CAZ340', Date.parse('2026-12-09T01:00:00Z')), null, 'past its UGC expiry');
  const day = localSurfAt(SURF, INDEX, DAY.as_of);
  assert.equal(day['cayucos-beach'].issued_at, '2026-12-08T10:19:00Z');
  assert.ok(!day['cayucos-beach'].hours.some(h => h.t.startsWith(DAY.date)), 'the issue in force at the day as-of does not reach the frozen day');
  assert.ok(Object.values(day).every(s => Date.parse(s.issued_at) <= Date.parse(DAY.as_of)));
  assert.deepEqual(localSurfAt(SURF, INDEX, 'not a time'), {});
});

test('a place takes the line its measured facing meets, else the highest line', () => {
  const p = {name: 'X', start: '', end: '', hours: [], lines: [surfLine('Northwest Facing Beaches - 9 to 13 feet.'), surfLine('South Facing Beaches - 4 to 7 feet.')]};
  assert.deepEqual(linesFor(p, [stretch(190, 215)]).lines.map(l => l.facing), ['South']);
  assert.equal(linesFor(p, [stretch(190, 215)]).by_facing, true);
  assert.deepEqual(linesFor(p, [stretch(190, 215), stretch(280, 300)]).lines.map(l => l.facing), ['Northwest', 'South'], 'every met line counts');
  assert.deepEqual(linesFor(p, [stretch(340, 20)]).lines.map(l => l.facing), ['Northwest'], 'a spread across north wraps');
  assert.deepEqual(linesFor(p, [stretch(80, 100)]), {lines: p.lines, by_facing: false}, 'no line met: all lines');
  const all = {...p, lines: [...p.lines, surfLine('3 to 6 feet.')]};
  assert.equal(linesFor(all, [stretch(190, 215)]).by_facing, false, 'a line for every beach cannot be narrowed');
  const week = localSurfAt(SURF, INDEX, WEEK.as_of)['cayucos-beach'];
  assert.match(week.source, /^NWS Surf Zone Forecast KLOX CAZ340, the south and southwest-facing beach lines \(by measured facing\)$/);
  assert.equal(week.hours.find(h => h.t === '2026-12-09T09:00:00-08:00').max_ft, 7);
  assert.equal(week.hours.find(h => h.t === '2026-12-10T09:00:00-08:00').max_ft, 6);
});

test('the frozen week: shore answers skip on the surf check where an issue covers the date; a 2 ft check reaches go', async () => {
  const card = await wk.fishBrainWeekCard(null, Date.parse(WEEK.as_of), {region: 'morro-bay', preset: 'cayucos-beach', days: null, start: null, end: null, too_far: {}});
  const on = d => card.days.find(x => x.date === d);
  // Wave 2 e2: the served week now skips 12-09 and 12-10 first on the NWS High Surf Advisory then in force for the zone;
  // without the beach hazard input the same week still skips them on the surf check itself.
  assert.equal(on('2026-12-09').decision, 'skip');
  assert.match(on('2026-12-09').why, /an NWS High Surf Advisory for this beach zone covers your free time/);
  const {date: _date, ...trip} = {mode: 'shore', place: 'cayucos-beach', available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
  const bare = wk.weekWindow(trip, null, {week: WEEK, index: INDEX, rules: OPEN, local_surf: localSurfAt(SURF, INDEX, WEEK.as_of)}).days.find(x => x.date === '2026-12-09');
  assert.equal(bare.decision, 'skip');
  assert.match(bare.why, /the local surf check reaches 7 ft, above your 3 ft limit/);
  assert.equal(on('2026-12-10').decision, 'skip');
  assert.match(on('2026-12-10').result.data.local_surf, /^NWS Surf Zone Forecast KLOX CAZ340, .* issued 2026-12-08T22:35:00Z$/);
  assert.ok(!/local surf check reaches/.test(on('2026-12-11').why), 'no issue covers 12-11: no surf call is made for it');
  // A covering check at or under the limit lets the evaluator's other gates decide (FB04: Cayucos goes on a 2 ft check).
  const calm = {...SURF, issues: SURF.issues.map(i => ({...i, periods: i.periods.map(p => ({...p, lines: p.lines.map(l => ({...l, max_ft: 2}))}))}))};
  const day = {...DAY, as_of: '2026-12-09T01:00:00Z'};
  const surf = localSurfAt(calm, INDEX, day.as_of);
  const req = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
  const go = evaluateSpot(req, {index: INDEX, day, rules: OPEN, local_surf: surf});
  assert.equal(go.decision, 'go');
  assert.ok(go.reasons.some(r => /the local surf check stays at or under your 3 ft limit/.test(r)));
  assert.ok(!go.unknowns.some(u => u.id === 'local_surf'));
  // The frozen day as of its own clock: the issue then in force stops at 12-09, so the frozen day's shore answers say so.
  // Wave 2 wk: a window wholly after the issue's last hour is not forecast yet (no call), not a missing check.
  const dayOnly = evaluateSpot(req, {index: INDEX, day: DAY, rules: OPEN, local_surf: localSurfAt(SURF, INDEX, DAY.as_of)});
  assert.equal(dayOnly.decision, 'no-call');
  assert.ok(dayOnly.reasons.some(r => /the local surf check in force ends before your free time: not issued for it yet/.test(r)));
});

test('wave 2 wk: the served check names the issue\'s last covered hour, and none when a period name could not be read', () => {
  const at = '2026-12-09T01:00:00Z', issue = issueAt(SURF, SURF.places['cayucos-beach'], Date.parse(at));
  const last = [...issue.periods, ...(issue.unread ?? [])].flatMap(p => p.hours).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
  assert.equal(localSurfAt(SURF, INDEX, at)['cayucos-beach'].through, last);
  const blind = {...SURF, issues: SURF.issues.map(i => i.id === issue.id ? {...i, dropped: [...i.dropped, 'Wednesday Nite: period name not read']} : i)};
  assert.equal(localSurfAt(blind, INDEX, at)['cayucos-beach'].through, undefined);
});
