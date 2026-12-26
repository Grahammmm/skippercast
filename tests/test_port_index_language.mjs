import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase} from './_advisor_d1.mjs';
import catalog from '../catalog/home-ports.json' with {type: 'json'};
import deployment from '../deployments/production.json' with {type: 'json'};

const regions = new Set(catalog.ports.map(port => port.region));
globalThis.REGIONS = Object.fromEntries([...regions].map(id => [id,
  JSON.parse(readFileSync(new URL(`../regions/${id}/region.json`, import.meta.url))),
]));
globalThis.DEPLOYMENT = deployment;
globalThis.BUILD_ID = 'test';
const {default: worker} = await import('../server/index.ts');
const {pagesDeps} = await import('../server/routes/advisor.ts');
pagesDeps.feeds = async () => null; // Keep forecast reads offline in this test process.
const approved = ['bodega-bay', 'pillar-point', 'santa-cruz', 'monterey', 'morro-bay', 'port-san-luis'];
const origin = 'https://skippercast.com';

for (const [query, preference, language] of [
  ['?lang=en', 'es-US,en;q=0.8', 'en'],
  ['?lang=es', 'en-US,es;q=0.8', 'es'],
  ['', undefined, 'en'],
  ['', 'es-US', 'es'],
]) {
  test(`/ports${query} with ${preference ?? 'no language header'} opens all six ports in ${language}`, async t => {
    const {db, sql} = advisorDatabase();
    t.after(() => sql.close());

    const env = {DB: db, PUBLIC_PAGES_ENABLED: 'true'};
    const headers = preference ? {'Accept-Language': preference} : {};
    const get = href => worker.fetch(new Request(new URL(href, origin), {headers}), env);
    const directory = await get(`/ports${query}`);
    assert.equal(directory.status, 200);
    assert.equal(directory.headers.get('Content-Language'), language);
    const links = [...(await directory.text()).matchAll(/<a href="(\/ports\/[^"?#]+(?:\?[^"#]*)?)"/g)].map(m => m[1]);
    assert.deepEqual(links.map(href => new URL(href, origin).pathname), approved.map(id => `/ports/${id}`));
    for (const href of links) {
      const port = await get(href);
      assert.equal(port.status, 200, href);
      assert.equal(port.headers.get('Content-Language'), language, href);
      assert.equal((await port.text()).match(/<html lang="([^"]+)"/)?.[1], language, href);
    }
  });
}
