// Wave 2 acc (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice acc): what a place's owner posts about using it.
// Contracts: (1) the committed file quotes each owner's page, names only places in the served index and sources with an
// https address, and the card serves it; (2) a fishing ban on the listed approach, an owner closure, every listed approach
// closed or a seasonal closure in force stops a shore or pier answer (cannot-recommend), named with its source, whatever
// the replay time; (3) posted hours keep the search inside them (a go's window lies inside; too little time inside is a
// skip); (4) other records are named only; (5) a record the evaluator cannot read stops the answer; a place with no
// record reads as before; (6) the week passes the file to every evaluator call. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const FILE = read('../catalog/advisor/fish-brain-access.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const WEEK = read('./fixtures/fish-brain-replay-1210/fish-brain-week.json');
const {evaluateSpot, accessGate} = await import('../server/advisor/fish-brain-spot.ts');
const card = await import('../server/advisor/fish-brain-spot-card.ts');
const wk = await import('../server/advisor/fish-brain-week.ts');
const {sunTimes} = await import('../server/advisor/fish-brain-timing.ts');

const RULES = [{species: 'surfperch', checked: '2026-11-30'}];
const pointOf = id => INDEX.shore.find(s => s.habitat_id === id)?.area_id ?? INDEX.pier.find(p => p.id === id)?.forecast_point;
const calm = id => ({[id]: {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points[pointOf(id)].hours.map(h => ({t: h.t, max_ft: 2})), headlines: []}});
const shoreReq = (place, over = {}) => ({mode: 'shore', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: SURF_LIMIT_FT, ...over});
const pierReq = (place, over = {}) => ({mode: 'pier', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3, ...over});
/** `access` null: no owner file wired. */
const ask = (req, access = FILE, over = {}) => evaluateSpot(req, {index: INDEX, day: DAY, rules: RULES, local_surf: calm(req.place), access, ...over});
const withPlace = (place, rules, sources = FILE.sources) => ({...FILE, sources, places: {[place]: {rules}}});
const READ = `read ${FILE.read_at.slice(0, 10)}`;

// Places the pinned 12-10 replay answers go on the merits with a 2 ft local surf input and no owner record. The angler's
// surf limit here is 8 ft: that day's 7.6 ft 16 s swell is head-on to Coon Creek and the dune beaches (open or not
// measured that way), so at 3 ft they skip on exposure first (wave 2 sh, of), before any owner record is read.
const SURF_LIMIT_FT = 8;
const COON = 'coon-creek-beach-sand-and-gravel-beach', MDO = 'montana-de-oro-state-park-rocky-shore', REFUGE = 'guadalupe-nipomo-dunes-national-wildlife-refuge';

test('the committed file quotes each owner, names only served places, and the card serves it', () => {
  assert.equal(FILE.version, 'fb-access-v1');
  assert.ok(Number.isFinite(Date.parse(FILE.read_at)));
  const places = new Set([...INDEX.shore.map(s => s.habitat_id), ...INDEX.pier.map(p => p.id)]);
  for (const [id, rec] of Object.entries(FILE.places)) {
    assert.ok(places.has(id), `${id} is a place in the served index`);
    assert.ok(rec.rules.length > 0);
    for (const r of rec.rules) {
      assert.ok(Object.hasOwn(FILE.sources, r.source), `${id}: ${r.source} is a listed source`);
      assert.match(FILE.sources[r.source].url, /^https:\/\//);
      assert.ok(r.quote.trim() && r.words.trim());
    }
    assert.equal(accessGate(FILE, id, DAY.date, ['x'], () => ({rise: 423, set: 1012})).stop === 'the owner record for this place cannot be read', false, `${id} is readable`);
  }
  assert.deepEqual(FILE.places[COON].rules.map(r => [r.kind, r.quote]), [['no_fishing', 'No fishing']]);
  assert.match(FILE.sources['PGE-PB-RULES'].url, /Point-Buchon-Rules-and-Regulations\.pdf$/);
  assert.deepEqual(FILE.places['cayucos-pier'].rules.map(r => r.kind), ['closed']);
  assert.match(FILE.places['cayucos-pier'].rules[0].quote, /^Cayucos Pier and Cayucos Landing Parking Lot will close 11\/24\/2026 at 5:30PM/);
  assert.deepEqual(FILE.places[MDO].rules.map(r => [r.kind, r.open, r.close, r.quote]), [['hours', '06:00', '22:00', 'Park is open 6am-10pm']]);
  // The Refuge's page moved (12-11) and lets anglers walk and fish below the wrack line in its plover season: notes only.
  assert.deepEqual(FILE.places[REFUGE].rules.map(r => r.kind), ['note', 'note']);
  assert.match(FILE.places[REFUGE].rules[0].quote, /^Fishing can be conducted from the beach\. From March 1 to September 30, the beach area above the intertidal zone is closed/);
  assert.equal(FILE.sources['FWS-GND-RULES'].url, 'https://www.fws.gov/locations/guadalupe-nipomo-dunes-national-wildlife-refuge/rules-and-policies');
  for (const s of Object.values(FILE.sources)) assert.ok(s.read_at === undefined || Number.isFinite(Date.parse(s.read_at)));
  // Every closed approach id is one of the place's listed approaches.
  const sherwood = 'sherwood-drive-access-point-wedgewood-st-to-lampton-cliffs-county-park';
  const listed = new Set(INDEX.shore.filter(s => s.habitat_id === sherwood).flatMap(s => s.access.map(a => a.id)));
  assert.deepEqual([...listed].sort(), ['ccc-789', 'ccc-790', 'ccc-791']);
  for (const a of FILE.places[sherwood].rules[0].access) assert.ok(listed.has(a));
  assert.deepEqual(card.ACCESS, FILE, 'the card serves the committed file');
});

// B2 (G 12-10 research-to-work rank 5): the next verified restriction. Point Piedras Blancas's only listed approach
// (CCC 762, "Ocean views from rocky outcropping", fee, no parking) is at the tip of the point, about 180 m west of the
// lighthouse, inside BLM's Light Station Outstanding Natural Area, and BLM says the Light Station is reached by guided tours only.
test('Point Piedras Blancas: its only listed approach is tour-only BLM ground, so the answer says so first', () => {
  const PB = 'point-piedras-blancas';
  const listed = new Set(INDEX.shore.filter(s => s.habitat_id === PB).flatMap(s => s.access.map(a => a.id)));
  assert.deepEqual([...listed], ['ccc-762']);
  const recs = FILE.places[PB].rules;
  assert.deepEqual(recs.map(r => [r.kind, r.source, r.access]), [['approach_closed', 'BLM-PBLS', ['ccc-762']]]);
  assert.equal(recs[0].quote, 'Access to Piedras Blancas by guided tours only.');
  assert.equal(FILE.sources['BLM-PBLS'].url, 'https://www.blm.gov/visit/piedras-blancas');
  const rock = {rules: [{species: 'rockfish', checked: '2026-11-30'}]};
  // Without the record a calm day already fails closed on the reserve's edge, and the answer reads as if part of the
  // shore could be fished; with it the first reason is that the only approach is tour-only.
  const before = ask(shoreReq(PB, {target: 'nearshore rockfish', species: ['rockfish']}), null, rock);
  assert.equal(before.decision, 'cannot-recommend');
  assert.match(before.reasons[0], /^part of this beach touches Piedras Blancas SMR: only a checked portion could be fished/);
  const r = ask(shoreReq(PB, {target: 'nearshore rockfish', species: ['rockfish']}), FILE, rock);
  assert.equal(r.decision, 'cannot-recommend');
  assert.match(r.reasons[0], /^every listed public approach here is closed: .*BLM says access to Piedras Blancas is by guided tours only/);
  assert.ok(r.reasons[0].includes(`(U.S. Bureau of Land Management, Piedras Blancas Light Station, ${READ})`), r.reasons[0]);
  assert.equal(r.window, null);
});

test('a fishing ban on the listed approach or an owner closure stops the answer, named with its source', () => {
  const before = ask(shoreReq(COON), null);
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  const r = ask(shoreReq(COON));
  assert.equal(r.decision, 'cannot-recommend');
  assert.equal(r.reasons[0], `this place's listed public approach is the Point Buchon Trail, and PG&E's trail rules say "No fishing" (and "No beach access other than at Coon Creek") (PG&E, Point Buchon Trail Rules and Regulations, ${READ})`);
  assert.equal(r.window, null);
  assert.match(r.instruction, /^Cannot recommend surfperch from .+ on 2026-12-10: this place's listed public approach is the Point Buchon Trail/);
  // The pier: a go on the merits, stopped by the County's closure.
  assert.equal(ask(pierReq('cayucos-pier'), null).decision, 'go');
  const p = ask(pierReq('cayucos-pier'));
  assert.equal(p.decision, 'cannot-recommend');
  assert.equal(p.reasons[0], `SLO County Parks closed Cayucos Pier on 11/24/2026 at 5:30 PM for high tides and dangerous surf, until conditions improve (SLO County Parks, Alerts & Current Conditions, ${READ})`);
  // A record only restricts: it applies with a replay as of any time (there is no review time to pass).
  const early = {...DAY, as_of: '2026-12-01T00:00:00Z', issued_at: '2026-12-01T00:00:00Z', closures: {...DAY.closures, checked_at: '2026-12-01T00:00:00Z'}};
  assert.equal(ask(pierReq('cayucos-pier'), FILE, {day: early}).reasons[0], p.reasons[0]);
  // B2: State Parks' current restriction closes San Simeon Pier for high surf (Hearst San Simeon page, re-read 12-11:
  // last checked 12/11/2026 8:21 AM). Same shape as Cayucos: a closure until the owner reopens it, so the morning re-read drops it.
  const ss = FILE.places['san-simeon-pier'].rules;
  assert.deepEqual(ss.map(r => [r.kind, r.source]), [['closed', 'SP-590'], ['hours', 'SP-589']]);
  assert.equal(ss[0].quote, 'San Simeon Pier and the lower parking lot of Hearst Beach will be closed due to high surf. All effected closures will be reevaluated throughout the day.');
  const sb = ask(pierReq('san-simeon-pier'), null), sp = ask(pierReq('san-simeon-pier'));
  assert.notEqual(sb.decision, 'cannot-recommend', sb.reasons.join(' | '));
  assert.equal(sp.decision, 'cannot-recommend');
  assert.equal(sp.reasons[0], 'State Parks has closed San Simeon Pier for high surf (a current restriction on the Hearst San Simeon page, last checked 12/11/2026 8:21 AM), reevaluated through the day (California State Parks, Hearst San Simeon State Park, read 2026-12-11)');
  assert.equal(sp.window, null);
  // A protected area inside or a closed species still answers first.
  const closed = ask(shoreReq(COON), FILE, {rules: [{species: 'surfperch', checked: '2026-11-30', closed: [DAY.date]}]});
  assert.equal(closed.decision, 'do-not-target');
});

test('posted hours keep the search inside them; too little time inside is a skip', () => {
  // Without the record an early trip is answered before the park opens; with it the same free time is too short inside.
  const free = ask(shoreReq(MDO, {available: {start: '04:00', end: '07:30'}}), null);
  assert.equal(free.decision, 'go', free.reasons.join(' | '));
  assert.ok(free.window.start < '06:00');
  const r = ask(shoreReq(MDO, {available: {start: '05:00', end: '08:30'}}));
  assert.equal(r.decision, 'go', r.reasons.join(' | '));
  assert.equal(r.window.start, '06:00', 'the search starts at the posted opening');
  // Free time that starts before the opening: without the record the best window starts before it; with it, inside.
  assert.equal(free.window.start, '05:00');
  const five = withPlace(MDO, [{...FILE.places[MDO].rules[0], open: '05:30'}]);
  const wide = ask(shoreReq(MDO, {available: {start: '04:00', end: '07:30'}}), five);
  assert.equal(wide.decision, 'go');
  assert.deepEqual(wide.window, {start: '05:30', end: '07:30'});
  const u = r.unknowns.find(x => x.id === 'owner_posted');
  assert.equal(u.why, `posted hours: Montaña de Oro State Park is open 6am-10pm (California State Parks, Montaña de Oro State Park, ${READ}); this answer stays inside them; recheck with the owner before going`);
  const short = ask(shoreReq(MDO, {available: {start: '04:00', end: '07:30'}}));
  assert.equal(short.decision, 'skip');
  assert.equal(short.reasons[0], 'your free time 04:00-07:30 leaves less than your 120 min of fishing inside the posted hours here, 06:00-22:00');
  assert.equal(ask(shoreReq(MDO, {available: {start: '20:30', end: '23:30'}})).reasons[0], 'your free time 20:30-23:30 leaves less than your 120 min of fishing inside the posted hours here, 06:00-22:00');
  // Two hours records: the latest opening and the earliest closing hold.
  const two = withPlace(MDO, [FILE.places[MDO].rules[0], {...FILE.places[MDO].rules[0], open: '09:00', close: '21:00'}]);
  assert.equal(ask(shoreReq(MDO, {available: {start: '05:00', end: '11:30'}}), two).window.start, '09:00');
  assert.equal(ask(shoreReq(MDO, {available: {start: '05:00', end: '10:30'}}), two).decision, 'skip');
  // A pier keeps inside its hours too.
  const ph = withPlace('cayucos-pier', [{kind: 'hours', source: 'SLOCO-ALERTS', quote: 'test', words: 'test hours', open: '09:30', close: '23:00'}]);
  const pr = ask(pierReq('cayucos-pier'), ph);
  assert.equal(pr.decision, 'go');
  assert.equal(pr.window.start, '09:30');
  assert.equal(ask(pierReq('cayucos-pier', {available: {start: '08:30', end: '11:00'}}), ph).decision, 'skip');
});

test('hours posted against sunset close at that place\'s sunset on the trip date (Estero Bluffs: 6am to sunset)', () => {
  const EB = 'estero-bluffs';
  assert.deepEqual(FILE.places[EB].rules.map(r => [r.kind, r.open, r.close, r.quote]), [['hours', '06:00', 'sunset', 'Park day use open 6am-Sunset']]);
  assert.equal(FILE.sources['SP-22263'].url, 'https://www.parks.ca.gov/?page_id=22263');
  // The close is the same sunset the Timing line uses (fish-brain-timing.ts sunTimes, a separate computation).
  const set = sunTimes(DAY.date, INDEX.shore.find(s => s.habitat_id === EB && s.ends).ends[0]).set;
  const close = `${String(Math.floor(set / 60)).padStart(2, '0')}:${String(set % 60).padStart(2, '0')}`;
  assert.equal(close, '16:52');
  // Without the record an afternoon trip fishes past sunset; with it the same free time is too short before sunset.
  const late = shoreReq(EB, {available: {start: '15:30', end: '18:30'}});
  const before = ask(late, null);
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  assert.ok(before.window.end > close);
  const r = ask(late);
  assert.equal(r.decision, 'skip');
  assert.equal(r.reasons[0], `your free time 15:30-18:30 leaves less than your 120 min of fishing inside the posted hours here, 06:00-${close}`);
  assert.equal(r.unknowns.find(x => x.id === 'owner_posted').why,
    `posted hours: Estero Bluffs State Park day use is open 6am to sunset (California State Parks, Estero Bluffs State Park, ${READ}); on ${DAY.date} that is 06:00-${close}; this answer stays inside them; recheck with the owner before going`);
  // A morning trip still goes, from the 6am opening.
  const early = ask(shoreReq(EB, {available: {start: '05:00', end: '08:30'}}));
  assert.equal(early.decision, 'go', early.reasons.join(' | '));
  assert.equal(early.window.start, '06:00');
  // An offset and a sunrise bound read; a pier keeps inside them too.
  const sun = (open, close) => [{kind: 'hours', source: 'SP-22263', quote: 'test', words: 'test hours', open, close}];
  assert.deepEqual(accessGate(withPlace(EB, sun('sunrise-30', 'sunset+60')), EB, DAY.date, [], () => ({rise: 423, set: 1012})).open, [393, 1072]);
  const pr = ask(pierReq('cayucos-pier', {available: {start: '14:00', end: '18:00'}}), withPlace('cayucos-pier', sun('06:00', 'sunset')));
  assert.equal(pr.decision, 'go', pr.reasons.join(' | '));
  assert.ok(pr.window.end <= '17:00', JSON.stringify(pr.window));
  // Fails closed: no sun times for the place, an unknown word or offset, or a bound past midnight cannot be read.
  assert.equal(accessGate(FILE, EB, DAY.date, []).stop, 'the owner record for this place cannot be read');
  for (const [open, close] of [['06:00', 'dusk'], ['06:00', 'sunset+'], ['06:00', 'sunset+1000'], ['sunset', '16:00'], ['06:00', 'Sunset']])
    assert.equal(ask(shoreReq(EB), withPlace(EB, sun(open, close))).reasons[0], 'the owner record for this place cannot be read', `${open}-${close}`);
});

// Slice ph (follows B2/sun): the next owner-posted hours, each read on the owner's page. Pismo Beach's code closes the pier
// zone 11 p.m.-4 a.m. (a free police fishing permit excepted); the two State Parks pages for Oso Flaco Lake give different
// hours, so both hold; Rancho Guadalupe Dunes opens at noon on Mondays, so hours may name their weekdays.
test('posted hours at Pismo Beach Pier, Oso Flaco Lake (inside both pages) and Rancho Guadalupe Dunes (noon on Mondays)', () => {
  const PIER = 'pismo-beach-pier', OSO = 'oso-flaco-lake', RGD = 'rancho-guadalupe-dunes-county-park';
  assert.deepEqual(FILE.places[PIER].rules.map(r => [r.kind, r.source, r.open, r.close]), [['hours', 'PBMC-12.20', '04:00', '23:00']]);
  assert.match(FILE.places[PIER].rules[0].quote, /^it is unlawful for any person between the hours of eleven p\.m\. one day and four a\.m\. the next day to be upon or within the pier zone$/);
  assert.equal(FILE.sources['PBMC-12.20'].url, 'https://codelibrary.amlegal.com/codes/pismobeach/latest/pismo_ca/0-0-0-4242');
  assert.deepEqual(FILE.places[OSO].rules.map(r => [r.source, r.open, r.close, r.quote]),
    [['SP-30597', 'sunrise', 'sunset', 'Open daily sunrise to sunset.'], ['SP-30184', '07:00', 'sunset+60', 'Day Use Hours: 7:00 AM- 1 hour after sunset']]);
  assert.deepEqual(FILE.places[RGD].rules.map(r => [r.kind, r.open, r.close, r.days, r.quote]), [
    ['hours', '07:00', 'sunset', ['tue', 'wed', 'thu', 'fri', 'sat', 'sun'], '7 am to Sunset Tue-Sun and on Holidays'],
    ['hours', '12:00', 'sunset', ['mon'], 'Hour Noon to Sunset on Mondays'],
    ['note', undefined, undefined, undefined, 'Seasonal access restrictions during the plover bird nesting season (March 1 through October 1) apply and are posted.']]);
  // Each place's listed approach is the owner's place (a pier has none).
  const listed = id => [...new Set(INDEX.shore.filter(s => s.habitat_id === id).flatMap(s => s.access.map(a => `${a.id} ${a.name}`)))];
  assert.deepEqual(listed(OSO), ['ccc-882 Oso Flaco Lake']);
  assert.deepEqual(listed(RGD), ['ccc-885 Rancho Guadalupe Dunes County Park']);
  // The pier: 04:00-23:00, named with the permit exception.
  assert.deepEqual(accessGate(FILE, PIER, DAY.date, []).open, [240, 1380]);
  assert.equal(ask(pierReq(PIER), FILE).unknowns.find(x => x.id === 'owner_posted').why,
    `posted hours: Pismo Beach's code closes the pier zone, the whole pier included, from 11 p.m. to 4 a.m., unless you first get a free one-day fishing permit from the police department (12.20.230) (City of Pismo Beach Municipal Code 12.20.210, Pier Zone - Hours of closure, ${READ}); this answer stays inside them; recheck with the owner before going`);
  // Oso Flaco: the later opening and the earlier closing of the two pages.
  assert.deepEqual(accessGate(FILE, OSO, DAY.date, ['x'], () => ({rise: 400, set: 1000})).open, [420, 1000]);
  assert.deepEqual(accessGate(FILE, OSO, DAY.date, ['x'], () => ({rise: 440, set: 1000})).open, [440, 1000]);
  const late = shoreReq(OSO, {available: {start: '15:00', end: '18:30'}});
  const before = ask(late, null);
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  assert.equal(before.window.end, '17:00');
  const r = ask(late);
  assert.equal(r.decision, 'skip');
  assert.equal(r.reasons[0], 'your free time 15:00-18:30 leaves less than your 120 min of fishing inside the posted hours here, 07:00-16:51');
  assert.match(r.unknowns.find(x => x.id === 'owner_posted').why, /on 2026-12-10 that is 07:00-16:51; this answer stays inside them; posted hours: the Oceano Dunes District .+; on 2026-12-10 that is 07:00-17:51; this answer stays inside them; recheck/);
  // Rancho Guadalupe Dunes: 7 am to sunset on the replay's Thursday; noon on a Monday; the Monday record is named as not in force.
  const thu = ask(shoreReq(RGD, {available: {start: '15:00', end: '18:30'}}));
  assert.equal(thu.decision, 'skip');
  assert.equal(thu.reasons[0], 'your free time 15:00-18:30 leaves less than your 120 min of fishing inside the posted hours here, 07:00-16:52');
  const am = ask(shoreReq(RGD, {available: {start: '05:00', end: '09:30'}}));
  assert.equal(am.decision, 'go', am.reasons.join(' | '));
  assert.equal(am.window.start, '07:00');
  assert.match(am.unknowns.find(x => x.id === 'owner_posted').why, /this answer uses noon on every Monday\) \(Santa Barbara County Parks, Rancho Guadalupe Dunes, read 2026-12-10\); not in force on 2026-12-10, a Thursday; from March 1/);
  const sun = () => ({rise: 423, set: 1013});
  assert.deepEqual(accessGate(FILE, RGD, '2026-12-14', ['x'], sun).open, [720, 1013], 'Monday: noon');
  assert.deepEqual(accessGate(FILE, RGD, '2026-12-13', ['x'], sun).open, [420, 1013], 'Sunday: 7 am');
  assert.match(accessGate(FILE, RGD, '2026-12-14', ['x'], sun).lines[0].why, /Tuesday to Sunday and on holidays \(.+\); not in force on 2026-12-14, a Monday; posted hours: on Mondays .+; on 2026-12-14 that is 12:00-16:53; this answer stays inside them/);
  // Weekdays that cannot be read stop the answer; so do weekdays on a record that is not hours.
  const ok = FILE.places[RGD].rules[1];
  for (const days of [[], ['Mon'], ['monday'], ['mon', 'mon'], 'mon', [1], null])
    assert.equal(accessGate(withPlace(RGD, [{...ok, days}]), RGD, DAY.date, ['x'], sun).stop, 'the owner record for this place cannot be read', JSON.stringify(days));
  assert.equal(accessGate(withPlace(RGD, [{...FILE.places[RGD].rules[2], days: ['mon']}]), RGD, DAY.date, ['x'], sun).stop, 'the owner record for this place cannot be read');
});

test('a seasonal closure stops the answer in season and is named out of it; a partly closed approach is named', () => {
  const listed = [...new Set(INDEX.shore.filter(s => s.habitat_id === REFUGE).flatMap(s => s.access.map(a => a.id)))];
  // The mechanism, on a test record (the Refuge's own page lets anglers fish below the wrack line in its plover season).
  const SEASON = {kind: 'seasonal_closed', source: 'FWS-GND-RULES', quote: 'test', from: '03-01', to: '09-30', words: 'test season'};
  const season = withPlace(REFUGE, [SEASON]);
  for (const d of ['2027-03-01', '2027-06-15', '2027-09-30'])
    assert.match(accessGate(season, REFUGE, d, listed).stop ?? '', /^test season \(U\.S\. Fish & Wildlife Service, .+, read 2026-12-11\)$/, d);
  for (const d of ['2027-02-28', '2027-10-01', DAY.date]) assert.equal(accessGate(season, REFUGE, d, listed).stop, undefined, d);
  assert.match(accessGate(season, REFUGE, DAY.date, listed).lines[0].why, /^test season \(.+\); not in force on 2026-12-10; recheck/);
  // The Refuge's own records: fishing goes on in the plover season, below the wrack/kelp line; the source's read date is named.
  for (const d of ['2027-03-01', '2027-06-15', '2027-09-30', DAY.date]) assert.equal(accessGate(FILE, REFUGE, d, listed).stop, undefined, d);
  const r = ask(shoreReq(REFUGE));
  assert.equal(r.decision, 'go', r.reasons.join(' | '));
  assert.match(r.unknowns.find(x => x.id === 'owner_posted').why, /^fishing is allowed from the Refuge beach; from March 1 to September 30 the beach above the intertidal zone is closed \(western snowy plover nesting\), so walk and fish below the wrack\/kelp line then \(U\.S\. Fish & Wildlife Service, .+, read 2026-12-11\); on Refuge land stay on designated trails and roads \(/);
  // A source read date that cannot be read stops the answer.
  for (const read_at of ['', 'soon', 20261211]) {
    const bad = {...FILE, sources: {...FILE.sources, 'FWS-GND-RULES': {...FILE.sources['FWS-GND-RULES'], read_at}}};
    assert.equal(accessGate(bad, REFUGE, DAY.date, listed).stop, 'the owner record for this place cannot be read', String(read_at));
  }
  // A season across the new year.
  const winter = withPlace(REFUGE, [{...SEASON, from: '11-15', to: '02-15'}]);
  assert.ok(accessGate(winter, REFUGE, '2026-12-10', listed).stop);
  assert.ok(accessGate(winter, REFUGE, '2027-02-15', listed).stop);
  assert.equal(accessGate(winter, REFUGE, '2027-02-16', listed).stop, undefined);
  assert.equal(ask(shoreReq(REFUGE), winter).decision, 'cannot-recommend');
  // Real edge dates read: 02-29 (leap years), 04-30, 12-31.
  const leap = withPlace(REFUGE, [{...SEASON, from: '02-29', to: '04-30'}]);
  assert.ok(accessGate(leap, REFUGE, '2028-02-29', listed).stop);
  assert.ok(accessGate(leap, REFUGE, '2027-04-30', listed).stop);
  assert.equal(accessGate(leap, REFUGE, '2027-02-28', listed).stop, undefined);
  assert.equal(accessGate(withPlace(REFUGE, [{...SEASON, from: '12-31', to: '12-31'}]), REFUGE, '2026-12-31', listed).stop?.startsWith('test season'), true);
  // Approaches: some closed is named; every listed one closed stops it.
  const sherwood = 'sherwood-drive-access-point-wedgewood-st-to-lampton-cliffs-county-park';
  const part = accessGate(FILE, sherwood, DAY.date, ['ccc-789', 'ccc-790', 'ccc-791']);
  assert.equal(part.stop, undefined);
  assert.match(part.lines[0].why, /closed due to storm damage \(SLO County Parks, Alerts & Current Conditions, read 2026-12-10\); use another listed approach; recheck with the owner before going$/);
  assert.match(accessGate(FILE, sherwood, DAY.date, ['ccc-789', 'ccc-791']).stop, /^every listed public approach here is closed: SLO County Parks says/);
  assert.equal(accessGate(FILE, sherwood, DAY.date, []).stop, undefined, 'no listed approach (a pier): named only');
  const allShut = withPlace(REFUGE, [{kind: 'approach_closed', source: 'FWS-GND-RULES', quote: 'test', words: 'test closure', access: listed}]);
  assert.match(ask(shoreReq(REFUGE), allShut).reasons[0], /^every listed public approach here is closed: test closure/);
  // Closures in separate records add up: A closed by one record and B by another leaves no listed approach open.
  const shut = (words, access) => ({kind: 'approach_closed', source: 'SLOCO-ALERTS', quote: 'test', words, access});
  const split = withPlace(sherwood, [shut('A shut', ['ccc-789']), shut('B shut', ['ccc-790', 'ccc-x']), shut('C shut', ['ccc-791'])]);
  assert.equal(accessGate(split, sherwood, DAY.date, ['ccc-789', 'ccc-790', 'ccc-791']).stop,
    `every listed public approach here is closed: A shut (SLO County Parks, Alerts & Current Conditions, ${READ}); B shut (SLO County Parks, Alerts & Current Conditions, ${READ}); C shut (SLO County Parks, Alerts & Current Conditions, ${READ})`);
  assert.equal(accessGate(split, sherwood, DAY.date, ['ccc-789', 'ccc-791']).stop,
    `every listed public approach here is closed: A shut (SLO County Parks, Alerts & Current Conditions, ${READ}); C shut (SLO County Parks, Alerts & Current Conditions, ${READ})`, 'only the records that close a listed approach are named');
  const twoOfThree = accessGate(withPlace(sherwood, [shut('A shut', ['ccc-789']), shut('C shut', ['ccc-791'])]), sherwood, DAY.date, ['ccc-789', 'ccc-790', 'ccc-791']);
  assert.equal(twoOfThree.stop, undefined, 'one listed approach still open: named only');
  assert.equal(twoOfThree.lines[0].why.split('use another listed approach').length, 3);
  const e2e = ask(shoreReq(sherwood), split);
  assert.equal(e2e.decision, 'cannot-recommend');
  assert.match(e2e.reasons[0], /^every listed public approach here is closed: A shut \(.+\); B shut \(.+\); C shut \(/);
});

// B2 (G 12-10 research-to-work rank 5): State Parks' Hearst San Simeon page limits Arroyo Laguna Beach to ocean/water
// sports from Dec 15 to Apr 30. Arroyo Laguna is the creek at the Coastal Commission's Oak Knoll Creek Beach (CCC 767):
// the Water Quality Portal's CEDEN station "Arroyo Laguna mouth" (35.6519 N, 121.2200 W) is 80 m from both of its places,
// and the next indexed place is 2.5 km away. Fishing from shore is not read as a water sport, so the season stops it.
test('Arroyo Laguna (Oak Knoll Creek Beach): the winter limit to water sports stops a shore answer from December 15', () => {
  const places = ['oak-knoll-creek-beach-rocky-shore', 'oak-knoll-creek-beach-sandy-beach'];
  assert.equal(FILE.sources['SP-590'].url, 'https://www.parks.ca.gov/?page_id=590');
  for (const id of places) {
    const listed = [...new Set(INDEX.shore.filter(s => s.habitat_id === id).flatMap(s => s.access.map(a => a.id)))];
    assert.deepEqual(listed, ['ccc-767'], id);
    const recs = FILE.places[id].rules;
    assert.deepEqual(recs.map(r => [r.kind, r.source, r.from, r.to]), [['seasonal_closed', 'SP-590', '12-15', '04-30']]);
    assert.equal(recs[0].quote, 'The Arroyo Laguna Beach (9 miles north of the campgrounds) has a seasonal closure limiting access to ocean/water sports only from December 15th through April 30th.');
    for (const d of ['2026-12-15', '2027-01-01', '2027-04-30'])
      assert.match(accessGate(FILE, id, d, listed).stop ?? '', /^State Parks limits access at Arroyo Laguna Beach to ocean\/water sports only from December 15 through April 30, .+ \(California State Parks, Hearst San Simeon State Park, read 2026-12-11\)$/, `${id} ${d}`);
    for (const d of ['2026-12-14', '2027-05-01', DAY.date]) assert.equal(accessGate(FILE, id, d, listed).stop, undefined, `${id} ${d}`);
    // Before the season the answer is the same as with no record, plus the named season.
    const r = ask(shoreReq(id)), before = ask(shoreReq(id), null);
    assert.equal(r.decision, before.decision, r.reasons.join(' | '));
    assert.deepEqual(r.window, before.window);
    assert.match(r.unknowns.find(x => x.id === 'owner_posted').why, /through April 30, .+; not in force on 2026-12-10; recheck with the owner before going$/);
  }
});

// Slice hm (B2, after al and ss): State Parks' William Randolph Hearst Memorial Beach page (read 12-11) gives "Operating
// Hours Dawn to Dusk"; the page names pier fishing as part of that beach's day use, so it holds on the beach and the
// San Simeon Pier. Dawn comes before sunrise and dusk after sunset, so sunrise to sunset is the narrower reading. The
// Hearst San Simeon page's current restriction (last checked 12/11/2026 8:21 AM) also says certain Moonstone Beach access
// points are temporarily closed without naming them: a note on the two places whose listed approaches are along it.
test('Hearst Memorial Beach and San Simeon Pier keep inside dawn to dusk (as sunrise to sunset); Moonstone closures are named', () => {
  const HM = 'hearst-memorial-beach', PIER = 'san-simeon-pier';
  const MOON = ['leffingwell-landing-to-moonstone-boardwalk-rocky-shore', 'san-simeon-creek-access-to-shamel-county-park-sandy-beach'];
  assert.equal(FILE.sources['SP-589'].url, 'https://www.parks.ca.gov/?page_id=589');
  for (const id of [HM, PIER]) {
    const h = FILE.places[id].rules.filter(r => r.kind === 'hours');
    assert.deepEqual(h.map(r => [r.source, r.open, r.close, r.quote]), [['SP-589', 'sunrise', 'sunset', 'Operating Hours Dawn to Dusk']], id);
  }
  assert.deepEqual([...new Set(INDEX.shore.filter(s => s.habitat_id === HM).flatMap(s => s.access.map(a => a.id)))], ['ccc-770']);
  const {rise, set} = sunTimes(DAY.date, INDEX.shore.find(s => s.habitat_id === HM && s.ends).ends[0]);
  const hm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  // Without the record an afternoon trip fishes past sunset; with it the same free time is too short before sunset.
  const late = shoreReq(HM, {available: {start: '15:30', end: '18:30'}});
  const before = ask(late, null);
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  assert.ok(before.window.end > hm(set), JSON.stringify(before.window));
  const r = ask(late);
  assert.equal(r.decision, 'skip');
  assert.equal(r.reasons[0], `your free time 15:30-18:30 leaves less than your 120 min of fishing inside the posted hours here, ${hm(rise)}-${hm(set)}`);
  assert.equal(r.unknowns.find(x => x.id === 'owner_posted').why,
    `posted hours: State Parks gives William Randolph Hearst Memorial Beach operating hours of dawn to dusk; this answer uses sunrise to sunset, the narrower reading (California State Parks, William Randolph Hearst Memorial Beach, read 2026-12-11); on ${DAY.date} that is ${hm(rise)}-${hm(set)}; this answer stays inside them; recheck with the owner before going`);
  // A dawn trip starts at sunrise.
  const am = ask(shoreReq(HM, {available: {start: '05:00', end: '09:30'}}));
  assert.equal(am.decision, 'go', am.reasons.join(' | '));
  assert.equal(am.window.start, hm(rise));
  // The pier: closed today (high surf) first; with the closure lifted, its hours hold: an afternoon trip that goes
  // without them is too short before sunset with them.
  const pierHours = withPlace(PIER, FILE.places[PIER].rules.filter(x => x.kind === 'hours'));
  const pierLate = pierReq(PIER, {available: {start: '15:30', end: '18:30'}});
  const pb = ask(pierLate, null);
  assert.equal(pb.decision, 'go', pb.reasons.join(' | '));
  const pr = ask(pierLate, pierHours);
  assert.equal(pr.decision, 'skip', pr.reasons.join(' | '));
  assert.match(pr.reasons[0], /^your free time 15:30-18:30 leaves less than your 120 min of fishing inside the posted hours here, 07:\d\d-16:\d\d$/);
  const pm = ask(pierReq(PIER, {available: {start: '13:00', end: '18:00'}}), pierHours);
  assert.equal(pm.decision, 'go', pm.reasons.join(' | '));
  assert.ok(pm.window.end <= pr.reasons[0].slice(-5), JSON.stringify(pm.window));
  // Moonstone Beach: named only, the answer is otherwise the one with no record.
  for (const id of MOON) {
    const listed = new Set(INDEX.shore.filter(s => s.habitat_id === id).flatMap(s => s.access.map(a => a.id)));
    assert.ok(listed.has('ccc-780') && listed.has('ccc-781'), `${id}: Leffingwell Landing and Moonstone Boardwalk are listed approaches`);
    assert.deepEqual(FILE.places[id].rules.map(x => [x.kind, x.source, x.quote]), [['note', 'SP-590', 'Certain coastal access points along Moonstone Beach have been temporarily closed due to current conditions.']]);
    const req = id === MOON[0] ? shoreReq(id, {target: 'nearshore rockfish', species: ['rockfish']}) : shoreReq(id);
    const over = id === MOON[0] ? {rules: [{species: 'rockfish', checked: '2026-11-30'}]} : {};
    const a = ask(req, FILE, over), b = ask(req, null, over);
    assert.equal(a.decision, b.decision, id);
    assert.deepEqual(a.window, b.window, id);
    assert.match(a.unknowns.find(x => x.id === 'owner_posted').why, /^State Parks says certain coastal access points along Moonstone Beach are temporarily closed .+; it does not say which, so check the signs at your approach \(California State Parks, Hearst San Simeon State Park, read 2026-12-11\)/, id);
  }
});

test('a record the evaluator cannot read stops the answer; no record reads as before', () => {
  const ok = FILE.places[MDO].rules[0];
  const bads = [[], [{...ok, kind: 'open'}], [{...ok, source: 'NOPE'}], [{...ok, quote: ' '}], [{...ok, words: undefined}], [{...ok, open: '6:00'}],
    [{...ok, close: '06:00'}], [{...ok, close: '24:00'}], [{kind: 'seasonal_closed', source: 'SP-592', quote: 'q', words: 'w', from: '3-01', to: '09-30'}],
    [{kind: 'seasonal_closed', source: 'SP-592', quote: 'q', words: 'w', from: '02-30x', to: '09-30'}], [{kind: 'approach_closed', source: 'SP-592', quote: 'q', words: 'w', access: []}], [null],
    ...['02-30', '02-31', '04-31', '06-31', '09-31', '11-31', '00-10', '13-01', '01-00', '01-32'].flatMap(d => [
      [{kind: 'seasonal_closed', source: 'SP-592', quote: 'q', words: 'w', from: d, to: '12-31'}], [{kind: 'seasonal_closed', source: 'SP-592', quote: 'q', words: 'w', from: '01-01', to: d}]])];
  for (const rules of bads) {
    const r = ask(shoreReq(MDO), withPlace(MDO, rules));
    assert.equal(r.decision, 'cannot-recommend', JSON.stringify(rules));
    assert.equal(r.reasons[0], 'the owner record for this place cannot be read');
  }
  assert.equal(ask(shoreReq(MDO), withPlace(MDO, [ok], {'SP-592': {...FILE.sources['SP-592'], url: 'http://www.parks.ca.gov/?page_id=592'}})).reasons[0], 'the owner record for this place cannot be read');
  assert.equal(ask(shoreReq(MDO), {...FILE, read_at: 'not a time'}).reasons[0], 'the owner record for this place cannot be read');
  assert.equal(ask(shoreReq(MDO), {...FILE, places: {...FILE.places, [MDO]: null}}).reasons[0], 'the owner record for this place cannot be read');
  // A place with no record: identical with and without the file.
  for (const id of ['cayucos-beach', 'pismo-beach', 'oceano-beach']) {
    assert.ok(!Object.hasOwn(FILE.places, id));
    assert.deepEqual(ask(shoreReq(id)), ask(shoreReq(id), null));
  }
  assert.deepEqual(ask(pierReq('avila-pier')), ask(pierReq('avila-pier'), null));
});

test('the week passes the file to every evaluator call', () => {
  const seen = [];
  const evaluate = (req, inp) => { seen.push(inp.access); return evaluateSpot(req, inp); };
  const SHORE_W = {mode: 'shore', place: COON, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
  wk.weekWindow(SHORE_W, null, {week: WEEK, index: INDEX, rules: RULES, access: FILE}, {}, evaluate);
  assert.ok(seen.length > 0);
  assert.ok(seen.every(x => x === FILE));
});

// B2 (after hm): the Port San Luis Harbor District's own code (Chapter 18, Health and Safety, September 2024 edition, read
// 12-11) prohibits overhead casting on District piers; the District runs Harford Pier (its facility list and site plan).
// It limits how you fish, not whether or when, so it is named only: the answer reads as with no record, plus the line.
// Avila Pier is a District pier too, but CDFW lists it closed and that answers first; it keeps no record.
test('Harford Pier: the Harbor District\'s ban on overhead casting is named on the answer', () => {
  const HP = 'harford-pier-port-san-luis';
  assert.deepEqual(FILE.places[HP].rules.map(r => [r.kind, r.source, r.quote]), [['note', 'PSLHD-CH18', 'Overhead casting on District piers is prohibited.']]);
  assert.equal(FILE.sources['PSLHD-CH18'].url, 'https://portsanluis.com/DocumentCenter/View/36/Chapter-18-Health-and-Safety-Regulations');
  assert.equal(FILE.sources['PSLHD-CH18'].read_at, '2026-12-11T17:03:00Z');
  const a = ask(pierReq(HP)), b = ask(pierReq(HP), null);
  assert.equal(a.decision, 'go', a.reasons.join(' | '));
  assert.deepEqual([a.decision, a.window, a.reasons], [b.decision, b.window, b.reasons]);
  assert.equal(b.unknowns.find(x => x.id === 'owner_posted'), undefined);
  assert.equal(a.unknowns.find(x => x.id === 'owner_posted').why,
    'the Port San Luis Harbor District, which runs Harford Pier, prohibits overhead casting on its piers (District Code 18.090) (Port San Luis Harbor District Code of Ordinances, Chapter 18, Health and Safety Regulations (September 2024), read 2026-12-11); recheck with the owner before going');
  assert.ok(!Object.hasOwn(FILE.places, 'avila-pier'));
});
