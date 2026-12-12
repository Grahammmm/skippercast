// AGE-2481: the /next preview's Home words (web/app/next-home.ts) and its route (server/routes/assets.ts).
import assert from 'node:assert/strict';
import test from 'node:test';

const {nextWindow, profileFor, suggestedPrompts, VERDICT, HOW} = await import('../web/app/next-home.ts');
const {shellFor} = await import('../server/routes/assets.ts');

const days = [{day: '2026-12-10', weekday: 'Thu'}, {day: '2026-12-11', weekday: 'Fri'}, {day: '2026-12-12', weekday: 'Sat'}];
const answers = verdicts => new Map(days.map((d, i) => [d.day, {at: null, verdict: verdicts[i], held: null, limit: `limit ${d.weekday}`}]));

test('next_window_pending: no live answer yet reads as checking, never as a verdict; a failed read says so', () => {
  const card = nextWindow(new Map(), days);
  assert.equal(card.state, 'pending');
  assert.equal(card.why, 'Checking the forecast...');
  const failed = nextWindow(new Map(), days, true);
  assert.deepEqual([failed.state, failed.headline, failed.why], ['failed', "Couldn't load the forecast", 'Your spot is saved.']);
  assert.equal(nextWindow(answers(['comfortable', 'rough', 'rough']), days, true).state, 'go', 'a live answer wins over a stale failure flag');
});

test('next_window_first_go: the first Comfortable morning wins over an earlier Marginal one', () => {
  const card = nextWindow(answers(['marginal', 'rough', 'comfortable']), days);
  assert.deepEqual([card.state, card.headline, card.chip, card.why, card.day], ['go', 'Sat morning', 'Go', 'limit Sat', '2026-12-12']);
});

test('next_window_today: today reads "This morning"', () => {
  assert.equal(nextWindow(answers(['comfortable', 'rough', 'rough']), days).headline, 'This morning');
});

test('next_window_after_noon: an answer that rates the afternoon is never a morning; the next morning wins and the count leaves it out', () => {
  const late = (verdicts, rates) => new Map([...answers(verdicts)].map(([day, a], i) => [day, {...a, rates: rates[i]}]));
  const card = nextWindow(late(['comfortable', 'marginal', 'comfortable'], ['afternoon', 'morning', 'morning']), days);
  assert.deepEqual([card.state, card.headline, card.day], ['go', 'Sat morning', '2026-12-12']);
  const none = nextWindow(late(['comfortable', 'rough', 'rough'], ['afternoon', 'morning', 'morning']), days);
  assert.deepEqual([none.state, none.headline], ['none', 'No good morning in the next 2 days']);
});

test('next_window_marginal_best: with no Comfortable morning the first Marginal one is the best on offer', () => {
  const card = nextWindow(answers(['rough', 'marginal', 'unknown']), days);
  assert.deepEqual([card.state, card.headline, card.chip], ['marginal', 'Fri morning', 'Marginal']);
});

test('next_window_least_bad: every morning Skip names the best-scoring one as the least bad, still Skip, never good (pick 02 B)', async () => {
  const {LEAST_BAD} = await import('../web/app/next-home.ts');
  const scored = (verdicts, calm) => new Map([...answers(verdicts)].map(([day, a], i) => [day, {...a, calm: calm[i] === null ? null : [calm[i]].flat()}]));
  const card = nextWindow(scored(['rough', 'rough', 'rough'], [3.1, 4.6, 4.1]), days);
  assert.deepEqual([card.state, card.headline, card.chip, card.why, card.day], ['least', 'Fri morning', 'Still Skip', 'limit Fri', '2026-12-11']);
  assert.equal(card.note, `No good morning in the next 3 days. ${LEAST_BAD}`);
  assert.ok(!/\b(go|good window|comfortable)\b/i.test(card.chip), 'the chip never reads as good');
  // An alert day has no score (day-verdicts.ts), so it is never the least bad; a tie keeps the earlier morning; unknown days stay out.
  assert.equal(nextWindow(scored(['rough', 'rough', 'unknown'], [null, 2.0, null]), days).day, '2026-12-11');
  assert.equal(nextWindow(scored(['rough', 'rough', 'rough'], [4.0, 4.0, 3.0]), days).day, '2026-12-10');
  assert.equal(nextWindow(scored(['rough', 'rough', 'unknown'], [2.0, 3.0, 9.0]), days).note, `No good morning in the 2 days we can read. ${LEAST_BAD}`);
  // A Marginal morning still wins over any score; with no score at all the card says no good morning, as before.
  assert.equal(nextWindow(scored(['rough', 'marginal', 'rough'], [9.0, 1.0, 9.0]), days).state, 'marginal');
  assert.deepEqual(nextWindow(scored(['rough', 'rough', 'rough'], [null, null, null]), days).state, 'none');
  // A profile key ([-grade, -grader score]): the grade decides first, then the lower grader score; never the raw score alone.
  assert.equal(nextWindow(scored(['rough', 'rough', 'rough'], [[-2, -1], [-1, -4], [-2, -3]]), days).day, '2026-12-11');
  assert.equal(nextWindow(scored(['rough', 'rough', 'rough'], [[-2, -3.5], [-2, -5], [-2, -4]]), days).day, '2026-12-10');
  const {calmer} = await import('../web/app/next-home.ts');
  assert.deepEqual([calmer([5], [4]), calmer([4], [4]), calmer([-1, -9], [-2, 0]), calmer([-2, 0], [-1, -9])], [true, false, true, false]);
});

test('next_window_none_and_unknown: all Rough says so; nothing known says Can\'t tell', () => {
  const none = nextWindow(answers(['rough', 'rough', 'unknown']), days);
  assert.deepEqual([none.state, none.headline, none.chip], ['none', 'No good morning in the 2 days we can read', null]);
  assert.equal(nextWindow(answers(['rough', 'rough', 'rough']), days).headline, 'No good morning in the next 3 days');
  const unknown = nextWindow(answers(['unknown', 'unknown', 'unknown']), days);
  assert.deepEqual([unknown.state, unknown.chip], ['unknown', VERDICT.unknown]);
});

test('next_how: four choices in G\'s order; Pier reads with the shore profile', () => {
  assert.deepEqual(HOW.map(h => h.id), ['shore', 'pier', 'kayak', 'boat']);
  assert.equal(profileFor('pier'), 'shore');
  assert.equal(profileFor('boat'), 'boat');
});

test('next_prompts: three per style, the spot filled in, none about bites or catches', () => {
  for (const h of HOW) {
    const prompts = suggestedPrompts(h.id, 'Morro Bay');
    assert.equal(prompts.length, 3);
    assert.ok(prompts.some(p => p.includes('Morro Bay')), `${h.id}: the spot is named`);
    assert.ok(prompts.every(p => !/bit(e|ing)|catch/i.test(p)), `${h.id}: no bite claims`);
  }
});

test('next_route: /next serves the app shell; nothing else changed', () => {
  assert.equal(shellFor('/next', new URLSearchParams()), '/app.html');
  assert.equal(shellFor('/map', new URLSearchParams()), '/app.html');
  assert.equal(shellFor('/', new URLSearchParams()), '/landing.html');
  assert.equal(shellFor('/next/', new URLSearchParams()), undefined);
});
