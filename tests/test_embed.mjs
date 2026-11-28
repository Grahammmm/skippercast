// ?embed=1 capture mode: the address hides chrome, pins the phone sheet, skips the
// flyover and withholds private and diagnostic surfaces. An address without it
// is the ordinary app.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {preparedRendererPlugins} from './helpers/esbuild-url.mjs';
import {session, sessionAdmin, ensureSession, refreshSession} from '../web/account.ts';
import {
  captureOn, diagnosticsEnabled, drawHabitatPins, embedCapture, embedMode, embedSheet, embedSheetValue, sheetDetent, syncEmbed,
} from '../web/embed.ts';
import {browserGate, mayFly} from '../web/map/flyover.ts';
import {previewAccess} from '../web/map/preview-layers.ts';
import {savedSpotsOn, setSavedSpotsOn} from '../web/map/saved-spots.ts';
import {shareLink} from '../web/share-link.ts';
import {configureStore, syncFromURL, withParams} from '../web/state.ts';

const ROOT = new URL('..', import.meta.url).pathname;
const ORIGIN = 'https://s.test/map';
const NOW = new Date('2026-10-05T20:00:00Z');
const OPEN = {smallScreen: false, reduced: false, saveData: false, hidden: false, linked: false, seen: false};
const PORTS = JSON.parse(readFileSync(new URL('../dist/data/home-ports.json', import.meta.url), 'utf8')).ports;
const memory = () => { const m = new Map(); return {getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v))}; };

test('embed=1 is the only capture switch, and sheet pins only then', () => {
  assert.equal(embedCapture(`${ORIGIN}?embed=1`), true);
  assert.equal(embedCapture(`${ORIGIN}?embed=1&region=morro-bay`), true);
  for (const href of [`${ORIGIN}`, `${ORIGIN}?embed=`, `${ORIGIN}?embed=true`, `${ORIGIN}?embed=0`, `${ORIGIN}?embed=1&embed=1`]) {
    assert.equal(embedCapture(href), false, href);
    assert.equal(embedSheetValue(href), null, href);
  }
  assert.equal(embedSheetValue(`${ORIGIN}?embed=1&sheet=full`), 'full');
  assert.equal(embedSheetValue(`${ORIGIN}?embed=1&sheet=peek`), 'peek');
  assert.equal(embedSheetValue(`${ORIGIN}?embed=1&sheet=half`), 'half');
  assert.equal(embedSheetValue(`${ORIGIN}?embed=1&sheet=FULL`), null);
  assert.equal(embedSheetValue(`${ORIGIN}?embed=1&sheet=full&sheet=peek`), null);
  assert.equal(embedSheetValue(`${ORIGIN}?sheet=full`), null, 'sheet alone does not pin');
  assert.equal(sheetDetent('full', 'peek'), 'full');
  assert.equal(sheetDetent(null, 'peek'), 'peek');
  assert.equal(drawHabitatPins(false, true), true);
  assert.equal(drawHabitatPins(true, true), false);
  assert.equal(drawHabitatPins(false, false), false);
});

test('diagnostics stay off during a capture and on for an ordinary diagnostics=1', () => {
  assert.equal(diagnosticsEnabled(`${ORIGIN}?diagnostics=1`), true);
  assert.equal(diagnosticsEnabled(`${ORIGIN}?embed=1&diagnostics=1`), false);
  assert.equal(diagnosticsEnabled(`${ORIGIN}?embed=1&diagnostics=1`, true), false, 'an explicit true does not override a capture');
  assert.equal(diagnosticsEnabled(`${ORIGIN}?diagnostics=1`, false), false);
  assert.equal(diagnosticsEnabled(`${ORIGIN}?embed=1&embed=1&diagnostics=1`), true, 'a repeated embed is not a capture');
});

test('a capture never flies, at desktop width or below it', () => {
  assert.equal(mayFly(OPEN), true, 'an ordinary open gate still flies');
  assert.equal(mayFly({...OPEN, embed: true}), false);
  assert.equal(mayFly({...OPEN, smallScreen: true, embed: true}), false);
  const previous = globalThis.location;
  globalThis.location = {href: `${ORIGIN}?embed=1&region=morro-bay`};
  try {
    const gated = browserGate(false);
    assert.equal(gated.embed, true);
    assert.equal(mayFly(gated), false);
    globalThis.location = {href: `${ORIGIN}?region=morro-bay`};
    const ordinary = browserGate(false);
    assert.equal(ordinary.embed, false);
  } finally {
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
  }
});

test('the URL sync records the capture, and a later address clears it', () => {
  configureStore({v2: true, storage: memory()});
  try {
    syncFromURL(`${ORIGIN}?region=morro-bay&embed=1&sheet=full&profile=boat`);
    assert.equal(embedMode.value, true);
    assert.equal(embedSheet.value, 'full');
    assert.equal(captureOn(), true);
    const kept = withParams(`${ORIGIN}?embed=1&sheet=peek&region=morro-bay`, {profile: 'boat', view: 'conditions'});
    assert.equal(new URL(kept).searchParams.get('embed'), '1');
    assert.equal(new URL(kept).searchParams.get('sheet'), 'peek');
    assert.equal(new URL(kept).searchParams.get('view'), 'conditions');
    syncFromURL(`${ORIGIN}?region=morro-bay&profile=boat`);
    assert.equal(embedMode.value, false);
    assert.equal(embedSheet.value, null);
    syncEmbed(`${ORIGIN}?sheet=half`);
    assert.equal(embedMode.value, false);
    assert.equal(embedSheet.value, null);
  } finally {
    embedMode.value = false;
    embedSheet.value = null;
    configureStore({storage: null});
  }
});

test('a share link drops embed and sheet', () => {
  const made = shareLink({
    href: 'https://skippercast.com/map?region=morro-bay&port=morro-bay&profile=boat&embed=1&sheet=full&day=2026-11-04&presentation=chart',
    origin: 'https://skippercast.com', ports: PORTS, region: 'morro-bay', savedId: null, profile: 'boat',
    now: new Date('2026-11-04T20:00:00Z'), tz: 'America/Los_Angeles',
  });
  const params = new URL(made.url).searchParams;
  assert.equal(params.has('embed'), false);
  assert.equal(params.has('sheet'), false);
  assert.equal(params.get('region'), 'morro-bay');
  assert.equal(params.get('port'), 'morro-bay');
  assert.equal(params.get('profile'), 'boat');
  assert.equal(params.get('presentation'), 'chart');
});

test('a capture does not read the account, draw saved spots or open a private preview', async () => {
  const previous = globalThis.location;
  globalThis.location = {href: `${ORIGIN}?embed=1`};
  syncEmbed(globalThis.location.href);
  let fetched = 0;
  const fetchFn = async () => { fetched++; return new Response(JSON.stringify({signIn: '/#a', signedIn: true, is_admin: true, user: {display_name: 'Skipper'}})); };
  try {
    session.value = {state: 'signed-in', name: 'Skipper', advisor: false};
    sessionAdmin.value = true;
    setSavedSpotsOn(true);
    assert.equal(savedSpotsOn.value, false, 'a signed-in capture cannot turn saved spots on');
    assert.equal(previewAccess(), false, 'a signed-in admin capture cannot open private previews');
    const held = await refreshSession(fetchFn);
    assert.equal(fetched, 0);
    assert.equal(held.state, 'signed-out');
    assert.equal(session.value.state, 'signed-out');
    assert.equal(sessionAdmin.value, false);
    assert.equal(await ensureSession(fetchFn), session.value);
    assert.equal(fetched, 0);
    globalThis.location = {href: `${ORIGIN}?region=morro-bay`};
    syncEmbed(globalThis.location.href);
    const opened = await ensureSession(fetchFn);
    assert.equal(fetched, 1, 'leaving the capture reads the session again');
    assert.equal(opened.state, 'signed-in');
    assert.equal(sessionAdmin.value, true);
  } finally {
    embedMode.value = false;
    embedSheet.value = null;
    session.value = {state: 'loading'};
    sessionAdmin.value = false;
    savedSpotsOn.value = false;
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
  }
});

let shell;
async function load() {
  if (shell) return shell;
  const out = join(await mkdtemp(join(tmpdir(), 'embed-shell-')), 'shell.mjs');
  const {build} = await import('esbuild');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `
      export {App, narrow} from './web/app/App.tsx';
      export {Mobile} from './web/app/Mobile.tsx';
      export {reliefDrawn} from './web/app/MapStage.tsx';
      export * as state from './web/state.ts';
      export {render} from 'preact-render-to-string';
      export {h} from 'preact';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact',
    plugins: preparedRendererPlugins,
  });
  shell = await import(pathToFileURL(out).href);
  return shell;
}

test('the phone capture hides chrome and pins the sheet; an ordinary phone does not', async () => {
  const {App, narrow, render, h, state, reliefDrawn} = await load();
  state.configureStore({v2: true, storage: memory()});
  const previous = globalThis.location;
  const paint = href => { globalThis.location = {href, search: new URL(href).search}; state.syncFromURL(href); narrow.value = true; return render(h(App, {now: NOW})); };
  try {
    const ordinary = paint(`${ORIGIN}?region=morro-bay&profile=boat&view=conditions`);
    assert.match(ordinary, /class="app-top"/);
    assert.match(ordinary, /class="app-brand"/);
    assert.match(ordinary, /class="app-tabs"/);
    assert.match(ordinary, /data-detent="peek"/);
    assert.match(ordinary, /aria-label="Day"/);
    assert.match(ordinary, /aria-label="Map presentation"/);
    assert.match(ordinary, />Sign in</);
    assert.doesNotMatch(ordinary, /data-embed/);
    assert.doesNotMatch(ordinary, /data-first-run/);

    const bare = paint(`${ORIGIN}?region=morro-bay`);
    assert.match(bare, /data-first-run/);
    assert.match(bare, /class="app-top"/);

    const conditions = paint(`${ORIGIN}?region=morro-bay&profile=boat&view=conditions&embed=1&sheet=full&presentation=chart`);
    assert.match(conditions, /data-embed="1"/);
    assert.match(conditions, /data-detent="full"/);
    assert.match(conditions, /class="app-conditions"/);
    assert.match(conditions, /aria-label="Hour"/);
    assert.doesNotMatch(conditions, /class="app-top"/);
    assert.doesNotMatch(conditions, /class="app-brand"/);
    assert.doesNotMatch(conditions, /class="app-tabs"/);
    assert.doesNotMatch(conditions, /aria-label="Day"/);
    assert.doesNotMatch(conditions, /aria-label="Map presentation"/);
    assert.doesNotMatch(conditions, />Sign in</);
    assert.doesNotMatch(conditions, /data-first-run/);
    assert.doesNotMatch(conditions, /class="app-legend"/);

    const unpinned = paint(`${ORIGIN}?region=morro-bay&profile=boat&view=conditions&embed=1`);
    assert.match(unpinned, /data-detent="peek"/);
    const half = paint(`${ORIGIN}?region=morro-bay&profile=boat&embed=1&sheet=half`);
    assert.match(half, /data-detent="half"/);
    const ignored = paint(`${ORIGIN}?region=morro-bay&profile=boat&sheet=full`);
    assert.match(ignored, /data-detent="peek"/);
    assert.doesNotMatch(ignored, /data-embed/);

    reliefDrawn.value = true;
    const coast = paint(`${ORIGIN}?region=morro-bay&port=morro-bay&profile=boat&layers=swell,water-temp,stations&presentation=chart&embed=1&sheet=peek`);
    assert.match(coast, /data-embed="1"/);
    assert.match(coast, /data-detent="peek"/);
    assert.match(coast, /class="app-legend"/);
    assert.match(coast, /app-legend-water-temp/);
    assert.match(coast, /app-legend-swell/);
    assert.match(coast, /not for navigation/);
    assert.match(coast, /NOT FOR NAVIGATION/);
    assert.doesNotMatch(coast, /app-legend-saved-spots/);
    assert.doesNotMatch(coast, /class="app-top"/);
    assert.doesNotMatch(coast, /aria-label="Map presentation"/);
  } finally {
    reliefDrawn.value = false;
    narrow.value = false;
    state.syncFromURL(`${ORIGIN}?region=morro-bay`);
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
  }
});

test('the desktop capture hides the masthead, command bar and layer rail; the ordinary desktop keeps them', async () => {
  const {App, narrow, render, h, state} = await load();
  state.configureStore({v2: true, storage: memory()});
  const paint = href => { globalThis.location = {href, search: new URL(href).search}; state.syncFromURL(href); narrow.value = false; return render(h(App, {now: NOW})); };
  try {
    const ordinary = paint(`${ORIGIN}?region=morro-bay&profile=boat`);
    assert.match(ordinary, /class="app-masthead"/);
    assert.match(ordinary, /class="app-command"/);
    assert.match(ordinary, /ui-rail app-rail/);
    assert.match(ordinary, /app-legend-saved-spots/);
    assert.doesNotMatch(ordinary, /data-embed/);

    const capture = paint(`${ORIGIN}?region=morro-bay&profile=boat&embed=1&layers=swell,water-temp`);
    assert.match(capture, /data-embed="1"/);
    assert.match(capture, /class="app-legend"/);
    assert.doesNotMatch(capture, /class="app-masthead"/);
    assert.doesNotMatch(capture, /class="app-command"/);
    assert.doesNotMatch(capture, /ui-rail app-rail/);
    assert.doesNotMatch(capture, /app-legend-saved-spots/);
    assert.doesNotMatch(capture, /aria-label="Map presentation"/);
    assert.match(capture, /app-first-answer/, 'the forecast line stays');
  } finally {
    narrow.value = false;
    state.syncFromURL(`${ORIGIN}?region=morro-bay`);
  }
});
