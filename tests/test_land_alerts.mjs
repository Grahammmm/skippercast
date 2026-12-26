// K-23: Kayak, Shore and Spear at /map name every surf, beach and coastal flood notice for the area's land zones
// first, for the hours it covers; a check that failed or is missing says so; Boat does not change.
// The two fixtures are api.weather.gov's own answers of 2026-12-22 (public NWS data), kept byte for byte.
import './helpers/spanish-ready.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {landAlerts, zonesFor} from '../server/land-alerts.ts';
import {airAlert} from '../packages/coast/src/alert-order.ts';
import {buildDaily} from '../packages/coast/src/daily.ts';
import {slo} from '../packages/coast/src/counties.ts';
import {buildCoastBrief, buildRegionalBrief, regionalReport, withLandAlerts} from '../web/brief/model.ts';
import {boatVerdict, noticesUntil, profileVerdict as graded} from '../web/brief/verdict.ts';
import {verdictCopy} from '../web/brief/verdict-copy.ts';
import {landAlerts as shown, landReading, loadLandAlerts, readLandIfDue, LAND_READ_MS, LAND_RETRY_MS} from '../web/land-alerts.ts';
import {profile as profileSignal, region as regionSignal} from '../web/state.ts';

const TZ = 'America/Los_Angeles', BEACH = ['kayak', 'shore', 'spear'];
const saved = zones => readFileSync(new URL(`fixtures/nws-land-alerts/${zones}.json`, import.meta.url), 'utf8');
const SLO = saved('CAZ340'), CRUZ = saved('CAZ509-CAZ529-CAZ530');
const secondsOf = text => Date.parse(JSON.parse(text).updated) / 1000 + 5;
const NOW = new Date(secondsOf(SLO) * 1000);   // Dec 22, 1:28 pm: the High Surf Advisory runs to 3 am on Dec 23
const answer = (text, at) => new Response(text, {headers: {'Content-Type': 'application/geo+json', Date: new Date(at * 1000).toUTCString()}});
async function reading(region, text, at = secondsOf(text)) {
  const urls = [], zones = await landAlerts(region, async r => { urls.push(r.url); return answer(text, at); }, () => at);
  return {urls, land: zones && {zones, failed: false}};
}
const HSA = 'High Surf Advisory', CFA = 'Coastal Flood Advisory', BHS = 'Beach Hazards Statement', CFW = 'Coastal Flood Warning', SCA = 'Small Craft Advisory';
const {land: sloLand} = await reading('morro-bay', SLO), {land: cruzLand} = await reading('santa-cruz-monterey-bay', CRUZ);
const clear = {zones: sloLand.zones.map(z => ({...z, events: []})), failed: false};

// Calm water for three days, so only a notice or a missing check can move the answer.
const hours = Array.from({length: 72}, (_, i) => ({at: new Date(Math.floor(NOW / 3.6e6) * 3.6e6 + i * 3.6e6).toISOString(),
  windKnots: 4, gustKnots: 6, windDirectionDeg: 250, waveFt: 1.5, wavePeriodS: 9, swellFt: 1.2, swellPeriodS: 9, swellDirectionDeg: 270, airTempF: 60, precipPct: 0}));
const issued = new Date(NOW - 3.6e6).toISOString();
const marine = alerts => ({'alerts-PZZ645': {id: 'alerts-PZZ645', name: 'NWS PZZ645 advisories', kind: 'advisory', url: 'https://api.weather.gov/alerts/active/zone/PZZ645', status: 'ok', checked_at: issued, data: {alerts}}});
const feed = (region, alerts = []) => ({schema_version: 1, region_id: region, generated_at: issued, reports: [], sources: marine(alerts)});
const forecast = {label: 'NOAA', url: 'https://example.test', issuedAt: issued, fetchedAt: issued, hours};
const place = {id: 'santa-cruz-monterey-bay', name: 'Santa Cruz', lat: 36.95, lon: -122.0, timezone: TZ};
const day = ms => new Intl.DateTimeFormat('en-CA', {timeZone: TZ}).format(new Date(ms));
const craft = {id: 'sca', event: SCA, headline: SCA, effective: '2026-12-22T18:45:00Z', onset: '2026-12-22T18:45:00Z', ends: '2026-12-23T11:00:00Z', expires: '2026-12-23T05:00:00Z'};

/** The verdict as the screen reads it: the notices, then the sentence. */
const profileVerdict = (...args) => { const {notices, ...v} = graded(...args); return {...v, limit: [notices, v.limit].filter(Boolean).join(' ')}; };
/** One screen's brief and verdict at hour `at`: the regional feed's (Santa Cruz) or the coast report's (Morro Bay). */
function regional(profile, land, {at = NOW.getTime(), now = NOW, alerts = []} = {}) {
  const brief = buildRegionalBrief({daily: feed(place.id, alerts), forecast, place, profile, date: day(at), now, at: new Date(at).toISOString(), land});
  return {brief, verdict: profile === 'boat' ? boatVerdict(brief, null, now, TZ) : profileVerdict(brief, now, TZ)};
}
// The county report's own rows as /api/coast/report served them that day: the bulletin's expiry, 9 pm, and no hazard end.
const row = (event, expires = '2026-12-23T05:00:00.000Z') => ({id: event, event, headline: event, description: '', effective: '2026-12-22T17:40:00.000Z', expires, url: 'https://api.weather.gov', areaIds: ['north', 'central']});
function morro(profile, land, {at = NOW.getTime(), now = NOW, alerts = [row(SCA), row('Freeze Warning', '2026-12-24T16:00:00.000Z'), row(CFA), row(HSA)]} = {}) {
  const base = regionalReport(feed('slo'), forecast, {...place, id: 'central'}).report;
  const report = {...base, countyId: 'slo', alerts, sources: base.sources.map(s => s.id === 'nws-alerts' ? {...s, fetchedAt: new Date(now - 6e5).toISOString()} : s)};
  const input = {report, county: slo, areaId: 'central', profile, date: day(at), now, at: new Date(at).toISOString(), land};
  const brief = buildCoastBrief(input);
  return {brief, report, verdict: profile === 'boat' ? boatVerdict(brief, null, now, TZ) : profileVerdict(brief, now, TZ)};
}
const NOT_CHECKED = /Surf and beach alerts were not checked/i;

test('the shared reader takes the notices, their hazard hours and nothing about cold from the saved NWS answers', async () => {
  const {urls, land} = await reading('morro-bay', SLO);
  assert.deepEqual(urls, ['https://api.weather.gov/alerts/active?zone=CAZ340']);
  assert.deepEqual(land.zones.map(z => [z.zone, z.checked, z.events.map(e => [e.name, new Date(e.until * 1000).toISOString()])]),
    [['CAZ340', secondsOf(SLO), [[CFA, '2026-12-26T20:00:00.000Z'], [HSA, '2026-12-23T11:00:00.000Z']]]]);
  assert.deepEqual(cruzLand.zones.map(z => [z.zone, z.events.map(e => e.name).sort()]), [['CAZ509', [BHS, CFA]], ['CAZ529', [BHS, CFA]], ['CAZ530', [BHS, CFA, CFW]]]);
});

test('a land check that failed is null or unchecked, never an empty all-clear', async () => {
  const at = secondsOf(SLO), ask = request => landAlerts('morro-bay', request, () => at);
  assert.equal(await ask(async () => new Response('', {status: 500})), null);
  assert.equal(await ask(async () => { throw Error('offline'); }), null);
  assert.equal(await ask(async () => answer(SLO, at - 3600)), null);
  assert.equal(await landAlerts('no-such-region', async () => answer(SLO, at), () => at), null);
  const broken = JSON.parse(SLO); broken.features.find(f => f.properties.event === CFA).properties.onset = 'soon';
  const [zone] = await ask(async () => answer(JSON.stringify(broken), at));
  assert.deepEqual([zone.checked, zone.events.map(e => e.name)], [null, [HSA]]);
});

test('every live region has land zones, and Southern California reads those of its six areas', async () => {
  const live = JSON.parse(readFileSync(new URL('../dist/regions/index.json', import.meta.url), 'utf8')).regions;
  assert.deepEqual(live.filter(({id}) => !zonesFor(id).length), []);
  const at = secondsOf(SLO), asked = [], down = new Set();
  // Each area's first zone has the saved notices; an area in `down` does not answer.
  const ask = async r => { const zone = r.url.split('=')[1].split(',')[0]; asked.push(r.url); return down.has(zone) ? new Response('', {status: 500}) : answer(SLO.replaceAll('CAZ340', zone), at); };
  const read = () => landAlerts('southern-california', ask, () => at), all = await read();
  assert.equal(asked.length, 6);
  assert.deepEqual(all.map(z => z.zone).sort(), ['CAZ043', 'CAZ087', 'CAZ349', 'CAZ350', 'CAZ354', 'CAZ362', 'CAZ366', 'CAZ549', 'CAZ550', 'CAZ552']);
  assert.ok(all.every(z => z.checked === at));
  // One area down: its own zones are not checked, and what the others know stays.
  down.add('CAZ087');
  const partial = await read();
  assert.deepEqual(partial.filter(z => z.checked === null).map(z => z.zone), ['CAZ087']);
  assert.ok(partial.some(z => z.events.some(e => e.name === HSA)));
  for (const zone of ['CAZ349', 'CAZ549', 'CAZ354', 'CAZ043', 'CAZ366']) down.add(zone);
  assert.equal(await read(), null);
});

test('the air-only names are the ones the front planner leaves out', () => {
  const rule = /const notCoastal=(\/.*\/);/.exec(readFileSync(new URL('../release/rebuild-a/server/worker/regions.mjs', import.meta.url), 'utf8'))[1];
  assert.ok(readFileSync(new URL('../packages/coast/src/alert-order.ts', import.meta.url), 'utf8').includes(`${rule}.test(event)`));
  for (const event of ['Freeze Warning', 'Cold Weather Advisory', 'Air Quality Alert']) assert.ok(airAlert(event), event);
  for (const event of [HSA, CFA, BHS, SCA, 'Wind Advisory', 'Dense Fog Advisory']) assert.ok(!airAlert(event), event);
});

test('Morro Bay: each screen names the High Surf Advisory first for every hour it covers, and not an hour after', () => {
  const end = Date.parse('2026-12-23T11:00:00Z');
  for (const profile of BEACH) {
    for (let at = Math.floor(NOW / 3.6e6) * 3.6e6; at < end; at += 3.6e6) {
      const {brief, verdict} = morro(profile, sloLand, {at}), when = `${profile} ${new Date(at).toISOString()}`;
      assert.equal(brief.headline, HSA, when);
      assert.ok(verdict.limit.startsWith(`${HSA} in effect. ${CFA} in effect. `), `${when}: ${verdict.limit}`);
      if (day(at) === '2026-12-22') assert.match(verdict.limit, /Small Craft Advisory in effect\./, when);
      assert.doesNotMatch(verdict.limit, /Freeze|Cold/, when);
      assert.doesNotMatch(verdict.limit, NOT_CHECKED, when);
      assert.deepEqual(brief.windows, [], when);
    }
    for (const [at, now] of [[end + 3.6e6, NOW], [end + 3.6e6, new Date(end + 3.6e6)], [Date.parse('2026-12-23T18:00:00Z'), NOW]]) {
      const held = {...sloLand, zones: sloLand.zones.map(z => ({...z, checked: now / 1000 - 60}))};
      const {brief, verdict} = morro(profile, held, {at, now});
      assert.deepEqual(brief.alerts.filter(a => a.event === HSA), [], profile);
      assert.doesNotMatch(verdict.limit, /High Surf/, profile);
      assert.match(verdict.limit, /^Coastal Flood Advisory in effect\. /, profile);
    }
  }
});

test('a notice that ends after sunrise is over for a later hour, and the hours it covered are never called good', () => {
  const end = Date.parse('2026-12-23T17:00:00Z'), hour = h => Date.parse(`2026-12-23T${h}:00:00Z`);   // 9 am; sunrise is about 7
  const zones = [{...clear.zones[0], checked: NOW / 1000 - 60, events: [{name: HSA, from: NOW / 1000 - 3600, until: end / 1000, expires: end / 1000}]}], land = {zones, failed: false};
  for (const profile of BEACH) {
    for (const at of [hour(15), hour(16)]) {
      const {brief, verdict} = regional(profile, land, {at});
      assert.ok(verdict.limit.startsWith(`${HSA} in effect. `), `${profile} before its end: ${verdict.limit}`);
      assert.deepEqual([verdict.verdict, brief.windows], ['rough', []], profile);
    }
    for (const at of [end, hour(18), hour(21)]) {
      const {brief, verdict} = regional(profile, land, {at}), when = `${profile} ${new Date(at).toISOString()}: ${verdict.limit}`;
      assert.ok(verdict.limit.startsWith(`${HSA} in effect now, until Wed 9 am. `), when);
      const later = regional(profile, {zones: [{...zones[0], events: [{...zones[0].events[0], from: hour(13) / 1000}]}], failed: false}, {at}).verdict;
      assert.ok(later.limit.startsWith(`${HSA} from Wed 5 am until Wed 9 am. `), `${when} | ${later.limit}`);
      assert.equal(verdict.verdict, 'comfortable', when);
      assert.equal(verdict.windowBounds[0], end, when);
      assert.deepEqual(brief.alerts.map(a => a.event), [], when);
      for (const w of brief.windows) assert.ok(Date.parse(w.start) >= end, `${when} window ${w.start}`);
    }
  }
});

test('a notice that starts tonight and covers tomorrow gives its start, with the day, until it has started', () => {
  const from = Date.parse('2026-12-23T05:00:00Z'), until = Date.parse('2026-12-24T20:00:00Z');   // Tue 9 pm to Thu noon
  const land = now => ({zones: [{...clear.zones[0], checked: now / 1000 - 60, events: [{name: HSA, from: from / 1000, until: until / 1000, expires: until / 1000}]}], failed: false});
  const morning = Date.parse('2026-12-23T17:00:00Z'), later = new Date(from + 3.6e6);
  for (const profile of BEACH) {
    const before = regional(profile, land(NOW), {at: morning}).verdict;
    assert.ok(before.limit.startsWith(`${HSA} from Tue 9 pm. `), `${profile}: ${before.limit}`);
    assert.equal(before.verdict, 'rough', profile);
    assert.ok(regional(profile, land(NOW)).verdict.limit.startsWith(`${HSA} from 9 pm. `), profile);
    assert.ok(regional(profile, land(later), {at: morning, now: later}).verdict.limit.startsWith(`${HSA} in effect. `), profile);
  }
});

test('two notices of one name on a day are both said, the earlier one with its end', () => {
  const hour = h => Date.parse(`2026-12-23T${h}:00:00Z`) / 1000, now = new Date(hour(16) * 1000);   // 8 am
  const zone = (from, until) => ({...clear.zones[0], checked: hour(16) - 60, events: [{name: HSA, from, until, expires: until}]});
  for (const profile of BEACH) {
    const say = zones => regional(profile, {zones, failed: false}, {at: hour(19) * 1000, now}).verdict.limit;
    const both = say([zone(hour(15), hour(18)), {...zone(hour(19), hour(20)), zone: 'CAZ346'}]);
    assert.ok(both.startsWith(`${HSA} in effect now, until Wed 10 am. ${HSA} from 11 am. `), `${profile}: ${both}`);
    const one = say([zone(hour(15), hour(18)), {...zone(hour(14), hour(20)), zone: 'CAZ346'}]);
    assert.ok(one.startsWith(`${HSA} in effect. `) && !one.includes('until'), `${profile}: ${one}`);
  }
});

test('two notices of one name with a gap between them stay two, also for the lead that answers for tomorrow', () => {
  const at = text => Date.parse(text) / 1000, zone = (id, from, until, now) => ({...clear.zones[0], zone: id, checked: now / 1000 - 60, events: [{name: HSA, from: at(from), until: at(until), expires: at(until)}]});
  const eight = new Date('2026-12-23T16:00:00Z'), c = verdictCopy('en');
  for (const profile of BEACH) {
    // 8 am: 7 to 9 am and 11 am to noon, asked about 1 pm.
    const gap = regional(profile, {zones: [zone('CAZ529', '2026-12-23T15:00:00Z', '2026-12-23T17:00:00Z', eight), zone('CAZ530', '2026-12-23T19:00:00Z', '2026-12-23T20:00:00Z', eight)], failed: false}, {at: Date.parse('2026-12-23T21:00:00Z'), now: eight}).verdict;
    assert.ok(gap.limit.startsWith(`${HSA} in effect now, until Wed 9 am. ${HSA} from Wed 11 am until Wed noon. `), `${profile}: ${gap.limit}`);
    // Asked about 8 am itself, the first still gives its end, because the second comes after a gap.
    const both = regional(profile, {zones: [zone('CAZ529', '2026-12-23T15:00:00Z', '2026-12-23T17:00:00Z', eight), zone('CAZ530', '2026-12-23T19:00:00Z', '2026-12-23T20:00:00Z', eight)], failed: false}, {at: eight.getTime(), now: eight}).verdict;
    assert.ok(both.limit.startsWith(`${HSA} in effect now, until Wed 9 am. ${HSA} from 11 am. `), `${profile}: ${both.limit}`);
    // Touching hours are one notice.
    const joined = regional(profile, {zones: [zone('CAZ529', '2026-12-23T15:00:00Z', '2026-12-23T17:00:00Z', eight), zone('CAZ530', '2026-12-23T17:00:00Z', '2026-12-23T20:00:00Z', eight)], failed: false}, {at: Date.parse('2026-12-23T21:00:00Z'), now: eight}).verdict;
    assert.ok(joined.limit.startsWith(`${HSA} in effect now, until Wed noon. `), `${profile}: ${joined.limit}`);
    // Now, Tuesday 1:28 pm: one until 10 pm, another tomorrow from 8 am. The lead answers for tomorrow.
    const until = (tonight, morning) => {
      const land = {zones: [zone('CAZ529', '2026-12-22T18:00:00Z', tonight, NOW), zone('CAZ530', morning, '2026-12-23T23:00:00Z', NOW)], failed: false};
      const lead = regional(profile, land, {at: Date.parse('2026-12-23T15:00:00Z')});
      return [noticesUntil(regional(profile, land).brief, lead.brief, NOW.getTime(), TZ, c), lead.verdict.limit];
    };
    const [first, then] = until('2026-12-23T06:00:00Z', '2026-12-23T16:00:00Z');
    assert.equal(first, `${HSA} in effect now, until Tue 10 pm.`, profile); assert.ok(then.startsWith(`${HSA} from 8 am. `), then);
    // One that is still up tomorrow is said once, by the lead.
    const [none, up] = until('2026-12-24T06:00:00Z', '2026-12-23T16:00:00Z');
    assert.equal(none, '', profile); assert.ok(up.startsWith(`${HSA} in effect. `), up);
  }
});

test('after the bulletin expires at 9 pm the advisory still leads until the hazard ends at 3 am', () => {
  const now = new Date('2026-12-23T06:00:00Z'), land = {...sloLand, zones: sloLand.zones.map(z => ({...z, checked: now / 1000 - 60}))};
  for (const profile of BEACH) assert.match(morro(profile, land, {at: now.getTime(), now}).verdict.limit, /^High Surf Advisory in effect\. Coastal Flood Advisory in effect\. /, profile);
});

test('Santa Cruz: every notice of the three zones is named once, with a later one given its start', () => {
  for (const profile of BEACH) {
    const today = regional(profile, cruzLand, {alerts: [craft]}).verdict.limit, tomorrow = regional(profile, cruzLand, {at: Date.parse('2026-12-23T17:00:00Z')});
    assert.ok(today.startsWith(`${CFA} in effect. ${BHS} in effect. ${SCA} in effect. `), today);
    assert.ok(tomorrow.verdict.limit.startsWith(`${CFW} from noon. ${CFA} in effect. ${BHS} in effect. `), tomorrow.verdict.limit);
    assert.equal(tomorrow.verdict.verdict, 'rough');
    assert.equal(tomorrow.brief.headline, CFW);
  }
});

test('with none posted each screen is the same as before', () => {
  const freshClear = {zones: cruzLand.zones.map(z => ({...z, checked: NOW / 1000 - 60, events: []})), failed: false};
  for (const profile of BEACH) for (const alerts of [[], [craft]]) for (const at of [NOW.getTime(), Date.parse('2026-12-23T17:00:00Z')]) {
    const {brief, verdict} = regional(profile, freshClear, {alerts, at});
    const {report, county, area} = regionalReport(feed(place.id, alerts), forecast, place), before = buildDaily(report, county, area, profile, day(at), NOW);
    for (const key of ['headline', 'status', 'windows', 'alerts', 'missing', 'confidence']) assert.deepEqual(brief[key], before[key], `${profile} ${key}`);
    assert.equal(brief.deck, before.summary);
    assert.deepEqual(verdict, profileVerdict({...brief, ...before, profile}, NOW, TZ));
  }
});

test('a failed, missing, partial or old land check says it was not checked and never gives a comfortable day', () => {
  const partial = {zones: [{...clear.zones[0], checked: null}], failed: false}, old = {zones: [{...clear.zones[0], checked: NOW / 1000 - 31 * 60}], failed: false};
  const at = Date.parse('2026-12-23T17:00:00Z');
  for (const profile of BEACH) {
    assert.equal(regional(profile, {zones: [{...clear.zones[0], checked: NOW / 1000 - 60}], failed: false}, {at}).verdict.verdict, 'comfortable', profile);
    for (const [name, land] of Object.entries({missing: undefined, unread: null, failed: {...clear, failed: true}, empty: {zones: [], failed: false}, partial, old})) {
      const {brief, verdict} = regional(profile, land, {at});
      assert.match(`${verdict.limit} ${verdict.held ?? ''}`, NOT_CHECKED, `${profile} ${name}`);
      assert.notEqual(verdict.verdict, 'comfortable', `${profile} ${name}`);
      assert.deepEqual(brief.windows, [], `${profile} ${name}`);
      assert.equal(brief.status, 'Unknown', `${profile} ${name}`);
      assert.match(regional(profile, land, {alerts: [craft]}).verdict.limit, NOT_CHECKED, `${profile} ${name} under a marine alert`);
    }
    // What was known before the failure is still named, and the failure is still said.
    const known = regional(profile, {...cruzLand, failed: true}).verdict.limit;
    assert.ok(known.startsWith(`${CFA} in effect. ${BHS} in effect. `) && NOT_CHECKED.test(known), known);
    assert.match(morro(profile, null).verdict.limit, /^High Surf Advisory in effect\. .*Surf and beach alerts were not checked\. See weather\.gov\. /, profile);
    assert.match(profileVerdict(regional(profile, null, {at}).brief, NOW, TZ, 'es').held, /no se revisaron los avisos de oleaje y playa/);
  }
});

test('with a zone unchecked, a known notice that lasts longer stays beside a new one of the same name', () => {
  const end = Date.parse('2026-12-23T17:00:00Z'), noon = Date.parse('2026-12-23T20:00:00Z'), evening = '2026-12-24T03:00:00.000Z';
  const read = {...clear.zones[0], checked: NOW / 1000 - 60, events: [{name: HSA, from: NOW / 1000 - 3600, until: end / 1000, expires: end / 1000}]};
  const missed = {...read, zone: 'CAZ346', checked: null, events: []}, known = [row(HSA, evening)];
  for (const profile of BEACH) {
    const {verdict} = morro(profile, {zones: [read, missed], failed: false}, {at: noon, alerts: known});
    assert.ok(verdict.limit.startsWith(`${HSA} in effect. `), `${profile}: ${verdict.limit}`);
    // One that begins sooner stays too: 7 to 10 am beside a new one from 9 am to noon.
    const next = {...read, events: [{...read.events[0], from: end / 1000, until: noon / 1000}]}, sooner = {...row(HSA, '2026-12-23T18:00:00.000Z'), effective: '2026-12-23T15:00:00.000Z'};
    const early = morro(profile, {zones: [next, missed], failed: false}, {at: Date.parse('2026-12-23T16:00:00Z'), alerts: [sooner]}).verdict.limit;
    assert.ok(early.startsWith(`${HSA} from 7 am. `), `${profile}: ${early}`);
    // Within the new one's hours, or with every zone read, the copy goes.
    for (const [zones, alerts] of [[[read, missed], [row(HSA, '2026-12-23T05:00:00.000Z')]], [[read, {...missed, checked: read.checked}], known]]) {
      const other = morro(profile, {zones, failed: false}, {at: noon, alerts}).verdict.limit;
      assert.ok(other.startsWith(`${HSA} in effect now, until Wed 9 am. `), `${profile}: ${other}`);
    }
  }
});

test('Boat reads the same with any land reading or none', () => {
  for (const at of [NOW.getTime(), Date.parse('2026-12-23T17:00:00Z')]) for (const land of [cruzLand, null, {...clear, failed: true}]) {
    assert.deepEqual(regional('boat', land, {at, alerts: [craft]}), regional('boat', undefined, {at, alerts: [craft]}));
    const {brief, report} = morro('boat', land, {at});
    assert.deepEqual(brief.alerts, buildDaily(report, slo, slo.areas.find(a => a.id === 'central'), 'boat', day(at), NOW).alerts);
    assert.doesNotMatch(brief.missing.join(), NOT_CHECKED);
  }
});

test('/api/land-alerts answers a region from one NWS read a minute, and never from a failed one or a stored copy', async () => {
  const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
  Object.assign(globalThis, {REGIONS: {'morro-bay': json('../regions/morro-bay/region.json'), 'southern-california': json('../regions/southern-california/region.json')}, DEPLOYMENT: json('../deployments/production.json'), SHELLS: {}, BUILD_ID: 'b1'});
  const {default: worker} = await import('../server/index.ts');
  const originalFetch = globalThis.fetch, originalCaches = globalThis.caches, stored = new Map(), pending = [];
  let up = false, reads = 0;
  globalThis.caches = {default: {async put(r, res) { stored.set(r.url, res); }, async match(r) { return stored.get(r.url)?.clone(); }}};
  // The route reads the real clock, so the saved answer is dated now.
  globalThis.fetch = async r => { reads++; assert.equal(r.url, 'https://api.weather.gov/alerts/active?zone=CAZ340'); return up ? answer(JSON.stringify({...JSON.parse(SLO), updated: new Date(Date.now() - 5000).toISOString()}), Date.now() / 1000 - 1) : new Response('', {status: 500}); };
  const get = region => worker.fetch(new Request(`https://skippercast.com/api/land-alerts?region=${region}`), {}, {waitUntil: p => pending.push(p)});
  try {
    assert.equal((await get('nowhere')).status, 404);
    assert.equal((await get('morro-bay')).status, 503);
    assert.equal(stored.size, 0);
    up = true;
    const first = await get('morro-bay'), body = await first.json();
    await Promise.all(pending);
    assert.deepEqual([first.status, first.headers.get('Cache-Control'), body.schema_version, body.region_id, body.zones[0].name], [200, 'no-store', 1, 'morro-bay', 'San Luis Obispo County Beaches']);
    assert.deepEqual(body.zones[0].events.map(e => e.name).filter(name => /Freeze|Cold/.test(name)), []);
    assert.deepEqual((await (await get('morro-bay')).json()).zones, body.zones);
    assert.equal(reads, 2);
    assert.equal(stored.size, 0);
  } finally { globalThis.fetch = originalFetch; globalThis.caches = originalCaches; }
});

test('/api/land-alerts: no all-clear while a later read is running, and a partial answer is kept half as long', async t => {
  // The worker keeps the regions it was first imported with, in the test above.
  const {default: worker} = await import('../server/index.ts');
  const originalFetch = globalThis.fetch, originalCaches = globalThis.caches, stored = new Map(), pending = [], waiting = [];
  globalThis.caches = {default: {async put(r, res) { stored.set(r.url, res); }, async match(r) { return stored.get(r.url)?.clone(); }}};
  const nws = keep => { const saved = JSON.parse(SLO); return answer(JSON.stringify({...saved, updated: new Date(Date.now() - 5000).toISOString(), features: keep ? saved.features : []}), Date.now() / 1000 - 1); };
  const get = region => worker.fetch(new Request(`https://skippercast.com/api/land-alerts?region=${region}`), {}, {waitUntil: p => pending.push(p)});
  const names = body => body.zones.flatMap(z => z.events.map(e => e.name));
  // Past the minute for which the test above left a reading.
  const real = Date.now; let ahead = 120_000;
  t.mock.method(Date, 'now', () => real() + ahead);
  try {
    globalThis.fetch = () => new Promise(resolve => waiting.push(resolve));
    const until = async n => { for (let i = 0; waiting.length < n && i < 500; i++) await new Promise(r => setTimeout(r, 2)); };
    // A read takes 8.4 seconds at most. After nine a second one starts, and the first can still come back.
    const older = get('morro-bay'); await until(1); ahead += 9_000;
    const newer = get('morro-bay'); await until(2);
    waiting[1](nws(true));
    assert.ok(names(await (await newer).json()).includes(HSA));
    waiting[0](nws(false));
    assert.ok(names(await (await older).json()).includes(HSA), 'the older request answers with the newer reading'); await Promise.all(pending);
    const kept = await get('morro-bay');
    assert.equal(waiting.length, 2, 'no third read'); assert.ok(names(await kept.json()).includes(HSA)); assert.equal(stored.size, 0);

    // The newer read fails: the older all-clear is not an answer any more, for either request.
    ahead += 120_000; waiting.length = 0;
    const slow = get('morro-bay'); await until(1); ahead += 9_000;
    const lost = get('morro-bay'); await until(2);
    waiting[1](new Response('', {status: 503})); assert.equal((await lost).status, 503);
    waiting[0](nws(false)); assert.equal((await slow).status, 503, 'the check that began last is missing');
    const again = get('morro-bay'); await until(3); waiting[2](nws(true)); assert.ok(names(await (await again).json()).includes(HSA), 'and it is read again at once');

    // The older all-clear comes back while the later read is still running: nobody gets it, not even who asked for it.
    const soon = promise => Promise.race([promise.then(() => 'answered'), new Promise(r => setTimeout(() => r('waiting'), 250))]);
    ahead += 120_000; waiting.length = 0;
    const a = get('morro-bay'); await until(1); ahead += 9_000;
    const b = get('morro-bay'); await until(2);
    waiting[0](nws(false)); const c = get('morro-bay');
    assert.deepEqual(await Promise.all([soon(a), soon(c)]), ['waiting', 'waiting']); assert.equal(waiting.length, 2, 'the third waits, it does not read');
    waiting[1](nws(true));
    for (const asked of [a, b, c]) assert.ok(names(await (await asked).json()).includes(HSA));
    // The later read never ends: the older all-clear is not an answer, and the next visitor reads again.
    ahead += 120_000; waiting.length = 0;
    const one = get('morro-bay'); await until(1); ahead += 9_000;
    get('morro-bay'); await until(2);
    waiting[0](nws(false)); const three = get('morro-bay'); assert.equal(await soon(three), 'waiting'); ahead += 9_000; await until(3);
    waiting[2](nws(true)); assert.ok(names(await (await three).json()).includes(HSA)); assert.ok([200, 503].includes((await one).status));
    if ((await one).status === 200) assert.ok(names(await (await one).json()).includes(HSA));
    // Nobody else asks: then the older all-clear is no answer for its own visitor either.
    ahead += 120_000; waiting.length = 0;
    const alone = get('morro-bay'); await until(1); ahead += 9_000;
    get('morro-bay'); await until(2);
    waiting[0](nws(false)); assert.equal(await soon(alone), 'waiting'); ahead += 9_000; assert.equal((await alone).status, 503);
    // Twenty visitors at once are one read, also when it fails; the read goes on when the visitor who began it leaves.
    ahead += 120_000; waiting.length = 0; pending.length = 0;
    const begun = get('morro-bay'); await until(1); const many = Array.from({length: 20}, () => get('morro-bay'));
    assert.equal(pending.length, 1); assert.equal(await soon(many[0]), 'waiting');
    waiting[0](new Response('', {status: 503}));
    assert.deepEqual([...new Set((await Promise.all([begun, ...many])).map(r => r.status))], [503]); assert.equal(waiting.length, 1);
    const after = get('morro-bay'); await until(2); waiting[1](nws(true)); assert.equal((await after).status, 200);

    let first = true, reads = 0;
    globalThis.fetch = async () => { reads++; if (first) { first = false; return new Response('', {status: 503}); } return nws(false); };
    const partial = await get('southern-california'), body = await partial.json();
    assert.equal(partial.status, 200); assert.ok(body.zones.some(z => z.checked === null) && body.zones.some(z => z.checked !== null));
    const once = reads;
    ahead += 29_000; await get('southern-california'); assert.equal(reads, once);
    ahead += 2_000; assert.ok((await (await get('southern-california')).json()).zones.every(z => z.checked !== null)); assert.ok(reads > once);
    const twice = reads;
    ahead += 58_000; await get('southern-california'); assert.equal(reads, twice);
    ahead += 3_000; await get('southern-california'); assert.ok(reads > twice);
    // The page that gets this answer asks again after a minute, not after ten.
    regionSignal.value = 'southern-california'; profileSignal.value = 'shore';
    const start = 1_900_000_000_000, ask = async () => Response.json(body);
    await readLandIfDue(start, ask);
    assert.equal(readLandIfDue(start + LAND_RETRY_MS - 1, ask), null);
    assert.ok(readLandIfDue(start + LAND_RETRY_MS, async () => Response.json({...body, zones: body.zones.map(z => ({...z, checked: 1}))})));
    await new Promise(r => setTimeout(r, 5));
    assert.equal(readLandIfDue(start + 2 * LAND_RETRY_MS, ask), null);
  } finally { globalThis.fetch = originalFetch; globalThis.caches = originalCaches; regionSignal.value = 'morro-bay'; profileSignal.value = 'boat'; }
});

test('the page keeps known notices through a failed read, marks it, and never shows another region\'s', async () => {
  const body = zones => async () => Response.json({schema_version: 1, region_id: 'morro-bay', zones});
  const state = () => { const r = landReading('morro-bay'); return r && [r.failed, r.zones.flatMap(z => z.events.map(e => e.name))]; };
  assert.equal(landReading('morro-bay'), null);
  await loadLandAlerts('morro-bay', async () => new Response('', {status: 503}));
  assert.deepEqual(state(), [true, []]);
  await loadLandAlerts('morro-bay', body(sloLand.zones));
  assert.deepEqual(state(), [false, [CFA, HSA]]);
  assert.equal(landReading('santa-cruz-monterey-bay'), null);
  for (const bad of [async () => { throw Error('offline'); }, async () => Response.json({schema_version: 1, region_id: 'other', zones: sloLand.zones}), body([]), body([{zone: 'CAZ340', checked: 1, events: [{name: HSA}]}])]) {
    await loadLandAlerts('morro-bay', bad);
    assert.deepEqual(state(), [true, [CFA, HSA]]);
  }
  await loadLandAlerts('morro-bay', body([{...sloLand.zones[0], checked: null, events: []}]));
  assert.deepEqual([landReading('morro-bay').zones[0].checked, state()], [null, [false, [CFA, HSA]]]);
  await loadLandAlerts('morro-bay', body(clear.zones));
  assert.deepEqual(state(), [false, []]);
});

test('the page treats omitted known zones as unchecked while reading returned zones', async t => {
  const id = place.id, other = 'morro-bay', start = NOW.getTime();
  const before = [shown.peek(), regionSignal.peek(), profileSignal.peek()];
  t.after(() => { [shown.value, regionSignal.value, profileSignal.value] = before; });
  shown.value = null; regionSignal.value = id; profileSignal.value = 'shore';
  const row = (zone, at, name) => ({zone, checked: at / 1000, events: name ? [{name, from: start / 1000 - 60, until: start / 1000 + 7200}] : []});
  const answer = (region_id, zones) => async () => Response.json({schema_version: 1, region_id, zones});
  const report = {...regionalReport(feed(id), forecast, place).report, alerts: []};
  const read = (region = id) => {
    const result = withLandAlerts(report, landReading(region), 'shore');
    return [result.sources.at(-1).outcome, result.alerts.map(a => a.event).sort()];
  };

  const full = [row('CAZ509', start), row('CAZ529', start, CFA), row('CAZ530', start)];
  await readLandIfDue(start, answer(id, full));
  assert.deepEqual(read(), ['ok', [CFA]]);
  const reorderedAt = start + LAND_READ_MS;
  await readLandIfDue(reorderedAt, answer(id, full.toReversed()));
  assert.deepEqual(read(), ['ok', [CFA]]);
  assert.equal(readLandIfDue(reorderedAt + LAND_RETRY_MS, answer(id, full)), null);

  const partialAt = reorderedAt + LAND_READ_MS;
  const west = row('CAZ509', partialAt, HSA), south = row('CAZ530', partialAt);
  await readLandIfDue(partialAt, answer(id, [south, west]));
  assert.deepEqual(read(), ['error', [CFA, HSA]]);
  assert.equal(landReading(id).zones.find(z => z.zone === 'CAZ529').checked, null);
  assert.equal(readLandIfDue(partialAt + LAND_RETRY_MS - 1, answer(id, full)), null);

  const retryAt = partialAt + LAND_RETRY_MS;
  const duplicate = readLandIfDue(retryAt, answer(id, [west, south, {...south}]));
  assert.ok(duplicate, 'an omitted zone is retried in one minute');
  await duplicate;
  assert.deepEqual(read(), ['error', [CFA, HSA]]);

  const explicitAt = retryAt + LAND_RETRY_MS;
  await readLandIfDue(explicitAt, answer(id, [west, {...row('CAZ529', explicitAt), checked: null}, south]));
  assert.deepEqual(read(), ['error', [CFA, HSA]]);
  const recoveredAt = explicitAt + LAND_RETRY_MS;
  await readLandIfDue(recoveredAt, answer(id, full.map(({zone}) => row(zone, recoveredAt))));
  assert.deepEqual(read(), ['ok', []]);

  await loadLandAlerts(id, answer(id, full), recoveredAt + LAND_READ_MS);
  regionSignal.value = other;
  await readLandIfDue(recoveredAt + LAND_READ_MS, answer(other, [row('CAZ340', recoveredAt + LAND_READ_MS)]));
  assert.deepEqual(read(other), ['ok', []]);
  assert.equal(landReading(id), null);
});

test('the zones are read again within 15 minutes, sooner after a failure, and never for Boat', async () => {
  shown.value = null;
  const asked = [], ok = async url => { asked.push(url); return Response.json({schema_version: 1, region_id: 'morro-bay', zones: clear.zones}); };
  const start = 1_800_000_000_000;
  regionSignal.value = 'morro-bay'; profileSignal.value = 'boat';
  assert.equal(readLandIfDue(start, ok), null);
  profileSignal.value = 'kayak';
  await readLandIfDue(start, ok);
  assert.equal(readLandIfDue(start + LAND_READ_MS - 1, ok), null);
  assert.ok(LAND_READ_MS + LAND_RETRY_MS <= 15 * 60_000);
  await readLandIfDue(start + LAND_READ_MS, async () => new Response('', {status: 503}));
  assert.equal(landReading('morro-bay').failed, true);
  await readLandIfDue(start + LAND_READ_MS + LAND_RETRY_MS, ok);
  assert.equal(landReading('morro-bay').failed, false);
  assert.deepEqual(asked, Array(2).fill('/api/land-alerts?region=morro-bay'));
});
