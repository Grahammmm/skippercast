// SC2007-05: a boating advisory overlapping the fishing window makes the advisor's comfort word
// 'rough' and names the advisory, as the brief does (web/brief/verdict.ts); numbers stay as measured.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'southern-california': read('../regions/southern-california/region.json'),
  'humboldt-bay-cape-mendocino': read('../regions/humboldt-bay-cape-mendocino/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
const conditions = await import('../server/advisor/answers/conditions.ts');
const {tripConditions} = await import('../server/advisor/answers/planning.ts');
const {dailyInputs} = await import('../server/advisor/answers/reports.ts');
const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');

const REGION = REGIONS['morro-bay'], ZONES = conditions.regionZones(REGION);
const DAILY = () => read('./fixtures/feeds/daily-latest.json');
const SCA = {event: 'Small Craft Advisory'};
const NOT_ROUGH = ['comfortable', 'bumpy'];

/** The intelligence fixture with calm numbers, its three hours repeated at each start (epoch s). */
function calmIntel(starts, run = null) {
  const intel = read('./fixtures/feeds/intelligence.json'), t0 = intel.forecast.models.gfs_global.data[0].hourly.time[0];
  const calm = {wind_speed_10m: 5, wind_gusts_10m: 7, wave_height: 1.5, wind_wave_height: 0.5, swell_wave_height: 1, secondary_swell_wave_height: 0.5};
  for (const model of Object.values(intel.forecast.models)) {
    if (run !== null && model?.meta) model.meta.last_run_initialisation_time = run;   // keeps the model run fresh for a later `now`
    for (const p of model.data ?? []) {
      if (!p?.hourly) continue;
      const h = p.hourly, base = h.time;
      for (const k of Object.keys(h)) if (k !== 'time') h[k] = starts.flatMap(() => h[k].map(v => v !== null && k in calm ? calm[k] : v));
      h.time = starts.flatMap(s => base.map(t => t - t0 + s));
    }
  }
  return intel;
}
const at = iso => Date.parse(iso) / 1000;
const SEP28 = () => calmIntel([at('2026-09-28T14:00:00Z')]);   // 07:00-09:00 PDT on 28 Sep
const alert = (event, onset, ends) => ({event, headline: `${event} synthetic`, onset, ends});
const dailyWith = (...alerts) => { const d = DAILY(); d.sources['alerts-PZZ645'].data.alerts = alerts; return d; };

test('an available day that reads comfortable or bumpy reads rough under a Small Craft Advisory; numbers unchanged', () => {
  const plain = conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-28');
  assert.equal(plain.available, true);
  assert.ok(NOT_ROUGH.includes(plain.comfort), `baseline reads ${plain.comfort}`);
  assert.equal('advisory' in plain, false);
  const day = conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-28', conditions.WINDOW, null, [SCA]);
  assert.equal(day.comfort, 'rough');
  assert.equal(day.advisory, 'Small Craft Advisory');
  for (const k of ['available', 'wind_kt', 'wind_from', 'gusts_kt', 'seas_ft', 'sea_period_s', 'swell_ft', 'swell_period_s', 'swell_from', 'models_agree', 'comfort_for', 'window', 'date']) {
    assert.ok(isDeepStrictEqual(day[k], plain[k]), `${k} as measured`);
  }
});

test('no advisories: output byte-identical to the call without advisories (no advisory key)', () => {
  const five = conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-28', conditions.WINDOW);
  const six = conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-28', conditions.WINDOW, null, []);
  assert.equal(JSON.stringify(six), JSON.stringify(five));
  assert.equal(JSON.stringify(conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-28')), JSON.stringify(five));
});

test('an unavailable day stays unknown with no advisory key, whatever the advisory', () => {
  for (const day of [conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-30', conditions.WINDOW, null, [SCA]),
    conditions.windowConditions({...SEP28(), region_id: 'elsewhere'}, REGION, 'central', '2026-09-28', conditions.WINDOW, null, [SCA]),
    conditions.windowConditions(SEP28(), REGION, 'nowhere', '2026-09-28', conditions.WINDOW, null, [SCA])]) {
    assert.deepEqual([day.available, day.comfort, 'advisory' in day], [false, 'unknown', false]);
  }
});

test('two advisories: the advisory named is the first in advisoriesFrom order (gale before small craft)', () => {
  const daily = dailyWith(alert('Small Craft Advisory', '2026-09-28T06:00:00-07:00', '2026-09-28T20:00:00-07:00'),
    alert('Gale Warning', '2026-09-28T08:00:00-07:00', '2026-09-28T20:00:00-07:00'));
  const [from, to] = conditions.windowEpochs('2026-09-28', REGION.timezone);
  const found = conditions.advisoriesFrom(daily, ZONES, from, to);
  assert.deepEqual(found.map(a => a.event), ['Gale Warning', 'Small Craft Advisory']);
  const day = conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-28', conditions.WINDOW, null, found);
  assert.deepEqual([day.comfort, day.advisory], ['rough', 'Gale Warning']);
});

test('a watch listed first never hides the warning a texted answer must name (AGE-5688)', () => {
  const hours = ['2026-09-28T06:00:00-07:00', '2026-09-28T20:00:00-07:00'], [from, to] = conditions.windowEpochs('2026-09-28', REGION.timezone);
  for (const [events, first] of [[['Gale Watch', 'Gale Warning'], 'Gale Warning'], [['Storm Watch', 'Hazardous Seas Warning'], 'Hazardous Seas Warning'], [['Gale Warning', 'Storm Warning'], 'Storm Warning']]) {
    const found = conditions.advisoriesFrom(dailyWith(...events.map(event => alert(event, ...hours))), ZONES, from, to);
    assert.equal(conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-28', conditions.WINDOW, null, found).advisory, first);
  }
});

test('an advisory outside the window is excluded by advisoriesFrom and leaves comfort unchanged', () => {
  const daily = dailyWith(alert('Small Craft Advisory', '2026-09-28T16:00:00-07:00', '2026-09-28T23:00:00-07:00'),
    alert('Gale Warning', '2026-09-27T12:00:00-07:00', '2026-09-28T05:00:00-07:00'));
  const [from, to] = conditions.windowEpochs('2026-09-28', REGION.timezone);
  const found = conditions.advisoriesFrom(daily, ZONES, from, to);
  assert.deepEqual(found, []);
  const day = conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-28', conditions.WINDOW, null, found);
  assert.ok(NOT_ROUGH.includes(day.comfort));
  assert.equal('advisory' in day, false);
});

test('get_conditions over a two-day ask: only the day the advisory overlaps reads rough', async () => {
  const intel = calmIntel([at('2026-10-03T14:00:00Z'), at('2026-10-04T14:00:00Z')], at('2026-10-03T12:00:00Z'));   // 07:00-09:00 PDT Sat and Sun
  const daily = dailyWith(alert('Small Craft Advisory', '2026-10-04T06:00:00-07:00', '2026-10-04T18:00:00-07:00'),
    alert('Gale Warning', '2026-10-03T16:00:00-07:00', '2026-10-03T22:00:00-07:00'));   // after Saturday's window
  const feeds = async url => /intelligence\.json$/.test(url) ? intel : /latest\.json$/.test(url) ? daily : Promise.reject(Error('no feed'));
  const out = await tripConditions({port: 'morro-bay', date: 'this weekend'},
    {now: Date.parse('2026-10-03T17:00:00Z'), language: 'en', contact: {home_port: 'morro-bay'}, settings: advisorSettings({}), deps: {feeds}});
  assert.deepEqual(out.dates, ['2026-10-03', '2026-10-04']);
  const [sat, sun] = out.days;
  assert.deepEqual([sat.available, sun.available], [true, true]);
  assert.ok(NOT_ROUGH.includes(sat.comfort), `Saturday reads ${sat.comfort}`);
  assert.equal('advisory' in sat, false);
  assert.deepEqual([sun.comfort, sun.advisory], ['rough', 'Small Craft Advisory']);
  assert.ok(isDeepStrictEqual([sun.wind_kt, sun.seas_ft], [sat.wind_kt, sat.seas_ft]), 'the same numbers both days');
});

test("get_conditions reads the alerts of the port's own waters, not of the whole region (AGE-5157)", async () => {
  const ask = async (port, region, alerts, unread = []) => {
    const checked_at = '2026-09-28T14:00:00Z', sources = Object.fromEntries(Object.values(REGIONS[region].marine_zones).filter(z => !unread.includes(z))
      .map(z => [`alerts-${z}`, {status: 'ok', checked_at, data: {alerts: alerts[z] ?? []}}]));
    const daily = {...DAILY(), region_id: region, sources};
    const feeds = async url => /latest\.json$/.test(url) ? daily : Promise.reject(Error('no feed'));
    const out = await tripConditions({port, date: 'today'}, {now: Date.parse('2026-09-28T15:00:00Z'), language: 'en', contact: null, settings: advisorSettings({}), deps: {feeds}});
    return [out.advisories.map(a => a.zone), out.advisories_checked];
  };
  const gale = [alert('Gale Warning', '2026-09-28T06:00:00-07:00', '2026-09-28T20:00:00-07:00')], socal = 'southern-california', humboldt = 'humboldt-bay-cape-mendocino';
  assert.deepEqual(await ask('san-diego', socal, {PZZ650: gale, PZZ673: gale}), [[], true], 'a gale off Santa Barbara is not San Diego weather');
  assert.deepEqual(await ask('santa-barbara', socal, {PZZ650: gale}), [['PZZ650'], true]);
  for (const zone of ['PZZ740', 'PZZ745']) assert.deepEqual(await ask('san-diego', socal, {[zone]: gale}), [[zone], true], 'coastal and offshore both count');
  assert.deepEqual(await ask('san-diego', socal, {}, ['PZZ650']), [[], true]);
  assert.deepEqual(await ask('san-diego', socal, {}, ['PZZ745']), [[], false], 'its own zone unread is still unchecked');
  for (const zone of ['PZZ410', 'PZZ415']) assert.deepEqual(await ask('humboldt-bay', humboldt, {[zone]: gale}), [[zone], true], 'the bar and the bay belong to no part of the region and stay');
  assert.deepEqual(conditions.pointZones(REGIONS[socal], 'nowhere'), conditions.regionZones(REGIONS[socal]), 'an unknown point keeps every zone');
});

test('daily report inputs: an advisory in the window makes conditions.day.comfort rough; without it, not', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  try {
    const NOW = Date.parse('2026-09-28T19:00:00Z');
    const run = daily => dailyInputs({DB: db}, 'morro-bay', '2026-09-28', {feeds: async url => /intelligence\.json$/.test(url) ? SEP28() : /latest\.json$/.test(url) ? daily : Promise.reject(Error('no feed'))}, NOW);
    const rough = (await run(DAILY())).conditions;   // the fixture's Small Craft Advisory, 12:00-23:00 on 28 Sep
    assert.deepEqual([rough.available, rough.advisories, rough.day.comfort], [true, ['Small Craft Advisory'], 'rough']);
    const quiet = (await run(dailyWith())).conditions;
    assert.deepEqual(quiet.advisories, []);
    assert.ok(NOT_ROUGH.includes(quiet.day.comfort), `reads ${quiet.day.comfort}`);
    assert.ok(isDeepStrictEqual([quiet.day.wind_kt, quiet.day.seas_ft], [rough.day.wind_kt, rough.day.seas_ft]));
    // AGE-5157: the port's own waters, not the whole region's; its own zone unread is still "not checked".
    const socal = 'southern-california', gale = alert('Gale Warning', '2026-09-28T06:00:00-07:00', '2026-09-28T20:00:00-07:00');
    const zones = async (port, windy, unread) => {
      const sources = Object.fromEntries(Object.values(REGIONS[socal].marine_zones).filter(z => z !== unread)
        .map(z => [`alerts-${z}`, {status: 'ok', checked_at: new Date(NOW).toISOString(), data: {alerts: z === windy ? [gale] : []}}]));
      const feeds = async url => /latest\.json$/.test(url) ? {...DAILY(), region_id: socal, sources} : Promise.reject(Error('no feed'));
      const {advisories, alerts_unchecked} = (await dailyInputs({DB: db}, port, '2026-09-28', {feeds}, NOW)).conditions;
      return [advisories, Boolean(alerts_unchecked)];
    };
    assert.deepEqual(await zones('san-diego', 'PZZ650'), [[], false], 'a gale off Santa Barbara is not San Diego weather');
    assert.deepEqual(await zones('santa-barbara', 'PZZ650'), [['Gale Warning'], false]);
    assert.deepEqual(await zones('san-diego', 'PZZ740'), [['Gale Warning'], false]);
    assert.deepEqual(await zones('san-diego', null, 'PZZ745'), [[], true]);
  } finally { sql.close(); }
});

test('an old (held) model run keeps the advisory rough word and its name; without an advisory a calm word is held at unknown', () => {
  const held = {state: 'held', ageHours: 20};
  const rough = conditions.withForecastClock(conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-28', conditions.WINDOW, null, [SCA]), held);
  assert.deepEqual([rough.comfort, rough.advisory, 'comfort_held' in rough], ['rough', 'Small Craft Advisory', false]);
  const calm = conditions.withForecastClock(conditions.windowConditions(SEP28(), REGION, 'central', '2026-09-28'), held);
  assert.deepEqual([calm.comfort, 'advisory' in calm], ['unknown', false]);
});

// AGE-6621: on December 30 the feed of 11:35 am had a Gale Warning that NWS replaced at 2:12 pm. Every text answer still
// read the feed, so it named the old warning, or none, and said that the alerts were checked.
test('a warning posted after the daily feed was made reaches every text answer; without NWS the answer says it was not checked', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase(), now = Date.parse('2026-09-28T15:00:00Z'), day = ['2026-09-28T06:00:00-07:00', '2026-09-28T20:00:00-07:00'];
  const gale = alert('Gale Warning', ...day), posted = alert('Small Craft Advisory', ...day);
  const list = (...properties) => ({type: 'FeatureCollection', features: properties.map(p => ({properties: p}))});
  let cancelled = [];
  /** What the answers say with `held` in the feed, checked `hours` ago, when NWS gives `answer` for the coastal zone and nothing for the other. */
  const say = async (held, hours, answer) => {
    const daily = dailyWith(...held), checked_at = new Date(now - hours * 3600000).toISOString();
    daily.sources['alerts-PZZ645'].checked_at = checked_at;
    daily.sources['alerts-PZZ670'] = {status: 'ok', checked_at, data: {alerts: []}};
    const deps = {feeds: async url => /intelligence\.json$/.test(url) ? calmIntel([at('2026-09-28T14:00:00Z')], at('2026-09-28T12:00:00Z')) : /latest\.json$/.test(url) ? daily
      : /message_type=cancel/.test(url) ? {...list(.../zone=PZZ645$/.test(url) ? cancelled : []), pagination: {next: 'https://api.weather.gov/alerts?cursor=x'}}
      : /zone=PZZ645$/.test(url) ? answer() : answer === down ? down() : list()};
    const trip = await tripConditions({port: 'morro-bay', date: 'today'}, {now, language: 'en', contact: null, settings: advisorSettings({}), deps});
    const {advisories, alerts_unchecked} = (await dailyInputs({DB: db}, 'morro-bay', '2026-09-28', deps, now)).conditions;
    const bets = (await TOOL_BY_NAME.get('get_best_bets').run({port: 'morro-bay', date: 'today'},
      {env: {}, contact: null, message: {id: 'in1'}, db: null, deps, language: 'en', settings: advisorSettings({ADVISOR_BEST_BETS: 'true'}), now})).result;
    const events = trip.advisories.map(a => a.event);
    assert.deepEqual(advisories, events, "what's biting names what get_conditions names");
    assert.equal(bets.advisories_checked, trip.advisories_checked);
    assert.equal(Boolean(alerts_unchecked), !trip.advisories_checked && !events.length);
    assert.equal(JSON.stringify(bets.go_no_go).includes(events[0] ?? 'no-go'), events.length > 0, 'the go or no-go gives the same alert');
    return [events, trip.advisories_checked, trip.advisory_line ?? null];
  };
  const down = async () => { throw Error('NWS did not answer'); };
  const SCA_LINE = 'SMALL CRAFT ADVISORY posted for today.', GALE_LINE = 'GALE WARNING posted for today.';
  try {
    assert.deepEqual(await say([], 3, () => list(posted)), [['Small Craft Advisory'], true, SCA_LINE], 'posted after the feed');
    assert.deepEqual(await say([gale], 3, () => list(posted)), [['Small Craft Advisory'], true, SCA_LINE], 'it replaced the one in the feed');
    assert.deepEqual(await say([gale], 3, () => list()), [[], true, null], 'cancelled since');
    const ranOut = {...gale, expires: '2026-09-28T07:00:00-07:00'}, late = {...posted, sent: '2026-09-28T07:30:00-07:00'};
    assert.deepEqual(await say([ranOut], 3, () => list()), [['Gale Warning'], true, GALE_LINE], 'its bulletin ran out and NWS is late with the next');
    // A cancellation expires after about 15 minutes, so only the list of the last week still tells it from a late bulletin.
    for (const [change, events] of [[{}, []], [{ends: '2026-09-28T23:00:00-07:00'}, ['Gale Warning']], [{sent: '2026-09-28T04:00:00-07:00'}, ['Gale Warning']], [{status: 'Test'}, ['Gale Warning']]]) {
      cancelled = [{...ranOut, sent: '2026-09-28T06:30:00-07:00', status: 'Actual', messageType: 'Cancel', ...change}];
      assert.deepEqual((await say([ranOut], 3, () => list()))[0], events, `cancelled before it ran out: ${JSON.stringify(change)}`);
    }
    cancelled = [];
    assert.deepEqual(await say([ranOut], 3, () => list(late)), [['Small Craft Advisory'], true, SCA_LINE], 'the next bulletin replaced it');
    assert.deepEqual((await say([ranOut], 3, () => list({...late, event: 'Special Marine Warning'})))[0].sort(), ['Gale Warning', 'Special Marine Warning'], 'a thunderstorm warning does not');
    assert.deepEqual(await say([ranOut], 3, () => list({...late, event: 'Dense Fog Advisory'})), [['Gale Warning'], true, GALE_LINE], 'nor does fog');
    assert.deepEqual(await say([], 3, () => list({...gale, status: 'Test'}, {...gale, messageType: 'Cancel'})), [[], true, null], 'a drill or a cancellation is no warning');
    assert.deepEqual(await say([], 3, down), [[], false, null], 'an old check is no check');
    assert.deepEqual(await say([gale], 3, down), [['Gale Warning'], false, GALE_LINE], 'a known warning stays');
    assert.deepEqual(await say([], 1, down), [[], true, null], 'the feed was made within the hour');
    assert.deepEqual(await say([], 3, () => list(posted, {event: null})), [['Small Craft Advisory'], false, SCA_LINE], 'a notice nobody can read');
    assert.deepEqual(await say([gale], 3, async () => { throw Object.assign(Error('more pages'), {partial: list(posted).features}); }),
      [['Gale Warning', 'Small Craft Advisory'], false, `${GALE_LINE} ${SCA_LINE}`], 'NWS says its list goes on');
    assert.deepEqual(await say([], 1, async () => { throw Object.assign(Error('more pages'), {partial: []}); }), [[], false, null], 'then no older check stands in for the rest');
    const began = Date.now();
    assert.deepEqual(await say([], 3, () => new Promise(() => {})), [[], false, null], 'NWS never answers');
    assert.ok(Date.now() - began < 15000, 'each answer waits 2.5 seconds at most');
  } finally { sql.close(); }
});
