// Shore and spearfishing trips read the NWS land zones as well as the marine zones (duet-hermes #423).
import test from 'node:test';
import assert from 'node:assert/strict';
import edition from '../release/rebuild-a/server/edition.mjs';
import {regionPack} from '../release/rebuild-a/server/worker/front-door.mjs';
import {landZones, regionalReads} from '../release/rebuild-a/server/worker/regions.mjs';
import {decodeCard, outlook} from '../release/rebuild-a/server/worker/card-info.mjs';

const now = Date.parse('2026-12-22T04:00:00Z') / 1000, iso = t => new Date(t * 1000).toISOString();
// Times as published for zone CAZ530 on Dec 21, 2026: the bulletin expires that night, the hazard ends Dec 26.
const flood = {status: 'Actual', messageType: 'Update', event: 'Coastal Flood Warning', effective: iso(now - 3600),
  onset: '2026-12-23T12:00:00-08:00', ends: '2026-12-26T15:00:00-08:00', expires: '2026-12-21T21:00:00-08:00',
  geocode: {UGC: ['CAZ530', 'CAZ529']}};
const from = Date.parse(flood.onset) / 1000, until = Date.parse(flood.ends) / 1000;
const ok = features => new Response(JSON.stringify({type: 'FeatureCollection', updated: iso(now - 60), features: features.map(properties => ({properties}))}),
  {headers: {'Content-Type': 'application/geo+json', Date: new Date(now * 1000).toUTCString()}});
const kind = url => new URL(url).searchParams.get('zone')?.startsWith('PZZ') ? 'marine' : 'land';
// Only the two alert requests answer. Every local feed is missing.
function upstream(land, marine = () => ok([])) {
  const urls = [];
  return {urls, request: async req => {
    if (!req.url.startsWith('https://api.weather.gov/alerts/active')) return new Response(null, {status: 503});
    urls.push(req.url);
    return kind(req.url) === 'marine' ? marine() : land();
  }};
}
const read = (source, clock = () => now) => regionalReads(edition.directory, source.request, clock);

test('every covered region has land zones, and only public forecast zones', () => {
  const regions = edition.directory.areas.map(a => a.region).sort();
  assert.deepEqual([...landZones.keys()].sort(), regions);
  for (const [id, zones] of landZones) {
    assert.ok(zones.length, id);
    for (const zone of zones) assert.match(zone, /^CAZ\d{3}$/);
  }
});

test('a land warning reaches Monterey with the hazard end, not the bulletin expiry', async () => {
  const source = upstream(() => ok([flood]));
  const pack = await read(source)('monterey-point-sur');
  assert.equal(source.urls.length, 2);
  assert.deepEqual(pack.shore, [{zone: 'CAZ530', name: 'Southern Monterey Bay and Big Sur Coast', checked: now,
    events: [{name: 'Coastal Flood Warning', from, until, expires: Date.parse(flood.expires) / 1000}]}]);
  // The marine list keeps its own zones, so a boat trip reads what it read before.
  assert.deepEqual(pack.zones.map(z => z.zone), ['PZZ565', 'PZZ576', 'PZZ535']);
  assert.ok(pack.zones.every(z => z.checked === now && !z.events.length));
});

test('a failed or malformed land check leaves the land zones unchecked and the marine check intact', async () => {
  const bad = {...flood, status: 'Test'};
  for (const land of [() => new Response(null, {status: 500}), () => { throw Error('offline'); }, () => ok([bad]), () => ok([{...flood, onset: 'soon'}])]) {
    const pack = await read(upstream(land))('monterey-point-sur');
    assert.deepEqual(pack.shore.map(z => [z.zone, z.checked]), [['CAZ530', null]]);
    assert.ok(pack.zones.every(z => z.checked === now));
  }
  const other = await read(upstream(() => ok([flood]), () => new Response(null, {status: 500})))('monterey-point-sur');
  assert.equal(other.shore[0].checked, now);
  assert.ok(other.zones.every(z => z.checked === null));
});

test('a later failed check keeps the known land warning but not its all-clear', async () => {
  let clock = now, answer = () => ok([flood]);
  const pack = read(upstream(() => answer(), () => ok([])), () => clock);
  assert.equal((await pack('monterey-point-sur')).shore[0].checked, now);
  clock += 120;
  answer = () => new Response(null, {status: 503});
  const [held] = (await pack('monterey-point-sur')).shore;
  assert.equal(held.checked, null);
  assert.deepEqual(held.events.map(e => [e.name, e.until]), [['Coastal Flood Warning', until]]);
});

test('heat, cold and air notices are left out, and an unfamiliar notice is kept', async () => {
  const named = event => ({...flood, event});
  const dropped = ['Frost Advisory', 'Freeze Watch', 'Cold Weather Advisory', 'Extreme Heat Warning', 'Heat Advisory', 'Air Quality Alert'];
  const kept = ['High Surf Advisory', 'Beach Hazards Statement', 'Wind Advisory', 'Tsunami Warning', 'Some New Watch'];
  const pack = await read(upstream(() => ok([...dropped, ...kept].map(named))))('monterey-point-sur');
  assert.equal(pack.shore[0].checked, now);
  assert.deepEqual(pack.shore[0].events.map(e => e.name), kept);
});

test('the edge copy keeps the land notices, and the backup never counts as checked', async t => {
  const rows = new Map();
  const storage = {open: async () => ({match: async key => rows.get(String(key))?.clone(), put: async (key, value) => { rows.set(String(key), value.clone()); }})};
  const source = upstream(() => ok([flood]));
  t.mock.method(globalThis, 'fetch', source.request);
  const missing = async () => new Response(null, {status: 503});
  const first = await regionPack('monterey-point-sur', edition, missing, storage, () => now);
  const again = await regionPack('monterey-point-sur', edition, missing, storage, () => now + 30);
  assert.equal(source.urls.length, 2, 'the saved copy answers inside a minute');
  assert.deepEqual(again.shore, first.shore);
  assert.equal(again.shore[0].events.length, 1);
});

test('a shared Shore or Spearfishing picture names the coastal warning, a Boat picture does not', () => {
  const at = '2026-12-24.7';
  for (const lang of ['en', 'es']) for (const mode of ['Shore', 'Spearfishing', 'Boat']) {
    const url = new URL('https://skippercast.com' + edition.scope + `?place=monterey&card=${mode}.${at}.reef-fish&lang=${lang}`);
    const trip = decodeCard(url, edition.directory);
    const shore = [{zone: 'CAZ530', checked: now, events: [{name: 'Coastal Flood Warning', from, until, expires: now + 3600}]}];
    const pack = {id: 'monterey-point-sur', saved: now, zones: [], shore, points: {}};
    const {alert, note} = outlook(trip, pack, now);
    if (mode === 'Boat') assert.ok(!alert);
    else assert.match(note, lang === 'es' ? /Aviso de inundación costera/ : /Coastal Flood Warning/);
    shore[0].checked = null;
    if (mode === 'Shore') assert.match(outlook(trip, pack, now).note, lang === 'es' ? /alerta costera/ : /coastal alert/);
  }
});
