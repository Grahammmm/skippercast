// FE-31: the daily brief adapter over packages/coast buildDaily (design § 10).
import test from 'node:test';
import assert from 'node:assert/strict';
import report from './fixtures/coast/skippercast-report.json' with {type: 'json'};
import montereyDaily from './fixtures/brief/monterey-daily.json' with {type: 'json'};
import montereyForecast from './fixtures/brief/monterey-forecast.json' with {type: 'json'};

const {buildDaily} = await import('../packages/coast/src/daily.ts');
const {slo} = await import('../packages/coast/src/counties.ts');
const {PROFILE_TABLE, PROFILES} = await import('../web/profile.ts');
const {briefFromDaily, buildBrief, buildCoastBrief, buildRegionalBrief, fleetLine, regionalReport, sourceGaps, TILE_LIMIT_MS, LOCAL_REPORT_LINE} = await import('../web/brief/model.ts');

// Same clock as tests/test_coast_data.mjs: the fixture report is fresh ten minutes after it was assembled.
const now = new Date(Date.parse(report.generatedAt) + 10 * 60_000);
const date = '2026-10-08';
const morroContext = {regionId: 'morro-bay', point: {latitude: 35.36, longitude: -120.94}, localAreas: [{id: 'estero-bay', bounds: [-121.05, 35.32, -120.78, 35.47]}], profile: 'boat', target: 'lingcod', at: now};
const montereyPlace = {id: 'monterey', name: 'Monterey', lat: 36.62, lon: -121.9, timezone: 'America/Los_Angeles', port: 'Monterey'};
const montereyContext = {regionId: 'monterey-point-sur', point: {latitude: 36.62, longitude: -121.9}, localAreas: [], profile: 'boat', target: 'lingcod', at: now};
const regional = {daily: montereyDaily, forecast: montereyForecast, place: montereyPlace};
// K-23: a full land-zone check a minute ago with nothing posted (tests/test_land_alerts.mjs covers the rest).
const LAND = at => ({failed: false, zones: [{zone: 'CAZ340', checked: Math.floor(at / 1000) - 60, events: []}]});
const tile = (brief, id) => brief.tiles.find(t => t.id === id);

test('acceptance 1: the Morro Bay brief carries buildDaily output unchanged for the same inputs', () => {
  for (const profile of PROFILES) {
    const area = slo.areas.find(a => a.id === 'central');
    const daily = buildDaily(report, slo, area, profile, date, now);
    for (const brief of [buildCoastBrief({report, county: slo, areaId: 'central', profile, date, now, land: LAND(now)}),
      buildBrief({context: {...morroContext, profile}, coast: {report, county: slo}, regional, profile, date, now, land: LAND(now)})]) {
      assert.equal(brief.basis, 'coast-report');
      assert.equal(brief.headline, daily.headline);
      assert.equal(brief.deck, daily.summary);
      assert.equal(brief.status, daily.status);
      assert.equal(brief.confidence, daily.confidence);
      assert.equal(brief.provisional, daily.provisional);
      assert.equal(brief.label, daily.label);
      assert.deepEqual(brief.windows, daily.windows);
      assert.deepEqual(brief.alerts, daily.alerts);
      assert.deepEqual(brief.missing, daily.missing);
      assert.deepEqual([brief.tides, brief.tideEvents, brief.sunrise, brief.sunset], [daily.tides, daily.tideEvents, daily.sunrise, daily.sunset]);
      assert.deepEqual(brief.localReport, {available: true, text: LOCAL_REPORT_LINE.available});
    }
  }
});

test('Morro Bay tiles read the report: forecast wind, buoy water, MLLW tide, all fresh', () => {
  const brief = buildCoastBrief({report, county: slo, areaId: 'central', profile: 'boat', date, now});
  assert.deepEqual(brief.tiles.map(t => t.id), ['wind', 'swell', 'water', 'tide']);
  const area = slo.areas.find(a => a.id === 'central');
  const first = buildDaily(report, slo, area, 'boat', date, now).hours[0];
  assert.equal(tile(brief, 'wind').value, Number(first.windKnots.toFixed(1)));
  assert.equal(tile(brief, 'swell').value, Number(first.waveFt.toFixed(1)));
  assert.match(tile(brief, 'swell').detail, /offshore forecast/);
  const daily = buildDaily(report, slo, area, 'boat', date, now);
  const gap = briefFromDaily({...daily, hours: daily.hours.map(h => ({...h, wavePeriodS: null, swellPeriodS: 19}))},
    'coast-report', {report, county: slo, area, profile: 'boat', now});
  assert.doesNotMatch(tile(gap, 'swell').detail, /19 s/);
  assert.equal(tile(brief, 'water').value, 57.6);
  assert.match(tile(brief, 'tide').detail, /MLLW/);
  for (const t of brief.tiles) assert.equal(t.state, 'fresh', t.id);
});

test('acceptance 2: a Monterey place yields the regional brief and the unavailable local-report line', () => {
  const brief = buildBrief({context: montereyContext, coast: {report, county: slo}, regional, profile: 'boat', date, now});
  assert.equal(brief.basis, 'regional');
  assert.deepEqual(brief.localReport, {available: false, text: LOCAL_REPORT_LINE.unavailable});
  // The regional brief is buildDaily over the converted feeds, not a second model.
  const {report: converted, county, area} = regionalReport(montereyDaily, montereyForecast, montereyPlace);
  const daily = buildDaily(converted, county, area, 'boat', date, now);
  assert.equal(brief.headline, daily.headline);
  assert.equal(brief.deck, daily.summary);
  assert.deepEqual(brief.missing, daily.missing);
  assert.match(brief.headline, /kt winds/);
  // The daily feed's advisory check is hours old, so buildDaily withholds windows.
  assert.ok(brief.missing.includes('Current marine alert check unavailable'));
  assert.deepEqual(brief.windows, []);
  assert.equal(tile(brief, 'wind').state, 'fresh');
  assert.equal(tile(brief, 'water').value, Number((14.5 * 9 / 5 + 32).toFixed(1)));
  assert.equal(tile(brief, 'water').state, 'fresh');
  assert.match(tile(brief, 'tide').detail, /^next (high|low) · NOAA Monterey reference tide predictions · MLLW$/);
  assert.deepEqual(brief.fleet, {count: 2, port: 'Monterey', text: '2 boats reported from Monterey in the last 7 days', href: '/report'});
});

test('no coast report loaded at a bound place falls back to the regional brief', () => {
  const brief = buildBrief({context: morroContext, coast: null, regional, profile: 'boat', date, now});
  assert.equal(brief.basis, 'regional');
  assert.equal(brief.localReport.available, false);
});

function dailyWithBuoy(row, units) {
  const sources = montereyDaily.sources;
  const buoy = sources['buoy-46042'];
  const data = {station: buoy.data.station, units, observations: [{time: new Date(now.getTime() - 600_000).toISOString(), ...row}]};
  return {...montereyDaily, sources: {...sources, 'buoy-46042': {...buoy, data}}};
}

test('regional water shows 15 degC as 59 °F, but does not turn a fresh 59 degF into a reading', () => {
  const water = (value, units) => tile(buildRegionalBrief({
    ...regional, daily: dailyWithBuoy({WTMP: value}, units), profile: 'boat', date, now,
  }), 'water');
  const valid = water(15, {WTMP: 'degC'});
  assert.deepEqual([valid.value, valid.unit, valid.state, valid.ageMs], [59, '°F', 'fresh', 600_000]);
  for (const units of [{WTMP: 'degF'}, {WTMP: 'kelvin'}, {WTMP: 1}, {}, undefined, null, 'degC']) {
    const invalid = water(59, units);
    assert.deepEqual([invalid.value, invalid.state, invalid.ageMs], [null, 'unavailable', null], JSON.stringify(units));
  }
});

test('regional buoy units are checked per field, preserving independent observations', () => {
  const row = {WVHT: 2, DPD: 11, WTMP: 15, WSPD: 4, GST: 6, MWD: 295};
  const units = {WVHT: 'm', DPD: 'sec', WTMP: 'degC', WSPD: 'm/s', GST: 'm/s', MWD: 'degT'};
  const read = labels => {
    const {report: converted} = regionalReport(dailyWithBuoy(row, labels), null, montereyPlace);
    const {waveFt, wavePeriodS, waterTempF, windKnots, gustKnots, directionDeg} = converted.observations[0];
    const round = value => value === null ? null : Number(value.toFixed(2));
    return {waveFt: round(waveFt), wavePeriodS, waterTempF, windKnots: round(windKnots), gustKnots: round(gustKnots), directionDeg};
  };
  const valid = {waveFt: 6.56, wavePeriodS: 11, waterTempF: 59, windKnots: 7.78, gustKnots: 11.66, directionDeg: 295};
  assert.deepEqual(read(units), valid);
  for (const [key, wrongUnit, field] of [
    ['WVHT', 'ft', 'waveFt'], ['DPD', 'min', 'wavePeriodS'], ['WTMP', 'degF', 'waterTempF'],
    ['WSPD', 'kt', 'windKnots'], ['GST', 'kt', 'gustKnots'], ['MWD', 'degM', 'directionDeg'],
  ]) {
    assert.deepEqual(read({...units, [key]: wrongUnit}), {...valid, [field]: null}, key);
  }
});

test('acceptance 3: a tile past its limit is stale and keeps its age', () => {
  const later = new Date(now.getTime() + TILE_LIMIT_MS.water + 60 * 60_000);
  const brief = buildRegionalBrief({...regional, profile: 'boat', date, now: later});
  const water = tile(brief, 'water');
  assert.equal(water.state, 'stale');
  assert.ok(water.ageMs > water.limitMs);
  assert.equal(water.value, Number((14.5 * 9 / 5 + 32).toFixed(1)));

  const oldForecast = {...montereyForecast, issuedAt: new Date(now.getTime() - TILE_LIMIT_MS.wind - 60_000).toISOString()};
  const stale = buildRegionalBrief({...regional, forecast: oldForecast, profile: 'boat', date, now});
  assert.equal(tile(stale, 'wind').state, 'stale');
  assert.notEqual(tile(stale, 'wind').value, null);
  assert.ok(stale.missing.includes('Fresh local forecast unavailable'));

  const empty = buildRegionalBrief({...regional, forecast: null, profile: 'boat', date, now});
  assert.equal(tile(empty, 'wind').state, 'unavailable');
});

test('a retained source reads as degraded: its tile is last good data, stale, with the age of that data', () => {
  const lastGood = new Date(now.getTime() - 5 * 3_600_000).toISOString();
  const retain = source => ({...source, status: 'retained', checked_at: now.toISOString(), data_retrieved_at: lastGood, last_success_at: lastGood});
  const s = montereyDaily.sources;
  const daily = {...montereyDaily, sources: {...s, tides: retain(s.tides), 'buoy-46042': retain(s['buoy-46042']), 'alerts-PZZ535': retain(s['alerts-PZZ535'])}};
  const {report: converted} = regionalReport(daily, montereyForecast, montereyPlace);
  for (const id of ['tides', 'buoy-46042', 'nws-alerts']) assert.equal(converted.sources.find(item => item.id === id).outcome, 'error', id);
  assert.equal(converted.sources.find(item => item.id === 'tides').fetchedAt, lastGood);
  const brief = buildRegionalBrief({daily, forecast: montereyForecast, place: montereyPlace, profile: 'boat', date, now});
  const tide = tile(brief, 'tide');
  assert.equal(tide.state, 'stale');
  assert.equal(tide.lastGood, true);
  assert.equal(tide.ageMs, 5 * 3_600_000);
  assert.notEqual(tide.value, null);
  assert.equal(tile(brief, 'water').lastGood, true);
  assert.equal(tile(brief, 'water').state, 'stale');
  assert.ok(brief.missing.includes('Current marine alert check unavailable'));
  // An ok source is not marked.
  assert.equal(tile(buildRegionalBrief({...regional, profile: 'boat', date, now}), 'tide').lastGood, undefined);
});

test('acceptance 4: each profile yields its § 8 caveat; shore and spear read the nearshore swell', () => {
  for (const profile of PROFILES) {
    for (const brief of [buildCoastBrief({report, county: slo, areaId: 'central', profile, date, now}), buildRegionalBrief({...regional, profile, date, now})]) {
      assert.equal(brief.caveat, PROFILE_TABLE[profile].caveat, profile);
      assert.equal(brief.profile, profile);
    }
  }
  assert.equal(tile(buildRegionalBrief({...regional, profile: 'shore', date, now}), 'swell').detail, 'No nearshore model site · moderate surf (offshore estimate)');
  assert.equal(tile(buildRegionalBrief({...regional, profile: 'spear', date, now}), 'swell').state, 'unavailable');
});

// A bound coast report supplies weather, but cannot override the regional publisher's outage.
test('the coast brief keeps the charter outage even with a trip inside the fleet window', () => {
  const trip = {date, boat: 'Fixture Tern', port: 'Morro Bay'};
  const daily = {...montereyDaily, landing_names: ['Morro Bay'], reports: [trip]};
  const input = {context: morroContext, coast: {report, county: slo}, regional: {...regional, daily}, profile: 'boat', date, now};
  assert.equal(buildBrief(input).fleet?.count, 1);
  const outage = {...daily, charter_reports: {status: 'not_available', last_source_day: '2026-10-07'}};
  const brief = buildBrief({...input, regional: {...regional, daily: outage}});
  assert.equal(brief.basis, 'coast-report');
  assert.deepEqual(brief.fleet, {notAvailable: true, lastSourceDay: '2026-10-07'});
});

test('fleet line: absent with no report in seven days or no port', () => {
  assert.equal(fleetLine([{date: '2026-09-20', boat: 'A', port: 'Monterey'}], 'Monterey', 'America/Los_Angeles', now), null);
  assert.equal(fleetLine(montereyDaily.reports, '', 'America/Los_Angeles', now), null);
  assert.equal(fleetLine([{date: '2026-10-08', boat: 'A', port: 'Monterey'}], 'Monterey', 'America/Los_Angeles', now).text, '1 boat reported from Monterey in the last 7 days');
});

// FE-60 live check (#473): the county feed writes an advisory line for open beaches too.
const beach = (status, advisory, fetchedAt = new Date(now.getTime() - 30 * 60_000).toISOString(), outcome = 'ok') => ({...report,
  waterQuality: [{id: 'morro-rock', name: 'Morro Rock Beach', lat: 35.37, lon: -120.87, status, advisory, url: 'https://example.test/beach', areaId: 'central', fetchedAt, sampledAt: null}],
  sources: [...report.sources, {id: 'slo-beach-water-quality', label: 'SLO County beach water quality', url: 'https://example.test/beach', kind: 'observation', outcome, fetchedAt}]});

test('beach notice: an open beach with its "no advisory notes" line is no notice; an advisory, closure or warning is', () => {
  const brief = r => buildCoastBrief({report: r, county: slo, areaId: 'central', profile: 'boat', date, now});
  assert.equal(brief(beach('Beach Open', 'Beach Open · There are no advisory notes at this time.')).notice, null);
  for (const status of ['Advisory', 'Beach Closed', 'Warning']) {
    assert.deepEqual(brief(beach(status, `${status} · bacteria above state standards`)).notice,
      {name: 'Morro Rock Beach', advisory: `${status} · bacteria above state standards`, url: 'https://example.test/beach'}, status);
  }
  // As v1: only while the county source fetched cleanly within 3 h.
  assert.equal(brief(beach('Advisory', 'Advisory', new Date(now.getTime() - 4 * 3_600_000).toISOString())).notice, null);
  assert.equal(brief(beach('Advisory', 'Advisory', undefined, 'error')).notice, null);
});

test('fleet line: the daily feed\'s landing names pick the region\'s own trips, short names matching the publisher\'s ports', () => {
  const reports = [{date: '2026-10-07', boat: 'Fixture One', port: 'Morro Bay'}, {date: '2026-10-06', boat: 'Fixture Two', port: 'Avila Beach'},
    {date: '2026-10-07', boat: 'Elsewhere', port: 'Santa Cruz'}, {date: '2026-10-07', boat: 'Not Avila', port: 'Avilaville'}];
  assert.deepEqual(fleetLine(reports, ['Morro Bay', 'Avila'], 'America/Los_Angeles', now),
    {count: 2, port: 'Morro Bay & Avila Beach', text: '2 boats reported from Morro Bay & Avila Beach in the last 7 days', href: '/report'});
  assert.equal(fleetLine(reports, ['Monterey', 'Carmel'], 'America/Los_Angeles', now), null, 'another region\'s landings take none of these trips');
  const daily = {...montereyDaily, landing_names: ['Morro Bay', 'Avila'], reports};
  const morro = {...montereyPlace, name: 'Morro Bay & Avila', port: undefined};
  assert.equal(buildRegionalBrief({daily, forecast: montereyForecast, place: morro, profile: 'boat', date, now}).fleet?.count, 2);
  assert.equal(buildBrief({context: morroContext, coast: {report, county: slo}, regional: {daily, forecast: montereyForecast, place: morro}, profile: 'boat', date, now}).fleet?.count, 2);
});

test('P5 gaps: each brief source that is not ok is named with its own status and the data\'s own clock, never merged or filled', () => {
  const s = montereyDaily.sources;
  const hoursAgo = h => new Date(now.getTime() - h * 3_600_000).toISOString();
  const daily = {...montereyDaily, sources: {...s,
    'buoy-46042': {...s['buoy-46042'], status: 'stale', data_retrieved_at: hoursAgo(0.1), data: {...s['buoy-46042'].data, observations: [{time: hoursAgo(4), WTMP: 14}]}},
    tides: {...s.tides, status: 'retained', data_retrieved_at: hoursAgo(30)},
    'alerts-PZZ535': {...s['alerts-PZZ535'], status: 'failed', data: null},
    // Map grids and other places' buoys report their own gaps; the brief does not list them.
    sst: {id: 'sst', name: 'SST grid', kind: 'grid', url: '', checked_at: now.toISOString(), status: 'failed'},
    'buoy-46011': {id: 'buoy-46011', name: 'NOAA NDBC 46011 observations', kind: 'observation', url: 'https://www.ndbc.noaa.gov/data/realtime2/46011.txt', checked_at: now.toISOString(), status: 'failed'},
  }};
  const gaps = sourceGaps(daily, now);
  assert.deepEqual(gaps.map(g => [g.id, g.status]), [['buoy-46042', 'stale'], ['tides', 'retained'], ['alerts-PZZ535', 'failed']]);
  assert.equal(gaps[0].text, 'NOAA NDBC 46042 observations: stale, newest reading 4 h old.', 'the observation\'s age, not the retrieval\'s');
  assert.equal(gaps[1].text, 'NOAA Monterey reference tide predictions: latest check failed; showing the last good data, retrieved 30 h ago.');
  assert.equal(gaps[2].text, 'NWS PZZ535 advisories: latest check failed; nothing earlier on hand.');
  const brief = buildRegionalBrief({daily, forecast: montereyForecast, place: montereyPlace, profile: 'boat', date, now});
  assert.deepEqual(brief.gaps, gaps);
  assert.ok(brief.missing.includes('Current marine alert check unavailable'), 'the model\'s own list still says what it could not check');
  assert.deepEqual(buildRegionalBrief({...regional, profile: 'boat', date, now}).gaps, [], 'all ok: no gaps');
});

test('P5 gaps: a stale prediction and a stale alert check read their own clocks, never the fetch that just happened', () => {
  const s = montereyDaily.sources;
  const at = h => new Date(now.getTime() + h * 3_600_000).toISOString();
  const daily = {...montereyDaily, sources: {...s,
    tides: {...s.tides, status: 'stale', data_retrieved_at: at(-0.1), data: {...s.tides.data, coverage_end: at(-3)}},
    'alerts-PZZ535': {...s['alerts-PZZ535'], status: 'stale', data_retrieved_at: at(-0.1), data: {...s['alerts-PZZ535'].data, issued_at: at(-7)}},
  }};
  assert.deepEqual(sourceGaps(daily, now).map(g => g.text), [
    'NOAA Monterey reference tide predictions: stale, coverage ended 3 h ago.',
    'NWS PZZ535 advisories: stale, issued 7 h ago.',
  ]);
});

test('P5 gaps: one line per station across aliases, spectra and the daily copy; any ok copy clears it', () => {
  const s = montereyDaily.sources, buoy = s['buoy-46042'];
  const stale = {...buoy, status: 'stale'};
  const aliases = {diablo: {...stale, id: 'diablo', name: 'Monterey Bay'}, 'diablo-spectrum': {...stale, id: 'diablo-spectrum', url: buoy.url.replace('.txt', '.spec'), data: {station: '46042'}}};
  const merged = {...montereyDaily, sources: {...aliases, ...s, 'buoy-46042': stale}};
  const gaps = sourceGaps(merged, now);
  assert.equal(gaps.length, 1);
  assert.match(gaps[0].text, /^Monterey Bay: stale/, 'the first copy, the live feed\'s, speaks for the station');
  assert.deepEqual(sourceGaps({...merged, sources: {...merged.sources, diablo: {...buoy, id: 'diablo', status: 'ok'}}}, now), [], 'the live copy behind the tile is ok');
});

test('P5 gaps: a backup is named by its own station; a backup serving ok is no gap', () => {
  const s = montereyDaily.sources;
  const backup = {...s['buoy-46042'], station: '46011', fallback_for: '46042', data: {...s['buoy-46042'].data, station: '46011'}};
  assert.deepEqual(sourceGaps({...montereyDaily, sources: {...s, 'buoy-46042': backup}}, now), []);
  const [gap] = sourceGaps({...montereyDaily, sources: {...s, 'buoy-46042': {...backup, status: 'stale'}}}, now);
  assert.match(gap.text, /^NDBC 46011 \(backup for 46042\): stale,/);
});

test('P5 gaps: the coast brief lists only the failed checks behind this area\'s tiles, not other areas\' or the regional feed\'s', () => {
  const fail = ids => ({...report, sources: report.sources.map(item => ids.includes(item.id) ? {...item, outcome: 'error'} : item)});
  const coast = r => buildCoastBrief({report: r, county: slo, areaId: 'central', profile: 'boat', date, now, daily: {...montereyDaily, sources: {...montereyDaily.sources, tides: {...montereyDaily.sources.tides, status: 'failed'}}}});
  assert.deepEqual(coast(fail(['nws-north', 'nws-south', 'ndbc-46028', 'noaa-blended-sst', 'cdfw-protected-areas', 'landing-reports'])).gaps, [], 'other areas and other layers are not this brief\'s gaps');
  assert.deepEqual(coast(fail(['coops-tide-events'])).gaps, [], 'the tide curve still answers');
  const brief = coast(fail(['nws-central', 'ndbc-46215', 'coops-tides', 'coops-tide-events', 'nws-alerts']));
  assert.deepEqual(brief.gaps.map(g => g.id), ['nws-central', 'ndbc-46215', 'nws-alerts', 'coops-tides']);
  assert.match(brief.gaps[0].text, /^NWS · Morro Bay & Point Estero: latest check failed; last fetched \d+ (min|h|d) ago\.$/);
});


test('provisional uses the local calendar across UTC midnight and the local day boundary', () => {
  const area = slo.areas.find(a => a.id === 'central');
  for (const [clock, dates] of [
    ['2026-10-09T00:30:00Z', ['2026-10-08', '2026-10-09', '2026-10-10']],
    ['2026-10-09T06:59:59Z', ['2026-10-08', '2026-10-09', '2026-10-10']],
    ['2026-10-09T07:00:00Z', ['2026-10-09', '2026-10-10', '2026-10-11']],
  ]) {
    for (const [index, day] of dates.entries()) {
      const daily = buildDaily(report, slo, area, 'boat', day, new Date(clock));
      assert.equal(daily.provisional, index === 2, `${clock}: ${day}`);
      assert.equal(daily.label, index === 0 ? 'Today' : index === 1 ? 'Tomorrow' : daily.label);
    }
  }
});

test('briefFromDaily follows the explicit provisional flag despite contradictory confidence copy', () => {
  const area = slo.areas.find(a => a.id === 'central');
  for (const [day, expected, confidence] of [
    ['2026-10-08', false, 'Low · provisional'],
    ['2026-10-10', true, 'Low · local checks required'],
  ]) {
    const daily = buildDaily(report, slo, area, 'boat', day, new Date('2026-10-08T19:00:00Z'));
    assert.equal(daily.provisional, expected);
    const brief = briefFromDaily({...daily, confidence}, 'coast-report', {report, county: slo, area, profile: 'boat', now});
    assert.equal(brief.provisional, expected);
    assert.equal(brief.confidence, confidence);
  }
});

test('coast and regional adapters preserve provisional and model parity for every profile and outlook day', () => {
  const clock = new Date('2026-10-08T19:00:00Z');
  const coastArea = slo.areas.find(a => a.id === 'central');
  const converted = regionalReport(montereyDaily, montereyForecast, montereyPlace);
  for (const profile of PROFILES) {
    for (const [day, expected] of [['2026-10-08', false], ['2026-10-09', false], ['2026-10-10', true]]) {
      for (const [daily, briefs] of [
        [buildDaily(report, slo, coastArea, profile, day, clock), [
          buildCoastBrief({report, county: slo, areaId: 'central', profile, date: day, now: clock, land: LAND(clock)}),
          buildBrief({context: {...morroContext, profile}, coast: {report, county: slo}, regional, profile, date: day, now: clock, land: LAND(clock)}),
        ]],
        [buildDaily(converted.report, converted.county, converted.area, profile, day, clock), [
          buildRegionalBrief({...regional, profile, date: day, now: clock, land: LAND(clock)}),
          buildBrief({context: {...montereyContext, profile}, coast: {report, county: slo}, regional, profile, date: day, now: clock, land: LAND(clock)}),
        ]],
      ]) {
        assert.equal(daily.provisional, expected);
        for (const brief of briefs) {
          assert.equal(brief.provisional, daily.provisional);
          assert.equal(brief.headline, daily.headline);
          assert.equal(brief.deck, daily.summary);
          for (const key of ['label', 'status', 'confidence', 'windows', 'alerts', 'missing', 'tides', 'tideEvents', 'sunrise', 'sunset']) {
            assert.deepEqual(brief[key], daily[key], `${profile}: ${day}: ${brief.basis}: ${key}`);
          }
        }
      }
    }
  }
});


test('Water follows the daily temperature selection, including its source and retained state', () => {
  const area = slo.areas.find(a => a.id === 'central');
  const base = report.observations.find(o => o.stationId === slo.temperatureStationId);
  const selected = {...base, waterTempF: 53.25, observedAt: new Date(now.getTime() - 30 * 60_000).toISOString(), url: 'https://example.test/selected-buoy'};
  const future = {...base, waterTempF: 68, observedAt: new Date(now.getTime() + 2 * 3_600_000).toISOString(), url: 'https://example.test/future-buoy'};
  const stale = {...base, waterTempF: 49, observedAt: new Date(now.getTime() - 4 * 3_600_000).toISOString()};
  for (const retained of [false, true]) {
    const input = {...report, observations: [stale, future, selected, {...selected, stationId: 'other', waterTempF: 70}],
      sources: [...report.sources, {id: 'selected-buoy', kind: 'observation', label: 'Selected buoy', url: selected.url, outcome: retained ? 'error' : 'ok', fetchedAt: selected.observedAt}]};
    for (const profile of PROFILES) {
      const daily = buildDaily(input, slo, area, profile, date, now);
      assert.equal(daily.tempObservation, selected);
      const brief = buildCoastBrief({report: input, county: slo, areaId: area.id, profile, date, now});
      const water = tile(brief, 'water');
      assert.equal(water.value, Number(daily.tempObservation.waterTempF.toFixed(1)));
      assert.equal(water.at, selected.observedAt);
      assert.equal(water.sourceUrl, selected.url);
      assert.match(water.source, /NDBC/);
      assert.equal(water.state, retained ? 'stale' : 'fresh');
      assert.equal(water.lastGood, retained ? true : undefined);
      assert.equal(brief.profile, profile);
      assert.equal(brief.basis, 'coast-report');
    }
  }
});

test('Water keeps the latest finite station reading when daily has no selected observation', () => {
  const area = slo.areas.find(a => a.id === 'central');
  const base = report.observations.find(o => o.stationId === slo.temperatureStationId);
  const stale = {...base, waterTempF: 51, observedAt: new Date(now.getTime() - 4 * 3_600_000).toISOString()};
  for (const observations of [[stale], []]) {
    const input = {...report, observations};
    assert.equal(buildDaily(input, slo, area, 'boat', date, now).tempObservation, null);
    const water = tile(buildCoastBrief({report: input, county: slo, areaId: area.id, profile: 'boat', date, now}), 'water');
    assert.equal(water.value, observations.length ? 51 : null);
    assert.equal(water.at, observations.length ? stale.observedAt : null);
    assert.equal(water.state, observations.length ? 'stale' : 'unavailable');
  }
  const tomorrow = '2026-10-09';
  assert.equal(buildDaily(report, slo, area, 'boat', tomorrow, now).tempObservation, null);
  const water = tile(buildCoastBrief({report, county: slo, areaId: area.id, profile: 'boat', date: tomorrow, now}), 'water');
  assert.equal(water.value, 57.6);
});

// RF1020-3: the seven-day fleet window is today plus the six previous LOCAL calendar dates in the region's zone,
// whatever the UTC offset does in between. Synthetic date-only reports, fixed instants, no network.
const LA = 'America/Los_Angeles';
const offline = async fn => {
  const saved = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('fleet window tests are offline'); };
  try { return await fn(); } finally { globalThis.fetch = saved; }
};
const trip = (date, boat = `Boat ${date}`, port = 'Morro Bay') => ({date, boat, port});
// 1 when a lone report on `date` counts at `at`, else 0.
const counts = (at, date, zone = LA) => fleetLine([trip(date)], 'Morro Bay', zone, new Date(at))?.count ?? 0;
const window = (at, dates, zone = LA) => dates.filter(date => counts(at, date, zone));

test('fleet_window_spring_forward_has_seven_local_dates', () => offline(() => {
  // Monday 9 March 2026 00:30 PDT, the first local day after the clocks went forward on the 8th.
  const at = '2026-03-09T07:30:00.000Z';
  const dates = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10'];
  assert.deepEqual(window(at, dates), dates.slice(1, 8), 'March 3 to March 9 count; March 2 and March 10 do not');
  const line = fleetLine(dates.map(date => trip(date)), 'Morro Bay', LA, new Date(at));
  assert.deepEqual(line, {count: 7, port: 'Morro Bay', text: '7 boats reported from Morro Bay in the last 7 days', href: '/report'});
}));

test('fleet_window_fall_back_keeps_oldest_date', () => offline(() => {
  // Sunday 1 November 2026 23:30 PST, the last local day of the 25-hour fall-back day's week.
  const dates = ['2026-10-25', '2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02'];
  assert.deepEqual(window('2026-11-02T07:30:00.000Z', dates), dates.slice(1, 8), 'October 26 to November 1 count; October 25 and November 2 do not');
  const line = fleetLine(dates.map(date => trip(date)), 'Morro Bay', LA, new Date('2026-11-02T07:30:00.000Z'));
  assert.equal(line.count, 7);
  // The repeated 01:30 (PDT, then PST) is the same local day and gives the same window.
  for (const at of ['2026-11-01T08:30:00.000Z', '2026-11-01T09:30:00.000Z']) {
    assert.deepEqual(window(at, dates), dates.slice(1, 8), at);
    assert.equal(fleetLine(dates.map(date => trip(date)), 'Morro Bay', LA, new Date(at)).count, 7, at);
  }
}));

test('fleet_window_is_stable_within_local_day', () => offline(() => {
  const range = (from, days) => Array.from({length: days}, (_, i) => new Date(Date.parse(`${from}T12:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));
  // [first local instant, last local instant, oldest eligible date] for the transition days and the days after them.
  const days = [
    ['2026-03-08T08:00:00.000Z', '2026-03-09T06:59:59.999Z', '2026-03-02'], // 8 March, 23 h long
    ['2026-03-09T07:00:00.000Z', '2026-03-10T06:59:59.999Z', '2026-03-03'],
    ['2026-11-01T07:00:00.000Z', '2026-11-02T07:59:59.999Z', '2026-10-26'], // 1 November, 25 h long
    ['2026-11-02T08:00:00.000Z', '2026-11-03T07:59:59.999Z', '2026-10-27'],
  ];
  for (const [start, end, first] of days) {
    const before = new Date(Date.parse(`${first}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const eligible = range(first, 7), candidates = [before, ...eligible, ...range(first, 8).slice(7)];
    for (const at of [start, end]) assert.deepEqual(window(at, candidates), eligible, `${first}: ${at}`);
  }
}));

test('fleet_window_calendar_rollover_and_host_zone', {concurrency: false}, () => offline(() => {
  const saved = process.env.TZ;
  try {
    for (const host of ['UTC', 'Asia/Tokyo']) {
      process.env.TZ = host;
      const first = (at, zone, dates) => dates.filter(date => counts(at, date, zone));
      // Month: 3 March 2026 in UTC reaches back to 25 February.
      assert.deepEqual(first('2026-03-03T12:00:00.000Z', 'UTC', ['2026-02-24', '2026-02-25', '2026-03-03', '2026-03-04']), ['2026-02-25', '2026-03-03'], host);
      // Leap day: 3 March 2028 reaches back to 26 February over the 29th.
      assert.deepEqual(first('2028-03-03T12:00:00.000Z', 'UTC', ['2028-02-25', '2028-02-26', '2028-02-29', '2028-03-03']), ['2028-02-26', '2028-02-29', '2028-03-03'], host);
      // Year: 3 January 2027 reaches back to 28 December.
      assert.deepEqual(first('2027-01-03T12:00:00.000Z', 'UTC', ['2026-12-27', '2026-12-28', '2027-01-03']), ['2026-12-28', '2027-01-03'], host);
      // The region's zone, not the host's or UTC's, sets today: 1 January 03:00Z is still 31 December in Los Angeles.
      const at = '2027-01-01T03:00:00.000Z';
      assert.deepEqual(first(at, LA, ['2026-12-24', '2026-12-25', '2026-12-31', '2027-01-01']), ['2026-12-25', '2026-12-31'], host);
      assert.deepEqual(first(at, 'UTC', ['2026-12-25', '2026-12-26', '2026-12-31', '2027-01-01']), ['2026-12-26', '2026-12-31', '2027-01-01'], host);
      // A zone ahead of both: 31 December 20:00Z is 1 January 05:00 in Tokyo and 31 December noon in Los Angeles.
      const late = '2026-12-31T20:00:00.000Z';
      assert.deepEqual(first(late, 'Asia/Tokyo', ['2026-12-25', '2026-12-26', '2027-01-01', '2027-01-02']), ['2026-12-26', '2027-01-01'], host);
      assert.deepEqual(first(late, LA, ['2026-12-24', '2026-12-25', '2026-12-31', '2027-01-01']), ['2026-12-25', '2026-12-31'], host);
    }
  } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  }
}));

test('fleet_window_preserves_ports_and_deduplication', () => offline(() => {
  const at = new Date('2026-03-09T07:30:00.000Z');
  const reports = [trip('2026-03-03', 'Fixture One'), trip('2026-03-09', 'Fixture One'), trip('2026-03-05', 'Fixture One'), // one boat, three eligible dates
    trip('2026-03-04', 'Fixture Two', 'Avila Beach'), trip('2026-03-04', 'Elsewhere', 'Santa Cruz'), trip('2026-03-04', 'Not Avila', 'Avilaville'),
    trip('2026-03-02', 'Too Old'), trip('2026-03-10', 'Tomorrow'), {date: '2026-03-04', boat: '', port: 'Morro Bay'}];
  assert.deepEqual(fleetLine(reports, ['Morro Bay', 'Avila'], LA, at),
    {count: 2, port: 'Morro Bay & Avila Beach', text: '2 boats reported from Morro Bay & Avila Beach in the last 7 days', href: '/report'});
  assert.deepEqual(fleetLine(reports, ['Avila', 'Morro Bay'], LA, at)?.port, 'Avila Beach & Morro Bay');
  assert.equal(fleetLine(reports, 'Morro Bay', LA, at).text, '1 boat reported from Morro Bay in the last 7 days');
  assert.equal(fleetLine(reports, ['Monterey'], LA, at), null, 'another port takes none of these trips');
  assert.equal(fleetLine(reports, [], LA, at), null, 'no ports, no line');
  assert.equal(fleetLine(reports, '', LA, at), null);
  assert.equal(fleetLine([trip('2026-03-02', 'Too Old'), trip('2026-03-10', 'Tomorrow')], 'Morro Bay', LA, at), null, 'nothing eligible, no line');
  assert.equal(fleetLine([], 'Morro Bay', LA, at), null);
}));

test('brief_adapters_share_dst_fleet_bounds', () => offline(() => {
  const cases = [
    ['2026-03-09T07:30:00.000Z', '2026-03-09', ['2026-03-02', '2026-03-03', '2026-03-09', '2026-03-10']],
    ['2026-11-02T07:30:00.000Z', '2026-11-01', ['2026-10-25', '2026-10-26', '2026-11-01', '2026-11-02']],
  ];
  for (const [instant, local, dates] of cases) {
    const at = new Date(instant);
    const reports = dates.map(day => trip(day, `Boat ${day}`));
    const expected = {count: 2, port: 'Morro Bay', text: '2 boats reported from Morro Bay in the last 7 days', href: '/report'};
    assert.deepEqual(fleetLine(reports, ['Morro Bay'], LA, at), expected, instant);
    const coastBrief = buildCoastBrief({report, county: slo, areaId: 'central', profile: 'boat', date: local, now: at, reports, port: ['Morro Bay']});
    assert.deepEqual(coastBrief.fleet, expected, `coast ${instant}`);
    const daily = {...montereyDaily, landing_names: ['Morro Bay'], reports};
    const morro = {...montereyPlace, name: 'Morro Bay', port: undefined};
    assert.deepEqual(buildRegionalBrief({daily, forecast: montereyForecast, place: morro, profile: 'boat', date: local, now: at}).fleet, expected, `regional ${instant}`);
    assert.deepEqual(buildBrief({context: morroContext, coast: {report, county: slo}, regional: {daily, forecast: montereyForecast, place: morro}, profile: 'boat', date: local, now: at}).fleet, expected, `buildBrief ${instant}`);
  }
}));

// SCB2222-02: a day is judged against the alert's hazard (onset ?? effective .. ends ?? expires), not the message's issue and expiry.
// Contract: relevantAlerts lists a day the hazard still covers after the message expired, and not a day wholly before its onset.
// Bug caught: reading only effective/expires drops a Nov 26 advisory from the Nov 23 to 26 briefs and lists a watch days early.
test('SCB2222-02: a day between the message expiry and the hazard end lists the alert; a day before its onset does not', () => {
  const area = slo.areas.find(a => a.id === 'central');
  const surf = {id: 'surf', event: 'High Surf Advisory', headline: 'High Surf Advisory', description: '', url: 'https://api.weather.gov/alerts/surf', areaIds: ['central'],
    effective: '2026-10-08T21:00:00.000Z', onset: '2026-10-10T15:00:00.000Z', expires: '2026-10-09T10:00:00.000Z', ends: '2026-10-11T22:00:00.000Z'};
  const listed = (alert, day) => buildDaily({...report, alerts: [alert]}, slo, area, 'boat', day, now).alerts.map(a => a.id);
  assert.deepEqual(listed(surf, '2026-10-08'), [], 'the issue time has passed but the hazard has not started');
  assert.deepEqual(listed(surf, '2026-10-09'), [], 'a day wholly before the onset');
  assert.deepEqual(listed(surf, '2026-10-10'), ['surf'], 'after the message expiry, inside the hazard');
  assert.deepEqual(listed({...surf, ends: '2026-10-10T08:00:00.000Z'}, '2026-10-10'), ['surf'], 'the hazard end falls inside the day');
  assert.deepEqual(listed({...surf, ends: '2026-10-10T06:00:00.000Z'}, '2026-10-10'), [], 'the hazard ended before the day began');
  // Without onset and ends the message times decide, as before.
  const plain = {...surf, onset: null, ends: null};
  assert.deepEqual([listed(plain, '2026-10-08'), listed(plain, '2026-10-10')], [['surf'], []]);
  // An unreadable hazard bound is unknown, never the message time: the alert still applies.
  assert.deepEqual(listed({...surf, onset: null, unreadableHazardTime: ['onset']}, '2026-10-09'), ['surf']);
  assert.deepEqual(listed({...surf, ends: null, unreadableHazardTime: ['ends']}, '2026-10-09'), [], 'an unknown end does not hide a day before the valid onset');
  assert.deepEqual(listed({...surf, onset: 'soon'}, '2026-10-09'), ['surf'], 'an unparseable onset applies');
  assert.deepEqual(listed({...surf, ends: 'never'}, '2026-10-10'), ['surf'], 'an unparseable end applies');
  assert.deepEqual(listed({...surf, ends: null, unreadableHazardTime: ['ends']}, '2026-10-10'), ['surf'], 'a marked end applies');
});

// SCB2222-02: the regional adapter carries the advisory row's hazard onset (and marks a present-but-unreadable one), so a regional brief
// judges a day by the hazard, not the message time. Contract: regionalReport maps onset; buildDaily over it hides a day before the onset.
// Bug caught: an adapter that supplies only effective lists a watch whose hazard begins days later, and drops the unreadable marker.
test('SCB2222-02: the regional feed carries hazard onset; a future onset hides earlier days and an unreadable onset still applies', () => {
  const s = montereyDaily.sources;
  const row = {id: 'urn:watch', event: 'Coastal Flood Watch', headline: 'Coastal Flood Watch', effective: '2026-10-08T11:00:00Z', expires: '2026-10-09T10:00:00Z', ends: '2026-10-13T22:00:00Z'};
  const feed = alert => ({...montereyDaily, sources: {...s, 'alerts-PZZ535': {...s['alerts-PZZ535'], data: {alerts: [alert]}}}});
  const listed = (alert, day) => {
    const {report: converted, county, area} = regionalReport(feed(alert), montereyForecast, montereyPlace);
    return buildDaily(converted, county, area, 'boat', day, now).alerts.map(a => a.id);
  };
  const future = {...row, onset: '2026-10-12T15:00:00Z'};
  const mapped = regionalReport(feed(future), montereyForecast, montereyPlace).report.alerts[0];
  assert.deepEqual([mapped.effective, mapped.onset, mapped.expires], [row.effective, future.onset, row.ends]);
  assert.deepEqual([listed(future, '2026-10-08'), listed(future, '2026-10-10'), listed(future, '2026-10-12')], [[], [], ['urn:watch']], 'listed only once the hazard has begun');
  // No onset in the row: the message time still decides, as before.
  const plain = regionalReport(feed(row), montereyForecast, montereyPlace).report.alerts[0];
  assert.equal(plain.onset, undefined);
  assert.equal(plain.unreadableHazardTime, undefined);
  assert.deepEqual(listed(row, '2026-10-08'), ['urn:watch']);
  // A present but non-text onset is unknown, never the message time: it is marked unreadable and the alert applies.
  const garbled = {...row, onset: 12345};
  const marked = regionalReport(feed(garbled), montereyForecast, montereyPlace).report.alerts[0];
  assert.equal(marked.onset, undefined);
  assert.deepEqual(marked.unreadableHazardTime, ['onset']);
  assert.deepEqual(listed(garbled, '2026-10-08'), ['urn:watch']);
});
