import test from 'node:test';
import assert from 'node:assert/strict';
import edition from '../release/rebuild-a/server/edition.mjs';
import {frontDoor, olderPlaces} from '../release/rebuild-a/server/worker/front-door.mjs';
import {FISH_REGIONS} from '../web/fish-links.ts';
import {advisories} from '../release/rebuild-a/server/tools/feeds.mjs';

const {scope, directory} = edition;
const origin = 'https://skippercast.com';
// The port list leaves the planner's files to app.js.
const englishShell = edition.html.replace(/(?:<link rel="modulepreload" [^>]*fetchpriority="low">\s*)+/,'').replace('</head>',
  '<link rel="canonical" href="'+origin+scope+'">\n'+
  '<link rel="alternate" hreflang="en" href="'+origin+scope+'?lang=en">\n'+
  '<link rel="alternate" hreflang="es" href="'+origin+scope+'?lang=es">\n</head>');
const request = (path, mode = 'navigate', accept = 'text/html') =>
  new Request(new URL(path, origin), {headers: {'Sec-Fetch-Mode': mode, Accept: accept}});

test('the bare species address opens the existing guest index for browser visits only', async () => {
  const legacy = {fetch: async req => new Response(req.url, {status: 404})};
  const worker = frontDoor(legacy, edition, 'candidate');
  for (const mode of ['navigate', 'same-origin']) for (const method of ['GET', 'HEAD']) {
    const response = await worker.fetch(new Request(request('/species', mode), {method}));
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), scope + 'species');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), '');
  }
  for (const req of [request('/species', 'same-origin', '*/*'), request('/species?fish=lingcod'),
    request('/species/white-seabass'), request('https://other.example/species'),
    new Request(request('/species'), {method: 'POST'})]) {
    assert.equal(await (await worker.fetch(req)).text(), req.url);
  }
  const absent = {...edition, staticFiles: edition.staticFiles.filter(name => name !== 'species')};
  for (const inactive of [frontDoor(legacy, edition, 'bridge'), frontDoor(legacy, absent, 'candidate')]) {
    assert.equal(await (await inactive.fetch(request('/species'))).text(), origin + '/species');
  }
  for (const status of [200, 302, 403, 503]) {
    const existing = new Response(null, {status});
    const active = frontDoor({fetch: async () => existing}, edition, 'candidate');
    assert.equal(await active.fetch(request('/species')), existing, 'only a missing page needs a fallback');
  }
});

test('only a primary home navigation switches, and a connected guest launch honors undo', async () => {
  const legacy = {fetch: async req => new Response(req.url)};
  for (const entry of ['bridge', 'candidate', 'bridge']) {
    const worker = frontDoor(legacy, edition, entry);
    const original = async req => assert.equal(await (await worker.fetch(req)).text(), req.url);
    for (const mode of ['navigate', 'same-origin']) {
      const home = await worker.fetch(request('/', mode));
      const guest = await worker.fetch(request(scope, mode));
      if (entry === 'candidate') {
        for (const page of [home, guest]) {
          assert.equal(page.status, 200);
          assert.match(await page.text(), /data-guest-only/);
        }
        continue;
      }
      assert.equal(guest.status, 302);
      assert.equal(guest.headers.get('location'), '/');
      assert.equal(guest.headers.get('cache-control'), 'no-store');
      assert.equal(await home.text(), origin + '/');
    }
    await original(request('/', 'same-origin', '*/*'));
    await original(request('https://other.example/'));
    await original(request('/?region=morro-bay&port=morro-bay'));
    await original(request('/map?region=southern-california&port=san-diego'));
    await original(request('/report'));
    const shell = await worker.fetch(request(scope, 'same-origin', '*/*'));
    assert.match(shell.headers.get('x-robots-tag'), /noindex/);
    assert.equal(await shell.text(), entry==='candidate'?englishShell:edition.html);
    const sw = await worker.fetch(request(scope + 'sw.js'));
    assert.equal(sw.headers.get('service-worker-allowed'), scope);
    assert.equal(await sw.text(), edition.sw);
    for (const path of ['member.js', 'api/signin', 'data/unknown.json']) {
      assert.equal((await worker.fetch(request(scope + path))).status, 404);
    }
  }
});

// G decision 3434 (AGE-5688): search may list the bare home address, and no other guest address.
test('the bare home address serves the planner to visitors and search, and no other address does', async () => {
  const worker = frontDoor({fetch: req => new Response(req.url, {status: 202})}, edition, 'candidate');
  const guest = await worker.fetch(request(scope)), page = await guest.text();
  const crawler = {headers: {Accept: 'text/html,application/xhtml+xml,*/*;q=0.8'}};
  for (const req of [request('/'), request('/', 'same-origin'), new Request(origin, crawler), new Request(origin + '/', {...crawler, method: 'HEAD'})]) {
    const home = await worker.fetch(req), html = await home.text();
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('location'), null);
    assert.equal(home.headers.get('x-robots-tag'), null);
    assert.equal(home.headers.get('vary'), 'Accept, Sec-Fetch-Mode', 'the older page still answers other requests here');
    for (const [name, value] of guest.headers) if (name !== 'x-robots-tag') assert.equal(home.headers.get(name), value, name);
    if (req.method === 'HEAD') { assert.equal(html, ''); continue; }
    // The same page, less its search exclusion and the language addresses that keep one.
    assert.doesNotMatch(html, /noindex|nofollow|noarchive|hreflang/);
    assert.equal(html, page.replace(/<meta name="robots"[^>]*>\n/, '').replace(/<link rel="alternate" hreflang[^>]*>\n/g, '')
      .replace('rel="canonical" href="' + origin + scope, 'rel="canonical" href="' + origin + '/'));
    assert.deepEqual(html.match(/rel="canonical" href="[^"]*"/g), ['rel="canonical" href="https://skippercast.com/"']);
  }
  // Any query leaves for an address that search is told to skip. A mark that an app or a campaign adds is a query too.
  for (const query of ['?', '?lang=en', '?lang=es', '?view=places', '?place=morro-bay', '?place=atlantis', '?fbclid=x', '?fbclid', '?gclid=x', '?utm_source=x&utm_medium=y',
    '?lang=es&fbclid=x', '?utm_source=x&place=morro-bay']) for (const method of ['GET', 'HEAD']) for (const headers of [{'Sec-Fetch-Mode': 'navigate', Accept: 'text/html'}, crawler.headers]) {
    const moved = await worker.fetch(new Request(origin + '/' + query, {method, headers}));
    assert.equal(moved.status, 302, query);
    const next = await worker.fetch(new Request(new URL(moved.headers.get('location'), origin), {method, headers}));
    assert.match(next.headers.get('x-robots-tag'), /noindex/, query);
    if (method === 'GET') assert.match(await next.text(), /<meta name="robots" content="noindex/, query);
  }
  // A mark alone opens the page that a link without it opened, and an undo gives both back to the older page.
  const marked = await worker.fetch(request('/?fbclid=x')), undo = frontDoor({fetch: req => new Response(req.url, {status: 202})}, edition);
  assert.equal(await (await worker.fetch(request(marked.headers.get('location')))).text(), page);
  for (const path of ['/', '/?fbclid=x']) assert.equal(await (await undo.fetch(request(path))).text(), origin + path);
  // Unknown queries, other hosts, writes and cache fills keep the older page.
  for (const req of [request('/?note=example'), request('/?note=example&fbclid=x'), request('/?lang=en&note=example'), request('/index.html'), request('https://www.skippercast.com/'),
    request('/', 'cors', '*/*'), new Request(origin + '/', {headers: {Accept: '*/*'}}), new Request(origin + '/', {method: 'POST', headers: {Accept: 'text/html'}})])
    assert.equal((await worker.fetch(req)).status, 202, req.url);
});

test('a port or area shortcut opens its requested guest view without taking over saved maps', async () => {
  const legacy = {fetch: req => new Response(req.url, {status: 202})};
  const worker = frontDoor(legacy, edition, 'candidate'), undo = frontDoor(legacy, edition);
  const paths = [
    ['?lang=es'], ['?lang=en'], ['?view=places&lang=es'], ['?place=morro-bay&lang=es'],
    ['?lang=es&place=san-diego&view=port','?place=san-diego&view=port&lang=es'],
    ['?view=map', 'coverage'], ['?view=places', '?view=places'],
    ['?view=port&place=san-diego', '?place=san-diego&view=port'],
    ['?place=monterey&view=map&layer=base'],
    ['?place=morro-bay&view=map&layer=species&plan=v1-1465-17-18-CBA-1ec9y1nx-1eb9y1nx-1ed9y1nx'],
    ['?place=san-diego&card=Shore.2026-12-18.7.surfperch'],
    ['?place=san-diego&lang=en&card=Shore.2026-12-18.7.surfperch'],
    ['?place=san-diego&mode=Pier'], ['?place=monterey&mode=Kayak'],
    ...directory.ports.flatMap(p => ['port', 'trip', 'map'].map(view => ['?place='+p.id+'&view='+view])),
    ...directory.areas.map(a => ['?place='+a.id+'&view=map'])
  ];
  for (const [query, target = query] of paths) {
    const path = '/' + query;
    for (const req of [request(path), request(path, 'same-origin'), new Request(origin+path, {method:'HEAD', headers:{Accept:'text/html'}})]) {
      const result = await worker.fetch(req);
      assert.equal(result.status, 302, path);
      assert.equal(result.headers.get('location'), scope+target, path);
      assert.equal(result.headers.get('cache-control'), 'no-store');
      assert.equal(await result.text(), '');
      assert.equal((await undo.fetch(req)).status, 202);
    }
    for (const req of [request(path, 'same-origin', '*/*'), new Request(origin+path, {method:'POST', headers:{Accept:'text/html'}})])
      assert.equal((await worker.fetch(req)).status, 202);
  }
  for (const path of ['/?lang=es&lang=en', '/?lang=fr', '/?lang=es&note=test', '/?place=morro', '/?place=coast', '/?place=monterey&view=chat', '/?place=monterey&note=example',
    '/?view=map&item=example', '/?place=san-diego&place=monterey', '/?place=san-diego&view=map&view=port',
    '/?place=morro-bay&view=port&layer=base', '/?place=monterey&view=map&plan=incomplete',
    '/map?region=morro-bay', '/map?region=southern-california', '/map?region=monterey-point-sur&profile=shore',
    ...directory.ports.map(p => '/map?region='+p.region+'&port='+p.id),
    'https://other.example/?place=monterey&view=map']) {
    const req = request(path);
    const response = await worker.fetch(req);
    assert.equal(response.status, 202);
    assert.equal(await response.text(), req.url);
  }
});

test('returning from old guest scopes never forwards a private field or an unknown port', async () => {
  const prior='/rebuild-a/11111111111111111111/';
  const worker=frontDoor({fetch:()=>assert.fail('unexpected passthrough')},edition,'candidate');
  for(const view of ['','&lang=es','&view=port','&view=map&layer=base','&view=map&layer=species','&mode=Pier','&view=map&mode=kayak',
    '&view=map&layer=species&plan=v1-1465-17-18-CBA-1ec9y1nx-1eb9y1nx-1ed9y1nx',
    '&card=Shore.2026-12-18.7.surfperch',
    '&view=map&layer=species&card=Boat.2026-12-18.10.reef-fish.s1-A-1208765-353210-400',
    '&view=map&layer=species&plan=v1-1465-17-18-CBA-1ec9y1nx-1eb9y1nx-1ed9y1nx&card=Boat.2026-12-18.7.reef-fish']){
    const suffix='?place=morro-bay'+view;
    for(const extra of ['','&note=example','&place=santa-cruz','']){
      const response=await worker.fetch(request(prior+suffix+extra));
      assert.equal(response.status,extra?404:302);
      assert.equal(response.headers.get('location'),extra?null:scope+suffix);
    }
  }
  for(const other of ['?place=unknown','?place=morro-bay&layer=base','?place=morro-bay&view=chat',
    '?place=morro-bay&mode=Pier&mode=Kayak','?place=morro-bay&mode=chat',
    '?place=morro-bay&mode=Pier&card=Shore.2026-12-18.7.surfperch',
    '?place=morro-bay&card=Shore.2026-12-18.7.surfperch&card=Boat.2026-12-18.7.reef-fish',
    '?place=morro-bay&card=Shore.2026-12-18.7.surfperch.text',
    '?place=morro-bay&view=map&layer=species&plan=unlisted'])
    assert.equal((await worker.fetch(request(prior+other))).status,404);
});

test('only guest documents request no-transform while redirects and scripts keep their policy', async () => {
  const ASSETS = {
    async fetch(req) {
      const {pathname} = new URL(req.url);
      if (pathname === scope + 'coverage') {
        return new Response('<h1>Coverage</h1>', {headers: {'Content-Type': 'text/html'}});
      }
      assert.equal(pathname, scope + 'app.js');
      return new Response('app', {headers: {'Content-Type': 'text/javascript'}});
    }
  };
  for (const entry of ['bridge', 'candidate']) {
    const worker = frontDoor({}, edition, entry);
    const read = (key, fill = false) => worker.fetch(
      fill ? request(scope + key, 'same-origin', '*/*') : request(scope + key), {ASSETS});
    for (const [key, body] of [['', entry==='candidate'?englishShell:edition.html], ['coverage', '<h1>Coverage</h1>']]) {
      for (const fill of [false, true]) {
        const response = await read(key, fill);
        if (!fill && entry === 'bridge') {
          assert.equal(response.status, 302);
          assert.equal(response.headers.get('location'), '/');
          assert.equal(response.headers.get('cache-control'), 'no-store');
          continue;
        }
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store, no-transform');
        assert.match(response.headers.get('content-security-policy'), /script-src 'self';/);
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
        assert.match(response.headers.get('x-robots-tag'), /noindex/);
        assert.equal(await response.text(), body);
      }
    }
    assert.equal((await read('sw.js')).headers.get('cache-control'), 'no-store');
    assert.equal((await read('app.js')).headers.get('cache-control'), 'no-cache');
  }
});

test('a browser keeps only a file named by its hash and checks any other for a newer copy',async()=>{
  const kept=['app.0123456789abcdef.js','style.0123456789abcdef.css','boats/day-0123456789abcdef.js'];
  const checked=['app.js','data/places.json','maps/morro-bay.webp','art/mark.svg','cast-eye.webmanifest',
    'app.0123456789abcde.js','art/0123456789abcdef.webp'];
  // As Cloudflare answers for a static file. Compression makes a tag weak.
  const env={ASSETS:{async fetch(req){
    const headers={'Content-Type':'text/plain',ETag:'"now"'};
    return ['"now"','W/"now"'].includes(req.headers.get('If-None-Match'))
      ? new Response(null,{status:304,headers}) : new Response('new bytes',{headers});
  }}};
  for(const entry of ['bridge','candidate']){
    const worker=frontDoor({},{...edition,staticFiles:[...kept,...checked]},entry);
    const read=(key,tag)=>worker.fetch(new Request(origin+scope+key,{headers:tag?{'If-None-Match':tag}:{}}),env,{});
    for(const key of kept)
      assert.equal((await read(key)).headers.get('cache-control'),'public, max-age=31536000, immutable',key);
    for(const key of checked){
      for(const old of [undefined,'"before"']){
        const page=await read(key,old);
        assert.equal(page.status,200);
        assert.equal(page.headers.get('cache-control'),'no-cache',key);
        assert.equal(page.headers.get('etag'),'"now"');
        assert.equal(await page.text(),'new bytes');
      }
      for(const tag of ['"now"','W/"now"']){
        const same=await read(key,tag);
        assert.equal(same.status,304,key);
        assert.equal(same.headers.get('cache-control'),'no-cache');
        assert.equal(await same.text(),'');
      }
    }
  }
});

test('an open guest tab sees changed unversioned bytes after release and undo', async () => {
  const key = 'data/places.json';
  const versions = ['first', 'second', 'first'];
  const entries = ['bridge', 'candidate', 'bridge'];
  let cached;
  const bodies = [], statuses = [];
  for (const [i, version] of versions.entries()) {
    const etag = `"${version}"`;
    const worker = frontDoor({}, {...edition, staticFiles: [key]}, entries[i]);
    const env = {ASSETS: {async fetch(req) {
      const unchanged = req.headers.get('If-None-Match') === etag;
      return new Response(unchanged ? null : version, {status: unchanged ? 304 : 200, headers: {ETag: etag}});
    }}};
    // The same tab keeps its cached bytes across cutovers. Model a fresh
    // immutable response as a cache hit and revalidate mutable responses.
    const read = async () => {
      if (cached?.immutable) return 'cache';
      const headers = cached?.tag ? {'If-None-Match': cached.tag} : {};
      const response = await worker.fetch(new Request(origin + scope + key, {headers}), env, {});
      if (response.status === 200) cached = {body: await response.text(), tag: response.headers.get('ETag'),
        immutable: response.headers.get('Cache-Control')?.includes('immutable')};
      return response.status;
    };
    statuses.push(await read(), await read());
    bodies.push(cached?.body);
  }
  assert.deepEqual(bodies, versions);
  assert.deepEqual(statuses, [200, 304, 200, 304, 200, 304]);
});

test('the guest client withholds the three-hour rating on an overlap, outage, gap or stale copy', async () => {
  const {assess} = await import(new URL('../release/rebuild-a/client' + scope + 'day.js', import.meta.url));
  const now = Date.UTC(2026, 11, 16, 14) / 1000;
  const start = now + 3600;
  const iso = t => new Date(t * 1000).toISOString();
  const area = directory.areas.find(a => a.region === 'morro-bay');
  const place = directory.ports.find(p => p.id === 'morro-bay');
  const hours = [0, 1, 2].map(i => [start + 3600 * i, 3, 5, 90, 1, 8, 1, 8, 15000]);
  const pack = {id: area.region, saved: now, points: {[place.point]: {windAt: now, seaAt: now, hours}}};
  function read({onset = start + 10800, checked = true, offline = false} = {}) {
    const zones = area.zones.map(zone => advisories({
      id: 'alerts-' + zone, status: checked ? 'ok' : 'unavailable', kind: 'advisory', checked_at: iso(now),
      data: {alerts: zone === 'PZZ670' ? [{event: 'Gale Warning', onset: iso(onset),
        ends: iso(start + 14400), expires: iso(start + 3600)}] : []},
    }, zone, now));
    return assess({area, place, pack: {...pack, zones}, now, mode: 'Boat', offline}, start, 3);
  }
  assert.equal(read().comfort, 10);
  const warning = read({onset: start + 10799});
  assert.match(warning.reason, /Gale Warning/);
  assert.equal(warning.comfort, null);
  assert.equal(read({checked: false}).comfort, null);
  assert.equal(read({offline: true}).comfort, null);
  hours[1][4] = null;
  assert.equal(read().comfort, null);
  hours[1][4] = 1;
  assert.equal(read().comfort, 10);
  pack.saved = now - 18 * 3600 - 1;
  assert.equal(read().comfort, null);
});

test('guest data keeps the forecast but withholds a clear when regional storage fails', async t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'caches', prior);
    else delete globalThis.caches;
  });
  const now = Date.parse('2026-12-17T16:00:00Z') / 1000;
  const iso = t => new Date(t * 1000).toISOString();
  t.mock.method(Date, 'now', () => now * 1000);
  const area = directory.areas.find(a => a.region === 'morro-bay');
  const {point, xy, region} = directory.ports.find(p => p.id === 'morro-bay');
  const key = 'alerts-' + area.zones[0];
  const model = (field, units, value) => ({
    meta:{last_run_initialisation_time:now,cycle_iso:iso(now)},
    data:[{latitude:xy[1], longitude:xy[0], hourly_units:{time:'unixtime',[field]:units},
      hourly:{time:[now,now+3600,now+7200],[field]:[value,value,value]}}]
  });
  const forecast = {region_id:region,requested_points:[[point,xy[1],xy[0]]],
    models:{gfs_global:model('wind_speed_10m','kn',4),ncep_gfswave016:model('wave_height','ft',2)}};
  const sea=forecast.models.ncep_gfswave016.data[0];
  sea.hourly_units.wave_direction='°';
  sea.hourly.wave_direction=[0,null,360];
  const brief = {schema_version:1,part:'brief',region_id:region,generated_at:iso(now),sources:{
    [key]:{id:key,status:'ok',kind:'advisory',checked_at:iso(now),
      data:{alerts:[{event:'Gale Warning',onset:iso(now),ends:iso(now+3600),expires:iso(now+600)}]}}
  }};
  let available = true, calls = 0;
  const local = [];
  const worker = frontDoor({fetch:async req => {
    assert.equal(req.credentials,'omit');
    const {pathname} = new URL(req.url);
    local.push(pathname);
    if (available && pathname === '/api/forecast') return Response.json(forecast);
    if (available && pathname === '/api/daily') return Response.json(brief);
    return new Response(null,{status:503});
  }},edition,'candidate');
  t.mock.method(globalThis,'fetch',async () => {
    calls++;
    return new Response(null,{status:503});
  });
  const read = () => worker.fetch(request(scope+'data/morro-bay.json'));
  for (const failure of ['open','regional','full','verified','long tail','healthy']) {
    local.length = calls = 0;
    const writes = [];
    globalThis.caches = {open:async () => {
      if (failure === 'open') throw Error('cache unavailable');
      return {
        match:async k => {
          calls++;
          if ((failure === 'regional' && k.endsWith('/data/morro-bay.json')) ||
              (failure === 'full' && k.includes('/weather/full/')) ||
              (failure === 'verified' && k.includes('/verified/'))) throw Error('cache read failed');
          if (failure === 'long tail' && k.endsWith('/closed')) return Response.json(now-10);
        },
        put:async k => { calls++; writes.push(k); }
      };
    }};
    const response = await read();
    assert.equal(response.status,200,failure);
    assert.equal(response.headers.get('cache-control'),'no-store');
    const data = await response.json();
    assert.equal(data.saved,now);
    assert.deepEqual(data.points[point].waveFrom,[[now,0],[now+7200,360]]);
    assert.ok(data.points[point].hours.every(h=>h.length===9));
    assert.deepEqual(data.points[point].hours.map(h=>[h[0],h[1],h[4]]),
      [[now,4,2],[now+3600,4,2],[now+7200,4,2]]);
    assert.equal(data.zones[0].events[0].name,'Gale Warning');
    assert.ok(data.zones.every(z=>z.checked===null));
    assert.equal(writes.includes(origin+scope+'data/morro-bay.json'),false);
    assert.equal(local.length,3);
    assert.ok(calls<=32,failure+' used '+calls+' cache or external calls');
    if (failure==='open') assert.equal(calls,0);
  }
  local.length = calls = 0;
  const again = (path='morro-bay.json') => worker.fetch(request(scope+'data/backup/'+path));
  const second = await again();
  assert.equal(second.status,200);
  assert.equal(second.headers.get('cache-control'),'no-store');
  const recovery = await second.json();
  assert.equal(recovery.recovery,true);
  // The model uses the selected offshore point, seven km from the port centre.
  assert.deepEqual([recovery.points[point].windKm['morro-bay'],recovery.points[point].seaKm['morro-bay']],[7,7]);
  assert.equal(recovery.zones[0].events[0].name,'Gale Warning');
  assert.ok(recovery.zones.every(z=>z.checked===null));
  for (const path of ['morro-bay.json?other=1','unknown.json']) assert.equal((await again(path)).status,404);
  assert.equal(local.length,3);
  assert.equal(calls,0);
  available=false;
  assert.equal((await again()).status,503);
  assert.equal((await read()).status,503);
});

// F01 (duet #239): the exact shared link from the first-run review keeps its place and view.
test('F01: a shared Morro Bay port link opens Morro Bay, not a saved port', async () => {
  const worker = frontDoor({fetch: () => assert.fail('shared link fell through to the legacy app')}, edition, 'candidate');
  for (const query of ['?place=morro-bay&view=port', '?view=port&place=morro-bay']) {
    const response = await worker.fetch(request('/' + query));
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), scope + '?place=morro-bay&view=port');
  }
});

test('a home link to a place nobody lists opens the place list and says so', async () => {
  const legacy = {fetch: req => new Response(req.url, {status: 202})};
  const worker = frontDoor(legacy, edition, 'candidate'), undo = frontDoor(legacy, edition);
  for (const [query, target] of [
    ['?place=half-moon-bay', '?place=unknown'], ['?place=atlantis&view=map', '?place=unknown'],
    ['?place=', '?place=unknown'], ['?place=atlantis&lang=es', '?place=unknown&lang=es'],
    ['?place=atlantis&lang=fr&note=private', '?place=unknown'],
  ]) {
    const result = await worker.fetch(request('/' + query));
    assert.equal(result.status, 302, query);
    assert.equal(result.headers.get('location'), scope + target, query);
    assert.equal((await undo.fetch(request('/' + query))).status, 202);
    assert.equal((await worker.fetch(request('/' + query, 'same-origin', '*/*'))).status, 202);
  }
  // A named region decides the area, and every older place name still reaches the older map.
  assert.deepEqual([...olderPlaces].sort(), ['coast', ...Object.keys(FISH_REGIONS)].sort());
  for (const query of ['?region=morro-bay&place=atlantis', '?coast=central&place=atlantis', '?place=atlantis&place=monterey',
    ...[...olderPlaces].filter(id => ![...directory.ports, ...directory.areas].some(p => p.id === id)).map(id => '?place=' + id)])
    assert.equal((await worker.fetch(request('/' + query))).status, 202, query);
});

test('a mark that Facebook, Google or a campaign adds to a link does not lead to the older app', async () => {
  const legacy = {fetch: async req => new Response(req.url, {status: 202})};
  const worker = frontDoor(legacy, edition, 'candidate'), prior = '/rebuild-a/11111111111111111111/';
  const trip = '?place=monterey&view=map&layer=species&card=Boat.2026-12-24.7.halibut';
  for (const mark of ['fbclid=IwAR0x_y-z', 'gclid=Cj0x', 'gad_source=1&gbraid=0AA', 'utm_source=news&utm_medium=email', 'igsh=MWx0', 'ttclid=x', 'msclkid=x', 'mc_cid=x&mc_eid=y']) {
    for (const [from, to] of [['/', ''], ['/?lang=es', '?lang=es'], ['/' + trip, trip], ['/?view=places', '?view=places'], ['/?view=map', 'coverage'],
      ['/?place=half-moon-bay', '?place=unknown'], [prior + trip, trip], [prior + 'species/lingcod', 'species/lingcod']]) {
      const [path, query] = from.split('?');
      for (const marked of [path + '?' + [query, mark].filter(Boolean).join('&'), path + '?' + [mark, query].filter(Boolean).join('&')]) {
        const response = await worker.fetch(request(marked));
        assert.equal(response.status, 302, marked);
        assert.equal(response.headers.get('location'), scope + to, marked);
      }
    }
    // The page itself is the same with a mark, its preview picture too. The older map still gets the whole address.
    assert.equal(await (await worker.fetch(request(scope + trip + '&' + mark))).text(), await (await worker.fetch(request(scope + trip))).text());
    const old = request('/map?region=morro-bay&' + mark);
    assert.equal(await (await worker.fetch(old)).text(), old.url);
  }
  // Any other word still counts as somebody's own field.
  for (const path of ['/?place=monterey&note=fbclid', '/?place=monterey&my_utm_source=x', '/?place=monterey&fbclid2=x'])
    assert.equal((await worker.fetch(request(path))).status, 202, path);
});

test('a wrong guide address gets the page-not-found page, and an old guide link opens the current guide', async () => {
  const asked = [];
  const legacy = {fetch: async req => {
    asked.push(new URL(req.url).pathname);
    return new Response("<h1>This page isn't here.</h1>", {status: 404, headers: {'Content-Type': 'text/html; charset=utf-8'}});
  }};
  const prior = '/rebuild-a/11111111111111111111/';
  const worker = frontDoor(legacy, edition, 'candidate');
  for (const path of [scope + 'ports/half-moon-bay', scope + 'species/not-a-fish', prior + 'species/not-a-fish',
    prior + 'ports/morro-bay?note=example', '/rebuild-a/short/ports/morro-bay']) {
    // The service worker fetches a guide without asking for HTML.
    for (const req of [request(path), request(path, 'cors', '*/*')]) {
      const response = await worker.fetch(req);
      assert.equal(response.status, 404, path);
      assert.equal(response.headers.get('location'), null);
      assert.match(await response.text(), /This page isn't here/, path);
    }
  }
  assert.deepEqual([...new Set(asked)], ['/rebuild-a/page-not-found'], 'the visitor’s address is not passed on');
  asked.length = 0;
  for (const path of [scope + 'member.js', scope + 'data/unknown.json', scope + 'data/unknown', scope + 'api/signin', prior + 'app.js', prior + 'ports%2fmorro-bay'])
    assert.equal(await (await worker.fetch(request(path))).text(), '', path);
  assert.equal((await worker.fetch(new Request(origin + scope + 'ports/half-moon-bay', {method: 'HEAD'}))).status, 404);
  assert.deepEqual(asked, []);

  for (const key of ['ports/morro-bay', 'species/lingcod', 'species', 'coverage', 'how-we-score']) {
    const response = await worker.fetch(request(prior + key));
    assert.equal(response.status, 302, key);
    assert.equal(response.headers.get('location'), scope + key);
  }
  // If the site cannot supply the page, the reply is still a plain 404.
  for (const broken of [() => { throw Error('down'); }, async () => new Response('home', {headers: {'Content-Type': 'text/html'}})]) {
    const response = await frontDoor({fetch: broken}, edition, 'candidate').fetch(request(scope + 'ports/half-moon-bay'));
    assert.equal(response.status, 404);
    assert.equal(await response.text(), '');
  }
});
