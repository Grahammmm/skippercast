import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {savedHomeURL} from '../web/ports.ts';

const pages = ['coverage', 'status', 'skill', 'widget'];
const html = new Map([...pages, 'app', 'landing'].map(name => [
  `/${name}`, readFileSync(new URL(`../dist/${name}.html`, import.meta.url), 'utf8'),
]));
globalThis.REGIONS = {};
globalThis.DEPLOYMENT = {allowed_origins: []};
globalThis.SHELLS = {};
globalThis.BUILD_ID = 'map-return-test';
const {app} = await import('../server/app.ts');
const env = {ASSETS: {fetch: async request => {
  const body = html.get(new URL(request.url).pathname);
  return new Response(body, {status: body === undefined ? 404 : 200});
}}};
const origin = 'https://skippercast.com';
async function readPage(url) {
  const response = await app.request(url, {headers: {Accept: 'text/html'}}, env);
  assert.equal(response.status, 200, url);
  return response.text();
}

for (const page of pages) {
  test(`/${page}: return opens the map and the brand still goes home`, async () => {
    const from = new URL(`/${page}`, origin);
    const body = await readPage(from.href);
    const map = [...body.matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*>Back to the map<\/a>/g)];
    assert.equal(map.length, 1);
    const destination = new URL(map[0][1], from);
    assert.equal(destination.href, `${origin}/map#return-map`);
    assert.equal(await readPage(destination.href), html.get('/app'));
    // The map shell resolves a regionless address in the browser. Without
    // this check a 200 can still send first-time visitors to the picker.
    assert.equal(await savedHomeURL(destination.href,null,null),origin+'/#coast:map:morro-bay');

    const brand = body.match(/<a class="brand" href="([^"]+)">SkipperCast<\/a>/);
    assert.ok(brand, 'separate home link');
    const home = new URL(brand[1], from);
    assert.equal(home.href, `${origin}/`);
    assert.equal(await readPage(home.href), html.get('/landing'));
  });
}
