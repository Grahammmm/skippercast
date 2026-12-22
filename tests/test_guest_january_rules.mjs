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
