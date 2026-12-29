import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {boot, opensChart} from '../web/app/boot.ts';

const page = query => `https://skippercast.com/map${query}`;
test('SCB-12: direct Chart visits warm early; terrain, unchosen homes and other pages stay lazy', () => {
  for (const query of ['?region=morro-bay', '?region=morro-bay&presentation=chart', '?region=morro-bay&presentation=invalid']) {
    assert.equal(opensChart(page(query), () => null), true);
  }
  for (const query of ['', '?coast=central', '?region=', '?region=../private', '?region=morro-bay&coast=central', '?region=morro-bay&presentation=2d', '?region=morro-bay&presentation=3d']) {
    assert.equal(opensChart(page(query), () => null), false, query);
  }
  assert.equal(opensChart('https://skippercast.com/?region=morro-bay', () => null), false);
  assert.equal(opensChart(page('?region=morro-bay'), () => '3d'), false);
  assert.equal(opensChart(page('?region=morro-bay&presentation=chart'), () => '3d'), true, 'explicit choice overrides storage');
  assert.equal(opensChart(page('?region=morro-bay'), () => { throw new Error('storage denied'); }), true);
});

test('SCB-12: a pending or rejected Chart hint never serializes or prevents the app import', async () => {
  const order = [];
  boot(page('?region=morro-bay'), () => null, () => { order.push('chart'); return new Promise(() => {}); }, async () => { order.push('app'); });
  assert.deepEqual(order, ['chart', 'app']);
  order.length = 0;
  boot(page('?region=morro-bay'), () => null, async () => { order.push('chart'); throw new Error('download failed'); }, async () => { order.push('app'); });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['chart', 'app']);
  order.length = 0;
  boot(page('?region=morro-bay&presentation=3d'), () => null, async () => { order.push('chart'); }, async () => { order.push('app'); });
  assert.deepEqual(order, ['app']);
});

test('only the exact map return resolves a destination before the full shell loads', async () => {
  const enter = (href, current = href) => new Promise(resolve => {
    const location = {href: current, replace: resolve};
    boot(href, () => null, async () => {}, async () => resolve('shell'), {location, status: null});
  });
  const back = page('#return-map');
  assert.equal(await enter(back), 'https://skippercast.com/#coast:map:morro-bay');
  for (const path of ['#return-map-extra', '?region=morro-bay&port=morro-bay', '?region=morro-bay#return-map']) {
    assert.equal(await enter(page(path)), 'shell', path);
  }
  assert.equal(await enter(back, page('?region=morro-bay')), 'shell', 'a later navigation wins');
});

test('a slow map import replaces the no-script notice, and a failed import gives a way out', async () => {
  const widget = page('?region=morro-bay&port=morro-bay');
  for (const [href, current] of [[page('#return-map'), page('?region=morro-bay')], [widget, widget]]) {
    const notice = {textContent: 'The interactive map needs JavaScript.'};
    const request = Promise.withResolvers(), download = Promise.withResolvers();
    boot(href, () => null, async () => { throw Error('only the hint failed'); },
      () => { request.resolve(); return download.promise; },
      {location: {href: current, replace: assert.fail}, status: notice});
    assert.match(notice.textContent, /Opening the map/);
    assert.doesNotMatch(notice.textContent, /JavaScript/);
    await request.promise;
    download.reject(Error('app download failed'));
    await new Promise(resolve => setImmediate(resolve));
    assert.match(notice.textContent, /could not open.*reload/);
  }
});

test('SCB-12: HTML runs the dependency-free Vite bootstrap, not the full shell', () => {
  const source = readFileSync(new URL('../web/app/boot.ts', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../dist/app.html', import.meta.url), 'utf8');
  assert.match(html, /<script type="module" src="\.\.\/web\/app\/boot\.ts"><\/script>/);
  assert.doesNotMatch(source, /^import\s/m, 'no static app graph ahead of the parallel imports');
  assert.match(source, /import\('\.\.\/map\/maplibre\.js'\)/);
  assert.match(source, /import\('\.\/main\.tsx'\)/);
  assert.doesNotMatch(html, /rel="modulepreload"/, 'Vite owns fingerprinted dependencies');
});
