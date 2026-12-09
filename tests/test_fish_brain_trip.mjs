// Fish Brain FB03 session-only trip controls (server/advisor/fish-brain-trip.ts, web/admin/fish-brain-trip.tsx; specs 014
// FB03 r2, AGE-2152). Contracts: (1) each mode shows only the fields that can change its answer (no fuel for a shore angler,
// no foot entrance for a boat); (2) an empty field is never filled with a default vessel, speed or range: empty essentials are
// listed as still needed; (3) "back by" not after "free from", a reserve that keeps all the fuel, more fishing time than free
// time, an out-of-range number or a place the catalog does not offer rules the trip out; (4) the catalog's public places
// carry no coordinate, and an area without a reviewed list says so; (5) the page keeps the trip in memory only: no storage,
// no URL, and the only request it makes names the area. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS ??= {'morro-bay': read('../regions/morro-bay/region.json')};
const trip = await import('../server/advisor/fish-brain-trip.ts');
const cat = await import('../server/advisor/fish-brain-catalog.ts');

const ids = m => trip.tripFieldsFor(m).map(f => f.id);
const MB = cat.placesFor('morro-bay');
const PLACES = {entrances: MB.entrances.map(p => p.id), launches: MB.launches.map(p => p.id), ports: MB.ports.map(p => p.id),
  destinations: MB.destinations.map(p => p.id)};

test('Fish Brain FB03 trip: each mode shows only the fields that can change its answer', () => {
  for (const m of cat.CATALOG_MODES.map(x => x.id)) assert.ok(trip.isTripMode(m) && ids(m).length > 0, m);
  assert.ok(ids('shore').includes('entrance') && ids('shore').includes('dry_sand') && ids('shore').includes('reach_min'));
  for (const boat of ['fuel_gal', 'reserve_gal', 'burn_gph', 'speed_kt', 'craft_type', 'launch']) assert.ok(!ids('shore').includes(boat), boat);
  for (const f of ['launch', 'craft_type', 'length_ft', 'speed_kt', 'range_nmi', 'fuel_gal', 'reserve_gal', 'burn_gph', 'destination_is', 'max_wave_ft', 'min_period_s']) {
    assert.ok(ids('private_boat').includes(f), f);
  }
  assert.ok(!ids('private_boat').includes('entrance') && !ids('kayak').includes('fuel_gal') && ids('kayak').includes('paddle_kt'));
  assert.deepEqual(ids('charter'), ['port', 'start', 'end']);
  assert.deepEqual(ids('jet_ski'), []);
  for (const [m, {fields, essential}] of Object.entries(trip.TRIP_MODE_FIELDS)) {
    for (const e of essential) assert.ok(fields.includes(e), `${m}.${e}`);
    for (const f of fields) assert.ok(trip.TRIP_FIELDS[f]?.changes.length > 5, `${m}.${f}`);
  }
});

test('Fish Brain FB03 trip: no default vessel; empty essentials are needed, never filled in', () => {
  const r = trip.readTrip('private_boat', {}, PLACES);
  assert.deepEqual(r.values, {});
  assert.equal(r.ready, false);
  assert.deepEqual(r.needed.map(n => n.id), [...trip.TRIP_MODE_FIELDS.private_boat.essential]);
  // Length alone does not stand in for speed, range or fuel.
  const len = trip.readTrip('private_boat', {length_ft: '19', craft_type: 'skiff'}, PLACES);
  assert.deepEqual(len.values, {length_ft: 19, craft_type: 'skiff'});
  for (const f of ['speed_kt', 'range_nmi', 'fuel_gal', 'burn_gph']) assert.ok(len.needed.some(n => n.id === f), f);
  const shore = trip.readTrip('shore', {start: '06:00', end: '09:00'}, PLACES);
  assert.deepEqual(shore.needed.map(n => n.id), ['entrance', 'dry_sand'], 'no reviewed entrance list yet: still needed');
  assert.equal(trip.readTrip('jet_ski', {start: '06:00'}).ready, false);
});

test('Fish Brain FB03 trip: the DESIGN-BRAIN Port San Luis skiff is ready; a return before launch or a reserve of all fuel is no trip', () => {
  const skiff = {launch: 'port-san-luis-launch', destination: MB.destinations[0].id, destination_is: 'preference', start: '06:30', end: '10:30',
    craft_type: 'skiff', length_ft: '19', speed_kt: '12', range_nmi: '20', fuel_gal: '12', reserve_gal: '4', burn_gph: '8', fish_min: '90',
    tackle: 'heavy', max_wave_ft: '5', min_period_s: '9', max_wind_kt: '15'};
  const ok = trip.readTrip('private_boat', skiff, PLACES);
  assert.equal(ok.ready, true, JSON.stringify(ok));
  assert.deepEqual([ok.values.speed_kt, ok.values.fuel_gal, ok.values.start, ok.values.launch], [12, 12, '06:30', 'port-san-luis-launch']);
  const why = (raw, id) => trip.readTrip('private_boat', {...skiff, ...raw}, PLACES).problems.find(p => p.id === id)?.why ?? '';
  assert.match(why({end: '06:00'}, 'end'), /no trip/);
  assert.match(why({end: '06:30'}, 'end'), /no trip/);
  assert.match(why({reserve_gal: '12'}, 'reserve_gal'), /no boat trip/);
  assert.match(why({fish_min: '300'}, 'fish_min'), /no trip/);
  assert.match(why({speed_kt: '0'}, 'speed_kt'), /enter/);
  assert.match(why({speed_kt: 'fast'}, 'speed_kt'), /enter/);
  assert.match(why({start: '6am'}, 'start'), /HH:MM/);
  assert.match(why({craft_type: 'yacht'}, 'craft_type'), /choices/);
  assert.match(why({launch: 'some-private-dock'}, 'launch'), /reviewed public place/);
  const bad = trip.readTrip('private_boat', {...skiff, end: '06:00'}, PLACES);
  assert.equal(bad.ready, false);
  assert.ok(!bad.needed.some(n => n.id === 'end'), 'a bad value is a problem, not also needed');
  // Only the mode's own fields are kept.
  assert.equal(trip.readTrip('shore', {fuel_gal: '12', start: '06:00'}, PLACES).values.fuel_gal, undefined);
});

test('Fish Brain FB03 trip: public places carry no coordinate; an area without a reviewed list says so', () => {
  assert.deepEqual(MB.launches.map(l => l.id).sort(), ['morro-bay-public-launch', 'olde-port-beach', 'port-san-luis-launch']);
  assert.ok(MB.ports.length >= 1 && MB.destinations.length >= 1);
  assert.deepEqual(MB.entrances.slice(0, 6).map(e => e.id), ['hearst-memorial-beach', 'morro-strand', 'cayucos-beach', 'pismo-beach', 'oceano-beach', 'estero-bluffs']);
  assert.ok(MB.entrances.length >= 40 && MB.entrances.every(e => e.name && ['sandy beach', 'sand and gravel beach', 'rocky shore'].includes(e.kind)));
  assert.ok(!MB.missing.some(m => m.id === 'entrances'), 'wave 2: the spot index lists this area\'s public shore places');
  assert.deepEqual(cat.placesFor('san-diego').entrances, []);
  assert.ok(cat.placesFor('san-diego').missing.some(m => m.id === 'entrances'));
  const sd = cat.placesFor('san-diego');
  assert.deepEqual(sd.launches, []);
  assert.ok(sd.missing.some(m => m.id === 'launches' && /no boat or kayak trip/.test(m.why)));
  for (const r of ['morro-bay', 'san-diego', 'crescent-city']) {
    const text = JSON.stringify(cat.catalogFor(r).places);
    assert.doesNotMatch(text, /latitude|longitude|"lat"|"lon"|match|departure|address/, r);
  }
});

test('Fish Brain FB03 trip: the page keeps the trip in memory only and asks the door for the area alone', () => {
  const src = readFileSync(new URL('../web/admin/fish-brain-trip.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /localStorage|sessionStorage|indexedDB|document\.cookie|location\.|history\.|sendBeacon|method:\s*'POST'/);
  assert.equal(src.match(/fetch\(/g).length, 1, 'one fetch, in getJson');
  const urls = [...src.matchAll(/['`](\/api\/[^'`]*)['`]/g)].map(m => m[1]);
  assert.deepEqual(urls, ['/api/admin/fish-brain/door', '/api/admin/fish-brain/door?region=${encodeURIComponent(region)}']);
});

// Terra RETURN at 22aa9d1a: the FB01 card above is one combined reef-fish call for one harbor that ignores the trip, so a
// pilot-call choice must never read as that call covering the selected species, harbor or trip.
let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-trip-')), 'trip.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {SupportNote, TRIP_COPY} from './web/admin/fish-brain-trip.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const PILOT = {support: 'pilot-call', why: 'the FB01 boat/reef call for this region\'s reviewed grounds (/api/admin/fish-brain/today)'};
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/\s+/g, ' ');

test('Fish Brain FB03 trip: a pilot-call choice is the separate general call, never a call for the chosen species, harbor or trip', async () => {
  const m = await loadUi();
  assert.doesNotMatch(JSON.stringify(m.TRIP_COPY), /covers/, 'no copy says the card above covers a choice');
  // Closed selected species: lingcod closed today while rockfish is open, so the combined card may still say go.
  const closed = text(m.render(m.h(m.SupportNote, {choice: {...PILOT, target: 'lingcod', mode: 'private_boat'}, targetName: 'Lingcod',
    pilot: {port_name: 'Morro Bay', decision: 'go', rules: [{species: 'rockfish', today: 'open'}, {species: 'lingcod', today: 'closed'}]}})));
  assert.match(closed, /Separate general call/);
  assert.match(closed, /one combined rockfish and lingcod call for boats from Morro Bay/);
  assert.match(closed, /ignores what you enter here, so it is not a call for this target, harbor or trip/);
  assert.match(closed, /Lingcod is closed today in the rules table/);
  assert.doesNotMatch(closed, /covers|this region's reviewed grounds/);
  // Mismatched harbor: a Morro Bay trip under an Avila harbor card names the card's harbor and still disowns the trip.
  const avila = text(m.render(m.h(m.SupportNote, {choice: {...PILOT, target: 'rockfish', mode: 'private_boat'}, targetName: 'Rockfish (nearshore group)',
    pilot: {port_name: 'Avila', decision: 'go', rules: [{species: 'rockfish', today: 'open'}, {species: 'lingcod', today: 'open'}]}})));
  assert.match(avila, /for boats from Avila\. It ignores what you enter here, so it is not a call for this target, harbor or trip/);
  assert.match(avila, /Rockfish \(nearshore group\) is open today in the rules table/);
  // Unread or not-confirmed rules never read as open.
  const unread = text(m.render(m.h(m.SupportNote, {choice: {...PILOT, target: 'lingcod', mode: 'private_boat'}, targetName: 'Lingcod',
    pilot: {port_name: 'Morro Bay', decision: 'cannot-recommend', rules: null}})));
  assert.match(unread, /The rules table gave no reading for Lingcod today/);
  const unsure = text(m.render(m.h(m.SupportNote, {choice: {...PILOT, target: 'lingcod', mode: 'private_boat'}, targetName: 'Lingcod',
    pilot: {port_name: 'Morro Bay', decision: 'go', rules: [{species: 'lingcod', today: 'double-check'}]}})));
  assert.match(unsure, /Lingcod is not confirmed open today in the rules table/);
  // Other support levels keep the catalog's own reason.
  const card = text(m.render(m.h(m.SupportNote, {choice: {target: 'surfperch', mode: 'shore', support: 'seasonal-card', why: 'drivers only'},
    targetName: 'Surfperch', pilot: {port_name: 'Morro Bay', decision: 'go', rules: null}})));
  assert.match(card, /Driver card only: no trip call yet : drivers only/);
});
