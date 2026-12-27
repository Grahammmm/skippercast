// AGE-3645 (Duet task Grahammmm/duet-hermes#592): the piers and boat ramps fact-checked in duet-hermes results/582 as place pages. Each keeps
// to the page standard, stays behind the public pages switch, covers no pier twice and carries no line with an end date.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {PLACE_PATHS, fishGuides, placeContent, placePage, placePoint, placesIndex} from '../server/places.ts';

const file = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), json = path => JSON.parse(file(path));
const first = json('catalog/public-places.json'), data = json('catalog/public-places-checked.json'), origin = 'https://skippercast.com';
const piers = data.pages.filter(p => p.kind === 'pier'), ramps = data.pages.filter(p => p.kind === 'ramp');
const sources = {...first.sources, ...data.sources}, all = [...first.pages, ...data.pages];
const checkedNearby = json('catalog/public-places-checked-nearby.json');
const checkedGeography = json('catalog/public-places-checked-geography.json');
const excluded = new Set(['cayucos-pier', 'crystal-pier', 'hermosa-beach-pier', 'manhattan-beach-pier']);
const text = html => html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]*>/g, ' ').replaceAll('&#39;', "'").replaceAll('&quot;', '"').replaceAll('&amp;', '&').replace(/\s+/g, ' ');
const NOW = Date.parse('2026-12-22T19:00:00Z');
const weather = {now: NOW, checked: true, modelState: 'fresh', modelAge: 4, pointName: 'Outer water', zones: ['PZZ645'], warnings: [{event: 'Gale Warning', zone: 'PZZ645'}],
  remaining: [{from: NOW, to: NOW + 7199999, day: {wind_kt: [5, 8], swell_ft: [4, 4], swell_period_s: 12, seas_ft: [5, 6]}}]};
const show = id => placeContent(placePage(id), weather, origin);

test('Avalon pier licensing does not override either marine conservation area rule', () => {
  const page = show('avalon-pier');
  const words = text(page.content);
  assert.match(words, /Green Pleasure Pier without a fishing license/);
  assert.match(words, /Casino Point.*No recreational take/);
  assert.match(words, /Lover's Cove.*Hook-and-line fishing from Cabrillo Mole only/);
  assert.match(page.content, /href="https:\/\/wildlife.ca.gov\/Conservation\/Marine\/MPAs\/Lovers-Cove"/);
  assert.match(page.content, /href="https:\/\/wildlife.ca.gov\/Conservation\/Marine\/MPAs\/Casino-Point"/);
  assert.doesNotMatch(words, /short walk away|None listed/);
});

test('Cabrillo Mole separates fishing rules from construction access', () => {
  const page = show('cabrillo-mole');
  const words = text(page.content);
  assert.match(words, /Within Lover's Cove, recreational fishing is allowed only by hook and line from Cabrillo Mole/);
  assert.match(words, /CDFW lists Cabrillo Mole as a public pier/);
  assert.match(words, /ferry terminal replacement.*check the city.s construction notices before going/i);
  assert.doesNotMatch(words + page.data, /mole stays open|Restrooms and a deli/i);
});

test('Belmont Pier treats the dated reopening notice as historical', () => {
  const page = show('belmont-pier');
  const words = text(page.content);
  assert.match(words, /February 18, 2017.*reopened.*some areas could still be restricted/);
  assert.match(words, /Check current access before traveling/);
  assert.doesNotMatch(words + page.data, /Undated notice|notice has no date|Yes, with a fee/);
});

test('unverified queenfish FAQ and citation are absent across the audited piers', () => {
  for (const id of ['cabrillo-beach-pier', 'coronado-ferry-landing-pier', 'dana-point-harbor-pier',
    'j-street-pier-chula-vista', 'long-beach-shoreline-piers', 'redondo-beach-pier', 'seal-beach-pier', 'venice-pier']) {
    const page = show(id);
    assert.doesNotMatch(page.content + page.data, /What else lives around Southern California pilings|queenfish are common|CDFW: Queenfish/i, id);
    assert.match(page.content, /not a report from this pier/, id);
  }
});

test('fact-checked access, parking and directory copy do not overstate the source', () => {
  const coronado = show('coronado-ferry-landing-pier');
  assert.equal(placePage('coronado-ferry-landing-pier').answerSource, 'cdfw-piers');
  assert.match(coronado.content, /No fishing license is needed on parts of the pier open for fishing/);
  assert.match(coronado.content, /does not list separate pier hours/);
  assert.match(coronado.content, /paid and no-charge parking, plus restrooms nearby/);
  assert.doesNotMatch(coronado.description + coronado.content + coronado.data, /disabled access/);
  const shoreline = show('long-beach-shoreline-piers');
  assert.match(shoreline.content, /CDFW lists seven public fishing piers/);
  assert.match(shoreline.content, /on parts of those piers open for fishing/);
  assert.match(shoreline.content, /North and south fishing piers/);
  assert.doesNotMatch(shoreline.description + shoreline.content + shoreline.data,
    /paid parking|roadside parking|restrooms|disabled access|We found none at an official source|GeoCoordinates/i);
  for (const id of ['redondo-beach-pier', 'cabrillo-beach-pier']) {
    const pier = show(id);
    assert.match(pier.content, /No fishing license is needed on parts of the pier open for fishing/, id);
    assert.match(pier.data, /GeoCoordinates/, id);
    assert.doesNotMatch(pier.description + pier.content + pier.data,
      /breakwater|Parking is paid|open 24 hours|overhead casting|parking structure|Dogs are not allowed/i, id);
  }
  const venice = show('venice-pier');
  const seal = show('seal-beach-pier');
  for (const pier of [venice, seal]) {
    assert.match(pier.content, /No fishing license is needed on parts of the pier open for fishing/);
    assert.match(pier.data, /GeoCoordinates/);
    assert.doesNotMatch(pier.content + pier.data, /Restrooms and disabled access/);
  }
  assert.doesNotMatch(venice.description + venice.content + venice.data, /pier is open|repair work|parking|lot is paid/i);
  assert.match(seal.content, /Lifeguards may limit or stop fishing/);
  assert.match(seal.content, /Beach lots at 1st, 8th and 10th streets/);
  const dana = show('dana-point-harbor-pier');
  assert.doesNotMatch(dana.description + dana.content + dana.data, /Baby Beach|Where do you park|disabled access|quarter mile|harbor says so too/);
  assert.match(dana.content, /when it is open for fishing/);
  assert.match(dana.content, /Dana Point State Marine Conservation Area: about 0\.2 mi away/);
  assert.match(dana.data, /GeoCoordinates/);
  const oceanside = show('oceanside-pier');
  assert.doesNotMatch(oceanside.content + oceanside.data, /On the street and in lots nearby/);
  assert.doesNotMatch(oceanside.description, /closed far end|nearby protected areas/);
  assert.match(oceanside.content, /No overhead casting/);
  const crabRule = /prohibits taking or keeping Dungeness crab from San Francisco Bay or San Pablo Bay year-round/;
  for (const id of ['oyster-point-ramp', 'coyote-point-ramp', 'encinal-boat-ramp']) {
    const ramp = show(id);
    assert.match(ramp.content, crabRule, id);
    assert.match(ramp.content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Fishing-Map\/SF-Bay"/, id);
  }
  assert.match(show('oyster-point-ramp').data, crabRule);
  const coyote = show('coyote-point-ramp');
  assert.match(text(coyote.content), /\$6 to launch, plus its standard \$6 park vehicle entry fee/);
  assert.doesNotMatch(text(coyote.content), /Boarding floats\s*16/);
  const encinal = text(show('encinal-boat-ramp').content);
  assert.match(encinal, /parking at no charge from two hours before sunrise to two hours after sunset/);
  assert.match(encinal, /Overnight parking is not allowed/);
  assert.match(encinal, /Parking hours are not ramp hours/);
  assert.match(encinal, /Check with the City of Alameda for current ramp hours and any launch fee/);
  const ventura = show('ventura-pier');
  assert.doesNotMatch(ventura.content + ventura.data, /Restrooms and disabled access at the pier/);
  const jStreet = show('j-street-pier-chula-vista');
  assert.doesNotMatch(jStreet.content + jStreet.data, /queenfish/);
  assert.match(jStreet.content, /Harbor Park/);
  const simeon = show('san-simeon-pier');
  assert.match(simeon.content, /no separate pier schedule/);
  assert.match(text(simeon.content), /December 26, 2026.*pier and the lower parking lot.*high surf/);
  assert.doesNotMatch(simeon.content + simeon.data, /1:36 a\.m\.|Plan on daylight only/);
  assert.match(text(placesIndex().content), /High-surf closure reported Dec 26, 2026; check access/);
  assert.doesNotMatch(simeon.content + simeon.data, /including the pier, operating hours/);
  const avila = show('avila-pier');
  assert.match(avila.content, /did not confirm which sections/);
  assert.doesNotMatch(avila.content + avila.data, /harbor district pages we read on December 22/);
  const arena = placeContent(placePage('point-arena-pier'), null, origin, Date.parse('2026-12-26T19:00:00Z'));
  assert.match(arena.content, /were closed from the evening of December 23 through the weekend/);
  assert.doesNotMatch(arena.content + arena.data, /describes the pier as open|no fee posted/);
  const ramp = show('channel-islands-harbor-ramp');
  assert.match(ramp.content, /\$17 for day use or \$24 overnight for unoccupied vehicles only/);
  assert.doesNotMatch(ramp.content + ramp.data, /Launch fee|can shoal fast/);
  assert.match(ramp.content, /Anacapa Island Federal Marine Reserve<\/li>/);
  assert.doesNotMatch(ramp.content + ramp.data, /Approximate position|GeoCoordinates|mi away/);
  assert.match(arena.data, /qualifying public pier that are open for fishing/);
  const index = placesIndex();
  assert.match(index.content, /This directory lists 101 selected/);
  assert.doesNotMatch(index.content, /California has 101|Closed in November|Closed in the latest report found|Closed until further notice|Areas follow the CDFW/);
  for (const name of ['Avalon Pier', 'Cabrillo Mole']) assert.match(index.content, new RegExp(`${name}[^\\n]*Los Angeles County \\(Catalina Island\\)`));
});

test('unverified nearby distances are omitted without dropping confirmed links or distances', () => {
  const nearby = id => /<h2>Other places nearby<\/h2><ul>(.*?)<\/ul>/.exec(show(id).content)[1];
  assert.match(nearby('goleta-pier'), /href="\/places\/el-capitan-state-beach">[^<]+<\/a><\/li>/);
  assert.match(nearby('goleta-pier'), /<\/a>: [\d.]+ mi<\/li>/);
  assert.match(nearby('samoa-boat-ramp'), /href="\/places\/trinidad-harbor">[^<]+<\/a><\/li>/);
  assert.doesNotMatch(nearby('samoa-boat-ramp'), /<\/a>:/);
  assert.match(nearby('point-arena-pier'), /href="\/places\/manchester-state-park">[^<]+<\/a><\/li>/);
  assert.match(nearby('point-arena-pier'), /href="\/places\/greenwood-state-beach">[^<]+<\/a>: 15 mi/);
  assert.match(nearby('ventura-harbor-ramp'), /href="\/places\/channel-islands-harbor-ramp">[^<]+<\/a><\/li>/);
});

test('every checked page meets the page standard, and no title or address repeats across all place pages', () => {
  const pages = all.map(p => show(p.id));
  assert.equal(new Set(pages.map(p => p.title)).size, all.length);
  assert.equal(new Set(pages.map(p => p.path)).size, all.length);
  assert.deepEqual(PLACE_PATHS, ['/places', ...pages.filter(p => !excluded.has(p.path.slice('/places/'.length))).map(p => p.path)]);
  for (const {id} of data.pages) {
    const page = placePage(id), {title, description, content, data: schema, path} = show(id), words = text(content);
    assert.equal(path, `/places/${id}`);
    assert.ok(title.length <= 60, title); assert.ok(description.length <= 155, `${id}: ${description.length}`);
    assert.ok(page.answer.split(/\s+/).length <= 60, id);
    assert.equal(content.match(/<h1>/g).length, 1); assert.equal(content.match(/class="button"/g).length, 1, id);
    assert.doesNotMatch(words, /\bfree\b|guarantee|safe to|all.clear|hotspot|you will catch|undefined/i, id);
    for (const block of schema.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)) for (const item of JSON.parse(block[1]).mainEntity ?? []) assert.ok(words.includes(item.name) && words.includes(item.acceptedAnswer.text), `${id}: ${item.name}`);
    for (const key of [page.answerSource, ...page.facts.map(f => f[2]), ...page.qa.map(q => q[2])]) {
      assert.ok(sources[key]?.url.startsWith('https://') && /^2026-12-\d\d$/.test(sources[key].checked), `${id}: ${key}`);
      assert.ok(content.includes(sources[key].url.replaceAll('&', '&amp;')), `${id} shows ${key}`);
    }
    for (const [, answer, key] of page.qa) if (/license[^.]*\b16\b|\b16\b[^.]*license/.test(answer)) assert.equal(key, 'cdfw-license', id);
    assert.ok(fishGuides(page).length >= 2, id);
  }
});

test('every link on a checked page goes to a page that exists', () => {
  const ports = new Set(json('catalog/home-ports.json').ports.map(p => p.id)), fish = {...json('catalog/advisor/species-pages.json').species, ...json('catalog/advisor/species-guides.json').species};
  for (const {id} of data.pages) for (const [, href] of show(id).content.matchAll(/href="(\/[^"]*)"/g)) {
    const [, kind, key] = /^\/(places|ports|species)\/([a-z0-9-]+)$/.exec(href) ?? [];
    if (kind) assert.ok(kind === 'places' ? placePage(key) : kind === 'ports' ? ports.has(key) : fish[key], `${id}: ${href}`);
    else assert.match(href, /^\/(places|ports|species|\?view=places|\?place=[a-z-]+&amp;view=port)$/, `${id}: ${href}`);
  }
});

test('one page per pier: no second page for a pier on main, and the index links each covered pier to its page', () => {
  const refs = all.flatMap(p => [...p.ref ? [p.ref] : [], ...p.members ?? []]), {content} = placesIndex(), listed = new Map(first.piers.map(p => [p[0], p]));
  assert.equal(new Set(refs).size, refs.length);
  for (const p of piers) for (const ref of p.members ?? [p.ref]) {
    assert.ok(listed.has(ref) && !listed.get(ref)[4], `${p.id}: ${ref} is on the state list and not closed there`);
    const name = listed.get(ref)[1].replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
    assert.ok(content.includes(`href="/places/${p.id}">${name}</a>`), `${p.id}: ${name}`);
  }
  assert.match(text(content), /Ventura Pier · Ventura County · State Parks reports a closure from just beyond Beach House Fish to the pier end/);
});

test('the pages held back by the fact check are not here', () => {
  const held = ['Ferry Point Pier', 'Redwood City Pier', 'McNears Beach County Park Pier', 'Paradise Beach County Park Pier', 'Acqua Hotel Pier', 'Adorni Center Pier', 'Anchor Memorial Park Pier', 'Benicia Point Fishing Pier', 'Elephant Rock Pier',
    'John J Sheridan Pier', 'San Antonio Pier', 'Shollenberger Pier', 'Union Point Park Pier', 'Vallejo Launch Ramp Fishing Pier', "Veteran's Pier", 'Webster St. (Jack London) Pier'];
  const ref = new Map(first.piers.map(p => [p[1], p[0]])), covered = new Set(piers.flatMap(p => p.members ?? [p.ref]));
  for (const name of held) assert.ok(ref.has(name) && !covered.has(ref.get(name)), name);
});

test('nothing here ends on a known date: no king tide closure, bar rule or crab trap ban to go stale', () => {
  assert.doesNotMatch(JSON.stringify(data.pages), /king tide|december 29|january 2\b|crab trap|domoic|until (?:january|early|spring|summer)|(?:through|until) [a-z]+ \d{1,2}, 202[67]/i);
  // A closure or a status without an end date says when it was read, or that its source has no date.
  assert.match(placePage('ventura-pier').answer, /when checked December 22, 2026/);
  assert.match(placePage('venice-pier').answer, /Check city notices and posted signs before visiting/);
  assert.match(placePage('point-arena-pier').answer, /^On December 26, 2026,/);
});

test('a page for several piers shows no single position, and the bay pages show no ocean forecast or marine zone', () => {
  for (const p of data.pages) {
    const {content, data: schema} = show(p.id), words = text(content), group = Boolean(p.members || p.several);
    const located = checkedGeography[p.id]?.position === true;
    assert.equal(/Approximate position/.test(words), located, p.id); assert.equal(/"@type":"Place"/.test(schema), located, p.id);
    assert.equal(/from the closest of these (piers|ramps)/.exec(words)?.[1], group && checkedGeography[p.id]?.areas ? `${p.kind}s` : undefined, p.id);
    assert.equal(/5–8 kt/.test(words), !p.bay, p.id); assert.equal(/Gale Warning/.test(words), !p.bay, p.id);
    if (p.bay) { assert.match(words, /Not on this page\. Our forecasts are for the open ocean/, p.id); assert.match(content, /href="\/\?view=places"/); assert.doesNotMatch(content, /place=pillar-point|\/ports\/pillar-point/, p.id); }
  }
  for (const id of ['coronado-ferry-landing-pier', 'j-street-pier-chula-vista']) assert.match(text(show(id).content), /forecast on this page is for the open ocean, not the bay/, id);
});

test('rendered positions and protected-area labels require exact geography evidence', () => {
  let positions = 0, labels = 0;
  for (const path of PLACE_PATHS.slice(1)) {
    const id = path.split('/').at(-1), {content, data: schema} = show(id), review = checkedGeography[id];
    const position = content.includes('<dt>Approximate position</dt>');
    assert.equal(position, review?.position === true, id);
    assert.equal(schema.includes('GeoCoordinates'), position, id);
    if (position) positions++;
    const list = /<h2>Which protected areas[^<]*<\/h2>\s*<ul>(.*?)<\/ul>/.exec(content)[1];
    const items = [...list.matchAll(/<li>(.*?)<\/li>/g)];
    assert.equal(items.length, 3, id);
    const withLabel = items.filter(([, item]) => /: (?:about [\d.]+ mi away|the place is inside it|at its edge)$/.test(item));
    assert.equal(withLabel.length, Object.keys(review?.areas ?? {}).length, id);
    labels += withLabel.length;
  }
  assert.equal(positions, 51);
  assert.equal(labels, 153);
  const pier = placePage('goleta-pier');
  const changed = placeContent({...pier, point: [pier.point[0] + 0.001, pier.point[1]]}, null, origin);
  assert.doesNotMatch(changed.content + changed.data, /Approximate position|GeoCoordinates|to the mapped boundary/);
  assert.match(changed.content, /Goleta Slough State Marine Conservation Area<\/li>/);
});

test('a page for several piers or ramps is measured from the closest one, on its own list and on other pages', () => {
  const points = json('tests/fixtures/checked-pier-positions.json'), ramps = json('tests/fixtures/checked-ramp-positions.json'), grouped = p => Boolean(p.members || p.several), groups = data.pages.filter(grouped), pages = new Map(all.map(p => [p.id, placePage(p.id)]));
  const miles = (a, b) => Math.hypot((a[0] - b[0]) * 69.05, (a[1] - b[1]) * 69.17 * Math.cos((a[0] + b[0]) * Math.PI / 360));
  const of = p => p.members ? p.members.map(ref => points[ref]) : p.several ? ramps[p.id] : [placePoint(p)], closest = (a, b) => Math.min(...of(a).flatMap(x => of(b).map(y => miles(x, y))));
  assert.ok(groups.length >= 8);
  for (const p of groups) assert.deepEqual(p.member_points, of(p), p.id);
  // The Alameda piers run from Emeryville to Dumbarton, about 24 miles: one of them cannot stand for the rest.
  const [alameda] = groups.filter(p => p.id === 'alameda-county-piers'), spread = Math.max(...of(alameda).map(y => miles(of(alameda)[0], y)));
  assert.ok(spread > 20, `${spread}`);
  let group = 0, single = 0, publicLabels = 0;
  for (const p of all) {
    const {content} = show(p.id), list = /<h2>Other places nearby<\/h2><ul>(.*?)<\/ul>/s.exec(content)[1], rows = [...list.matchAll(/href="\/places\/([a-z0-9-]+)">[^<]*<\/a>(?:: (next to it|[\d.]+ mi))?<\/li>/g)];
    const wanted = all.filter(o => o.id !== p.id && !excluded.has(o.id)).map(o => closest(p, o)).sort((a, b) => a - b);
    assert.equal(rows.length, 5, p.id);
    rows.forEach(([, id, said], i) => {
      const d = closest(p, pages.get(id)); assert.ok(Math.abs(d - wanted[i]) < 1e-6, `${p.id}: ${id} is not number ${i + 1}`);
      const label = d < 0.1 ? 'next to it' : `${d < 10 ? d.toFixed(1) : Math.round(d)} mi`;
      assert.equal(said, checkedNearby[p.id]?.[id] === label ? label : undefined, `${p.id}: ${id}`);
      if (said === undefined) return;
      if (!excluded.has(p.id)) publicLabels++;
      if (grouped(p)) group++; else if (grouped(pages.get(id))) single++;
    });
    assert.equal(/measured from the closest one/.test(content), rows.some(([, id, said]) => said && (grouped(p) || grouped(pages.get(id)))), p.id);
  }
  assert.ok(group > 0 && single > 0, 'both directions are covered');
  assert.equal(publicLabels, Object.values(checkedNearby).reduce((n, links) => n + Object.keys(links).length, 0));
});

test('a group missing member coordinates does not show distances based on its first member', () => {
  const page = {...placePage('alameda-county-piers'), member_points: undefined};
  assert.doesNotMatch(placeContent(page, weather, origin).content, /Other places nearby|measured from the closest one/);
});

test('Point Arena retains the dated closure without presenting regional surfperch timing as local', () => {
  const page = show('point-arena-pier');
  assert.match(text(page.content), /On December 26, 2026, the city’s notice/);
  assert.doesNotMatch(page.content + page.data, /When are surfperch around Point Arena|October to June/);
});

test('Point Arena Pier uses the water and marine zone it stands on', async () => {
  const {portWeather} = await import('../server/advisor/pages/port-weather.ts'), page = placePage('point-arena-pier');
  const w = await portWeather(json(`regions/${page.region}/region.json`), page.port, '2026-12-22', NOW, {feeds: async () => null}, page.point_id);
  assert.deepEqual([w.forecastZone, w.pointName], ['PZZ540', 'Point Arena south outer coast']);
  assert.match(text(show('point-arena-pier').content), /Mendocino coast ·.*NWS San Francisco Bay Area|Mendocino coast ·.*NWS Eureka/);
});

test('each checked page lists its nearest protected areas at the published distances, from the closest pier or ramp it covers', () => {
  const areas = new Map(), add = path => { for (const f of json(path).features) areas.set(f.properties.FULLNAME, f.geometry); };
  for (const dir of ['dist/data', ...readdirSync(new URL('../dist/regions', import.meta.url)).map(d => `dist/regions/${d}`)]) if (existsSync(new URL(`../${dir}/protected-areas.geojson`, import.meta.url))) add(`${dir}/protected-areas.geojson`);
  for (const name of ['bodega-marin', 'north-coast', 'san-francisco-bay']) add(`tests/fixtures/${name}-protected-areas.geojson`);
  const points = json('tests/fixtures/checked-pier-positions.json'), launches = json('tests/fixtures/checked-ramp-positions.json');
  for (const p of data.pages) {
    const at = launches[p.id] ?? (p.members ?? [p.ref]).map(ref => points[ref]), listed = new Map(data.protected_areas[p.id]), farthest = Math.max(...listed.values());
    assert.deepEqual(p.point, at[0], p.id); assert.equal(listed.size, 3);
    for (const [name, geometry] of areas) {
      let best = Infinity;
      for (const [lat, lon] of at) {
        const k = Math.cos(lat * Math.PI / 180); let inside = false, nearest = Infinity;
        for (const poly of geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates) for (const ring of poly) for (let i = 1; i < ring.length; i++) {
          const [a, b] = [ring[i - 1], ring[i]], ax = (a[0] - lon) * k, ay = a[1] - lat, dx = (b[0] - a[0]) * k, dy = b[1] - a[1], n = dx * dx + dy * dy;
          if ((a[1] > lat) !== (b[1] > lat) && lon < (b[0] - a[0]) * (lat - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
          const t = n ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / n)) : 0;
          nearest = Math.min(nearest, Math.hypot(ax + t * dx, ay + t * dy) * 69.1);
        }
        best = Math.min(best, inside ? 0 : nearest);
      }
      if (listed.has(name)) assert.ok(Math.abs(listed.get(name) - best) <= 0.06, `${p.id} · ${name}: ${listed.get(name)} vs ${best}`);
      else assert.ok(best >= farthest - 0.06, `${p.id} leaves out ${name} at ${best}`);
    }
  }
});

test('the ramps: held drafts stay out, none repeats a launch on main, and each is listed with its port or county on /places', () => {
  assert.equal(ramps.length, 15);
  const words = JSON.stringify(ramps);
  for (const held of ['Berkeley', 'Loch Lomond', 'Noyo', 'Richmond', 'Cabrillo Beach', 'Crescent City', 'Doran', 'Westside', 'Monterey', 'Morro Bay', 'Moss Landing', 'Oceanside', 'Pillar Point', 'Santa Barbara'])
    assert.ok(!ramps.some(p => p.name.includes(held)), held);
  const {content} = placesIndex();
  for (const p of ramps) { assert.ok(content.includes(`href="/places/${p.id}"`), p.id); assert.match(text(show(p.id).content), /License Required from age 16/, p.id); }
  assert.doesNotMatch(words, /https?:/);
});

test('a ramp page says what is closed: Davies in Long Beach and the Oyster Point fuel dock', () => {
  assert.match(placePage('long-beach-boat-ramps').answer, /Davies was closed for rebuilding when checked December 22, 2026/);
  const longBeach = show('long-beach-boat-ramps'), words = text(longBeach.content);
  assert.match(words, /early 2027 as its expected reopening, not a confirmed date/);
  assert.match(words, /South Shore Near the Queen Mary\. Open 24 hours with overnight parking/);
  assert.match(words, /Marine Stadium 8 a\.m\. to dusk for vessels up to 23 feet/);
  assert.match(longBeach.data, /permitted events may close the ramp and parking lot/);
  assert.doesNotMatch(longBeach.description + words + longBeach.data,
    /590 Queensway|5255 Paoli|5300 E\. Ocean|1 S\. Granada|dangerous wreck|Fuel and bait/i);
  assert.match(text(show('oyster-point-ramp').content), /Fuel None: a harbor notice closed the fuel dock on April 2, 2019/);
});

test('Santa Cruz Harbor shows verified payment details, not unconfirmed fuel hours or entrance advice', () => {
  const page = show('santa-cruz-harbor-ramp');
  assert.match(text(page.content), /\$18 the same day, \$20 if you pay within 7 days after/);
  assert.match(text(page.content), /Use ParkMobile or pay at the harbor office during office hours \(9 a\.m\. to 5 p\.m\.\)/);
  assert.match(text(page.content), /Fuel Gas and diesel/);
  assert.doesNotMatch(page.title + page.description + page.content + page.data,
    /fuel hours|open 7 days|4 p.m. on weekdays|entrance|shoals heavily|channel 16|lnm11502026/i);
});

test('Mission Bay separates park hours from launch hours and omits unsupported visitor advice', () => {
  const page = show('mission-bay-boat-ramps');
  const words = text(page.content);
  assert.match(words, /2900 Ingraham Street, at Vacation Road/);
  assert.match(words, /404 Sea World Drive/);
  assert.match(words, /South Shores park hours 4 a\.m\. to 2 a\.m\./);
  assert.match(page.data, /south side of Ski Beach/);
  assert.match(words, /launch hours may be restricted/);
  assert.doesNotMatch(page.description + words + page.data,
    /Ski Beach parking No charge|fills early|72 hours|Dana Landing|heavy surge|entrance swell|Is there a launch fee/i);
});

test('Shelter Island shows verified ramp logistics without fuel or navigation advice', () => {
  const page = show('shelter-island-ramp');
  const words = text(page.content);
  assert.match(words, /Launch fee No charge/);
  assert.match(words, /2210 Shelter Island Drive, San Diego/);
  assert.match(words, /lot beside the ramp is for vehicles with trailers only/);
  assert.match(words, /lists restrooms beside the ramp/);
  assert.match(page.data, /California State Parks lists the launch at 2210 Shelter Island Drive/);
  assert.doesNotMatch(page.description + words + page.data,
    /closest port ramp|about 3 miles|bait barges|fuel docks|fuel hours|kelp beds|stay well offshore/i);
});

test('San Diego Bay ramp group uses verified landmarks and keeps the speed limit scoped', () => {
  const page = show('san-diego-bay-boat-ramps');
  const words = text(page.content);
  assert.match(words, /J Street Marina Park off the J Street exit from I-5/);
  assert.match(words, /National City Beside Pepper Park/);
  assert.match(words, /1845 Strand Way, Coronado/);
  assert.match(words, /Launch fee No charge at any of the three/);
  assert.match(words, /shoals next to the Chula Vista ramp and shallow areas just outside Glorietta Bay/);
  assert.match(words, /on open water/);
  assert.match(page.data, /5 mph limit from the ramp to the main channel/);
  assert.doesNotMatch(page.description + words + page.data,
    /3299 Tidelands|Foot of Marina Way|stay well offshore|kelp between Point Loma|open at 7 a\.m\./i);
});

test('Marina del Rey distinguishes ramp parking and pump-out from off-site fuel and bait', () => {
  const page = show('marina-del-rey-ramp');
  const words = text(page.content);
  assert.match(words, /13477 Fiji Way, Marina del Rey, at Basin H/);
  assert.match(words, /\$15 for 24 hours, launch and parking/);
  assert.match(words, /use the entrance pay station/);
  assert.match(words, /Ramp pump-out The county lists it as closed through the end of the dock project/);
  assert.match(words, /fuel and live bait at Del Rey Landing, 13800 Bora Bora Way/);
  assert.match(page.data, /Keep the trailer attached to the tow vehicle/);
  assert.doesNotMatch(page.description + words + page.data, /Light 4|shoal in the (entrance )?channel|1\.5 blocks/i);
});

test('Ventura Harbor distinguishes normal hours, a past closure and the calendar-day parking rate', () => {
  const page = show('ventura-harbor-ramp');
  const words = text(page.content);
  assert.match(words, /Normal ramp hours 24 hours/);
  assert.match(words, /Trailer parking day pass \$10 per calendar day/);
  assert.match(words, /restricted access to emergency vessel retrieval from November 24 to 27, 2026/);
  assert.match(page.data, /Register your license plate at the payment machine/);
  assert.doesNotMatch(page.description + words + page.data,
    /no launch fee|launch fee none|up to \$10 a day|growing shoals|private danger buoys|dbw-ventura-fuel/i);
});

test('Newport Dunes separates seasonal launch fees from the estimate to the breakwater', () => {
  const page = show('newport-dunes-ramp'), words = text(page.content);
  assert.match(words, /1131 Back Bay Drive, Newport Beach/);
  assert.match(words, /October to April \$10 Monday to Thursday, \$15 Friday to Sunday/);
  assert.match(words, /May to September \$15 Monday to Thursday, \$20 Friday to Sunday/);
  assert.match(words, /estimates about 40 minutes to the breakwater/);
  assert.match(page.data, /5 mph no-wake limit through Newport Harbor to the breakwater/);
  assert.doesNotMatch(page.description + words + page.data, /run to the ocean|extremely shallow|729-3863|fuel docks/i);
});

test('Embarcadero distinguishes park hours and holiday parking from pier access', () => {
  const page = show('embarcadero-pier-san-diego'), words = text(page.content);
  assert.match(words, /200 Marina Park Way/);
  assert.match(words, /Park hours 6 a\.m\. to 10:30 p\.m\./);
  assert.match(words, /10 a\.m\. to 8 p\.m\. daily, except holidays/);
  assert.match(words, /Check posted signs for pier access/);
  assert.match(words, /California does not require a license on parts of a qualifying public pier that are open for fishing/);
  assert.doesNotMatch(words + page.data, /Until 10:30 p\.m\./);
});

test('Dana Point Harbor shows verified access and scopes the no-wake limit to protected waters', () => {
  const page = show('dana-point-harbor-ramp'), words = text(page.content);
  assert.match(words, /State Parks lists the ramp on Embarcadero Place in Dana Point/);
  assert.match(words, /lists six launch lanes and 24-hour ramp access daily/);
  assert.match(words, /\$15 per vehicle with a trailer/);
  assert.match(words, /Ramp hours do not establish parking hours/);
  assert.match(words, /wider than 10 feet to call Embarcadero Marina at \(949\) 496-6177/);
  assert.match(page.data, /5 mph no-wake limit in the protected waters of Dana Point Harbor/);
  assert.doesNotMatch(page.description + words + page.data, /breakwater|300 yards|fuel dock/i);
});

test('Sunset Aquatic shows verified parking and facility details without route advice', () => {
  const page = show('sunset-aquatic-ramp'), words = text(page.content);
  assert.match(words, /Edinger Avenue, Huntington Beach/);
  assert.match(words, /Fee \$10, with 24 hours of parking Trailer spaces 187 Boarding floats 2 Restrooms Yes/);
  assert.match(words, /recommends visiting the facility first/);
  assert.doesNotMatch(page.description + words + page.data, /2901|592-2833|Anaheim Bay|way to the ocean|call first/i);
});

test('Alameda County keeps verified pier details and cites the Bay-specific fishing rules', () => {
  const page = show('alameda-county-piers'), words = text(page.content);
  assert.match(words, /foot of Powell Street in Emeryville Marina/);
  assert.match(words, /park is wheelchair accessible/);
  assert.match(words, /prohibits taking or keeping Dungeness crab from San Francisco Bay or San Pablo Bay year-round/);
  assert.match(page.data, /current surfperch season dates and the separate shiner perch limit/);
  assert.match(page.content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Fishing-Map\/SF-Bay"/);
  assert.doesNotMatch(page.description + words + page.data, /five public piers|close at night|\$40 a vehicle|portable restrooms|fish cleaning station|Oak Street side|report card to fish/i);
});

test('grouped Bay pier guides retain sourced details without promising access or local catch rules', () => {
  const cases = [
    ['san-francisco-piers', /end of Broadway at Pier 7/, /ten public piers|Warming Hut|open at night/i],
    ['contra-costa-piers', /Accessible restrooms, a paved path and picnic tables/, /park shuttle|close early|38 spaces/i],
    ['solano-piers', /About 100 feet long, next to the boat launch/, /sunrise to sunset|need a report card to fish for one|west of the Carquinez Bridge/i],
  ];
  for (const [id, retained, omitted] of cases) {
    const page = show(id), words = text(page.content);
    assert.match(words, retained, id);
    assert.doesNotMatch(page.description + words + page.data, omitted, id);
    assert.match(page.content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Fishing-Map\/SF-Bay"/, id);
    if (id === 'solano-piers') assert.doesNotMatch(words, /prohibits taking or keeping Dungeness crab/);
    else assert.match(words, /prohibits taking or keeping Dungeness crab from San Francisco Bay or San Pablo Bay year-round/);
  }
});

test('Newport and Balboa distinguish posted fishing restrictions from fixed pier hours', () => {
  for (const id of ['newport-pier', 'balboa-pier']) {
    const page = show(id), words = text(page.content);
    assert.match(words, /two fishing lines or pieces of tackle at a time/, id);
    assert.match(words, /metal or mineral weights or sinkers over your head or shoulders/, id);
    assert.match(words, /city can post closures or restrict fishing/, id);
    assert.doesNotMatch(page.description + words + page.data, /paid parking|pay station|listed by the state|ten p\.m\.|six a\.m\.|You can fish from .* without a license/i, id);
  }
});

test('Port San Luis shows audited launch guidance, not the planner facility inventory', () => {
  const page = show('port-san-luis-launch'), words = text(page.content);
  assert.match(words, /launching ramp and a mobile hoist/);
  assert.match(words, /heavy swell to the anchorages/);
  assert.match(words, /ramp at Olde Port Beach/);
  assert.doesNotMatch(page.description + words + page.data, /3950 Avila|trailer spaces|boarding floats|valet launch|diesel fuel|regulated bar/i);
});

test('Olde Port Beach renders verified launch rules without inferring hours or an address', () => {
  const page = show('olde-port-beach'), words = text(page.content);
  assert.match(words, /launch ramp at Olde Port Beach/);
  assert.match(words, /Boat loading and unloading only/);
  assert.match(words, /swim zones marked by white buoys/);
  assert.match(page.data, /generally need a California sport fishing license/);
  assert.doesNotMatch(page.description + words + page.data, /6520 Avila|posted hours|less than a mile|open to weather from the south/i);
});

test('Morro Bay separates launch fees, parking, ramp hours and the bar warning', () => {
  const page = show('morro-bay-launch-ramp'), words = text(page.content);
  assert.match(words, /The city does not charge to launch a boat/);
  assert.match(words, /\$12 for a trailer stall or \$5 for a single stall for 24 hours/);
  assert.match(words, /Confirm ramp hours with the Harbor Department at \(805\) 772-6254/);
  assert.match(words, /on VHF channel 16.*An unlit warning light does not mean the bar is safe/);
  assert.match(words, /Recreational fishing in the management area is limited to finfish north of 35° 19\.700′ N/);
  assert.match(words, /Trailer spaces 42 Boarding floats 2/);
  assert.doesNotMatch(page.description + words + page.data, /22A|South of that line nothing may be taken/i);
});

test('crab guidance links to current rules rather than promising a trap reopening date', () => {
  for (const id of ['mackerricher-state-park', 'sonoma-coast-state-park']) {
    const page = show(id);
    assert.match(text(page.content), /Check rules:/, id);
    assert.match(page.content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Inseason"/, id);
    assert.doesNotMatch(page.content + page.data, /January 2, 2027|8:01 a\.m\.|banned statewide/i, id);
  }
});

test('Humboldt guides link to current crab health notices instead of restating the December closure', () => {
  for (const id of ['trinidad-harbor', 'sue-meg-state-park', 'trinidad-state-beach']) {
    const page = show(id);
    assert.match(text(page.content), /Check rules: confirm whether a health closure applies/, id);
    assert.match(page.content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Inseason"/, id);
    assert.doesNotMatch(page.content + page.data, /December 14|take and possession closed off this coast|crab closure/i, id);
  }
});

test('Navarro Beach separates the estuary rule from current season and low-flow status', () => {
  const page = show('navarro-beach');
  assert.match(text(page.content), /allows fishing only for salmonids by hook and line/);
  assert.match(text(page.content), /Check rules: low flow can close the Navarro River/);
  assert.match(page.content, /href="https:\/\/www\.wildlife\.ca\.gov\/Fishing\/Inland\/Low-Flow"/);
  assert.match(page.content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Inland\/Regulations"/);
  assert.doesNotMatch(page.content + page.data, /through March 31|salmon fishing is closed|wild steelhead must be released/i);
});

test('Manchester and Gualala guides scope freshwater rules to the right reaches', () => {
  for (const [id, reach] of [
    ['manchester-state-park', /Brush Creek below Lawson Bridge and Alder Creek below Tramway Gulch/],
    ['gualala-point-regional-park', /Gualala River main stem below the confluence of Wheatfield Fork and South Fork/],
  ]) {
    const page = show(id);
    assert.match(text(page.content), reach, id);
    assert.match(page.content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Inland\/Regulations"/, id);
    assert.match(page.content, /href="https:\/\/www\.wildlife\.ca\.gov\/Fishing\/Inland\/Low-Flow"/, id);
    assert.doesNotMatch(page.content + page.data, /through March 31|barbless hooks may be used from November 1/i, id);
  }
  const manchester = text(show('manchester-state-park').content);
  assert.match(manchester, /Ocean surf fishing and creek fishing follow different rules/);
  assert.match(manchester, /State Parks allows dogs in the campground, not on the beach or trails/);
  assert.match(manchester, /Check the current low-flow notice even during the regular season/);
});

test('wharf guides distinguish license rules from current access', () => {
  const capitola = show('capitola-wharf');
  const santaCruz = show('santa-cruz-wharf');
  for (const page of [capitola, santaCruz]) {
    assert.match(text(page.content), /Not needed when fishing is allowed from this CDFW-listed public pier/);
  }
  assert.match(text(capitola.content), /Municipal Code section 12\.48\.040 prohibits overhead casting/);
  assert.match(text(capitola.content), /reported it open on December 18, 2026, but that notice does not establish today’s access/);
  assert.match(capitola.content, /href="https:\/\/www\.cityofcapitola\.gov\/1097\/2026-City-Oceanfront-Updates"/);
  assert.match(text(santaCruz.content), /does not confirm that every part of the wharf is open/);
  assert.doesNotMatch(capitola.content + capitola.data, /intermittently through December 25/);
  assert.doesNotMatch(santaCruz.content + santaCruz.data, /5 a\.m\. to 2 a\.m\.|winter rate|831-420-5725|200 feet/i);
});

test('Pismo separates the overnight parking pass from pier access', () => {
  const words = text(show('pismo-beach-pier').content);
  assert.match(words, /No fishing license is needed when fishing is allowed from this CDFW-listed public pier/);
  assert.match(words, /11 p\.m\. to 4 a\.m\..*1000 Bello Street/);
  assert.match(words, /The parking pass does not establish pier hours/);
  assert.match(words, /November 25 and 26, 2026.*do not establish current access/);
});

test('North T-Pier scopes the finfish exception and leaves neighboring locations to the map', () => {
  const words = text(show('morro-bay-north-t-pier').content);
  assert.match(words, /recreational finfish take only north of 35° 19\.700′ N/);
  assert.match(words, /The public-pier license exception does not change what you may take/);
  assert.match(words, /Do not take crab or clams from this pier/);
  assert.doesNotMatch(words, /look rougher|Both stand in the same protected area/);
});

test('Stearns Wharf separates parking hours from fishing access', () => {
  const words = text(show('stearns-wharf').content);
  assert.match(words, /CDFW lists Stearns Wharf as a public fishing pier/);
  assert.match(words, /8 a\.m\. to 10 p\.m\..*parking hours do not establish fishing hours/);
  assert.match(words, /90 minutes at no charge, then \$4 per hour or part of an hour, up to \$40/);
  assert.match(words, /wharf’s end.*posted restrictions/);
});

test('Shelter Island separates park hours and open-water forecasts from pier access', () => {
  const words = text(show('shelter-island-pier').content);
  assert.match(words, /CDFW lists Shelter Island Pier as a public fishing pier/);
  assert.match(words, /The Port posts park hours of 6 a\.m\. to 10:30 p\.m\./);
  assert.match(words, /Paid parking at Port meters from 8 a\.m\. to 6 p\.m\. daily, except holidays/);
  assert.match(words, /does not list separate pier hours/);
  assert.match(words, /forecast is for open water, not conditions at the pier/);
  assert.doesNotMatch(words, /Until 10:30 p\.m\.|look rougher/);
});

test('Santa Monica distinguishes pier access from bridge and parking access', () => {
  const page = show('santa-monica-pier'), words = text(page.content);
  assert.match(words, /CDFW-listed public pier/);
  assert.match(words, /6 a\.m\. to 10 p\.m\. daily/);
  assert.match(words, /July 20, 2026.*remained open.*Check the city’s bridge updates/);
  assert.match(words, /Lot 1 North at 1550 Appian Way/);
  assert.match(page.content, /https:\/\/www\.santamonica\.gov\/programs\/pier-bridge-improvements/);
  assert.doesNotMatch(words, /stays open while its bridge is being replaced/);
});

test('Santa Barbara separates overnight parking from ramp access and itemizes fees', () => {
  const words = text(show('santa-barbara-harbor-ramp').content);
  assert.match(words, /parking exception does not establish ramp hours/);
  assert.match(words, /yellow diamond stalls.*\$3\.50 an hour.*\$8 per 24 hours/);
  assert.match(words, /towing vehicle is charged separately.*\$3\.50 an hour.*\$20 per 24 hours/);
  assert.match(words, /\$1 per five minutes/);
  assert.doesNotMatch(words, /rather than a separate launch fee/);
});

test('San Clemente distinguishes posted access hours from the fishing license exception', () => {
  const words = text(show('san-clemente-pier').content);
  assert.match(words, /No fishing license is needed when fishing is allowed from this CDFW-listed public pier/);
  assert.match(words, /pier hours of 4 a\.m\. to midnight and beach hours of 4 a\.m\. to 10 p\.m\./);
  assert.match(words, /No overhead casting/);
  assert.match(words, /\$1\.50 an hour at city meters from 9 a\.m\. to 10 p\.m\./);
  assert.doesNotMatch(words, /You can fish San Clemente Pier from/);
});

test('Port Hueneme flags conflicting pier hours without treating the park hours as pier hours', () => {
  const page = show('port-hueneme-pier'), words = text(page.content);
  assert.match(words, /Check rules: the city lists conflicting pier hours/);
  assert.match(words, /pier page says 6 a\.m\. to 10 p\.m\. daily.*park page lists 24-hour pier access/);
  assert.match(words, /park itself is listed as open from 6 a\.m\. to 10 p\.m\./);
  assert.match(words, /No overhead casting/);
  assert.match(words, /Check posted rates/);
  assert.doesNotMatch(page.content + page.data, /\$2\.50|November 15, 2026/);
});

test('Pepper Park distinguishes pier lighting from park hours and the license exception', () => {
  const words = text(show('pepper-park-pier').content);
  assert.match(words, /CDFW lists Pepper Park Pier as a public fishing pier/);
  assert.match(words, /The Port posts park hours of 6 a\.m\. to 10:30 p\.m\./);
  assert.match(words, /The Port lists lighting for night fishing, but does not give separate pier hours/);
  assert.match(words, /On-site parking at no charge, including six accessible spaces/);
  assert.doesNotMatch(words, /until the park closes/);
});

test('Oceanside distinguishes mapped launch access from dated trailer parking rates', () => {
  const page = show('oceanside-harbor-ramp'), words = text(page.content);
  assert.match(words, /The Port and State Parks list different street addresses/);
  assert.match(words, /Lot 11A at 1304 North Pacific Street for vehicles with boat trailers/);
  assert.match(words, /Lot 11B allows trailers in marked center spaces/);
  assert.match(words, /April 2025 city guide lists \$10 from 4 a\.m\. to 8 p\.m\., or \$15 during May 15 through September 15/);
  assert.match(words, /Check posted signs before leaving a trailer overnight/);
  assert.doesNotMatch(words, /1380 North Pacific|1540 Harbor Drive|four lanes/i);
});

test('Monterey County ramps distinguish launch listings from fishing permissions', () => {
  const monterey = show('monterey-breakwater-ramp');
  const moss = show('moss-landing-north-harbor-ramp');
  assert.match(text(monterey.content), /32 Cannery Row/);
  assert.match(text(monterey.content), /40 spaces for vehicles with trailers/);
  assert.match(text(monterey.content), /does not apply to fishing from a boat/);
  assert.doesNotMatch(monterey.content + monterey.data, /Parking is metered|373-7857|pier is gated/i);
  assert.match(text(moss.content), /\$25 for daily parking and launching and \$250 for an annual permit/);
  assert.match(text(moss.content), /Elkhorn Slough State Marine Reserve allows no take/);
  assert.match(text(moss.content), /finfish by hook and line only, and clams only from the slough’s north shore near Moss Landing State Wildlife Area/);
  assert.match(text(moss.content), /Call the Harbor District at \(831\) 633-2461 about the annual park and launch permit/);
  assert.match(text(moss.content), /That exception does not cover fishing from a boat/);
  assert.match(text(moss.content), /license is required on the adjacent rock walls/);
});

test('Del Monte Beach and Wharf 2 distinguish launch, fishing and parking rules', () => {
  const beach = show('monterey-beach-kayak-launch');
  const wharf = show('monterey-wharf-2');
  assert.match(text(beach.content), /This is a beach launch, not a trailer ramp/);
  assert.match(text(beach.content), /from a qualifying public pier, not from a kayak/);
  assert.doesNotMatch(beach.content + beach.data, /646-3866|picnic area/);
  assert.match(text(wharf.content), /East side of the wharf, on the 700-foot fishing promenade/);
  assert.match(text(wharf.content), /In the marina and around commercial facilities/);
  assert.match(text(wharf.content), /9 a\.m\. to 8 p\.m\. daily/);
  for (const page of [beach, wharf]) {
    assert.match(text(page.content), /\$2 an hour, \$14 daily maximum/);
    assert.match(page.content, /href="https:\/\/monterey\.gov\/your_city_hall\/departments\/public_works\/parking\/public_garages_and_lots\.php"/);
  }
});

test('Cambria and Morro Bay guides separate launch access from protected-area fishing rules', () => {
  const leffingwell = show('leffingwell-landing');
  const morro = show('morro-bay-state-park');
  assert.match(text(leffingwell.content), /did not identify the Leffingwell Landing ramp as closed/);
  assert.match(text(leffingwell.content), /White Rock State Marine Conservation Area prohibits recreational take/);
  assert.match(text(morro.content), /Within the Morro Bay State Marine Recreational Management Area, recreational anglers may take finfish only north of 35° 19\.700′ N/);
  assert.match(text(morro.content), /No take below the mean high tide line in Morro Bay east of 120° 50\.340′ W/);
  assert.doesNotMatch(morro.content + morro.data, /hand launch|east of White Point/i);
  for (const page of [leffingwell, morro]) {
    assert.match(text(page.content), /does not apply to shore or kayak fishing here/);
  }
});

test('Refugio distinguishes beach access from camping and links official visitor guidance', () => {
  const page = show('refugio-state-beach');
  const words = text(page.content);
  assert.match(words, /8 a\.m\. to sunset/);
  assert.match(words, /\$10 per vehicle/);
  assert.match(words, /Dogs are allowed in the campground and day-use area, but not on the beach/);
  assert.match(words, /outdoor showers, drinking water, picnic areas and a camp store/);
  assert.match(words, /Check ReserveCalifornia for current availability/);
  assert.match(words, /does not apply to shore or kayak fishing here/);
  assert.match(page.content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=603"/);
  assert.doesNotMatch(page.content + page.data, /no upcoming camping reservations/i);
});

test('El Capitán distinguishes parking rates and retires the winter camping notice at local midnight', () => {
  const page = placePage('el-capitan-state-beach');
  const before = placeContent(page, null, origin, new Date('2027-03-31T06:59:59Z'));
  const after = placeContent(page, null, origin, new Date('2027-03-31T07:00:00Z'));
  assert.match(text(before.content), /\$3 hourly parking; \$10 vehicle day use/);
  assert.match(text(before.content), /Exit 117 from Highway 101/);
  assert.match(text(before.content), /First-come, first-served from December 1, 2026 through March 30, 2027/);
  assert.doesNotMatch(after.content + after.data, /First-come, first-served from December 1/);
  assert.match(text(after.content), /Check State Parks for current camping arrangements/);
  assert.match(after.content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=601"/);
});

test('Carlsbad park hours do not imply Tamarack vehicle access', () => {
  const page = show('carlsbad-state-beach');
  const words = text(page.content);
  assert.match(words, /park hours of 6 a\.m\. to 11 p\.m\./);
  assert.match(words, /Tamarack day-use lot as closed to vehicles after erosion\. Pedestrians and bicyclists could still enter/);
  assert.match(words, /gave no reopening date/);
  assert.match(page.content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=653"/);
  assert.doesNotMatch(page.content + page.data, /7 a\.m\. to 10 p\.m\.|best time to surf fish/i);
});

test('South Carlsbad lists its own hours, rates and campground-only dog access', () => {
  const page = show('south-carlsbad-state-beach');
  const words = text(page.content);
  assert.match(words, /hours of dawn to sunset and asks visitors to call to confirm/);
  assert.match(words, /stairs from the blufftop campground to the beach/);
  assert.match(words, /\$10 regular rate; \$20 when the special holiday, seasonal or weekend rate applies/);
  assert.match(words, /only in the campground, not on the beach/);
  assert.match(words, /on-site parking is limited/);
  assert.match(page.content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=660"/);
  assert.doesNotMatch(page.content + page.data, /Tamarack day-use lot/);
});
