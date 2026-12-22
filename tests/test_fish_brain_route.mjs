// Fish Brain FB01's private card through the Worker (specs 014 FB01, AGE-1996): GET /api/admin/fish-brain/today and
// /admin.html#fish-brain answer only the signed-in admin, as the live site runs today (FLEET_ENABLED on, the Text Advisor
// off), and the card is never shared-cacheable. Signed out or signed in without the admin role, page and API reveal no
// card field. The card's decisions themselves are in tests/test_advisor_score.mjs (Fish Brain FB01).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {withSessions} from './fixtures/test-sessions.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS ??= {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT ??= read('../deployments/production.json');
globalThis.SHELLS ??= {'/': '/index.0123456789.html', '/admin.html': '/admin.0123456789.html'};
globalThis.BUILD_ID ??= 'build-test';
const {default: deployed} = await import('../server/index.ts');
const {fishBrainDeps} = await import('../server/advisor/fish-brain.ts');
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay
const worker = withSessions(deployed);

const ORIGIN = 'https://skippercast.com', ADMIN = 'admin-fb-1', ANGLER = 'user-fb-2';
const ASSETS = {fetch: async () => new Response('<!doctype html><div id="admin-app"></div>', {status: 200, headers: {'Content-Type': 'text/html'}})};
const LIVE = {FLEET_ENABLED: 'true'};   // production today: fleet on, advisor dark
const CARD_FIELDS = /decision|early, unproven|port_name|where|reasons/;
// Every request carries this fixed X-Request-Id (digits only), which the Worker echoes as `request_id` in an error body.
// A random id could contain "fb04" or "fb05" (035fb058-... did) and trip the no-field checks below.
const REQUEST_ID = {'X-Request-Id': '00000000-0000-4000-8000-000000000000'};

function setup() {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  return db;
}
async function get(db, path, {owner, extra = LIVE} = {}) {
  const response = await worker.fetch(new Request(ORIGIN + path, {headers: {...REQUEST_ID, ...(owner ? {'x-test-owner': owner} : {})}}), {ASSETS, DB: db, ...extra});
  return {status: response.status, cache: response.headers.get('Cache-Control'), text: await response.text()};
}

let saved;
// The replay is of December 10, 2026 and reads rules that hold for 2026. Pin the app's clock, or these tests go red on January 1, 2027.
test.before(() => { saved = {...fishBrainDeps}; fishBrainDeps.feeds = async () => { throw Error('offline'); }; fishBrainDeps.now = () => Date.parse('2026-12-21T18:00:00Z'); });
test.after(() => { Object.assign(fishBrainDeps, saved); delete fishBrainDeps.feeds; });

test('Fish Brain FB01: signed out or not an admin, the API and the page reveal nothing; the admin gets a private, no-store card', {skip: sqliteUnavailable || false}, async () => {
  const db = setup();
  for (const [who, owner] of [['signed out', undefined], ['signed in, not an admin', ANGLER]]) {
    for (const path of ['/api/admin/fish-brain/today', '/api/admin/fish-brain/today?port=port-san-luis', '/admin.html']) {
      const r = await get(db, path, {owner});
      assert.ok([401, 404].includes(r.status), `${who} ${path}: ${r.status}`);
      assert.doesNotMatch(r.text, CARD_FIELDS, `${who} ${path}`);
      assert.match(r.cache ?? '', /no-store/, `${who} ${path}`);
    }
  }
  const r = await get(db, '/api/admin/fish-brain/today?port=port-san-luis', {owner: ADMIN});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.cache, 'private, no-store', 'never shared-cacheable');
  const card = JSON.parse(r.text);
  // The feeds are unreachable here: the real veto with its reason, no place.
  assert.deepEqual([card.label, card.port, card.decision, card.reasons[0], card.where], ['early, unproven', 'port-san-luis', 'cannot-recommend', 'forecast not usable', null]);
  assert.equal((await get(db, '/api/admin/fish-brain/today', {owner: ADMIN})).status, 200, 'Morro Bay by default');
  assert.equal((await get(db, '/api/admin/fish-brain/today?port=monterey', {owner: ADMIN})).status, 400);
  assert.equal((await get(db, '/admin.html', {owner: ADMIN})).status, 200, 'the admin page opens for the admin');
  // With the advisor and the fleet both off the admin is closed, card included.
  const off = await get(db, '/api/admin/fish-brain/today', {owner: ADMIN, extra: {}});
  assert.equal(off.status, 404);
  assert.doesNotMatch(off.text, CARD_FIELDS);
});

// Fish Brain FB02 (AGE-2058): the data door answers only the signed-in admin, never shared-cacheable; signed out or not an
// admin it reveals no region field. The admin reads the 21 regions and San Diego's coarse row on its own feed (an indexed
// preview since 2026-12-09, AGE-1668).
const DOOR_FIELDS = /region_id|precision|feed_region|missing|fb02-door|san-diego|fb03-catalog|pilot-call|seasonal-card|lingcod|RecFIN|month_of/;
test('Fish Brain FB02: the data door lists 21 regions and San Diego\'s coarse inputs to the admin only, private and no-store', {skip: sqliteUnavailable || false}, async () => {
  const db = setup();
  for (const [who, owner] of [['signed out', undefined], ['signed in, not an admin', ANGLER]]) {
    for (const path of ['/api/admin/fish-brain/door', '/api/admin/fish-brain/door?region=san-diego']) {
      const r = await get(db, path, {owner});
      assert.ok([401, 404].includes(r.status), `${who} ${path}: ${r.status}`);
      assert.doesNotMatch(r.text, DOOR_FIELDS, `${who} ${path}`);
      assert.match(r.cache ?? '', /no-store/, `${who} ${path}`);
    }
  }
  const list = await get(db, '/api/admin/fish-brain/door', {owner: ADMIN});
  assert.equal(list.status, 200, list.text);
  assert.equal(list.cache, 'private, no-store');
  const {version, label, regions, catalog} = JSON.parse(list.text);
  assert.deepEqual([version, label, regions.length], ['fb02-door-v1', 'early, unproven', 21]);
  // FB03 (AGE-2152): the list names the catalog's thirteen targets and six modes.
  assert.deepEqual([catalog.version, catalog.targets.length, catalog.modes.length], ['fb03-catalog-v6', 18, 6]);
  const sd = await get(db, '/api/admin/fish-brain/door?region=san-diego', {owner: ADMIN});
  assert.equal(sd.cache, 'private, no-store');
  const row = JSON.parse(sd.text);
  // The feeds are unreachable here: the coarse row says what is missing, and never borrows Morro Bay's.
  // A reviewed relief pointer (the region's preview data PR) adds the pointer input and moves the label off "no served map".
  const sdPointer = read('../catalog/advisor/fish-brain-regions.json').regions.find(r => r.id === 'san-diego').relief_pointer;
  assert.deepEqual([row.region_id, row.feed_region, row.precision, row.inputs.map(i => i.id)],
    ['san-diego', 'san-diego', ...(sdPointer ? ['regional, no reviewed grounds', ['relief_map']] : ['coarse regional estimate — no served map', []])]);
  assert.ok(['forecast', 'marine_alerts', 'rules', 'rules_summary'].every(id => row.missing.some(m => m.id === id)), sd.text);
  // A region with its own feed reads the nearshore note that names the one reviewed MOP region; that is not a borrowed input.
  assert.doesNotMatch(sd.text.replace('(MOP sites are reviewed for Morro Bay only)', ''), /morro|avila/i);
  // FB03: San Diego's catalog block: fourteen dated target cards (wave 2 B5 cabezon, kg kelp greenling, js jacksmelt, bn Pacific bonito, wc white croaker, lb leopard shark and bat ray, mp monkeyface prickleback), six modes, 108 choices, none with the pilot boat call.
  assert.deepEqual([row.catalog.region_id, row.catalog.region_group, row.catalog.targets.length, row.catalog.modes.length, row.catalog.choices.length, row.catalog.counts['pilot-call']],
    ['san-diego', 'South', 18, 6, 108, 0]);
  assert.ok(row.catalog.targets.find(t => t.id === 'surfperch').drivers.find(d => d.id === 'habitat').as_of);
  assert.ok(row.catalog.modes.find(m => m.id === 'spear').missing.some(m => m.id === 'visibility'));
  // Wave 2 rf (AGE-2378): each supported choice carries the door date's RecFIN month band for the region (advice only).
  assert.equal(row.catalog.month_of, row.date);
  const yt = row.catalog.choices.find(c => c.target === 'yellowtail' && c.mode === 'private_boat');
  assert.equal(yt.support, 'seasonal-card');
  assert.match(yt.fit.said, /for Yellowtail caught from South private and rental boats, the district where boats from San Diego land/);
  assert.ok(row.catalog.choices.every(c => !!c.fit === (c.support !== 'insufficient-evidence')));
  const mb = JSON.parse((await get(db, '/api/admin/fish-brain/door?region=morro-bay', {owner: ADMIN})).text);
  assert.deepEqual(mb.catalog.choices.filter(c => c.support === 'pilot-call').map(c => c.target).sort(), ['lingcod', 'rockfish']);
  // FB03 trip controls: the public places a trip can start from, by name, never a coordinate; San Diego has no reviewed launch.
  assert.ok(mb.catalog.places.launches.some(l => l.id === 'port-san-luis-launch') && !JSON.stringify(mb.catalog.places).includes('latitude'));
  assert.ok(row.catalog.places.missing.some(m => m.id === 'launches'));
  assert.equal((await get(db, '/api/admin/fish-brain/door?region=nowhere', {owner: ADMIN})).status, 400);
  assert.equal((await get(db, '/api/admin/fish-brain/door', {owner: ADMIN, extra: {}})).status, 404, 'closed with the admin');
});

// Fish Brain FB04 (AGE-2155): the spot trial answers only the signed-in admin, never shared-cacheable. On the one frozen
// day, Cayucos (behind Point Estero) and Morro Strand (open) get different answers with reasons and measured exposure, and
// the Port San Luis skiff gets a boat answer from the rules table's rows (the importer's rows, reviewed).
const SPOT_FIELDS = /fb04|cayucos|morro-strand|psl-|exposure|early, unproven/i;
const importer = await import('../scripts/advisor/import-rules.mjs');
test('Fish Brain FB04: the spot trial shows the Estero Bay pair and the skiff to the admin only, private and no-store', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  for (const [who, owner] of [['signed out', undefined], ['signed in, not an admin', ANGLER]]) {
    const r = await get(db, '/api/admin/fish-brain/spot', {owner});
    assert.ok([401, 404].includes(r.status), `${who}: ${r.status}`);
    assert.doesNotMatch(r.text, SPOT_FIELDS, who);
    assert.match(r.cache ?? '', /no-store/, who);
  }
  const r = await get(db, '/api/admin/fish-brain/spot', {owner: ADMIN});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.cache, 'private, no-store');
  const card = JSON.parse(r.text);
  assert.deepEqual([card.label, card.frozen_day, card.answers.map(a => a.id)], ['early, unproven', '2026-12-10', ['cayucos-beach', 'morro-strand', 'psl-skiff', 'psl-kayak']]);
  const [cay, strand, skiff, kayak] = card.answers.map(a => a.result);
  // Wave 2 e2: an NWS High Surf Advisory covered the whole San Luis Obispo beach zone on the frozen day, so both beaches
  // skip on it first; their measured exposure still differs (the sheltered and the open beach, below).
  assert.equal(cay.decision, 'skip');
  assert.match(cay.reasons[0], /^an NWS High Surf Advisory for this beach zone covers your free time \(in force until Thu, Dec 10, 3:00 PM Pacific\)$/);
  assert.match(cay.data.beach_alerts, /^NWS coastal hazard alerts CAZ340 \(San Luis Obispo County Beaches\) as of 2026-12-08T19:47:28Z: High Surf Advisory$/);
  assert.equal(strand.decision, 'skip');
  assert.ok(cay.exposure.length && strand.exposure.length && cay.reasons.length >= 1 && strand.reasons.length >= 1);
  assert.ok(cay.exposure.every(e => e.parts.find(p => p.kind === 'swell').exposure === 'less direct'));
  assert.ok(strand.exposure.some(e => e.parts.find(p => p.kind === 'swell').exposure === 'direct'));
  assert.equal(skiff.mode, 'boat');
  assert.equal(skiff.decision, 'cannot-recommend', 'the Port San Luis entrance review postdates the frozen day: the boat answer fails closed');
  assert.match(skiff.reasons[0], /the harbor-entrance review for this launch is dated after the replay time/);
  assert.ok(skiff.reasons.length >= 2 && skiff.window === null && skiff.where === null && skiff.trip === null, 'a boat answer that names no place');
  // Wave 2 (b) kayak: the same launch and day by kayak skips on the angler's sea limit, a kayak reason, never a boat range.
  assert.equal(kayak.mode, 'kayak');
  assert.equal(kayak.decision, 'skip');
  assert.match(kayak.reasons[0], /^offshore waves reach [\d.]+ ft during the paddle, over your 4 ft limit$/);
  assert.match(kayak.instruction, /^Skip a nearshore rockfish kayak trip on 2026-12-10: /);
  assert.ok(kayak.trip === null && kayak.where === null && !/gal|fuel/.test(JSON.stringify(kayak)), 'a kayak never gets a boat range');
  assert.equal(card.as_of, '2026-12-08T19:47:28Z');
  assert.ok([cay, strand, skiff, kayak].every(x => x.as_of === card.as_of));
  assert.equal(JSON.stringify(card).includes('centre'), false, 'no coordinates leave the index');
  assert.equal((await get(db, '/api/admin/fish-brain/spot', {owner: ADMIN, extra: {}})).status, 404, 'closed with the admin');
});

// Wave 2 (AGE-2378, WAVE2-PLAN.md slice a): every indexed public place on the coast answers through the same evaluator, by
// id only. Signed out it reveals nothing; an unknown id is refused, not guessed; each place gets one answer on the frozen
// day with a decision, 2-3 reasons and no coordinate; a place inside a protected area is never a go; a launch without a
// reviewed bar record fails closed.
test('Fish Brain wave 2: any indexed public place by id, admin only; unknown ids refused; no coordinates', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  for (const [who, owner] of [['signed out', undefined], ['signed in, not an admin', ANGLER]]) {
    const r = await get(db, '/api/admin/fish-brain/spot?place=coon-creek-beach-sandy-beach', {owner});
    assert.ok([401, 404].includes(r.status), `${who}: ${r.status}`);
    assert.doesNotMatch(r.text, /coon|surfperch|early, unproven/i, who);
    assert.match(r.cache ?? '', /no-store/, who);
  }
  for (const bad of ['nowhere', 'cayucos-beach-1', 'psl-diablo-near', '']) {
    const r = await get(db, `/api/admin/fish-brain/spot?place=${bad}`, {owner: ADMIN});
    assert.equal(r.status, 400, `${bad}: ${r.text}`);
    assert.match(r.cache ?? '', /no-store/);
  }
  const trial = JSON.parse((await get(db, '/api/admin/fish-brain/spot', {owner: ADMIN})).text);
  const shore = trial.places.filter(p => p.kind === 'shore'), launches = trial.places.filter(p => p.kind === 'launch');
  assert.ok(shore.length >= 40, `${shore.length} shore places`);
  assert.deepEqual(launches.map(p => p.id), ['port-san-luis-launch', 'morro-bay-public-launch']);
  for (const id of ['cayucos-beach', 'morro-strand', 'estero-bluffs', 'rancho-guadalupe-dunes-county-park', 'ragged-point-trail-and-overlook']) {
    assert.ok(shore.some(p => p.id === id), id);
  }
  const DECISIONS = new Set(['go', 'skip', 'do-not-target', 'cannot-recommend', 'no-call']);
  for (const p of trial.places) {
    const r = await get(db, `/api/admin/fish-brain/spot?place=${p.id}`, {owner: ADMIN});
    assert.equal(r.status, 200, `${p.id}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    const card = JSON.parse(r.text);
    assert.deepEqual(card.answers.map(a => a.id), [p.id]);
    const x = card.answers[0].result;
    assert.ok(DECISIONS.has(x.decision), `${p.id}: ${x.decision}`);
    assert.ok(x.reasons.length >= 1 && x.reasons.length <= 3, `${p.id}: reasons`);
    assert.equal(x.label, 'early, unproven');
    assert.equal(x.mode, p.kind === 'launch' ? 'boat' : p.kind, p.id);
    assert.doesNotMatch(x.reasons.join(' '), /has not been screened against the protected-area map/, `${p.id}: every place is closure-screened`);
    assert.equal(JSON.stringify(card).includes('centre'), false, `${p.id}: no coordinates leave the index`);
    assert.doesNotMatch(r.text, /"coordinates"|latitude|longitude/, p.id);
  }
  const inside = JSON.parse((await get(db, '/api/admin/fish-brain/spot?place=old-piedras-blancas-motel-sandy-beach', {owner: ADMIN})).text).answers[0].result;
  assert.equal(inside.decision, 'do-not-target', 'a place inside a marine protected area');
  const mb = JSON.parse((await get(db, '/api/admin/fish-brain/spot?place=morro-bay-public-launch', {owner: ADMIN})).text).answers[0].result;
  assert.equal(mb.decision, 'cannot-recommend', 'no reviewed Morro Bay bar record: the boat answer fails closed');
  assert.ok(mb.where === null && mb.window === null, 'a fail-closed boat answer names no place');
  // Wave 2 (b): CDFW's public piers, jetties and breakwaters on this coast; a listed-closed pier is never a go.
  const piers = trial.places.filter(p => p.kind === 'pier');
  assert.ok(piers.length >= 10, `${piers.length} piers`);
  for (const id of ['cayucos-pier', 'harford-pier-port-san-luis', 'pismo-beach-pier', 'morro-bay-north-jetty']) assert.ok(piers.some(p => p.id === id), id);
  const avila = JSON.parse((await get(db, '/api/admin/fish-brain/spot?place=avila-pier', {owner: ADMIN})).text).answers[0].result;
  assert.equal(avila.decision, 'skip');
  assert.match(avila.reasons[0], /CDFW lists Avila Pier as closed/);
  // Wave 2 (b): a launch takes &mode=boat|kayak; any other mode, or a mode on a shore place or with no place, is refused.
  const pk = JSON.parse((await get(db, '/api/admin/fish-brain/spot?place=port-san-luis-launch&mode=kayak', {owner: ADMIN})).text).answers;
  assert.deepEqual(pk.map(a => [a.id, a.title, a.request.mode, a.result.mode]), [['port-san-luis-launch', 'Port San Luis Boat Launch Facility, kayak for nearshore rockfish', 'kayak', 'kayak']]);
  const pb = JSON.parse((await get(db, '/api/admin/fish-brain/spot?place=port-san-luis-launch&mode=boat', {owner: ADMIN})).text).answers;
  assert.equal(pb[0].result.mode, 'boat');
  for (const q of ['place=port-san-luis-launch&mode=pier', 'place=port-san-luis-launch&mode=', 'place=cayucos-beach&mode=kayak', 'mode=kayak']) {
    const r = await get(db, `/api/admin/fish-brain/spot?${q}`, {owner: ADMIN});
    assert.equal(r.status, 400, `${q}: ${r.text}`);
    assert.match(r.cache ?? '', /no-store/);
  }
});

// Fish Brain FB05 (AGE-2238): the week answers a POST from the signed-in admin only, never shared-cacheable; signed out or
// not an admin it reveals no week field. The trip travels in the body, so nothing of it is in the URL.
const WEEK_FIELDS = /fb05|headline|no forecast yet|diablo|early, unproven/i;
async function post(db, path, data, {owner, extra = LIVE} = {}) {
  const response = await worker.fetch(new Request(ORIGIN + path, {method: 'POST', body: JSON.stringify(data),
    headers: {...REQUEST_ID, 'Content-Type': 'application/json', Origin: ORIGIN, ...(owner ? {'x-test-owner': owner} : {})}}), {ASSETS, DB: db, ...extra});
  return {status: response.status, cache: response.headers.get('Cache-Control'), text: await response.text()};
}
test('Fish Brain FB05: the week answers the admin only, private and no-store, and reads its body strictly', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  const ask = {region: 'morro-bay', preset: 'psl-skiff'};
  for (const [who, owner] of [['signed out', undefined], ['signed in, not an admin', ANGLER]]) {
    const r = await post(db, '/api/admin/fish-brain/week', ask, {owner});
    assert.ok([401, 403, 404].includes(r.status), `${who}: ${r.status}`);
    assert.doesNotMatch(r.text, WEEK_FIELDS, who);
    assert.match(r.cache ?? '', /no-store/, who);
  }
  const r = await post(db, '/api/admin/fish-brain/week', ask, {owner: ADMIN});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.cache, 'private, no-store');
  const week = JSON.parse(r.text);
  assert.deepEqual([week.label, week.recipe, week.region_id, week.days.length], ['early, unproven', 'fb05-week-v1', 'morro-bay', 7]);
  // The Port San Luis entrance review postdates the frozen week: those dates fail closed, later ones skip on gusts. Wave 2 wk:
  // the headline no longer gives the first date's reason for the whole week; each date keeps its own, and the reasons are dated.
  assert.equal(week.best, null);
  assert.equal(week.headline, 'No compatible window in your free time this week: the reasons differ by date (see each day).');
  assert.match(week.reasons[0], /^2026-12-\d\d: the harbor-entrance review for this launch is dated after the replay time/);
  const calls = week.days.filter(d => d.state === 'call');
  assert.ok(calls.some(d => /harbor-entrance review/.test(d.why)) && calls.some(d => /^Skip .*: gusts reach/.test(d.why)), JSON.stringify(calls.map(d => d.why)));
  assert.ok(calls.length >= 5 && calls.every(d => d.decision !== 'go') && calls.some(d => d.decision === 'cannot-recommend'), JSON.stringify(calls.map(d => d.decision)));
  assert.equal(week.too_far.apply.below_nmi, 11.2);
  const tooFar = JSON.parse((await post(db, '/api/admin/fish-brain/week', {...ask, too_far: week.too_far.apply}, {owner: ADMIN})).text);
  assert.deepEqual([tooFar.reach, tooFar.corrections], [[5.4], ['This visit only: trips under 11.2 nmi round trip.']]);
  const sd = JSON.parse((await post(db, '/api/admin/fish-brain/week', {region: 'san-diego', preset: 'psl-skiff'}, {owner: ADMIN})).text);
  assert.match(sd.headline, /^No call for San Diego this week/);
  assert.equal((await post(db, '/api/admin/fish-brain/week', {region: 'morro-bay', preset: 'psl-skiff', start: 'soon'}, {owner: ADMIN})).status, 400);
  assert.equal((await post(db, '/api/admin/fish-brain/week', {region: 'nowhere', preset: 'psl-skiff'}, {owner: ADMIN})).status, 400);
  assert.equal((await get(db, '/api/admin/fish-brain/week', {owner: ADMIN})).status, 404, 'POST only');
  assert.equal((await post(db, '/api/admin/fish-brain/week', ask, {owner: ADMIN, extra: {}})).status, 404, 'closed with the admin');
});

// Wave 2 f (AGE-2378; AGE-2433 check 4, "safe stated defaults shown in one correctable line"): a POST asks one place with the
// angler's corrections to its stated defaults. Admin only, private and no-store; signed out it reveals nothing. Without a
// correction it is the GET answer; a correction changes only the angler's own gates (a hard veto stands), the answer names
// what was changed, and anything this way of fishing does not take is refused, not guessed.
test('Fish Brain wave 2 f: one place with corrected defaults, admin only; hard vetoes stand; bad fields refused', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  const PATH = '/api/admin/fish-brain/spot';
  for (const [who, owner] of [['signed out', undefined], ['signed in, not an admin', ANGLER]]) {
    const r = await post(db, PATH, {place: 'cayucos-pier', max_gust_kt: 1}, {owner});
    assert.ok([401, 403, 404].includes(r.status), `${who}: ${r.status}`);
    assert.doesNotMatch(r.text, SPOT_FIELDS, who);
    assert.match(r.cache ?? '', /no-store/, who);
  }
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    const card = JSON.parse(r.text);
    assert.equal(card.answers.length, 1);
    return card.answers[0];
  };
  // No correction: the GET answer, with nothing changed.
  const plain = await answer({place: 'port-san-luis-launch', mode: 'kayak'});
  const viaGet = JSON.parse((await get(db, `${PATH}?place=port-san-luis-launch&mode=kayak`, {owner: ADMIN})).text).answers[0];
  assert.deepEqual(plain.changed, []);
  assert.deepEqual([plain.request, plain.result], [viaGet.request, viaGet.result]);
  assert.match(plain.result.reasons[0], /^offshore waves reach [\d.]+ ft during the paddle, over your 4 ft limit$/);
  // A higher sea limit moves the kayak past its own 4 ft gate; it is echoed and named, and it is still never a boat range.
  const seas = await answer({place: 'port-san-luis-launch', mode: 'kayak', max_wave_ft: 12});
  assert.deepEqual([seas.changed, seas.request.max_wave_ft, seas.request.max_wind_kt], [['max_wave_ft'], 12, 10]);
  assert.doesNotMatch(seas.result.reasons.join(' '), /over your 4 ft limit/);
  assert.ok(seas.result.trip === null && !/gal|fuel/.test(JSON.stringify(seas.result)), 'a kayak never gets a boat range');
  // A pier's gust limit is the angler's own: a 1 kt limit turns the answer into a skip on it. (Wave 2 acc: Cayucos Pier is
  // closed by its owner, which stops it whatever the limits; B2: so is San Simeon Pier, so Harford Pier is used here.)
  const pier = await answer({place: 'harford-pier-port-san-luis', max_gust_kt: 1});
  assert.deepEqual([pier.changed, pier.result.decision], [['max_gust_kt'], 'skip']);
  assert.ok(pier.result.reasons.some(x => /over your 1 kt limit$/.test(x)), JSON.stringify(pier.result.reasons));
  const closed = await answer({place: 'cayucos-pier', max_gust_kt: 1});
  assert.deepEqual([closed.changed, closed.result.decision], [['max_gust_kt'], 'cannot-recommend']);
  assert.match(closed.result.reasons[0], /^SLO County Parks closed Cayucos Pier on 11\/24\/2026/);
  const ss = await answer({place: 'san-simeon-pier', max_gust_kt: 1});
  assert.deepEqual([ss.changed, ss.result.decision], [['max_gust_kt'], 'cannot-recommend']);
  assert.match(ss.result.reasons[0], /^State Parks has closed San Simeon Pier for high surf/);
  // Hard vetoes stand: the High Surf Advisory still skips Cayucos Beach whatever surf the angler accepts.
  const beach = await answer({place: 'cayucos-beach', surf_limit_ft: 30, start: '07:00', end: '12:00'});
  assert.deepEqual([beach.changed, beach.request.available, beach.result.decision], [['start', 'end', 'surf_limit_ft'], {start: '07:00', end: '12:00'}, 'skip']);
  assert.match(beach.result.reasons[0], /^an NWS High Surf Advisory for this beach zone covers your free time/);
  const breakwater = await answer({place: 'port-san-luis-breakwater', surf_limit_ft: 30});
  assert.equal(breakwater.result.decision, 'skip');
  assert.match(breakwater.result.reasons[0], /HIGH SURF ADVISORY/);
  // Wave 2 e3 stands too: a later Morro Bay kayak trip whose departure crossing reads hazardous on the ebb is a skip on the
  // bar estimate, whatever sea limit the angler gives.
  const bar = await answer({place: 'morro-bay-public-launch', mode: 'kayak', start: '09:00', end: '13:30', max_wave_ft: 30});
  assert.deepEqual([bar.changed, bar.result.decision], [['start', 'end', 'max_wave_ft'], 'skip']);
  assert.ok(bar.result.reasons.some(x => /hazardous at 10:00 on your departure crossing/.test(x)), JSON.stringify(bar.result.reasons));
  // Refused, not guessed: unknown place or mode, a field this way of fishing does not take (a plain pier reads no surf
  // limit), a number out of range or as text, a bad time, back-by not after free-from, fuel the reserve keeps whole.
  for (const [data, why] of [
    [{place: 'nowhere'}, 'unknown place'], [{place: 'cayucos-beach', mode: 'kayak'}, 'unknown mode'],
    [{place: 'cayucos-beach', max_gust_kt: 5}, 'max_gust_kt: not a field for this place'], [{place: 'cayucos-beach', colour: 'red'}, 'unknown field'],
    [{place: 'cayucos-pier', surf_limit_ft: 3}, 'surf_limit_ft: not a field for this place'],
    [{place: 'port-san-luis-launch', mode: 'kayak', speed_kt: 20}, 'speed_kt: not a field for this place'],
    [{place: 'cayucos-beach', surf_limit_ft: 0}, 'surf_limit_ft: 0.5-30 ft'], [{place: 'cayucos-beach', surf_limit_ft: '3'}, 'surf_limit_ft: 0.5-30 ft'],
    [{place: 'port-san-luis-launch', mode: 'kayak', paddle_kt: 9}, 'paddle_kt: 0.5-8 kt'], [{place: 'cayucos-beach', start: '9:00'}, 'start: HH:MM'],
    [{place: 'cayucos-beach', start: '12:00'}, 'end: not after start'], [{place: 'port-san-luis-launch', fuel_gal: 4}, 'fuel_gal: more than the 4 gal reserve'],
  ]) {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 400, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(JSON.parse(r.text).error, why);
  }
  const raw = await worker.fetch(new Request(ORIGIN + PATH, {method: 'POST', body: '{"place":"cayucos-beach","__proto__":{"surf_limit_ft":30}}',
    headers: {...REQUEST_ID, 'Content-Type': 'application/json', Origin: ORIGIN, 'x-test-owner': ADMIN}}), {ASSETS, DB: db, ...LIVE});
  assert.deepEqual([raw.status, (await raw.json()).error], [400, 'unknown field'], 'a prototype key is a field it does not take');
  assert.equal((await post(db, PATH, {place: 'cayucos-pier'}, {owner: ADMIN, extra: {}})).status, 404, 'closed with the admin');
});

test('Fish Brain wave 2 t: a beach or pier asked for striped bass reads its own rules rows and names its season', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec(importer.rulesSql(importer.datasetRows(Date.parse('2026-12-10T12:00:00Z')), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  // A review date only the striped bass rows carry, so the answer shows which rows its rules gate read.
  sql.exec("UPDATE advisor_rules SET reviewed_at='2026-12-07T00:00:00.000Z' WHERE jurisdiction='california-central' AND species_key='striped-bass';");
  const PATH = '/api/admin/fish-brain/spot';
  const signedOut = await post(db, PATH, {place: 'cayucos-beach', target: 'striped bass'}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /striped|season|surfperch/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text).answers[0];
  };
  const perch = await answer({place: 'cayucos-beach', surf_limit_ft: 4});
  const bass = await answer({place: 'cayucos-beach', target: 'striped bass'});
  assert.deepEqual([bass.title, bass.changed, bass.request.target, bass.request.species], ['Cayucos sandy shore, striped bass from shore', ['target'], 'striped bass', ['striped-bass']]);
  assert.deepEqual([perch.title, perch.request.target, perch.request.species], ['Cayucos sandy shore, surfperch from shore', 'surfperch', ['surfperch']]);
  assert.equal(bass.result.data.rules_checked, '2026-12-07', 'the striped bass rows, not the surfperch rows');
  assert.notEqual(perch.result.data.rules_checked, '2026-12-07');
  assert.match(bass.result.instruction, /^Skip striped bass from Cayucos sandy shore on 2026-12-10: an NWS High Surf Advisory/, 'hard vetoes stand for every fish');
  assert.equal(bass.result.decision, perch.result.decision);
  // Season: from each fish's driver card, the trip month against its peak months; never a veto.
  assert.deepEqual([bass.season.fish, bass.season.peak, bass.season.month, bass.season.inside], ['striped bass', 'Apr-Sep', 'December', false]);
  assert.match(bass.season.said, /^Peak beach months in Central California are April to September/);
  assert.ok(bass.season.sources.length > 0);
  assert.deepEqual([perch.season.fish, perch.season.peak, perch.season.inside], ['surfperch', 'Oct-May', true]);
  const pier = await answer({place: 'cayucos-pier', target: 'striped bass', max_gust_kt: 25});
  assert.deepEqual([pier.title, pier.changed, pier.request.species, pier.season.fish], ['Cayucos Pier, striped bass from the pier', ['target', 'max_gust_kt'], ['striped-bass'], 'striped bass']);
  const launch = JSON.parse((await get(db, `${PATH}?place=port-san-luis-launch`, {owner: ADMIN})).text).answers[0];
  assert.equal(launch.season, undefined, 'a launch trip has no shore fish season');
  // Refused, not guessed: a fish not offered, a fish as anything but its name, a fish for a launch.
  for (const [data, why] of [
    [{place: 'cayucos-beach', target: 'halibut'}, 'target: surfperch or striped bass or California halibut or leopard shark or bat ray or jacksmelt'], [{place: 'cayucos-beach', target: 'Striped Bass'}, 'target: surfperch or striped bass or California halibut or leopard shark or bat ray or jacksmelt'],
    [{place: 'cayucos-pier', target: ['striped bass']}, 'target: surfperch or striped bass or California halibut or Pacific bonito or white seabass or white croaker or leopard shark or bat ray or jacksmelt'],
    [{place: 'port-san-luis-launch', target: 'striped bass'}, 'target: not a field for this place'],
    [{place: 'port-san-luis-launch', mode: 'kayak', target: 'surfperch'}, 'target: not a field for this place'],
  ]) {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 400, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(JSON.parse(r.text).error, why);
  }
});

test('Fish Brain wave 2 h: a beach or pier answer carries its timing advice to the admin only', {skip: sqliteUnavailable || false}, async () => {
  const db = setup();
  const PATH = '/api/admin/fish-brain/spot';
  for (const r of [await get(db, `${PATH}?place=cayucos-beach`, {}), await post(db, PATH, {place: 'cayucos-pier', target: 'striped bass'}, {})]) {
    assert.ok([401, 403, 404].includes(r.status), `signed out: ${r.status}`);
    assert.doesNotMatch(r.text, /timing|sunrise|rising|bait|tide/i);
  }
  const beach = JSON.parse((await get(db, `${PATH}?place=cayucos-beach`, {owner: ADMIN})).text).answers[0];
  assert.deepEqual([beach.timing.span.of, beach.timing.rising, beach.timing.sunrise, beach.timing.tides],
    ['free time', [{start: '08:30', end: '09:33'}], '07:02', 'Port San Luis 9412110 tide predictions (fb-tides-v1)']);
  const pier = await post(db, PATH, {place: 'cayucos-pier', target: 'striped bass'}, {owner: ADMIN});
  assert.equal(pier.cache, 'private, no-store');
  assert.match(JSON.parse(pier.text).answers[0].timing.bait.said, /^Anchovies and shrimp/);
  const launch = JSON.parse((await get(db, `${PATH}?place=port-san-luis-launch&mode=kayak`, {owner: ADMIN})).text).answers[0];
  assert.equal(launch.timing, undefined);
});

test('Fish Brain wave 2 t2: nearshore rockfish from a rocky shore, jetty or breakwater only; its own rules rows; no timing', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec(importer.rulesSql(importer.datasetRows(Date.parse('2026-12-10T12:00:00Z')), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  // A review date only the rockfish and lingcod rows carry, so the answer shows which rows its rules gate read.
  sql.exec("UPDATE advisor_rules SET reviewed_at='2026-12-04T00:00:00.000Z' WHERE species_key IN ('rockfish', 'lingcod');");
  const PATH = '/api/admin/fish-brain/spot';
  const signedOut = await post(db, PATH, {place: 'estero-bluffs', target: 'nearshore rockfish'}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /rockfish|estero|fish/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text);
  };
  const card = await answer({place: 'estero-bluffs', target: 'nearshore rockfish'});
  const rock = card.answers[0];
  assert.deepEqual([rock.title, rock.changed, rock.request.target, rock.request.species], ['Estero Bluffs, nearshore rockfish from shore', ['target'], 'nearshore rockfish', ['rockfish', 'lingcod']]);
  assert.equal(rock.result.data.rules_checked, '2026-12-04', 'the rockfish and lingcod rows');
  assert.deepEqual([rock.season, rock.timing], [undefined, undefined], 'the rockfish card has no peak months and found no tide effect');
  const perch = (await answer({place: 'estero-bluffs', surf_limit_ft: 4})).answers[0];
  assert.equal(rock.result.decision, perch.result.decision, 'hard vetoes stand for every fish');
  const jetty = (await answer({place: 'morro-bay-north-jetty', target: 'nearshore rockfish'})).answers[0];
  assert.deepEqual([jetty.title, jetty.request.species], ['Morro Bay North Jetty, nearshore rockfish from the jetty', ['rockfish', 'lingcod']]);
  // Each place names the fish it offers: rock, a jetty or a breakwater adds rockfish; a sand beach or plain pier does not.
  const fish = Object.fromEntries(card.places.map(p => [p.id, p.fish]));
  assert.deepEqual([fish['estero-bluffs'], fish['port-san-luis-breakwater'], fish['cayucos-beach'], fish['cayucos-pier'], fish['port-san-luis-launch']],
    [['surfperch', 'striped bass', 'nearshore rockfish', 'cabezon', 'kelp greenling', 'monkeyface prickleback', 'jacksmelt'], ['surfperch', 'striped bass', 'nearshore rockfish', 'cabezon', 'kelp greenling', 'Pacific bonito', 'white seabass', 'white croaker', 'monkeyface prickleback', 'jacksmelt'], ['surfperch', 'striped bass', 'California halibut', 'leopard shark', 'bat ray', 'jacksmelt'], ['surfperch', 'striped bass', 'California halibut', 'Pacific bonito', 'white seabass', 'white croaker', 'leopard shark', 'bat ray', 'jacksmelt'], undefined]);
  for (const [data, why] of [
    [{place: 'cayucos-beach', target: 'nearshore rockfish'}, 'target: surfperch or striped bass or California halibut or leopard shark or bat ray or jacksmelt'],
    [{place: 'cayucos-pier', target: 'nearshore rockfish'}, 'target: surfperch or striped bass or California halibut or Pacific bonito or white seabass or white croaker or leopard shark or bat ray or jacksmelt'],
    [{place: 'estero-bluffs', target: 'rockfish'}, 'target: surfperch or striped bass or nearshore rockfish or cabezon or kelp greenling or monkeyface prickleback or jacksmelt'],
  ]) {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 400, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(JSON.parse(r.text).error, why);
  }
});

test('Fish Brain wave 2 B5: cabezon from a rocky shore, jetty or breakwater only; its own rules rows; a closed row is never a go', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec(importer.rulesSql(importer.datasetRows(Date.parse('2026-12-10T12:00:00Z')), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  // A review date only the cabezon rows carry, so the answer shows that its rules gate read cabezon's rows, not rockfish's.
  sql.exec("UPDATE advisor_rules SET reviewed_at='2026-12-03T00:00:00.000Z' WHERE species_key = 'cabezon';");
  const PATH = '/api/admin/fish-brain/spot';
  const signedOut = await post(db, PATH, {place: 'estero-bluffs', target: 'cabezon'}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /cabezon|estero|fish/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text).answers[0];
  };
  const cz = await answer({place: 'estero-bluffs', target: 'cabezon'});
  assert.deepEqual([cz.title, cz.changed, cz.request.target, cz.request.species], ['Estero Bluffs, cabezon from shore', ['target'], 'cabezon', ['cabezon']]);
  assert.equal(cz.result.data.rules_checked, '2026-12-03', 'the cabezon rows');
  assert.deepEqual([cz.season, cz.timing], [undefined, undefined], 'the cabezon card names no peak months and no tide or light advice');
  const perch = await answer({place: 'estero-bluffs', surf_limit_ft: 4});
  assert.equal(cz.result.decision, perch.result.decision, 'hard vetoes stand for every fish');
  const jetty = await answer({place: 'morro-bay-north-jetty', target: 'cabezon'});
  assert.deepEqual([jetty.title, jetty.request.species], ['Morro Bay North Jetty, cabezon from the jetty', ['cabezon']]);
  for (const place of ['cayucos-beach', 'cayucos-pier']) {
    const r = await post(db, PATH, {place, target: 'cabezon'}, {owner: ADMIN});
    assert.equal(r.status, 400, place);
    assert.equal(JSON.parse(r.text).error, place === 'cayucos-pier' ? 'target: surfperch or striped bass or California halibut or Pacific bonito or white seabass or white croaker or leopard shark or bat ray or jacksmelt' : 'target: surfperch or striped bass or California halibut or leopard shark or bat ray or jacksmelt');
  }
  // Every cabezon row closed that day (a zero bag all year): the answer cannot be a go, and names the closure. Wave 2 ln: its
  // rows include the rockfish groundfish rows whose label names cabezon. Checked before the Dec 10 replay (#4545: a row checked after
  // the replay day is no evidence for it).
  sql.exec("UPDATE advisor_rules SET bag_limit=0, season_open=NULL, season_close=NULL, reviewed_at='2026-12-03T00:00:00.000Z' WHERE species_key = 'cabezon' OR (species_key = 'rockfish' AND species_label LIKE '%cabezon%');");
  const shut = await answer({place: 'morro-bay-north-jetty', target: 'cabezon'});
  assert.notEqual(shut.result.decision, 'go');
  assert.match(JSON.stringify(shut.result), /cabezon closed on/);
});

test('Fish Brain wave 2 kg: kelp greenling from a rocky shore, jetty or breakwater only; its own rules rows; a closed row is never a go', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec(importer.rulesSql(importer.datasetRows(Date.parse('2026-12-10T12:00:00Z')), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  // A review date only the kelp greenling rows carry, so the answer shows that its rules gate read those rows, not rockfish's or cabezon's.
  sql.exec("UPDATE advisor_rules SET reviewed_at='2026-12-02T00:00:00.000Z' WHERE species_key = 'kelp-greenling';");
  const PATH = '/api/admin/fish-brain/spot';
  const signedOut = await post(db, PATH, {place: 'estero-bluffs', target: 'kelp greenling'}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /greenling|estero|fish/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text).answers[0];
  };
  const kg = await answer({place: 'estero-bluffs', target: 'kelp greenling'});
  assert.deepEqual([kg.title, kg.changed, kg.request.target, kg.request.species], ['Estero Bluffs, kelp greenling from shore', ['target'], 'kelp greenling', ['kelp-greenling']]);
  assert.equal(kg.result.data.rules_checked, '2026-12-02', 'the kelp greenling rows');
  assert.deepEqual([kg.season, kg.timing], [undefined, undefined], 'the kelp greenling card names no peak months and no tide or light advice');
  assert.equal(kg.diet.fish, 'kelp greenling');
  assert.deepEqual(kg.diet.measured, [], 'no measured California stomach study');
  const perch = await answer({place: 'estero-bluffs', surf_limit_ft: 4});
  assert.equal(kg.result.decision, perch.result.decision, 'hard vetoes stand for every fish');
  const breakwater = await answer({place: 'port-san-luis-breakwater', target: 'kelp greenling'});
  assert.deepEqual([breakwater.title, breakwater.request.species], ['Port San Luis Breakwater, kelp greenling from the breakwater', ['kelp-greenling']]);
  for (const place of ['cayucos-beach', 'cayucos-pier']) {
    const r = await post(db, PATH, {place, target: 'kelp greenling'}, {owner: ADMIN});
    assert.equal(r.status, 400, place);
    assert.equal(JSON.parse(r.text).error, place === 'cayucos-pier' ? 'target: surfperch or striped bass or California halibut or Pacific bonito or white seabass or white croaker or leopard shark or bat ray or jacksmelt' : 'target: surfperch or striped bass or California halibut or leopard shark or bat ray or jacksmelt');
  }
  // Every kelp greenling row closed that day (a zero bag all year): the answer cannot be a go, and names the closure. Wave 2
  // ln: its rows include the rockfish groundfish rows whose label names greenlings. Checked before the Dec 10 replay (#4545).
  sql.exec("UPDATE advisor_rules SET bag_limit=0, season_open=NULL, season_close=NULL, reviewed_at='2026-12-03T00:00:00.000Z' WHERE species_key = 'kelp-greenling' OR (species_key = 'rockfish' AND species_label LIKE '%greenling%');");
  const shut = await answer({place: 'port-san-luis-breakwater', target: 'kelp greenling'});
  assert.notEqual(shut.result.decision, 'go');
  assert.match(JSON.stringify(shut.result), /kelp-greenling closed on|kelp greenling closed on/);
});

test('Fish Brain wave 2 js: jacksmelt from every beach and pier; its own rules key; no row is never a go, a closed row never either', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  // Match the dated replay in advisor/eval. The first jacksmelt rows arrived on December 11.
  const rows = importer.datasetRows(Date.parse('2026-12-10T12:00:00Z'));
  sql.exec(importer.rulesSql(rows.filter(r => r.reviewed_at.slice(0, 10) <= '2026-12-10'), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE species_key='jacksmelt'").get().n, 0, 'no jacksmelt row on December 10');
  const PATH = '/api/admin/fish-brain/spot';
  const signedOut = await post(db, PATH, {place: 'cayucos-pier', target: 'jacksmelt'}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /jacksmelt|cayucos|sabiki|fish/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text).answers[0];
  };
  // Every beach and pier offers it, through its own rules key; with no row it is never a go and says what to check.
  const pier = await answer({place: 'cayucos-pier', target: 'jacksmelt'});
  assert.deepEqual([pier.title, pier.changed, pier.request.target, pier.request.species], ['Cayucos Pier, jacksmelt from the pier', ['target'], 'jacksmelt', ['jacksmelt']]);
  assert.notEqual(pier.result.decision, 'go');
  assert.equal(pier.result.data.rules_checked, null, 'no jacksmelt row was read');
  const perch = await answer({place: 'cayucos-pier'});
  assert.equal(pier.result.decision, perch.result.decision, 'the pier\'s own closure comes first for every fish');
  // No tide or light advice on the card: the answer says how to fish (the card's bait words) instead. Run 109 (js2): the
  // Central beach guide's peak months (Apr-Aug) are named as a seasonal guess; December is outside them.
  assert.equal(pier.timing, undefined);
  assert.deepEqual(pier.season && [pier.season.fish, pier.season.peak, pier.season.month, pier.season.inside], ['jacksmelt', 'Apr-Aug', 'December', false]);
  assert.match(pier.how.bait.said, /^Sabiki jigs/);
  assert.deepEqual([pier.how.fish, pier.how.depth, pier.diet.fish, pier.diet.measured], ['jacksmelt', null, 'jacksmelt', []]);
  for (const place of ['cayucos-beach', 'estero-bluffs', 'port-san-luis-breakwater']) {
    const a = await answer({place, target: 'jacksmelt'});
    assert.deepEqual([a.request.target, a.request.species], ['jacksmelt', ['jacksmelt']], place);
    assert.notEqual(a.result.decision, 'go', `${place}: no jacksmelt row`);
  }
  // Even after importing the new rows, none can authorize a trip without explicit review.
  sql.exec('SAVEPOINT pending');
  sql.exec(importer.rulesSql(rows.filter(r => r.species_key === 'jacksmelt'), {origin: importer.DATASET_ORIGIN}));
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE species_key='jacksmelt' AND status='review'").get().n, 5);
  const pending = await answer({place: 'cayucos-beach', target: 'jacksmelt'});
  assert.notEqual(pending.result.decision, 'go');
  assert.equal(pending.result.data.rules_checked, '2026-12-11');
  // The surf advisory takes precedence in the response. Check the gate itself, too.
  const {spotRules} = await import('../server/advisor/fish-brain-spot-card.ts');
  const gates = await spotRules(db, Date.parse('2026-12-10T12:00:00Z'));
  assert.deepEqual(gates.find(r => r.species === 'jacksmelt').double_check, ['2026-12-10']);
  sql.exec('ROLLBACK TO pending; RELEASE pending');
  // With a confirmed open row (a test row, not committed data) the rules gate passes and the answer is the surfperch one:
  // hard vetoes stand for every fish.
  sql.exec(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,bag_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('test-jacksmelt','*','california-central','jacksmelt','Jacksmelt',NULL,'TEST ROW: no limit','Test','https://example.org/rules','2026-12-04T00:00:00.000Z','2026-12-31','active','test','2026-12-04T00:00:00Z');`);
  const open = await answer({place: 'cayucos-pier', target: 'jacksmelt'});
  assert.equal(open.result.data.rules_checked, '2026-12-04', 'the jacksmelt row');
  assert.equal(open.result.decision, perch.result.decision, 'the same gates as surfperch once its row is confirmed');
  // A closed row (a zero bag all year): never a go, and the answer names the closure.
  sql.exec("UPDATE advisor_rules SET bag_limit=0 WHERE id='test-jacksmelt';");
  const shut = await answer({place: 'cayucos-pier', target: 'jacksmelt'});
  assert.notEqual(shut.result.decision, 'go');
  assert.match(JSON.stringify(shut.result), /jacksmelt closed on 2026-12-10/);
});

test('Fish Brain wave 2 wt: the water line reaches the admin only, through GET and POST; a day without SST has none', {skip: sqliteUnavailable || false}, async () => {
  const {replay1210} = await import('./_fish_brain_replay.mjs');
  const {useReplay} = await import('../server/advisor/fish-brain-week.ts');
  const db = setup();
  const PATH = '/api/admin/fish-brain/spot';
  const plain = JSON.parse((await get(db, `${PATH}?place=cayucos-pier`, {owner: ADMIN})).text).answers[0];
  assert.equal('water' in plain, false, 'the pinned day has no SST');
  const sst = {id: 'sst', name: 'NOAA Geo-Polar Blended night SST, 5 km', url: 'https://coastwatch.noaa.gov/test', sample_at: '2026-12-07T12:00:00Z',
    checked_at: '2026-12-08T07:00:00Z', retrieved_at: '2026-12-08T07:00:00Z', max_age_hours: 72, near_km: 10, units: 'degree_C',
    cells: [[-120.925, 35.425, 18.1], [-120.875, 35.375, 19.31]]};
  useReplay({...replay1210(), day: {...replay1210().day, sst}});
  try {
    for (const r of [await get(db, `${PATH}?place=cayucos-pier`, {}), await post(db, PATH, {place: 'cayucos-pier', target: 'striped bass'}, {})]) {
      assert.ok([401, 403, 404].includes(r.status), `signed out: ${r.status}`);
      assert.doesNotMatch(r.text, /water|sea surface|Geo-Polar/i);
    }
    const got = await get(db, `${PATH}?place=cayucos-pier`, {owner: ADMIN});
    assert.equal(got.cache, 'private, no-store');
    const a = JSON.parse(got.text).answers[0];
    assert.match(a.water.said, /^about 65 F \(18\.1 C\) at the open-coast sea surface within \d km of this place \(satellite analysis for Dec 7, 3 days before your day\); inside the surfperch card's 54-72 F range$/);
    assert.deepEqual({...a, water: undefined}, {...plain, water: undefined}, 'nothing else in the answer moves');
    const posted = JSON.parse((await post(db, PATH, {place: 'cayucos-pier', target: 'striped bass'}, {owner: ADMIN})).text).answers[0];
    assert.match(posted.water.said, /^about 65 F \(18\.1 C\) .*before your day\)$/, 'striped bass: the card gives no range');
    assert.match(posted.water.card.said, /^No number for the ocean/);
  } finally { useReplay(replay1210()); }
});

test('Fish Brain wave 2 cw: the coastal waters line reaches the admin only, through GET and POST; a day without it has none', {skip: sqliteUnavailable || false}, async () => {
  const {replay1210} = await import('./_fish_brain_replay.mjs');
  const {useReplay} = await import('../server/advisor/fish-brain-week.ts');
  const db = setup();
  const PATH = '/api/admin/fish-brain/spot';
  const plain = JSON.parse((await get(db, `${PATH}?place=port-san-luis-launch&mode=kayak`, {owner: ADMIN})).text).answers[0];
  assert.equal('marine' in plain, false, 'the pinned day has no coastal waters forecast');
  const cwf = {PZZ645: {zone: 'PZZ645', zone_name: 'Point Piedras Blancas to Point Sal westward out to 10 NM', office: 'KLOX', url: 'https://tgftp.nws.noaa.gov/test/pzz645.txt',
    issued_at: '2026-12-08T15:00:00Z', expires_at: '2026-12-08T23:00:00Z', retrieved_at: '2026-12-08T19:47:28Z', headlines: [],
    periods: [{name: 'THU', start: '2026-12-10T14:00:00Z', end: '2026-12-11T02:00:00Z', text: 'W wind 5 to 10 kt. Seas 3 to 5 ft.', wind_kt: [5, 10], gust_kt: null, seas_ft: [3, 5]}]}};
  useReplay({...replay1210(), day: {...replay1210().day, cwf}});
  try {
    for (const r of [await get(db, `${PATH}?place=port-san-luis-launch&mode=kayak`, {}), await post(db, PATH, {place: 'port-san-luis-launch', mode: 'kayak', max_wave_ft: 6}, {})]) {
      assert.ok([401, 403, 404].includes(r.status), `signed out: ${r.status}`);
      assert.doesNotMatch(r.text, /coastal waters|PZZ645|Seas 3/i);
    }
    const got = await get(db, `${PATH}?place=port-san-luis-launch&mode=kayak`, {owner: ADMIN});
    assert.equal(got.cache, 'private, no-store');
    const a = JSON.parse(got.text).answers[0];
    assert.equal(a.marine.said, 'NWS coastal waters forecast for Thursday (issued 7:00 a.m. Dec 8): W wind 5 to 10 kt. Seas 3 to 5 ft. Over your limits: seas up to 5 ft (your limit 4 ft)');
    assert.deepEqual({...a, marine: undefined}, {...plain, marine: undefined}, 'nothing else in the answer moves');
    const posted = JSON.parse((await post(db, PATH, {place: 'port-san-luis-launch', mode: 'kayak', max_wave_ft: 6}, {owner: ADMIN})).text).answers[0];
    assert.deepEqual(posted.marine.over, [], 'the corrected 6 ft limit is what the forecast is judged against');
    const pier = JSON.parse((await get(db, `${PATH}?place=cayucos-pier`, {owner: ADMIN})).text).answers[0];
    assert.equal('marine' in pier, false, 'a pier has no coastal waters line');
  } finally { useReplay(replay1210()); }
});

test('Fish Brain wave 2 hb: California halibut from a sand beach or a pier only; its own rules key; a row in review or closed is never a go', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  const rows = importer.datasetRows(Date.parse('2026-12-10T12:00:00Z'));
  sql.exec(importer.rulesSql(rows.filter(r => r.reviewed_at.slice(0, 10) <= '2026-12-10'), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  const central = sql.prepare("SELECT id, reviewed_at FROM advisor_rules WHERE species_key='halibut' AND jurisdiction='california-central'").all();
  assert.ok(central.length >= 1, 'the committed table has a Central halibut row');
  const PATH = '/api/admin/fish-brain/spot';
  const signedOut = await post(db, PATH, {place: 'cayucos-pier', target: 'California halibut'}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /halibut|cayucos|anchov|fish/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text).answers[0];
  };
  // A pier and a sand beach offer it, through the rules key `halibut`; once its Central row is confirmed the gates are the
  // surfperch ones (hard vetoes stand for every fish).
  const pier = await answer({place: 'cayucos-pier', target: 'California halibut'});
  assert.deepEqual([pier.title, pier.changed, pier.request.target, pier.request.species], ['Cayucos Pier, California halibut from the pier', ['target'], 'California halibut', ['halibut']]);
  const perch = await answer({place: 'cayucos-pier'});
  assert.equal(pier.result.decision, perch.result.decision, 'the pier\'s own closure comes first for every fish');
  assert.match(pier.result.data.rules_checked ?? '', /^2026-12-\d\d$/, 'the Central halibut row was read');
  // An open pier (Pismo Beach): the halibut answer reaches the same decision and reasons as surfperch, past the rules gate.
  const [pismoHb, pismoPerch] = [await answer({place: 'pismo-beach-pier', target: 'California halibut'}), await answer({place: 'pismo-beach-pier'})];
  assert.deepEqual([pismoHb.result.decision, pismoHb.result.reasons], [pismoPerch.result.decision, pismoPerch.result.reasons]);
  assert.doesNotMatch(pismoHb.result.reasons.join(' | '), /rule confirmed open/, 'the confirmed Central row passes the rules gate');
  // The week for the same place takes the same fish (the spot ask's corrections), and a place that does not offer it is refused.
  const week = await post(db, '/api/admin/fish-brain/week', {place: 'pismo-beach-pier', target: 'California halibut'}, {owner: ADMIN});
  assert.equal(week.status, 200, week.text);
  assert.equal(week.cache, 'private, no-store');
  assert.match(week.text, /California halibut/);
  assert.equal((await post(db, '/api/admin/fish-brain/week', {place: 'estero-bluffs', target: 'California halibut'}, {owner: ADMIN})).status, 400);
  const beach = await answer({place: 'cayucos-beach', target: 'California halibut'});
  assert.deepEqual([beach.title, beach.request.species], ['Cayucos sandy shore, California halibut from shore', ['halibut']]);
  // Its card: summer peak months (the shared months of both beach guides), the beach guides' tide and light advice with
  // the CDFW bait words, and a diet that says no Central stomach study was reviewed.
  assert.deepEqual(beach.season && [beach.season.fish, beach.season.peak, beach.season.month, beach.season.inside], ['California halibut', 'Jun-Aug', 'December', false]);
  assert.ok(beach.timing, 'the beach guides\' tide and light advice is applied');
  assert.match(JSON.stringify(beach.timing), /anchov/i, 'the bait rides on the timing');
  assert.equal(beach.how, undefined, 'with timing, no separate how');
  assert.deepEqual([beach.diet.fish, beach.diet.measured], ['California halibut', []]);
  assert.match(beach.diet.not_measured.said, /^No measured stomach study of California halibut from Central California was reviewed\./);
  // Not from rock, a jetty or a breakwater: refused, not guessed.
  for (const place of ['estero-bluffs', 'morro-bay-south-jetty', 'port-san-luis-breakwater']) {
    const r = await post(db, PATH, {place, target: 'California halibut'}, {owner: ADMIN});
    assert.equal(r.status, 400, place);
    assert.doesNotMatch(JSON.parse(r.text).error, /halibut/, `${place}: not offered`);
  }
  // The Central row back in review (as the committed import leaves it): never a go, a double-check.
  sql.exec("UPDATE advisor_rules SET status='review' WHERE species_key='halibut' AND jurisdiction='california-central';");
  const pending = await answer({place: 'pismo-beach-pier', target: 'California halibut'});
  assert.notEqual(pending.result.decision, 'go');
  const {spotRules} = await import('../server/advisor/fish-brain-spot-card.ts');
  assert.deepEqual((await spotRules(db, Date.parse('2026-12-10T12:00:00Z'))).find(r => r.species === 'halibut').double_check, ['2026-12-10']);
  // Only other areas' rows (north of Point Arena and the south): never read for a Central place.
  sql.exec("DELETE FROM advisor_rules WHERE species_key='halibut' AND jurisdiction='california-central';");
  assert.ok(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE species_key='halibut' AND status='active'").get().n === 0);
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE species_key='halibut';");
  const other = await answer({place: 'pismo-beach-pier', target: 'California halibut'});
  assert.notEqual(other.result.decision, 'go');
  assert.equal(other.result.data.rules_checked, null, 'no other area\'s halibut row is borrowed');
  assert.match(other.result.reasons.join(' | ') + JSON.stringify(other.result.unknowns), /no halibut rule confirmed open/);
  // A closed Central row (a zero bag): never a go, and the answer names the closure.
  sql.exec(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,bag_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('test-halibut','*','california-central','halibut','California halibut',0,'TEST ROW: closed','Test','https://example.org/rules','2026-12-04T00:00:00.000Z','2026-12-31','active','test','2026-12-04T00:00:00Z');`);
  const shut = await answer({place: 'cayucos-pier', target: 'California halibut'});
  assert.notEqual(shut.result.decision, 'go');
  assert.match(JSON.stringify(shut.result), /halibut closed on 2026-12-10/);
});

test('Fish Brain wave 2 bn: Pacific bonito from a pier, jetty or breakwater only; its own rules key; a row in review or closed is never a go', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  const rows = importer.datasetRows(Date.parse('2026-12-10T12:00:00Z'));
  sql.exec(importer.rulesSql(rows.filter(r => r.reviewed_at.slice(0, 10) <= '2026-12-10'), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  assert.ok(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE species_key='bonito' AND jurisdiction='california-central'").get().n >= 1,
    'the committed table has a Central bonito row');
  const PATH = '/api/admin/fish-brain/spot';
  const signedOut = await post(db, PATH, {place: 'pismo-beach-pier', target: 'Pacific bonito'}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /bonito|pismo|anchov|fish/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text).answers[0];
  };
  // An open pier (Pismo Beach): through the rules key `bonito`, the same decision and reasons as surfperch once its
  // Central row is confirmed (hard vetoes stand for every fish).
  const [pismo, perch] = [await answer({place: 'pismo-beach-pier', target: 'Pacific bonito'}), await answer({place: 'pismo-beach-pier'})];
  assert.deepEqual([pismo.title, pismo.changed, pismo.request.target, pismo.request.species], ['Pismo Beach Pier, Pacific bonito from the pier', ['target'], 'Pacific bonito', ['bonito']]);
  assert.deepEqual([pismo.result.decision, pismo.result.reasons], [perch.result.decision, perch.result.reasons]);
  assert.match(pismo.result.data.rules_checked ?? '', /^2026-12-\d\d$/, 'the Central bonito row was read');
  // Its card: the fall months north of Point Conception, so December is outside; no tide or light advice, so no timing;
  // the bait and a diet that says no Central stomach study was reviewed.
  assert.deepEqual(pismo.season && [pismo.season.fish, pismo.season.peak, pismo.season.month, pismo.season.inside], ['Pacific bonito', 'Sep-Nov', 'December', false]);
  assert.ok(!pismo.timing, 'no tide or light advice on the card');
  assert.match(JSON.stringify(pismo.how ?? null), /anchov/i, 'the bait is still said');
  assert.deepEqual([pismo.diet.fish, pismo.diet.measured], ['Pacific bonito', []]);
  assert.match(pismo.diet.not_measured.said, /^No Central stomach study was reviewed\./);
  // A jetty and a breakwater offer it too.
  const jetty = await answer({place: 'morro-bay-north-jetty', target: 'Pacific bonito'});
  assert.deepEqual([jetty.title, jetty.request.species], ['Morro Bay North Jetty, Pacific bonito from the jetty', ['bonito']]);
  // The week for the same place takes the same fish, and a place that does not offer it is refused.
  const week = await post(db, '/api/admin/fish-brain/week', {place: 'pismo-beach-pier', target: 'Pacific bonito'}, {owner: ADMIN});
  assert.equal(week.status, 200, week.text);
  assert.equal(week.cache, 'private, no-store');
  assert.match(week.text, /Pacific bonito/);
  assert.equal((await post(db, '/api/admin/fish-brain/week', {place: 'cayucos-beach', target: 'Pacific bonito'}, {owner: ADMIN})).status, 400);
  // Not from a beach or a rocky shore: refused, not guessed.
  for (const place of ['cayucos-beach', 'estero-bluffs', 'ragged-point-trail-and-overlook']) {
    const r = await post(db, PATH, {place, target: 'Pacific bonito'}, {owner: ADMIN});
    assert.equal(r.status, 400, place);
    assert.doesNotMatch(JSON.parse(r.text).error, /bonito/, `${place}: not offered`);
  }
  // The Central row back in review: never a go, a double-check.
  sql.exec("UPDATE advisor_rules SET status='review' WHERE species_key='bonito' AND jurisdiction='california-central';");
  const pending = await answer({place: 'pismo-beach-pier', target: 'Pacific bonito'});
  assert.notEqual(pending.result.decision, 'go');
  // No Central row at all: other areas' rows are never borrowed.
  sql.exec("DELETE FROM advisor_rules WHERE species_key='bonito' AND jurisdiction='california-central';");
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE species_key='bonito';");
  const other = await answer({place: 'pismo-beach-pier', target: 'Pacific bonito'});
  assert.notEqual(other.result.decision, 'go');
  assert.equal(other.result.data.rules_checked, null, 'no other area\'s bonito row is borrowed');
  assert.match(other.result.reasons.join(' | ') + JSON.stringify(other.result.unknowns), /no bonito rule confirmed open/);
  // A closed Central row (a zero bag): never a go, and the answer names the closure.
  sql.exec(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,bag_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('test-bonito','*','california-central','bonito','Pacific bonito',0,'TEST ROW: closed','Test','https://example.org/rules','2026-12-04T00:00:00.000Z','2026-12-31','active','test','2026-12-04T00:00:00Z');`);
  const shut = await answer({place: 'pismo-beach-pier', target: 'Pacific bonito'});
  assert.notEqual(shut.result.decision, 'go');
  assert.match(JSON.stringify(shut.result), /bonito closed on 2026-12-10/);
});

test('Fish Brain wave 2 ws: white seabass from a pier, jetty or breakwater only; its own rules key; a row in review or closed is never a go', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  const rows = importer.datasetRows(Date.parse('2026-12-10T12:00:00Z'));
  sql.exec(importer.rulesSql(rows.filter(r => r.reviewed_at.slice(0, 10) <= '2026-12-10' || r.species_key === 'white-seabass'), {origin: importer.DATASET_ORIGIN}));
  // The white seabass rows now cite the approved 2027 language read 2026-12-20 (#4677); this test is about routing on the
  // replayed Dec 10 clock, so their check day is set to that clock here.
  sql.exec("UPDATE advisor_rules SET reviewed_at='2026-12-10T00:00:00.000Z' WHERE species_key='white-seabass'");
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  assert.ok(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE species_key='white-seabass' AND jurisdiction='california-central'").get().n >= 1,
    'the committed table has a Central white seabass row');
  const PATH = '/api/admin/fish-brain/spot';
  const signedOut = await post(db, PATH, {place: 'pismo-beach-pier', target: 'white seabass'}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /seabass|pismo|squid|fish/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text).answers[0];
  };
  // An open pier (Pismo Beach): through the rules key `white-seabass`, the same decision and reasons as surfperch once
  // its Central row is confirmed (hard vetoes stand for every fish).
  const [pismo, perch] = [await answer({place: 'pismo-beach-pier', target: 'white seabass'}), await answer({place: 'pismo-beach-pier'})];
  assert.deepEqual([pismo.title, pismo.changed, pismo.request.target, pismo.request.species], ['Pismo Beach Pier, white seabass from the pier', ['target'], 'white seabass', ['white-seabass']]);
  assert.deepEqual([pismo.result.decision, pismo.result.reasons], [perch.result.decision, perch.result.reasons]);
  assert.match(pismo.result.data.rules_checked ?? '', /^2026-12-\d\d$/, 'the Central white seabass row was read');
  // Its card: spring and summer (Apr-Sep), so December is outside; no tide effect, so no timing; squid first; a diet
  // that says no Central stomach study was reviewed.
  assert.deepEqual(pismo.season && [pismo.season.fish, pismo.season.peak, pismo.season.month, pismo.season.inside], ['white seabass', 'Apr-Sep', 'December', false]);
  assert.ok(!pismo.timing, 'the card found no tide effect');
  assert.match(JSON.stringify(pismo.how ?? null), /squid/i, 'the bait is still said');
  assert.deepEqual([pismo.diet.fish, pismo.diet.measured], ['white seabass', []]);
  assert.match(pismo.diet.not_measured.said, /^No measured stomach study of white seabass from Central California was reviewed\./);
  // A jetty and a breakwater offer it too.
  const jetty = await answer({place: 'morro-bay-north-jetty', target: 'white seabass'});
  assert.deepEqual([jetty.title, jetty.request.species], ['Morro Bay North Jetty, white seabass from the jetty', ['white-seabass']]);
  const bw = await answer({place: 'port-san-luis-breakwater', target: 'white seabass'});
  assert.deepEqual(bw.request.species, ['white-seabass']);
  // The week for the same place takes the same fish, and a place that does not offer it is refused.
  const week = await post(db, '/api/admin/fish-brain/week', {place: 'pismo-beach-pier', target: 'white seabass'}, {owner: ADMIN});
  assert.equal(week.status, 200, week.text);
  assert.equal(week.cache, 'private, no-store');
  assert.match(week.text, /white seabass/);
  assert.equal((await post(db, '/api/admin/fish-brain/week', {place: 'cayucos-beach', target: 'white seabass'}, {owner: ADMIN})).status, 400);
  // Not from a beach or a rocky shore, and never by its key or another spelling: refused, not guessed.
  for (const [place, target] of [['cayucos-beach', 'white seabass'], ['estero-bluffs', 'white seabass'], ['ragged-point-trail-and-overlook', 'white seabass'],
    ['pismo-beach-pier', 'white-seabass'], ['pismo-beach-pier', 'White seabass']]) {
    const r = await post(db, PATH, {place, target}, {owner: ADMIN});
    assert.equal(r.status, 400, `${place} ${target}`);
    if (place !== 'pismo-beach-pier') assert.doesNotMatch(JSON.parse(r.text).error, /seabass/, `${place}: not offered`);
  }
  // The Central row back in review: never a go, a double-check.
  sql.exec("UPDATE advisor_rules SET status='review' WHERE species_key='white-seabass' AND jurisdiction='california-central';");
  const pending = await answer({place: 'pismo-beach-pier', target: 'white seabass'});
  assert.notEqual(pending.result.decision, 'go');
  // No Central row at all: other areas' rows (the South's seasonal bags) are never borrowed.
  sql.exec("DELETE FROM advisor_rules WHERE species_key='white-seabass' AND jurisdiction='california-central';");
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE species_key='white-seabass';");
  const other = await answer({place: 'pismo-beach-pier', target: 'white seabass'});
  assert.notEqual(other.result.decision, 'go');
  assert.equal(other.result.data.rules_checked, null, 'no other area\'s white seabass row is borrowed');
  assert.match(other.result.reasons.join(' | ') + JSON.stringify(other.result.unknowns), /no white-seabass rule confirmed open/);
  // A closed Central row (a zero bag): never a go, and the answer names the closure.
  sql.exec(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,bag_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('test-wsb','*','california-central','white-seabass','White seabass',0,'TEST ROW: closed','Test','https://example.org/rules','2026-12-04T00:00:00.000Z','2026-12-31','active','test','2026-12-04T00:00:00Z');`);
  const shut = await answer({place: 'pismo-beach-pier', target: 'white seabass'});
  assert.notEqual(shut.result.decision, 'go');
  assert.match(JSON.stringify(shut.result), /white-seabass closed on 2026-12-10/);
});

test('Fish Brain wave 2 wc: white croaker from a pier, jetty or breakwater only; its own rules key; no row, a row in review or a closed row is never a go', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  // Match the dated replay in advisor/eval. The white croaker rows arrived on December 11, after the pinned replay.
  const rows = importer.datasetRows(Date.parse('2026-12-10T12:00:00Z'));
  sql.exec(importer.rulesSql(rows.filter(r => r.reviewed_at.slice(0, 10) <= '2026-12-10'), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE species_key='white-croaker'").get().n, 0, 'no white croaker row on December 10');
  const PATH = '/api/admin/fish-brain/spot';
  const signedOut = await post(db, PATH, {place: 'cayucos-pier', target: 'white croaker'}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /croaker|cayucos|polychaete|fish/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text).answers[0];
  };
  // An open pier (Cayucos) offers it through its own rules key; with no row it is never a go.
  const [pier, perch] = [await answer({place: 'cayucos-pier', target: 'white croaker'}), await answer({place: 'cayucos-pier'})];
  assert.deepEqual([pier.title, pier.changed, pier.request.target, pier.request.species], ['Cayucos Pier, white croaker from the pier', ['target'], 'white croaker', ['white-croaker']]);
  assert.notEqual(pier.result.decision, 'go');
  assert.equal(pier.result.data.rules_checked, null, 'no white croaker row was read');
  // Its card names no peak months, no tide effect and no bait: no season line, no timing and no bait line are made up.
  assert.equal(pier.season ?? null, null, 'no source gives peak months');
  assert.ok(!pier.timing, 'no tide advice');
  assert.equal(pier.how ?? null, null, 'no bait is named');
  assert.deepEqual([pier.diet.fish, pier.diet.measured], ['white croaker', []]);
  assert.match(pier.diet.not_measured.said, /^No measured stomach study of white croaker from Central California was reviewed\./);
  // A jetty and a breakwater offer it too.
  const jetty = await answer({place: 'morro-bay-north-jetty', target: 'white croaker'});
  assert.deepEqual([jetty.title, jetty.request.species], ['Morro Bay North Jetty, white croaker from the jetty', ['white-croaker']]);
  const bw = await answer({place: 'port-san-luis-breakwater', target: 'white croaker'});
  assert.deepEqual(bw.request.species, ['white-croaker']);
  // The week for the same place takes the same fish, and a place that does not offer it is refused.
  const week = await post(db, '/api/admin/fish-brain/week', {place: 'cayucos-pier', target: 'white croaker'}, {owner: ADMIN});
  assert.equal(week.status, 200, week.text);
  assert.equal(week.cache, 'private, no-store');
  assert.match(week.text, /white croaker/);
  assert.equal((await post(db, '/api/admin/fish-brain/week', {place: 'cayucos-beach', target: 'white croaker'}, {owner: ADMIN})).status, 400);
  // Not from a beach or a rocky shore, and never by its key, another spelling or its local name: refused, not guessed.
  for (const [place, target] of [['cayucos-beach', 'white croaker'], ['estero-bluffs', 'white croaker'], ['ragged-point-trail-and-overlook', 'white croaker'],
    ['cayucos-pier', 'white-croaker'], ['cayucos-pier', 'White croaker'], ['cayucos-pier', 'kingfish']]) {
    const r = await post(db, PATH, {place, target}, {owner: ADMIN});
    assert.equal(r.status, 400, `${place} ${target}`);
    if (place !== 'cayucos-pier') assert.doesNotMatch(JSON.parse(r.text).error, /croaker/, `${place}: not offered`);
  }
  // The committed rows imported: in review, so never a go; the Central row is the one read.
  sql.exec('SAVEPOINT pending');
  sql.exec(importer.rulesSql(rows.filter(r => r.species_key === 'white-croaker'), {origin: importer.DATASET_ORIGIN}));
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE species_key='white-croaker' AND jurisdiction='california-central' AND status='review'").get().n, 1);
  const pending = await answer({place: 'cayucos-pier', target: 'white croaker'});
  assert.notEqual(pending.result.decision, 'go');
  assert.equal(pending.result.data.rules_checked, '2026-12-11');
  // Other areas' rows confirmed and the Central row gone: none is borrowed.
  sql.exec("DELETE FROM advisor_rules WHERE species_key='white-croaker' AND jurisdiction='california-central';");
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31', reviewed_at='2026-12-04T00:00:00.000Z' WHERE species_key='white-croaker';");
  const other = await answer({place: 'cayucos-pier', target: 'white croaker'});
  assert.notEqual(other.result.decision, 'go');
  assert.equal(other.result.data.rules_checked, null, 'no other area\'s white croaker row is borrowed');
  sql.exec('ROLLBACK TO pending; RELEASE pending');
  // With a confirmed open Central row (a test row, not committed data) the answer is the surfperch one: hard vetoes stand
  // for every fish.
  sql.exec(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,bag_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('test-wc','*','california-central','white-croaker','White croaker',10,'TEST ROW: ten','Test','https://example.org/rules','2026-12-04T00:00:00.000Z','2026-12-31','active','test','2026-12-04T00:00:00Z');`);
  const open = await answer({place: 'cayucos-pier', target: 'white croaker'});
  assert.equal(open.result.data.rules_checked, '2026-12-04', 'the white croaker row');
  assert.deepEqual([open.result.decision, open.result.reasons], [perch.result.decision, perch.result.reasons], 'the same gates as surfperch once its row is confirmed');
  // A closed row (a zero bag): never a go, and the answer names the closure.
  sql.exec("UPDATE advisor_rules SET bag_limit=0 WHERE id='test-wc';");
  const shut = await answer({place: 'cayucos-pier', target: 'white croaker'});
  assert.notEqual(shut.result.decision, 'go');
  assert.match(JSON.stringify(shut.result), /white-croaker closed on 2026-12-10/);
});

test('Fish Brain wave 2 lb: leopard shark and bat ray from a sand beach or a pier only; their own rules keys; no row or a closed row is never a go', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  // Every committed dataset row (not only the pinned replay's): the rows for either key (AGE-915 623b8edb) were checked after
  // the replayed day, so this replay seeds none; they are read in the 'committed rows' test below.
  const rows = importer.datasetRows(Date.parse('2026-12-12T12:00:00Z'));
  assert.ok(rows.filter(r => ['leopard-shark', 'bat-ray'].includes(r.species_key)).every(r => r.reviewed_at.slice(0, 10) > '2026-12-10'));
  sql.exec(importer.rulesSql(rows.filter(r => r.reviewed_at.slice(0, 10) <= '2026-12-10'), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  const PATH = '/api/admin/fish-brain/spot';
  const signedOut = await post(db, PATH, {place: 'cayucos-beach', target: 'leopard shark'}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /shark|ray|cayucos|clam|fish/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text).answers[0];
  };
  const perch = {beach: await answer({place: 'cayucos-beach'}), pier: await answer({place: 'cayucos-pier'})};
  for (const [target, key, eats] of [['leopard shark', 'leopard-shark', /ghost shrimp/], ['bat ray', 'bat-ray', /clams, oysters, shrimp and crabs/]]) {
    // A sand beach and a pier offer it through its own rules key; with no row it is never a go and says what to check.
    const beach = await answer({place: 'cayucos-beach', target}), pier = await answer({place: 'cayucos-pier', target});
    assert.deepEqual([beach.title, beach.changed, beach.request.target, beach.request.species], [`Cayucos sandy shore, ${target} from shore`, ['target'], target, [key]]);
    assert.deepEqual([pier.title, pier.request.species], [`Cayucos Pier, ${target} from the pier`, [key]]);
    for (const a of [beach, pier]) {
      assert.notEqual(a.result.decision, 'go', `${target}: no row`);
      assert.equal(a.result.data.rules_checked, null, `${target}: no row was read`);
      // Read through the rules gate, so a hard veto (the beach's high surf advisory) still comes first; the pier-level
      // "no rule confirmed open" wording is in tests/test_fish_brain_mpa_take.mjs.
      // Its card names no peak months, no light advice and no bait: no season, timing or bait line is made up.
      assert.equal(a.season ?? null, null, `${target}: no source gives peak months`);
      assert.ok(!a.timing, `${target}: no tide and light advice to apply`);
      assert.equal(a.how ?? null, null, `${target}: no bait is named`);
      assert.deepEqual([a.diet.fish, a.diet.measured], [target, []]);
      assert.match(a.diet.not_measured.said, eats);
    }
    // The week for the same place takes the same fish; a place that does not offer it is refused.
    const week = await post(db, '/api/admin/fish-brain/week', {place: 'cayucos-pier', target}, {owner: ADMIN});
    assert.equal(week.status, 200, week.text);
    assert.equal(week.cache, 'private, no-store');
    assert.match(week.text, new RegExp(target));
    assert.equal((await post(db, '/api/admin/fish-brain/week', {place: 'estero-bluffs', target}, {owner: ADMIN})).status, 400);
    // Not from rock, gravel, a jetty or a breakwater, and never by its key or another spelling: refused, not guessed.
    for (const [place, t] of [['estero-bluffs', target], ['morro-bay-north-jetty', target], ['port-san-luis-breakwater', target], ['port-san-luis-launch', target],
      ['cayucos-pier', key], ['cayucos-pier', target.toUpperCase()], ['cayucos-pier', target.split(' ')[1]]]) {
      const r = await post(db, PATH, {place, target: t}, {owner: ADMIN});
      assert.equal(r.status, 400, `${place} ${t}`);
      if (place !== 'cayucos-pier') assert.doesNotMatch(JSON.parse(r.text).error, new RegExp(target), `${place}: not offered`);
    }
    // With a confirmed open Central row (a test row, not committed data) the answer has the surfperch one's gates: hard
    // vetoes stand for every fish.
    sql.exec('SAVEPOINT open');
    sql.exec(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,bag_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
      VALUES('test-lb','*','california-central','${key}','${target}',3,'TEST ROW','Test','https://example.org/rules','2026-12-04T00:00:00.000Z','2026-12-31','active','test','2026-12-04T00:00:00Z');`);
    for (const [place, base] of [['cayucos-beach', perch.beach], ['cayucos-pier', perch.pier]]) {
      const open = await answer({place, target});
      assert.equal(open.result.data.rules_checked, '2026-12-04', `${target} at ${place}: its own row`);
      assert.deepEqual([open.result.decision, open.result.reasons], [base.result.decision, base.result.reasons], `${target} at ${place}: the surfperch gates`);
    }
    // A closed row (a zero bag): never a go, and the answer names the closure.
    sql.exec("UPDATE advisor_rules SET bag_limit=0 WHERE id='test-lb';");
    const shut = await answer({place: 'cayucos-pier', target});
    assert.notEqual(shut.result.decision, 'go');
    assert.match(JSON.stringify(shut.result), new RegExp(`${key} closed on 2026-12-10`));
    // Another area's open row is never borrowed.
    sql.exec("UPDATE advisor_rules SET bag_limit=3, jurisdiction='california-southern' WHERE id='test-lb';");
    const other = await answer({place: 'cayucos-pier', target});
    assert.notEqual(other.result.decision, 'go');
    assert.equal(other.result.data.rules_checked, null, `no other area's ${target} row is borrowed`);
    sql.exec('ROLLBACK TO open; RELEASE open');
  }
});

test('Fish Brain wave 2 mp: monkeyface prickleback from rock, a jetty or a breakwater only; its own rules key; no row or a closed row is never a go', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  // Every committed dataset row (not only the pinned replay's): the key's rows (AGE-915 8c318a9d) were checked after the
  // replayed day, so this replay seeds none; they are read in the 'committed rows' test below.
  const rows = importer.datasetRows(Date.parse('2026-12-12T12:00:00Z'));
  assert.ok(rows.filter(r => r.species_key === 'monkeyface-prickleback').every(r => r.reviewed_at.slice(0, 10) > '2026-12-10'));
  sql.exec(importer.rulesSql(rows.filter(r => r.reviewed_at.slice(0, 10) <= '2026-12-10'), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  const PATH = '/api/admin/fish-brain/spot', target = 'monkeyface prickleback', key = 'monkeyface-prickleback';
  const signedOut = await post(db, PATH, {place: 'estero-bluffs', target}, {});
  assert.ok([401, 403, 404].includes(signedOut.status), `signed out: ${signedOut.status}`);
  assert.doesNotMatch(signedOut.text, /monkeyface|prickleback|estero|seaweed|fish/i);
  const answer = async (data) => {
    const r = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(r.status, 200, `${JSON.stringify(data)}: ${r.text}`);
    assert.equal(r.cache, 'private, no-store');
    return JSON.parse(r.text).answers[0];
  };
  // A rocky shore (shore mode) and a breakwater (pier mode), both outside the Morro Bay SMRMA.
  const places = [['estero-bluffs', /, monkeyface prickleback from shore$/], ['port-san-luis-breakwater', /, monkeyface prickleback from the breakwater$/]];
  const perch = {};
  for (const [place] of places) perch[place] = await answer({place});
  for (const [place, title] of places) {
    const a = await answer({place, target});
    assert.match(a.title, title);
    assert.deepEqual([a.changed, a.request.target, a.request.species], [['target'], target, [key]]);
    assert.notEqual(a.result.decision, 'go', `${place}: no row`);
    assert.equal(a.result.data.rules_checked, null, `${place}: no row was read`);
    // Its card names no peak months, no light advice and no bait: no season, timing or bait line is made up. Its tide words
    // (a flooding tide, tracking not catch) are not applied without light advice.
    assert.equal(a.season ?? null, null, `${place}: no source gives peak months`);
    assert.ok(!a.timing, `${place}: no tide and light advice to apply`);
    assert.equal(a.how ?? null, null, `${place}: no bait is named`);
    assert.deepEqual([a.diet.fish, a.diet.measured], [target, []]);
    assert.match(a.diet.not_measured.said, /Ulva, Porphyra, Mazzaella, Microcladia and Mastocarpus/);
  }
  // The week for the same place takes the same fish; a place that does not offer it is refused.
  const week = await post(db, '/api/admin/fish-brain/week', {place: 'port-san-luis-breakwater', target}, {owner: ADMIN});
  assert.equal(week.status, 200, week.text);
  assert.equal(week.cache, 'private, no-store');
  assert.match(week.text, /monkeyface prickleback/);
  assert.equal((await post(db, '/api/admin/fish-brain/week', {place: 'cayucos-beach', target}, {owner: ADMIN})).status, 400);
  // Not from a sand beach, a plain pier or a launch, and never by its key, another spelling or a nickname: refused, not guessed.
  for (const [place, t] of [['cayucos-beach', target], ['cayucos-pier', target], ['port-san-luis-launch', target],
    ['estero-bluffs', key], ['estero-bluffs', target.toUpperCase()], ['estero-bluffs', 'monkeyface eel'], ['estero-bluffs', 'prickleback']]) {
    const r = await post(db, PATH, {place, target: t}, {owner: ADMIN});
    assert.equal(r.status, 400, `${place} ${t}`);
    if (place !== 'estero-bluffs') assert.doesNotMatch(JSON.parse(r.text).error, /monkeyface/, `${place}: not offered`);
  }
  // With a confirmed open Central row (a test row, not committed data) the answer has the surfperch one's gates: hard
  // vetoes stand for every fish.
  sql.exec('SAVEPOINT open');
  sql.exec(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,bag_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('test-mp','*','california-central','${key}','${target}',10,'TEST ROW','Test','https://example.org/rules','2026-12-04T00:00:00.000Z','2026-12-31','active','test','2026-12-04T00:00:00Z');`);
  for (const [place] of places) {
    const open = await answer({place, target});
    assert.equal(open.result.data.rules_checked, '2026-12-04', `${place}: its own row`);
    assert.deepEqual([open.result.decision, open.result.reasons], [perch[place].result.decision, perch[place].result.reasons], `${place}: the surfperch gates`);
  }
  // A closed row (a zero bag): never a go, and the answer names the closure.
  sql.exec("UPDATE advisor_rules SET bag_limit=0 WHERE id='test-mp';");
  const shut = await answer({place: 'port-san-luis-breakwater', target});
  assert.notEqual(shut.result.decision, 'go');
  assert.match(JSON.stringify(shut.result), /monkeyface-prickleback closed on 2026-12-10/);
  // Another area's open row is never borrowed.
  sql.exec("UPDATE advisor_rules SET bag_limit=10, jurisdiction='california-southern' WHERE id='test-mp';");
  const other = await answer({place: 'port-san-luis-breakwater', target});
  assert.notEqual(other.result.decision, 'go');
  assert.equal(other.result.data.rules_checked, null, 'no other area\'s row is borrowed');
  sql.exec('ROLLBACK TO open; RELEASE open');
});

test('AGE-915 623b8edb + 8c318a9d: the committed leopard shark, bat ray and monkeyface prickleback rows arrive in review; once G approves them each answer reads its own area\'s row', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-14T12:00:00Z'))));
  const rows = importer.datasetRows(Date.parse('2026-12-14T12:00:00Z'));
  const asks = [['cayucos-pier', 'leopard shark', 'leopard-shark', 3], ['cayucos-beach', 'bat ray', 'bat-ray', 10],
    ['port-san-luis-breakwater', 'monkeyface prickleback', 'monkeyface-prickleback', 10]];
  for (const [, , key, bag] of asks) {
    const own = rows.filter(r => r.species_key === key);
    assert.deepEqual(own.map(r => r.jurisdiction).sort(), ['california-central', 'california-mendocino', 'california-northern', 'california-san-francisco', 'california-southern'], key);
    assert.ok(own.every(r => r.status === 'review' && r.bag_limit === bag && r.season_open === null && r.season_close === null), key);
  }
  sql.exec(importer.rulesSql(rows, {origin: importer.DATASET_ORIGIN}));
  const answer = async (place, target) => {
    const r = await post(db, '/api/admin/fish-brain/spot', target ? {place, target} : {place}, {owner: ADMIN});
    assert.equal(r.status, 200, `${place} ${target}: ${r.text}`);
    return JSON.parse(r.text).answers[0];
  };
  // In review (not yet approved by G): every way of fishing reads double-check on the day (never open), so never a go.
  const {spotRules} = await import('../server/advisor/fish-brain-spot-card.ts');
  const NOW = Date.parse('2026-12-10T18:00:00Z');
  const legal = async () => (await spotRules(db, NOW)).filter(r => asks.some(a => a[2] === r.species));
  for (const r of await legal()) assert.deepEqual([r.checked, r.closed, r.double_check], ['2026-12-14', undefined, ['2026-12-10']], `${r.species} ${r.mode}`);
  for (const [place, target] of asks) assert.notEqual((await answer(place, target)).result.decision, 'go', target);
  // Approved in the Central area only. #4545 RETURN: the rows were checked on Dec 14, after the pinned Dec 10 replay, so on
  // that replay they are still no evidence: double-check for every way, never a go.
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  const before = await legal();
  assert.equal(before.length, asks.length * new Set(before.map(r => r.mode)).size);
  for (const r of before) assert.deepEqual([r.checked, r.closed, r.double_check], ['2026-12-14', undefined, ['2026-12-10']], `${r.species} ${r.mode}`);
  for (const [place, target] of asks) assert.notEqual((await answer(place, target)).result.decision, 'go', target);
  // On the served replay (the morning re-freeze, dated on or after the check): open for every way while it is a 2026 day
  // (the rows are "2026 only."; a 2027 day reads double-check), each fish reads its own row and gets the same gates as the
  // place's surfperch answer.
  const {useReplay} = await import('../server/advisor/fish-brain-week.ts');
  const {replay1210} = await import('./_fish_brain_replay.mjs');
  const served = Object.fromEntries(['day', 'week', 'surf', 'beach-alerts', 'tides'].map(n => [n.replace('-', '_'), read(`../catalog/advisor/fish-brain-${n}.json`)]));
  const day = served.day.date;
  assert.ok(day >= '2026-12-14', `the served replay ${day} is on or after the check`);
  useReplay(served);
  try {
    const now = await legal();
    assert.equal(now.length, asks.length * new Set(now.map(r => r.mode)).size);
    const open = day.startsWith('2026-');
    for (const r of now) assert.deepEqual([r.checked, r.closed, r.double_check], ['2026-12-14', undefined, open ? undefined : [day]], `${r.species} ${r.mode}`);
    for (const [place, target] of asks) {
      const [a, perch] = [await answer(place, target), await answer(place)];
      assert.equal(a.result.data.rules_checked, '2026-12-14', `${target}: its own committed row`);
      if (open) assert.deepEqual([a.result.decision, a.result.reasons], [perch.result.decision, perch.result.reasons], `${target}: the surfperch gates`);
      else assert.notEqual(a.result.decision, 'go', target);
    }
  } finally { useReplay(replay1210()); }
});

// Wave 2 cp (AGE-2378; DESIGN-BRAIN "Compare beaches I can reach"): the compare answers a POST from the signed-in admin only,
// never shared-cacheable; signed out or not an admin it reveals no field. Each place's answer is the one the spot POST gives
// it alone; a bad body is refused with its reason; GET is not a route; closed with the admin.
test('Fish Brain wave 2 cp: the compare answers the admin only, private and no-store, each place as alone', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  const PATH = '/api/admin/fish-brain/compare';
  const ask = {places: ['cayucos-beach', 'harford-pier-port-san-luis', 'morro-strand'], target: 'surfperch', max_gust_kt: 18};
  for (const [who, owner] of [['signed out', undefined], ['signed in, not an admin', ANGLER]]) {
    const r = await post(db, PATH, ask, {owner});
    assert.ok([401, 403, 404].includes(r.status), `${who}: ${r.status}`);
    assert.doesNotMatch(r.text, /cp-compare|headline|harford|surfperch|early, unproven/i, who);
    assert.match(r.cache ?? '', /no-store/, who);
  }
  const r = await post(db, PATH, ask, {owner: ADMIN});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.cache, 'private, no-store');
  const card = JSON.parse(r.text);
  assert.deepEqual([card.label, card.compare.recipe, card.compare.asked, card.answers.map(a => a.id)], ['early, unproven', 'cp-compare-v1', 3, ask.places]);
  for (const [i, place] of ask.places.entries()) {
    const alone = JSON.parse((await post(db, '/api/admin/fish-brain/spot', {place, target: 'surfperch', ...(place.endsWith('pier-port-san-luis') ? {max_gust_kt: 18} : {})}, {owner: ADMIN})).text).answers[0];
    assert.deepEqual([card.answers[i].request, card.answers[i].result, card.answers[i].changed], [alone.request, alone.result, alone.changed], place);
  }
  // The pinned day: the High Surf Advisory skips both beaches and no surfperch row is confirmed for the pier, so no place is named.
  assert.equal(card.compare.best, null);
  assert.match(card.compare.headline, /^No go at any of your 3 places on 2026-12-10/);
  assert.deepEqual(card.compare.notes.slice(1), ['Your gust limit applies to Harford Pier, Port San Luis only.']);
  for (const [data, why] of [[{places: ['cayucos-beach']}, 'places: 2 to 6 beaches or piers'], [{places: ['cayucos-beach', 'port-san-luis-launch']}, 'places: port-san-luis-launch is a launch, not a beach or pier'],
    [{...ask, colour: 'red'}, 'unknown field'], [{...ask, max_gust_kt: 99}, 'max_gust_kt: 1-60 kt']]) {
    const bad = await post(db, PATH, data, {owner: ADMIN});
    assert.equal(bad.status, 400, `${JSON.stringify(data)}: ${bad.text}`);
    assert.equal(JSON.parse(bad.text).error, why);
  }
  assert.equal((await get(db, PATH, {owner: ADMIN})).status, 404, 'POST only');
  assert.equal((await post(db, PATH, ask, {owner: ADMIN, extra: {}})).status, 404, 'closed with the admin');
});
