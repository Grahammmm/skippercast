// What a paid page, message or email can read is either in the public domain or openly licensed. This test lists every source of theirs, takes its rights from the
// reviewed register (catalog/sources.json), and fails for any other, for a new feed or address in these files, and for a feed's part that isn't in the list.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import test from 'node:test';
import {UNDECIDED} from '../server/sale.ts';

const root = new URL('../', import.meta.url), text = path => readFileSync(new URL(path, root), 'utf8');
const register = new Map(JSON.parse(text('catalog/sources.json')).sources.map(source => [source.id, source]));
/** Everything that makes a trip's message or email, its page, the offer, the consent page, the receipt and the letters. */
const FILES = readdirSync(new URL('server/', root)).filter(name => /^(trip-|trips|alert-policy|bar-report|land-alerts|cover|offer|plan|sale|port-news)/.test(name) && name.endsWith('.ts')).map(name => 'server/' + name)
  .concat(['plan', 'offer', 'full-page', 'trip-page', 'port-news'].map(name => `server/routes/${name}.ts`), ['server/coverage.ts']);
/** Each part of each feed that they read, and the source it comes from in the register. */
const READS = {
  'intelligence_feed: gfs_global': 'noaa-gfs', 'intelligence_feed: ecmwf_ifs025': 'ecmwf-ifs', 'intelligence_feed: ncep_gfswave016': 'noaa-gfs-wave', 'intelligence_feed: ecmwf_wam': 'ecmwf-wam',
  'daily_feed: regulations': 'cdfw-rules', 'daily_feed: tides': 'noaa-tides', 'conditions_feed: buoy': 'ndbc-buoys', 'conditions_feed: diablo': 'ndbc-buoys',
  'https://api.weather.gov': 'nws-weather', 'https://www.weather.gov': 'nws-weather',
};
/** Addresses that are only linked to, or that a phone's push goes to. */
const LINKED = ['https://forecast.weather.gov', 'https://wildlife.ca.gov', 'https://creativecommons.org', 'https://skippercast.com', 'https://api.stripe.com'];
const OPEN = new Set(['public-domain', 'public-domain-us-gov', 'CC0-1.0', 'CC-BY-4.0']);
const wrongs = id => {
  const rights = register.get(id)?.rights; if (!rights) return `${id} is not in the register`;
  // A record from before the display decision has no `public_display`; what counts is that nothing refuses it.
  if (rights.commercial_use !== 'allowed' || (rights.public_display ?? 'allowed') !== 'allowed') return `${id}: commercial use is ${rights.commercial_use}`;
  return OPEN.has(rights.license) ? null : `${id}: ${rights.license} is neither public domain nor an open licence`;
};

test('every source of a paid page, message or email is in the public domain or openly licensed', () => {
  // The one exception, by name. While the list isn't empty nothing is on sale (onSale in server/plans.ts; tests/test_plans.mjs), so this build can be merged and can't sell.
  assert.deepEqual(UNDECIDED, {'cdfw-rules': {licence: 'facts-only', why: 'State fishing rules are facts, which nobody owns, but no licence says so.', until: 'to be decided before anything is sold'}});
  const fail = [...new Set(Object.values(READS))].filter(wrongs);
  assert.deepEqual(fail.filter(id => UNDECIDED[id]?.licence !== register.get(id)?.rights?.license).map(wrongs), []);
  assert.deepEqual(Object.keys(UNDECIDED).filter(id => !fail.includes(id)), [], 'decided, or no longer read: it leaves the list');
  // The check itself: what the register forbids for money, or doesn't know, fails.
  for (const id of ['open-meteo-api', 'mbari-seafloor-mapping', 'usgs-point-buchon', 'nowhere']) assert.ok(wrongs(id), id);
});

test('and they read nothing else', () => {
  const feeds = new Set(), hosts = new Set(), parts = new Set(), readers = [];
  for (const path of FILES) {
    const code = text(path).replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
    for (const [, feed] of code.matchAll(/region\.(\w*feed)\b/g)) feeds.add(feed);
    for (const [host] of code.matchAll(/https:\/\/[a-z0-9.-]+\.[a-z]+/g)) hosts.add(host);
    for (const [, model] of code.matchAll(/'((?:gfs|ecmwf|ncep|gem|icon|meteofrance|jma|ukmo)_\w+)'/g)) parts.add('intelligence_feed: ' + model);
    for (const [, part] of code.matchAll(/daily\?\.(?:sources\?\.)?(\w+)/g)) if (part !== 'sources') parts.add('daily_feed: ' + part);
    for (const [, buoy, name] of code.matchAll(/live\.sources\?\.(?:\[`(buoy)-|(\w+))/g)) parts.add('conditions_feed: ' + (buoy ?? name));
    if (/\b(readFeed|publicFeed|fetch)\(/.test(code)) readers.push(path);
  }
  assert.deepEqual([...feeds].sort(), ['conditions_feed', 'daily_feed', 'intelligence_feed']);
  assert.deepEqual([...hosts].filter(host => !LINKED.includes(host) && !READS[host]), [], 'an address that is neither a source nor a link');
  assert.deepEqual([...parts].filter(part => !READS[part]), [], 'a part of a feed that is not in the list');
  assert.deepEqual(Object.keys(READS).filter(what => !what.startsWith('https') && !parts.has(what)), [], 'and nothing in the list that nobody reads');
  // plans.ts asks for no data: it hands the billing module a `fetch` that counts Stripe's calls, and calls it nowhere itself.
  assert.equal(text('server/plans.ts').split('fetch:(...given:Parameters<typeof fetch>)=>{went(env);return fetch(...given);}').length, 2); assert.equal(text('server/plans.ts').match(/\bfetch\(/g).length, 1);
  // trip-feed-read falls back to the same published intelligence and daily feeds when a small file cannot be verified.
  assert.deepEqual(readers.sort(), ['server/bar-report-read.ts', 'server/land-alerts.ts', 'server/plans.ts', 'server/trip-feed-read.ts', 'server/trip-page.ts', 'server/trip-zones.ts', 'server/trips.ts'], 'who asks for data');
  // The forecast is built from NOAA's and ECMWF's own files. The free service that forbids commercial use isn't called.
  for (const name of readdirSync(new URL('src/skippercast/', root), {recursive: true})) if (String(name).endsWith('.py')) assert.doesNotMatch(text('src/skippercast/' + name), /api\.open-meteo\.com/, String(name));
});

test('ECMWF\'s credit stands with its numbers, as its licence asks', () => { assert.match(text('server/trip-page-view.ts'), /ECMWF\(.*creativecommons\.org\/licenses\/by\/4\.0/s); });
