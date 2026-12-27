import {test, expect} from './fixtures.ts';
import {readFileSync} from 'node:fs';
import {boundaryEnvelopeMatches, stubBoundaryChecks} from './boundary-fixture.ts';

test('boundary envelopes compare numerically and reject a different saved region or service', () => {
  const saved = JSON.parse(readFileSync('dist/data/protected-areas.geojson', 'utf8'));
  const bounds = [-121.9, 34.95, -120.55, 35.85];
  expect(boundaryEnvelopeMatches(saved.source_url, bounds)).toBe(true);
  const equivalent = new URL(saved.source_url);
  equivalent.searchParams.set('geometry', '-121.900,34.950,-120.550,35.850');
  expect(boundaryEnvelopeMatches(equivalent.href, bounds)).toBe(true);
  equivalent.searchParams.set('geometry', '-124.2,38.4,-122.85,39.0');
  expect(boundaryEnvelopeMatches(equivalent.href, [-124.2, 38.4, -122.85, 39])).toBe(true);
  expect(boundaryEnvelopeMatches(saved.source_url, [-123.7, 37.95, -122.7, 38.5])).toBe(false);
  equivalent.hostname = 'example.test';
  expect(boundaryEnvelopeMatches(equivalent.href, [-124.2, 38.4, -122.85, 39])).toBe(false);
  expect(boundaryEnvelopeMatches(undefined, bounds)).toBe(false);
  expect(boundaryEnvelopeMatches('not a URL', bounds)).toBe(false);
});

test('both fixture routes reject a wrong saved region and a mismatched request envelope', async () => {
  const handlers: Array<{match: unknown; handle: (route: any) => Promise<void>}> = [];
  await stubBoundaryChecks({route: async (match: unknown, handle: (route: any) => Promise<void>) => {
    handlers.push({match, handle});
  }} as any);
  const saved = JSON.parse(readFileSync('dist/data/protected-areas.geojson', 'utf8'));
  const bodega = JSON.parse(readFileSync('dist/regions/bodega-point-reyes/protected-areas.geojson', 'utf8'));
  let sent: unknown;
  async function response(index: number, url: string, region: string) {
    let result = '';
    await handlers[index].handle({request: () => ({url: () => url,
      frame: () => ({url: () => `http://localhost/?region=${region}#map`})}),
      abort: async () => { result = 'aborted'; },
      fulfill: async (value: {status?: number; json?: unknown}) => { sent = value.json; result = String(value.status || 200); },
      fallback: async () => { result = 'fallback'; }});
    return result;
  }
  for (const region of ['morro-bay', 'cambria-san-simeon']) {
    expect(await response(0, saved.source_url, region)).toBe('200');
    expect(await response(1, `http://localhost/api/daily?region=${region}&part=mpa-boundaries`, region)).toBe('200');
  }
  const wrongQuery = new URL(saved.source_url);
  wrongQuery.searchParams.set('geometry', '-123.7,37.95,-122.7,38.5');
  expect(await response(0, wrongQuery.href, 'morro-bay')).toBe('aborted');
  // That query is Bodega's own: it gets Bodega's areas, and Morro Bay's query gets nothing there.
  expect(await response(0, wrongQuery.href, 'bodega-point-reyes')).toBe('200');
  expect(sent).toEqual(bodega);
  expect(await response(0, saved.source_url, 'bodega-point-reyes')).toBe('aborted');
  for (const part of ['mpa-boundaries', 'additional-closures']) {
    expect(await response(1, `http://localhost/api/daily?region=no-such-region&part=${part}`, 'no-such-region')).toBe('503');
  }
});
