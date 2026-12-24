// All modes are in the shared response. No map data or visitor profile is needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import directory from '../catalog/advisor/port-access.json' with {type: 'json'};
import annual from '../catalog/advisor/port-highlights.json' with {type: 'json'};
import protectedFish from '../catalog/advisor/protected.json' with {type: 'json'};
import {PORT_PLAN_COPY} from '../web/advisor/port-plan-copy.ts';

globalThis.REGIONS = {};
globalThis.DEPLOYMENT = {allowed_origins: []};
const {portPlan} = await import('../server/advisor/pages/port-plan.ts');
const {portHighlights} = await import('../server/advisor/pages/port-highlights.ts');

const now = Date.parse('2026-12-11T16:00:00Z');
const marks = ['boat', 'shore', 'pier', 'kayak'].map((mode, value) => ({result: {mode, value: value + 1}}));
const defaults = {
  now, sunrise: new Date(now - 3600000), sunset: new Date(now + 8 * 3600000),
  language: 'en', clock: new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit'}),
  weather: {feels: 'unknown', remaining: [], warnings: [], checkedAt: null},
  open: [], marks,
};
const plan = (id, overrides) => portPlan({...defaults, id, ...overrides});

test('a spot repeats only its mode’s area estimate and a reported pier closure shows zero', () => {
  const view = (id, language) => plan(id, {language}).spots.value;
  assert.deepEqual([...view('morro-bay', 'en').matchAll(/Fishing · Area estimate · (\d+)\/10/g)].map(m => m[1]), ['1','2','3','4']);
  assert.match(view('ventura', 'en'), /Fishing · 0\/10[\s\S]*Closure reported/);
  assert.doesNotMatch(view('ventura', 'es'), /3\/10/);
  assert.match(view('ventura', 'es'), /Pesca · 0\/10/);
});

test('highlights keep the public charter area, year and species together and separate from local access', () => {
  assert.deepEqual(annual.areas.flatMap(a => a.ports).sort(), Object.keys(directory.ports).sort());
  for (const area of annual.areas) for (const id of area.ports) for (const lang of ['en', 'es']) {
    const {strip, evidence} = portHighlights(id, lang);
    assert.ok(area.kept > 0 && area.kept % 1000 === 0 && area.boats > 0);
    assert.ok(strip.value.includes(area.area) && strip.value.includes(annual.source));
    assert.match(strip.value, /CDFW · 2025/);
    assert.equal(new Set(area.guides).size, 3);
    for (const key of area.guides) {
      assert.ok(!protectedFish.species.some(p => p.key === key && p.must_release));
      assert.ok(strip.value.includes('/species/' + key + (lang === 'es' ? '?lang=es' : '') + '"'));
    }
    assert.match(strip.value, /Strong months|Meses destacados/);
    assert.match(evidence.value, /RecFIN CTE001/);
    assert.doesNotMatch(strip.value, /undefined|null|NaN/);
  }
  const text = id => portHighlights(id, 'en').strip.value;
  assert.match(text('morro-bay'), /Avila Beach \/ Morro Bay.*14 charter boats.*78,000 blue rockfish kept/);
  assert.match(text('noyo-harbor'), /Fort Bragg \/ Eureka \/ Crescent City.*26 charter boats.*18,000 blue rockfish kept/);
  assert.match(text('shelter-cove'), /Nearby area · Fort Bragg/);
  assert.match(text('ventura'), /pier closure reported/);
  assert.doesNotMatch(text('ventura'), /1 pier/);
  assert.doesNotMatch(text('noyo-harbor'), /kayak launch/);
  assert.equal(portHighlights('unknown', 'en'), null);
});

test('every port renders its own references and caution in both languages even without a forecast', () => {
  for (const [id, site] of Object.entries(directory.ports)) for (const language of ['en', 'es']) {
    const {idea, spots, cautions, access, evidence} = plan(id, {language});
    const copy = PORT_PLAN_COPY[language];
    for (const [body, values] of [
      [idea, [copy.noTime, site.beach.name]],
      [spots, [site.beach.url, site.beach.name, site.shore?.name ?? copy.noPier, site.kayak?.name ?? copy.noKayak,
        site.ground?.name ?? copy.noGround, copy.caveat]],
      [cautions, [copy.caution[site.entrance.caution], site.entrance.url, copy.unknown, directory.protected_directory + site.protected.page]],
      [access, [site.launch.url, copy.launch[site.launch.kind], site.parking?.url ?? site.launch.url, copy.parking[site.parking?.kind ?? 'unknown']]],
      [evidence, [directory.reviewed_at]],
    ]) {
      assert.doesNotMatch(body.value, /\b(?:undefined|null|NaN|Invalid Date)\b/);
      const text = body.value.replaceAll('&amp;', '&').replaceAll('&#39;', "'");
      for (const value of values) assert.ok(value && text.includes(value), `${id} ${language} · ${value}`);
    }
    if (site.beach.notice) assert.ok(spots.value.includes(copy.notice[site.beach.notice]));
  }
});

test('parking guidance distinguishes a pass, day lot, overnight parking and actual trailer spaces', () => {
  for (const [id, english, spanish] of [
    ['crescent-city', 'annual', 'anual'], ['shelter-cove', 'beside', 'junto'],
    ['bodega-bay', 'day parking', 'uso diurno'], ['monterey', 'Waterfront Lot', 'Waterfront Lot'],
    ['long-beach', 'overnight', 'noche'], ['newport-beach', 'public lot', 'público'],
    ['oceanside', 'Lot 1', 'lote 1'],
  ]) {
    for (const [language, word] of [['en', english], ['es', spanish]]) {
      const access = plan(id, {language}).access.value;
      assert.ok(access.includes(word), id + ' ' + language);
      if (id === 'oceanside') {
        assert.ok(access.includes('/harbor/boating-services'));
        assert.match(access, language === 'en' ? /daytime.*paid/i : /día.*se paga/i);
      }
    }
  }
});

test('kayak ideas name the put-in, link the source and ask readers to check access', () => {
  for (const [id, name] of [['shelter-cove', 'Shelter Cove Boat Launch'], ['pillar-point', 'Perch Beach']]) {
    for (const language of ['en', 'es']) {
      const {idea, spots} = plan(id, {language});
      const copy = PORT_PLAN_COPY[language];
      assert.ok(idea.value.includes(name + '. ' + copy.daylight('8:00 AM–4:00 PM')));
      assert.ok(idea.value.includes(copy.kayakCheck));
      assert.ok(spots.value.includes(`href="${directory.ports[id].kayak.url}">${name}</a>`));
      assert.ok(spots.value.includes(copy.kayakCheck));
    }
  }
});

test('missing or restricted access is not offered as an open pier or a personal kayak launch', () => {
  assert.doesNotMatch(plan('ventura').idea.value, /Ventura Pier/);
  assert.match(plan('ventura').spots.value, /Closure reported/);
  assert.match(plan('shelter-cove').idea.value, /No confirmed pier or jetty/);
  assert.match(plan('noyo-harbor').idea.value, /Rentals only/);
  assert.match(plan('crescent-city').idea.value, /Older access listing/);
  assert.match(plan('port-san-luis').spots.value, /No overhead casts/);
  assert.match(plan('port-san-luis').spots.value, /Diablo Canyon security zone/);
});

test('a boat window needs a complete daylight block and a target must match the area and season', () => {
  const weather = {...defaults.weather, feels: 'nice', checkedAt: new Date(now).toISOString(),
    remaining: [{from: now, to: now + 7199999, ride: 'nice'}]};
  const before = {now: now - 1, weather};
  const trip = overrides => plan('morro-bay', {...before, open: ['albacore', 'rockfish'], ...overrides}).idea.value;
  const run = (id, opt = {}) => plan(id, {...before, ...opt}).run?.value ?? '';
  assert.equal(run('morro-bay', {now}), '', 'no run to a window starting this instant');
  assert.match(run('morro-bay'), /data-port-run="1,5"[^>]*data-block="120"/);
  assert.match(run('port-san-luis', {language: 'es'}), /data-port-run="4,6".*No podemos leer.*Tus límites.*velocidad/s);
  assert.equal(run('noyo-harbor'), '');
  assert.equal(run('morro-bay', {sunset: new Date(now + 7100000)}), '');
  assert.equal(run('morro-bay', {weather: {...weather, barAt: now}}), '');
  assert.equal(run('morro-bay', {weather: {...weather, feels: 'rough'}}), '');
  // A slow round trip hides the destination and its window together.
  const suggestion = trip().split('<span data-run-idea>')[1].split('</span>')[0];
  assert.match(suggestion, /1–5 nautical miles.*Rockfish.*8:00 AM–10:00 AM/);
  assert.match(trip().split('<span data-run-slow')[1], /Check the bar/);
  assert.doesNotMatch(trip(), /Albacore/);
  assert.doesNotMatch(trip({sunrise: new Date(now + 1)}), /Morro Bay coast/);
  assert.doesNotMatch(trip({sunset: new Date(now + 7100000)}), /Morro Bay coast/);
  assert.doesNotMatch(trip({sunset: null}), /Morro Bay coast|Invalid Date/);
  assert.doesNotMatch(trip({weather: {...weather, feels: 'unknown'}}), /Morro Bay coast/);
  assert.match(trip({open: []}), /Check the season/);
});

test('the bar link says listing, not observation, and Shelter Cove’s kayak link is the current operator', () => {
  assert.equal(PORT_PLAN_COPY.en.barSource, 'NWS bar listing');
  assert.equal(PORT_PLAN_COPY.es.barSource, 'Listado de barras del NWS');
  assert.equal(directory.ports['shelter-cove'].kayak.url, 'https://humboldtbay.org/shelter-cove-boat-launch');
  const cautions = plan('crescent-city', {weather: {...defaults.weather, regulated: true}}).cautions.value;
  assert.ok(cautions.includes('>NWS bar listing</a>') && !cautions.includes('NWS bar observations'));
});
