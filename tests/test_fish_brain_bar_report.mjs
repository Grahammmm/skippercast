// Fish Brain wave 2 slice e4 (AGE-2378): the Coast Guard's last bar report for a launch that crosses a regulated bar
// (scripts/advisor/freeze-fish-brain-bar-report.mjs -> catalog/advisor/fish-brain-bar-report.json;
// server/advisor/fish-brain-bar-report.ts; the boat and kayak search in server/advisor/fish-brain-spot.ts). Contracts:
// (1) the committed file is the NWS Local Bar Observations report for Morro Bay, its Pacific time read as UTC correctly and
// not after the fetch; (2) the freeze reads only that feed's shape, in PST and PDT, and refuses a missing or doubled bar;
// (3) a report observed by the replay time on the trip date stops crossings at or after it: closed is a skip; restricted
// is a skip for a kayak or when no length is named, and cannot-recommend for a boat (its length is not asked); (4) it never
// clears the bar: no restrictions, another day's report, a report after the trip and a report after the replay time
// change no decision; (5) every Morro Bay answer says what the report on file read and when; Port San Luis does not
// change; (6) the served card and week card pass it; the pinned 12-10 replay has none. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const FILE = read('../catalog/advisor/fish-brain-bar-report.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const TIDES = read('./fixtures/fish-brain-replay-1210/fish-brain-tides.json');
const {freezeBarReport, reportsOf, pacificToUtc, BARS, VERSION, URL_XML} = await import('../scripts/advisor/freeze-fish-brain-bar-report.mjs');
const {barReportInputs, kindOf, recreationalFt, reportGate} = await import('../server/advisor/fish-brain-bar-report.ts');
const {barInputs} = await import('../server/advisor/fish-brain-bar.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const card = await import('../server/advisor/fish-brain-spot-card.ts');
const LIVE_REPORT = card.BAR_REPORT;   // the served catalog's, read before the replay pin replaces it
const {pinReplay, replay1210} = await import('./_fish_brain_replay.mjs');
await pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay

const MB = 'morro-bay-public-launch';
const OPEN_REEF = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}];
/** The frozen 12-10 hours with the coast's alert check re-dated to `checked`: a same-day replay at `asOf`. */
const sameDay = checked => { const d = structuredClone(DAY); for (const z of Object.values(d.alerts)) z.checked_at = checked; return d; };
const SKIFF = {mode: 'boat', launch: MB, date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1,
  max_gust_kt: 40, max_wave_ft: 30};
const KAYAK = {mode: 'kayak', launch: MB, date: DAY.date, available: {start: '07:00', end: '11:00'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], paddle_kt: 2.5, range_nmi: 6, max_wind_kt: 20, max_wave_ft: 9.5};
const report = (over = {}, launch = MB) => ({[launch]: {source: 'test report', report: {bar: 'Morro Bay', observed_local: '2026-12-10T04:45:00',
  observed_at: '2026-12-10T12:45:00Z', status: 'Restricted', restrictions: 'Recreational:26 FT / Uninspected Passenger Vessels:26 FT', conditions: null, ...over}}});
/** One answer replayed at 05:30 Pacific on the trip date (alerts checked 05:00), with the report `rep` (absent: none). */
const run = (req, rep, {asOf = '2026-12-10T13:30:00Z', checked = '2026-12-10T13:00:00Z'} = {}) => evaluateSpot(req, {index: INDEX, day: sameDay(checked),
  rules: OPEN_REEF, entrance: card.ENTRANCE, launch_hours: card.LAUNCH_HOURS, as_of: asOf, bar: barInputs(TIDES), ...(rep ? {bar_report: rep} : {})});
const line = r => r.unknowns.find(u => u.id === 'bar_report')?.why ?? null;

const xml = (...bars) => `<?xml version="1.0" encoding="UTF-8"?>\n<barXML>\n${bars.map(([name, time, status, restrictions = '', conditions = '']) =>
  `<barstatus>\n  <name>${name}</name>\n  <time>${time}</time>\n  <status>${status}</status>\n  <restrictions>${restrictions}</restrictions>\n  <conditions>${conditions}</conditions>\n</barstatus>`).join('\n')}\n</barXML>\n`;

test('the committed report: Morro Bay from the NWS bar observations feed, read in Pacific time, not after its fetch', () => {
  assert.deepEqual([FILE.version, FILE.label, FILE.timezone, FILE.source.url], [VERSION, 'early, unproven', 'America/Los_Angeles', URL_XML]);
  assert.match(FILE.source.licence, /public domain/);
  assert.match(FILE.response_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(FILE.reports), Object.keys(BARS));
  const r = FILE.reports[MB];
  assert.equal(r.bar, 'Morro Bay');
  const [d, t] = r.observed_local.split('T'), [y, mo, dd] = d.split('-').map(Number), [h, mi, s] = t.split(':').map(Number);
  assert.equal(new Date(pacificToUtc(y, mo, dd, h, mi, s)).toISOString().replace('.000Z', 'Z'), r.observed_at);
  assert.ok(r.observed_at <= FILE.fetched_at, `observed ${r.observed_at}, fetched ${FILE.fetched_at}`);
  assert.ok(r.status.trim());
});

test('the freeze reads the feed in PST and PDT, unescapes text, and refuses anything else', () => {
  const text = xml(['Humboldt Bay', '12/9/2026 10:04:18', 'No Restrictions'],
    ['Morro Bay', '7/4/2026 9:25:32', 'Restricted', 'Recreational:26 FT / Uninspected Passenger Vessels:26 FT', 'SERIES 6-8 FOOT &amp; ROLLING']);
  const f = freezeBarReport({text, fetchedAt: '2026-07-04T17:00:00Z'});
  assert.deepEqual(f.reports[MB], {bar: 'Morro Bay', observed_local: '2026-07-04T09:25:32', observed_at: '2026-07-04T16:25:32Z', status: 'Restricted',
    restrictions: 'Recreational:26 FT / Uninspected Passenger Vessels:26 FT', conditions: 'SERIES 6-8 FOOT & ROLLING'});
  assert.equal(reportsOf(text)[0].observed_at, '2026-12-09T18:04:18Z', 'PST is UTC-8');
  assert.equal(reportsOf(text)[0].restrictions, null);
  assert.throws(() => freezeBarReport({text, fetchedAt: '2026-07-04T16:00:00Z'}), /after the fetch/);
  assert.throws(() => freezeBarReport({text: xml(['Humboldt Bay', '12/9/2026 10:04:18', 'Restricted']), fetchedAt: '2026-12-10T00:00:00Z'}), /Morro Bay: 0 reports/);
  assert.throws(() => freezeBarReport({text: xml(['Morro Bay', '12/9/2026 10:04:18', 'Restricted'], ['Morro Bay', '12/9/2026 11:04:18', 'Restricted']),
    fetchedAt: '2026-12-10T00:00:00Z'}), /Morro Bay: 2 reports/);
  assert.throws(() => reportsOf(xml(['Morro Bay', '2026-12-09 10:04', 'Restricted'])), /M\/D\/YYYY/);
  assert.throws(() => reportsOf('<html>not the feed</html>'), /not an NWS bar observations feed/);
  assert.throws(() => pacificToUtc(2026, 3, 8, 2, 30, 0), /not a Pacific time/, 'the spring-forward hour does not exist');
});

test('statuses and restriction lengths are read as the Coast Guard words them', () => {
  assert.deepEqual(['Restricted', 'No Restrictions', 'Closed', 'BAR CLOSED', 'USCG Station Temporarily Unmanned', 'Unrestricted'].map(kindOf),
    ['restricted', 'open', 'closed', 'closed', 'other', 'open']);
  assert.deepEqual(['Recreational:26 FT / Uninspected Passenger Vessels:26 FT', 'Recreational:36FT', 'Recreational:40 FOOT / Uninspected Passenger Vessels:40 FOOT',
    'Recreational:ALL WEST OF A JETTY', null].map(recreationalFt), [26, 36, 40, null, null]);
});

test('a same-day restriction stops a kayak; a boat whose length is not asked cannot be recommended', () => {
  const k = run(KAYAK, report());
  assert.equal(k.decision, 'skip', k.reasons.join(' | '));
  assert.equal(k.reasons[0], 'the Coast Guard reported the Morro Bay bar Restricted (Recreational:26 FT / Uninspected Passenger Vessels:26 FT) at 04:45 on 2026-12-10 Pacific: recreational vessels under 26 ft, a kayak included, may not cross after it');
  const b = run(SKIFF, report());
  assert.equal(b.decision, 'cannot-recommend', b.reasons.join(' | '));
  assert.match(b.reasons[0], /^the Coast Guard reported the Morro Bay bar Restricted .* at 04:45 on 2026-12-10 Pacific: recreational vessels under 26 ft may not cross after it, and your boat's length is not asked$/);
  assert.match(b.reasons[2], /offshore bar estimate reads caution/, 'the estimate line is kept');
  const all = run(SKIFF, report({restrictions: 'Recreational:ALL / Uninspected Passenger Vessels:ALL'}));
  assert.equal(all.decision, 'skip');
  assert.match(all.reasons[0], /with no vessel length named: no recreational crossing after it$/);
  for (const r of [k, b, all]) assert.deepEqual([r.where, r.window], [null, null]);
});

test('a same-day closure is a skip by boat and by kayak', () => {
  for (const req of [SKIFF, KAYAK]) {
    const r = run(req, report({status: 'Closed', restrictions: null}));
    assert.equal(r.decision, 'skip', `${req.mode}: ${r.reasons.join(' | ')}`);
    assert.equal(r.reasons[0], 'the Coast Guard reported the Morro Bay bar Closed at 04:45 on 2026-12-10 Pacific: no crossing after it');
  }
});

test('a report never clears the bar: these leave the decision and reasons as with no report, and say why', () => {
  const cases = [
    [report({status: 'No Restrictions', restrictions: null}), {}, /read No Restrictions at 04:45 on 2026-12-10 Pacific, on your trip date; no restrictions at one time never clears the bar for later/],
    [report({observed_local: '2026-12-09T16:38:25', observed_at: '2026-12-10T00:38:25Z'}), {}, /read Restricted .* at 16:38 on 2026-12-09 Pacific, not from your trip date; check the current bar status/],
    [report({status: 'USCG Station Temporarily Unmanned', restrictions: null}), {}, /read USCG Station Temporarily Unmanned at 04:45/],
    // Observed at 11:00, after the trip is back (10:30 at the latest), in a replay at 11:30: it stops no crossing.
    [report({observed_local: '2026-12-10T11:00:00', observed_at: '2026-12-10T19:00:00Z'}), {asOf: '2026-12-10T19:30:00Z', checked: '2026-12-10T19:15:00Z'}, /read Restricted .* at 11:00 on 2026-12-10 Pacific, on your trip date/],
    // Observed after the replay time (09:00, replay at 05:30), before these trips are back: not used.
    [report({observed_local: '2026-12-10T09:00:00', observed_at: '2026-12-10T17:00:00Z'}), {}, /^the Coast Guard bar report on file for Morro Bay read Restricted \(Recreational:26 FT \/ Uninspected Passenger Vessels:26 FT\) at 09:00 on 2026-12-10 Pacific, later than this replay, so it is not used/],
  ];
  for (const [rep, at, want] of cases) for (const req of [SKIFF, KAYAK]) {
    const with_ = run(req, rep, at), without = run(req, undefined, at);
    assert.deepEqual([with_.decision, with_.reasons], [without.decision, without.reasons], `${req.mode} ${rep[MB].report.status} ${rep[MB].report.observed_local}`);
    assert.notEqual(with_.decision, 'go');
    assert.match(line(with_), want);
    assert.equal(line(without), null);
  }
});

test('the gate reads the return crossing: a report after departure but before return still applies', () => {
  const inp = report({observed_local: '2026-12-10T08:00:00', observed_at: '2026-12-10T16:00:00Z'})[MB];
  const at = Date.parse('2026-12-10T19:30:00Z'), back = t => Date.parse(t) / 1000;
  assert.equal(reportGate(inp, '2026-12-10', at, true, back('2026-12-10T18:30:00Z'))?.status, 'hazard');
  assert.equal(reportGate(inp, '2026-12-10', at, true, back('2026-12-10T15:59:00Z')), null, 'back before the report');
  assert.equal(reportGate(inp, '2026-12-10', at, true, null)?.status, 'hazard', 'an unknown return fails closed');
  assert.equal(reportGate(inp, '2026-12-11', at, true, back('2026-12-11T18:30:00Z')), null, 'another trip date');
  assert.equal(reportGate(null, '2026-12-10', at, true, null), null);
});

test('Port San Luis has no bar report: the input changes no answer there', () => {
  for (const req of [{...SKIFF, launch: 'port-san-luis-launch'}, {...KAYAK, launch: 'port-san-luis-launch'}]) {
    const a = run(req, report({status: 'Closed', restrictions: null})), b = run(req);
    assert.deepEqual(a, b, req.mode);
    assert.equal(a.data.bar_report, undefined);
  }
});

test('the served cards pass the report; the pinned 12-10 replay has none on file', async () => {
  assert.deepEqual(Object.keys(LIVE_REPORT), [MB]);
  assert.equal(LIVE_REPORT[MB].report.observed_at, FILE.reports[MB].observed_at);
  assert.deepEqual(card.BAR_REPORT, {}, 'pinned');
  const pinned = await card.fishBrainSpotCard(null, Date.parse('2026-12-09T22:00:00Z'), MB);
  assert.equal(line(pinned.answers[0].result), null);
  card.useSpotReplay({...replay1210(), bar_report: FILE});
  try {
    const c = await card.fishBrainSpotCard(null, Date.parse('2026-12-09T22:00:00Z'), MB, 'kayak');
    const r = c.answers[0].result;
    assert.equal(r.data.bar_report, `${barReportInputs(FILE)[MB].source}: Morro Bay ${FILE.reports[MB].observed_local} Pacific, ${FILE.reports[MB].status}${FILE.reports[MB].restrictions ? ` (${FILE.reports[MB].restrictions})` : ''}`);
    assert.ok(line(r), 'the answer says what the report on file read');
  } finally { await pinReplay(); }
  const src = readFileSync(new URL('../server/advisor/fish-brain-week.ts', import.meta.url), 'utf8');
  assert.match(src, /bar_report: BAR_REPORT/);
  assert.match(src, /bar_report: inp\.bar_report/);
});
