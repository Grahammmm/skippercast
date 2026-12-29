// AGE-3645: /places and /places/<id> keep to their sources and the page standard.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PLACE_PATHS, fishGuides, placeContent, placeHtml, placePage, placePoint, placesIndex} from '../server/places.ts';
import {portWeather} from '../server/advisor/pages/port-weather.ts';
import {planningWeather} from './_port_weather.mjs';
import planning from '../catalog/place-planning.json' with {type: 'json'};

const json = path => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const data = json('catalog/public-places.json'), origin = 'https://skippercast.com';
const text = html => html.replace(/<[^>]*>/g, ' ').replaceAll('&amp;', '&').replaceAll('&#39;', "'").replaceAll('&quot;', '"').replace(/\s+/g, ' ');
const NOW = Date.parse('2026-12-22T19:00:00Z');
const weather = {now: NOW, checked: true, modelState: 'fresh', modelAge: 4, pointName: 'Point Estero', zones: ['PZZ645', 'PZZ670'], warnings: [],
  remaining: [{from: NOW, to: NOW + 7199999, day: {wind_kt: [5, 8], swell_ft: [4, 4], swell_period_s: 12, seas_ft: [5, 6]}}]};

test('every place page meets the page standard', () => {
  const titles = new Set();
  for (const {id} of data.pages) {
    const page = placePage(id), {title, description, content, data: schema} = placeContent(page, weather, origin, undefined, {draft: true});
    assert.ok(title.length <= 60, title);
    assert.ok(description.length <= 155, `${id} description ${description.length}`);
    assert.ok(!titles.has(title)); titles.add(title);
    assert.ok(page.answer.split(/\s+/).length <= 60, `${id} answer`);
    assert.equal(content.match(/<h1>/g).length, 1);
    assert.equal(content.match(/class="button"/g).length, 1, 'one action');
    assert.ok(content.match(/href="\/places/g).length >= 5, 'internal links');
    assert.match(content, /5–8 kt/); assert.match(content, /4 ft · longest period 12 s/);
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

test('combined seas stand beside the swell, and a missing height says so', () => {
  const page = placePage('montara-state-beach'), row = day => text(placeContent(page, {...weather, remaining: [{...weather.remaining[0], day}]}, origin).content);
  const rough = {wind_kt: [15, 18], swell_ft: [0, 0], swell_period_s: 13, seas_ft: [10, 11]};
  assert.match(row(rough), /Combined seas Main swell .*15–18 kt 10–11 ft 0 ft · longest period 13 s/);
  assert.match(row({...rough, seas_ft: null}), /15–18 kt not available 0 ft · longest period 13 s/);
  assert.match(row({...rough, wind_kt: null, swell_ft: null, swell_period_s: null}), /not available 10–11 ft not available/);
  const stale = text(placeContent(page, {...weather, modelState: 'held', remaining: [{...weather.remaining[0], day: rough}]}, origin).content);
  assert.match(stale, /No current forecast could be read/); assert.doesNotMatch(stale, /10–11 ft/);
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
  assert.match(words, /Alerts in effect or due: Gale Warning \(PZZ645\)\./);
  assert.doesNotMatch(words, /No alert was listed/);
  assert.match(words, /Beach and coastal flood alerts are issued separately/);
});

test('a dated coast warning shows in its counties through its last Pacific day, then goes', () => {
  const lines = (id, now) => text(placeContent(placePage(id), null, origin, now).content);
  const last = Date.parse('2026-12-27T07:59:00Z'), after = Date.parse('2026-12-27T08:00:00Z'); // 11:59 pm and midnight Pacific
  for (const id of ['montara-state-beach', 'pomponio-state-beach', 'muir-beach', 'ocean-beach-san-francisco']) {
    assert.match(lines(id, last), /Weather Service warned of sneaker waves.*out of the water\. Read the current alerts before you go/, id);
    assert.match(lines(id, last), /NWS San Francisco Bay Area: beach hazards statement/, id);
    assert.doesNotMatch(lines(id, after), /sneaker waves, strong rip currents and very high tides|beach hazards statement/, id);
  }
  assert.doesNotMatch(lines('malibu-pier', last), /very high tides on this coast/);
});

test('an alert that starts tonight is named, never read as no alert', () => {
  const page = placePage('morro-bay-launch-ramp'), tonight = Date.parse('2026-12-23T04:00:00Z'); // 8 pm Pacific
  const words = text(placeContent(page, {...weather, later: [{event: 'Gale Warning', zone: 'PZZ645', start: tonight}, {event: 'Gale Warning', zone: 'PZZ670', start: tonight}]}, origin).content);
  assert.match(words, /Starting later: Gale Warning \(PZZ645\), from Tue, Dec 22, 8:00 PM; Gale Warning \(PZZ670\), from Tue, Dec 22, 8:00 PM\./);
  assert.doesNotMatch(words, /No alert was listed|in effect or due/);
});

const iso = h => new Date(NOW + h * 3600_000).toISOString();
const alert = (event, over = {}) => ({event, onset: iso(-6), effective: iso(-6), ends: iso(12), expires: iso(6), ...over});
const current = alert('Gale Warning'), expired = alert('Gale Warning', {expires: iso(-1)});
/** The words of a place page through the real port reader. `edit` changes the two zones' feed rows. */
const wordsFor = async edit => {
  const {deps, sources} = planningWeather(NOW), page = placePage('cayucos-pier');
  edit(sources);
  return text(placeContent(page, await portWeather(json('regions/morro-bay/region.json'), page.port, '2026-12-22', NOW, {feeds: deps.feeds}), origin).content);
};

test('an alert whose bulletin has expired is named as expired, never as in effect, and never as no alert', async () => {
  const say = (near, offshore = []) => wordsFor(sources => {
    sources['alerts-PZZ645'].data.alerts = near;
    sources['alerts-PZZ670'].data.alerts = offshore;
  });
  assert.match(await say([current]), /Alerts in effect or due: Gale Warning \(PZZ645\)\./);
  const old = await say([expired]);
  assert.match(old, /In the last bulletin, now expired: Gale Warning \(PZZ645\)\. Check for an update\./);
  assert.doesNotMatch(old, /in effect or due|No alert was listed/);
  const both = await say([current], [expired]);
  assert.match(both, /Alerts in effect or due: Gale Warning \(PZZ645\)\. In the last bulletin, now expired: Gale Warning \(PZZ670\)\. Check for an update\./);
  assert.doesNotMatch(both, /No alert was listed/);
  const renewed = await say([expired, current]);
  assert.match(renewed, /in effect or due: Gale Warning \(PZZ645\)\./); assert.doesNotMatch(renewed, /now expired/);
  const later = await say([{...expired, onset: iso(10)}]);
  assert.match(later, /Starting later: Gale Warning \(PZZ645\), from Tue, Dec 22, 9:00 PM \(bulletin now expired; check for an update\)\./);
  assert.doesNotMatch(later, /Alerts in effect or due|No alert was listed/);
});

test('a place guide distinguishes an earlier bulletin from a shorter current warning for the same zone', async () => {
  const words = await wordsFor(sources => {
    sources['alerts-PZZ645'].data.alerts = [expired, {...current, ends: iso(2)}];
  });
  assert.match(words, /Alerts in effect or due: Gale Warning \(PZZ645\)\. An earlier bulletin expired: Gale Warning \(PZZ645\)\. Check for an update\./);
  assert.doesNotMatch(words, /No alert was listed/);
});

test('no alert is listed only after every zone has a current quiet check', async () => {
  const quiet = await wordsFor(() => {});
  assert.match(quiet, /No alert was listed for marine zones PZZ645 and PZZ670/);
  assert.doesNotMatch(quiet, /could not be checked|check is incomplete/);
  const lost = {
    'left out': (sources, key) => { delete sources[key]; },
    'failed': (sources, key) => { sources[key] = {status: 'error', checked_at: iso(0)}; },
    'checked two days ago': (sources, key) => { sources[key].checked_at = iso(-48); },
  };
  for (const [zone, other] of [['PZZ645', 'PZZ670'], ['PZZ670', 'PZZ645']]) for (const [how, lose] of Object.entries(lost)) {
    const words = await wordsFor(sources => lose(sources, `alerts-${zone}`));
    assert.match(words, /Marine alerts could not be checked just now/, `${zone} ${how}`);
    assert.doesNotMatch(words, /No alert was listed/, `${zone} ${how}`);
    // A warning in the zone that was read must not pass for the whole check.
    const partly = await wordsFor(sources => { sources[`alerts-${other}`].data.alerts = [current]; lose(sources, `alerts-${zone}`); });
    assert.match(partly, new RegExp(`in effect or due: Gale Warning \\(${other}\\)\\. The alert check is incomplete, so there may be others`), `${zone} ${how}`);
  }
  assert.doesNotMatch(await wordsFor(sources => { sources['alerts-PZZ645'].data.alerts = [current]; }), /check is incomplete/);
});

test('Imperial Beach warns of sewage closures and links the live status; Santa Monica limits its elevator', () => {
  const beach = placeContent(placePage('imperial-beach-pier'), weather, origin).content, words = text(beach);
  assert.match(words, /Sewage contamination can close the water at Imperial Beach/);
  assert.match(words, /CDFW lists Imperial Beach Pier as a public fishing pier/);
  assert.match(words, /A drop line counts toward the two-pole limit/);
  assert.match(words, /Keep hooks, lures and weights outside the railing when casting/);
  assert.match(words, /Check rules: the city lists Pier Plaza hours of 5:30 a\.m\. to 10 p\.m\., while the Port lists 6 a\.m\. to 10:30 p\.m\./);
  assert.doesNotMatch(words, /tests it every day|Plan to leave by|300 feet from either side/);
  assert.ok(beach.indexOf('href="https://www.sdbeachinfo.com/"') < beach.indexOf('<h2>Key facts'), 'the status link comes first');
  assert.match(words, /San Diego County: Beach and Bay Program , read Dec 22, 2026/);
  assert.doesNotMatch(words, /(?:is|are) (?:now |currently )?(?:open|closed) today/, 'never today’s status');
  assert.match(text(placeContent(placePage('santa-monica-pier'), weather, origin).content), /elevator nearby is inside a restaurant and runs only during its opening hours/);
});

test('a partly closed pier says so in its answer, and Monterey names its own coast and weather office', () => {
  for (const [id, words] of [['malibu-pier', /end of the pier is closed for repairs/], ['oceanside-pier', /far west end has been closed since a fire in April 2024/], ['goleta-pier', /limits access mainly to people on foot/]]) assert.match(placePage(id).answer, words, id);
  const monterey = placeContent(placePage('monterey-wharf-2'), weather, origin).content;
  assert.match(text(monterey), /Central California/); assert.match(monterey, /weather\.gov\/mtr\//);
  const malibu = placeContent(placePage('malibu-pier'), weather, origin).content;
  assert.match(malibu, /weather\.gov\/lox\//);
  assert.match(text(malibu), /State Parks permits fishing only in designated areas that remain open/);
  assert.match(text(malibu), /estimated that repairs would finish by the end of January 2027.*did not give a reopening date/);
  assert.match(text(malibu), /Sunrise to sunset in open, designated areas/);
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
  const crystal = text(placeContent(placePage('crystal-cove-state-park'), weather, origin).content);
  assert.match(crystal, /Nothing may be taken from the tidepools\./);
  assert.match(crystal, /October 15, 2026.*parts of the Historic District beach.*Pelican Point \(P2\).*Moro Cove south of Lifeguard Headquarters/);
  assert.match(crystal, /Check current State Parks notices and posted signs/);
  const corona = text(placeContent(placePage('corona-del-mar-state-beach'), weather, origin).content);
  assert.match(corona, /Iris Street and Ocean Boulevard/);
  assert.match(corona, /\$4 per hour off-peak and \$10 per hour at peak times/);
  assert.match(corona, /Check CDFW.s map before fishing to see whether your spot is inside the conservation area/);
  const capistrano = placeContent(placePage('capistrano-beach-park'), weather, origin);
  assert.match(text(capistrano.content), /35005 Beach Road/);
  assert.match(text(capistrano.content), /Check OC Parks alerts for current parking and pedestrian access/);
  assert.doesNotMatch(text(capistrano.content) + capistrano.description, /closed (?:parking lot|until further notice)|still open from Pacific Coast Highway|flaggers/i);
  const bolsa = placeContent(placePage('bolsa-chica-state-beach'), weather, origin).content;
  assert.match(text(bolsa), /entry gates close at 9 p\.m\./);
  assert.match(text(bolsa), /CDFW closes grunion take in April, May and June/);
  assert.match(bolsa, /https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Grunion/);
  const carpinteria = placeContent(placePage('carpinteria-state-beach'), weather, origin).content;
  assert.match(text(carpinteria), /State Parks lists day use from sunrise to sunset/);
  assert.match(text(carpinteria), /\$10 per vehicle; special rates may apply/);
  assert.match(text(carpinteria), /rookery beach near Casitas Pier from December 1 through May 31 each year/);
  assert.match(carpinteria, /href="https:\/\/carpinteriaca\.gov\/parks-and-recreation\/carpinteria-harbor-seal-rookery\//);
});

test('a closed pier leads with the closure and its report date, and claims no reopening', () => {
  for (const id of ['hermosa-beach-pier', 'manhattan-beach-pier']) {
    assert.match(placePage(id).answer, /closed.*latest report we found, dated December 1, 2026.*no reopening notice as of December 22/, id);
  }
  assert.doesNotMatch(text(placesIndex().content), /Hermosa Beach Pier/);
  assert.match(placePage('crystal-pier').answer, /high surf closed it again in November 2026.*check before you go/i);
});

test('Catalina uses its own forecast point, not the mainland port, and its button names no other port', async () => {
  const region = json('regions/southern-california/region.json'), {portWeather} = await import('../server/advisor/pages/port-weather.ts');
  const deps = {feeds: async () => null};
  for (const id of ['cabrillo-mole', 'avalon-pier']) {
    const page = placePage(id), w = await portWeather(region, page.port, '2026-12-22', NOW, deps, page.point_id);
    assert.equal(w.pointName, 'Santa Catalina Island');
    assert.ok(w.zones.includes('PZZ655'), 'the marine zone that names Catalina');
    const {content} = placeContent(page, weather, origin);
    assert.match(content, /href="\/\?view=places">Choose a place in the planner/);
    assert.doesNotMatch(content, /place=long-beach|near Long Beach in the planner/);
  }
  assert.equal((await portWeather(region, 'long-beach', '2026-12-22', NOW, deps)).pointName, 'Palos Verdes / San Pedro', 'ports keep their own point');
});

test('Crown Cove links the beach status and says its forecast is for the ocean', () => {
  const {content} = placeContent(placePage('crown-cove'), weather, origin), words = text(content);
  assert.match(words, /Check today’s beach status/); assert.match(words, /forecast on this page is for the open ocean, not the bay/);
  assert.match(content, /href="https:\/\/www\.sdbeachinfo\.com\/"/);
  assert.match(words, /Three pedestrian tunnels.*No vehicles/);
  assert.match(words, /open at 7 a\.m\. year-round and lock at 7 p\.m\. in winter, 8 p\.m\. in spring and fall, and 9 p\.m\. in summer/);
  assert.match(words, /\$12 to \$20 per vehicle, depending on demand/);
});

test('the San Francisco coast pages name their own coast, weather office and marine zone', async () => {
  const {portWeather} = await import('../server/advisor/pages/port-weather.ts'), {portRegion} = await import('../server/advisor/links.ts');
  for (const [id, zone] of [['pacifica-pier', 'PZZ545'], ['pillar-point-launch-ramp', 'PZZ545'], ['gray-whale-cove', 'PZZ545'], ['bean-hollow-state-beach', 'PZZ545'], ['doran-regional-park', 'PZZ540'], ['westside-regional-park', 'PZZ540'], ['spud-point-marina', 'PZZ540'], ['hearts-desire-beach', 'PZZ540']]) {
    const page = placePage(id), {content} = placeContent(page, weather, origin);
    assert.match(text(content), /San Francisco coast ·/, id); assert.match(content, /weather\.gov\/mtr\//, id);
    const region = json(`regions/${portRegion(page.port)}/region.json`);
    assert.equal((await portWeather(region, page.port, '2026-12-22', NOW, {feeds: async () => null})).forecastZone, zone, id);
  }
  assert.match(placePage('pacifica-pier').answer, /^You cannot fish from Pacifica Pier: it is closed\./);
  for (const id of ['doran-regional-park', 'westside-regional-park']) assert.match(placePage(id).answer, /through December 29, 2026 the Coast Guard can close the Bodega Bay bar to all vessels/, id);
  assert.doesNotMatch(text(placesIndex().content), /Pacifica Pier/);
});

test('Pacifica Pier distinguishes the indefinite pier closure from dated beach warnings', () => {
  const {content} = placeContent(placePage('pacifica-pier'), weather, origin);
  const words = text(content);
  assert.match(words, /Visit Pacifica lists the pier as closed indefinitely/);
  assert.match(words, /Part of the pier collapsed on November 25, 2026/);
  assert.match(words, /The storm warning did not establish today’s beach access/);
  assert.doesNotMatch(words, /The next day, streets and parking lots/);
});

test('Central and northern pages use the marine zone they sit in, their own coast name and weather office', async () => {
  const {portWeather} = await import('../server/advisor/pages/port-weather.ts'), {portRegion} = await import('../server/advisor/links.ts');
  const ZONES = {
    PZZ535: ['manresa-state-beach', 'new-brighton-state-beach', 'seacliff-state-beach', 'sunset-state-beach', 'twin-lakes-state-beach', 'monterey-beach-kayak-launch', 'monterey-breakwater-ramp', 'moss-landing-north-harbor-ramp', 'capitola-wharf', 'santa-cruz-wharf'],
    PZZ565: ['limekiln-state-park'],
    PZZ645: ['montana-de-oro-state-park', 'morro-strand-state-beach', 'pismo-state-beach', 'leffingwell-landing', 'morro-bay-state-park', 'avila-pier'],
    PZZ650: ['el-capitan-state-beach', 'refugio-state-beach'],
    PZZ455: ['big-river-beach', 'greenwood-state-beach', 'van-damme-state-park', 'albion-river-campground-marina', 'shelter-cove-boat-launch', 'black-sands-beach-shelter-cove', 'mackerricher-state-park', 'manchester-state-park', 'mendocino-headlands-state-park', 'navarro-beach', 'russian-gulch-state-park'],
    PZZ450: ['trinidad-harbor', 'crescent-city-harbor', 'gold-bluffs-beach', 'sue-meg-state-park', 'trinidad-state-beach'],
    PZZ540: ['sonoma-coast-state-park', 'wrights-beach', 'gualala-point-regional-park', 'salt-point-state-park', 'schoolhouse-beach-sonoma', 'shell-beach-sonoma'],
    PZZ545: ['linda-mar-beach', 'montara-state-beach', 'muir-beach', 'ocean-beach-san-francisco', 'pescadero-state-beach', 'pomponio-state-beach', 'san-gregorio-state-beach'],
  };
  const COAST = {PZZ545: /San Francisco coast ·.*NWS San Francisco Bay Area/, PZZ540: /San Francisco coast ·.*NWS San Francisco Bay Area/, PZZ450: /Northern coast ·.*NWS Eureka/, PZZ455: /Mendocino coast ·.*NWS Eureka/, PZZ535: /Central California ·.*NWS San Francisco Bay Area/, PZZ565: /Central California ·.*NWS San Francisco Bay Area/, PZZ645: /Central California ·.*NWS Los Angeles/, PZZ650: /Southern California ·.*NWS Los Angeles/};
  for (const [zone, ids] of Object.entries(ZONES)) for (const id of ids) {
    const page = placePage(id), region = json(`regions/${page.region ?? portRegion(page.port)}/region.json`);
    assert.equal((await portWeather(region, page.port, '2026-12-22', NOW, {feeds: async () => null}, page.point_id)).forecastZone, zone, id);
    assert.match(text(placeContent(page, weather, origin).content), COAST[zone], id);
  }
});

test('Seacliff separates pier removal, temporary day-use restrictions and campground closure', () => {
  const {content} = placeContent(placePage('seacliff-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /pier was removed in May 2023/);
  assert.match(words, /When checked December 26, 2026.*platform parking area and lower day-use area as temporarily closed/);
  assert.match(words, /closed because of 2023 storm damage/);
  assert.match(words, /SS Palo Alto as unsafe and closed to the public/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=543"/);
});

test('Black Sands Beach separates day-use access from Lost Coast Trail conditions', () => {
  const {content} = placeContent(placePage('black-sands-beach-shelter-cove'), weather, origin);
  const words = text(content);
  assert.match(words, /day-use site at the end of Beach Road/);
  assert.match(words, /No day-use fee/);
  assert.match(words, /accessible spaces and a loading zone in the lower lot/);
  assert.match(words, /impassable even at low tide.*\(707\) 986-5400 for current trail conditions/);
  assert.match(content, /href="https:\/\/www\.blm\.gov\/visit\/king-range-national-conservation-area"/);
  assert.doesNotMatch(content, /blm-advises-caution-near-slide-areas|slide across the entire beach/);
});

test('Shelter Cove distinguishes self-launch from tractor service without promising a cutoff or fee', () => {
  const {content} = placeContent(placePage('shelter-cove-boat-launch'), weather, origin);
  const words = text(content);
  assert.match(words, /Call \(707\) 986-1400 before towing/);
  assert.match(words, /closes that service in hazardous weather.*public ramp allows self-launch/);
  assert.match(words, /operator and Harbor District list different cutoff times/);
  assert.doesNotMatch(words, /\$40|after noon|after 1 p\.m\./i);
});

test('Albion separates the motorized launch fee, high-tide passage and seasonal ramp access', () => {
  const {content} = placeContent(placePage('albion-river-campground-marina'), weather, origin);
  const words = text(content);
  assert.match(words, /\$20 motorized launch fee and dawn-to-dusk launch hours/);
  assert.match(words, /high tide both to enter the river and to return to the pond/);
  assert.match(words, /At low tide there is little or no passage/);
  assert.match(words, /separate sand ramp is summer-only/);
  assert.match(words, /dock-slip reservation for motorized launches before dawn or after sunset/);
  assert.match(content, /href="https:\/\/albionrivercampground\.com\/marina\/"/);
});

test('Van Damme separates winter restrictions, conflicting park hours and cove fishing rules', () => {
  const {content} = placeContent(placePage('van-damme-state-park'), weather, origin);
  const words = text(content);
  assert.match(words, /beach and parking lot are west of Highway 1/);
  assert.match(words, /conflicting hours, so call/);
  assert.match(words, /December 26, 2026.*closed past bridge 3 to bridge 7.*campsites 14–92 closed/);
  assert.match(words, /Recreational take is subject to current fishing regulations/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Conservation\/Marine\/MPAs\/Van-Damme"/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Sport-Fishing"/);
  assert.doesNotMatch(words, /6 a\.m\. to sunset|8 a\.m\. to 9 p\.m\./i);
});

test('Greenwood gives verified beach access and keeps creek rules separate', () => {
  const page = placePage('greenwood-state-beach');
  const {content} = placeContent(page, weather, origin);
  const words = text(content);
  assert.equal(page.kind, 'beach');
  assert.match(words, /Posted park hours are 6 a\.m\. to one hour after sunset/);
  assert.match(words, /different hours in different sections/);
  assert.match(words, /main stem below the log bridge/);
  assert.match(content, /href="https:\/\/www\.wildlife\.ca\.gov\/Fishing\/Inland\/Low-Flow"/);
  assert.doesNotMatch(words, /kayak launch|boat ramp|steep paved path/);
});

test('Big River separates allowed estuary take from paddling and river restrictions', () => {
  const {content} = placeContent(placePage('big-river-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /surfperch by hook and line from shore only and Dungeness crab by hoop net or hand/);
  assert.match(words, /No\. CDFW limits recreational surfperch take there to hook and line from shore/);
  assert.match(words, /main stem below Two Log Creek/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Conservation\/Marine\/MPAs\/Big-River-Estuary"/);
  assert.match(content, /href="https:\/\/www\.wildlife\.ca\.gov\/Fishing\/Inland\/Low-Flow"/);
  assert.doesNotMatch(words, /other fishing must be west|close Big River to all angling/);
});

test('Twin Lakes gives park access and dog rules separately from harbor operations', () => {
  const {content} = placeContent(placePage('twin-lakes-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /Call the beach: \(831\) 427-4868/);
  assert.match(words, /east side of the yacht harbor only.*attended.*six feet/);
  assert.match(words, /Restrooms, outdoor showers and drinking water/);
  assert.match(content, /href="https:\/\/www\.santacruzharbor\.org\/dredge-operations"/);
  assert.doesNotMatch(words, /no current restriction|Lifeguard|12th Avenue|permitted through April 30/);
});

test('Sunset separates the dated Palm Beach parking closure from the campground and take rules', () => {
  const {content} = placeContent(placePage('sunset-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /December 26, 2026.*closed the Palm Beach day-use parking lot, while the campground remained open/);
  assert.match(words, /Check current CDFW ocean sport fishing rules for seasons, limits and closures/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=544"/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Sport-Fishing"/);
  assert.doesNotMatch(words, /may be caught|2012/);
});

test('Pismo separates the walk-in, gate status and posted vehicle restrictions', () => {
  const {content} = placeContent(placePage('pismo-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /walk-in access, use the boardwalk/);
  assert.match(words, /7 a\.m\. to 10 p\.m\.; check gate status separately/);
  assert.match(words, /only street-legal vehicles from that closure south to marker 2/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/pages\/30184\/files\/2025_ODD_Posted_Orders\.pdf"/);
  assert.doesNotMatch(words, /KSBY|November 25 and 26|December 23 to 25/);
});

test('New Brighton distinguishes park hours, shore licensing and campsite types', () => {
  const {content} = placeContent(placePage('new-brighton-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /Park hours are 8 a\.m\. to sunset/);
  assert.match(words, /New Brighton\/Park Avenue exit/);
  assert.match(words, /Parking, restrooms, showers and drinking water/);
  assert.match(words, /RV hookups.*no hike-in campsites/);
  assert.match(words, /public-pier exception does not apply to shore fishing/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=542"/);
});

test('Morro Bay State Park separates park access from the two mapped fishing areas', () => {
  const words = text(placeContent(placePage('morro-bay-state-park'), weather, origin).content);
  assert.match(words, /Within the Morro Bay State Marine Recreational Management Area.*finfish only north of 35° 19\.700′ N/);
  assert.match(words, /separate Morro Bay State Marine Reserve allows no take/);
  assert.match(words, /State Parks posts park hours of 6 a\.m\. to 10 p\.m\./);
  assert.match(words, /Keep dogs leashed in permitted areas and follow posted restrictions/);
});

test('Morro Strand separates dated lot closures from day use and year-round habitat rules', () => {
  const {content} = placeContent(placePage('morro-strand-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /When checked December 26, 2026.*24th Street and Studios parking lots as closed due to high surf/);
  assert.match(words, /State Parks posts day-use hours of 6 a\.m\. to 10 p\.m\. Parking closures can still apply/);
  assert.match(words, /Only service animals are allowed on the beach.*leash no longer than six feet/);
  assert.match(words, /March 1 through September 30.*habitat is closed year-round/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=593"/);
});

test('Limekiln separates dated beach and trail restrictions from live highway guidance', () => {
  const {content, data} = placeContent(placePage('limekiln-state-park'), weather, origin);
  const words = text(content);
  assert.match(words, /When checked December 26, 2026.*morning beach closures.*afternoon reopening subject to a safety assessment/);
  assert.match(words, /Hare Creek and Limekiln Falls trails were also listed as closed/);
  assert.match(words, /Pitkins Curve Trail and the ocean overlook as open/);
  assert.match(content, /href="https:\/\/roads\.dot\.ca\.gov\/\?roadnumber=1"/);
  assert.doesNotMatch(content + data, /full closure at Point Sur Lighthouse/);
});

test('Manresa separates State Parks catch examples from current take rules', () => {
  const {content} = placeContent(placePage('manresa-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /San Andreas Road from Highway 1 south of Aptos/);
  assert.match(words, /outdoor showers, drinking water and picnic tables on the bluff/);
  assert.match(words, /posted western snowy plover nesting areas/);
  assert.match(words, /barred surf perch.*does not establish what you may keep/);
  assert.match(words, /Beach day-use hours.*8 a\.m\. to sunset/);
  assert.match(words, /Manresa Uplands is a separate walk-in tent campground/);
  assert.match(words, /Check campground access separately/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Sport-Fishing"/);
});

test('Montaña de Oro distinguishes cove closures, leashed dog access and the no-take reserve', () => {
  const {content} = placeContent(placePage('montana-de-oro-state-park'), weather, origin);
  const words = text(content);
  assert.match(words, /When checked December 26, 2026.*closed for high surf and subject to reassessment/);
  assert.match(words, /Coralina Cove access as closed indefinitely/);
  assert.match(words, /State Parks posts 6 a\.m\. to 10 p\.m\. for the park\. These hours do not override cove closures/);
  assert.match(words, /State Parks lists no charge for entrance or parking\. Camping fees are separate/);
  assert.match(words, /Spooner's Cove Beach when accessible\. No dogs on trails/);
  assert.match(words, /State Marine Reserve.*allows no take\. The offshore conservation area has different rules/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Conservation\/Marine\/MPAs\/Point-Buchon"/);
});

test('Mendocino pages lead with a fishing limit where one applies', () => {
  assert.match(placePage('big-river-beach').answer, /^In the Big River Estuary conservation area, the recreational fishing exceptions are surfperch by hook and line from shore only/);
  assert.match(placePage('mackerricher-state-park').answer, /^Fishing rules change at the mapped marine protected area boundaries, not at the state park boundary/);
  assert.match(placePage('navarro-beach').answer, /listed Navarro Beach closed.*when checked December 22, 2026.*limited to salmonids/);
  assert.match(placePage('russian-gulch-state-park').answer, /^State Parks prohibits fishing in Russian Gulch Creek/);
  assert.match(placePage('trinidad-harbor').answer, /^Call Trinidad Rancheria.*before towing or bringing a kayak/);
});

test('Sonoma Coast separates Goat Rock road access from fishing and dog restrictions', () => {
  const {content} = placeContent(placePage('sonoma-coast-state-park'), weather, origin);
  const words = text(content);
  assert.match(words, /no-fishing stretch from the north side of the south parking lot to Muniz Ranch/);
  assert.match(words, /closes the gate to vehicles.*walk-in access is still allowed during those gate closures/);
  assert.match(words, /Walk-in access does not mean fishing is allowed/);
  assert.match(words, /No dogs at Goat Rock.*Leashed dogs are allowed at Blind Beach/);
  assert.match(words, /No fishing or take of living marine resources.*neighboring conservation area has different rules/);
  assert.doesNotMatch(words, /8 a\.m\. to sunset|campground parking areas only/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=27698"/);
});

test('Trinidad State Beach scopes the erosion closure to the named trail segments', () => {
  const {content} = placeContent(placePage('trinidad-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /College Cove access trail and the far western end of Elkhead Bluff Trail closed due to erosion\. Other trails remained open/);
  assert.match(words, /closed from its intersection with Elkhead Loop Trail/);
  assert.doesNotMatch(words, /April 2024|Low tide is the best time/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=418"/);
});

test('Sue-meg shows the storm closures without implying the whole park is closed', () => {
  const {content} = placeContent(placePage('sue-meg-state-park'), weather, origin);
  const words = text(content);
  assert.match(words, /On December 26, 2026.*Agate and Palmers Point Trail closed after storms.*Other areas of Sue-meg State Park remained open/);
  assert.match(words, /Bishop Pine, Mussel Rock, Wedding Rock, Agate, Lookout Rock, Red Alder, Palmers Point Trail and Sue-meg Village closed until further notice/);
  assert.doesNotMatch(words, /Stairs and paths to the beach/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=417"/);
});

test('Gold Bluffs distinguishes the confirmed road closure from normal access rules', () => {
  const {content} = placeContent(placePage('gold-bluffs-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /both listed the road closed after storms.*campground and Fern Canyon closed, with no reopening date/);
  assert.match(words, /Vehicle limits when open.*at most 8 feet wide and 24 feet long.*Trailers are not allowed/);
  assert.match(words, /Day-use permits when open.*May 15 to September 15/);
  assert.match(words, /The weather forecast is not a reopening notice/);
  assert.match(words, /The public-pier license exception does not apply to surf fishing here/);
  assert.doesNotMatch(words, /showed the road open|two agencies disagree/);
  assert.match(content, /href="https:\/\/www\.nps\.gov\/redw\/planyourvisit\/conditions\.htm"/);
});

test('Crescent City Harbor does not present conflicting launch rates as current', () => {
  const {content} = placeContent(placePage('crescent-city-harbor'), weather, origin);
  const words = text(content);
  assert.match(words, /two-lane launch ramp on Anchor Way/);
  assert.match(words, /\(707\) 464-6174 before towing to confirm ramp access and the current fee/);
  assert.match(words, /different daily, monthly and annual launch rates/);
  assert.doesNotMatch(words, /\$(?:6|7|35|60|90|180)\b/);
  assert.match(content, /href="https:\/\/www\.ccharbor\.com\/vessel-and-marina-service-fees"/);
});

test('Trinidad Harbor distinguishes the posted launch schedule from confirmed access', () => {
  const {content} = placeContent(placePage('trinidad-harbor'), weather, origin);
  const words = text(content);
  assert.match(words, /closed for the season and listed May 2027 for reopening.*did not confirm off-season hand launching/);
  assert.match(words, /operator lists \$45; confirm the fee and hours/);
  assert.match(words, /listing does not confirm trailer access/);
  assert.match(words, /separate reopening notice lists only the month/);
  assert.match(content, /href="https:\/\/dbw\.parks\.ca\.gov\/BoatingFacilities\/f\/39"/);
});

test('Russian Gulch distinguishes a parking closure and seasonal camping from fishing rules', () => {
  const {content} = placeContent(placePage('russian-gulch-state-park'), weather, origin);
  const words = text(content);
  assert.match(words, /prohibits fishing in Russian Gulch Creek.*Ocean fishing follows current CDFW rules/);
  assert.match(words, /On December 26, 2026.*park open with restrictions and the lower beach parking lot closed/);
  assert.match(words, /parking near Devil's Punch Bowl and by the Recreation Hall/);
  assert.match(words, /April 2, 2027 reopening for first-come, first-served camping/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Conservation\/Marine\/MPAs\/Russian-Gulch"/);
});

test('Mendocino Headlands distinguishes the stair closure from park and estuary rules', () => {
  const {content} = placeContent(placePage('mendocino-headlands-state-park'), weather, origin);
  const words = text(content);
  assert.match(words, /On December 26, 2026.*open for day use with restrictions, but the Portuguese Beach stairs were closed/);
  assert.match(words, /State Parks lists parking, restrooms and drinking water for the park/);
  assert.match(words, /The Headlands is a day-use park with no camping facilities/);
  assert.match(words, /conservation area runs about a mile east of Highway 1.*exact boundaries/);
  assert.match(words, /surfperch by hook and line from shore only and Dungeness crab by hoop net or hand/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=442"/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Inseason"/);
});

test('MacKerricher distinguishes park closures from the three Ten Mile protected areas', () => {
  const {content} = placeContent(placePage('mackerricher-state-park'), weather, origin);
  const words = text(content);
  assert.match(words, /Ten Mile Beach conservation area allows recreational take of Dungeness crab only.*Ten Mile Estuary conservation area does not allow recreational fishing/);
  assert.match(words, /Ten Mile State Marine Reserve prohibits take of marine resources/);
  assert.match(words, /On December 26, 2026.*Mill Creek Road closed.*Laguna Point tide pool stairs closed/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Conservation\/Marine\/MPAs\/Ten-Mile"/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=436"/);
});

test('a pier or launch with limited or doubtful access says so first', () => {
  assert.match(placePage('avila-pier').answer, /^Do not plan on fishing Avila Pier without calling/);
  assert.match(placePage('capitola-wharf').answer, /^Check that Capitola Wharf is open first\./);
  assert.match(placePage('leffingwell-landing').answer, /^Check access before you go\./);
  assert.match(placePage('morro-bay-state-park').answer, /^Within the Morro Bay State Marine Recreational Management Area, recreational anglers may take finfish only north/);
  assert.match(placePage('monterey-breakwater-ramp').answer, /^Fishing is limited.*finfish/);
});

test('San Francisco coast beaches identify fishing boundaries', () => {
  assert.match(placePage('salt-point-state-park').answer, /^You can fish only part of the shore/);
});

test('Bean Hollow distinguishes the main lot closure from park access', () => {
  const {content} = placeContent(placePage('bean-hollow-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /main gated day-use parking area closed.*park was open with restrictions/);
  assert.match(words, /cold water, rip currents and heavy surf/);
  assert.doesNotMatch(words, /Pebble Beach (?:lot|parking) is open/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Sport-Fishing"/);
});

test('Gray Whale Cove separates hazardous beach access from fishing rules', () => {
  const {content} = placeContent(placePage('gray-whale-cove'), weather, origin);
  const words = text(content);
  assert.match(words, /parking is east of Highway 1.*crossing can be difficult and dangerous.*long, steep staircase/i);
  assert.match(words, /Check CDFW’s protected-area map and current ocean fishing rules before casting/);
  assert.doesNotMatch(words, /You can fish from Gray Whale Cove State Beach.*from 8 a\.m\. to sunset/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=528"/);
});

test('Ocean Beach separates fishing guidance from the seasonal plover leash rule', () => {
  const {content} = placeContent(placePage('ocean-beach-san-francisco'), weather, origin);
  const words = text(content);
  assert.match(words, /does not list Ocean Beach among its fishing closures/);
  assert.match(words, /cold water and hazardous currents/);
  assert.match(words, /Snowy Plover Protection Area.*Stairwell 21 to Sloat Boulevard.*six feet.*July 1 through May 15/);
  assert.doesNotMatch(words, /no fee listed|restricts surfing only there/);
  assert.match(content, /href="https:\/\/www\.nps\.gov\/goga\/planyourvisit\/oceanbeach\.htm"/);
});

test('Muir Beach distinguishes the fishing closure from the lagoon access closure', () => {
  const {content} = placeContent(placePage('muir-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /Redwood Creek, including Muir Beach Lagoon and its tidewaters, is closed to fishing/);
  assert.match(words, /lagoon and surrounding streamside area are closed to all access/);
  assert.match(words, /ocean beach is not on that closure list.*check current park notices and California ocean fishing rules/i);
  assert.doesNotMatch(words, /no fee listed/);
  assert.match(content, /href="https:\/\/www\.nps\.gov\/goga\/learn\/management\/superintendents-compendium\.htm"/);
});

test('Montara separates park access from the mapped no-take reserve', () => {
  const {content} = placeContent(placePage('montara-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /north boundary is at 37° 32\.700′ N.*no take is allowed inside the reserve/);
  assert.match(words, /State Parks posts 8 a\.m\. to sunset and says camping is not available/);
  assert.match(words, /State Parks lists parking and restrooms/);
  assert.doesNotMatch(words, /Drinking water/);
  assert.match(words, /Check park notices for current access/);
  assert.doesNotMatch(words, /32\.776|and fish north/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Conservation\/Marine\/MPAs\/Montara-Pillar-Point"/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=532"/);
});

test('Linda Mar renders verified day use and both county water-contact postings', () => {
  const {content} = placeContent(placePage('linda-mar-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /closes at sundown.*\$9 vehicle day-use fee/);
  assert.match(words, /December 23, 2026 water-quality postings list Linda Mar #5 \(Linda Mar Blvd\.\) and #7/);
  assert.match(words, /water-contact advisory is not itself a beach closure/);
  assert.doesNotMatch(words, /December 16, 2026|showers/);
  assert.match(content, /href="https:\/\/smchealth\.org\/beach-and-creek-updates\/"/);
});

test('Schoolhouse Beach links park access guidance without promising a paved route', () => {
  const {content} = placeContent(placePage('schoolhouse-beach-sonoma'), weather, origin);
  const words = text(content);
  assert.match(words, /State Parks lists rock and surf fishing at Schoolhouse Beach/);
  assert.match(words, /dogs at Schoolhouse Beach.*leash no longer than six feet/);
  assert.match(words, /Check park notices or call \(707\) 875-3483/);
  assert.doesNotMatch(words, /paved ramp|parking and restrooms|opposite Carmet/i);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=451"/);
});

test('San Gregorio separates the beach advisory from creek fishing and checks low-flow rules', () => {
  const {content} = placeContent(placePage('san-gregorio-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /December 23, 2026 water-quality postings list San Gregorio Beach but do not list San Gregorio Creek/);
  assert.match(words, /Check rules:.*mouth to the Stage Road bridge.*barbless hooks only/);
  assert.doesNotMatch(words, /December 16, 2026|8 cfs/);
  assert.match(content, /href="https:\/\/smchealth\.org\/beach-and-creek-updates\/"/);
  assert.match(content, /href="https:\/\/www\.wildlife\.ca\.gov\/Fishing\/Inland\/Low-Flow"/);
});

test('Pomponio distinguishes the parking closure from the county water-contact advisory', () => {
  const {content} = placeContent(placePage('pomponio-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /day-use parking lot temporarily closed due to king tide and surf.*park was open with restrictions/);
  assert.match(words, /December 23, 2026 water-quality postings, based on December 21 samples/);
  assert.match(words, /water-contact advisory is not itself a beach closure/);
  assert.doesNotMatch(words, /December 16, 2026/);
  assert.match(content, /href="https:\/\/smchealth\.org\/beach-and-creek-updates\/"/);
});

test('Pescadero distinguishes the north lot closure from creek fishing restrictions', () => {
  const {content} = placeContent(placePage('pescadero-state-beach'), weather, origin);
  const words = text(content);
  assert.match(words, /north day-use parking lot temporarily closed.*park was open with restrictions/);
  assert.match(words, /mouth to the Stage Road bridge.*barbless hooks only.*above the bridge are closed to fishing year-round/);
  assert.doesNotMatch(words, /For sand, use the north lot/);
  assert.match(content, /href="https:\/\/www\.wildlife\.ca\.gov\/Fishing\/Inland\/Low-Flow"/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=522"/);
});

test('Shell Beach uses Sonoma Coast guidance without promising site facilities', () => {
  const {content} = placeContent(placePage('shell-beach-sonoma'), weather, origin);
  const words = text(content);
  assert.match(words, /Shell Beach in Sonoma Coast State Park.*fishing and tide pooling/);
  assert.match(words, /allows dogs at this Shell Beach.*leash no longer than six feet/);
  assert.match(words, /Call the park at \(707\) 875-3483 for current access and hours/);
  assert.doesNotMatch(words, /parking lot above|restrooms|Kortum Trail|prime fishing spot/i);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=451"/);
});

test('Salt Point separates access closures from the mapped fishing restrictions', () => {
  const {content} = placeContent(placePage('salt-point-state-park'), weather, origin);
  const words = text(content);
  assert.match(words, /limited to finfish while the abalone fishery is closed/);
  assert.match(words, /Gerstle Cove and Stewarts Point state marine reserves are no-take/);
  assert.match(words, /Fisk Mill day use.*closed.*no parking or restrooms/);
  assert.match(words, /Gerstle Cove boat launch.*listed the launch closed/);
  assert.match(words, /park open with restrictions/);
  assert.match(content, /href="https:\/\/wildlife\.ca\.gov\/Conservation\/Marine\/MPAs\/Stewarts-Point"/);
  assert.match(content, /href="https:\/\/www\.parks\.ca\.gov\/\?page_id=31805"/);
});

test('each page lists its nearest protected areas, at the published distances', () => {
  const areas = new Map(['dist/data', 'dist/regions/southern-california', 'dist/regions/monterey-point-sur', 'dist/regions/big-sur-coast', 'dist/regions/santa-cruz-monterey-bay', 'dist/regions/point-arena-bodega', 'dist/regions/point-reyes-pigeon'].flatMap(dir => json(`${dir}/protected-areas.geojson`).features.map(f => [f.properties.FULLNAME, f.geometry])));
  // The Bodega and Point Reyes package and the coast north of Point Arena have none, so those areas come from CDFW's own layer (tests/fixtures).
  for (const f of ['bodega-marin', 'north-coast', 'san-francisco-bay'].flatMap(name => json(`tests/fixtures/${name}-protected-areas.geojson`).features)) areas.set(f.properties.FULLNAME, f.geometry);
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

test('the index lists each published place once and no independent closure claims', () => {
  const {content} = placesIndex(), words = text(content);
  assert.deepEqual([...content.matchAll(/href="(\/places\/[^"?#]+)"/g)].map(m => m[1]), PLACE_PATHS.slice(1));
  assert.doesNotMatch(words, /\bfree\b|Ventura Pier|Beach House Fish|season.*apply/i);
});

test('the calendar, events, starting points and access notes stay on the sourced index', () => {
  const {content,title,description} = placesIndex();
  assert.ok(title.length <= 60 && description.length <= 155);
  assert.equal(content.match(/<h1>/g).length,1);
  assert.ok(text(content.match(/<strong>(.*?)<\/strong>/s)[1]).trim().split(/\s+/).length <= 60);
  assert.match(content,/Sources checked <time datetime="2026-12-28">Dec 28, 2026<\/time>/);
  assert.doesNotMatch(content,/href="\/(?:fish\/|chat|admin|tournaments|fishing-calendar)|guaranteed|safe to (?:cross|launch)/i);
  for (const [id,items,count] of [['fishing-calendar',planning.calendar,10],['tournaments',planning.events,4],
    ['starting-points',planning.starts,12],['pier-access',planning.notices,7]]) {
    assert.ok(content.includes(`href="#${id}"`));
    const section = content.split(`<section id="${id}">`)[1].split('</section>')[0];
    const blocks = [...section.matchAll(/<(article|details)\b[^>]*>([\s\S]*?)<\/\1>/g)].map(m => m[2]);
    assert.equal(blocks.length,count,id);
    assert.equal(items.length,count,id);
    items.forEach(({title,text:words,sources},i) => {
      assert.ok(text(blocks[i]).includes(title) && text(blocks[i]).includes(words),title);
      assert.ok(sources.length > 0,title);
      for (const {label,url} of sources) {
        assert.equal(new URL(url).protocol,'https:');
        assert.ok(text(blocks[i]).includes(label) && blocks[i].includes(`href="${url.replaceAll('&','&amp;')}"`),title);
      }
    });
  }
});

test('dropping a citation cannot leave its date or an unsupported access claim behind', () => {
  for (const item of [planning.calendar[2],planning.events[3],planning.starts[7],planning.notices[0]]) {
    const original = item.sources;
    try {
      for (const missing of [undefined,[],[{label:'Official source'}]]) {
        item.sources = missing;
        const words = text(placesIndex().content);
        assert.ok(!words.includes(item.title) && !words.includes(item.text));
      }
    } finally { item.sources = original; }
  }
});

test('reported dates distinguish traps from health closures, decisions from seasons and permits from entry', () => {
  const {content} = placesIndex();
  const calendar = text(content.split('id="fishing-calendar"')[1].split('</section>')[0]);
  assert.match(calendar,/January 1 .*total length.*fork length.*adipose fin present.*missing.*head immediately/);
  assert.match(calendar,/January 2 .*8:01 a.m. Pacific.*zones 1–5.*separate health closure.*Reading Rock.*Cape Mendocino/);
  assert.match(calendar,/March and April.*no recreational ocean salmon opening date was confirmed/);
  assert.match(calendar,/January 31.*2026 steelhead.*March 17.*lobster.*April 30.*May 31.*July 3 and September 4.*July 31.*white sturgeon/i);
  assert.doesNotMatch(calendar,/Derby|tournaments|contest register/i);
  assert.match(text(content),/Dana Wharf.*qualification rules.*Dana Landing.*June 12 to June 13.*Inland permits only.*does not confirm public entry/);
  assert.deepEqual([...content.matchAll(/<time datetime="2027-([0-9-]+)">/g)].map(m => m[1]),
    ['01-16','02-20','03-27','04-24','05-15','06-12','06-13']);
  assert.match(text(content),/Eckley.*water at the pier.*Point Pinole.*Trail.*Cullinan.*nonmotorized.*Candlestick.*Seal Beach.*La Jolla Shores.*ecological reserve.*J Street Marina/);
});

test('each coastal start keeps the station, regional weather and public planner destinations distinct', () => {
  const {content} = placesIndex(), publicPorts = json('catalog/home-ports.json').ports;
  const cards = [...content.matchAll(/<details[^>]*>([\s\S]*?)<\/details>/g)].map(m => m[1]);
  const ids = ['9419059','9416841','9413616','9412553','9412110','9411399','9411065','9410840','9410738','9410079','9410092','9410196'];
  assert.deepEqual(planning.starts.map(s => s.tide.id), ids);
  assert.match(text(content),/permission before crossing private property.*orientation only.*slack water/);
  assert.ok(content.includes('https://tidesandcurrents.noaa.gov/faq.html'));
  planning.starts.forEach(({region,service,tide,zones},i) => {
    const card = cards[i];
    assert.ok(card.includes(`noaatidepredictions.html?id=${ids[i]}`) && text(card).includes(tide.name));
    if (tide.scope) assert.ok(text(card).includes(tide.scope));
    if (tide.reference) assert.ok(text(card).includes(`Reference station ${tide.reference}`));
    assert.ok(card.includes(`/?place=area-${region}&amp;view=map`));
    if (service) assert.ok(publicPorts.some(p => p.id === service) && card.includes(`/?place=${service}&amp;view=port`));
    else assert.doesNotMatch(card,/view=port/);
    assert.ok(zones.length > 0);
    for (const zone of zones) assert.ok(card.includes(`NWS PZZ${zone}`) && card.includes(planning.zones[zone].url.replaceAll('&','&amp;')));
  });
  assert.match(text(cards[5]),/day use had reopened.*separate Gaviota Pier closure/);
  assert.match(text(cards[8]),/does not establish trailer access/);
  assert.match(text(cards[10]),/Catalina Harbor side only.*Isthmus Cove/);
});

test('Harford Pier separates the public-pier license exception from district casting rules', () => {
  const {content} = placeContent(placePage('harford-pier'), weather, origin);
  const words = text(content);
  assert.match(words, /CDFW lists Harford Pier.*Recreational angling from the pier does not require a fishing license/);
  assert.match(words, /The exception does not extend to the shore or to a boat/);
  assert.match(words, /Section 18\.090 .*District code prohibits overhead casting on district piers/);
  assert.doesNotMatch(words, /south and southeast|king tides|heavy swells/);
});

test('Huntington Beach Pier distinguishes the pier curfew, beach curfew and parking rates', () => {
  const {content} = placeContent(placePage('huntington-beach-pier'), weather, origin);
  const words = text(content);
  assert.match(words, /CDFW lists Huntington Beach Pier as a public fishing pier/);
  assert.match(words, /midnight for the pier and 10 p\.m\. for the beach/);
  assert.match(words, /\$3 an hour off-peak and \$4 an hour in peak season/);
  assert.match(words, /Special events can add \$2 an hour/);
  assert.match(words, /On the beach, anglers 16 or older need a fishing license/);
});

test('the shell works one level down', () => {
  const html = placeHtml(placeContent(placePage('harford-pier'), null, origin), read('dist/coast-readable.html').replace('../web/tokens.css', './assets/tokens.css'), origin);
  assert.match(html, /<link rel="canonical" href="https:\/\/skippercast\.com\/places\/harford-pier">/);
  assert.match(html, /href="\/assets\/tokens\.css"/); assert.match(html, /href="\/app-icon\.svg"/);
  assert.doesNotMatch(html, /(?:href|src)="(?:\.|[a-z][^:"]*\.(?:css|svg|js)")|noindex/);
  assert.equal(placePage('nowhere'), null);
});

test('every place page leads to its port page, two or three fish guides and the fish index', () => {
  const ports = new Set(json('catalog/home-ports.json').ports.map(p => p.id));
  const fish = {...json('catalog/advisor/species-pages.json').species, ...json('catalog/advisor/species-guides.json').species};
  for (const {id} of data.pages) {
    const page = placePage(id), {content} = placeContent(page, weather, origin), guides = fishGuides(page);
    const port = content.match(/href="\/ports\/([a-z-]+)"/)?.[1];
    if (page.point_id) assert.match(content, /href="\/ports"/, id); else assert.ok(port === page.port && ports.has(port), id);
    assert.ok(guides.length >= 2 && guides.length <= 3 && guides.every(g => fish[g.key]), id);
    for (const g of guides) assert.ok(content.includes(`href="/species/${g.key}"`), `${id} ${g.key}`);
    assert.match(content, /href="\/species"/);
  }
  const keys = id => fishGuides(placePage(id)).map(g => g.key);
  assert.deepEqual(keys('carlsbad-state-beach'), ['california-corbina', 'barred-surfperch', 'halibut']);
  assert.ok(!keys('gold-bluffs-beach').some(k => /surfperch|corbina|striped/.test(k)), 'no guide outside its published range');
});

test('/places links the planner and public port and forecast resources', () => {
  const {content} = placesIndex();
  for (const path of ['/?view=places', '/ports', '/coverage', '/methodology']) assert.ok(content.includes(`href="${path}"`), path);
  assert.doesNotMatch(content, /href="\/(?:ports\/|species)/);
  for (const [, item] of content.matchAll(/<li>(.*?)<\/li>/g)) for (const [tag] of item.matchAll(/<a [^>]*>/g)) assert.match(tag, /display:inline-block;line-height:24px/, 'list links keep a 24 px target');
});
