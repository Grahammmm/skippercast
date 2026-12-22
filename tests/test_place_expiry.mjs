// AGE-3645: a coast warning or a dated line on a place page ends on time, also in a copy a browser or an edge kept (duet #558).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {planningWeather} from './_port_weather.mjs';

const file = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), json = path => JSON.parse(file(path));
const data = json('catalog/public-places.json'), ports = json('catalog/home-ports.json').ports;
globalThis.REGIONS = Object.fromEntries([...new Set([...ports.map(p => p.region), ...data.pages.map(p => p.region).filter(Boolean)])].map(id => [id, json(`regions/${id}/region.json`)]));
globalThis.DEPLOYMENT = json('deployments/production.json'); globalThis.BUILD_ID = '0123456789'; globalThis.SHELLS = {'/coast-readable.html': '/coast-readable.html'};
const {default: worker} = await import('../server/index.ts');
const {pagesDeps} = await import('../server/routes/advisor.ts');
const {placeAt, placePage, nextPlaceChange} = await import('../server/places.ts');
const env = {PUBLIC_PAGES_ENABLED: 'true', ASSETS: {fetch: async request => new URL(request.url).pathname.startsWith('/coast-readable') ? new Response(file('dist/coast-readable.html')) : new Response('', {status: 404})}};
test.after(() => { delete pagesDeps.clock; delete pagesDeps.feeds; });

const words = html => html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]*>/g, ' ').replaceAll('&#39;', "'").replace(/\s+/g, ' ');
/** The page and the seconds a copy of it may be reused; `reads` is how long the feeds take. */
async function page(id, now, {feeds = async () => { throw Error('down'); }, reads = 0, method = 'GET'} = {}) {
  let clock = now;
  Object.assign(pagesDeps, {clock: () => clock, feeds: async url => { clock = now + reads; return feeds(url); }});
  const response = await worker.fetch(new Request(`https://skippercast.com/places/${id}`, {method}), env), header = response.headers.get('cache-control');
  assert.equal(response.status, 200, id);
  return {html: await response.text(), header, seconds: header === 'no-store' ? 0 : Number(header.match(/^public, max-age=(\d+)$/)[1])};
}
const END = Date.parse('2026-12-27T08:00:00Z'), WARNING = /Weather Service warned of sneaker waves/;   // midnight Pacific

test('no copy of a page keeps the coast warning past midnight Pacific, with or without weather', async () => {
  const live = planningWeather(Date.parse('2026-12-27T06:00:00Z')), feeds = async url => live.deps.feeds(url);
  for (const id of ['montara-state-beach', 'muir-beach', 'santa-cruz-wharf', 'limekiln-state-park']) for (const [name, options] of [['no weather', {}], ['weather', {feeds}]]) {
    assert.equal((await page(id, END - 3000_000, options)).seconds, 300, 'far from the cutoff the usual limit holds');
    for (const before of [299_000, 60_000, 1500]) {
      const {html, seconds} = await page(id, END - before, options);
      assert.match(html, WARNING, `${id} ${name}`);
      assert.ok(seconds * 1000 <= before && seconds >= Math.floor(before / 1000), `${id} ${name}: ${seconds} s with ${before} ms left`);
    }
    assert.equal((await page(id, END - 500, options)).header, 'no-store');
    const after = await page(id, END, options);
    assert.doesNotMatch(after.html, WARNING, `${id} ${name}`); assert.equal(after.seconds, 300);
  }
  assert.equal((await page('muir-beach', END - 60_000, {method: 'HEAD'})).seconds, 60);
});

test('the time the feeds take comes off the limit, and a page finished after the cutoff has no warning', async () => {
  assert.equal((await page('muir-beach', END - 10_000, {reads: 8000})).seconds, 2);
  const late = await page('muir-beach', END - 1000, {reads: 2000});
  assert.doesNotMatch(late.html, WARNING); assert.equal(late.header, 'no-store', 'its forecast hour is the old one');
});

test('a forecast table is not reused after its hour', async () => {
  const now = Date.parse('2026-12-28T17:58:00Z'), {deps} = planningWeather(Date.parse('2026-12-28T17:00:00Z'));
  assert.equal((await page('cayucos-pier', now, {feeds: deps.feeds})).seconds, 120);
});

test('every dated line reads right up to its moment and changes then, in the page, its structured data and its cache limit', async () => {
  for (const {places, at, old, new: next} of data.dated_lines) for (const id of places) {
    const moment = Date.parse(at), said = now => { const {answer, facts, qa} = placeAt(placePage(id), now); return JSON.stringify([answer, facts.map(f => f[1]), qa.map(q => q[1])]); };
    const quoted = words => JSON.stringify(words).slice(1, -1);
    assert.ok(Number.isFinite(moment), at); assert.ok(said(moment - 1).includes(quoted(old)), `${id}: ${old}`);
    assert.ok(!said(moment).includes(quoted(old)) && said(moment).includes(quoted(next)), `${id}: ${next}`);
    assert.ok(nextPlaceChange(placePage(id), moment - 1) === moment, id);
    assert.ok((await page(id, moment - 60_000)).seconds <= 60, id);
    const {html} = await page(id, moment);
    assert.ok(!words(html).includes(old), id); assert.ok(!html.includes(quoted(old)), `${id}: structured data`);
  }
  assert.equal(nextPlaceChange(placePage('malibu-pier'), END), Infinity);
});

// These name the last day of a notice, rate or permit, so they stay true after it.
const LASTING = ['goleta-pier: through October 2027', 'el-capitan-state-beach: to March 30, 2027', 'twin-lakes-state-beach: through April 30, 2027', 'wrights-beach: through March 1, 2027', 'santa-cruz-wharf: to April 10, 2027'];
test('a line that ends on a date in a named year has a dated line, or says so in words that last', () => {
  const month = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
  const ends = new RegExp(`\\b(?:through|until|to) (?:\\d{1,2}:\\d\\d [ap]\\.m\\. on )?${month}(?: \\d+,)? \\d{4}|\\bthis week|\\b(?:through|to) (?:December|January) \\d+(?!, \\d)`, 'g');
  const open = data.pages.flatMap(p => [p.answer, ...p.facts.map(f => f[1]), ...p.qa.map(q => q[1])].flatMap(line => {
    const rest = data.dated_lines.filter(d => d.places.includes(p.id)).reduce((text, d) => text.replaceAll(d.old, ''), line);
    return [...rest.matchAll(ends)].map(m => `${p.id}: ${m[0]}`);
  }));
  assert.deepEqual([...new Set(open)].sort(), [...LASTING].sort());
});
