// All modes are in the shared response. No map data or visitor profile is needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import directory from '../catalog/advisor/port-access.json' with {type: 'json'};
import {PORT_PLAN_COPY} from '../web/advisor/port-plan-copy.ts';

globalThis.REGIONS = {};
globalThis.DEPLOYMENT = {allowed_origins: []};
const {portPlan} = await import('../server/advisor/pages/port-plan.ts');

const now = Date.parse('2026-12-11T16:00:00Z');
const defaults = {
  now, sunrise: new Date(now - 3600000), sunset: new Date(now + 8 * 3600000),
  language: 'en', clock: new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit'}),
  weather: {feels: 'unknown', remaining: [], warnings: [], checkedAt: null},
  open: [],
};
const plan = (id, overrides) => portPlan({...defaults, id, ...overrides});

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
  const trip = overrides => plan('morro-bay', {weather, open: ['albacore', 'rockfish'], ...overrides}).idea.value;
  assert.match(trip(), /1–5 nautical miles.*Rockfish.*8:00 AM–10:00 AM/);
  assert.doesNotMatch(trip(), /Albacore/);
  assert.doesNotMatch(trip({sunrise: new Date(now + 1)}), /Morro Bay coast/);
  assert.doesNotMatch(trip({sunset: new Date(now + 7100000)}), /Morro Bay coast/);
  assert.doesNotMatch(trip({sunset: null}), /Morro Bay coast|Invalid Date/);
  assert.doesNotMatch(trip({weather: {...weather, feels: 'unknown'}}), /Morro Bay coast/);
  assert.match(trip({open: []}), /Check the season/);
});
