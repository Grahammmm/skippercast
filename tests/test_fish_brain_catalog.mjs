// Fish Brain FB03's catalog (server/advisor/fish-brain-catalog.ts; specs 014 FB03, AGE-2152): ten target driver cards and six
// mode profiles composed from the reviewed spec 012 catalogs, and one support level per region x target x mode. Contracts:
// (1) exactly the ten FR2 targets, cabezon (wave 2 B5), kelp greenling (wave 2 kg), jacksmelt (wave 2 js), Pacific bonito (wave 2 bn) and six modes; every shown driver has a value, a source and the
// date it was checked, and
// a driver without them is missing with a reason, never filled in; (2) the lingcod structure (habitat) driver and the
// surfperch shore (habitat) driver are shown with source and date; spearfishing's underwater visibility (a diver
// observation SkipperCast does not have) is missing; (3) 21 regions x 18 x 6 = 2,268 choices, and only the pilot (Morro Bay,
// private boat, rockfish or lingcod) gets the FB01 boat call: charter, kayak, shore, pier, spear and every other region
// never borrow it; an unknown or unsupported choice is insufficient evidence. The catalogs are the repository's own. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS ??= {'morro-bay': read('../regions/morro-bay/region.json')};
const cat = await import('../server/advisor/fish-brain-catalog.ts');
const {doorRegions} = await import('../server/advisor/fish-brain-door.ts');

const TEN = ['rockfish', 'lingcod', 'halibut', 'white-seabass', 'kelp-bass', 'surfperch', 'striped-bass', 'yellowtail', 'dungeness', 'lobster'];
const TARGETS = [...TEN, 'cabezon', 'kelp-greenling', 'jacksmelt', 'bonito', 'white-croaker', 'leopard-shark', 'bat-ray', 'monkeyface-prickleback'];   // wave 2 B5, kg, js, bn, wc, lb and mp (AGE-2378)
const SIX = ['charter', 'private_boat', 'kayak', 'shore', 'pier', 'spear'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const target = id => cat.CATALOG_TARGETS.find(t => t.id === id);
const mode = id => cat.CATALOG_MODES.find(m => m.id === id);

test('Fish Brain FB03: eighteen target cards and six modes; every shown driver has a source and a checked date', () => {
  assert.deepEqual(cat.CATALOG_TARGETS.map(t => t.id).sort(), [...TARGETS].sort());
  assert.deepEqual(cat.CATALOG_MODES.map(m => m.id).sort(), [...SIX].sort());
  for (const t of cat.CATALOG_TARGETS) {
    assert.ok(t.drivers.length > 0, t.id);
    for (const d of t.drivers) {
      assert.ok(d.value && d.sources.length && d.sources.every(s => /^https:\/\//.test(s)), `${t.id}.${d.id}`);
      assert.match(d.as_of, DATE, `${t.id}.${d.id}`);
    }
    for (const m of t.missing) assert.ok(m.why.length > 10 && !t.drivers.some(d => d.id === m.id), `${t.id}.${m.id}`);
    // Rules are never copied into a card: the legal check reads the rules table.
    assert.ok(!t.drivers.some(d => d.id === 'rules') && t.rules?.via === 'get_rules', t.id);
  }
});

test('Fish Brain FB03: the lingcod structure and surfperch shore drivers carry source and date; a diver observation is missing', () => {
  const ling = target('lingcod').drivers.find(d => d.id === 'habitat');
  assert.match(ling.value, /rock/i);
  assert.ok(ling.sources.some(s => s.includes('wildlife.ca.gov')) && DATE.test(ling.as_of));
  const perch = target('surfperch').drivers.find(d => d.id === 'habitat');
  assert.match(perch.value, /sandy beach|surf zone/i);
  assert.ok(perch.sources.some(s => s.includes('wildlife.ca.gov')) && DATE.test(perch.as_of));
  const vis = mode('spear').missing.find(m => m.id === 'visibility');
  assert.ok(vis, 'spear: underwater visibility is missing');
  assert.match(vis.why, /underwater visibility/);
  assert.equal(mode('spear').checks.find(c => c.id === 'visibility').data, null);
  // A check with a feed is not missing.
  assert.ok(!mode('private_boat').missing.some(m => m.id === 'seas'));
});

test('Fish Brain FB03: 2,268 choices; only Morro Bay private-boat reef fish get the pilot call, nothing else borrows it', () => {
  const regions = doorRegions().map(r => r.id);
  assert.equal(regions.length, 21);
  const blocks = regions.map(cat.catalogFor);
  const all = blocks.flatMap(b => b.choices.map(c => ({...c, region: b.region_id})));
  assert.equal(all.length, 2268);
  assert.ok(blocks.every(b => b.choices.length === 108 && b.region_group && b.targets.length === 18 && b.modes.length === 6));
  const pilot = all.filter(c => c.support === 'pilot-call').map(c => `${c.region}/${c.target}/${c.mode}`).sort();
  assert.deepEqual(pilot, ['morro-bay/lingcod/private_boat', 'morro-bay/rockfish/private_boat']);
  // Morro Bay's other ways of fishing for the same reef fish get the card, not the boat call.
  for (const m of ['charter', 'kayak', 'shore', 'pier', 'spear']) assert.notEqual(cat.catalogChoice('morro-bay', 'rockfish', m).support, 'pilot-call', m);
  assert.equal(cat.catalogChoice('morro-bay', 'rockfish', 'shore').support, 'seasonal-card');
  assert.equal(cat.catalogChoice('san-diego', 'rockfish', 'private_boat').support, 'seasonal-card');
  assert.equal(cat.catalogChoice('cambria-san-simeon', 'lingcod', 'private_boat').support, 'seasonal-card', 'a neighbour of the pilot');
  // Unsupported: no reviewed profile for the pair in that group, or an unknown name: no call.
  assert.equal(cat.catalogChoice('crescent-city', 'lobster', 'spear').support, 'insufficient-evidence');
  assert.equal(cat.catalogChoice('morro-bay', 'yellowtail', 'shore').support, 'insufficient-evidence');
  assert.equal(cat.catalogChoice('nowhere', 'rockfish', 'private_boat').support, 'insufficient-evidence');
  assert.equal(cat.catalogChoice('morro-bay', 'tuna', 'private_boat').support, 'insufficient-evidence');
  assert.equal(cat.catalogChoice('morro-bay', 'rockfish', 'jet_ski').support, 'insufficient-evidence');
  // Inherited object keys are not catalog names: no call and no throw (review note on #4116).
  for (const k of ['constructor', 'toString', '__proto__']) {
    assert.equal(cat.catalogChoice('morro-bay', 'rockfish', k).support, 'insufficient-evidence', `mode ${k}`);
    assert.equal(cat.catalogChoice(k, 'rockfish', 'private_boat').support, 'insufficient-evidence', `region ${k}`);
    assert.deepEqual(cat.placesFor(k).destinations, [], `places ${k}`);
  }
  for (const c of all) assert.ok(c.why.length > 10, `${c.region}/${c.target}/${c.mode}`);
  const counts = blocks.reduce((n, b) => { for (const [k, v] of Object.entries(b.counts)) n[k] = (n[k] ?? 0) + v; return n; }, {});
  assert.equal(counts['pilot-call'] + counts['seasonal-card'] + counts['insufficient-evidence'], 2268);
  // Wave 2 B5: cabezon is listed for Central shore and pier only (the playbook), so it gets the card there and no call
  // anywhere else (a Central boat, or a North or South shore).
  assert.equal(cat.catalogChoice('morro-bay', 'cabezon', 'shore').support, 'seasonal-card');
  assert.equal(cat.catalogChoice('morro-bay', 'cabezon', 'pier').support, 'seasonal-card');
  for (const [r, m] of [['morro-bay', 'private_boat'], ['morro-bay', 'spear'], ['crescent-city', 'shore'], ['san-diego', 'pier']])
    assert.equal(cat.catalogChoice(r, 'cabezon', m).support, 'insufficient-evidence', `${r}/${m}`);
  // Wave 2 kg: kelp greenling likewise (Central shore and pier); never a boat call, never the South (rare south of Point Conception).
  assert.equal(cat.catalogChoice('morro-bay', 'kelp-greenling', 'shore').support, 'seasonal-card');
  assert.equal(cat.catalogChoice('morro-bay', 'kelp-greenling', 'pier').support, 'seasonal-card');
  for (const [r, m] of [['morro-bay', 'private_boat'], ['morro-bay', 'kayak'], ['crescent-city', 'shore'], ['san-diego', 'shore']])
    assert.equal(cat.catalogChoice(r, 'kelp-greenling', m).support, 'insufficient-evidence', `${r}/${m}`);
  // Wave 2 js: jacksmelt likewise (Central shore and pier only in the playbook, though its card is statewide); never a boat call.
  assert.equal(cat.catalogChoice('morro-bay', 'jacksmelt', 'shore').support, 'seasonal-card');
  assert.equal(cat.catalogChoice('morro-bay', 'jacksmelt', 'pier').support, 'seasonal-card');
  for (const [r, m] of [['morro-bay', 'private_boat'], ['morro-bay', 'kayak'], ['crescent-city', 'pier'], ['san-diego', 'shore']])
    assert.equal(cat.catalogChoice(r, 'jacksmelt', m).support, 'insufficient-evidence', `${r}/${m}`);
  // Wave 2 bn: Pacific bonito from a Central pier only (CDFW: mostly from boats, occasional catches from piers and jetties;
  // north of Point Conception usually in the fall); a Central shore, a boat and the other groups get no call.
  assert.equal(cat.catalogChoice('morro-bay', 'bonito', 'pier').support, 'seasonal-card');
  for (const [r, m] of [['morro-bay', 'shore'], ['morro-bay', 'private_boat'], ['morro-bay', 'kayak'], ['crescent-city', 'pier'], ['san-diego', 'pier']])
    assert.equal(cat.catalogChoice(r, 'bonito', m).support, 'insufficient-evidence', `${r}/${m}`);
  // Wave 2 ws: white seabass from a Central pier too (CDFW: larger juveniles are caught off piers and jetties; neither
  // CDFG beach guide lists it), so a Central shore or kayak still gets no call; the Central boats keep their card.
  assert.equal(cat.catalogChoice('morro-bay', 'white-seabass', 'pier').support, 'seasonal-card');
  assert.equal(cat.catalogChoice('morro-bay', 'white-seabass', 'private_boat').support, 'seasonal-card');
  for (const [r, m] of [['morro-bay', 'shore'], ['morro-bay', 'kayak'], ['crescent-city', 'pier'], ['san-diego', 'pier']])
    assert.equal(cat.catalogChoice(r, 'white-seabass', m).support, 'insufficient-evidence', `${r}/${m}`);
  // Wave 2 wc: white croaker from a Central pier only (CDFW: over half the catch from man-made structures and jetties;
  // the CDFG Central beach guide does not list it); a Central shore, boat or kayak and the other groups get no call.
  assert.equal(cat.catalogChoice('morro-bay', 'white-croaker', 'pier').support, cat.catalogChoice('morro-bay', 'jacksmelt', 'pier').support);
  for (const [r, m] of [['morro-bay', 'shore'], ['morro-bay', 'private_boat'], ['morro-bay', 'kayak'], ['crescent-city', 'pier'], ['san-diego', 'pier']])
    assert.equal(cat.catalogChoice(r, 'white-croaker', m).support, 'insufficient-evidence', `${r}/${m}`);
  // Wave 2 lb: leopard shark and bat ray from a Central shore or pier (CDFW: bays and sandy beaches; a little under half
  // the leopard shark sport catch from shore); a Central boat or kayak and the other groups get no call.
  for (const t of ['leopard-shark', 'bat-ray']) {
    for (const m of ['shore', 'pier']) assert.equal(cat.catalogChoice('morro-bay', t, m).support, cat.catalogChoice('morro-bay', 'jacksmelt', m).support, `${t}/${m}`);
    for (const [r, m] of [['morro-bay', 'private_boat'], ['morro-bay', 'kayak'], ['morro-bay', 'charter'], ['crescent-city', 'pier'], ['san-diego', 'shore']])
      assert.equal(cat.catalogChoice(r, t, m).support, 'insufficient-evidence', `${t} ${r}/${m}`);
  }
  // Wave 2 mp: monkeyface prickleback from a Central shore or pier (the playbook's pier mode is "pier or jetty"; CDFW:
  // shore poke-polers take most of the catch); a Central boat, kayak or charter and the other groups get no call.
  for (const m of ['shore', 'pier']) assert.equal(cat.catalogChoice('morro-bay', 'monkeyface-prickleback', m).support, cat.catalogChoice('morro-bay', 'jacksmelt', m).support, m);
  for (const [r, m] of [['morro-bay', 'private_boat'], ['morro-bay', 'kayak'], ['morro-bay', 'charter'], ['morro-bay', 'spear'], ['crescent-city', 'shore'], ['san-diego', 'pier']])
    assert.equal(cat.catalogChoice(r, 'monkeyface-prickleback', m).support, 'insufficient-evidence', `${r}/${m}`);
});
