// Fish Brain FB04's public-place index (scripts/advisor/build-fish-brain-spots.mjs -> catalog/advisor/fish-brain-spots.json;
// specs 014 FB04 r2, AGE-2155). Contracts: (1) the committed index is the builder's current output from the repository's own
// inputs; (2) reversing a beach line's vertex order changes no stretch, facing or fan; (3) the Estero Bay pair the first trial
// compares has measured facings and differs in shelter: Cayucos (behind Point Estero) is blocked toward the WNW-NW where open
// Morro Strand is not; (4) the two Port San Luis cells sit in a reviewed public area, reach it by water-only corridors, and lie
// outside the 33 CFR 165.1155 Diablo Canyon security zone; (5) no shore record carries a coordinate except its two `ends`
// (wave 2 n: first and last vertex, so a go can name the stretch; sea cells keep only an internal centre for the closure
// screen). Offline.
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

test('a facing is measured at the swell scale: a 50 m chord spread ignores digitising zigzags, a real curve stays unknown', () => {
  // Synthetic coast, water to the west of lon -120.9: a 400 m straight beach digitised with a +-4 m zigzag every 10 m.
  // Single edges swing about 39 degrees either way of west (spread about 77 degrees, over the 60 degree limit); 50 m chords
  // swing under 10 degrees, so the stretch keeps one measured facing (about 270).
  const props = {id: 'synthetic', name: 'Synthetic', areaId: 'central', substrate: 'sand', shoreClass: '3A', sourceYear: 2006, access: []};
  const kx = 111_320 * Math.cos(35.4 * Math.PI / 180), lon0 = -120.9;
  const zig = Array.from({length: 41}, (_, i) => [lon0 + (i % 2 ? 4 : -4) / kx, 35.4 + i * 10 / 110_540]);
  const west = q => (q[0] < lon0 ? 'water' : 'land');
  const [s] = shoreStretches({type: 'Feature', properties: props, geometry: {type: 'LineString', coordinates: zig}}, west);
  assert.ok(!s.unknowns.some(u => u.id === 'aspect'), JSON.stringify(s.unknowns));
  assert.ok(Math.abs(diff(s.normal_deg, 270)) <= 2, `normal ${s.normal_deg}`);
  const width = ((s.normal_spread_deg[1] - s.normal_spread_deg[0]) % 360 + 360) % 360;
  assert.ok(width <= 20, `spread ${s.normal_spread_deg}`);
  // A real curve: half of a 160 m island's shore (about 500 m, one stretch) faces 180 degrees of sea. Wave 2 (i2) cuts it
  // once (two pieces of about 250 m, each still about 90 degrees; neither can be cut again into 150 m pieces): unknown.
  const c = [-120.9, 35.4], r = 160;
  const arc = Array.from({length: 61}, (_, i) => { const b = (i * 3) * Math.PI / 180; return [c[0] + r * Math.sin(b) / kx, c[1] + r * Math.cos(b) / 110_540]; });
  const island = q => (Math.hypot((q[0] - c[0]) * kx, (q[1] - c[1]) * 110_540) < r ? 'land' : 'water');
  const curved = shoreStretches({type: 'Feature', properties: props, geometry: {type: 'LineString', coordinates: arc}}, island);
  assert.deepEqual(curved.map(s => [s.id, s.piece_of]), [['synthetic-1.1', {id: 'synthetic-1', vertices: [0, 30]}], ['synthetic-1.2', {id: 'synthetic-1', vertices: [30, 60]}]]);
  for (const s of curved) assert.match(s.unknowns.find(u => u.id === 'aspect')?.why ?? '', /^50 m chord normals span \d+° on this stretch: too curved for one facing$/);
  // Under two pieces' length (a 250 m arc of the same island): not cut, unknown as before.
  const short = shoreStretches({type: 'Feature', properties: props, geometry: {type: 'LineString', coordinates: arc.slice(0, 31)}}, island);
  assert.deepEqual(short.map(s => [s.id, s.piece_of ?? null]), [['synthetic-1', null]]);
  assert.match(short[0].unknowns.find(u => u.id === 'aspect')?.why ?? '', /too curved for one facing$/);
});

test('wave 2 (i2): a stretch bent at two headlands is cut at each bend, and each straight piece gets its own measured facing', () => {
  // A staircase shore, a vertex every 10 m, from its northern end: 160 m south (sea to the west), 160 m west (sea to the
  // north), 270 m south (sea to the west). One 590 m stretch whose 50 m chords span about 90 degrees. Cutting at either
  // bend adds up to the same spread; the one nearer the middle is taken, and the bent 320 m piece is cut again.
  const props = {id: 'bend', name: 'Bend', areaId: 'central', substrate: 'rocky', shoreClass: '1A', sourceYear: 2006, access: []};
  const kx = 111_320 * Math.cos(35.4 * Math.PI / 180), dy = 10 / 110_540, dx = 10 / kx;
  const lon0 = -120.9, lat0 = 35.4, lat1 = lat0 + 27 * dy, lon1 = lon0 + 16 * dx;
  const line = [...Array.from({length: 17}, (_, i) => [lon1, lat1 + (16 - i) * dy]), ...Array.from({length: 16}, (_, i) => [lon1 - (i + 1) * dx, lat1]),
    ...Array.from({length: 27}, (_, i) => [lon0, lat1 - (i + 1) * dy])];
  const at = q => ((q[0] > lon0 && q[1] < lat1) || (q[0] > lon1 && q[1] < lat1 + 16 * dy) ? 'land' : 'water');
  const out = shoreStretches({type: 'Feature', properties: props, geometry: {type: 'LineString', coordinates: line}}, at);
  assert.deepEqual(out.map(s => [s.id, s.piece_of, s.vertices, s.length_m]), [['bend-1.1', {id: 'bend-1', vertices: [0, 16]}, 17, 160],
    ['bend-1.2', {id: 'bend-1', vertices: [16, 32]}, 17, 160], ['bend-1.3', {id: 'bend-1', vertices: [32, 59]}, 28, 270]]);
  for (const s of out) assert.ok(!s.unknowns.some(u => u.id === 'aspect'), `${s.id}: ${JSON.stringify(s.unknowns)}`);
  assert.deepEqual(out.map(s => s.normal_deg), [270, 0, 270]);
  for (const s of out) assert.deepEqual(s.normal_spread_deg, [s.normal_deg, s.normal_deg], `${s.id} is straight`);
  // The committed index: every piece names a stretch that is no longer listed, and the pieces cover it end to end.
  const byParent = new Map();
  for (const s of INDEX.shore.filter(x => x.piece_of)) byParent.set(s.piece_of.id, [...(byParent.get(s.piece_of.id) ?? []), s]);
  assert.ok(byParent.size > 0);
  for (const [id, ps] of byParent) {
    assert.ok(!INDEX.shore.some(s => s.id === id), `${id} is listed beside its pieces`);
    assert.deepEqual(ps.map(p => p.id), ps.map((_, k) => `${id}.${k + 1}`));
    assert.equal(ps[0].piece_of.vertices[0], 0);
    ps.forEach((p, k) => {
      assert.equal(p.vertices, p.piece_of.vertices[1] - p.piece_of.vertices[0] + 1);
      assert.ok(p.length_m >= 149, `${p.id} is ${p.length_m} m`);
      if (k) assert.equal(p.piece_of.vertices[0], ps[k - 1].piece_of.vertices[1]);
    });
  }
});

test('wave 2 (of): a ray crosses a NOAA tile with no served shoreline as what the served side is at its edge', () => {
  // A straight 400 m beach facing west at lon0, a vertex every 10 m. The screen serves 1 km of sea off it; past that the
  // tiles are unserved. With land 8 km west the seas from 240-300 are blocked; with none they are open to 20 km. Before
  // (of), both read unknown: the ray stopped at the first unserved tile under 5 km out.
  const props = {id: 'unserved', name: 'Unserved', areaId: 'central', substrate: 'sand', shoreClass: '3A', sourceYear: 2006, access: []};
  const kx = 111_320 * Math.cos(35.4 * Math.PI / 180), lon0 = -120.9, west = q => (lon0 - q[0]) * kx;
  const line = {type: 'Feature', properties: props, geometry: {type: 'LineString', coordinates: Array.from({length: 41}, (_, i) => [lon0, 35.4 + i * 10 / 110_540])}};
  const screenWith = (band, far) => q => { const w = west(q); return w <= 0 ? 'land' : w < 1000 - band ? 'water' : w < 1000 ? 'unknown:edge' : far(w); };
  const fans = at => { const [s] = shoreStretches(line, at); assert.equal(s.normal_deg, 270); return [240, 270, 300].map(b => fanAt(s, b)).join(''); };
  assert.equal(fans(screenWith(0, w => (w > 8000 ? 'land' : 'unknown:unserved-tile'))), 'xxx', 'land beyond the unserved tiles blocks');
  assert.equal(fans(screenWith(0, () => 'unknown:unserved-tile')), 'ooo', 'open sea past the served tiles');
  // A shoreline band at the tile's edge (a line within 25 m of it on the served side): the tile is not known.
  assert.equal(fans(screenWith(30, () => 'unknown:unserved-tile')), 'uuu', 'a shoreline at the edge leaves the tile unknown');
  // Entering an unserved tile from land (a headland crossed between two samples) is land, not water.
  assert.equal(fans(q => { const w = west(q); return w <= 0 || (w > 1040 && w < 1060) ? 'land' : w < 1060 ? 'water' : 'unknown:unserved-tile'; }), 'xxx');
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

// The evaluator (server/advisor/fish-brain-spot.ts) on the frozen as-issued day (catalog/advisor/fish-brain-day.json,
// scripts/advisor/freeze-fish-brain-day.mjs): (6) the day is pinned, dated and screens every index place; (7) Cayucos and
// Morro Strand differ on the same day with reasons, and neither is a go from offshore data; (8) the design's replay:
// reversed line order changes nothing, a southern swell changes incidence, removing the local surf check suppresses the
// beach; (9) the Port San Luis skiff gets the nearer sector, and less fuel, a missed return or a mandatory farther sector
// change the answer without moving the boat; (10) vetoes name no place they chose.
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const DAY = JSON.parse(readFileSync(new URL('./fixtures/fish-brain-replay-1210/fish-brain-day.json', import.meta.url), 'utf8'));
const OPEN_REEF = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}];
/** A test-only reviewed entrance assessment for the skiff's launch (no real one exists yet: the card fails closed). */
const ENTRANCE = {'port-san-luis-launch': {source: 'test entrance review', reviewed_at: DAY.issued_at, applies: true, date: DAY.date, status: 'clear', hours: {start: '05:00', end: '17:00'}}};
const inputs = (over = {}) => ({index: INDEX, day: DAY, rules: [...OPEN_REEF, {species: 'surfperch', checked: '2026-11-30'}], entrance: ENTRANCE, ...over});
const shore = (place, over = {}) => ({mode: 'shore', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3, ...over});
const SKIFF = {mode: 'boat', launch: 'port-san-luis-launch', date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1,
  max_gust_kt: 10, max_wave_ft: 8};
/** The frozen day with every hour at `point` changed by `f`. */
const edit = (point, f) => ({...DAY, points: {...DAY.points, [point]: {...DAY.points[point], hours: DAY.points[point].hours.map(h => f(structuredClone(h)))}}});
const surfCheck = (max_ft = 2) => ({'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft}))}});
const PLACE_WORDS = [...new Set([...INDEX.sea.flatMap(c => [c.id, c.area, c.sector]), ...INDEX.shore.map(s => s.id)])];
const assertNoPlace = r => {
  assert.equal(r.where, null); assert.equal(r.window, null); assert.equal(r.trip, null);
  const text = JSON.stringify({instruction: r.instruction, reasons: r.reasons, exposure: r.mode === 'boat' ? r.exposure : null});
  for (const w of PLACE_WORDS) assert.ok(!text.includes(w), `veto names ${w}: ${text}`);
};

test('the frozen day is one pinned, dated public day that covers the trial and screens every place', () => {
  assert.equal(DAY.label, 'early, unproven');
  assert.equal(DAY.direction, 'from');
  assert.match(DAY.sources.intelligence.sha256, /^[0-9a-f]{64}$/);
  assert.match(DAY.sources.daily.sha256, /^[0-9a-f]{64}$/);
  assert.ok(Date.parse(DAY.models.wind.run) <= Date.parse(DAY.issued_at) && Date.parse(DAY.models.waves.run) <= Date.parse(DAY.issued_at));
  for (const p of ['north', 'central', 'south', 'avila']) assert.ok(DAY.points[p].hours.every(h => h.t.startsWith(DAY.date)), p);
  for (const id of [...new Set(INDEX.shore.map(s => s.habitat_id)), ...INDEX.sea.map(c => c.id)]) assert.ok(Array.isArray(DAY.closures.places[id]), id);
  assert.equal(DAY.sources.spots.version, INDEX.version);
});

test('Estero Bay on the frozen day: Cayucos (lee) and Morro Strand (open) differ, with reasons, and neither is a go', () => {
  const cay = evaluateSpot(shore('cayucos-beach'), inputs()), strand = evaluateSpot(shore('morro-strand'), inputs());
  assert.equal(strand.decision, 'skip');
  assert.match(strand.reasons[0], /open and head-on to .* swell from 29\d°.*above your 3 ft surf limit \(offshore height, not surf\)/);
  assert.equal(cay.decision, 'cannot-recommend');
  assert.match(cay.reasons.join(' | '), /no reviewed local surf check/);
  assert.match(cay.reasons.join(' | '), /less direct here \(the coast intercepts it/);
  for (const r of [cay, strand]) {
    assert.ok(r.reasons.length >= 2 && r.reasons.length <= 3);
    assert.equal(r.window, null); assert.equal(r.where, null);
    assert.equal(r.label, 'early, unproven');
    assert.ok(r.data_age_h > 0 && r.data.forecast_issued === DAY.issued_at && r.data.alerts_checked);
    assert.ok(r.unknowns.some(u => u.id === 'local_surf'));
    assert.ok(r.exposure.length, 'the requested place carries its measured exposure');
  }
  const main = r => r.exposure.map(e => e.parts.find(p => p.kind === 'swell'));
  assert.ok(main(cay).every(p => p.fan === 'blocked' && p.exposure === 'less direct'));
  assert.ok(main(strand).filter(p => p.fan === 'open' && p.exposure === 'direct').length >= 5);
});

test('replay: reversed line order changes nothing; a southern swell changes incidence; no local surf check suppresses the beach', () => {
  const {at} = screen();
  const f = HABITAT.features.find(x => x.properties.id === 'cayucos-beach');
  const flipped = {...f, geometry: {...f.geometry, coordinates: f.geometry.coordinates.map(l => [...l].reverse()).reverse()}};
  const reindexed = {...INDEX, shore: [...INDEX.shore.filter(s => s.habitat_id !== 'cayucos-beach'), ...shoreStretches(flipped, at)]};
  assert.deepEqual(evaluateSpot(shore('cayucos-beach'), inputs({index: reindexed})), evaluateSpot(shore('cayucos-beach'), inputs()));

  const south = edit('central', h => ({...h, parts: h.parts.map(p => (p.kind === 'swell' ? {...p, from: 200} : p))}));
  const before = evaluateSpot(shore('cayucos-beach'), inputs()), after = evaluateSpot(shore('cayucos-beach'), inputs({day: south}));
  const swell = r => r.exposure[0].parts.find(p => p.kind === 'swell');
  assert.notEqual(swell(after).incidence, swell(before).incidence);
  assert.equal(swell(after).exposure, 'direct');
  assert.equal(after.decision, 'skip', 'a 7 ft southern swell is head-on to Cayucos');

  const go = evaluateSpot(shore('cayucos-beach'), inputs({local_surf: surfCheck(2)}));
  assert.equal(go.decision, 'go');
  assert.deepEqual(go.window, {start: '08:30', end: '10:30'});
  assert.equal(go.where.area, 'Cayucos sandy shore');
  assert.match(go.instruction, /^Fish the public Cayucos sandy shore, the \d+ m stretch from 35\.\d{5}° N, 120\.\d{5}° W to 35\.\d{5}° N, 120\.\d{5}° W, on 2026-12-10, 08:30-10:30 Pacific\.$/);
  assert.ok(!go.unknowns.some(u => u.id === 'local_surf'));
  assert.equal(evaluateSpot(shore('cayucos-beach'), inputs({local_surf: surfCheck(4)})).decision, 'skip');
  const removed = evaluateSpot(shore('cayucos-beach'), inputs());
  assert.equal(removed.decision, 'cannot-recommend');
  assert.equal(removed.window, null);
  // A local check never rescues the directly exposed beach.
  assert.equal(evaluateSpot(shore('morro-strand'), inputs({local_surf: {'morro-strand': surfCheck(2)['cayucos-beach']}})).decision, 'skip');
});

test('wave 2 sh: a head-on train whose shelter is mixed or not measured is vetoed like an open one, and says so', () => {
  const strandSurf = {'morro-strand': surfCheck(2)['cayucos-beach']};
  const fanned = c => ({...INDEX, shore: INDEX.shore.map(s => (s.habitat_id === 'morro-strand' ? {...s, fan: c.repeat(36)} : s))});
  for (const [c, words] of [['u', 'shelter that way not measured'], ['m', 'open from part of this stretch and intercepted from the rest']]) {
    const r = evaluateSpot(shore('morro-strand'), inputs({index: fanned(c), local_surf: strandSurf}));
    assert.equal(r.decision, 'skip', `fan ${c}: a local surf check never rescues a head-on beach whose shelter is ${words}`);
    assert.match(r.reasons[0], new RegExp(`^head-on to .* swell from 29\\d° offshore \\(${words}\\), above your 3 ft surf limit \\(offshore height, not surf\\)$`));
    assertNoPlace(r);
    // Under the limit the same stretch can still be a go, worded with its incidence and shelter reading.
    const calm = evaluateSpot(shore('morro-strand', {surf_limit_ft: 20}), inputs({index: fanned(c), local_surf: strandSurf}));
    assert.equal(calm.decision, 'go', c);
    assert.match(calm.reasons[0], new RegExp(`swell from 29\\d° is direct \\(incidence (0\\.\\d+|1); ${words}\\)$`));
  }
});

test('wave 2 sh review: open, mixed and unknown shelter call a train direct at the same shown incidence', () => {
  // Every Morro Strand stretch faces 270° and every train comes from 330.2°: cos 60.2° = 0.497, shown as 0.5. The mixed or
  // unknown veto compares the shown value with DIRECT (0.5); an open fan must not call the same train oblique.
  const area = INDEX.shore.find(s => s.habitat_id === 'morro-strand').area_id;
  const day = edit(area, h => ({...h, parts: h.parts.map(p => ({...p, from: 330.2}))}));
  const strandSurf = {'morro-strand': surfCheck(2)['cayucos-beach']};
  const fanned = c => ({...INDEX, shore: INDEX.shore.map(s => (s.habitat_id === 'morro-strand' ? {...s, normal_deg: 270, normal_spread_deg: [270, 270], fan: c.repeat(36)} : s))});
  for (const c of ['o', 'm', 'u']) {
    const r = evaluateSpot(shore('morro-strand'), inputs({index: fanned(c), day, local_surf: strandSurf}));
    const parts = r.exposure.flatMap(e => e.parts);
    assert.ok(parts.length && parts.every(p => p.incidence === 0.5), JSON.stringify(parts.map(p => p.incidence)));
    if (c === 'o') assert.ok(parts.every(p => p.exposure === 'direct'), JSON.stringify(parts.map(p => p.exposure)));
    assert.equal(r.decision, 'skip', `fan ${c}: ${r.reasons[0]}`);
    assert.match(r.reasons[0], /head-on to .* from 330° offshore/);
  }
});

test('Port San Luis skiff: the nearer sector by fuel; less fuel, a missed return or a mandatory farther sector change the answer', () => {
  const go = evaluateSpot(SKIFF, inputs());
  assert.equal(go.decision, 'go');
  assert.deepEqual(go.window, {start: '07:00', end: '08:30', return_by: '08:45'});
  assert.equal(go.where.sector, INDEX.sea.find(c => c.id === 'psl-diablo-near').sector);
  assert.match(go.instruction, /^From Port San Luis Boat Launch Facility, bottom-fish the public Diablo coast \(nearer sector/);
  assert.equal(go.reasons.length, 3);
  assert.match(go.reasons[0], /uses about 5\.6 of the 8 gal you can spend/);
  assert.deepEqual(go.unknowns.map(u => u.id), ['current', 'structure', 'launch_hours', 'departure_recheck']);

  const far = evaluateSpot({...SKIFF, destination: 'psl-diablo-far'}, inputs());
  assert.equal(far.decision, 'skip', 'a mandatory farther sector is not swapped for the nearer one');
  assert.match(far.reasons[0], /needs about 9\.5 gal, more than the 8 gal/);
  assertNoPlace(far);

  const low = evaluateSpot({...SKIFF, fuel_gal: 8}, inputs());
  assert.equal(low.decision, 'skip');
  assert.match(low.reasons[0], /more than the 4 gal you can spend/);
  assertNoPlace(low);

  const windy = edit('avila', h => (+h.t.slice(11, 13) >= 8 ? {...h, gust_kt: 14} : h));
  const late = evaluateSpot(SKIFF, inputs({day: windy}));
  assert.equal(late.decision, 'skip');
  assert.match(late.reasons[0], /gusts reach 14 kt by 08:00 before you could be back, over your 10 kt limit/);
  assertNoPlace(late);

  const short = evaluateSpot({...SKIFF, available: {start: '06:30', end: '08:30'}}, inputs());
  assert.equal(short.decision, 'skip');
  assert.match(short.reasons[0], /longer than your free time/);
  assertNoPlace(short);
});

test('gates before fit: rules, alerts and closures veto with no place named', () => {
  const closed = [{species: 'rockfish', checked: '2026-11-30', closed: [DAY.date]}, {species: 'lingcod', checked: '2026-11-30', closed: [DAY.date]}];
  const cases = [
    [evaluateSpot(SKIFF, inputs({rules: closed})), 'do-not-target', /closed on 2026-12-10 in the rules table/],
    [evaluateSpot(SKIFF, inputs({rules: null})), 'cannot-recommend', /rules table could not be read/],
    [evaluateSpot(SKIFF, inputs({rules: [{species: 'rockfish', checked: null}]})), 'cannot-recommend', /no rockfish or lingcod rule confirmed open/],
  ];
  const coastal = Object.keys(DAY.alerts).find(z => DAY.alerts[z].role === 'coastal');
  const warned = {...DAY, alerts: {...DAY.alerts, [coastal]: {...DAY.alerts[coastal], alerts: [{event: 'Gale Warning', onset: `${DAY.date}T05:00:00-08:00`, ends: `${DAY.date}T18:00:00-08:00`}]}}};
  cases.push([evaluateSpot(SKIFF, inputs({day: warned})), 'skip', /NWS Gale Warning covers this coast during your trip/]);
  cases.push([evaluateSpot(shore('cayucos-beach', {}), inputs({day: warned, local_surf: surfCheck(2)})), 'skip', /NWS Gale Warning covers this coast/]);
  // The feed lists the lesser alert first: the answer still names the warning (AGE-5688).
  const both = {...warned, alerts: {...warned.alerts, [coastal]: {...warned.alerts[coastal], alerts: [{...warned.alerts[coastal].alerts[0], event: 'Small Craft Advisory'}, ...warned.alerts[coastal].alerts]}}};
  cases.push([evaluateSpot(SKIFF, inputs({day: both})), 'skip', /NWS Gale Warning covers this coast during your trip/]);
  const unchecked = {...DAY, alerts: {...DAY.alerts, [coastal]: {...DAY.alerts[coastal], checked_at: null}}};
  cases.push([evaluateSpot(SKIFF, inputs({day: unchecked})), 'cannot-recommend', /alert check for this coast is missing, old or dated after the replay time/]);
  const mpa = {...DAY, closures: {...DAY.closures, places: {...DAY.closures.places, 'psl-diablo-near': [{name: 'Test SMR', how: 'inside'}], 'psl-diablo-far': [{name: 'Test SMR', how: 'touches'}]}}};
  cases.push([evaluateSpot(SKIFF, inputs({day: mpa})), 'do-not-target', /every reachable sector lies in a protected area/]);
  const unscreened = {...DAY, closures: {...DAY.closures, places: {...DAY.closures.places, 'cayucos-beach': undefined}}};
  cases.push([evaluateSpot(shore('cayucos-beach'), inputs({day: unscreened, local_surf: surfCheck(2)})), 'cannot-recommend', /not been screened against the protected-area map/]);
  for (const [r, decision, why] of cases) {
    assert.equal(r.decision, decision, r.reasons[0]);
    assert.match(r.reasons[0], why);
    assert.equal(r.where, null); assert.equal(r.window, null);
    if (r.mode === 'boat') assertNoPlace(r);
  }
  // Only the nearer sector closed: the boat answer moves to the farther one only if it fits (here it does not on fuel).
  const nearShut = {...DAY, closures: {...DAY.closures, places: {...DAY.closures.places, 'psl-diablo-near': [{name: 'Test SMR', how: 'inside'}]}}};
  const r = evaluateSpot(SKIFF, inputs({day: nearShut}));
  assert.equal(r.decision, 'skip');
  assertNoPlace(r);
  assert.equal(evaluateSpot({...SKIFF, fuel_gal: 16}, inputs({day: nearShut})).where.sector, INDEX.sea.find(c => c.id === 'psl-diablo-far').sector);
});

test('a local surf check passes only with a valid bound for every hour of the window (RETURN 1)', () => {
  const ok = surfCheck(2)['cayucos-beach'];
  const run = surf => evaluateSpot(shore('cayucos-beach'), inputs({local_surf: {'cayucos-beach': surf}}));
  assert.equal(run(ok).decision, 'go');
  const nine = `${DAY.date}T09:00`;
  const cases = [
    ['empty hours', {...ok, hours: []}, /does not cover your whole free time/],
    ['one hour of every window missing', {...ok, hours: ok.hours.filter(h => !h.t.startsWith(nine) && !h.t.startsWith(`${DAY.date}T10:00`))}, /does not cover your whole free time/],
    ['a malformed hour', {...ok, hours: ok.hours.map(h => (h.t.startsWith(nine) ? {t: h.t, max_ft: 'low'} : h))}, /does not cover your whole free time/],
    ['a null hour', {...ok, hours: [null, ...ok.hours]}, null],
    ['no source', {...ok, source: ''}, /unnamed, malformed or issued after the replay time/],
    ['issued after the replay time', {...ok, issued_at: '2026-12-09T00:00:00Z'}, /unnamed, malformed or issued after the replay time/],
  ];
  for (const [name, surf, why] of cases) {
    const r = run(surf);
    if (name === 'a null hour') { assert.equal(r.decision, 'go', 'a stray null entry is ignored when every hour is covered'); continue; }
    assert.equal(r.decision, 'cannot-recommend', name);
    assert.match(r.reasons.join(' | '), why, name);
    assert.equal(r.window, null, name);
    assert.ok(r.unknowns.some(u => u.id === 'local_surf') === (name === 'no source' || name === 'issued after the replay time'), name);
  }
});

test('a boat trip needs a reviewed entrance record: missing, stale, other-date or partial fail closed (RETURN 2)', () => {
  const run = entrance => evaluateSpot(SKIFF, inputs({entrance}));
  const e = ENTRANCE['port-san-luis-launch'];
  const missing = run(undefined);
  assert.equal(missing.decision, 'cannot-recommend');
  assert.match(missing.reasons[0], /no reviewed bar or harbor-entrance assessment for this launch covers your trip/);
  assert.ok(missing.unknowns.some(u => u.id === 'entrance'));
  assertNoPlace(missing);
  for (const [name, chk] of [['unnamed', {...e, source: ''}], ['reviewed after the replay time', {...e, reviewed_at: '2026-12-09T00:00:00Z'}],
    ['another date', {...e, date: '2026-12-11'}], ['no status', {...e, status: undefined}], ['partial hours', {...e, hours: {start: '06:30', end: '08:30'}}],
    ['no hours', {...e, hours: undefined}], ['applies not a boolean', {...e, applies: 'yes'}]]) {
    const r = run({'port-san-luis-launch': chk});
    assert.equal(r.decision, 'cannot-recommend', name);
    assertNoPlace(r);
  }
  const restricted = run({'port-san-luis-launch': {...e, status: 'restricted'}});
  assert.equal(restricted.decision, 'skip');
  assert.match(restricted.reasons[0], /restricts passage/);
  assertNoPlace(restricted);
  const cleared = run(ENTRANCE);
  assert.equal(cleared.decision, 'go');
  assert.ok(!cleared.unknowns.some(u => u.id === 'entrance'));
  const notApplicable = run({'port-san-luis-launch': {source: 'test review: no bar at this launch', reviewed_at: DAY.issued_at, applies: false}});
  assert.equal(notApplicable.decision, 'go');
  assert.deepEqual(notApplicable.window, cleared.window);
  // A clear assessment from 08:00 only: the trip moves inside it (out at 08:00), never earlier.
  const later = run({'port-san-luis-launch': {...e, hours: {start: '08:00', end: '17:00'}}});
  assert.equal(later.decision, 'go');
  assert.deepEqual(later.window, {start: '08:30', end: '10:00', return_by: '10:15'});
});

test('a request for another date gets no call, shore and boat (RETURN 3)', () => {
  const other = '2026-12-11';
  for (const r of [evaluateSpot(shore('cayucos-beach', {date: other}), inputs({local_surf: surfCheck(2)})), evaluateSpot({...SKIFF, date: other}, inputs())]) {
    assert.equal(r.decision, 'no-call', r.mode);
    assert.match(r.reasons[0], /the frozen forecast day covers only 2026-12-10/);
    assert.equal(r.window, null); assert.equal(r.where, null); assert.equal(r.exposure, null);
    assert.match(r.instruction, /on 2026-12-11: the frozen forecast day covers only 2026-12-10\.$/);
  }
});

test('the replay runs as of a common snapshot and rejects evidence from its future (RETURN 4)', () => {
  const asOf = Date.parse(DAY.as_of);
  for (const t of [DAY.issued_at, DAY.sources.intelligence.generated_at, DAY.sources.daily.generated_at, DAY.closures.checked_at, ...Object.values(DAY.alerts).map(a => a.checked_at)])
    assert.ok(Date.parse(t) <= asOf, `${t} is not after the replay time ${DAY.as_of}`);
  assert.equal(DAY.as_of, '2026-12-08T19:47:28Z', 'the latest check the day carries (the closure screen)');
  const go = evaluateSpot(SKIFF, inputs());
  assert.equal(go.decision, 'go'); assert.equal(go.as_of, DAY.as_of);
  // As of the forecast issue time the alert and closure checks are from the future: no answer uses them.
  for (const r of [evaluateSpot(SKIFF, inputs({as_of: DAY.issued_at})), evaluateSpot(shore('cayucos-beach'), inputs({as_of: DAY.issued_at, local_surf: surfCheck(2)}))]) {
    assert.equal(r.decision, 'cannot-recommend', r.mode);
    assert.match(r.reasons[0], /dated after the replay time/, r.mode);
  }
  const coastal = Object.keys(DAY.alerts).find(z => DAY.alerts[z].role === 'coastal');
  const lateAlert = {...DAY, alerts: {...DAY.alerts, [coastal]: {...DAY.alerts[coastal], checked_at: '2026-12-08T20:00:00Z'}}};
  assert.match(evaluateSpot(SKIFF, inputs({day: lateAlert})).reasons[0], /alert check for this coast is missing, old or dated after the replay time/);
  const lateScreen = {...DAY, closures: {...DAY.closures, checked_at: '2026-12-08T20:00:00Z'}};
  for (const r of [evaluateSpot(SKIFF, inputs({day: lateScreen})), evaluateSpot(shore('cayucos-beach'), inputs({day: lateScreen, local_surf: surfCheck(2)}))]) {
    assert.equal(r.decision, 'cannot-recommend', r.mode);
    assert.match(r.reasons[0], /protected-area screen is missing or dated after the replay time/);
  }
  assert.equal(evaluateSpot(SKIFF, inputs({as_of: '2026-12-08T19:00:00Z'})).decision, 'no-call', 'a replay before the forecast issue');
});

test('no shore record carries a coordinate other than its two ends', () => {
  // Wave 2 (n): `ends` (first and last vertex, so a go can name the stretch it assessed) is the only geometry allowed.
  const text = JSON.stringify(INDEX.shore.map(({ends, ...s}) => s));
  assert.doesNotMatch(text, /-1[12]\d\.\d{3}/, 'no longitude');
  assert.doesNotMatch(text, /"coordinates"|"latitude"|"longitude"/);
  for (const s of INDEX.shore) {
    assert.equal(s.ends.length, 2, s.id);
    for (const [lon, lat] of s.ends) assert.ok(lon > -121.5 && lon < -120.4 && lat > 34.9 && lat < 35.9 && Number(lon.toFixed(5)) === lon && Number(lat.toFixed(5)) === lat, `${s.id} end ${lon},${lat}`);
  }
});
