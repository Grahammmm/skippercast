// AGE-3645: /places and /places/<id> keep to their sources and the page standard.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PLACE_PATHS, placeContent, placeHtml, placePage, placePoint, placesIndex} from '../server/places.ts';

const json = path => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const data = json('catalog/public-places.json'), origin = 'https://skippercast.com';
const text = html => html.replace(/<[^>]*>/g, ' ').replaceAll('&amp;', '&').replaceAll('&#39;', "'").replaceAll('&quot;', '"').replace(/\s+/g, ' ');
const NOW = Date.parse('2026-12-22T19:00:00Z');
const weather = {now: NOW, checked: true, modelState: 'fresh', modelAge: 4, pointName: 'Point Estero', zones: ['PZZ645', 'PZZ670'], warnings: [],
  remaining: [{from: NOW, to: NOW + 7199999, day: {wind_kt: [5, 8], swell_ft: [4, 4], swell_period_s: 12}}]};

test('every place page meets the page standard', () => {
  const titles = new Set();
  for (const {id} of data.pages) {
    const page = placePage(id), {title, description, content, data: schema} = placeContent(page, weather, origin);
    assert.ok(title.length <= 60, title);
    assert.ok(description.length <= 155, `${id} description ${description.length}`);
    assert.ok(!titles.has(title)); titles.add(title);
    assert.ok(page.answer.split(/\s+/).length <= 60, `${id} answer`);
    assert.equal(content.match(/<h1>/g).length, 1);
    assert.equal(content.match(/class="button"/g).length, 1, 'one action');
    assert.ok(content.match(/href="\/places/g).length >= 5, 'internal links');
    assert.match(content, /5–8 kt/); assert.match(content, /4 ft at 12 s/);
    assert.doesNotMatch(text(content), /\bfree\b|guarantee|safe to (?:cross|go|launch)|all.clear|hotspot|you will catch/i, id);
    // The structured answers are the visible ones.
    for (const block of schema.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)) for (const item of JSON.parse(block[1]).mainEntity ?? []) {
      assert.ok(text(content).includes(item.name) && text(content).includes(item.acceptedAnswer.text), `${id}: ${item.name}`);
    }
    for (const key of [page.answerSource, ...page.facts.map(f => f[2]), ...page.qa.map(q => q[2])]) {
      const source = data.sources[key];
      assert.ok(source?.url.startsWith('https://') && /^2026-\d\d-\d\d$/.test(source.checked), key);
      assert.ok(content.includes(source.url.replaceAll('&', '&amp;')), `${id} shows ${key}`);
    }
  }
});

test('no forecast or alert check never reads as calm water', () => {
  const page = placePage('cayucos-pier');
  for (const w of [null, {...weather, checked: false, modelState: 'held'}]) {
    const words = text(placeContent(page, w, origin).content);
    assert.match(words, /could not be checked just now/);
    assert.match(words, /No current forecast could be read/);
    assert.doesNotMatch(words, /No alert was listed| kt /);
  }
  const words = text(placeContent(page, {...weather, warnings: [{event: 'Gale Warning', zone: 'PZZ645'}]}, origin).content);
  assert.match(words, /Alerts in effect or due: Gale Warning\./);
  assert.doesNotMatch(words, /No alert was listed/);
  assert.match(words, /Beach and coastal flood alerts are issued separately/);
});

test('an alert that starts tonight is named, never read as no alert', () => {
  const page = placePage('morro-bay-launch-ramp'), tonight = Date.parse('2026-12-23T04:00:00Z'); // 8 pm Pacific
  const words = text(placeContent(page, {...weather, later: [{event: 'Gale Warning', zone: 'PZZ645', start: tonight}, {event: 'Gale Warning', zone: 'PZZ670', start: tonight}]}, origin).content);
  assert.match(words, /Starting later: Gale Warning, from Tue, Dec 22, 8:00 PM\./);
  assert.doesNotMatch(words, /No alert was listed|in effect or due/);
});

test('Imperial Beach warns of sewage closures and links the live status; Santa Monica limits its elevator', () => {
  const beach = placeContent(placePage('imperial-beach-pier'), weather, origin).content, words = text(beach);
  assert.match(words, /Sewage often closes the water along this beach\./);
  assert.match(words, /Sewage also often closes the water here, so check the county’s beach status first\./);
  assert.ok(beach.indexOf('href="https://www.sdbeachinfo.com/"') < beach.indexOf('<h2>Key facts'), 'the status link comes first');
  assert.match(words, /San Diego County: Beach and Bay Program , read Dec 22, 2026/);
  assert.doesNotMatch(words, /(?:is|are) (?:now |currently )?(?:open|closed) today/, 'never today’s status');
  assert.match(text(placeContent(placePage('santa-monica-pier'), weather, origin).content), /elevator nearby is inside a restaurant and runs only during its opening hours/);
});

test('a partly closed pier says so in its answer, and Monterey names its own coast and weather office', () => {
  for (const [id, words] of [['malibu-pier', /end of the pier is closed for repairs/], ['oceanside-pier', /far end has been closed since a fire in 2024/], ['goleta-pier', /limits access mainly to people on foot/]]) assert.match(placePage(id).answer, words, id);
  const monterey = placeContent(placePage('monterey-wharf-2'), weather, origin).content;
  assert.match(text(monterey), /Central California/); assert.match(monterey, /weather\.gov\/mtr\//);
  assert.match(placeContent(placePage('malibu-pier'), weather, origin).content, /weather\.gov\/lox\//);
  assert.match(placeContent(placePage('oceanside-pier'), weather, origin).content, /weather\.gov\/sgx\//);
});

test('a beach page needs a license, names its county and never reads as a launch', () => {
  for (const {id, county} of data.pages.filter(p => p.kind === 'beach')) {
    const words = text(placeContent(placePage(id), weather, origin).content);
    assert.match(words, /Required from age 16/, id); assert.ok(words.includes(`${county}`), id);
    assert.match(words, /It can differ from the water at the beach\./, id);
    assert.doesNotMatch(words, /Not required on the pier|Beach launch|State launch/, id);
  }
  // The pier page states no age: an answer that gives it cites the license page.
  for (const {id, qa} of data.pages) for (const [, answer, key] of qa) if (/license[^.]*\b16\b|\b16\b[^.]*license/.test(answer)) assert.ok(['cdfw-license', 'cdfw-grunion'].includes(key), `${id}: ${answer}`);
  // The protected area at Crystal Cove allows some take: say what, and that its tidepools are closed to it.
  assert.match(text(placeContent(placePage('crystal-cove-state-park'), weather, origin).content), /Nothing may be taken from the tidepools\./);
});

test('each page lists its nearest protected areas, at the published distances', () => {
  const areas = new Map(['dist/data', 'dist/regions/southern-california', 'dist/regions/monterey-point-sur', 'dist/regions/santa-cruz-monterey-bay'].flatMap(dir => json(`${dir}/protected-areas.geojson`).features.map(f => [f.properties.FULLNAME, f.geometry])));
  for (const {id} of data.pages) {
    const [lat, lon] = placePoint(placePage(id)), k = Math.cos(lat * Math.PI / 180);
    const listed = new Map(data.protected_areas[id]), farthest = Math.max(...listed.values());
    for (const name of listed.keys()) assert.ok(areas.has(name), name);
    for (const [name, geometry] of areas) {
      const miles = listed.get(name);
      let nearest = Infinity, inside = false;
      for (const poly of geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates) for (const ring of poly) for (let i = 1; i < ring.length; i++) {
        const [a, b] = [ring[i - 1], ring[i]], ax = (a[0] - lon) * k, ay = a[1] - lat, dx = (b[0] - a[0]) * k, dy = b[1] - a[1], n = dx * dx + dy * dy;
        if ((a[1] > lat) !== (b[1] > lat) && lon < (b[0] - a[0]) * (lat - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
        const t = n ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / n)) : 0;
        nearest = Math.min(nearest, Math.hypot(ax + t * dx, ay + t * dy) * 69.1);
      }
      // A nearer area that the page leaves out is as wrong as a bad distance.
      if (miles === undefined) { assert.ok(!inside && nearest >= farthest - 0.06, `${id} leaves out ${name} at ${nearest}`); continue; }
      assert.equal(miles === 0, inside, `${id} · ${name}`);
      if (!inside) assert.ok(Math.abs(miles - nearest) <= 0.06, `${id} · ${name}: ${miles} vs ${nearest}`);
    }
  }
});

test('the index lists every pier and port once, with its closure', () => {
  const {content} = placesIndex(), words = text(content);
  for (const [ref, name] of data.piers) assert.equal(words.split(` ${name} · `).length, 2, `${ref} ${name}`);
  for (const port of json('catalog/home-ports.json').ports) assert.ok(content.includes(`href="/?place=${port.id}&amp;view=port"`), port.id);
  for (const page of data.pages) assert.ok(content.includes(`href="/places/${page.id}"`), page.id);
  assert.match(words, /Avila Pier · San Luis Obispo County · CDFW lists it as closed/);
  assert.doesNotMatch(words, /\bfree\b/i);
});

test('the shell works one level down, and the sitemap lists each page', () => {
  const html = placeHtml(placeContent(placePage('harford-pier'), null, origin), read('dist/coast-readable.html').replace('../web/tokens.css', './assets/tokens.css'), origin);
  assert.match(html, /<link rel="canonical" href="https:\/\/skippercast\.com\/places\/harford-pier">/);
  assert.match(html, /href="\/assets\/tokens\.css"/); assert.match(html, /href="\/app-icon\.svg"/);
  assert.doesNotMatch(html, /(?:href|src)="(?:\.|[a-z][^:"]*\.(?:css|svg|js)")|noindex/);
  assert.equal(placePage('nowhere'), null);
  const listed = [...read('dist/sitemap.xml').matchAll(/<loc>https:\/\/skippercast\.com(\/places[^<]*)<\/loc>/g)].map(m => m[1]);
  assert.deepEqual(listed, [...PLACE_PATHS]);
});
