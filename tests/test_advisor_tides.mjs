import assert from 'node:assert/strict';
import test from 'node:test';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const TZ = 'America/Los_Angeles';
const NOW = Date.parse('2027-03-13T16:00:00Z');
const DAY = '2027-03-14';
const iso = at => new Date(at).toISOString();
const morro = {tide: '9412110', tide_name: 'Port San Luis'};
const la = {tide: '9410660', tide_name: 'Los Angeles'};
const sd = {tide: '9410170', tide_name: 'San Diego'};
const point = {id: 'palos-verdes', latitude: 33.67, longitude: -118.43, context: 'los-angeles'};
const region = (id, stations, forecast_points, contexts = {}) => ({
  id, stations, forecast_points, contexts, timezone: TZ, status: 'active',
  daily_feed: `fixture:${id}:daily`, intelligence_feed: `fixture:${id}:intel`, marine_zones: {},
});
globalThis.REGIONS = {
  'morro-bay': region('morro-bay', morro, [{id: 'central', latitude: 35.36, longitude: -120.87}]),
  'southern-california': region('southern-california', sd, [point], {'los-angeles': {stations: la}}),
  'santa-monica-palos-verdes': region('santa-monica-palos-verdes', la, [point]),
};
globalThis.DEPLOYMENT = {allowed_origins: [], public_origin: 'https://example.invalid'};
globalThis.fetch = () => assert.fail('These tests use only injected readers and scripted replies');

const {dispatchTool, toolsForRole} = await import('../server/advisor/tools/index.ts');
const {runTurn, COMMENT_TOOLS} = await import('../server/advisor/engine.ts');
const {portWeather} = await import('../server/advisor/pages/port-weather.ts');

function daily(id = 'morro-bay', station = morro.tide) {
  // A bracketing turn before and after the spring-forward day. 09:15Z is
  // 01:15 PST, and 14:11Z is 07:11 PDT. 06:00Z Monday is still Sunday locally.
  const predictions = ['05:30', '09:15', '14:11', '19:50', '25:55', '30:00', '35:40'].map((clock, i) => {
    const [hour, minute] = clock.split(':').map(Number);
    return {time: iso(Date.UTC(2027, 2, 14, hour, minute)), height_ft: i % 2 ? 0.4 : 4.2, type: i % 2 ? 'L' : 'H'};
  });
  return {region_id: id, schema_version: 1, generated_at: iso(NOW), reports: [], health: {},
    catch_probability: null, bite_score: null, sources: {tides: {status: 'ok', kind: 'prediction',
      data_retrieved_at: iso(NOW), station, data: {station, timezone: 'UTC', predictions}}}};
}

const person = {role: 'angler', home_port: 'morro-bay', phone_enc: 'fixture', web_session: null};
const query = (input, feeds, contact = person) =>
  dispatchTool('get_tides', input, {now: NOW, deps: {feeds}, contact, settings: {regionDefault: 'morro-bay'}}, toolsForRole(contact));
const ask = async (fixture, date = DAY) => {
  const {result, isError} = await query({port: 'morro-bay', date}, async () => fixture);
  assert.equal(isError, false);
  return result.days[0];
};
const events = day => day.tide.events.map(e => [e.type, e.local_time, e.zone, e.height_ft]);

test('registry rejects unknown or missing ports before reading any feed', async () => {
  assert.equal(COMMENT_TOOLS.has('get_tides'), false);
  const never = () => assert.fail('unrecognized ports must never read a feed');
  for (const input of [{}, {port: 'made-up-harbor'}, {port: 'unknown morro-bay'}, {port: 'constructor'}]) {
    for (const contact of [person, {...person, home_port: null}]) {
      assert.deepEqual(await query(input, never, contact), {isError: true, result: {error: 'unknown port'}});
    }
  }
});

test('spring-forward day uses the Pacific date and both offsets, with heights and daylight', async () => {
  const day = await ask(daily(), 'domingo');
  assert.deepEqual(day.tide.station, {id: morro.tide, name: morro.tide_name});
  assert.equal(day.tide.retrieved_at, iso(NOW));
  assert.deepEqual(events(day), [
    ['low', '2027-03-14T01:15', 'PST', 0.4],
    ['high', '2027-03-14T07:11', 'PDT', 4.2],
    ['low', '2027-03-14T12:50', 'PDT', 0.4],
    ['high', '2027-03-14T18:55', 'PDT', 4.2],
    ['low', '2027-03-14T23:00', 'PDT', 0.4],
  ]);
  assert.match(day.sunrise.local_time, /^2027-03-14T07:/);
  assert.match(day.sunset.local_time, /^2027-03-14T19:/);
  assert.equal(day.sunrise.zone, 'PDT');
  assert.equal(day.sunset.zone, 'PDT');
});

test('withholds doubtful tides and retains daylight', async () => {
  const good = await ask(daily());
  const cases = [
    ['stale_predictions', (f, t) => { t.data_retrieved_at = iso(NOW - 36 * 3600000); }],
    ['stale_predictions', f => { f.generated_at = iso(NOW - 40 * 3600000); }],
    ['station_mismatch', (f, t) => { t.station = sd.tide; }],
    ['station_mismatch', (f, t) => { t.data.station = sd.tide; }],
    ['implausible_height', (f, t) => { t.data.predictions[2].height_ft = 30; }],
    ['unreadable_predictions', (f, t) => { delete t.data.predictions[2].height_ft; }],
    ['unreadable_predictions', (f, t) => { t.data.predictions[2].height_ft = {toString: 4}; }],
    ['missing_or_conflicting_turn', (f, t) => { t.data.predictions.splice(2, 1); }],
    ['missing_or_conflicting_turn', (f, t) => { t.data.predictions.push({...t.data.predictions[2], type: 'L'}); }],
    ['missing_predictions', f => { delete f.sources.tides; }],
  ];
  for (const [reason, change] of cases) {
    const feed = daily();
    change(feed, feed.sources.tides);
    const off = await ask(feed);
    assert.deepEqual(off.tide, {available: false, reason});
    assert.deepEqual([off.sunrise, off.sunset], [good.sunrise, good.sunset]);
  }
});

test('names a past day and the stored horizon, with daylight for both', async () => {
  for (const [date, reason] of [['ayer', 'date_has_passed'], ['2027-03-23', 'outside_stored_predictions']]) {
    const day = await ask(daily(), date);
    assert.deepEqual(day.tide, {available: false, reason});
    assert.ok(day.sunrise.local_time.startsWith(day.date));
    assert.ok(day.sunset.local_time.startsWith(day.date));
  }
});

test('a malformed extreme height invalidates the entire page and tool series', async () => {
  for (const height of [[30], ['-30'], [[31]], '30', -30]) {
    const wide = daily('southern-california', sd.tide);
    const local = daily('santa-monica-palos-verdes', la.tide);
    local.sources.tides.data.predictions[2].height_ft = height;
    const feeds = async url => url === 'fixture:southern-california:daily' ? wide :
      url === 'fixture:santa-monica-palos-verdes:daily' ? local : null;
    const page = await portWeather(REGIONS['southern-california'], 'long-beach', DAY, NOW, {feeds});
    assert.equal(page.turns.length, 0);
    assert.ok(!page.low);
    const day = (await query({port: 'long-beach', date: DAY}, feeds)).result.days[0];
    assert.deepEqual(day.tide, {available: false, reason: 'implausible_height'});
    assert.ok(day.sunrise && day.sunset);
  }
});

test('Long Beach reads its bound Los Angeles station, and the page uses that series too', async () => {
  const urls = [];
  const wide = daily('southern-california', sd.tide);
  const local = daily('santa-monica-palos-verdes', la.tide);
  const feeds = async url => {
    urls.push(url);
    return url === 'fixture:southern-california:daily' ? wide : url === 'fixture:santa-monica-palos-verdes:daily' ? local : null;
  };
  const input = {port: 'long-beach', date: DAY};
  const tool = (await query(input, feeds)).result.days[0];
  assert.deepEqual(urls, ['fixture:southern-california:daily', 'fixture:santa-monica-palos-verdes:daily']);
  assert.deepEqual(tool.tide.station, {id: la.tide, name: la.tide_name});
  const page = await portWeather(REGIONS['southern-california'], input.port, DAY, NOW, {feeds});
  assert.deepEqual(page.turns, local.sources.tides.data.predictions.map(r => [Date.parse(r.time) / 1000, r.type, r.height_ft]));
  assert.equal(page.low?.id, la.tide);
  local.generated_at = iso(NOW - 40 * 3600000);
  const off = (await query(input, feeds)).result.days[0];
  assert.deepEqual(off.tide, {available: false, reason: 'stale_predictions'});
  assert.deepEqual([off.sunrise, off.sunset], [tool.sunrise, tool.sunset]);
});

for (const [channel, language, question, date, reply] of [
  ['imessage', 'en', 'When is high tide on Saturday in Morro Bay?', 'Saturday', 'High tide is predicted at 7:11 in the morning.'],
  ['web', 'en', 'When is sunrise on Saturday?', 'Saturday', null],
  ['imessage', 'es', '¿A qué hora es la marea alta mañana en Morro Bay?', 'mañana', 'La marea alta se pronostica a las 7:11 de la mañana.'],
]) {
  test(`scripted ${channel} turn: ${question}`, {skip: sqliteUnavailable || false}, async () => {
    const {db, sql} = advisorDatabase();
    try {
      const contact = {...person, id: 'test-contact', channel, language, status: 'active', terms_agreed_at: iso(NOW),
        ...(channel === 'web' ? {phone_enc: null, web_session: 'test-session'} : {})};
      sql.prepare("INSERT INTO advisor_contacts(id, channel, role, language, status, last_seen_at, created_at, updated_at) VALUES(?,?,'angler',?,'active',?,?,?)")
        .run(contact.id, channel, language, iso(NOW), iso(NOW), iso(NOW));
      sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,provider_id,body,status,created_at) VALUES(?,?,'in',?,?,?,'done',?)")
        .run('previous', contact.id, channel, 'fixture-previous', 'Hello', iso(NOW - 3600000));
      const message = {id: 'test-in', contact_id: contact.id, channel, direction: 'in', body: question, created_at: iso(NOW)};
      const fixture = daily();
      if (date === 'Saturday') {
        for (const row of fixture.sources.tides.data.predictions) row.time = iso(Date.parse(row.time) - 23 * 3600000);
      }
      let rounds = 0, expectedReply;
      const fetcher = async (url, init) => {
        const req = JSON.parse(init.body);
        assert.ok(req.tools.some(t => t.name === 'get_tides'));
        if (rounds++ === 0) {
          assert.ok(JSON.stringify(req.messages.at(-1)).includes(question));
          return Response.json({stop_reason: 'tool_use', content: [{type: 'tool_use', id: 'tide', name: 'get_tides', input: {port: 'morro-bay', date}}]});
        }
        const block = req.messages.at(-1).content[0];
        assert.equal(block.tool_use_id, 'tide');
        assert.equal(req.messages.at(-1).content.length, 1, 'only the tide tool ran; no rules lookup');
        const {note, days: [day]} = JSON.parse(block.content);
        assert.equal(note, 'These are tide predictions. They do not report water depth or the condition of a harbor entrance.');
        assert.equal(day.date, date === 'Saturday' ? '2027-03-13' : DAY);
        assert.ok(day.sunrise.local_time.startsWith(day.date));
        assert.ok(day.tide.events.some(e => e.type === 'high' && e.local_time.endsWith('T07:11')));
        expectedReply = reply ?? `Sunrise in Morro Bay is at ${day.sunrise.local_time.slice(-5).replace(/^0/, '')} in the morning.`;
        return Response.json({stop_reason: 'end_turn', content: [{type: 'text', text: expectedReply}]});
      };
      const out = await runTurn({env: {DB: db, TEXT_ADVISOR_ENABLED: 'true', ANTHROPIC_API_KEY: 'offline-test'},
        contact, message, now: NOW, deps: {clock: () => NOW, fetcher, feeds: async () => fixture}});
      assert.equal(rounds, 2);
      assert.equal(out.intent, 'tides');
      assert.deepEqual(out.actions.filter(a => a.type === 'send_text').map(a => a.text), [expectedReply]);
    } finally { sql.close(); }
  });
}
