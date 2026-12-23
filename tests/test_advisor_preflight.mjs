// The launch preflight (scripts/advisor/preflight.mjs; 11 § Launch checklist):
// offline against a fake deployment. Every checklist item reports PASS, FAIL or
// MANUAL; GET requests only, with the session cookie only on /api/admin/*; the
// rules judge; the argument parser; the cookie never in the output.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseArgs, runPreflight, formatResults, judgeRules, previewSpecies, PILOT_SPECIES, PREVIEW_SPECIES, RUNBOOKS, COOKIE} from '../scripts/advisor/preflight.mjs';

const BASE = 'https://example.test', SESSION = 'a'.repeat(43), NOW = Date.parse('2026-10-20T16:00:00Z');
const fresh = '2026-10-10T00:00:00.000Z';
const rule = (species_key, extra = {}) => ({species_key, jurisdiction: 'california-central', region: '*', status: 'active', due: false, reviewed_at: fresh, source_url: 'https://wildlife.ca.gov/x', ...extra});

/** A checkout with the runbooks and a threat model, so the local checks have files to find. */
function checkout({runbooks = RUNBOOKS, threat = '## Text Advisor\n'} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'preflight-'));
  after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(join(root, 'docs/operations/runbooks'), {recursive: true}); mkdirSync(join(root, 'docs/legal'), {recursive: true});
  for (const name of runbooks) writeFileSync(join(root, `docs/operations/runbooks/${name}.md`), '# x\n');
  writeFileSync(join(root, 'docs/legal/threat-model.md'), threat);
  return root;
}

/** A fake deployment: routes -> [status, body, headers]; records each request. */
function deployment(overrides = {}) {
  const adminHealth = {replies_enabled: true, relay: {state: 'up', failures: 0, checked_at: '2026-10-20T15:45:00Z', last_ok_at: '2026-10-20T15:45:00Z'},
    queue: {stale_queued: 0, oldest_queued_at: null, held_outbound: 0, failed_today: 0}, vision: [{name: 'claude', configured: true, down_until: null}],
    texting: {phone_key: true, webhook_token: true, twilio: false, same_number: false, web_chat_private: true, public_base: BASE}, social_enabled: true, beta: {regions: null, langs: null},
    caps: {day: '2026-10-20', llm: {used: 3, limit: 2000}, vision: {used: 1, limit: 400}}, media_jobs: {pending: 0}, reviews: {open: 1},
    meta: {configured: true, quota_usage: 1, quota_total: 50, checked_at: '2026-10-20T15:50:00Z', error: null}, inbox: {enabled: false, public_replies: false, webhook_ready: true}};
  const routes = {
    '/api/health': [200, {service: 'SkipperCast', build: 'b123'}],
    '/api/advisor/health': [200, {enabled: true, channel: 'bluebubbles', providers: ['claude'], relay: {state: 'up', checked_at: '2026-10-20T15:45:00Z'}}],
    '/api/admin/health': [200, adminHealth],
    [`/api/admin/rules?jurisdiction=california-central`]: [200, {rules: PILOT_SPECIES.map(k => rule(k))}],
    '/api/admin/boats': [200, {boats: ['one', 'two', 'three'].map(slug => ({slug, status: 'verified', consent: 'given'})).concat([{slug: 'four', status: 'pending', consent: 'not given'}])}],
    '/boats/one': [200, '<html>'], '/boats/two': [200, '<html>'], '/boats/three': [200, '<html>'],
    '/contact.vcf': [200, 'BEGIN:VCARD'],
    '/text': [302, '', {location: 'sms:+15555550100?&body=hi'}],
    '/privacy.html': [200, '<h2>Text messages</h2><p>We do not sell your mobile number. We do not sell or share your SMS opt-in data with third parties for marketing purposes. We delete message text after 180 days and photos after 90 days. Message frequency varies. Message and data rates may apply.</p>'],
    '/terms.html': [200, '<h2>Text messages</h2><p>Message frequency varies. Message and data rates may apply. Reply STOP to opt out, HELP for help. Carriers are not liable for delayed messages. See our privacy policy.</p>'],
    '/ports/morro-bay': [200, '<a href="sms:+1" data-advisor-cta>'], '/species/rockfish': [200, '<a href="sms:+1" data-advisor-cta>'],
    ...overrides,
  };
  const requests = [];
  const fetcher = async (url, init) => {
    const path = url.slice(BASE.length);
    requests.push({path, method: init?.method ?? 'GET', cookie: init?.headers?.Cookie ?? null});
    const [status, body, headers = {}] = routes[path] ?? [404, {error: 'not found'}];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {status, headers});
  };
  return {fetcher, requests, routes};
}
const statusOf = (results, id, title) => results.find(r => r.id === id && (!title || r.title.includes(title)))?.status;

test('parseArgs: base origin, stage, --local; http only for localhost', () => {
  assert.deepEqual(parseArgs([]), {base: 'https://skippercast.com', stage: 'live', local: false, help: false});
  assert.deepEqual(parseArgs(['--base', 'https://skippercast.workers.dev/x', '--stage', 'dark', '--local']), {base: 'https://skippercast.workers.dev', stage: 'dark', local: true, help: false});
  assert.equal(parseArgs(['--base', 'http://localhost:8787']).base, 'http://localhost:8787');
  assert.throws(() => parseArgs(['--base', 'http://skippercast.com']), /https/);
  assert.throws(() => parseArgs(['--stage', 'soon']), /dark or live/);
  assert.throws(() => parseArgs(['--send']), /unknown option/);
});

test('a ready deployment: every automatic item passes, the rest are manual; GET only, the cookie only on /api/admin/*', async () => {
  const d = deployment(), root = checkout();
  const results = await runPreflight({base: BASE, cookie: SESSION, fetcher: d.fetcher, root, now: NOW, local: true, runGolden: () => ({status: 0, stdout: '# pass 10\n# fail 0\n'})});
  const failed = results.filter(r => r.status === 'fail');
  assert.deepEqual(failed, []);
  assert.ok(results.filter(r => r.status === 'pass').length >= 18);
  for (const id of ['1', '3', '4', '6', '7', '8', '10', '12', '13', '15', '17', '18']) assert.ok(results.some(r => r.id === id && r.status === 'manual'), `item ${id} has a manual part`);
  // Words on a page never pass on their own: a person reads both.
  assert.deepEqual(results.filter(r => /^(?:Privacy|Terms) page/.test(r.title)).map(r => [r.id, r.status, r.detail]), [['15', 'manual', 'GET /privacy.html: 200, every word is there'], ['15', 'manual', 'GET /terms.html: 200, every word is there']]);
  for (const r of results) assert.match(r.id, /^\d{1,2}$/);
  assert.ok(d.requests.every(r => r.method === 'GET'));
  for (const r of d.requests) assert.equal(r.cookie !== null, r.path.startsWith('/api/admin/'), r.path);
  assert.equal(d.requests.find(r => r.cookie)?.cookie, `${COOKIE}=${SESSION}`);
  const text = formatResults(results);
  assert.ok(!text.includes(SESSION), 'the cookie is never printed');
  assert.match(text, /\d+ pass, 0 fail, \d+ manual/);
});

test('what fails: advisor off, no session, replies off on live, stale rules, too few skippers, pending media, no quota, missing runbook and threat model', async () => {
  const off = deployment({'/api/advisor/health': [404, 'Not found']});
  const noSession = await runPreflight({base: BASE, fetcher: off.fetcher, root: checkout(), now: NOW});
  assert.equal(statusOf(noSession, '2'), 'fail');
  assert.match(noSession.find(r => r.id === '10' && r.status === 'fail').detail, /no session/);
  assert.ok(!off.requests.some(r => r.path.startsWith('/api/admin/')), 'no admin call without a session');

  const health = structuredClone(deployment().routes['/api/admin/health'][1]);
  Object.assign(health, {replies_enabled: false, media_jobs: {pending: 2}, meta: {configured: true, quota_usage: null, quota_total: null, checked_at: null, error: 'unavailable'},
    caps: {day: 'x', llm: {used: 0, limit: 5000}, vision: {used: 0, limit: 400}}, queue: {stale_queued: 1, held_outbound: 0, failed_today: 0}});
  const bad = deployment({
    '/api/admin/health': [200, health],
    '/api/admin/rules?jurisdiction=california-central': [200, {rules: [rule('rockfish', {status: 'review'}), ...PILOT_SPECIES.slice(1, -1).map(k => rule(k))]}],
    '/api/admin/boats': [200, {boats: [{slug: 'one', status: 'verified', consent: 'given'}, {slug: 'gone', status: 'verified', consent: 'given'}]}],
    '/privacy.html': [200, '<p>We do not sell your data.</p>'],
  });
  const results = await runPreflight({base: BASE, cookie: SESSION, fetcher: bad.fetcher, root: checkout({runbooks: RUNBOOKS.slice(0, -1), threat: '# Threat model\n'}), now: NOW});
  assert.equal(statusOf(results, '5', 'Replies'), 'fail');
  assert.equal(statusOf(results, '5', 'Queue'), 'fail');
  const rules = results.find(r => r.id === '6' && r.status === 'fail');
  assert.match(rules.detail, /rockfish: 1 of 1 not active/); assert.match(rules.detail, /canary: no row/);
  assert.equal(statusOf(results, '8', 'Global caps'), 'fail');
  assert.match(results.find(r => r.id === '11').detail, /2 verified; pages failing: gone 404/);
  assert.equal(statusOf(results, '12', 'quota'), 'fail');
  assert.equal(statusOf(results, '13', 'Media job'), 'fail');
  assert.match(results.find(r => r.id === '14').detail, /missing: advisor-queue-stuck/);
  assert.equal(statusOf(results, '15', 'Privacy page'), 'fail');
  assert.equal(statusOf(results, '16'), 'fail');

  // The dark stage: replies off is what it should be.
  const dark = await runPreflight({base: BASE, cookie: SESSION, stage: 'dark', fetcher: bad.fetcher, root: checkout(), now: NOW});
  assert.equal(statusOf(dark, '5', 'Replies'), 'pass');
});

test('the dark stage wants the number hidden on the pages: a text sent then gets no answer', async () => {
  const hidden = async pages => statusOf(await runPreflight({base: BASE, cookie: SESSION, stage: 'dark', fetcher: deployment(pages).fetcher, root: checkout(), now: NOW}), '19', 'hide the number');
  assert.deepEqual([await hidden({}), await hidden({'/ports/morro-bay': [200, ''], '/species/rockfish': [200, '']})], ['fail', 'pass']);
});

// Contract (AGE-6621): the check goes green on a Twilio number with Instagram off, and never while a texter would get no answer,
// a dead link, or a reply from another number.
test('a Twilio launch: ready without the Mac relay or Meta; every missing piece fails by name', async () => {
  const twilio = {'/api/advisor/health': [200, {enabled: true, channel: 'twilio', providers: ['claude'], relay: null}]};
  const health = change => { const h = structuredClone(deployment().routes['/api/admin/health'][1]); Object.assign(h, {relay: null, social_enabled: false, meta: {configured: false}, texting: {phone_key: true, webhook_token: true, twilio: true, same_number: true, web_chat_private: true, public_base: BASE}}); change?.(h); return {'/api/admin/health': [200, h]}; };
  const check = async routes => (await runPreflight({base: BASE, cookie: SESSION, fetcher: deployment({...twilio, ...health(), ...routes}).fetcher, root: checkout(), now: NOW})).filter(r => r.status === 'fail').map(r => `${r.id} ${r.title}: ${r.detail}`);
  assert.deepEqual(await check({}), []);
  for (const [name, routes, want] of [
    ['no model key', health(h => { h.vision[0].configured = false; }), /^4 .*ANTHROPIC_API_KEY/],
    ['no phone key', health(h => { h.texting.phone_key = false; }), /^4 .*ADVISOR_PHONE_KEY/],
    ['no webhook token', health(h => { h.texting.webhook_token = false; }), /^4 .*ADVISOR_WEBHOOK_TOKEN/],
    ['no Twilio keys', health(h => { h.texting.twilio = false; }), /^3 Twilio.*keys false/],
    ['replies come from another number', health(h => { h.texting.same_number = false; }), /^3 Twilio.*same number false/],
    ['the pilot regions are still set', health(h => { h.beta.regions = ['morro-bay']; }), /^2 .*morro-bay/],
    ['the old web chat is open to everyone', health(h => { h.texting.web_chat_private = false; }), /^2 The old web chat/],
    ['links and the signature use another address', health(h => { h.texting.public_base = `${BASE}/old`; }), /^4 .*ADVISOR_PUBLIC_BASE.*\/old$/],
    ['the preview caps are still set', health(h => { h.caps.llm.limit = 60; }), /^8 /],
    ['port pages are private', {'/ports/morro-bay': [404, '']}, /^19 .*\/ports\/morro-bay 404/],
    ['nobody can find the number', {'/ports/morro-bay': [200, '<html>']}, /^19 .*button on \/ports\/morro-bay$/],
    ['species pages are private', {'/species/rockfish': [404, '']}, /^19 .*\/species\/rockfish 404/],
    ['the terms page says nothing about texts', {'/terms.html': [200, '<p>Terms</p>']}, /^15 Terms page.*missing: text messages, message frequency, message and data rates, STOP, HELP, carriers not liable, privacy policy$/],
    ['the terms page has the words, but not about texts', {'/terms.html': [200, '<p>Message frequency varies. Message and data rates may apply. STOP HELP. Carriers are not liable. Privacy policy.</p>']}, /^15 Terms page.*missing: text messages$/],
    ['the privacy page shares numbers', {'/privacy.html': [200, '<p>Text messages: we do not sell your mobile number. We share mobile numbers for marketing. 180 days, 90 days. Message frequency varies. Message and data rates may apply.</p>']}, /^15 Privacy page.*missing: opt-in data not sold or shared$/],
    ['the privacy page says nothing about texts', {'/privacy.html': [200, '<p>We do not sell your data.</p>']}, /^15 Privacy page.*missing: text messages, mobile number not sold, opt-in data not sold or shared, 180 days, 90 days, message frequency, message and data rates$/],
  ]) {
    const failed = await check(routes);
    assert.equal(failed.length, 1, `${name}: ${failed.join(' | ')}`);
    assert.match(failed[0], want, name);
  }
  // A Worker from before this check does not report these fields: that is a fail, never a pass.
  const old = await check(health(h => { delete h.texting; delete h.beta; delete h.vision[0].configured; }));
  assert.deepEqual(old.map(f => f.split(' ')[0]).sort(), ['2', '2', '3', '4', '4', '4', '4']);
  // With Instagram switched on, its keys and quota are required again.
  assert.deepEqual((await check(health(h => { h.social_enabled = true; }))).map(f => f.split(' ')[0]), ['4', '12']);
  // The page must give the periods the code uses.
  const {RETENTION_DAYS} = await import('../server/advisor/retention.ts');
  assert.deepEqual([RETENTION_DAYS.bodies, RETENTION_DAYS.media], [180, 90]);
});

// Contract (Fable eval F2): every rules row is imported as `review`, and the friend then says "double-check" for every
// fish on every day. The preview gate fails while any row the preview reads is not active, and is not held up by
// pilot species the preview does not answer for (white seabass has no row yet).
test('preview rules gate: fails while a rockfish/lingcod/halibut row is in review; other pilot rows do not hold it', async () => {
  const {REEF_SPECIES} = await import('../server/advisor/score/legal.ts');
  for (const key of REEF_SPECIES) assert.ok(PREVIEW_SPECIES.includes(key), `the preview gate covers ${key}, which get_best_bets reads`);
  const previewRow = results => results.find(r => r.id === '6' && r.title.startsWith('Rules the private preview reads'));
  const onlyPreview = PREVIEW_SPECIES.map(k => rule(k));
  const ready = await runPreflight({base: BASE, cookie: SESSION, fetcher: deployment({'/api/admin/rules?jurisdiction=california-central': [200, {rules: onlyPreview}]}).fetcher, root: checkout(), now: NOW});
  assert.equal(previewRow(ready).status, 'pass');
  assert.match(results6Fail(ready).detail, /white-seabass: no row/, 'the full pilot check still reports the missing rows');
  const asImported = PREVIEW_SPECIES.map(k => rule(k, k === 'lingcod' ? {status: 'review'} : {}));
  const held = await runPreflight({base: BASE, cookie: SESSION, fetcher: deployment({'/api/admin/rules?jurisdiction=california-central': [200, {rules: asImported}]}).fetcher, root: checkout(), now: NOW});
  assert.equal(previewRow(held).status, 'fail');
  assert.match(previewRow(held).detail, /^lingcod: 1 of 1 not active/);
  const none = await runPreflight({base: BASE, cookie: SESSION, fetcher: deployment({'/api/admin/rules?jurisdiction=california-central': [200, {rules: []}]}).fetcher, root: checkout(), now: NOW});
  assert.equal(previewRow(none).detail, 'rockfish: no row for morro-bay; lingcod: no row for morro-bay; halibut: no row for morro-bay');
});
const results6Fail = results => results.find(r => r.id === '6' && r.status === 'fail' && r.title.startsWith('Rules for the pilot species'));

// Contract (checker RETURN 1 on #3941): the preview row counts only the rows Morro Bay's answers read (lookupRules: its
// own region, then the jurisdiction's '*'); other regions' rows never pass it, and the wider pilot row is unchanged.
// While the advisor is off the rules API answers 404, so there is no preview row to pass at all.
test('preview rules gate: other-region rows never pass it; Morro Bay or jurisdiction-wide rows do', async () => {
  const previewRow = results => results.find(r => r.id === '6' && r.title.startsWith('Rules the private preview reads'));
  const run = rules => runPreflight({base: BASE, cookie: SESSION, fetcher: deployment({'/api/admin/rules?jurisdiction=california-central': [200, {rules}]}).fetcher, root: checkout(), now: NOW});
  const elsewhere = await run(PREVIEW_SPECIES.map(k => rule(k, {region: 'cambria'})));
  assert.equal(previewRow(elsewhere).status, 'fail');
  assert.equal(previewRow(elsewhere).detail, 'rockfish: no row for morro-bay; lingcod: no row for morro-bay; halibut: no row for morro-bay');
  assert.doesNotMatch(results6Fail(elsewhere).detail, /rockfish|lingcod|halibut/, 'the wider pilot row still counts every Central row');
  const otherJurisdiction = await run(PREVIEW_SPECIES.map(k => rule(k, {jurisdiction: 'california-south'})));
  assert.equal(previewRow(otherJurisdiction).status, 'fail');
  assert.equal((await run(PREVIEW_SPECIES.map(k => rule(k, {region: 'morro-bay'})))).find(r => r.title.startsWith('Rules the private preview reads')).status, 'pass');
  const mixed = await run([rule('rockfish', {region: 'morro-bay'}), rule('lingcod'), rule('halibut', {region: 'cambria'}), rule('halibut', {region: 'morro-bay', status: 'review'})]);
  assert.equal(previewRow(mixed).detail, 'halibut: 1 of 1 not active, due, without a valid review in the last 30 days or without a source');
  const off = await runPreflight({base: BASE, cookie: SESSION, fetcher: deployment({'/api/advisor/health': [404, 'Not found'], '/api/admin/rules?jurisdiction=california-central': [404, {error: 'Not found'}]}).fetcher, root: checkout(), now: NOW});
  assert.equal(previewRow(off), undefined);
  assert.equal(off.find(r => r.id === '6' && r.title === 'Rules').status, 'fail');
});

// Contract (Fable F-RECHECK F05 Q2): the friend answers for any fish a visitor names, so with only rockfish/lingcod/halibut
// active 9 of 67 eval questions (copper, cabezon, salmon, crab ...) still said "double-check". The preview gate covers every
// non-retired row Morro Bay reads, not a fixed list; other regions' and retired rows still do not count.
const CENTRAL_STAR = ['albacore', 'bluefin', 'bronzespotted', 'cabezon', 'canary', 'copper', 'cowcod', 'dungeness', 'halibut', 'kelp-greenling', 'lingcod', 'other', 'quillback', 'rockfish', 'salmon', 'vermilion', 'yelloweye'];
test('preview rules gate: every row Morro Bay reads must be active, not only rockfish/lingcod/halibut', async () => {
  const previewRow = results => results.find(r => r.id === '6' && r.title.startsWith('Rules the private preview reads'));
  const run = rules => runPreflight({base: BASE, cookie: SESSION, fetcher: deployment({'/api/admin/rules?jurisdiction=california-central': [200, {rules}]}).fetcher, root: checkout(), now: NOW});
  assert.deepEqual(previewSpecies(CENTRAL_STAR.map(k => rule(k))), ['rockfish', 'lingcod', 'halibut', ...CENTRAL_STAR.filter(k => !PREVIEW_SPECIES.includes(k))]);
  const all = await run(CENTRAL_STAR.map(k => rule(k)));
  assert.equal(previewRow(all).status, 'pass');
  assert.equal(previewRow(all).detail, '17 species ok');
  // The runbook as it was (#3941): only the three main fish checked, the other 14 '*' rows left as imported.
  const threeOnly = await run(CENTRAL_STAR.map(k => rule(k, PREVIEW_SPECIES.includes(k) ? {} : {status: 'review'})));
  assert.equal(previewRow(threeOnly).status, 'fail');
  assert.match(previewRow(threeOnly).detail, /^albacore: 1 of 1 not active/);
  assert.match(previewRow(threeOnly).detail, /copper: 1 of 1 not active.*dungeness: 1 of 1 not active/);
  assert.equal(previewRow(threeOnly).detail.split('; ').length, 14);
  // A review row elsewhere, a retired row and a Morro Bay row each count only as Morro Bay's answers read them.
  const scoped = await run([...PREVIEW_SPECIES.map(k => rule(k)), rule('copper', {region: 'cambria', status: 'review'}), rule('salmon', {status: 'retired'}), rule('cabezon', {region: 'morro-bay', status: 'review'})]);
  assert.equal(previewRow(scoped).detail, 'cabezon: 1 of 1 not active, due, without a valid review in the last 30 days or without a source');
});

test('judgeRules: every pilot species needs an active, fresh, sourced row; retired rows are ignored', () => {
  assert.deepEqual(judgeRules(PILOT_SPECIES.map(k => rule(k)), NOW), []);
  const problems = judgeRules([rule('rockfish', {reviewed_at: '2026-08-01T00:00:00Z'}), rule('lingcod', {due: true}), rule('cabezon', {source_url: 'http://x'}),
    rule('halibut', {status: 'retired'})], NOW, ['rockfish', 'lingcod', 'cabezon', 'halibut']);
  assert.deepEqual(problems.map(p => p.split(':')[0]), ['rockfish', 'lingcod', 'cabezon', 'halibut']);
  assert.match(problems[3], /no row/);
});

// Contract: judgeRules only accepts a reviewed_at that is a real calendar instant in the window.
// Bug caught: Date.parse rolls '2026-09-31' to 1 Oct, so malformed evidence passed as fresh.
test('judgeRules: an impossible calendar date or clock time in reviewed_at is not a valid review', () => {
  const judge = reviewed_at => judgeRules([rule('rockfish', {reviewed_at})], NOW, ['rockfish']);
  for (const bad of ['2026-09-31T00:00:00Z', '2026-02-30T00:00:00.000Z', '2026-13-01T00:00:00Z', '2026-10-10T24:00:00Z', '2026-10-10T00:60:00Z', '2026-10-10T00:00:00+25:00', 'garbage', 20261010, null]) {
    assert.equal(judge(bad).length, 1, `${bad} must not count as a review`);
  }
  for (const good of [fresh, '2026-10-10T00:00:00Z', '2026-10-10', '2026-10-10T08:30:00-07:00']) assert.deepEqual(judge(good), [], `${good} is a real, fresh review`);
});

async function checkPreviewRules(rules) {
  const {fetcher} = deployment({'/api/admin/rules?jurisdiction=california-central': [200, {rules}]});
  const results = await runPreflight({base: BASE, cookie: SESSION, fetcher, root: checkout(), now: NOW});
  return results.find(row => row.id === '6' && row.title.startsWith('Rules the private preview reads'));
}

// A single omitted species must not be masked by other rows holding the gate.
for (const key of CENTRAL_STAR) {
  test(`preview rules gate: ${key} alone in review fails and is the only row named`, async () => {
    const rules = CENTRAL_STAR.map(k => rule(k, k === key ? {status: 'review'} : {}));
    const preview = await checkPreviewRules(rules);
    assert.equal(preview.status, 'fail');
    assert.equal(preview.detail, `${key}: 1 of 1 not active, due, without a valid review in the last 30 days or without a source`);
  });
}

// Including port-specific rows from a neighboring port would falsely block Morro Bay.
test('preview rules gate: a Port San Luis row in review does not hold Morro Bay', async () => {
  const rules = [...CENTRAL_STAR.map(k => rule(k)), rule('copper', {region: 'port-san-luis', status: 'review'})];
  const preview = await checkPreviewRules(rules);
  assert.equal(preview.status, 'pass');
});
