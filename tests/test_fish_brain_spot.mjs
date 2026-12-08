// Fish Brain FB04's public-place index (scripts/advisor/build-fish-brain-spots.mjs -> catalog/advisor/fish-brain-spots.json;
// specs 014 FB04 r2, AGE-2155). Contracts: (1) the committed index is the builder's current output from the repository's own
// inputs; (2) reversing a beach line's vertex order changes no stretch, facing or fan; (3) the Estero Bay pair the first trial
// compares has measured facings and differs in shelter: Cayucos (behind Point Estero) is blocked toward the WNW-NW where open
// Morro Strand is not; (4) the two Port San Luis cells sit in a reviewed public area, reach it by water-only corridors, and lie
// outside the 33 CFR 165.1155 Diablo Canyon security zone; (5) no shore record carries a coordinate (sea cells keep only an
// internal centre for the closure screen). Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const {fishBrainSpots, render, OUT, shoreStretches, screen, diff} = await import('../scripts/advisor/build-fish-brain-spots.mjs');
const committed = readFileSync(new URL(`../${OUT}`, import.meta.url), 'utf8');
const INDEX = JSON.parse(committed);
const HABITAT = JSON.parse(readFileSync(new URL('../catalog/shore-habitat/morro-bay.geojson', import.meta.url), 'utf8'));
const fanAt = (s, bearing) => s.fan[Math.round(bearing / 10) % 36];

test('the committed spot index is the builder output (run node scripts/advisor/build-fish-brain-spots.mjs)', () => {
  assert.equal(committed, render(fishBrainSpots()));
  assert.equal(INDEX.label, 'early, unproven');
  assert.ok(INDEX.as_of && INDEX.built_from.shore_habitat.sha256 && INDEX.built_from.land_water.shoreline_sha256, 'dated and bound to its inputs');
});

test('reversing every beach line changes no stretch, facing or fan', () => {
  const {at} = screen();
  for (const f of HABITAT.features) {
    const flipped = {...f, geometry: {...f.geometry, coordinates: f.geometry.coordinates.map(l => [...l].reverse()).reverse()}};
    assert.deepEqual(shoreStretches(flipped, at), shoreStretches(f, at), f.properties.id);
  }
});

test('Estero Bay: Cayucos and Morro Strand have measured facings and differ in shelter toward the WNW-NW', () => {
  const pick = id => INDEX.shore.filter(s => s.habitat_id === id && s.normal_deg !== null && !s.unknowns.some(u => u.id === 'aspect'));
  const cayucos = pick('cayucos-beach'), strand = pick('morro-strand');
  assert.ok(cayucos.length && strand.length);
  for (const s of [...cayucos, ...strand]) {
    assert.equal(s.substrate, 'sand');
    assert.ok(s.access.some(a => a.public), `${s.id} has a public access record`);
    assert.equal(s.fan.length, 36);
    assert.ok(s.unknowns.some(u => u.id === 'local_surf'), 'no local surf check is claimed');
  }
  // Morro Strand faces about west, Cayucos about south-west; both open to the WSW.
  for (const s of strand) assert.ok(Math.abs(diff(s.normal_deg, 260)) <= 15, `${s.id} ${s.normal_deg}`);
  for (const s of cayucos) assert.ok(Math.abs(diff(s.normal_deg, 225)) <= 15, `${s.id} ${s.normal_deg}`);
  for (const s of [...cayucos, ...strand]) assert.equal(fanAt(s, 240), 'o', s.id);
  // A 300° sea is intercepted by the Point Estero coast for every Cayucos stretch and open for most of Morro Strand
  // (its northern end, nearest Cayucos, is intercepted or mixed).
  for (const s of cayucos) assert.equal(fanAt(s, 300), 'x', s.id);
  assert.ok(strand.filter(s => fanAt(s, 300) === 'o').length >= 5, strand.map(s => fanAt(s, 300)).join(''));
});

test('Port San Luis: two public Diablo coast cells by water, outside the Diablo Canyon security zone', () => {
  const psl = INDEX.sea.filter(c => c.launch === 'port-san-luis-launch');
  assert.deepEqual(psl.map(c => c.id), ['psl-diablo-near', 'psl-diablo-far']);
  const [near, far] = psl;
  assert.ok(near.corridor_nmi < far.corridor_nmi);
  const zone = [-(120 + 51 / 60 + 23 / 3600), 35 + 12 / 60 + 23 / 3600], zoneM = 2000 * 0.9144;
  for (const c of psl) {
    assert.equal(c.corridor_check, 'water', c.id);
    assert.equal(c.area, 'Diablo coast');
    const m = Math.hypot((c.centre[0] - zone[0]) * 111_320 * Math.cos(zone[1] * Math.PI / 180), (c.centre[1] - zone[1]) * 110_540);
    assert.ok(m > zoneM + c.radius_m + 200, `${c.id} is ${Math.round(m)} m from the zone centre`);
  }
});

test('no shore record carries a coordinate', () => {
  const text = JSON.stringify(INDEX.shore);
  assert.doesNotMatch(text, /-1[12]\d\.\d{3}/, 'no longitude');
  assert.doesNotMatch(text, /"coordinates"|"latitude"|"longitude"/);
});
