// Shore and spearfishing trips read the NWS land zones as well as the marine zones (duet-hermes #423).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import edition from '../release/rebuild-a/server/edition.mjs';
import {frontDoor, picture, regionPack} from '../release/rebuild-a/server/worker/front-door.mjs';
import {landZones, regionalReads} from '../release/rebuild-a/server/worker/regions.mjs';
import {decodeCard, details, outlook} from '../release/rebuild-a/server/worker/card-info.mjs';
import {drawCard} from '../release/rebuild-a/server/worker/card-layout.mjs';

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
    events: [{name: 'Coastal Flood Warning', from, until, expires: Date.parse(flood.expires) / 1000, lastSeen: now}]}]);
  // The marine list keeps its own zones, so a boat trip reads what it read before.
  assert.deepEqual(pack.zones.map(z => z.zone), ['PZZ565', 'PZZ576', 'PZZ535']);
  assert.ok(pack.zones.every(z => z.checked === now && !z.events.length));
});

test('county flood polygons travel separately from forecast zones and survive a failed check', async () => {
  const polygon={type:'Polygon',coordinates:[[[-120,34],[-119,34],[-119,35],[-120,35],[-120,34]]]};
  const notice=name=>({status:'Actual',messageType:'Alert',event:name,effective:iso(now-3600),
    ends:iso(now+3600),expires:iso(now+1800),geocode:{UGC:['CAC111']}});
  let clock=now,malformed=false;
  const source=upstream(()=>{
    if(clock>now && !malformed)return new Response(null,{status:503});
    const features=['Flash Flood Warning','Flood Advisory'].map(event=>({
      properties:notice(event),geometry:malformed?null:polygon,
    }));
    return new Response(JSON.stringify({type:'FeatureCollection',updated:iso(clock),features}),
      {headers:{'Content-Type':'application/geo+json',Date:new Date(clock*1000).toUTCString()}});
  });
  const visit=regionalReads({...edition.directory,countyNotices:true},source.request,()=>clock);
  const first=await visit('santa-barbara-channel');
  const county=pack=>pack.county.find(row=>row.zone==='CAC111');
  assert.equal(source.urls.length,2,'the county feed shares the coastal request');
  assert.ok(new URL(source.urls[1]).searchParams.get('zone').includes('CAC111'));
  assert.equal(county(first).checked,now);
  assert.deepEqual(county(first).events.map(e=>[e.name,e.shape]),[
    ['Flash Flood Warning',[polygon.coordinates]],['Flood Advisory',[polygon.coordinates]],
  ]);
  assert.ok(first.shore.every(row=>!row.events.length));
  clock+=120;
  const saved=county(await visit('santa-barbara-channel'));
  assert.equal(saved.checked,null);
  assert.deepEqual(saved.events,county(first).events);
  malformed=true;
  clock+=120;
  const incomplete=county(await visit('santa-barbara-channel'));
  assert.equal(incomplete.checked,null);
  assert.ok(incomplete.events.some(e=>e.name==='Flash Flood Warning' && e.shape));
  assert.ok(incomplete.events.some(e=>e.name==='Flash Flood Warning' && !e.shape));
});

test('mixed surf bulletins keep the matching WHAT, NWS office and original observation time when saved', async () => {
  const parameters = {VTEC: ['/O.EXT.KLOX.SU.W.0006.261230T1100Z-270102T2200Z/']};
  const description = '* WHAT...For the High Surf Advisory, breaking waves of 10\nto 16 feet. For the High Surf\n' +
    'Warning, breaking waves of 15 to 22 feet with dangerous rip currents. For the Coastal Flood Advisory, minor flooding.\n\n* WHERE...Test beaches.';
  const warning = {...flood, parameters, event: 'High Surf Warning', description};
  const advisory = {...warning, event: 'High Surf Advisory'};
  let clock = now;
  const source = upstream(() => clock === now ? ok([warning, advisory]) : new Response(null, {status: 503}));
  const visit = read(source, () => clock);
  const [zone] = (await visit('monterey-point-sur')).shore;
  assert.equal(zone.events[0].surf, 'breaking waves of 15 to 22 feet with dangerous rip currents.');
  assert.equal(zone.events[1].surf, 'breaking waves of 10 to 16 feet.');
  assert.equal(zone.events[0].office, 'LOX');
  clock += 120;
  const [saved] = (await visit('monterey-point-sur')).shore;
  assert.equal(saved.checked, null);
  assert.deepEqual(saved.events, zone.events);
  assert.equal(saved.events[0].lastSeen, now);
  assert.equal(source.urls.length, 4, 'no new upstream requests');
});

test('a failed live check keeps the later observation of each matching daily notice', async () => {
  const zone='PZZ565', id='monterey-point-sur', key='alerts-'+zone;
  const gale={...flood, event:'Gale Warning',geocode:{UGC:[zone]}};
  const craft={...gale,event:'Small Craft Advisory'};
  for (const offset of [-1800, 60]) {
    let clock=now;
    const visit=regionalReads(edition.directory,async req=>{
      if(req.url.includes('/api/daily?'))return Response.json({
        region_id:id, schema_version:1, part:'brief', generated_at:iso(clock),
        sources:{[key]:{id:key,status:'ok',kind:'advisory',checked_at:iso(now+offset),data:{alerts:[gale,craft]}}}
      });
      if(clock===now && req.url.startsWith('https://api.weather.gov/alerts/active?zone=PZZ'))return ok([gale]);
      return new Response(null,{status:503});
    },()=>clock);
    const first=(await visit(id)).zones[0];
    assert.equal(first.checked,now);
    clock+=120;
    const saved=(await visit(id)).zones[0];
    assert.equal(saved.checked,null);
    assert.deepEqual(saved.events.map(e=>[e.name,e.lastSeen]),
      [['Gale Warning',now+Math.max(0,offset)],['Small Craft Advisory',now+offset]]);
    assert.equal(first.events[0].lastSeen,now,'the previous copy was not mutated');
  }
});

test('missing or unsafe optional surf details never remove, relabel or downgrade a warning', async () => {
  const event = 'High Surf Warning';
  const rows = [null, {}, '* WHAT...For the High Surf Advisory, waves of 4 feet.',
    '* WHAT...For the High Surf Warning, 15 feet. For the High Surf Warning, 7 feet.',
    '* WHAT...4 feet.\n* WHAT...15 feet.', '* WHAT...<b>untrusted</b>', '* WHAT...' + 'a'.repeat(1200), '* WHEN...Later.'].map(description =>
    ({...flood, event, description, parameters:{VTEC:['https://invalid.example/wrong']}}));
  const [zone] = (await read(upstream(() => ok(rows)))('monterey-point-sur')).shore;
  assert.equal(zone.checked, now);
  assert.equal(zone.events.length, rows.length);
  for (const e of zone.events) {
    assert.deepEqual([e.name, e.from, e.until, e.surf, e.office], [event, from, until, undefined, undefined]);
  }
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

test('a malformed code beside a valid zone retains the warning without certifying a clear zone', async () => {
  const coast = {...flood, geocode: {UGC: ['CAZ354', 'bogus']}};
  const gale = {...flood, event: 'Gale Warning', geocode: {UGC: ['PZZ650', 'bogus']}};
  const pack = await read(upstream(() => ok([coast]), () => ok([gale])))('santa-barbara-channel');
  assert.ok(pack.shore.every(z => z.checked === null));
  assert.ok(pack.zones.every(z => z.checked === null));
  assert.deepEqual(pack.shore.find(z => z.zone === 'CAZ354').events.map(e => e.name), [coast.event]);
  assert.deepEqual(pack.zones.find(z => z.zone === 'PZZ650').events.map(e => e.name), [gale.event]);
});

test('one unreadable notice leaves the area unchecked but never hides a valid warning beside it', async () => {
  const names = zone => zone.events.map(e => e.name);
  const gale = {...flood, event: 'Gale Warning', geocode: {UGC: ['PZZ565']}};
  // The first two name the same zone. The rest cannot be tied to one zone.
  for (const [bad, tied] of [[{...flood, onset: 'soon'}, true], [{...flood, event: '<b>'}, true],
    [{...flood, status: 'Test'}], [{...flood, messageType: 'Cancel'}], [{...flood, geocode: {}}], [undefined]])
    for (const order of [list => list, list => list.toReversed()]) {
      const pack = await read(upstream(() => ok(order([flood, bad]))))('monterey-point-sur');
      assert.deepEqual([pack.shore[0].checked, names(pack.shore[0])], [null, ['Coastal Flood Warning']]);
      assert.ok(pack.zones.every(z => z.checked === now));
      // Santa Cruz shares the warning. Its own zone is only in doubt when the row names no zone.
      const next = await read(upstream(() => ok(order([flood, tied ? {...bad, geocode: {UGC: ['CAZ530']}} : bad]))))('santa-cruz-monterey-bay');
      const zone = next.shore.find(z => z.zone === 'CAZ529');
      assert.deepEqual([zone.checked, names(zone)], [tied ? now : null, ['Coastal Flood Warning']]);
      // The marine feed is read the same way.
      const bay = {...bad, geocode: tied ? gale.geocode : bad?.geocode};
      const sea = (await read(upstream(() => ok([]), () => ok(order([gale, bad && bay]))))('monterey-point-sur')).zones;
      assert.deepEqual(names(sea.find(z => z.zone === 'PZZ565')), ['Gale Warning']);
      assert.ok(sea.every(z => z.checked === null));
    }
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

test('the edge copy keeps the land notices', async t => {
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

// A cache that stores what the Worker puts there.
function edge(rows = new Map()) {
  return {rows, open: async () => ({match: async key => rows.get(String(key))?.clone(),
    put: async (key, value) => { rows.set(String(key), value.clone()); }})};
}
const base = 'https://skippercast.com' + edition.scope, key = base + 'data/monterey-point-sur.json';
const notice = {name: 'Coastal Flood Warning', from, until, expires: now + 7200};
const land = (events, checked = now) => [{zone: 'CAZ530', name: 'Southern Monterey Bay and Big Sur Coast', checked, events}];
const marine = ['PZZ565', 'PZZ576', 'PZZ535'].map(zone => ({zone, checked: now, events: []}));

test('a slow county all-clear cannot replace a newer flood notice in the regional pack', {timeout: 3000}, async t => {
  const id = 'monterey-point-sur', enabled = {...edition, countyNotices: true};
  const down = async () => new Response(null, {status: 503});
  const reachedPack = Promise.withResolvers(), releasePack = Promise.withResolvers(), storage = edge();
  const shape = [[[-122, 36], [-121, 36], [-121, 37], [-122, 37], [-122, 36]]];
  const warning = {...flood, event: 'Flood Advisory', geocode: {UGC: ['CAC053']}};
  const source = (at, features = []) => new Response(JSON.stringify({type: 'FeatureCollection', updated: iso(at), features}),
    {headers: {'Content-Type': 'application/geo+json', Date: new Date(at * 1000).toUTCString()}});
  const county = pack => pack.county.find(z => z.zone === 'CAC053');
  const slow = {open: async () => {
    const cache = await storage.open();
    return {...cache, put: async (k, value) => {
      if (String(k) === key) {
        reachedPack.resolve();
        await releasePack.promise;
      }
      await cache.put(k, value);
    }};
  }};
  t.mock.method(globalThis, 'fetch', upstream(() => source(now)).request);
  const older = regionPack(id, enabled, down, slow, () => now);
  await reachedPack.promise;
  const fresh = now + 15;
  for (const k of storage.rows.keys()) if (k.includes('alerts')) storage.rows.delete(k);
  t.mock.method(globalThis, 'fetch', upstream(() => source(fresh, [{properties: warning, geometry: {type: 'Polygon', coordinates: shape}}]),
    () => source(fresh)).request);
  try {
    const newer = await regionPack(id, enabled, down, storage, () => fresh);
    assert.deepEqual(seen([county(newer)]), ['Flood Advisory']);
  } finally {
    releasePack.resolve();
    await older;
  }
  assert.deepEqual(seen([county(await storage.rows.get(key).clone().json())]), [], 'the older pack really was stored last');
  t.mock.method(globalThis, 'fetch', down);
  const reread = county(await regionPack(id, enabled, down, storage, () => now + 30));
  assert.deepEqual(reread.events.map(e => [e.name, e.shape]), [['Flood Advisory', [shape]]]);
  assert.equal(reread.checked, fresh, 'the saved shortcut uses the newer check');
  const later = now + 120;
  const retained = county(await regionPack(id, enabled, down, storage, () => later));
  assert.deepEqual(seen([retained]), ['Flood Advisory']);
  for (const k of storage.rows.keys()) if (k.includes('alerts')) storage.rows.delete(k);
  t.mock.method(globalThis, 'fetch', upstream(() => source(later + 120), () => source(later + 120)).request);
  const cleared = county(await regionPack(id, enabled, down, storage, () => later + 120));
  assert.deepEqual([cleared.checked, cleared.events], [later + 120, []]);
});

test('newer saved weather cannot drop the land notice', async t => {
  const missing = async () => new Response(null, {status: 503});
  t.mock.method(globalThis, 'fetch', missing);
  const later = now + 600, held = {id: 'monterey-point-sur', saved: now, points: {}, buoys: [], zones: marine, shore: land([notice])};
  const area = edition.directory.areas.find(a => a.region === held.id);
  const hours = Array.from({length: 24}, (_, i) => [now + 3600 * i, 5, 6, 90, 3, 9, 3, 9]);
  const point = {windAt: now, seaAt: now, hours};
  const weather = {id: held.id, saved: now + 300, points: {[area.point]: point}};
  const full = {next: 1, state: {editions: [{name: area.point, saved: now + 300, point, first: now, count: 24}]}};
  for (const extra of [{[key + '/weather']: weather}, {[key + '/weather/full/confirmed']: full}]) {
    const storage = edge(new Map(Object.entries({[key]: held, ...extra}).map(([k, v]) => [k, Response.json(v)])));
    const pack = await regionPack(held.id, edition, missing, storage, () => later);
    assert.deepEqual(pack.shore.map(z => [z.zone, z.checked, z.events.map(e => e.name)]), [['CAZ530', null, ['Coastal Flood Warning']]]);
  }
});

/** Visits to Monterey over one cache. `feeds(clock)` answers the two alert requests; each new minute asks again. */
function visits(t, storage = edge()) {
  let clock = now, feeds;
  t.mock.method(globalThis, 'fetch', req => feeds(req));
  const down = async () => new Response(null, {status: 503});
  const feed = (rows, late = 0) => new Response(JSON.stringify({type: 'FeatureCollection', updated: iso(clock - late - 60), features: rows.map(properties => ({properties}))}),
    {headers: {'Content-Type': 'application/geo+json', Date: new Date((clock - late) * 1000).toUTCString()}});
  return {storage, feed, down, at: n => { clock = now + n * 60; for (const k of storage.rows.keys()) if (k.includes('alerts')) storage.rows.delete(k); }, // the edge keeps an alert read for a minute
    visit: (land, marine) => { feeds = upstream(land, marine).request; return regionPack('monterey-point-sur', edition, down, storage, () => clock); }};
}
const seen = zones => zones.flatMap(z => z.events.map(e => e.name));
const bad = {...flood, onset: 'soon'}, gale = {...flood, event: 'Gale Warning', geocode: {UGC: ['PZZ565']}}, badSea = {...bad, geocode: gale.geocode};

test('the first Santa Cruz renewal checks all six zones even with a saved weather backlog', async t => {
  const id = 'santa-cruz-monterey-bay', storage = edge(), packKey = base + `data/${id}.json`;
  const full = packKey + '/weather/full/';
  let clock = now;
  const warning = {...flood, event: 'High Surf Warning'};
  const feed = features => Response.json({type: 'FeatureCollection', updated: iso(clock), features},
    {headers: {'Content-Type': 'application/geo+json', Date: new Date(clock * 1000).toUTCString()}});
  const source = upstream(() => feed(clock === now ? [] : [{properties: warning}]), () => feed([]));
  t.mock.method(globalThis, 'fetch', source.request);
  const visit = () => regionPack(id, edition, async () => new Response(null, {status: 503}), storage, () => clock);
  assert.equal((await visit()).saved, now);
  // A weather shortcut can be evicted while its committed slots survive.
  // Rebuilding this optional prefix and trying coastal text uses the budget
  // that a lone visit needs to finish the shared check on two NWS cache misses.
  for (let slot = 0; slot < 4; slot++) {
    const saved = now - (4 - slot) * 75;
    storage.rows.set(full + `${slot}/closed`, Response.json(saved));
    storage.rows.set(full + `${slot}/body`, Response.json({saved, coastal: {
      zone: 'PZZ560', issued: saved - 60, periods: [{name: 'Today', text: 'West wind.'}]
    }}));
  }
  clock += 75;
  for (const k of storage.rows.keys()) if (!k.startsWith(base)) storage.rows.delete(k); // the NWS minute has expired
  const first = await visit();
  const warned = first.shore.find(z => z.zone === 'CAZ529');
  assert.deepEqual(warned.events.map(e => [e.name, e.from, e.until, e.lastSeen]),
    [['High Surf Warning', from, until, now + 75]], 'the new NWS bulletin arrived intact');
  clock++;
  const checks = pack => [...pack.zones, ...pack.shore].map(z => z.checked);
  const checked = Array(6).fill(now + 75);
  assert.deepEqual(checks(await visit()), checked, 'the next visit sees the completed check');
  assert.equal(source.urls.length, 4, 'only the two ordinary pairs of alert requests');
  assert.deepEqual(checks(first), checked, 'the first visitor must not need a second visit');
});

test('a saved region keeps its check after a newer complete shared bulletin, but not an unfinished one', async t => {
  const santaCruz = 'santa-cruz-monterey-bay', morro = 'morro-bay', zone = 'PZZ560';
  const old = {...gale, geocode: {UGC: [zone]}}, latest = {...old, event: 'Small Craft Advisory'};
  for (const complete of [true, false]) {
    const storage = edge(), down = async () => new Response(null, {status: 503});
    let clock = now;
    const feed = features => new Response(JSON.stringify({type: 'FeatureCollection', updated: iso(clock), features: features.map(properties => ({properties}))}),
      {headers: {'Content-Type': 'application/geo+json', Date: new Date(clock * 1000).toUTCString()}});
    const source = upstream(() => feed([]), () => feed(clock === now ? [old] : complete ? [latest] : [latest, {...latest, onset: 'soon'}]));
    t.mock.method(globalThis, 'fetch', source.request);
    const visit = async (id, seconds) => {
      clock = now + seconds;
      return regionPack(id, edition, down, storage, () => clock);
    };
    await visit(morro, 0);
    const first = await visit(santaCruz, 50);
    assert.equal(first.saved, now + 50);
    assert.ok(first.zones.every(z => z.checked === now));
    for (const k of storage.rows.keys()) if (k.includes('alerts')) storage.rows.delete(k); // after the first bulletin's 60s cache expires
    await visit(morro, 61);
    const next = await visit(santaCruz, 101);
    assert.equal(source.urls.length, 4, 'only the two ordinary pairs of alert requests');
    assert.equal(next.saved, first.saved, 'weather was not re-dated');
    assert.deepEqual(next.zones.map(z => z.checked), first.zones.map(z => !complete && z.zone === zone ? null : z.checked));
    assert.deepEqual(next.zones.find(z => z.zone === zone).events.map(e => [e.name, e.lastSeen]),
      [['Gale Warning', now], ['Small Craft Advisory', now + 61]]);
    assert.ok(next.shore.every(z => z.checked && z.name && !('unread' in z)));
  }
});

test('a gap in the shared history clears a saved check only beside a newer bulletin', async t => {
  const santaCruz = 'santa-cruz-monterey-bay', morro = 'morro-bay', shared = base + 'verified/all/';
  for (const newer of [false, true]) {
    const storage = edge(), down = async () => new Response(null, {status: 503});
    let clock = now;
    const feed = () => Response.json({type: 'FeatureCollection', updated: iso(clock), features: []},
      {headers: {'Content-Type': 'application/geo+json', Date: new Date(clock * 1000).toUTCString()}});
    t.mock.method(globalThis, 'fetch', upstream(feed, feed).request);
    const visit = async (id, seconds) => {
      clock = now + seconds;
      return regionPack(id, edition, down, storage, () => clock);
    };
    await visit(morro, 0);
    const first = await visit(santaCruz, 50);
    const {next} = await storage.rows.get(shared + 'confirmed').clone().json();
    storage.rows.set(shared + next + '/closed', Response.json(now + 50)); // another writer is mid-write
    if (newer) {
      for (const k of storage.rows.keys()) if (k.includes('alerts')) storage.rows.delete(k);
      await visit(morro, 61);
    }
    const read = await visit(santaCruz, 70);
    assert.equal(read.saved, first.saved);
    assert.deepEqual(read.zones.map(z => z.checked), first.zones.map(z => newer ? null : z.checked));
  }
});

test('a warning from a partly unreadable feed outlives failed reads, and only a later full check ends it', async t => {
  for (const [list, warned, other, name] of [
    ['shore', v => v.visit(() => v.feed([flood, bad]), () => v.feed([])), v => v.visit(() => v.feed([]), () => v.feed([])), 'Coastal Flood Warning'],
    ['zones', v => v.visit(() => v.feed([]), () => v.feed([gale, badSea])), v => v.visit(() => v.feed([]), () => v.feed([])), 'Gale Warning']]) {
    const v = visits(t), first = await warned(v);
    assert.deepEqual(seen(first[list]), [name]);
    assert.ok(first[list].some(z => z.checked === null));
    for (const minute of [2, 4]) {
      v.at(minute);
      const pack = await v.visit(v.down, v.down);
      assert.deepEqual(seen(pack[list]), [name], `${name}, failed read at minute ${minute}`);
      assert.ok(pack[list].every(z => z.checked === null));
      assert.ok([...pack.zones, ...pack.shore].every(z => !('at' in z) && !('unread' in z)), 'no bookkeeping in the answer');
    }
    // The regional copy can be evicted. The shared history still has it.
    v.storage.rows.delete(key);
    v.at(6);
    assert.deepEqual(seen((await v.visit(v.down, v.down))[list]), [name]);
    v.at(8);
    const cleared = await other(v);
    assert.deepEqual([seen(cleared[list]), cleared[list].every(z => z.checked === now + 480)], [[], true]);
    v.at(10);
    assert.deepEqual(seen((await v.visit(v.down, v.down))?.[list] ?? []), [], 'a cleared warning does not come back');
  }
});

test('the later feed decides, whichever answer is stored last', async t => {
  const after = async (first, second) => {
    const v = visits(t);
    await first(v); v.at(2);
    await second(v); v.storage.rows.delete(key); v.at(4);
    return seen((await v.visit(v.down, v.down))?.shore ?? []);
  };
  const partly = late => v => v.visit(() => v.feed([flood, bad], late), () => v.feed([])), full = late => v => v.visit(() => v.feed([], late), () => v.feed([]));
  // A full check made before the unfinished one says nothing about its warning. One made after it does.
  assert.deepEqual(await after(partly(0), full(300)), ['Coastal Flood Warning']);
  assert.deepEqual(await after(partly(0), full(0)), []);
  assert.deepEqual(await after(full(0), partly(300)), []);
  assert.deepEqual(await after(full(0), partly(0)), ['Coastal Flood Warning']);
});

test('two visits that write at once cannot lose a warning from a partly unreadable feed', async t => {
  const down = async () => new Response(null, {status: 503});
  for (const [list, name, good, broken] of [['shore', 'Coastal Flood Warning', flood, bad], ['zones', 'Gale Warning', gale, badSea]]) for (const slow of ['warned', 'failed']) {
    // Both visits read the cache before either writes, and one's regional copy is stored last.
    const rows = new Map(), waiting = [], hold = {on: null};
    const view = who => ({open: async () => ({match: async k => rows.get(String(k))?.clone(), put: async (k, value) => {
      const text = await value.text(), save = () => rows.set(String(k), new Response(text, {headers: value.headers}));
      if (who === hold.on && !String(k).includes('/verified/')) await new Promise(done => waiting.push(() => { save(); done(); }));
      else save();
    }})});
    hold.on = slow;
    let calls = 0;
    const answers = {warned: list === 'shore' ? [() => ok([]), () => ok([good, broken])] : [() => ok([good, broken]), () => ok([])], failed: list === 'shore' ? [() => ok([]), down] : [down, () => ok([])]};
    // Each visit is its own Worker request with its own alert reads.
    const run = async who => { const [marineFeed, landFeed] = answers[who]; t.mock.method(globalThis, 'fetch', upstream(landFeed, marineFeed).request); calls++;
      return regionPack('monterey-point-sur', edition, down, {open: async () => { const c = await view(who).open(); const own = k => /alerts/.test(String(k)) ? `${k}#${who}` : k; return {match: k => c.match(own(k)), put: (k, v) => c.put(own(k), v)}; }}, () => now); };
    const first = run('warned'); await new Promise(done => setTimeout(done, 5));
    const second = run('failed'); await new Promise(done => setTimeout(done, 5));
    for (let i = 0; i < 20 && waiting.length; i++) { waiting.shift()(); await new Promise(done => setTimeout(done, 1)); }
    await Promise.all([first, second]);
    assert.equal(calls, 2);
    t.mock.method(globalThis, 'fetch', down);
    const later = await regionPack('monterey-point-sur', edition, down, {open: async () => ({match: async k => /alerts/.test(String(k)) ? undefined : rows.get(String(k))?.clone(), put: async (k, v) => { rows.set(String(k), v.clone()); }})}, () => now + 120);
    assert.deepEqual(seen(later[list]), [name], `${name}, ${slow} visit stored last`);
  }
});

test('a shared picture shows a warning known only from a partly unreadable feed, and other coasts keep their forecast', async t => {
  const v = visits(t);
  await v.visit(() => v.feed([flood, bad]), () => v.feed([]));
  const at = now + 60, art = name => readFile(new URL('../release/rebuild-a/client' + edition.scope + 'art/cards/' + name + '.png', import.meta.url));
  const card = async (place, extra) => { const url = new URL(base + `share.png?place=${place}&card=Shore.2026-12-24.7.surfperch`), file = await art(place), trip = decodeCard(url, edition.directory);
    // The last row supplies the gust ending the third hour, not wind or seas for a fourth interval.
    const hours = [0, 1, 2].map(i => [trip.at + 3600 * i, 6, 8, 90, 3, 9]);
    hours.push([trip.at + 3 * 3600, null, 8, null, null, null]);
    const point = {windAt: now, seaAt: now, hours}, region = trip.area.region;
    if (extra) v.storage.rows.set(base + 'data/' + region + '.json', Response.json({id: region, saved: now, points: {[trip.place.point]: point}, zones: [], shore: []}));
    const png = await picture(url, edition, {fetch: async () => new Response(file)}, v.storage, at), hash = async b => createHash('sha256').update(new Uint8Array(await b.arrayBuffer())).digest('hex');
    return {got: await hash(png), want: async (note, alert) => hash(await drawCard(file, {...details(trip), note, ...alert ? {alert} : {}}))}; };
  v.storage.rows.delete(key); // only the shared history has it
  const warned = await card('monterey');
  assert.equal(warned.got, await warned.want('Recheck the last coastal alert', true));
  const clear = await card('san-diego', true);
  assert.equal(clear.got, await clear.want('Wind to 6 kt · Check surf'));
});

test('the backup lists the land zones as unchecked, whatever the alert feed would say', async t => {
  const calls = t.mock.method(globalThis, 'fetch', upstream(() => ok([flood])).request);
  const checked_at = iso(now - 1800), alert = {event: 'Gale Warning', onset: iso(now), ends: iso(now + 3600), expires: iso(now + 3600)};
  t.mock.method(Date, 'now', () => now * 1000);
  const legacy = {fetch: async req => new URL(req.url).pathname !== '/api/daily' ? new Response(null, {status: 503}) :
    Response.json({schema_version: 1, part: 'brief', region_id: 'monterey-point-sur', generated_at: checked_at, sources: {
      'alerts-PZZ565': {id: 'alerts-PZZ565', status: 'ok', kind: 'advisory', checked_at, data: {alerts: [alert]}}}})};
  const reply = await frontDoor(legacy, edition, 'candidate').fetch(new Request(base + 'data/backup/monterey-point-sur.json'));
  assert.equal(reply.status, 200);
  const back = await reply.json();
  assert.equal(back.recovery, true);
  assert.deepEqual(back.shore.map(z => [z.zone, z.checked]), [['CAZ530', null]]);
  assert.ok(back.zones.every(z => z.checked === null));
  assert.equal(back.zones.find(z => z.zone === 'PZZ565').events[0].lastSeen, now - 1800);
  assert.equal(calls.mock.callCount(), 0);
});

test('a shared picture reads the land notice saved with the port', async () => {
  const url = new URL(base + 'share.png?place=monterey&card=Shore.2026-12-24.7.surfperch'), trip = decodeCard(url, edition.directory);
  const art = await readFile(new URL('../release/rebuild-a/client' + edition.scope + 'art/cards/monterey.png', import.meta.url));
  const draw = async shore => {
    const storage = edge(new Map([[key, Response.json({id: 'monterey-point-sur', saved: now, points: {}, zones: marine, shore})]]));
    const png = await picture(url, edition, {fetch: async () => new Response(art)}, storage, now);
    return createHash('sha256').update(new Uint8Array(await png.arrayBuffer())).digest('hex');
  };
  const wanted = await drawCard(art, {...details(trip), alert: true, note: 'Coastal Flood Warning · Recheck before leaving'});
  assert.equal(await draw(land([notice])), createHash('sha256').update(new Uint8Array(await wanted.arrayBuffer())).digest('hex'));
  assert.notEqual(await draw(land([])), await draw(land([notice])));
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
