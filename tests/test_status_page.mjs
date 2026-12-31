// SC-LAUNCH-5: the public status page shows the watchdog's own per-source state.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {shellFor} from '../server/routes/assets.ts';
import {coverageGroups, coverageOf, DOCUMENTED_EXTRA, renderCoverage, renderRows, statusRows, SOURCE_COVERAGE} from '../dist/status-page.js';
import {SOURCE_NAMES} from '../dist/status-names.js';
import {publicPageText} from '../dist/public-page-language.js';

const NOW = Date.parse('2026-11-01T20:30:00Z');
const hoursAgo = h => new Date(NOW - h * 3_600_000).toISOString().replace('.000', '');
const src = (id, kind, extra = {}) => ({id, name: `Name of ${id}`, kind, status: 'ok', max_age_hours: 36, last_success_at: hoursAgo(2), checked_at: hoursAgo(2),
  requests: [{url: 'https://internal.example/secret?token=abc', http_status: 200}], ...extra});
const regionFeed = (ago, sources = {a: src('a', 'observation', {max_age_hours: 2})}) => ({published_at: hoursAgo(ago), sources});
const index = {regions: [{id: 'morro-bay', name: 'Morro Bay'}]};
const fresh = () => ({
  conditions: regionFeed(0.3),
  index,
  regions: {'morro-bay': regionFeed(0.3)},
  data: {published_at: hoursAgo(2), schedule: {max_delay_hours: 36}, run_id: 'r-123', sources: {
    sst: src('sst', 'grid', {name: 'NOAA SST'}), tides: src('tides', 'prediction', {name: 'NOAA tide predictions'}),
    'mpa-a': src('mpa-a', 'page-watch'), 'mpa-b': src('mpa-b', 'page-watch'),
    'catches-1': src('catches-1', 'charter-reports', {reused: true, last_success_at: hoursAgo(90)}), 'catches-2': src('catches-2', 'charter-reports'),
  }},
});
const byName = rows => Object.fromEntries(rows.map(r => [r.name, r]));

test('a healthy set of feeds is inside its interval everywhere', () => {
  const rows = statusRows(fresh(), NOW);
  assert.equal(rows.length, 7);
  for (const r of rows) assert.equal(r.state, 'ok', `${r.name}: ${r.note}`);
  const live = byName(rows)['Live conditions feed'];
  assert.equal(live.expectedHours, 3);
  assert.equal(Date.parse(live.lastSuccess), Date.parse(hoursAgo(0.3)));
  assert.equal(byName(rows)['Landing reports'].note, '2 sources', 'a reused (cached older day) report is not judged by its age');
});

test('a constructed stale feed renders as stale, and so does a source the provider stopped updating', () => {
  const feeds = fresh();
  feeds.conditions = regionFeed(5);                         // past the 3 h limit of catalog/feed-health.json
  feeds.regions['morro-bay'] = regionFeed(5);
  feeds.data.sources.sst = src('sst', 'grid', {name: 'NOAA SST', status: 'stale', issue: 'ValueError: Report page/date not recognized'});
  feeds.data.sources.tides = src('tides', 'prediction', {name: 'NOAA tide predictions', last_success_at: hoursAgo(50)}); // ok status, but older than its 36 h
  feeds.data.sources['mpa-b'] = {id: 'mpa-b', kind: 'page-watch', status: 'failed', max_age_hours: 36};
  const rows = byName(statusRows(feeds, NOW));
  assert.equal(rows['Live conditions feed'].state, 'late');
  assert.equal(rows['Buoys: Morro Bay'].state, 'late');
  assert.equal(rows['NOAA SST'].state, 'degraded');
  assert.equal(rows['NOAA tide predictions'].state, 'late');
  assert.equal(rows['Fishing-rule and protected-area pages'].state, 'degraded');
  assert.match(rows['Fishing-rule and protected-area pages'].note, /1 of 2 not current \(failed\)/);
  const html = renderRows(Object.values(rows));
  assert.match(html, /class="status-late"[^>]*><th scope="row">Live conditions feed/);
  assert.match(html, /Overdue/);
  assert.match(html, /Provider data not current/);
});

test('retained sample age, six-hour lateness and no glider coverage render differently', () => {
  const feeds = fresh();
  feeds.data.sources.sst = src('sst', 'grid', {name: 'NOAA SST', status: 'retained', checked_at: hoursAgo(1), data: {sample_at: hoursAgo(9)}});
  feeds.data.sources.buoy = src('buoy', 'observation', {name: 'NOAA buoy', max_age_hours: 6, last_success_at: hoursAgo(7)});
  feeds.data.sources.glider = src('glider', 'glider', {name: 'IOOS glider', status: 'missing', data: {gliders: [], skipped: []}});
  const html = renderRows(statusRows(feeds, NOW));
  assert.match(html, /class="status-degraded"><th scope="row">NOAA SST<\/th>.*\(2\.0 h ago\).*Provider data not current.*Retained reading: 9\.0 h ago/);
  assert.match(html, /class="status-late"><th scope="row">NOAA buoy<\/th>.*\(7\.0 h ago\)<\/td><td>6\.0 h<\/td><td>Overdue/);
  assert.match(html, /class="status-ok"><th scope="row">IOOS glider<\/th>.*Inside its interval · No glider readings in the last regional check/);
  feeds.data.sources.buoy.last_success_at = hoursAgo(6);
  assert.equal(byName(statusRows(feeds, NOW))['NOAA buoy'].state, 'ok');
  for (const sample_at of [null, 'invalid', hoursAgo(-1)]) {
    feeds.data.sources.sst.data.sample_at = sample_at;
    assert.doesNotMatch(renderRows(statusRows(feeds, NOW)), /Retained reading:/);
  }
});

test('a region without a glider is not an outage; a failed or old glider read, or a grid with no usable cells, is', () => {
  const elsewhere = {dataset: 'sp055-20260930T1713', reason: 'no profile with readings inside the region'};
  const state = extra => {
    const feeds = fresh();
    feeds.data.sources.x = src('x', 'glider', {name: 'X', max_age_hours: 24, status: 'missing', data: {gliders: [], skipped: [elsewhere], sample_at: null}, ...extra});
    return byName(statusRows(feeds, NOW)).X;
  };
  assert.deepEqual([state({}).state, state({}).note], ['ok', 'No glider readings in the last regional check']);
  assert.equal(state({data: {gliders: [], skipped: []}}).state, 'ok');
  // A feed published before this change says missing for a failed read too.
  const failed = {dataset: 'sp999-later', reason: 'HTTPStatusError: HTTP 503 from gliders.ioos.us'};
  for (const data of [{gliders: [], skipped: [elsewhere, failed]}, {gliders: []}, null]) {
    const failedRead = state({data});
    assert.equal(failedRead.state, 'degraded');
    assert.doesNotMatch(failedRead.note, /No glider readings/);
  }
  assert.equal(state({last_success_at: hoursAgo(25)}).state, 'late');
  for (const status of ['failed', 'retained', 'stale']) assert.equal(state({status}).state, 'degraded', status);
  assert.equal(state({kind: 'grid'}).state, 'degraded');
});

test('a feed or region that cannot be read is shown as unreadable, never as fresh', () => {
  const feeds = fresh();
  feeds.conditions = null; feeds.data = null; feeds.regions['morro-bay'] = null;
  const rows = statusRows(feeds, NOW);
  assert.ok(rows.length >= 3);
  for (const r of rows) assert.equal(r.state, 'unavailable', r.name);
});

test('a degraded buoy inside a region feed marks the region, not just the feed age', () => {
  const feeds = fresh();
  feeds.regions['morro-bay'] = regionFeed(0.3, {a: src('a', 'observation'), b: src('b', 'observation', {status: 'retained'})});
  const row = byName(statusRows(feeds, NOW))['Buoys: Morro Bay'];
  assert.equal(row.state, 'degraded');
  assert.match(row.note, /1 of 2/);
});

test('a recent regional publication cannot certify a missing or malformed buoy collection', () => {
  const feeds = fresh();
  feeds.index = {regions: [...index.regions, {id: 'monterey', name: 'Monterey'}]};
  feeds.regions.monterey = regionFeed(0.3);
  const good = src('a', 'observation');
  for (const [label, payload] of Object.entries({
    absent: {}, empty: {sources: {}}, null: {sources: null}, array: {sources: [good]},
    'null member': {sources: {a: null}}, partial: {sources: {a: good, b: null}},
    'array member': {sources: {a: good, b: []}}, 'missing status': {sources: {a: good, b: {}}},
  })) {
    feeds.regions['morro-bay'] = {published_at: hoursAgo(0.3), ...payload};
    const rows = byName(statusRows(feeds, NOW));
    assert.equal(rows['Buoys: Morro Bay'].state, 'unavailable', label);
    assert.equal(rows['Buoys: Morro Bay'].lastSuccess, null, label);
    assert.equal(rows['Buoys: Monterey'].state, 'ok', label);
    assert.equal(rows['Live conditions feed'].state, 'ok', label);
  }
  assert.match(renderRows(statusRows(feeds, NOW)), /class="status-unavailable"><th scope="row">Buoys: Morro Bay<\/th>.*Cannot be read/);
});

test('the page never carries request URLs, error text, run ids or hosts from the feeds', () => {
  const feeds = fresh();
  feeds.data.sources.sst = src('sst', 'grid', {status: 'failed', issue: 'ValueError: internal detail at /' + 'srv/work'});
  const html = renderRows(statusRows(feeds, NOW)) + renderCoverage();
  for (const leak of ['internal.example', 'token=', 'ValueError', '/' + 'srv/work', 'r-123', 'https://', 'http_status']) assert.ok(!html.includes(leak), leak);
});

test('every source in catalog/sources.json is either shown, or named on the page as not shown', () => {
  const catalog = JSON.parse(readFileSync(new URL('../catalog/sources.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(SOURCE_NAMES).sort(), catalog.sources.map(s => s.id).sort(), 'dist/status-names.js is regenerated from the catalog');
  const renamed = {'noaa-gfs': 'NOAA wind forecast', 'ecmwf-ifs': 'European wind forecast', 'noaa-gfs-wave': 'NOAA wave forecast', 'ecmwf-wam': 'European wave forecast'};
  for (const s of catalog.sources) assert.equal(SOURCE_NAMES[s.id], renamed[s.id] || s.name, s.id); // model codes are method names, not page copy
  for (const id of Object.keys(SOURCE_COVERAGE)) assert.ok(SOURCE_NAMES[id], `${id} is not in the catalog`);
  const groups = coverageGroups();
  assert.equal(Object.values(groups).flat().length, catalog.sources.length + Object.keys(DOCUMENTED_EXTRA).length);
  assert.equal(coverageOf('cdip-mop'), 'watched');
  assert.equal(coverageOf('noaa-gefs-members'), 'scheduled-unwatched');
  const html = renderCoverage();
  assert.match(html, /freshness check does not watch it yet/);
  assert.match(html, /NOAA GEFS 0\.25° wind ensemble members/);
  assert.ok(!html.includes('NDBC station observations'), 'a watched source is not listed as unwatched');
});

test('/status serves the status page', () => {
  assert.equal(shellFor('/status', new URLSearchParams()), '/status.html');
  const page = readFileSync(new URL('../dist/status.html', import.meta.url), 'utf8');
  for (const id of ['status-rows', 'status-coverage', 'status-checked']) assert.ok(page.includes(`id="${id}"`), id);
});

test('a backup station standing in for its primary is degraded service, not healthy (as degraded_sources())', () => {
  const feeds = fresh();
  feeds.regions['morro-bay'] = regionFeed(0.3, {a: src('a', 'observation', {max_age_hours: 2, fallback_for: 'primary', station: '46028'})});
  feeds.data.sources['buoy-b'] = src('buoy-b', 'observation', {name: 'Backup buoy', fallback_for: 'buoy-a'});
  const rows = byName(statusRows(feeds, NOW));
  assert.equal(rows['Buoys: Morro Bay'].state, 'degraded');
  assert.match(rows['Buoys: Morro Bay'].note, /1 of 1 buoy readings not current \(backup station\)/);
  assert.equal(rows['Backup buoy'].state, 'degraded');
  assert.match(rows['Backup buoy'].note, /backup station/);
  assert.match(renderRows(Object.values(rows)), /class="status-degraded"[^>]*><th scope="row">Buoys: Morro Bay/);
});

test('a rollup shows its worst member: one overdue page beside a fresh one is overdue', () => {
  const feeds = fresh();
  feeds.data.sources['mpa-a'] = src('mpa-a', 'page-watch', {last_success_at: hoursAgo(50)}); // status ok, past its 36 h
  const rows = byName(statusRows(feeds, NOW));
  const pages = rows['Fishing-rule and protected-area pages'];
  assert.equal(pages.state, 'late');
  assert.equal(pages.note, '1 of 2 overdue');
  assert.equal(Date.parse(pages.lastSuccess), Date.parse(hoursAgo(50)));
  assert.equal(rows['Landing reports'].state, 'ok', 'a reused older landing day is still exempt from its age');
  assert.match(renderRows(Object.values(rows)), /class="status-late"[^>]*><th scope="row">Fishing-rule and protected-area pages<\/th><td>.*Overdue · 1 of 2 overdue/);
});

test('a publication or success time more than 10 minutes ahead is unreadable, as the checker says', () => {
  const feeds = fresh();
  feeds.conditions = {published_at: hoursAgo(-48)};
  feeds.regions['morro-bay'] = regionFeed(-48);
  feeds.data.sources.tides = src('tides', 'prediction', {name: 'NOAA tide predictions', last_success_at: hoursAgo(-48)});
  let rows = byName(statusRows(feeds, NOW));
  for (const name of ['Live conditions feed', 'Buoys: Morro Bay', 'NOAA tide predictions']) {
    assert.equal(rows[name].state, 'unavailable', name);
    assert.match(rows[name].note, /in the future/, name);
  }
  const html = renderRows(Object.values(rows));
  assert.match(html, /class="status-unavailable"[^>]*><th scope="row">Live conditions feed<\/th><td><time[^>]*>[^<]*<\/time><\/td>.*Cannot be read · time is in the future/);
  feeds.conditions = {published_at: hoursAgo(-5 / 60)};   // 5 min ahead: inside the tolerance
  rows = byName(statusRows(feeds, NOW));
  assert.equal(rows['Live conditions feed'].state, 'ok');
  assert.equal(rows['Live conditions feed'].ageHours, 0);
});

test('the harbor page is shown on its own row and counted as watched', () => {
  const feeds = fresh();
  feeds.data.sources.harbor = src('harbor', 'page-watch', {name: 'Morro Bay harbor information', last_success_at: hoursAgo(50)});
  const rows = byName(statusRows(feeds, NOW));
  assert.equal(rows['Morro Bay harbor information'].state, 'late');
  assert.equal(rows['Fishing-rule and protected-area pages'].state, 'ok', 'the harbor page is not a fishing-rule page');
  assert.equal(rows['Fishing-rule and protected-area pages'].note, '2 sources');
  assert.equal(coverageOf('harbor-authority'), 'watched');
  assert.ok(!renderCoverage().includes(SOURCE_NAMES['harbor-authority']), 'a watched source is not listed as not shown');
});

test('a documented service without a catalog entry (NOAA ENC charts) is named on the page', () => {
  const docs = readFileSync(new URL('../docs/data-sources.md', import.meta.url), 'utf8');
  assert.match(docs, /NOAA's ENC display service/);
  assert.equal(DOCUMENTED_EXTRA['noaa-enc-display'].coverage, 'browser-direct');
  assert.match(renderCoverage(), /Fetched by your browser from the provider; SkipperCast publishes nothing<\/h3>\n<ul>.*NOAA ENC display service/);
});

test('when the region list cannot be read, the page says regional coverage is missing', () => {
  const feeds = fresh();
  feeds.index = null; feeds.regions = {};
  const rows = statusRows(feeds, NOW);
  const regional = byName(rows)['Regional buoy feeds'];
  assert.equal(regional.state, 'unavailable');
  assert.match(regional.note, /region list could not be read/);
  assert.ok(!rows.some(r => r.name.startsWith('Buoys:')));
  assert.match(renderRows(rows), /Regional buoy feeds<\/th><td>none<\/td><td>3\.0 h<\/td><td>Cannot be read · the region list could not be read/);
});

test('each status table sits in its own keyboard-reachable, named scroller with the group name escaped', () => {
  const rows = [
    {group: 'Live <feeds>', name: 'A', state: 'ok', lastSuccess: '2026-11-01T20:00:00Z', ageHours: 0.5, expectedHours: 3, note: ''},
    {group: 'Other "group"', name: 'B', state: 'late', lastSuccess: null, ageHours: null, expectedHours: 36, note: 'x'},
  ];
  const html = renderRows(rows);
  const wraps = [...html.matchAll(/<div class="forecast-table-wrap" role="region" tabindex="0" aria-label="([^"]*)">(<table[\s\S]*?<\/table>)<\/div>/g)];
  assert.equal(wraps.length, 2);
  assert.deepEqual(wraps.map(m => m[1]), ['Live &lt;feeds&gt; data table', 'Other &quot;group&quot; data table']);
  assert.equal((html.match(/<table /g) || []).length, 2);
  for (const [, , table] of wraps) assert.match(table, /^<table class="evidence-table status-table"><thead><tr><th scope="col">Data<\/th>/);
  assert.match(wraps[0][2], /<th scope="row">A<\/th><td><time datetime="2026-11-01T20:00:00Z">2026-11-01 20:00<\/time> \(30 min ago\)<\/td>/);
  assert.equal(renderRows([]), '');
});

// SC-NEXT-08: synthetic locale cases; the digest was re-measured after E2E-05 added 13 source names to dist/status-names.js,
// after the four USGS OFR 2005-1170 habitat names (t_79eb52a3), after Offshore Pacifica was added,
// after the NOAA H11882/H11883/H11891 survey names (AGE-828), and after four Point Reyes CSMP names.
import * as statusPage from '../dist/status-page.js';
import {createHash} from 'node:crypto';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

test('status_page_english_identical: missing, stale and coast rows preserve main bytes', () => {
  const cases = [{},{"conditions":{"published_at":"2026-11-01T20:00:00Z"},"index":{"regions":[]},"data":{"sources":{"a":{"id":"a","name":"Literal <name>","kind":"grid","status":"stale"}}}},{"coast":{}}];
  const html = cases.map(f => renderRows(statusRows(f, NOW))).join('\n') + renderCoverage();
  assert.equal(createHash('sha256').update(html).digest('hex'), '9c57ceab642d64e5ee851c4caa6b149c4a846105a9fb29786c4d6cf32994e8f2');
});

test('status_page_spanish: remembered choice and browser fallback translate static hosts before feeds', async () => {
  const html = readFileSync(new URL('../dist/status.html', import.meta.url), 'utf8');
  const hosts = [...html.matchAll(/data-i18n(?:-lead|-aria)?="([^"]+)"/g)].map(m => ({id: m[1], textContent: '', firstChild: {nodeValue: ''}, getAttribute: () => m[1], setAttribute(k, v) { this[k] = v; }}));
  assert.ok(hosts.some(h => h.id === 'status.heading'), 'the actual page marks its heading');
  for (const stored of ['es', null, 'en', 'unsupported']) {
    const doc = {documentElement: {lang: 'en'}, querySelectorAll: () => hosts};
    const lang = await statusPage.initStatusPage(doc, {storage: {getItem: () => stored}, languages: ['es-MX'], doc});
    assert.equal(lang, stored === 'en' || stored === 'unsupported' ? 'en' : 'es');
    assert.equal(doc.documentElement.lang, lang);
    if (lang === 'es') assert.equal(hosts.find(h => h.id === 'status.heading').textContent, 'Estado de los datos');
  }
  assert.match(html, /<noscript>[\s\S]*lang="es"/, 'Spanish explanation is available even without JavaScript');
});

test('public information names disclose English destinations only in Spanish', async () => {
  await statusPage.initStatusPage({querySelectorAll: () => []}, {search: '?lang=es', storage: null});
  for (const [id, en, es] of [
    ['sources', 'Sources', 'Fuentes (en inglés)'],
    ['methods', 'Methods', 'Métodos (en inglés)'],
    ['about', 'About', 'Acerca de (en inglés)'],
    ['coverage', 'Coverage map', 'Mapa de cobertura'],
  ]) {
    assert.equal(publicPageText(`status.nav.${id}`, 'en'), en);
    assert.equal(publicPageText(`status.nav.${id}`, 'es'), es);
  }
});

test('status_page_names_as_published: Spanish wrappers never translate source values or expand markup', async () => {
  await statusPage.initStatusPage({querySelectorAll: () => []}, {search: '?lang=es', storage: null});
  const feeds = fresh();
  feeds.data.sources.sst.name = 'Live conditions <source> & {n}';
  const rows = statusRows(feeds, NOW, 'es'), html = renderRows(rows, 'es');
  for (const word of ['Condiciones en vivo', 'Datos', 'Última publicación correcta (UTC)', 'Dentro del intervalo', 'hace']) assert.ok(html.includes(word), word);
  assert.ok(html.includes('Live conditions &lt;source&gt; &amp; {n}'), 'source name is a literal value');
  assert.match(html, /Boyas: Morro Bay/);
  assert.match(renderCoverage(undefined, 'es'), /NOAA GEFS 0.25° wind ensemble members/);
  assert.doesNotMatch(renderCoverage(undefined, 'es'), /Fetched by your browser|Fixed release|freshness check/);
});

test('status_page_spanish_failure_paths: expired, missing, future, backup and duplicate rollups keep their verdicts', async () => {
  await statusPage.initStatusPage({querySelectorAll: () => []}, {search: '?lang=es', storage: null});
  const feeds = fresh();
  feeds.conditions = regionFeed(5); feeds.index = null;
  feeds.data.sources.sst.last_success_at = hoursAgo(-48);
  feeds.data.sources['mpa-a'].last_success_at = hoursAgo(50);
  feeds.data.sources['mpa-b'].last_success_at = hoursAgo(50);
  feeds.data.sources['catches-2'].fallback_for = 'primary';
  const rows = statusRows(feeds, NOW, 'es'), html = renderRows(rows, 'es');
  assert.equal(rows.map(r => r.state).join(), statusRows(feeds, NOW).map(r => r.state).join(), 'locale cannot change freshness');
  for (const word of ['Fuera de plazo', 'No se puede leer', 'el reloj o la marca de tiempo', 'lista de regiones', '2 de 2 fuera de plazo', 'estación de respaldo']) assert.ok(html.includes(word), word);
  assert.doesNotMatch(html, /Overdue|not current|backup station|in the future|not readable/);
  const unavailable = renderRows(statusRows({coast: {}}, NOW, 'es'), 'es');
  assert.match(unavailable, />ninguna<|>ninguna<\//);
  assert.doesNotMatch(unavailable, /Cannot be read|none<|data table/);
});

test('status_slice_check: CLI detects missing Spanish and stale status slice without writing', () => {
  const root = mkdtempSync(join(tmpdir(), 'status-slice-'));
  try {
    for (const dir of ['scripts', 'catalog/app', 'web/landing', 'dist']) mkdirSync(join(root, dir), {recursive: true});
    writeFileSync(join(root, 'scripts/build_landing_strings.mjs'), readFileSync(new URL('../scripts/build_landing_strings.mjs', import.meta.url)));
    const catalog = {strings: {'status.heading': {en: 'Data status', es: 'Estado de los datos'}}};
    const run = (...args) => spawnSync(process.execPath, [join(root, 'scripts/build_landing_strings.mjs'), ...args], {encoding: 'utf8'});
    writeFileSync(join(root, 'catalog/app/strings.json'), JSON.stringify(catalog));
    assert.equal(run().status, 0);
    const slice = join(root, 'dist/status-strings.generated.json');
    assert.ok(readFileSync(slice, 'utf8').includes('status.heading'));
    writeFileSync(slice, '{}\n');
    assert.match(run('--check').stderr, /Stale .*status-strings/);
    assert.equal(readFileSync(slice, 'utf8'), '{}\n');
    delete catalog.strings['status.heading'].es;
    writeFileSync(join(root, 'catalog/app/strings.json'), JSON.stringify(catalog));
    assert.match(run('--check').stderr, /status.heading: no Spanish/);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

// SC2137-10: a screen reader must read the names that stay English as published with English pronunciation on the Spanish page.
test('status_page_spanish_english_names: published English names carry lang="en", translated labels and English output do not', async () => {
  await statusPage.initStatusPage({querySelectorAll: () => []}, {search: '?lang=es', storage: null});
  const feeds = fresh();
  feeds.data.sources.sst.name = 'Odd <b>"name"</b> & co';                                     // a raw daily feed name with markup punctuation
  feeds.data.sources.model = src('model', 'forecast', {id: 'model-gfs_global'});              // a forecast label from the page's own English table
  feeds.data.sources.unlabelled = src('unlabelled', 'forecast', {id: 'model-unknown'});       // the forecast fallback label
  feeds.coast = {ocean: null};                                                                // unreadable coast items still carry their catalogue names
  const es = renderRows(statusRows(feeds, NOW, 'es'), 'es'), en = renderRows(statusRows(feeds, NOW), 'en');
  const th = (name, lang) => `<th scope="row"${lang ? ' lang="en"' : ''}>${name}</th>`;
  for (const name of ['GOES East and West longwave infrared imagery (nowCOAST WMS time index)', 'Odd &lt;b&gt;&quot;name&quot;&lt;/b&gt; &amp; co',
    'NOAA wind forecast tiles', 'Forecast model tiles']) assert.ok(es.includes(th(name, true)), name);
  for (const name of ['Fuente de condiciones en vivo', 'Boyas: Morro Bay', 'Informes de desembarques', 'Páginas de reglas de pesca y áreas protegidas']) {
    assert.ok(es.includes(th(name, false)), `${name} is Spanish, not tagged English`);
  }
  assert.equal((es.match(/<th scope="row"/g) || []).length, (en.match(/<th scope="row"/g) || []).length, 'same row count in both languages');
  assert.ok(!en.includes('lang='), 'the English page gains no language markup');
  const coverage = renderCoverage(undefined, 'es');
  assert.ok(coverage.includes('<li lang="en">NOAA ENC display service (chart images on the map)</li>'));
  assert.ok(!/<li>/.test(coverage) && !renderCoverage().includes('lang='), 'Spanish names are all tagged; English coverage is untouched');
  assert.ok(/<h3>[^<]*<\/h3>/.test(coverage) && !/<h3[^>]*lang=/.test(coverage), 'translated headings stay untagged');
});

test('status_page_narrow_layout: the phone layout keeps one table and is scoped to the status table below 480 px', () => {
  const css = readFileSync(new URL('../dist/coast-readable.css', import.meta.url), 'utf8');
  const block = css.match(/@media \(max-width: 479px\) \{([\s\S]*?)\n\}/);
  assert.ok(block, 'a phone-width block exists');
  const selectors = [...block[1].matchAll(/^\s*([^{}\n]+)\{/gm)].map(m => m[1].trim());
  assert.ok(selectors.length >= 3 && selectors.every(s => s.startsWith('.coast-readable .status-table')), 'every narrow rule is scoped to the status table');
  assert.match(block[1], /\.status-table \{ table-layout: fixed; \}/);
  assert.match(block[1], /overflow-wrap: anywhere/);
  const widths = [...block[1].matchAll(/th:nth-child\((\d)\) \{ width: (\d+)%/g)].map(m => Number(m[2]));
  assert.equal(widths.length, 4, 'all four columns have a share');
  assert.equal(widths.reduce((a, b) => a + b, 0), 100);
  assert.doesNotMatch(block[1], /display: none|text-overflow|display: block/, 'no column is hidden, clipped or stacked away');
  const html = renderRows([{group: 'G', name: 'A', state: 'ok', lastSuccess: null, ageHours: null, expectedHours: 3, note: ''}], 'es');
  assert.equal((html.match(/<table /g) || []).length, 1);
  assert.equal((html.match(/<th scope="col"/g) || []).length, 4, 'headers stay for wider screens');
});
