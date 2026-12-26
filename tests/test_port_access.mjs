// Public directory, never live access or fishing clearance. No network or private records.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {PORT_PLAN_COPY} from '../web/advisor/port-plan-copy.ts';

const read = path => JSON.parse(readFileSync(new URL(`../catalog/${path}.json`, import.meta.url)));
const {ports} = read('home-ports');
const directory = read('advisor/port-access');
const entries = Object.entries(directory.ports);
const publicLink = href => {
  const url = new URL(href);
  assert.equal(url.protocol, 'https:');
  assert.equal(url.username + url.password + url.port, '');
  assert.doesNotMatch(url.search, /lat|lon|coord|waypoint/i);
};

test('every built port has dated access, entrance and regional protection references', () => {
  assert.deepEqual(entries.map(([id]) => id).sort(), ports.map(p => p.id).sort());
  assert.equal(new Date(directory.reviewed_at).toISOString().slice(0, 10), directory.reviewed_at);
  assert.match(directory.protected_directory, /^https:\/\/wildlife\.ca\.gov\/Conservation\/Marine\/MPAs\/$/);
  publicLink(directory.shore_directory);
  for (const [id, site] of entries) {
    assert.ok(site.launch.name && site.beach.name && site.protected.name && site.entrance.caution, id);
    assert.match(site.protected.page, /^[A-Za-z-]+$/);
    for (const source of [site.launch, site.beach, site.entrance, site.kayak].filter(Boolean)) publicLink(source.url);
    if (site.shore) publicLink(site.shore.url ?? directory.shore_directory);
    if (site.parking?.url) publicLink(site.parking.url);
    if (site.beach.warning) publicLink(site.beach.warning);
    if (site.kayak) assert.ok(['launch', 'historic', 'rental'].includes(site.kayak.kind), id);
    assert.doesNotMatch(JSON.stringify(site), /"(?:lat|lon|coordinates?|location|phone|track|boat_id|counts|text|quote|open)":/);
  }
});

test('access types preserve dated restrictions and unknowns', () => {
  const p = directory.ports;
  assert.equal(p.ventura.shore.closed, true);
  assert.equal(p['morro-bay'].beach.notice, 'lots');
  assert.equal(p['morro-bay'].kayak.kind, 'launch');
  assert.equal(p['noyo-harbor'].kayak.kind, 'rental');
  assert.equal(p['noyo-harbor'].shore.kind, 'jetty');
  assert.equal(p['shelter-cove'].kayak?.kind, 'launch');
  assert.equal(p['shelter-cove'].launch.kind, 'tractor');
  assert.equal(p['pillar-point'].kayak.kind, 'launch');
  assert.equal(p['shelter-cove'].shore, null);
  assert.equal(p['port-san-luis'].launch.kind, 'hoist');
  // Morro Bay: no launch fee, paid parking since 2026-03-01. Both languages say so.
  assert.equal(p['morro-bay'].parking.kind, 'free-launch');
  assert.match(PORT_PLAN_COPY.en.parking['free-launch'], /^No launch fee\. Parking is paid/);
  assert.match(PORT_PLAN_COPY.es.parking['free-launch'], /^Rampa gratuita\. El estacionamiento se paga/);
  // The public outline starts 4.2 nautical miles from the Port San Luis breakwater.
  assert.deepEqual(p['port-san-luis'].ground.miles, [4, 6]);
});

test('rounded distances require an approved ground and matching forecast point', () => {
  const allowed = read('advisor/public-grounds').regions;
  const matches = read('advisor/best-bet-grounds').regions;
  for (const {id, region, forecast_point} of ports) {
    const {ground} = directory.ports[id];
    const match = matches[region]?.find(g => g.point === forecast_point);
    assert.equal(ground?.name, match?.name, id);
    if (!ground) continue;
    assert.ok(allowed[region].some(g => g.name === ground.name && g.charter_ground_id === match.ground_id));
    assert.equal(ground.miles.length, 2);
  }
});
