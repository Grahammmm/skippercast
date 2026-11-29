// Fishing friend slice 6c (issue #3845): the marine protected area notice that get_rules sends with "is it legal?".
// The reviewed list for a region must be exactly the areas in that region's own CDFW ds582 snapshot (the file the map
// screens with), so a refreshed snapshot that adds, drops or renames an area fails here until the list is re-reviewed.
// The notice names the areas and what each kind means; it never says a spot is inside or outside one.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const REGION_IDS = ['morro-bay', 'crescent-city', 'southern-california'];
globalThis.REGIONS = Object.fromEntries(REGION_IDS.map(id => [id, read(`../regions/${id}/region.json`)]));
const {mpaNotice, mpaOf, mpaLead, MPA_CATALOG, MPA_NOTE} = await import('../server/advisor/answers/mpa-notice.ts');
const {resolveLinks} = await import('../server/advisor/links.ts');

test('mpa notice: every reviewed region list is exactly the areas in that region\'s CDFW snapshot', () => {
  assert.ok(MPA_CATALOG.regions.length >= 1);
  for (const entry of MPA_CATALOG.regions) {
    const region = read(`../regions/${entry.region}/region.json`);
    const snapshot = read(`../dist/${region.assets.protected_areas}`);
    assert.match(snapshot.source_url, /^https:\/\/services2\.arcgis\.com\/Uq9r85Potqm3MfRV\/arcgis\/rest\/services\/biosds582_fpu\//, 'the CDFW ds582 service');
    assert.equal(entry.snapshot_checked_at, snapshot.checked_at, `${entry.region}: reviewed against this snapshot`);
    const inSnapshot = snapshot.features.map(f => `${f.properties.NAME}|${f.properties.Type}`).sort();
    const listed = entry.areas.map(a => `${a.name}|${a.type}`).sort();
    assert.deepEqual(listed, inSnapshot, `${entry.region}: the list and the snapshot name the same areas`);
    for (const a of entry.areas) assert.equal(typeof MPA_CATALOG.types[a.type], 'string', `${a.type} is explained`);
    assert.match(entry.source_url, /^https:\/\/wildlife\.ca\.gov\//);
    assert.match(entry.checked, /^\d{4}-\d{2}-\d{2}$/);
  }
  assert.match(MPA_CATALOG.types_source_url, /^https:\/\/wildlife\.ca\.gov\//);
});

test('mpa notice: Morro Bay names its eight areas and what each kind means, review-required, partial and spot not checked', () => {
  const n = mpaNotice('morro-bay');
  assert.deepEqual(n.areas, ['Piedras Blancas SMR', 'Piedras Blancas SMCA', 'Cambria SMCA', 'White Rock SMCA', 'Morro Bay SMR',
    'Morro Bay SMRMA', 'Point Buchon SMR', 'Point Buchon SMCA']);
  assert.deepEqual(Object.keys(n.types), ['SMR', 'SMCA', 'SMRMA'], 'only the kinds it names, once each');
  assert.match(n.types.SMR, /no fishing or take of any kind/);
  assert.match(n.types.SMCA, /only the species and methods its rule allows/);
  assert.equal(n.review_required, true);
  // #3894 RETURN 1: a regional list, not a spot lookup; the reply gets a usable map link, never the raw source_url.
  assert.deepEqual([n.coverage, n.spot_checked, n.map_link], ['partial', false, '{{link:map:morro-bay}}']);
  assert.match(resolveLinks(n.map_link, 'https://skippercast.com').text, /^https:\/\/skippercast\.com\/\?region=morro-bay&s=txt$/, 'the map with the region\'s boundaries');
  assert.doesNotMatch(MPA_NOTE, /near their spot/, 'the note no longer asks for the areas near their spot');
  assert.match(MPA_NOTE, /partial list for the whole region; no spot was checked/);
  assert.match(MPA_NOTE, /Never say an area is near, at, inside or outside their spot/);
  assert.match(n.source_url, /^https:\/\/wildlife\.ca\.gov\//);
  assert.ok(JSON.stringify(n).length + MPA_NOTE.length < 1000, `${JSON.stringify(n).length} + ${MPA_NOTE.length} chars: small beside the rule rows`);
});

test('mpa notice: the boundary-check line says partial + spot not checked and carries the map link, in both languages', () => {
  const link = {link: mpaNotice('morro-bay').map_link};
  assert.deepEqual(mpaOf({region: 'morro-bay', mpa_notice: mpaNotice('morro-bay')}), link);
  assert.equal(mpaOf({region: 'crescent-city'}), null, 'no notice, no line');
  assert.equal(mpaOf({mpa_notice: {map_link: '{{link:map:morro-bay}}'}}), null, 'only a notice that says the spot was not checked');
  const en = mpaLead('en', link), es = mpaLead('es', link);
  assert.match(en, /^Spot not checked against marine protected areas \(my list is partial\).*\{\{link:map:morro-bay\}\}$/);
  assert.match(es, /^Lugar sin revisar.*parcial.*\{\{link:map:morro-bay\}\}$/);
});

test('mpa notice: none for an unknown region, a region without a reviewed list, an empty list or an unexplained kind', () => {
  assert.equal(mpaNotice('atlantis'), null);
  assert.equal(mpaNotice(null), null);
  assert.equal(mpaNotice('crescent-city'), null, 'no reviewed list: nothing invented');
  const entry = MPA_CATALOG.regions.find(r => r.region === 'morro-bay');
  const withAreas = areas => ({...MPA_CATALOG, regions: [{...entry, areas}]});
  assert.equal(mpaNotice('morro-bay', withAreas([])), null);
  assert.equal(mpaNotice('morro-bay', withAreas([...entry.areas, {name: 'Somewhere SMP', type: 'SMP'}])), null, 'not sent half-explained');
  assert.equal(mpaNotice('morro-bay', {...MPA_CATALOG, regions: [{...entry, status: 'active'}]}).review_required, false);
  assert.equal(mpaNotice('morro-bay', {...MPA_CATALOG, regions: [{...entry, map_port: 'crescent-city'}]}), null, 'a map link to another region is not sent');
  assert.equal(mpaNotice('morro-bay', {...MPA_CATALOG, regions: [{...entry, map_port: 'atlantis'}]}), null, 'nor a dead one');
});
