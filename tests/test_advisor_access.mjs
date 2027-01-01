import assert from 'node:assert/strict';
import test from 'node:test';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {launchCatalog, portAccessCatalog, publicPiers} from '../server/advisor/data/catalog.ts';
import placeData from '../server/place-data.ts';
import {PORT_PLAN_COPY} from '../web/advisor/port-plan-copy.ts';

const NOW = Date.parse('2027-01-01T17:00:00Z');
const iso = at => new Date(at).toISOString();
globalThis.REGIONS = {};
globalThis.DEPLOYMENT = {allowed_origins: [], public_origin: 'https://example.invalid'};
globalThis.fetch = () => assert.fail('access tests use no network or model provider');
const {publicPlacePage} = await import('../server/places.ts');
const {PORT_IDS} = await import('../server/advisor/links.ts');
const {dispatchTool, toolsForRole} = await import('../server/advisor/tools/index.ts');
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const {runTurn, COMMENT_TOOLS} = await import('../server/advisor/engine.ts');
const contact = {role: 'angler', home_port: 'morro-bay', phone_enc: 'fixture', web_session: null};
const query = (args, language = 'en', now = NOW) =>
  dispatchTool('get_access', args, {now, language, contact}, toolsForRole(contact));
const port = (id, language) => query({topic: 'launch', port: id}, language);
const named = (launch, now) => query({topic: 'launch', launch}, 'en', now);
const license = pier => query({topic: 'license', ...(pier ? {pier} : {})});
const parking = row => row.facts.find(f => f.label === 'Port-page parking and fees');
const assertSource = source => {
  assert.ok(source.name);
  assert.match(source.url, /^https:\/\//);
  assert.match(source.checked, /^\d{4}-\d\d-\d\d$/);
};

test('a Morro Bay port lookup uses public sources and cannot leak text from withheld guides', async () => {
  const {isError, result} = await port('morro-bay');
  assert.equal(isError, false);
  assert.deepEqual(result.launches.map(p => [p.id, p.kind]), [['morro-bay-public-launch', 'ramp']]);
  const [ramp] = result.launches;
  const publicRamp = launchCatalog.launch_points.find(p => p.id === ramp.id);
  assert.equal(ramp.facts.find(f => f.label === 'Phone').text, publicRamp.phone);
  assert.equal(ramp.facts.find(f => f.label === 'Operator').text, publicRamp.operator);
  assert.equal(ramp.facts.find(f => f.label === 'Trailer spaces').text, String(publicRamp.trailer_parking));
  assert.equal(parking(ramp).text, PORT_PLAN_COPY.en.parking['free-launch']);
  assert.equal(parking((await port('morro-bay', 'es')).result.launches[0]).text, PORT_PLAN_COPY.es.parking['free-launch']);
  assert.match(result.note, /Unlisted prices, opening hours and other details are unknown/);
  const allResults = JSON.stringify(await Promise.all([...PORT_IDS].map(id => port(id))));
  for (const guide of placeData.pages.filter(p => !publicPlacePage(p.id))) {
    assert.ok(!allResults.includes(guide.answer), `withheld guide answer must not appear: ${guide.id}`);
  }
  assert.doesNotMatch(JSON.stringify(result), /\$12|\$5|24 hours|Port San Luis|Olde Port Beach/);
  assert.equal((await named('Embarcadero')).result.launches[0].id, ramp.id);
});

test('withheld guide text cannot influence port, named launch or license results in either language', async () => {
  const withheld = placeData.pages.filter(p => !publicPlacePage(p.id));
  assert.ok(withheld.some(p => p.id === 'morro-bay-launch-ramp' && p.facts.some(([label]) => label === 'Parking')));
  const launchNames = new Set([
    ...launchCatalog.launch_points.flatMap(p => [p.id, p.name]),
    ...Object.values(portAccessCatalog.ports).map(p => p.launch.name),
    ...placeData.pages.flatMap(p => [p.id, p.name]),
  ]);
  const inputs = [
    ...[...PORT_IDS].map(port => ({topic: 'launch', port})),
    ...[...launchNames].map(launch => ({topic: 'launch', launch})),
    {topic: 'license'},
    ...placeData.pages.filter(p => p.kind === 'pier').flatMap(p => [p.id, p.name].map(pier => ({topic: 'license', pier}))),
  ];
  const readBothLanguages = () => Promise.all(['en', 'es'].flatMap(language => inputs.map(async input =>
    JSON.stringify(await query(input, language)))));
  const originals = withheld.map(guide => ({...guide}));
  const baseline = await readBothLanguages();
  try {
    // Change only the withheld copy in memory. Shared names, numbers and words may still come
    // from DBW, port-page copy or a served guide; they must not depend on the withheld records.
    for (const [i, guide] of withheld.entries()) {
      const marker = `withheld-test-${i}`;
      Object.assign(guide, {name: `${marker}-name`, title: `${marker}-title`, description: `${marker}-description`,
        answer: `${marker}-answer`, facts: guide.facts.map(([label, , source], j) => [label, `${marker}-fact-${j}`, source]),
        qa: guide.qa.map(([, , source], j) => [`${marker}-question-${j}`, `${marker}-reply-${j}`, source]),
        ...(guide.water ? {water: {...guide.water, words: `${marker}-notice`, link: `${marker}-link`}} : {})});
    }
    const changed = await readBothLanguages();
    for (const [i, result] of changed.entries()) {
      const input = inputs[i % inputs.length];
      const label = `${i < inputs.length ? 'en' : 'es'} ${input.topic} query ${i % inputs.length}`;
      assert.ok(result === baseline[i], `withheld guide changed ${label}`);
    }
  } finally {
    for (const [i, guide] of withheld.entries()) Object.assign(guide, originals[i]);
  }
});

test('known alternatives stay in the correct harbor and unknown inputs do not fall back to a home port', async () => {
  assert.equal(COMMENT_TOOLS.has('get_access'), false);
  for (const args of [{}, {topic: 'launch', port: 'unknown morro-bay'}, {topic: 'launch', port: 'constructor'},
    {topic: 'launch', launch: 'unknown morro-bay'}, {topic: 'launch', launch: 'morro-bay-ramp'},
    {topic: 'launch', launch: 'morro-bay-launch-ramp'},
    {topic: 'launch', port: 'morro-bay', launch: 'Olde Port Beach'}]) {
    const out = await query(args);
    assert.equal(out.isError, true);
    assert.deepEqual(Object.keys(out.result), ['error']);
  }
  const {launches} = (await port('port-san-luis')).result;
  assert.deepEqual(launches.map(p => p.kind).sort(), ['beach', 'hoist', 'ramp']);
  assert.equal(parking(launches.find(p => p.kind === 'beach')).text, PORT_PLAN_COPY.en.parking.beach);
  assert.ok(launches.filter(p => p.kind !== 'beach').every(p => !parking(p)));
  assert.deepEqual((await port('pillar-point')).result.launches.map(p => p.id), ['pillar-point-launch-ramp']);
  assert.equal((await named('Oyster Point Marina boat launch')).result.launches[0].id, 'oyster-point-ramp');
  assert.equal((await named('channel-islands-harbor-ramp')).result.launches[0].id, 'channel-islands-harbor-ramp');
  assert.deepEqual((await port('ventura')).result.launches.map(p => p.id), ['ventura-harbor-ramp']);
});

test('a known port with a missing source does not inherit another port’s places or prices', async () => {
  const id = 'crescent-city', ports = portAccessCatalog.ports, original = ports[id];
  try {
    delete ports[id];
    const {isError, result} = await port(id);
    assert.equal(isError, false);
    assert.equal(result.port, id);
    assert.deepEqual(result.launches, []);
    assert.equal(result.omitted_places, 0);
    assert.match(result.availability, /^Unknown:/);
  } finally { ports[id] = original; }
});

test('fees and listed hours come from the public guide as worded on the query date', async () => {
  const after = Date.parse('2027-07-01T07:00:00Z');
  const {launches: [before]} = (await named('pillar-point-launch-ramp', after - 1)).result;
  const {launches: [later]} = (await named('pillar-point-launch-ramp', after)).result;
  const fee = row => row.facts.find(f => f.label === 'Launch fee');
  assert.match(fee(before).text, /\$21 per launch/);
  assert.doesNotMatch(fee(before).text, /check the current fees/);
  assert.match(fee(later).text, /through June 2027; check the current fees/);
  assert.match(later.facts.find(f => f.label === 'Dated fee details').text, /It cost \$21.*check the current fee/);
  assert.match(later.facts.find(f => f.label === 'Normal access').text, /lists 24-hour access; confirm current ramp access/);
  assertSource(fee(later).source);
});

function assertPublicPierRule({license_required, qualifying_public_pier_only, open_fishing_sections_only, rules_still_apply}) {
  assert.equal(license_required, false);
  assert.equal(qualifying_public_pier_only, true);
  assert.equal(open_fishing_sections_only, true);
  assert.deepEqual(rules_still_apply, ['size', 'bag', 'gear']);
}

test('CDFW license facts are dated; a named exemption requires a served guide, not the pier list', async () => {
  const {result} = await license();
  assert.equal(result.license.required_from_age, 16);
  assertPublicPierRule(result.public_pier_rule);
  const {source: enhancementSource, ...enhancement} = result.ocean_enhancement;
  assert.deepEqual(enhancement, {waters: 'ocean', south_of: 'Point Arguello', required_with: 'annual', not_required_with: ['one-day', 'two-day']});
  assert.deepEqual(enhancementSource, result.license.source);
  assert.equal(result.license_price.status, 'unknown');
  assert.equal(result.license_price.source.url, 'https://wildlife.ca.gov/Licensing/Fishing');
  for (const {source} of Object.values(result)) {
    assert.match(source.name, /CDFW/);
    assertSource(source);
  }
  const supported = (await license('Morro Bay North T-Pier')).result.named_pier;
  assert.equal(supported.guide, '/places/morro-bay-north-t-pier');
  assert.equal(supported.exemption, 'open_fishing_sections_only');
  assert.equal(supported.verify_current_access_with_operator, true);
  assert.deepEqual(supported.source, result.public_pier_rule.source);
  assert.match(JSON.stringify(publicPiers), /Santa Monica Pier/);
  for (const pier of ['Santa Monica Pier', 'Cayucos Pier', 'Unrecorded Pier']) {
    const {named_pier: unsupported, public_pier_rule: general} = (await license(pier)).result;
    assert.equal(general, undefined);
    assert.equal(unsupported.guide, undefined);
    assert.equal(unsupported.exemption, 'unknown');
    assert.equal(unsupported.reason, 'no_served_guide_confirms_exemption');
    assert.deepEqual(unsupported.source, result.public_pier_rule.source);
  }
});

test('all allowed ports in both languages fit the engine cap as whole, sourced JSON records', async () => {
  for (const id of PORT_IDS) for (const language of ['en', 'es']) {
    const {isError, result} = await port(id, language);
    assert.equal(isError, false, id);
    const json = JSON.stringify(result);
    assert.ok(json.length < TOOL_RESULT_MAX, `${id} ${language}: ${json.length}`);
    assert.deepEqual(JSON.parse(json), result);
    assert.ok(result.launches.length, id);
    for (const ramp of result.launches) {
      assertSource(ramp.source);
      for (const fact of ramp.facts) assertSource(fact.source);
    }
  }
  const rows = launchCatalog.launch_points;
  const baseline = rows.length;
  const first = rows[0];
  try {
    rows.push(...Array.from({length: 12}, (_, i) => ({...first, id: `fixture-${i}`, name: `Ramp ${i}`, address: 'A'.repeat(400)})));
    const {result} = await port('morro-bay');
    assert.ok(result.omitted_places > 0);
    assert.equal(result.launches.length + result.omitted_places, 13);
    const json = JSON.stringify(result);
    assert.ok(json.length < TOOL_RESULT_MAX);
    assert.deepEqual(JSON.parse(json), result);
    assert.ok(result.launches.slice(1).every(ramp => ramp.facts.find(f => f.label === 'Address').text === 'A'.repeat(400)));
  } finally { rows.splice(baseline); }
});

for (const [language, question, input, expected] of [
  ['en', 'Where can I launch my boat in Morro Bay and what does it cost?', {topic: 'launch', port: 'morro-bay'}, /No launch fee/],
  ['en', 'Do I need a license to fish from the pier?', {topic: 'license'}, /qualifying public pier/],
  ['es', '¿Dónde puedo botar mi lancha en Morro Bay y cuánto cuesta?', {topic: 'launch', port: 'morro-bay'}, /Rampa gratuita/],
]) {
  test(`offline scripted engine turn: ${question}`, {skip: sqliteUnavailable || false}, async () => {
    const {db, sql} = advisorDatabase();
    const channel = 'imessage', who = {...contact, id: 'fixture-contact', channel, language, status: 'active', terms_agreed_at: iso(NOW)};
    try {
      sql.prepare("INSERT INTO advisor_contacts(id, channel, role, language, status, last_seen_at, created_at, updated_at) VALUES(?,?,'angler',?,'active',?,?,?)")
        .run(who.id, channel, language, iso(NOW), iso(NOW), iso(NOW));
      sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,provider_id,body,status,created_at) VALUES(?,?,'in',?,?,?,'done',?)")
        .run('prior', who.id, channel, 'fixture-prior', 'Hello', iso(NOW - 3600000));
      const message = {id: 'fixture-in', contact_id: who.id, channel, direction: 'in', body: question, created_at: iso(NOW)};
      let rounds = 0, reply;
      const fetcher = async (_url, init) => {
        const req = JSON.parse(init.body);
        const tool = req.tools.find(t => t.name === 'get_access');
        assert.match(tool.description, /source for who needs a license \(not get_rules\); never give a license age or price from memory/);
        assert.match(tool.description, /the pier list alone is not confirmation/);
        assert.match(tool.description, /unknown pier exemption or license price, say it is unknown and point to the CDFW source/);
        if (rounds++ === 0) {
          assert.ok(JSON.stringify(req.messages.at(-1)).includes(question));
          return Response.json({stop_reason: 'tool_use', content: [{type: 'tool_use', id: 'access', name: 'get_access', input}]});
        }
        const [block] = req.messages.at(-1).content;
        assert.equal(block.tool_use_id, 'access');
        assert.equal(block.is_error, undefined);
        assert.equal(req.messages.at(-1).content.length, 1, 'no other tool was needed');
        const result = JSON.parse(block.content);
        let fact;
        if (input.topic === 'license') {
          const rule = result.public_pier_rule;
          assertPublicPierRule(rule);
          fact = {source: rule.source, text: 'No license is required on parts of a qualifying public pier that are open for fishing. Size, bag and gear rules still apply.'};
        } else {
          fact = parking(result.launches[0]);
        }
        assert.match(fact.text, expected);
        assertSource(fact.source);
        reply = `${fact.text} ${fact.source.name} (${fact.source.checked}).`;
        return Response.json({stop_reason: 'end_turn', content: [{type: 'text', text: reply}]});
      };
      const out = await runTurn({env: {DB: db, TEXT_ADVISOR_ENABLED: 'true', ANTHROPIC_API_KEY: 'offline-test'},
        contact: who, message, now: NOW, deps: {clock: () => NOW, fetcher}});
      assert.equal(rounds, 2);
      assert.equal(out.intent, 'access');
      assert.deepEqual(out.actions.filter(a => a.type === 'send_text').map(a => a.text), [reply]);
    } finally { sql.close(); }
  });
}
