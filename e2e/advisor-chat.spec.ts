// The Text Advisor web chat (TA-C3, docs/plans/text-advisor/08-website.md § Web chat)
// on dist/chat.html: open the panel, send a message, see the reply
// the engine gives without ANTHROPIC_API_KEY (the warm-up text, TA-E1), and run axe on the open panel.
// e2e/serve.mjs sets TEXT_ADVISOR_ENABLED=true for these runs only.
import {test, expect, checkA11y} from './fixtures.ts';

const WARM_UP = 'SkipperCast is warming up. Check back soon.';   // server/advisor/consumer.ts WARM_UP_TEXT

test('the web chat opens, sends a message and shows the reply', async ({page, context, pageErrors}, info) => {
  await page.goto('/chat.html');
  await expect(page.locator('h1')).toHaveText('Text SkipperCast');
  const panel = page.getByRole('region', {name: 'Chat with SkipperCast'});
  await expect(panel).toBeVisible();

  // Collapse and reopen: the state is the only thing kept in localStorage.
  await panel.getByRole('button', {name: 'Close chat'}).click();
  const launcher = page.getByRole('button', {name: 'Text SkipperCast'});
  await expect(launcher).toBeVisible();
  await expect(launcher).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem('skippercast-chat-open'))).toBe('0');
  await launcher.click();
  await expect(panel).toBeVisible();

  const input = panel.getByRole('textbox', {name: 'Message'});
  await input.fill('Where are the rockfish biting?');
  const answered = page.waitForResponse(r => r.url().endsWith('/api/advisor/web/message') && r.request().method() === 'POST');
  await panel.getByRole('button', {name: 'Send'}).click();
  const response = await answered;
  expect(response.status()).toBe(200);
  await expect(panel.locator('.chat-line.is-you').last()).toContainText('Where are the rockfish biting?');
  await expect(panel.locator('.chat-line.is-skippercast').last()).toContainText(WARM_UP);
  await expect(input).toHaveValue('');

  // Identity is the HttpOnly cookie, not storage.
  const cookie = (await context.cookies()).find(c => c.name === 'sc_adv');
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe('Lax');
  const stored = await page.evaluate(() => Object.keys(localStorage));
  expect(stored.filter(k => !['skippercast-first-run-v1', 'skippercast-chat-open'].includes(k))).toEqual([]);

  // Enter sends too, and the same cookie is reused.
  await input.fill('And lingcod?');
  await input.press('Enter');
  await expect(panel.locator('.chat-line.is-skippercast')).toHaveCount(3);
  const cookies = (await context.cookies()).filter(c => c.name === 'sc_adv');
  // Pass only scalars to the reporter: a matcher diff must never print a cookie value.
  expect(cookies.length, 'advisor cookie count after the second reply').toBe(1);
  expect(cookies[0]?.value === cookie!.value, 'advisor cookie is reused').toBe(true);

  await expect(panel.getByRole('link', {name: 'Save the number'})).toHaveAttribute('href', '/contact.vcf');
  await expect(panel.getByRole('link', {name: 'Text us'})).toHaveAttribute('href', '/text?s=web');
  await checkA11y(page, 'advisor-chat', info.project.name);
  expect(pageErrors).toEqual([]);
});

// 1c-2 (acknowledge, then answer): a message still unanswered after 0.8 s gets the 👀 reaction; an answer that comes
// sooner gets none; a send that fails loses it. The page clock drives the timers; the reply is held by the test.
test('the web chat shows 👀 on a message whose answer takes longer than 0.8 s', async ({page, pageErrors}) => {
  await page.clock.install({time: new Date('2026-11-29T09:00:00Z')});
  let held: ((status: number) => Promise<void>) | null = null;
  await page.route('**/api/advisor/web/message', route => {
    held = status => route.fulfill(status === 200
      ? {json: {replies: [{id: 'r1', text: 'Reef edge north of the rock, early.', links: [], media: []}]}}
      : {status, json: {error: 'failed'}});
  });
  await page.goto('/chat.html');
  await page.clock.pauseAt(new Date('2026-11-29T09:01:00Z'));   // from here only runFor moves the timers
  const panel = page.getByRole('region', {name: 'Chat with SkipperCast'});
  const input = panel.getByRole('textbox', {name: 'Message'});
  const ack = panel.getByRole('img', {name: 'SkipperCast saw this and is looking it up'});
  const sendHeld = async (text: string) => {
    held = null;
    await input.fill(text);
    await panel.getByRole('button', {name: 'Send'}).click();
    await expect.poll(() => held !== null).toBe(true);
  };

  // Slow answer: nothing at 0.79 s, 👀 on the message at 0.8 s, kept once the answer is in.
  await sendHeld('Rockfish Saturday?');
  await page.clock.runFor(790);
  await expect(ack).toHaveCount(0);
  await page.clock.runFor(10);
  await expect(panel.locator('.chat-line.is-you').last().getByRole('img', {name: 'SkipperCast saw this and is looking it up'})).toHaveText('👀');
  await held!(200);
  await expect(panel.locator('.chat-line.is-skippercast').last()).toContainText('Reef edge north of the rock, early.');
  await expect(ack).toHaveCount(1);

  // Quick answer: in before 0.8 s, so no reaction, even after the timer would have fired.
  await sendHeld('And lingcod?');
  await held!(200);
  await expect(panel.locator('.chat-line.is-skippercast')).toHaveCount(3);
  await page.clock.runFor(2000);
  await expect(ack).toHaveCount(1);
  await expect(panel.locator('.chat-line.is-you').last().locator('.chat-ack')).toHaveCount(0);

  // Failed send after the reaction showed: the reaction goes, the failure notice shows.
  await sendHeld('Halibut in the bay?');
  await page.clock.runFor(800);
  await expect(panel.locator('.chat-line.is-you').last().locator('.chat-ack')).toHaveCount(1);
  await held!(500);
  await expect(panel.getByRole('status')).toHaveText('The message did not go through. Check your connection and try again.');
  await expect(panel.locator('.chat-line.is-you').last().locator('.chat-ack')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

// 1c-2 RETURN 1: the headers of an answer can arrive well before its body. The reaction follows the answer (the read
// body), not the headers; and a finished answer with no reply says so instead of leaving silence. window.fetch for the
// message endpoint answers at once with headers and a body the test releases.
test('the web chat keeps 👀 until the answer is read and says so when no reply comes', async ({page, pageErrors}) => {
  await page.clock.install({time: new Date('2026-11-29T09:00:00Z')});
  await page.addInitScript(() => {
    const real = window.fetch.bind(window);
    const w = window as unknown as {releaseBody?: (body: string) => void};
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.endsWith('/api/advisor/web/message')) return real(input, init);
      const body = new ReadableStream<Uint8Array>({start(controller) {
        w.releaseBody = text => { controller.enqueue(new TextEncoder().encode(text)); controller.close(); };
      }});
      return Promise.resolve(new Response(body, {status: 200, headers: {'Content-Type': 'application/json'}}));
    };
  });
  await page.goto('/chat.html');
  await page.clock.pauseAt(new Date('2026-11-29T09:01:00Z'));   // from here only runFor moves the timers
  const panel = page.getByRole('region', {name: 'Chat with SkipperCast'});
  const input = panel.getByRole('textbox', {name: 'Message'});
  const lastAck = () => panel.locator('.chat-line.is-you').last().getByRole('img', {name: 'SkipperCast saw this and is looking it up'});
  const sendWithHeaders = async (text: string) => {
    await page.evaluate(() => { delete (window as unknown as {releaseBody?: unknown}).releaseBody; });
    await input.fill(text);
    await panel.getByRole('button', {name: 'Send'}).click();
    await expect.poll(() => page.evaluate(() => typeof (window as unknown as {releaseBody?: unknown}).releaseBody)).toBe('function');
  };
  const release = (body: object) => page.evaluate(text => (window as unknown as {releaseBody: (t: string) => void}).releaseBody(text), JSON.stringify(body));
  const contact = {language: 'en', linked: false};

  // Headers at once, body after 0.8 s: 👀 at 0.8 s (not before), kept once the answer is in.
  await sendWithHeaders('Rockfish Saturday?');
  await page.clock.runFor(790);
  await expect(lastAck()).toHaveCount(0);
  await page.clock.runFor(10);
  await expect(lastAck()).toHaveText('👀');
  await release({replies: [{id: 'r1', text: 'Reef edge north of the rock, early.', links: [], media: []}], contact});
  await expect(panel.locator('.chat-line.is-skippercast').last()).toContainText('Reef edge north of the rock, early.');
  await expect(lastAck()).toHaveCount(1);

  // A finished answer with no reply after the reaction showed: the reaction goes and the notice says so.
  await sendWithHeaders('And lingcod?');
  await page.clock.runFor(800);
  await expect(lastAck()).toHaveCount(1);
  await release({replies: [], contact});
  await expect(panel.getByRole('status')).toHaveText('No answer came back that time. Try asking again.');
  await expect(lastAck()).toHaveCount(0);
  await expect(panel.locator('.chat-line.is-skippercast')).toHaveCount(2);

  // A quick empty answer (no reaction yet) gets the same notice, and no reaction later.
  await sendWithHeaders('Halibut?');
  await release({replies: [{id: 'r2', text: '', links: [], media: []}], contact});
  await expect(panel.getByRole('status')).toHaveText('No answer came back that time. Try asking again.');
  await page.clock.runFor(2000);
  await expect(lastAck()).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

// Slice 8 (how'd it go?): with a finished trip day waiting, opening the chat asks about it with four buttons; one tap
// posts that answer for that trip and leaves the question, the answer and a thank-you in the log. Nothing waiting (the
// switch off answers follow_up null, as the e2e server does) shows no question. Both routes are stubbed by the test.
test('the web chat asks how the trip went and stores one tap', async ({page, pageErrors}, info) => {
  const posted: unknown[] = [];
  await page.route('**/api/advisor/web/followup', route => route.fulfill({json: {follow_up: {id: 'trip-1', trip_date: '2026-11-28', day: 'Saturday'}}}));
  await page.route('**/api/advisor/web/outcome', route => { posted.push(route.request().postDataJSON()); return route.fulfill({json: {ok: true}}); });
  await page.goto('/chat.html');
  const panel = page.getByRole('region', {name: 'Chat with SkipperCast'});
  const choices = panel.getByRole('group', {name: 'How did your trip go'});
  await expect(panel.locator('.chat-followup')).toContainText("How'd Saturday go? Tap one:");
  await expect(choices.getByRole('button')).toHaveText(['🐟 Good', '🤏 Slow', '❌ Skunked', "🚫 Didn't go"]);
  await checkA11y(page, 'advisor-chat-followup', info.project.name);
  await choices.getByRole('button', {name: '🤏 Slow'}).click();
  await expect(choices).toHaveCount(0);
  expect(posted).toEqual([{id: 'trip-1', result: 'slow'}]);
  const lines = panel.locator('.chat-line');
  await expect(lines.nth(-3)).toContainText("How'd Saturday go?");
  await expect(lines.nth(-2)).toContainText('🤏 Slow');
  await expect(lines.nth(-1)).toContainText('Thanks, that helps the next person.');
  expect(pageErrors).toEqual([]);
});

test('the web chat shows no trip question when none is waiting, and drops one already answered elsewhere', async ({page, pageErrors}) => {
  let waiting: object | null = null;
  await page.route('**/api/advisor/web/followup', route => route.fulfill({json: {follow_up: waiting}}));
  await page.route('**/api/advisor/web/outcome', route => route.fulfill({status: 404, json: {error: 'Not found.'}}));
  await page.goto('/chat.html');
  const panel = page.getByRole('region', {name: 'Chat with SkipperCast'});
  await expect(panel).toBeVisible();
  await expect(panel.locator('.chat-followup')).toHaveCount(0);

  waiting = {id: 'trip-2', trip_date: '2026-11-27', day: 'Friday'};
  await page.reload();
  const choices = panel.getByRole('group', {name: 'How did your trip go'});
  await choices.getByRole('button', {name: '🐟 Good'}).click();
  await expect(panel.locator('.chat-followup')).toHaveCount(0);
  await expect(panel.locator('.chat-line.is-you')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

// Slice P1 (private preview, ADVISOR_WEB_INVITE): opening chat.html#invite=<code> posts the code once to the admit call,
// takes it out of the address bar, and the chat's other calls wait for that answer. A refused code and a chat refused
// as private (403) each say so. The admit, followup and message routes are stubbed (the e2e server runs without the secret).
test('the web chat uses an invite link once, clears it from the address and waits for it before chatting', async ({page, pageErrors}) => {
  const calls: string[] = [];
  let release!: () => void;
  const admitted = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/advisor/web/admit', async route => {
    calls.push(`admit ${JSON.stringify(route.request().postDataJSON())}`);
    await admitted;
    return route.fulfill({json: {admitted: true}});
  });
  await page.route('**/api/advisor/web/followup', route => { calls.push('followup'); return route.fulfill({json: {follow_up: null}}); });
  await page.route('**/api/advisor/web/message', route => { calls.push('message'); return route.fulfill({json: {replies: [{id: 'r1', text: 'Fixture answer', links: [], media: []}]}}); });
  await page.goto('/chat.html#invite=fixture-code');
  const panel = page.getByRole('region', {name: 'Chat with SkipperCast'});
  await expect(panel).toBeVisible();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('');
  expect(page.url()).not.toContain('fixture-code');
  await panel.getByRole('textbox', {name: 'Message'}).fill('Can I go Saturday?');
  await panel.getByRole('button', {name: 'Send'}).click();
  await page.waitForTimeout(300);
  expect(calls).toEqual(['admit {"code":"fixture-code"}']);
  release();
  await expect(panel.locator('.chat-line.is-skippercast').last()).toContainText('Fixture answer');
  expect(calls[0]).toBe('admit {"code":"fixture-code"}');
  expect(calls.slice(1).sort()).toEqual(['followup', 'message']);
  // A reload has no code left to post.
  await page.reload();
  await expect(panel).toBeVisible();
  await page.waitForTimeout(200);
  expect(calls.filter(c => c.startsWith('admit'))).toHaveLength(1);
  expect(pageErrors).toEqual([]);
});

test('the web chat says when an invite link is refused and when the chat is a private preview', async ({page, pageErrors}) => {
  await page.route('**/api/advisor/web/admit', route => route.fulfill({status: 403, json: {error: 'This chat is a private preview right now.'}}));
  await page.route('**/api/advisor/web/message', route => route.fulfill({status: 403, json: {error: 'This chat is a private preview right now.'}}));
  await page.goto('/chat.html#invite=wrong');
  const panel = page.getByRole('region', {name: 'Chat with SkipperCast'});
  await expect(panel.getByRole('status')).toHaveText("That invite link didn't work. Ask for a fresh one.");
  await panel.getByRole('textbox', {name: 'Message'}).fill('hello?');
  await panel.getByRole('button', {name: 'Send'}).click();
  await expect(panel.getByRole('status')).toHaveText('This chat is a private preview right now. Open it from your invite link.');
  await expect(panel.locator('.chat-ack')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

// RETURN 1 at 8348eabc: an admit call that never answers must not leave the chat stuck. It gives up after
// CHAT_ADMIT_TIMEOUT_MS (10 s), the unsent message goes back in the composer with a notice, and the next send tries
// the admit again with the code kept in memory (the address bar no longer has it).
test('a stalled invite admit gives up, gives the message back and the next send retries it', async ({page, pageErrors}) => {
  const admits: string[] = [];
  const calls: string[] = [];
  let unstall!: () => void;
  const stalled = new Promise<void>(resolve => { unstall = resolve; });
  await page.route('**/api/advisor/web/admit', async route => {
    admits.push(JSON.stringify(route.request().postDataJSON()));
    if (admits.length === 1) { await stalled; return route.abort().catch(() => { /* the page already gave up */ }); }
    return route.fulfill({json: {admitted: true}});
  });
  await page.route('**/api/advisor/web/followup', route => route.fulfill({json: {follow_up: null}}));
  await page.route('**/api/advisor/web/message', route => { calls.push('message'); return route.fulfill({json: {replies: [{id: 'r1', text: 'Fixture answer', links: [], media: []}]}}); });
  await page.goto('/chat.html#invite=fixture-code');
  const panel = page.getByRole('region', {name: 'Chat with SkipperCast'});
  await expect(panel).toBeVisible();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('');
  const input = panel.getByRole('textbox', {name: 'Message'});
  const sendButton = panel.getByRole('button', {name: 'Send'});
  await input.fill('Can I go Saturday?');
  await sendButton.click();
  await expect(sendButton).toBeDisabled();
  // Held admit: after the admit timeout the chat is usable again, nothing was sent, and the text is back.
  await expect(panel.getByRole('status')).toHaveText("Couldn't open your invite just now. Send again to retry.", {timeout: 14_000});
  await expect(input).toHaveValue('Can I go Saturday?');
  await expect(sendButton).toBeEnabled();
  await expect(panel.locator('.chat-line.is-you')).toHaveCount(0);
  expect(calls).toEqual([]);
  expect(page.url()).not.toContain('fixture-code');
  // Retry: the same code goes once more (from memory), then the message.
  await sendButton.click();
  await expect(panel.locator('.chat-line.is-skippercast').last()).toContainText('Fixture answer');
  expect(admits).toEqual(['{"code":"fixture-code"}', '{"code":"fixture-code"}']);
  expect(calls).toEqual(['message']);
  await expect(panel.locator('.chat-line.is-you')).toHaveCount(1);
  unstall();
  expect(pageErrors).toEqual([]);
});

// RETURN 2 at 1dd6996f: text typed while the admit is held must survive the give-up. The unsent message comes back first,
// then the newer draft; the retry sends both as one message.
test('text typed during a stalled invite admit is kept with the unsent message', async ({page, pageErrors}) => {
  const sent: string[] = [];
  let admits = 0;
  let unstall!: () => void;
  const stalled = new Promise<void>(resolve => { unstall = resolve; });
  await page.route('**/api/advisor/web/admit', async route => {
    admits += 1;
    if (admits === 1) { await stalled; return route.abort().catch(() => { /* the page already gave up */ }); }
    return route.fulfill({json: {admitted: true}});
  });
  await page.route('**/api/advisor/web/followup', route => route.fulfill({json: {follow_up: null}}));
  await page.route('**/api/advisor/web/message', route => {
    sent.push((route.request().postDataJSON() as {text: string}).text);
    return route.fulfill({json: {replies: [{id: 'r1', text: 'Fixture answer', links: [], media: []}]}});
  });
  await page.goto('/chat.html#invite=fixture-code');
  const panel = page.getByRole('region', {name: 'Chat with SkipperCast'});
  const input = panel.getByRole('textbox', {name: 'Message'});
  const sendButton = panel.getByRole('button', {name: 'Send'});
  await input.fill('Can I go Saturday?');
  await sendButton.click();
  await expect(sendButton).toBeDisabled();
  await expect(input).toHaveValue('');
  // Held admit: the composer is still editable; type more before the give-up.
  await input.fill('And is lingcod open?');
  await expect(panel.getByRole('status')).toHaveText("Couldn't open your invite just now. Send again to retry.", {timeout: 14_000});
  await expect(input).toHaveValue('Can I go Saturday?\nAnd is lingcod open?');
  expect(sent).toEqual([]);
  await sendButton.click();
  await expect(panel.locator('.chat-line.is-skippercast').last()).toContainText('Fixture answer');
  expect(sent).toEqual(['Can I go Saturday?\nAnd is lingcod open?']);
  await expect(input).toHaveValue('');
  unstall();
  expect(pageErrors).toEqual([]);
});
