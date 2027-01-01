import assert from 'node:assert/strict';
import test from 'node:test';
import {advisorDatabase} from './_advisor_d1.mjs';

// Synthetic rule rows below are scoped to these two ports; no network, media,
// model, or contact data is available to the tool.
globalThis.REGIONS = {
  'morro-bay': {jurisdiction_id: 'california-central'},
  'monterey-point-sur': {jurisdiction_id: 'california-central'},
};
globalThis.DEPLOYMENT = {allowed_origins: [], public_origin: 'https://example.invalid'};
globalThis.fetch = () => assert.fail('name_fish must not call any provider');
const {nameFish} = await import('../server/advisor/tools/name_fish.ts');
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const {resolveLinks} = await import('../server/advisor/links.ts');
const {TOOLS, TOOL_BY_NAME, dispatchTool, toolsForRole} = await import('../server/advisor/tools/index.ts');

const now = Date.parse('2026-10-03T17:00:00Z');
const fish = (species_key, confidence) => ({species_key, confidence});
const port = 'Morro Bay';
const readForbidden = {prepare: () => assert.fail('must not read the database')};
const ask = async (candidates, input = {}, db = readForbidden, language = 'en') => {
  const out = await nameFish.run({candidates, ...input}, {
    db, now, language, contact: {home_port: 'morro-bay'}, settings: {regionDefault: 'morro-bay'},
  });
  assert.deepEqual(Object.keys(out), ['result'], 'no actions to store or send');
  const json = JSON.stringify(out.result);
  assert.ok(json.length < TOOL_RESULT_MAX, 'engine must not cut mid-JSON');
  assert.deepEqual(JSON.parse(json), out.result);
  return out.result;
};

function fixture(t, {source = 'Morro fixture'} = {}) {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  const insert = sql.prepare(`INSERT INTO advisor_rules
    (id,region,jurisdiction,species_key,species_label,bag_limit,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES(?,?,'california-central',?,?,?,?,?,?,?,'active','fixture','2026-09-30')`);
  insert.run('morro', 'morro-bay', 'vermilion', 'Vermilion rockfish', 2, source, 'https://example.invalid/central', '2026-09-30', '2026-12-31');
  insert.run('monterey', 'monterey-point-sur', 'vermilion', 'Vermilion rockfish', 1, 'Monterey fixture', 'https://example.invalid/monterey', '2026-09-01', '2026-09-29');
  insert.run('yelloweye', '*', 'yelloweye', 'Yelloweye rockfish', 0, 'Release fixture', 'https://example.invalid/release', '2026-09-30', '2026-12-31');
  sql.exec('PRAGMA query_only=ON');
  assert.throws(() => sql.exec('UPDATE advisor_rules SET bag_limit=8 WHERE 0'), /readonly/);
  return db;
}

test('English and Spanish wording uses the existing thresholds and caution', async t => {
  const db = fixture(t);
  for (const [confidence, band, en, es] of [
    [0.85, 'high', /^That's a vermilion rockfish\./, /^Es un colorado\./],
    [0.84, 'medium', /^Looks like a vermilion rockfish, but I'm not certain\./, /^Parece un colorado, pero no estoy seguro\./],
    [0.6, 'medium', /^Looks like a vermilion rockfish, but I'm not certain\./, /^Parece un colorado, pero no estoy seguro\./],
    [0.59, 'ask', /^Not sure from this one\..*side-on shot with the fins spread\?$/, /^No estoy seguro con esta\..*foto de lado con las aletas abiertas\?$/],
  ]) {
    for (const [language, wording] of [['en', en], ['es', es]]) {
      const out = await ask([fish('vermilion', confidence)], {port}, db, language);
      assert.equal(out.band, band);
      assert.match(out.reply, wording);
    }
  }
  const requested = await ask([fish('vermilion', 1)], {port, needs_better_photo: true, reason: 'blurry'});
  assert.equal(requested.band, 'ask');
  assert.equal(requested.reason, 'blurry');
  assert.match(requested.reply, /It's blurry/);
  const given = await ask([{label: 'Sunfish', confidence: 0.9, cues: ['wide body']}], {port});
  assert.match(given.reply, /^That's a sunfish\. Wide body\./);
  const empty = await ask([], {port});
  assert.equal(empty.band, 'ask');
  assert.equal(empty.needs_better_photo, true);
  assert.equal(empty.top, null);
  assert.match(empty.reply, /I can't find a fish in it/);
});

test('an exact name also resolves for a second-candidate release warning at 0.30, not 0.29', async t => {
  const db = fixture(t);
  for (const [language, warning] of [['en', /If it's a yelloweye rockfish, it must be released: use a descending device/],
    ['es', /Si es ojo amarillo, hay que liberarlo: usa un dispositivo de descenso/]]) {
    for (const bandConfidence of [0.7, 0.55]) {
      const at = confidence => ask([{label: 'Yelloweye rockfish', confidence}, fish('vermilion', bandConfidence)], {port}, db, language);
      const hit = await at(0.3);
      assert.equal(hit.top.species_key, 'vermilion', 'parser sorts by confidence');
      assert.equal(hit.second.species_key, 'yelloweye');
      if (bandConfidence === 0.7) {
        assert.match(hit.reply, /could be|podría ser/);
        assert.equal(hit.second_rules.bag_limit, 0);
      }
      assert.deepEqual(hit.must_release, ['yelloweye']);
      assert.match(hit.reply, warning);
      const below = await at(0.29);
      assert.deepEqual(below.must_release, []);
      assert.doesNotMatch(below.reply, warning);
    }
  }
});

test('one fish, two ports: only the matching row, with source date and stale flag', async t => {
  const db = fixture(t);
  const query = port => ask([fish('vermilion', 0.85)], {port}, db);
  const morro = await query(port);
  const monterey = await query('monterey');
  const fields = ({rules}) => [rules.bag_limit, rules.source_name, rules.source_url, rules.checked, rules.stale];
  assert.deepEqual(fields(morro), [2, 'Morro fixture', 'https://example.invalid/central', '2026-09-30', false]);
  assert.match(morro.reply, /Morro fixture, checked Sep 30\): bag 2/);
  assert.deepEqual(fields(monterey), [1, 'Monterey fixture', 'https://example.invalid/monterey', '2026-09-01', true]);
  assert.match(monterey.reply, /Monterey fixture, checked Sep 1\): this rule is due for review/);
  assert.doesNotMatch(monterey.reply, /bag \d|Morro fixture/);
  assert.equal(monterey.rules_link, '{{link:rules:vermilion}}');
});

test('without a port no rule lookup runs, not even for the configured home or default', async () => {
  for (const [language, harbor] of [['en', /which harbor/], ['es', /en qué puerto/]]) {
    for (const confidence of [0.85, 0.59]) {
      const out = await ask([fish('vermilion', confidence), fish('yelloweye', 0.3)], {}, readForbidden, language);
      assert.equal(out.harbor_missing, true);
      assert.equal(out.rules, null);
      assert.equal(out.second_rules, null);
      assert.deepEqual(out.must_release, ['yelloweye']);
      assert.match(out.reply, harbor);
      assert.match(out.reply, /CDFW[^{}]*\{\{link:rules\}\}$/);
      assert.doesNotMatch(out.reply, /Morro Bay|\d|\{\{link:rules:/);
      assert.equal(out.rules_link, '{{link:rules}}');
      const {links} = resolveLinks(out.reply, {publicBase: 'https://example.invalid', openPages: 'all'});
      assert.deepEqual(links, ['https://wildlife.ca.gov/Fishing/Ocean']);
    }
  }
  for (const port of ['made-up harbor', 'not Morro Bay', 'morro\u200b-bay', null]) {
    await assert.rejects(ask([fish('vermilion', 0.9)], {port}), /unknown port/);
  }
});

test('bad candidates fail before parsing could clamp, truncate, or convert an unknown key to a label', async () => {
  const good = fish('vermilion', 0.85);
  assert.equal((await ask([good, good, good])).band, 'high');
  for (const candidates of [
    [{...good, species_key: 'made-up-fish', label: 'Vermilion rockfish'}],
    [{...good, species_key: 'vermilion\u0000'}],
    ...[-0.01, 1.01, NaN, Infinity, '0.9'].map(n => [fish('vermilion', n)]),
    [good, good, good, good],
    [{...good, label: 'vermi\u200blion'}], [{...good, cues: ['red\u202e body']}],
    [{...good, cues: ['red\u034f body']}], [{...good, cues: ['{{link:rules:lingcod}}']}],
    [{confidence: 0.9}],
  ]) await assert.rejects(ask(candidates, {port}), /invalid fish|unknown species key/);
  await assert.rejects(ask([good], {port, reason: 'constructor'}), /invalid fish observations/);
});

test('oversized row falls back to an intact ask reply without losing the release warning', async t => {
  const db = fixture(t, {source: 'x'.repeat(TOOL_RESULT_MAX)});
  const out = await ask([fish('vermilion', 0.85), fish('yelloweye', 0.3)], {port}, db);
  assert.equal(out.band, 'ask');
  assert.equal(out.rules, null);
  assert.deepEqual(out.must_release, ['yelloweye']);
  assert.match(out.reply, /must be released/);
});

test('the existing registry and role tool lists do not offer or dispatch name_fish', async () => {
  assert.equal(TOOLS.some(tool => tool.name === nameFish.name), false);
  assert.equal(TOOL_BY_NAME.has(nameFish.name), false);
  assert.equal(TOOL_BY_NAME.get('identify_fish').name, 'identify_fish');
  for (const contact of [{role: 'angler', web_session: 'fixture'}, {role: 'angler'}, {role: 'crew'}, {role: 'skipper'}]) {
    assert.deepEqual(await dispatchTool(nameFish.name, {}, {}, toolsForRole(contact)), {isError: true, result: {error: 'unknown tool'}});
  }
});
