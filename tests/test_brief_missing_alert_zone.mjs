// duet-hermes #591: a daily feed that leaves out one marine zone's alert check must read as "not checked", never as no alerts.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {testDirectory} from './helpers/test-directory.mjs';
import {rendererPlugins} from './helpers/esbuild-url.mjs';
import montereyDaily from './fixtures/brief/monterey-daily.json' with {type: 'json'};

const ROOT = new URL('..', import.meta.url).pathname, NOW = new Date('2026-10-08T21:00:00Z');
let mod;
async function load() {
  if (mod) return mod;
  const out = join(await testDirectory(test, 'brief-zone-'), 'brief.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `export {briefFrom} from './web/brief/Brief.tsx'; export {createRegionReader} from './web/app/region-info.ts';
      export {readSaved, writeSaved} from './web/brief/saved-brief.ts';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact', plugins: rendererPlugins,
  });
  return mod = await import(pathToFileURL(out).href);
}
const ZONES = Object.values(JSON.parse(readFileSync(join(ROOT, 'regions/monterey-point-sur/region.json'), 'utf8')).marine_zones);
const CHECK = Object.values(montereyDaily.sources).find(s => s?.kind === 'advisory');
const INFO = {id: 'monterey-point-sur', name: 'Monterey', center: [36.62, -121.9], timezone: 'America/Los_Angeles', marineZones: ZONES};
/** The feed with a fresh, quiet check of every zone, less the ones named. */
function feedWithout(...zones) {
  const feed = structuredClone(montereyDaily);
  for (const [key, s] of Object.entries(feed.sources)) if (s?.kind === 'advisory') delete feed.sources[key];
  for (const zone of ZONES) feed.sources[`alerts-${zone}`] = {...CHECK, id: `alerts-${zone}`, name: `NWS ${zone} advisories`, url: `https://api.weather.gov/alerts/active/zone/${zone}`, status: 'ok', checked_at: NOW.toISOString(), data: {alerts: []}};
  for (const zone of zones) delete feed.sources[`alerts-${zone}`];
  return feed;
}
const UNCHECKED = 'Current marine alert check unavailable';
const brief = async (feed, info = INFO) => (await load()).briefFrom({info, feed, coast: null, profile: 'boat', hour: null}, NOW);

test('a feed that leaves out one zone says the alert check is missing and names the zone', async () => {
  const whole = await brief(feedWithout());
  assert.ok(!whole.missing.includes(UNCHECKED), 'every zone checked');
  for (const zone of ZONES) {
    const b = await brief(feedWithout(zone));
    assert.ok(b.missing.includes(UNCHECKED), zone);
    assert.ok(b.gaps.some(g => g.text.includes(zone)), `${zone} is named: ${JSON.stringify(b.gaps)}`);
  }
});

test('a zone entry that is not an alert check counts as missing, beside a quiet zone that was read', async () => {
  const [zone, quiet] = ZONES, {kind, ...noKind} = feedWithout().sources[`alerts-${zone}`];
  assert.equal(kind, 'advisory');
  for (const broken of [noKind, {...noKind, kind: 'forecast'}, {}, [], 'ok', 1]) {
    const feed = feedWithout();
    feed.sources[`alerts-${zone}`] = broken;
    const b = await brief(feed), label = JSON.stringify(broken);
    assert.ok(b.missing.includes(UNCHECKED), label);
    assert.ok(b.gaps.some(g => g.text.includes(zone)) && !b.gaps.some(g => g.text.includes(quiet)), `only ${zone} is named: ${label} ${JSON.stringify(b.gaps)}`);
  }
});

test('an alert in the zone that was read still shows beside the missing one', async () => {
  assert.ok(ZONES.length > 1);
  for (const [read, gone] of [ZONES, [...ZONES].reverse()]) {
    const feed = feedWithout(gone);
    feed.sources[`alerts-${read}`].data.alerts = [{id: 'g', event: 'Gale Warning', headline: 'Gale Warning', onset: '2026-10-08T18:00:00Z', ends: '2026-10-09T18:00:00Z'}];
    const b = await brief(feed);
    assert.deepEqual(b.alerts.map(a => a.event), ['Gale Warning'], `${read} read, ${gone} missing`);
    assert.ok(b.missing.includes(UNCHECKED), gone);
  }
});

test('every region file gives its marine zones to the brief, and the saved brief keeps them', async () => {
  const {createRegionReader, writeSaved, readSaved} = await load(), dir = join(ROOT, 'regions');
  for (const id of readdirSync(dir).filter(d => existsSync(join(dir, d, 'region.json')))) {
    const json = JSON.parse(readFileSync(join(dir, id, 'region.json'), 'utf8'));
    const info = await createRegionReader(async () => new Response(JSON.stringify(json)))(id);
    assert.deepEqual([...info.marineZones], [...new Set(Object.values(json.marine_zones))], id);
  }
  const kept = new Map(), store = {getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v)};
  writeSaved(store, INFO.id, {at: NOW.getTime(), data: feedWithout(ZONES[0])}, null, INFO);
  assert.deepEqual(readSaved(store, INFO.id, NOW.getTime()).region_info.marineZones, ZONES);
});
