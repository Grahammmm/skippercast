// Advisor catalog and tool provenance: a place needs an approved public source.
// The source register and catch boundary define which bases are ineligible.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const read = p => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);

// ---- generated restricted vocabulary -------------------------------------------------------------------------------
const SOURCES = read('catalog/sources.json').sources;
const restrictedSource = s => { const r = s.rights ?? {}; return r.public_display === 'excluded' || /permission-required/.test(String(r.license ?? '')); };
const RESTRICTED_IDS = SOURCES.filter(restrictedSource).map(s => s.id);
const {WITHHELD_CATCH_ASSETS, withholdsCatch} = await import('../server/catch-boundary.ts');
const {feedKey} = await import('../server/feeds.ts');
const term = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[-_ ]/g, '[-_ ]?');
const RESTRICTED_BASIS = new RegExp(`(${[...RESTRICTED_IDS, ...WITHHELD_CATCH_ASSETS.map(p => p.replace(/^data\//, '')), 'fleet-months', 'landing reports'].map(term).join('|')})`, 'i');
// Exemptions must say why no fact is emitted; a stale exemption fails (file must still exist and still match).
const EXEMPT = {
  'port-aliases.json': 'landing_names are the join keys get_port_report uses to filter the boundary-gated daily feed; no fact is emitted from them',
};
// The BASIS of a catalog = the values of its provenance-bearing keys at any depth (method/about/description/basis/source*/
// provenance/derived_from/built_from), not user-facing template text (strings.json may say "landing reports" to explain a gap).
const BASIS_KEY = /^(_?source.*|.*_source(_name|_url)?|method|about|description|basis|provenance|derived_from|built_from)$/i;
const basisText = (o, acc = []) => {
  if (Array.isArray(o)) o.forEach(v => basisText(v, acc));
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) {
    if (k === 'strings') continue;
    if (BASIS_KEY.test(k)) acc.push(JSON.stringify(v)); else basisText(v, acc);
  }
  return acc.join('\n');
};
const approvedPublic = id => { const s = SOURCES.find(x => x.id === id); return !!s && s.review_status === 'approved' && !restrictedSource(s); };

test('G39 T1: no advisor catalog states a restricted dataset as its basis (source register and feed policy)', () => {
  assert.ok(RESTRICTED_IDS.includes('landing-reports'), 'vocabulary lost landing-reports');
  const hits = [];
  for (const n of readdirSync(join(ROOT, 'catalog/advisor')).filter(n => n.endsWith('.json'))) {
    const text = basisText(JSON.parse(readFileSync(join(ROOT, 'catalog/advisor', n), 'utf8')));
    const m = text.match(RESTRICTED_BASIS);
    if (m && !EXEMPT[n]) hits.push(`${n} (${m[0]})`);
  }
  for (const n of Object.keys(EXEMPT)) assert.ok(existsSync(join(ROOT, 'catalog/advisor', n)) &&
    RESTRICTED_BASIS.test(basisText(JSON.parse(readFileSync(join(ROOT, 'catalog/advisor', n), 'utf8')))), `stale exemption ${n}`);
  assert.deepEqual(hits, [], `restricted basis in: ${hits.join(', ')}`);
});

const GROUNDS = read('catalog/advisor/public-grounds.json').regions;
const BASED = new Set(Object.values(GROUNDS).flat().filter(g => g.public_basis && approvedPublic(g.public_basis.source_id) &&
  typeof g.public_basis.names === 'string' && g.public_basis.names.length > 0 && !('url' in g.public_basis)).map(g => g.name));

test('G39 T2: every named ground carries a public_basis on an approved, unrestricted catalog source; best-bet grounds are a subset', () => {
  const missing = Object.values(GROUNDS).flat().filter(g => !BASED.has(g.name)).map(g => g.name);
  assert.deepEqual(missing, [], `grounds without an approved public basis: ${missing.join(', ')}`);
  for (const g of Object.values(GROUNDS).flat()) assert.ok(!('map_species' in g) && !('reported_ground' in g), `${g.name}: carries report-derived field`);
  const bb = read('catalog/advisor/best-bet-grounds.json').regions;
  const ids = new Set(Object.values(GROUNDS).flat().map(g => g.charter_ground_id));
  for (const g of Object.values(bb).flat()) assert.ok(ids.has(g.ground_id) && BASED.has(g.name), `best-bet ground ${g.name} not in the based allowlist`);
});

// Report-only vocabulary generated from the withheld file itself when it is present (box/main today); never printed.
const privateVocab = () => {
  const p = join(ROOT, 'dist/data/charter-grounds.json');
  if (!existsSync(p)) return null;
  const words = new Set();
  for (const g of JSON.parse(readFileSync(p, 'utf8')).grounds ?? []) {
    for (const b of g.boats ?? []) { words.add(b); words.add(b.replace(/\s*\(.*\)\s*$/, '')); }
    for (const r of g.reports ?? []) { if (r.boat) words.add(r.boat); if (r.date) words.add(r.date); }
    for (const d of g.report_dates ?? []) words.add(d);
  }
  const list = [...words].filter(w => w.length >= 4);
  return list.length ? new RegExp(`\\b(${list.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i') : null;
};

const AUDIENCES = [
  {name: 'text angler', contact: {role: 'angler', channel: 'imessage'}},
  {name: 'text skipper', contact: {role: 'skipper', channel: 'sms'}},
  {name: 'text crew', contact: {role: 'crew', channel: 'imessage'}},
  {name: 'web visitor (private preview)', contact: {role: 'angler', channel: 'web', web_session: 'w', phone_enc: null, phone_hash: null}},
];

dbTest('G39 T3: get_strategy names only based grounds and no report vocabulary, every region x reef species x audience x language', async () => {
  for (const [id, f] of [['morro-bay', 'regions/morro-bay/region.json'], ['southern-california', 'regions/southern-california/region.json']])
    (globalThis.REGIONS ??= {})[id] = read(f);
  globalThis.DEPLOYMENT ??= read('deployments/production.json');
  const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
  const {advisorSettings} = await import('../server/advisor/settings.ts');
  const vocab = privateVocab();
  let cells = 0, named = 0;
  for (const region of Object.keys(GROUNDS)) for (const species of ['lingcod', 'rockfish']) for (const aud of AUDIENCES) for (const language of ['en', 'es']) {
    const {db} = advisorDatabase();
    const ctx = {env: {}, contact: {id: 'c1', home_port: region, language, status: 'active', ...aud.contact}, message: {id: 'in1'}, deps: {}, db, language,
      settings: advisorSettings({}), now: Date.parse('2026-09-28T19:00:00Z')};
    const out = (await TOOL_BY_NAME.get('get_strategy').run({species_key: species, region}, ctx)).result;
    const cell = `${region}/${species}/${aud.name}/${language}`;
    for (const a of out.areas ?? []) { named++; assert.ok(BASED.has(a.name), `${cell}: names ${a.name} without a public basis`); }
    if (vocab) assert.equal(vocab.test(JSON.stringify(out)), false, `${cell}: nonpublic vocabulary present`);
    cells++;
  }
  assert.equal(cells, Object.keys(GROUNDS).length * 16);
  assert.ok(named > 0 || BASED.size === 0, 'vacuous: no cell named any ground although based grounds exist');
});

test('G39 T4 (guard): every region daily feed URL resolves to a key the catch boundary withholds (latest + a history snapshot)', () => {
  const bad = [];
  for (const d of readdirSync(join(ROOT, 'regions'))) {
    const f = join(ROOT, 'regions', d, 'region.json');
    if (!existsSync(f)) continue;
    const url = JSON.parse(readFileSync(f, 'utf8')).daily_feed;
    if (typeof url !== 'string') continue;
    const key = feedKey(url);
    if (!key || !withholdsCatch(key) || !withholdsCatch(key.replace(/latest\.json$/, 'history/2026-01-01.json'))) bad.push(`${d}: ${key ?? 'not a published-feed URL -> fetched upstream, boundary skipped'}`);
  }
  assert.deepEqual(bad, []);
});
