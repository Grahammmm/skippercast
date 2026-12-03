import assert from 'node:assert/strict';
import test from 'node:test';
import {contourLabelPoints, indexParts} from '../web/map/contour-label-points.ts';

const screen = {left: 0, top: 0, right: 390, bottom: 400};
// Flat Chart projection at a California latitude, with linear screen axes in Mercator.
const radians = Math.PI / 180;
const unproject = (x, y) => ({lon: -123 + x / 1000, lat: Math.atan(Math.sinh((43 - y / 1000) * radians)) / radians});
const view = {project: (lon, lat) => ({x: (lon + 123) * 1000,
  y: (43 - Math.asinh(Math.tan(lat * radians)) / radians) * 1000}), unproject};
const coordinate = ([x, y]) => { const {lon, lat} = unproject(x, y); return [lon, lat]; };
const index = (line, depth_ft = 150) => ({properties: {kind: 'contour', index: true, depth_ft},
  geometry: {type: 'LineString', coordinates: line.map(coordinate)}});
const place = (features, chrome = [], screenRect = screen, mapView = view) =>
  contourLabelPoints(indexParts(features), mapView, screenRect, chrome, 320).features;

test('clips a crossing index component even when both vertices are outside the viewport', () => {
  const [label] = place([index([[-50, 120], [450, 120]])]);
  assert.equal(label.properties.depth_ft, 150);
  const {x, y} = view.project(...label.geometry.coordinates);
  assert.ok(Math.abs(x - 195) < 1e-6 && Math.abs(y - 120) < 1e-6);
});

test('when chart chrome covers the center, moves the whole label along its own index stroke', () => {
  const labels = place([index([[20, 120], [340, 120]])], [{left: 148, right: 188, top: 100, bottom: 140}]);
  assert.equal(labels.length, 1);
  const {x, y} = view.project(...labels[0].geometry.coordinates);
  assert.ok(x >= 188 + 24 || x <= 148 - 24);
  assert.ok(Math.abs(y - 120) < 1e-6);
});

test('does not bridge separate short parts or draw on a wholly occluded or offscreen run', () => {
  assert.deepEqual(place([index([[24, 300], [38, 300]]), index([[240, 300], [260, 300]]), index([[60, 500], [350, 500]])]), []);
  assert.deepEqual(place([index([[100, 120], [300, 120]])], [screen]), []);
});

test('accepts only index contours and keeps multipart components separate', () => {
  const a = [[0, 0], [2, 2]].map(coordinate), b = [[5, 5], [6, 6]].map(coordinate);
  const geometry = {type: 'MultiLineString', coordinates: [a, b]};
  const p = {kind: 'contour', index: true, depth_ft: 60, source_id: 'metadata-not-a-label'};
  assert.deepEqual(indexParts([{geometry, properties: p}, ...[
    {kind: 'survey-edge'}, {index: false}, {depth_ft: -2}, {depth_ft: '60'},
  ].map(overrides => ({geometry, properties: {...p, ...overrides}}))]).map(({depth, line}) => ({depth, line})), [
    {depth: 60, line: a}, {depth: 60, line: b},
  ]);
});

test('limits repeated labels and skips coincident vertices without spending projections', () => {
  const repeated = Array.from({length: 60}, (_, i) => index([[50, 90 + i], [220, 90 + i]]));
  assert.equal(place(repeated).length, 1);
  let calls = 0;
  const huge = index(Array.from({length: 50_001}, () => [60, 90]));
  const short = index([[50, 90], [220, 90]]);
  assert.equal(place([huge, short], [], screen, {...view, project: (...p) => { calls++; return view.project(...p); }}).length, 1);
  assert.equal(calls, 2);
});

test('bounds the number of projections even when all vertices are visible', () => {
  const dense = index(Array.from({length: 50_001}, (_, i) => [60 + i * 0.003, 90]));
  let calls = 0;
  const labels = place([dense], [], screen, {...view, project: (...p) => { calls++; return view.project(...p); }});
  assert.equal(labels.length, 1);
  assert.equal(calls, 50_000);
});

test('an earlier offscreen index part cannot consume the visible contour projection budget', () => {
  // The old loop projected this entire offscreen part before reaching a labelable crossing.
  const offscreen = index(Array.from({length: 50_000}, (_, i) => [-200 - i / 500, 120]));
  const crossing = index([[-50, 120], [450, 120]]);
  let calls = 0;
  const counted = {...view, project: (...p) => { calls++; return view.project(...p); }};
  assert.deepEqual(place([offscreen, crossing], [], screen, counted), place([crossing]));
  assert.equal(calls, 2);
});

test('an offscreen U that surrounds the viewport cannot starve a later crossing', () => {
  const offscreen = index(Array.from({length: 50_000}, (_, i) => i < 12_500
    ? [-20, 500 - i * 0.05] : i < 37_500 ? [-20 + (i - 12_500) * 0.018, -125]
      : [430, -125 + (i - 37_500) * 0.05]));
  const crossing = index([[-50, 120], [450, 120]]);
  let calls = 0;
  const counted = {...view, project: (...p) => { calls++; return view.project(...p); }};
  assert.deepEqual(place([offscreen, crossing], [], screen, counted), place([crossing]));
  assert.equal(calls, 2);
});

test('an offscreen diagonal with overlapping segment bounds does not need projection', () => {
  const offscreen = index([[-100, 100], [100, -100]]);
  let calls = 0;
  assert.deepEqual(place([offscreen], [], screen, {...view, project: (...p) => { calls++; return view.project(...p); }}), []);
  assert.equal(calls, 0);
});

test('keeps one continuous labelable run across the index block boundary', () => {
  const line = index([...Array.from({length: 64}, () => [120, 120]), [150, 120], [180, 120]]);
  const labels = place([line]);
  assert.equal(labels.length, 1);
  assert.ok(Math.abs(view.project(...labels[0].geometry.coordinates).x - 150) < 1e-6);
});
