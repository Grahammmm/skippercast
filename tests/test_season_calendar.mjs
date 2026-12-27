import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import {build} from 'esbuild';
import {rendererPlugins} from './helpers/esbuild-url.mjs';
import {seasonYear} from '../web/season.ts';
import {speciesPage} from '../web/regs.ts';
import {prepareCatalogue} from '../web/i18n-catalogue.ts';
const root = new URL('..', import.meta.url).pathname;
const region = JSON.parse(readFileSync(new URL('./fixtures/regulations/fe61-v1.json', import.meta.url))).region;
const committed = JSON.parse(readFileSync(new URL('../dist/data/regulations.json', import.meta.url)));
function data(year = 2026) {
  const d = structuredClone(committed);
  d.rules_review_status = 'reviewed';
  d.valid_from = `${year}-01-01`; d.valid_through = `${year}-12-31`;
  for (const p of Object.values(d.species)) p.windows = [{start: d.valid_from, end: d.valid_through}];
  return d;
}
const month = (d, m, species = 'lingcod', year = 2026) => seasonYear(d, species, region, year).months[m - 1];
test('AGE-9362: January boat calendar flags cabezon and kelp greenling separately from the reef closure', async () => {
  const d = sfData();
  await prepareCatalogue('es');
  for (const [lang, label, reason] of [['en', 'Check rules', /cabezon and kelp greenling/], ['es', 'Revisa las reglas', /cabezón y la linga de algas/]]) {
    const {months} = seasonYear(d, 'reef', sf, 2027, lang, 'boat'), [jan] = months;
    assert.equal(jan.state, seasonYear(d, 'reef', sf, 2027, lang).months[0].state, 'rockfish and lingcod keep their existing state');
    assert.deepEqual(jan.relatedReview?.species, ['cabezon', 'kelp-greenling']);
    assert.equal(jan.relatedReview.label, label);
    assert.match(jan.relatedReview.reason, reason);
    assert.match(jan.relatedReview.link, /2027-New-and-Proposed/);
    for (const id of jan.relatedReview.species) {
      assert.equal(d.species[id], undefined, 'the notice works without a registry profile for the fish');
      const fish = seasonYear(d, id, sf, 2027, lang, 'boat').months[0];
      assert.equal(fish.state, 'check');
      assert.equal(fish.label, label);
    }
  }
  assert.equal(seasonYear(d, 'reef', sf, 2027, 'en', 'boat').months[3].relatedReview, undefined);
  assert.equal(seasonYear(null, 'reef', sf, 2027, 'en', 'kayak').months[0].relatedReview.label, 'Check rules');
  assert.equal(seasonYear(d, 'reef', sf, 2027, 'en', 'shore').months[0].relatedReview, undefined);
  assert.equal(seasonYear(d, 'reef', sf, 2026, 'en', 'boat').months[11].state, 'check', 'December does not repeat the old opening');
});
test('committed dates never extrapolate earlier months or next year; December 31 is included', () => {
  const s = seasonYear(committed, 'lingcod', region, 2026);
  assert.equal(s.months.length, 12);
  assert.ok(s.months.slice(0, 9).every(m => m.state === 'not-reviewed'));
  assert.ok(s.months.slice(9).every(m => m.state === 'open'));
  assert.equal(s.revision, committed.reviewed_at);
  assert.ok(s.link.href.startsWith('https://wildlife.ca.gov/'));
  // R4-SC-04: the registry now runs to 2027-03-31; Jan-Mar 2027 lingcod is closed (T14 CCR 27.40), everything after is unreviewed.
  const next = seasonYear(committed, 'lingcod', region, 2027).months;
  assert.ok(next.slice(0, 3).every(m => m.state === 'closed'));
  assert.ok(next.slice(3).every(m => m.state === 'not-reviewed'));
  const d = data(); d.valid_from = '2026-09-21'; d.valid_through = '2026-09-21';
  assert.equal(month(d, 9).state, 'not-reviewed', '21st is reviewed, other days are not');
  d.valid_from = '2026-09-01'; d.valid_through = '2026-09-30';
  assert.equal(month(d, 9).state, 'open', 'both period endpoints are inclusive');
});
test('window edges, first open run, no open days, and all restriction states', () => {
  const d = data(), p = d.species.lingcod;
  p.windows = [{start: '2026-01-01', end: '2026-01-15'}];
  assert.equal(month(d, 1).label, 'Part open: 1–15');
  assert.equal(month(d, 1).state, 'part');
  assert.equal(month(d, 2).state, 'closed');
  p.windows.push({start: '2026-01-20', end: '2026-01-25'});
  assert.equal(month(d, 1).label, 'Part open: 1–15, 20–25', 'every open run, not the first alone, the last alone or their union');
  p.windows = [{start: d.valid_from, end: d.valid_through, restriction: 'Synthetic limits'}];
  assert.equal(month(d, 1).state, 'limits'); assert.equal(month(d, 1).label, 'Open · limits');
  p.windows[0].requires_opening_review = true;
  assert.equal(month(d, 1).state, 'scheduled'); assert.equal(month(d, 1).label, 'Opener unconfirmed');
  p.windows[0].end = '2026-01-15';
  assert.equal(month(d, 1).label, 'Mixed', 'scheduled does not mean open');
  p.windows = [{start: d.valid_from, end: d.valid_through, geography: {kind: 'latitude-band', south: 34, north: 36, source_id: p.source_ids[0], note: 'Synthetic area'}}];
  assert.equal(month(d, 1).state, 'area'); assert.equal(month(d, 1).label, 'Choose fishing location');
  p.windows = [{start: d.valid_from, end: d.valid_through, start_at: '2026-01-01T08:00:00Z'}];
  assert.equal(month(d, 1).state, 'part', 'a timed opener is not all-day open');
});
test('a part month lists its open runs: two spelled out, the rest counted', () => {
  const d = data(), p = d.species.lingcod, w = (a, b, extra = {}) => ({start: `2026-01-${a}`, end: `2026-01-${b}`, ...extra});
  p.windows = [w('01', '05'), w('10', '12'), w('20', '31')];
  assert.equal(month(d, 1).label, 'Part open: 1–5, 10–12 and 1 more');
  p.windows = [w('01', '05'), w('10', '12'), w('15', '16'), w('20', '31')];
  assert.equal(month(d, 1).label, 'Part open: 1–5, 10–12 and 2 more');
  p.windows = [w('01', '03'), w('28', '31')];
  assert.equal(month(d, 1).label, 'Part open: 1–3, 28–31', 'a run may end on the last day');
  p.windows = [w('01', '05', {restriction: 'Synthetic limits'}), w('06', '10'), w('20', '20')];
  assert.equal(month(d, 1).label, 'Part open: 1–10, 20–20', 'open and limits days form one run');
  d.valid_through = '2026-01-28'; p.windows = [w('01', '05'), w('20', '28')];
  assert.equal(month(d, 1).label, 'Part open: 1–5, 20–28', 'a not-reviewed tail ends the last run');
  d.valid_through = '2026-12-31'; p.windows = [w('01', '05'), w('10', '12')];
  d.species.rockfish.windows = [w('03', '11')];
  assert.equal(month(d, 1, 'reef').label, 'Part open: 3–5, 10–11', 'reef months use the merged daily state');
  p.windows = [w('01', '05')];
  assert.equal(month(d, 1).label, 'Part open: 1–5', 'one run keeps its text');
});
test('reef uses the worse member each day, including geography and scheduled review', () => {
  const d = data(); d.species.rockfish.windows = [];
  assert.equal(month(d, 1, 'reef').state, 'closed');
  d.species.rockfish.windows = [{start: d.valid_from, end: d.valid_through, requires_opening_review: true}];
  assert.equal(month(d, 1, 'reef').state, 'scheduled');
  d.species.rockfish.windows[0] = {start: d.valid_from, end: d.valid_through, restriction: 'Synthetic limits'};
  assert.equal(month(d, 1, 'reef').state, 'limits');
  d.species.lingcod.windows = [];
  assert.equal(month(d, 1, 'reef').state, 'closed');
  d.species.rockfish.windows[0].geography = {kind: 'latitude-band', south: 34, north: 36, source_id: d.species.rockfish.source_ids[0], note: 'Synthetic area'};
  assert.equal(month(d, 1, 'reef').state, 'area');
});
test('mixed reviewed states with unreviewed days are mixed, not a fabricated closed month', () => {
  const d = data(); d.valid_from = '2026-01-10';
  d.species.lingcod.windows = [{start: '2026-01-10', end: '2026-01-15'}];
  assert.equal(month(d, 1).state, 'part'); assert.equal(month(d, 1).label, 'Part open: 10–15');
  for (const status of ['pending', 'changed', undefined]) {
    d.rules_review_status = status;
    assert.ok(seasonYear(d, 'lingcod', region, 2026).months.every(m => m.state === 'not-reviewed'));
  }
});
test('a cited page whose text is no longer the reviewed one leaves no month open or closed, also when it could not be read since', () => {
  const d = data(), [page] = d.species.lingcod.source_ids, was = structuredClone(d.checks[page]), year = (species = 'lingcod') => seasonYear(d, species, region, 2026);
  assert.equal(was.status, 'unchanged'); assert.equal(year().waiting, false); assert.ok(year().months.every(m => m.state === 'open'));
  for (const check of [{status: 'changed', content_sha256: 'a'.repeat(64)}, {status: 'unavailable', source_status: 'error', content_sha256: 'a'.repeat(64)}]) {
    d.checks[page] = {...was, ...check};
    for (const species of ['lingcod', 'reef']) { assert.equal(year(species).waiting, true); assert.ok(year(species).months.every(m => m.state === 'not-reviewed')); }
  }
  // On hold: no approved text. Read since, or not at all, or left out of the check.
  const approved = d.sources[page].approved_content_sha256; d.sources[page].approved_content_sha256 = null;
  for (const check of [{...was, status: 'unreviewed'}, {...was, status: 'unavailable', content_sha256: null}, undefined]) {
    d.checks[page] = check; assert.equal(year().waiting, true); assert.ok(year().months.every(m => m.state === 'not-reviewed'));
  }
  d.sources[page].approved_content_sha256 = approved;
  // Read before and the same, never read, or not asked for in this region: the reviewed dates stay, as before.
  for (const check of [{...was, status: 'unavailable'}, {...was, status: 'unavailable', content_sha256: null}, {status: 'out-of-scope', content_sha256: null}, undefined]) {
    d.checks[page] = check; assert.equal(year().waiting, false); assert.ok(year().months.every(m => m.state === 'open'));
  }
  // A page that this fish doesn't rest on.
  d.checks[page] = was; const other = Object.keys(d.sources).find(id => !d.species.lingcod.source_ids.includes(id) && !d.species.rockfish.source_ids.includes(id));
  d.checks[other] = {...d.checks[other], status: 'changed'}; assert.equal(year('reef').waiting, false);
  d.sources[other].approved_content_sha256 = null; assert.equal(year('reef').waiting, false);
});
test('invalid registry, inherited or missing target, and invalid year fail closed', () => {
  for (const edit of [d => { delete d.checks; }, d => { d.valid_from = '2026-02-30'; }, d => { d.species.lingcod.windows[0].start = 'invalid'; }]) {
    const d = data(); edit(d); assert.equal(seasonYear(d, 'lingcod', region, 2026), null);
  }
  for (const id of ['missing', '__proto__', 'constructor', 'toString']) assert.equal(seasonYear(data(), id, region, 2026), null);
  assert.equal(seasonYear(null, 'lingcod', region, 2026), null);
  for (const y of [NaN, 2026.5, -1]) assert.equal(seasonYear(data(), 'lingcod', region, y), null);
});
test('leap day, final day, and civil dates across LA DST do not slip into UTC dates', () => {
  const d = data(2028); d.species.lingcod.windows = [{start: '2028-02-29', end: '2028-02-29'}];
  assert.equal(month(d, 2, 'lingcod', 2028).label, 'Part open: 29–29');
  d.species.lingcod.windows = [{start: '2028-12-31', end: '2028-12-31'}];
  assert.equal(month(d, 12, 'lingcod', 2028).label, 'Part open: 31–31');
  d.species.lingcod.windows = [{start: '2028-03-12', end: '2028-03-13'}];
  assert.equal(month(d, 3, 'lingcod', 2028).label, 'Part open: 12–13');
});
test('strip has twelve word-labelled cells, safe link and no promises; Conditions uses the region year and shown target', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'season-')), out = join(dir, 'render.mjs');
  try {
    await build({stdin: {resolveDir: root, loader: 'ts', contents: `
      export {SeasonStrip} from './web/app/SeasonStrip.tsx';
      export {Conditions} from './web/app/views/Conditions.tsx';
      export {regionInfo} from './web/app/App.tsx';
      export {regsData} from './web/regs.ts';
      export {language} from './web/i18n.ts';
      export {prepareCatalogue} from './web/i18n-catalogue.ts';
      export * as state from './web/state.ts';
      export {render} from 'preact-render-to-string'; export {h} from 'preact';`},
      bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact', plugins: rendererPlugins});
    const m = await import(pathToFileURL(out).href), d = data();
    const render = props => m.render(m.h(m.SeasonStrip, {data: d, species: 'lingcod', region, year: 2026, ...props}));
    const html = render({});
    await context.test('C1: the species rules anchor follows the strip language without changing English bytes', async () => {
      const anchor = markup => markup.match(/<a\b[^>]*>[^<]*<\/a>/)?.[0];
      const link = '<a href="https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary" target="_blank" rel="noopener">';
      assert.equal(anchor(html), `${link}Official Lingcod rules</a>`);
      await m.prepareCatalogue('es');
      // Without forwarding the strip language, the same anchor still says "Official Lingcod rules".
      m.language.value = 'es';
      try {
        assert.equal(anchor(render({})), `${link}Reglas oficiales: Lingcod</a>`);
      } finally { m.language.value = 'en'; }
    });
    assert.equal((html.match(/<li\b/g) ?? []).length, 12);
    assert.match(html, /aria-label="Lingcod season 2026"/);
    assert.equal((html.match(/<span>Open<\/span>/g) ?? []).length, 12);
    assert.match(html, /From the reviewed rules \(revision/); assert.match(html, /Not legal advice/);
    assert.doesNotMatch(html, /\b(?:best|hot|bite|guarantee)/i);
    const moved = structuredClone(d); moved.checks[moved.species.lingcod.source_ids[0]].status = 'changed'; const held = render({data: moved});
    assert.match(held, /An official page behind these rules is waiting for our review, so we show no season here\. Check the official page\. <a href="https:\/\/wildlife\.ca\.gov/); assert.doesNotMatch(held, /<span>(?:Open|Closed)|revision/);
    assert.equal((held.match(/data-state="not-reviewed"/g) ?? []).length, 12);
    assert.equal(render({data: null}), ''); assert.equal(render({species: 'constructor'}), '');
    d.sources[d.species.lingcod.source_ids[0]].url = 'https://example.com/untrusted';
    assert.doesNotMatch(render({}), /href="https:\/\/example.com/);
    m.state.configureStore({v2: true, storage: null});
    m.state.syncFromURL('https://s.test/map?region=morro-bay&view=conditions&target=lingcod');
    m.regionInfo.value = {id: 'morro-bay', timezone: 'America/Los_Angeles', rules: {...region, id: 'morro-bay'}}; m.regsData.value = {region: 'morro-bay', data: d};
    const view = () => m.render(m.h(m.Conditions, {now: new Date('2027-01-01T07:30:00Z')}));
    assert.match(view(), /aria-label="Lingcod season 2026"/, 'still December 31 in LA');
    m.state.syncFromURL('https://s.test/map?region=morro-bay&view=conditions&target=rockfish');
    assert.match(view(), /aria-label="Rockfish \/ rock cod season 2026"/);
    m.regsData.value = {region: 'other', data: d};
    assert.doesNotMatch(view(), /class="app-season"/); assert.match(view(), /Current CDFW ocean fishing rules/);
  } finally { await rm(dir, {recursive: true, force: true}); }
});
test('structured 50-fathom access is Open · limits with or without prose; other access values are unchanged', () => {
  const d = data(), p = d.species.lingcod, full = extra => [{start: d.valid_from, end: d.valid_through, ...extra}];
  for (const access of ['shoreward-50fm', 'seaward-50fm']) for (const restriction of [undefined, 'Synthetic limits']) {
    p.windows = full({access, restriction});
    assert.ok(seasonYear(d, 'lingcod', region, 2026).months.every(m => m.state === 'limits' && m.label === 'Open · limits'), `${access} ${restriction}`);
  }
  for (const access of [undefined, '', 'unknown', 'SHOREWARD-50FM']) { p.windows = full({access}); assert.equal(month(d, 1).state, 'open', `access ${access}`); }
  p.windows = full({access: 'seaward-50fm', requires_opening_review: true}); assert.equal(month(d, 1).state, 'scheduled');
  p.windows = full({access: 'seaward-50fm', geography: {kind: 'latitude-band', south: 34, north: 36, source_id: p.source_ids[0], note: 'Synthetic area'}}); assert.equal(month(d, 1).state, 'area');
  p.windows = [{start: '2026-01-01', end: '2026-01-15', access: 'shoreward-50fm'}];
  assert.equal(month(d, 1).state, 'part'); assert.equal(month(d, 1).label, 'Part open: 1–15');
  p.windows = [{start: '2026-01-01', end: '2026-01-10', access: 'shoreward-50fm'}, {start: '2026-01-11', end: '2026-01-15'}];
  assert.equal(month(d, 1).label, 'Part open: 1–15', 'limited and open days form one run');
  p.windows = [];
  assert.equal(month(d, 1).state, 'closed');
  d.species.rockfish.windows = full({}); p.windows = full({access: 'shoreward-50fm'});
  assert.equal(month(d, 1, 'reef').state, 'limits');
  d.species.rockfish.windows = [];
  assert.equal(month(d, 1, 'reef').state, 'closed', 'a closed member wins over a limited one');
  d.species.rockfish.windows = full({}); d.rules_review_status = 'pending';
  assert.equal(month(d, 1, 'reef').state, 'not-reviewed');
  d.rules_review_status = 'reviewed'; d.valid_from = '2026-06-01';
  assert.equal(month(d, 1, 'reef').state, 'not-reviewed', 'outside the review interval');
});

const AREA = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Fishing-Map/San-Francisco';
const sf = JSON.parse(readFileSync(new URL('../regions/bodega-point-reyes/region.json', import.meta.url)));
const sfData = () => JSON.parse(readFileSync(new URL('../dist/' + sf.assets.regulations.replace(/^\//, ''), import.meta.url)));
const href = (d, species = 'halibut') => seasonYear(d, species, sf, 2026).link.href;
test('committed halibut calendar links its cited area page; lingcod and reef keep groundfish', () => {
  const d = sfData();
  assert.equal(speciesPage(d, 'halibut', sf), null);
  assert.equal(href(d), AREA);
  assert.equal(seasonYear(d, 'halibut', sf, 2026).link.label, 'Official rules');
  assert.match(href(d, 'lingcod'), /Groundfish-Summary$/);
  assert.match(href(d, 'reef'), /Groundfish-Summary$/);
});
test('area fallback: first cited safe area wins; uncited, unsafe and absent areas fall back; dates unchanged', () => {
  const d = sfData(), ids = d.species.halibut.source_ids;
  const before = JSON.stringify(seasonYear(d, 'halibut', sf, 2026).months);
  const second = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Fishing-Map/Central';
  d.sources['x-second'] = {...d.sources[ids.find(i => d.sources[i].url === AREA)], url: second};
  d.species.halibut.source_ids = [...ids, 'x-second'];
  assert.equal(href(d), AREA, 'first cited area wins');
  const unsafe = u => { const e = sfData(); e.sources['x-bad'] = {url: u}; e.species.halibut.source_ids = ['x-bad', ...ids]; return e; };
  for (const u of ['http://wildlife.ca.gov/Fishing/Ocean/Regulations/Fishing-Map/Bad', 'https://u:p@wildlife.ca.gov/Fishing/Ocean/Regulations/Fishing-Map/Bad', 'https://evil.example/Fishing/Ocean/Regulations/Fishing-Map/Bad', 'not a url'])
    assert.equal(href(unsafe(u)), AREA, u);
  const none = sfData(); none.species.halibut.source_ids = ids.filter(i => none.sources[i].url !== AREA);
  assert.match(href(none), /Groundfish-Summary$/, 'no cited area keeps the old fallback');
  const uncited = sfData(); uncited.species.halibut.source_ids = none.species.halibut.source_ids; uncited.species.halibut.primary_source_id = undefined;
  assert.match(href(uncited), /Groundfish-Summary$/, 'an uncited area elsewhere in data.sources is not used');
  assert.equal(JSON.stringify(seasonYear(sfData(), 'halibut', sf, 2026).months), before);
  assert.equal(seasonYear(sfData(), 'halibut', sf, 99999), null);
});
test('halibut calendar renders the area anchor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'season-')), out = join(dir, 'render.mjs');
  try {
    await build({stdin: {resolveDir: root, loader: 'ts', contents: `export {SeasonStrip} from './web/app/SeasonStrip.tsx'; export {render} from 'preact-render-to-string'; export {h} from 'preact';`},
      bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact', plugins: rendererPlugins});
    const m = await import(pathToFileURL(out).href), d = sfData();
    const html = species => m.render(m.h(m.SeasonStrip, {data: d, species, region: sf, year: 2026}));
    const h = html('halibut');
    assert.ok(h.includes(`href="${AREA}"`));
    assert.equal((h.match(/<li\b/g) ?? []).length, 12);
    assert.match(h, /Not legal advice/);
    assert.match(html('lingcod'), /href="[^"]*Groundfish-Summary"/);
    assert.match(html('reef'), /href="[^"]*Groundfish-Summary"/);
  } finally { await rm(dir, {recursive: true, force: true}); }
});
