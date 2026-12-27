// AGE-4169 (duet #299): the "Common questions" card and FAQPage JSON-LD on port and species pages. An answer shows
// only on the species or port its official source is about, with that source and its dates, and leaves the page when
// its review date passes, or while the rules card holds back or changes a limit it states. Offline: node:sqlite D1, rendered through the page functions and the Worker.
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
const {QUESTIONS, questionsFor, questionsBlock, agreesWithRules} = await import('../server/advisor/pages/questions.ts');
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
/** One advisor_rules row for bluefin, as the reviewed import writes it. */
const bluefinRule = (sql, over = {}) => {
  const row = {id: 'bluefin-1', region: '*', jurisdiction: 'california-central', species_key: 'bluefin', species_label: 'Pacific bluefin tuna', bag_limit: 2, season_open: '01-01', season_close: '12-31',
    source_name: 'CDFW 14 CCR 28.38', source_url: 'https://wildlife.ca.gov/', reviewed_at: '2026-12-11', review_due: '2027-03-01', status: 'active', updated_by: 'test', updated_at: '2026-12-11T00:00:00.000Z', ...over};
  sql.prepare(`INSERT INTO advisor_rules(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
};
const OFFICIAL = ['wildlife.ca.gov', 'www.portofsandiego.org'];

test('every catalogue answer has both languages, an official source, dates, and pages that exist', () => {
  assert.equal(new Set(QUESTIONS.map(q => q.id)).size, QUESTIONS.length);
  const release = protectedFish.species.filter(s => s.must_release).map(s => s.key);
  for (const q of QUESTIONS) {
    for (const l of ['en', 'es']) for (const text of [q.question[l], q.answer[l]]) {
      assert.ok(text.trim(), q.id);
      assert.doesNotMatch(text, /\bfree\b|\bgratis\b|guarantee|garantiz|\bsafe\b|\bsegur[oa]s?\b|hot ?spot|%/i, `${q.id}: ${text}`);
    }
    for (const source of [q.source, ...(q.also ? [q.also] : [])]) {
      assert.ok(OFFICIAL.includes(new URL(source.url).hostname), source.url);
      assert.ok(source.updated === null || source.updated <= q.checked, q.id);
    }
    assert.ok(q.bag_limit === undefined || !q.ports, `${q.id}: a daily limit goes only on a species page, beside its rules card`);
    assert.ok(q.checked < q.review_due && Date.parse(q.review_due) - Date.parse(q.checked) <= 92 * 86400000, `${q.id}: read again within about three months`);
    assert.ok((q.species ?? []).length + (q.ports ?? []).length > 0, q.id);
    for (const key of q.species ?? []) assert.ok(SPECIES_PAGE_KEYS.includes(key) && !release.includes(key), `${q.id}: ${key}`);
    for (const id of q.ports ?? []) assert.ok(PORT_IDS.has(id), `${q.id}: ${id}`);
  }
});

test('the bluefin answer states the limit the rules table has', () => {
  const rows = rules.filter(r => r.species_key === 'bluefin');
  assert.ok(rows.length && rows.every(r => r.bag_limit === 2));
  const q = QUESTIONS.find(q => q.id === 'bluefin-limit');
  assert.equal(q.bag_limit, 2);
  assert.match(q.answer.en, /^Two fish a day/);
});

// The limit covers every bluefin a person holds (14 CCR 28.38(b)); only a declared multi-day trip allows more (27.15).
dbTest('the bluefin page says the limit is also a possession limit, with the declared multi-day exception and both sources', async () => {
  const {sql, db} = advisorDatabase();
  bluefinRule(sql);
  const says = {en: [/no more than two in your possession, wherever you caught them/, /filed Declaration for Multi-Day Fishing Trip you may possess up to three daily limits, six bluefin, but still take no more than two in one day/],
    es: [/no más de dos en tu poder, sin importar dónde los pescaste/, /declaración presentada de viaje de pesca de varios días .*hasta tres límites diarios, seis atunes aleta azul, pero no pescar más de dos en un mismo día/]};
  for (const language of ['en', 'es']) {
    const page = await speciesPage({DB: db}, 'bluefin', language, settings, deps), card = unescape(page.match(/<section class="adv-card" id="questions"[\s\S]*?<\/section>/)[0]);
    for (const text of [card, faq(page).mainEntity[0].acceptedAnswer.text]) for (const rule of says[language]) assert.match(text, rule);
    assert.ok(card.includes('28.38(b)') && card.includes('27.15'));
  }
});

// 14 CCR 28.65(d) has no exception for San Francisco Bay, whose three hooks (28.65(a)) are for other fish.
dbTest('no groundfish page offers more than two hooks', async () => {
  const {db} = advisorDatabase(), q = QUESTIONS.find(q => q.id === 'groundfish-hooks');
  for (const key of q.species) for (const language of ['en', 'es']) {
    const page = await speciesPage({DB: db}, key, language, settings, deps), text = faq(page).mainEntity.find(m => m.name === q.question[language]).acceptedAnswer.text;
    assert.match(text, language === 'en' ? /only one line with no more than two hooks/ : /solo una línea con dos anzuelos como máximo/);
    for (const shown of [text, unescape(page.match(/<section class="adv-card" id="questions"[\s\S]*?<\/section>/)[0])]) assert.doesNotMatch(shown, /three hooks|tres anzuelos|San Francisco/i, key);
  }
});

dbTest('an answer that states a limit is shown only while the rules card shows the same limit, in the text and the JSON-LD', async () => {
  const cases = {
    'no rule': [[], false], 'the same limit': [[{}], true], 'the same limit in two areas': [[{}, {id: 'b2', jurisdiction: 'california-southern'}], true],
    'a changed limit': [[{bag_limit: 1}], false], 'closed': [[{bag_limit: 0}], false], 'no limit given': [[{bag_limit: null}], false], 'changed in one area': [[{}, {id: 'b2', jurisdiction: 'california-southern', bag_limit: 1}], false],
    'under review': [[{status: 'review'}], false], 'imported, not confirmed': [[{status: 'review', updated_by: 'import-rules', import_origin: 'ca-rules-2026'}], false],
    'under review in one area': [[{}, {id: 'b2', jurisdiction: 'california-southern', status: 'review'}], false],
    'past its review date': [[{review_due: '2026-12-21'}], false], 'reviewed in the future': [[{reviewed_at: '2026-12-30'}], false], 'season unreadable': [[{season_open: '13-40'}], false],
  };
  for (const [name, [rows, shown]] of Object.entries(cases)) for (const language of ['en', 'es']) {
    const {sql, db} = advisorDatabase();
    for (const row of rows) bluefinRule(sql, row);
    const page = await speciesPage({DB: db}, 'bluefin', language, settings, deps);
    assert.deepEqual([page.includes('id="questions"'), Boolean(faq(page))], [shown, shown], `${name}, ${language}`);
    if (!shown) assert.doesNotMatch(page, /Two fish a day|Dos peces al día/, name);
  }
  assert.equal(agreesWithRules({}, []), true, 'an answer without a limit needs no rule');
});

test('an answer without a complete source, not yet checked or past review is never shown', () => {
  const good = QUESTIONS.find(q => q.id === 'bluefin-limit'), show = (over, today = TODAY) => questionsFor('species', 'bluefin', today, [{...good, ...over}]).length;
  assert.equal(show({}), 1);
  assert.equal(show({}, good.review_due), 1, 'the review day itself');
  assert.equal(show({}, '2027-03-22'), 0, 'the day after');
  assert.equal(show({}, '2026-12-20'), 0, 'before it was checked');
  for (const source of [undefined, {...good.source, url: ''}, {...good.source, url: 'http://wildlife.ca.gov/'}, {...good.source, name: ''}, {...good.source, updated: 'soon'}]) assert.equal(show({source}), 0, JSON.stringify(source));
  assert.equal(show({review_due: 'never'}), 0);
  assert.equal(show({also: {...good.also, url: ''}}), 0, 'a second source must be complete too');
  assert.deepEqual(questionsBlock([], 'en'), {card: '', questions: []});
  assert.deepEqual(questionsFor('ports', 'bluefin', TODAY), [], 'a species is not a port');
});

dbTest('species pages: the card shows each answer with its source and dates, and the JSON-LD says the same, in both languages', async () => {
  const {sql, db} = advisorDatabase();
  bluefinRule(sql);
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
  const {sql, db} = advisorDatabase();
  bluefinRule(sql, {review_due: '2027-12-31'});
  const late = {...deps, clock: () => Date.parse('2027-03-22T19:00:00Z')};
  for (const [key, d] of [['yellowtail', deps], ['yelloweye', deps], ['cowcod', deps], ['lingcod', late], ['bluefin', late]]) {
    const page = await speciesPage({DB: db}, key, 'en', settings, d);
    assert.ok(!page.includes('id="questions"') && !faq(page), key);
  }
});

dbTest('port pages: only the ports the source covers; a noindex page shows the card without JSON-LD', async () => {
  const {db} = advisorDatabase();
  const body = async (id, language = 'en') => (await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, id, language, settings, deps)).body;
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
  // AGE-3645: /species/lingcod is an answer page while these are off (tests/test_species_answers.mjs); vermilion has only the advisor's.
  const response = await worker.fetch(new Request('https://skippercast.com/species/vermilion'), {DB: db, ASSETS: {fetch: async () => new Response('site', {status: 299})}});
  assert.equal(response.status, 404);
});
