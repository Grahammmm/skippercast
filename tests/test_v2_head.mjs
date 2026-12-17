// Both public entry pages use the Cast Eye icon set and share the installed app.
import assert from 'node:assert/strict';
import test from 'node:test';
import {existsSync, readFileSync} from 'node:fs';

const dist = new URL('../dist/', import.meta.url);
const read = (name, base = dist) => readFileSync(new URL(name, base), 'utf8');
const V2 = {'landing.html': '../web/landing/main.tsx', 'app.html': '../web/app/main.tsx'};

/** The <head> of a page, whitespace collapsed. */
const head = html => html.split('</head>')[0].replace(/\s+/g, ' ');
const tags = (html, pattern) => [...head(html).matchAll(pattern)].map(m => m[0]);

const MANIFEST = /<link rel="manifest" href="manifest\.webmanifest" ?\/>/g;
const TOUCH = /<link rel="apple-touch-icon" href="apple-touch-icon\.png" ?\/>/g;
const THEME = /<meta name="theme-color" content="([^"]+)" ?\/>/g;
const ICON = /<link rel="icon"[^>]*>/g;
const V1_THEME = '#082e3b';

test('the home and map pages share the complete favicon set, manifest and touch icon', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  for (const page of Object.keys(V2)) {
    const html = read(page);
    assert.equal(tags(html, MANIFEST).length, 1, `${page}: one manifest link`);
    assert.equal(tags(html, TOUCH).length, 1, `${page}: one apple-touch-icon`);
    const themes = [...head(html).matchAll(THEME)].map(m => m[1]);
    assert.deepEqual(themes, [manifest.theme_color], `${page}: one theme-color, the manifest's`);
    const icons = tags(html, ICON);
    assert.deepEqual(icons.map(link => link.match(/href="([^"]+)"/)[1]), [
      '/favicon.ico', '/favicon-16.png', '/favicon-32.png', '/favicon-48.png', '/favicon.svg', '/cast-eye-dark.svg'
    ], page);
    assert.match(icons.at(-1), /media="\(prefers-color-scheme: dark\)"/);
    for (const icon of icons) assert.ok(existsSync(new URL(icon.match(/href="\/([^"]+)"/)[1],dist)));
  }
  // design.md names no browser theme colour, so v1's stays; the manifest and icons are site-wide, not v1-only paths.
  assert.equal(manifest.theme_color, V1_THEME);
  assert.equal(manifest.start_url, '/');
  for (const icon of manifest.icons) assert.ok(existsSync(new URL(icon.src.slice(1), dist)), icon.src);
});

// SC1407-07: the app (where Morro Bay opens on the Aerial base) opens its USGS connection early; nothing else is hinted.
test('the app head preconnects once, anonymously, to the Aerial base\'s USGS host; the landing adds no hint', async () => {
  const {mapSourceHosts} = await import('../packages/coast/src/map-sources.ts');
  const {CONNECT_ORIGINS} = await import('../server/security-headers.ts');
  const HINT = /<link rel="(?:preconnect|dns-prefetch|prefetch|preload|modulepreload)"[^>]*>/g;
  const app = read('app.html');
  assert.deepEqual(tags(app, HINT), ['<link rel="preconnect" href="https://imagery.nationalmap.gov" crossorigin />']);
  assert.ok(mapSourceHosts.includes('https://imagery.nationalmap.gov'), 'the host naipSource() requests');
  assert.ok(CONNECT_ORIGINS.includes('https://imagery.nationalmap.gov'), 'the CSP already allows it');
  assert.equal(app.split('</head>')[1].includes('preconnect'), false, 'in the head only');
  assert.deepEqual(tags(read('landing.html'), HINT), [], 'the landing opens no USGS connection');
});

