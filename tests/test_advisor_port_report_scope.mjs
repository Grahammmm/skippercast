// Port-report scope: monthly fleet summaries must not be bundled or returned.
// Cover a stale catalog/reader, an accidental server reference, and result-shape
// regressions across synthetic audiences without changing withheld or offline replies.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync, readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'southern-california': read('../regions/southern-california/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');   // same globals tests/test_advisor_tools.mjs sets
const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const FEED_NOW = Date.parse('2026-09-28T19:00:00Z');
const feeds = daily => async url => /intelligence\.json$/.test(url) ? read('./fixtures/feeds/intelligence.json')
  : /latest\.json$/.test(url) ? daily : Promise.reject(Error('no feed'));
const DAILY = {...read('./fixtures/feeds/daily-latest.json'), generated_at: '2026-09-28T18:00:00Z'};
const WITHHELD = {...DAILY, report_ports: []};   // how Morro's published feed signals withheld charter counts

// Words the month table used for "how often the fleet went out" (vocabulary only; no data values are reproduced here).
const MONTH_USUAL = /\b(almost every day|most days|some days|few days|almost never|usually went out)\b/i;
const FORBIDDEN_KEYS = ['fleet_months', 'fleetMonths', 'by_month', 'this_month', 'usually'];
const keysOf = (v, out = new Set()) => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); keysOf(x, out); } return out; };

const AUDIENCES = [
  {name: 'text angler', contact: {role: 'angler', channel: 'imessage'}},
  {name: 'text skipper', contact: {role: 'skipper', channel: 'sms'}},
  {name: 'text crew', contact: {role: 'crew', channel: 'imessage'}},
  {name: 'web visitor (private preview)', contact: {role: 'angler', channel: 'web', web_session: 'w', phone_enc: null, phone_hash: null}},
];

test('Port report T1: no restricted derived catalog or its reader in the tree', () => {
  assert.equal(existsSync(join(ROOT, 'catalog/advisor/fleet-months.json')), false, 'catalog/advisor/fleet-months.json still tracked');
  assert.equal(existsSync(join(ROOT, 'server/advisor/answers/fleet-months.ts')), false, 'fleet-months reader still present');
});

test('Port report T2: nothing under server/ imports or names the month table', () => {
  const hits = [];
  const walk = d => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.(ts|mjs|js|json)$/.test(n) && /fleet[-_]?months/i.test(readFileSync(p, 'utf8'))) hits.push(p.slice(ROOT.length)); } };
  walk(join(ROOT, 'server'));
  assert.deepEqual(hits, [], `still referenced: ${hits.join(', ')}`);
});

dbTest('Port report T3: get_port_report for Morro omits the month fact for every audience x language x feed shape', async () => {
  let cells = 0;
  for (const aud of AUDIENCES) for (const language of ['en', 'es']) for (const [feedName, daily] of [['covered', DAILY], ['withheld', WITHHELD]]) {
    const {db} = advisorDatabase();
    const ctx = {env: {}, contact: {id: 'c1', home_port: 'morro-bay', language, status: 'active', ...aud.contact}, message: {id: 'in1'},
      deps: {feeds: feeds(daily)}, db, language, settings: advisorSettings({}), now: FEED_NOW};
    const out = (await TOOL_BY_NAME.get('get_port_report').run({port: 'morro-bay'}, ctx)).result;
    const cell = `${aud.name}/${language}/${feedName}`;
    assert.equal(out.port, 'morro-bay', cell);
    const keys = keysOf(out);
    for (const k of FORBIDDEN_KEYS) assert.ok(!keys.has(k), `${cell}: result carries key ${k}`);
    assert.doesNotMatch(JSON.stringify(out), MONTH_USUAL, `${cell}: month-usual wording present`);
    cells++;
  }
  assert.equal(cells, 16);
});

dbTest('Port report T4 (preserved): withheld Morro counts still say private; offline feed still {available:false}', async () => {
  const {db} = advisorDatabase();
  const base = {env: {}, contact: {id: 'c1', role: 'angler', home_port: 'morro-bay'}, message: {id: 'in1'}, db, settings: advisorSettings({}), now: FEED_NOW};
  const en = (await TOOL_BY_NAME.get('get_port_report').run({port: 'morro-bay'}, {...base, language: 'en', deps: {feeds: feeds(WITHHELD)}})).result;
  assert.deepEqual(en.landing, {available: false, covered: false, note: 'Landing reports: counts are private for now.'});
  const es = (await TOOL_BY_NAME.get('get_port_report').run({port: 'morro-bay'}, {...base, language: 'es', deps: {feeds: feeds(WITHHELD)}})).result;
  assert.equal(es.landing.note, 'Reportes del muelle: los conteos son privados por ahora.');
  const offline = (await TOOL_BY_NAME.get('get_port_report').run({port: 'morro-bay'}, {...base, language: 'en', deps: {feeds: async () => { throw Error('down'); }}})).result;
  assert.deepEqual(offline.landing, {available: false});
  assert.equal(offline.catch_probability, null);
});
