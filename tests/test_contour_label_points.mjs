import assert from 'node:assert/strict';
import test from 'node:test';
import {contourLabelPoints, indexParts} from '../web/map/contour-label-points.ts';

const screen = {left: 0, top: 0, right: 390, bottom: 400};
const view = {project: (x, y) => ({x, y}), unproject: (lon, lat) => ({lon, lat})};
const index = (line, depth_ft = 150) => ({properties: {kind: 'contour', index: true, depth_ft},
  geometry: {type: 'LineString', coordinates: line}});
const place = (features, chrome = [], screenRect = screen, mapView = view) =>
  contourLabelPoints(indexParts(features), mapView, screenRect, chrome, 320).features;

test('clips a crossing index component even when both vertices are outside the viewport', () => {
  assert.deepEqual(place([index([[-50, 120], [450, 120]])]), [{type: 'Feature', properties: {depth_ft: 150},
    geometry: {type: 'Point', coordinates: [195, 120]}}]);
});

test('when chart chrome covers the center, moves the whole label along its own index stroke', () => {
  const labels = place([index([[20, 120], [340, 120]])], [{left: 148, right: 188, top: 100, bottom: 140}]);
  assert.equal(labels.length, 1);
  const [x, y] = labels[0].geometry.coordinates;
  assert.ok(x >= 188 + 24 || x <= 148 - 24);
  assert.equal(y, 120);
});

test('does not bridge separate short parts or draw on a wholly occluded or offscreen run', () => {
  assert.deepEqual(place([index([[24, 300], [38, 300]]), index([[240, 300], [260, 300]]), index([[60, 500], [350, 500]])]), []);
  assert.deepEqual(place([index([[100, 120], [300, 120]])], [screen]), []);
});

test('accepts only index contours and keeps multipart components separate', () => {
  const a = [[0, 0], [2, 2]], b = [[5, 5], [6, 6]];
  const geometry = {type: 'MultiLineString', coordinates: [a, b]};
  const p = {kind: 'contour', index: true, depth_ft: 60, source_id: 'metadata-not-a-label'};
  assert.deepEqual(indexParts([{geometry, properties: p}, ...[
    {kind: 'survey-edge'}, {index: false}, {depth_ft: -2}, {depth_ft: '60'},
  ].map(overrides => ({geometry, properties: {...p, ...overrides}}))]), [
    {depth: 60, line: a, bounds: {west: 0, south: 0, east: 2, north: 2}},
    {depth: 60, line: b, bounds: {west: 5, south: 5, east: 6, north: 6}},
  ]);
});

test('limits repeated labels of the same depth and bounds work on oversized inputs', () => {
  const repeated = Array.from({length: 60}, (_, i) => index([[50, 90 + i], [220, 90 + i]]));
  assert.equal(place(repeated).length, 1);
  let calls = 0;
  const huge = index(Array.from({length: 50_001}, () => [60, 90]));
  const short = index([[50, 90], [220, 90]]);
  assert.equal(place([huge, short], [], screen, {...view, project: (...p) => { calls++; return view.project(...p); }}).length, 1);
  assert.equal(calls, 2);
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
