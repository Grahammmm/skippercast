// Fish Brain wave 2 slice (b) pier (AGE-2378): CDFW's public piers, jetties and breakwaters (D0359,
// scripts/advisor/import-fish-brain-piers.mjs -> catalog/advisor/fish-brain-piers.json -> the spot index's `pier` list) and
// the pier mode of the spot evaluator (server/advisor/fish-brain-spot.ts evaluatePier). Contracts: (1) records keep CDFW's
// facts only (closed listing, kind, licence codes) and the index copies them; (2) a pier answer is gated by closures,
// rules, the closed listing, marine alerts, the surf zone forecast in force (a High Surf Warning skips any structure;
// on a jetty or breakwater any high-surf headline or a surf line over the limit skips) and the gust limit, and fails closed
// without a surf forecast; (3) a go names the structure, the window and the licence rule, and never a boat range or a
// beach exposure. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const PIERS = read('../catalog/advisor/fish-brain-piers.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const SURF = read('./fixtures/fish-brain-replay-1210/fish-brain-surf.json');
const {pierRecord, LICENCE_NOTES, VERSION} = await import('../scripts/advisor/import-fish-brain-piers.mjs');
const SPOT_MOD = await import('../server/advisor/fish-brain-spot.ts');
const {evaluateSpot} = SPOT_MOD;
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

test('wave 2 sh: a headline\'s own stated end ("THROUGH 3 PM THURSDAY") bounds it; an unreadable end keeps it in force', () => {
  const {headlineEnd} = SPOT_MOD;
  // The 12-13 served issue (Friday 11:57 a.m. Pacific): "through 9 PM Saturday" is 12-12 21:00 PST.
  assert.equal(headlineEnd('HIGH SURF ADVISORY THROUGH 9 PM SATURDAY', '2026-12-11T19:57:00Z'), Date.parse('2026-12-13T05:00:00Z'));
  assert.equal(headlineEnd('HIGH SURF ADVISORY THROUGH 3 PM THURSDAY', '2026-12-08T22:35:00Z'), Date.parse('2026-12-10T23:00:00Z'));
  assert.equal(headlineEnd('HIGH SURF WARNING THROUGH 10:30 AM PST FRIDAY', '2026-12-10T12:00:00Z'), Date.parse('2026-12-11T18:30:00Z'));
  assert.equal(headlineEnd('HIGH SURF ADVISORY THROUGH 12 PM THURSDAY', '2026-12-10T12:00:00Z'), Date.parse('2026-12-10T20:00:00Z'), 'same day, noon');
  assert.equal(headlineEnd('HIGH SURF ADVISORY THROUGH 3 AM SUNDAY', '2027-03-12T20:00:00Z'), Date.parse('2027-03-14T10:00:00Z'), 'PDT after the spring change');
  for (const [h, at, why] of [['HIGH SURF ADVISORY THROUGH 2 AM SUNDAY', '2027-03-12T20:00:00Z', 'a skipped wall time'],
    ['HIGH SURF ADVISORY THROUGH 3 PM THURSDAY', '2026-12-11T00:00:00Z', 'an end before the issue (Thursday 4 p.m.)'],
    ['HIGH SURF ADVISORY THROUGH 12 AM SATURDAY', '2026-12-10T12:00:00Z', 'which midnight'],
    ['SMALL CRAFT ADVISORY IN EFFECT THROUGH SATURDAY EVENING', '2026-12-10T12:00:00Z', 'no clock time'],
    ['COASTAL FLOOD ADVISORY FROM 5 AM WEDNESDAY THROUGH 12 PM THIS EVENING', '2026-12-09T09:42:00Z', 'noon is not this evening'],
    ['BEACH HAZARDS STATEMENT THROUGH FRIDAY', '2026-12-10T12:00:00Z', 'no clock time'],
    ['HIGH SURF WARNING IN EFFECT THROUGH', '2026-12-10T12:00:00Z', 'unclosed'],
    ['HIGH SURF ADVISORY THROUGH 3 PM THURSDAY', 'not a time', 'no issue time']]) assert.equal(headlineEnd(h, at), null, why);
  // Through the frozen 12-08 22:35Z issue ("...HIGH SURF ADVISORY THROUGH 3 PM THURSDAY..."), on Thursday 12-10.
  const LINE = '...HIGH SURF ADVISORY THROUGH 3 PM THURSDAY...';
  const issue = SURF.issues.find(i => i.issued_at === '2026-12-08T22:35:00Z');
  const real = localSurfAt(SURF, INDEX, day.as_of);
  const surf = (place, words) => ({[place]: {...real[place], hours: real[place].hours.map(h => ({...h, max_ft: 2})),
    ...(words ? {headlines: localSurfAt({...SURF, issues: SURF.issues.map(i => i === issue ? {...i, text: i.text.replace(LINE, words)} : i)}, INDEX, day.as_of)[place].headlines} : {})}});
  const at = (place, start, end, words, req = {}) => evaluateSpot(pier(place, {available: {start, end}, ...req}), {index: INDEX, day, rules: OPEN, local_surf: surf(place, words)});
  const BW = 'port-san-luis-breakwater';
  assert.deepEqual(real[BW].headlines, ['HIGH SURF ADVISORY THROUGH 3 PM THURSDAY']);
  const during = at(BW, '13:00', '16:00');
  assert.equal(during.decision, 'skip', 'in force for the first two hours of the free time');
  assert.match(during.reasons[0], /"HIGH SURF ADVISORY THROUGH 3 PM THURSDAY": waves can wash over jetties and breakwaters/);
  assert.equal(at(BW, '14:59', '17:00').decision, 'skip', 'one minute before its end');
  const after = at(BW, '15:00', '17:00');
  assert.equal(after.decision, 'go', after.reasons.join(' | '));
  assert.ok(after.reasons.some(x => x.includes('no NWS high-surf headline in force over your window; the surf forecast\'s "HIGH SURF ADVISORY THROUGH 3 PM THURSDAY" ends before it')), after.reasons.join(' | '));
  assert.equal(at(BW, '15:00', '17:00', '...HIGH SURF ADVISORY THROUGH SATURDAY EVENING...').decision, 'skip', 'no readable end: still in force');
  assert.equal(at(BW, '15:00', '17:00', '...HIGH SURF WARNING THROUGH 3 PM THURSDAY...').decision, 'go', 'an ended warning no longer closes it');
  assert.equal(at(BW, '15:00', '17:00', '...HIGH SURF WARNING THROUGH 3 PM FRIDAY...').decision, 'skip', 'a warning through Friday still does');
  assert.equal(at(BW, '15:00', '17:00', null, {surf_limit_ft: 1}).decision, 'skip', 'the surf line over the limit still skips after the headline ends');
  const pierGo = at('cayucos-pier', '15:00', '17:00');
  assert.equal(pierGo.decision, 'go');
  assert.ok(pierGo.reasons.some(x => /ends before it/.test(x)) && !pierGo.reasons.some(x => /it carries "/.test(x)), 'a pier go no longer says it carries an ended advisory');
  const pierIn = at('cayucos-pier', '13:00', '16:00');
  assert.ok(pierIn.decision === 'go' && pierIn.reasons.some(x => /it carries "HIGH SURF ADVISORY THROUGH 3 PM THURSDAY"/.test(x)), pierIn.reasons.join(' | '));
  // An ended headline never clears another veto: a beach High Surf Advisory over the window still skips the breakwater.
  const hsa = {[BW]: {source: 'NWS alerts (test)', checked_at: day.as_of, alerts: [{event: 'High Surf Advisory', phenomenon: 'SU', significance: 'Y',
    begin: '2026-12-10T22:00:00Z', end: '2026-12-11T03:00:00Z'}]}};
  const beachIn = evaluateSpot(pier(BW, {available: {start: '15:00', end: '17:00'}}), {index: INDEX, day, rules: OPEN, local_surf: surf(BW), beach_alerts: hsa});
  assert.equal(beachIn.decision, 'skip');
  assert.match(beachIn.reasons[0], /^an NWS High Surf Advisory for this beach zone covers your free time/);
  // No forecast hours at the structure's point (no start time to compare): the headline stays in force.
  const pt = INDEX.pier.find(p => p.id === BW).forecast_point;
  const noPoint = {...day, points: Object.fromEntries(Object.entries(day.points).filter(([k]) => k !== pt))};
  const blind = evaluateSpot(pier(BW, {available: {start: '15:00', end: '17:00'}}), {index: INDEX, day: noPoint, rules: OPEN, local_surf: surf(BW)});
  assert.equal(blind.decision, 'skip');
  assert.match(blind.reasons[0], /"HIGH SURF ADVISORY THROUGH 3 PM THURSDAY": waves can wash over/);
});

test('wave 2 sh2: "THROUGH 9 PM THIS EVENING" ends on the issue\'s own Pacific date; an hour that does not fit the word keeps it in force', () => {
  const {headlineEnd} = SPOT_MOD;
  // The 12-14 served issue (Saturday 12-12 1:41 p.m. Pacific): "through 9 PM this evening" is 12-12 21:00 PST.
  assert.equal(headlineEnd('HIGH SURF ADVISORY THROUGH 9 PM THIS EVENING', '2026-12-12T21:41:00Z'), Date.parse('2026-12-13T05:00:00Z'));
  assert.equal(headlineEnd('HIGH SURF ADVISORY THROUGH 9 PM THIS EVENING', '2026-12-13T08:30:00Z'), Date.parse('2026-12-14T05:00:00Z'), 'issued after Pacific midnight: that date');
  assert.equal(headlineEnd('HIGH SURF WARNING THROUGH 10 AM PST TODAY', '2026-12-10T12:00:00Z'), Date.parse('2026-12-10T18:00:00Z'));
  assert.equal(headlineEnd('HIGH SURF ADVISORY THROUGH 3 PM THIS AFTERNOON', '2026-12-10T17:00:00Z'), Date.parse('2026-12-10T23:00:00Z'));
  assert.equal(headlineEnd('HIGH SURF ADVISORY THROUGH 11:30 PM TONIGHT', '2026-12-10T17:00:00Z'), Date.parse('2026-12-11T07:30:00Z'));
  assert.equal(headlineEnd('HIGH SURF ADVISORY THROUGH 9 PM THIS EVENING', '2027-03-14T18:00:00Z'), Date.parse('2027-03-15T04:00:00Z'), 'PDT on the change day');
  for (const [h, at, why] of [['HIGH SURF ADVISORY THROUGH 9 PM THIS EVENING', '2026-12-13T06:00:00Z', 'issued at 10 p.m.: an end before the issue'],
    ['HIGH SURF ADVISORY THROUGH 2 AM TONIGHT', '2026-12-10T08:30:00Z', 'an a.m. hour tonight is the next date (issued 00:30)'],
    ['HIGH SURF ADVISORY THROUGH 9 AM THIS EVENING', '2026-12-10T12:00:00Z', 'a morning hour is not this evening'],
    ['HIGH SURF ADVISORY THROUGH 12 PM THIS EVENING', '2026-12-10T12:00:00Z', 'noon is not this evening'],
    ['HIGH SURF ADVISORY THROUGH 9 AM THIS AFTERNOON', '2026-12-10T12:00:00Z', 'a morning hour is not this afternoon'],
    ['HIGH SURF ADVISORY THROUGH 12 AM TODAY', '2026-12-10T12:00:00Z', 'which midnight'],
    ['HIGH SURF ADVISORY THROUGH THIS EVENING', '2026-12-10T12:00:00Z', 'no clock time'],
    ['HIGH SURF ADVISORY THROUGH 9 PM THIS EVENING', 'not a time', 'no issue time']]) assert.equal(headlineEnd(h, at), null, why);
  // Through the frozen 12-08 22:35Z issue (Tuesday 2:35 p.m. Pacific), on Thursday 12-10: Tuesday evening's advisory has
  // ended and is never a breakwater skip; one through 9 PM Thursday still is.
  const LINE = '...HIGH SURF ADVISORY THROUGH 3 PM THURSDAY...';
  const issue = SURF.issues.find(i => i.issued_at === '2026-12-08T22:35:00Z');
  const real = localSurfAt(SURF, INDEX, day.as_of);
  const surf = (place, words) => ({[place]: {...real[place], hours: real[place].hours.map(h => ({...h, max_ft: 2})),
    headlines: localSurfAt({...SURF, issues: SURF.issues.map(i => i === issue ? {...i, text: i.text.replace(LINE, words)} : i)}, INDEX, day.as_of)[place].headlines}});
  const at = (place, words) => evaluateSpot(pier(place, {available: {start: '15:00', end: '17:00'}}), {index: INDEX, day, rules: OPEN, local_surf: surf(place, words)});
  const BW = 'port-san-luis-breakwater';
  const ended = at(BW, '...HIGH SURF ADVISORY THROUGH 9 PM THIS EVENING...');
  assert.equal(ended.decision, 'go', ended.reasons.join(' | '));
  assert.ok(ended.reasons.some(x => x.includes('the surf forecast\'s "HIGH SURF ADVISORY THROUGH 9 PM THIS EVENING" ends before it')), ended.reasons.join(' | '));
  assert.ok(!ended.reasons.some(x => /carries "/.test(x)), ended.reasons.join(' | '));
  const live = at(BW, '...HIGH SURF ADVISORY THROUGH 9 PM THURSDAY...');
  assert.equal(live.decision, 'skip');
  assert.match(live.reasons[0], /"HIGH SURF ADVISORY THROUGH 9 PM THURSDAY": waves can wash over jetties and breakwaters/);
  assert.equal(at(BW, '...HIGH SURF ADVISORY THROUGH 12 PM THIS EVENING...').decision, 'skip', 'an unreadable end stays in force');
});

// Wave 2 sh on the served day (RETURN on #4379): for every CDFW structure on the served replay, the card's own answer (the
// importer's rules reviewed) and the same request with its fish's rules open (so the surf gates alone decide). Expected
// values come from the served data, so this holds on every morning re-freeze.
test('wave 2 sh on the served day: no answer quotes a surf headline that ended before the free time; high surf still blocks a go', {skip: sqliteUnavailable || false}, async () => {
  globalThis.REGIONS ??= {'morro-bay': read('../regions/morro-bay/region.json')};
  const {headlineEnd} = SPOT_MOD;
  const {fishBrainSpotCard, SPOT_PLACES} = await import('../server/advisor/fish-brain-spot-card.ts');
  const importer = await import('../scripts/advisor/import-rules.mjs');
  const SERVED = read('../catalog/advisor/fish-brain-day.json');
  const surfAll = localSurfAt(read('../catalog/advisor/fish-brain-surf.json'), INDEX, SERVED.as_of ?? SERVED.issued_at);
  const {sql, db} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  const places = SPOT_PLACES.filter(p => p.kind === 'pier');
  assert.deepEqual(places.map(p => p.id).sort(), INDEX.pier.map(p => p.id).sort());
  for (const p of places) {
    const {request: req, result: card} = (await fishBrainSpotCard(db, Date.parse('2026-12-09T16:00:00Z'), p.id)).answers[0];
    const open = evaluateSpot(req, {index: INDEX, day: SERVED, rules: req.species.map(species => ({species, checked: SERVED.date})), local_surf: surfAll});
    const pier = INDEX.pier.find(x => x.id === p.id), surf = surfAll[p.id];
    const zone = SERVED.points[pier.forecast_point]?.hours[0]?.t.slice(19);   // the day's own UTC offset, e.g. -08:00
    for (const [how, r] of [['card', card], ['rules open', open]]) {
      const who = `${p.id} (${how})`;
      if (!surf || !zone) { assert.notEqual(r.decision, 'go', `${who}: no surf forecast or forecast point`); continue; }
      const at = hhmm => Date.parse(`${req.date}T${hhmm}:00${zone}`);
      const endedBy = (h, ms) => { const end = headlineEnd(h, surf.issued_at); return end !== null && end <= ms; };
      const heads = (surf.headlines ?? []).filter(h => /HIGH SURF|BEACH HAZARDS/i.test(h));
      // (1) A headline whose stated end is at or before the start of the free time is never quoted as in force.
      for (const h of heads.filter(h => endedBy(h, at(req.available.start))))
        assert.ok(!r.reasons.some(x => x.includes(`carries "${h}"`)), `${who} quotes "${h}" (ended by ${req.available.start}): ${r.reasons.join(' | ')}`);
      if (r.decision !== 'go') continue;
      // (2) High surf is still assessed: a go window has no warning in force, and on a jetty or breakwater no high-surf
      // headline in force and no zone surf line over the angler's limit.
      const s = at(r.window.start), e = at(r.window.end);
      const live = heads.filter(h => !endedBy(h, s));
      assert.ok(!live.some(h => /HIGH SURF WARNING/i.test(h)), `${who} goes under a warning: ${live.join(' | ')}`);
      if (pier.kind === 'pier') continue;
      assert.deepEqual(live, [], `${who} goes under ${live.join(' | ')}`);
      const hours = surf.hours.filter(x => Date.parse(x.t) >= s - 3_599_999 && Date.parse(x.t) < e);
      assert.ok(hours.length && hours.every(x => x.max_ft <= req.surf_limit_ft), `${who} goes with surf ${JSON.stringify(hours)} over ${req.surf_limit_ft} ft`);
    }
  }
});

test('the frozen day as of its own clock: no pier reaches go without a surf forecast covering the day', () => {
  const surf = localSurfAt(SURF, INDEX, DAY.as_of);
  for (const p of INDEX.pier) {
    const x = evaluateSpot(pier(p.id, {max_gust_kt: 20}), {index: INDEX, day: DAY, rules: OPEN, local_surf: surf});
    assert.notEqual(x.decision, 'go', p.id);
  }
});
