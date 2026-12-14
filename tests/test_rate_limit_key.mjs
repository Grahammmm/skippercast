// Per-address limits key an IPv6 client by its /64 (server/edge-cache.ts clientIP):
// one subscriber or host can send from any address in its /64, so a per-address
// key would give it 2^64 separate budgets.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {clientIP} from '../server/edge-cache.ts';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {};
globalThis.BUILD_ID = 'b1';
const {default: worker} = await import('../server/index.ts');

const from = ip => new Request('https://skippercast.com/', {headers: ip === null ? {} : {'cf-connecting-ip': ip}});

test('IPv4 addresses and a missing header keep their per-address key', () => {
  assert.equal(clientIP(from('203.0.113.9')), '203.0.113.9');
  assert.equal(clientIP(from('198.51.100.1')), '198.51.100.1');
  assert.equal(clientIP(from(null)), 'unknown');
});

test('every address in one IPv6 /64 shares one key, in any spelling', () => {
  const same = ['2001:db8:0:1::1', '2001:db8:0:1::2', '2001:db8:0:1:ffff:ffff:ffff:ffff', '2001:0DB8:0000:0001:0000:0000:0000:0009',
    '2001:db8::1:aaaa:0:0:7', '2001:db8:0:1:1:2:203.0.113.9', '2001:db8:0:1::203.0.113.9',
    '2001:db8:0:1::0.0.0.0', '2001:db8:0:1::255.255.255.255', '2001:db8:0:1::10.0.200.0'];
  for (const ip of same) assert.equal(clientIP(from(ip)), '2001:db8:0:1::/64', ip);
  assert.equal(clientIP(from('2001:db8:0:2::1')), '2001:db8:0:2::/64', 'the next /64 is another client');
  assert.equal(clientIP(from('2001:db8::')), '2001:db8:0:0::/64');
  assert.equal(clientIP(from('::1')), '0:0:0:0::/64');
  assert.equal(clientIP(from('::')), '0:0:0:0::/64');
  assert.equal(clientIP(from('fe80::1:2:3:4')), 'fe80:0:0:0::/64');
});

test('text that is not a plain IPv6 address is used as given', () => {
  for (const ip of ['2001:db8::1::2', '2001:db8:0:1:2:3:4:5:6', '2001:db8:0:1:2:3:4', '2001:db8:0:1::g', 'fe80::1%eth0', '2001:db8:00001::1', ':',
    '2001:db8:0:1::1.2.3.999', '2001:db8:0:1::not.ip', '2001:db8:0:1::1.2.3', '2001:db8:0:1::1.2.3.4.5', '2001:db8:0:1::1..3.4', '2001:db8:0:1::1.2.3.0004', '2001:db8:0:1::1e2.2.3.4', '2001:db8:0:1::0x1.2.3.4',
    '2001:db8:0:1:1:2:3:1.2.3.4', '2001:db8:0:1::1.2.3.4:5',
    '2001:db8:0:1::001.2.3.4', '2001:db8:0:1::1.2.3.04', '2001:db8:0:1::1.00.3.4', '2001:db8:0:1::1.2.3.00', '2001:db8:0:1::256.1.1.1'])
    assert.equal(clientIP(from(ip)), ip, ip);
});

test('a per-IP limiter counts one IPv6 /64 once, not once per address', async () => {
  const counts = new Map();
  const PUBLIC_LIMITER = {async limit({key}) { counts.set(key, (counts.get(key) || 0) + 1); return {success: counts.get(key) <= 60}; }};
  const post = ip => worker.fetch(new Request('https://skippercast.com/api/telemetry', {method: 'POST',
    headers: {Origin: 'https://skippercast.com', 'Content-Type': 'application/json', 'cf-connecting-ip': ip}, body: '{"build":"0123456789","events":[]}'}), {PUBLIC_LIMITER});
  for (let i = 1; i <= 60; i++) assert.notEqual((await post(`2001:db8:0:1::${i.toString(16)}`)).status, 429);
  assert.equal((await post('2001:db8:0:1:ffff::61')).status, 429, 'a fresh address in the same /64 is over the limit');
  assert.notEqual((await post('2001:db8:0:2::1')).status, 429, 'another /64 is unaffected');
  assert.deepEqual([...counts.entries()], [['telemetry:2001:db8:0:1::/64', 61], ['telemetry:2001:db8:0:2::/64', 1]]);
});
