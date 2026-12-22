import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {posix} from 'node:path';
import {test} from 'node:test';

const paths = [
  'web/gpx-check.ts',
];
const forbiddenModules = new Set(['web/telemetry', 'server/analytics', 'web/private-map-log']);

// Check direct source spellings, including calls and imports split across lines.
const gap = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\r\n]*)*`;
const calls = [
  ['no console method calls', new RegExp(String.raw`\bconsole${gap}\??\.${gap}[$\w]+${gap}(?:\?\.${gap})?\(`, 'g')],
  ['no sendBeacon', /\bsendBeacon\b/g],
  ['no direct fetch calls', new RegExp(String.raw`(?<![\w$])fetch${gap}(?:\?\.${gap})?\(`, 'g')],
];
const imports = new RegExp(String.raw`\b(?:from${gap}|import${gap}(?:\(${gap})?)(['"\x60])([^'"\x60\r\n]+)\1`, 'g');

test('C4: the checked-out GPX source must pass the guard unchanged', async t => {
  const sources = new Map();
  await t.test('C1: read the named module without discovery', () => {
    for (const file of paths) {
      assert.doesNotThrow(() => {
        sources.set(file, readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
      }, `${file}:1: required GPX source must be readable`);
    }
  });
  await t.test('C2: reject logging, network calls and private-reporting imports', () => {
    const violations = [];
    for (const [file, source] of sources) {
      const report = (index, rule) => {
        const line = source.slice(0, index).split(/\r\n|\r|\n/).length;
        violations.push(`${file}:${line}: ${rule}`);
      };
      for (const [rule, pattern] of calls) {
        for (const match of source.matchAll(pattern)) report(match.index, rule);
      }
      for (const match of source.matchAll(imports)) {
        const specifier = match[2];
        const target = specifier.startsWith('.') ? posix.join(posix.dirname(file), specifier) : specifier;
        if (forbiddenModules.has(target.replace(/[?#].*$/, '').replace(/\.(?:[tj]s)$/, ''))) {
          report(match.index, `no import of ${target}`);
        }
      }
    }
    assert.deepEqual(violations, [], violations.join('\n'));
  });
});

test('C3: exporting a saved spot leaves its private note out, logs nothing and sends nothing', async t => {
  const consoleCalls = [], networkCalls = [];
  for (const method of Object.keys(console).filter(key => typeof console[key] === 'function')) {
    t.mock.method(console, method, () => { consoleCalls.push(method); });
  }
  t.mock.method(globalThis, 'fetch', async () => {
    networkCalls.push('fetch');
    throw new Error('GPX privacy fixture is offline');
  });
  t.mock.getter(globalThis, 'navigator', () => ({
    sendBeacon() { networkCalls.push('sendBeacon'); return false; },
  }));

  const {exportSpots} = await import('../dist/account.js');
  const spot = {id: 'fixture-spot-1', name: 'Synthetic plotter mark', lat: 35.125, lon: -121.625, note: 'PRIVATE-GPX-NOTE-7D2A9C41'};
  const screen = {ready: () => true, pointAllowed: () => true};
  const region = {id: 'synthetic', mpa: {bounds: [-122, 35, -121, 36]}};
  const {gpx, ...counts} = await exportSpots([spot], screen, region, new Date('2025-06-15T12:00:00Z'));
  assert.deepEqual(counts, {exported: 1, withheld: 0});
  assert.match(gpx, /<wpt lat="35\.125" lon="-121\.625">\s*<name>Synthetic plotter mark<\/name>/);
  assert.equal(gpx.includes(spot.note), false, 'the private note marker must be absent from the entire GPX');
  assert.deepEqual(consoleCalls, [], 'no console calls during export');
  assert.deepEqual(networkCalls, [], 'no network calls during export');
});
