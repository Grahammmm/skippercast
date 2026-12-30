import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {build} from 'esbuild';
import {preparedRendererPlugins} from './helpers/esbuild-url.mjs';

const {outputFiles: [bundle]} = await build({
  stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {LeadRules} from './web/brief/Brief.tsx';
    export {RunLine} from './web/brief/Run.tsx';
    export {firstAnswer} from './web/first-answer.ts';
    export {cruiseSpeed, wantedHours} from './web/limits.ts';
    export {RulesLine} from './web/app/RulesCard.tsx';
    export {PlanRules} from './web/app/PlanRules.tsx';
    export {SavedTrips} from './web/app/TripAlerts.tsx';
    export {regionInfo} from './web/app/region-info.ts';
    export {markData} from './web/map/marks.ts';
    export {region, species, profile} from './web/state.ts';
    export {regsData} from './web/regs.ts';
    export {language} from './web/i18n.ts';
    export {targetsFor} from './web/species.ts';
    export {shellTargetText} from './web/app/CommandBar.tsx';
    export {rulesTargetName} from './web/rules-target-name.ts';
    export {h} from 'preact'; export {render} from 'preact-render-to-string';`},
  bundle: true, format: 'esm', platform: 'node', write: false, jsx: 'automatic', jsxImportSource: 'preact', plugins: preparedRendererPlugins,
});
const m = await import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString('base64')}`);
const cases = [['spear', 'cabezon-shallow-reef', 'Cabezon'], ['shore', 'surfperch', 'Barred surfperch']];
const languages = ['en', 'es'];

test('C1: full name precedence and all fallback paths', () => {
  const inputs = [
    ['reef', 'A member profile', 'Lingcod & rockfish'],
    ['surfperch', 'Published name / alias', 'Published name / alias'],
    ['cabezon', undefined, 'Cabezon'], // legacy id resolves to the picker entry
    ['surfperch', null, 'Barred surfperch'],
    ['surfperch', '', 'Barred surfperch'],
    ['dungeness-crab', undefined, 'Dungeness Crab'],
  ];
  for (const lang of languages) {
    assert.deepEqual(inputs.map(([id, name]) => m.rulesTargetName(id, name, lang)), inputs.map(row => row[2]), lang);
  }
});

test('C2: the Spanish picker and rules share the same untranslated name', () => {
  for (const [mode, id, label] of cases) {
    const option = m.targetsFor(mode, null, {}, id, {plansLoaded: false}).find(t => t.id === id);
    assert.deepEqual(languages.map(lang => m.shellTargetText(option, lang)), [label, label], id);
    assert.deepEqual(languages.map(lang => m.rulesTargetName(id, null, lang)), [label, label], id);
  }
});

test('C3: extraction preserves picker output, including plan override and title-cased rows', () => {
  const plans = {'cabezon-shallow-reef': {name: 'Published Cabezon plan'}, 'test-reef-fish': {methods: ['dive']}};
  assert.deepEqual(m.targetsFor('spear', null, plans, 'shared-link-target'), [
    {id: 'shared-link-target', label: 'Shared Link Target', group: 'link', state: 'unresearched'},
    {id: 'cabezon-shallow-reef', label: 'Published Cabezon plan', group: 'plan', state: 'plan'},
    {id: 'test-reef-fish', label: 'Test Reef Fish', group: 'plan', state: 'plan'},
  ]);
  assert.deepEqual(m.targetsFor('shore', null, {}), [
    {id: 'surfperch', label: 'Barred surfperch', group: 'profile', state: 'unresearched'},
    {id: 'halibut', label: 'California halibut', group: 'profile', state: 'unresearched'},
  ]);
});

const rules = {id: 'fixture-coast', timezone: 'America/Los_Angeles'};
const date = '2026-10-13', now = new Date('2026-10-12T18:00:00Z');
const area = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Fishing-Map/Central';
const cdfw = 'https://wildlife.ca.gov/Fishing/Ocean';
const entry = name => ({name, bag: '', size: '', season: '', windows: [], details: [], source_ids: ['area']});
const render = (lang, mode, target, profiles = {}) => {
  m.language.value = lang;
  m.region.value = rules.id;
  m.profile.value = mode;
  m.species.value = target;
  m.regionInfo.value = {...rules, rules};
  m.markData.value = {region: rules};
  // An actual registry for the region, but no matching record unless the test supplies one.
  m.regsData.value = {region: rules.id, data: {schema_version: 1, valid_from: '2026-01-01', valid_through: '2026-12-31',
    reviewed_at: now.toISOString(), rules_review_status: 'draft', common_notes: [], sources: {area: {url: area}}, checks: {}, species: profiles}};
  return [m.render(m.h(m.LeadRules, {date, now})), m.render(m.h(m.RulesLine, {mark: {id: 'spot:fixture'}})),
    m.render(m.h(m.PlanRules, {date, now: +now, species: target, region: rules}))];
};
const aria = html => [...html.matchAll(/aria-label="([^"]*)"/g)].map(m => m[1]);
const hrefs = html => [...html.matchAll(/href="([^"]*)"/g)].map(m => m[1]);
const surveyDate = '2026-12-26';
const surveyNow = Date.parse(`${surveyDate}T20:00:00Z`);
function ruleCards(lang, mode, id, date = surveyDate, target = 'reef') {
  const read = path => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url)));
  const region = read(`regions/${id}/region.json`), data = read(`dist/regions/${id}/regulations-startup.json`);
  data.reviewed_at = new Date(surveyNow).toISOString();
  data.rules_review_status = 'reviewed';
  for (const [key, source] of Object.entries(data.sources)) {
    source.approved_content_sha256 = 'a'.repeat(64);
    data.checks[key] = {url: source.url, normalization: source.normalization, status: 'unchanged', source_status: 'ok',
      content_sha256: source.approved_content_sha256, data_retrieved_at: data.reviewed_at};
  }
  m.language.value = lang;
  m.region.value = id;
  m.profile.value = mode;
  m.species.value = target;
  m.regionInfo.value = {...region, rules: region};
  m.markData.value = {region};
  m.regsData.value = {region: id, data};
  return [m.render(m.h(m.PlanRules, {date, now: surveyNow, species: target, region})),
    m.render(m.h(m.RulesLine, {mark: {id: 'spot:fixture'}}))];
}

test('AGE-11169: mark card and brief show every saved detail in registry order', t => {
  t.mock.timers.enable({apis: ['Date'], now: surveyNow});
  for (const [id, target, example] of [
    ['point-arguello-conception', 'rockfish', /1 copper, 2 canary, and 2 vermilion\/sunset/],
    ['point-arguello-conception', 'dungeness', /Crab loop traps or snares may have no more than six loops/],
    ['fort-bragg-point-arena', 'reef', /Rockfish \/ rock cod: Within the 10: at most 1 copper, 2 canary, and 2 vermilion\/sunset/],
  ]) {
    const [, card] = ruleCards('es', 'boat', id, surveyDate, target);
    const lead = m.render(m.h(m.LeadRules, {date: surveyDate, now: new Date(surveyNow)}));
    const profiles = m.regsData.value.data.species;
    const details = target === 'reef' ? ['lingcod', 'rockfish'].flatMap(id =>
      profiles[id].details.map(line => `${profiles[id].name}: ${line}`)) : profiles[target].details;
    assert.ok(details.some(line => example.test(line)), `${id}: registry still has the example`);
    for (const html of [card, lead]) {
      const list = /<ul lang="en">(.*?)<\/ul>/.exec(html)?.[1];
      assert.ok(list, `${id} ${target}: missing English rule details`);
      assert.equal(list, details.map(line => m.render(m.h('li', null, line))).join(''));
    }
  }
});

test('AGE-11169: details do not override closed, stale or unavailable rule states', t => {
  t.mock.timers.enable({apis: ['Date'], now: surveyNow});
  ruleCards('en', 'boat', 'point-arguello-conception', surveyDate, 'rockfish');
  const card = () => m.render(m.h(m.RulesLine, {mark: {id: 'spot:fixture'}}));
  const lead = date => m.render(m.h(m.LeadRules, {date, now: new Date(surveyNow)}));
  const detail = /1 copper, 2 canary, and 2 vermilion\/sunset/;
  const closed = lead('2027-01-01');
  assert.match(closed, /data-status="closed"/);
  assert.match(closed, /Outside the reviewed local season/);
  assert.match(closed, detail);
  m.regsData.value.data.checks = {};
  for (const html of [card(), lead(surveyDate)]) {
    assert.match(html, /data-status="unknown"/);
    assert.doesNotMatch(html, /data-status="open"|Verified/);
    assert.match(html, detail);
  }
  m.regsData.value = null;
  for (const html of [card(), lead(surveyDate)]) {
    assert.match(html, /data-status="unknown"/);
    assert.doesNotMatch(html, /<ul|1 copper/);
  }
});

for (const [lang, badge, conflict, method, allDepths, outside, limited] of [
  ['en', 'Check rules', /California and federal guidance differ/, /not spearfishing/, 'All depths', 'Outside 50-fm line', 'Open · limits'],
  ['es', 'Revisa las reglas', /Las indicaciones de California y las federales difieren/, /no a la pesca submarina/, 'Todas las profundidades', 'Fuera de la línea de 50 brazas', 'Abierto · con límites'],
]) {
  const federal = 'https://www.govinfo.gov/content/pkg/FR-2026-06-23/pdf/2026-12566.pdf';
  const southern = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Fishing-Map/Southern';
  function check(html, reason, source, mode) {
    assert.match(html, new RegExp(`data-status="unknown">${badge}<`), mode);
    assert.match(html, reason, mode);
    assert.ok(hrefs(html).includes(source), mode);
    assert.doesNotMatch(html, /data-status="(?:open|closed|restricted)"|Verified|Verificado|<ul/, mode);
    assert.ok(!html.includes(allDepths) && !html.includes(outside), mode);
  }
  test(`AGE-9362 ${lang}: planner and selected mark apply the SF boat conflict`, t => {
    t.mock.timers.enable({apis: ['Date'], now: surveyNow});
    for (const mode of ['boat', 'kayak']) for (const html of ruleCards(lang, mode, 'bodega-point-reyes')) check(html, conflict, federal, mode);
    for (const html of ruleCards(lang, 'shore', 'bodega-point-reyes')) {
      assert.match(html, /data-status="open"/);
      assert.ok(html.includes(allDepths));
    }
    assert.ok(!hrefs(ruleCards(lang, 'boat', 'bodega-point-reyes', '2027-01-01')[0]).includes(federal), 'planner uses the trip date');
  });
  test(`AGE-9362 ${lang}: planner and selected mark do not borrow Southern rod rules for spear`, t => {
    t.mock.timers.enable({apis: ['Date'], now: surveyNow});
    for (const html of ruleCards(lang, 'spear', 'san-diego')) check(html, method, southern, 'spear');
    for (const mode of ['boat', 'kayak']) for (const html of ruleCards(lang, mode, 'san-diego')) {
      assert.ok(html.includes(limited) && html.includes(outside), mode);
      assert.doesNotMatch(html, method);
    }
  });
  test(`AGE-9362 ${lang}: first answer, brief lead and boat run show the SF conflict`, () => {
    const date = '2026-12-27', now = new Date(`${date}T22:00:00Z`);
    ruleCards(lang, 'boat', 'bodega-point-reyes', date);
    const rules = m.regionInfo.value.rules, regs = m.regsData.value.data;
    const lead = m.render(m.h(m.LeadRules, {date, now}));
    check(lead, conflict, federal, 'brief lead');
    const answer = m.firstAnswer({verdict: null, rules, regs, target: 'reef', date, day: date, now, profile: 'boat', chosen: true, lang});
    assert.ok(answer.legalityNote.includes(badge));
    assert.match(answer.legalityNote, conflict);
    assert.equal(answer.rulesHref, federal);
    const shownRun = () => m.render(m.h(m.RunLine, {now, brief: {profile: 'boat', tiles: [], alerts: [], missing: [],
      windows: [{start: `${date}T22:00:00Z`, end: '2026-12-28T01:00:00Z', reasons: []}]},
    ranking: {picks: [{id: 'fixture', name: 'Test reef', nm: 3, basis: 'straight', kind: 'spot'}]}}));
    m.cruiseSpeed.value = 20;
    try {
      for (const hours of [2, null]) {
        m.wantedHours.value = hours;
        const run = shownRun();
        assert.match(run, /data-state="ok"/);
        assert.ok(run.includes(badge));
        assert.match(run, conflict);
        assert.ok(hrefs(run).includes(federal));
        assert.doesNotMatch(run, /data-kind="enough"|Up to .* fishing|Hasta .* de pesca/);
      }
    } finally {
      m.cruiseSpeed.value = m.wantedHours.value = null;
    }
  });
  test(`AGE-9362 ${lang}: saved reef trip cannot assert an opening without a fishing method`, t => {
    t.mock.timers.enable({apis: ['Date'], now: surveyNow});
    ruleCards(lang, 'shore', 'bodega-point-reyes');
    const region = m.regionInfo.value.rules, data = m.regsData.value.data;
    const draw = (date, id = region.id) => m.render(m.h(m.SavedTrips, {
      recaps: {upcoming: [{id: 'saved-reef', region: id, point: 'test-point', species: 'reef', date, start_hour: 7, end_hour: 12}], past: []},
      rules: {region, data}, names: {point: new Map(), species: new Map()}, remove: () => () => {}, useAgain: () => {},
    }));
    const rows = html => [...html.matchAll(/<p class="small" data-status="[^"]+">.*?<\/p>/g)].map(m => m[0]);
    for (const current of ['shore', 'boat']) {
      m.profile.value = current; // The currently selected method is not the saved trip's method.
      const readings = rows(draw('2026-12-27'));
      assert.equal(readings.length, 2);
      for (const [i, reading] of readings.entries()) {
        assert.match(reading, i === 0 ? /Lingcod/ : /rockfish/i);
        check(reading, conflict, federal, current);
        assert.deepEqual(hrefs(reading), [federal]);
      }
    }
    const beforeConflict = rows(draw('2026-11-30'));
    assert.equal(beforeConflict.length, 2);
    for (const reading of beforeConflict) {
      assert.match(reading, /data-status="open"/);
      assert.doesNotMatch(reading, conflict);
      assert.ok(!hrefs(reading).includes(federal), 'the trip date, not the current date, scopes the review');
    }
    const other = rows(draw('2026-12-27', 'san-diego'));
    assert.equal(other.length, 2);
    for (const reading of other) {
      assert.match(reading, /data-status="unknown"/);
      assert.ok(!hrefs(reading).includes(federal), 'no borrowing another region’s registry or warning');
    }
  });
}
const headings = html => [...html.matchAll(/<strong>([^<]*)<\/strong>/g)].map(m => m[1]);
const leadText = html => /<span [^>]*>([^<]*)<\/span> ([^<]*?\.) /.exec(html)?.slice(1).join(' ');
// Spoken copy = text nodes + aria-label values (other attributes are selectors/links). The display name is
// blanked first so 'surfperch' inside 'Barred surfperch' is not a leak; an extra standalone id still is.
const spokenCopy = html => [...html.replace(/<[^>]*>/g, '\n').split('\n'), ...aria(html)].map(s => s.trim()).filter(Boolean);
const rawIdLeaks = (html, target, label) => spokenCopy(html).filter(s => new RegExp(`(?<![\\w-])${target}(?![\\w-])`).test(s.split(label).join(' ')));
const words = {
  en: {lead: name => `Check rules ${name} tomorrow.`, glance: name => `Rules at a glance: ${name}`,
    link: (name, label = 'Official CDFW rules') => `${label} for ${name} (official page, opens in a new tab)`,
    plan: "Rules on the plan's date", official: 'Official rules', area: name => `Area regulations page, not specific to ${name}.`},
  es: {lead: name => `Revisa las reglas ${name} mañana.`, glance: name => `Reglas de un vistazo: ${name}`,
    link: (name, label = 'Reglas oficiales de CDFW') => `${label} para ${name} (página oficial, se abre en una pestaña nueva)`,
    plan: 'Reglas para la fecha del plan', official: 'Reglas oficiales', area: name => `Página de reglas del área, no específica de ${name}.`},
};

test('C4: all three surfaces retain their official destinations and unknown status', () => {
  for (const lang of languages) {
    const html = render(lang, 'spear', 'cabezon-shallow-reef');
    assert.deepEqual(html.map(hrefs), [[cdfw], [cdfw], [cdfw]], lang);
    assert.deepEqual(html.map(s => [...s.matchAll(/data-status="([^"]*)"/g)].map(m => m[1])),
      [['unknown', 'unknown'], ['unknown'], ['unknown', 'unknown']], lang);
  }
});

for (const lang of languages) {
  const copy = words[lang];
  for (const [mode, target, label] of cases) {
    test(`C5: ${lang} ${mode} uses the full picker name in all three rendered surfaces`, () => {
      const [lead, card, plan] = render(lang, mode, target);
      const link = copy.link(label);
      assert.deepEqual({lead: [leadText(lead), aria(lead)], card: aria(card), plan: [headings(plan), aria(plan)]}, {
        lead: [copy.lead(label), [link]], card: [copy.glance(label), link], plan: [[label], [copy.plan, link]],
      });
      // No raw id anywhere in the spoken copy: every text node and aria-label, not just the slots above.
      for (const html of [lead, card, plan]) assert.deepEqual(rawIdLeaks(html, target, label), [], 'raw target id leaked');
    });
  }

  test(`C5: ${lang} retains the registry wording, including the rules card's area note`, () => {
    const name = 'Reviewed surfperch name';
    const [lead, card, plan] = render(lang, 'shore', 'surfperch', {surfperch: entry(name)});
    const link = copy.link(name, copy.official);
    assert.deepEqual([leadText(lead), aria(lead)], [copy.lead(name), [link]]);
    assert.deepEqual([aria(card), /<p class="app-mark-regs-note">([^<]*)<\/p>/.exec(card)?.[1]], [
      [copy.glance(name), link], copy.area(name),
    ]);
    assert.deepEqual([headings(plan), aria(plan)], [[name], [copy.plan, link]]);
  });

  test(`C5: ${lang} keeps combined reef wording in the brief and card but two species links in the planner`, () => {
    const [lead, card] = render(lang, 'boat', 'reef', {lingcod: entry('Member profile')});
    const name = 'Lingcod &amp; rockfish'; // Preact HTML serialization of the literal ampersand.
    assert.deepEqual([leadText(lead), aria(lead), aria(card)], [copy.lead(name), [copy.link(name)], [copy.glance(name), copy.link(name)]]);
    const [, , plan] = render(lang, 'boat', 'reef');
    assert.deepEqual([headings(plan), aria(plan), hrefs(plan)], [
      ['Lingcod, Reef rockfish'], [copy.plan, copy.link('Lingcod'), copy.link('Reef rockfish')], [cdfw, cdfw],
    ]);
  });
}
