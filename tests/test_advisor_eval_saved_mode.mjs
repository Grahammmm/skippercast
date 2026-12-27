import assert from 'node:assert/strict';
import test from 'node:test';
import {questionCases, questionRegions, runQuestions} from '../scripts/advisor/eval.mjs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import audience from './fixtures/advisor/audience-questions.json' with {type: 'json'};

test('audience cases preserve exactly their saved fishing modes', () => {
  const cases = questionCases(audience);
  assert.equal(cases.length, 93);
  assert.equal(cases.filter(c => Object.hasOwn(c, 'saved_mode')).length, 18);
  for (const [i, spec] of cases.entries()) {
    const fixture = audience.questions[i];
    assert.equal(spec.id, fixture.id);
    assert.equal(Object.hasOwn(spec, 'saved_mode'), Object.hasOwn(fixture, 'saved_mode'), spec.id);
    assert.equal(spec.saved_mode, fixture.saved_mode, spec.id);
  }
});

test('saved mode must be a canonical ID, not free text or an object key inherited from the prototype', () => {
  for (const saved_mode of ['hovercraft', 'I fish from a kayak', 'KAYAK', '__proto__', '', null, 1]) {
    assert.throws(() => questionCases([{id: 'bad-mode', text: 'Synthetic', saved_mode}]),
      /bad-mode: saved_mode must be a canonical fishing mode ID/);
  }
});

test('runQuestions gives each fresh contact its own saved mode; a current method wins', {skip: sqliteUnavailable || false}, async t => {
  globalThis.REGIONS = questionRegions();
  const {getApproach} = await import('../server/advisor/tools/get_approach.ts');
  const {advisorSettings} = await import('../server/advisor/settings.ts');
  const fixtures = [
    {id: 'saved', text: 'What should I check before going?', saved_mode: 'kayak'},
    {id: 'control', text: 'What should I check tomorrow?'},
    {id: 'explicit', text: 'I am fishing from a pier today.', saved_mode: 'shore'},
  ].map(q => ({port: 'morro-bay', ...q}));
  const calls = [];
  const noFetch = () => assert.fail('saved-mode evaluation must stay offline');
  const {rows, total} = await runQuestions(questionCases(fixtures), {
    advisorDatabase: () => {
      const database = advisorDatabase();
      t.after(() => database.sql.close());
      return database;
    },
    baseEnv: {}, fetchImpl: noFetch, clock: () => Date.parse('2026-12-05T20:00:00Z'),
    runTurn: async ({env, contact, message, now, deps}) => {
      // Supply the explicit tool input for the current turn, not from the saved profile.
      const input = message.body === fixtures[2].text ? {mode: 'pier'} : {};
      const {result} = await getApproach.run(input, {contact, now, env, deps, settings: advisorSettings(env)});
      calls.push([message.body, contact.fishing_mode, result.mode ?? null, result.mode_from, result.need_mode === true]);
      return {intent: 'approach', actions: [{type: 'send_text', text: 'Synthetic reply.'}]};
    },
  });
  assert.deepEqual(rows.map(r => [r.status, r.problems]), fixtures.map(() => ['completed', []]));
  assert.deepEqual(calls, [
    [fixtures[0].text, 'kayak', 'kayak', 'saved', false],
    [fixtures[1].text, null, null, null, true],
    [fixtures[2].text, 'shore', 'pier', 'asked', false],
  ]);
  assert.equal(total.requests, 0);
});
