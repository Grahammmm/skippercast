import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, mkdir, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {precacheManifest, writePrecache, BUILD_PLACEHOLDER, reachable, v2Only, landingShell, appWarm} from '../scripts/precache.mjs';

// check_client's precache and worker checks run against a real Vite build in
// tests/test_client_build.mjs; this file covers scripts/precache.mjs itself.
const BUILD = 'abc1234567';

async function site() {
  const dir = await mkdtemp(join(tmpdir(), 'precache-'));
  await mkdir(join(dir, 'assets'), {recursive: true});
  await writeFile(join(dir, `index.${BUILD}.html`), '<script type="module" src="./assets/index.0123456789.js"></script>');
  await writeFile(join(dir, 'assets/index.0123456789.js'), 'export {};');
  await writeFile(join(dir, 'assets/app.abcdef0123.js'), "navigator.serviceWorker.register('/sw.js');");
  await writeFile(join(dir, 'assets/early.1111111111.js'), 'export {};');
  await writeFile(join(dir, 'assets/styles.fedcba9876.css'), 'body{}');
  await writeFile(join(dir, 'assets/notes.txt'), 'not a script or style');
  await writeFile(join(dir, 'sw.js'), `${BUILD_PLACEHOLDER}\nself.addEventListener('push',()=>{});`);
  await writeFile(join(dir, 'manifest.webmanifest'), '{}');
  await writeFile(join(dir, 'app-icon-192.png'), 'png');
  await writeFile(join(dir, 'regulations.json'), '{}');
  await mkdir(join(dir, '.vite'), {recursive: true});
  await writeFile(join(dir, '.vite/manifest.json'), JSON.stringify({
    'app.html': {file: 'assets/app.abcdef0123.js'},
    'landing.html': {file: 'assets/index.0123456789.js'},
    '../web/app/early.ts': {file: 'assets/early.1111111111.js'},
  }));
  return dir;
}

test('precache.json lists the shell, its installable hashed assets and static shell files', async () => {
  const dir = await site();
  const manifest = await writePrecache(dir, BUILD);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'precache.json'), 'utf8')), manifest);
  assert.equal(manifest.build, BUILD);
  assert.deepEqual(manifest.shells, ['/'], 'FE-61: / is the landing; the v1 shell and its ?ui=v1 key are gone');
  assert.deepEqual(manifest.assets, ['/assets/index.0123456789.js', '/assets/styles.fedcba9876.css']);
  assert.deepEqual(manifest.static, ['/app-icon-192.png', '/manifest.webmanifest']);
  assert.ok(!manifest.assets.some(a => a.endsWith('.html')), 'pages are served only from their stable paths');
  assert.ok(!JSON.stringify(manifest).includes('regulations.json'), 'data is never precached; it is network-first');
  // The worker carries the build id, so a deploy changes its bytes and reinstalls it.
  const sw = await readFile(join(dir, 'sw.js'), 'utf8');
  assert.ok(sw.startsWith(`const BUILD = '${BUILD}';`));
});

test('warm files omit deferred CSS URL references but retain styles, fonts and offline panel assets', () => {
  const panel = 'assets/panel.aaaaaaaaaa.css';
  const manifest = {
    'landing.html': {file: 'assets/landing.1111111111.js'},
    'app.html': {file: 'assets/app.2222222222.js',
      css: ['assets/app.3333333333.css'],
      assets: [panel, 'assets/font.4444444444.woff2'],
      imports: ['_panel.js']},
    '_panel.js': {file: 'assets/panel.5555555555.js', assets: [panel]},
  };
  assert.deepEqual(appWarm(manifest), ['/assets/app.2222222222.js', '/assets/app.3333333333.css',
    '/assets/font.4444444444.woff2', '/assets/panel.5555555555.js']);
  assert.ok(reachable(manifest, ['app.html']).has(`/${panel}`), 'offline packs still include referenced panel styles');
});

test('SCB-12: the mandatory shell behind the bootstrap still warms, excluding optional renderer chunks', () => {
  const manifest = {
    'app.html': {file: 'assets/boot.1111111111.js', dynamicImports: ['../web/app/main.tsx', '../web/map/maplibre.js']},
    '../web/app/main.tsx': {file: 'assets/main.2222222222.js', imports: ['shared'], dynamicImports: ['planner']},
    shared: {file: 'assets/shared.3333333333.js'},
    planner: {file: 'assets/planner.4444444444.js'},
    '../web/map/maplibre.js': {file: 'assets/maplibre.5555555555.js'},
    'landing.html': {file: 'assets/landing.6666666666.js', imports: ['shared']},
  };
  assert.deepEqual(appWarm(manifest), ['/assets/boot.1111111111.js', '/assets/main.2222222222.js']);
});

test('the build refuses a worker without the build placeholder', async () => {
  const dir = await site();
  await writeFile(join(dir, 'sw.js'), 'self.x=1');
  await assert.rejects(writePrecache(dir, 'abc1234567'), /must declare/);
});

test('the committed worker declares the placeholder the build replaces', async () => {
  const sw = await readFile(new URL('../dist/sw.js', import.meta.url), 'utf8');
  assert.ok(sw.includes(BUILD_PLACEHOLDER));
});

// FE-51: the v2-only chunks leave the install list; the v2 list is what the app needs offline.
test('only-v2 files leave the install precache; the v2 list is the app graph without the terrain renderer, plus the glyphs', async () => {
  const dir = await site();
  const manifest = {
    'index.html': {file: 'assets/index.0123456789.js', isEntry: true, imports: ['_shared.js'], dynamicImports: ['three.js']},
    'app.html': {file: 'assets/app.1111111111.js', isEntry: true, css: ['assets/app.2222222222.css'], assets: ['assets/font.3333333333.woff2'],
      imports: ['_shared.js'], dynamicImports: ['../web/map/maplibre.js', '../web/map/terrain.js']},
    'landing.html': {file: 'assets/landing.4444444444.js', isEntry: true},
    '../web/app/early.ts': {file: 'assets/early.aaaaaaaaaa.js', isEntry: true},
    '_shared.js': {file: 'assets/shared.5555555555.js'},
    '../web/map/maplibre.js': {file: 'assets/maplibre.6666666666.js', assets: ['assets/maplibre-gl-worker.7777777777.js'], isDynamicEntry: true},
    '../web/map/terrain.js': {file: 'assets/terrain.8888888888.js', imports: ['three.js'], isDynamicEntry: true},
    'three.js': {file: 'assets/three.9999999999.js'},
  };
  await mkdir(join(dir, '.vite'), {recursive: true});
  await mkdir(join(dir, 'basemap/glyphs/dm-sans-medium'), {recursive: true});
  await writeFile(join(dir, 'basemap/glyphs/dm-sans-medium/0-255.pbf'), 'pbf');
  await mkdir(join(dir, 'basemap/glyphs/v/0123456789abcdef/dm-sans-medium'), {recursive: true});
  await writeFile(join(dir, 'basemap/glyphs/v/0123456789abcdef/dm-sans-medium/0-255.pbf'), 'pbf');
  await writeFile(join(dir, 'basemap/glyphs/DM-SANS-OFL.txt'), 'licence');
  await writeFile(join(dir, '.vite/manifest.json'), JSON.stringify(manifest));
  for (const e of Object.values(manifest)) for (const f of [e.file, ...(e.css || []), ...(e.assets || [])]) await writeFile(join(dir, f), '');
  assert.deepEqual([...v2Only(manifest)].sort(), ['/assets/app.1111111111.js', '/assets/app.2222222222.css', '/assets/early.aaaaaaaaaa.js', '/assets/font.3333333333.woff2', '/assets/landing.4444444444.js',
    '/assets/maplibre-gl-worker.7777777777.js', '/assets/maplibre.6666666666.js', '/assets/terrain.8888888888.js'], 'three is shared with v1 (its coast workspace)');
  const out = await precacheManifest(dir, BUILD);
  assert.ok(out.assets.includes('/assets/shared.5555555555.js') && out.assets.includes('/assets/three.9999999999.js') && out.assets.includes('/assets/index.0123456789.js'));
  // #497 adds back only the landing's first paint (here its entry), so '/' paints offline.
  assert.ok(!out.assets.some(a => v2Only(manifest).has(a) && !landingShell(manifest).has(a)) && out.assets.includes('/assets/app.abcdef0123.js'), 'a visitor never installs the app or MapLibre');
  assert.ok(out.assets.includes('/assets/landing.4444444444.js'));
  assert.deepEqual(out.v2.assets, [...reachable(manifest, ['app.html', '../web/app/early.ts'], new Set(['../web/map/terrain.js']))].sort());
  assert.deepEqual(out.v2.assets, ['/assets/app.1111111111.js', '/assets/app.2222222222.css', '/assets/early.aaaaaaaaaa.js', '/assets/font.3333333333.woff2', '/assets/maplibre-gl-worker.7777777777.js',
    '/assets/maplibre.6666666666.js', '/assets/shared.5555555555.js']);
  // R4-SC-08: the pack stores the content-versioned glyphs the style loads, not the unversioned copies.
  assert.deepEqual(out.v2.static, ['/basemap/glyphs/v/0123456789abcdef/dm-sans-medium/0-255.pbf']);

  // Sharing an app helper with the live port planner must not add it to
  // everyone's install. Keep the saved app and other offline readers whole.
  manifest['app.html'].dynamicImports.push('mode');
  manifest['landing.html'].imports = ['paint'];
  manifest.mode = {file: 'assets/fishing-mode.aabbccddee.js'};
  manifest.paint = {file: 'assets/paint.ccddeeffaa.js'};
  manifest['../web/advisor/port.ts'] = {file: 'assets/port.bbccddeeff.js', isEntry: true,
    imports: ['mode', 'three.js', 'paint']};
  for (const key of ['mode', 'paint', '../web/advisor/port.ts']) await writeFile(join(dir, manifest[key].file), '');
  await writeFile(join(dir, '.vite/manifest.json'), JSON.stringify(manifest));
  const port = await precacheManifest(dir, BUILD);
  assert.deepEqual(port.assets, [...out.assets, '/assets/paint.ccddeeffaa.js'].sort(), 'landing paint and the classic page’s lazy dependency stay installed');
  assert.deepEqual(port.v2.assets, [...out.v2.assets, '/assets/fishing-mode.aabbccddee.js'].sort());
});

// #497: '/' is the landing; its first paint joins the install list, MapLibre does not.
test('the install list holds the landing\'s first paint (static imports, styles, fonts) and never its night map or the app', async () => {
  const dir = await site();
  const manifest = {
    'index.html': {file: 'assets/index.0123456789.js', isEntry: true, imports: ['_shared.js']},
    'landing.html': {file: 'assets/landing.4444444444.js', isEntry: true, css: ['assets/landing.aaaaaaaaaa.css'], assets: ['assets/font.3333333333.woff2'],
      imports: ['_shared.js', '_hooks.js'], dynamicImports: ['../web/landing/NightMap.tsx']},
    'app.html': {file: 'assets/app.1111111111.js', isEntry: true, imports: ['_shared.js', '_hooks.js'], dynamicImports: ['../web/map/maplibre.js']},
    '../web/app/early.ts': {file: 'assets/early.aaaaaaaaaa.js', isEntry: true},
    '../web/landing/NightMap.tsx': {file: 'assets/NightMap.bbbbbbbbbb.js', isDynamicEntry: true, dynamicImports: ['../web/map/maplibre.js']},
    '../web/map/maplibre.js': {file: 'assets/maplibre.6666666666.js', assets: ['assets/maplibre-gl-worker.7777777777.js'], isDynamicEntry: true},
    '_shared.js': {file: 'assets/shared.5555555555.js'},
    '_hooks.js': {file: 'assets/hooks.cccccccccc.js'},
  };
  await mkdir(join(dir, '.vite'), {recursive: true});
  await writeFile(join(dir, '.vite/manifest.json'), JSON.stringify(manifest));
  for (const e of Object.values(manifest)) for (const f of [e.file, ...(e.css || []), ...(e.assets || [])]) await writeFile(join(dir, f), '');
  assert.deepEqual([...landingShell(manifest)].sort(), ['/assets/font.3333333333.woff2', '/assets/hooks.cccccccccc.js', '/assets/landing.4444444444.js',
    '/assets/landing.aaaaaaaaaa.css', '/assets/shared.5555555555.js']);
  const out = await precacheManifest(dir, BUILD);
  for (const f of landingShell(manifest)) assert.ok(out.assets.includes(f), `${f} is installed`);
  assert.ok(out.assets.includes('/assets/index.0123456789.js'), 'the v1 shell keeps its graph');
  for (const f of ['/assets/NightMap.bbbbbbbbbb.js', '/assets/maplibre.6666666666.js', '/assets/maplibre-gl-worker.7777777777.js', '/assets/app.1111111111.js'])
    assert.ok(!out.assets.includes(f), `${f} stays out of the install list`);
  assert.deepEqual(out.assets, [...new Set(out.assets)].sort(), 'sorted, no duplicates');
  // #617: the landing warms the app page's static graph, less what the landing loaded itself; never a dynamic import.
  assert.deepEqual(appWarm(manifest), ['/assets/app.1111111111.js', '/assets/early.aaaaaaaaaa.js']);
  assert.deepEqual(out.warm, appWarm(manifest));
});
