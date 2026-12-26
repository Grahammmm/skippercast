// AGE-915 (duet #414): fixed guest pages have no expiry, so what they say must stay true across January 1, 2027.
// Bug caught: a page that offers a measurement, or a crab trap ban, after the day it ended. Values were read on 2026-12-22 in
// 14 CCR 28.25, 28.30, 28.32 and 28.35 (FGC Sport Fishing 2026, effective January 1, 2027) and in CDFW's December 18 notice.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync, readdirSync} from 'node:fs';

const root = new URL('../release/rebuild-a/client/rebuild-a/', import.meta.url), [edition] = readdirSync(root);
const text = page => readFileSync(new URL(`${edition}/${page}.html`, root), 'utf8').replace(/<(script|style)\b[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const ENDS = 'ends December 31, 2026';

test('the old length and weight options carry the day they end', () => {
  for (const [page, keeps, ending] of [
    ['barracuda', '28 inches', '17-inch alternate measure'], ['kelp-bass', '14 inches', '10-inch alternate measure'],
    ['sand-bass', '14 inches', '10-inch alternate measure'], ['spotted-bass', '14 inches', '10-inch alternate measure'],
    ['white-seabass', '28 inches', 'alternate measure'], ['bonito', '24 inches', 'five-pound option']]) {
    const words = text(`species/${page}`);
    assert.ok(words.includes(keeps), `${page}: the size that stays`);
    const said = words.split(/(?<=[.?!]) /).filter(sentence => /alternate|five[ -]pounds?|\b(?:10|17|20½)[ -]inch/i.test(sentence));
    assert.ok(said.some(sentence => sentence.includes(ending)), `${page}: names the ${ending}`);
    for (const sentence of said) assert.ok(sentence.includes(ENDS), `${page}: "${sentence}"`);
  }
});

test('pages that mention the crab trap ban give the time it lifts', () => {
  const pages = ['ports', 'species'].flatMap(dir => readdirSync(new URL(`${edition}/${dir}/`, root)).filter(name => name.endsWith('.html')).map(name => `${dir}/${name.slice(0, -5)}`));
  const found = pages.map(page => [page, text(page)]).filter(([, words]) => /January [12], 2027/.test(words) && /trap/i.test(words));
  assert.ok(found.length >= 5, `${found.length} pages`);
  for (const [page, words] of found) {
    assert.doesNotMatch(words, /at least January 1, 2027/, page);
    assert.match(words, /8:01 a\.m\. on January 2, 2027/, page);
  }
});

// CDFW's December 14, 2026 notice, read on 2026-12-22: open from Cape Mendocino to Ten Mile, closed north of the cape.
test('no page still shows the Dungeness health closure south of Cape Mendocino', () => {
  const pages = ['ports', 'species'].flatMap(dir => readdirSync(new URL(`${edition}/${dir}/`, root)).filter(name => name.endsWith('.html')).map(name => `${dir}/${name.slice(0, -5)}`));
  const found = pages.map(page => [page, text(page)]).filter(([, words]) => /Reading Rock|Ten Mile|health closure/i.test(words) && /Dungeness/.test(words));
  assert.deepEqual(found.map(([page]) => page).sort(), ['ports/humboldt-bay', 'ports/shelter-cove', 'species/dungeness']);
  for (const [page, words] of found) {
    assert.doesNotMatch(words, /Reading Rock protected areas to the south edge of Ten Mile|Skip Dungeness here/, page);
    assert.match(words, /reopened the coast from Cape Mendocino to the south edge of Ten Mile State Marine Reserve on December 14, 2026/, page);
    assert.match(words, /can’t take or possess Dungeness|Don’t take or keep Dungeness/, page);
  }
});

// Duet #563. State waters: 14 CCR 27.25, 27.30, 27.35, 27.40 (approved text in force since May 19, 2026) and 27.45 say
// "January 1 through March 31: Closed", with no year and no end date. Federal waters: 50 CFR 660.360(c)(3) as amended by
// 91 FR 76986, effective January 1, 2027. All read on 2026-12-22. Bug caught: in January a page that gives only the 2026 boat season, or
// says "this December", reads as open or as next December.
test('boat rockfish pages say the 2027 winter closure and never "this December"', () => {
  for (const page of ['black', 'blue', 'bocaccio', 'cabezon', 'canary', 'chilipepper', 'copper', 'gopher', 'kelp-greenling', 'lingcod', 'rockfish', 'vermilion'])
    assert.match(text(`species/${page}`), /January 1 through March 31, 2027/, page);
  for (const name of readdirSync(new URL(`${edition}/species/`, root)).filter(n => n.endsWith('.html')))
    assert.doesNotMatch(text(`species/${name.slice(0, -5)}`), /this (?:December|winter|year)/i, name);
  assert.match(text('species/vermilion'), /From January 1, 2027, the federal limit is two in every area beyond 3 nautical miles\. We have not confirmed a new state limit for 2027/);
});

test('the groundfish season answers distinguish shore, divers and boat waters', () => {
  for (const fish of ['lingcod', 'rockfish', 'cabezon', 'kelp-greenling']) {
    const season = answers(`species/${fish}`).find(([question]) => /from shore, diving or a boat\?/.test(question));
    assert.ok(season, `${fish}: season answer`);
    const [, words] = season;
    assert.match(words, /Shore and spear fishing are open year-round where allowed/, fish);
    assert.match(words, /Shore anglers can’t use watercraft to help catch, transport or hold fish/, fish);
    assert.match(words, /During boat closures, divers can’t have fishing gear other than spearfishing gear aboard/, fish);

    assert.match(words, /April 1/);
    if (fish === 'cabezon' || fish === 'kelp-greenling') {
      assert.match(words, /closed in state waters January 1 through March 31, 2027/);
      assert.match(words, /Beyond 3 nautical miles, the federal rule opens .* year-round starting January 1, 2027/);
    } else {
      assert.match(words, /Boat fishing.*is closed January 1 through March 31, 2027/);
    }
  }
});

test('the Dungeness guide names Eureka and Humboldt Bay inside the health closure', () => {
  assert.match(text('species/dungeness'), /Reading Rock protected areas to Cape Mendocino, including Humboldt Bay by Eureka/);
});

// Duet #669. The port answers name December and the 2026 season. Bug caught: read in January, they said a fish was open to boats.
// Groundfish as above; sheephead: 14 CCR 28.26(a), closed to boats January 1 through the last day in February. Both read on 2026-12-22.
const answers = page => [...readFileSync(new URL(`${edition}/${page}.html`, root), 'utf8').matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/g)]
  .map(([, question, answer]) => [question, answer].map(part => part.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()));
// The federal rule for 2027 (91 FR 76986) opens cabezon and kelp greenling to boats all year, and on December 23 California had not yet
// confirmed it would match. So the port answers send people to the state rule for those two instead of calling them closed or open.
test('port answers about boat rockfish, lingcod and sheephead give the January closure', () => {
  const ports = readdirSync(new URL(`${edition}/ports/`, root)).filter(name => name.endsWith('.html')).map(name => name.slice(0, -5));
  const found = ports.flatMap(port => answers(`ports/${port}`).map(([question, answer]) => ({port, question, answer})))
    .filter(({question, answer}) => /rockfish|lingcod|cabezon|greenling|sheephead/i.test(question + answer) && !/from shore|Wharf|Pier\b/.test(question));
  assert.deepEqual(found.map(({port}) => port), ['crescent-city', 'dana-point', 'monterey', 'morro-bay', 'morro-bay', 'noyo-harbor', 'noyo-harbor', 'pillar-point', 'port-san-luis', 'ventura']);
  for (const {port, question, answer} of found) {
    assert.match(answer, port === 'dana-point' ? /can’t keep sheephead from January 1 through the last day of February/
      : /From January 1 through March 31, 2027, boat anglers can’t keep any rockfish or lingcod\./, question);
    assert.doesNotMatch(answer, /this December/, question);
    if (/cabezon|greenling/i.test(answer)) assert.match(answer, /Check the state rule for cabezon and greenling first/, question);
  }
});

test('crab trap answers still say what to do once the January 2 date has passed', () => {
  for (const page of ['ports/bodega-bay', 'ports/crescent-city', 'ports/pillar-point', 'ports/port-san-luis', 'ports/shelter-cove', 'species/dungeness']) {
    const said = answers(page).map(([, answer]) => answer).find(words => /8:01 a\.m\. on January 2, 2027/.test(words)) ?? text(page);
    assert.match(said, /After that(?: date)?, read CDFW’s latest notice|even after that date|^Not before 8:01/, page);
  }
});

// Duet #669 fact-check. Ventura County's log shows the San Jon Road warnings of December 10 came down on December 15.
test('the Ventura guide does not repeat a beach warning the county took down', () => {
  assert.doesNotMatch(text('ports/ventura'), /San Jon Road/);
  assert.match(text('ports/ventura'), /water-quality map/);
});

// Duet #669. The CDFW file answered 404 on 2026-12-22. The new guide is the one CDFW's Fish-ID page links, and it says nothing of side lines.
test('the cabezon and lingcod guides do not send people to the field guide CDFW removed', () => {
  for (const page of ['cabezon', 'lingcod']) {
    const html = readFileSync(new URL(`${edition}/species/${page}.html`, root), 'utf8');
    assert.doesNotMatch(html, /filelib\.wildlife\.ca\.gov/, page);
    assert.match(html, /recfin\.org\/[^"]+central-and-Southern-California\.pdf/, page);
    assert.doesNotMatch(text(`species/${page}`), /five lines per side|branching tuft/, page);
  }
});

// Duet #669, page check. Six of these answers ran past the 60-word limit and no guide had a description. An icon or a dot is not a word.
test('the ten port guides and the Dungeness guide keep answers to 60 words and carry a description', () => {
  for (const page of [...['bodega-bay', 'crescent-city', 'dana-point', 'monterey', 'morro-bay', 'noyo-harbor', 'pillar-point', 'port-san-luis', 'shelter-cove', 'ventura'].map(port => `ports/${port}`), 'species/dungeness']) {
    const html = readFileSync(new URL(`${edition}/${page}.html`, root), 'utf8');
    for (const [, question, answer] of html.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/g)) {
      const words = answer.replace(/<p class="cite">[\s\S]*|<small>[\s\S]*/, '').replace(/<[^>]*>/g, ' ').split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word));
      assert.ok(words.length <= 60, `${page}: ${words.length} words under "${question.replace(/<[^>]*>/g, '').trim()}"`);
    }
    const found = [...html.matchAll(/<meta name="description" content="([^"]*)">/g)];
    assert.equal(found.length, 1, page);
    assert.ok(found[0][1].length >= 50 && found[0][1].length <= 160, page);
  }
});

// Duet #669 fact-check. Current 50 CFR 660.360 and CDFW's summary disagree about December 2026 between Point Arena and Pigeon Point.
test('the Pillar Point guide makes no December depth claim while the official pages disagree', () => {
  assert.doesNotMatch(text('ports/pillar-point'), /50-fathom/);
});

// Duet #669, page check: own address, and structured data that says only what the page shows. Bug caught: an answer edited on the
// page but not in its structured data. The page spec keeps noindex pages out of the sitemap, so being absent from it is the pass.
test('the ten port guides and the Dungeness guide name their own address and carry matching structured data', () => {
  const plain = html => html.replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ').trim().replace(/ (?=[.,;)])|(?<=\() /g, '');
  const sitemap = readFileSync(new URL('../server/advisor/pages/sitemap.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(sitemap, /rebuild-a/);
  const ports = JSON.parse(readFileSync(new URL('../catalog/home-ports.json', import.meta.url), 'utf8')).ports;
  for (const page of [...['bodega-bay', 'crescent-city', 'dana-point', 'monterey', 'morro-bay', 'noyo-harbor', 'pillar-point', 'port-san-luis', 'shelter-cove', 'ventura'].map(port => `ports/${port}`), 'species/dungeness']) {
    const html = readFileSync(new URL(`${edition}/${page}.html`, root), 'utf8'), url = `https://skippercast.com/rebuild-a/${edition}/${page}`;
    assert.match(html, /<meta name="robots" content="noindex,nofollow,noarchive">/, page);
    assert.deepEqual([...html.matchAll(/<link rel="canonical" href="([^"]*)">/g)].map(found => found[1]), [url]);
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.equal(blocks.length, 1, page);
    const [main, trail, faq] = JSON.parse(blocks[0][1])['@graph'], heading = plain(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)[1]);
    assert.deepEqual([main['@type'], trail['@type'], faq['@type']], [page.startsWith('ports/') ? 'WebPage' : 'Article', 'BreadcrumbList', 'FAQPage']);
    assert.deepEqual([main.url, main.name, main.description], [url, heading, plain(html.match(/<meta name="description" content="([^"]*)">/)[1])]);
    assert.deepEqual(trail.itemListElement.map(({position, name, item}) => [position, name, item]), [[1, 'SkipperCast', `https://skippercast.com/rebuild-a/${edition}/`], [2, heading, url]]);
    const shown = [...html.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/g)]
      .map(([, question, answer]) => [plain(question), plain(answer.replace(/<p class="cite">[\s\S]*?<\/p>|<small\b[\s\S]*?<\/small>/g, ''))]);
    assert.ok(shown.length >= 4, page);
    assert.deepEqual(faq.mainEntity.map(entry => [entry['@type'], entry.acceptedAnswer['@type'], entry.name, entry.acceptedAnswer.text]), shown.map(([question, answer]) => ['Question', 'Answer', question, answer]));
    if (page.startsWith('ports/')) {
      const port = ports.find(({id}) => id === page.slice(6));
      assert.deepEqual([main.about['@type'], main.about.name, main.about.geo.latitude, main.about.geo.longitude], ['Place', port.name, ...port.match.map(value => Number(value.toFixed(2)))]);
    }
  }
});
