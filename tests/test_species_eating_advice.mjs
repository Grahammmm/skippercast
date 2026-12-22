// AGE-3645 (Duet task Grahammmm/duet-hermes#585): a species page shows the state's eating advice for its fish. The posters
// were read as images on 2026-12-22. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.BUILD_ID = '0123456789';
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.ADVISOR_ASSETS = {};
const {default: worker} = await import('../server/index.ts');
const {pagesDeps} = await import('../server/routes/advisor.ts');
pagesDeps.clock = () => Date.parse('2026-12-22T18:00:00Z');

const {species, posters} = read('../catalog/advisor/species-eating-advice.json');
const pages = read('../catalog/advisor/species-pages.json').species;
// Servings a week, [women 18 to 49 and children, other adults], 0 is "do not eat".
const TABLE = {
  'sand-bass': {'santa-monica': [0, 0], 'san-diego-bay': [0, 1], coast: [1, 2]}, 'spotted-bass': {'san-diego-bay': [0, 1]}, barracuda: {'santa-monica': [0, 1]},
  'kelp-bass': {'santa-monica': [1, 1], coast: [1, 2]}, halibut: {'san-francisco-bay': [1, 2], 'santa-monica': [1, 2]}, salmon: {'san-francisco-bay': [2, 5]},
  lingcod: {coast: [1, 2]}, cabezon: {coast: [1, 2]}, lobster: {'san-diego-bay': [1, 2]}, rockfish: {coast: null, 'santa-monica': [1, 2]},
  copper: {coast: [0, 1], 'santa-monica': [1, 2]}, gopher: {coast: [0, 1], 'santa-monica': [1, 2]},
  black: {coast: [1, 4], 'santa-monica': [1, 2]}, blue: {coast: [1, 4], 'santa-monica': [1, 2]}, vermilion: {coast: [1, 4], 'santa-monica': [1, 2]},
  canary: {'santa-monica': [1, 2]}, bocaccio: {'santa-monica': [1, 2]}, chilipepper: {'santa-monica': [1, 2]},
};
const PLACE = {'santa-monica': /Santa Monica Pier south to Seal Beach Pier/, coast: /open coast without its own local advice/, 'san-diego-bay': /San Diego Bay/, 'san-francisco-bay': /San Francisco Bay/};
const N = ['', 'one', 'two', 'three', 'four', 'five'], WOMEN = 'women aged 18 to 49 and children';

test('every fish on a poster has its servings for both groups, and names the place and the poster', () => {
  assert.deepEqual(Object.keys(species).sort(), Object.keys(TABLE).sort());
  for (const [key, places] of Object.entries(TABLE)) {
    const {en, posters: cited} = species[key];
    assert.ok(pages[key], key);
    assert.match(en, / Look up the advice for the place you fish\.$/, key);
    for (const [place, servings] of Object.entries(places)) {
      assert.ok(cited.includes(place) && posters[place].url.startsWith('https://oehha.ca.gov/'), `${key}: ${place}`);
      const sentence = en.split(/(?<=\.) /).find(s => PLACE[place].test(s));
      assert.ok(sentence, `${key}: ${place}`);
      if (!servings) continue;
      const [women, others] = servings;
      if (!women && !others) assert.match(sentence, /tells everyone not to eat/, key);
      else if (!women) assert.match(sentence, new RegExp(`tells ${WOMEN} not to eat .*no more than ${N[others]} servings? a week for other adults`), key);
      else if (women === others) assert.match(sentence, new RegExp(`${N[women]} servings? a week for everyone`), key);
      else assert.match(sentence, new RegExp(`${N[women]}\\b.* for ${WOMEN}, and ${N[others]} for other adults`), key);
    }
  }
  assert.match(species.rockfish.en, /not to eat black-and-yellow, China, copper or gopher rockfish.*For black, blue, brown, kelp, olive, rosethorn and vermilion rockfish/);
});

test('the page shows it with its sources in both languages; a fish no poster names shows no such card', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase(), env = {PUBLIC_PAGES_ENABLED: 'true', DB: db, ASSETS: {fetch: async () => new Response('site', {status: 299})}};
  const page = async path => (await worker.fetch(new Request('https://skippercast.com' + path), env)).text();
  try {
    for (const [key, {en, posters: cited}] of Object.entries(species)) for (const lang of ['', '?lang=es']) {
      const html = await page(`/species/${key}${lang}`), card = html.split('id="eat-title"')[1]?.split('</section>')[0] ?? '';
      assert.ok(card.includes(`<p lang="en">${en}</p>`), key + lang);
      for (const id of cited) assert.ok(card.includes(`href="${posters[id].url}"`), `${key}: ${id}`);
      assert.match(card, lang ? /22 dic 2026/ : /checked Dec 22, 2026/, key);
    }
    assert.ok((await page('/species/sand-bass')).includes('eating advice for barred sand bass?</h2>'));
    for (const key of ['yellowtail', 'cowcod']) assert.ok(!(await page(`/species/${key}`)).includes('id="eat-title"'), key);
  } finally { sql.close(); }
});
