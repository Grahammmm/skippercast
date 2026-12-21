// AGE-4169 (duet #299): the "Common questions" card and FAQPage JSON-LD on port and species pages. An answer shows
// only on the species or port its official source is about, with that source and its dates, and leaves the page when
// its review date passes. Offline: node:sqlite D1, rendered through the page functions and the Worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import protectedFish from '../catalog/advisor/protected.json' with {type: 'json'};
import rules from '../catalog/advisor/ca-rules-2026.json' with {type: 'json'};

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'southern-california': read('../regions/southern-california/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = '0123456789';
globalThis.ADVISOR_ASSETS = {};
const {default: worker} = await import('../server/index.ts');
const {QUESTIONS, questionsFor, questionsBlock} = await import('../server/advisor/pages/questions.ts');
const {SPECIES_PAGE_KEYS, speciesPage} = await import('../server/advisor/pages/species.ts');
const {portPage} = await import('../server/advisor/pages/port.ts');
const {layout, html} = await import('../server/advisor/pages/render.ts');
const {PORT_IDS} = await import('../server/advisor/links.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-22T19:00:00Z'), TODAY = '2026-12-22';
const settings = {publicBase: 'https://skippercast.com', number: null, regionDefault: 'morro-bay', enabled: false};
const deps = {clock: () => NOW, feeds: async () => { throw Error('offline'); }};
const ld = page => JSON.parse(page.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
const faq = page => ld(page).find(node => node['@type'] === 'FAQPage');
const unescape = s => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const OFFICIAL = ['wildlife.ca.gov', 'www.portofsandiego.org'];

test('every catalogue answer has both languages, an official source, dates, and pages that exist', () => {
  assert.equal(new Set(QUESTIONS.map(q => q.id)).size, QUESTIONS.length);
  const release = protectedFish.species.filter(s => s.must_release).map(s => s.key);
  for (const q of QUESTIONS) {
    for (const l of ['en', 'es']) for (const text of [q.question[l], q.answer[l]]) {
      assert.ok(text.trim(), q.id);
      assert.doesNotMatch(text, /\bfree\b|\bgratis\b|guarantee|garantiz|\bsafe\b|\bsegur[oa]s?\b|hot ?spot|%/i, `${q.id}: ${text}`);
    }
    assert.ok(OFFICIAL.includes(new URL(q.source.url).hostname), q.source.url);
    assert.ok(q.source.updated === null || q.source.updated <= q.checked, q.id);
    assert.ok(q.checked < q.review_due && Date.parse(q.review_due) - Date.parse(q.checked) <= 92 * 86400000, `${q.id}: read again within about three months`);
    assert.ok((q.species ?? []).length + (q.ports ?? []).length > 0, q.id);
    for (const key of q.species ?? []) assert.ok(SPECIES_PAGE_KEYS.includes(key) && !release.includes(key), `${q.id}: ${key}`);
    for (const id of q.ports ?? []) assert.ok(PORT_IDS.has(id), `${q.id}: ${id}`);
  }
});

test('the bluefin answer states the limit the rules table has', () => {
  const rows = rules.filter(r => r.species_key === 'bluefin');
  assert.ok(rows.length && rows.every(r => r.bag_limit === 2));
  assert.match(QUESTIONS.find(q => q.id === 'bluefin-limit').answer.en, /^Two fish a day/);
});

test('an answer without a complete source, not yet checked or past review is never shown', () => {
  const good = QUESTIONS.find(q => q.id === 'bluefin-limit'), show = (over, today = TODAY) => questionsFor('species', 'bluefin', today, [{...good, ...over}]).length;
  assert.equal(show({}), 1);
  assert.equal(show({}, good.review_due), 1, 'the review day itself');
  assert.equal(show({}, '2027-03-22'), 0, 'the day after');
  assert.equal(show({}, '2026-12-20'), 0, 'before it was checked');
  for (const source of [undefined, {...good.source, url: ''}, {...good.source, url: 'http://wildlife.ca.gov/'}, {...good.source, name: ''}, {...good.source, updated: 'soon'}]) assert.equal(show({source}), 0, JSON.stringify(source));
  assert.equal(show({review_due: 'never'}), 0);
  assert.deepEqual(questionsBlock([], 'en'), {card: '', questions: []});
  assert.deepEqual(questionsFor('ports', 'bluefin', TODAY), [], 'a species is not a port');
});

dbTest('species pages: the card shows each answer with its source and dates, and the JSON-LD says the same, in both languages', async () => {
  const {db} = advisorDatabase();
  for (const [key, ids] of [['lingcod', ['groundfish-hooks', 'groundfish-boat-or-shore']], ['bluefin', ['bluefin-limit']], ['lobster', ['lobster-opening-hoop-nets']], ['dungeness', ['crab-pier-gear']]])
    for (const language of ['en', 'es']) {
      const page = await speciesPage({DB: db}, key, language, settings, deps), shown = questionsFor('species', key, TODAY);
      assert.deepEqual(shown.map(q => q.id), ids);
      const card = unescape(page.match(/<section class="adv-card" id="questions"[\s\S]*?<\/section>/)[0]);
      for (const q of shown) {
        assert.ok(card.includes(`<h3>${q.question[language]}</h3>`) && card.includes(`<p>${q.answer[language]}</p>`), `${key} ${language}`);
        assert.ok(card.includes(`href="${q.source.url}"`) && card.includes('2026'), q.source.url);
      }
      const node = faq(page);
      assert.equal(node['@context'], 'https://schema.org');
      assert.equal(node.inLanguage, language);
      assert.equal(node.url, `https://skippercast.com/species/${key}${language === 'es' ? '?lang=es' : ''}`);
      assert.deepEqual(node.mainEntity, shown.map(q => ({'@type': 'Question', name: q.question[language], acceptedAnswer: {'@type': 'Answer', text: q.answer[language]}})));
    }
});

dbTest('no card and no FAQPage: a fish without a question, a release-only fish, and any fish after the review date', async () => {
  const {db} = advisorDatabase();
  const late = {...deps, clock: () => Date.parse('2027-03-22T19:00:00Z')};
  for (const [key, d] of [['yellowtail', deps], ['yelloweye', deps], ['cowcod', deps], ['lingcod', late], ['bluefin', late]]) {
    const page = await speciesPage({DB: db}, key, 'en', settings, d);
    assert.ok(!page.includes('id="questions"') && !faq(page), key);
  }
});

dbTest('port pages: only the ports the source covers; a noindex page shows the card without JSON-LD', async () => {
  const {db} = advisorDatabase();
  const body = async (id, language = 'en') => (await portPage({DB: db}, id, language, settings, deps)).body;
  const titles = page => [...page.matchAll(/<section class="adv-card" id="questions"[\s\S]*?<\/section>/g)].flatMap(m => [...m[0].matchAll(/<h3>(.*?)<\/h3>/g)].map(h => unescape(h[1])));
  const title = (id, l = 'en') => QUESTIONS.find(q => q.id === id).question[l];
  assert.deepEqual(titles(await body('morro-bay')), [], 'north of Point Arguello');
  assert.deepEqual(titles(await body('dana-point')), [title('ocean-enhancement'), title('dana-point-mpa')]);
  assert.deepEqual(titles(await body('san-diego', 'es')), [title('ocean-enhancement', 'es'), title('san-diego-ramps', 'es')]);
  const preview = await body('san-diego');
  assert.match(preview, /<meta name="robots" content="noindex">/);
  assert.equal(faq(preview), undefined);
});

test('FAQPage JSON-LD follows indexability and cannot break out of its script', () => {
  const page = noindex => layout({language: 'en', kind: 'port', path: '/ports/morro-bay', title: 't', description: 'd', crumbs: [], noindex, questions: [{question: 'Q</script><b>?', answer: 'A'}], body: html`x`}, settings);
  assert.equal(faq(page(false)).mainEntity[0].name, 'Q</script><b>?');
  assert.ok(!page(false).includes('Q</script>'));
  assert.equal(faq(page(true)), undefined);
});

dbTest('the pages stay off until PUBLIC_PAGES_ENABLED or the advisor is on', async () => {
  const {db} = advisorDatabase();
  const response = await worker.fetch(new Request('https://skippercast.com/species/lingcod'), {DB: db, ASSETS: {fetch: async () => new Response('site', {status: 299})}});
  assert.equal(response.status, 404);
});
