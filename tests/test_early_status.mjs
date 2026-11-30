// G136 (F49 residual 1): /map's status before the app's code arrives (web/early-status.ts, web/app/early.ts, dist/app.html).
// Contract: loading words only, never a verdict word or a number of its own; the place only from the region's own region.json;
// written only while the shell line is on the page; the app's hand-over of the early answers is unchanged.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {BOOT_NAME_MAX, BOOT_STATUS_ATTR, bootRegionName, bootStatusText, showBootStatus} from '../web/early-status.ts';
import {startEarlyReads} from '../web/early-reads.ts';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const PAGE = 'https://s.test/map?region=morro-bay';
const REGION = {schema_version: 1, id: 'morro-bay', name: 'Morro Bay & Avila', status: 'active'};
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

/** Every verdict word the brief can show (catalog brief.verdict.*, English and Spanish). */
function verdictWords() {
  const table = JSON.parse(read('catalog/app/strings.json'));
  const flat = {};
  const walk = o => { for (const [k, v] of Object.entries(o)) { if (v && typeof v === 'object' && !('en' in v)) walk(v); else flat[k] = v; } };
  walk(table);
  const words = Object.entries(flat).filter(([k]) => /^brief\.verdict\./.test(k)).flatMap(([, v]) => [v.en, v.es]).filter(Boolean);
  assert.ok(words.length >= 8, `found the verdict words (${words.length})`);
  return words;
}

/** A fake page: one status line in #app; `render()` replaces the shell as the app's first render does. */
function fakeDoc(readyState = 'interactive') {
  const listeners = [];
  const line = {textContent: 'Loading the map shell.', isConnected: true, writes: 0};
  const tracked = new Proxy(line, {set(t, k, v) { if (k === 'textContent') t.writes++; t[k] = v; return true; }});
  const doc = {
    readyState,
    selectors: [],
    querySelector(sel) { this.selectors.push(sel); return sel === `#app [${BOOT_STATUS_ATTR}]` && line.isConnected ? tracked : null; },
    addEventListener(type, fn) { listeners.push([type, fn]); },
    ready() { this.readyState = 'interactive'; for (const [type, fn] of listeners.splice(0)) if (type === 'DOMContentLoaded') fn(); },
    render() { line.isConnected = false; },
  };
  return {doc, line};
}
const answer = (body, status = 200) => Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), {status}));

test('G136_T1 the boot status says loading words only: no verdict word, no number of its own', () => {
  const words = verdictWords();
  for (const name of [null, 'Morro Bay & Avila', 'Cambria–San Simeon']) {
    const text = bootStatusText(name);
    assert.match(text, /^Loading the forecast/, text);
    for (const w of words) assert.doesNotMatch(text, new RegExp(`(^|[^\\p{L}])${w}([^\\p{L}]|$)`, 'iu'), `"${text}" carries verdict word ${w}`);
    assert.doesNotMatch(text.replace(name ?? '', ''), /\d/, 'no reading, time or age before data');
  }
  assert.equal(bootStatusText(null), 'Loading the forecast…');
  assert.equal(bootStatusText('Morro Bay & Avila'), 'Loading the forecast for Morro Bay & Avila…');
});

test('G136_T2 the place name comes only from the named region\'s own region.json', () => {
  assert.equal(bootRegionName('morro-bay', REGION), 'Morro Bay & Avila');
  assert.equal(bootRegionName('morro-bay', {...REGION, name: '  Morro\n Bay  '}), 'Morro Bay', 'whitespace collapsed');
  assert.equal(bootRegionName('morro-bay', {...REGION, id: 'cambria-san-simeon'}), null, 'another region\'s answer never names this page');
  for (const bad of [null, undefined, 'Morro Bay', 7, [REGION], {id: 'morro-bay'}, {...REGION, name: 3}, {...REGION, name: '   '},
    {...REGION, name: 'x'.repeat(BOOT_NAME_MAX + 1)}]) assert.equal(bootRegionName('morro-bay', bad), null, JSON.stringify(bad));
  assert.equal(bootRegionName('morro-bay', {...REGION, name: 'x'.repeat(BOOT_NAME_MAX)}), 'x'.repeat(BOOT_NAME_MAX));
});

test('G136_T3 before the body is parsed nothing is written; then loading at once, then the place when region.json answers', async () => {
  const {doc, line} = fakeDoc('loading');
  let release;
  const region = new Promise(resolve => { release = resolve; });
  const done = showBootStatus(doc, 'morro-bay', region);
  assert.equal(line.textContent, 'Loading the map shell.', 'no write before DOMContentLoaded');
  doc.ready();
  assert.equal(line.textContent, 'Loading the forecast…', 'true at once, before the name is known');
  release(new Response(JSON.stringify(REGION)));
  await done;
  assert.equal(line.textContent, 'Loading the forecast for Morro Bay & Avila…');
});

test('G136_T4 once the app has replaced the shell, a late region.json answer writes nothing', async () => {
  const {doc, line} = fakeDoc();
  let release;
  const done = showBootStatus(doc, 'morro-bay', new Promise(resolve => { release = resolve; }));
  assert.equal(line.textContent, 'Loading the forecast…');
  const writes = line.writes;
  doc.render();
  release(new Response(JSON.stringify(REGION)));
  await done;
  assert.equal(line.writes, writes, 'no write after the app rendered');
  assert.equal(line.textContent, 'Loading the forecast…');
});

test('G136_T5 a failed, foreign or malformed region.json leaves the unnamed line and reports nowhere', async () => {
  for (const region of [answer(REGION, 404), answer('{not json'), answer({...REGION, id: 'cambria-san-simeon'}), Promise.reject(new TypeError('offline')), null]) {
    const {doc, line} = fakeDoc();
    if (region) region.catch(() => {});
    await showBootStatus(doc, 'morro-bay', region);
    assert.equal(line.textContent, 'Loading the forecast…');
  }
  const none = {readyState: 'complete', querySelector: () => null, addEventListener() {}};
  await showBootStatus(none, 'morro-bay', answer(REGION)); // no shell line (another page, or already rendered): nothing to do, no throw
});

test('G136_T6 the region.json copy leaves the app\'s hand-over unchanged, even when the app reads in the same tick', async () => {
  const calls = [];
  const fetch = (input, init = {}) => { calls.push(String(input)); return Promise.resolve(new Response(String(input).endsWith('/region.json') ? JSON.stringify(REGION) : String(calls.length))); };
  const page = {fetch, location: {href: PAGE}};
  let copy = null;
  const paths = startEarlyReads(page, 'morro-bay', Date.now, c => { copy = c; });
  assert.equal(paths.length, 5);
  assert.ok(copy, 'the copy is handed out at start');
  const app = page.fetch('/regions/morro-bay/region.json'); // the app's own first read, before any tick
  const [mine, theirs] = await Promise.all([copy.then(r => r.json()), app.then(r => r.json())]);
  assert.deepEqual(mine, REGION); assert.deepEqual(theirs, REGION);
  assert.equal(calls.length, 5, 'no second network read');
  assert.equal(startEarlyReads({fetch, location: {href: PAGE}}, 'morro-bay').length, 5, 'without onRegion the reads are exactly as before');
});

test('G136_T7 the static shell line is the one polite status the early script writes', () => {
  const html = read('dist/app.html');
  const lines = html.match(/<p\b[^>]*\bdata-boot-status\b[^>]*>[^<]*<\/p>/g) ?? [];
  assert.equal(lines.length, 1, 'exactly one boot status line');
  assert.match(lines[0], /role="status"/); assert.match(lines[0], /aria-live="polite"/);
  const app = html.slice(html.indexOf('<div id="app">'), html.indexOf('</div>', html.indexOf('<div id="app">')));
  assert.ok(app.includes(lines[0]), 'inside #app, so the app\'s first render replaces it');
});

test('G136_T8 /map\'s early script names the place on the real page path (reads unchanged: five, once)', async t => {
  const saved = {location: globalThis.location, fetch: globalThis.fetch, document: globalThis.document};
  t.after(() => { Object.assign(globalThis, saved); delete globalThis.skippercastApp; });
  const calls = [];
  globalThis.fetch = input => { calls.push(String(input)); return Promise.resolve(new Response(String(input).endsWith('/region.json') ? JSON.stringify(REGION) : '{}')); };
  globalThis.location = {href: PAGE};
  const {doc, line} = fakeDoc();
  globalThis.document = doc;
  delete globalThis.skippercastApp;
  await import('../web/app/early.ts?g136');
  for (let i = 0; i < 5 && line.textContent !== 'Loading the forecast for Morro Bay & Avila…'; i++) await tick();
  assert.equal(line.textContent, 'Loading the forecast for Morro Bay & Avila…');
  assert.equal(calls.length, 5);
});

test('G136_T9 the app empties #app before its first render, so the boot line is disconnected (never reused by the renderer)', () => {
  // showBootStatus's only stop is line.isConnected. Preact's render() into a non-empty host REUSES matching existing nodes
  // (excessDomChildren), so without replaceChildren() the shell <p> could survive as an app node and a late region.json
  // answer would overwrite app text. Pin the emptying call immediately before the render.
  const main = read('web/app/main.tsx');
  assert.match(main, /host\.replaceChildren\(\);\s*render\(<App \/>, host\)/);
});
