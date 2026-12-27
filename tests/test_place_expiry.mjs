// AGE-3645: a coast warning or a dated line on a place page ends on time, also in a copy a browser or an edge kept (duet #558).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {planningWeather} from './_port_weather.mjs';

const file = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), json = path => JSON.parse(file(path));
const data = json('catalog/public-places.json'), ports = json('catalog/home-ports.json').ports;
globalThis.REGIONS = Object.fromEntries([...new Set([...ports.map(p => p.region), ...data.pages.map(p => p.region).filter(Boolean)])].map(id => [id, json(`regions/${id}/region.json`)]));
globalThis.DEPLOYMENT = json('deployments/production.json'); globalThis.BUILD_ID = '0123456789'; globalThis.SHELLS = {'/coast-readable.html': '/coast-readable.html'};
// The unmounted place renderer still has to obey its expiry contract.
const {placePages: worker} = await import('../server/routes/places.ts');
const {pagesDeps} = await import('../server/routes/advisor.ts');
const {placeAt, placePage, publicPlacePage, nextPlaceChange, nextIndexChange} = await import('../server/places.ts');
const env = {PUBLIC_PAGES_ENABLED: 'true', ASSETS: {fetch: async request => new URL(request.url).pathname.startsWith('/coast-readable') ? new Response(file('dist/coast-readable.html')) : new Response('', {status: 404})}};
test.after(() => { delete pagesDeps.clock; delete pagesDeps.feeds; });

const words = html => html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]*>/g, ' ').replaceAll('&#39;', "'").replace(/\s+/g, ' ');
/** The page and the seconds a copy of it may be reused; `reads` is how long the feeds take. */
async function page(id, now, {feeds = async () => { throw Error('down'); }, reads = 0, shell = 0, method = 'GET'} = {}) {
  let clock = now;
  Object.assign(pagesDeps, {clock: () => clock, feeds: async url => { clock = now + reads; return feeds(url); }});
  // The readable shell takes `shell` ms to arrive.
  const slow = {...env, ASSETS: {fetch: async request => { const answer = await env.ASSETS.fetch(request); clock += shell; return answer; }}};
  const response = await worker.fetch(new Request(`https://skippercast.com/places${id && '/'}${id}`, {method}), slow), header = response.headers.get('cache-control');
  assert.equal(response.status, 200, id || '/places');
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
  assert.equal((await page('morro-bay-north-t-pier', now, {feeds: deps.feeds})).seconds, 120);
});

const decode = text => text.replace(/<[^>]*>/g, '').replaceAll('&#39;', "'").replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
/** What the served page shows: its title, description, answer, each fact as [label, value], each question as [question, answer], and its structured data. */
const shown = html => ({title: decode(html.match(/<title>([^<]*)/)[1]), description: decode(html.match(/<meta name="description" content="([^"]*)"/)[1]),
  facts: [...html.matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/g)].map(m => [decode(m[1]), decode(m[2])]), text: decode(html.replace(/<script[\s\S]*?<\/script>|<head>[\s\S]*?<\/head>/g, ' ').replace(/></g, '> <')),
  data: [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map(m => JSON.stringify(JSON.parse(m[1]))).join(' ')});
/** Every text a page's own record puts in front of a reader. */
const said = p => [p.title, p.description, p.answer, p.water?.words ?? '', ...p.facts.flatMap(f => f.slice(0, 2)), ...p.qa.flatMap(q => q.slice(0, 2))];

test('every dated line and label reads right up to its moment and changes then, everywhere the served page shows it', async () => {
  for (const [list, whole] of [[data.dated_lines, false], [data.dated_labels, true]]) for (const {places, at, old, new: next} of list) for (const id of places) {
    const moment = Date.parse(at), before = said(placeAt(placePage(id), moment - 1)), after = said(placeAt(placePage(id), moment)), has = (texts, words) => texts.some(t => whole ? t === words : t.includes(words));
    assert.ok(Number.isFinite(moment), at); assert.ok(has(before, old), `${id}: ${old}`);
    assert.ok(!has(after, old) && has(after, next), `${id}: ${next}`);
    assert.equal(nextPlaceChange(placePage(id), moment - 1), moment, id);
    if (!publicPlacePage(id)) continue; // The catalog timing is tested even for guides kept out of the public router.
    assert.ok((await page(id, moment - 60_000)).seconds <= 60, id);
    const {title, description, facts, text, data: structured} = shown((await page(id, moment)).html);
    if (whole) assert.ok(!facts.some(f => f[0] === old) && facts.some(f => f[0] === next), `${id}: label ${old}`);
    else for (const [place, words] of Object.entries({title, description, text, structured})) assert.ok(!words.includes(old), `${id} ${place}: ${old}`);
  }
  assert.equal(nextPlaceChange(placePage('cayucos-pier'), END), Infinity);
});

test('no label, price or repeated value on the served page keeps the old claim after its cutoff', async () => {
  const at = async (id, when) => shown((await page(id, Date.parse(when))).html), fact = (p, label) => p.facts.find(f => f[0] === label)?.[1];
  const hearts = [await at('hearts-desire-beach', '2026-12-27T23:59:59-08:00'), await at('hearts-desire-beach', '2026-12-28T00:00:00-08:00')];
  assert.match(fact(hearts[0], 'Parking closed'), /December 21 to 27/);
  assert.match(hearts[0].text, /Tomales Bay State Park remains open with restrictions/);
  assert.equal(fact(hearts[1], 'Parking closed'), undefined); assert.match(fact(hearts[1], 'Parking'), /check whether the lot has reopened/);
  for (const p of hearts) assert.match(p.text, /about 110 yards across sand.*confirm access before bringing a kayak/);
  assert.doesNotMatch(hearts[1].text + hearts[1].description, /Parking closed|has closed its parking|December parking closure/);
  const pillar = [await at('pillar-point-launch-ramp', '2027-06-30T23:59:59-07:00'), await at('pillar-point-launch-ramp', '2027-07-01T00:00:00-07:00')];
  assert.equal(fact(pillar[0], 'Launch fee'), '$21 per launch, in and out; $275 for a year');
  for (const p of pillar) {
    assert.match(fact(p, 'Normal access'), /Coastal Commission lists 24-hour access; confirm current ramp access/);
    assert.match(p.text, /District lists a replacement project.*confirm access before towing/);
    assert.match(p.text, /The November 2025 Coastal Commission report describes six lanes/);
    assert.match(p.text, /The project notice does not confirm whether the ramp is open today/);
    assert.doesNotMatch(p.text + p.data, /mid-2026|We found no closure notice|only public boat ramp/);
  }
  for (const words of [pillar[1].text, pillar[1].data]) {
    const sentences = words.split(/(?<=[.?!])\s|<|","/).filter(s => /\$(21|275)\b/.test(s));
    assert.ok(sentences.length >= 1); for (const s of sentences) assert.match(s, /through June 2027/, s);
    assert.doesNotMatch(words, /costs \$(21|275)/);
  }
  for (const id of ['doran-regional-park', 'westside-regional-park', 'spud-point-marina']) {
    const p = await at(id, '2026-12-30T00:00:00-08:00');
    assert.equal(fact(p, 'Coast Guard closures'), undefined, id); assert.match(fact(p, 'Bodega Bay bar'), /ran through December 29, 2026; check/, id);
  }
  const doran = await at('doran-regional-park', '2026-12-29T23:59:59-08:00');
  assert.match(fact(doran, 'Coast Guard closures'), /Through December 29, 2026/);
  assert.match(doran.text, /boats up to 20 feet and a wheelchair-accessible kayak launch/);
  assert.match(fact(doran, 'Launch fee'), /County pages disagree.*confirm the current trailer fee/);
  assert.doesNotMatch(doran.text + doran.data, /\$[45]\b/);
  const westside = await at('westside-regional-park', '2026-12-29T23:59:59-08:00');
  assert.match(fact(westside, 'Coast Guard closures'), /Through December 29, 2026/);
  assert.match(fact(westside, 'Launch fee'), /County pages disagree.*confirm the current trailer fee/);
  assert.match(fact(westside, 'Park hours'), /5:30 a.m. to sunset/);
  assert.match(westside.text, /three-lane ramp and a wheelchair-accessible kayak launch/);
  assert.doesNotMatch(westside.text + westside.data, /\$[45]\b|What time does the Westside ramp open/);
  const spud = await at('spud-point-marina', '2026-12-29T23:59:59-08:00');
  assert.match(spud.text, /CDFW lists Spud Point Public Pier.*without a license from that pier/);
  assert.match(fact(spud, 'Marina hours'), /8 a.m. to 4 p.m. daily/);
  assert.match(fact(spud, 'Fuel'), /finish fueling by 3:30 p.m./);
  assert.match(spud.text, /county lists a three-lane ramp at Westside Regional Park/);
  assert.match(fact(spud, 'Coast Guard closures'), /Through December 29, 2026/);
  const malibu = await at('malibu-pier', '2027-02-01T00:00:00-08:00');
  assert.equal(fact(malibu, 'Closed'), undefined); assert.match(fact(malibu, 'End of the pier'), /check whether it has reopened/); assert.doesNotMatch(malibu.title + malibu.description, /closed end/);
  const wrights = [await at('wrights-beach', '2027-03-01T23:59:59-08:00'), await at('wrights-beach', '2027-03-02T00:00:00-08:00')];
  const gualala = [await at('gualala-point-regional-park', '2027-01-03T23:59:59-08:00'), await at('gualala-point-regional-park', '2027-01-04T00:00:00-08:00')];
  assert.match(gualala[0].text, /campground closed for flood risk.*rest of the park open for day use/);
  assert.match(gualala[1].text, /closure notice ran through January 3, 2027.*Check the county notice/);
  assert.equal(fact(gualala[0], 'Parking'), '$8; no charge for Sonoma County Regional Parks members.');
  assert.equal(fact(gualala[1], 'Day use'), fact(gualala[0], 'Day use'));
  assert.match(gualala[1].text, /park access does not mean the river is open to fishing/);
  assert.doesNotMatch(gualala[1].data, /campground closed for flood risk|campground (?:is open|has reopened)/);
  assert.match(fact(wrights[0], 'Campground'), /No overnight camping through March 1, 2027/);
  assert.match(wrights[0].text, /applies to overnight camping, not day use/);
  assert.equal(fact(wrights[0], 'Day use'), fact(wrights[1], 'Day use'));
  assert.match(fact(wrights[1], 'Campground'), /check whether it has reopened/);
  for (const field of ['title', 'description', 'text', 'data']) {
    assert.doesNotMatch(wrights[1][field], /campground closed|No overnight camping|campground (?:is open|has reopened)/);
  }
});

test('a dated amount is never left behind elsewhere on its page', async () => {
  for (const {places, at, old} of data.dated_lines) for (const id of places) {
    const late = said(placeAt(placePage(id), Date.parse(at)));
    for (const [amount] of old.matchAll(/\$[\d,]+/g)) for (const text of late) for (const sentence of text.split(/(?<=[.?!]) /)) if (sentence.includes(amount)) assert.match(sentence, /through|check|was|said/i, `${id}: ${sentence}`);
  }
});

test('a dated note on /places changes on time, and no copy of the list outlives it', async () => {
  const dated = data.notices.filter(n => n.length > 3);
  assert.ok(dated.length > 0);
  for (const [, words, , at, later] of dated) {
    const moment = Date.parse(at), old = await page('', moment - 60_000), next = await page('', moment);
    assert.ok(shown(old.html).text.includes(words) && old.seconds <= 60, words);
    assert.ok(!shown(next.html).text.includes(words) && shown(next.html).text.includes(later), later);
    assert.equal(nextIndexChange(moment - 1), moment);
  }
  assert.equal((await page('', END)).seconds, 3600);
});

test('a slow page shell cannot carry a note on /places past its moment, or let a copy outlive it', async () => {
  for (const [, words, , at, later] of data.notices.filter(n => n.length > 3)) for (const method of ['GET', 'HEAD']) {
    const moment = Date.parse(at), late = await page('', moment - 10_000, {shell: 20_000, method}), early = await page('', moment - 30_000, {shell: 20_000, method});
    if (method === 'GET') {
      assert.ok(!shown(late.html).text.includes(words) && shown(late.html).text.includes(later), later);
      assert.ok(shown(early.html).text.includes(words), words);
    }
    assert.ok(late.seconds > 10, `${method}: the limit runs to the next change, not to the one just past`);
    assert.equal(early.seconds, 10, method);
  }
});

test('a line that ends or changes on a date in a named year has a dated line', () => {
  const month = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
  const ends = new RegExp(`\\b(?:through|until|to|by|reopens|reopens in|end of|in September and) (?:\\d{1,2}:\\d\\d [ap]\\.m\\. on )?${month}(?: \\d+,)? \\d{4}|\\bthis (?:week|winter)\\b|\\b(?:through|to) (?:December|January) \\d+(?!, \\d)|Closed[^.]* Memorial Day weekend \\d{4}`, 'g');
  const open = data.pages.flatMap(p => said(p).flatMap(line => {
    const labels = data.dated_labels.filter(d => d.places.includes(p.id) && d.old === line);
    const rest = labels.length ? '' : data.dated_lines.filter(d => d.places.includes(p.id)).reduce((text, d) => text.replaceAll(d.old, ''), line);
    return [...rest.matchAll(ends)].map(m => `${p.id}: ${m[0]}`);
  }));
  assert.deepEqual([...new Set(open)].sort(), []);
});
