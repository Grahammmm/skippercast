import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {systemPrompt} from '../server/advisor/prompts/system.ts';
import {emergency} from '../server/advisor/safety.ts';
import {advisorSettings} from '../server/advisor/settings.ts';
import {chatStrings, noAnswer} from '../server/advisor/strings.ts';

globalThis.REGIONS = {};
globalThis.DEPLOYMENT = {};
const {checkReply} = await import('../server/advisor/reply-checks.ts');

const check = (text, draft = {}, policy = {}) => checkReply({}, advisorSettings({}),
  {text, outcome: 'ok', usableRules: false, ...draft}, {language: 'en', channel: 'sms', ...policy});

// Hashes from main at 754f5dfd7e7 before this extraction. Include every combination of optional SMS rules.
for (const [language, sha] of Object.entries({
  en: 'e24ebd4bd5e8e38262f9783a94562e321c6d5d06dfed89efa2da5f5f22cee59d',
  es: '640685ca551c9b47f87d7dfcc4dd1573a661e436d0dcc63f1622e66cfea6b521',
})) test(`SMS instructions stay byte for byte the same (${language})`, () => {
  const variants = Array.from({length: 16}, (_, n) => systemPrompt(language,
    {bestBets: Boolean(n & 1), textLink: Boolean(n & 2), approach: Boolean(n & 4), stop: Boolean(n & 8)}));
  assert.equal(createHash('sha256').update(JSON.stringify(variants)).digest('hex'), sha);
});

test('false dispatch and review receipts never survive the shared checks', async () => {
  const urgent = await check('I called the Coast Guard for you.');
  assert.equal(urgent.findings.claim, 'dispatch');
  assert.equal(urgent.findings.help, true);
  assert.equal(urgent.text, emergency.en);
  assert.equal(urgent.besides, '');
  const review = await check('I passed your report to the team.');
  assert.equal(review.findings.claim, 'review');
  assert.equal(review.text, chatStrings.no_receipt.en);
  assert.equal(review.findings.acknowledgeReview, false);
});

test('incomplete and empty are distinct; the shared checks never show a partial answer', async () => {
  const incomplete = await check('The bag limit is 88, except', {outcome: 'cut_off'});
  assert.equal(incomplete.text, noAnswer('en', 'tool_loop', 'sms'));
  assert.equal(incomplete.findings.incomplete, true);
  assert.equal(incomplete.findings.rulesGuard, false);
  const empty = await check('   ');
  assert.equal(empty.text, noAnswer('en', 'not_understood', 'sms'));
  assert.equal(empty.findings.empty, true);
  assert.equal(empty.findings.incomplete, false);
});

test('rule guard precedes advisory and boat-link checks, and shortening cannot lose 911', async () => {
  const advisory = {line: 'SMALL CRAFT ADVISORY posted today.', events: ['Small Craft Advisory']};
  const {text, findings} = await check('The bag limit is 88. Try looking at the boat, see {{link:boat:unpublished-example}}.', {advisory});
  assert.match(text, /^SMALL CRAFT ADVISORY posted today\. Check the current CDFW rules/);
  assert.doesNotMatch(text, /88|unpublished-example|\{\{/);
  assert.equal(findings.rulesGuard, true);
  assert.equal(findings.advisoryBackstop, true);
  const verified = await check('The ramp is open from 6 am to 10 pm. The bag limit is 88.', {usableRules: true});
  assert.equal(verified.text, 'The ramp is open from 6 am to 10 pm. The bag limit is 88.');
  const long = await check(`${'Keep watching the forecast. '.repeat(30)}Call 911 now.`, {advisory});
  assert.ok(long.text.length <= 480);
  assert.doesNotMatch(long.text, /911/);
  assert.equal(long.findings.help, true);
});
