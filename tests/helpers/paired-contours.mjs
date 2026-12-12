// The Chart and the actual save path consume identical synthetic files.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {REFERENCE_FILES} from '../../web/chart-files.ts';

const json = path => JSON.parse(readFileSync(new URL('../../' + path, import.meta.url), 'utf8'));
const clone = v => structuredClone(v);

const V2_TABLE = [
  {minzoom: 8, depths_ft: [60, 120, 180, 240, 300]},
  {minzoom: 11, depths_ft: [30, 90, 150, 210, 270]},
  {minzoom: 13, depths_ft: [10, 20, 40, 50, 70, 80, 100]},
  {minzoom: 15, depths_ft: [5, 15, 25], native_max_cell_m: 2},
];
const fixtureSource = (source_id, native_cell_m) => ({source_id, native_cell_m, name: `Fixture ${source_id}`, survey_date: '2025', vertical_datum: 'NAVD88'});
function v2Fixture(overview = false) {
  const sources = [fixtureSource('native', 2), fixtureSource('coarse', 5)];
  const feature = (s, props) => ({type: 'Feature', geometry: {type: 'LineString', coordinates: [[-121, 35.3], [-120.95, 35.3]]},
    properties: {source_id: s.source_id, survey_date: s.survey_date, vertical_datum: s.vertical_datum, ...props}});
  const features = sources.flatMap(s => [feature(s, {kind: 'survey-edge', minzoom: 8, index: false}), ...V2_TABLE.flatMap(({minzoom, depths_ft}) =>
    depths_ft.flatMap(depth_ft => {
      const p = {kind: 'contour', depth_ft, minzoom, index: [60, 150, 300].includes(depth_ft), estimated: true};
      const native = s.native_cell_m === 2;
      if (overview && minzoom >= 13 || minzoom === 15 && !native) return [];
      if (minzoom === 15) return [feature(s, p)];
      return native ? [feature(s, {...p, maxzoom: 14}), ...overview ? [] : [feature(s, {...p, minzoom: 14})]] : [feature(s, p)];
    }))]);
  return {type: 'FeatureCollection', features, provenance: {set: 'ft-v2', region_id: 'morro-bay', units: 'ft', shelf_limit_ft: 300,
    intervals: structuredClone(V2_TABLE), index_depths_ft: [60, 150, 300], sources, sources_omitted: [], review_expires: '2027-10-20'}};
}

function pointer(name) { return json(`tests/fixtures/relief/pointer-style/${name}.json`); }

function v3Fixture() {
  const {features, provenance} = v2Fixture();
  const line = features.find(f => f.properties.kind === 'contour');
  const make = (tier, minzoom, depth_ft, index, native_cell_m, maxzoom) => ({...line,
    properties: {...line.properties, tier, minzoom, depth_ft, index, native_cell_m, ...(maxzoom ? {maxzoom} : {})}});
  line.properties = {...line.properties}; delete line.properties.maxzoom;
  return {type: 'FeatureCollection', provenance: {...provenance, set: 'ft-v3', contours: pointer('v1').style.contours},
    features: [make('z13', 13, 50, true, 2, 15), make('z13', 13, 40, false, 2, 15),
      make('z15', 15, 5, false, 2), make('pier', 16, 10, true, 1)]};
}

function metreFixture() {
  const file = v3Fixture();
  Object.assign(file.provenance, {set: 'm-v1', units: 'm', shelf_limit_m: 90});
  delete file.provenance.shelf_limit_ft;
  file.features = [1, 5, 10, 15, 90].map((depth, i) => {
    const f = clone(file.features[0]);
    delete f.properties.depth_ft; delete f.properties.maxzoom;
    Object.assign(f.properties, {depth_m: depth, tier: 'metre', index: depth % 5 === 0, minzoom: 8 + i, native_cell_m: 16});
    return f;
  });
  return file;
}

// The two real producer formats share a style digest. The registered bytes decide which one may paint.
const textBytes = data => JSON.stringify(data);
const pin = data => createHash('sha256').update(textBytes(data)).digest('hex');
const refFiles = ['depth-contours.geojson', 'depth-contours-overview.geojson', ...REFERENCE_FILES];
function paired() {
  const ptr = pointer('v1_1-prev-v1'), id = ptr.region, source = ptr.sources[0].id;
  const m = metreFixture(), ft = v3Fixture();
  for (const doc of [m, ft]) {
    const p = doc.provenance;
    p.sources = [fixtureSource(source, 2)];
    for (const f of doc.features) f.properties.source_id = source;
  }
  const pins = {generation: ptr.generation, previous_generation: ptr.previous.generation, metre: pin(m),
    feet: pin(ft), metre_overview: pin({...m, features: []}), feet_overview: pin({...ft, features: []})};
  return {ptr, id, m, ft, pins};
}

export {v2Fixture, v3Fixture, metreFixture, pointer, pin, textBytes, paired, refFiles};
