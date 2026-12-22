// Fish Brain wave 2 slice e2 (AGE-2378): the beach hazard gate from frozen NWS coastal hazard alerts
// (scripts/advisor/freeze-fish-brain-beach-alerts.mjs -> catalog/advisor/fish-brain-beach-alerts.json;
// server/advisor/fish-brain-beach-alerts.ts; the shore and pier gates in server/advisor/fish-brain-spot.ts).
// Contracts: (1) every committed message is what its P-VTEC string says, and the file covers both beach zones; (2) only
// Actual messages of the kept phenomena are kept, the rest counted by name; (3) an event is rebuilt as of a check time
// from its last message sent by then (cancelled, expired or upgraded is over); a check outside the saved window is no
// check; (4) a shore place skips on any kept event over its free time, whatever its surf limit, and cannot reach go
// without a current check once the input is wired; (5) a pier skips only on a High Surf Warning, a jetty or breakwater on
// high surf, beach hazards or coastal flood; (6) the served frozen day reads the advisory then in force. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const ALERTS = read('./fixtures/fish-brain-replay-1210/fish-brain-beach-alerts.json');
const SURF = read('./fixtures/fish-brain-replay-1210/fish-brain-surf.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const {vtec, messagesOf, PHENOMENA, VERSION, ZONES} = await import('../scripts/advisor/freeze-fish-brain-beach-alerts.mjs');
const {inForce, beachAlertsAt, WINDOW_LEAD_H} = await import('../server/advisor/fish-brain-beach-alerts.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const {localSurfAt} = await import('../server/advisor/fish-brain-surf.ts');
const card = await import('../server/advisor/fish-brain-spot-card.ts');
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay

const OPEN = [{species: 'surfperch', checked: '2026-11-30'}];
const day = {...DAY, as_of: '2026-12-09T01:00:00Z'};             // the 22:35Z surf issue (covering the frozen day) is in force
const SURF_AT = localSurfAt(SURF, INDEX, day.as_of);
const calm = place => ({[place]: {...SURF_AT[place], hours: SURF_AT[place].hours.map(h => ({...h, max_ft: 2})), headlines: []}});
// The frozen day's trip: 2026-12-10 08:30-11:30 Pacific = 16:30Z-19:30Z.
const ev = (event, phenomenon, significance, begin, end) => ({event, phenomenon, significance, begin, end, sent: '2026-12-08T20:00:00Z'});
const HSA = ev('High Surf Advisory', 'SU', 'Y', null, '2026-12-10T23:00:00Z');
const check = (place, alerts, checked_at = day.as_of) => ({[place]: {source: 'NWS coastal hazard alerts CAZ340 (test)', checked_at, alerts}});
const shore = (place, over = {}) => ({mode: 'shore', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3, ...over});
const pier = (place, over = {}) => ({mode: 'pier', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3, ...over});
const run = (req, beach) => evaluateSpot(req, {index: INDEX, day, rules: OPEN, local_surf: calm(req.place), ...(beach === undefined ? {} : {beach_alerts: beach})});

test('the committed alerts file: both beach zones, every message is what its P-VTEC string says', () => {
  assert.equal(ALERTS.version, VERSION);
  assert.equal(ALERTS.label, 'early, unproven');
  assert.equal(ALERTS.source.id, 'D0356');
  assert.equal(ALERTS.surf, SURF.version, 'zoned through the current surf file');
  assert.deepEqual(ALERTS.zones.map(z => z.id), ZONES);
  for (const z of ALERTS.zones) {
    assert.match(z.response_sha256, /^[0-9a-f]{64}$/);
    assert.ok(z.window_from <= z.fetched_at, z.id);
    assert.ok(z.messages.length > 0, z.id);
    assert.deepEqual(z.messages.map(m => m.sent), [...z.messages.map(m => m.sent)].sort(), `${z.id} in send order`);
    for (const m of z.messages) {
      assert.ok(m.phenomenon in PHENOMENA, m.id);
      assert.ok(m.sent >= z.window_from && m.sent <= z.fetched_at, m.id);
      const v = vtec(m.vtec);
      assert.ok(v, `${m.id} keeps its P-VTEC`);
      assert.deepEqual([m.key, m.action, m.begin, m.end, m.significance], [`${v.office}.${v.phenomenon}.${v.significance}.${v.etn}`, v.action, v.begin, v.end, v.significance], m.id);
    }
  }
});

test('P-VTEC and alert messages read as NWS writes them; the unkept are counted, never guessed', () => {
  assert.deepEqual(vtec('/O.CON.KLOX.SU.Y.0029.000000T0000Z-261213T0500Z/'),
    {action: 'CON', office: 'KLOX', phenomenon: 'SU', significance: 'Y', etn: '0029', begin: null, end: '2026-12-13T05:00:00Z'});
  assert.deepEqual(vtec('/O.NEW.KLOX.CF.Y.0017.261209T1300Z-261209T2000Z/').begin, '2026-12-09T13:00:00Z');
  assert.equal(vtec('/O.NEW.KLOX.SU.W.0001.261209T1300Z-000000T0000Z/').end, null, 'until further notice');
  assert.equal(vtec('High Surf Advisory'), null);
  const msg = (id, over, params = {}) => ({properties: {id, sent: '2026-12-08T19:00:00-08:00', status: 'Actual', messageType: 'Alert', event: 'High Surf Advisory',
    geocode: {UGC: ['CAZ340', 'CAZ346']}, parameters: params, ...over}});
  const {messages, ignored} = messagesOf({features: [
    msg('a', {}, {VTEC: ['/O.NEW.KLOX.SU.Y.0030.261209T1300Z-261210T2300Z/']}),
    msg('b', {status: 'Test'}, {VTEC: ['/T.NEW.KLOX.SU.Y.0031.261209T1300Z-261210T2300Z/']}),
    msg('c', {event: 'Special Weather Statement'}),
    msg('d', {event: 'Rip Current Statement', onset: '2026-12-09T06:00:00-08:00', ends: '2026-12-09T18:00:00-08:00'}),
    msg('e', {event: 'Beach Hazards Statement', messageType: 'Cancel'}),
  ]}, 'CAZ340');
  assert.deepEqual(messages.map(m => [m.id, m.key, m.phenomenon, m.action, m.begin, m.end]), [
    ['a', 'KLOX.SU.Y.0030', 'SU', 'NEW', '2026-12-09T13:00:00Z', '2026-12-10T23:00:00Z'],
    ['d', 'd', 'RP', 'NEW', '2026-12-09T14:00:00Z', '2026-12-10T02:00:00Z'],
    ['e', 'e', 'BH', 'CAN', null, null],
  ]);
  assert.deepEqual(ignored, {'High Surf Advisory': 1, 'Special Weather Statement': 1});
  assert.throws(() => messagesOf({features: [msg('x', {geocode: {UGC: ['CAZ999']}})]}, 'CAZ340'), /not a CAZ340 message/);
});

test('an event is rebuilt from its last message sent by the check time; outside the saved window there is no check', () => {
  const m = (sent, action, begin, end, key = 'KLOX.SU.Y.0029', event = 'High Surf Advisory') => ({id: sent, sent, event, key, phenomenon: 'SU', significance: 'Y', action, begin, end, vtec: null});
  const zone = {id: 'CAZ340', name: 'San Luis Obispo County Beaches', fetched_at: '2026-12-09T21:00:00Z', window_from: '2026-12-02T21:30:00Z', response_sha256: '', ignored: {}, messages: [
    m('2026-12-03T18:29:00Z', 'NEW', '2026-12-04T06:00:00Z', '2026-12-05T23:00:00Z'),
    m('2026-12-05T21:35:00Z', 'EXT', null, '2026-12-06T23:00:00Z'),
    m('2026-12-06T04:34:00Z', 'EXT', null, '2026-12-10T23:00:00Z'),
    m('2026-12-09T15:55:00Z', 'CAN', null, '2026-12-10T23:00:00Z'),
    m('2026-12-07T00:00:00Z', 'NEW', '2026-12-07T06:00:00Z', '2026-12-07T08:00:00Z', 'KLOX.CF.Y.0017', 'Coastal Flood Advisory'),
    m('2026-12-08T00:00:00Z', 'UPG', null, '2026-12-09T08:00:00Z', 'KLOX.BH.S.0001', 'Beach Hazards Statement'),
  ]};
  const at = t => inForce(zone, Date.parse(t));
  assert.deepEqual(at('2026-12-03T12:00:00Z'), [], 'not issued yet');
  assert.deepEqual(at('2026-12-03T19:00:00Z').map(a => [a.begin, a.end]), [['2026-12-04T06:00:00Z', '2026-12-05T23:00:00Z']], 'issued, begins later');
  assert.deepEqual(at('2026-12-05T22:00:00Z').map(a => a.end), ['2026-12-06T23:00:00Z'], 'extended');
  assert.deepEqual(at('2026-12-08T19:47:28Z').map(a => [a.event, a.begin, a.end]), [['High Surf Advisory', null, '2026-12-10T23:00:00Z']], 'the coastal flood ended, the upgrade is over');
  assert.deepEqual(at('2026-12-09T16:00:00Z'), [], 'cancelled');
  const places = {'cayucos-beach': 'CAZ340', 'nowhere': 'CAZ999'};
  const alerts = {zones: [zone]};
  const c = beachAlertsAt(alerts, places, '2026-12-08T19:47:28Z');
  assert.deepEqual(Object.keys(c), ['cayucos-beach'], 'a place without a kept zone gets no check');
  assert.equal(c['cayucos-beach'].checked_at, '2026-12-08T19:47:28Z');
  assert.equal(beachAlertsAt(alerts, places, '2026-12-11T00:00:00Z')['cayucos-beach'].checked_at, '2026-12-09T21:00:00Z', 'after the fetch: as of the fetch');
  const early = new Date(Date.parse(zone.window_from) + (WINDOW_LEAD_H - 1) * 3600_000).toISOString();
  assert.deepEqual(beachAlertsAt(alerts, places, early), {}, 'too soon after the window opens: an older event could be unseen');
  assert.deepEqual(beachAlertsAt(alerts, places, 'not a time'), {});
});

test('a shore place skips on any kept event over its free time, whatever its surf limit, and needs a current check to go', () => {
  const place = 'cayucos-beach';
  assert.equal(run(shore(place)).decision, 'go', 'not wired: the FB04/e1 answer');
  const clear = run(shore(place), check(place, []));
  assert.equal(clear.decision, 'go', clear.reasons.join(' | '));
  assert.equal(clear.data.beach_alerts, `NWS coastal hazard alerts CAZ340 (test) as of ${day.as_of}: none in force`);
  const hsa = run(shore(place, {surf_limit_ft: 40}), check(place, [HSA]));
  assert.equal(hsa.decision, 'skip');
  assert.equal(hsa.reasons[0], 'an NWS High Surf Advisory for this beach zone covers your free time (in force until Thu, Dec 10, 3:00 PM Pacific)');
  assert.match(hsa.instruction, /^Skip surfperch from .* on 2026-12-10: an NWS High Surf Advisory/);
  for (const a of [ev('Rip Current Statement', 'RP', 'S', null, null), ev('Coastal Flood Advisory', 'CF', 'Y', '2026-12-10T18:00:00Z', '2026-12-10T20:00:00Z'),
    ev('Beach Hazards Statement', 'BH', 'S', '2026-12-10T19:00:00Z', null)]) assert.equal(run(shore(place), check(place, [a])).decision, 'skip', a.event);
  // Over before the free time starts, or starting after it ends: no veto.
  assert.equal(run(shore(place), check(place, [ev('High Surf Advisory', 'SU', 'Y', null, '2026-12-10T16:30:00Z')])).decision, 'go');
  assert.equal(run(shore(place), check(place, [ev('High Surf Advisory', 'SU', 'Y', '2026-12-10T19:30:00Z', null)])).decision, 'go');
  // Wired but missing, from after the replay time, too old or malformed: cannot recommend, and the reason says why.
  for (const [why, beach] of [['missing', {}], ['later', check(place, [], '2026-12-09T02:00:00Z')], ['old', check(place, [], '2026-12-07T12:00:00Z')],
    ['malformed', {[place]: {source: 'x', checked_at: day.as_of, alerts: null}}], ['bad time', check(place, [ev('High Surf Advisory', 'SU', 'Y', 'soon', null)])]]) {
    const r = run(shore(place), beach);
    assert.equal(r.decision, 'cannot-recommend', why);
    assert.ok(r.reasons.some(x => /the NWS beach hazard check \(high surf, beach hazards, rip current, coastal flood\) for this place is missing, malformed, old or dated after the replay time/.test(x)), why);
  }
});

test('a pier skips only on a High Surf Warning; a jetty or breakwater on high surf, beach hazards or coastal flood', () => {
  const p = 'cayucos-pier', b = 'port-san-luis-breakwater';
  assert.equal(run(pier(p), check(p, [HSA])).decision, 'go', 'an advisory alone does not close a pier');
  const warn = run(pier(p), check(p, [ev('High Surf Warning', 'SU', 'W', null, '2026-12-10T23:00:00Z')]));
  assert.equal(warn.decision, 'skip');
  assert.match(warn.reasons[0], /^an NWS High Surf Warning for this beach zone covers your free time .*: NWS says powerful waves may damage piers and jetties$/);
  assert.equal(run(pier(b), check(b, [])).decision, 'go');
  const wash = run(pier(b, {surf_limit_ft: 40}), check(b, [HSA]));
  assert.equal(wash.decision, 'skip');
  assert.match(wash.reasons[0], /^an NWS High Surf Advisory for this beach zone covers your free time .*: waves can wash over jetties and breakwaters$/);
  assert.equal(run(pier(b), check(b, [ev('Coastal Flood Advisory', 'CF', 'Y', null, null)])).decision, 'skip');
  assert.equal(run(pier(b), check(b, [ev('Rip Current Statement', 'RP', 'S', null, null)])).decision, 'go', 'a rip current alone does not close a structure');
  assert.equal(run(pier(p), {}).decision, 'cannot-recommend', 'wired, no check for the pier');
});

test('the served frozen day reads the advisory then in force for every zoned place', async () => {
  const at = DAY.as_of;
  const checks = beachAlertsAt(ALERTS, SURF.places, at);
  assert.deepEqual(Object.keys(checks).sort(), Object.keys(SURF.places).sort(), 'every zoned shore place and pier has a check');
  const cay = checks['cayucos-beach'];
  assert.equal(cay.checked_at, at);
  assert.deepEqual(cay.alerts.map(a => [a.event, a.end]), [['High Surf Advisory', '2026-12-10T23:00:00Z']], 'KLOX.SU.Y.0029 as of the 12-07 20:21Z message');
  const served = await card.fishBrainSpotCard(null, Date.parse('2026-12-09T21:00:00Z'));
  for (const id of ['cayucos-beach', 'morro-strand']) {
    const r = served.answers.find(a => a.id === id).result;
    assert.equal(r.decision, 'skip', id);
    assert.match(r.reasons[0], /^an NWS High Surf Advisory for this beach zone covers your free time/, id);
  }
  assert.equal(served.answers.find(a => a.id === 'psl-skiff').result.data.beach_alerts, null, 'a boat answer reads no beach check');
});

test('the answer names the most serious alert over the free time, whatever the feed order (AGE-5688)', () => {
  const both = run(shore('cayucos-beach'), check('cayucos-beach', [HSA, {...HSA, event: 'High Surf Warning', significance: 'W'}]));
  assert.equal(both.decision, 'skip'); assert.match(both.reasons.join(' '), /an NWS High Surf Warning for this beach zone/);
});

// The leading alert can end first: its end alone read as the end of the hazard (duet #517 review).
test('a longer alert behind the leading one is named with its own end (AGE-5688)', () => {
  const place = 'cayucos-beach', warning = ev('High Surf Warning', 'SU', 'W', null, '2026-12-10T18:00:00Z');
  const reason = (...alerts) => run(shore(place), check(place, alerts)).reasons[0];
  const lead = 'an NWS High Surf Warning for this beach zone covers your free time';
  const longer = ev('High Surf Advisory', 'SU', 'Y', '2026-12-10T18:00:00Z', '2026-12-11T05:00:00Z');
  for (const list of [[longer, warning], [warning, longer]])
    assert.equal(reason(...list), `${lead} (in force until Thu, Dec 10, 10:00 AM Pacific; an NWS High Surf Advisory also covers it, in force until Thu, Dec 10, 9:00 PM Pacific)`);
  assert.equal(reason(warning, longer, ev('Rip Current Statement', 'RP', 'S', null, null)),
    `${lead} (in force until Thu, Dec 10, 10:00 AM Pacific; an NWS Rip Current Statement also covers it, no end time given)`, 'an open end is the longest');
  // A lesser alert that ends sooner, or lies outside the free time, adds nothing.
  assert.equal(reason(warning, ev('Coastal Flood Advisory', 'CF', 'Y', null, '2026-12-10T17:30:00Z')), `${lead} (in force until Thu, Dec 10, 10:00 AM Pacific)`);
  assert.equal(reason(warning, ev('Coastal Flood Advisory', 'CF', 'Y', '2026-12-12T17:30:00Z', null)), `${lead} (in force until Thu, Dec 10, 10:00 AM Pacific)`);
});
